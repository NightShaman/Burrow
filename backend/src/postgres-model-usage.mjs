import { observedEffort } from './openai-usage-evidence.mjs';
import { withPostgresTransaction } from './postgres-foundation.mjs';

export const POSTGRES_MODEL_USAGE_SQL = `
CREATE TABLE model_usage_coverage (singleton BOOLEAN PRIMARY KEY CHECK(singleton), started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP);
INSERT INTO model_usage_coverage(singleton) VALUES(true);
CREATE TABLE model_usage_requests (
 id TEXT PRIMARY KEY, workload TEXT NOT NULL DEFAULT 'chat', unit TEXT NOT NULL DEFAULT 'physical-call', source TEXT NOT NULL DEFAULT 'shared-boundary', model TEXT NOT NULL, agent_id TEXT, connection_id TEXT, pool_id TEXT,
 started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, finished_at TIMESTAMPTZ,
 outcome TEXT CHECK(outcome IN ('success','failed','cancelled')), duration_ms DOUBLE PRECISION,
 CHECK ((finished_at IS NULL) = (outcome IS NULL))
);
CREATE INDEX model_usage_requests_finished ON model_usage_requests(finished_at) WHERE finished_at IS NOT NULL;
CREATE TABLE model_usage_attempts (
 request_id TEXT NOT NULL REFERENCES model_usage_requests(id) ON DELETE CASCADE,
 attempt INTEGER NOT NULL CHECK(attempt > 0), provider TEXT NOT NULL, api TEXT NOT NULL, connection_id TEXT,
 started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, finished_at TIMESTAMPTZ,
 outcome TEXT CHECK(outcome IN ('success','failure','cancelled','timeout')), status INTEGER,
 duration_ms DOUBLE PRECISION, total_tokens BIGINT CHECK(total_tokens >= 0), input_tokens BIGINT CHECK(input_tokens >= 0), output_tokens BIGINT CHECK(output_tokens >= 0),
 cached_tokens BIGINT CHECK(cached_tokens >= 0), cache_write_tokens BIGINT CHECK(cache_write_tokens >= 0), reasoning_tokens BIGINT CHECK(reasoning_tokens >= 0),
 PRIMARY KEY(request_id,attempt), CHECK ((finished_at IS NULL) = (outcome IS NULL))
);
CREATE INDEX model_usage_attempts_finished ON model_usage_attempts(finished_at) WHERE finished_at IS NOT NULL;
-- Freeze membership at cutover, including in-flight IDs. Reporting reconciles
-- their live legacy receipts; requests created after cutover use only shared rows.
CREATE TABLE model_usage_legacy_cutover AS SELECT id FROM provider_pool_requests;
ALTER TABLE model_usage_legacy_cutover ADD PRIMARY KEY(id);
INSERT INTO model_usage_requests(id,source,model,pool_id,connection_id,started_at,finished_at,outcome,duration_ms)
 SELECT 'legacy-pool:'||id,'legacy-openai-pool',model,pool_id,pool_id,started_at,finished_at,outcome,duration_ms
 FROM provider_pool_requests WHERE finished_at IS NOT NULL;
INSERT INTO model_usage_attempts(request_id,attempt,provider,api,connection_id,started_at,finished_at,outcome,status,duration_ms,input_tokens,output_tokens,cached_tokens)
 SELECT 'legacy-pool:'||a.request_id,a.attempt,'openai-compatible','legacy-openai-pool',a.member_id,r.started_at,r.finished_at,
 CASE WHEN a.outcome='failed' THEN 'failure' ELSE a.outcome END,a.status,a.duration_ms,a.input_tokens,a.output_tokens,a.cached_tokens
 FROM provider_pool_attempts a JOIN model_usage_requests r ON r.id='legacy-pool:'||a.request_id
 WHERE r.source='legacy-openai-pool';
CREATE VIEW model_usage_reporting_requests AS
 SELECT * FROM model_usage_requests WHERE source <> 'legacy-openai-pool'
 UNION ALL
 SELECT 'legacy-pool:'||p.id,'chat','physical-call','legacy-openai-pool',p.model,NULL,p.pool_id,p.pool_id,
 p.started_at,p.finished_at,p.outcome,p.duration_ms
 FROM provider_pool_requests p JOIN model_usage_legacy_cutover c ON c.id=p.id;
CREATE VIEW model_usage_reporting_attempts AS
 SELECT a.* FROM model_usage_attempts a JOIN model_usage_requests r ON r.id=a.request_id WHERE r.source <> 'legacy-openai-pool'
 UNION ALL
 SELECT 'legacy-pool:'||a.request_id,a.attempt,'openai-compatible','legacy-openai-pool',a.member_id,
 r.started_at,r.finished_at,
 CASE WHEN a.outcome='failed' THEN 'failure' ELSE a.outcome END,a.status,a.duration_ms,NULL::bigint,a.input_tokens,a.output_tokens,a.cached_tokens,NULL::bigint,NULL::bigint
 FROM provider_pool_attempts a JOIN provider_pool_requests r ON r.id=a.request_id JOIN model_usage_legacy_cutover c ON c.id=r.id;

`;

// Keep only scalar evidence. Never serialize a reasoning context or tool call.
const identifier = value => typeof value === 'string' ? value : null;
function triggerEvidence(triggers) {
  if (!Array.isArray(triggers)) return null;
  return JSON.stringify(triggers.map(trigger => ({
    connectionId: identifier(trigger?.connectionId),
    toolName: identifier(trigger?.toolName),
    effort: observedEffort(trigger?.effort),
  })));
}

// No content, URLs, credentials, trace blobs or provider error prose. No account
// FK: deleting a connection must not delete accounting history.
export class PostgresModelUsage {
  constructor(pool) { this.pool = pool; }
  async observeQuota({observedAt,connectionId,accountKey,windows}) {
    if (!windows.length) return;
    await withPostgresTransaction(this.pool, async client => {
      // A locked reporting table must not strand shared pool checkouts.
      await client.query("SET LOCAL statement_timeout = '1s'");
      await client.query(`INSERT INTO provider_quota_observations
      (observed_at,connection_id,account_key,window_kind,window_seconds,remaining_percent,reset_at)
      SELECT $1,$2,$3,w.key,w.seconds,w.remaining,w."resetAt" FROM jsonb_to_recordset($4::jsonb)
      AS w(key text,seconds bigint,remaining float8,"resetAt" timestamptz)`,
        [observedAt,connectionId,accountKey,JSON.stringify(windows)]);
    });
  }
  async start(r) {
    const reason = r.reasoning;
    await this.pool.query(`INSERT INTO model_usage_requests(id,model,agent_id,connection_id,pool_id,workload,unit,
      run_id,work_id,auto_reasoning,configured_effort,effective_effort,studder_id,proposal_request_id,from_effort,studder_triggers)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [r.id,r.model,r.agentId,r.connectionId,r.poolId,r.workload || 'chat',r.unit || 'physical-call',
        identifier(reason?.runId),identifier(reason?.workId),typeof reason?.auto === 'boolean' ? reason.auto : null,
        observedEffort(reason?.configuredEffort),observedEffort(reason?.effectiveEffort),identifier(reason?.studderId),
        identifier(reason?.proposalRequestId),observedEffort(reason?.fromEffort),triggerEvidence(reason?.triggers)]);
  }
  async studderOutcome(id, outcome) {
    await this.pool.query(`UPDATE model_usage_requests SET studder_outcome=$2
      WHERE id=$1 AND studder_id IS NOT NULL AND studder_outcome IS NULL`, [id,outcome]);
  }
  async reasoningParent(agentId, runId, auto = true) {
    const { rows } = await this.pool.query(`SELECT work_id AS "workId", effective_effort AS "effectiveEffort"
      FROM model_usage_requests WHERE agent_id=$1 AND run_id=$2 AND auto_reasoning=$3 AND outcome='success'
      ORDER BY finished_at DESC, id DESC LIMIT 1`, [agentId,runId,auto]);
    return rows[0] ?? null;
  }
  async dispatch(id, attempt, r) {
    await this.pool.query(`INSERT INTO model_usage_attempts(request_id,attempt,provider,api,connection_id,account_key,reasoning_effort) VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [id,attempt,r.provider,r.api,r.accountId || null,r.accountKey ?? null,r.reasoningEffort ?? null]);
  }
  async complete(id, attempt, r) {
    const u = r.normalizedUsage;
    await this.pool.query(`UPDATE model_usage_attempts SET finished_at=CURRENT_TIMESTAMP,outcome=$3,status=$4,duration_ms=$5,
      input_tokens=$6,output_tokens=$7,cached_tokens=$8,cache_write_tokens=$9,reasoning_tokens=$10,total_tokens=$11,
      image_input_tokens=$12,image_output_tokens=$13,image_cached_tokens=$14,account_key=COALESCE(account_key,$15)
      WHERE request_id=$1 AND attempt=$2 AND finished_at IS NULL`,
      [id,attempt,r.outcome,r.status ?? null,r.durationMs,u.input,u.output,u.cached,u.cacheWrite,u.reasoning,u.total,u.imageInput,u.imageOutput,u.imageCached,r.accountKey ?? null]);
  }
  async captureUsage(id, attempt, u) {
    await this.pool.query(`UPDATE model_usage_attempts SET input_tokens=$3,output_tokens=$4,total_tokens=$5,
      cached_tokens=$6,cache_write_tokens=$7,reasoning_tokens=$8,
      image_input_tokens=$9,image_output_tokens=$10,image_cached_tokens=$11 WHERE request_id=$1 AND attempt=$2 AND finished_at IS NULL`,
      [id,attempt,u.input,u.output,u.total,u.cached,u.cacheWrite,u.reasoning,u.imageInput,u.imageOutput,u.imageCached]);
  }
  async finish(id, r) {
    await this.pool.query(`UPDATE model_usage_requests SET finished_at=CURRENT_TIMESTAMP,outcome=$2,duration_ms=$3 WHERE id=$1 AND finished_at IS NULL`, [id,r.outcome,r.durationMs]);
  }
}

// Append rather than rebuilding either view: retain existing reader grants,
// column order, and legacy cutover membership. No historical estimates.
export const POSTGRES_IMAGE_USAGE_SQL = `
ALTER TABLE model_usage_attempts
 ADD COLUMN image_input_tokens BIGINT CHECK(image_input_tokens >= 0),
 ADD COLUMN image_output_tokens BIGINT CHECK(image_output_tokens >= 0),
 ADD COLUMN image_cached_tokens BIGINT CHECK(image_cached_tokens >= 0);
CREATE OR REPLACE VIEW model_usage_reporting_attempts AS
 SELECT a.* FROM model_usage_attempts a JOIN model_usage_requests r ON r.id=a.request_id WHERE r.source <> 'legacy-openai-pool'
 UNION ALL
 SELECT 'legacy-pool:'||a.request_id,a.attempt,'openai-compatible','legacy-openai-pool',a.member_id,
 r.started_at,r.finished_at,
 CASE WHEN a.outcome='failed' THEN 'failure' ELSE a.outcome END,a.status,a.duration_ms,NULL::bigint,a.input_tokens,a.output_tokens,a.cached_tokens,NULL::bigint,NULL::bigint,
 NULL::bigint,NULL::bigint,NULL::bigint
 FROM provider_pool_attempts a JOIN provider_pool_requests r ON r.id=a.request_id JOIN model_usage_legacy_cutover c ON c.id=r.id;
DO $reporting$
DECLARE app_schema text := current_schema();
BEGIN
 EXECUTE format($view$CREATE OR REPLACE VIEW %1$I.%2$I AS
  SELECT a.request_id, a.attempt, r.model, r.agent_id, a.provider, a.api, a.connection_id, a.started_at, a.finished_at,
   a.outcome, a.status, a.duration_ms, a.total_tokens, a.input_tokens, a.output_tokens, a.cached_tokens, a.cache_write_tokens,
   a.reasoning_tokens, a.image_input_tokens, a.image_output_tokens, a.image_cached_tokens
  FROM %3$I.model_usage_reporting_attempts a JOIN %3$I.model_usage_reporting_requests r ON r.id=a.request_id$view$,
  CASE WHEN app_schema='public' THEN 'reporting' ELSE app_schema END,
  CASE WHEN app_schema='public' THEN 'model_attempts' ELSE 'reporting_model_attempts' END, app_schema);
END $reporting$;
`;
