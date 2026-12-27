import { archiveReadQuery, withArchiveRead } from './postgres-archive-read.mjs';
import { operationalEvent, infrastructureErrorCode, operationalId } from './operational-log.mjs';
import pg from 'pg';
import { createHash } from 'node:crypto';
import { withPostgresTransaction } from './postgres-foundation.mjs';
import { BrainEmbeddingProvider, embeddingVector, embeddingFailure } from './brain-embedding-provider.mjs';

export const POSTGRES_BRAIN_EMBEDDINGS_SQL = `
CREATE TABLE brain_embedding_settings (
 singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton), enabled BOOLEAN NOT NULL DEFAULT FALSE,
 connection_id TEXT, model TEXT, generation BIGINT NOT NULL DEFAULT 1, connection_fingerprint TEXT NOT NULL DEFAULT ''
);
INSERT INTO brain_embedding_settings(singleton) VALUES(TRUE);
CREATE TABLE brain_embedding_vectors (
 agent_id TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,generation BIGINT NOT NULL,
 vector DOUBLE PRECISION[] NOT NULL, PRIMARY KEY(agent_id,id),
 FOREIGN KEY(agent_id,id) REFERENCES brain_memories(agent_id,id) ON DELETE CASCADE
);
CREATE TABLE brain_embedding_jobs (
 agent_id TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(), error TEXT,
 PRIMARY KEY(agent_id,id), FOREIGN KEY(agent_id,id) REFERENCES brain_memories(agent_id,id) ON DELETE CASCADE
);
CREATE FUNCTION brain_embedding_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM brain_embedding_vectors WHERE agent_id=NEW.agent_id AND id=NEW.id;
 IF NEW.deleted_at IS NOT NULL THEN
  DELETE FROM brain_embedding_jobs WHERE agent_id=NEW.agent_id AND id=NEW.id;
 ELSE
  INSERT INTO brain_embedding_jobs(agent_id,id,revision) VALUES(NEW.agent_id,NEW.id,NEW.revision)
  ON CONFLICT(agent_id,id) DO UPDATE SET revision=EXCLUDED.revision,attempts=0,next_attempt_at=now(),error=NULL;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER brain_embedding_changed AFTER INSERT OR UPDATE ON brain_memories FOR EACH ROW EXECUTE FUNCTION brain_embedding_changed();
INSERT INTO brain_embedding_jobs(agent_id,id,revision) SELECT agent_id,id,revision FROM brain_memories WHERE deleted_at IS NULL;
`;
export const fingerprint=c=>createHash('sha256').update(JSON.stringify(c ? [c.id,c.apiType,c.baseUrl,c.updatedAt] : null)).digest('hex');
const publicSettings=r=>({enabled:r.enabled,conversationEnabled:r.conversation_enabled === true,connectionId:r.connection_id,model:r.model,generation:String(r.generation)});
export function cosine(a,b) {
 if(a.length!==b.length) return null;
 let dot=0,aa=0,bb=0; for(let i=0;i<a.length;i++){dot+=a[i]*b[i];aa+=a[i]*a[i];bb+=b[i]*b[i];}
 return aa&&bb ? dot/Math.sqrt(aa)/Math.sqrt(bb) : null;
}
// Manual search and the prompt-only projection share exact cosine, lexical
// bonus and deterministic ordering. Only manual search needs a corpus digest.
const byScore = (a, b) => b.score - a.score || (a.r.id < b.r.id ? -1 : 1);
function rankBrainRows(rows, vector, lexical) {
  return rows.map(r => ({ r, semantic: vector && r.vector ? cosine(vector, r.vector) : null }))
    .map(x => ({ ...x, lexical: lexical(x.r, x.semantic) }))
    .filter(x => x.lexical || x.semantic !== null)
    .map(x => ({ ...x, score: (x.lexical ? 1 : 0) + (x.semantic === null ? 0 : (x.semantic + 1) / 2) }))
    .sort(byScore);
}

// Adjacent topic words avoid requiring an entire question as a substring.
const filler = new Set('the and for that this you your was are have has can should could would what when where who how why did does with not from there them they those these about just like let also maybe'.split(' '));
function phrases(text) {
  const terms = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const result = new Set();
  for (let i = 1; i < terms.length; i++) {
    const a = terms[i-1], b = terms[i];
    if (a.length >= 3 && b.length >= 3 && !filler.has(a) && !filler.has(b)) result.add(`${a} ${b}`);
  }
  return result;
}

function promptRanking(vector, query, recent) {
  const direct = [...phrases(query)];
  // Deictic terms are weak retrieval signals, not intent classification. A
  // single "it" cannot carry a prior topic into an unrelated question.
  const references = query.match(/\b(it|them|they|those|these|there|that|its|their|him|her)\b/giu) || [];
  const context = references.length ? recent.flatMap(line => [...phrases(line)]) : [];
  const contextual = [], candidates = [];
  return {
    add(rows) {
      const ranked = rankBrainRows(rows, vector, (row, semantic) => {
        const pairs = phrases(row.title + '\n' + row.content);
        if (direct.some(term => pairs.has(term)) || (query.length >= 5 && row.title.toLowerCase() === query.toLowerCase())) return true;
        if (context.some(term => pairs.has(term)) &&
            (semantic !== null ? semantic >= 0.10 : references.length > 1)) {
          contextual.push({ r: { id: row.id, title: row.title }, score: semantic ?? 0 });
        }
        return false;
      });
      // Drop bodies and vectors with the page. Retain the two leaders for
      // global margin comparison, plus every strong or lexical match.
      for (const [i, { r, score, semantic, lexical }] of ranked.entries()) {
        if (i >= 2 && !lexical && semantic < 0.44) break;
        candidates.push({ r: { id: r.id, title: r.title }, score, semantic, lexical });
      }
    },
    select() {
      // Nearest alone isn't enough. Weaker associations must also stand
      // clear of the runner-up. Never pad with weak neighbours.
      const ranked = candidates.sort(byScore);
      const hits = ranked.filter(({ lexical, semantic }, i) => lexical || semantic >= 0.44 ||
        (i === 0 && semantic >= 0.26 && semantic - (ranked[1]?.semantic ?? 0) >= 0.12));
      return (hits.length ? hits : contextual.sort(byScore)).map(x => x.r);
    },
  };
}

export class PostgresBrainEmbeddings {
 constructor({pool,models,provider=new BrainEmbeddingProvider({models,workload:'brain-embedding'}),retryBaseMs=30000,retryMaxMs=3600000,logger=console}) { this.pool=pool;this.models=models;this.provider=provider;this.running=null;this.timer=null;this.stopped=false;this.active=new Set();this.logger=logger;this.operationalFailures=new Set();
  if(!Number.isSafeInteger(retryBaseMs)||retryBaseMs<1||!Number.isSafeInteger(retryMaxMs)||retryMaxMs<retryBaseMs) throw new Error('brain_embedding_retry_invalid');
  this.retryBaseMs=retryBaseMs;this.retryMaxMs=retryMaxMs; }
 operationalState(area,error,fields={}) {
  const failed=Boolean(error),previous=this.operationalFailures.has(area);
  if(failed===previous)return;
  if(failed)this.operationalFailures.add(area);else this.operationalFailures.delete(area);
  operationalEvent(this.logger,`brain_embedding_${area}_${failed?'unavailable':'restored'}`,{...fields,...(failed?{errorCode:area==='provider'?embeddingFailure(error).code:infrastructureErrorCode(error,'brain_embedding_storage_failed'),...(area==='provider' && embeddingFailure(error).message?{message:embeddingFailure(error).message}:{})}:{})},{level:failed?'warn':'info',component:'brain-embeddings'});
 }
 async settings(client=this.pool) { return (await client.query('SELECT * FROM brain_embedding_settings WHERE singleton')).rows[0]; }
 async reset(client) {
  await client.query('DELETE FROM brain_embedding_vectors');
  await client.query(`INSERT INTO brain_embedding_jobs(agent_id,id,revision) SELECT agent_id,id,revision FROM brain_memories WHERE deleted_at IS NULL
   ON CONFLICT(agent_id,id) DO UPDATE SET revision=EXCLUDED.revision,attempts=0,next_attempt_at=now(),error=NULL`);
 }
 async reconcile() {
  const s=await this.settings(); const f=fingerprint(s.connection_id ? await this.models.get(s.connection_id) : null);
  if(f===s.connection_fingerprint) return s;
  return withPostgresTransaction(this.pool,async c=>{
   const locked=(await c.query('SELECT * FROM brain_embedding_settings WHERE singleton FOR UPDATE')).rows[0];
   if(locked.generation!==s.generation) return locked;
   if(locked.connection_fingerprint!==f) {
    await c.query('UPDATE brain_embedding_settings SET generation=generation+1,connection_fingerprint=$1 WHERE singleton',[f]);await this.reset(c);
   }
   return this.settings(c);
  });
 }
 async configure(input) {
  if(typeof input.enabled!=='boolean') throw new Error('brain_embedding_enabled_required');
  if(input.conversationEnabled !== undefined && typeof input.conversationEnabled !== 'boolean') throw new Error('brain_embedding_enabled_required');
  const connectionId=input.connectionId || null,model=input.model || null;
  if(connectionId!==null && typeof connectionId!=='string' || model!==null && typeof model!=='string') throw new Error('brain_embedding_selection_invalid');
  let f=fingerprint(null);
  if(input.enabled || input.conversationEnabled || connectionId || model) {
   if(!connectionId || !model) throw new Error('brain_embedding_selection_required');
   await this.provider.context(connectionId);
   f=fingerprint(await this.models.get(connectionId));
  }
  await withPostgresTransaction(this.pool,async c=>{
   const old=(await c.query('SELECT * FROM brain_embedding_settings WHERE singleton FOR UPDATE')).rows[0];
   const conversationEnabled=input.conversationEnabled ?? old.conversation_enabled ?? false;
   if(conversationEnabled && (!connectionId || !model)) throw new Error('brain_embedding_selection_required');
   if(old.enabled===input.enabled && (old.conversation_enabled ?? false)===conversationEnabled && old.connection_id===connectionId && old.model===model && old.connection_fingerprint===f) return;
   await c.query('UPDATE brain_embedding_settings SET enabled=$1,connection_id=$2,model=$3,generation=generation+CASE WHEN connection_id IS DISTINCT FROM $2 OR model IS DISTINCT FROM $3 OR connection_fingerprint IS DISTINCT FROM $4 THEN 1 ELSE 0 END,connection_fingerprint=$4,conversation_enabled=$5 WHERE singleton',[input.enabled,connectionId,model,f,conversationEnabled]);
   if(old.connection_id!==connectionId || old.model!==model || old.connection_fingerprint!==f) await this.reset(c);
  });
  if(!input.enabled) for(const controller of this.active) controller.abort();
  this.conversations?.wake();
  if(this.conversations) await this.conversations.reconcile();
  this.wake();return this.status();
 }
 async status() {
  const s=await this.reconcile();
  const r=(await this.pool.query(`SELECT (SELECT count(*) FROM brain_memories WHERE deleted_at IS NULL)::text AS total,
   (SELECT count(*) FROM brain_embedding_vectors WHERE generation=$1)::text AS indexed,
   (SELECT count(*) FROM brain_embedding_jobs)::text AS pending,
   (SELECT count(*) FROM brain_embedding_jobs WHERE error IS NOT NULL)::text AS failed`,[s.generation])).rows[0];
  const lexical=this.lexical ? await this.lexical.status() : null;
  return {...publicSettings(s),...r,...(lexical?{lexical:{ready:lexical.ready,processed:lexical.processedRows,stage:lexical.phase,lastError:lexical.lastError || null}}:{}),storage:'postgres_float8_exact_cosine',lastError:r.failed!=='0'?'brain_embedding_index_failed':null,...(this.conversations?{conversations:await this.conversations.status()}: {})};
 }
 async test(input) { const v=await this.provider.embed({...input,text:'Burrow saved memory embedding capability test.'});return {ok:true,dimensions:v.length}; }
 async reindex() { await withPostgresTransaction(this.pool,async c=>{await c.query('UPDATE brain_embedding_settings SET generation=generation+1 WHERE singleton');await this.reset(c);});if(this.conversations) await this.conversations.reindex();this.wake();return this.status(); }
 start() { this.stopped=false;this.timer=setInterval(()=>this.wake(),2000);this.timer.unref();this.wake(); }
 wake() { if(!this.stopped && !this.running) this.running=this.drain().then(()=>this.operationalState('worker',null),error=>{if(!this.stopped)this.operationalState('worker',error);}).finally(()=>{this.running=null;}); }
 async close() { this.stopped=true;clearInterval(this.timer);for(const controller of this.active) controller.abort();if(this.running) await this.running; }
 async drain() {
  // Independent session: never reserve a pool slot while provider/model operations
  // need that same pool (including max=1). Session loss releases ownership.
  const client=new pg.Client({...this.pool.options,connectionTimeoutMillis:this.pool.options.connectionTimeoutMillis || 10000});
  const controller=new AbortController();this.active.add(controller);
  let sessionLost=false;
  const lost=error=>{sessionLost=true;if(!this.stopped)this.operationalState('worker',error);controller.abort();};client.on('error',lost);
  let locked=false;
  try {
   await client.connect();
   locked=(await client.query("SELECT pg_try_advisory_lock(hashtextextended(current_schema() || ':brain-embedding-worker',0)) AS locked")).rows[0].locked;
   if(sessionLost && !this.stopped)throw new Error('brain_embedding_worker_session_lost');
   if(!locked || controller.signal.aborted) return;
   await this.drainOwned(controller.signal,client);
   if(sessionLost && !this.stopped)throw new Error('brain_embedding_worker_session_lost');
  } finally {
   if(locked) await client.query("SELECT pg_advisory_unlock(hashtextextended(current_schema() || ':brain-embedding-worker',0))").then(()=>this.operationalState('unlock',null),error=>{if(!this.stopped)this.operationalState('unlock',error);});
   await client.end().then(()=>this.operationalState('session_close',null),error=>{if(!this.stopped)this.operationalState('session_close',error);});this.active.delete(controller);
  }
 }
 async drainOwned(signal,owner) {
  // Persistent jobs are authoritative. No total batch cap; next-attempt time
  // supplies durable retry/backoff and process restart recovery.
  while(!signal.aborted) {
   const s=await this.reconcile();if(!s.enabled) return;
   const row=(await this.pool.query(`SELECT m.*,j.attempts FROM brain_embedding_jobs j JOIN brain_memories m USING(agent_id,id)
    WHERE m.deleted_at IS NULL AND j.next_attempt_at<=now() ORDER BY j.next_attempt_at,j.agent_id,j.id LIMIT 1`)).rows[0];
   if(!row) return;
   let phase='provider';
   try {
    const embed=()=>this.provider.embed({connectionId:s.connection_id,model:s.model,text:row.title+'\n'+row.content,signal});
    const result=this.memoryEras ? await this.memoryEras.during(row.agent_id,async()=>{
     const active=await this.pool.query('SELECT 1 FROM brain_memories WHERE agent_id=$1 AND id=$2 AND revision=$3 AND title=$4 AND content=$5 AND deleted_at IS NULL',[row.agent_id,row.id,row.revision,row.title,row.content]);
     return active.rowCount ? embed() : null;
    },owner) : await embed();
    if(result===null && this.memoryEras)continue;
    const vector=embeddingVector(result);
    if(signal.aborted) return;
    this.operationalState('provider',null,{operation:'index'});
    phase='persistence';
    await this.reconcile();
    await withPostgresTransaction(this.pool,async c=>{
     // Lock settings then memory: edit/delete cannot race the fenced vector write.
     const current=(await c.query('SELECT * FROM brain_embedding_settings WHERE singleton FOR SHARE')).rows[0];
     const memory=(await c.query('SELECT revision,deleted_at FROM brain_memories WHERE agent_id=$1 AND id=$2 FOR SHARE',[row.agent_id,row.id])).rows[0];
     if(signal.aborted || !current.enabled || current.generation!==s.generation || !memory || memory.deleted_at || memory.revision!==row.revision) return;
     await c.query(`INSERT INTO brain_embedding_vectors(agent_id,id,revision,generation,vector) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(agent_id,id) DO UPDATE SET revision=EXCLUDED.revision,generation=EXCLUDED.generation,vector=EXCLUDED.vector`,[row.agent_id,row.id,row.revision,s.generation,vector]);
     await c.query('DELETE FROM brain_embedding_jobs WHERE agent_id=$1 AND id=$2 AND revision=$3',[row.agent_id,row.id,row.revision]);
    });
    this.operationalState('persistence',null);
   } catch(error) {
    if(signal.aborted) return; // Cancellation leaves the durable job ready.
    this.operationalState(phase==='provider'?'provider':'persistence',error,{operation:'index',memoryId:operationalId(row.id)});
    const failure=embeddingFailure(error);
    const delay=Math.min(this.retryMaxMs,this.retryBaseMs*2**Math.min(row.attempts,30));
    await withPostgresTransaction(this.pool,async c=>{
     const current=(await c.query('SELECT * FROM brain_embedding_settings WHERE singleton FOR SHARE')).rows[0];
     if(!current.enabled || current.generation!==s.generation) return;
     await c.query(`UPDATE brain_embedding_jobs SET attempts=attempts+1,error=$4,
      next_attempt_at=CASE WHEN $5 THEN now()+($6 * interval '1 millisecond') ELSE 'infinity'::timestamptz END
      WHERE agent_id=$1 AND id=$2 AND revision=$3`,[row.agent_id,row.id,row.revision,failure.code,failure.retryable,delay]);
    });
   }
  }
 }
 // No provider call for empty scopes. Automatic embedding of message text
 // needs both consents; previous messages never leave the local matcher.
 async suggest({agentId,sessionId,query,recent,signal,deadline,onSkip,embed=(provider,input)=>provider.embed(input)}) {
  const read=(sql,args)=>archiveReadQuery(this.pool,sql,args,{signal,deadline});
  const s=(await read(`SELECT s.*, EXISTS(SELECT 1 FROM brain_embedding_vectors v
   WHERE v.agent_id=$1 AND v.generation=s.generation) AS indexed,
   EXISTS(SELECT 1 FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2
     AND NULLIF(metadata->'contextIsolation'->>'historySessionId','') IS NOT NULL) AS isolated
   FROM brain_embedding_settings s WHERE singleton AND EXISTS(
   SELECT 1 FROM brain_memories WHERE agent_id=$1 AND deleted_at IS NULL)`,[agentId,sessionId])).rows[0];
  if(!s) return [];
  let vector=null;
  if(s.enabled && s.conversation_enabled && s.indexed && !s.isolated) {
   // Avoid triggering index maintenance during prompt construction. A changed
   // connection is reconciled by the ordinary worker/search before reuse.
   const valid=async()=>fingerprint(await this.models.get(s.connection_id))===s.connection_fingerprint;
   if(!await valid()) { onSkip?.(); return []; }
   signal.throwIfAborted();
   vector=embeddingVector(await embed(this.provider,{connectionId:s.connection_id,model:s.model,text:query,query:true,signal},s.generation));
   signal.throwIfAborted();
   if(!await valid()) { onSkip?.(); return []; }
  }
  // Final live snapshot after inference: tombstones, revisions, settings and
  // tenant are checked together. JSON avoids pg's per-element array parser.
  return withArchiveRead(this.pool,async client=>{
   // Page the complete scan so cancellation can interrupt decoding, not just
   // the SQL. A single repeatable-read snapshot keeps rankings coherent.
   await client.query(`DECLARE suggestions NO SCROLL CURSOR FOR
    SELECT m.id,m.title,m.content,array_to_json(v.vector) AS vector
    FROM brain_memories m CROSS JOIN brain_embedding_settings s
    LEFT JOIN brain_embedding_vectors v ON $3 AND v.agent_id=m.agent_id AND v.id=m.id
      AND v.revision=m.revision AND v.generation=s.generation
    WHERE m.agent_id=$1 AND m.deleted_at IS NULL AND s.singleton AND s.generation=$2
      AND (NOT $3 OR (s.enabled AND s.conversation_enabled)) ORDER BY m.id COLLATE "C"`,
    [agentId,s.generation,Boolean(vector)]);
   const ranking=promptRanking(vector,query,recent);
   for (;;) {
    const page=await client.query('FETCH FORWARD 64 FROM suggestions');
    signal.throwIfAborted();
    ranking.add(page.rows);
    if(page.rowCount<64) break;
   }
   signal.throwIfAborted();
   return ranking.select();
  },{signal,deadline});
 }
 async search(input,store) {
  if(input.query!==undefined && input.query!==null && typeof input.query!=='string') throw new Error('brain_invalid_query');
  const s=await this.reconcile();if(!s.enabled || !input.query) return store.list(input);
  let vector;
  try { vector=await this.provider.embed({connectionId:s.connection_id,model:s.model,text:input.query,query:true}); }
  catch(error) { this.operationalState('provider',error,{operation:'search'});return {...await store.list(input),retrieval:{mode:'lexical',fallback:'embedding_unavailable'}}; }
  this.operationalState('provider',null,{operation:'search'});
  const current=await this.reconcile();
  if(current.generation!==s.generation || !current.enabled) return store.list(input);
  // Complete corpus scan, exact similarity, small curated Brains only. A ranked
  // cursor carries a corpus digest; changes fail explicitly, never silently skip.
  const rows=(await this.pool.query(`SELECT m.*,v.vector FROM brain_memories m LEFT JOIN brain_embedding_vectors v ON v.agent_id=m.agent_id AND v.id=m.id AND v.revision=m.revision AND v.generation=$2
   WHERE m.agent_id=$1 AND m.deleted_at IS NULL ORDER BY m.id COLLATE "C"`,[input.agentId,s.generation])).rows;
  const digest=createHash('sha256').update(JSON.stringify([s.generation,rows.map(r=>[r.id,r.revision,r.vector])])).digest('hex');
  let offset=0;
  if(input.cursor) {
   let c;try{c=JSON.parse(Buffer.from(input.cursor,'base64url').toString());}catch{throw new Error('brain_invalid_cursor');}
   if(c.v!==2 || c.agentId!==input.agentId || c.query!==input.query || c.digest!==digest || !Number.isSafeInteger(c.offset) || c.offset<0) throw new Error('brain_invalid_cursor');offset=c.offset;
  }
  const n=input.limit ?? 50;if(!Number.isSafeInteger(n)||n<1) throw new Error('brain_invalid_limit');
  const q=input.query.toLowerCase();
  const ranked=rankBrainRows(rows,vector,r=>(r.title+'\n'+r.content).toLowerCase().includes(q));
  const items=ranked.slice(offset,offset+n).map(x=>({...store.record(x.r),score:x.score,semanticScore:x.semantic}));
  return {items,nextCursor:offset+n<ranked.length?Buffer.from(JSON.stringify({v:2,agentId:input.agentId,query:input.query,digest,offset:offset+n})).toString('base64url'):null,retrieval:{mode:'hybrid',indexed:rows.filter(r=>r.vector).length,total:rows.length}};
 }
}
