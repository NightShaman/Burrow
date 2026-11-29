import { boundaryFailure } from './diagnostic-boundary.mjs';
import { withPostgresTransaction } from './postgres-foundation.mjs';

// Aggregate requests before joining attempts, preserving request counts across retries.
const usageSql = `
WITH selected AS (
  SELECT id, date_bin($3::interval, finished_at, TIMESTAMPTZ '1970-01-01 00:00Z') AS bucket, outcome
  FROM provider_pool_requests
  WHERE finished_at >= $1 AND finished_at < $2
    AND ($4::text IS NULL OR pool_id = $4)
    AND ($5::text IS NULL OR model = $5)
    AND ($6::text IS NULL OR outcome = $6)
), requests AS (
  SELECT bucket, count(*)::float8 AS requests,
    count(*) FILTER (WHERE outcome = 'success')::float8 AS successes,
    count(*) FILTER (WHERE outcome = 'failed')::float8 AS failures,
    count(*) FILTER (WHERE outcome = 'cancelled')::float8 AS cancellations
  FROM selected GROUP BY bucket
), attempts AS (
  SELECT bucket, count(a.request_id)::float8 AS attempts,
    count(*) FILTER (WHERE a.attempt > 1)::float8 AS retries,
    sum(a.input_tokens)::float8 AS "inputTokens",
    sum(a.output_tokens)::float8 AS "outputTokens",
    sum(a.cached_tokens)::float8 AS "cachedTokens",
    count(a.input_tokens)::float8 AS "inputKnownAttempts",
    count(a.output_tokens)::float8 AS "outputKnownAttempts",
    count(a.cached_tokens)::float8 AS "cachedKnownAttempts"
  FROM selected LEFT JOIN provider_pool_attempts a ON a.request_id = selected.id
  GROUP BY bucket
)
SELECT * FROM requests JOIN attempts USING (bucket) ORDER BY bucket`;

const runsSql = `
SELECT date_bin($3::interval, completed_at, TIMESTAMPTZ '1970-01-01 00:00Z') AS bucket,
  count(*)::float8 AS runs,
  count(*) FILTER (WHERE outcome = 'completed')::float8 AS completed,
  count(*) FILTER (WHERE outcome = 'failed')::float8 AS failed,
  count(*) FILTER (WHERE outcome = 'cancelled')::float8 AS cancelled,
  avg(duration_ms)::float8 AS "averageDurationMs"
FROM agent_run_completions
WHERE completed_at >= $1 AND completed_at < $2
  AND ($4::text IS NULL OR agent_id = $4)
  AND ($5::text IS NULL OR origin = $5)
  AND ($6::text IS NULL OR outcome = $6)
GROUP BY bucket ORDER BY bucket`;

const tasksSql = `
WITH counts AS (
  SELECT status, count(*)::float8 AS count
  FROM task_board_tasks
  WHERE ($1::timestamptz IS NULL OR (created_at >= $1 AND created_at < $2))
    AND ($3::text IS NULL OR project_id = $3)
    AND ($4::text IS NULL OR assigned_agent_id = $4)
    AND ($5::text IS NULL OR status = $5)
    AND ($6::text IS NULL OR priority = $6)
  GROUP BY status
)
SELECT statement_timestamp() AS "asOf",
  COALESCE(json_agg(counts ORDER BY status), '[]'::json) AS rows
FROM counts`;

export function createPostgresReporting(pool) {
  const read = async (sql, values) => {
    let stage = 'checkout';
    const reportingPool = {
      async connect() {
        const client = await pool.connect();
        stage = 'unavailable';
        return client;
      },
    };
    try {
      return await withPostgresTransaction(reportingPool, async client => {
        await client.query('SET TRANSACTION READ ONLY');
        await client.query("SET LOCAL statement_timeout = '3s'");
        stage = 'statement';
        const { rows } = await client.query(sql, values);
        stage = 'unavailable';
        return rows;
      }, { deadline: performance.now() + 3_000 });
    } catch (error) {
      throw boundaryFailure('reporting_unavailable', error, stage);
    }
  };

  return {
    async usage({ from, to, bucket, poolId, model, outcome }) {
      const rows = await read(usageSql, [from, to, `1 ${bucket}`, poolId, model, outcome]);
      return { coverage: 'openai-provider-pool-only', from, to, bucket, rows };
    },
    async runs({ from, to, bucket, agentId, origin, outcome }) {
      const rows = await read(runsSql, [from, to, `1 ${bucket}`, agentId, origin, outcome]);
      return { coverage: 'agent-run-completion-feed', from, to, bucket, rows };
    },
    async tasks({ from, to, projectId, assignedAgentId, status, priority }) {
      const [snapshot] = await read(tasksSql, [from, to, projectId, assignedAgentId, status, priority]);
      return { coverage: 'current-task-board', from, to, ...snapshot };
    },
  };
}
