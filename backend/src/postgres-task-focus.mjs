import { withPostgresTransaction } from './postgres-foundation.mjs';

export const POSTGRES_TASK_FOCUS_SQL = `
ALTER TABLE task_board_tasks ADD COLUMN focus_revision BIGINT NOT NULL DEFAULT 1,
 ADD COLUMN objective_editor TEXT NOT NULL DEFAULT 'unknown';
CREATE TABLE task_board_originals (
 task_id TEXT PRIMARY KEY REFERENCES task_board_tasks(id) ON DELETE CASCADE,
 title TEXT NOT NULL,
 description TEXT NOT NULL,
 provenance TEXT NOT NULL CHECK (provenance IN ('first_in_progress','existing_active_baseline')),
 initial_revision BIGINT NOT NULL DEFAULT 1,
 captured_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp()
);
-- Never claim to know what these tasks said before the upgrade. No chat is inferred.
INSERT INTO task_board_originals(task_id,title,description,provenance)
 SELECT id,title,description,'existing_active_baseline' FROM task_board_tasks
 WHERE status IN ('in_progress','review');

-- Keep only a checkout-scoped pointer to the already recorded operator edit.
-- Revision order is serialized by the task row lock, not wall-clock timestamps.
CREATE TABLE task_board_operator_edits (
 task_id TEXT NOT NULL REFERENCES task_board_originals(task_id) ON DELETE CASCADE,
 revision BIGINT NOT NULL,
 event_id TEXT NOT NULL REFERENCES task_board_task_events(id) ON DELETE CASCADE,
 PRIMARY KEY(task_id,revision)
);
CREATE TABLE task_board_focus (
 agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 scope TEXT NOT NULL CHECK (scope <> ''),
 task_id TEXT NOT NULL REFERENCES task_board_tasks(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL,
 FOREIGN KEY(agent_id,session_id) REFERENCES conversation_sessions(agent_id,session_id) ON DELETE CASCADE,
 PRIMARY KEY(agent_id,scope)
);
CREATE INDEX task_board_focus_task_idx ON task_board_focus(task_id);

CREATE FUNCTION burrow_task_focus_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.focus_revision := OLD.focus_revision + 1;
 RETURN NEW;
END;
$$;
CREATE TRIGGER task_focus_revision BEFORE UPDATE ON task_board_tasks FOR EACH ROW
 WHEN ((OLD.title,OLD.description,OLD.status,OLD.project_id,OLD.assigned_agent_id)
 IS DISTINCT FROM (NEW.title,NEW.description,NEW.status,NEW.project_id,NEW.assigned_agent_id))
 EXECUTE FUNCTION burrow_task_focus_revision();

-- Covers unassignment by the agent registry as well as normal board writes.
CREATE FUNCTION burrow_task_focus_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status = 'done' OR OLD.assigned_agent_id IS DISTINCT FROM NEW.assigned_agent_id THEN
   DELETE FROM task_board_focus WHERE task_id=NEW.id;
 END IF;
 IF NEW.status = 'done' THEN
   DELETE FROM task_board_originals WHERE task_id=NEW.id;
 ELSIF NEW.status = 'in_progress' AND OLD.status IS DISTINCT FROM NEW.status THEN
   INSERT INTO task_board_originals(task_id,title,description,provenance,initial_revision)
   VALUES(NEW.id,NEW.title,NEW.description,'first_in_progress',NEW.focus_revision) ON CONFLICT(task_id) DO NOTHING;
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER task_focus_transition AFTER INSERT OR UPDATE OF status,assigned_agent_id ON task_board_tasks
 FOR EACH ROW EXECUTE FUNCTION burrow_task_focus_transition();
`;

const validScope = (scope) =>
  typeof scope === 'string' && scope.trim() && !scope.includes('\0') && Buffer.byteLength(scope) <= 1024;
const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9._-]{1,96}$/.test(value);

// Called only inside create/update while holding the task row. A concurrent chat
// selection always wins over an implicit checkout, regardless of commit order.
export async function autoFocusTask(client, taskId, task, previousStatus, { actor, focusScope, sessionId }) {
  if (
    task.status !== 'in_progress' ||
    previousStatus === 'in_progress' ||
    !validScope(focusScope) ||
    actor?.type !== 'agent' ||
    !actor.id ||
    actor.id !== task.assignedAgentId
  )
    return;
  await client.query(
    `INSERT INTO task_board_focus(agent_id,scope,task_id,session_id)
    VALUES($1,$2,$3,$4) ON CONFLICT(agent_id,scope) DO NOTHING`,
    [actor.id, focusScope, taskId, sessionId],
  );
}

export async function setTaskFocus(pool, { agentId, sessionId, scope, taskId, onlyIfFree = false }) {
  if (!validId(agentId) || !validScope(scope)) return null;
  if (taskId === null && !onlyIfFree) {
    await pool.query('DELETE FROM task_board_focus WHERE agent_id=$1 AND scope=$2', [agentId, scope]);
    return null;
  }
  if (!validId(taskId)) return null;
  return withPostgresTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `SELECT id FROM task_board_tasks
      WHERE id=$1 AND assigned_agent_id=$2 AND status IN ('in_progress','review') FOR UPDATE`,
      [taskId, agentId],
    );
    if (!rowCount) return null;
    await client.query(
      `INSERT INTO task_board_focus(agent_id,scope,task_id,session_id) VALUES($1,$2,$3,$4)
      ON CONFLICT(agent_id,scope) ${onlyIfFree ? 'DO NOTHING' : 'DO UPDATE SET task_id=EXCLUDED.task_id'}`,
      [agentId, scope, taskId, sessionId],
    );
    const selected = await readTaskFocus(client, { agentId, scope });
    return selected?.taskId === taskId ? selected : null;
  });
}

export async function readTaskFocus(client, { agentId, scope, taskId, runId }) {
  const exact = taskId != null;
  if (!validId(agentId) || !(exact ? validId(taskId) : validScope(scope))) return null;
  // One snapshot for assignment, route, original, operator changes and current data.
  // Project only fields the operator changed, never metadata, agent edits or old checkouts.
  const {
    rows: [row],
  } = await client.query(
    `SELECT t.id,t.project_id,t.status,t.objective_editor,t.focus_revision,t.title,t.description,
      o.title AS original_title,o.description AS original_description,o.provenance,o.captured_at,
      (SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'revision',e.revision::text,
          'title',a.changes_json #> '{title,after}',
          'description',a.changes_json #> '{description,after}'
        )) ORDER BY e.revision)
       FROM task_board_operator_edits e JOIN task_board_task_events a
         ON a.id=e.event_id AND a.task_id=e.task_id AND a.actor_type='operator'
       WHERE e.task_id=o.task_id) AS operator_edits
    FROM task_board_tasks t LEFT JOIN task_board_originals o ON o.task_id=t.id
    WHERE t.assigned_agent_id=$1 AND ${
      exact
        ? `t.id=$2 AND t.status IN ('todo','in_progress','review'${runId ? ", 'backlog'" : ''})
         ${runId ? "AND t.execution_json->>'runId'=$3 AND t.execution_json->>'status'='running' AND t.execution_json->>'agentId'=$1" : ''}`
        : `t.id=(SELECT task_id FROM task_board_focus WHERE agent_id=$1 AND scope=$2)
         AND t.status IN ('in_progress','review')`
    }`,
    [agentId, exact ? taskId : scope, ...(exact && runId ? [runId] : [])],
  );
  if (!row) return null;
  return {
    taskId: row.id,
    projectId: row.project_id,
    status: row.status,
    revision: row.focus_revision,
    editor: row.objective_editor,
    ...(row.operator_edits ? { operatorEdits: row.operator_edits } : {}),
    original: row.provenance
      ? {
          title: row.original_title,
          description: row.original_description,
          provenance: row.provenance,
          capturedAt: row.captured_at,
        }
      : null,
    current: { title: row.title, description: row.description },
  };
}
