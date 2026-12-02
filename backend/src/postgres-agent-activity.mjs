import { required } from './postgres-session-values.mjs';

const liveOwner = owner => `left(encode(sha256(convert_to('burrow-continuity-owner:' || (${owner}),'UTF8')),'hex'),16)
  IN (SELECT key FROM live_owners)`;

// A single snapshot avoids gaps when admission and a wait transition commit
// together. Mirror the continuity owner's PostgreSQL advisory-lock key:
// the first eight bytes of SHA-256, split across classid and objid.
const activitySql = `
  WITH live_owners AS MATERIALIZED (
    SELECT lpad(to_hex(l.classid::bigint),8,'0') || lpad(to_hex(l.objid::bigint),8,'0') AS key
    FROM pg_locks l
    WHERE l.locktype='advisory' AND l.objsubid=1 AND l.granted
      AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
  ), continuations AS NOT MATERIALIZED (
    -- A workflow claim can still be preparing a turn, or awaiting restart
    -- reconciliation into a report. Its live execution head is checked below.
    SELECT w.session_id,w.conversation_id,w.reset_identity,w.status,
      w.execution_session_id,w.execution_run_id
    FROM workflow_follow_through_waits w
    WHERE w.agent_id=$1 AND w.status IN ('waiting','matched','claimed','report_ready')
    UNION ALL
    SELECT r.session_id,r.conversation_id,r.reset_identity,r.state,NULL,NULL
    FROM mod_follow_through_returns r
    WHERE r.agent_id=$1 AND NOT r.wait_only AND r.state IN ('waiting','ready','delivering')
      -- A terminal delivery awaiting receipt settlement has no turn left.
      AND NOT EXISTS (
        SELECT 1 FROM agent_run_completions c
        WHERE c.agent_id=r.agent_id AND c.session_id=r.session_id AND c.run_id=r.delivery_run_id
      )
  ), current_continuations AS MATERIALIZED (
    SELECT w.status,w.execution_session_id,w.execution_run_id
    FROM continuations w
    JOIN conversation_sessions s ON s.agent_id=$1 AND s.session_id=w.session_id
    WHERE COALESCE(NULLIF(s.metadata->>'conversationId',''),s.session_id)=w.conversation_id
      AND COALESCE(s.metadata->'archived','false') IN ('false','null','0','""')
      AND COALESCE(s.metadata->'deleted','false') IN ('false','null','0','""')
      -- Match workflowOrigin and the legacy mod delivery origin fence.
      AND COALESCE(s.metadata->>'resetGeneration','0') || ':' ||
        to_char(s.created_at::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=w.reset_identity
  ), active AS (
    SELECT h.owner_id AS owner,h.session_id
    FROM continuity_state h
    WHERE h.agent_id=$1 AND h.head_state IN ('running','finalizing')
      AND h.head->>'ownershipProtocol'='postgres-session-lock-v1'
      AND NOT EXISTS (
        SELECT 1 FROM agent_run_completions c
        WHERE c.agent_id=h.agent_id AND c.session_id=h.session_id AND c.run_id=h.head->>'runId'
      )
      AND (h.head->>'recoveryPolicy' IS DISTINCT FROM 'workflow-follow-through' OR EXISTS (
        SELECT 1 FROM current_continuations w
        WHERE w.status='claimed' AND w.execution_session_id=h.session_id AND w.execution_run_id=h.head->>'runId'
      ))
    UNION ALL
    -- Side questions execute outside the main continuity lane.
    SELECT i.owner_lock_id::text,i.session_id
    FROM chat_inputs i
    WHERE i.agent_id=$1 AND i.intent='side_question' AND i.status='running'
  ), live_active AS MATERIALIZED (
    SELECT DISTINCT a.session_id FROM active a WHERE ${liveOwner('a.owner')}
  )
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM live_active) THEN 'working'
    WHEN EXISTS (SELECT 1 FROM current_continuations) OR EXISTS (
      SELECT 1 FROM task_workflow_waits w
      JOIN task_board_tasks t ON t.id=w.task_id AND t.assigned_agent_id=w.agent_id
      LEFT JOIN github_completion_events e ON e.task_wait_id=w.id AND e.agent_id=w.agent_id AND e.session_id=w.session_id
      WHERE w.agent_id=$1 AND t.status IN ('todo','in_progress')
        AND w.status IN ('waiting','matched')
        AND (w.status='waiting' OR e.status IN ('pending','running'))
    ) OR EXISTS (
      -- A resumed task can still be queued for the shared runtime lane.
      SELECT 1 FROM github_completion_events e
      JOIN task_workflow_waits w ON w.id=e.task_wait_id AND w.agent_id=e.agent_id AND w.session_id=e.session_id
      JOIN task_board_tasks t ON t.id=w.task_id AND t.assigned_agent_id=w.agent_id
      WHERE e.agent_id=$1 AND e.status='running' AND w.status='resumed' AND w.finished_at IS NULL
        AND t.status IN ('todo','in_progress') AND t.execution_json->>'runId'=e.chat_run_id
        AND t.execution_json->>'agentId'=w.agent_id AND t.execution_json->>'sessionId'=w.session_id
        AND t.execution_json->>'status' IN ('queued','running')
        AND ${liveOwner('e.owner_lock_id::text')}
        AND NOT EXISTS (
          SELECT 1 FROM agent_run_completions c
          WHERE c.agent_id=w.agent_id AND c.session_id=w.session_id AND c.run_id=e.chat_run_id
        )
    ) OR EXISTS (
      -- Only automatic recovery is already-authorized pending work. A manual
      -- repair checkpoint is not a standing job and must not hold Waiting.
      SELECT 1 FROM continuity_state h
      WHERE h.agent_id=$1 AND h.auto_resume AND h.manifest->>'status'='interrupted'
        AND (h.queue_status='pending' OR (h.queue_status='running'
          AND ${liveOwner("h.queue->>'ownerId'")}
          AND NOT COALESCE(h.head_state='completed' AND h.head->>'runId'=h.queue->>'claimedByRunId',false)
          AND NOT EXISTS (SELECT 1 FROM agent_run_completions c WHERE c.agent_id=h.agent_id
            AND c.session_id=h.session_id AND c.run_id=h.queue->>'claimedByRunId')))
    ) OR EXISTS (
      -- An accepted standing-watch snapshot is authorized queued work even
      -- before a runtime head exists. A configured watch alone is not work.
      SELECT 1 FROM github_completion_events e
      WHERE e.agent_id=$1 AND e.task_wait_id IS NULL
        AND (e.status='pending' OR (e.status='running' AND ${liveOwner('e.owner_lock_id::text')}))
        AND NOT EXISTS (
          SELECT 1 FROM agent_run_completions c
          WHERE c.agent_id=e.agent_id AND c.session_id=e.session_id AND c.run_id=e.chat_run_id
        )
    ) THEN 'waiting'
    ELSE 'idle'
  END AS activity,
  COALESCE((SELECT array_agg(session_id ORDER BY session_id) FROM live_active),'{}'::text[]) AS working_session_ids`;

export async function readPostgresAgentActivity(pool, agentId) {
  const { rows } = await pool.query(activitySql, [required(agentId, 'agentId')]);
  return rows[0].activity;
}

export async function readPostgresAgentActivitySnapshot(pool, agentId) {
  const { rows } = await pool.query(activitySql, [required(agentId, 'agentId')]);
  return { activity: rows[0].activity, workingSessionIds: rows[0].working_session_ids || [] };
}
