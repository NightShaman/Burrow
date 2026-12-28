import { flatChildren } from './evidence-layout.mjs';
import { evidenceAliases, reserveAliases } from './evidence-workspaces.mjs';
import { childTracePrefix } from './postgres-child-retention.mjs';
import { chunkProvenance } from './postgres-evidence-upgrade.mjs';
import { workItemQueries, importWorkItems } from './postgres-work-items.mjs';
import path from 'node:path';
import { importSources } from './child-import-source.mjs';
import { childSchema } from './postgres-child-schema.mjs';
import { traceDatabase } from './postgres-trace-store.mjs';
import { archiveReadQuery } from './postgres-archive-read.mjs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { AsyncLocalStorage } from 'node:async_hooks';

// Paths select the runtime binding only; moving a workspace must not orphan rows.
const bindings = new Map();
const workspaces = new Map();
const transaction = new AsyncLocalStorage();
export function subagentDatabase(root) {
  if (!root) return null;
  const resolved = path.resolve(root);
  const db = bindings.get(resolved) ?? workspaces.get(path.dirname(resolved))?.(resolved);
  const active = transaction.getStore();
  return active && active.db === db ? active.client : db;
}

export function childTraceKey(id, traceDir) {
  if (!traceDir || path.basename(path.dirname(traceDir)) !== 'subagents') return id;
  let run = path.resolve(traceDir);
  const db = traceDatabase(run);
  // Stop at the run, even when the session itself is named subagents.
  const parts = run.split(path.sep);
  const root = db?.root ?? parts.slice(0,parts.findLastIndex(
    part=>part==='traces' || part==='test-traces')+1).join(path.sep);
  const depth = db && ['traces','test-traces'].includes(db.scope) ? 4 : 2;
  const lineage = [];
  while (path.basename(path.dirname(run)) === 'subagents') {
    if (lineage.length && root && path.relative(root,run).split(path.sep).length <= depth) break;
    lineage.unshift(path.basename(run));
    run = path.dirname(path.dirname(run));
  }
  const standalone = path.basename(run)==='trace' && path.basename(path.dirname(path.dirname(run)))==='subagents';
  const locator = traceDatabase(run)?.key(run) ?? (standalone ? `standalone/${path.basename(path.dirname(run))}` : run);
  return childTracePrefix(locator) + JSON.stringify(lineage);
}

async function chunk(client,scope,id,name,bytes,imported=false) {
  const {rows} = await client.query(`INSERT INTO subagent_chunks(scope,child_id,name,content,imported)
    VALUES($1,$2,$3,$4,$5) RETURNING content`,[scope,id,name,bytes,imported]);
  if (!bytes.equals(rows[0].content)) throw new Error('child_chunk_verification_failed');
}

import { subagentSchema } from './postgres-evidence-schema.mjs';
export { subagentSchema };

async function locked(pool, key, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);
    const value = await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

function store(pool, scope, executor = pool, bindOnly = false, aliasKey = null) {
  async function ready() {
    if (!bindOnly) return;
    if (aliasKey && !(await executor.query(`SELECT 1 FROM subagent_imports s
      JOIN runtime_work_item_imports w USING(scope) WHERE scope=$1 AND s.recursive_verified`,[aliasKey])).rowCount) {
      throw new Error('subagent_import_required');
    }
    // Owner checkpoints are committed together. Only scopes entirely absent
    // after the owner finished the workspace scan can be newly created agents.
    const {rowCount} = await executor.query(`SELECT 1 FROM subagent_imports s
      JOIN runtime_work_item_imports w USING(scope) WHERE scope=$1 AND s.recursive_verified
      UNION ALL SELECT 1 FROM subagent_imports WHERE scope='@workspace-children' AND recursive_verified
        AND starts_with($1,'agent:') AND NOT EXISTS (SELECT FROM subagent_imports WHERE scope=$1)
        AND NOT EXISTS (SELECT FROM runtime_work_item_imports WHERE scope=$1)`,[scope]);
    if (!rowCount) throw new Error('subagent_import_required');
  }
  async function withLock(key,fn) {
    if (executor===pool) return locked(pool,key,fn);
    await executor.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);
    return fn(executor);
  }
  async function guardedLock(key,fn) {
    await ready();
    return withLock(key,client=>transaction.run({db,client:store(pool,scope,client,bindOnly,aliasKey)},fn));
  }
  const query = (sql,...args) => executor.query(sql,[scope,...args]);
  const read = (options,sql,...args) => options ? archiveReadQuery(pool,sql,[scope,...args],options) : query(sql,...args);
  const db = {
    scope,
    workItems: workItemQueries(query, (id,fn)=>guardedLock(JSON.stringify(['work-item',scope,id]),fn),read,ready),
    async artifact(id,name,bytes) {
      await ready();
      await withLock(JSON.stringify(['child-artifact',scope,id,name]),async client=>{
        await client.query('DELETE FROM subagent_chunks WHERE scope=$1 AND child_id=$2 AND name=$3',[scope,id,name]);
        await chunk(client,scope,id,name,bytes);
      });
    },
    outputStream(id,name) {
      const stream = new Writable({write(bytes,encoding,done) {
        ready().then(()=>chunk(executor,scope,id,name,bytes)).then(()=>{stream.bytesWritten+=bytes.length; done();},done);
      }});
      stream.bytesWritten = 0;
      return stream;
    },
    async append(id,stream,event) {
      await ready();
      await query('INSERT INTO subagent_history(scope,child_id,stream,body) VALUES($1,$2,$3,$4)',id,stream,JSON.stringify(event));
    },
    async history(id,stream) {
      return (await query('SELECT body FROM subagent_history WHERE scope=$1 AND child_id=$2 AND stream=$3 ORDER BY seq',id,stream)).rows.map(row=>row.body);
    },
    async results(id) {
      return (await query(`SELECT kind FROM subagent_documents WHERE scope=$1 AND child_id=$2 AND kind LIKE 'artifact:%-result.json'`,id)).rows.map(({kind})=>kind.slice('artifact:'.length));
    },
    lock(id, fn) {
      return guardedLock(JSON.stringify(['subagent',scope,id]),fn);
    },
    async get(id, kind='state', maxBytes=null,options) {
      const result = await read(options,`SELECT body FROM subagent_documents WHERE scope=$1 AND child_id=$2 AND kind=$3
        AND ($4::int IS NULL OR octet_length(body::text)<=$4)`,id,kind,maxBytes);
      return result.rows[0]?.body ?? null;
    },
    async put(id,kind,value) {
      await ready();
      await query(`INSERT INTO subagent_documents(scope,child_id,kind,body) VALUES($1,$2,$3,$4)
        ON CONFLICT(scope,kind,child_id) DO UPDATE SET body=excluded.body,revision=DEFAULT`,id,kind,JSON.stringify(value));
    },
    async record(id, maxBytes=null,options) {
      const {rows} = await read(options,`SELECT CASE WHEN $3::int IS NULL OR octet_length(body::text)<=$3 THEN body END AS body
        FROM subagent_documents WHERE scope=$1 AND child_id=$2 AND kind IN ('state','delegated')
        ORDER BY (kind='state') DESC LIMIT 1`,id,maxBytes);
      return rows[0]?.body ?? null;
    },
    async list(progress,options) {
      return (await read(options,`SELECT d.body AS record, p.body AS progress FROM subagent_documents d
        LEFT JOIN subagent_documents p ON $2 AND p.scope=d.scope AND p.child_id=d.child_id AND p.kind='progress'
        WHERE d.scope=$1 AND d.kind IN ('state','delegated') AND (d.kind='state' OR NOT EXISTS
          (SELECT FROM subagent_documents s WHERE s.scope=d.scope AND s.kind='state' AND s.child_id=d.child_id))`,progress)).rows;
    },
    async generation(options) {
      // A lower sequence number can commit after a higher one.
      return (await read(options,`SELECT count(*) || ':' || coalesce(sum(revision),0) AS generation FROM subagent_documents
        WHERE scope=$1 AND kind IN ('state','delegated')`)).rows[0].generation;
    },
    reader() {
      let after = '', page = [];
      return { close() {}, async readPageEntry(options) {
        if (!page.length) page = (await read(options,`SELECT DISTINCT child_id FROM subagent_documents WHERE scope=$1
          AND kind IN ('state','delegated') AND child_id>$2 ORDER BY child_id LIMIT 64`,after)).rows;
        if (!page.length) return null;
        after = page.shift().child_id;
        return { name:after, isDirectory:()=>true };
      } };
    },
  };
  return db;
}

export function bindSubagentPersistence({pool,dataRoot,bindOnly=false,aliasKey,scope = path.resolve(dataRoot)}) {
  if (!pool || !scope) throw new Error('subagent_binding_required');
  const root = path.resolve(dataRoot);
  const db = store(pool,scope,pool,bindOnly,aliasKey);
  bindings.set(root,db);
  return () => { if (bindings.get(root) === db) bindings.delete(root); };
}

async function importDocument(pool,scope,id,kind,base,file,sources) {
  if (!file.isFile()) throw new Error('invalid_subagent_import_source');
  const bytes = await sources.read(path.join(base,file.name),handle=>handle.readFile());
  const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const value = JSON.parse(text);
  if (kind==='progress' && !Array.isArray(value)) throw new Error(`invalid_subagent_progress:${id}`);
  if (['state','delegated'].includes(kind) && value?.id!==id) throw new Error(`invalid_subagent_${kind}:${id}`);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const args = [scope,id,kind];
  await pool.query(`INSERT INTO subagent_documents(scope,child_id,kind,body,imported_sha)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[...args,text,sha]);
  const {rows} = await pool.query(`SELECT imported_sha,body::text AS source FROM subagent_documents
    WHERE scope=$1 AND child_id=$2 AND kind=$3`,args);
  if (rows[0]?.imported_sha!==sha || rows[0].source!==text) throw new Error(`subagent_import_conflict:${id}:${kind}`);
  return 1;
}

async function importChildTrace(client,scope,id,trace,sources,upgrade) {
  let count = 0;
  for (const item of await sources.entries(trace)) {
    const base = path.join(trace,item.name);
    if (item.name==='subagents') {
      if (!item.isDirectory()) throw new Error('invalid_subagent_directory');
      for (const child of await sources.entries(base)) {
        if (!child.isDirectory()) throw new Error('invalid_subagent_child');
        const dir = path.join(base,child.name);
        count += await importChildTrace(client,scope,childTraceKey(child.name,dir),dir,sources,false);
      }
    }
    if (!upgrade && item.name==='receipt.json') count += await importDocument(client,scope,id,'receipt',trace,item,sources);
    if (!upgrade && ['model-events.jsonl','model-recovery.jsonl'].includes(item.name)) {
      count += await sources.read(base,handle=>importHistory(client,scope,id,handle,item.name));
    }
    if (item.name==='artifacts') {
      for (const file of await sources.entries(base)) {
        if (!file.isFile()) throw new Error('invalid_subagent_artifact');
        if (file.name.endsWith('.json')) {
          if (!upgrade) count += await importDocument(client,scope,id,`artifact:${file.name}`,base,file,sources);
        } else {
          // A different source for the same stream must not be concatenated
          // onto a live capture or replayed as a second imported artifact.
          if ((await client.query(`SELECT 1 FROM subagent_chunks
            WHERE scope=$1 AND child_id=$2 AND name=$3 LIMIT 1`,[scope,id,file.name])).rowCount) {
            throw new Error(`subagent_import_conflict:${id}:${file.name}`);
          }
          await sources.read(path.join(base,file.name),async handle=>{
            let empty = true;
            for await (const bytes of handle.createReadStream({autoClose:false})) {
              await chunk(client,scope,id,file.name,bytes,true);
              empty = false;
            }
            if (empty) await chunk(client,scope,id,file.name,Buffer.alloc(0),true);
          });
          count++;
        }
      }
    }
  }
  return count;
}

async function walkTraces(client,scope,dir,sources,upgraded,depth=0) {
  let count = 0;
  const entries = await sources.entries(dir);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const base = path.join(dir,entry.name);
    // <run>/subagents and <session>/<run named subagents> share a path.
    // Prefer parent evidence; for receipt-only trees distinguish a run's
    // own subagents directory from a collection of child directories.
    const flat = depth===1 && entry.name==='subagents' && await flatChildren(entries,base,sources);
    if (depth < 2 && !flat) {
      count += await walkTraces(client,scope,base,sources,upgraded,depth+1);
    } else if (entry.name==='subagents') {
      for (const child of await sources.entries(base)) {
        if (!child.isDirectory()) throw new Error('invalid_subagent_child');
        const trace = path.join(base,child.name);
        count += await importChildTrace(client,scope,childTraceKey(child.name,trace),trace,sources,upgraded.has(trace));
      }
    }
  }
  return count;
}

// 162 used [session,run,child] for direct children. Move those rows, not
// the potentially older originals, even when the files no longer exist.
async function rekeyDirectChildren(client,scope,root) {
  const upgraded = new Set();
  if (!root) return upgraded;
  const {rows} = await client.query(`SELECT child_id FROM subagent_documents WHERE scope=$1 AND child_id LIKE '[%'
    UNION SELECT child_id FROM subagent_history WHERE scope=$1 AND child_id LIKE '[%'`,[scope]);
  for (const {child_id:old} of rows) {
    const parts = JSON.parse(old);
    if (parts.length!==3 || parts.some(part=>!part || part==='.' || part==='..' || path.basename(part)!==part)) throw new Error('invalid_legacy_child_key');
    const [session,run,id] = parts;
    const trace = path.join(root,session,run,'subagents',id);
    const key = childTraceKey(id,trace);
    for (const table of ['subagent_documents','subagent_history']) {
      await client.query(`UPDATE ${table} SET child_id=$3 WHERE scope=$1 AND child_id=$2`,[scope,old,key]);
    }
    upgraded.add(trace);
  }
  return upgraded;
}

async function importedCount(client,scope) {
    const {rows} = await client.query(`SELECT
      (SELECT count(*) FROM subagent_documents WHERE scope=$1 AND imported_sha IS NOT NULL) +
      (SELECT count(*) FROM subagent_history WHERE scope=$1 AND source_line IS NOT NULL) +
      (SELECT count(DISTINCT (child_id,name)) FROM subagent_chunks WHERE scope=$1 AND imported) AS total`,[scope]);
    return Number(rows[0].total);
}

// Checkpoint each legacy source independently, but import into one agent identity.
function aliasCheckpoint(scope,alias) {
  return alias ? JSON.stringify(['configured',scope,alias]) : null;
}

export async function initializeSubagentPersistence({pool,dataRoot,scope = path.resolve(dataRoot),agentTraceRoot,traceRoots=[],alias}) {
  await ensureSchema(pool);
  await locked(pool,JSON.stringify(['work-item-import',scope]),async client=>{
    const sources = importSources();
    async function importRoot(dataRoot,checkpoint,agentTraceRoot,traceRoots) {
      await importWorkItems(client,scope,dataRoot,sources,checkpoint);
      const prior = (await client.query('SELECT recursive_verified,documents FROM subagent_imports WHERE scope=$1',[checkpoint])).rows[0];
      if (prior?.recursive_verified) return;
      const baseline = checkpoint===scope ? 0 : await importedCount(client,scope);
      const upgraded = await rekeyDirectChildren(client,scope,agentTraceRoot);
      let documents = Number(prior?.documents ?? 0);
      const layouts = {
        subagents: {'subagent.json':'state','tool-progress.json':'progress'},
        'delegated-runs': {'delegated-work.json':'delegated'},
      };
      for (const [folder,files] of Object.entries(layouts)) {
        const dir = path.join(dataRoot,folder);
        for (const child of await sources.entries(dir)) {
          if (!child.isDirectory()) continue;
          const home = path.join(dir,child.name);
          for (const file of await sources.entries(home)) {
            if (!prior && Object.hasOwn(files,file.name)) documents += await importDocument(client,scope,child.name,files[file.name],home,file,sources);
            if (folder==='subagents' && file.name==='trace') {
              documents += await importChildTrace(client,scope,child.name,path.join(home,'trace'),sources,!!prior);
            }
          }
        }
      }
      for (const root of new Set([agentTraceRoot,...traceRoots].filter(Boolean))) documents += await walkTraces(client,scope,root,sources,prior ? upgraded : new Set());
      if (await importedCount(client,scope)!==baseline+documents) throw new Error('subagent_import_count_mismatch');
      await client.query(`INSERT INTO subagent_imports(scope,documents,recursive_verified) VALUES($1,$2,true)
        ON CONFLICT(scope) DO UPDATE SET documents=excluded.documents,recursive_verified=true`,[checkpoint,documents]);
    }
    await importRoot(dataRoot,scope,agentTraceRoot,traceRoots);
    if (alias) await importRoot(alias,aliasCheckpoint(scope,alias),null,
      [path.join(alias,'traces'),path.join(alias,'cache','traces')]);
    await sources.verify();
  });
  return bindSubagentPersistence({pool,dataRoot,scope});
}

async function importHistory(pool,scope,id,handle,stream) {
  let line = 0;
  {
    const decoded = Readable.toWeb(handle.createReadStream({autoClose:false}))
      .pipeThrough(new TextDecoderStream('utf-8',{fatal:true}));
    const lines = createInterface({input:Readable.fromWeb(decoded),crlfDelay:Infinity});
    for await (const source of lines) {
      if (!source.trim()) continue;
      JSON.parse(source);
      const key = [scope,id,stream,++line];
      await pool.query(`INSERT INTO subagent_history(scope,child_id,stream,source_line,body)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[...key,source]);
      const { rows } = await pool.query(`SELECT body::text AS source FROM subagent_history
        WHERE scope=$1 AND child_id=$2 AND stream=$3 AND source_line=$4`,key);
      if (rows[0]?.source!==source) throw new Error(`subagent_history_conflict:${id}:${stream}:${line}`);
    }
  }
  return line;
}

const prepared = new WeakMap();
function ensureSchema(pool) {
  if (!prepared.has(pool)) {
    prepared.set(pool,locked(pool,'burrow:subagent-schema', client => client.query(subagentSchema+childSchema+chunkProvenance))
      .catch(error=>{ prepared.delete(pool); throw error; }));
  }
  return prepared.get(pool);
}

// Install only after all existing roots verify. Future agents have no prior
// files at startup; bind them on first access, before even their first write.
export async function initializeSubagentRuntime({pool,state,agents,bindOnly=false}) {
  const {requireAgentId,resolveRuntimeTracePath} = await import('./config.mjs');
  const workspace = path.resolve(state.workspaceRoot);
  const releases = [];
  const bindNew = dataRoot => {
    const scope = `agent:${requireAgentId(path.basename(dataRoot))}`;
    releases.push(bindSubagentPersistence({pool,bindOnly,dataRoot,scope}));
    return bindings.get(dataRoot);
  };
  const close = () => {
    if (workspaces.get(workspace) === bindNew) workspaces.delete(workspace);
    for (const release of releases) release();
  };
  try {
    const runtimeRoot = path.resolve(state.runtimeRoot);
    const ids = new Set(bindOnly ? [] : (await agents.list({includeDisabled:true})).map(agent=>requireAgentId(agent.id)));
    const aliases = evidenceAliases(state,ids);
    releases.push(reserveAliases(pool,workspace,aliases));
    releases.push(bindOnly ? bindSubagentPersistence({pool,bindOnly,dataRoot:runtimeRoot,scope:'runtime'})
      : await initializeSubagentPersistence({pool,dataRoot:runtimeRoot,scope:'runtime'}));
    for (const id of ids) {
      const dataRoot = path.join(workspace,id);
      const scope = `agent:${id}`;
      const alias = aliases.get(id);
      if (bindOnly) {
        releases.push(bindSubagentPersistence({pool,bindOnly,dataRoot,scope,aliasKey:aliasCheckpoint(scope,alias)}));
      } else {
        const agentTraceRoot = path.dirname(resolveRuntimeTracePath({...state,agentId:id}));
        releases.push(await initializeSubagentPersistence({pool,dataRoot,scope,alias,agentTraceRoot,
          traceRoots:[path.join(dataRoot,'traces'),path.join(dataRoot,'cache','traces'),
            path.dirname(resolveRuntimeTracePath({...state,agentId:id,testIsolation:true}))]}));
      }
      if (alias) {
        const db = bindings.get(dataRoot);
        bindings.set(alias,db);
        releases.push(()=>{ if (bindings.get(alias)===db) bindings.delete(alias); });
      }
    }
    if (!bindOnly) await pool.query(`INSERT INTO subagent_imports(scope,documents,recursive_verified)
      VALUES('@workspace-children',0,true) ON CONFLICT DO NOTHING`);
    workspaces.set(workspace,bindNew);
    return close;
  } catch (error) { close(); throw error; }
}
