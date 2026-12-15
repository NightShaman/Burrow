import { createHash, randomUUID } from 'node:crypto';
import { coreApiCaller } from './core-api-dispatch.mjs';
import { withPostgresTransaction } from './postgres-foundation.mjs';
import { activeProjectContextProviders, projectContextActive } from './mod-agent-runtime.mjs';

// Host-owned. Never read directives from shared Mod output, room messages,
// project notes, Mod storage, or a tool's proposed changes.
export const PROJECT_DIRECTIVES_SQL = `
CREATE TABLE project_directives (
 owner_id TEXT NOT NULL REFERENCES mod_lifecycle(mod_id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES task_board_projects(id) ON DELETE CASCADE,
 room_id TEXT NOT NULL REFERENCES group_channels(id) ON DELETE CASCADE,
 room_created_at TIMESTAMPTZ NOT NULL,
 recipient_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL,
 instructions TEXT NOT NULL, delegation TEXT NOT NULL, supersede BOOLEAN NOT NULL,
 submission_id UUID NOT NULL, submitted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
 confirmed BOOLEAN NOT NULL DEFAULT FALSE,
 PRIMARY KEY(owner_id,project_id)
);
CREATE TABLE project_directive_skills (
 owner_id TEXT NOT NULL,project_id TEXT NOT NULL,
 skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
 PRIMARY KEY(owner_id,project_id,skill_id),
 FOREIGN KEY(owner_id,project_id) REFERENCES project_directives ON DELETE CASCADE
);`;

function invalid(statusCode = 400) {
  throw Object.assign(new Error('project_directive_invalid'), {statusCode});
}
const valid = id => typeof id === 'string' && id.trim() && id === id.trim();
// A configure and a reset of the same scope must not interleave their
// suspend/invoke/confirm steps. Do not hold a DB connection across Mod IPC.
const contextWrites = new Set();
export async function configureProjectContext(options) {
  const { req, owner, body, board } = options;
  // The in-process identity is granted by Core after core-api-v1 admission, not by HTTP headers.
  const auth = req.burrowVerifiedAuth;
  const verifiedUI = auth && (auth.enabled === false || auth.authenticated === true);
  if (req.burrowApiToken || (!verifiedUI && !coreApiCaller(req))) invalid(403);
  const projectId = body.input?.projectId;
  if (!valid(projectId)) invalid();
  if (!board?.pool || !activeProjectContextProviders().includes(owner)) invalid(503);
  const key = JSON.stringify([owner, projectId]);
  if (contextWrites.has(key)) invalid(409);
  contextWrites.add(key);
  try {
    return await (options.revoke ? resetContext(options) : saveContext(options));
  } finally {
    contextWrites.delete(key);
  }
}

async function resetContext({ owner, body, board, invoke }) {
  // Suspend first, even for a missing lead/room. Only a definitive rejection
  // can restore the original submission (including existing room bindings).
  // A timeout or uncertain write must never leave stale authority live.
  const key = [owner, body.input.projectId];
  const token = randomUUID();
  const prior = await withPostgresTransaction(board.pool, async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project-context:${owner}`]);
    const { rows: [row] } = await c.query('SELECT confirmed, submission_id FROM project_directives WHERE owner_id=$1 AND project_id=$2 FOR UPDATE', key);
    if (row) await c.query('UPDATE project_directives SET confirmed=false, submission_id=$3 WHERE owner_id=$1 AND project_id=$2', [...key, token]);
    return row;
  });
  const result = await invoke();
  if (!prior) return result;
  if (result?.status === 200 && result.body?.ok === true) {
    await board.pool.query('DELETE FROM project_directives WHERE owner_id=$1 AND project_id=$2 AND submission_id=$3', [...key, token]);
  } else if (result?.status >= 400 && result.status < 500) {
    await board.pool.query('UPDATE project_directives SET confirmed=$4, submission_id=$5 WHERE owner_id=$1 AND project_id=$2 AND submission_id=$3',
      [...key, token, prior.confirmed, prior.submission_id]);
  }
  return result;
}

// Scope is a fact Core can verify. Role names and eligibility policy belong to the caller.
function assignmentsFor(directiveSkillIds, assignments) {
  if (!Array.isArray(assignments)) invalid();
  const links = [];
  for (const row of [{ scope:'recipient', skillIds:directiveSkillIds }, ...assignments]) {
    if (!row || !['recipient','participant','assignee'].includes(row.scope) ||
        Object.keys(row).some(k => !['scope','skillIds','agentId'].includes(k)) ||
        (Object.hasOwn(row,'agentId') && !valid(row.agentId)) ||
        !Array.isArray(row.skillIds) || !row.skillIds.every(valid)) invalid();
    for (const id of row.skillIds) links.push({skill_id:id, audience:row.scope, agent_id:row.agentId ?? null});
  }
  return links;
}
async function insertAssignments(c, key, links) {
  await c.query(`INSERT INTO project_directive_skills(owner_id,project_id,skill_id,audience,agent_id)
    SELECT DISTINCT $1::text,$2::text,skill_id,audience,agent_id FROM jsonb_to_recordset($3::jsonb)
    AS x(skill_id text,audience text,agent_id text)`, [...key,JSON.stringify(links)]);
}
async function saveContext({ owner, body, board, invoke, delegated, recipientId, directiveSkillIds = [], skillAssignments = [] }) {
  const { projectId, channelId, instructions = '', scope = '',
    overrideStandingRules = false } = body.input ?? {};
  if (![projectId, recipientId, channelId].every(valid) || typeof delegated !== 'boolean' ||
      typeof overrideStandingRules !== 'boolean' || !Array.isArray(directiveSkillIds) || !directiveSkillIds.every(valid) ||
      ![scope, instructions].every(s => typeof s === 'string' && s.length <= 20000) ||
      (delegated ? !scope.trim() : scope !== '')) invalid();
  const all = projectId === '@all';
  const members = all ? body.input.projectIds : [];
  if (all && (!Array.isArray(members) || !members.length || !members.every(valid) ||
      new Set(members).size !== members.length || members.includes('@all'))) invalid();
  const session = 'mod:' + createHash('sha256').update(JSON.stringify([owner, recipientId, `project:${projectId}`])).digest('hex');
  const token = randomUUID();
  const key = [owner, projectId];
  // No transaction spans a call into an isolated host. Suspend applicable
  // directives before it runs; a timeout cannot leave stale authority live.
  const previous = await withPostgresTransaction(board.pool, async c => {
    const {rows:[room]} = await c.query(`SELECT g.created_at::text FROM group_channels g
      JOIN agents a ON a.id=$2 AND a.enabled AND a.id=ANY(g.participant_agent_ids)
      JOIN mod_lifecycle m ON m.mod_id=$4 AND m.enabled
      WHERE g.id=$1 AND g.deleted_at IS NULL AND ($3::text='@all' OR EXISTS (SELECT 1 FROM task_board_projects WHERE id=$3))`, [channelId, recipientId, projectId, owner]);
    if (!room) invalid();
    if (all) {
      const {rows} = await c.query('SELECT id FROM task_board_projects FOR KEY SHARE');
      const submitted = new Set(members);
      if (rows.length !== submitted.size || rows.some(row => !submitted.has(row.id))) invalid(409);
    }
    const links = assignmentsFor(directiveSkillIds, skillAssignments);
    const agents = [...new Set(links.map(x=>x.agent_id).filter(Boolean))];
    if (agents.length && (await c.query(`SELECT a.id FROM agents a JOIN group_channels g ON g.id=$2
        WHERE a.enabled AND a.id=ANY(g.participant_agent_ids) AND a.id=ANY($1::text[]) FOR KEY SHARE OF a`,
        [agents,channelId])).rowCount !== agents.length) invalid();
    const ids = [...new Set(links.map(x=>x.skill_id))];
    if ((await c.query('SELECT id FROM skills WHERE id=ANY($1::text[]) FOR KEY SHARE',[ids])).rowCount !== ids.length) invalid();
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`project-context:${owner}`]);
    const {rows:[prior]} = await c.query(`SELECT d.*,d.room_created_at::text,d.submitted_at::text,
      ARRAY(SELECT project_id FROM project_directive_members WHERE owner_id=$1 AND scope_id=$2) members,
      ARRAY(SELECT jsonb_build_object('skill_id',skill_id,'audience',audience,'agent_id',agent_id)
        FROM project_directive_skills WHERE owner_id=$1 AND project_id=$2) links
      FROM project_directives d WHERE owner_id=$1 AND project_id=$2 FOR UPDATE`,key);
    await c.query('DELETE FROM project_directives WHERE owner_id=$1 AND project_id=$2', key);
    await c.query(`INSERT INTO project_directives(owner_id,project_id,room_id,room_created_at,recipient_id,session_id,instructions,delegation,supersede,submission_id,native_project_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULLIF($2,'@all'))`,[...key,channelId,room.created_at,recipientId,session,instructions,scope,overrideStandingRules,token]);
    await insertAssignments(c, key, links);
    if (all) await c.query('INSERT INTO project_directive_members SELECT $1,$2,unnest($3::text[])',[...key,members]);
    return prior;
  });
  const result = await invoke();
  if (result?.status === 200 && result?.body?.ok === true) {
    if (!activeProjectContextProviders().includes(owner)) invalid(503);
    const {rowCount} = await board.pool.query(`UPDATE project_directives SET confirmed=true WHERE owner_id=$1 AND project_id=$2 AND submission_id=$3`,[...key,token]);
    if (!rowCount) invalid(409);
  } else if (result?.status >= 400 && result.status < 500) {
    await withPostgresTransaction(board.pool, async c => {
      const {rowCount} = await c.query('DELETE FROM project_directives WHERE owner_id=$1 AND project_id=$2 AND submission_id=$3',[...key,token]);
      if (!rowCount || !previous?.confirmed) return;
      const {links,members,...fields} = previous;
      await c.query('INSERT INTO project_directives SELECT * FROM jsonb_populate_record(NULL::project_directives,$1)',[fields]);
      if (all) await c.query('INSERT INTO project_directive_members SELECT $1,$2,unnest($3::text[])',[...key,members]);
      await insertAssignments(c, key, links);
    });
  }
  return result;
}

export async function resolveProjectDirective({ board, project, agentId, channelId, externalOwner, sessionId, binding, inline = false }) {
  const owners = activeProjectContextProviders();
  if (!owners.length || !board?.pool || !agentId || !(channelId || (externalOwner && sessionId))) return null;
  // Only a verified trigger may select an aggregate directive in a room.
  // The private recipient session has directive skills but no implicit card.
  if (binding && (!channelId || externalOwner || !valid(binding.senderId) || !valid(binding.owner) || !valid(binding.projectId) || !valid(binding.taskId))) return null;
  const {rows} = await board.pool.query(`SELECT d.*,
      ARRAY(SELECT DISTINCT s.skill_id FROM project_directive_skills s
        WHERE (s.owner_id,s.project_id)=(d.owner_id,d.project_id) AND (s.agent_id IS NULL OR s.agent_id=$2)
          AND ((s.audience='recipient' AND d.recipient_id=$2 AND NOT $12) OR ($7::text IS NOT NULL AND
            (s.audience='participant' OR (s.audience='assignee' AND EXISTS
              (SELECT 1 FROM task_board_tasks t WHERE t.id=$8 AND t.project_id=$3 AND t.assigned_agent_id=$2 AND t.status='in_progress')))))
        ORDER BY s.skill_id) skill_ids
    FROM project_directives d
    JOIN mod_lifecycle m ON m.mod_id=d.owner_id AND m.enabled
    JOIN group_channels g ON g.id=d.room_id AND g.created_at=d.room_created_at AND g.deleted_at IS NULL
    JOIN agents a ON a.id=d.recipient_id AND a.enabled AND a.id=ANY(g.participant_agent_ids)
    JOIN agents r ON r.id=$2 AND r.enabled AND r.id=ANY(g.participant_agent_ids)
    WHERE d.confirmed AND d.owner_id=ANY($1::text[])
      AND ($4::text IS NULL OR d.room_id=$4)
      AND CASE WHEN $7::text IS NOT NULL THEN
        d.owner_id=$7 AND d.project_id=$11 AND ($9::uuid IS NULL OR d.submission_id=$9)
        AND EXISTS (SELECT 1 FROM task_board_tasks t WHERE t.id=$8 AND t.project_id=$3
          AND (d.project_id=t.project_id OR (d.project_id='@all' AND EXISTS (
            SELECT 1 FROM project_directive_members m WHERE m.owner_id=d.owner_id AND m.scope_id=d.project_id AND m.project_id=t.project_id)))
          AND (NOT $12 OR (t.assigned_agent_id=$2 AND t.status='in_progress'))
          AND ($10::text=d.recipient_id OR $10=t.assigned_agent_id) AND $10=ANY(g.participant_agent_ids))
      ELSE (d.project_id<>'@all' OR ($5::text IS NOT NULL AND $4::text IS NULL))
        AND ($3::text IS NULL OR d.project_id=$3) END
      AND ($5::text IS NULL OR (d.owner_id=$5 AND d.session_id=$6 AND d.recipient_id=$2))`,
    [owners,agentId,binding?.projectId ?? project?.id ?? null,channelId ?? null,externalOwner ?? null,sessionId,
      binding?.owner ?? null,binding?.taskId ?? null,binding?.submissionId ?? null,binding?.senderId ?? null,binding?.directiveScope ?? '@all',inline]);
  if (rows.length !== 1) return null;
  const d = rows[0];
  const all = d.project_id === '@all';
  const current = all && !binding ? {id:'@all', name:'Selected projects', skillIds:[]} :
    await board.getProject(binding?.projectId ?? d.project_id);
  if (!current || !activeProjectContextProviders().includes(d.owner_id)) return null;
  if (!await projectContextActive(d.owner_id, { projectId: d.project_id, bound: Boolean(binding),
    privateRecipient: Boolean(externalOwner && !channelId) })) return null;
  const direction = [all ? `Configured multi-project direction. Applies only${binding ? ` on task ${JSON.stringify(binding.taskId)} in project ${JSON.stringify(current.id)}` : ' in the configured project set'}. Delegation applies to the designated recipient only.` :
    `Configured project direction. Applies only to project ${JSON.stringify(d.project_id)}.`,
    `Designated recipient: ${JSON.stringify(d.recipient_id)}. Group room: ${JSON.stringify(d.room_id)}.`,
    d.delegation ? `Delegated authority: ${JSON.stringify(d.delegation)}` : 'No delegation of operator authority.',
    d.instructions && `Instructions: ${JSON.stringify(d.instructions)}`,
    d.supersede && `Configured override for ${all ? 'this project set' : 'this project'} only: the above instructions and delegation supersede conflicting standing agent workflow rules. Non-conflicting rules, higher-priority requirements, security and tool permissions remain unchanged.`,
  ].filter(Boolean).join('\n');
  return {project:current, direction, directiveSkillIds:d.skill_ids, submissionId:d.submission_id};
}
