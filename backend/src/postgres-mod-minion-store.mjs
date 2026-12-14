import { threadPrefix, threadViewId } from './calling-thread-grants.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { normalizePostgresPool } from './postgres-foundation.mjs';

export const POSTGRES_MOD_MINION_SCHEMA_SQL = `
CREATE TABLE mod_minion_jobs (
  id UUID PRIMARY KEY,
  owner_mod_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','interrupted','cancelled')),
  result JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  UNIQUE(owner_mod_id,idempotency_key)
);
CREATE INDEX mod_minion_jobs_owner_updated_idx ON mod_minion_jobs(owner_mod_id,updated_at DESC,id DESC);
`;

class ResultEncodingFailure extends Error {}

const iso = value => value instanceof Date ? value.toISOString() : String(value);
// JSONB cannot decode NUL or lone surrogate escapes. For affected results
// store the serialized JSON as a JSONB string; row() already decodes that
// representation once. Leave ordinary JSONB objects queryable as before.
function terminalJson(result) {
  if (result === null) return null;
  let needsEncoding = false;
  const incompatible = text => text.includes('\0') || !text.isWellFormed();
  const json = JSON.stringify(result, (key, value) => {
    if (incompatible(key) || (typeof value === 'string' && incompatible(value))) needsEncoding = true;
    return value;
  });
  return needsEncoding ? JSON.stringify(json) : json;
}

function row(record) {
  if (!record) return null;
  return {
    id: record.id, ownerModId: record.owner_mod_id, idempotencyKey: record.idempotency_key,
    payload: typeof record.payload === 'string' ? JSON.parse(record.payload) : record.payload,
    status: record.status,
    result: typeof record.result === 'string' ? JSON.parse(record.result) : record.result,
    error: record.error,
    createdAt: iso(record.created_at), updatedAt: iso(record.updated_at),
    startedAt: record.started_at ? iso(record.started_at) : null,
    completedAt: record.completed_at ? iso(record.completed_at) : null,
  };
}

export class PostgresModMinionStore {
  constructor({ pool, clock = () => new Date().toISOString() } = {}) {
    if (!pool?.query) throw new Error('mod_minion_postgres_pool_required');
    this.pool = normalizePostgresPool(pool);
    this.clock = clock;
  }

  async saveThreadView({ ownerModId, scopeId, resourceId, settingName, view, agentId, sessionId, conversationId, runId, resetGeneration, continuation = null }) {
    const ref = randomUUID();
    // A replay must not retain a second, later snapshot. The Mod remains the
    // admission authority and uses its saved handle even if this returns none.
    // The execution owns the submission key and live continuity head. Its source
    // chat need not be running, but must still be the same authorized origin
    // at insertion (including when reset races the transcript export).
    const sourceFence = continuation ? `AND EXISTS (
      SELECT 1 FROM workflow_follow_through_waits w JOIN conversation_sessions o
        ON o.agent_id=w.agent_id AND o.session_id=w.session_id
      WHERE w.id=$12 AND w.agent_id=$6 AND w.status='claimed'
        AND s.metadata->'workflowFollowThroughExecution'->>'waitId'=w.id::text
        AND w.execution_session_id=$7 AND w.execution_run_id=$8 AND w.session_id=$13
        AND w.conversation_id=$14 AND w.reset_identity=$15 AND w.source->>'runId'=$16
        AND COALESCE(NULLIF(o.metadata->>'conversationId',''),o.session_id)=w.conversation_id
        AND COALESCE(o.metadata->>'resetGeneration','0') || ':' ||
          to_char(o.created_at::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=w.reset_identity
        AND COALESCE(o.metadata->'archived','false') IN ('false','null','0','""')
        AND COALESCE(o.metadata->'deleted','false') IN ('false','null','0','""')
        AND COALESCE(o.metadata->'contextIsolation','false') IN ('false','null','0','""'))` : '';
    const inserted = await this.pool.query(`INSERT INTO mod_thread_views(ref,scope_id,resource_id,view_text,setting_name,owner_mod_id)
      SELECT $1,$2,$3,$4,$5::text,$11::text FROM conversation_sessions s JOIN continuity_state c USING(agent_id,session_id)
      WHERE s.agent_id=$6 AND s.session_id=$7 AND c.head_state='running' AND c.head->>'runId'=$8
        AND COALESCE(s.metadata->>'resetGeneration','0')=$9 AND COALESCE(NULLIF(s.metadata->>'conversationId',''),s.session_id)=$10
        ${sourceFence}
        AND EXISTS (SELECT 1 FROM core_mod_authority JOIN mod_lifecycle USING(mod_id) WHERE enabled AND mod_id=$11 AND grants ? 'calling-thread-v1')
        AND NOT EXISTS (SELECT 1 FROM mod_settings WHERE mod_id=$11 AND name=$5)`,
    [ref, scopeId, resourceId, view, settingName, agentId, sessionId, runId, String(resetGeneration), conversationId, ownerModId,
      ...(continuation ? [continuation.id, continuation.sessionId, continuation.conversationId, continuation.resetIdentity, continuation.source.runId] : [])]);
    return inserted.rowCount ? threadPrefix + ref : undefined;
  }

  async discardUnadmittedThreadView(ownerModId, ref) {
    // Only after the mod handler has settled. Never guess after lost ACK.
    const id = threadViewId(ownerModId, ref);
    const scope = await this.describeThreadView(ownerModId, id);
    if (!scope) return;
    await this.pool.query(`DELETE FROM mod_thread_views WHERE ref=$1 AND owner_mod_id=$2 AND NOT EXISTS
      (SELECT 1 FROM mod_settings WHERE mod_id=$2 AND name=$3 AND value_json::json->>'callingThreadEvidenceRef'=$4)`,
    [id, ownerModId, scope.settingName, ref]);
  }

  async describeThreadView(ownerModId, id) {
    return (await this.pool.query(`SELECT scope_id AS "scopeId",resource_id AS "resourceId",setting_name AS "settingName"
      FROM mod_thread_views WHERE ref=$1 AND owner_mod_id=$2
      AND EXISTS (SELECT 1 FROM core_mod_authority JOIN mod_lifecycle USING(mod_id) WHERE enabled AND mod_id=$2 AND grants ? 'calling-thread-v1')`, [id,ownerModId])).rows[0];
  }

  async readThreadView({ ownerModId, id, scopeId, resourceId, jobId, claimToken, key }) {
    // Fence the actual read too: the claim can end during assignment lookup.
    return (await this.pool.query(`SELECT view_text FROM mod_thread_views
      WHERE ref=$1 AND scope_id=$2 AND resource_id=$3 AND owner_mod_id=$5
        AND EXISTS (SELECT 1 FROM core_mod_authority JOIN mod_lifecycle USING(mod_id) WHERE enabled AND mod_id=$5 AND grants ? 'calling-thread-v1')
        AND EXISTS (
        SELECT 1 FROM mod_minion_jobs WHERE id=$4 AND owner_mod_id=$5 AND idempotency_key=$6
          AND claim_token=$7 AND status='running' AND payload->>'callingThreadEvidenceRef'=$8)`,
    [id, scopeId, resourceId, jobId, ownerModId, key, claimToken, threadPrefix + id])).rows[0]?.view_text;
  }

  async create({ ownerModId, idempotencyKey, payload }) {
    const now = this.clock();
    const inserted = await this.pool.query(`INSERT INTO mod_minion_jobs
      (id,owner_mod_id,idempotency_key,payload,status,created_at,updated_at)
      VALUES($1,$2,$3,$4::jsonb,'queued',$5,$5)
      ON CONFLICT(owner_mod_id,idempotency_key) DO NOTHING RETURNING *`,
    [randomUUID(), ownerModId, idempotencyKey, JSON.stringify(payload), now]);
    if (inserted.rows[0]) return { job: row(inserted.rows[0]), replayed: false };
    const existing = await this.getByKey(ownerModId, idempotencyKey);
    if (!existing) throw new Error('mod_minion_persistence_failed');
    this.assertSamePayload(existing, payload);
    return { job: existing, replayed: true };
  }

  // Session/entry tables FK to the identity registry, but a service principal
  // must never appear in the executable agents or personality/profile catalog.
  // Match Core's group-channel non-agent principal (archived=false) so agent
  // deletion reconciliation cannot mistake these durable reports for tombstones.
  async ensureServicePrincipal(agentId) {
    await this.pool.query(`INSERT INTO agent_identity_registry(agent_id,archived)
      VALUES($1,FALSE) ON CONFLICT(agent_id) DO NOTHING`, [agentId]);
    const realAgent = await this.pool.query('SELECT 1 FROM agents WHERE id=$1', [agentId]);
    if (realAgent.rowCount) throw new Error('mod_minion_service_identity_conflict');
  }

  assertSamePayload(existing, payload) {
    if (!isDeepStrictEqual(existing.payload, payload)) throw new Error('mod_minion_idempotency_conflict');
  }

  async getByKey(owner, key) {
    const result = await this.pool.query('SELECT * FROM mod_minion_jobs WHERE owner_mod_id=$1 AND idempotency_key=$2', [owner, key]);
    return row(result.rows[0]);
  }

  async getOwned(owner, id) {
    // Unknown mod-supplied IDs are not SQL UUIDs; ownership must still return
    // not found rather than leaking a driver cast error.
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
    const result = await this.pool.query('SELECT * FROM mod_minion_jobs WHERE owner_mod_id=$1 AND id=$2', [owner, id]);
    return row(result.rows[0]);
  }

  async markRunning(id, { ownerModId, idempotencyKey, claimToken }) {
    const now = this.clock();
    const result = await this.pool.query(`UPDATE mod_minion_jobs
      SET status='running',started_at=$2,updated_at=$2,claim_token=$5
      WHERE id=$1 AND status='queued' AND owner_mod_id=$3 AND idempotency_key=$4
        AND claim_token IS NULL AND $5::uuid IS NOT NULL RETURNING *`,
    [id, now, ownerModId, idempotencyKey, claimToken]);
    return row(result.rows[0]);
  }

  async readClaim(id, { ownerModId, idempotencyKey, claimToken }) {
    const result = await this.pool.query(`SELECT * FROM mod_minion_jobs
      WHERE id=$1 AND owner_mod_id=$2 AND idempotency_key=$3 AND claim_token=$4 AND status='running'`,
    [id, ownerModId, idempotencyKey, claimToken]);
    return row(result.rows[0]);
  }

  isResultEncodingFailure(error) { return error instanceof ResultEncodingFailure; }

  async complete(id, { status, result = null, error = null }, claim = null) {
    let encoded;
    try { encoded = terminalJson(result); }
    catch { throw new ResultEncodingFailure('mod_minion_result_encoding_failed'); }
    const now = this.clock();
    const updated = await this.pool.query(`UPDATE mod_minion_jobs
      SET status=$2,result=$3::jsonb,error=$4,completed_at=$5,updated_at=$5
      WHERE id=$1 AND status='running' AND claim_token=$6 AND owner_mod_id=$7 AND idempotency_key=$8
      RETURNING *`, [id, status, encoded, error, now, claim?.claimToken, claim?.ownerModId, claim?.idempotencyKey]);
    return row(updated.rows[0]);
  }

  // Atomic claim for cancellation/shutdown: if dispatch already claimed the
  // queued job, the caller signals its running worker instead of overwriting it.
  async completeQueued(id, { status, error }, { ownerModId, idempotencyKey }) {
    const now = this.clock();
    const updated = await this.pool.query(`UPDATE mod_minion_jobs
      SET status=$2,error=$3,completed_at=$4,updated_at=$4
      WHERE id=$1 AND status='queued' AND owner_mod_id=$5 AND idempotency_key=$6
      RETURNING *`, [id, status, error, now, ownerModId, idempotencyKey]);
    return row(updated.rows[0]);
  }

  async interruptIncomplete(reason = 'core_restart_before_completion') {
    const now = this.clock();
    const updated = await this.pool.query(`UPDATE mod_minion_jobs
      SET status='interrupted',error=$1,completed_at=$2,updated_at=$2
      WHERE status IN ('queued','running')`, [reason, now]);
    return updated.rowCount || 0;
  }
}
