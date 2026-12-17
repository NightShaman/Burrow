import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, createHash } from 'node:crypto';
import { operationalTelemetry } from './operational-telemetry.mjs';

// Volatile fallback for diagnostics without a collector. Never persist payloads.
const scope = new AsyncLocalStorage();
const history = new Map();
const phases = new Set('admit dispatch provider persist sync generate resolve deliver schedule connect authorize recover execute publish'.split(' '));
export const modScope = () => scope.getStore();
export const readModOperations = id => ({ operations: (history.get(id) || []).map(item => ({ ...item })) });
const hex = n => randomBytes(n).toString('hex');
const keys = ['turnId','inputId','conversationId'];
function correlation(ids = {}) {
  const tags = {};
  for (const key of keys) {
    const id = ids?.[key];
    if (typeof id === 'string' && id.length && id.length <= 256) tags[key] = createHash('sha256').update(id).digest('hex').slice(0,32);
  }
  return tags;
}
function start(modId, phase, ids, parent, duration) {
  if (typeof modId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(modId)) return;
  const tags = correlation(ids);
  const rows = history.get(modId) || [];
  let upstream = parent?.modId === modId ? parent : undefined;
  if (phase === 'conversation.dispatch' && tags.turnId) {
    // A queued cast member can be pumped by a different turn's completion.
    const admission = rows.find(row => row.phase === 'conversation.claim' && row.turnId === tags.turnId);
    if (upstream?.phase !== 'conversation.admission') upstream = admission;
  }
  if (phase.startsWith('browser.')) {
    // Browser reports cannot establish authoritative parents or influence server work.
    const match = rows.find(row => row.phase.startsWith('conversation.') &&
      (tags.turnId ? tags.turnId === row.turnId : tags.inputId && tags.inputId === row.inputId));
    if (match) upstream = match;
  }
  const started = performance.now();
  const item = { modId, phase, traceId: upstream?.traceId || hex(16), operationId: hex(8), ...tags };
  if (upstream) item.parentId = upstream.operationId;
  let span;
  operationalTelemetry('mod-start', { ...item, durationMs: duration, accept(value) {
    span = value;
    const ctx = span.spanContext();
    item.traceId = ctx.traceId;
    item.operationId = ctx.spanId;
  }});
  return { item, finish(status) {
    const elapsedMs = duration ?? Math.round(performance.now() - started);
    const row = { ...item, status, elapsedMs, at: new Date().toISOString() };
    const recent = history.get(modId) || [];
    // Keep streaming tokens from displacing the whole incident.
    if (phase === 'conversation.streaming' && status === 'ok' && recent[0]?.turnId === row.turnId && recent[0]?.phase === phase && recent[0].status === status) recent.shift();
    recent.unshift(row);
    if (recent.length > 128) recent.length = 128;
    history.delete(modId);
    history.set(modId, recent);
    if (history.size > 256) history.delete(history.keys().next().value);
    try { span?.setAttribute('burrow.mod.outcome',status); if (status === 'error') span?.setStatus({code:2}); } catch {}
    try { span?.end(); } catch {}
    operationalTelemetry('mod-finish', { modId, phase, status, durationMs:elapsedMs });
  }};
}
export function recordMod(modId, phase, status, ids, parent = modScope(), duration = 0) {
  try { start(modId, phase, ids, parent, duration)?.finish(status); } catch {}
}
export function childObservation(modId, message, parent) {
  if (!phases.has(message.phase) || !['ok','error'].includes(message.status) || !Number.isSafeInteger(message.duration) || message.duration < 0) return;
  recordMod(modId, `internal.${message.phase}`, message.status, {}, parent, message.duration);
}
export async function observeMod(modId, phase, fn, ids, parent = modScope()) {
  let op;
  try { op = start(modId,phase,ids,parent); } catch {}
  if (!op) return fn();
  let status = 'error';
  try {
    const result = await scope.run(op.item,fn);
    status = 'ok';
    try { if (result?.ok === false || (typeof result?.status === 'number' && result.status >= 400)) status = 'error'; } catch {}
    return result;
  } finally { try { op.finish(status); } catch {} }
}
