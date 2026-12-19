import { normalizeWaitTarget, lockWaitIdentity, matchTaskWaits } from './task-workflow-wait.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { settingsKeyFromEnvironment } from './settings-key.mjs';
import { boundedRedactedValue } from './redaction.mjs';
import { normalizeWebhookConditions, validWebhookSecret, webhookConditionsMatch } from './workflow-webhook.mjs';
import { archiveCursorBoundary, archiveCursor, archiveUtcDay, archiveUtcMonth } from './archive-pagination.mjs';
import { validateTimezone } from './timezone.mjs';
import { createContinuityOwner } from './postgres-continuity-owner.mjs';
import { withPostgresTransaction } from './postgres-foundation.mjs';
import { archiveReadQuery } from './postgres-archive-read.mjs';
import { matchWorkflowFollowThrough } from './postgres-workflow-follow-through-store.mjs';

// Additive migration only: earlier manifest SQL/checksums must remain immutable.
export const POSTGRES_COMPLETION_EVENT_SCHEMA_SQL = `
CREATE TABLE github_workflow_watches (
  id UUID PRIMARY KEY,
  repository TEXT NOT NULL CHECK (char_length(repository) BETWEEN 3 AND 255),
  workflow TEXT NOT NULL CHECK (char_length(workflow) BETWEEN 1 AND 255),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  session_id TEXT NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 255),
  instruction TEXT NOT NULL CHECK (char_length(instruction) BETWEEN 1 AND 20000),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX github_workflow_watches_match_idx ON github_workflow_watches(repository,workflow) WHERE enabled;
CREATE TABLE github_completion_events (
  id UUID PRIMARY KEY,
  watch_id UUID NOT NULL,
  repository TEXT NOT NULL,
  workflow TEXT NOT NULL,
  run_id TEXT NOT NULL,
  run_attempt INTEGER NOT NULL CHECK (run_attempt >= 1),
  head_sha TEXT NOT NULL,
  conclusion TEXT NOT NULL,
  url TEXT NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  session_id TEXT NOT NULL,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','succeeded','failed','interrupted')),
  owner_id TEXT,
  owner_lock_id UUID,
  chat_run_id TEXT NOT NULL,
  result JSONB,
  error TEXT,
  trace_dir TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  CONSTRAINT github_completion_event_identity UNIQUE (repository,run_id,run_attempt,watch_id),
  CONSTRAINT github_completion_event_ownership CHECK ((status = 'running') = (owner_id IS NOT NULL AND owner_lock_id IS NOT NULL))
);
CREATE INDEX github_completion_events_pending_idx ON github_completion_events(created_at,id) WHERE status='pending';
CREATE UNIQUE INDEX github_completion_events_running_lane_idx ON github_completion_events(agent_id,session_id) WHERE status='running';
-- Automated provider-role=user turns must not claim operator presence. Keep
-- the published v48 projection unchanged; amend its trigger in this successor.
CREATE OR REPLACE FUNCTION burrow_project_operator_instant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF burrow_history_key(burrow_json_member(burrow_json_member(NEW.entry,'metadata'),'source')::text) = burrow_history_text('workflow-event') THEN
  NEW.operator_at := NULL; NEW.operator_ts_fallback := NULL;
 ELSE
  SELECT at,fallback INTO NEW.operator_at,NEW.operator_ts_fallback FROM burrow_operator_projection(NEW.entry);
 END IF;
 NEW.operator_projected := true;
 RETURN NEW;
END $$;
`;

function bounded(value, field, max, { pattern } = {}) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || (pattern && !pattern.test(value))) throw new Error(`completion_event_invalid_${field}`);
  return value;
}
const repositoryValue = value => bounded(value, 'repository', 255, { pattern: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/ });
const uuidValue = value => bounded(value, 'id', 36, { pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i });
export const WORKFLOW_CONCLUSIONS = Object.freeze(['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'startup_failure', 'stale']);
function validateConclusions(value) {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length || value.some(v => !WORKFLOW_CONCLUSIONS.includes(v))) throw new Error('completion_event_invalid_conclusions');
  return value;
}
function watchRow(r) { return { id: r.id, repository: r.repository, workflow: r.workflow, agentId: r.agent_id, sessionId: r.session_id, instruction: r.instruction, enabled: r.enabled, conclusions: r.conclusions, createdAt: r.created_at, updatedAt: r.updated_at }; }
function githubEventRow(r) { return { id: r.id, watchId: r.watch_id, taskWaitId: r.task_wait_id ?? null, taskId: r.task_id ?? null, repository: r.repository, workflow: r.workflow, runId: r.run_id, runAttempt: r.run_attempt, headSha: r.head_sha, conclusion: r.conclusion, url: r.url, completedAt: r.completed_at, agentId: r.agent_id, sessionId: r.session_id, instruction: r.instruction, status: r.status, ownerId: r.owner_id, chatRunId: r.chat_run_id, result: r.result, error: r.error, traceDir: r.trace_dir, createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at }; }

function webhookWatchRow(r) {
  return { id: r.id, sourceType: 'webhook', sourceId: r.source_id, name: r.name, conditions: r.conditions,
    cooldownSeconds: r.cooldown_seconds, agentId: r.agent_id, sessionId: r.session_id,
    instruction: r.instruction, enabled: r.enabled, createdAt: r.created_at, updatedAt: r.updated_at };
}
function sourceRow(r) { return { id: r.id, name: r.name, secretConfigured: r.secret_configured }; }
function eventRow(r, { includePayload = false } = {}) {
  const projected = githubEventRow(r);
  if (!r.source_id) return projected;
  const { repository, workflow, runId, runAttempt, headSha, conclusion, url, ...event } = projected;
  return { ...event, sourceType: 'webhook', sourceId: r.source_id, sourceName: r.source_name, name: r.name,
    ...(includePayload ? { payload: r.payload } : {}) };
}

export class PostgresCompletionEventStore {
  constructor({ pool, key } = {}) {
    if (!pool?.query || !pool?.connect) throw new Error('completion_event_postgres_pool_required');
    this.pool = pool;
    this.webhookKey = key;
    this.owners = new Map();
    this.uncertainClaims = new Map();
  }
  async listWatches() {
    const { rows } = await this.pool.query('SELECT * FROM github_workflow_watches ORDER BY created_at,id');
    const webhook = await this.pool.query('SELECT * FROM workflow_webhook_watches ORDER BY created_at,id');
    return [...rows.map(watchRow), ...webhook.rows.map(webhookWatchRow)];
  }
  async saveWatch(body = {}) {
    if (body.sourceType === 'webhook') return this.saveWebhookWatch(body);
    if (body.sourceType !== undefined && body.sourceType !== 'github') throw new Error('completion_event_invalid_sourceType');
    let { id, repository, workflow, agentId, sessionId = 'ci-releases', instruction, enabled = true, conclusions } = body;
    id = id == null ? randomUUID() : uuidValue(id);
    repository = repositoryValue(repository);
    workflow = bounded(workflow, 'workflow', 255);
    agentId = bounded(agentId, 'agentId', 255);
    sessionId = bounded(sessionId, 'sessionId', 255);
    instruction = bounded(instruction, 'instruction', 20000);
    if (typeof enabled !== 'boolean') throw new Error('completion_event_invalid_enabled');
    if (conclusions !== undefined) validateConclusions(conclusions);
    const { rows } = await this.pool.query(`INSERT INTO github_workflow_watches(id,repository,workflow,agent_id,session_id,instruction,enabled,conclusions)
      VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::text[], ARRAY['failure','timed_out','startup_failure','action_required']::text[])) ON CONFLICT (id) DO UPDATE SET repository=EXCLUDED.repository,workflow=EXCLUDED.workflow,
      agent_id=EXCLUDED.agent_id,session_id=EXCLUDED.session_id,instruction=EXCLUDED.instruction,enabled=EXCLUDED.enabled,conclusions=COALESCE($8::text[],github_workflow_watches.conclusions),updated_at=CURRENT_TIMESTAMP RETURNING *`,
    [id, repository, workflow, agentId, sessionId, instruction, enabled, conclusions ?? null]);
    return watchRow(rows[0]);
  }
  async deleteWatch(id) {
    // Historical event snapshots retain watch identity after deletion.
    const { rowCount } = await this.pool.query('DELETE FROM github_workflow_watches WHERE id=$1', [uuidValue(id)]);
    if (rowCount) return true;
    return (await this.pool.query('DELETE FROM workflow_webhook_watches WHERE id=$1', [id])).rowCount > 0;
  }
  credentialDigest(secret) {
    const key = this.webhookKey ?? settingsKeyFromEnvironment();
    return createHmac('sha256', key).update('burrow-workflow-webhook-credential-v1\0').update(secret).digest();
  }
  async listSources() {
    const { rows } = await this.pool.query('SELECT id,name,credential_digest IS NOT NULL AS secret_configured FROM workflow_webhook_sources ORDER BY name,id');
    return rows.map(sourceRow);
  }
  async saveSource({ id, name, secret } = {}) {
    id = id === undefined ? randomUUID() : uuidValue(id);
    name = bounded(name, 'name', 255);
    if (secret !== undefined && !validWebhookSecret(secret)) throw new Error('completion_event_invalid_secret');
    try {
      const { rows } = await this.pool.query(`INSERT INTO workflow_webhook_sources(id,name,credential_digest) VALUES($1,$2,$3)
        ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,credential_digest=COALESCE(EXCLUDED.credential_digest,workflow_webhook_sources.credential_digest)
        RETURNING id,name,credential_digest IS NOT NULL AS secret_configured`, [id, name, secret === undefined ? null : this.credentialDigest(secret)]);
      return sourceRow(rows[0]);
    } catch (error) {
      if (error.code === '23505') throw new Error('completion_event_source_secret_conflict');
      throw error;
    }
  }
  async deleteSource(id) {
    try {
      return (await this.pool.query('DELETE FROM workflow_webhook_sources WHERE id=$1', [uuidValue(id)])).rowCount > 0;
    } catch (error) {
      if (error.code === '23503') throw new Error('completion_event_source_in_use');
      throw error;
    }
  }
  async saveWebhookWatch({ id, sourceId, name, conditions, cooldownSeconds, agentId, sessionId, instruction, enabled = true }) {
    id = id === undefined ? randomUUID() : uuidValue(id);
    sourceId = uuidValue(sourceId);
    name = bounded(name, 'name', 255);
    conditions = normalizeWebhookConditions(conditions);
    if (cooldownSeconds !== undefined && (!Number.isSafeInteger(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 2147483647)) throw new Error('completion_event_invalid_cooldownSeconds');
    agentId = bounded(agentId, 'agentId', 255);
    sessionId = bounded(sessionId, 'sessionId', 255);
    instruction = bounded(instruction, 'instruction', 20000);
    if (typeof enabled !== 'boolean') throw new Error('completion_event_invalid_enabled');
    try {
      const { rows } = await this.pool.query(`INSERT INTO workflow_webhook_watches
        (id,source_id,name,conditions,cooldown_seconds,agent_id,session_id,instruction,enabled)
        VALUES($1,$2,$3,$4::jsonb,COALESCE($5,0),$6,$7,$8,$9)
        ON CONFLICT (id) DO UPDATE SET source_id=EXCLUDED.source_id,name=EXCLUDED.name,conditions=EXCLUDED.conditions,
          cooldown_seconds=COALESCE($5,workflow_webhook_watches.cooldown_seconds),agent_id=EXCLUDED.agent_id,
          last_accepted_at=CASE WHEN EXCLUDED.source_id=workflow_webhook_watches.source_id THEN workflow_webhook_watches.last_accepted_at ELSE NULL END,
          session_id=EXCLUDED.session_id,instruction=EXCLUDED.instruction,enabled=EXCLUDED.enabled,updated_at=CURRENT_TIMESTAMP
        RETURNING *`, [id, sourceId, name, JSON.stringify(conditions), cooldownSeconds ?? null, agentId, sessionId, instruction, enabled]);
      return webhookWatchRow(rows[0]);
    } catch (error) {
      if (error.constraint === 'workflow_webhook_watches_source_id_fkey') throw new Error('completion_event_source_not_found');
      if (error.constraint === 'workflow_webhook_watches_agent_id_fkey') throw new Error('agent_not_found');
      throw error;
    }
  }
  async authenticateWebhook(secret) {
    if (!validWebhookSecret(secret)) throw new Error('completion_event_unauthorized');
    const { rows } = await this.pool.query('SELECT id FROM workflow_webhook_sources WHERE credential_digest=$1', [this.credentialDigest(secret)]);
    if (!rows.length) throw new Error('completion_event_unauthorized');
    return rows[0].id;
  }
  async acceptWebhook({ sourceId, secret, payload, deliveryId }) {
    if (!validWebhookSecret(secret)) throw new Error('completion_event_unauthorized');
    const digest = this.credentialDigest(secret);
    const delivery = deliveryId === undefined ? null : createHash('sha256').update(deliveryId).digest();
    return withPostgresTransaction(this.pool, async client => {
      const source = (await client.query('SELECT id,name FROM workflow_webhook_sources WHERE credential_digest=$1 FOR SHARE', [digest])).rows[0];
      // A rotation or reassignment during the upload must not redirect a delivery.
      if (!source || source.id !== sourceId) throw new Error('completion_event_unauthorized');
      // Lock configured watches to serialize cooldown and delivery decisions.
      const { rows: watches } = await client.query('SELECT * FROM workflow_webhook_watches WHERE enabled AND source_id=$1 ORDER BY id FOR UPDATE', [source.id]);
      const accepted = [];
      let snapshot;
      for (const watch of watches) {
        if (delivery) {
          const prior = (await client.query('SELECT event_id FROM workflow_webhook_deliveries WHERE source_id=$1 AND watch_id=$2 AND delivery_digest=$3', [source.id, watch.id, delivery])).rows[0];
          if (prior) {
            if (prior.event_id) accepted.push({ id: prior.event_id, accepted: false });
            continue;
          }
        }
        if (!webhookConditionsMatch(payload, watch.conditions)) continue;
        const admitted = await client.query(`UPDATE workflow_webhook_watches SET last_accepted_at=clock_timestamp()
          WHERE id=$1 AND (last_accepted_at IS NULL OR last_accepted_at + make_interval(secs => cooldown_seconds) <= clock_timestamp())`, [watch.id]);
        const id = admitted.rowCount ? randomUUID() : null;
        if (id) {
          snapshot ??= JSON.stringify(boundedRedactedValue(payload, { protectedValues: [secret], redactKeys: true }));
          await client.query(`INSERT INTO github_completion_events
            (id,watch_id,source_id,source_name,name,payload,completed_at,agent_id,session_id,instruction,chat_run_id)
            VALUES($1,$2,$3,$4,$5,$6::jsonb,clock_timestamp(),$7,$8,$9,$10)`,
          [id, watch.id, source.id, source.name, watch.name, snapshot, watch.agent_id, watch.session_id, watch.instruction, `event-${id}`]);
          accepted.push({ id, accepted: true });
        }
        if (delivery) await client.query('INSERT INTO workflow_webhook_deliveries(source_id,watch_id,delivery_digest,event_id) VALUES($1,$2,$3,$4)', [source.id, watch.id, delivery, id]);
      }
      return accepted;
    });
  }
  async accept({ repository, workflow, runId, runAttempt, headSha, conclusion, url, completedAt } = {}) {
    const normalized = normalizeWaitTarget({ repository, workflow, runId: String(runId ?? ''), runAttempt, headSha });
    runId = String(runId);
    conclusion = bounded(conclusion, 'conclusion', 128);
    url = bounded(url, 'url', 2048, { pattern: /^https:\/\// });
    if (typeof completedAt !== 'string' || !Number.isFinite(Date.parse(completedAt))) throw new Error('completion_event_invalid_completedAt');
    const completed = new Date(completedAt).toISOString();
    const acceptedEvents = await withPostgresTransaction(this.pool, async client => {
      await lockWaitIdentity(client, normalized.repository, normalized.runId, runAttempt);
      const completion = { ...normalized, conclusion, url, completedAt: completed };
      // Upgrade boundary: immutable watch snapshots may predate the inbox.
      // Check their actual run identity before recording a first inbox snapshot.
      const legacy = await client.query('SELECT workflow,head_sha,conclusion,url,completed_at FROM github_completion_events WHERE lower(repository)=$1 AND run_id=$2 AND run_attempt=$3',[normalized.repository,normalized.runId,runAttempt]);
      for (const prior of legacy.rows) {
        if (prior.workflow !== workflow || prior.head_sha.toLowerCase() !== normalized.headSha || prior.conclusion !== conclusion || prior.url !== url || new Date(prior.completed_at).getTime() !== new Date(completed).getTime()) throw new Error('completion_event_conflict');
      }
      await client.query(`INSERT INTO github_completion_inbox(repository,run_id,run_attempt,completion) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING`,[normalized.repository,normalized.runId,runAttempt,JSON.stringify(completion)]);
      const priorCompletion = (await client.query('SELECT completion FROM github_completion_inbox WHERE repository=$1 AND run_id=$2 AND run_attempt=$3',[normalized.repository,normalized.runId,runAttempt])).rows[0]?.completion;
      if (!isDeepStrictEqual(priorCompletion,completion)) throw new Error('completion_event_conflict');
      const matchedIds = await matchTaskWaits(client,completion);
      await matchWorkflowFollowThrough(client, completion);
      const { rows: watches } = await client.query(`SELECT * FROM github_workflow_watches w WHERE enabled AND workflow=$2 AND
        (repository=$1 OR EXISTS (SELECT 1 FROM github_completion_events e WHERE e.watch_id=w.id AND lower(e.repository)=$3 AND e.run_id=$4 AND e.run_attempt=$5)) ORDER BY id`, [repository, workflow, normalized.repository, runId, runAttempt]);
      const accepted = [];
      for (const watch of watches) {
        if (!watch.conclusions.includes(conclusion)) continue;
        const id = randomUUID();
        const { rows } = await client.query(`INSERT INTO github_completion_events(id,watch_id,repository,workflow,run_id,run_attempt,head_sha,conclusion,url,completed_at,agent_id,session_id,instruction,chat_run_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,$12,$13,$14)
          ON CONFLICT (repository,run_id,run_attempt,watch_id) DO NOTHING RETURNING *`,
        [id, watch.id, watch.repository, workflow, runId, runAttempt, headSha, conclusion, url, completed, watch.agent_id, watch.session_id, watch.instruction, `event-${id}`]);
        if (rows.length) { accepted.push({ ...eventRow(rows[0]), accepted: true }); continue; }
        const { rows: existing } = await client.query('SELECT * FROM github_completion_events WHERE repository=$1 AND run_id=$2 AND run_attempt=$3 AND watch_id=$4', [watch.repository, runId, runAttempt, watch.id]);
        const prior = existing[0];
        if (!prior || prior.workflow !== workflow || prior.head_sha !== headSha || prior.conclusion !== conclusion || prior.url !== url || new Date(prior.completed_at).getTime() !== new Date(completed).getTime()) throw new Error('completion_event_conflict');
        accepted.push({ ...eventRow(prior), accepted: false });
      }
      const waits = await client.query('SELECT * FROM github_completion_events WHERE task_wait_id IS NOT NULL AND repository=$1 AND run_id=$2 AND run_attempt=$3',[normalized.repository,normalized.runId,runAttempt]);
      return [...accepted,...waits.rows.map(row => ({ ...eventRow(row), accepted: matchedIds.includes(row.task_wait_id) }))];
    });
    // Wake subscribers only after the inbox and matched state commit.
    this.workflowFollowThroughWake?.();
    return acceptedEvents;
  }
  async list({ limit = 50, agentId } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('completion_event_invalid_limit');
    if (agentId !== undefined) agentId = bounded(agentId, 'agentId', 255);
    const { rows } = await this.pool.query(`SELECT * FROM github_completion_events WHERE repository IS NOT NULL AND ($1::text IS NULL OR agent_id=$1) ORDER BY created_at DESC,id DESC LIMIT $2`, [agentId ?? null, limit]);
    return rows.map(eventRow);
  }
  // Archive reads retained snapshots, not the bounded Settings latest-N list.
  async listArchive({ agentId = null, date = null, timezone = 'UTC', query = '', limit = 100, cursor = null, signal, deadline } = {}) {
    timezone = validateTimezone(timezone || 'UTC', 'archive_timezone_invalid');
    if (date) archiveUtcDay(date);
    query = String(query || '').trim().toLowerCase();
    const size = Number(limit);
    if (!Number.isSafeInteger(size) || size < 1 || size > 500) throw new Error('archive_limit_invalid');
    const scope = JSON.stringify(['workflow-events', agentId || null, date || null, timezone, query]);
    const boundary = archiveCursorBoundary(cursor, { scope });
    if (boundary && (boundary.t.startsWith('0000-') || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/.test(boundary.t) || !Number.isFinite(Date.parse(boundary.t)) || new Date(boundary.t).toISOString().slice(0,19) !== boundary.t.slice(0,19) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(boundary.i))) throw new Error('archive_cursor_invalid');
    const read = signal || deadline !== undefined ? (sql, values) => archiveReadQuery(this.pool, sql, values, { signal, deadline }) : (sql, values) => this.pool.query(sql, values);
    const { rows } = await read(`SELECT id,watch_id,task_wait_id,task_id,repository,workflow,run_id,run_attempt,head_sha,conclusion,url,completed_at,
      agent_id,session_id,instruction,status,chat_run_id,result,error,created_at,started_at,finished_at,source_id,source_name,name,
      to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS archive_cursor_timestamp
      FROM github_completion_events
      WHERE ($1::text IS NULL OR agent_id=$1)
      AND ($2::text IS NULL OR to_char(created_at AT TIME ZONE $3,'YYYY-MM-DD')=$2)
      AND ($4::text='' OR strpos(lower(concat_ws(' ',repository,workflow,run_id,head_sha,conclusion,source_name,name,agent_id,session_id,instruction,status,chat_run_id,error,result::text)), $4)>0)
      AND ($5::timestamptz IS NULL OR (created_at,id)<($5::timestamptz,$6::uuid))
      ORDER BY created_at DESC,id DESC LIMIT $7`,
    [agentId || null, date || null, timezone, query, boundary?.t ?? null, boundary?.i ?? null, size + 1]);
    const events = rows.slice(0, size).map(eventRow);
    const hasMore = rows.length > size;
    const last = events.at(-1);
    return { events, hasMore, nextCursor: hasMore && last ? archiveCursor({ scope, timestamp: rows[size - 1].archive_cursor_timestamp, identity: last.id }) : null };
  }
  // Exact scoped retained delivery read: never fall back to a latest-N page.
  async getArchive({ agentId, eventId, signal, deadline } = {}) {
    if (typeof agentId !== 'string' || !agentId.trim() || agentId !== agentId.trim() || agentId.length > 255
      || typeof eventId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventId)) throw new Error('archive_workflow_event_target_invalid');
    const { rows } = await archiveReadQuery(this.pool, `SELECT id,watch_id,task_wait_id,task_id,repository,workflow,run_id,run_attempt,head_sha,conclusion,url,completed_at,
      agent_id,session_id,instruction,status,chat_run_id,result,error,created_at,started_at,finished_at,source_id,source_name,name,payload
      FROM github_completion_events WHERE agent_id=$1 AND id=$2::uuid`, [agentId, eventId], { signal, deadline });
    return rows[0] ? eventRow(rows[0], { includePayload: true }) : null;
  }
  async listArchiveCalendarDates({ agentId = null, month, timezone = 'UTC', signal, deadline } = {}) {
    timezone = validateTimezone(timezone || 'UTC', 'archive_timezone_invalid');
    month = archiveUtcMonth(month);
    const read = signal || deadline !== undefined ? (sql, values) => archiveReadQuery(this.pool, sql, values, { signal, deadline }) : (sql, values) => this.pool.query(sql, values);
    const { rows } = await read(`SELECT DISTINCT to_char(created_at AT TIME ZONE $3,'YYYY-MM-DD') AS day
      FROM github_completion_events WHERE ($1::text IS NULL OR agent_id=$1)
      AND to_char(created_at AT TIME ZONE $3,'YYYY-MM')=$2 ORDER BY day`, [agentId || null, month, timezone]);
    return rows.map(row => row.day);
  }
  async owner(ownerId) {
    bounded(ownerId, 'ownerId', 255);
    let owner = this.owners.get(ownerId);
    if (!owner) { owner = createContinuityOwner(this.pool); this.owners.set(ownerId, owner); }
    try { await owner.ready(); }
    catch (error) {
      if (this.owners.get(ownerId) === owner) this.owners.delete(ownerId);
      await owner.close().catch(() => {});
      throw error;
    }
    return owner;
  }
  async claim({ ownerId } = {}) {
    const uncertain = this.uncertainClaims.get(ownerId);
    if (uncertain) {
      // COMMIT may have succeeded without its acknowledgment. No caller received
      // this claim, so recovering this exact row is admission, not reexecution.
      const row = (await this.pool.query('SELECT * FROM github_completion_events WHERE id=$1', [uncertain.id])).rows[0];
      this.uncertainClaims.delete(ownerId);
      if (row?.status === 'running' && row.owner_id === ownerId && row.owner_lock_id === uncertain.ownerLockId) return { ...eventRow(row, { includePayload: true }), ownerLockId: row.owner_lock_id };
    }
    const owner = await this.owner(ownerId);
    let candidate = null;
    try { return await withPostgresTransaction(this.pool, async client => {
      // Lock the agent identity as a lane-claim mutex. Concurrent claimers skip it,
      // and the running-lane unique index is a second database-level guarantee.
      const { rows } = await client.query(`SELECT e.* FROM github_completion_events e
        JOIN agents a ON a.id=e.agent_id WHERE e.status='pending'
        AND (e.task_wait_id IS NULL OR NOT EXISTS (SELECT 1 FROM task_board_tasks t WHERE t.id=e.task_id AND t.execution_json->>'status' IN ('running','queued')))
        AND NOT EXISTS (SELECT 1 FROM github_completion_events r WHERE r.agent_id=e.agent_id AND r.session_id=e.session_id AND r.status='running')
        ORDER BY e.created_at,e.id LIMIT 1 FOR UPDATE OF a,e SKIP LOCKED`);
      if (!rows.length) return null;
      candidate = { ...eventRow(rows[0]), ownerLockId: owner.id };
      const { rows: claimed } = await client.query(`UPDATE github_completion_events SET status='running',owner_id=$2,owner_lock_id=$3,started_at=CURRENT_TIMESTAMP WHERE id=$1 AND status='pending' RETURNING *`, [rows[0].id, ownerId, owner.id]);
      candidate = { ...eventRow(claimed[0], { includePayload: true }), ownerLockId: claimed[0].owner_lock_id };
      return candidate;
    }); } catch (error) {
      if (candidate) this.uncertainClaims.set(ownerId, candidate);
      throw error;
    }
  }
  async complete(id, { ownerId, ownerLockId = this.owners.get(ownerId)?.id, status = 'succeeded', result = null, error = null, traceDir = null } = {}) {
    uuidValue(id);
    if (!['succeeded', 'failed', 'interrupted'].includes(status)) throw new Error('completion_event_invalid_status');
    bounded(ownerId, 'ownerId', 255);
    if (!ownerLockId) throw new Error('completion_event_owner_fenced');
    uuidValue(ownerLockId);
    const { rows } = await this.pool.query(`UPDATE github_completion_events SET status=$3,result=$4::jsonb,error=$5,trace_dir=$6,finished_at=CURRENT_TIMESTAMP,owner_id=NULL,owner_lock_id=NULL
      WHERE id=$1 AND status='running' AND owner_id=$2 AND owner_lock_id=$7 RETURNING *`, [id, ownerId, status, result === undefined ? null : JSON.stringify(result), error, traceDir, ownerLockId]);
    if (!rows.length) {
      // An ambiguous connection loss may occur after PostgreSQL commits. Retrying
      // the identical receipt is safe; a different terminal outcome is fenced.
      const prior = (await this.pool.query('SELECT * FROM github_completion_events WHERE id=$1', [id])).rows[0];
      if (!prior || prior.status !== status || !isDeepStrictEqual(prior.result, result) || prior.error !== error || prior.trace_dir !== traceDir) throw new Error('completion_event_owner_fenced');
      return eventRow(prior);
    }
    return eventRow(rows[0]);
  }
  // Only proven-dead PostgreSQL session-lock owners may be interrupted; never
  // requeue uncertain work. Pending work remains untouched for another claim.
  async reconcileInterrupted({ ownerId } = {}) {
    if (ownerId !== undefined) bounded(ownerId, 'ownerId', 255);
    const probe = createContinuityOwner(this.pool);
    try { return await withPostgresTransaction(this.pool, async client => {
      const { rows } = await client.query("SELECT id,owner_lock_id,task_wait_id FROM github_completion_events WHERE status='running' AND ($1::text IS NULL OR owner_id=$1)", [ownerId ?? null]);
      const interrupted = [];
      for (const row of rows) {
        if (!row.owner_lock_id || await probe.alive(row.owner_lock_id)) continue;
        let w = null;
        if (row.task_wait_id) w = (await client.query('SELECT status FROM task_workflow_waits WHERE id=$1 FOR UPDATE',[row.task_wait_id])).rows[0];
        const liveRow = (await client.query('SELECT status,owner_lock_id FROM github_completion_events WHERE id=$1 FOR UPDATE',[row.id])).rows[0];
        if (liveRow?.status !== 'running' || liveRow.owner_lock_id !== row.owner_lock_id) continue;
        if (row.task_wait_id) {
          // A matched/skipped wait proves canonical admission never committed.
          if (w && ['matched','skipped'].includes(w.status)) {
            await client.query("UPDATE github_completion_events SET status='pending',owner_id=NULL,owner_lock_id=NULL,started_at=NULL WHERE id=$1",[row.id]);
            continue;
          }
        }
        const { rows: updated } = await client.query(`UPDATE github_completion_events SET status='interrupted',result=COALESCE(result,(SELECT outcome FROM task_workflow_waits WHERE id=task_wait_id)),error='completion_event_owner_lost',owner_id=NULL,owner_lock_id=NULL,finished_at=CURRENT_TIMESTAMP WHERE id=$1 AND status='running' RETURNING *`, [row.id]);
        interrupted.push(eventRow(updated[0]));
      }
      return interrupted;
    }); } finally { await probe.close(); }
  }
  // Retry only a task-wait dispatch that provably has no canonical admission.
  async defer(id, { ownerId, ownerLockId = this.owners.get(ownerId)?.id } = {}) {
    uuidValue(id);
    return withPostgresTransaction(this.pool, async client => {
      const e = (await client.query('SELECT task_wait_id FROM github_completion_events WHERE id=$1',[id])).rows[0];
      if (!e?.task_wait_id) throw new Error('completion_event_not_task_wait');
      const w = (await client.query('SELECT status FROM task_workflow_waits WHERE id=$1 FOR UPDATE',[e.task_wait_id])).rows[0];
      if (!w || !['matched','skipped'].includes(w.status)) throw new Error('completion_event_canonical_admission_exists');
      const { rows } = await client.query(`UPDATE github_completion_events SET status='pending',owner_id=NULL,owner_lock_id=NULL,started_at=NULL WHERE id=$1 AND status='running' AND owner_id=$2 AND owner_lock_id=$3 RETURNING *`,[id,ownerId,ownerLockId]);
      if (!rows.length) throw new Error('completion_event_owner_fenced');
      return eventRow(rows[0]);
    });
  }
  async interruptOwner(ownerId) {
    bounded(ownerId, 'ownerId', 255);
    const pending = (await this.pool.query("SELECT id FROM github_completion_events WHERE status='running' AND owner_id=$1 AND task_wait_id IS NOT NULL",[ownerId])).rows;
    for (const row of pending) {
      try { await this.defer(row.id,{ownerId}); }
      catch (error) { if (error.message !== 'completion_event_canonical_admission_exists' && error.message !== 'completion_event_owner_fenced') throw error; }
    }
    const { rows } = await this.pool.query(`UPDATE github_completion_events SET status='interrupted',error='completion_event_owner_shutdown',owner_id=NULL,owner_lock_id=NULL,finished_at=CURRENT_TIMESTAMP WHERE status='running' AND owner_id=$1 AND owner_lock_id=$2 RETURNING *`, [ownerId, this.owners.get(ownerId)?.id ?? null]);
    const owner = this.owners.get(ownerId);
    if (owner) { this.owners.delete(ownerId); await owner.close(); }
    return rows.map(eventRow);
  }
  async close() { await Promise.all([...this.owners.values()].map(owner => owner.close())); this.owners.clear(); }
}
