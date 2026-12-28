import { subagentDatabase } from './postgres-subagent-store.mjs';
import { traceDatabase } from './postgres-trace-store.mjs';
import { validTraceRunId } from './trace-run-id.mjs';
export { validTraceRunId };
import { mcpAppDescriptor } from './mcp-app-protocol.mjs';
import { archiveReadCheckpoint, archiveReadTasks } from './archive-read-scope.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { redactAndTruncateText, redactText } from './redaction.mjs';
import { evidenceTranscript } from './session-search.mjs';
import { readProofTraceJsonl } from './archive-proof-trace-reader.mjs';

async function readJsonl(filePath, options = {}) {
  const db = traceDatabase(filePath);
  if (db) return db.read(filePath,()=>archiveReadCheckpoint(options),options);
  archiveReadCheckpoint(options);
  try {
    const text = await fs.readFile(filePath, { encoding: 'utf8', signal: options.signal });
    archiveReadCheckpoint(options);
    return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    archiveReadCheckpoint(options);
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

async function readPreview(traceDir, filePath, maxChars = 1000, options = {}) {
  archiveReadCheckpoint(options);
  if (!filePath) return null;
  try {
    const db = traceDatabase(traceDir);
    const preview = db ? await db.artifact(traceDir,path.basename(filePath),{...options,previewBytes:Math.min(2147483647,4*(maxChars+1)+8192)}) : null;
    const text = db ? preview?.bytes.toString('utf8')
      : await fs.readFile(filePath, { encoding: 'utf8', signal: options.signal });
    if (text === undefined) return {path:filePath,missing:true};
    archiveReadCheckpoint(options);
    if (db && /<secret(?:\s|>)/i.test(text)) {
      return {path:filePath,...await db.markedPreview(traceDir,path.basename(filePath),maxChars,options)};
    }
    const envelope = redactAndTruncateText(text, { maxChars });
    return { path: filePath, chars: preview?.chars ?? envelope.originalChars, text: envelope.text, truncated: envelope.truncated || preview?.chars > text.length };
  } catch (error) {
    archiveReadCheckpoint(options);
    if (error?.code === 'ENOENT') return { path: filePath, missing: true };
    throw error;
  }
}

function byType(records) {
  const counts = {};
  for (const record of records) {
    const key = record.type || record.payload?.stage || 'unknown';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}


async function containedTraceDirectory(traceRoot, runId, options = {}) {
  archiveReadCheckpoint(options);
  const traceDir = path.join(traceRoot, runId);
  if (traceDatabase(traceDir)) return traceDir;
  try {
    const [root, directory] = await archiveReadTasks([() => fs.realpath(traceRoot), () => fs.realpath(traceDir)], options);
    const relative = path.relative(root, directory);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('trace_path_outside_root');
    }
  } catch (error) {
    archiveReadCheckpoint(options);
    if (error?.code !== 'ENOENT') throw error;
  }
  return traceDir;
}

async function traceBaseRoot(rootDir, runId = null, options = {}) {
  archiveReadCheckpoint(options);
  const resolved = path.resolve(rootDir);
  if (!runId || traceDatabase(resolved)) return resolved;
  const cache = path.join(resolved,'cache','traces');
  if (traceDatabase(cache)) return cache;
  try {
    await fs.access(path.join(resolved, runId));
    archiveReadCheckpoint(options);
    return resolved;
  } catch { archiveReadCheckpoint(options); }
  const cacheTraceRoot = path.join(resolved, 'cache', 'traces');
  try {
    await fs.access(path.join(cacheTraceRoot, runId));
    archiveReadCheckpoint(options);
    return cacheTraceRoot;
  } catch { archiveReadCheckpoint(options); }
  return resolved;
}

async function dirMtimeMs(dirPath) {
  try {
    const stat = await fs.stat(dirPath);
    return stat.mtimeMs;
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
}

export async function latestTraceRun({ rootDir } = {}) {

  const tracesDir = await traceBaseRoot(rootDir, null);
  const db = traceDatabase(tracesDir);
  if (db) {
    const row = (await db.directory(tracesDir)).sort((a,b)=>b.mtimeMs-a.mtimeMs || b.name.localeCompare(a.name))[0];
    return row ? {runId:row.name,traceDir:row.runDir,mtimeMs:row.mtimeMs} : null;
  }
  let entries = [];
  try {
    entries = await fs.readdir(tracesDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }

  const runs = await Promise.all(entries
    .filter((entry) => entry.isDirectory())
    .map(async (entry) => {
      const traceDir = path.join(tracesDir, entry.name);
      return { runId: entry.name, traceDir, mtimeMs: await dirMtimeMs(traceDir) };
    }));

  runs.sort((a, b) => b.mtimeMs - a.mtimeMs || b.runId.localeCompare(a.runId));
  return runs[0] || null;
}

function stageLabel(record) {
  const payload = record.payload || {};
  if (record.type === 'router') return payload.stage || 'router';
  if (record.type === 'tool') return payload.tool ? `tool:${payload.tool}` : 'tool';
  if (record.type === 'memory') return payload.stage || payload.decision || 'memory';
  if (record.type === 'model') return payload.stage || 'model';
  if (record.type === 'verifier') return payload.stage || 'verifier';
  return record.type || payload.stage || 'event';
}

function cardStatus(record) {
  const payload = record.payload || {};
  if (record.type === 'tool' && payload.phase === 'start') return 'running';
  if (payload.ok === false || payload.error || payload.blocked) return 'failed';
  if (Array.isArray(payload.blockers) && payload.blockers.length) return 'blocked';
  if (Array.isArray(payload.warnings) && payload.warnings.length) return 'warning';
  if (payload.ok === true) return 'ok';
  return 'info';
}

function toolActivityFromTimeline(timeline = []) {
  const byActivityId = new Map();
  for (const card of timeline) {
    if (card.stream !== 'tool') continue;
    const payload = card.payload || {};
    const activityId = payload.activityId || `legacy-${card.index}`;
    const prior = byActivityId.get(activityId);
    byActivityId.set(activityId, {
      id: activityId,
      ...(payload.phase !== 'start' && mcpAppDescriptor(payload.mcpApp) ? { mcpApp: mcpAppDescriptor(payload.mcpApp) } : {}),
      tool: payload.tool || prior?.tool || null,
      phase: payload.phase || 'result',
      status: card.status,
      startedAt: prior?.startedAt || (payload.phase === 'start' ? card.ts : null),
      finishedAt: payload.phase === 'result' ? card.ts : prior?.finishedAt || null,
      payload: { ...(prior?.payload || {}), ...payload },
    });
  }
  return [...byActivityId.values()].map((item) => ({
    ...item,
    status: item.phase === 'start' ? 'running' : item.status,
  }));
}

function modelActivityFromTimeline(timeline = []) {
  const pending = new Map();
  for (const card of timeline) {
    if (card.stream !== 'model') continue;
    const payload = card.payload || {};
    if (payload.stage === 'model-request' && payload.requestId) pending.set(payload.requestId, card.ts);
    if (payload.stage === 'model-response' && payload.requestId) pending.delete(payload.requestId);
  }
  const [requestId, startedAt] = [...pending.entries()].at(-1) || [];
  return requestId ? { id: requestId, status: 'running', label: 'Waiting for model', startedAt } : null;
}

function compactPayload(record) {
  const payload = record.payload || {};
  const cwd = payload.cwd ? redactText(payload.cwd) : null;
  const compact = {
    stage: payload.stage || null,
    requestId: payload.requestId || null,
    modelCall: payload.modelCall || null,
    invokedAt: payload.invokedAt || null,
    observedAt: payload.observedAt || null,
    monotonicMs: payload.monotonicMs ?? null,
    clockDomain: payload.clockDomain || null,
    boundary: payload.boundary || null,
    providerAcceptance: payload.providerAcceptance || null,
    wireFingerprintArtifact: payload.wireFingerprintArtifact || null,
    ingressAt: payload.ingressAt || null,
    ingressMs: payload.ingressMs ?? null,
    httpQueuedMs: payload.httpQueuedMs ?? null,
    httpAdmittedMs: payload.httpAdmittedMs ?? null,
    runtimeQueuedMs: payload.runtimeQueuedMs ?? null,
    runtimeAdmittedMs: payload.runtimeAdmittedMs ?? null,
    kind: payload.kind || null,
    ok: payload.ok ?? null,
    decision: payload.decision || null,
    routeKind: payload.session?.kind || payload.routeKind || null,
    tool: payload.tool || null,
    activityId: payload.activityId || null,
    phase: payload.phase || null,
    toolCallId: payload.toolCallId || null,
    operationId: payload.operationId || null,
    providerId: payload.providerId || null,
    targetId: payload.targetId || null,
    executionTarget: payload.executionTarget || null,
    provider: payload.provider || null,
    mcpToolName: payload.mcpToolName || null,
    modToolName: typeof payload.modToolName === 'string' ? payload.modToolName.trim() || null : null,
    skillId: payload.skillId || null,
    skillName: payload.skillName || null,
    cwd: cwd?.slice(0, 1000) ?? null,
    ...(cwd?.length > 1000 ? { cwdTruncated: true } : {}),
    exitCode: payload.exitCode ?? null,
    command: payload.command ? redactText(payload.command) : null,
    filePath: payload.filePath || null,
    error: payload.error ? redactText(String(payload.error)) : null,
    blockers: payload.blockers || null,
    warnings: payload.warnings || null,
    proposedActions: payload.proposedActions ?? null,
    answerChars: payload.answerChars ?? null,
  };
  return Object.fromEntries(Object.entries(compact).filter(([, value]) => value !== null && value !== undefined));
}

export function buildTraceTimeline({ events = [], router = [], tools = [], memory = [], model = [], verifier = [] } = {}) {
  const streams = [
    ...router.map((record) => ({ stream: 'router', ...record })),
    ...memory.map((record) => ({ stream: 'memory', ...record })),
    ...model.map((record) => ({ stream: 'model', ...record })),
    ...tools.map((record) => ({ stream: 'tool', ...record })),
    ...verifier.map((record) => ({ stream: 'verifier', ...record })),
    ...events.filter((record) => record.type !== 'router' && record.type !== 'tool' && record.type !== 'memory' && record.type !== 'model' && record.type !== 'verifier').map((record) => ({ stream: record.stream || 'event', ...record })),
  ];
  return streams
    .sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')))
    .map((record, index) => ({
      index,
      ts: record.ts || null,
      stream: record.stream || 'event',
      type: record.type || 'event',
      stage: stageLabel(record),
      status: cardStatus(record),
      summary: stageLabel(record),
      payload: compactPayload(record),
    }));
}

function latestTraceSessionId({ events = [], router = [], tools = [], memory = [], model = [], verifier = [] } = {}) {
  const aggregate = [...events].reverse().find((record) => record.sessionId);
  if (aggregate) return aggregate.sessionId;
  return [...router, ...tools, ...memory, ...model, ...verifier]
    .filter((record) => record.sessionId)
    .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')))[0]?.sessionId || null;
}

function compactAuthorityEvidence(evidence = null) {
  if (!evidence) return null;
  return {
    interpretation: evidence.interpretation || null,
    blocked: Boolean(evidence.blocked),
    blockerKind: evidence.blockerKind || null,
    blockers: Array.isArray(evidence.blockers) ? evidence.blockers : [],
    executionPolicy: evidence.executionPolicy || {},
    toolActivity: evidence.toolActivity || {},
    explanation: evidence.explanation || null,
  };
}

function receiptAuthorityEvidence(entry = {}) {
  if (entry.metadata?.authorityEvidence && typeof entry.metadata.authorityEvidence === 'object') return entry.metadata.authorityEvidence;
  try {
    return JSON.parse(entry.content || '{}')?.authorityEvidence || null;
  } catch {
    return null;
  }
}

function latestAuthorityFromEntries(entries = [], runId = null) {
  return receiptAuthorityEvidence(entries
    .filter((entry) => entry.type === 'receipt' && entry.runId === runId && receiptAuthorityEvidence(entry))
    .at(-1) || {});
}

async function latestReceiptAuthorityEvidence({ conversationStore, agentId, runId, sessionId, signal, deadline }) {
  if (!conversationStore) throw new Error('conversation_store_required');
  if (!runId) return null;
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  if (typeof conversationStore.readArchiveRunSources === 'function' && typeof conversationStore.listArchiveRunSessions === 'function') {
    const sessions = sessionId ? [sessionId] : await conversationStore.listArchiveRunSessions({ agentId, runId, ...options });
    const sources = await conversationStore.readArchiveRunSources({ agentId, runs: sessions.map(id => ({ sessionId: id, runId })), ...options });
    const evidence = sources.map(source => latestAuthorityFromEntries(source.entries, runId)).find(Boolean);
    return compactAuthorityEvidence(evidence);
  }
  // Minimal conversation-store adapters may not implement the native index.
  const sessions = sessionId ? [{sessionId}] : await conversationStore.listSessions({agentId,includeArchived:true,...options});
  for (const session of sessions) {
    const evidence = latestAuthorityFromEntries(await evidenceTranscript({conversationStore,agentId,sessionId:session.sessionId,includeResetHistory:true,...options}), runId);
    if (evidence) return compactAuthorityEvidence(evidence);
  }
  return null;
}

async function linkedWorkItems({ rootDir, runId, sessionId, agentId, requestedSessionId, workItemsCursor, signal, deadline }) {
  const scope = ['linked-work-v1', agentId, requestedSessionId, sessionId, runId];
  const cursorFor = name => Buffer.from(JSON.stringify([...scope, name])).toString('base64url');
  let after = null;
  if (workItemsCursor != null) {
    try {
      after = JSON.parse(Buffer.from(workItemsCursor, 'base64url').toString()).at(-1);
      if (typeof after !== 'string' || !after || cursorFor(after) !== workItemsCursor) throw new Error();
    } catch {
      throw Object.assign(new Error('invalid_work_items_cursor'), { statusCode: 400 });
    }
  }
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const dataRoot = path.resolve(rootDir);
  const candidateDirs = [path.join(dataRoot, 'sessions', '_work-items'), path.join(dataRoot, 'work-items')];
  let workItemsDir = candidateDirs[0];
  const db = subagentDatabase(dataRoot)?.workItems;
  let entries = db ? await db.names(options) : [];
  if (!db) for (const candidate of candidateDirs) {
    archiveReadCheckpoint(options);
    try {
      entries = await fs.readdir(candidate, { withFileTypes: true });
      workItemsDir = candidate;
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  archiveReadCheckpoint(options);
  const linked = [];
  let last = null;
  // Directory names provide a unique stable key, including for legacy duplicate item IDs.
  const dirs = entries.filter(item => (db || item.isDirectory()) && (after === null || (item.key ?? item.name) > after));
  const key = entry => entry.key ?? entry.name;
  for (const entry of dirs.sort((a,b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)) {
    archiveReadCheckpoint(options);
    let item = null;
    try {
      item = db ? await db.get(entry.name,entry.historical,options) : JSON.parse(await fs.readFile(path.join(workItemsDir, entry.name, 'work-item.json'), { encoding: 'utf8', signal }));
      archiveReadCheckpoint(options);
    } catch (error) {
      archiveReadCheckpoint(options);
      if (error?.code === 'ENOENT' || error instanceof SyntaxError) continue;
      throw error;
    }
    if (!item) continue;
    if (item.agentId && item.agentId !== agentId) continue;
    if (item.sessionId && (sessionId || requestedSessionId) && item.sessionId !== (sessionId || requestedSessionId)) continue;
    const matchingSteps = (item.steps || []).filter((step) => {
      if (runId && step.runId === runId) return true;
      if (runId && typeof step.traceDir === 'string' && (step.traceDir.endsWith(`/traces/${runId}`) || step.traceDir.endsWith(`/${runId}`))) return true;
      return false;
    });
    const sessionMatch = sessionId && item.sessionId === sessionId;
    if (!sessionMatch && matchingSteps.length === 0) continue;
    if (linked.length === 20) return { workItems: linked, workItemsNextCursor: cursorFor(last) };
    last = key(entry);
    linked.push({
      id: item.id || entry.name,
      title: item.title || null,
      status: item.status || null,
      sessionId: item.sessionId || null,
      workspaceRoot: item.workspaceRoot || null,
      matchingSteps: matchingSteps.map((step) => ({ step: step.step || null, runId: step.runId || null, traceDir: step.traceDir || null, decision: step.decision || null, ok: step.ok ?? null })),
    });
  }
  return { workItems: linked, workItemsNextCursor: null };
}

function authorityEntryFromReceipt(entry = {}, { sessionId = null } = {}) {
  const evidence = receiptAuthorityEvidence(entry);
  if (!evidence) return null;
  const authority = authorityExplanationFromTraceSummary({ authorityEvidence: compactAuthorityEvidence(evidence) });
  return {
    sessionId: sessionId || entry.sessionId || null,
    runId: entry.runId || null,
    ts: entry.ts || null,
    interpretation: authority.interpretation,
    blocked: authority.blocked,
    blockerKind: authority.blockerKind,
    blockers: authority.blockers,
    explanation: authority.explanation,
    authority,
  };
}

export async function listAuthorityExplanationsForSession({ rootDir, conversationStore, agentId, sessionId, limit = 20 } = {}) {
  if (!sessionId) throw new Error('sessionId is required');
  const entries = await evidenceTranscript({ conversationStore, agentId, sessionId, includeResetHistory: true });
  const items = entries
    .filter((entry) => entry.type === 'receipt' && receiptAuthorityEvidence(entry))
    .map((entry) => authorityEntryFromReceipt(entry, { sessionId }))
    .filter(Boolean)
    .reverse();
  const resolvedLimit = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 20;
  return {
    sessionId,
    items: items.slice(0, resolvedLimit),
  };
}

export async function latestAuthorityExplanationForSession({ rootDir, conversationStore, agentId, sessionId } = {}) {
  const listed = await listAuthorityExplanationsForSession({ rootDir, conversationStore, agentId, sessionId, limit: 1 });
  const latest = listed.items[0] || null;
  const authority = latest?.authority || authorityExplanationFromTraceSummary({});
  return {
    available: authority.available,
    sessionId,
    runId: latest?.runId || null,
    ts: latest?.ts || null,
    authority,
  };
}

export function authorityExplanationFromTraceSummary(traceSummary = {}) {
  const evidence = traceSummary?.authorityEvidence || null;
  if (!evidence) {
    return {
      available: false,
      interpretation: 'missing',
      blocked: null,
      blockerKind: null,
      blockers: [],
      explanation: 'No receipt authority evidence available.',
    };
  }
  return {
    available: true,
    interpretation: evidence.interpretation || null,
    blocked: Boolean(evidence.blocked),
    blockerKind: evidence.blockerKind || null,
    blockers: Array.isArray(evidence.blockers) ? evidence.blockers : [],
    executionPolicy: evidence.executionPolicy || {},
    toolActivity: evidence.toolActivity || {},
    explanation: evidence.explanation || 'Receipt authority evidence is present without a textual explanation.',
  };
}

// Proof needs only the existence, activity and time bounds of a run, not the
// public trace report's authority lookup, work-item enumeration, counts or raw
// payloads. Its receipt and authority remain the supplied run's canonical
// conversation entries; do not reopen the entire conversation here. Every
// individual run-local stream is nevertheless scanned completely: the aggregate
// is not a trusted index of the streams (including for interrupted writers).
export async function summarizeProofTrace({ rootDir, runId, signal, deadline, onTraceBytes } = {}) {
  if (!rootDir) throw new Error('rootDir is required');
  if (!runId) throw new Error('runId is required');
  if (!validTraceRunId(runId)) throw new Error('trace_run_id_invalid');
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const traceRoot = await traceBaseRoot(rootDir, runId, options);
  const traceDir = await containedTraceDirectory(traceRoot, runId, options);
  const specs = [
    ['router.jsonl', 'router'], ['memory.jsonl', 'memory'], ['model.jsonl', 'model'],
    ['tool-calls.jsonl', 'tool'], ['verifier.jsonl', 'verifier'], ['events.jsonl', 'event'],
  ];
  const results = await archiveReadTasks(specs.map(([file, defaultStream]) => async readOptions => {
    const cards = [];
    const count = await readProofTraceJsonl(path.join(traceDir, file), record => {
      // The full reader dereferences every record before timeline projection.
      // A JSON null is damaged evidence, not an anonymous successful tool.
      if (record === null) throw new TypeError('trace_record_invalid');
      // Public summaries read an absent aggregate as an empty stream. For a
      // present aggregate, filter typed records before object projection, just
      // as buildTraceTimeline does (including failure on a null record).
      let projected;
      if (defaultStream === 'event') {
        if (['router', 'tool', 'memory', 'model', 'verifier'].includes(record.type)) return;
        projected = { stream: record.stream || 'event', ...record };
      } else projected = { stream: defaultStream, ...record };
      const stream = projected.stream || 'event';
      const card = { ts: projected.ts || null, stream };
      if (defaultStream === 'event' && projected.type === 'reasoning-request') card.reasoning = projected.payload;
      if (stream === 'tool') {
        card.status = cardStatus(projected);
        card.payload = compactPayload(projected);
      }
      cards.push(card);
    }, { ...readOptions, onBytes: onTraceBytes ? bytes => onTraceBytes(file, bytes) : undefined });
    return { cards, count };
  }), options);
  let artifactCount = 0;
  try { artifactCount = (await (traceDatabase(traceDir)?.names(traceDir,options) ?? fs.readdir(path.join(traceDir, 'artifacts')))).filter(name=>!name.startsWith('./')).length; }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  archiveReadCheckpoint(options);
  const counts = new Map(specs.map(([file], index) => [file, results[index].count]));
  let cards = results.flatMap(result => result.cards);
  // Stable merge sort matches buildTraceTimeline's stable sort, including the
  // legacy index assigned to anonymous tool records, while allowing owner
  // cancellation/deadlines to run during CPU-heavy legacy traces.
  let buffer = new Array(cards.length), comparisons = 0;
  for (let width = 1; width < cards.length; width *= 2) {
    for (let start = 0; start < cards.length; start += width * 2) {
      const middle = Math.min(start + width, cards.length), end = Math.min(start + width * 2, cards.length);
      let left = start, right = middle;
      for (let out = start; out < end; out++) {
        const takeLeft = right >= end || (left < middle && String(cards[left].ts || '').localeCompare(String(cards[right].ts || '')) <= 0);
        buffer[out] = takeLeft ? cards[left++] : cards[right++];
        if (++comparisons % 4096 === 0) {
          await new Promise(resolve => setImmediate(resolve));
          archiveReadCheckpoint(options);
        }
      }
    }
    [cards, buffer] = [buffer, cards];
  }
  // Maintain the public timeline's anonymous tool indices without copying all
  // records through an uncancellable tool-activity reducer.
  const byActivityId = new Map();
  for (let index = 0; index < cards.length; index++) {
    const card = cards[index];
    card.index = index;
    if (card.stream === 'tool') {
      const payload = card.payload || {};
      const activityId = payload.activityId || `legacy-${index}`;
      const prior = byActivityId.get(activityId);
      byActivityId.set(activityId, {
        id: activityId,
        ...(payload.phase !== 'start' && mcpAppDescriptor(payload.mcpApp) ? { mcpApp: mcpAppDescriptor(payload.mcpApp) } : {}),
        tool: payload.tool || prior?.tool || null,
        phase: payload.phase || 'result',
        status: card.status,
        startedAt: prior?.startedAt || (payload.phase === 'start' ? card.ts : null),
        finishedAt: payload.phase === 'result' ? card.ts : prior?.finishedAt || null,
        payload: { ...(prior?.payload || {}), ...payload },
      });
    }
    if ((index + 1) % 4096 === 0) {
      await new Promise(resolve => setImmediate(resolve));
      archiveReadCheckpoint(options);
    }
  }
  const toolActivity = [];
  for (const item of byActivityId.values()) {
    toolActivity.push({ ...item, status: item.phase === 'start' ? 'running' : item.status });
    if (toolActivity.length % 4096 === 0) {
      await new Promise(resolve => setImmediate(resolve));
      archiveReadCheckpoint(options);
    }
  }
  archiveReadCheckpoint(options);
  return {
    exists: Boolean(counts.get('events.jsonl') || counts.get('router.jsonl') || counts.get('tool-calls.jsonl') || artifactCount),
    timeline: cards,
    toolActivity,
  };
}

export async function summarizeTrace({ rootDir, agentDataRoot = null, conversationStore, agentId, runId, includeToolOutput = false, maxOutputChars = 1000, includeRelatedWorkTrace = true, workItemsCursor, requestedSessionId, signal, deadline } = {}) {
  if (!rootDir) throw new Error('rootDir is required');
  if (!runId) throw new Error('runId is required');
  if (!validTraceRunId(runId)) throw new Error('trace_run_id_invalid');
  if (!conversationStore) throw new Error('conversation_store_required');

  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const traceRoot = await traceBaseRoot(rootDir, runId, options);
  const traceDir = await containedTraceDirectory(traceRoot, runId, options);
  const [events, router, tools, memory, model, verifier] = await archiveReadTasks([
    readOptions => readJsonl(path.join(traceDir, 'events.jsonl'), readOptions),
    readOptions => readJsonl(path.join(traceDir, 'router.jsonl'), readOptions),
    readOptions => readJsonl(path.join(traceDir, 'tool-calls.jsonl'), readOptions),
    readOptions => readJsonl(path.join(traceDir, 'memory.jsonl'), readOptions),
    readOptions => readJsonl(path.join(traceDir, 'model.jsonl'), readOptions),
    readOptions => readJsonl(path.join(traceDir, 'verifier.jsonl'), readOptions),
  ], options);

  let artifactCount = 0;
  try {
    artifactCount = (await (traceDatabase(traceDir)?.names(traceDir,options) ?? fs.readdir(path.join(traceDir, 'artifacts')))).filter(name=>!name.startsWith('./')).length;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  archiveReadCheckpoint(options);
  const toolFailures = tools.filter((record) => record.payload?.ok === false);
  const latestRouter = router.at(-1)?.payload || null;
  const traceSessionId = latestTraceSessionId({ events, router, tools, memory, model, verifier });
  const latestSessionRouter = [...router].reverse().find((record) => record.payload?.session || record.payload?.priorSession)?.payload || null;
  const sessionSummary = latestSessionRouter ? {
    session: latestSessionRouter.session || null,
    sessionId: latestSessionRouter.sessionId || latestSessionRouter.priorSession?.sessionId || traceSessionId,
    priorSession: latestSessionRouter.priorSession || null,
    answerChars: latestSessionRouter.answerChars ?? null,
    proposedActions: latestSessionRouter.proposedActions ?? null,
  } : (traceSessionId ? { session: null, sessionId: traceSessionId, priorSession: null, answerChars: null, proposedActions: null } : null);
  const toolOutput = includeToolOutput
    ? await archiveReadTasks(tools.map((record) => async readOptions => {
        const artifacts = record.payload?.artifacts || {};
        return {
          tool: record.payload?.tool || null,
          ok: record.payload?.ok ?? null,
          command: record.payload?.command ? redactText(record.payload.command) : null,
          filePath: record.payload?.filePath || null,
          stdout: await readPreview(traceDir, artifacts.stdoutPath, maxOutputChars, readOptions),
          stderr: await readPreview(traceDir, artifacts.stderrPath, maxOutputChars, readOptions),
          result: await readPreview(traceDir, artifacts.resultPath, maxOutputChars, readOptions),
        };
      }), options)
    : undefined;

  const timeline = buildTraceTimeline({ events, router, tools, memory, model, verifier });
  const toolActivity = toolActivityFromTimeline(timeline);
  const modelActivity = modelActivityFromTimeline(timeline);
  const liveActivity = toolActivity.some((item) => item.status === 'running')
    ? { kind: 'tools', items: toolActivity.filter((item) => item.status === 'running') }
    : modelActivity ? { kind: 'model', items: [modelActivity] } : { kind: 'idle', items: [] };
  const resolvedSessionId = traceSessionId || sessionSummary?.sessionId || null;
  if (requestedSessionId && resolvedSessionId && requestedSessionId !== resolvedSessionId) {
    if (workItemsCursor) throw new Error('invalid_work_items_cursor');
    return { runId, exists: false, workItems: [], workItemsNextCursor: null };
  }
  const [workPage, authorityEvidence] = await archiveReadTasks([
    readOptions => linkedWorkItems({ rootDir: agentDataRoot || traceRoot, runId, agentId, requestedSessionId, workItemsCursor, sessionId: resolvedSessionId, ...readOptions }),
    readOptions => latestReceiptAuthorityEvidence({ conversationStore, agentId, runId, sessionId: resolvedSessionId || requestedSessionId, ...readOptions }),
  ], options);

  let relatedWorkTrace = null;
  if (includeRelatedWorkTrace && !runId.endsWith('-work')) {
    const relatedRunId = `${runId}-work`;
    const related = await summarizeTrace({
      rootDir: traceRoot, agentDataRoot,
      runId: relatedRunId,
      requestedSessionId,
      conversationStore, agentId,
      includeToolOutput,
      maxOutputChars,
      includeRelatedWorkTrace: false,
      ...options,
    });
    if (related.exists) relatedWorkTrace = related;
  }

  archiveReadCheckpoint(options);
  return {
    runId,
    traceDir,
    exists: events.length > 0 || router.length > 0 || tools.length > 0 || artifactCount > 0,
    counts: {
      events: events.length,
      router: router.length,
      tools: tools.length,
      memory: memory.length,
      model: model.length,
      verifier: verifier.length,
      artifacts: artifactCount,
    },
    eventTypes: byType(events),
    timeline,
    cards: timeline,
    toolActivity,
    modelActivity,
    liveActivity,
    routerStages: router.map((record) => record.payload?.stage || record.type || 'unknown'),
    toolFailures: toolFailures.map((record) => ({
      tool: record.payload?.tool,
      error: record.payload?.error ? redactText(String(record.payload.error)) : record.payload?.error,
      command: record.payload?.command ? redactText(record.payload.command) : undefined,
      filePath: record.payload?.filePath,
    })),
    latestRouter,
    authorityEvidence,
    sessionId: resolvedSessionId,
    session: sessionSummary,
    ...workPage,
    ...(includeToolOutput ? { toolOutput } : {}),
    ...(relatedWorkTrace ? { relatedWorkTrace } : {}),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.error('Standalone trace-summary CLI is retired. Use burrow trace --root DIR --run-id ID (requires PostgreSQL authority).');
  process.exitCode = 1;
}
