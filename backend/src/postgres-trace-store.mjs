import { evidenceAliases } from './evidence-workspaces.mjs';
import { secretBlocks } from './harness/redacted-output.mjs';
import { chunkProvenance, previewSchema } from './postgres-evidence-upgrade.mjs';
import { childSchema } from './postgres-child-schema.mjs';
import { traceTypedSchema } from './postgres-trace-typed-schema.mjs';
import { subagentSchema } from './postgres-evidence-schema.mjs';
import { childTraceBytes, deleteChildTraces } from './postgres-child-retention.mjs';
import { requireAgentId } from './config.mjs';
const workspaces = new Map();
import path from 'node:path';
import { Writable } from 'node:stream';
import { withPostgresTransaction as transaction } from './postgres-foundation.mjs';
import { withArchiveRead } from './postgres-archive-read.mjs';
import { importTraceRoot } from './postgres-trace-import.mjs';

// Paths are compatibility locators. Keys are relative to a runtime mount so
// restoring to a different cache directory does not orphan the database.
const mounts = new Map();
export function traceDatabase(locator) {
  if (!locator) return null;
  let dir = path.resolve(locator);
  for (;;) {
    const db = mounts.get(dir)?.at(-1);
    if (db) return db;
    const agent = path.dirname(dir);
    const workspace = path.dirname(agent);
    const dynamic = workspaces.get(workspace)?.at(-1);
    if (dynamic && path.basename(dir)==='traces') {
      const id = path.basename(agent);
      try { if (requireAgentId(id)===id) return dynamic(dir,`agent:${id}`); } catch {}
    }
    const legacy = workspaces.get(path.dirname(workspace))?.at(-1);
    if (legacy && path.basename(dir)==='traces' && path.basename(agent)==='cache') {
      const id = path.basename(workspace);
      try { if (requireAgentId(id)===id) return legacy(dir,`legacy:${id}`); } catch {}
    }
    if (dir === path.dirname(dir)) return null;
    dir = path.dirname(dir);
  }
}

import { traceSchema as schema } from './postgres-evidence-schema.mjs';

class TraceDatabase {
  constructor(pool, root, scope) { Object.assign(this, { pool, root, scope }); }
  key(dir) {
    const rel = path.relative(this.root, path.resolve(dir));
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('trace_path_outside_root');
    return rel ? `${this.scope}/${rel.split(path.sep).join('/')}` : this.scope;
  }
  async ready(client=this.pool) {
    if (this.checkReady && !(await client.query(`SELECT 1 FROM trace_imports WHERE locator=$1 AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM trace_imports WHERE locator=$2 AND counts::jsonb @> '{"version":164,"viewer":true}')) AND EXISTS (SELECT 1 FROM trace_imports WHERE locator='@workspace-traces' AND counts::jsonb @> '{"version":164,"labels":true,"children":true}') AND counts::jsonb @> '{"version":164,"labels":true}'`,[this.aliasScope ? this.scope : this.readyScope ?? this.scope,this.aliasScope ?? null])).rowCount)
      throw new Error('trace_owner_import_pending');
  }
  async write(dir, { terminal = null, stream, record, artifact } = {}) {
    const key = this.key(dir);
    return transaction(this.pool, async client => {
      await this.ready(client);
      // The run row serializes writers, terminal invalidation and retention.
      await client.query(`INSERT INTO trace_runs(locator,parent,run_id,terminal) VALUES($1,$2,$3,$4)
        ON CONFLICT(locator) DO UPDATE SET terminal=excluded.terminal,updated_at=clock_timestamp(),revision=trace_runs.revision+1`,
      [key, this.key(path.dirname(dir)), path.basename(dir), terminal]);
      if (artifact) {
        await client.query('DELETE FROM trace_artifacts WHERE locator=$1 AND name=$2', [key, artifact.name]);
        await this.put(client, key, artifact);
      }
      if (record) await client.query('INSERT INTO trace_records(locator,stream,record) VALUES($1,$2,$3)', [key,stream,JSON.stringify(record)]);
    });
  }
  async put(client, key, { name, bytes, modified = null }) {
    const structured = name.endsWith('.json');
    const data = structured ? bytes.toString('utf8') : bytes;
    const { rows } = await client.query(`INSERT INTO trace_artifacts(locator,name,modified,document,content,output_chars)
      VALUES($1,$2,coalesce($3,clock_timestamp()),$4,$5,$6) RETURNING coalesce(convert_to(document::text,'UTF8'),content) AS saved`,
    [key,name,modified,structured ? data : null,structured ? null : data,bytes.toString('utf8').length]);
    if (!bytes.equals(rows[0].saved)) throw new Error('trace_artifact_verification_failed');
  }
  outputStream(file) {
    const key = this.key(path.dirname(path.dirname(file))), name = path.basename(file);
    const decoder=new TextDecoder('utf8',{ignoreBOM:true});
    const output = new Writable({
      final: done => {
        const tail=decoder.decode().length;
        if (!tail) return done();
        this.pool.query('UPDATE trace_artifacts SET output_chars=output_chars+$3 WHERE locator=$1 AND name=$2',[key,name,tail]).then(()=>done(),done);
      },
      write: (chunk, encoding, done) => {
      const chars=decoder.decode(chunk,{stream:true}).length;
      this.ready().then(()=>this.pool.query(`WITH added AS (
        INSERT INTO trace_output_chunks(locator,name,content) VALUES($1,$2,$3) RETURNING locator)
        UPDATE trace_artifacts SET output_chars=output_chars+$4 WHERE locator=$1 AND name=$2`, [key,name,chunk,chars]))
        .then(() => { output.bytesWritten += chunk.length; done(); }, done);
    } });
    output.bytesWritten = 0;
    return output;
  }
  archive(options,operation) {
    return options?.signal || options?.deadline !== undefined ? withArchiveRead(this.pool,operation,options) : operation(this.pool);
  }
  // A marked block can span any number of chunks. Never pass an isolated
  // prefix to the whole-text redactor when it contains an opening marker.
  async markedPreview(dir,name,maxChars,options) {
    const key=this.key(dir);
    return this.archive(options,async client=>{
      async function* decoded() {
        const decoder=new TextDecoder('utf8',{ignoreBOM:true});
        const size=65536;
        let seq='0',offset=1;
        for (;;) {
          const {rows}=await client.query(`SELECT substring(coalesce(content,convert_to(document::text,'UTF8')) from $3 for $4) AS bytes
            FROM trace_artifacts WHERE locator=$1 AND name=$2`,[key,name,offset,size]);
          if (!rows.length) return;
          yield decoder.decode(rows[0].bytes,{stream:true});
          if (rows[0].bytes.length<size) break;
          offset+=size;
        }
        for (;;) {
          const {rows}=await client.query(`SELECT seq,content FROM trace_output_chunks WHERE locator=$1 AND name=$2 AND seq>$3 ORDER BY seq LIMIT 1`,[key,name,seq]);
          if (!rows.length) break;
          seq=rows[0].seq;
          yield decoder.decode(rows[0].content,{stream:true});
        }
        yield decoder.decode();
      }
      let text='',chars=0;
      for await (const part of secretBlocks(decoded())) {
        chars+=part.length;
        if (text.length<maxChars) text+=part.slice(0,maxChars-text.length);
      }
      return {text,chars,truncated:chars>maxChars};
    });
  }
  async artifact(dir,name,options) {
    return this.archive(options,async client=>{
      const key=this.key(dir);
      const limit=options?.previewBytes ?? null;
      const {rows}=await client.query(`SELECT modified,output_chars,substring(coalesce(convert_to(document::text,'UTF8'),content) from 1 for coalesce($3::int,2147483647)) AS bytes
        FROM trace_artifacts WHERE locator=$1 AND name=$2`,[key,name,limit]);
      if (!rows.length) return;
      const chunks=[rows[0].bytes];
      let remaining=limit===null ? Infinity : limit-chunks[0].length;
      let seq='0';
      while (remaining>0) {
        const part=await client.query(`SELECT seq,substring(content from 1 for $4::int) AS bytes FROM trace_output_chunks
          WHERE locator=$1 AND name=$2 AND seq>$3 ORDER BY seq LIMIT 1`,[key,name,seq,Math.min(remaining,2147483647)]);
        if (!part.rowCount) break;
        const row=part.rows[0];
        chunks.push(row.bytes);
        remaining-=row.bytes.length;
        seq=row.seq;
      }
      return {modified:rows[0].modified,chars:rows[0].output_chars==null ? null : Number(rows[0].output_chars),bytes:Buffer.concat(chunks)};
    });
  }
  async names(dir,options) {
    return (await this.archive(options,client=>client.query('SELECT name FROM trace_artifacts WHERE locator=$1 ORDER BY name',[this.key(dir)]))).rows.map(r=>r.name);
  }
  async has(dir,stream = null) {
    const key = this.key(dir);
    const result = stream ? await this.pool.query('SELECT 1 FROM trace_records WHERE locator=$1 AND stream=$2 AND (typed_seq IS NULL OR typed_seq < -4611686018427387904) LIMIT 1',[key,stream])
      : await this.pool.query('SELECT 1 FROM trace_runs WHERE locator=$1',[key]);
    return !!result.rowCount;
  }
  async directory(dir,after = null,limit = null) {
    return (await this.pool.query(`SELECT run_id AS name,updated_at,created_at FROM trace_runs WHERE parent=$1
      AND run_id ~ '^[A-Za-z0-9][A-Za-z0-9_.-]*$' AND ($2::text IS NULL OR run_id COLLATE "C" < $2) ORDER BY run_id COLLATE "C" DESC LIMIT $3`,[this.key(dir),after,limit])).rows
      .map(row=>({ name:row.name, runDir:path.join(dir,row.name), mtimeMs:new Date(row.updated_at).getTime(), createdAt:new Date(row.created_at).toISOString() }));
  }
  async visit(file,visit,checkpoint = ()=>{},onBytes,options) {
    return this.archive(options,client=>this.scan(client,file,visit,checkpoint,onBytes));
  }
  async scan(client,file,visit,checkpoint,onBytes) {
    const key = this.key(path.dirname(file)), stream = path.basename(file);
    const all = stream === 'events.jsonl';
    // Imported aggregate rows precede typed-only tails. Live writes (NULL
    // typed_seq) belong to both projections. Never infer a missing file.
    const membership = all
      ? `AND (typed_seq IS NULL OR seq <= coalesce((SELECT (counts->>'aggregateEnd')::bigint FROM trace_imports WHERE locator=$1),9223372036854775807))`
      : `AND stream=$3 AND (typed_seq IS NULL OR typed_seq < -4611686018427387904)`;
    const order = all ? 'seq' : 'coalesce(typed_seq,seq)';
    let seq = '-9223372036854775808', count = 0;
    for (;;) {
      checkpoint();
      const { rows } = await client.query(`SELECT ${order} AS seq,stream,record,typed_seq IS NULL AS live,
        seq <= (SELECT (counts->>'aggregateEnd')::bigint FROM trace_imports WHERE locator=$1) AS imported_aggregate,
        octet_length(record::text) AS size FROM trace_records
        WHERE locator=$1 AND ${order}>$2 ${membership} ORDER BY ${order} LIMIT 256`,all ? [key,seq] : [key,seq,stream]);
      checkpoint();
      for (const row of rows) {
        seq = row.seq;
        onBytes?.(row.size);
        if (!all && row.imported_aggregate) delete row.record.stream;
        visit(all && row.live ? {...row.record,stream:row.stream} : row.record);
        count++;
      }
      if (rows.length < 256) return count;
    }
  }
  async read(file,checkpoint,options) {
    const records = [];
    await this.visit(file,record=>records.push(record),checkpoint,undefined,options);
    return records;
  }
  async inventory(dir,providerCutoff = -Infinity,client = this.pool) {
    const { rows } = await client.query(`SELECT locator,updated_at,created_at,revision,terminal,
      coalesce((SELECT sum(octet_length(record::text)) FROM trace_records e WHERE e.locator=r.locator),0)
      + coalesce((SELECT sum(octet_length(content)) FROM trace_output_chunks c WHERE c.locator=r.locator),0)
      + coalesce((SELECT sum(coalesce(octet_length(document::text),octet_length(content))) FROM trace_artifacts a WHERE a.locator=r.locator),0)
      + coalesce(octet_length(terminal::text),0) AS bytes,
      ARRAY(SELECT name FROM trace_artifacts a WHERE a.locator=r.locator AND modified <= $2 AND name ~ '^provider-request-[A-Za-z0-9_.-]+[.]json$') AS expired
      FROM trace_runs r WHERE starts_with(locator,$1)`,[this.key(dir)+'/',Number.isFinite(providerCutoff)?new Date(providerCutoff):null]);
    for (const row of rows) row.bytes = Number(row.bytes) + await childTraceBytes(client,row.locator);
    return rows.map(row=>{
      const run = path.join(this.root,row.locator.slice(this.scope.length+1));
      const mtimeMs = new Date(row.updated_at).getTime();
      // Quota accounts for canonical payload bytes, not indexes, MVCC or shared page overhead.
      return {id:path.relative(dir,run),path:run,revision:row.revision,mtimeMs,latestMs:mtimeMs,updatedAt:new Date(mtimeMs).toISOString(),
        createdAt:new Date(row.created_at).toISOString(),eligible:row.terminal?.terminal === true,logicalBytes:Number(row.bytes),allocatedBytes:Number(row.bytes),
        expiredProviderRequests:row.expired.map(name=>path.join(run,'artifacts',name))};
    }).sort((a,b)=>b.mtimeMs-a.mtimeMs || a.id.localeCompare(b.id));
  }
  async lease(dir) {
    // Use a dedicated session, never pin the last application pool slot.
    const {default:pg} = await import('pg');
    const client = new pg.Client(this.pool.options);
    client.on('error',()=>{});
    try {
      await client.connect();
      const {rows} = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS acquired',[`trace-retention:${this.key(dir)}`]);
      if (!rows[0].acquired) { await client.end(); return {acquired:false}; }
      return {acquired:true,release:()=>client.end()};
    } catch (error) { await client.end().catch(()=>{}); throw error; }
  }
  async prune(dir,plan,cutoff,select,mcpAppStore) {
    return transaction(this.pool, async client => {
      await this.ready(client);
      const runs = select(await this.inventory(dir,cutoff,client));
      const revisions = new Map(plan.traces.map(entry=>[entry.path,entry.revision]));
      const traces = [], providerRequests = [];
      for (const run of runs) {
        if (revisions.get(run.path)!==run.revision) continue;
        const result = await client.query(`DELETE FROM trace_runs WHERE locator=$1 AND revision=$2 AND terminal->>'terminal'='true'`,[this.key(run.path),run.revision]);
        if (result.rowCount) {
          await deleteChildTraces(client,this.key(run.path));
          await mcpAppStore?.removeForTrace(run.path,client);
          traces.push(run.path);
        }
      }
      for (const entry of plan.providerRequests) {
        const { rows } = await client.query(`DELETE FROM trace_artifacts WHERE locator=$1 AND name=ANY($2::text[]) AND modified <= $3
          AND name ~ '^provider-request-[A-Za-z0-9_.-]+[.]json$' RETURNING name`,[this.key(entry.runPath),entry.paths.map(file=>path.basename(file)),new Date(cutoff)]);
        providerRequests.push(...rows.map(row=>path.join(entry.runPath,'artifacts',row.name)));
      }
      return {traces,providerRequests};
    });
  }
  async retention(dir,state) {
    if (state) await this.ready();
    if (state) await this.pool.query(`INSERT INTO trace_retention_state VALUES($1,$2) ON CONFLICT(locator) DO UPDATE SET state=excluded.state`,[this.key(dir),state]);
    else return (await this.pool.query('SELECT state FROM trace_retention_state WHERE locator=$1',[this.key(dir)])).rows[0]?.state ?? null;
    return state;
  }
  async erase(dir) {
    await this.ready();
    await this.pool.query('DELETE FROM trace_runs WHERE starts_with(locator,$1)',[this.key(dir)+'/']);
  }
}

export async function initializeTraceRuntime({pool,state,agents,roots,bindOnly=false}) {
  const defaults = !roots;
  roots ??= [
    ...['traces','operational-traces','test-traces','test-operational-traces'].map(scope=>({scope,root:path.join(state.cacheRoot,scope)})),
    {scope:'mod-conversations',root:path.join(state.runtimeRoot,'mod-conversation-artifacts'),mods:true},
  ];
  if (defaults && state.workspaceRoot) {
    const workspace = path.resolve(state.workspaceRoot);
    const ids = new Set(agents ? (await agents.list({includeDisabled:true})).map(a=>requireAgentId(a.id)) : []);
    const aliases = evidenceAliases(state,ids);
    for (const id of ids) {
      for (const [prefix,layout] of [['agent','traces'],['legacy','cache/traces']]) {
        const scope=`${prefix}:${id}`;
        roots.push({scope,root:path.join(workspace,id,layout)});
        const alias=aliases.get(id);
        if (alias) roots.push({scope,root:path.join(alias,layout),readyScope:JSON.stringify(['configured',scope,alias])});
      }
    }
  }
  // Validate the complete mount plan before importing or binding anything.
  // A more specific mount must never shadow another evidence authority.
  const ordered=roots.map(({root})=>path.resolve(root));
  const planned=new Set(ordered);
  if (planned.size!==ordered.length) throw new Error('subagent_root_conflict');
  for (const root of ordered) {
    for (let dir=path.dirname(root);dir!==path.dirname(dir);dir=path.dirname(dir)) {
      if (planned.has(dir)) throw new Error('subagent_root_conflict');
    }
  }
  const dbs = roots.map(({root,scope,readyScope})=>Object.assign(new TraceDatabase(pool,path.resolve(root),scope),{readyScope}));
  for (const db of dbs) {
    const alias = dbs.find(other=>other.scope===db.scope && other.readyScope);
    if (alias) db.aliasScope=alias.readyScope;
    // Canonical reader mounts follow the same gate as dynamic agents, even
    // when CLI configuration explicitly names a newly registered agent.
    else if (defaults && bindOnly && /^(agent|legacy):/.test(db.scope)) db.readyScope='@workspace-traces';
  }
  function attach() {
    const detach = mount(dbs);
    if (!defaults || !state.workspaceRoot) return detach;
    const workspace = path.resolve(state.workspaceRoot);
    const dynamic = (root,scope)=>Object.assign(new TraceDatabase(pool,root,scope),{checkReady:bindOnly,readyScope:'@workspace-traces'});
    workspaces.set(workspace,[...(workspaces.get(workspace)||[]),dynamic]);
    return ()=>{
      detach();
      const rest=workspaces.get(workspace)?.filter(fn=>fn!==dynamic);
      if (rest?.length) workspaces.set(workspace,rest); else workspaces.delete(workspace);
    };
  }
  if (bindOnly) {
    for (const db of dbs) db.checkReady=true;
    return attach();
  }
  await transaction(pool,async client=>{
    await client.query("SELECT pg_advisory_xact_lock(hashtext('burrow:trace-schema'))");
    await client.query(schema + traceTypedSchema + subagentSchema + childSchema + chunkProvenance + previewSchema);
  });
  for (const [i,db] of dbs.entries()) await importTraceRoot(db,roots[i].mods);
  return attach();
}

export function bindTraceReader({pool,root,scope='traces'}) {
  return mount([new TraceDatabase(pool,path.resolve(root),scope)]);
}

function mount(dbs) {
  for (const db of dbs) mounts.set(db.root,[...(mounts.get(db.root)||[]),db]);
  return () => {
    for (const db of dbs) {
      const next = mounts.get(db.root)?.filter(value=>value!==db);
      if (next?.length) mounts.set(db.root,next); else mounts.delete(db.root);
    }
  };
}

// Use the same scoped suffix for restored receipts and retention. Keep
// the workspace/alias name, layout, optional session and run together.
export function traceLocatorSuffix(root,scope,relative) {
  const parent=path.resolve(root,scope.startsWith('legacy:') ? '../../..' : '../..');
  return path.sep+path.relative(parent,path.join(root,relative));
}

export function traceScopeRoots(pool,scope) {
  const roots=[];
  for (const [root,stack] of mounts) {
    const db=stack.at(-1);
    if (db.pool===pool && db.scope===scope) roots.push(root);
  }
  return roots;
}
