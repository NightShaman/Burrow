import { promises as fs, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { withPostgresTransaction as transaction } from './postgres-foundation.mjs';

const streams = new Map(Object.entries({ router:'router.jsonl', model:'model.jsonl', tool:'tool-calls.jsonl', memory:'memory.jsonl', verifier:'verifier.jsonl' }));
const aggregate = 'events.jsonl';
const summaries = ['summary.json','trace.json'];
const known = [aggregate,'events-stream.jsonl',...streams.values()];

async function directory(dir) {
  try {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory()) throw new Error(`trace_import_invalid_directory:${dir}`);
    return await fs.readdir(dir,{withFileTypes:true});
  } catch (error) { if (error.code==='ENOENT') return []; throw error; }
}
async function source(file,read) {
  const handle = await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`trace_import_invalid_file:${file}`);
    const value = await read(handle,stat);
    const end = await fs.lstat(file);
    if (stat.ino!==end.ino || stat.size!==end.size || stat.mtimeMs!==end.mtimeMs) throw new Error(`trace_import_changed:${file}`);
    return value;
  } finally { await handle.close(); }
}
function fingerprint(value) {
  const canonical = JSON.stringify(value,(_,item)=>item && typeof item==='object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item);
  return createHash('sha256').update(canonical).digest('hex');
}

async function importRun(db,dir,files) {
  const key = db.key(dir);
  await transaction(db.pool,async client=>{
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`trace:${key}`]);
    if ((await client.query('SELECT 1 FROM trace_imports WHERE locator=$1',[key])).rowCount) return;
    const counts = {records:0,artifacts:0,duplicates:0};
    const stat = await fs.stat(dir);
    let latest = 0;
    let terminal = null;
    if (files.includes('terminal.json')) await source(path.join(dir,'terminal.json'),async (file,info)=>{
      terminal = await file.readFile('utf8');
      if (typeof JSON.parse(terminal)?.terminal !== 'boolean') throw new Error('trace_terminal_invalid');
      latest = info.mtimeMs;
    });
    const run = await client.query(`INSERT INTO trace_runs(locator,parent,run_id,created_at,terminal) VALUES($1,$2,$3,$4,$5) RETURNING terminal::text AS saved`,
      [key,db.key(path.dirname(dir)),path.basename(dir),stat.birthtime,terminal]);
    if (run.rows[0].saved!==terminal) throw new Error('trace_terminal_verification_failed');
    // Each aggregate occurrence cancels at most one stream occurrence. A
    // writer can die between appends; never discard a stream-only tail.
    const occurrences = new Map();
    const batch = [];
    let bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const {rows} = await client.query(`INSERT INTO trace_records(locator,stream,record)
        SELECT $1,stream,body::json FROM unnest($2::text[],$3::text[]) AS source(stream,body)
        RETURNING stream,record::text AS body`,[key,batch.map(x=>x.stream),batch.map(x=>x.body)]);
      if (rows.length!==batch.length || rows.some((r,i)=>r.stream!==batch[i].stream || r.body!==batch[i].body)) throw new Error('trace_record_verification_failed');
      counts.records += rows.length;
      batch.length=0;
      bytes=0;
    };
    for (const name of known.filter(name=>files.includes(name))) {
      await source(path.join(dir,name),async (file,info)=>{
        latest=Math.max(latest,info.mtimeMs);
        for await (const line of file.readLines({autoClose:false})) {
          if (!line.trim()) continue;
          const record=JSON.parse(line);
          if (!record || Array.isArray(record) || typeof record!=='object') throw new Error(`trace_record_invalid:${dir}/${name}`);
          const stream=name===aggregate ? record.stream || streams.get(record.type) || 'events-stream.jsonl' : name;
          if (typeof stream!=='string') throw new Error('trace_stream_invalid');
          if (name===aggregate) delete record.stream;
          const hash=fingerprint([stream,record]);
          const n=occurrences.get(hash)||0;
          if (name===aggregate) occurrences.set(hash,n+1);
          else if (n) { occurrences.set(hash,n-1); counts.duplicates++; continue; }
          const body=JSON.stringify(record);
          batch.push({stream,body});
          bytes+=Buffer.byteLength(body);
          if (bytes>=1024*1024 || batch.length>=512) await flush();
        }
      });
    }
    await flush();
    for (const name of summaries.filter(name=>files.includes(name))) {
      await source(path.join(dir,name),async (file,info)=>{
        latest=Math.max(latest,info.mtimeMs);
        await db.put(client,key,{name:`./${name}`,bytes:await file.readFile(),modified:info.mtime});
        counts.artifacts++;
      });
    }
    const artifacts=path.join(dir,'artifacts');
    for (const entry of await directory(artifacts)) {
      if (!entry.isFile()) throw new Error(`trace_import_invalid_artifact:${artifacts}/${entry.name}`);
      await source(path.join(artifacts,entry.name),async (file,info)=>{
        latest=Math.max(latest,info.mtimeMs);
        const metadata = {name:entry.name,modified:info.mtime};
        if (entry.name.endsWith('.json')) {
          await db.put(client,key,{...metadata,bytes:await file.readFile()});
        } else {
          // Shell captures may exceed a single PostgreSQL field. Verify and
          // persist incrementally without assembling the output in memory.
          await db.put(client,key,{...metadata,bytes:Buffer.alloc(0)});
          let received=0;
          for await (const chunk of file.createReadStream({autoClose:false,highWaterMark:1024*1024})) {
            const {rows}=await client.query('INSERT INTO trace_output_chunks(locator,name,content) VALUES($1,$2,$3) RETURNING content',[key,entry.name,chunk]);
            if (!rows[0].content.equals(chunk)) throw new Error('trace_output_verification_failed');
            received+=chunk.length;
          }
          if (received!==info.size) throw new Error('trace_output_length_mismatch');
        }
        counts.artifacts++;
      });
    }
    await client.query('UPDATE trace_runs SET updated_at=$2 WHERE locator=$1',[key,new Date(latest || stat.mtimeMs)]);
    const check = await client.query(`SELECT (SELECT count(*) FROM trace_records WHERE locator=$1) AS records,
      (SELECT count(*) FROM trace_artifacts WHERE locator=$1) AS artifacts`,[key]);
    if (+check.rows[0].records!==counts.records || +check.rows[0].artifacts!==counts.artifacts) throw new Error('trace_import_count_mismatch');
    await client.query('INSERT INTO trace_imports(locator,counts) VALUES($1,$2)',[key,counts]);
  });
}

export async function importTraceRoot(db,mods) {
  if ((await db.pool.query('SELECT 1 FROM trace_imports WHERE locator=$1',[db.scope])).rowCount) return;
  let runs=0;
  async function walk(dir,depth=0) {
    const entries=await directory(dir);
    const files=entries.map(e=>e.name);
    const stream = entries.some(e=>e.isFile() && (known.includes(e.name)||summaries.includes(e.name)||e.name==='terminal.json'));
    const artifactOnly = entries.some(e=>e.name==='artifacts' && e.isDirectory())
      && (depth>=4 || db.scope.endsWith('operational-traces'));
    if (depth && (stream || artifactOnly) && (!mods || depth>=4)) {
      await importRun(db,dir,files);
      runs++;
      return; // nested child evidence is owned by subagent persistence
    }
    for (const entry of entries) {
      if (mods && depth===2 && entry.name!=='traces') continue;
      if (entry.isDirectory()) await walk(path.join(dir,entry.name),depth+1);
      if (entry.isFile() && entry.name.endsWith('.retention-state.json')) await state(path.join(dir,entry.name));
    }
  }
  async function state(file) {
    await source(file,async handle=>{
      const raw=await handle.readFile('utf8');
      const key=db.key(file.slice(0,-'.retention-state.json'.length));
      const {rows}=await db.pool.query(`INSERT INTO trace_retention_state VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING state::text AS saved`,[key,raw]);
      if (rows.length && rows[0].saved!==raw) throw new Error('trace_state_verification_failed');
    });
  }
  await walk(db.root);
  await state(`${db.root}.retention-state.json`).catch(error=>{if (error.code!=='ENOENT') throw error;});
  await db.pool.query('INSERT INTO trace_imports(locator,counts) VALUES($1,$2) ON CONFLICT DO NOTHING',[db.scope,{runs}]);
}
