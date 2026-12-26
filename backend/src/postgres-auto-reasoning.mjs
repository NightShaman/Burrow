// Migration 159. Keep request identity, legacy cutover membership and existing
// reader grants intact. Correlation is optional evidence, never backfilled.
export const POSTGRES_AUTO_REASONING_SQL = `
ALTER TABLE agent_model_selections ADD COLUMN auto_reasoning BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE tool_reasoning_efforts (
 connection_id TEXT NOT NULL DEFAULT '', tool_name TEXT NOT NULL, effort TEXT NOT NULL,
 PRIMARY KEY(connection_id, tool_name)
);
ALTER TABLE model_usage_requests
 ADD COLUMN run_id TEXT,
 ADD COLUMN work_id TEXT,
 ADD COLUMN auto_reasoning BOOLEAN,
 ADD COLUMN configured_effort TEXT,
 ADD COLUMN effective_effort TEXT,
 ADD COLUMN studder_id TEXT,
 ADD COLUMN proposal_request_id TEXT,
 ADD COLUMN from_effort TEXT,
 ADD COLUMN studder_triggers JSONB CHECK(jsonb_typeof(studder_triggers)='array'),
 ADD COLUMN studder_outcome TEXT CHECK(studder_outcome IN ('confirmed','revised','abandoned','failed','cancelled'));
CREATE INDEX model_usage_reasoning_parent ON model_usage_requests(agent_id, run_id, finished_at DESC, id DESC)
 WHERE auto_reasoning AND outcome='success';
CREATE OR REPLACE VIEW model_usage_reporting_requests AS
 SELECT * FROM model_usage_requests WHERE source <> 'legacy-openai-pool'
 UNION ALL
 SELECT 'legacy-pool:'||p.id,'chat','physical-call','legacy-openai-pool',p.model,NULL,p.pool_id,p.pool_id,
 p.started_at,p.finished_at,p.outcome,p.duration_ms,
 NULL::text,NULL::text,NULL::boolean,NULL::text,NULL::text,NULL::text,NULL::text,NULL::text,NULL::jsonb,NULL::text
 FROM provider_pool_requests p JOIN model_usage_legacy_cutover c ON c.id=p.id;
DO $reporting$
DECLARE app_schema text := current_schema();
BEGIN
 -- A scalar, fixed-field projection, not the raw JSON or one row per tool.
 EXECUTE format($view$CREATE OR REPLACE VIEW %1$I.%2$I AS
  SELECT id, workload, unit, source, model, agent_id, connection_id, pool_id, started_at, finished_at, outcome, duration_ms,
   run_id, work_id, auto_reasoning, configured_effort, effective_effort, studder_id, proposal_request_id, from_effort,
   CASE WHEN studder_triggers IS NOT NULL THEN (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('connectionId', item->>'connectionId', 'toolName', item->>'toolName',
     'effort', item->>'effort') ORDER BY ordinal), '[]'::jsonb)::text
    FROM jsonb_array_elements(studder_triggers) WITH ORDINALITY AS triggers(item, ordinal)
   ) END AS studder_triggers, studder_outcome
  FROM %3$I.model_usage_reporting_requests$view$,
  CASE WHEN app_schema='public' THEN 'reporting' ELSE app_schema END,
  CASE WHEN app_schema='public' THEN 'model_requests' ELSE 'reporting_model_requests' END, app_schema);
END $reporting$;
`;
