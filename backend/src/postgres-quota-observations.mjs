// Migration 158. Do not regenerate historical SQL or replace the view object
// (existing explicit SELECT grants and the legacy cutover must survive).
export const POSTGRES_QUOTA_SQL = `
ALTER TABLE model_usage_attempts ADD COLUMN account_key TEXT CHECK(account_key ~ '^[0-9a-f]{64}$'), ADD COLUMN reasoning_effort TEXT;
CREATE TABLE provider_quota_observations (
 id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 observed_at TIMESTAMPTZ NOT NULL, connection_id TEXT NOT NULL,
 account_key TEXT CHECK(account_key ~ '^[0-9a-f]{64}$'),
 window_kind TEXT NOT NULL CHECK(window_kind IN ('primary','secondary')),
 window_seconds BIGINT CHECK(window_seconds > 0),
 remaining_percent DOUBLE PRECISION CHECK(remaining_percent BETWEEN 0 AND 100), reset_at TIMESTAMPTZ
);
CREATE INDEX provider_quota_time ON provider_quota_observations(observed_at);
CREATE OR REPLACE VIEW model_usage_reporting_attempts AS
 SELECT a.* FROM model_usage_attempts a JOIN model_usage_requests r ON r.id=a.request_id WHERE r.source <> 'legacy-openai-pool'
 UNION ALL
 SELECT 'legacy-pool:'||a.request_id,a.attempt,'openai-compatible','legacy-openai-pool',a.member_id,
 r.started_at,r.finished_at,
 CASE WHEN a.outcome='failed' THEN 'failure' ELSE a.outcome END,a.status,a.duration_ms,NULL::bigint,a.input_tokens,a.output_tokens,a.cached_tokens,NULL::bigint,NULL::bigint,
 NULL::bigint,NULL::bigint,NULL::bigint,NULL::text,NULL::text
 FROM provider_pool_attempts a JOIN provider_pool_requests r ON r.id=a.request_id JOIN model_usage_legacy_cutover c ON c.id=r.id;
DO $reporting$
DECLARE app_schema text := current_schema();
        dest text := CASE WHEN app_schema='public' THEN 'reporting' ELSE app_schema END;
        prefix text := CASE WHEN app_schema='public' THEN '' ELSE 'reporting_' END;
BEGIN
 EXECUTE format($view$CREATE OR REPLACE VIEW %1$I.%2$I AS
  SELECT a.request_id, a.attempt, r.model, r.agent_id, a.provider, a.api, a.connection_id, a.started_at, a.finished_at,
   a.outcome, a.status, a.duration_ms, a.total_tokens, a.input_tokens, a.output_tokens, a.cached_tokens, a.cache_write_tokens,
   a.reasoning_tokens, a.image_input_tokens, a.image_output_tokens, a.image_cached_tokens, a.account_key, a.reasoning_effort
  FROM %3$I.model_usage_reporting_attempts a JOIN %3$I.model_usage_reporting_requests r ON r.id=a.request_id$view$,
  dest,prefix || 'model_attempts',app_schema);
 EXECUTE format($view$CREATE VIEW %1$I.%2$I AS
  SELECT id, 'openai'::text AS provider, observed_at, connection_id, account_key, window_kind, window_seconds, remaining_percent, reset_at
  FROM %3$I.provider_quota_observations OFFSET 0$view$,dest,prefix || 'quota_observations',app_schema);
END $reporting$;
`;
