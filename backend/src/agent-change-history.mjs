import { withPostgresChangeTransaction } from './postgres-change-actor.mjs';
import { getRunRevisions } from './agent-history-runs.mjs';

function fail(statusCode, code) {
  throw Object.assign(new Error(code), { statusCode, historyError: code });
}
const conflict = () => fail(409, 'revision_conflict');
const missing = () => fail(404, 'revision_not_found');
function revision(id) {
  if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n)
    fail(400, 'invalid_revision');
  return id;
}
const columns = `h.id::text, h.agent_id AS "agentId", h.kind, h.key, h.actor, h.at,
  h.before_value AS before, h.after_value AS after`;
// Only the operator-wide route supplies null. Scoped reads also include global revisions.
const scope = `($1::text IS NULL OR h.agent_id=$1 OR h.agent_id IS NULL)`;
function present(row) {
  if (row.kind !== 'profile') return row;
  return { ...row, before: row.before?.markdown ?? null, after: row.after?.markdown ?? null };
}
async function detail(db, agentId, id) {
  const { rows } = await db.query(
    `SELECT ${columns}, (SELECT max(v.id)::text FROM agent_change_history v
    WHERE v.agent_id IS NOT DISTINCT FROM h.agent_id AND v.kind=h.kind AND v.key=h.key) AS "currentRevision"
    FROM agent_change_history h WHERE ${scope} AND h.id=$2`,
    [agentId, revision(id)],
  );
  return rows[0] ?? missing();
}
export async function readHistory(db, agentId, { id, runId, sessionId, before, limit = '50' } = {}) {
  if (id) return { change: present(await detail(db, agentId, id)) };
  if (runId) {
    const ids = await getRunRevisions(db, { agentId, runId, sessionId });
    if (!ids) missing();
    const { rows } = await db.query(
      `SELECT ${columns}, h.id::text AS "currentRevision" FROM agent_change_history h
      WHERE ${scope} AND h.id=ANY($2::bigint[]) ORDER BY h.kind,h.key,h.id`,
      [agentId, ids],
    );
    if (rows.length !== ids.length) missing();
    const enabled = new Set(rows.filter((x) => x.kind === 'global_profile' && x.after?.enabled).map((x) => x.key));
    return {
      changes: rows.filter((x) => x.agentId !== null || x.kind !== 'profile' || enabled.has(x.key)).map(present),
    };
  }
  if (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit))) fail(400, 'invalid_limit');
  const size = Math.min(Number(limit), 100);
  const { rows } = await db.query(
    `SELECT h.id::text,h.agent_id AS "agentId",h.kind,h.key,h.actor,h.at
    FROM agent_change_history h WHERE ${scope} AND ($2::bigint IS NULL OR h.id<$2) ORDER BY h.id DESC LIMIT $3`,
    [agentId, before == null ? null : revision(before), size + 1],
  );
  return { changes: rows.slice(0, size), nextCursor: rows.length > size ? rows[size - 1].id : null };
}

// Restore only stored values. Lock the parent used by replacement writers, including
// absent assignment cases. Global sets have no agent parent; serialize those writes.
export async function restoreHistory(pool, agentId, id, body) {
  if (!['before', 'after'].includes(body?.side)) fail(400, 'invalid_side');
  const expected = revision(body.expectedRevision);
  return withPostgresChangeTransaction(pool, async (db) => {
    // The unfiltered shelf supplies no agent. Resolve ownership from the immutable
    // revision, never from the actor, the current selection or the request body.
    const target = await detail(db, agentId, id);
    const global = target.agentId === null;
    agentId = target.agentId;
    const agent = global
      ? null
      : (await db.query('SELECT mod_agent_json FROM agents WHERE id=$1 FOR UPDATE', [agentId])).rows[0];
    if (!global && !agent) missing();
    if (!global && agent.mod_agent_json && ['identity', 'profile', 'global_profile'].includes(target.kind))
      fail(409, 'agent_profile_managed_by_mod');
    if (global && target.kind === 'skill')
      await db.query('LOCK TABLE skill_global_assignments IN SHARE ROW EXCLUSIVE MODE');
    if (global && target.kind === 'profile')
      await db.query('LOCK TABLE global_profile_documents IN SHARE ROW EXCLUSIVE MODE');
    if (target.kind === 'mcp_tool')
      await db.query('SELECT id FROM mcp_connections WHERE id=$1 FOR SHARE', [JSON.parse(target.key)[0]]);
    if (target.kind === 'skill') await db.query('SELECT id FROM skills WHERE id=$1 FOR SHARE', [target.key]);
    const row = await detail(db, agentId, id);
    if (row.currentRevision !== expected) conflict();
    if (body.side === 'before' && row.actor.type === 'system' && row.actor.id === 'baseline')
      fail(409, 'baseline_has_no_prior_value');
    const value = row[body.side];
    const { key, kind } = row;
    if (kind === 'profile') {
      if (global) {
        if (!value) await db.query('DELETE FROM global_profile_documents WHERE kind=$1', [key]);
        else
          await db.query(
            `INSERT INTO global_profile_documents(kind,markdown,created_at,updated_at) VALUES($1,$2,now(),now())
          ON CONFLICT(kind) DO UPDATE SET markdown=excluded.markdown,updated_at=now()`,
            [key, value.markdown],
          );
      } else if (!value)
        await db.query('DELETE FROM agent_profile_documents WHERE agent_id=$1 AND kind=$2', [agentId, key]);
      else
        await db.query(
          `INSERT INTO agent_profile_documents(agent_id,kind,markdown,created_at,updated_at) VALUES($1,$2,$3,now(),now())
        ON CONFLICT(agent_id,kind) DO UPDATE SET markdown=excluded.markdown,updated_at=now()`,
          [agentId, key, value.markdown],
        );
    } else if (kind === 'global_profile' && value) {
      const column = key === 'RULES' ? 'use_global_rules' : 'use_global_orientation';
      await db.query(`UPDATE agents SET ${column}=$2,updated_at=now() WHERE id=$1`, [agentId, value.enabled]);
    } else if (kind === 'identity' && key === 'agent' && value && !agent.mod_agent_json) {
      await db.query(
        `UPDATE agents SET name=$2, enabled=$3, context_config_json=(context_config_json-'personality') || $4::jsonb,
        updated_at=now() WHERE id=$1`,
        [
          agentId,
          value.name,
          value.enabled,
          JSON.stringify(value.personality == null ? {} : { personality: value.personality }),
        ],
      );
    } else if (kind === 'identity' && key === 'chat') {
      if (!value) await db.query("DELETE FROM chat_identities WHERE kind='agent' AND id=$1", [agentId]);
      else
        await db.query(
          `INSERT INTO chat_identities(kind,id,name,avatar,created_at,updated_at) VALUES('agent',$1,$2,$3,now(),now())
        ON CONFLICT(kind,id) DO UPDATE SET name=excluded.name,avatar=excluded.avatar,updated_at=now()`,
          [agentId, value.name, value.avatar],
        );
    } else if (kind === 'skill') {
      if (global)
        await db.query(
          value
            ? 'INSERT INTO skill_global_assignments(skill_id,created_at) VALUES($1,now()) ON CONFLICT DO NOTHING'
            : 'DELETE FROM skill_global_assignments WHERE skill_id=$1',
          [key],
        );
      else
        await db.query(
          value
            ? 'INSERT INTO agent_skill_assignments(agent_id,skill_id,created_at) VALUES($1,$2,now()) ON CONFLICT DO NOTHING'
            : 'DELETE FROM agent_skill_assignments WHERE agent_id=$1 AND skill_id=$2',
          [agentId, key],
        );
    } else if (kind === 'mcp_tool') {
      const [connection, tool] = JSON.parse(key);
      if (!value)
        await db.query('DELETE FROM agent_mcp_tools WHERE agent_id=$1 AND connection_id=$2 AND tool_name=$3', [
          agentId,
          connection,
          tool,
        ]);
      else {
        if (
          !(
            await db.query(
              'SELECT 1 FROM mcp_tool_catalog WHERE connection_id=$1 AND tool_name=$2 AND available FOR SHARE',
              [connection, tool],
            )
          ).rowCount
        )
          fail(409, 'mcp_tool_not_available');
        await db.query(
          `INSERT INTO agent_mcp_tools(agent_id,connection_id,tool_name,enabled,created_at,updated_at) VALUES($1,$2,$3,$4,now(),now())
          ON CONFLICT(agent_id,connection_id,tool_name) DO UPDATE SET enabled=excluded.enabled,updated_at=now()`,
          [agentId, connection, tool, value.enabled],
        );
      }
    } else fail(409, 'revision_not_restorable');
    const current = await detail(db, agentId, id);
    return { revision: current.currentRevision, changed: current.currentRevision !== expected };
  });
}
