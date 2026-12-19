import { operationalTelemetry } from './operational-telemetry.mjs';
import { performance } from 'node:perf_hooks';
const queueStates = new WeakMap();

function statesFor(queues) {
  let states = queueStates.get(queues);
  if (!states) { states = new Map(); queueStates.set(queues, states); }
  return states;
}

function stateFor(queues, key) {
  const states = statesFor(queues);
  let state = states.get(key);
  if (!state) { state = { generation: 0, barrier: null }; states.set(key, state); }
  return state;
}

function supersededError() {
  return Object.assign(new Error('session_admission_superseded'), { statusCode: 409 });
}

// Begin a reset generation before cancelling active work. Existing queued
// admissions retain their old generation and fail before their operation can
// start. New admissions queue behind this barrier until the durable reset has
// rotated conversation ownership.
export function beginSessionAdmissionSupersession(queues, key, { idleOnly = false } = {}) {
  const state = stateFor(queues, key);
  // Conditional deletion cannot cancel work before validating the UUID.
  if (idleOnly && (state.barrier || queues.has(key) || state.executing)) throw Object.assign(new Error("session_delete_busy"), { statusCode: 409 });
  if (state.barrier) throw Object.assign(new Error('session_reset_in_progress'), { statusCode: 409 });
  state.generation += 1;
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  const token = { queues, key, generation: state.generation, promise, release };
  state.barrier = token;
  queues.set(key, promise);
  return token;
}

export function finishSessionAdmissionSupersession(token) {
  if (!token?.queues || typeof token.release !== 'function') return false;
  const states = statesFor(token.queues);
  const state = states.get(token.key);
  if (!state || state.barrier !== token || state.generation !== token.generation) return false;
  state.barrier = null;
  token.release();
  if (token.queues.get(token.key) === token.promise) token.queues.delete(token.key);
  return true;
}

// Cancellation removes admission, not an already-running operation. The queue
// tail still waits for predecessors so later turns cannot leapfrog live work.
export function serializeSessionAdmission(queues, key, operation, signal = null, { cancellationGraceMs = null, onCancellationDeadline = null } = {}) {
  signal?.throwIfAborted();
  const state = stateFor(queues, key);
  const generation = state.generation;
  const previous = queues.get(key) || Promise.resolve();
  // A grace period is opt-in, and release requires an affirmative durable fence.
  // In particular Number(null) must not turn the default into a zero-ms release.
  const hasDeadline = typeof cancellationGraceMs === 'number'
    && Number.isFinite(cancellationGraceMs) && cancellationGraceMs >= 0
    && typeof onCancellationDeadline === 'function';
  const operationToken = {}; // private pairing identity, never a metric label
  let admitted = false, overdue = false, overdueAt = null;
  let onAbort;
  let timer = null;
  let deadlineReject;
  const deadline = new Promise((_, reject) => { deadlineReject = reject; });
  const releaseDeadline = async () => {
    overdue = true; overdueAt = performance.now();
    operationalTelemetry('run-drain-overdue', { operationToken, outcome:'deadline_exceeded', durationMs:cancellationGraceMs });
    try {
      const fenced = await onCancellationDeadline?.();
      if (fenced !== true && fenced?.ok !== true) return;
      deadlineReject(signal?.reason || new Error('agent_cancellation_deadline_exceeded'));
    } catch {
      // Keep the lane occupied when durable fencing fails. Releasing it would
      // permit concurrent work while the cancelled execution can still commit.
    }
  };
  const cancelled = new Promise((_, reject) => {
    onAbort = () => {
      if (!admitted) return reject(signal.reason || new Error('agent_stopped'));
      if (hasDeadline && timer === null) {
        timer = setTimeout(() => { void releaseDeadline(); }, Number(cancellationGraceMs));
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const execution = previous.catch(() => {}).then(() => {
    signal?.throwIfAborted();
    if (stateFor(queues, key).generation !== generation) throw supersededError();
    admitted = true;
    // Count detached work until it drains, even after reset releases the queue.
    state.executing = (state.executing || 0) + 1;
    return operation();
  });
  const observeDrain = () => { if (admitted) state.executing--; if (overdue) { overdue = false; operationalTelemetry('run-drain-overdue',{ operationToken, outcome:'drained',durationMs:Math.max(0,performance.now()-overdueAt) }); } };
  execution.then(observeDrain,observeDrain);
  const current = hasDeadline
    ? Promise.race([execution, deadline])
    : execution;
  queues.set(key, current);
  const cleanup = () => {
    signal?.removeEventListener('abort', onAbort);
    if (timer !== null) clearTimeout(timer);
    if (queues.get(key) === current) queues.delete(key);
  };
  current.then(cleanup, cleanup);
  // A rejecting internal deadline may not be selected when an unbounded caller
  // uses this helper; observe it independently to avoid latent rejections.
  deadline.catch(() => {});
  // Always retain a rejection observer for an execution detached by its
  // cancellation deadline. Late work may finish, but it cannot poison process
  // state with an unhandled rejection or keep this admission lane occupied.
  execution.catch(() => {});
  return signal ? Promise.race([current, cancelled]) : current;
}
