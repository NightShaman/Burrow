import { purgeSessionDerivedData } from "./postgres-session-erasure.mjs";
import { scopedHistoryEntry } from './mod-conversation-images.mjs';
import { PostgresSessionReadStore, sessionReadQuery } from './postgres-session-read.mjs';
import { readPostgresAgentActivity, readPostgresAgentActivitySnapshot } from './postgres-agent-activity.mjs';
import { text, required, cursorValue, limitValue, rowEntry, proofRunKey } from './postgres-session-values.mjs';
import { withArchiveRead } from './postgres-archive-read.mjs';
import { archivePayloadKeySQL } from './postgres-archive-lexical.mjs';
import { privateDialogue, suggestDialogue, searchRecallCandidates, recallNeighbors } from './postgres-session-retrieval.mjs';
import { projectPendingActions } from './session-entry.mjs';
import { fenceChatInputsForReset } from './postgres-chat-input-store.mjs';
import { matchCompactionOccurrences, COMPACTION_COPY_BATCH_SIZE } from './postgres-compaction.mjs';
import { readArchiveTranscriptPage } from './postgres-archive-page.mjs';
import { listGroupChannelArchiveCatalog, listGroupChannelArchiveCalendarDates, readGroupChannelArchivePage } from './postgres-group-channel-read.mjs';
import { groupEntryVisible, groupEraRanges, groupEraSQL } from './group-era-visibility.mjs';
import { groupParticipantRunProvenanceSQL } from './postgres-group-participant.mjs';
import { retentionSessionCandidate } from './retention.mjs';
import { normalizePostgresPool } from './postgres-foundation.mjs';
import { PostgresAgentDeliveryStore } from './postgres-agent-delivery-store.mjs';
import { purgeModContinuitySource, renameModContinuitySource } from './postgres-mod-continuity-store.mjs';
import { closeContinuityOwners } from './postgres-continuity-owner.mjs';
import { randomUUID } from 'node:crypto';
import { closePostgresPool, withPostgresTransaction, postgresTransactionContext, isPostgresTransactionContext, migrationLockKey } from './postgres-foundation.mjs';

// Caller holds the session row lock: append, compact and delivery share one boundary.
export async function findSessionReplay(client, agentId, sessionId, entryId, key) {
  const { rows } = await client.query(`SELECT sequence,entry FROM (
      SELECT sequence,entry,entry_id,idempotency_key,0 AS priority,0::bigint AS generation FROM conversation_entries WHERE agent_id=$1 AND session_id=$2
      UNION ALL SELECT ordinal,entry,entry_id,idempotency_key,1,generation FROM conversation_archive_entries
      WHERE agent_id=$1 AND session_id=$2 AND archive_kind='compacted'
        AND generation >= COALESCE((SELECT (metadata->>'resetGeneration')::bigint FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2),0)
    ) r
    WHERE (entry_id=$3 OR ($4::text IS NOT NULL AND idempotency_key=$4))
    ORDER BY priority,generation DESC,sequence LIMIT 1`,
    [agentId, sessionId, entryId, key]);
  return rows[0] || null;
}

import { POSTGRES_SESSION_FULL_SCHEMA_SQL } from './postgres-session-schema.mjs';
export { POSTGRES_SESSION_SCHEMA_SQL, POSTGRES_SESSION_ARCHIVE_SCHEMA_SQL, POSTGRES_SESSION_LOSSLESS_JSON_SCHEMA_SQL, POSTGRES_SESSION_OPERATOR_LOOKUP_SCHEMA_SQL, POSTGRES_ARCHIVE_LISTING_INDEX_SQL, POSTGRES_ARCHIVE_RUN_INDEX_SQL, POSTGRES_SESSION_ORIGINAL_LOOKUP_SCHEMA_SQL, POSTGRES_SESSION_ORIGINAL_ROWS_SCHEMA_SQL, POSTGRES_SESSION_SEARCH_SCHEMA_SQL, POSTGRES_SESSION_NATIVE_SCHEMA_SQL, POSTGRES_SESSION_METADATA_SCHEMA_SQL, POSTGRES_SESSION_ASCII_SEARCH_SCHEMA_SQL, POSTGRES_SESSION_FULL_SCHEMA_SQL } from './postgres-session-schema.mjs';

const stamp = () => new Date().toISOString();
const isChatTurn = entry => entry.type === 'message' && ['user', 'assistant', 'agent'].includes(entry.role);

function entryCounts(entries) {
  return { turnCount: entries.length, chatTurnCount: entries.filter(isChatTurn).length };
}

// Direct transcript writers and pre-upgrade sessions can leave cached counts
// behind. The live-row count is indexable. Inspect message fields only when
// the cache cannot account for those rows. Use native extraction for safe JSON
// and the existing lossless logical-scalar fallback for unsafe originals. Never
// run the byte scanner over every large tool payload. Append holds the row lock.
function liveCountProjection({ appendedChat = null } = {}) {
  const added = appendedChat === null ? 0 : 1;
  return `SELECT jsonb_build_object('turnCount', live.total, 'chatTurnCount',
    CASE WHEN s.metadata->'turnCount' = to_jsonb(live.total - ${added})
      AND jsonb_typeof(s.metadata->'chatTurnCount') = 'number'
      AND (s.metadata->>'chatTurnCount')::numeric BETWEEN 0 AND live.total - ${added}
    THEN (s.metadata->>'chatTurnCount')::numeric + ${appendedChat ?? 0}
    ELSE (SELECT count(*) FROM conversation_entries e
      WHERE e.agent_id=s.agent_id AND e.session_id=s.session_id
        AND CASE WHEN pg_input_is_valid(e.entry::text,'jsonb')
          THEN e.entry::jsonb->'type'='"message"'::jsonb
            AND e.entry::jsonb->'role' IN ('"user"'::jsonb,'"assistant"'::jsonb,'"agent"'::jsonb)
          ELSE (SELECT burrow_history_key(fields[1]::text)=burrow_history_text('message')
            AND burrow_history_key(fields[2]::text) IN
              (burrow_history_text('user'),burrow_history_text('assistant'),burrow_history_text('agent'))
            FROM (SELECT burrow_json_members(e.entry,ARRAY['type','role']) AS fields OFFSET 0) lexical)
          END)
    END)
    FROM (SELECT count(*) AS total FROM conversation_entries e
      WHERE e.agent_id=s.agent_id AND e.session_id=s.session_id) live`;
}

export function assertConversationDeletionAllowed(sessionId, metadata = {}) {
  if (['running', 'finalizing'].includes(metadata.continuityHead?.state)) throw new Error('session_retention_active');
  if (metadata.current === true || metadata.currentMain === true || (['main', 'default'].includes(sessionId) && (!metadata.kind || metadata.kind === 'main'))) throw new Error('retention_refused_current_main');
}

/** Staged PostgreSQL authority boundary; callers explicitly own the pool. */
export class PostgresSessionStore {
  constructor({ pool, ownsPool = false, clock = stamp, memoryEras = null } = {}) {
    if (!pool?.query || !pool?.connect) throw new Error('session_postgres_pool_required');
    this.pool = normalizePostgresPool(pool); this.ownsPool = ownsPool; this.clock = clock; this.proofProjection = null; this.memoryEras = memoryEras;
  }
  eraRanges(agentId) { return this.memoryEras?.ranges(agentId) ?? null; }
  // A separate read owner, never given the facade or its mutation callbacks.
  // Lazy creation also preserves lightweight prototype-based read adapters.
  get archiveReads() { return this.archiveReadStore ||= new PostgresSessionReadStore({ pool: this.pool }); }
  async hasProofProjection(client = this.pool) {
    // Callers already holding a transaction must use that checked-out client.
    // Querying the pool here self-deadlocks when its only connection is the
    // transaction waiting for this capability check to finish.
    // A pending probe belongs to its transaction: sharing it couples unrelated
    // owners' cancellation and can keep a cancelled waiter holding its locks.
    // Only cache a completed boolean; cold callers probe on their own client.
    if (this.proofProjection !== null) return this.proofProjection;
    const result = await client.query(`SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='conversation_entries' AND column_name='run_key') AS available`);
    const available = result.rows[0]?.available === true;
    // An older probe must not replace a result already installed by another.
    if (this.proofProjection === null) this.proofProjection = available;
    return available;
  }
  async hasArchiveDateProjection(client = this.pool) { return this.archiveReads.hasArchiveDateProjection(client); }
  get agentDeliveries() { return this.deliveryStore ||= new PostgresAgentDeliveryStore(this.pool); }
  async claimAgentMessageDelivery({ deliveryId, request } = {}) {
    return this.agentDeliveries.claim({ deliveryId: required(deliveryId, 'deliveryId'), request: request && typeof request === 'object' ? request : {} });
  }
  async completeAgentMessageDelivery(args = {}, transaction = {}) {
    required(args.deliveryId, 'deliveryId');
    return this.agentDeliveries.complete(args, transaction);
  }
  async readAgentMessageDelivery({ deliveryId } = {}) {
    return this.agentDeliveries.read(required(deliveryId, 'deliveryId'));
  }
  async assertAgentMessageDeliveryOwner(args) { return this.agentDeliveries.assertOwner(args); }
  async executeAgentMessageDelivery(args, work) { return this.agentDeliveries.execute(args, work); }

  // Operator-owned display transcripts have no main-session/retention policy.
  // Keep this API structurally scoped: callers cannot choose an agent identity.
  async deleteGroupChannelTranscript({ channelId } = {}) {
    const id = required(channelId, 'channelId');
    const result = await this.pool.query("DELETE FROM conversation_sessions WHERE agent_id='group-channel' AND session_id=$1", [id]);
    return { deleted: result.rowCount === 1 };
  }

  async deleteSession({agentId: rawAgentId, sessionId: rawSessionId, retentionPolicy = null} = {}) {
    const agentId = required(rawAgentId, 'agentId');
    const sessionId = required(rawSessionId, 'sessionId');
    return withPostgresTransaction(this.pool, async client => {
      // Lock the authority row before cascaded deletion; active continuity is
      // never eligible even if a retention plan was built before a new run.
      const selected = await client.query('SELECT metadata,updated_at FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId, sessionId]);
      if (!selected.rows.length) return {deleted:false};
      const active = await client.query('SELECT head_state,queue_status FROM continuity_state WHERE agent_id=$1 AND session_id=$2',[agentId,sessionId]);
      if (['running','finalizing'].includes(active.rows[0]?.head_state) || active.rows[0]?.queue_status==='running') throw new Error('session_retention_active');
      assertConversationDeletionAllowed(sessionId, selected.rows[0].metadata);
      const metadata = selected.rows[0].metadata;
      // Retention must re-evaluate age, kind and terminal task ownership under
      // locks, not trust a plan made before a task reopen or metadata edit.
      if (retentionPolicy) {
        const taskStore = { getTask: async taskId => {
          const result = await client.query('SELECT status,metadata_json FROM task_board_tasks WHERE id=$1 FOR UPDATE', [taskId]);
          return result.rows[0] && { status: result.rows[0].status, metadata: result.rows[0].metadata_json };
        } };
        if (!await retentionSessionCandidate({ record: { ...metadata, updatedAt: selected.rows[0].updated_at, id: sessionId }, taskStore, ...retentionPolicy, agentId })) return { deleted: false };
      } else if (metadata.kind === 'task' || (metadata.kind && metadata.kind !== 'main' && !metadata.completedAt)) {
        throw new Error('session_retention_eligibility_required');
      }
      const { rows: [tiddle] } = await client.query("SELECT to_regclass('tiddle_envelopes') IS NOT NULL AS available");
      if (tiddle.available) {
        await client.query('LOCK TABLE tiddle_entries,tiddle_envelopes IN SHARE ROW EXCLUSIVE MODE');
        await purgeModContinuitySource(client, agentId, sessionId);
      }
      // Retention can remove the entire generation counter. Retire only the
      // disappearing session's active native notes under its authority lock;
      // a later session reusing this route must not inherit or update them.
      if ((await client.query("SELECT to_regclass('working_memory') AS relation")).rows[0]?.relation) {
        await client.query(`UPDATE working_memory SET state='superseded',updated_at=now()
          WHERE agent_id=$1 AND session_id=$2 AND state='active' AND starts_with(id,'note:')`, [agentId, sessionId]);
      }
      const result = await client.query('DELETE FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2', [agentId, sessionId]);
      return {deleted:result.rowCount === 1};
    });
  }

  async replaceDeletedSession({ agentId: rawAgent, sessionId: rawSession, expectedSessionUuid } = {}) {
    const agentId = required(rawAgent, 'agentId'), sessionId = required(rawSession, 'sessionId');
    const fail = (status, error) => ({ ok: false, status, error });
    if (typeof expectedSessionUuid !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(expectedSessionUuid)) return fail(400, 'session_uuid_required');
    return withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [migrationLockKey(`burrow-session-boundary:${JSON.stringify([agentId,sessionId])}`)]);
      const ids = [agentId, sessionId];
      const row = (await client.query('SELECT metadata,session_uuid FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', ids)).rows[0];
      if (!row) return fail(404, 'not_found');
      if (row.session_uuid !== expectedSessionUuid.toLowerCase()) return fail(409, 'session_identity_changed');
      if (agentId === 'group-channel' || row.metadata.groupChannelId || row.metadata.sessionKind === 'group-channel'
        || row.metadata.externalModOwnerId || row.metadata.contextIsolation?.historySessionId
        || row.metadata.parentChild || ['group','subagent'].includes(row.metadata.kind) || row.metadata.sessionKind === 'subagent') return fail(409, 'session_delete_unsupported');
      if (sessionId.startsWith('group-') && await this.hasProofProjection(client)) {
        const { rows: [match] } = await client.query(`SELECT ${groupParticipantRunProvenanceSQL('$1::text','$2::text')} AS owned`, ids);
        if (match.owned) return fail(409, 'session_delete_unsupported');
      }
      const state = (await client.query('SELECT head_state,queue_status FROM continuity_state WHERE agent_id=$1 AND session_id=$2', ids)).rows[0];
      if (['running','finalizing'].includes(state?.head_state) || state?.queue_status === 'running') return fail(409, 'session_delete_busy');
      const exists = async name => (await client.query('SELECT to_regclass($1) AS relation', [name])).rows[0].relation !== null;
      if (await exists('chat_inputs') && (await client.query(`SELECT 1 FROM chat_inputs WHERE agent_id=$1 AND session_id=$2 AND status='running' LIMIT 1`, ids)).rowCount) return fail(409, 'session_delete_busy');
      await purgeSessionDerivedData(client, ...ids);
      if (await exists('tiddle_envelopes')) {
        await client.query('LOCK TABLE tiddle_entries,tiddle_envelopes IN SHARE ROW EXCLUSIVE MODE');
        await purgeModContinuitySource(client, ...ids);
      }
      // Task history belongs to the board. Fence pending resumes, not past outcomes.
      if (await exists('task_workflow_waits')) await client.query(`UPDATE task_workflow_waits
        SET status='skipped',reason_code='session_deleted',reason='Origin session deleted',finished_at=now()
        WHERE agent_id=$1 AND session_id=$2 AND status IN ('waiting','matched')`, ids);
      for (const table of ['conversation_project_bindings', 'workflow_follow_through_waits', 'mod_follow_through_returns']) {
        if (await exists(table)) await client.query(`DELETE FROM ${table} WHERE agent_id=$1 AND session_id=$2`, ids);
      }
      if (await exists('operator_decisions')) await client.query(`DELETE FROM operator_decisions
        WHERE origin->>'agentId'=$1 AND origin->>'sessionId'=$2 AND origin->>'modId' IS NULL`, ids);
      // The authority row owns the transcript, archives, and live state by FK.
      // No reset snapshot or handoff is written. Reuse the route, not the identity.
      await client.query('DELETE FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2', ids);
      const generation = Math.max(Number(row.metadata.generation || 0), Number(row.metadata.resetGeneration || 0)) + 1;
      const metadata = { generation, resetGeneration: generation, turnCount: 0, chatTurnCount: 0 };
      const { rows: [replacement] } = await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at)
        VALUES($1,$2,$3::jsonb,$4,$4) RETURNING session_uuid`, [...ids, JSON.stringify(metadata), this.clock()]);
      return { ok: true, agentId, sessionId, deletedSessionUuid: row.session_uuid, sessionUuid: replacement.session_uuid };
    });
  }

  async close() { await this.deliveryStore?.close(); await closeContinuityOwners(this.pool); if (this.ownsPool) await closePostgresPool(this.pool); }

  /** Original JSON is decoded in JS: SQL JSON extraction is not lossless for NUL. */
  async history(args = {}) { return this.archiveReads.history(args); }

  // Dream-only raw chronological timeline. No Albdruck search, logical-key
  // authority reconciliation. Legacy Dream suppressed truthy IDs per session;
  // preserve that acquisition-first rule without authority joins. Equal instants
  // retain deterministic session/store/source/ordinal acquisition order.
  async dreamTimeline(args = {}) { return this.archiveReads.dreamTimeline(args); }

  // Shared original-history projection for Dream and conversation context.
  // Live wins over snapshots; snapshot precedence matches resolveOriginal.
  // One stable snapshot, indexed occurrence candidates, bounded transfer batches.
  async dreamWindow(args = {}) { return this.archiveReads.dreamWindow(args); }

  // Resolve each logical ID through the same indexed precedence as resolveOriginal.
  // LATERAL keeps each probe parameterized, not a retained-history scan.
  async listOriginalEntriesById(args = {}) { return this.archiveReads.listOriginalEntriesById(args); }

  async sessionSnapshot({ agentId: rawAgentId, sessionId: rawSessionId, signal } = {}) {
    const agentId = required(rawAgentId, 'agentId'); const sessionId = required(rawSessionId, 'sessionId');
    return withPostgresTransaction(this.pool, async client => {
      // Nested snapshots inherit the caller transaction and its authority locks.
      // PostgreSQL forbids changing isolation/read-only mode after its first query.
      if (!isPostgresTransactionContext(this.pool)) await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await client.query('SELECT metadata,created_at,updated_at FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2', [agentId, sessionId]);
      const row = result.rows[0];
      const metadata = row ? { ...row.metadata, createdAt: row.created_at, updatedAt: row.updated_at } : null;
      const entries = []; let after = '0';
      for (;;) {
        signal?.throwIfAborted();
        const page = await client.query('SELECT sequence,entry FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 AND sequence>$3::bigint ORDER BY sequence LIMIT 256', [agentId, sessionId, after]);
        entries.push(...page.rows.map(row => scopedHistoryEntry(agentId,rowEntry(row))));
        if (page.rows.length < 256) break;
        after = String(page.rows.at(-1).sequence);
      }
      signal?.throwIfAborted();
      return { entries, metadata: metadata && { ...metadata, ...entryCounts(entries) }, pendingActions: projectPendingActions(entries) };
    }, { signal });
  }

  async listOriginalEntries(args = {}) { return this.archiveReads.listOriginalEntries(args); }

  async resolveOriginal(args, client = this.pool) { return this.archiveReads.resolveOriginal(args, client); }

  // Caller holds the authority row lock; shared with single append so replay,
  // archive idempotency and run projection remain identical for batch writes.
  async appendLocked(client, { agentId, sid, entry, idempotencyKey, now }) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('session_entry_required');
    const value = { ...entry };
    const entryId = text(value.id).trim() || randomUUID();
    const key = idempotencyKey == null ? (value.metadata?.idempotencyKey || null) : text(idempotencyKey);
    const replay = await findSessionReplay(client, agentId, sid, entryId, key);
    if (replay) return { ...rowEntry(replay), idempotent: true };
    const hasProofProjection = await this.hasProofProjection(client);
    const result = hasProofProjection
      ? await client.query(`INSERT INTO conversation_entries(agent_id,session_id,entry_id,idempotency_key,entry,created_at,run_key) VALUES($1,$2,$3,$4,$5::json,$6,$7) ON CONFLICT DO NOTHING RETURNING sequence,entry`, [agentId, sid, entryId, key, JSON.stringify(value), now, proofRunKey(value)])
      : await client.query(`INSERT INTO conversation_entries(agent_id,session_id,entry_id,idempotency_key,entry,created_at) VALUES($1,$2,$3,$4,$5::json,$6) ON CONFLICT DO NOTHING RETURNING sequence,entry`, [agentId, sid, entryId, key, JSON.stringify(value), now]);
    if (result.rows[0]) {
      await client.query(`UPDATE conversation_sessions s
        SET metadata=s.metadata || (${liveCountProjection({ appendedChat: '$4::integer' })}), updated_at=$3
        WHERE agent_id=$1 AND session_id=$2`, [agentId, sid, now, Number(isChatTurn(value))]);
      if (hasProofProjection && typeof value.runId === 'string' && value.runId) {
        const at = typeof value.ts === 'string' && value.ts ? value.ts : now;
        const completedAt = value.type === 'message' && value.role === 'assistant' ? at : null;
        await client.query(`INSERT INTO conversation_archive_runs(agent_id,session_id,run_key,run_id,started_at,completed_at,last_activity_at,sort_timestamp)
          VALUES($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$5::timestamptz,COALESCE($6,$5))
          ON CONFLICT(agent_id,session_id,run_key) DO UPDATE SET run_id=EXCLUDED.run_id,
            started_at=LEAST(conversation_archive_runs.started_at,EXCLUDED.started_at),
            completed_at=COALESCE(GREATEST(conversation_archive_runs.completed_at,EXCLUDED.completed_at),conversation_archive_runs.completed_at,EXCLUDED.completed_at),
            last_activity_at=GREATEST(conversation_archive_runs.last_activity_at,EXCLUDED.last_activity_at),
            sort_timestamp=COALESCE(GREATEST(conversation_archive_runs.completed_at,EXCLUDED.completed_at)::text,LEAST(conversation_archive_runs.started_at,EXCLUDED.started_at)::text,'')`,
        [agentId, sid, proofRunKey(value), value.runId, at, completedAt]);
      }
      return { ...rowEntry(result.rows[0]), idempotent: false };
    }
    const existing = await client.query(`SELECT sequence,entry FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 AND (entry_id=$3 OR ($4::text IS NOT NULL AND idempotency_key=$4::text)) ORDER BY sequence LIMIT 1`, [agentId, sid, entryId, key]);
    if (!existing.rows[0]) throw new Error('session_entry_conflict');
    return { ...rowEntry(existing.rows[0]), idempotent: true };

  }

  // Hold the canonical append/reset lock through a composed acceptance boundary.
  // The borrowed store and transaction must not escape the callback.
  async withSessionLock({ agentId, sessionId, signal }, work) {
    return withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT 1 FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId, sessionId]);
      const transaction = postgresTransactionContext(client);
      return work(new PostgresSessionStore({ pool: transaction, clock: this.clock, memoryEras: this.memoryEras }), transaction);
    }, { signal });
  }

  async append({ agentId: rawAgentId, sessionId: rawSessionId, entry, idempotencyKey = null, claimBroadcast } = {}) {
    const agentId = required(rawAgentId, 'agentId'); const sid = required(rawSessionId, 'sessionId');
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('session_entry_required');
    const now = this.clock();
    return withPostgresTransaction(this.pool, async client => {
      await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,'{}'::jsonb,$3,$3) ON CONFLICT(agent_id,session_id) DO NOTHING`, [agentId, sid, now]);
      // Row lock serializes appenders before identity allocation, making commit-order paging complete.
      await client.query('SELECT 1 FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId, sid]);
      if (claimBroadcast && !await claimBroadcast(client)) return null;
      return this.appendLocked(client, { agentId, sid, entry, idempotencyKey, now });
    });
  }

  async appendBatchIfGeneration({ agentId: rawAgentId, sessionId: rawSessionId, expectedGeneration = 0, signal, entries } = {}) {
    const agentId = required(rawAgentId, 'agentId'); const sid = required(rawSessionId, 'sessionId');
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw new Error('session_generation_invalid');
    if (!Array.isArray(entries)) throw new Error('session_entries_required');
    signal?.throwIfAborted();
    const now = this.clock();
    return withPostgresTransaction(this.pool, async client => {
      await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,'{}'::jsonb,$3,$3) ON CONFLICT(agent_id,session_id) DO NOTHING`, [agentId, sid, now]);
      const session = await client.query('SELECT metadata FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId, sid]);
      const currentGeneration = Number(session.rows[0]?.metadata?.generation || 0);
      if (currentGeneration !== expectedGeneration) throw new Error('session_generation_stale');
      const results = [];
      for (const item of entries) {
        signal?.throwIfAborted();
        results.push(await this.appendLocked(client, { agentId, sid, entry: item?.entry, idempotencyKey: item?.idempotencyKey, now }));
      }
      signal?.throwIfAborted();
      return results;
    }, { signal });
  }
  async appendIfAbsent(args = {}) { return this.append(args); }

  async read({ agentId: rawAgentId, sessionId: rawSessionId, limit = 20, after = 0 , signal, deadline } = {}) {
    const readQuery = (sql, values) => sessionReadQuery(this.pool, sql, values, { signal, deadline });
    const agentId = required(rawAgentId, 'agentId'); const sid = required(rawSessionId, 'sessionId'); const size = limitValue(limit); const cursor = cursorValue(after);
    const result = await readQuery(`SELECT sequence,entry FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 AND sequence>$3 ORDER BY sequence LIMIT $4`, [agentId, sid, cursor.toString(), size]);
    return result.rows.map(row => scopedHistoryEntry(agentId,rowEntry(row)));
  }

  // Resolve a durable chat ID in the active history (including compaction,
  // excluding older reset generations unless Archive explicitly requests them).
  // Discover only provider snapshots in this session and reset generation.
  // A run can span compactions. Newer active copies win over older originals.
  // Use the Proof index and lexical type field without coercing bodies to jsonb.
  async activeProviderEntries({ agentId, sessionId, runId, entryId = null, signal } = {}) {
    // Inline locators must not depend on the auxiliary run index. Legacy
    // originals can have a payload ID without an entry_id or run_key.
    const match = entryId == null ? 'e.run_key=$3'
      : `burrow_history_key(e.entry_key)=burrow_history_text($3) AND (e.entry_id=$3 OR NULLIF(e.entry_id,'') IS NULL)`;
    const { rows } = await sessionReadQuery(this.pool, `WITH candidates AS (
      SELECT e.entry_id,e.entry,0 AS priority,0::bigint AS generation,e.sequence
      FROM conversation_entries e WHERE e.agent_id=$1 AND e.session_id=$2 AND ${match}
      UNION ALL
      SELECT e.entry_id,e.entry,1,a.generation,e.ordinal FROM conversation_archive_entries e
      JOIN conversation_archives a ON a.agent_id=e.agent_id AND a.session_id=e.session_id AND a.archive_id=e.source_id
      JOIN conversation_sessions s ON s.agent_id=e.agent_id AND s.session_id=e.session_id
      WHERE e.agent_id=$1 AND e.session_id=$2 AND ${match} AND a.kind='compacted'
        AND a.generation>=COALESCE((s.metadata->>'resetGeneration')::bigint,
          (SELECT max(r.generation)+1 FROM conversation_archives r
            WHERE r.agent_id=$1 AND r.session_id=$2 AND r.kind='reset'),0)
    ) SELECT DISTINCT ON(entry_id) entry_id,entry,sequence FROM candidates
      JOIN conversation_sessions owner ON owner.agent_id=$1 AND owner.session_id=$2
      WHERE owner.metadata->>'forkedFrom' IS NULL AND (burrow_json_members(entry,ARRAY['type']))[1]::text='"provider_history"'
      ORDER BY entry_id,priority,generation DESC,sequence`, [agentId,sessionId,entryId ?? proofRunKey({ runId })], { signal });
    // Rename moves the owner row, never the original bytes. Only this
    // scoped projection follows it. A fork contains copies, not owned runs.
    return rows.map(row => ({ ...rowEntry(row), sessionId }));
  }

  async readActiveEntryById({ agentId, sessionId, entryId, signal, deadline, includeResetHistory = false, withOccurrence = false } = {}) {
    // The logical identity projection is indexed on both stores and includes
    // older rows with only a payload ID. Never parse archived bodies to find a
    // quote: validation runs before the browser receives send acknowledgment.
    const { rows } = await sessionReadQuery(this.pool, `SELECT sequence,entry,reset_archive FROM (
      SELECT e.sequence,e.entry,0 AS priority,0::bigint AS generation,'' AS source,false AS reset_archive FROM conversation_entries e
      WHERE e.agent_id=$1 AND e.session_id=$2 AND burrow_history_key(e.entry_key)=burrow_history_text($3)
        AND (e.entry_id=$3 OR NULLIF(e.entry_id,'') IS NULL)
      UNION ALL
      SELECT e.ordinal,e.entry,1,a.generation,a.archive_id,
        (a.kind='reset' OR a.generation<COALESCE((s.metadata->>'resetGeneration')::bigint,
          (SELECT max(r.generation)+1 FROM conversation_archives r WHERE r.agent_id=$1 AND r.session_id=$2 AND r.kind='reset'),0)
          OR COALESCE(a.created_at<=burrow_legacy_instant(s.metadata->>'resetAt'),false))
      FROM conversation_archive_entries e
      JOIN conversation_archives a ON a.agent_id=e.agent_id AND a.session_id=e.session_id AND a.archive_id=e.source_id
      JOIN conversation_sessions s ON s.agent_id=e.agent_id AND s.session_id=e.session_id
      WHERE e.agent_id=$1 AND e.session_id=$2 AND ($4::boolean OR (a.kind='compacted'
        AND a.generation>=COALESCE((s.metadata->>'resetGeneration')::bigint,
          (SELECT max(r.generation)+1 FROM conversation_archives r
            WHERE r.agent_id=$1 AND r.session_id=$2 AND r.kind='reset'),0)))
        AND burrow_history_key(e.entry_key)=burrow_history_text($3)
        AND (e.entry_id=$3 OR NULLIF(e.entry_id,'') IS NULL)
    ) matches ORDER BY priority,generation DESC,source DESC,sequence LIMIT 1`, [agentId, sessionId, entryId, includeResetHistory], { signal, deadline });
    if (withOccurrence && rows[0]) return { entry: rowEntry(rows[0]), session_id: sessionId, reset_archive: rows[0].reset_archive };
    return rowEntry(rows[0]);
  }

  async readMessageTail({ agentId: rawAgentId, sessionId: rawSessionId, limit = 200, before = null, roomRanges = null } = {}) {
    const agentId = required(rawAgentId, 'agentId'); const sessionId = required(rawSessionId, 'sessionId');
    const size = limitValue(limit); let cursor = before == null ? null : cursorValue(before).toString();
    const matches = [];
    while (matches.length <= size) {
      const values = [agentId, sessionId, cursor, 256];
      const scope = agentId === 'group-channel' ? groupEraSQL(values, roomRanges) : '';
      const { rows } = await this.pool.query(`SELECT sequence,entry FROM conversation_entries e
        WHERE agent_id=$1 AND session_id=$2 AND ($3::bigint IS NULL OR sequence<$3::bigint) ${scope}
        ORDER BY sequence DESC LIMIT $4`, values);
      for (const row of rows) {
        if (row.entry.type === 'message') matches.push(rowEntry(row));
        if (matches.length > size) break;
      }
      if (matches.length > size || rows.length < 256) break;
      cursor = String(rows.at(-1).sequence);
    }
    const hasMore = matches.length > size;
    const entries = matches.slice(0, size).reverse();
    return { entries, olderCursor: hasMore ? String(entries[0].sequence) : null };
  }

  async projection({ agentId, sessionId, visibility, limit, predicate = null, transactionClient = null, indexedVisibility = false }) {
    // Display reads use the existing conservative GIN candidate projection, then
    // compare the visibility scalar before hydrating matching entries.
    // Validate before native extraction: unrelated NUL/surrogate escapes or
    // JSONB-incompatible numbers must use the lossless lexical fallback. Both
    // paths preserve escaped keys/values and JS's last-member semantics. NULL
    // grams stay eligible. Normal payloads avoid a PL/pgSQL scan of every body.
    // Keep the older generic path for callers on pre-Archive schemas.
    const aid = required(agentId, 'agentId'); const sid = required(sessionId, 'sessionId');
    const grams = indexedVisibility ? [...new Set(Array.from({ length: visibility.length - 2 }, (_, i) => visibility.slice(i, i + 3)))] : null;
    const candidate = indexedVisibility ? `AND (search_grams IS NULL OR search_grams @> $5::text[])
        AND CASE WHEN search_grams IS NULL OR search_grams @> $5::text[] THEN
          CASE WHEN pg_input_is_valid(entry::text,'jsonb') THEN entry::jsonb->'visibility'=to_jsonb($6::text)
            ELSE burrow_history_key((burrow_json_members(entry,ARRAY['visibility']))[1]::text)=burrow_history_text($6) END
          ELSE false END` : '';
    const size = limitValue(limit); const matches = []; let before = null;
    while (matches.length < size) {
      const result = await (transactionClient || this.pool).query(`SELECT sequence,entry FROM conversation_entries
        WHERE agent_id=$1 AND session_id=$2 AND ($3::bigint IS NULL OR sequence<$3::bigint)
        ${candidate}
        ORDER BY sequence DESC LIMIT $4`, [aid, sid, before, 256, ...(indexedVisibility ? [grams, visibility] : [])]);
      for (const row of result.rows) {
        if (row.entry.visibility === visibility && (!predicate || predicate(row.entry))) matches.push(rowEntry(row));
        if (matches.length === size) break;
      }
      if (result.rows.length < 256) break;
      before = String(result.rows.at(-1).sequence);
    }
    return matches.reverse();
  }

  async page(args = {}) {
    const size = limitValue(args.limit); const cursor = cursorValue(args.after); const agentId = required(args.agentId, 'agentId'); const sid = required(args.sessionId, 'sessionId');
    const result = await sessionReadQuery(this.pool, `SELECT sequence,entry FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 AND sequence>$3 ORDER BY sequence LIMIT $4`, [agentId, sid, cursor.toString(), size + 1], args);
    const hasMore = result.rows.length > size; const rows = hasMore ? result.rows.slice(0, size) : result.rows;
    return { entries: rows.map(row => scopedHistoryEntry(agentId,rowEntry(row))), next: hasMore ? String(rows.at(-1).sequence) : null, hasMore };
  }

  async searchRecallCandidates(args = {}) { return searchRecallCandidates(this.pool, args); }
  // Exact retained sources only. No semantic lookup or re-ranking on Proof reads.
  async studderTitles({agentId, ids, signal, deadline}) {
    const { rows } = await sessionReadQuery(this.pool, `SELECT id,title FROM brain_memories
      WHERE agent_id=$1 AND id=ANY($2::text[]) AND deleted_at IS NULL`, [agentId, ids], {signal, deadline});
    return new Map(rows.map(row => [row.id,row.title]));
  }

  async studderEntry({agentId, ref, signal, deadline}) {
    const room = ref.kind === 'group';
    const sessionId = room ? ref.channelId : ref.sessionId;
    if (!room && (agentId !== ref.agentId || (sessionId.startsWith('group-') &&
        (await this.listLegacyGroupParticipantSessions({agentId,sessionIds:[sessionId],signal,deadline})).length))) return null;
    const entry = await this.readActiveEntryById({agentId:room ? 'group-channel' : agentId,
      sessionId, entryId:ref.entryId, includeResetHistory:!room, signal, deadline});
    if (entry?.id !== ref.entryId) return null;
    if (room && !groupEntryVisible(entry, await groupEraRanges(this, agentId))) return null;
    const access = room ? await sessionReadQuery(this.pool, `SELECT 1 FROM group_channels g
      JOIN conversation_sessions s ON s.agent_id='group-channel' AND s.session_id=g.id
      WHERE g.id=$1 AND g.deleted_at IS NULL AND $2=ANY(g.participant_agent_ids)
      AND COALESCE(s.metadata->>'roomGeneration','0')=$3`, [sessionId,agentId,ref.generation], {signal,deadline}) :
      await sessionReadQuery(this.pool, `SELECT 1 FROM conversation_sessions s
        WHERE s.agent_id=$1 AND s.session_id=$2 AND ${privateDialogue}`, [agentId,sessionId], {signal,deadline});
    return access.rowCount === 1 ? entry : null;
  }

  async suggestDialogue(input) {
    const {agentId,sessionId,signal,deadline} = input;
    const lanes = sessionIds => this.listLegacyGroupParticipantSessions({agentId,sessionIds,signal,deadline});
    if (!input.room && sessionId.startsWith('group-') && (await lanes([sessionId])).length) { input.onSkip?.(); return []; }
    const roomRanges = input.room && input.roomRanges === undefined ? await groupEraRanges(this, agentId) : input.roomRanges;
    const hits = await suggestDialogue(this.pool,this.embeddings,{...input, roomRanges});
    if (input.room) return hits;
    // A private session name can start with group-. Check durable provenance.
    const possible = [...new Set(hits.map(r=>r.session_id).filter(id=>id.startsWith('group-')))];
    if (!possible.length) return hits;
    const participants = new Set(await lanes(possible));
    return hits.filter(r=>!participants.has(r.session_id));
  }
  async recallNeighbors(args = {}) { return recallNeighbors(this.pool, args); }

  // Indexed candidate pages; final query/ranking/filter semantics stay in JS.
  async searchEvidencePage(args = {}) { return this.archiveReads.searchEvidencePage(args); }

  async lastOperatorMessageAt(args = {}) { return this.archiveReads.lastOperatorMessageAt(args); }

  async hasSessions({ agentId }) {
    const result = await this.pool.query('SELECT 1 FROM conversation_sessions WHERE agent_id=$1 LIMIT 1', [required(agentId, 'agentId')]);
    return result.rows.length > 0;
  }

  async listSessions({ agentId: rawAgentId, includeArchived = true, updatedSince = null, summaryFields = null, sessionIds = null, omitCounts = false, candidateLimit = null, signal, deadline } = {}) {
    const values = [required(rawAgentId, 'agentId')];
    const since = updatedSince ? `AND s.updated_at > $${values.push(updatedSince)}` : '';
    // Keep both forms of the internal-session markers until the UI reader
    // removes private projections. Preserve explicit nulls and absent keys.
    let metadata = 's.metadata';
    let continuity = '(SELECT head FROM continuity_state c WHERE c.agent_id=s.agent_id AND c.session_id=s.session_id)';
    if (summaryFields) {
      const markers = ['contextIsolation', 'workflowFollowThroughExecution'];
      const top = values.push([...summaryFields.top, ...markers, 'metadata']);
      const nested = values.push([...summaryFields.nested, ...markers]);
      metadata = `COALESCE((SELECT jsonb_object_agg(f.key,
          CASE WHEN f.key='metadata' AND jsonb_typeof(f.value)='object' THEN
            COALESCE((SELECT jsonb_object_agg(n.key,n.value) FROM jsonb_each(f.value) n
              WHERE n.key=ANY($${nested}::text[])), '{}'::jsonb)
          ELSE f.value END)
        FROM jsonb_each(CASE WHEN jsonb_typeof(s.metadata)='object' THEN s.metadata ELSE '{}'::jsonb END) f
        WHERE f.key=ANY($${top}::text[])), '{}'::jsonb)`;
      continuity = 'NULL';
    }
    const ids = sessionIds ? `AND s.session_id = ANY($${values.push(sessionIds)}::text[])` : '';
    const bound = candidateLimit == null ? '' : `LIMIT $${values.push(candidateLimit)}`;
    const counts = omitCounts && summaryFields ? '' : ` || (${liveCountProjection()})`;
    // Bound candidates before projecting metadata or inspecting live transcripts.
    const result = await sessionReadQuery(this.pool, `SELECT session_id,
      ${metadata}${counts} AS metadata, created_at, updated_at, ${continuity} AS continuity_head
      FROM (SELECT agent_id, session_id, metadata, created_at, updated_at FROM conversation_sessions s
        WHERE s.agent_id=$1 ${since} ${ids}
        ${includeArchived ? '' : "AND COALESCE((metadata->>'archived')::boolean,false)=false"}
        ORDER BY updated_at DESC ${bound}) s
      ORDER BY updated_at DESC`, values, { signal, deadline });
    return result.rows.map(row => {
      const record = { ...row.metadata, ...(row.continuity_head ? { continuityHead: row.continuity_head } : {}),
        sessionId: row.session_id, createdAt: row.created_at, updatedAt: row.updated_at };
      if (typeof record.externalModOwnerId === 'string' && record.externalModOwnerId && !record.displayName) {
        const owner = record.externalModOwnerId.replace(/-/g, ' ').replace(/\b[a-z]/g, c => c.toUpperCase());
        record.displayName = record.label || `${owner} chat · ${new Date(row.created_at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
      }
      return record;
    });
  }

  // A single statement gives metadata, retained generations and active entries one
  // MVCC snapshot. Reset documents are separate exports, never active history.
  async exportRawEvidence(args = {}) { return this.archiveReads.exportRawEvidence(args); }

  async exportTranscript(args = {}) { return this.archiveReads.exportTranscript(args); }


  // Native Archive detail pages keep retained bodies in PostgreSQL until the
  // bounded canonical page has been selected.
  async readArchiveTranscriptPage(args = {}) { return this.archiveReads.readArchiveTranscriptPage(args); }

  async listLegacyGroupParticipantSessions({ agentId, sessionIds, signal, deadline } = {}) {
    if (!sessionIds.length) return [];
    return withArchiveRead(this.pool, async client => {
      if (!await this.hasProofProjection(client)) return [];
      const { rows } = await client.query(`SELECT session_id FROM unnest($2::text[]) s(session_id)
        WHERE ${groupParticipantRunProvenanceSQL('$1::text', 's.session_id')}`, [agentId, sessionIds]);
      return rows.map(row => row.session_id);
    }, { signal, deadline });
  }

  async listGroupChannelArchiveCatalog(args) { return listGroupChannelArchiveCatalog(this.pool, args); }

  async listGroupChannelArchiveCalendarDates(args) { return listGroupChannelArchiveCalendarDates(this.pool, args); }

  async readGroupChannelArchivePage(args) { return readGroupChannelArchivePage(this.pool, args); }

  // Chat pages need all the activity for the assistant runs they display,
  // including batches copied out of the live tail by session compaction.
  async minionPageToolActivity({ agentId, sessionId, entries, transactionClient }) {
    const keys = [...new Set(entries.filter(entry => entry.role === 'assistant').map(proofRunKey).filter(Boolean))];
    const activity = await this.activeRunEntries({agentId,sessionId,keys,visibility:'activity',transactionClient});
    return activity.filter(entry => entry.metadata?.toolActivity);
  }

  // Current reset generation only, including compacted entries. The caller
  // supplies its transaction so recovery sees the locked session snapshot.
  async activeRunEntries({agentId,sessionId,keys,visibility:requestedVisibility,transactionClient}) {
    if (!keys.length) return [];
    const indexed = await this.hasProofProjection(transactionClient);
    const runMatch = alias => indexed ? `${alias}.run_key=ANY($3::text[])`
      : `encode(convert_to((burrow_json_members(${alias}.entry,ARRAY['runId']))[1]::text,'UTF8'),'hex')=ANY($3::text[])`;
    const visibility = alias => `burrow_history_key((burrow_json_members(${alias}.entry,ARRAY['visibility']))[1]::text)=burrow_history_text($4::text)`;
    const { rows } = await transactionClient.query(`WITH candidates AS (
      SELECT e.entry_id,e.sequence,e.entry FROM conversation_entries e
      WHERE e.agent_id=$1 AND e.session_id=$2 AND ${runMatch('e')} AND ${visibility('e')}
      UNION ALL
      SELECT e.entry_id,e.ordinal,e.entry FROM conversation_archive_entries e
      JOIN conversation_archives a ON a.agent_id=e.agent_id AND a.session_id=e.session_id AND a.archive_id=e.source_id
      WHERE e.agent_id=$1 AND e.session_id=$2 AND ${runMatch('e')} AND a.kind='compacted'
        AND a.generation>=COALESCE((SELECT (metadata->>'resetGeneration')::bigint FROM conversation_sessions
          WHERE agent_id=$1 AND session_id=$2), (SELECT max(generation)+1 FROM conversation_archives
          WHERE agent_id=$1 AND session_id=$2 AND kind='reset'), 0)
        AND ${visibility('e')}
    ) SELECT sequence,entry FROM (SELECT DISTINCT ON (entry_id) entry_id,sequence,entry
      FROM candidates ORDER BY entry_id,sequence) deduplicated ORDER BY sequence`, [agentId, sessionId, keys, requestedVisibility]);
    return rows.map(rowEntry);
  }

  // Page, live projections and metadata must share one reset-generation snapshot.
  async readActiveSessionDisplay(args = {}) {
    return withArchiveRead(this.pool, async transactionClient => {
      const page = await readArchiveTranscriptPage(this.pool, args, transactionClient);
      if (!page || page.archiveSnapshot) return { page, activity: [], liveChat: [] };
      const { rows: [identity] } = await transactionClient.query('SELECT session_uuid FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2', [args.agentId, args.sessionId]);
      page.sessionUuid = identity?.session_uuid;
      const minion = page.metadata.sessionKind === 'subagent' || page.metadata.parentChild === true;
      const pageActivity = minion ? await this.minionPageToolActivity({ ...args, entries: page.entries, transactionClient }) : [];
      if (args.before) return { page, activity: pageActivity, liveChat: [] };
      const activity = await this.projection({ ...args, visibility: 'activity', limit: 20, transactionClient, indexedVisibility: true });
      const liveChat = await this.projection({ ...args, visibility: 'chat', limit: 200, transactionClient, indexedVisibility: true });
      return { page, activity: minion ? [...pageActivity, ...activity.filter(entry => !entry.metadata?.toolActivity)] : activity, liveChat };
    }, args);
  }

  // Reconstruct a reset's entire conversation without rewriting immutable
  // evidence. The target's generation window, not today's live metadata, owns
  // its history. One statement gives selection and payloads one MVCC snapshot.
  async exportArchiveTranscript(args = {}) { return this.archiveReads.exportArchiveTranscript(args); }

  async agentActivity({ agentId } = {}) { return readPostgresAgentActivity(this.pool, agentId); }
  async agentActivitySnapshot({ agentId } = {}) { return readPostgresAgentActivitySnapshot(this.pool, agentId); }

  async getMetadata({ agentId: rawAgentId, sessionId: rawSessionId, signal, deadline } = {}) {
    const sql = `SELECT metadata || (${liveCountProjection()}) AS metadata,created_at,updated_at
      FROM conversation_sessions s WHERE agent_id=$1 AND session_id=$2`;
    const args = [required(rawAgentId, 'agentId'), required(rawSessionId, 'sessionId')];
    const result = await sessionReadQuery(this.pool, sql, args, { signal, deadline });
    if (!result.rows[0]) return null;
    return { ...result.rows[0].metadata, createdAt: result.rows[0].created_at, updatedAt: result.rows[0].updated_at };
  }

  async writeMetadata({ agentId: rawAgentId, sessionId: rawSessionId, metadata = {} } = {}) {
    const agentId = required(rawAgentId, 'agentId'); const sid = required(rawSessionId, 'sessionId'); const now = this.clock();
    return withPostgresTransaction(this.pool, async (client) => {
      const result = await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,$3::jsonb,$4,$4) ON CONFLICT(agent_id,session_id) DO UPDATE SET metadata=$3::jsonb,updated_at=$4 RETURNING created_at,updated_at`, [agentId, sid, JSON.stringify(metadata), now]);
      return { ...metadata, createdAt: result.rows[0].created_at, updatedAt: result.rows[0].updated_at };
    });
  }

  async updateMetadata({ agentId, sessionId, update } = {}) {
    const aid=required(agentId,'agentId'); const sid=required(sessionId,'sessionId');
    if (typeof update !== 'function') throw new TypeError('metadata_update_required');
    return withPostgresTransaction(this.pool,async client=>{
      const now=this.clock();
      await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,'{}'::jsonb,$3,$3) ON CONFLICT DO NOTHING`,[aid,sid,now]);
      const row=await client.query('SELECT metadata FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE',[aid,sid]);
      const metadata=await update(row.rows[0].metadata);
      await client.query('UPDATE conversation_sessions SET metadata=$3::jsonb,updated_at=$4 WHERE agent_id=$1 AND session_id=$2 AND metadata IS DISTINCT FROM $3::jsonb',[aid,sid,JSON.stringify(metadata),now]);
      return metadata;
    });
  }

  async patchMetadata({ agentId, sessionId, expectedSessionUuid = null, metadata = {} } = {}) {
    const now = this.clock();
    const result = await this.pool.query(`UPDATE conversation_sessions SET metadata=metadata || $3::jsonb,updated_at=$4 WHERE agent_id=$1 AND session_id=$2 AND ($5::uuid IS NULL OR session_uuid=$5) RETURNING metadata`, [required(agentId,'agentId'),required(sessionId,'sessionId'),JSON.stringify(metadata),now,expectedSessionUuid]);
    return result.rows[0]?.metadata || null;
  }

  async patchArchiveMetadata({ agentId, sessionId, archiveId, metadata = {} } = {}) {
    const result = await this.pool.query(`UPDATE conversation_archives SET metadata=CASE WHEN $4::jsonb ? 'resetGeneration' AND metadata->'resetGeneration' IS DISTINCT FROM $4::jsonb->'resetGeneration' THEN (metadata || $4::jsonb) - 'archiveTranscriptTurnCount' ELSE metadata || $4::jsonb END WHERE agent_id=$1 AND session_id=$2 AND archive_id=$3 RETURNING metadata`, [required(agentId,'agentId'),required(sessionId,'sessionId'),required(archiveId,'archiveId'),JSON.stringify(metadata)]);
    return result.rows[0]?.metadata || null;
  }

  async compact({ agentId: rawAgentId, sessionId: rawSessionId, summary, tailEntries = [], expectedEntries = null, expectedGeneration = null, signal } = {}) {
    const agentId = required(rawAgentId, 'agentId'); const sid = required(rawSessionId, 'sessionId');
    if (!summary || typeof summary !== 'object' || !String(summary.text || '').trim()) throw new Error('session_compaction_summary_required');
    const now = this.clock();
    return withPostgresTransaction(this.pool, async (client) => {
      await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,'{}'::jsonb,$3,$3) ON CONFLICT DO NOTHING`, [agentId, sid, now]);
      const session = await client.query('SELECT metadata FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId, sid]);
      const prior = session.rows[0]?.metadata || {};
      const old = await client.query('SELECT sequence,entry,entry_id FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 ORDER BY sequence', [agentId, sid]);
      const currentGeneration = Number(prior.generation || 0);
      if (expectedGeneration !== null && expectedGeneration !== undefined && Number(expectedGeneration) !== currentGeneration) {
        return { stale: true, currentEntries: old.rows.map(rowEntry), metadata: prior };
      }
      if (Array.isArray(expectedEntries)) {
        const expectedIds = expectedEntries.map(entry => String(entry?.id || ''));
        const currentIds = old.rows.map(row => String(row.entry?.id || ''));
        if (expectedIds.length !== currentIds.length || expectedIds.some((id, index) => id !== currentIds[index])) {
          return { stale: true, currentEntries: old.rows.map(rowEntry), metadata: prior };
        }
      }
      const archiveId = old.rows.length ? randomUUID() : null;
      const generation = Number(prior.generation || 0) + 1;
      if (archiveId) await client.query('INSERT INTO conversation_archives(agent_id,session_id,archive_id,generation,kind,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)', [agentId, sid, archiveId, generation - 1, 'compacted', JSON.stringify({ ...prior, compressionSummary: summary }), now]);
      const hasProofProjection = await this.hasProofProjection(client);
      const projections = 'entry_key,search_projection,search_grams,has_payload_id,has_compression_summary,operator_at,operator_ts_fallback,operator_projected';
      const runColumn = hasProofProjection ? ',run_key' : '';
      // Copy originals in bounded ordered ranges, including relational identity and
      // projections. Never reserialize payloads or recompute their candidate index.
      for (let offset = 0; offset < old.rows.length; offset += COMPACTION_COPY_BATCH_SIZE) {
        signal?.throwIfAborted();
        const batch = old.rows.slice(offset, offset + COMPACTION_COPY_BATCH_SIZE);
        await client.query(`INSERT INTO conversation_archive_entries
          (agent_id,session_id,source_store,source_id,ordinal,entry,created_at,archive_kind,generation,entry_id,idempotency_key,${projections}${runColumn})
          SELECT agent_id,session_id,'archive',$3,sequence,entry,created_at,'compacted',$4,entry_id,idempotency_key,${projections}${runColumn}
          FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 AND sequence >= $5::bigint AND sequence <= $6::bigint
          ORDER BY sequence`, [agentId,sid,archiveId,generation-1,String(batch[0].sequence),String(batch.at(-1).sequence)]);
      }
      const retained = Array.isArray(tailEntries) ? tailEntries : [];
      const originals = matchCompactionOccurrences(old.rows, retained, sid);
      await client.query('DELETE FROM conversation_entries WHERE agent_id=$1 AND session_id=$2', [agentId, sid]);
      const summaryEntry = { id: randomUUID(), ts: now, sessionId: sid, type: 'summary', role: null, content: String(summary.text), visibility: 'debug', entersPrompt: false, metadata: { compressionSummary: summary } };
      const insertNew = async entry => {
        const args = [agentId,sid,text(entry.id).trim() || randomUUID(),null,JSON.stringify(entry),now];
        if (hasProofProjection) await client.query('INSERT INTO conversation_entries(agent_id,session_id,entry_id,idempotency_key,entry,created_at,run_key) VALUES($1,$2,$3,$4,$5::json,$6,$7)', [...args,proofRunKey(entry)]);
        else await client.query('INSERT INTO conversation_entries(agent_id,session_id,entry_id,idempotency_key,entry,created_at) VALUES($1,$2,$3,$4,$5::json,$6)', args);
      };
      await insertNew(summaryEntry);
      for (let offset = 0; offset < retained.length;) {
        signal?.throwIfAborted();
        if (!originals[offset]) {
          await insertNew(retained[offset++]);
          continue;
        }
        // Consecutive matched occurrences share one copy. WITH ORDINALITY keeps
        // arbitrary caller order, and omitted sequence allocates fresh cursors.
        const ordinals = [];
        while (offset < retained.length && originals[offset] && ordinals.length < COMPACTION_COPY_BATCH_SIZE) {
          ordinals.push(String(originals[offset++].sequence));
        }
        await client.query(`INSERT INTO conversation_entries
          (agent_id,session_id,entry_id,idempotency_key,entry,created_at,${projections}${runColumn})
          SELECT e.agent_id,e.session_id,e.entry_id,e.idempotency_key,e.entry,$5,${projections.split(',').map(column => `e.${column}`).join(',')}${hasProofProjection ? ',e.run_key' : ''}
          FROM unnest($4::bigint[]) WITH ORDINALITY AS retained(ordinal,position)
          JOIN conversation_archive_entries e ON e.agent_id=$1 AND e.session_id=$2 AND e.source_store='archive' AND e.source_id=$3 AND e.ordinal=retained.ordinal
          ORDER BY retained.position`, [agentId,sid,archiveId,ordinals,now]);
      }
      const next = { ...prior, generation, archived: false, transcriptGeneration: randomUUID(), activeTranscript: 'postgres', archiveId, updatedAt: now, turnCount: 1 + retained.length, chatTurnCount: retained.filter(isChatTurn).length };
      await client.query('UPDATE conversation_sessions SET metadata=$3::jsonb,updated_at=$4 WHERE agent_id=$1 AND session_id=$2', [agentId, sid, JSON.stringify(next), now]);
      return { archiveId, generation, summaryEntry, retainedCount: retained.length, metadata: next };
    }, { signal });
  }

  // The named history row is the cross-process family lock. Reservations are
  // durable even before a continuity head exists; an unfinished exchange is not
  // inferred closed merely because its most recent reply returned.
  async prepareA2AHistory({ agentId, sessionId, executionSessionId, deliveryId, sourceAgentId, sourceSessionId, sourceRunId }) {
    if (sessionId === 'default') throw new Error('context_boundary_named_session_required');
    await this.updateMetadata({ agentId, sessionId: executionSessionId, update: metadata => {
      const previous = metadata.a2aExchange;
      // Same-parent deliveries share history. An untracked (legacy) open
      // reservation must still protect it until parent completion.
      const open = previous?.state === 'open' ? previous.openDeliveryIds ?? [null] : [];
      return {
        ...metadata, contextIsolation: { ...metadata.contextIsolation, historySessionId: sessionId },
        a2aExchange: {
          state: 'open', sourceAgentId, sourceSessionId, sourceRunId,
          openDeliveryIds: [...new Set([...open, deliveryId ?? null])],
        },
      };
    } });
    return this.reset({ agentId, sessionId, freshExecutionSessionId: executionSessionId, a2aReservation: true });
  }

  async idleResetSkip({ agentId, sessionId }, db = this.pool) {
    const { rows: [state] } = await db.query(`SELECT
      EXISTS (SELECT 1 FROM continuity_state WHERE agent_id=$1 AND session_id=$2
        AND (head_state IN ('running','finalizing') OR queue_status IN ('pending','running')))
      OR EXISTS (SELECT 1 FROM chat_inputs WHERE agent_id=$1 AND session_id=$2
        AND status IN ('queued','held','running')) AS busy,
      EXISTS (SELECT 1 FROM conversation_entries WHERE agent_id=$1 AND session_id=$2) AS populated`,
    [agentId, sessionId]);
    return state.busy ? 'busy' : state.populated ? null : 'empty';
  }

  async reset({ agentId: rawAgentId, sessionId: rawSessionId, metadata = {}, operationId = null, freshExecutionSessionId = null, a2aReservation = false, idleOnly = false } = {}) {
    const agentId = required(rawAgentId, 'agentId'); const sid = required(rawSessionId, 'sessionId'); const now = this.clock();
    return withPostgresTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [migrationLockKey(`burrow-session-boundary:${JSON.stringify([agentId,sid])}`)]);
      if (!idleOnly) await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,'{}'::jsonb,$3,$3) ON CONFLICT DO NOTHING`, [agentId, sid, now]);
      const session = await client.query('SELECT metadata FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId, sid]);
      const prior = session.rows[0]?.metadata || {};
      if (idleOnly) {
        if (!session.rows.length) return { ok: true, skipped: 'empty' };
        // Recheck after locking: new input may have arrived during the handoff.
        if (operationId && prior.resetOperationId === operationId) return { ok: true, skipped: 'reset' };
        const skipped = await this.idleResetSkip({ agentId, sessionId: sid }, client);
        if (skipped) return { ok: true, skipped };
      }
      if (freshExecutionSessionId) {
        if (sid === 'default') throw new Error('context_boundary_named_session_required');
        const execution = await client.query('SELECT metadata FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId, freshExecutionSessionId]);
        const executionMetadata = execution.rows[0]?.metadata;
        if (executionMetadata?.contextIsolation?.historySessionId !== sid) throw new Error('context_history_reset_execution_required');
        // Durable per-execution receipt: retrying any older run must not erase
        // its own projected turns (or a newer run's visible history).
        if (executionMetadata.contextIsolation.historyReset) return { ok: true, replay: true };
        if (a2aReservation) {
          const open = await client.query(`SELECT s.session_id FROM conversation_sessions s
            WHERE s.agent_id=$1 AND s.session_id<>$3 AND s.metadata->'contextIsolation'->>'historySessionId'=$2
            AND s.metadata->'a2aExchange'->>'state'='open'
            AND NOT EXISTS (SELECT 1 FROM continuity_log parent
              WHERE parent.agent_id=s.metadata->'a2aExchange'->>'sourceAgentId'
              AND parent.session_id=s.metadata->'a2aExchange'->>'sourceSessionId'
              AND parent.head->>'runId'=s.metadata->'a2aExchange'->>'sourceRunId'
              AND parent.head->>'state'='completed') LIMIT 1`, [agentId, sid, freshExecutionSessionId]);
          await client.query(`UPDATE conversation_sessions SET metadata=metadata ||
            jsonb_build_object('a2aExchange',metadata->'a2aExchange' || jsonb_build_object('state','open')) WHERE agent_id=$1 AND session_id=$2`, [agentId, freshExecutionSessionId]);
          if (open.rows.length) {
            await client.query(`UPDATE conversation_sessions SET metadata=jsonb_set(metadata,'{contextIsolation,historyReset}','true'::jsonb)
              WHERE agent_id=$1 AND session_id=$2`, [agentId, freshExecutionSessionId]);
            return { ok: true, deferred: true };
          }
        }
        const busy = await client.query(`SELECT s.session_id FROM conversation_sessions s
          LEFT JOIN continuity_state c USING(agent_id,session_id)
          WHERE s.agent_id=$1 AND (s.session_id=$2 OR s.metadata->'contextIsolation'->>'historySessionId'=$2)
          AND (c.head_state IN ('running','finalizing','interrupted') OR c.queue_status IN ('pending','running')
            OR c.manifest->>'status'='interrupted'
            OR (s.metadata->'contextIsolation'->>'historyReset'='true' AND c.head_state IS NULL)) LIMIT 1`, [agentId, sid]);
        if (busy.rows.length) {
          if (!a2aReservation) throw new Error('context_history_reset_busy');
          await client.query(`UPDATE conversation_sessions SET metadata=jsonb_set(metadata,'{contextIsolation,historyReset}','true'::jsonb)
            WHERE agent_id=$1 AND session_id=$2`, [agentId, freshExecutionSessionId]);
          return { ok: true, deferred: true };
        }
        await client.query(`UPDATE conversation_sessions SET metadata=jsonb_set(metadata,'{contextIsolation,historyReset}','true'::jsonb),updated_at=$3
          WHERE agent_id=$1 AND session_id=$2`, [agentId, freshExecutionSessionId, now]);
      }
      // Fence accepted input ownership in the same transaction as archival. A
      // submission racing reset either belongs to this archived generation or
      // the next one; it can never become invisible pending work.
      if (!idleOnly && (await client.query("SELECT to_regclass('chat_inputs') AS relation")).rows[0].relation) {
        await fenceChatInputsForReset(client, { agentId, sessionId:sid, generation:Number(prior.resetGeneration || 0), now });
      }
      // Keep the head generation monotonic, but revoke all old ownership and recovery.
      await client.query(`UPDATE continuity_state SET head=(head::jsonb || jsonb_build_object('state','reset','ownerId',NULL))::json,
        head_state='reset',owner_id=NULL,manifest=NULL,queue=NULL,queue_status=NULL,auto_resume=false,queued_at=NULL,updated_at=$3
        WHERE agent_id=$1 AND session_id=$2`, [agentId,sid,now]);
      await client.query(`INSERT INTO continuity_log(agent_id,session_id,head,manifest,queue,created_at)
        SELECT agent_id,session_id,head,manifest,queue,$3 FROM continuity_state WHERE agent_id=$1 AND session_id=$2`, [agentId,sid,now]);
      // Reset needs existence, not 28 MB of JSON transferred to Node and parsed.
      const rows = await client.query('SELECT 1 FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 LIMIT 1', [agentId, sid]);
      const archiveId = rows.rows.length ? randomUUID() : null;
      const generation = Number(prior.generation || 0) + 1;
      // Materialize the reconstructed count once at reset, not on every Archive
      // listing page. This uses the same occurrence identity/window as the legacy
      // listing fallback, including id-less duplicates and compacted overlaps.
      // Canonical counts have the same cold numeric/array coercion branches as
      // Archive discovery. Avoid compiling those branches while holding reset's
      // session lock, and restore this transaction's caller setting afterwards.
      const countJit = archiveId ? (await client.query("SELECT current_setting('jit') AS value")).rows[0].value : null;
      if (archiveId) await client.query('SET LOCAL jit=off');
      const archiveTranscriptTurnCount = archiveId ? Number((await client.query(`
        SELECT count(DISTINCT identity) AS count FROM (
          SELECT COALESCE('payload:' || ${archivePayloadKeySQL('e')},
            'occurrence:' || NULLIF(e.entry_id,''), 'row:' || e.source_id || ':' || e.ordinal::text) AS identity
          FROM conversation_archive_entries e JOIN conversation_archives a
            ON a.agent_id=e.agent_id AND a.session_id=e.session_id AND a.archive_id=e.source_id
          WHERE a.agent_id=$1 AND a.session_id=$2 AND a.kind='compacted'
            AND a.generation<=$3::bigint AND a.generation>=COALESCE($4::bigint,
              (SELECT max(r.generation)+1 FROM conversation_archives r
                WHERE r.agent_id=$1 AND r.session_id=$2 AND r.kind='reset' AND r.generation<$3::bigint),0)
          UNION ALL
          SELECT COALESCE('payload:' || ${archivePayloadKeySQL('e')},
            'occurrence:' || NULLIF(e.entry_id,''), 'row:live:' || e.sequence::text)
          FROM conversation_entries e WHERE e.agent_id=$1 AND e.session_id=$2
        ) occurrences`, [agentId, sid, generation - 1, prior.resetGeneration ?? null])).rows[0].count) : null;
      if (archiveId) await client.query("SELECT set_config('jit',$1,true)", [countJit]);
      if (archiveId) await client.query('INSERT INTO conversation_archives(agent_id,session_id,archive_id,generation,kind,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)', [agentId, sid, archiveId, generation - 1, 'reset', JSON.stringify({ ...prior, ...metadata, sourceSessionId: sid, archivedAt: now, chatTurnCount: null, archiveTranscriptTurnCount }), now]);
      const resetProofColumn = await this.hasProofProjection(client) ? ',run_key' : '';
      // Older direct-schema fixtures do not include the chat projection yet.
      // Production always has v82+, and copies its completed marker verbatim.
      const hasChatProjection = (await client.query(`SELECT EXISTS(SELECT 1 FROM information_schema.columns
        WHERE table_schema=current_schema() AND table_name='conversation_entries' AND column_name='archive_chat_projected') AS available`)).rows[0]?.available === true;
      const projections = 'entry_key,search_projection,search_grams,has_payload_id,has_compression_summary,operator_at,operator_ts_fallback,operator_projected'
        + (hasChatProjection ? ',archive_chat_visible,archive_chat_at,archive_chat_projected' : '');
      if (archiveId) await client.query(`INSERT INTO conversation_archive_entries
        (agent_id,session_id,source_store,source_id,ordinal,entry,created_at,archive_kind,generation,entry_id,idempotency_key,${projections}${resetProofColumn})
        SELECT agent_id,session_id,'archive',$3,sequence,entry,created_at,$4,$5,entry_id,idempotency_key,${projections}${resetProofColumn}
        FROM conversation_entries WHERE agent_id=$1 AND session_id=$2`, [agentId,sid,archiveId,'reset',generation-1]);
      await client.query('DELETE FROM conversation_entries WHERE agent_id=$1 AND session_id=$2', [agentId, sid]);
      const next = { ...prior, ...metadata, generation, resetGeneration: generation, archived: false, resetAt: now, resetOperationId: operationId, archiveId, turnCount: 0, chatTurnCount: 0 };
      delete next.readEvidence;
      await client.query('UPDATE conversation_sessions SET metadata=$3::jsonb,updated_at=$4 WHERE agent_id=$1 AND session_id=$2', [agentId, sid, JSON.stringify(next), now]);
      return { ok: true, agentId, sessionId: sid, archiveId, generation, metadata: { ...next, updatedAt: now } };
    });
  }

  async createEmpty({ agentId: rawAgent, sessionId: rawSession, operationId: rawOperation } = {}) {
    const agentId = required(rawAgent, 'agentId'), sessionId = required(rawSession, 'sessionId');
    const operationId = required(rawOperation, 'operationId'), now = this.clock();
    return withPostgresTransaction(this.pool, async client => {
      const metadata = { creationOperationId: operationId, generation: 0, turnCount: 0, chatTurnCount: 0 };
      const inserted = await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,$3::jsonb,$4,$4) ON CONFLICT DO NOTHING RETURNING session_id`, [agentId,sessionId,JSON.stringify(metadata),now]);
      if (!inserted.rows[0]) {
        const prior = await client.query('SELECT metadata FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId,sessionId]);
        if (prior.rows[0]?.metadata?.creationOperationId !== operationId) throw new Error('session_target_exists');
      }
      // Replay never clears messages sent after creation.
      return { ok: true, agentId, sessionId, operationId };
    });
  }

  async fork({ sourceAgentId = null, targetAgentId = null, agentId = null, sourceSessionId: rawSource, targetSessionId: rawTarget, limit = 200 } = {}) {
    const sourceAgent = required(sourceAgentId || agentId, 'sourceAgentId'); const targetAgent = required(targetAgentId || agentId, 'targetAgentId');
    const source = required(rawSource, 'sourceSessionId'); const target = required(rawTarget, 'targetSessionId'); const size = limitValue(limit); const now = this.clock();
    if (sourceAgent === targetAgent && source === target) throw new Error('fork_source_target_same');
    return withPostgresTransaction(this.pool, async (client) => {
      const sourceSession = await client.query('SELECT 1 FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [sourceAgent, source]);
      if (!sourceSession.rows[0]) throw new Error('fork_source_not_found');
      // Reserve the target atomically. A preliminary existence check races with
      // concurrent forks and the old upsert/delete path could overwrite the winner.
      const reservation = await client.query(`INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,$3::jsonb,$4,$4) ON CONFLICT(agent_id,session_id) DO NOTHING RETURNING session_id`, [targetAgent, target, JSON.stringify({ forkedFrom: source, forkedAt: now, generation: 0 }), now]);
      if (!reservation.rows[0]) throw new Error('fork_target_exists');
      const sourceRows = await client.query('SELECT entry,entry::text AS raw_entry,entry_id FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 ORDER BY sequence DESC LIMIT $3', [sourceAgent, source, size]);
      const sourceEntries = sourceRows.rows.reverse();
      const entries = sourceEntries.map((row) => row.entry);
      const hasProofProjection = await this.hasProofProjection(client);
      for (const row of sourceEntries) {
        const args=[targetAgent,target,row.entry_id || randomUUID(),row.raw_entry,now];
        if (hasProofProjection) await client.query('INSERT INTO conversation_entries(agent_id,session_id,entry_id,entry,created_at,run_key) VALUES($1,$2,$3,$4::json,$5,$6)', [...args,proofRunKey(row.entry)]);
        else await client.query('INSERT INTO conversation_entries(agent_id,session_id,entry_id,entry,created_at) VALUES($1,$2,$3,$4::json,$5)', args);
      }
      return { ok: true, sourceAgentId: sourceAgent, targetAgentId: targetAgent, sourceSessionId: source, targetSessionId: target, copiedEntries: entries.length };
    });
  }

  async rename({ agentId: rawAgentId, sessionId: rawSessionId, targetSessionId: rawTarget } = {}) {
    const agentId = required(rawAgentId, 'agentId');
    const source = required(rawSessionId, 'sessionId');
    const target = required(rawTarget, 'targetSessionId');
    if (source === target) return { ok: true, agentId, sessionId: source, targetSessionId: target };
    return withPostgresTransaction(this.pool, async (client) => {
      const exists = async name => (await client.query('SELECT to_regclass($1) AS relation',[name])).rows[0].relation !== null;
      const sourceRow = await client.query('SELECT metadata,created_at,updated_at FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE', [agentId, source]);
      if (!sourceRow.rows[0]) return null;
      const reserved = await client.query('INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,$3::jsonb,$4,$5) ON CONFLICT DO NOTHING RETURNING session_id', [agentId, target, JSON.stringify({ ...sourceRow.rows[0].metadata, sessionId: target }), sourceRow.rows[0].created_at, sourceRow.rows[0].updated_at]);
      if (!reserved.rows[0]) throw new Error('rename_target_exists');
      const hasProofProjection = await this.hasProofProjection(client);
      const runColumn = hasProofProjection ? ',run_key' : '';
      // Owned occurrence payloads and complete mutable projections move together.
      // Copy JSON directly in SQL: parsing/serializing would destroy lexical
      // evidence (duplicate keys, escapes, whitespace and unsafe Unicode).
      const projections = 'entry_key,search_projection,search_grams,has_payload_id,has_compression_summary,operator_at,operator_ts_fallback,operator_projected';
      await client.query(`INSERT INTO conversation_entries(agent_id,session_id,entry_id,idempotency_key,entry,created_at,${projections}${runColumn})
        SELECT agent_id,$3,entry_id,idempotency_key,entry,created_at,${projections}${runColumn}
        FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 ORDER BY sequence`, [agentId, source, target]);
      await client.query(`INSERT INTO conversation_archives(agent_id,session_id,archive_id,generation,kind,metadata,created_at) SELECT agent_id,$3,archive_id,generation,kind,CASE WHEN kind='reset' THEN metadata || jsonb_build_object('sourceSessionId',COALESCE(NULLIF(metadata->>'sourceSessionId',''),session_id)) ELSE metadata END,created_at FROM conversation_archives WHERE agent_id=$1 AND session_id=$2`, [agentId, source, target]);
      await client.query(`INSERT INTO conversation_archive_entries
        (agent_id,session_id,source_store,source_id,ordinal,entry,created_at,archive_kind,generation,entry_id,idempotency_key,${projections}${runColumn})
        SELECT agent_id,$3,source_store,source_id,ordinal,entry,created_at,archive_kind,generation,entry_id,idempotency_key,${projections}${runColumn}
        FROM conversation_archive_entries WHERE agent_id=$1 AND session_id=$2`, [agentId,source,target]);
      // Session metadata's runEvidence trigger may already have inserted a
      // subset. The source directory is authoritative, including runs with no
      // runEvidence and their exact timestamps/sort keys.
      if (hasProofProjection) await client.query(`INSERT INTO conversation_archive_runs
        (agent_id,session_id,run_key,run_id,started_at,completed_at,last_activity_at,sort_timestamp)
        SELECT agent_id,$3,run_key,run_id,started_at,completed_at,last_activity_at,sort_timestamp
        FROM conversation_archive_runs WHERE agent_id=$1 AND session_id=$2
        ON CONFLICT(agent_id,session_id,run_key) DO UPDATE SET run_id=EXCLUDED.run_id,
          started_at=EXCLUDED.started_at,completed_at=EXCLUDED.completed_at,
          last_activity_at=EXCLUDED.last_activity_at,sort_timestamp=EXCLUDED.sort_timestamp`, [agentId,source,target]);
      // Mutable ownership and citations follow the new identity; original JSON
      // entries/archives above remain byte-for-byte lexical evidence.
      if (await exists('chat_inputs')) {
        const running = await client.query("SELECT 1 FROM chat_inputs WHERE agent_id=$1 AND session_id=$2 AND status='running' LIMIT 1",[agentId,source]);
        if (running.rows.length) throw Object.assign(new Error('session_busy_chat_inputs'),{statusCode:409});
        await client.query('UPDATE chat_inputs SET session_id=$3 WHERE agent_id=$1 AND session_id=$2',[agentId,source,target]);
      }
      if (await exists('chat_input_sessions')) await client.query('UPDATE chat_input_sessions SET session_id=$3 WHERE agent_id=$1 AND session_id=$2',[agentId,source,target]);
      if (await exists('conversation_project_bindings')) await client.query('UPDATE conversation_project_bindings SET session_id=$3 WHERE agent_id=$1 AND session_id=$2',[agentId,source,target]);
      if (await exists('working_memory')) await client.query(`UPDATE working_memory SET session_id=$3,conversation_id=CASE WHEN conversation_id=$2 THEN $3 WHEN conversation_id=$1 || ':' || $2 THEN $1 || ':' || $3 ELSE conversation_id END WHERE agent_id=$1 AND session_id=$2`,[agentId,source,target]);
      if (await exists('continuity_handoffs')) {
        const oldId = `continuity:${agentId}:${source}`, newId = `continuity:${agentId}:${target}`;
        // Only the canonical session-derived id changes; arbitrary historical
        // ids stay stable. Never overwrite an existing destination handoff.
        const collision = await client.query(`SELECT 1 FROM continuity_handoffs
          WHERE id=$2 AND EXISTS (SELECT 1 FROM continuity_handoffs WHERE id=$1 AND agent_id=$3 AND session_id=$4)`, [oldId,newId,agentId,source]);
        if (collision.rows[0]) throw new Error('rename_handoff_target_exists');
        await client.query(`UPDATE continuity_handoffs SET session_id=$3,id=CASE WHEN id=$4 THEN $5 ELSE id END
          WHERE agent_id=$1 AND session_id=$2`, [agentId,source,target,oldId,newId]);
      }
      // Steering is a mutable run/input directory with cascading owner FKs.
      // Reserve parents before copying inputs, then source deletion is safe.
      if (await exists('chat_steering_runs')) {
        await client.query(`INSERT INTO chat_steering_runs(agent_id,session_id,run_id,accepting,generation,agent_revision_ids)
          SELECT agent_id,$3,run_id,accepting,generation,agent_revision_ids FROM chat_steering_runs WHERE agent_id=$1 AND session_id=$2`, [agentId,source,target]);
        await client.query(`INSERT INTO chat_steering_inputs
          (agent_id,session_id,run_id,ordinal,input_id,idempotency_key,payload,status,created_at,delivered_at) OVERRIDING SYSTEM VALUE
          SELECT agent_id,$3,run_id,ordinal,input_id,idempotency_key,payload,status,created_at,delivered_at
          FROM chat_steering_inputs WHERE agent_id=$1 AND session_id=$2`, [agentId,source,target]);
      }
      if (await exists('scheduled_jobs')) await client.query('UPDATE scheduled_jobs SET session_id=$3 WHERE agent_id=$1 AND session_id=$2',[agentId,source,target]);
      if (await exists('scheduled_job_runs')) await client.query('UPDATE scheduled_job_runs SET session_id=$3 WHERE agent_id=$1 AND session_id=$2',[agentId,source,target]);
      if (await exists('albdruck_evidence')) await client.query(`UPDATE albdruck_evidence SET source_ref=jsonb_set(source_ref,'{sessionId}',to_jsonb($3::text)) WHERE source_ref->>'agentId'=$1 AND source_ref->>'sessionId'=$2`,[agentId,source,target]);
      const oldRef=`session:${source}:`, newRef=`session:${target}:`;
      for (const table of ['working_memory','continuity_handoffs']) {
        if (!await exists(table)) continue;
        await client.query(`UPDATE ${table} SET source_refs=(SELECT jsonb_agg(CASE WHEN ref.value=$4 THEN $5 WHEN starts_with(ref.value,$2) THEN $3 || substr(ref.value,length($2)+1) ELSE ref.value END ORDER BY ref.ordinality) FROM jsonb_array_elements_text(source_refs) WITH ORDINALITY ref(value,ordinality)) WHERE agent_id=$1 AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(source_refs) ref(value) WHERE ref.value=$4 OR starts_with(ref.value,$2))`,[agentId,oldRef,newRef,`session:${source}`,`session:${target}`]);
      }
      // Only rewrite typed mutable identity fields, never prose or historical
      // lexical originals (archive entries, Tiddle history, legacy card JSON).
      const rewriteIdentity = (value, key = '') => {
        if (typeof value === 'string') {
          if (['sessionId','conversationId'].includes(key) && value === source) return target;
          if (key === 'conversationId' && value === `${agentId}:${source}`) return `${agentId}:${target}`;
          if (['project','scope'].includes(key) && value === `conversation:${source}`) return `conversation:${target}`;
          if (['ref','sourceRef','sourceRefs','recentRefs'].includes(key)) {
            if (value === `session:${source}`) return `session:${target}`;
            if (value.startsWith(oldRef)) return newRef + value.slice(oldRef.length);
          }
          return value;
        }
        if (Array.isArray(value)) return value.map(item => rewriteIdentity(item, key));
        if (value && typeof value === 'object') {
          if (value.agentId && value.agentId !== agentId) return value;
          return Object.fromEntries(Object.entries(value).map(([field,item]) => [field,rewriteIdentity(item,field)]));
        }
        return value;
      };
      const rewriteRows = async (sql, params, update) => {
        for (const row of (await client.query(sql, params)).rows) {
          const next = rewriteIdentity(row.payload);
          if (JSON.stringify(next) !== JSON.stringify(row.payload)) await update(row, JSON.stringify(next));
        }
      };
      const hasTiddle = await exists('tiddle_envelopes');
      if (await exists('rolling_continuity_cards')) {
        await rewriteRows('SELECT project,card_id,card_json AS payload FROM rolling_continuity_cards WHERE agent_id=$1 FOR UPDATE',[agentId],
          (row,json) => client.query('UPDATE rolling_continuity_cards SET card_json=$4::json WHERE agent_id=$1 AND project=$2 AND card_id=$3',[agentId,row.project,row.card_id,json]));
        await client.query('UPDATE rolling_continuity_cards SET project=$3 WHERE agent_id=$1 AND project=$2',[agentId,`conversation:${source}`,`conversation:${target}`]);
      }
      if (hasTiddle) {
        await renameModContinuitySource(client, agentId, source, rewriteIdentity);
        await rewriteRows("SELECT envelope_id,value_json AS payload FROM tiddle_envelopes WHERE agent_id=$1 AND kind <> 'tiddle-history' AND NOT starts_with(kind, 'tiddle-mod-') FOR UPDATE",[agentId],
          (row,json) => client.query('UPDATE tiddle_envelopes SET value_json=$2::json WHERE envelope_id=$1',[row.envelope_id,json]));
        await rewriteRows("SELECT t.id,t.value_json AS payload FROM tiddle_entries t JOIN tiddle_envelopes e USING(envelope_id) WHERE e.agent_id=$1 AND e.kind='tiddle-residue' FOR UPDATE OF t",[agentId],
          (row,json) => client.query("UPDATE tiddle_entries SET value_json=$2::json,ref=$2::json->>'ref' WHERE id=$1",[row.id,json]));
        await client.query("UPDATE tiddle_envelopes SET scope=$3 WHERE agent_id=$1 AND kind='tiddle-pass-scope' AND scope=$2",[agentId,`conversation:${source}`,`conversation:${target}`]);
      }
      if (await exists('task_board_tasks')) {
        for (const column of ['metadata_json','execution_json']) {
          await rewriteRows(`SELECT id,${column} AS payload FROM task_board_tasks WHERE COALESCE(${column}->>'agentId',assigned_agent_id)=$1 FOR UPDATE`,[agentId],
            (row,json) => client.query(`UPDATE task_board_tasks SET ${column}=$2::jsonb WHERE id=$1`,[row.id,json]));
        }
      }
      for (const column of ['head','manifest','queue']) {
        await rewriteRows(`SELECT session_id,${column} AS payload FROM continuity_state WHERE agent_id=$1 AND session_id=$2 FOR UPDATE`,[agentId,source],
          (row,json) => client.query(`UPDATE continuity_state SET ${column}=$3::json WHERE agent_id=$1 AND session_id=$2`,[agentId,row.session_id,json]));
      }
      await client.query('UPDATE continuity_state SET session_id=$3 WHERE agent_id=$1 AND session_id=$2',[agentId,source,target]);
      await client.query('UPDATE continuity_log SET session_id=$3 WHERE agent_id=$1 AND session_id=$2',[agentId,source,target]);
      await client.query('DELETE FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2', [agentId, source]);
      return { ok: true, agentId, sessionId: source, targetSessionId: target };
    });
  }

  async archive({ agentId: rawAgentId, sessionId: rawSessionId, archived = true } = {}) {
    const agentId = required(rawAgentId, 'agentId'); const sid = required(rawSessionId, 'sessionId'); const now = this.clock();
    return withPostgresTransaction(this.pool, async (client) => {
      const result = await client.query('UPDATE conversation_sessions SET metadata=jsonb_set(metadata, ARRAY[\'archived\'], $3::jsonb, true),updated_at=$4 WHERE agent_id=$1 AND session_id=$2 RETURNING metadata,created_at,updated_at,session_uuid', [agentId, sid, JSON.stringify(Boolean(archived)), now]);
      if (!result.rows[0]) return null;
      return { ok: true, agentId, sessionId: sid, sessionUuid: result.rows[0].session_uuid, archived: Boolean(archived), metadata: { ...result.rows[0].metadata, createdAt: result.rows[0].created_at, updatedAt: result.rows[0].updated_at } };
    });
  }

  async listArchiveRunDirectory(args = {}) { return this.archiveReads.listArchiveRunDirectory(args); }
  async listArchiveRunDirectoryForAgents(args = {}) { return this.archiveReads.listArchiveRunDirectoryForAgents(args); }

  async listArchiveRunSessions(args = {}) { return this.archiveReads.listArchiveRunSessions(args); }

  async readArchiveRunSources(args = {}) { return this.archiveReads.readArchiveRunSources(args); }

  async readArchiveRunSource(args = {}) { return this.archiveReads.readArchiveRunSource(args); }

  async listArchiveSessions(args = {}) { return this.archiveReads.listArchiveSessions(args); }

  async listArchiveCalendarDates(args = {}) { return this.archiveReads.listArchiveCalendarDates(args); }

  async listResetInventory(args = {}) { return this.archiveReads.listResetInventory(args); }

  async listArchives(args = {}) { return this.archiveReads.listArchives(args); }

  async readArchiveById(args = {}) { return this.archiveReads.readArchiveById(args); }

  async readArchive(args = {}) { return this.archiveReads.readArchive(args); }
}

export const SESSION_SCHEMA_SQL = POSTGRES_SESSION_FULL_SCHEMA_SQL;
