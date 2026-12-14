import { imageReference } from './mod-conversation-images.mjs';
import { createPublicThoughtState, retainPublicThoughtDelta } from './public-thought-segments.mjs';
import { randomUUID } from 'node:crypto';
import { createChatTurnRunId } from './chat-turn-run-id.mjs';
import { comparableAttachments } from './attachment-comparison.mjs';
import { isDeepStrictEqual } from 'node:util';
import { normalizePostgresPool, withPostgresTransaction, postgresTransactionContext } from './postgres-foundation.mjs';
import { appendRuntimeProviderTurn } from './runtime-session-writer.mjs';
import { PostgresSessionStore } from './postgres-session-store.mjs';

export const POSTGRES_MOD_CONVERSATION_SCHEMA_SQL = `
CREATE TABLE mod_conversations (
 id TEXT PRIMARY KEY, owner_mod_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
 input JSON NOT NULL, creation_input JSON NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(owner_mod_id,idempotency_key)
);
CREATE TABLE mod_conversation_inputs (
 id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES mod_conversations(id),
 sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
 idempotency_key TEXT, input JSON NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(conversation_id,idempotency_key)
);
CREATE INDEX mod_conversation_input_page_idx ON mod_conversation_inputs(conversation_id,sequence);
CREATE TABLE mod_conversation_imports (
 conversation_id TEXT PRIMARY KEY REFERENCES mod_conversations(id),
 idempotency_key TEXT NOT NULL, request JSON NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE mod_conversation_import_entries (
 id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES mod_conversations(id),
 sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE, entry JSON NOT NULL
);
CREATE INDEX mod_conversation_import_page_idx ON mod_conversation_import_entries(conversation_id,sequence);
CREATE TABLE mod_conversation_turns (
 id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES mod_conversations(id),
 sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
 idempotency_key TEXT NOT NULL, input JSON NOT NULL, run_id TEXT NOT NULL UNIQUE,
 status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','interrupted')),
 answer_text JSON, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(conversation_id,idempotency_key)
);
CREATE UNIQUE INDEX mod_conversation_active_idx ON mod_conversation_turns(conversation_id) WHERE status='running';
CREATE INDEX mod_conversation_pending_idx ON mod_conversation_turns(conversation_id,sequence) WHERE status IN ('queued','running');
CREATE INDEX mod_conversation_turn_page_idx ON mod_conversation_turns(conversation_id,sequence);
CREATE TABLE mod_conversation_deltas (
 sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 turn_id TEXT NOT NULL REFERENCES mod_conversation_turns(id), event JSON NOT NULL
);
CREATE INDEX mod_conversation_delta_page_idx ON mod_conversation_deltas(turn_id,sequence);
`;
export const POSTGRES_MOD_CONVERSATION_COMMAND_SCHEMA_SQL = `
CREATE TABLE mod_conversation_commands (
 sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 conversation_id TEXT NOT NULL REFERENCES mod_conversations(id),
 idempotency_key TEXT, command TEXT NOT NULL, result JSON NOT NULL,
 input_boundary BIGINT, turn_boundary BIGINT, reset_boundary BOOLEAN NOT NULL DEFAULT false,
 UNIQUE(conversation_id,idempotency_key)
);
CREATE INDEX mod_conversation_reset_boundary_idx ON mod_conversation_commands(conversation_id,sequence DESC) WHERE reset_boundary;
`;
export const fictionalTranscriptIdentity = (owner, id) => ({ agentId: `mod-fiction:${owner}`, sessionId: id });
const conversation = row => row && ({ id: row.id, ...row.input, createdAt: row.created_at });
const turn = row => row && ({ id: row.id, conversationId: row.conversation_id, ...row.input,
  runId: row.run_id, status: row.status, answerText: row.answer_text, thoughtText: row.thought_text ?? '', thoughtModelCall: row.thought_model_call ?? null, thoughtSegments: row.thought_segments ?? [], error: row.error,
  createdAt: row.created_at, updatedAt: row.updated_at });
const missing = () => { throw new Error('mod_conversation_not_found'); };
const canonicalInput = value => ({ ...value, attachments: comparableAttachments(value.attachments).map(({ id, artifactPath, storedAt, size, ...rest }) => rest) });
const same = (a, b) => { if (!isDeepStrictEqual(a, b)) throw new Error('mod_conversation_idempotency_conflict'); };

// Only internal table names. No BIGINT value can stand above every legal sequence.
function reversePage(pool, table, id, cursor, limit) {
  const query = `SELECT * FROM ${table} WHERE conversation_id=$1`;
  return cursor === undefined
    ? pool.query(`${query} ORDER BY sequence DESC LIMIT $2`, [id, limit + 1])
    : pool.query(`${query} AND sequence<$2::bigint ORDER BY sequence DESC LIMIT $3`, [id, cursor, limit + 1]);
}

export class PostgresModConversationStore {
  constructor({ pool, clock = () => new Date().toISOString() }) { this.pool = normalizePostgresPool(pool); this.clock = clock; }
  // Read only public streamed deltas, never provider replay/private reasoning.
  // Batch a page's attempts without imposing a lifetime or text-size cap.
  async projectTurns(rows, client = this.pool) {
    if (!rows.length) return [];
    const deltas = await client.query(`SELECT turn_id,event FROM mod_conversation_deltas
      WHERE turn_id=ANY($1::text[]) ORDER BY sequence`, [rows.map(row => row.id)]);
    const live = new Map(rows.map(row => [row.id, createPublicThoughtState()]));
    for (const { turn_id, event } of deltas.rows) {
      const state = live.get(turn_id);
      retainPublicThoughtDelta(state,event);
    }
    return rows.map(row => {
      const state = live.get(row.id);
      return turn({ ...row, thought_text: state.thought.join(''), thought_segments: state.segments,
        thought_model_call: Number.isSafeInteger(state.modelCall) && state.modelCall >= 0 ? state.modelCall : null });
    });
  }
  async command(owner,id,command,key,execute,{expectedGeneration}={}) {
    return withPostgresTransaction(this.pool,async client => {
      await this.owned(owner,id,client,true);
      if (key) {
        const prior=await client.query('SELECT command,result FROM mod_conversation_commands WHERE conversation_id=$1 AND idempotency_key=$2',[id,key]);
        if (prior.rows.length) { same(prior.rows[0].command,command); return {...prior.rows[0].result,replayed:true}; }
      }
      // Exact receipts above remain historical. A missing receipt is a new
      // admission, not permission to operate on a successor after a lost first
      // request. Check the display reset boundary under the same ownership lock
      // as /new; compaction-only session generations do not change this scope.
      if (expectedGeneration!==undefined) {
        if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration<0) throw new Error('mod_capability_input_invalid');
        const reset=await client.query('SELECT result FROM mod_conversation_commands WHERE conversation_id=$1 AND reset_boundary ORDER BY sequence DESC LIMIT 1',[id]);
        const generation=reset.rows[0]?.result.response.result.commandReceipt.generation ?? 0;
        if (expectedGeneration!==generation) throw new Error('mod_conversation_generation_stale');
      }
      await client.query('INSERT INTO agent_identity_registry(agent_id,archived) VALUES($1,false) ON CONFLICT DO NOTHING',[fictionalTranscriptIdentity(owner,id).agentId]);
      const sessions=new PostgresSessionStore({pool:postgresTransactionContext(client)});
      const boundary=async name => {
        const pending=await client.query("UPDATE mod_conversation_turns SET status='interrupted',error=$2,updated_at=$3 WHERE conversation_id=$1 AND status IN ('queued','running') RETURNING id",[id,name==='new'?'superseded_by_new':'stopped_by_command',this.clock()]);
        const reset=name==='new'?await sessions.reset(fictionalTranscriptIdentity(owner,id)):{};
        return {...reset,interruptedAttemptIds:pending.rows.map(row=>row.id)};
      };
      const currentRun=async () => {
        const rows=await client.query(`SELECT run_id FROM mod_conversation_turns WHERE conversation_id=$1 AND status<>'queued'
          AND sequence>COALESCE((SELECT turn_boundary FROM mod_conversation_commands WHERE conversation_id=$1 AND reset_boundary ORDER BY sequence DESC LIMIT 1),0)
          ORDER BY sequence DESC`,[id]);
        return rows.rows.map(row=>row.run_id);
      };
      const result=await execute({sessions,boundary,currentRun});
      await client.query(`INSERT INTO mod_conversation_commands(conversation_id,idempotency_key,command,result,input_boundary,turn_boundary,reset_boundary)
        VALUES($1,$2,$3,$4,(SELECT COALESCE(MAX(sequence),0) FROM mod_conversation_inputs WHERE conversation_id=$1),(SELECT COALESCE(MAX(sequence),0) FROM mod_conversation_turns WHERE conversation_id=$1),$5)`,[id,key || null,command,JSON.stringify(result),result.response?.ok===true && result.response?.command?.name==='new']);
      return {...result,replayed:false};
    });
  }
  async feedbackPage(owner,id,{cursor='0',limit=50}) {
    return withPostgresTransaction(this.pool,async client => {
      await this.owned(owner,id,client,true);
      const {agentId}=fictionalTranscriptIdentity(owner,id);
      const result=await client.query(`SELECT c.sequence,e.entry FROM mod_conversation_commands c
        JOIN LATERAL (
          SELECT entry FROM (
            SELECT entry FROM conversation_entries WHERE agent_id=$2 AND session_id=$1
            UNION ALL
            SELECT entry FROM conversation_archive_entries WHERE agent_id=$2 AND session_id=$1
          ) copies WHERE entry->>'runId'=c.result->'response'->'result'->>'runId'
            AND entry->>'role'='assistant' AND entry->'metadata'->>'command'='compact'
          LIMIT 1
        ) e ON true
        WHERE c.conversation_id=$1 AND c.sequence>$3::bigint
          AND c.sequence>COALESCE((SELECT MAX(sequence) FROM mod_conversation_commands WHERE conversation_id=$1 AND reset_boundary),0)
        ORDER BY c.sequence LIMIT $4`,[id,agentId,cursor,limit+1]);
      const rows=result.rows.slice(0,limit);
      return {items:rows.map(({entry})=>({id:entry.id,conversationId:id,createdAt:entry.ts,displayText:entry.content})),
        nextCursor:rows.length?String(rows.at(-1).sequence):cursor,hasMore:result.rows.length>limit};
    });
  }
  async assertCurrentInput(client,id,input) {
    const boundary=await client.query("SELECT input_boundary,turn_boundary FROM mod_conversation_commands WHERE conversation_id=$1 AND reset_boundary ORDER BY sequence DESC LIMIT 1",[id]);
    const origin=input.inputId || input.retryOf;
    if (!origin) return;
    const prior=await client.query(`SELECT sequence FROM mod_conversation_inputs WHERE conversation_id=$1 AND id=$2`,[id,origin]);
    const turn=await client.query('SELECT sequence FROM mod_conversation_turns WHERE conversation_id=$1 AND id=$2',[id,origin]);
    if (boundary.rows.length && ((prior.rows.length && BigInt(prior.rows[0].sequence)<=BigInt(boundary.rows[0].input_boundary)) || (turn.rows.length && BigInt(turn.rows[0].sequence)<=BigInt(boundary.rows[0].turn_boundary)))) throw new Error('mod_conversation_generation_stale');
    // Exact receipts were replayed before this check. A deliberate retry may
    // restart stopped work, but automatic cast admissions cannot cross /stop.
    // The conversation lock serializes this check with the command receipt.
    if (input.inputId && !input.retryOf && prior.rows.length) {
      const stopped=await client.query(`SELECT 1 FROM mod_conversation_commands
        WHERE conversation_id=$1 AND input_boundary >= $2::bigint
          AND result->'response'->>'ok'='true'
          AND result->'response'->'command'->>'name'='stop' LIMIT 1`,[id,prior.rows[0].sequence]);
      if (stopped.rows.length) throw new Error('mod_conversation_input_stopped');
    }
  }
  async create(owner, key, input) {
    const inserted = await this.pool.query(`INSERT INTO mod_conversations(id,owner_mod_id,idempotency_key,input,creation_input,created_at)
      VALUES($1,$2,$3,$4,$4,$5) ON CONFLICT(owner_mod_id,idempotency_key) DO NOTHING RETURNING *`, [randomUUID(), owner, key, JSON.stringify(input), this.clock()]);
    if (inserted.rows.length) return { conversation: conversation(inserted.rows[0]), replayed: false };
    const result = await this.pool.query('SELECT * FROM mod_conversations WHERE owner_mod_id=$1 AND idempotency_key=$2', [owner, key]);
    same(result.rows[0]?.creation_input, input);
    return { conversation: conversation(result.rows[0]), replayed: true };
  }
  async owned(owner, id, client = this.pool, lock = false) {
    const result = await client.query(`SELECT * FROM mod_conversations WHERE owner_mod_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [owner, id]);
    return conversation(result.rows[0]) || missing();
  }
  async status(owner, id, turnId, client = this.pool) {
    await this.owned(owner, id, client);
    const result = await client.query('SELECT * FROM mod_conversation_turns WHERE conversation_id=$1 AND id=$2', [id, turnId]);
    return (await this.projectTurns(result.rows, client))[0] || missing();
  }
  async admit(owner, id, key, input, persist = async value => value) {
    return withPostgresTransaction(this.pool, async client => {
      await this.owned(owner, id, client, true);
      const replay = await client.query('SELECT * FROM mod_conversation_inputs WHERE conversation_id=$1 AND idempotency_key=$2', [id,key]);
      const project = row => ({ id: row.id, conversationId: id, ...row.input, createdAt: row.created_at });
      if (replay.rows.length) { same(canonicalInput(replay.rows[0].input), canonicalInput(input)); return { input: project(replay.rows[0]), replayed: true }; }
      input = await persist(input);
      const inputId = randomUUID(), now = this.clock();
      const result = await client.query('INSERT INTO mod_conversation_inputs(id,conversation_id,idempotency_key,input,created_at) VALUES($1,$2,$3,$4,$5) RETURNING *', [inputId,id,key,JSON.stringify(input),now]);
      await this.appendOperator(client, owner, id, inputId, input, null, now);
      return { input: project(result.rows[0]), replayed: false };
    });
  }
  // Import is a one-time prefix, accepted only before any live admission. The
  // conversation lock serializes competing imports/admissions and the receipt,
  // shared transcript, and read projections commit or roll back together.
  async importTranscript(owner, id, key, entries, persist) {
    return withPostgresTransaction(this.pool, async client => {
      await this.owned(owner,id,client,true);
      const prior = await client.query('SELECT * FROM mod_conversation_imports WHERE conversation_id=$1',[id]);
      if (prior.rows.length) {
        same(prior.rows[0].idempotency_key,key);
        const comparable = entry => ({ ...entry, attachments: comparableAttachments(entry.attachments) });
        same(prior.rows[0].request.map(comparable), entries.map(comparable));
        return {importedCount:entries.length,replayed:true};
      }
      const existing = await client.query(`SELECT 1 FROM mod_conversation_inputs WHERE conversation_id=$1
        UNION ALL SELECT 1 FROM mod_conversation_turns WHERE conversation_id=$1 LIMIT 1`,[id]);
      if (existing.rows.length) throw new Error('mod_conversation_import_conflict');
      const scope = fictionalTranscriptIdentity(owner,id);
      const sessions = new PostgresSessionStore({pool:postgresTransactionContext(client)});
      const session = await client.query('SELECT 1 FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2',[scope.agentId,scope.sessionId]);
      if (session.rows.length) throw new Error('mod_conversation_import_conflict');
      await client.query('INSERT INTO mod_conversation_imports(conversation_id,idempotency_key,request,created_at) VALUES($1,$2,$3,$4)',[id,key,JSON.stringify(entries),this.clock()]);
      await client.query('INSERT INTO agent_identity_registry(agent_id,archived) VALUES($1,false) ON CONFLICT DO NOTHING',[scope.agentId]);
      for (const original of entries) {
        const entryId=randomUUID();
        const attachments=await persist(original.attachments);
        const projected={id:entryId,conversationId:id,...original,attachments};
        await client.query('INSERT INTO mod_conversation_import_entries(id,conversation_id,entry) VALUES($1,$2,$3)',[entryId,id,JSON.stringify(projected)]);
        if (original.role==='user') await client.query('INSERT INTO mod_conversation_inputs(id,conversation_id,input,created_at) VALUES($1,$2,$3,$4)',[entryId,id,JSON.stringify({message:original.content,attachments,...(original.speakerId!==undefined?{speakerId:original.speakerId}:{}),sourceId:original.sourceId}),original.createdAt]);
        await sessions.append({...scope,idempotencyKey:entryId,entry:{id:entryId,type:'message',role:original.role,content:original.content,ts:original.createdAt,visibility:'chat',entersPrompt:true,
          metadata:{attachments:attachments.map(imageReference),sourceId:original.sourceId,imported:true,...(original.speakerId!==undefined?{speakerId:original.speakerId}:{})}}});
      }
      return {importedCount:entries.length,replayed:false};
    });
  }
  async projectionPage(owner,id,{operation,direction='forward',cursor,limit=50}) {
    await this.owned(owner,id);
    const reverse=direction==='reverse';
    const table=operation==='inputs'?'mod_conversation_inputs':'mod_conversation_import_entries';
    const result = reverse
      ? await reversePage(this.pool, table, id, cursor, limit)
      : await this.pool.query(`SELECT * FROM ${table} WHERE conversation_id=$1 AND sequence>$2::bigint ORDER BY sequence ASC LIMIT $3`, [id, cursor || '0', limit + 1]);
    const rows=result.rows.slice(0,limit),hasMore=result.rows.length>limit;
    return {items:rows.map(row=>operation==='inputs'?{id:row.id,conversationId:id,...row.input,createdAt:row.created_at}:row.entry),hasMore,
      nextCursor:reverse?(hasMore?String(rows.at(-1).sequence):null):String(rows.at(-1)?.sequence || cursor || '0')};
  }
  async operatorInput(owner, id, inputId, client = this.pool, includeImported = false) {
    await this.owned(owner,id,client);
    const result = await client.query('SELECT * FROM mod_conversation_inputs WHERE conversation_id=$1 AND id=$2', [id,inputId]);
    let row = result.rows[0];
    if (!row) {
      const imported=await client.query('SELECT entry FROM mod_conversation_import_entries WHERE conversation_id=$1 AND id=$2',[id,inputId]);
      if (includeImported && imported.rows[0]) { const entry=imported.rows[0].entry; return {...entry,message:entry.content}; }
      const legacy=await client.query("SELECT id,input,created_at FROM mod_conversation_turns WHERE conversation_id=$1 AND id=$2 AND input->>'inputId' IS NULL AND input->>'retryOf' IS NULL",[id,inputId]);
      row=legacy.rows[0];
    }
    return row ? { id:row.id, conversationId:id, ...row.input, createdAt:row.created_at } : missing();
  }
  async appendOperator(client, owner, id, inputId, input, runId, now) {
    await client.query('INSERT INTO agent_identity_registry(agent_id,archived) VALUES($1,false) ON CONFLICT DO NOTHING', [fictionalTranscriptIdentity(owner,id).agentId]);
    const sessions = new PostgresSessionStore({ pool: postgresTransactionContext(client) });
    await sessions.append({ ...fictionalTranscriptIdentity(owner,id), idempotencyKey:inputId,
      entry:{ id:inputId,type:'message',role:'user',content:input.message,runId,ts:now,visibility:'chat',entersPrompt:true,metadata:{attachments:input.attachments.map(imageReference)} } });
  }
  async inventory(owner, {cursor = '',limit = 50} = {}) {
    const result = await this.pool.query('SELECT * FROM mod_conversations WHERE owner_mod_id=$1 AND id>$2 ORDER BY id LIMIT $3', [owner,cursor,limit+1]);
    const rows = result.rows.slice(0,limit), hasMore = result.rows.length>limit;
    return {items:rows.map(conversation), nextCursor:hasMore ? rows.at(-1).id : null,hasMore};
  }
  async update(owner,id,patch) {
    return withPostgresTransaction(this.pool,async client => {
      const prior = await this.owned(owner,id,client,true);
      const {id:unusedId,createdAt,...input} = prior;
      const result = await client.query('UPDATE mod_conversations SET input=$3 WHERE owner_mod_id=$1 AND id=$2 RETURNING *',[owner,id,JSON.stringify({...input,...patch})]);
      return {conversation:conversation(result.rows[0])};
    });
  }
  async snapshot(owner,id) {
    return withPostgresTransaction(this.pool, async client => {
      const value = await this.owned(owner,id,client,true);
      const pending = await client.query("SELECT * FROM mod_conversation_turns WHERE conversation_id=$1 AND status IN ('queued','running') ORDER BY sequence",[id]);
      const cursor = await client.query('SELECT COALESCE(MAX(sequence),0) AS cursor FROM mod_conversation_turns WHERE conversation_id=$1',[id]);
      const inputTail = await client.query('SELECT COALESCE(MAX(sequence),0) AS cursor FROM mod_conversation_inputs WHERE conversation_id=$1',[id]);
      const importTail = await client.query('SELECT COALESCE(MAX(sequence),0) AS cursor FROM mod_conversation_import_entries WHERE conversation_id=$1',[id]);
      const reset=await client.query('SELECT input_boundary,turn_boundary,result FROM mod_conversation_commands WHERE conversation_id=$1 AND reset_boundary ORDER BY sequence DESC LIMIT 1',[id]);
      const row=reset.rows[0], receipt=row?.result.response.result.commandReceipt;
      const boundary=row?{generation:receipt.generation,resetAt:receipt.metadata?.resetAt || null,archiveId:receipt.archiveId || null,inputCursor:String(row.input_boundary),turnCursor:String(row.turn_boundary)}:null;
      const attempts = await this.projectTurns(pending.rows, client);
      return {conversation:value,boundary,activeAttempt:attempts.find(row=>row.status==='running') || null,queue:attempts.filter(row=>row.status==='queued'),turnCursor:String(cursor.rows[0].cursor),inputCursor:String(inputTail.rows[0].cursor),importCursor:String(importTail.rows[0].cursor)};
    });
  }
  async finishCleanup(owner,id) {
    await this.pool.query('DELETE FROM mod_conversation_cleanup WHERE owner_mod_id=$1 AND conversation_id=$2',[owner,id]);
  }
  async delete(owner,id) {
    return withPostgresTransaction(this.pool,async client => {
      // A concurrent delete can commit while we wait for the conversation
      // lock. Check for its durable intent in a fresh statement afterwards.
      const owned=await client.query('SELECT 1 FROM mod_conversations WHERE owner_mod_id=$1 AND id=$2 FOR UPDATE',[owner,id]);
      if (!owned.rows.length) {
        const intent=await client.query('SELECT 1 FROM mod_conversation_cleanup WHERE owner_mod_id=$1 AND conversation_id=$2',[owner,id]);
        if (!intent.rows.length) missing();
        return { interruptedAttemptIds:[] };
      }
      await client.query('INSERT INTO mod_conversation_cleanup(owner_mod_id,conversation_id) VALUES($1,$2)',[owner,id]);
      const pending=await client.query("SELECT id FROM mod_conversation_turns WHERE conversation_id=$1 AND status IN ('queued','running')",[id]);
      await client.query('DELETE FROM mod_conversation_deltas WHERE turn_id IN (SELECT id FROM mod_conversation_turns WHERE conversation_id=$1)',[id]);
      await client.query('DELETE FROM mod_conversation_turns WHERE conversation_id=$1',[id]);
      await client.query('DELETE FROM mod_conversation_inputs WHERE conversation_id=$1',[id]);
      await client.query('DELETE FROM mod_conversation_import_entries WHERE conversation_id=$1',[id]);
      await client.query('DELETE FROM mod_conversation_imports WHERE conversation_id=$1',[id]);
      await client.query('DELETE FROM mod_conversation_commands WHERE conversation_id=$1',[id]);
      await new PostgresSessionStore({pool:postgresTransactionContext(client)}).deleteSession(fictionalTranscriptIdentity(owner,id));
      await client.query('DELETE FROM mod_conversations WHERE id=$1',[id]);
      return {interruptedAttemptIds:pending.rows.map(row=>row.id)};
    });
  }
  async submit(owner, id, key, input, persist = async value => value) {
    return withPostgresTransaction(this.pool, async client => {
      await this.owned(owner, id, client, true);
      const replay = await client.query('SELECT * FROM mod_conversation_turns WHERE conversation_id=$1 AND idempotency_key=$2', [id, key]);
      if (replay.rows.length) {
        // Attachment IDs are Core allocated; compare content, not fresh IDs.
        const canonical = canonicalInput;
        same(canonical(replay.rows[0].input), canonical(input));
        return { turn: (await this.projectTurns(replay.rows, client))[0], replayed: true };
      }
      await this.assertCurrentInput(client,id,input);
      if (input.inputId) {
        const operator = await this.operatorInput(owner,id,input.inputId,client);
        same(input.message,operator.message); same(input.attachments,operator.attachments);
      }
      if (input.retryOf) {
        const prior = await this.status(owner, id, input.retryOf, client);
        if (!['failed', 'interrupted'].includes(prior.status)) throw new Error('mod_conversation_retry_invalid');
      }
      const active = await client.query("SELECT 1 FROM mod_conversation_turns WHERE conversation_id=$1 AND status IN ('queued','running')", [id]);
      if (active.rows.length && !input.inputId) throw new Error('mod_conversation_busy');
      input = await persist(input);
      const turnId = randomUUID(), runId = createChatTurnRunId({ sessionId: id, prefix: 'fiction' }), now = this.clock();
      const result = await client.query(`INSERT INTO mod_conversation_turns(id,conversation_id,idempotency_key,input,run_id,status,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,'queued',$6,$6) RETURNING *`, [turnId, id, key, JSON.stringify(input), runId, now]);
      if (!input.retryOf && !input.inputId) {
        await client.query('INSERT INTO mod_conversation_inputs(id,conversation_id,input,created_at) VALUES($1,$2,$3,$4)',[turnId,id,JSON.stringify({message:input.message,attachments:input.attachments}),now]);
        await this.appendOperator(client,owner,id,turnId,input,runId,now);
      }
      return { turn: turn(result.rows[0]), replayed: false };
    });
  }
  async claim(owner, id, turnId) {
    return withPostgresTransaction(this.pool,async client => {
      await this.owned(owner,id,client,true);
      const active = await client.query("SELECT 1 FROM mod_conversation_turns WHERE conversation_id=$1 AND status='running'",[id]);
      if (active.rows.length) return null;
      const next = await client.query("SELECT id FROM mod_conversation_turns WHERE conversation_id=$1 AND status='queued' ORDER BY sequence LIMIT 1",[id]);
      if (next.rows[0]?.id !== turnId) return null;
      const result = await client.query("UPDATE mod_conversation_turns SET status='running',updated_at=$3 WHERE conversation_id=$1 AND id=$2 AND status='queued' RETURNING *",[id,turnId,this.clock()]);
      return turn(result.rows[0]);
    });
  }

  // Queue position bounds answers; input admission order bounds operator text.
  // Compaction must observe the same view as prompt assembly. A recap whose
  // sources cross the boundary is expanded from originals before shaping.
  async contextStore(owner, id, value, sessions) {
    await this.owned(owner, id);
    const origin = value.inputId || value.retryOf || value.id;
    const boundary = await this.pool.query('SELECT sequence FROM mod_conversation_inputs WHERE conversation_id=$1 AND id=$2', [id, origin]);
    const position = await this.pool.query('SELECT sequence FROM mod_conversation_turns WHERE conversation_id=$1 AND id=$2', [id, value.id]);
    const excluded = new Set();
    const refreshBoundary = async () => {
      const inputs = await this.pool.query('SELECT id,sequence FROM mod_conversation_inputs WHERE conversation_id=$1', [id]);
      const turns = await this.pool.query('SELECT id,run_id,sequence,input FROM mod_conversation_turns WHERE conversation_id=$1', [id]);
      excluded.clear();
      for (const row of inputs.rows) if (BigInt(row.sequence) > BigInt(boundary.rows[0].sequence)) excluded.add(row.id);
      for (const row of turns.rows) {
        if (BigInt(row.sequence) >= BigInt(position.rows[0].sequence) || excluded.has(row.input.inputId || row.input.retryOf || row.id)) excluded.add(row.run_id);
      }
    };
    const visible = entry => !excluded.has(entry.id) && !(entry.type === 'provider_history' && excluded.has(entry.runId));
    let full;
    const snapshot = async args => {
      full = await sessions.sessionSnapshot(args);
      await refreshBoundary();
      const unsafeSummary = full.entries.some(entry => entry.metadata?.compressionSummary?.sourceEntryIds?.some(source => excluded.has(source)));
      const entries = unsafeSummary ? await sessions.listOriginalEntries(args) : full.entries;
      return {...full, entries:entries.filter(entry => !unsafeSummary || !entry.metadata?.compressionSummary).filter(visible)};
    };
    return new Proxy(sessions, {get(target, key) {
      if (key === 'sessionSnapshot') return snapshot;
      if (key === 'compact') return async args => {
        // Preserve out-of-view entries in the shared successor. Compare against
        // the actual shared snapshot so concurrent admissions cause a stale
        // retry rather than being deleted by this bounded compaction.
        const outside = full.entries.filter(entry => !visible(entry) && !entry.metadata?.compressionSummary);
        // If an unsafe recap was expanded, preserve its excluded originals too.
        const originals = full.entries.some(entry => entry.metadata?.compressionSummary?.sourceEntryIds?.some(source => excluded.has(source)))
          ? (await target.listOriginalEntries(args)).filter(entry => !visible(entry) && !entry.metadata?.compressionSummary) : outside;
        return target.compact({...args, expectedEntries:full.entries, tailEntries:[...args.tailEntries,...originals]});
      };
      const member = target[key];
      return typeof member === 'function' ? member.bind(target) : member;
    }});
  }

  async providerTurn(owner, id, turnId, messages) {
    return withPostgresTransaction(this.pool, async client => {
      await this.owned(owner, id, client, true);
      const value = await this.status(owner, id, turnId, client);
      if (value.status !== 'running') throw new Error('mod_conversation_turn_fenced');
      const origin = value.retryOf ? await this.status(owner, id, value.retryOf, client) : value;
      if (value.inputId) return; // Several character attempts share one operator input; no one-to-one provider replay record.
      const sessions = new PostgresSessionStore({ pool: postgresTransactionContext(client) });
      await appendRuntimeProviderTurn({ conversationStore: sessions, ...fictionalTranscriptIdentity(owner, id), runId: origin.runId, messages });
    });
  }
  async delta(owner, id, turnId, event) {
    return withPostgresTransaction(this.pool, async client => {
      await this.owned(owner, id, client, true);
      const state = await client.query('SELECT status,run_id FROM mod_conversation_turns WHERE conversation_id=$1 AND id=$2 FOR UPDATE', [id, turnId]);
      if (state.rows[0]?.status !== 'running') return;
      await client.query('INSERT INTO mod_conversation_deltas(turn_id,event) VALUES($1,$2)', [turnId, JSON.stringify(event)]);
      if (event.type==='context' && Number.isFinite(event.estimatedTokens)) {
        const sessions=new PostgresSessionStore({pool:postgresTransactionContext(client)});
        await sessions.append({...fictionalTranscriptIdentity(owner,id),entry:{id:randomUUID(),type:'event',role:null,content:'Context usage',runId:state.rows[0].run_id,ts:this.clock(),visibility:'debug',entersPrompt:false,metadata:{contextMeter:event}}});
      }
    });
  }
  async complete(owner, id, turnId, { status, answerText = null, error = null }) {
    return withPostgresTransaction(this.pool, async client => {
      await this.owned(owner, id, client, true);
      const result = await client.query(`UPDATE mod_conversation_turns SET status=$3,answer_text=$4,error=$5,updated_at=$6
        WHERE conversation_id=$1 AND id=$2 AND status IN ('queued','running') RETURNING *`, [id, turnId, status, JSON.stringify(answerText), error, this.clock()]);
      if (!result.rows.length) return this.status(owner, id, turnId, client);
      const value = (await this.projectTurns(result.rows, client))[0];
      if (status === 'succeeded') {
        const sessions = new PostgresSessionStore({ pool: postgresTransactionContext(client) });
        await sessions.append({ ...fictionalTranscriptIdentity(owner, id), idempotencyKey: value.runId,
          entry: { id: value.runId, type: 'message', role: 'assistant', content: answerText, runId: value.runId,
            ts: this.clock(), visibility: 'chat', entersPrompt: true, metadata: { speakerId: value.speakerId, turnId } } });
      }
      return value;
    });
  }
  async page(owner, id, { turnId, cursor, limit = 50, operation } = {}) {
    await this.owned(owner, id);
    if (turnId) await this.status(owner, id, turnId);
    if (operation === 'history') {
      const result = await reversePage(this.pool, 'mod_conversation_turns', id, cursor, limit);
      const rows=result.rows.slice(0,limit),hasMore=result.rows.length>limit;
      return {items:await this.projectTurns(rows),nextCursor:hasMore?String(rows.at(-1).sequence):null,hasMore};
    }
    cursor ||= '0';
    const result = turnId
      ? await this.pool.query('SELECT sequence,event FROM mod_conversation_deltas WHERE turn_id=$1 AND sequence>$2::bigint ORDER BY sequence LIMIT $3', [turnId, cursor, limit])
      : await this.pool.query('SELECT * FROM mod_conversation_turns WHERE conversation_id=$1 AND sequence>$2::bigint ORDER BY sequence LIMIT $3', [id, cursor, limit]);
    return { items: turnId ? result.rows.map(row => ({ sequence: String(row.sequence), event: row.event })) : await this.projectTurns(result.rows), nextCursor: String(result.rows.at(-1)?.sequence || cursor) };
  }
  async interruptIncomplete(reason = 'core_restart_before_completion') {
    const result = await this.pool.query("UPDATE mod_conversation_turns SET status='interrupted',error=$1,updated_at=$2 WHERE status IN ('queued','running')", [reason, this.clock()]);
    return result.rowCount;
  }
}
