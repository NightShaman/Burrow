import { boundaryFailure } from './diagnostic-boundary.mjs';
import { withPostgresTransaction } from './postgres-foundation.mjs';

// Only allowlisted dimensions enter SQL. Request counts are distinct within
// each physical dimension; a failover can legitimately appear in two groups.
const dimensions = { workload: 'r.workload', unit: 'r.unit', source: 'r.source', none: 'NULL::text', agentId: 'r.agent_id', model: 'r.model', poolId: 'r.pool_id',
  connectionId: 'a.connection_id', provider: 'a.provider', api: 'a.api', outcome: 'r.outcome', attemptOutcome: 'a.outcome' };
function usageSql(groupBy) {
  if (!Object.hasOwn(dimensions, groupBy)) throw new Error('invalid_reporting_dimension');
  const dimension = dimensions[groupBy];
  return `SELECT date_bin($3::interval, COALESCE(a.finished_at,a.started_at,r.finished_at,r.started_at), TIMESTAMPTZ '1970-01-01 00:00Z') AS bucket,
    ${dimension} AS dimension,
    count(DISTINCT r.id)::float8 AS requests,
    count(DISTINCT r.id) FILTER(WHERE r.outcome IS NULL)::float8 AS "pendingRequests",
    count(a.request_id) FILTER(WHERE r.unit='physical-call')::float8 AS "physicalCalls",
    count(a.request_id) FILTER(WHERE r.unit='forge-job')::float8 AS "forgeJobs",
    count(a.request_id) FILTER(WHERE r.unit='native-invocation')::float8 AS "nativeInvocations",
    count(DISTINCT r.id) FILTER(WHERE r.outcome='success')::float8 AS successes,
    count(DISTINCT r.id) FILTER(WHERE r.outcome='failed')::float8 AS failures,
    count(DISTINCT r.id) FILTER(WHERE r.outcome='cancelled')::float8 AS cancellations,
    count(a.request_id)::float8 AS attempts,
    count(a.request_id) FILTER(WHERE a.outcome IS NULL)::float8 AS "unfinishedAttempts",
    count(a.request_id) FILTER(WHERE a.outcome='success')::float8 AS "successfulAttempts",
    count(a.request_id) FILTER(WHERE a.outcome='failure')::float8 AS "failedAttempts",
    count(a.request_id) FILTER(WHERE a.outcome='cancelled')::float8 AS "cancelledAttempts",
    count(a.request_id) FILTER(WHERE a.outcome='timeout')::float8 AS "timeoutAttempts",
    count(a.request_id) FILTER(WHERE a.attempt>1)::float8 AS retries,
    avg(a.duration_ms)::float8 AS "averageAttemptDurationMs",
    ${[['total','total'],['input','input'],['output','output'],['cached','cached'],['cache_write','cacheWrite'],['reasoning','reasoning']].map(([column,name]) => `sum(a.${column}_tokens)::float8 AS "${name}Tokens", count(a.${column}_tokens)::float8 AS "${name}KnownAttempts"`).join(',')}
    FROM model_usage_reporting_requests r LEFT JOIN model_usage_reporting_attempts a ON a.request_id=r.id
    WHERE COALESCE(a.finished_at,a.started_at,r.finished_at,r.started_at) >= $1 AND COALESCE(a.finished_at,a.started_at,r.finished_at,r.started_at) < $2
      AND ($4::text IS NULL OR r.pool_id=$4) AND ($5::text IS NULL OR r.model=$5)
      AND ($6::text IS NULL OR COALESCE(r.outcome,'pending')=$6) AND ($7::text IS NULL OR r.agent_id=$7)
      AND ($8::text IS NULL OR a.provider=$8) AND ($9::text IS NULL OR a.connection_id=$9)
      AND ($10::text IS NULL OR a.api=$10) AND ($11::text IS NULL OR a.outcome=$11) AND ($12::text IS NULL OR r.source=$12) AND ($13::text IS NULL OR r.workload=$13)
    GROUP BY bucket, dimension ORDER BY bucket, dimension`;
}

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
    async usage({ from, to, bucket, poolId, model, outcome, agentId, provider, connectionId, api, attemptOutcome, source, workload, groupBy = 'none' }) {
      const rows = await read(usageSql(groupBy), [from, to, `1 ${bucket}`, poolId, model, outcome, agentId, provider, connectionId, api, attemptOutcome, source, workload]);
      const [coverage] = await read('SELECT started_at AS "recordingStartedAt" FROM model_usage_coverage', []);
      return { coverage: 'shared-model-dispatch-ledger', ...coverage, historicalCoverage: 'legacy-openai-pool-only', accountingTime: 'attempt-finished-else-started', coverageNotes: ['Recording is best effort; persistence failures and interrupted dispatches can leave gaps.', 'Native harness tokens are invocation aggregates, known only with an observed fresh-session baseline or per-turn receipt; physical calls are unknown.', 'Forge records adapter jobs including supplied usage; polls and artifact downloads are not separate billable generations.', 'Child Burrow chat is recorded separately and is not ingested from native tool events.', 'Standalone adapters without an application recorder are not recorded.'], units: {physicalCalls:'observed provider calls', forgeJobs:'media adapter jobs, may contain polling or multiple HTTP calls', nativeInvocations:'external harness invocation aggregates; physical call count unknown'}, from, to, bucket, groupBy, rows };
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
