// Steering owns the durable, session-scoped run admission. A nullable column
// distinguishes pre-migration runs from a captured, empty revision set.
export const AGENT_HISTORY_RUNS_SQL = `
ALTER TABLE chat_steering_runs ADD COLUMN agent_revision_ids bigint[];
CREATE INDEX chat_steering_runs_history_idx ON chat_steering_runs(agent_id, run_id);
CREATE INDEX conversation_archive_runs_history_idx ON conversation_archive_runs(agent_id, run_id);
`;

// Used only by open(), in the same statement that claims the run. A deletion
// is itself a revision, so never filter on the value of after_value.
export const RUN_REVISION_IDS_SQL = `ARRAY(
  SELECT max(id) FROM agent_change_history
  WHERE agent_id = $1 OR agent_id IS NULL
  GROUP BY agent_id, kind, key ORDER BY max(id)
)`;

export async function getRunRevisions(pool, { agentId, runId, sessionId = null } = {}) {
  const valid = id => typeof id === 'string' && id.trim().length > 0;
  if (!valid(agentId) || !valid(runId) || (sessionId !== null && !valid(sessionId))) return null;
  // Include archive-only occurrences (legacy runs, forks) in the ambiguity
  // check. Never resolve a missing or ambiguous session by recency.
  const { rows } = await pool.query(`
    WITH occurrences AS (
      SELECT session_id FROM chat_steering_runs WHERE agent_id=$1 AND run_id=$2
      UNION
      SELECT session_id FROM conversation_archive_runs WHERE agent_id=$1 AND run_id=$2
    )
    SELECT r.agent_revision_ids::text[] AS ids FROM occurrences o
    LEFT JOIN chat_steering_runs r ON r.agent_id=$1 AND r.run_id=$2 AND r.session_id=o.session_id
    WHERE ($3::text IS NULL OR o.session_id=$3) LIMIT 2`, [agentId, runId, sessionId]);
  return rows.length === 1 ? rows[0].ids : null;
}
