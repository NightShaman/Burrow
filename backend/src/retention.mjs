import { traceDatabase } from './postgres-trace-store.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { withTraceGuard as withRetentionLeaseGuard } from './trace-guard.mjs';
import { randomUUID } from 'node:crypto';
import { PROVIDER_REQUEST_RETENTION_DAYS, PROVIDER_REQUEST_RETENTION_MS, providerRequestArtifactName } from './provider-request-inspection.mjs';
import { writeTraceRetentionState } from './trace-observability.mjs';

async function traceTerminal(dir) {
  try { return JSON.parse(await fs.readFile(path.join(dir, 'terminal.json'), 'utf8')).terminal === true; } catch { return false; }
}

function finitePositive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// `main` is the historical session id; normal chat commonly uses `default`.
// Treat both as the active main session unless explicit metadata says otherwise,
// and preserve the metadata flags for migrated/custom session stores.
function isCurrentMain(recordOrMetadata, sessionId = null) {
  const metadata = recordOrMetadata?.metadata || recordOrMetadata || {};
  const id = recordOrMetadata?.id || sessionId;
  return metadata.current === true || metadata.currentMain === true
    || ((id === 'main' || id === 'default') && (!metadata.kind || metadata.kind === 'main'));
}

async function directoryUsage(root, providerCutoff) {
  let logicalBytes = 0;
  let allocatedBytes = 0;
  let latestMs = 0;
  const expiredProviderRequests = [];
  async function walk(filePath) {
    let stat;
    try { stat = await fs.lstat(filePath); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      latestMs = Math.max(latestMs, stat.mtimeMs);
      if (stat.mtimeMs <= providerCutoff && path.dirname(filePath) === path.join(root, 'artifacts') && providerRequestArtifactName.test(path.basename(filePath))) expiredProviderRequests.push(filePath);
    }
    logicalBytes += stat.isFile() ? stat.size : 0;
    allocatedBytes += Number.isFinite(stat.blocks) ? stat.blocks * 512 : stat.isFile() ? stat.size : 0;
    if (!stat.isDirectory()) return;
    let entries = [];
    try { entries = await fs.readdir(filePath, { withFileTypes: true }); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for (const entry of entries) await walk(path.join(filePath, entry.name));
  }
  await walk(root);
  return { logicalBytes, allocatedBytes, latestMs, expiredProviderRequests };
}

async function listTraceRuns(traceRoot, providerCutoff = -Infinity) {
  const db = traceDatabase(traceRoot);
  if (db) return db.inventory(traceRoot,providerCutoff);
  const runs = [];
  async function walk(dir) {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    if (entries.some((entry) => entry.isFile() && entry.name === 'events.jsonl')) {
      const usage = await directoryUsage(dir, providerCutoff);
      const eligible = await traceTerminal(dir);
      runs.push({ id: path.relative(traceRoot, dir) || '.', path: dir, mtimeMs: usage.latestMs, updatedAt: new Date(usage.latestMs).toISOString(), eligible, ...usage });
      return;
    }
    for (const entry of entries) if (entry.isDirectory()) await walk(path.join(dir, entry.name));
  }
  await walk(traceRoot);
  return runs.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
}

function ageCutoffMs(maxAgeDays, nowMs) {
  if (!Number.isFinite(nowMs)) throw new Error('retention_now_invalid');
  const days = finitePositive(maxAgeDays);
  return days ? nowMs - days * 24 * 60 * 60 * 1000 : null;
}

function isContainedPath(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

async function validatedTraceRunPath(traceRoot, candidate) {
  if (!isContainedPath(traceRoot, candidate)) throw new Error('retention_trace_path_outside_root');
  const stat = await fs.lstat(candidate);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('retention_trace_path_invalid');
  const events = await fs.lstat(path.join(candidate, 'events.jsonl'));
  if (!events.isFile() || events.isSymbolicLink()) throw new Error('retention_trace_signature_invalid');
}

function traceCandidates(runs, { maxAgeDays = null, maxBytes = null, nowMs = Date.now() } = {}) {
  const cutoff = ageCutoffMs(maxAgeDays, nowMs);
  const selected = new Map();
  for (const run of runs) {
    if (run.eligible && cutoff && run.mtimeMs < cutoff) selected.set(run.path, { ...run, reasons: ['age'] });
  }
  const quota = finitePositive(maxBytes);
  if (quota) {
    let retainedBytes = runs.filter((run) => !selected.has(run.path)).reduce((total, run) => total + run.allocatedBytes, 0);
    for (const run of [...runs].reverse()) {
      if (retainedBytes <= quota) break;
      if (!run.eligible || selected.has(run.path)) continue;
      selected.set(run.path, { ...run, reasons: ['quota'] });
      retainedBytes -= run.allocatedBytes;
    }
  }
  return [...selected.values()].sort((a, b) => a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id));
}

export async function retentionSessionCandidate({ record, taskStore, sessionPolicies, nowMs, agentId }) {
  const meta = record.metadata || record;
  const kind = meta.kind || 'main';
  if (['running', 'finalizing'].includes(meta.continuityHead?.state)) return null;
  if (kind === 'main' && isCurrentMain(record)) return null;
  // Task retention is anchored to the owning board task reaching a terminal
  // status, not merely to the end of a chat run. Missing or active ownership
  // is fail-closed so an orphan cannot be deleted accidentally.
  let eligibility = meta.retentionEligibleAt || meta.completedAt || meta.archivedAt || record.updatedAt;
  if (kind === 'task') {
    if (!meta.ownerTaskId) return null;
    const task = await taskStore?.getTask(meta.ownerTaskId);
    if (!task || !['done', 'cancelled'].includes(task.status)) return null;
    eligibility = task.terminalAt || task.metadata?.terminalAt || null;
  } else if (kind !== 'main' && !meta.completedAt) {
    return null;
  }
  if (!eligibility) return null;
  const completed = new Date(eligibility).getTime();
  const days = sessionPolicies[kind];
  return Number.isFinite(completed) && Number.isFinite(days) && completed <= nowMs - days * 86400000
    ? { id: record.id, agentId, sessionId: record.id, kind, reasons: ['age'] }
    : null;
}

export async function planRetentionCleanup({ dataRoot, conversationStore, taskStore, agentId, traceRoot = null, retention = {}, now = new Date() } = {}) {
  if (!dataRoot) throw new Error('dataRoot is required');
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const resolvedTraceRoot = traceRoot || path.join(dataRoot, 'traces');
  const traces = await listTraceRuns(resolvedTraceRoot, nowMs - PROVIDER_REQUEST_RETENTION_MS);
  const sessionRetentionEnabled = retention.conversationDays != null || ['mainMaxAgeDays', 'taskMaxAgeDays', 'subagentMaxAgeDays'].some((key) => retention[key] != null);
  if (sessionRetentionEnabled && !conversationStore) throw new Error('conversation_store_required');
  const sessions = sessionRetentionEnabled ? (await conversationStore.listSessions({agentId,includeArchived:true})).map(record=>({...record,id:record.sessionId})) : [];
  const sessionPolicies = { main: retention.conversationDays ?? retention.mainMaxAgeDays ?? 60, task: retention.conversationDays ?? retention.taskMaxAgeDays ?? 30, subagent: retention.conversationDays ?? retention.subagentMaxAgeDays ?? 7 };
  const nowDate = new Date(nowMs);
  const sessionCandidates = (await Promise.all(sessions.map(async (record) => {
    return retentionSessionCandidate({ record, taskStore, sessionPolicies, nowMs, agentId });
  }))).filter(Boolean);
  const traceMaxAgeDays = retention.traceMaxAgeDays ?? retention.maxAgeDays ?? null;
  const traceMaxBytes = retention.traceMaxBytes ?? null;
  const unmarkedTraces = traces.filter(trace => !trace.eligible);
  const candidates = traceCandidates(traces, { maxAgeDays: traceMaxAgeDays, maxBytes: traceMaxBytes, nowMs })
    .map(({ expiredProviderRequests, ...entry }) => entry);
  const wholeRuns = new Set(candidates.map((entry) => entry.path));
  const providerRequests = traces.filter((entry) => !wholeRuns.has(entry.path) && entry.expiredProviderRequests.length)
    .map((entry) => ({ runPath: entry.path, paths: entry.expiredProviderRequests }));
  const totalTraceBytes = traces.reduce((total, trace) => total + trace.allocatedBytes, 0);
  const totalTraceLogicalBytes = traces.reduce((total, trace) => total + trace.logicalBytes, 0);
  const deleteTraceBytes = candidates.reduce((total, trace) => total + trace.allocatedBytes, 0);
  const deleteTraceLogicalBytes = candidates.reduce((total, trace) => total + trace.logicalBytes, 0);
  return {
    ok: true,
    dryRun: true,
    dataRoot,
    traceRoot: resolvedTraceRoot,
    retention: {
      traceMaxAgeDays,
      traceMaxBytes,
      providerRequestDays: PROVIDER_REQUEST_RETENTION_DAYS,
      legacySessionsMaxIgnored: retention.sessionsMax ?? null,
      legacyTracesMaxIgnored: retention.tracesMax ?? null,
      sessionPolicies,
    },
    counts: {
      sessions: sessionRetentionEnabled ? sessions.length : null,
      traces: traces.length,
      traceBytes: totalTraceBytes,
      traceLogicalBytes: totalTraceLogicalBytes,
      unmarkedTraces: unmarkedTraces.length,
      unmarkedTraceBytes: unmarkedTraces.reduce((sum, trace) => sum + trace.allocatedBytes, 0),
      deleteSessions: sessionRetentionEnabled ? sessionCandidates.length : 0,
      deleteTraces: candidates.length,
      deleteProviderRequests: providerRequests.reduce((sum, entry) => sum + entry.paths.length, 0),
      deleteTraceBytes,
      deleteTraceLogicalBytes,
    },
    delete: {
      sessions: sessionRetentionEnabled ? sessionCandidates : [],
      traces: candidates,
      providerRequests,
    },
  };
}

async function rmDir(dir) {
  await fs.rm(dir, { recursive: true, force: true });
  return dir;
}

// The trace retention state is deliberately kept beside the trace root. Keep
// the lease there too: all supported destructive entry points resolve the same
// trace root, including an externally launched systemd CLI invocation.
export function retentionCleanupLeasePath(traceRoot) {
  return `${path.resolve(traceRoot)}.retention-lock`;
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
}

async function readRetentionLeaseOwner(lockPath) {
  try { return JSON.parse(await fs.readFile(path.join(lockPath, 'owner.json'), 'utf8')); }
  catch { return null; }
}

export async function acquireRetentionCleanupLease(traceRoot) {
  if (!traceRoot) throw new Error('traceRoot is required');
  const lockPath = retentionCleanupLeasePath(traceRoot);
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  return withRetentionLeaseGuard(lockPath, async () => {
    const current = await readRetentionLeaseOwner(lockPath);
    if (current && processIsAlive(current.pid)) return { acquired: false, lockPath, owner: current, reason: 'already_running' };
    // Re-read owner/token while holding the same guard used by all publishers.
    // No contender can replace the observed stale owner between compare/remove.
    const observedToken = current?.token;
    const checked = await readRetentionLeaseOwner(lockPath);
    if (checked?.token !== observedToken) return { acquired: false, lockPath, owner: checked, reason: 'already_running' };
    await fs.rm(lockPath, { recursive: true, force: true });
    const token = randomUUID();
    const owner = { pid: process.pid, token, acquiredAt: new Date().toISOString() };
    await fs.mkdir(lockPath);
    await fs.writeFile(path.join(lockPath, 'owner.json'), `${JSON.stringify(owner)}\n`, 'utf8');
    let released = false;
    return {
      acquired: true, lockPath, owner,
      async release() {
        if (released) return;
        await withRetentionLeaseGuard(lockPath, async () => {
          const current = await readRetentionLeaseOwner(lockPath);
          if (current?.token === token) await fs.rm(lockPath, { recursive: true, force: true });
        });
        released = true;
      },
    };
  });
}

export async function runRetentionCleanup({ dataRoot, conversationStore, mcpAppStore, taskStore, agentId, traceRoot = null, retention = {}, confirm = false, now = new Date() } = {}) {
  const resolvedTraceRoot = traceRoot || path.join(dataRoot, 'traces');
  if (!confirm) return planRetentionCleanup({ dataRoot, conversationStore, taskStore, agentId, traceRoot: resolvedTraceRoot, retention, now });
  const db = traceDatabase(resolvedTraceRoot);
  // Reject the entire confirmed operation before any session can be removed.
  await db?.ready();
  const lease = db ? await db.lease(resolvedTraceRoot) : await acquireRetentionCleanupLease(resolvedTraceRoot);
  if (!lease.acquired) {
    return {
      ok: true,
      dryRun: false,
      skipped: true,
      reason: 'already_running',
      dataRoot,
      traceRoot: resolvedTraceRoot,
      deleted: { sessions: [], traces: [], providerRequests: [] },
    };
  }
  try {
    const plan = await planRetentionCleanup({ dataRoot, conversationStore, taskStore, agentId, traceRoot: resolvedTraceRoot, retention, now });
    const deletedSessions = [];
    for (const entry of plan.delete.sessions) {
      const metadata = await conversationStore.getMetadata({ agentId, sessionId: entry.id });
      if (isCurrentMain(metadata, entry.id)) throw new Error('retention_refused_current_main');
      if (typeof conversationStore.deleteSession !== 'function') throw new Error('conversation_store_retention_unsupported');
      const eligible = await retentionSessionCandidate({ record: { ...metadata, id: entry.id }, taskStore, sessionPolicies: plan.retention.sessionPolicies, nowMs: new Date(now).getTime(), agentId });
      if (!eligible) continue;
      const result = await conversationStore.deleteSession({agentId,sessionId:entry.id, retentionPolicy: { sessionPolicies: plan.retention.sessionPolicies, nowMs: new Date(now).getTime() }});
      if (result?.deleted !== false) deletedSessions.push(entry.id);
    }
    if (db) {
      const nowMs = new Date(now).getTime();
      const deleted = await db.prune(plan.traceRoot,plan.delete,nowMs - PROVIDER_REQUEST_RETENTION_MS,
        runs=>traceCandidates(runs,{maxAgeDays:plan.retention.traceMaxAgeDays,maxBytes:plan.retention.traceMaxBytes,nowMs}),mcpAppStore);
      const result = {...plan,dryRun:false,deleted:{sessions:deletedSessions,...deleted}};
      await writeTraceRetentionState(plan.traceRoot,result,now);
      return result;
    }
    const deletedTraces = [];
    const nowMs = new Date(now).getTime();
    const traceAgeCutoff = ageCutoffMs(plan.retention.traceMaxAgeDays, nowMs);
    for (const entry of plan.delete.traces) {
      await withRetentionLeaseGuard(`${entry.path}.writer`, async () => {
        try { await validatedTraceRunPath(plan.traceRoot, entry.path); }
        catch (error) { if (error?.code === 'ENOENT') return; throw error; }
        if (!isContainedPath(await fs.realpath(plan.traceRoot), await fs.realpath(entry.path))) return;
        if (!await traceTerminal(entry.path)) return;
        // Age is candidate-local, so recheck just this tree while holding the
        // same guard as its writer. Quota depends on all current retained bytes.
        if (traceAgeCutoff !== null && (await directoryUsage(entry.path, -Infinity)).latestMs < traceAgeCutoff) {
          deletedTraces.push(await rmDir(entry.path));
          await mcpAppStore?.removeForTrace(entry.path);
        } else if (finitePositive(plan.retention.traceMaxBytes)) {
          const current = await listTraceRuns(plan.traceRoot);
          if (traceCandidates(current, { maxAgeDays: plan.retention.traceMaxAgeDays, maxBytes: plan.retention.traceMaxBytes, nowMs }).some(run => run.path === entry.path)) {
            deletedTraces.push(await rmDir(entry.path));
            await mcpAppStore?.removeForTrace(entry.path);
          }
        }
      });
    }
    const deletedProviderRequests = [];
    const providerCutoff = new Date(now).getTime() - PROVIDER_REQUEST_RETENTION_MS;
    for (const entry of plan.delete.providerRequests) {
      await withRetentionLeaseGuard(`${entry.runPath}.writer`, async () => {
        try {
          await validatedTraceRunPath(plan.traceRoot, entry.runPath);
          const artifactsDir = path.join(entry.runPath, 'artifacts');
          if (!(await fs.lstat(artifactsDir)).isDirectory()) return;
          // Check real containment again under the writer guard before removal.
          if (!isContainedPath(await fs.realpath(plan.traceRoot), await fs.realpath(artifactsDir))) return;
          for (const file of entry.paths) {
            try {
              const stat = await fs.lstat(file);
              if (stat.isFile() && stat.mtimeMs <= providerCutoff) {
                await fs.unlink(file);
                deletedProviderRequests.push(file);
              }
            } catch (error) { if (error?.code !== 'ENOENT') throw error; }
          }
        } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      });
    }
    const result = {
      ...plan,
      dryRun: false,
      deleted: {
        sessions: deletedSessions,
        traces: deletedTraces,
        providerRequests: deletedProviderRequests,
      },
    };
    await writeTraceRetentionState(plan.traceRoot, result, now);
    return result;
  } finally {
    await lease.release();
  }
}
