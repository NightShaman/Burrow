import { flatChildren } from './evidence-layout.mjs';
import { promises as fs, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { withPostgresTransaction as transaction } from './postgres-foundation.mjs';

const streams = new Map(Object.entries({ router:'router.jsonl', model:'model.jsonl', tool:'tool-calls.jsonl', memory:'memory.jsonl', verifier:'verifier.jsonl' }));
const aggregate = 'events.jsonl';
const textSummary = name => /(?:summary|answer|result|final).*\.(?:md|txt)$/iu.test(name);
const summaryFile = name => textSummary(name) || (
  /\.(?:jsonl?|ndjson)$/iu.test(name) && !known.includes(name) && name!=='terminal.json' && !name.endsWith('.retention-state.json')
);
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
const decode = bytes => new TextDecoder('utf-8',{fatal:true}).decode(bytes);
async function jsonBytes(file) {
  const bytes = await file.readFile();
  decode(bytes);
  return bytes;
}

// Match Proof's trim/split/filter behavior, including an unterminated last
// record and a CR-only interior line. Never repair malformed UTF-8.
async function* lines(file) {
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let pending = null, whitespace = false;
  const parts = [];
  async function* split() {
    for await (const bytes of file.createReadStream({autoClose:false})) {
      const text = decoder.decode(bytes,{stream:true});
      let start = 0;
      for (let end; (end=text.indexOf('\n',start))!==-1; start=end+1) {
        parts.push(text.slice(start,end));
        yield parts.join('');
        parts.length = 0;
      }
      parts.push(text.slice(start));
    }
    parts.push(decoder.decode());
    yield parts.join('');
  }
  for await (let line of split()) {
    if (pending===null) line=line.trimStart();
    if (!line) continue;
    if (!line.trim()) { whitespace=true; continue; }
    if (whitespace) throw new SyntaxError('trace_interior_whitespace');
    if (pending!==null) yield pending;
    pending=line;
  }
  if (pending!==null) yield pending.trimEnd();
}

function fingerprint(value) {
  const canonical = JSON.stringify(value,(_,item)=>item && typeof item==='object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item);
  return createHash('sha256').update(canonical).digest('hex');
}

// Schema 162 stored aggregate order only. Reconstruct positions from the
// original typed files without replaying a pruned run or rewriting live rows.
async function repairOrder(client,key,dir,files,counts) {
  if (!counts.records || (counts.labels && counts.ordered && counts.aggregateEnd != null)) return;
  const queues = new Map();
  // 163 already populated typed_seq but did not record aggregate membership.
  // Restore explicit labels from the original, never the inferred storage key.
  let aggregateEnd='0';
  const aggregateRows=[];
  if (files.includes(aggregate)) await source(path.join(dir,aggregate),async file=>{
    for await (const line of lines(file)) {
      const {stream,...record}=JSON.parse(line);
      aggregateRows.push({stream,hash:fingerprint([stream || streams.get(record.type) || 'events-stream.jsonl',record])});
    }
  });
  let after='0', remaining=counts.records, index=0;
  while (remaining>0) {
    const {rows}=await client.query(`SELECT seq,stream,record,typed_seq FROM trace_records
      WHERE locator=$1 AND seq>$2 ORDER BY seq LIMIT $3`,[key,after,Math.min(remaining,256)]);
    if (!rows.length) return; // retention removed the source run
    const labelled=[], bodies=[];
    for (const {seq,stream,record} of rows) {
      const body={...record};
      if (index<aggregateRows.length) delete body.stream;
      const hash=fingerprint([stream,body]);
      if (!queues.has(hash)) queues.set(hash,[]);
      queues.get(hash).push(seq);
      after=seq;
      if (index<aggregateRows.length) {
        const original=aggregateRows[index++];
        if (original.hash!==hash) throw new Error(`trace_upgrade_source_changed:${key}/${aggregate}`);
        aggregateEnd=seq;
        if (original.stream!==undefined) {
          labelled.push(seq); bodies.push(JSON.stringify({...record,stream:original.stream}));
        }
      }
    }
    if (labelled.length) await client.query(`UPDATE trace_records r SET record=m.body::json
      FROM unnest($2::bigint[],$3::text[]) AS m(seq,body)
      WHERE r.locator=$1 AND r.seq=m.seq`,[key,labelled,bodies]);
    remaining-=rows.length;
  }
  for (const queue of queues.values()) queue.reverse();
  let position=-(1n<<63n);
  const ids=[], positions=[];
  const flush=async()=>{
    if (!ids.length) return;
    const result=await client.query(`UPDATE trace_records r SET typed_seq=m.pos
      FROM unnest($2::bigint[],$3::bigint[]) AS m(seq,pos)
      WHERE r.locator=$1 AND r.seq=m.seq`,[key,ids,positions]);
    if (result.rowCount!==ids.length) throw new Error('trace_upgrade_order_mismatch');
    ids.length=positions.length=0;
  };
  for (const name of known.filter(n=>n!==aggregate && files.includes(n))) {
    await source(path.join(dir,name),async file=>{
      for await (const line of lines(file)) {
        const seq=queues.get(fingerprint([name,JSON.parse(line)]))?.pop();
        if (!seq) throw new Error(`trace_upgrade_source_changed:${key}/${name}`);
        ids.push(seq); positions.push(String(++position));
        if (ids.length>=512) await flush();
      }
    });
  }
  await flush();
  if (index!==aggregateRows.length || [...queues.values()].some(q=>q.some(seq=>BigInt(seq)>BigInt(aggregateEnd)))) throw new Error('trace_upgrade_count_mismatch');
  await client.query(`UPDATE trace_records SET typed_seq=-4611686018427387904
    WHERE locator=$1 AND seq<=$2 AND typed_seq IS NULL`,[key,after]);
  await client.query('UPDATE trace_imports SET counts=$2 WHERE locator=$1',[key,{...counts,labels:true,ordered:true,aggregateEnd}]);
}

// Backfill count metadata once, streaming old captures a chunk at a time.
async function backfillLengths(db) {
  for (;;) {
    const {rows}=await db.pool.query(`SELECT locator,name,coalesce(content,convert_to(document::text,'UTF8')) AS bytes
      FROM trace_artifacts WHERE output_chars IS NULL AND starts_with(locator,$1) LIMIT 1`,[db.scope+'/']);
    if (!rows.length) return;
    const {locator,name,bytes}=rows[0];
    const decoder=new TextDecoder('utf8',{ignoreBOM:true});
    let chars=decoder.decode(bytes,{stream:true}).length, seq='0';
    for (;;) {
      const part=await db.pool.query(`SELECT seq,content FROM trace_output_chunks
        WHERE locator=$1 AND name=$2 AND seq>$3 ORDER BY seq LIMIT 1`,[locator,name,seq]);
      if (!part.rowCount) break;
      seq=part.rows[0].seq;
      chars+=decoder.decode(part.rows[0].content,{stream:true}).length;
    }
    await db.pool.query('UPDATE trace_artifacts SET output_chars=$3 WHERE locator=$1 AND name=$2 AND output_chars IS NULL',[locator,name,chars+decoder.decode().length]);
  }
}

async function summaryBytes(file,name) {
  if (!textSummary(name)) return jsonBytes(file);
  const bytes=await file.readFile();
  decode(bytes); // reject malformed text before checkpointing
  return bytes;
}

async function importRun(db,dir,files) {
  const key = db.key(dir);
  await transaction(db.pool,async client=>{
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`trace:${key}`]);
    const prior=(await client.query('SELECT i.counts, r.created_at > i.verified_at AS reused FROM trace_imports i LEFT JOIN trace_runs r USING(locator) WHERE i.locator=$1',[key])).rows[0];
    if (prior) {
      if ((prior.counts.sourceScope ?? db.scope)!==(db.readyScope ?? db.scope)) throw new Error(`trace_source_conflict:${key}`);
      // The checkpoint survives retention. A later occurrence at this locator
      // must never inherit either stream labels or files from its predecessor.
      if (prior.reused !== false) return;
      await repairOrder(client,key,dir,files,prior.counts);
      // Older imports skipped root text. Do not resurrect a retained-away run.
      for (const name of files.filter(summaryFile)) {
        const missing=await client.query(`SELECT 1 FROM trace_runs WHERE locator=$1 AND NOT EXISTS
          (SELECT 1 FROM trace_artifacts WHERE locator=$1 AND name=$2)`,[key,`./${name}`]);
        if (missing.rowCount) await source(path.join(dir,name),async (file,info)=>{
          await db.put(client,key,{name:`./${name}`,bytes:await summaryBytes(file,name),modified:info.mtime});
          await client.query(`UPDATE trace_imports SET counts=jsonb_set(counts::jsonb,'{artifacts}',to_jsonb(coalesce((counts->>'artifacts')::int,0)+1)) WHERE locator=$1`,[key]);
        });
      }
      return;
    }
    const counts = {records:0,artifacts:0,duplicates:0,labels:true,ordered:true,aggregateEnd:'0'};
    if (db.readyScope) counts.sourceScope=db.readyScope;
    const stat = await fs.stat(dir);
    let latest = 0;
    let terminal = null;
    if (files.includes('terminal.json')) await source(path.join(dir,'terminal.json'),async (file,info)=>{
      terminal = decode(await file.readFile());
      if (typeof JSON.parse(terminal)?.terminal !== 'boolean') throw new Error('trace_terminal_invalid');
      latest = info.mtimeMs;
    });
    const run = await client.query(`INSERT INTO trace_runs(locator,parent,run_id,created_at,terminal) VALUES($1,$2,$3,$4,$5) RETURNING terminal::text AS saved`,
      [key,db.key(path.dirname(dir)),path.basename(dir),stat.birthtime,terminal]);
    if (run.rows[0].saved!==terminal) throw new Error('trace_terminal_verification_failed');
    // Each aggregate occurrence cancels at most one stream occurrence. A
    // writer can die between appends; never discard a stream-only tail.
    const occurrences = new Map();
    // seq is aggregate order. The lower negative range records explicit
    // typed order, then unmatched aggregate rows, then positive live writes.
    let typedOrder = -(1n<<63n), aggregateOrder = -(1n<<62n);
    const batch = [], matches = [];
    let bytes = 0;
    const flush = async () => {
      if (matches.length) {
        const result = await client.query(`UPDATE trace_records r SET typed_seq=m.position
          FROM unnest($2::bigint[],$3::bigint[]) AS m(seq,position)
          WHERE r.locator=$1 AND r.seq=m.seq`,[key,matches.map(x=>x.seq),matches.map(x=>x.position)]);
        if (result.rowCount!==matches.length) throw new Error('trace_match_verification_failed');
        matches.length=0;
      }
      if (!batch.length) return;
      const {rows} = await client.query(`INSERT INTO trace_records(locator,stream,record,typed_seq)
        SELECT $1,stream,body::json,position FROM unnest($2::text[],$3::text[],$4::bigint[]) WITH ORDINALITY
          AS source(stream,body,position,ordinal) ORDER BY ordinal
        RETURNING seq,stream,record::text AS body,typed_seq`,[key,batch.map(x=>x.stream),batch.map(x=>x.body),batch.map(x=>x.position)]);
      if (rows.length!==batch.length) throw new Error('trace_record_verification_failed');
      for (const [i,row] of rows.entries()) {
        const item=batch[i];
        if (row.stream!==item.stream || row.body!==item.body || String(row.typed_seq)!==item.position) throw new Error('trace_record_verification_failed');
        if (item.hash) {
          counts.aggregateEnd=row.seq;
          const queue=occurrences.get(item.hash) ?? {seqs:[],next:0};
          queue.seqs.push(row.seq);
          occurrences.set(item.hash,queue);
        }
      }
      counts.records += rows.length;
      batch.length=0;
      bytes=0;
    };
    for (const name of known.filter(name=>files.includes(name))) {
      await source(path.join(dir,name),async (file,info)=>{
        latest=Math.max(latest,info.mtimeMs);
        for await (const line of lines(file)) {
          const record=JSON.parse(line);
          if (!record || Array.isArray(record) || typeof record!=='object') throw new Error(`trace_record_invalid:${dir}/${name}`);
          const stream=name===aggregate ? record.stream || streams.get(record.type) || 'events-stream.jsonl' : name;
          if (typeof stream!=='string') throw new Error('trace_stream_invalid');
          const body=JSON.stringify(record);
          if (name===aggregate) delete record.stream;
          const hash=fingerprint([stream,record]);
          const position = String(name===aggregate ? ++aggregateOrder : ++typedOrder);
          const queue = name!==aggregate && occurrences.get(hash);
          if (queue) {
            matches.push({seq:queue.seqs[queue.next++],position});
            if (queue.next===queue.seqs.length) occurrences.delete(hash);
            counts.duplicates++;
            if (matches.length>=512) await flush();
            continue;
          }
          batch.push({stream,body,position,hash:name===aggregate ? hash : null});
          bytes+=Buffer.byteLength(body);
          if (bytes>=1024*1024 || batch.length>=512) await flush();
        }
      });
      await flush();
    }
    for (const name of files.filter(summaryFile)) {
      await source(path.join(dir,name),async (file,info)=>{
        latest=Math.max(latest,info.mtimeMs);
        await db.put(client,key,{name:`./${name}`,bytes:await summaryBytes(file,name),modified:info.mtime});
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
          await db.put(client,key,{...metadata,bytes:await jsonBytes(file)});
        } else {
          // Shell captures may exceed a single PostgreSQL field. Verify and
          // persist incrementally without assembling the output in memory.
          await db.put(client,key,{...metadata,bytes:Buffer.alloc(0)});
          const decoder=new TextDecoder('utf8',{ignoreBOM:true});
          let received=0,chars=0;
          for await (const chunk of file.createReadStream({autoClose:false,highWaterMark:1024*1024})) {
            const {rows}=await client.query('INSERT INTO trace_output_chunks(locator,name,content) VALUES($1,$2,$3) RETURNING content',[key,entry.name,chunk]);
            if (!rows[0].content.equals(chunk)) throw new Error('trace_output_verification_failed');
            received+=chunk.length;
            chars+=decoder.decode(chunk,{stream:true}).length;
          }
          await client.query('UPDATE trace_artifacts SET output_chars=$3 WHERE locator=$1 AND name=$2',[key,entry.name,chars+decoder.decode().length]);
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
  const prior=(await db.pool.query('SELECT counts FROM trace_imports WHERE locator=$1',[db.readyScope ?? db.scope])).rows[0];
  if (prior?.counts?.version===164 && prior.counts.labels && prior.counts.viewer) return;
  await backfillLengths(db);
  let runs=0;
  async function walk(dir,depth=0) {
    const entries=await directory(dir);
    const files=entries.filter(e=>!e.isDirectory()).map(e=>e.name);
    const stream = files.some(name=>known.includes(name)||textSummary(name)||['summary.json','trace.json','terminal.json'].includes(name));
    // A session or run may itself be called 'artifacts'. A container with
    // nested directories is not an artifact-only leaf.
    const candidates = !stream && depth && (!mods || depth>=4)
      && entries.some(e=>e.name==='artifacts' && e.isDirectory())
      && !entries.some(e=>e.isDirectory() && !['artifacts','subagents'].includes(e.name))
      ? await directory(path.join(dir,'artifacts')) : [];
    // At the canonical run depth, even a file named summary.json is an
    // artifact. Above it, that name can identify a run named artifacts.
    const runDepth = db.scope.endsWith('operational-traces') ? 1 : /^(agent|legacy):/.test(db.scope) ? 2 : 4;
    const artifactOnly = candidates.length>0 && candidates.every(e=>e.isFile() &&
      (depth>=runDepth || (!known.includes(e.name) && !textSummary(e.name) && !['summary.json','trace.json'].includes(e.name) && e.name!=='terminal.json')));
    // A standalone viewer record can be the only evidence. Do not let
    // arbitrary container metadata hide descendant runs.
    const childCollection = depth && entries.some(e=>e.isDirectory() && e.name==='subagents') &&
      (depth>=runDepth || (depth===runDepth-1 && await flatChildren(entries,path.join(dir,'subagents'),{entries:directory})));
    const container = entries.some(e=>e.isDirectory() &&
      !(e.name==='subagents' && childCollection) && !(e.name==='artifacts' && (artifactOnly || !candidates.length)));
    const viewerOnly = files.some(summaryFile) && !container;
    if (depth && (stream || (artifactOnly && !container) || viewerOnly) && (!mods || depth>=4)) {
      await importRun(db,dir,files);
      runs++;
      return; // nested child evidence is owned by subagent persistence
    }
    for (const entry of entries) {
      if (mods && depth===2 && entry.name!=='traces') continue;
      if (entry.name==='subagents' && childCollection) continue;
      if (entry.isDirectory()) await walk(path.join(dir,entry.name),depth+1);
      if (entry.isFile() && entry.name.endsWith('.retention-state.json')) await state(path.join(dir,entry.name));
    }
  }
  async function state(file) {
    await source(file,async handle=>{
      const raw=decode(await handle.readFile());
      const key=db.key(file.slice(0,-'.retention-state.json'.length));
      const {rows}=await db.pool.query(`INSERT INTO trace_retention_state VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING state::text AS saved`,[key,raw]);
      if (rows.length && rows[0].saved!==raw) throw new Error('trace_state_verification_failed');
    });
  }
  await walk(db.root);
  await state(`${db.root}.retention-state.json`).catch(error=>{if (error.code!=='ENOENT') throw error;});
  await db.pool.query('INSERT INTO trace_imports(locator,counts) VALUES($1,$2) ON CONFLICT(locator) DO UPDATE SET counts=excluded.counts',[db.readyScope ?? db.scope,{runs,version:164,labels:true,viewer:true}]);
}
