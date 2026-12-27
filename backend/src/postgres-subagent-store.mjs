import { workItemQueries, importWorkItems } from './postgres-work-items.mjs';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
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

// User-selected child IDs may recur under distinct parent traces. Scope
// nested receipts to the parent session/run, independent of cache location.
export function childTraceKey(id, traceDir) {
  if (!traceDir || path.basename(path.dirname(traceDir)) !== 'subagents') return id;
  const run = path.dirname(path.dirname(traceDir));
  return JSON.stringify([path.basename(path.dirname(run)),path.basename(run),id]);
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

function store(pool, scope, executor = pool) {
  const query = (sql,...args) => executor.query(sql,[scope,...args]);
  const db = {
    scope,
    workItems: workItemQueries(query, (id, fn) =>
      locked(pool, JSON.stringify(['work-item',scope,id]), client =>
        transaction.run({ db, client:store(pool,scope,client) },fn))),
    async append(id,stream,event) {
      await query('INSERT INTO subagent_history(scope,child_id,stream,body) VALUES($1,$2,$3,$4)',id,stream,JSON.stringify(event));
    },
    async history(id,stream) {
      return (await query('SELECT body FROM subagent_history WHERE scope=$1 AND child_id=$2 AND stream=$3 ORDER BY seq',id,stream)).rows.map(row=>row.body);
    },
    async results(id) {
      return (await query(`SELECT kind FROM subagent_documents WHERE scope=$1 AND child_id=$2 AND kind LIKE 'artifact:%-result.json'`,id)).rows.map(({kind})=>kind.slice('artifact:'.length));
    },
    lock(id, fn) {
      return locked(pool, JSON.stringify(['subagent',scope,id]), client =>
        transaction.run({ db, client:store(pool,scope,client) },fn));
    },
    async get(id, kind='state', maxBytes=null) {
      const result = await query(`SELECT body FROM subagent_documents WHERE scope=$1 AND child_id=$2 AND kind=$3
        AND ($4::int IS NULL OR octet_length(body::text)<=$4)`,id,kind,maxBytes);
      return result.rows[0]?.body ?? null;
    },
    async put(id,kind,value) {
      await query(`INSERT INTO subagent_documents(scope,child_id,kind,body) VALUES($1,$2,$3,$4)
        ON CONFLICT(scope,kind,child_id) DO UPDATE SET body=excluded.body,revision=DEFAULT`,id,kind,JSON.stringify(value));
    },
    async record(id, maxBytes=null) {
      const {rows} = await query(`SELECT CASE WHEN $3::int IS NULL OR octet_length(body::text)<=$3 THEN body END AS body
        FROM subagent_documents WHERE scope=$1 AND child_id=$2 AND kind IN ('state','delegated')
        ORDER BY (kind='state') DESC LIMIT 1`,id,maxBytes);
      return rows[0]?.body ?? null;
    },
    async list(progress) {
      return (await query(`SELECT d.body AS record, p.body AS progress FROM subagent_documents d
        LEFT JOIN subagent_documents p ON $2 AND p.scope=d.scope AND p.child_id=d.child_id AND p.kind='progress'
        WHERE d.scope=$1 AND d.kind IN ('state','delegated') AND (d.kind='state' OR NOT EXISTS
          (SELECT FROM subagent_documents s WHERE s.scope=d.scope AND s.kind='state' AND s.child_id=d.child_id))`,progress)).rows;
    },
    async generation() {
      // A lower sequence number can commit after a higher one.
      return (await query(`SELECT count(*) || ':' || coalesce(sum(revision),0) AS generation FROM subagent_documents
        WHERE scope=$1 AND kind IN ('state','delegated')`)).rows[0].generation;
    },
    reader() {
      let after = '', page = [];
      return { close() {}, async read() {
        if (!page.length) page = (await query(`SELECT DISTINCT child_id FROM subagent_documents WHERE scope=$1
          AND kind IN ('state','delegated') AND child_id>$2 ORDER BY child_id LIMIT 64`,after)).rows;
        if (!page.length) return null;
        after = page.shift().child_id;
        return { name:after, isDirectory:()=>true };
      } };
    },
  };
  return db;
}

export function bindSubagentPersistence({pool,dataRoot,scope = path.resolve(dataRoot)}) {
  if (!pool || !scope) throw new Error('subagent_binding_required');
  const root = path.resolve(dataRoot);
  const db = store(pool,scope);
  bindings.set(root,db);
  return () => { if (bindings.get(root) === db) bindings.delete(root); };
}

async function entries(dir) {
  try { return await fs.readdir(dir,{withFileTypes:true}); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function importDocument(pool,scope,id,kind,base,file) {
  if (!file.isFile()) throw new Error('invalid_subagent_import_source');
  const bytes = await fs.readFile(path.join(base,file.name));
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

async function importChildTrace(pool,scope,id,trace) {
  let count = 0;
  for (const item of await entries(trace)) {
    if (item.name==='receipt.json') count += await importDocument(pool,scope,id,'receipt',trace,item);
    if (['model-events.jsonl','model-recovery.jsonl'].includes(item.name)) {
      if (!item.isFile()) throw new Error('invalid_subagent_history_source');
      count += await importHistory(pool,scope,id,trace,item.name);
    }
    if (item.name==='artifacts' && item.isDirectory()) {
      const base = path.join(trace,'artifacts');
      for (const file of await entries(base)) {
        if (file.name.endsWith('.json')) count += await importDocument(pool,scope,id,`artifact:${file.name}`,base,file);
      }
    }
  }
  return count;
}

// The normal spawn path nests child traces below each session/run. Standalone
// workers and Mod minions instead use <dataRoot>/subagents/<id>/trace.
async function* nestedChildren(root) {
  for (const session of await entries(root)) {
    if (!session.isDirectory()) continue;
    for (const run of await entries(path.join(root,session.name))) {
      if (!run.isDirectory()) continue;
      const base = path.join(root,session.name,run.name,'subagents');
      for (const child of await entries(base)) {
        if (child.isDirectory()) yield [child.name,path.join(base,child.name)];
      }
    }
  }
}

// One committed child document is one restart checkpoint. Never replace a
// newer runtime value with a preserved source after a successful cutover.
export async function initializeSubagentPersistence({pool,dataRoot,scope = path.resolve(dataRoot),agentTraceRoot}) {
  await ensureSchema(pool);
  await locked(pool, JSON.stringify(['work-item-import',scope]), client => importWorkItems(client,scope,dataRoot));
  if (!(await pool.query('SELECT 1 FROM subagent_imports WHERE scope=$1',[scope])).rowCount) {
    let documents = 0;
    const layouts = {
      subagents: {'subagent.json':'state','tool-progress.json':'progress'},
      'delegated-runs': {'delegated-work.json':'delegated'},
    };
    for (const [folder,files] of Object.entries(layouts)) {
      const dir = path.join(dataRoot,folder);
      for (const child of await entries(dir)) {
        if (!child.isDirectory()) continue;
        const home = path.join(dir,child.name);
        for (const file of await entries(home)) {
          if (Object.hasOwn(files,file.name)) documents += await importDocument(pool,scope,child.name,files[file.name],home,file);
          if (folder==='subagents' && file.name==='trace' && file.isDirectory()) {
            documents += await importChildTrace(pool,scope,child.name,path.join(home,'trace'));
          }
        }
      }
    }
    if (agentTraceRoot) {
      for await (const [id,trace] of nestedChildren(agentTraceRoot)) documents += await importChildTrace(pool,scope,childTraceKey(id,trace),trace);
    }
    const {rows} = await pool.query(`SELECT
      (SELECT count(*) FROM subagent_documents WHERE scope=$1 AND imported_sha IS NOT NULL) +
      (SELECT count(*) FROM subagent_history WHERE scope=$1 AND source_line IS NOT NULL) AS total`,[scope]);
    if (Number(rows[0].total)!==documents) throw new Error('subagent_import_count_mismatch');
    await pool.query('INSERT INTO subagent_imports(scope,documents) VALUES($1,$2) ON CONFLICT DO NOTHING',[scope,documents]);
  }
  return bindSubagentPersistence({pool,dataRoot,scope});
}

async function importHistory(pool,scope,id,trace,stream) {
  const handle = await fs.open(path.join(trace,stream));
  let line = 0;
  try {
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
  } finally { await handle.close(); }
  return line;
}

const prepared = new WeakMap();
function ensureSchema(pool) {
  if (!prepared.has(pool)) {
    prepared.set(pool,locked(pool,'burrow:subagent-schema', client => client.query(subagentSchema))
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
    releases.push(bindSubagentPersistence({pool,dataRoot,scope}));
    return bindings.get(dataRoot);
  };
  const close = () => {
    if (workspaces.get(workspace) === bindNew) workspaces.delete(workspace);
    for (const release of releases) release();
  };
  try {
    if (bindOnly) {
      releases.push(bindSubagentPersistence({pool,dataRoot:state.runtimeRoot,scope:'runtime'}));
      workspaces.set(workspace,bindNew);
      return close;
    }
    releases.push(await initializeSubagentPersistence({pool,dataRoot:state.runtimeRoot,scope:'runtime'}));
    const ids = new Set((await agents.list({includeDisabled:true})).map(agent=>requireAgentId(agent.id)));
    for (const id of ids) {
      const dataRoot = path.join(workspace,id);
      const agentTraceRoot = path.dirname(resolveRuntimeTracePath({...state,agentId:id}));
      releases.push(await initializeSubagentPersistence({pool,dataRoot,scope:`agent:${id}`,agentTraceRoot}));
    }
    workspaces.set(workspace,bindNew);
    return close;
  } catch (error) { close(); throw error; }
}
