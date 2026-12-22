// Explicit allowlist: never add payloads, arbitrary JSON, errors, or content here.
const views = {
  agents: `SELECT id, enabled, created_at, updated_at FROM public.agents`,
  agent_runs: `SELECT cursor, agent_id, session_id, run_id, source, peer_agent_id, origin, started_at, completed_at, duration_ms, outcome FROM public.agent_run_completions`,
  model_requests: `SELECT id, workload, unit, source, model, agent_id, connection_id, pool_id, started_at, finished_at, outcome, duration_ms FROM public.model_usage_reporting_requests`,
  model_attempts: `SELECT a.request_id, a.attempt, r.model, r.agent_id, a.provider, a.api, a.connection_id, a.started_at, a.finished_at, a.outcome, a.status, a.duration_ms, a.total_tokens, a.input_tokens, a.output_tokens, a.cached_tokens, a.cache_write_tokens, a.reasoning_tokens FROM public.model_usage_reporting_attempts a JOIN public.model_usage_reporting_requests r ON r.id = a.request_id`,
  provider_health: `SELECT pool_id, member_id, cooldown_until, updated_at FROM public.provider_pool_health`,
  provider_failovers: `SELECT p.request_id, r.pool_id, r.model, p.attempt, p.member_id, p.duration_ms, p.outcome, p.status, p.input_tokens, p.output_tokens, p.cached_tokens FROM public.provider_pool_attempts p JOIN public.provider_pool_requests r ON r.id = p.request_id WHERE p.attempt > 1`,
  conversations: `SELECT agent_id, session_id, created_at, updated_at FROM public.conversation_sessions`,
  conversation_activity: `SELECT agent_id, session_id, count(*)::bigint AS entry_count, min(created_at) AS first_entry_at, max(created_at) AS last_entry_at FROM public.conversation_original_rows GROUP BY agent_id, session_id`,
  projects: `SELECT id, created_at, updated_at FROM public.task_board_projects`,
  tasks: `SELECT id, project_id, status, priority, assigned_agent_id, prerequisite_task_id, created_at, updated_at FROM public.task_board_tasks`,
  task_events: `SELECT id, task_id, action, actor_type, actor_id, session_id, run_id, created_at FROM public.task_board_task_events`,
  scheduled_jobs: `SELECT id, owner_mod_id, agent_id, session_id, enabled, next_run_at, last_run_at, created_at, updated_at, model_connection_id, model, context_mode, job_kind, task_id, schedule_kind, run_at, consumed_at FROM public.scheduled_jobs`,
  scheduled_job_runs: `SELECT id, job_id, scheduled_for, status, agent_id, session_id, run_id, dispatched_at, completed_at, ok, created_at, updated_at, task_id FROM public.scheduled_job_runs`,
  memory_stats: `SELECT agent_id, count(*)::bigint AS total_count, count(*) FILTER (WHERE deleted_at IS NULL)::bigint AS active_count, count(*) FILTER (WHERE deleted_at IS NOT NULL)::bigint AS deleted_count, max(updated_at) AS last_updated_at FROM public.brain_memories GROUP BY agent_id`,
  embedding_jobs: `SELECT agent_id, id, revision, attempts, next_attempt_at FROM public.brain_embedding_jobs`,
  dream_cycles: `SELECT agent_id, run_id, updated_at FROM public.dream_cycle_receipts`,
  mcp_providers: `SELECT id, transport, connection_kind, lifecycle, enabled, created_at, updated_at, verify_tls, timeout_ms FROM public.mcp_connections`,
  mcp_provider_events: `SELECT sequence, event->>'providerId' AS provider_id, event->>'status' AS status, event->>'ts' AS recorded_at FROM public.mcp_provider_events`,
  forge_jobs: `SELECT id, agent_id, status, created_at, updated_at FROM public.forge_jobs`,
  operator_decisions: `SELECT id, created_at, requested_seq, answered_seq FROM public.operator_decisions`,
  workflow_waits: `SELECT id, task_id, agent_id, session_id, run_id, run_attempt, status, reason_code, registered_at, matched_at, resumed_at, finished_at, github_poll_due_at, github_poll_attempts, github_checked_at, github_verified_at FROM public.task_workflow_waits`,
  mods: `SELECT mod_id, enabled, created_at, updated_at FROM public.mod_lifecycle`,
};

export const REPORTING_VIEWS = Object.freeze([...Object.keys(views), 'quota_observations']);
// Keep non-public deployments and disposable test schemas self-contained.
// PostgreSQL quotes both the source and destination names, never caller data.
export const REPORTING_VIEWS_SQL = `
DO $reporting$
DECLARE app_schema text := current_schema();
        dest text := CASE WHEN app_schema = 'public' THEN 'reporting' ELSE app_schema END;
        prefix text := CASE WHEN app_schema = 'public' THEN '' ELSE 'reporting_' END;
BEGIN
  IF app_schema = 'public' THEN CREATE SCHEMA reporting; END IF;
  ${Object.entries(views).map(([name, select]) =>
    `EXECUTE format($view$CREATE VIEW %1$I.%2$I AS ${select.replaceAll('public.', '%3$I.')}$view$, dest, prefix || '${name}', app_schema);`
  ).join('\n  ')}
END $reporting$;
UPDATE api_tokens SET scopes_json = (
    SELECT COALESCE(json_agg(scope ORDER BY ordinal), '[]'::json)
    FROM json_array_elements(scopes_json::json) WITH ORDINALITY AS entries(scope, ordinal)
    WHERE scope::jsonb <> '"reporting:read"'::jsonb
   ) WHERE CASE WHEN scopes_json IS JSON ARRAY THEN scopes_json::jsonb @> '["reporting:read"]'::jsonb ELSE false END;`;
