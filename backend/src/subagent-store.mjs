import { NATIVE_HARNESSES } from './minion-harnesses.mjs';
import { subagentDatabase } from './postgres-subagent-store.mjs';
import { minionOmissions } from './minion-omissions.mjs';
import { randomUUID } from 'node:crypto';
import { archiveReadCheckpoint } from './archive-read-scope.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createSubagentContract, subagentTransition, isFinalSubagentStatus } from './subagent-contracts.mjs';
import { redactValue } from './redaction.mjs';
import { observeCompatibilityRead } from './compatibility-observability.mjs';

function safeId(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 160);
}

function nowIso() {
  return new Date().toISOString();
}

const writeLocks = new Map();

async function withRecordLock(dataRoot, key, fn) {
  const db = subagentDatabase(dataRoot);
  if (db) return db.lock(safeId(key), fn);
  const normalizedKey = String(key || 'global');
  const previous = writeLocks.get(normalizedKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const queued = previous.catch(() => {}).then(() => current);
  writeLocks.set(normalizedKey, queued);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(normalizedKey) === queued) writeLocks.delete(normalizedKey);
  }
}

async function atomicWriteJson(filePath, value, staging = null) {
  // A rename out of the root advances its directory revision in the same
  // filesystem operation as publication. Progress is not a Proof input.
  const tmp = staging ? path.join(staging, `.${randomUUID()}.tmp`) : `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, filePath);
}

function subagentRoot(dataRoot) {
  if (!dataRoot) throw new Error('dataRoot is required');
  return path.join(dataRoot, 'subagents');
}

function subagentDir(dataRoot, id) {
  const normalized = safeId(id);
  if (!normalized) throw new Error('id is required');
  return path.join(subagentRoot(dataRoot), normalized);
}

function subagentFile(dataRoot, id) {
  return path.join(subagentDir(dataRoot, id), 'subagent.json');
}

function subagentProgressFile(dataRoot, id) {
  return path.join(subagentDir(dataRoot, id), 'tool-progress.json');
}

function historicalDelegatedFile(dataRoot, id) {
  return path.join(dataRoot, 'delegated-runs', safeId(id), 'delegated-work.json');
}

async function readJson(filePath, options = {}) {
  archiveReadCheckpoint(options);
  try {
    const source = await fs.readFile(filePath, { encoding: 'utf8', signal: options.signal });
    archiveReadCheckpoint(options);
    return JSON.parse(source);
  } catch (error) {
    archiveReadCheckpoint(options);
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeSubagentFile({ dataRoot, record }) {
  const redacted = redactValue(record);
  const db = subagentDatabase(dataRoot);
  if (db) {
    await db.put(safeId(record.id),'state',redacted);
    return redacted;
  }
  await fs.mkdir(subagentDir(dataRoot, record.id), { recursive: true });
  await atomicWriteJson(subagentFile(dataRoot, record.id), redacted, subagentRoot(dataRoot));
  return redacted;
}

export async function createSubagentRecord({ dataRoot, clock = nowIso, ...input } = {}) {
  if (!dataRoot) throw new Error('dataRoot is required');
  const ts = clock();
  const record = createSubagentContract({
    ...input,
    status: input.status || 'queued',
    createdAt: input.createdAt || ts,
    updatedAt: input.updatedAt || ts,
  });
  return writeSubagentFile({ dataRoot, record });
}

export async function readSubagentRecord({ dataRoot, id, legacyDataRoot = null, compatibilityObserver = null, sessionId = null, runId = null, signal, deadline, includeProgress = false } = {}) {
  if (!dataRoot) throw new Error('dataRoot is required');
  if (!id) throw new Error('id is required');
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const db = subagentDatabase(dataRoot);
  const current = db ? await db.record(safeId(id),null,signal || deadline !== undefined ? options : undefined) : await readJson(subagentFile(dataRoot, id), options);
  archiveReadCheckpoint(options);
  if (current && includeProgress) {
    const progress = db ? await db.get(safeId(id),'progress',null,signal || deadline !== undefined ? options : undefined) : await readJson(subagentProgressFile(dataRoot, id), options);
    archiveReadCheckpoint(options);
    return Array.isArray(progress) ? { ...current, progress } : current;
  }
  if (current || !legacyDataRoot) return current;
  const legacyPath = historicalDelegatedFile(legacyDataRoot, id);
  const legacy = subagentDatabase(legacyDataRoot) ? await readSubagentRecord({dataRoot:legacyDataRoot,id,includeProgress,...options}) : await readJson(legacyPath, options);
  if (legacy) observeCompatibilityRead(compatibilityObserver, { operation: 'read-historical-delegated-run', legacyPath, replacementPath: subagentFile(dataRoot, id), sessionId, runId });
  return legacy;
}

// Exact structural lookup only. The caller supplies the deterministic key;
// this store never attempts to interpret whether two task descriptions match.
export async function findSubagentBySpawnRequestKey({ dataRoot, key, legacyDataRoot = null } = {}) {
  const normalizedKey = String(key || '').trim();
  if (!normalizedKey) return null;
  const records = await listSubagentRecords({ dataRoot, legacyDataRoot, includeFinal: true, limit: Number.MAX_SAFE_INTEGER });
  return records.find((record) => record.spawnRequest?.key === normalizedKey) || null;
}

export async function listSubagentRecords({ dataRoot, legacyDataRoot = null, compatibilityObserver = null, sessionId = null, runId = null, includeFinal = true, includeProgress = false, limit = 100, signal, deadline } = {}) {
  if (!dataRoot) throw new Error('dataRoot is required');
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const db = subagentDatabase(dataRoot);
  const records = [];
  if (db) {
    for (const {record,progress} of await db.list(includeProgress,signal || deadline !== undefined ? options : undefined)) {
      archiveReadCheckpoint(options);
      const final = isFinalSubagentStatus(record.status);
      if (!includeFinal && final) continue;
      if (!final && Array.isArray(progress)) record.progress = progress;
      records.push(record);
    }
  } else {
    let entries = [];
    try {
      entries = await fs.readdir(subagentRoot(dataRoot), { withFileTypes: true });
    } catch (error) {
      archiveReadCheckpoint(options);
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    archiveReadCheckpoint(options);
    for (const entry of entries.filter((item) => item.isDirectory())) {
      archiveReadCheckpoint(options);
      const record = await readSubagentRecord({ dataRoot, legacyDataRoot, compatibilityObserver, sessionId, runId, id: entry.name, ...options });
      if (!record) continue;
      if (!includeFinal && isFinalSubagentStatus(record.status)) continue;
      if (includeProgress && !isFinalSubagentStatus(record.status)) {
        const progress = await readJson(subagentProgressFile(dataRoot, record.id), options);
        if (Array.isArray(progress)) record.progress = progress;
      }
      records.push(record);
    }
  }
  if (legacyDataRoot) {
    const legacyRecords = await listSubagentRecords({ dataRoot: legacyDataRoot, includeFinal, limit, sessionId, runId, ...options });
    const seen = new Set(records.map((record) => record.id));
    for (const record of legacyRecords) {
      if (seen.has(record.id)) continue;
      observeCompatibilityRead(compatibilityObserver, { operation: 'list-subagents', legacyPath: subagentFile(legacyDataRoot, record.id), replacementPath: subagentFile(dataRoot, record.id), sessionId, runId });
      records.push(record);
    }
  }
  archiveReadCheckpoint(options);
  return records
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, limit);
}

export async function updateSubagentStatus({ dataRoot, id, status, phase = null, trace = null, model = null, result = null, activity = null, provenance = null, clock = nowIso } = {}) {
  if (!dataRoot) throw new Error('dataRoot is required');
  if (!id) throw new Error('id is required');
  if (!status) throw new Error('status is required');
  return withRecordLock(dataRoot, id, async () => {
    const current = await readSubagentRecord({ dataRoot, id });
    if (!current) throw new Error(`delegated work not found: ${safeId(id)}`);
    const transition = subagentTransition({ current: current.status, next: status });
    if (!transition.ok) {
      return { ok: false, record: current, transition };
    }
    const updated = createSubagentContract({
      ...current,
      status,
      phase: phase || current.phase || null,
      trace: trace ? { ...current.trace, ...trace } : current.trace,
      model: model === null ? current.model : model,
      result: result === null ? current.result : result,
      activity: activity === null ? current.activity : activity,
      provenance: provenance ? [...(current.provenance || []), ...(Array.isArray(provenance) ? provenance : [provenance])] : current.provenance,
      updatedAt: clock(),
    });
    return { ok: true, record: await writeSubagentFile({ dataRoot, record: updated }), transition };
  });
}

// Keep one current row per observed tool per run. The stage/status is a
// separate projection, so a later model wait cannot erase completed calls.
export async function appendSubagentToolProgress({ dataRoot, id, event } = {}) {
  const { type, data = {}, ts } = event || {};
  const { activityId, tool, label, ok, status, modToolName } = data;
  if (!['tool.started', 'tool.completed'].includes(type) || !activityId || !tool) return;
  // The child worker can be a separate OS process. Never rewrite the status
  // file from an activity observer: it could resurrect a parent cancellation.
  const file = subagentProgressFile(dataRoot, id);
  return withRecordLock(dataRoot, id, async () => {
    const record = await readSubagentRecord({ dataRoot, id });
    if (!record || isFinalSubagentStatus(record.status)) return;
    const db = subagentDatabase(dataRoot);
    const existing = db ? await db.get(safeId(id),'progress') : await readJson(file);
    const progress = Array.isArray(existing) ? existing : [];
    const previous = progress.findIndex(item => item.data.activityId === activityId);
    if (previous >= 0 && (type === 'tool.started' || progress[previous].type === 'tool.completed')) return;
    const row = { type, ts: ts || nowIso(), runId: record.trace?.runId || id, sessionId: record.trace?.childSessionId, data: {
      ...progress[previous]?.data, activityId, tool,
      ...(typeof label === 'string' ? { label } : {}),
      ...(typeof modToolName === 'string' ? { modToolName } : {}),
      ...(typeof ok === 'boolean' ? { ok } : {}),
      ...(typeof status === 'string' ? { status } : {}),
    } };
    if (previous < 0) progress.push(row);
    else progress[previous] = row;
    if (db) return db.put(safeId(id),'progress',redactValue(progress));
    await atomicWriteJson(file, redactValue(progress));
  });
}

export async function updateSubagentRecord({ dataRoot, id, patch = {}, clock = nowIso } = {}) {
  if (!dataRoot) throw new Error('dataRoot is required');
  if (!id) throw new Error('id is required');
  const currentForStatus = await readSubagentRecord({ dataRoot, id });
  if (!currentForStatus) throw new Error(`delegated work not found: ${safeId(id)}`);
  if (patch.status && patch.status !== currentForStatus.status) {
    return updateSubagentStatus({
      dataRoot,
      id,
      status: patch.status,
      phase: patch.phase || null,
      trace: patch.trace || null,
      model: Object.hasOwn(patch, 'model') ? patch.model : null,
      result: Object.hasOwn(patch, 'result') ? patch.result : null,
      activity: Object.hasOwn(patch, 'activity') ? patch.activity : null,
      provenance: patch.provenance || null,
      clock,
    });
  }
  return withRecordLock(dataRoot, id, async () => {
    const current = await readSubagentRecord({ dataRoot, id });
    if (!current) throw new Error(`delegated work not found: ${safeId(id)}`);
    const updated = createSubagentContract({
      ...current,
      ...patch,
      id: current.id,
      owner: patch.owner ? { ...current.owner, ...patch.owner } : current.owner,
      scope: patch.scope ? { ...current.scope, ...patch.scope } : current.scope,
      permissions: patch.permissions ? { ...current.permissions, ...patch.permissions } : current.permissions,
      trace: patch.trace ? { ...current.trace, ...patch.trace } : current.trace,
      provenance: patch.provenance ? [...(current.provenance || []), ...(Array.isArray(patch.provenance) ? patch.provenance : [patch.provenance])] : current.provenance,
      updatedAt: clock(),
    });
    return { ok: true, record: await writeSubagentFile({ dataRoot, record: updated }), transition: { ok: true, blockers: [] } };
  });
}

export async function cancelSubagentRecord({ dataRoot, id, reason, clock = nowIso } = {}) {
  if (!reason || !String(reason).trim()) throw new Error('cancel reason is required');
  return updateSubagentStatus({
    dataRoot,
    id,
    status: 'cancelled',
    result: {
      ok: false,
      summary: `Cancelled: ${String(reason).trim()}`,
      blockers: ['subagent_cancelled'],
      warnings: [],
      evidence: [],
      artifacts: [],
      changedFiles: [],
      memoryWrites: [],
    },
    provenance: { source: 'parent-runtime', reason: 'cancelled', detail: String(reason).trim() },
    clock,
  });
}

export function mergeSubagentResult(record = {}) {
  if (!record?.id) throw new Error('delegated work record is required');
  if (!isFinalSubagentStatus(record.status)) {
    return { ok: false, id: record.id, status: record.status, blockers: ['subagent_not_final'] };
  }
  const result = record.result || {};
  return {
    ok: Boolean(result.ok),
    id: record.id,
    status: record.status,
    purpose: record.purpose || '',
    summary: result.summary || '',
    blockers: Array.isArray(result.blockers) ? result.blockers : [],
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    evidence: Array.isArray(result.evidence) ? result.evidence : [],
    evidenceTraceDir: result.evidenceTraceDir || record.trace?.traceDir || null,
    evidenceDelivery: result.evidenceDelivery || null,
    ...minionOmissions(result),
    omittedToolResults: result.omittedToolResults ?? null,
    artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
    changedFiles: Array.isArray(result.changedFiles) ? result.changedFiles : [],
    memoryWrites: Array.isArray(result.memoryWrites) ? result.memoryWrites : [],
    trace: record.trace || {},
    provenance: record.provenance || [],
    sideEffectsApplied: result.sideEffectsApplied === true ? true : (result.sideEffectsApplied === false ? false : null),
  };
}

export function subagentVisibilitySummary(record = {}) {
  return {
    id: record.id || null,
    harness: NATIVE_HARNESSES.includes(record.harness) ? record.harness : 'burrow',
    depth: record.minionDepth?.depth ?? 1,
    maxDepth: record.minionDepth?.maxDepth ?? 1,
    rootSessionId: record.minionDepth?.rootSessionId || null,
    rootRunId: record.minionDepth?.rootRunId || null,
    status: record.status || null,
    phase: record.phase || (isFinalSubagentStatus(record.status) ? 'idle' : record.status === 'running' ? 'thinking' : 'idle'),
    final: isFinalSubagentStatus(record.status),
    createdAt: record.createdAt || null,
    updatedAt: record.updatedAt || null,
    purpose: record.purpose || '',
    label: record.label || null,
    owner: {
      ...(record.owner?.agentId ? { agentId: record.owner.agentId } : {}),
      sessionId: record.owner?.sessionId || null,
      conversationId: record.owner?.conversationId || null,
      turnId: record.owner?.turnId || null,
      parentRunId: record.owner?.parentRunId || null,
    },
    ...(record.model ? { model: record.model } : {}),
    // The profile that governed this child, as captured at admission. Shown so
    // the agent tree can attribute a child without re-reading live settings.
    ...(record.minionProfile ? { minionProfile: { id: record.minionProfile.id, name: record.minionProfile.name,
      harness: record.minionProfile.harness, executionHostId: record.minionProfile.executionHostId } } : {}),
    trace: {
      runId: record.trace?.runId || null,
      traceDir: record.trace?.traceDir || null,
      childSessionId: record.trace?.childSessionId || null,
    },
    activity: record.activity ? {
      kind: record.activity.kind || null,
      status: record.activity.status || null,
      phase: record.activity.phase || null,
      label: record.activity.label || null,
      sequence: record.activity.sequence ?? null,
      startedAt: record.activity.startedAt || null,
      completedAt: record.activity.completedAt || null,
      lastActualActivityAt: record.activity.lastActualActivityAt || null,
      heartbeatAt: record.activity.heartbeatAt || null,
      tool: record.activity.tool || null,
      model: record.activity.model || null,
      error: record.activity.error || null,
      counts: record.activity.counts || null,
    } : null,
    lastActualActivityAt: record.activity?.lastActualActivityAt || record.updatedAt || null,
    result: record.result ? {
      ok: Boolean(record.result.ok),
      summary: record.result.summary || '',
      outcome: record.result.outcome || null,
      ...minionOmissions(record.result),
      blockerReasons: Array.isArray(record.result.blockers) ? record.result.blockers : [],
      blockers: Array.isArray(record.result.blockers) ? record.result.blockers.length : 0,
      warnings: Array.isArray(record.result.warnings) ? record.result.warnings.length : 0,
      evidence: Array.isArray(record.result.evidence) ? record.result.evidence.length : 0,
      artifacts: Array.isArray(record.result.artifacts) ? record.result.artifacts.length : 0,
      changedFiles: Array.isArray(record.result.changedFiles) ? record.result.changedFiles.length : 0,
      memoryWrites: Array.isArray(record.result.memoryWrites) ? record.result.memoryWrites.length : 0,
      sideEffectsApplied: record.result.sideEffectsApplied === true ? true : (record.result.sideEffectsApplied === false ? false : null),
    } : null,
  };
}

export const __subagentStore__ = { safeId, subagentRoot, subagentDir, subagentFile };
