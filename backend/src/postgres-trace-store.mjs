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
  async write(dir, { terminal = null, stream, record, artifact } = {}) {
    const key = this.key(dir);
    return transaction(this.pool, async client => {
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
    const { rows } = await client.query(`INSERT INTO trace_artifacts(locator,name,modified,document,content)
      VALUES($1,$2,coalesce($3,clock_timestamp()),$4,$5) RETURNING coalesce(convert_to(document::text,'UTF8'),content) AS saved`,
    [key,name,modified,structured ? data : null,structured ? null : data]);
    if (!bytes.equals(rows[0].saved)) throw new Error('trace_artifact_verification_failed');
  }
  outputStream(file) {
    const key = this.key(path.dirname(path.dirname(file))), name = path.basename(file);
    const output = new Writable({ write: (chunk, encoding, done) => {
      this.pool.query('INSERT INTO trace_output_chunks(locator,name,content) VALUES($1,$2,$3)', [key,name,chunk])
        .then(() => { output.bytesWritten += chunk.length; done(); }, done);
    } });
    output.bytesWritten = 0;
    return output;
  }
  archive(options,operation) {
    return options?.signal || options?.deadline !== undefined ? withArchiveRead(this.pool,operation,options) : operation(this.pool);
  }
  async artifact(dir,name,options) {
    const { rows } = await this.archive(options,client=>client.query(`SELECT modified,coalesce(convert_to(document::text,'UTF8'),content) ||
      coalesce((SELECT string_agg(c.content,''::bytea ORDER BY seq) FROM trace_output_chunks c WHERE c.locator=a.locator AND c.name=a.name),''::bytea) AS bytes
      FROM trace_artifacts a WHERE locator=$1 AND name=$2`, [this.key(dir),name]));
    return rows[0];
  }
  async names(dir,options) {
    return (await this.archive(options,client=>client.query('SELECT name FROM trace_artifacts WHERE locator=$1 ORDER BY name',[this.key(dir)]))).rows.map(r=>r.name);
  }
  async has(dir,stream = null) {
    const key = this.key(dir);
    const result = stream ? await this.pool.query('SELECT 1 FROM trace_records WHERE locator=$1 AND stream=$2 LIMIT 1',[key,stream])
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
    let seq = '0', count = 0;
    for (;;) {
      checkpoint();
      const { rows } = await client.query(`SELECT seq,stream,record,octet_length(record::text) AS size FROM trace_records
        WHERE locator=$1 AND seq>$2 ${all ? '' : 'AND stream=$3'} ORDER BY seq LIMIT 256`,all ? [key,seq] : [key,seq,stream]);
      checkpoint();
      for (const row of rows) {
        seq = row.seq;
        onBytes?.(row.size);
        visit(all ? {...row.record,stream:row.stream} : row.record);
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
  async prune(dir,plan,cutoff,select) {
    return transaction(this.pool, async client => {
      const runs = select(await this.inventory(dir,cutoff,client));
      const revisions = new Map(plan.traces.map(entry=>[entry.path,entry.revision]));
      const traces = [], providerRequests = [];
      for (const run of runs) {
        if (revisions.get(run.path)!==run.revision) continue;
        const result = await client.query(`DELETE FROM trace_runs WHERE locator=$1 AND revision=$2 AND terminal->>'terminal'='true'`,[this.key(run.path),run.revision]);
        if (result.rowCount) traces.push(run.path);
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
    if (state) await this.pool.query(`INSERT INTO trace_retention_state VALUES($1,$2) ON CONFLICT(locator) DO UPDATE SET state=excluded.state`,[this.key(dir),state]);
    else return (await this.pool.query('SELECT state FROM trace_retention_state WHERE locator=$1',[this.key(dir)])).rows[0]?.state ?? null;
    return state;
  }
  async erase(dir) {
    await this.pool.query('DELETE FROM trace_runs WHERE starts_with(locator,$1)',[this.key(dir)+'/']);
  }
}

export async function initializeTraceRuntime({pool,state,agents,roots,bindOnly=false}) {
  const defaults = !roots;
  roots ??= [
    ...['traces','operational-traces','test-traces','test-operational-traces'].map(scope=>({scope,root:path.join(state.cacheRoot,scope)})),
    {scope:'mod-conversations',root:path.join(state.runtimeRoot,'mod-conversation-artifacts'),mods:true},
  ];
  if (defaults && agents) {
    const { requireAgentId } = await import('./config.mjs');
    for (const agent of await agents.list({includeDisabled:true})) {
      const id = requireAgentId(agent.id);
      const data = path.join(state.workspaceRoot,id);
      roots.push({scope:`agent:${id}`,root:path.join(data,'traces')},
        {scope:`legacy:${id}`,root:path.join(data,'cache','traces')});
    }
  }
  const dbs = roots.map(({root,scope})=>new TraceDatabase(pool,path.resolve(root),scope));
  if (bindOnly) return mount(dbs);
  await transaction(pool,async client=>{
    await client.query("SELECT pg_advisory_xact_lock(hashtext('burrow:trace-schema'))");
    await client.query(schema);
  });
  for (const [i,db] of dbs.entries()) await importTraceRoot(db,roots[i].mods);
  return mount(dbs);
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
