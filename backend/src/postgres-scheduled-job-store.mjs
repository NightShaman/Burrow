import { globalSummary } from './global-scheduled-prompt.mjs';
import { readGroupChannel } from './group-channel-store.mjs';
import { classifyRuntimeOutcome } from './runtime-outcome.mjs';
import { normalizePostgresPool } from './postgres-foundation.mjs';
import { operatorTimezone } from './timezone.mjs';
import { PostgresSettingsMetadataStore } from './postgres-settings-metadata-store.mjs';
import { randomUUID, createHash } from "node:crypto";
import {
  parseCron,
  cronMatches,
  nextCronOccurrence,
  scheduledRunInstant,
} from "./scheduled-job-store.mjs";
export { parseCron, cronMatches, nextCronOccurrence };
import {
  closePostgresPool,
  postgresTransactionContext,
  withPostgresTransaction,
} from "./postgres-foundation.mjs";

export const SCHEDULED_JOB_RUN_STATUSES = Object.freeze([
  "running",
  "completed",
  "failed",
  "cancelled",
  "missed",
  "skipped",
]);
const RUN_STATUS = new Set(SCHEDULED_JOB_RUN_STATUSES);
const text = (value) => String(value ?? "").trim();
const at = (value) =>
  value instanceof Date ? value.toISOString() : String(value);
const json = (value) => JSON.stringify(value || {});
const parseJson = (value) => {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(value || "{}");
  } catch {
    return {};
  }
};
const id = (value, field) => {
  const result = text(value);
  if (!/^[A-Za-z0-9._-]{1,96}$/.test(result))
    throw new Error(`${field}_invalid`);
  return result;
};
const timestamp = (clock) => clock();
// The private destination fence travels with the claim. It is not a job owner,
// an API field, or portable authority that an import/request can supply.
const destination = Symbol('scheduledModSession');
const modSessionPattern = /^mod:[0-9a-f]{64}$/;
function jobRow(row) {
  return (
    row && {
      id: row.id,
      ownerModId: row.owner_mod_id || null,
      ...(row.destination_mod_id ? { [destination]: { owner: row.destination_mod_id, uuid: row.destination_session_uuid } } : {}),
      agentId: row.agent_id,
      name: row.name,
      prompt: row.prompt,
      jobKind: row.job_kind || 'prompt',
      ...(row.job_kind === 'global_prompt' ? { targetMode: row.target_mode, targetAgentIds: row.target_agent_ids } : {}),
      callbackId: row.callback_id || null,
      taskId: row.task_id || null,
      extraInstructions: row.extra_instructions || '',
      scheduleKind: row.schedule_kind || 'cron',
      runAt: row.run_at ? at(row.run_at) : null,
      consumedAt: row.consumed_at ? at(row.consumed_at) : null,
      lastRun: row.last_run ? runRow(row.job_kind === 'global_prompt' ? {
        ...row.last_run, result_json: { ...globalSummary([]), ...row.last_run.result_json },
      } : row.last_run) : null,
      cron: row.cron_expression,
      timezone: null,
      groupChannelId: row.group_channel_id ?? null,
      sessionId: row.session_id,
      contextMode: row.context_mode || 'continue',
      modelConnectionId: row.model_connection_id || null,
      model: row.model || null,
      enabled: Boolean(row.enabled),
      nextRunAt: row.next_run_at ? at(row.next_run_at) : null,
      lastRunAt: row.last_run_at ? at(row.last_run_at) : null,
      createdAt: at(row.created_at),
      updatedAt: at(row.updated_at),
    }
  );
}
function runRow(row) {
  return (
    row && {
      id: row.id,
      jobId: row.job_id,
      taskId: row.task_id || null,
      scheduledFor: at(row.scheduled_for),
      status: row.status,
      agentId: row.agent_id,
      sessionId: row.session_id,
      groupChannelId: row.group_channel_id ?? null,
      runId: row.run_id || null,
      dispatchedAt: row.dispatched_at ? at(row.dispatched_at) : null,
      completedAt: row.completed_at ? at(row.completed_at) : null,
      traceDir: row.trace_dir || null,
      decision: row.decision || null,
      ok: row.ok === null || row.ok === undefined ? null : Boolean(row.ok),
      error: row.error || null,
      result: parseJson(row.result_json),
      createdAt: at(row.created_at),
      updatedAt: at(row.updated_at),
    }
  );
}
function modelOverride(input) {
  if (input.modelConnectionId === undefined && input.model === undefined)
    return {};
  if (input.modelConnectionId === undefined || input.model === undefined)
    throw new Error("scheduled_job_model_pair_required");
  if (input.modelConnectionId === null && input.model === null)
    return { modelConnectionId: null, model: null };
  if (
    typeof input.modelConnectionId !== "string" ||
    typeof input.model !== "string" ||
    !text(input.modelConnectionId) ||
    !text(input.model) ||
    input.modelConnectionId.length > 256 ||
    input.model.length > 256
  )
    throw new Error("scheduled_job_model_pair_required");
  return {
    modelConnectionId: text(input.modelConnectionId),
    model: text(input.model),
  };
}
function groupTargetError(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function jobInput(changes, { timezone = 'UTC', current = null, generatedSession = false, restoreGenerated = false } = {}) {
  const input = { ...current, ...changes };
  const result = modelOverride(input);
  const global = input.jobKind === 'global_prompt';
  if (current && global !== (current.jobKind === 'global_prompt')) throw groupTargetError('scheduled_job_scope_immutable');
  if (global) {
    if (input.agentId != null || input.groupChannelId != null || input.taskId != null || input.callbackId != null ||
        input.ownerModId != null || text(input.extraInstructions)) throw groupTargetError('scheduled_job_global_private_required');
    const targets = input.targetAgentIds === undefined ? [] : input.targetAgentIds;
    if (!['all', 'selected'].includes(input.targetMode) || !Array.isArray(targets) ||
        (input.targetMode === 'selected') !== (targets.length > 0) ||
        targets.some(value => typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,96}$/.test(value)) ||
        new Set(targets).size !== targets.length) throw groupTargetError('scheduled_job_global_targets_invalid');
    result.targetMode = input.targetMode;
    result.targetAgentIds = targets;
    // A user-selected session can have exactly the same name as a generated one.
    const implicit = changes.sessionId === undefined && generatedSession;
    result.generatedSession = false;
    if (input.contextMode === 'fresh') {
      if (!changes.sessionId && (!current || current.sessionId === 'default')) {
        input.sessionId = `global-${randomUUID()}`;
        result.generatedSession = true;
      } else {
        result.generatedSession = implicit || restoreGenerated;
      }
    } else if (implicit) {
      input.sessionId = 'default';
    }
  } else if (input.targetMode !== undefined || input.targetAgentIds !== undefined) {
    throw groupTargetError('scheduled_job_global_kind_required');
  }
  result.agentId = global || input.jobKind === 'mod_callback' ? null : id(input.agentId, 'scheduled_job_agent_id');
  result.name = text(input.name);
  if (!result.name || result.name.length > 160) throw new Error('scheduled_job_name_invalid');
  result.jobKind = input.jobKind ?? 'prompt';
  if (!['prompt', 'task', 'mod_callback', 'global_prompt'].includes(result.jobKind)) throw new Error('scheduled_job_kind_invalid');
  result.callbackId = result.jobKind === 'mod_callback' ? id(input.callbackId, 'scheduled_job_callback_id') : null;
  if (result.jobKind === 'mod_callback' && (input.agentId != null || input.taskId != null || input.groupChannelId != null || input.modelConnectionId != null || input.model != null || text(input.prompt) || text(input.extraInstructions) || (input.scheduleKind && input.scheduleKind !== 'cron') || (input.sessionId && input.sessionId !== 'default') || (input.contextMode && input.contextMode !== 'continue'))) throw new Error('scheduled_job_callback_target_invalid');
  result.scheduleKind = input.scheduleKind ?? 'cron';
  if (!['cron', 'once'].includes(result.scheduleKind)) throw new Error('scheduled_job_schedule_kind_invalid');
  const channelId = changes.groupChannelId === undefined ? current?.groupChannelId : changes.groupChannelId;
  result.groupChannelId = null;
  if (channelId != null) {
    const normalized = typeof channelId === 'string' ? channelId.trim() : '';
    if (!/^[A-Za-z0-9._-]{1,96}$/.test(normalized) || normalized === '.' || normalized === '..') {
      throw groupTargetError('scheduled_job_group_channel_id_invalid');
    }
    result.groupChannelId = normalized;
  }
  if (result.groupChannelId) {
    if (result.jobKind !== 'prompt' || changes.taskId != null || text(changes.extraInstructions)) {
      throw groupTargetError('scheduled_job_group_prompt_required');
    }
    result.sessionId = `group-${result.groupChannelId}`;
    result.contextMode = 'continue';
    if (changes.sessionId !== undefined && changes.sessionId !== result.sessionId) {
      throw groupTargetError('scheduled_job_group_session_conflict');
    }
    if (changes.contextMode !== undefined && changes.contextMode !== result.contextMode) {
      throw groupTargetError('scheduled_job_group_context_conflict');
    }
  } else {
    const privateInput = current?.groupChannelId ? changes : input;
    result.sessionId = text(privateInput.sessionId) || 'default';
    result.contextMode = privateInput.contextMode ?? 'continue';
    if (modSessionPattern.test(result.sessionId)) {
      if (typeof privateInput.sessionId !== 'string' || result.jobKind !== 'prompt' || result.contextMode !== 'continue') throw groupTargetError('scheduled_job_mod_session_invalid');
    } else if (!/^[A-Za-z0-9._-]{1,96}$/.test(result.sessionId)) throw groupTargetError('scheduled_job_session_id_invalid');
  }
  if (!['continue', 'fresh'].includes(result.contextMode)) throw new Error('scheduled_job_context_mode_invalid');
  result.prompt = global || result.jobKind === 'prompt' ? text(input.prompt) : '';
  if ((global || result.jobKind === 'prompt') && !result.prompt) throw new Error('scheduled_job_prompt_invalid');
  result.taskId = result.jobKind === 'task' ? id(input.taskId, 'scheduled_job_task_id') : null;
  result.extraInstructions = result.jobKind === 'task' ? text(input.extraInstructions) : '';
  if (result.jobKind === 'task') { result.sessionId = 'default'; result.contextMode = 'continue'; }
  if (result.contextMode === 'fresh' && result.sessionId === 'default') throw new Error('context_boundary_named_session_required');
  result.cron = result.scheduleKind === 'cron' ? parseCron(input.cron).expression : null;
  result.runAt = result.scheduleKind === 'once' ? scheduledRunInstant(input.runAt, timezone) : null;
  result.timezone = null; // legacy overrides are accepted but never authoritative
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('scheduled_job_enabled_invalid');
  result.enabled = input.enabled === true;
  return result;
}
const JOB_SELECT = `SELECT j.*, (SELECT json_build_object(
 'id',r.id,'job_id',r.job_id,'task_id',r.task_id,'agent_id',r.agent_id,'session_id',r.session_id,'group_channel_id',r.group_channel_id,'run_id',r.run_id,
 'result_json',CASE WHEN j.job_kind='global_prompt' THEN COALESCE(r.result_json->'scheduledTerminal'->'result',r.result_json) - 'agents' END,
 'status',r.status,'ok',r.ok,'error',left(r.error,2000),'decision',r.decision,
 'scheduled_for',r.scheduled_for,'dispatched_at',r.dispatched_at,'completed_at',r.completed_at,'created_at',r.created_at,'updated_at',r.updated_at
) FROM scheduled_job_runs r WHERE r.job_id=j.id ORDER BY r.created_at DESC,r.scheduled_for DESC,r.id DESC LIMIT 1) AS last_run FROM scheduled_jobs j`;
// Serialize operator mutations with durable disablement. Also fence runtime
// withdrawal (including a stopped host) after all asynchronous SQL work.
async function mutateJob(pool, jobId, scope, work) {
  const withdrawn = new Error('scheduled_job_owner_inactive');
  let owner;
  try {
    return await withPostgresTransaction(pool, async client => {
      const row = await lockJob(client, jobId, scope);
      if (!row) return null;
      if (row.owner_mod_id && scope.ownerAvailable) {
        owner = { ownerModId: row.owner_mod_id };
        const { rows } = await client.query('SELECT enabled FROM mod_lifecycle WHERE mod_id=$1 FOR SHARE', [owner.ownerModId]);
        if (rows[0]?.enabled === false || !scope.ownerAvailable(owner)) return null;
      }
      return work(client, row);
    }, { beforeCommit() {
      if (owner && !scope.ownerAvailable(owner)) throw withdrawn;
    } });
  } catch (error) {
    if (error === withdrawn) return null;
    throw error;
  }
}

async function lockJob(client, jobId, { ownerModId, expectedAgentId }) {
  const args = [id(jobId, 'scheduled_job_id')];
  const where = ['id=$1'];
  if (ownerModId === null) where.push('owner_mod_id IS NULL');
  else if (ownerModId !== undefined) where.push(`owner_mod_id=$${args.push(id(ownerModId, 'scheduled_job_owner_mod_id'))}`);
  if (expectedAgentId !== undefined) where.push(`agent_id=$${args.push(id(expectedAgentId, 'scheduled_job_agent_id'))}`);
  const { rows } = await client.query(`SELECT * FROM scheduled_jobs WHERE ${where.join(' AND ')} FOR UPDATE`, args);
  return rows[0];
}

function nextOccurrence(job, timezone, from, consumedAt = null) {
  return !job.enabled ? null : job.scheduleKind === 'once' ? (consumedAt ? null : job.runAt) : nextCronOccurrence(job.cron, timezone, new Date(from));
}

export const POSTGRES_SCHEDULED_JOB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_jobs (id TEXT PRIMARY KEY, owner_mod_id TEXT, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, name TEXT NOT NULL, prompt TEXT NOT NULL, cron_expression TEXT NOT NULL, timezone TEXT NOT NULL, session_id TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT FALSE, next_run_at TIMESTAMPTZ, last_run_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, model_connection_id TEXT, model TEXT);
CREATE INDEX IF NOT EXISTS scheduled_jobs_due_idx ON scheduled_jobs (next_run_at) WHERE enabled;
CREATE TABLE IF NOT EXISTS scheduled_job_runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE, scheduled_for TIMESTAMPTZ NOT NULL, status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled','missed','skipped')), agent_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT, dispatched_at TIMESTAMPTZ, completed_at TIMESTAMPTZ, trace_dir TEXT, decision TEXT, ok BOOLEAN, error TEXT, result_json JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, UNIQUE (job_id, scheduled_for));
CREATE INDEX IF NOT EXISTS scheduled_job_runs_job_idx ON scheduled_job_runs (job_id, scheduled_for DESC, created_at DESC);
`;
export const SCHEDULED_JOB_SCHEMA_SQL = POSTGRES_SCHEDULED_JOB_SCHEMA_SQL;

export class PostgresScheduledJobStore {
  constructor({
    pool,
    ownsPool = false,
    rootDir = null,
    clock = () => new Date().toISOString(),
  } = {}) {
    if (!pool?.query || !pool?.connect)
      throw new Error("scheduled_job_postgres_pool_required");
    this.pool = normalizePostgresPool(pool);
    this.ownsPool = ownsPool;
    this.rootDir = rootDir;
    this.clock = clock;
  }
  async effective(timezone, client = this.pool) { return await operatorTimezone(new PostgresSettingsMetadataStore({ pool: client })); }
  async resolved(row, client = this.pool) { const job = jobRow(row); return job && { ...job, effectiveTimezone: await this.effective(job.timezone, client) }; }
  async reconcileInherited(client, at) {
    const zone = await this.effective(null, client);
    const rows = await client.query('SELECT * FROM scheduled_jobs WHERE effective_timezone IS DISTINCT FROM $1 ORDER BY id FOR UPDATE', [zone]);
    for (const row of rows.rows) {
      if (row.effective_timezone === zone) continue;
      let next;
      try { next = nextOccurrence(jobRow(row), zone, at, row.consumed_at); }
      catch (error) {
        if (error?.message !== 'scheduled_job_next_run_unresolvable' && error?.message !== 'scheduled_job_cron_invalid') throw error;
        await this.quarantineSchedule(client, row, at, error);
        continue;
      }
      await client.query('UPDATE scheduled_jobs SET effective_timezone=$1,next_run_at=$2 WHERE id=$3', [zone, next, row.id]);
    }
  }
  async close() {
    if (this.ownsPool) await closePostgresPool(this.pool);
  }
  async validateModel(job, queryable = this.pool) {
    if (!job.modelConnectionId && !job.model) return;
    if (!job.modelConnectionId || !job.model)
      throw new Error("scheduled_job_model_pair_required");
    const result = await queryable.query(
      "SELECT models_json::text AS models_json FROM model_connections WHERE id=$1",
      [job.modelConnectionId],
    );
    const models = parseJson(result.rows[0]?.models_json);
    if (
      !Array.isArray(models) ||
      !models.some(
        (model) => model.id === job.model && model.selected !== false,
      )
    )
      throw new Error("scheduled_job_model_unavailable");
  }
  async getJob(jobId) {
    const result = await this.pool.query(
      `${JOB_SELECT} WHERE j.id=$1`,
      [id(jobId, "scheduled_job_id")],
    );
    return this.resolved(result.rows[0]);
  }
  async listJobs({
    portable = false,
    agentId = null,
    enabled = null,
    ownerModId = undefined,
    limit = null,
    offset = 0,
  } = {}) {
    const args = [];
    const where = [];
    if (ownerModId !== undefined) {
      where.push(
        ownerModId === null
          ? "owner_mod_id IS NULL"
          : `owner_mod_id=$${args.push(id(ownerModId, "scheduled_job_owner_mod_id"))}`,
      );
    }
    if (agentId) {
      const n = args.push(agentId);
      where.push(`agent_id=$${n}`);
    }
    if (enabled !== null) {
      const n = args.push(Boolean(enabled));
      where.push(`enabled=$${n}`);
    }
    let sql = `${JOB_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY next_run_at IS NULL,next_run_at,translate(name,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') COLLATE "C",id`;
    if (limit !== null) {
      sql += ` LIMIT $${args.push(Math.max(1, Math.min(Number(limit) || 50, 101)))} OFFSET $${args.push(Math.max(0, Number(offset) || 0))}`;
    }
    const result = await this.pool.query(sql, args);
    return Promise.all(result.rows.map(async row => {
      const job = await this.resolved(row);
      return portable && row.generated_session ? { ...job, generatedSession: true } : job;
    }));
  }
  // One statement gives count and limit+1 under the same MVCC snapshot.
  async listJobsPage({ agentId = null, ownerModId = undefined, enabled = null, limit = 50, after = null, includeTotal = true } = {}) {
    limit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
    const args = [], where = [];
    if (agentId) where.push(`j.agent_id=$${args.push(agentId)}`);
    if (ownerModId !== undefined) where.push(ownerModId === null ? 'j.owner_mod_id IS NULL' : `j.owner_mod_id=$${args.push(id(ownerModId, 'scheduled_job_owner_mod_id'))}`);
    if (enabled !== null) where.push(`j.enabled=$${args.push(Boolean(enabled))}`);
    const filter = where.length ? where.join(' AND ') : 'true';
    const keyset = after === null ? '' : ` AND j.id COLLATE "C">$${args.push(id(after, 'scheduled_job_id'))} COLLATE "C"`;
    const result = await this.pool.query(`SELECT totals.total_count,p.* FROM
      (${includeTotal ? `SELECT count(*) AS total_count FROM scheduled_jobs j WHERE ${filter}` : 'SELECT NULL AS total_count'}) totals
      LEFT JOIN LATERAL (${JOB_SELECT} WHERE ${filter}${keyset} ORDER BY j.id COLLATE "C" LIMIT $${args.push(limit + 1)}) p ON true`, args);
    const rows = result.rows.filter(row => row.id);
    const hasMore = rows.length > limit;
    const values = rows.slice(0, limit);
    const zone = values.length ? await this.effective(null) : null;
    return { jobs: values.map(row => ({ ...jobRow(row), effectiveTimezone: zone })), totalCount: includeTotal ? Number(result.rows[0].total_count) : null, hasMore, nextAfter: hasMore ? values.at(-1).id : null };
  }
  async getOwnedJob(ownerModId, jobId) {
    const result = await this.pool.query(
      `${JOB_SELECT} WHERE j.id=$1 AND j.owner_mod_id=$2`,
      [
        id(jobId, "scheduled_job_id"),
        id(ownerModId, "scheduled_job_owner_mod_id"),
      ],
    );
    return this.resolved(result.rows[0]);
  }
  async validateTaskTarget(job, client = this.pool) {
    if (job.jobKind !== 'task') return;
    const { rows } = await client.query('SELECT status,assigned_agent_id FROM task_board_tasks WHERE id=$1', [job.taskId]);
    if (!rows[0]) throw new Error('scheduled_job_task_not_found');
    if (rows[0].status !== 'todo') throw new Error('scheduled_job_task_not_todo');
    if (rows[0].assigned_agent_id !== job.agentId) throw new Error('scheduled_job_task_agent_mismatch');
  }
  async modSessionTarget(job, client, expected, lock = false) {
    if (!job.sessionId.startsWith('mod:')) return null;
    const invalid = () => groupTargetError('scheduled_job_mod_session_invalid');
    if (!modSessionPattern.test(job.sessionId) || job.jobKind !== 'prompt' || job.groupChannelId != null || job.contextMode !== 'continue') throw invalid();
    const { rows: [row] } = await client.query(`
      SELECT s.session_uuid, m.mod_id FROM conversation_sessions s
      JOIN agents a ON a.id=s.agent_id AND a.enabled
      JOIN mod_lifecycle m ON m.mod_id=s.metadata->>'externalModOwnerId' AND m.enabled
      WHERE s.agent_id=$1 AND s.session_id=$2 AND s.metadata->>'creationOperationId'=$2
        AND jsonb_typeof(s.metadata->'externalModOwnerId')='string' AND m.mod_id<>''
        AND (a.mod_agent_json IS NULL OR a.mod_agent_json->>'ownerModId'=m.mod_id)
        AND COALESCE(s.metadata->>'archived','false')='false'
        AND COALESCE(s.metadata->>'kind','main')='main'
        AND s.metadata->>'groupChannelId' IS NULL AND s.metadata->>'sessionKind' IS DISTINCT FROM 'group-channel'
        AND s.metadata->'contextIsolation'->>'historySessionId' IS NULL
        AND s.metadata->'workflowFollowThroughExecution'->>'waitId' IS NULL
      ${lock ? 'FOR SHARE' : ''}`, [job.agentId, job.sessionId]);
    if (!row || (job.ownerModId && row.mod_id !== job.ownerModId) ||
        (expected && (row.mod_id !== expected.owner || row.session_uuid !== expected.uuid))) throw invalid();
    return { owner: row.mod_id, uuid: row.session_uuid };
  }
  async validateModSessionTarget(job) {
    if (!job[destination]) throw groupTargetError('scheduled_job_mod_session_invalid');
    return (await this.modSessionTarget(job, this.pool, job[destination])).owner;
  }
  async validateGroupTarget(job, client = this.pool) {
    if (job.groupChannelId == null) return;
    if (job.jobKind !== 'prompt' || job.taskId != null || job.sessionId !== `group-${job.groupChannelId}` || job.contextMode !== 'continue') {
      throw groupTargetError('scheduled_job_group_destination_invalid');
    }
    const rootDir = typeof this.rootDir === 'function' ? await this.rootDir() : this.rootDir;
    if (!rootDir) throw new Error('scheduled_job_group_root_required');
    const channel = await readGroupChannel({ rootDir, id: job.groupChannelId });
    if (!channel) throw groupTargetError('scheduled_job_group_channel_not_found');
    if (!Array.isArray(channel.participantAgentIds) || !channel.participantAgentIds.includes(job.agentId)) {
      throw groupTargetError('scheduled_job_group_agent_not_member');
    }
    const { rows } = await client.query('SELECT enabled FROM agents WHERE id=$1', [job.agentId]);
    if (rows[0]?.enabled !== true) throw groupTargetError('scheduled_job_group_agent_unavailable');
  }
  async createJob(input = {}, { ownerModId = null, restoreGenerated = false } = {}) {
    if (ownerModId && input.jobKind === 'global_prompt') throw groupTargetError('scheduled_job_global_operator_required');
    if (input.jobKind === 'mod_callback' && !ownerModId) throw new Error('scheduled_job_callback_owner_required');
    const zone = await this.effective(null);
    const job = jobInput(input, { timezone: zone, restoreGenerated });
    await this.validateModel(job);
    await this.validateTaskTarget(job);
    await this.validateGroupTarget(job);
    const stamp = timestamp(this.clock);
    if (job.enabled && job.runAt && new Date(job.runAt) <= new Date(stamp)) throw new Error('scheduled_job_run_at_past');
    const jobId = input.id ? id(input.id, 'scheduled_job_id') : randomUUID();
    const next = nextOccurrence(job, zone, stamp);
    const insert = async client => {
      const target = await this.modSessionTarget({ ...job, ownerModId }, client, null, true);
      await client.query(
        "INSERT INTO scheduled_jobs (id,owner_mod_id,agent_id,name,prompt,cron_expression,timezone,session_id,enabled,next_run_at,last_run_at,created_at,updated_at,model_connection_id,model,context_mode,job_kind,task_id,extra_instructions,schedule_kind,run_at,effective_timezone,group_channel_id,callback_id,target_mode,target_agent_ids,generated_session,destination_mod_id,destination_session_uuid) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)",
        [jobId, ownerModId ? id(ownerModId, 'scheduled_job_owner_mod_id') : null, job.agentId, job.name, job.prompt, job.cron, null, job.sessionId, job.enabled, next, null, stamp, job.modelConnectionId || null, job.model || null, job.contextMode, job.jobKind, job.taskId, job.extraInstructions, job.scheduleKind, job.runAt, zone, job.groupChannelId, job.callbackId, job.targetMode ?? null, job.targetAgentIds ?? [], job.generatedSession ?? false, target?.owner, target?.uuid]);
    };
    if (job.sessionId.startsWith('mod:')) await withPostgresTransaction(this.pool, insert);
    else await insert(this.pool);
    return this.getJob(jobId);
  }
  async registerCallback(ownerModId, input) {
    const owner = id(ownerModId, 'scheduled_job_owner_mod_id');
    const callbackId = id(input.callbackId, 'scheduled_job_callback_id');
    const enabled = input.enabled === undefined ? true : input.enabled;
    jobInput({ ...input, jobKind: 'mod_callback', enabled });
    const jobId = 'mod-callback-' + createHash('sha256').update(JSON.stringify([owner, callbackId])).digest('hex');
    return withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [jobId]);
      const existing = await client.query("SELECT * FROM scheduled_jobs WHERE owner_mod_id=$1 AND callback_id=$2 AND job_kind='mod_callback'", [owner, callbackId]);
      if (existing.rows[0]) return this.resolved(existing.rows[0], client);
      const store = new PostgresScheduledJobStore({ pool: postgresTransactionContext(client), rootDir: this.rootDir, clock: this.clock });
      return store.createJob({ ...input, id: jobId, jobKind: 'mod_callback', enabled }, { ownerModId: owner });
    });
  }
  async updateJob(jobId, input = {}, scope = {}) {
    return mutateJob(this.pool, jobId, scope, async (client, row) => {
      const current = jobRow(row);
      if (!current) return null;
      if ((input.jobKind !== undefined && input.jobKind !== current.jobKind && (input.jobKind === 'mod_callback' || current.jobKind === 'mod_callback')) || (input.callbackId !== undefined && input.callbackId !== current.callbackId)) throw new Error('scheduled_job_callback_identity_immutable');
      const zone = await this.effective(null, client);
      modelOverride(input); // reject half-pairs before merging with a saved override
      const next = jobInput(input, { current, timezone: zone, generatedSession: row.generated_session, restoreGenerated: scope.restoreGenerated });
      if (input.modelConnectionId !== undefined || input.model !== undefined) await this.validateModel(next, client);
      // Retain a changed/missing existing selection so it can still be paused.
      if (next.jobKind === 'task' && (current.jobKind !== 'task' || current.taskId !== next.taskId || current.agentId !== next.agentId)) await this.validateTaskTarget(next, client);
      const pausingSameDestination = input.enabled === false && current.agentId === next.agentId && current.groupChannelId === next.groupChannelId;
      if (!pausingSameDestination) await this.validateGroupTarget(next, client);
      const unchanged = current.sessionId === next.sessionId && current.agentId === next.agentId;
      const prior = unchanged ? current[destination] : null;
      const target = prior && input.enabled === false && Object.keys(input).length === 1 ? prior
        : await this.modSessionTarget({ ...next, ownerModId: current.ownerModId }, client, prior, true);
      const stamp = timestamp(this.clock);
      const changedSchedule = next.scheduleKind !== current.scheduleKind || next.cron !== current.cron || next.runAt !== current.runAt;
      let consumedAt = changedSchedule ? null : current.consumedAt;
      if (next.scheduleKind === 'once' && next.enabled && consumedAt) throw new Error('scheduled_job_once_consumed');
      if (next.scheduleKind === 'once' && next.enabled && (changedSchedule || !current.enabled) && new Date(next.runAt) <= new Date(stamp)) throw new Error('scheduled_job_run_at_past');
      const recompute = changedSchedule || next.enabled !== current.enabled || row.effective_timezone !== zone;
      const nextRun = recompute ? nextOccurrence(next, zone, stamp, consumedAt) : current.nextRunAt;
      await client.query(
        "UPDATE scheduled_jobs SET agent_id=$1,name=$2,prompt=$3,cron_expression=$4,timezone=NULL,session_id=$5,enabled=$6,next_run_at=$7,updated_at=$8,model_connection_id=$9,model=$10,context_mode=$11,job_kind=$12,task_id=$13,extra_instructions=$14,schedule_kind=$15,run_at=$16,effective_timezone=$17,consumed_at=$18,group_channel_id=$19,target_mode=$21,target_agent_ids=$22,generated_session=$23,destination_mod_id=$24,destination_session_uuid=$25 WHERE id=$20",
        [next.agentId,next.name,next.prompt,next.cron,next.sessionId,next.enabled,nextRun,stamp,next.modelConnectionId || null,next.model || null,next.contextMode,next.jobKind,next.taskId,next.extraInstructions,next.scheduleKind,next.runAt,zone,consumedAt,next.groupChannelId,current.id,next.targetMode ?? null,next.targetAgentIds ?? [],next.generatedSession ?? false,target?.owner,target?.uuid]);
      return this.resolved((await client.query(`${JOB_SELECT} WHERE j.id=$1`, [current.id])).rows[0], client);
    });
  }
  async deleteJob(jobId, scope = {}) {
    return mutateJob(this.pool, jobId, scope, async (client, row) => {
      const current = await this.resolved((await client.query(`${JOB_SELECT} WHERE j.id=$1`, [row.id])).rows[0], client);
      await client.query('DELETE FROM scheduled_jobs WHERE id=$1', [row.id]);
      return current;
    });
  }
  async listRuns(
    jobId,
    { limit = 50, ownerModId = undefined, offset = 0 } = {},
  ) {
    if (
      ownerModId !== undefined &&
      !(await this.getOwnedJob(ownerModId, jobId))
    )
      return [];
    const result = await this.pool.query(
      `SELECT * FROM scheduled_job_runs WHERE job_id=$1 ORDER BY scheduled_for DESC,created_at DESC,id DESC${limit === null ? "" : " LIMIT $2 OFFSET $3"}`,
      [
        id(jobId, "scheduled_job_id"),
        ...(limit === null ? [] : [Math.max(1, Math.min(Number(limit) || 50, 201)), Math.max(0, Number(offset) || 0)]),
      ],
    );
    return result.rows.map(runRow);
  }
  async listRunsPage(jobId, { limit = 50, after = null, includeTotal = true } = {}) {
    limit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const args = [id(jobId, 'scheduled_job_id')];
    let keyset = '';
    if (after !== null) {
      if (!Array.isArray(after) || after.length !== 3) throw new Error('cursor_invalid');
      args.push(after[0], after[1], id(after[2], 'scheduled_job_run_id'));
      keyset = ' AND (scheduled_for,created_at,id COLLATE "C")<($2::timestamptz,$3::timestamptz,$4::text COLLATE "C")';
    }
    const result = await this.pool.query(`SELECT totals.total_count,p.* FROM
      (${includeTotal ? 'SELECT count(*) AS total_count FROM scheduled_job_runs WHERE job_id=$1' : 'SELECT NULL AS total_count'}) totals
      LEFT JOIN LATERAL (SELECT *,scheduled_for::text AS cursor_scheduled_for,created_at::text AS cursor_created_at
        FROM scheduled_job_runs WHERE job_id=$1${keyset}
        ORDER BY scheduled_for DESC,created_at DESC,id COLLATE "C" DESC LIMIT $${args.push(limit + 1)}) p ON true`, args);
    const rows = result.rows.filter(row => row.id);
    const hasMore = rows.length > limit;
    const values = rows.slice(0, limit), last = values.at(-1);
    // Preserve PostgreSQL microseconds in the key, even though public dates use JS ISO milliseconds.
    return { runs: values.map(runRow), totalCount: includeTotal ? Number(result.rows[0].total_count) : null, hasMore,
      ...(!includeTotal ? { positions: values.map(row => [row.cursor_scheduled_for, row.cursor_created_at, row.id]) } : {}),
      nextAfter: hasMore ? [last.cursor_scheduled_for, last.cursor_created_at, last.id] : null };
  }
  async getRun(runId) {
    const result = await this.pool.query(
      "SELECT * FROM scheduled_job_runs WHERE id=$1",
      [id(runId, "scheduled_job_run_id")],
    );
    return runRow(result.rows[0]);
  }
  async createManualRun(jobId, { at: when = this.clock(), ownerModId, expectedAgentId, ownerAvailable } = {}) {
    return mutateJob(this.pool, jobId, { ownerModId, expectedAgentId, ownerAvailable }, async (client, row) => {
      const job = jobRow(row);
      const active = await client.query("SELECT * FROM scheduled_job_runs WHERE job_id=$1 AND status='running' LIMIT 1", [job.id]);
      if (active.rows[0]) return { ...runRow(active.rows[0]), overlap: true };
      if (job.scheduleKind === 'once' && job.consumedAt) return { onceConsumed: true };
      let scheduledFor = job.scheduleKind === 'once' ? job.runAt : when;
      // Two deliberately distinct Run-now attempts can share a clock millisecond.
      // Keep the unique occurrence key without changing recurring nextRunAt.
      if (job.scheduleKind !== 'once') {
        while ((await client.query('SELECT 1 FROM scheduled_job_runs WHERE job_id=$1 AND scheduled_for=$2', [job.id,scheduledFor])).rowCount) scheduledFor = new Date(new Date(scheduledFor).getTime() + 1).toISOString();
      }
      const runId = randomUUID();
      await client.query("UPDATE scheduled_jobs SET last_run_at=$1,enabled=CASE WHEN schedule_kind='once' THEN false ELSE enabled END,next_run_at=CASE WHEN schedule_kind='once' THEN NULL ELSE next_run_at END,consumed_at=CASE WHEN schedule_kind='once' THEN $1 ELSE consumed_at END,updated_at=$1 WHERE id=$2", [when,job.id]);
      const result = await client.query(
        "INSERT INTO scheduled_job_runs (id,job_id,scheduled_for,status,agent_id,session_id,created_at,updated_at,task_id,group_channel_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9) RETURNING *",
        [runId, job.id, scheduledFor, "running", job.agentId, job.sessionId, when, job.taskId, job.groupChannelId],
      );
      return Object.defineProperty(runRow(result.rows[0]), 'job', { value: job });
    });
  }

  // Persist the canonical terminal outcome in the existing run row before
  // completing it. A restart can reconcile it without invoking the prompt.
  async stageRunResult(runId, terminal) {
    if (!['completed', 'failed', 'cancelled', 'skipped'].includes(terminal?.status)) throw new Error('scheduled_job_run_status_invalid');
    return this.pool.query(
      "UPDATE scheduled_job_runs SET result_json=$1::jsonb,updated_at=$2 WHERE id=$3 AND status='running' AND NOT (result_json ? 'scheduledTerminal') AND (run_id IS NULL OR run_id=$4)",
      [json({ scheduledTerminal: terminal }), timestamp(this.clock), id(runId, 'scheduled_job_run_id'), terminal.runId || null],
    );
  }
  // Only a completed continuity transition plus the exact runtime-owned
  // terminal receipt and its matching assistant turn can bridge the gap where
  // chat committed but the scheduler died before staging its own result.
  // Never classify from answer text, a run-evidence summary or a different
  // session's latest head. Archived turns remain addressable after compaction.
  async completedChatTerminal(client, row) {
    if (!row.run_id || row.task_id || !row.agent_id) return null;
    const completed = await client.query(`SELECT 1 FROM continuity_log
      WHERE agent_id=$1 AND session_id=$2 AND head->>'runId'=$3
        AND head->>'state'='completed' LIMIT 1`, [row.agent_id, row.session_id, row.run_id]);
    if (!completed.rowCount) return null;
    const runKey = Buffer.from(JSON.stringify(row.run_id), 'utf8').toString('hex');
    const entries = await client.query(`SELECT entry FROM conversation_entries
      WHERE agent_id=$1 AND session_id=$2 AND run_key=$3
      UNION ALL SELECT entry FROM conversation_archive_entries
      WHERE agent_id=$1 AND session_id=$2 AND run_key=$3`, [row.agent_id, row.session_id, runKey]);
    const receipts = entries.rows.map(item => item.entry).filter(item => item?.type === 'receipt' && item.metadata?.receiptRef?.kind === 'runtime-receipt-ref' && item.metadata.receiptRef.version === 1 && item.metadata.receiptRef.runId === row.run_id);
    const assistants = entries.rows.map(item => item.entry).filter(item => item?.type === 'message' && item.role === 'assistant' && item.runId === row.run_id && item.metadata?.chatResultVersion === 2);
    const terminal = receipts[0]?.metadata?.receiptRef;
    if (!terminal || !['completed', 'failed', 'cancelled'].includes(terminal.terminalStatus) || !terminal.decision ||
        receipts.some(item => item.metadata.receiptRef.terminalStatus !== terminal.terminalStatus || item.metadata.receiptRef.decision !== terminal.decision) ||
        !assistants.length || assistants.some(item => item.metadata.terminalStatus !== terminal.terminalStatus || item.metadata.decision !== terminal.decision || typeof item.content !== 'string' || item.content !== assistants[0].content)) return null;
    if (row.group_channel_id != null) {
      // The actor transcript can commit before the shared room reply.
      const sharedFinal = await client.query(`SELECT 1 FROM conversation_entries reply
        JOIN conversation_entries prompt ON prompt.agent_id=reply.agent_id AND prompt.session_id=reply.session_id
          AND prompt.entry_id=(reply.entry #>> '{metadata,replyToEntryId}')
        WHERE reply.agent_id='group-channel' AND reply.session_id=$1 AND reply.run_key=$2
          AND reply.entry->>'runId'=$3 AND reply.entry->>'type'='message' AND reply.entry->>'role'='agent'
          AND reply.entry #>> '{metadata,fromAgentId}'=$4
          AND reply.entry #>> '{metadata,terminalStatus}'=$5
          AND prompt.entry->>'type'='message' AND prompt.entry->>'role'='system' AND prompt.entry->>'runId'=$3
          AND prompt.entry #>> '{metadata,scheduledRunId}'=$6 LIMIT 1`,
      [row.group_channel_id, runKey, row.run_id, row.agent_id, terminal.terminalStatus, row.id]);
      if (!sharedFinal.rowCount) return null;
    }
    const answer = assistants[0].content;
    return { runId: row.run_id, status: terminal.terminalStatus, ok: terminal.terminalStatus === 'completed', decision: terminal.decision,
      traceDir: terminal.traceDir || null, error: terminal.terminalStatus === 'completed' ? null : terminal.decision,
      result: { answerText: answer || null, blockers: [], verification: null, completionEvidence: null } };
  }
  async markMissedRuns({ at: when = this.clock() } = {}) {
    return withPostgresTransaction(this.pool, async client => {
      // A task terminal receipt may have committed just before process loss.
      // Reuse it only for the exact same task/run owner; never infer success
      // from task status, another execution, or dispatch acceptance.
      const { rows } = await client.query("SELECT r.*,t.execution_json AS task_execution FROM scheduled_job_runs r LEFT JOIN task_board_tasks t ON t.id=r.task_id WHERE r.status='running' ORDER BY r.id FOR UPDATE OF r");
      for (const row of rows) {
        const task = row.task_execution;
        const partial = row.result_json?.agents;
        const interrupted = Array.isArray(partial) ? globalSummary(partial.map(entry => entry.status === 'running'
          ? { ...entry, status: 'failed', error: 'scheduler_restart_before_completion' } : entry)) : {};
        const taskTerminal = task && row.run_id && task.runId === row.run_id && task.agentId === row.agent_id && task.sessionId === row.session_id && ['completed','failed','cancelled'].includes(task.status);
        const staged = parseJson(row.result_json).scheduledTerminal;
        const stagedTerminal = staged && (!row.run_id || staged.runId === row.run_id) && ['completed','failed','cancelled','skipped'].includes(staged.status) ? staged : null;
        const terminal = stagedTerminal || (taskTerminal ? { ...task, ...classifyRuntimeOutcome(task) } : await this.completedChatTerminal(client, row));
        const outcome = terminal?.status === 'skipped' ? { status: 'skipped', ok: false } : terminal ? classifyRuntimeOutcome(terminal) : { status: 'missed', ok: false };
        await client.query('UPDATE scheduled_job_runs SET status=$1,ok=$2,completed_at=$3,error=$4,trace_dir=$5,decision=$6,result_json=$7::jsonb,updated_at=$3,run_id=COALESCE(run_id,$9),dispatched_at=COALESCE(dispatched_at,$10) WHERE id=$8', [outcome.status,outcome.ok,when,terminal ? terminal.error || null : 'scheduler_restart_before_completion',terminal ? terminal.traceDir || null : null,terminal ? terminal.decision || null : null,json(terminal ? terminal.result : interrupted),row.id,terminal?.runId || null,terminal?.dispatchedAt || null]);
      }
      return rows.length;
    });
  }
  async markMissedSchedules({
    at: when = this.clock(),
    activeOwnerModIds = [],
    includeCore = true,
  } = {}) {
    const owners = [
      ...new Set(
        (Array.isArray(activeOwnerModIds) ? activeOwnerModIds : []).map(
          (value) => id(value, "scheduled_job_owner_mod_id"),
        ),
      ),
    ];
    if (!includeCore && !owners.length) return 0;
    const ownerClause = owners.length
      ? (includeCore ? 'AND (owner_mod_id IS NULL OR owner_mod_id = ANY($2::text[]))' : 'AND owner_mod_id = ANY($2::text[])')
      : 'AND owner_mod_id IS NULL';
    const result = await withPostgresTransaction(this.pool, async (client) => {
      await this.reconcileInherited(client, when);
      const jobs = await client.query(
        `SELECT * FROM scheduled_jobs WHERE enabled AND next_run_at IS NOT NULL AND next_run_at<$1 ${ownerClause} ORDER BY next_run_at FOR UPDATE`,
        owners.length ? [when, owners] : [when],
      );
      let missed = 0;
      for (const row of jobs.rows) {
        const job = await this.resolved(row, client);
        const timezone = await this.effective(job.timezone, client);
        let scheduled = job.nextRunAt;
        try {
          const cron = job.scheduleKind === 'once' ? null : parseCron(job.cron);
          while (scheduled && new Date(scheduled) < new Date(when)) {
            await client.query(
              "INSERT INTO scheduled_job_runs (id,job_id,scheduled_for,status,agent_id,session_id,completed_at,error,created_at,updated_at,task_id,group_channel_id) VALUES ($1,$2,$3,'missed',$4,$5,$6,'scheduler_restart_missed_schedule',$6,$6,$7,$8) ON CONFLICT DO NOTHING",
              [randomUUID(), job.id, scheduled, job.agentId, job.sessionId, when, job.taskId, job.groupChannelId],
            );
            scheduled = job.scheduleKind === 'once' ? null : nextCronOccurrence(
              cron,
              timezone,
              new Date(scheduled),
            );
            missed += 1;
            // Preserve one durable receipt per occurrence, but relinquish the
            // event loop regularly even with immediately-resolved query adapters.
            if (missed % 128 === 0) await new Promise((resolve) => setImmediate(resolve));
          }
        } catch (error) {
          if (error?.message !== 'scheduled_job_next_run_unresolvable' && error?.message !== 'scheduled_job_cron_invalid') throw error;
          await this.quarantineSchedule(client, row, when, error);
          continue;
        }
        await client.query(
          "UPDATE scheduled_jobs SET next_run_at=$1,enabled=CASE WHEN schedule_kind='once' THEN false ELSE enabled END,consumed_at=CASE WHEN schedule_kind='once' THEN $2 ELSE consumed_at END,updated_at=$2 WHERE id=$3",
          [scheduled, when, job.id],
        );
      }
      return missed;
    });
    return result;
  }
  async quarantineSchedule(client, row, when, error) {
    const reason = String(error?.message || error).slice(0, 1000);
    await client.query('UPDATE scheduled_jobs SET enabled=false,next_run_at=NULL,updated_at=$1 WHERE id=$2', [when, row.id]);
    await client.query("INSERT INTO scheduled_job_runs (id,job_id,scheduled_for,status,agent_id,session_id,completed_at,ok,error,created_at,updated_at,task_id,group_channel_id) VALUES ($1,$2,$3,'failed',$4,$5,$6,false,$7,$6,$6,$8,$9) ON CONFLICT (job_id,scheduled_for) DO UPDATE SET status='failed',ok=false,error=EXCLUDED.error,completed_at=EXCLUDED.completed_at,updated_at=EXCLUDED.updated_at WHERE scheduled_job_runs.status='missed'",
      [randomUUID(),row.id,row.next_run_at || when,row.agent_id,row.session_id,when,`scheduled_job_schedule_invalid:${reason}`,row.task_id,row.group_channel_id]);
  }
  async claimDueJobs({ at: when = this.clock(), activeOwnerModIds = [] } = {}) {
    const owners = [
      ...new Set(
        (Array.isArray(activeOwnerModIds) ? activeOwnerModIds : []).map(
          (value) => id(value, "scheduled_job_owner_mod_id"),
        ),
      ),
    ];
    return withPostgresTransaction(this.pool, async (client) => {
      await this.reconcileInherited(client, when);
      const args = owners.length ? [when, owners] : [when];
      const ownerClause = owners.length
        ? "AND (owner_mod_id IS NULL OR owner_mod_id = ANY($2::text[]))"
        : "AND owner_mod_id IS NULL";
      const due = await client.query(
        `SELECT * FROM scheduled_jobs WHERE enabled AND next_run_at IS NOT NULL AND next_run_at<=$1 ${ownerClause} ORDER BY next_run_at FOR UPDATE SKIP LOCKED`,
        args,
      );
      const claimed = [];
      for (const row of due.rows) {
        const job = await this.resolved(row, client);
        if (!job.nextRunAt || new Date(job.nextRunAt) > new Date(when))
          continue;
        let next;
        try { next = job.scheduleKind === 'once' ? null : nextCronOccurrence(job.cron, job.effectiveTimezone, new Date(when)); }
        catch (error) {
          if (error?.message !== 'scheduled_job_next_run_unresolvable' && error?.message !== 'scheduled_job_cron_invalid') throw error;
          await this.quarantineSchedule(client, row, when, error);
          continue;
        }
        await client.query(
          "UPDATE scheduled_jobs SET next_run_at=$1,last_run_at=$2,enabled=CASE WHEN schedule_kind='once' THEN false ELSE enabled END,consumed_at=CASE WHEN schedule_kind='once' THEN $2 ELSE consumed_at END,updated_at=$2 WHERE id=$3",
          [next, when, job.id],
        );
        const active = await client.query(
          "SELECT id FROM scheduled_job_runs WHERE job_id=$1 AND status='running' LIMIT 1",
          [job.id],
        );
        const runId = randomUUID();
        const status = active.rows[0] ? "skipped" : "running";
        await client.query(
          "INSERT INTO scheduled_job_runs (id,job_id,scheduled_for,status,agent_id,session_id,created_at,updated_at,task_id,completed_at,error,group_channel_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,$11) ON CONFLICT (job_id,scheduled_for) DO NOTHING",
          [
            runId,
            job.id,
            job.nextRunAt,
            status,
            job.agentId,
            job.sessionId,
            when, job.taskId, status === 'skipped' ? when : null, status === 'skipped' ? 'scheduled_job_already_running' : null,
            job.groupChannelId,
          ],
        );
        const run = await client.query(
          "SELECT * FROM scheduled_job_runs WHERE id=$1",
          [runId],
        );
        if (run.rows[0])
          claimed.push({
            job: jobRow(
              (
                await client.query("SELECT * FROM scheduled_jobs WHERE id=$1", [
                  job.id,
                ])
              ).rows[0],
            ),
            run: runRow(run.rows[0]),
            overlap: Boolean(active.rows[0]),
          });
      }
      return claimed;
    });
  }
  async beginGlobalRun(runId, summary) {
    const result = await this.pool.query(`UPDATE scheduled_job_runs SET dispatched_at=$2, updated_at=$2, result_json=$3::jsonb
      WHERE id=$1 AND status='running' AND dispatched_at IS NULL`, [runId, timestamp(this.clock), json(summary)]);
    if (!result.rowCount) throw new Error('scheduled_job_receipt_fenced');
  }
  async recordGlobalTarget(runId, index, entry) {
    await this.pool.query(`UPDATE scheduled_job_runs SET result_json=jsonb_set(
      jsonb_set(result_json, ARRAY['agents',$2::text], $3::jsonb), ARRAY[$5::text],
      to_jsonb(COALESCE((result_json->>$5)::int,0) + 1)),updated_at=$4
      WHERE id=$1 AND status='running' AND result_json->'agents'->$2::int->>'status'='running'`, [runId, index, json(entry), timestamp(this.clock), entry.status]);
  }
  async markDispatched(runId, { chatRunId, at: when = this.clock() } = {}) {
    await this.pool.query("UPDATE scheduled_job_runs SET run_id=$1,dispatched_at=$2,updated_at=$2 WHERE id=$3 AND status='running'", [chatRunId,when,id(runId,'scheduled_job_run_id')]);
  }
  async completeRun(runId, input = {}) {
    return withPostgresTransaction(this.pool, async (client) => {
      const result = await client.query(
        "SELECT * FROM scheduled_job_runs WHERE id=$1 FOR UPDATE",
        [id(runId, "scheduled_job_run_id")],
      );
      const current = runRow(result.rows[0]);
      if (!current || current.status !== "running") return current;
      if (input.runId && current.runId && input.runId !== current.runId) throw new Error('scheduled_job_receipt_fenced');
      // A previously staged outcome is authoritative, including after a lost
      // acknowledgement. Never replace it with the caller's subsequent patch.
      input = current.result.scheduledTerminal || input;
      if (input.status && (!["completed", "failed", "cancelled", "skipped"].includes(text(input.status)))) throw new Error("scheduled_job_run_status_invalid");
      const outcome = input.status === 'skipped' ? { status: 'skipped', ok: false } : classifyRuntimeOutcome(input);
      const status = outcome.status;
      if (
        !RUN_STATUS.has(status) ||
        ["running", "missed"].includes(status)
      )
        throw new Error("scheduled_job_run_status_invalid");
      const stamp = timestamp(this.clock);
      await client.query(
        "UPDATE scheduled_job_runs SET status=$1,run_id=$2,dispatched_at=$3,completed_at=$4,trace_dir=$5,decision=$6,ok=$7,error=$8,result_json=$9::jsonb,updated_at=$4 WHERE id=$10",
        [
          status,
          input.runId || current.runId,
          status === 'skipped' ? current.dispatchedAt : (input.dispatchedAt || current.dispatchedAt || current.createdAt),
          stamp,
          input.traceDir || null,
          input.decision || null,
          outcome.ok,
          input.error || null,
          json(input.result),
          current.id,
        ],
      );
      return runRow(
        (
          await client.query("SELECT * FROM scheduled_job_runs WHERE id=$1", [
            current.id,
          ])
        ).rows[0], client,
      );
    });
  }
  async cancelRun(runId, reason = "cancelled by operator") {
    return this.completeRun(runId, {
      status: "cancelled",
      ok: false,
      error: text(reason).slice(0, 1000) || "cancelled by operator",
    });
  }
}
export default PostgresScheduledJobStore;

export const ScheduledJobStore = PostgresScheduledJobStore;
export const validateScheduledJobModel = async (store, job) =>
  store.validateModel(job);
