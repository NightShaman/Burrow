import { traceDatabase } from './postgres-trace-store.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { validTraceRunId } from './trace-run-id.mjs';
import { withTraceGuard } from './trace-guard.mjs';
import { randomUUID } from 'node:crypto';

function nowIso() {
  return new Date().toISOString();
}

function safeId(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || randomUUID();
}

function jsonLine(value) {
  return `${JSON.stringify(value)}\n`;
}

// Trace events are operational evidence, not a second unbounded copy of a
// session, subagent record, or tool artifact. Large evidence belongs in
// its artifact/receipt file; keeping it inline makes trace polling and the
// aggregate events.jsonl file grow geometrically.
const TRACE_PAYLOAD_CHAR_BUDGET = 96_000;
const TRACE_STRING_CHAR_BUDGET = 8_000;
const TRACE_ARRAY_ITEM_BUDGET = 40;
const TRACE_OBJECT_KEY_BUDGET = 60;
const TRACE_DEPTH_BUDGET = 10;

function boundedTraceValue(value, state, depth = 0) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return value;
  if (state.remaining <= 0) return '[trace payload truncated]';
  if (typeof value === 'string') {
    const limit = Math.max(0, Math.min(TRACE_STRING_CHAR_BUDGET, state.remaining));
    state.remaining -= Math.min(value.length, limit);
    return value.length > limit ? `${value.slice(0, limit)}… [${value.length - limit} chars omitted]` : value;
  }
  if (depth >= TRACE_DEPTH_BUDGET) return '[trace payload depth truncated]';
  if (Array.isArray(value)) {
    const items = value.slice(0, TRACE_ARRAY_ITEM_BUDGET).map((item) => boundedTraceValue(item, state, depth + 1));
    if (value.length > TRACE_ARRAY_ITEM_BUDGET) items.push(`[${value.length - TRACE_ARRAY_ITEM_BUDGET} items omitted]`);
    return items;
  }
  if (typeof value === 'object') {
    const result = {};
    let count = 0;
    let omitted = false;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (count >= TRACE_OBJECT_KEY_BUDGET || state.remaining <= 0) { omitted = true; break; }
      count += 1;
      try { result[key] = boundedTraceValue(value[key], state, depth + 1); }
      catch { result[key] = '[trace field unreadable]'; }
    }
    if (omitted) result.__traceTruncated = 'keys or aggregate content omitted';
    return result;
  }
  return String(value);
}

export function compactTracePayload(payload = {}) {
  return boundedTraceValue(payload, { remaining: TRACE_PAYLOAD_CHAR_BUDGET });
}

export function createTraceLogger({ rootDir, runId, sessionId, conversationId = null, clock = nowIso, onRecord = null } = {}) {
  if (!rootDir) throw new Error('rootDir is required');
  // Keep exact lookup identity. Let the actual filesystem enforce the full
  // writer guard path (including any derived -work suffix), never a prefix.
  const resolvedRunId = validTraceRunId(runId) ? runId : safeId(runId || `${clock()}-${randomUUID()}`);
  if (resolvedRunId === '.' || resolvedRunId === '..' || (resolvedRunId.endsWith('.writer.guard') && validTraceRunId(resolvedRunId.slice(0, -'.writer.guard'.length)))) {
    throw new Error('trace_run_path_conflict');
  }
  const traceDir = path.join(rootDir, resolvedRunId);
  const db = traceDatabase(traceDir);
  let toolSequence = 0;
  const diagnostics = new Set();
  let diagnosticFailed = false;
  function deferDiagnostic(operation) {
    const task = Promise.resolve().then(operation).catch(() => { diagnosticFailed = true; });
    diagnostics.add(task);
    void task.then(() => diagnostics.delete(task));
  }
  async function flushDiagnostics() {
    while (diagnostics.size) await Promise.all([...diagnostics]);
    if (diagnosticFailed) throw new Error('provider_diagnostic_persistence_failed');
  }

  async function withWriter(operation) {
    // A legacy run directory must never serve as another run's guard inode.
    // lstat also checks the actual derived component/path budget before flock.
    const writer = `${traceDir}.writer`;
    const guard = await fs.lstat(`${writer}.guard`).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (guard && !guard.isFile()) throw new Error('trace_run_path_conflict');
    return withTraceGuard(writer, operation);
  }

  async function ensureDir() {
    await fs.mkdir(traceDir, { recursive: true });
    await fs.mkdir(path.join(traceDir, 'artifacts'), { recursive: true });
  }

  async function append(fileName, event, artifact = null) {
    const record = {
      ts: clock(),
      runId: resolvedRunId,
      sessionId: sessionId || null,
      ...event,
      ...(event.payload === undefined ? {} : { payload: compactTracePayload(event.payload) }),
    };
    if (db) await db.write(traceDir, { stream:fileName, record, artifact });
    else {
      await fs.mkdir(rootDir, { recursive: true });
      await withWriter(async () => {
        await ensureDir();
        await fs.rm(path.join(traceDir, 'terminal.json'), { force: true });
        await fs.appendFile(path.join(traceDir,fileName), jsonLine(record), 'utf8');
        await fs.appendFile(path.join(traceDir,'events.jsonl'), jsonLine({ ...record, stream:fileName }), 'utf8');
      });
    }
    // Observers are transport-only. Trace persistence remains authoritative.
    // Never await an observer here: a stalled UI/A2A progress projection must
    // not strand the run between a persisted plan and its tool dispatch.
    try {
      const notification = onRecord?.({ ...record, stream: fileName });
      if (notification && typeof notification.then === 'function') void notification.catch(() => {});
    } catch {}
    return record;
  }

  // New optional telemetry observations use the existing best-effort observer
  // path without starting a detachable file append. No delayed write can erase
  // terminal.json after the owning diagnostics flush has completed.
  function observeOptional(type, payload = {}) {
    const record = {ts:clock(),runId:resolvedRunId,sessionId:sessionId || null,type,payload:compactTracePayload(payload),stream:type === 'model' ? 'model.jsonl' : 'events-stream.jsonl'};
    try { const pending=onRecord?.(record); pending?.catch?.(()=>{}); } catch {}
    return record;
  }

  async function event(type, payload = {}) {
    return append('events-stream.jsonl', { type, payload });
  }

  async function router(payload = {}) {
    return append('router.jsonl', { type: 'router', payload });
  }

  async function memory(payload = {}) {
    return append('memory.jsonl', { type: 'memory', payload });
  }

  async function model(payload = {}) {
    return append('model.jsonl', { type: 'model', payload });
  }

  async function tool(payload = {}) {
    return append('tool-calls.jsonl', { type: 'tool', payload });
  }

  async function toolStart(payload = {}) {
    const activityId = safeId(payload.activityId || `tool-${++toolSequence}-${randomUUID().slice(0, 8)}`);
    return tool({ ...payload, activityId, phase: 'start' });
  }

  async function toolEnd(payload = {}) {
    return tool({ ...payload, phase: 'result' });
  }

  async function verifier(payload = {}) {
    return append('verifier.jsonl', { type: 'verifier', payload });
  }

  async function artifact(name, content, { encoding = 'utf8' } = {}) {
    const cleanName = safeId(name);
    if (cleanName === '.' || cleanName === '..') throw new Error('trace_artifact_invalid');
    const filePath = path.join(traceDir, 'artifacts', cleanName);
    if (db) {
      await append('events-stream.jsonl', { type:'artifact', payload:{name:cleanName,path:filePath} },
        { name:cleanName,bytes:Buffer.from(content,encoding) });
      return filePath;
    }
    await fs.mkdir(rootDir, { recursive: true });
    await withWriter(async () => {
      await ensureDir();
      await fs.rm(path.join(traceDir, 'terminal.json'), { force: true });
      await fs.writeFile(filePath, content, encoding);
    });
    await event('artifact', { name: cleanName, path: filePath });
    return filePath;
  }

  return {
    deferDiagnostic,
    flushDiagnostics,
    observeOptional,
    rootDir,
    runId: resolvedRunId,
    sessionId: sessionId || null,
    conversationId: conversationId || null,
    traceDir,
    event,
    router,
    memory,
    model,
    tool,
    toolStart,
    toolEnd,
    verifier,
    artifact,
    outputStream: db ? file => db.outputStream(file) : undefined,
    async persistResult(resultPath,result) {
      if (path.dirname(path.resolve(resultPath)) !== path.resolve(traceDir,'artifacts')) throw new Error('trace_artifact_invalid');
      const bytes = Buffer.from(JSON.stringify(result,null,2)+'\n');
      if (db) return db.write(traceDir,{artifact:{name:path.basename(resultPath),bytes}});
      await ensureDir();
      await fs.writeFile(resultPath,bytes);
    },
    async terminal() {
      await flushDiagnostics();
      if (db) return db.write(traceDir,{terminal:{terminal:true,ts:clock()}});
      await fs.mkdir(rootDir, { recursive: true });
      await withWriter(async () => {
        await ensureDir();
        await fs.writeFile(path.join(traceDir, 'terminal.json'), JSON.stringify({ terminal: true, ts: clock() }));
      });
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rootDir = process.argv[2] || process.cwd();
  const logger = createTraceLogger({ rootDir, runId: process.argv[3] || 'manual-smoke' });
  await logger.event('smoke', { ok: true });
  await logger.tool({ tool: 'manual', ok: true, stdout: 'hello trace' });
  console.log(JSON.stringify({ runId: logger.runId, traceDir: logger.traceDir }, null, 2));
}
