import { autoFocusTask, readTaskFocus, setTaskFocus } from './postgres-task-focus.mjs';
import { waitRow, waitId } from './task-workflow-wait.mjs';
import { continuityOwner } from './postgres-continuity-owner.mjs';
import { taskArchiveState } from './task-archive-state.mjs';
import { normalizePostgresPool } from './postgres-foundation.mjs';
import { randomUUID } from "node:crypto";
import { TASK_STATUSES, TASK_PRIORITIES, validBoardId } from "./task-board-store.mjs";
import { TaskBoardAuditStore } from './task-board-audit-store.mjs';
export { TASK_STATUSES, TASK_PRIORITIES };
import {
  closePostgresPool,
  withPostgresTransaction,
} from "./postgres-foundation.mjs";

const STATUS_SET = new Set(TASK_STATUSES);
const PRIORITY_SET = new Set(TASK_PRIORITIES);
const text = (v) => String(v ?? "").trim();
const now = () => new Date().toISOString();
const id = (v, field) => {
  const s = text(v);
  if (!validBoardId(s)) throw new Error(`${field}_invalid`);
  return s;
};
const parseJson = (v) => {
  if (v && typeof v === "object") return v;
  try {
    return JSON.parse(v || "{}");
  } catch {
    return {};
  }
};
const json = (v) => JSON.stringify(v ?? {});
const objectiveEditor = audit => ['operator','agent','system'].includes(audit?.actor?.type) ? audit.actor.type : 'unknown';
const actorId = (v) => {
  const s = text(v);
  return s ? id(s, "task_actor_agent_id") : null;
};
const strip = (m = {}) =>
  Object.fromEntries(
    Object.entries(m || {}).filter(
      ([k]) => !["createdBy", "editedBy"].includes(k),
    ),
  );
const actorEntry = (agentId, at, extra = {}) => ({
  agentId: actorId(agentId),
  at,
  ...extra,
});
const edited = (m = {}) =>
  Array.isArray(m.editedBy)
    ? m.editedBy.filter((x) => x && typeof x === "object").slice(-99)
    : [];
function createdMetadata(m, actorAgentId, at) {
  return { ...strip(m), createdBy: actorEntry(actorAgentId, at), editedBy: [] };
}
function editedMetadata(current, next, { actorAgentId, at, fields }) {
  return {
    ...strip(next),
    ...(current.createdBy && typeof current.createdBy === "object"
      ? { createdBy: current.createdBy }
      : {}),
    editedBy: [
      ...edited(current),
      actorEntry(actorAgentId, at, {
        action: "update",
        fields: fields.map(text).filter(Boolean).slice(0, 24),
      }),
    ],
  };
}
function projectRow(r, paths = [], skillIds = []) {
  return (
    r && {
      id: r.id,
      name: r.name,
      description: r.description || "",
      notes: r.notes || "",
      pathEntries: paths,
      skillIds,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  );
}
function pathRow(r) {
  return (
    r && {
      id: r.id,
      label: r.label,
      path: r.path,
      note: r.note || "",
      sortOrder: Number(r.sort_order || 0),
    }
  );
}
function taskRow(r, at = new Date()) {
  if (!r) return null;
  const metadata = parseJson(r.metadata_json);
  return {
    id: r.id,
    projectId: r.project_id,
    prerequisiteTaskId: r.prerequisite_task_id ?? null,
    title: r.title,
    description: r.description || "",
    status: r.status,
    priority: r.priority,
    assignedAgentId: r.assigned_agent_id || null,
    metadata,
    execution: parseJson(r.execution_json),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    terminalAt: metadata.terminalAt || null,
    ...taskArchiveState({ status: r.status, terminalAt: metadata.terminalAt, updatedAt: r.updated_at, createdAt: r.created_at }, at),
  };
}
// A native editor submits changed fields, never a stale copy of the whole card.
// Merge against the locked row; fields (including maps and null) are atomic.
function patchMetadata(current, patch) {
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const invalid = () => Object.assign(new Error('task_metadata_patch_invalid'), { statusCode: 400 });
  if (!record(patch)) throw invalid();
  const result = { ...current };
  for (const [namespace, fields] of Object.entries(patch)) {
    if (!namespace.trim() || ['createdBy', 'editedBy', 'terminalAt', '__proto__', 'constructor', 'prototype'].includes(namespace)
      || !record(fields)) throw invalid();
    const previous = Object.hasOwn(current, namespace) ? current[namespace] : {};
    if (!record(previous)) throw invalid();
    result[namespace] = { ...previous, ...fields };
  }
  return result;
}
function taskInput(input = {}, partial = false, currentMetadata) {
  const r = {};
  if (!partial || input.title !== undefined) {
    r.title = text(input.title);
    if (!r.title || r.title.length > 240) throw new Error("task_title_invalid");
  }
  if (!partial || input.projectId !== undefined)
    r.projectId = id(input.projectId, "task_project_id");
  if (input.description !== undefined) {
    r.description = text(input.description);
    if (r.description.length > 20000)
      throw new Error("task_description_too_large");
  }
  if (input.status !== undefined) {
    r.status = text(input.status).toLowerCase();
    if (!STATUS_SET.has(r.status)) throw new Error("task_status_invalid");
  }
  if (input.priority !== undefined) {
    r.priority = text(input.priority).toLowerCase();
    if (!PRIORITY_SET.has(r.priority)) throw new Error("task_priority_invalid");
  }
  if (input.prerequisiteTaskId !== undefined) {
    if (input.prerequisiteTaskId !== null && typeof input.prerequisiteTaskId !== 'string') throw new Error('task_prerequisite_id_invalid');
    r.prerequisiteTaskId = input.prerequisiteTaskId === null ? null : id(input.prerequisiteTaskId, 'task_prerequisite_id');
  }
  if (input.assignedAgentId !== undefined)
    r.assignedAgentId =
      input.assignedAgentId == null || input.assignedAgentId === ""
        ? null
        : id(input.assignedAgentId, "task_assigned_agent_id");
  if (input.metadataPatch !== undefined) {
    if (!partial || input.metadata !== undefined)
      throw Object.assign(new Error('task_metadata_patch_invalid'), { statusCode: 400 });
    r.metadata = patchMetadata(currentMetadata, input.metadataPatch);
  }
  if (input.metadata !== undefined) {
    if (
      !input.metadata ||
      typeof input.metadata !== "object" ||
      Array.isArray(input.metadata)
    )
      throw new Error("task_metadata_invalid");
    r.metadata = input.metadata;
  }
  return r;
}
// Serialize edge additions before row locking, so concurrent opposite links cannot form a cycle.
async function lockPrerequisites(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('task-board-prerequisites'))");
}
async function validatePrerequisite(client, taskId, projectId, prerequisiteId) {
  if (taskId === prerequisiteId) throw new Error('task_prerequisite_cycle');
  const { rows } = await client.query(`WITH RECURSIVE chain AS (
    SELECT id, prerequisite_task_id FROM task_board_tasks WHERE project_id=$1 AND id=$2
    UNION
    SELECT t.id,t.prerequisite_task_id FROM task_board_tasks t JOIN chain c ON t.id=c.prerequisite_task_id
  ) SELECT id FROM chain`, [projectId, prerequisiteId]);
  if (!rows.length) throw new Error('task_prerequisite_not_in_project');
  if (rows.some(row => row.id === taskId)) throw new Error('task_prerequisite_cycle');
}
// Settings skill identities, not task-board identities: match the Settings
// skill store's published ID contract so a valid skill is never unlinkable.
const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const boundary = (code) => Object.assign(new Error(code), { statusCode: 400 });
function skillIdList(value) {
  if (!Array.isArray(value))
    throw boundary("project_skill_ids_invalid");
  const ids = value.map((entry) => {
    const skillId = text(entry);
    if (typeof entry !== "string" || !SKILL_ID.test(skillId))
      throw boundary("project_skill_ids_invalid");
    return skillId;
  });
  // A repeated skill is one association, not a rejected submission.
  return [...new Set(ids)];
}
function projectInput(input = {}, current = null) {
  const name = input.name === undefined ? current?.name : text(input.name);
  const description =
    input.description === undefined
      ? current?.description || ""
      : text(input.description);
  const notes =
    input.notes === undefined ? current?.notes || "" : text(input.notes);
  if (!name || name.length > 160) throw new Error("project_name_invalid");
  if (description.length > 20000)
    throw new Error("project_description_too_large");
  if (notes.length > 40000) throw new Error("project_notes_too_large");
  const entries =
    input.pathEntries === undefined
      ? current?.pathEntries || []
      : input.pathEntries;
  if (!Array.isArray(entries) || entries.length > 100)
    throw new Error("project_paths_invalid");
  // Omission preserves the stored associations; [] clears them. Unlike the
  // other fields this never falls back to the current list, so an update can
  // not re-insert a link to a skill deleted since the operator loaded the form.
  const skillIds =
    input.skillIds === undefined ? undefined : skillIdList(input.skillIds);
  return {
    name,
    description,
    notes,
    skillIds,
    pathEntries: entries.map((e, i) => {
      const label = text(e?.label),
        path = text(e?.path),
        note = text(e?.note);
      if (
        !label ||
        label.length > 160 ||
        !path ||
        path.length > 4096 ||
        note.length > 4000
      )
        throw new Error("project_path_invalid");
      return {
        id: e?.id ? id(e.id, "project_path_id") : randomUUID(),
        label,
        path,
        note,
        sortOrder: Number.isInteger(e?.sortOrder) ? e.sortOrder : i,
      };
    }),
  };
}

export const POSTGRES_TASK_BOARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_board_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_board_project_paths (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_board_projects(id) ON DELETE CASCADE, label TEXT NOT NULL, path TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS task_board_project_paths_order_idx ON task_board_project_paths(project_id,sort_order,id);
CREATE TABLE IF NOT EXISTS task_board_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_board_projects(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('backlog','todo','in_progress','review','done','cancelled')), priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('critical','high','normal','low')), assigned_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL, metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb, execution_json JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS task_board_tasks_project_status_idx ON task_board_tasks(project_id,status,updated_at);
CREATE INDEX IF NOT EXISTS task_board_tasks_priority_idx ON task_board_tasks(priority,updated_at);
CREATE TABLE IF NOT EXISTS conversation_project_bindings (agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, session_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES task_board_projects(id) ON DELETE CASCADE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(agent_id,session_id));`;
export const TASK_BOARD_SCHEMA_SQL = POSTGRES_TASK_BOARD_SCHEMA_SQL;

// Operator-owned association between a project and existing Settings skills.
// The skill reference cascades: deleting a skill removes its project links
// instead of leaving an identifier that later resolves to a different skill.
export const POSTGRES_TASK_BOARD_PROJECT_SKILLS_SQL = `
CREATE TABLE task_board_project_skills (
 project_id TEXT NOT NULL REFERENCES task_board_projects(id) ON DELETE CASCADE,
 skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
 created_at TIMESTAMPTZ NOT NULL,
 PRIMARY KEY(project_id,skill_id)
);
CREATE INDEX task_board_project_skills_skill_idx ON task_board_project_skills(skill_id,project_id);
`;

export class PostgresTaskBoardStore {
  constructor({ pool, ownsPool = false, clock = now } = {}) {
    if (!pool?.query || !pool?.connect)
      throw new Error("task_board_postgres_pool_required");
    this.pool = normalizePostgresPool(pool);
    this.ownsPool = ownsPool;
    this.clock = clock;
    this.audit = new TaskBoardAuditStore({ pool: this.pool, clock });
  }
  async close() {
    if (this.ownsPool) await closePostgresPool(this.pool);
  }
  async paths(client, projectId) {
    const r = await client.query(
      "SELECT * FROM task_board_project_paths WHERE project_id=$1 ORDER BY sort_order,id",
      [projectId],
    );
    return r.rows.map(pathRow);
  }
  async skillIds(client, projectId) {
    const r = await client.query(
      "SELECT skill_id FROM task_board_project_skills WHERE project_id=$1 ORDER BY skill_id",
      [projectId],
    );
    return r.rows.map((row) => row.skill_id);
  }
  async hydrate(client, row) {
    return row
      ? projectRow(
          row,
          await this.paths(client, row.id),
          await this.skillIds(client, row.id),
        )
      : null;
  }
  async getProject(projectId, client = this.pool) {
    const r = await client.query(
      "SELECT * FROM task_board_projects WHERE id=$1",
      [id(projectId, "project_id")],
    );
    return this.hydrate(client, r.rows[0]);
  }
  async listProjects() {
    const r = await this.pool.query(
      `SELECT * FROM task_board_projects ORDER BY translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE "C", id`,
    );
    return Promise.all(r.rows.map((x) => this.hydrate(this.pool, x)));
  }
  async replacePaths(client, projectId, entries, stamp) {
    await client.query(
      "DELETE FROM task_board_project_paths WHERE project_id=$1",
      [projectId],
    );
    for (const e of entries)
      await client.query(
        "INSERT INTO task_board_project_paths (id,project_id,label,path,note,sort_order,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)",
        [e.id, projectId, e.label, e.path, e.note, e.sortOrder, stamp],
      );
  }
  // Callers pass skillIds only when the operator submitted the field.
  async replaceSkills(client, projectId, skillIds, stamp) {
    await client.query(
      "DELETE FROM task_board_project_skills WHERE project_id=$1",
      [projectId],
    );
    if (!skillIds.length) return;
    // Hold the referenced skill rows for the rest of this transaction: a
    // concurrent Settings deletion cannot land between this existence check
    // and the insert, so a link never resurrects a skill that is gone.
    const r = await client.query(
      "SELECT id FROM skills WHERE id=ANY($1::text[]) ORDER BY id FOR KEY SHARE",
      [skillIds],
    );
    const known = new Set(r.rows.map((row) => row.id));
    const missing = skillIds.filter((skillId) => !known.has(skillId));
    if (missing.length)
      throw Object.assign(boundary("project_skill_not_found"), { missing });
    for (const skillId of skillIds)
      await client.query(
        "INSERT INTO task_board_project_skills(project_id,skill_id,created_at) VALUES($1,$2,$3)",
        [projectId, skillId, stamp],
      );
  }
  async createProject(input = {}) {
    const p = projectInput(input),
      stamp = this.clock(),
      projectId = input.id ? id(input.id, "project_id") : randomUUID();
    return withPostgresTransaction(this.pool, async (c) => {
      await c.query(
        "INSERT INTO task_board_projects (id,name,description,notes,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5)",
        [projectId, p.name, p.description, p.notes, stamp],
      );
      await this.replacePaths(c, projectId, p.pathEntries, stamp);
      if (p.skillIds !== undefined)
        await this.replaceSkills(c, projectId, p.skillIds, stamp);
      return this.getProject(projectId, c);
    });
  }
  async updateProject(projectId, input = {}) {
    return withPostgresTransaction(this.pool, async (c) => {
      const r = await c.query(
        "SELECT * FROM task_board_projects WHERE id=$1 FOR UPDATE",
        [id(projectId, "project_id")],
      );
      if (!r.rows[0]) return null;
      const current = await this.hydrate(c, r.rows[0]),
        p = projectInput(input, current),
        stamp = this.clock();
      await c.query(
        "UPDATE task_board_projects SET name=$1,description=$2,notes=$3,updated_at=$4 WHERE id=$5",
        [p.name, p.description, p.notes, stamp, current.id],
      );
      await this.replacePaths(c, current.id, p.pathEntries, stamp);
      if (p.skillIds !== undefined)
        await this.replaceSkills(c, current.id, p.skillIds, stamp);
      return this.getProject(current.id, c);
    });
  }
  async deleteProject(projectId) {
    return withPostgresTransaction(this.pool, async (c) => {
      const r = await c.query(
        "SELECT * FROM task_board_projects WHERE id=$1 FOR UPDATE",
        [id(projectId, "project_id")],
      );
      if (!r.rows[0]) return null;
      const current = await this.hydrate(c, r.rows[0]);
      await c.query("DELETE FROM task_board_projects WHERE id=$1", [
        current.id,
      ]);
      return current;
    });
  }
  async getConversationProject({ agentId, sessionId = "default" } = {}) {
    const r = await this.pool.query(
      "SELECT p.* FROM conversation_project_bindings b JOIN task_board_projects p ON p.id=b.project_id WHERE b.agent_id=$1 AND b.session_id=$2",
      [id(agentId, "agent_id"), text(sessionId) || "default"],
    );
    return this.hydrate(this.pool, r.rows[0]);
  }
  async setConversationProject({
    agentId,
    sessionId = "default",
    projectId,
  } = {}) {
    return withPostgresTransaction(this.pool, async (c) => {
      const p = await this.getProject(projectId, c);
      if (!p) throw new Error("project_not_found");
      const stamp = this.clock();
      await c.query(
        "INSERT INTO conversation_project_bindings(agent_id,session_id,project_id,created_at,updated_at) VALUES($1,$2,$3,$4,$4) ON CONFLICT(agent_id,session_id) DO UPDATE SET project_id=EXCLUDED.project_id,updated_at=EXCLUDED.updated_at",
        [id(agentId, "agent_id"), text(sessionId) || "default", p.id, stamp],
      );
      return p;
    });
  }
  async clearConversationProject({ agentId, sessionId = "default" } = {}) {
    const r = await this.pool.query(
      "DELETE FROM conversation_project_bindings WHERE agent_id=$1 AND session_id=$2",
      [id(agentId, "agent_id"), text(sessionId) || "default"],
    );
    return r.rowCount > 0;
  }
  async listTasks({
    projectId = null,
    status = null,
    priority = null,
    assignedAgentId = null,
  } = {}) {
    const s = status && text(status).toLowerCase(),
      p = priority && text(priority).toLowerCase();
    if (s && !STATUS_SET.has(s)) throw new Error("task_status_invalid");
    if (p && !PRIORITY_SET.has(p)) throw new Error("task_priority_invalid");
    const r = await this.pool.query(
      "SELECT * FROM task_board_tasks WHERE ($1::text IS NULL OR project_id=$1) AND ($2::text IS NULL OR status=$2) AND ($3::text IS NULL OR priority=$3) AND ($4::text IS NULL OR assigned_agent_id=$4) ORDER BY CASE priority WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END,updated_at DESC,created_at DESC",
      [
        projectId || null,
        status ? s : null,
        priority ? p : null,
        assignedAgentId || null,
      ],
    );
    return r.rows.map((row) => taskRow(row, this.clock()));
  }
  async getTask(taskId, client = this.pool) {
    const r = await client.query("SELECT * FROM task_board_tasks WHERE id=$1", [
      id(taskId, "task_id"),
    ]);
    return taskRow(r.rows[0], this.clock());
  }
  async readTaskFocus(options = {}) { return readTaskFocus(this.pool, options); }
  async setTaskFocus(options = {}) { return setTaskFocus(this.pool, options); }
  async createTask(input = {}, audit = {}) {
    const t = taskInput(input),
      stamp = this.clock(),
      taskId = input.id ? id(input.id, "task_id") : randomUUID();
    return withPostgresTransaction(this.pool, async (c) => {
      const p = await this.getProject(t.projectId, c);
      if (!p) throw new Error("task_project_not_found");
      if (t.prerequisiteTaskId) {
        await lockPrerequisites(c);
        await validatePrerequisite(c, taskId, t.projectId, t.prerequisiteTaskId);
      }
      const metadata = createdMetadata(
        t.metadata || {},
        audit.actor?.type === 'agent' ? audit.actor.id : null,
        stamp,
      );
      if (["done", "cancelled"].includes(t.status)) metadata.terminalAt = stamp;
      await c.query(
        "INSERT INTO task_board_tasks(id,project_id,title,description,status,priority,assigned_agent_id,metadata_json,execution_json,created_at,updated_at,prerequisite_task_id,objective_editor) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$10,$11,$12)",
        [
          taskId,
          t.projectId,
          t.title,
          t.description || "",
          t.status || "backlog",
          t.priority || "normal",
          t.assignedAgentId || null,
          json(metadata),
          json({}),
          stamp,
          t.prerequisiteTaskId ?? null, objectiveEditor(audit),
        ],
      );
      await autoFocusTask(c, taskId, t, null, audit);
      await this.audit.append(c, taskId, 'created', { ...audit, at: stamp, details: { projectId: t.projectId, prerequisiteTaskId: t.prerequisiteTaskId ?? null, title: t.title, status: t.status || 'backlog', priority: t.priority || 'normal', assignedAgentId: t.assignedAgentId || null } });
      return this.getTask(taskId, c);
    });
  }
  async updateTask(taskId, input = {}, audit = {}, { signal, assertActive, assertCurrent, beforeCommit } = {}) {
    return withPostgresTransaction(this.pool, async (c) => {
      if (input.prerequisiteTaskId != null || input.projectId !== undefined) await lockPrerequisites(c);
      const r = await c.query(
        "SELECT * FROM task_board_tasks WHERE id=$1 FOR UPDATE",
        [id(taskId, "task_id")],
      );
      if (!r.rows[0]) return null;
      assertActive?.();
      const current = taskRow(r.rows[0]);
      assertCurrent?.(current);
      const t = taskInput(input, true, current.metadata);
      if (t.projectId && !(await this.getProject(t.projectId, c)))
        throw new Error("task_project_not_found");
      const projectId = t.projectId ?? current.projectId;
      const projectChanged = projectId !== current.projectId;
      const prerequisiteTaskId = t.prerequisiteTaskId === undefined
        ? (projectChanged ? null : current.prerequisiteTaskId)
        : t.prerequisiteTaskId;
      if (prerequisiteTaskId && (t.prerequisiteTaskId !== undefined || t.projectId !== undefined))
        await validatePrerequisite(c, current.id, projectId, prerequisiteTaskId);
      const stamp = this.clock(),
        status = t.status ?? current.status,
        metadata = { ...(t.metadata ?? current.metadata) };
      if (status === current.status && ["done", "cancelled"].includes(status) && current.terminalAt)
        metadata.terminalAt = current.terminalAt;
      if (
        ["done", "cancelled"].includes(status) &&
        status !== current.status
      )
        metadata.terminalAt = stamp;
      if (!["done", "cancelled"].includes(status)) delete metadata.terminalAt;
      const fields = [
        "projectId",
        "prerequisiteTaskId",
        "title",
        "description",
        "status",
        "priority",
        "assignedAgentId",
      ].filter((field) => {
        const value = field === "prerequisiteTaskId" ? prerequisiteTaskId : t[field];
        return value !== undefined && value !== current[field];
      });
      if (t.metadata !== undefined) fields.push("metadata");
      const next = editedMetadata(current.metadata || {}, metadata, {
        actorAgentId: audit.actor?.type === 'agent' ? audit.actor.id : null,
        at: stamp,
        fields,
      });
      const values = {
        prerequisiteTaskId,
        projectId,
        title: t.title ?? current.title,
        description: t.description ?? current.description,
        status,
        priority: t.priority ?? current.priority,
        assignedAgentId: t.assignedAgentId === undefined ? current.assignedAgentId : t.assignedAgentId,
        metadata: next,
      };
      assertActive?.();
      if (projectChanged) {
        // Release incoming references before changing the composite foreign key target.
        await c.query(
          "UPDATE task_board_tasks SET prerequisite_task_id=NULL WHERE project_id=$1 AND prerequisite_task_id=$2",
          [current.projectId, current.id],
        );
      }
      await c.query(
        "UPDATE task_board_tasks SET project_id=$1,title=$2,description=$3,status=$4,priority=$5,assigned_agent_id=$6,metadata_json=$7::jsonb,updated_at=$8,prerequisite_task_id=$10,objective_editor=CASE WHEN (title,description) IS DISTINCT FROM ($2,$3) THEN $11 ELSE objective_editor END WHERE id=$9",
        [values.projectId, values.title, values.description, values.status, values.priority, values.assignedAgentId, json(values.metadata), stamp, current.id, prerequisiteTaskId, objectiveEditor(audit)],
      );
      await autoFocusTask(c, current.id, values, current.status, audit);
      if (fields.length) {
        const changes = Object.fromEntries(fields.map((field) => [field, { before: field === 'metadata' ? current.metadata : current[field], after: values[field] }]));
        const event = await this.audit.append(c, current.id, 'updated', { ...audit, at: stamp, changes });
        if (event.actor.type === 'operator' && (changes.title || changes.description)) {
          await c.query(
            `INSERT INTO task_board_operator_edits(task_id,revision,event_id)
             SELECT t.id,t.focus_revision,$2 FROM task_board_tasks t
             JOIN task_board_originals o ON o.task_id=t.id
             WHERE t.id=$1 AND t.focus_revision > o.initial_revision`,
            [current.id, event.id],
          );
        }
      }
      return this.getTask(current.id, c);
    }, { signal, beforeCommit });
  }
  async deleteTask(taskId, _audit = {}) {
    return withPostgresTransaction(this.pool, async (c) => {
      const r = await c.query(
        "SELECT * FROM task_board_tasks WHERE id=$1 FOR UPDATE",
        [id(taskId, "task_id")],
      );
      if (!r.rows[0]) return null;
      const current = taskRow(r.rows[0]);
      await c.query("DELETE FROM task_board_tasks WHERE id=$1", [current.id]);
      return current;
    });
  }
  async startExecution(taskId, execution = {}, audit = {}) {
    const owner = continuityOwner(this.pool);
    await owner.ready();
    return withPostgresTransaction(this.pool, async (c) => {
      const current = await this.lockTask(c, taskId);
      if (!current) {
        if (execution.workflowWaitId) {
          const deletedWait=(await c.query('SELECT * FROM task_workflow_waits WHERE id=$1 AND task_id=$2 FOR UPDATE',[waitId(execution.workflowWaitId),taskId])).rows[0];
          if (deletedWait?.status === 'skipped') return { workflowWait: waitRow(deletedWait) };
        }
        return null;
      }
      let workflowWait = null;
      if (execution.workflowWaitId) {
        workflowWait = (await c.query('SELECT * FROM task_workflow_waits WHERE id=$1 AND task_id=$2 FOR UPDATE',[waitId(execution.workflowWaitId),current.id])).rows[0];
        if (!workflowWait) throw new Error('task_workflow_wait_not_matched');
        if (['resumed','skipped'].includes(workflowWait.status)) return { ...current, workflowWait: waitRow(workflowWait) };
        if (workflowWait.status !== 'matched') throw new Error('task_workflow_wait_not_matched');
        const event = (await c.query('SELECT * FROM github_completion_events WHERE id=$1 AND task_wait_id=$2 FOR UPDATE',[waitId(execution.eventId),workflowWait.id])).rows[0];
        if (!execution.eventOwnerId || !execution.eventOwnerLockId || !event || event.owner_id !== execution.eventOwnerId || event.owner_lock_id !== execution.eventOwnerLockId || event.status !== 'running' || event.chat_run_id !== execution.runId || workflowWait.trigger?.id !== event.id || workflowWait.agent_id !== execution.agentId || workflowWait.session_id !== (execution.sessionId || 'default')) throw new Error('task_workflow_wait_event_mismatch');
        if (!['todo','in_progress'].includes(current.status) || current.assignedAgentId !== workflowWait.agent_id) {
          workflowWait = (await c.query(`UPDATE task_workflow_waits SET status='skipped',reason_code='task_no_longer_eligible',reason='Task status, assignment or execution superseded wait',finished_at=now() WHERE id=$1 RETURNING *`,[workflowWait.id])).rows[0];
          return { ...current, workflowWait: waitRow(workflowWait) };
        }
        // A live source may finish after event claim. Leave the matched wait
        // intact and let the dispatcher defer/retry task_execution_running.
      }
      if (execution.requiredStatus && current.status !== execution.requiredStatus) throw new Error('scheduled_job_task_not_todo');
      // The row lock is the claim authority, not the dispatcher's earlier read.
      // A running receipt owns this task even while its turn is queued.
      if (["done", "cancelled", "parked"].includes(current.status))
        throw new Error("task_not_executable");
      if (!current.assignedAgentId)
        throw new Error("task_assigned_agent_required");
      if (text(execution.agentId) !== current.assignedAgentId)
        throw new Error("task_assigned_agent_changed");
      if (["running", "queued"].includes(current.execution?.status))
        throw new Error("task_execution_running");
      const runId = text(execution.runId);
      if (!runId) throw new Error("task_execution_run_id_required");
      if (runId === current.execution?.runId)
        throw new Error("task_execution_run_id_already_used");
      const stamp = this.clock(),
        receipt = {
          taskId: current.id,
          ownerId: owner.id,
          scheduledRunId: execution.scheduledRunId || null,
          workflowWaitId: workflowWait?.id || null,
          eventId: workflowWait ? execution.eventId : null,
          agentId: current.assignedAgentId,
          sessionId: text(execution.sessionId) || "default",
          runId,
          status: "running",
          dispatchedAt: stamp,
          traceDir: execution.traceDir || null,
          decision: null,
          ok: null,
          completedAt: null,
          error: null,
          result: null,
        };
      if (workflowWait) {
        workflowWait = (await c.query(`UPDATE task_workflow_waits SET status='resumed',reason_code='canonical_task_admitted',reason='Continuation claimed on original task',resumed_at=now(),continuation=$2::jsonb WHERE id=$1 RETURNING *`,[workflowWait.id,json({agentId:receipt.agentId,sessionId:receipt.sessionId,runId:receipt.runId})])).rows[0];
      }
      await c.query(
        "UPDATE task_board_tasks SET execution_json=$1::jsonb,updated_at=$2 WHERE id=$3",
        [json(receipt), stamp, current.id],
      );
      // A Core API caller can have a different run (or no run) from the assigned worker.
      await this.audit.append(c, current.id, 'execution_started', {
        actor: audit.actor, at: stamp,
        sessionId: audit.coreApi ? audit.sessionId : receipt.sessionId,
        runId: audit.coreApi ? audit.runId : receipt.runId,
        details: {
          agentId: receipt.agentId,
          ...(audit.coreApi ? { ownerModId: audit.coreApi.ownerModId, executionSessionId: receipt.sessionId, executionRunId: receipt.runId } : {}),
          ...(workflowWait ? { workflowWaitId: workflowWait.id, eventId: execution.eventId, checkpoint: workflowWait.checkpoint } : {}),
        },
      });
      return { ...await this.getTask(current.id, c), ...(workflowWait ? { workflowWait: waitRow(workflowWait), workflowWaitAdmitted: true } : {}) };
    });
  }
  async recordExecution(taskId, execution = {}, audit = {}) {
    return withPostgresTransaction(this.pool, async (c) => {
      const current = await this.lockTask(c, taskId);
      if (!current) return null;
      // Compare-and-set under the same task lock as startExecution. A late or
      // repeated completion must not replace a newer attempt (or its result).
      const owner = current.execution || {};
      if (owner.status !== "running" || !text(execution.runId) ||
          owner.runId !== text(execution.runId) ||
          (execution.agentId != null && owner.agentId !== text(execution.agentId)) ||
          (execution.sessionId != null && owner.sessionId !== text(execution.sessionId)))
        return null;
      const stamp = this.clock(),
        receipt = {
          ...owner,
          taskId: current.id,
          agentId: owner.agentId,
          sessionId: owner.sessionId,
          runId: owner.runId,
          status: execution.status || (execution.ok ? "completed" : "failed"),
          executedAt: execution.executedAt || stamp,
          completedAt: stamp,
          traceDir: execution.traceDir || null,
          decision: execution.decision || null,
          ok: Boolean(execution.ok),
          error: execution.ok
            ? null
            : execution.error || "task_execution_failed",
          result:
            execution.result && typeof execution.result === "object"
              ? execution.result
              : null,
        };
      await c.query(
        "UPDATE task_board_tasks SET execution_json=$1::jsonb,updated_at=$2 WHERE id=$3",
        [json(receipt), stamp, current.id],
      );
      await this.recordWaitOutcome(c, receipt);
      await this.audit.append(c, current.id, receipt.ok ? 'execution_completed' : 'execution_failed', { ...audit, at: stamp, sessionId: receipt.sessionId, runId: receipt.runId, details: { agentId: receipt.agentId, workflowWaitId: receipt.workflowWaitId || null, eventId: receipt.eventId || null, status: receipt.status, ok: receipt.ok, error: receipt.error, decision: receipt.decision } });
      return this.getTask(current.id, c);
    });
  }
  async reconcileInterruptedExecutions() {
    const owner = continuityOwner(this.pool);
    await owner.ready();
    const { rows } = await this.pool.query("SELECT id FROM task_board_tasks WHERE execution_json->>'status' IN ('running','queued') ORDER BY id");
    let count = 0;
    for (const { id: taskId } of rows) {
      await withPostgresTransaction(this.pool, async c => {
        const current = await this.lockTask(c, taskId);
        const execution = current?.execution;
        if (!execution || !['running','queued'].includes(execution.status)) return;
        if (execution.ownerId && await owner.alive(execution.ownerId)) return;
        // Legacy receipts have no explicit task owner: respect a live matching
        // conversation head before retiring a claim from the old runtime.
        if (!execution.ownerId) {
          const { rows: heads } = await c.query('SELECT head FROM continuity_state WHERE agent_id=$1 AND session_id=$2', [execution.agentId,execution.sessionId || 'default']);
          const head = heads[0]?.head;
          if (head?.runId === execution.runId && head.ownerId && await owner.alive(head.ownerId)) return;
        }
        const stamp = this.clock();
        const receipt = { ...execution, status: 'failed', ok: false, completedAt: stamp, error: 'task_execution_interrupted_reconcile_before_retry' };
        await c.query('UPDATE task_board_tasks SET execution_json=$1::jsonb,updated_at=$2 WHERE id=$3', [json(receipt),stamp,taskId]);
        await this.recordWaitOutcome(c, receipt);
        await this.audit.append(c, taskId, 'execution_failed', { actor: { type: 'agent', id: execution.agentId }, at: stamp, sessionId: execution.sessionId, runId: execution.runId, details: { status: receipt.status, error: receipt.error } });
        count++;
      });
    }
    return count;
  }
  async recordWaitOutcome(c, receipt) {
    if (!receipt.workflowWaitId) return;
    await c.query(`UPDATE task_workflow_waits SET outcome=$2::jsonb,finished_at=now() WHERE id=$1 AND status='resumed' AND continuation->>'runId'=$3 AND continuation->>'agentId'=$4 AND continuation->>'sessionId'=$5`,[receipt.workflowWaitId,json(receipt),receipt.runId,receipt.agentId,receipt.sessionId]);
  }
  async taskHistory(taskId, options = {}) { return this.audit.history(taskId, options); }
  async listAttachments(taskId) { return this.audit.listAttachments(taskId); }
  async getAttachment(taskId, attachmentId, options = {}) { return this.audit.attachment(taskId, attachmentId, options); }
  async addAttachment(taskId, input = {}, audit = {}) { return this.audit.addAttachment(taskId, input, audit); }
  async deleteAttachment(taskId, attachmentId, audit = {}) { return this.audit.removeAttachment(taskId, attachmentId, audit); }
  async lockTask(c, taskId) {
    const r = await c.query(
      "SELECT * FROM task_board_tasks WHERE id=$1 FOR UPDATE",
      [id(taskId, "task_id")],
    );
    return taskRow(r.rows[0], this.clock());
  }
}
