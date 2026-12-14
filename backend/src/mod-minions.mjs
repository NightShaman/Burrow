import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createBackgroundLifecycle } from './background-lifecycle.mjs';
import { boundaryDiagnostic } from './diagnostic-boundary.mjs';

export const MOD_MINION_HARNESSES = Object.freeze(['burrow', 'codex', 'claude', 'gemini', 'antigravity']);

const TERMINAL = new Set(['succeeded', 'failed', 'interrupted', 'cancelled']);
const EXECUTION_ERRORS = new Set([
  'prompt_context_over_budget', 'request_body_too_large',
  'mod_minion_selection_unavailable', 'mod_minion_execution_host_unavailable',
  'mod_minion_reasoning_effort_unsupported', 'mod_minion_service_identity_store_required',
  'mod_minion_session_identity_mismatch', 'mod_minion_runtime_dependencies_required',
]);
function executionFailureCode(error) {
  if (EXECUTION_ERRORS.has(error?.message)) return error.message;
  const diagnostic = boundaryDiagnostic(error, 'mod_minion_execute');
  return diagnostic.errorCode === 'operation_failed' ? 'mod_minion_execution_failed' : diagnostic.errorCode;
}

export function publicMinionJob(job) {
  const payload = job.payload || {};
  return {
    id: job.id, status: job.status, harness: payload.harness,
    connectionId: payload.connectionId, model: payload.model,
    reasoningEffort: payload.reasoningEffort ?? null,
    executionHostId: payload.executionHostId || 'local', target: payload.target,
    createdAt: job.createdAt, updatedAt: job.updatedAt,
    startedAt: job.startedAt, completedAt: job.completedAt,
    result: job.result ?? null, error: job.error ?? null,
  };
}

export function createModMinionDispatcher({ store, resolveCatalog, execute, getHosts = () => [], maxConcurrent = null, logger = console } = {}) {
  if (!store || typeof resolveCatalog !== 'function' || typeof execute !== 'function') {
    throw new Error('mod_minion_dispatcher_dependencies_required');
  }
  if (maxConcurrent !== null && (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)) {
    throw new Error('mod_minion_concurrency_invalid');
  }
  // No new implicit worker cap: deployments may explicitly bound admission;
  // provider quota and the existing harness policies remain authoritative.
  const concurrency = maxConcurrent ?? Infinity;
  const lifecycle = createBackgroundLifecycle({ name: 'mod_minion_dispatcher', logger });
  const queue = [];
  const active = new Map();
  const drainFailures = [];
  let running = 0;
  let creating = 0;
  // One recovery slot per worker. Without a configured execution cap, only
  // allow one new worker alongside one retry while storage is degraded.
  // Already admitted workers keep ownership; no detached retry queue.
  const recoverySlots = maxConcurrent ?? 1;
  const reconciling = new Set();
  const settling = new Map();
  const backpressured = () => (reconciling.size > 0 || settling.size > 0) &&
    running + creating + queue.length + settling.size >= 2 * recoverySlots;

  function deliverHint(host, event) {
    return lifecycle.track(async () => {
      // A particular failed notification is retryable. Never poll job status;
      // a replacement host performs its own durable receipt reconciliation.
      for (let attempt = 0; ; attempt++) {
        if (lifecycle.stopped || !host.isAvailable()) return;
        try { await host.invoke('minion-completion', event); return; }
        catch (error) {
          if (lifecycle.stopped || !host.isAvailable()) return;
          lifecycle.reportFailure(error, 'completion_delivery');
          const wait = Math.min(30_000, 100 * 2 ** Math.min(attempt, 9));
          await delay(wait, undefined, { signal: lifecycle.signal }).catch(() => {});
        }
      }
    }, 'completion_hint');
  }
  function notify(job) {
    if (!job || !TERMINAL.has(job.status) || lifecycle.stopped) return;
    for (const {ownerModId,host} of getHosts()) {
      if (ownerModId === job.ownerModId && host?.hasMinionCompletionHandler && host.isAvailable()) {
        // Never await a callback from a capability the same mod is waiting on.
        void deliverHint(host, { jobId: job.id }).catch(() => {});
      }
    }
  }

  // Stay inside the tracked worker through reconciliation. A lost write
  // acknowledgement is not permission to execute again or replace a winner.
  async function finishClaim(claim, controller, outcome) {
    const failure = 'mod_minion_terminal_persistence_failed';
    let unreadableResult = false;
    for (let attempt = 0; ; attempt++) {
      const draining = lifecycle.stopped;
      if (attempt) {
        let current;
        try { current = await store.getOwned(claim.ownerModId, claim.id); }
        catch {
          if (draining) throw new Error(failure);
          await waitForStore(attempt);
          continue;
        }
        if (!current || current.id !== claim.id || current.ownerModId !== claim.ownerModId ||
            current.idempotencyKey !== claim.idempotencyKey) throw new Error(failure);
        if (TERMINAL.has(current.status)) return current;
        if (current.status !== 'running') throw new Error(failure);
      }
      const terminal = lifecycle.stopped ? { ...outcome, status: 'interrupted', error: 'service_shutdown' }
        : controller.signal.aborted ? { ...outcome, status: 'cancelled', error: 'cancelled' } : outcome;
      try {
        const saved = await store.complete(claim.id, unreadableResult
          ? { status: terminal.status === 'succeeded' ? 'failed' : terminal.status, error: failure }
          : terminal, claim);
        if (saved) return saved;
      } catch (error) {
        // A SQLSTATE or message cannot attribute an error to this result.
        if (store.isResultEncodingFailure?.(error)) unreadableResult = true;
      }
      if (attempt && draining) throw new Error(failure);
      if (!attempt && !lifecycle.stopped) {
        lifecycle.reportFailure(new Error(failure), 'terminal_reconciliation');
        reconciling.add(claim.id);
        launch();
      }
      if (attempt) await waitForStore(attempt);
    }
  }

  async function waitForStore(attempt) {
    const wait = Math.min(30_000, 100 * 2 ** Math.min(attempt - 1, 9));
    await delay(wait, undefined, { signal: lifecycle.signal }).catch(() => {});
  }

  // A recovered worker is still tracked, but may have lent its execution
  // slot to another job. Reserve it again before entering the harness.
  const readyClaims = new Map();
  function reserveExecution(id, signal) {
    if (signal.aborted) return;
    return new Promise(resolve => {
      const resume = () => {
        signal.removeEventListener('abort', resume);
        readyClaims.delete(id);
        if (!signal.aborted) reconciling.delete(id);
        resolve();
      };
      signal.addEventListener('abort', resume, { once: true });
      readyClaims.set(id, resume);
      launch();
    });
  }

  // Take a queued cancellation out of circulation before yielding. Concurrent
  // callers and an aborted claimant share one tracked CAS and one owner hint.
  function finishQueued(job) {
    if (settling.has(job.id)) return settling.get(job.id);
    const index = queue.findIndex(candidate => candidate.id === job.id);
    if (index !== -1) queue.splice(index, 1);
    const work = lifecycle.track(async () => {
      let uncertain = false, drainRetries = 0;
      const failure = new Error('mod_minion_queued_persistence_failed');
      try {
        for (let attempt = 0; ; attempt++) {
          const draining = lifecycle.stopped;
          const outcome = draining ? { status: 'interrupted', error: 'service_shutdown' }
            : { status: 'cancelled', error: 'cancelled' };
          try {
            if (uncertain) {
              const row = await store.getOwned(job.ownerModId, job.id);
              if (!row || row.id !== job.id || row.ownerModId !== job.ownerModId ||
                  row.idempotencyKey !== job.idempotencyKey) throw failure;
              if (row.status !== 'queued') {
                if (row.status === 'cancelled' && row.startedAt == null) notify(row);
                return row;
              }
            }
            const saved = await store.completeQueued(job.id, outcome, job);
            if (!saved && uncertain) throw failure; // late commit or competing claim
            notify(saved);
            return saved;
          } catch {
            uncertain = true;
            if (!attempt) lifecycle.reportFailure(failure, 'queued_reconciliation');
            if (draining && ++drainRetries > 2) throw failure;
            if (attempt && !draining) await waitForStore(attempt);
          }
        }
      } finally { settling.delete(job.id); }
    }, 'queued-terminal');
    settling.set(job.id, work);
    return work;
  }

  // Called exactly once per tracked worker, strictly before execute(). A
  // repeated queued CAS serializes with a late first commit. A miss only
  // recovers this worker's own token, never an arbitrary running receipt.
  async function acquireClaim(job, controller) {
    const identity = { ownerModId: job.ownerModId, idempotencyKey: job.idempotencyKey, claimToken: randomUUID() };
    const signal = AbortSignal.any([controller.signal, lifecycle.signal]);
    for (let attempt = 0; ; attempt++) {
      const draining = lifecycle.stopped;
      try {
        let claimed;
        if (signal.aborted) {
          const current = await finishQueued(job);
          if (TERMINAL.has(current?.status)) return null;
        } else {
          claimed = await store.markRunning(job.id, identity);
        }
        if (!claimed && attempt) claimed = await store.readClaim(job.id, identity);
        if (!claimed) return null;
        if (attempt && !signal.aborted) {
          await reserveExecution(job.id, signal);
          claimed = await store.readClaim(job.id, identity);
          if (!claimed) return null;
        }
        return { ...claimed, claimToken: identity.claimToken };
      } catch {
        const failure = new Error('mod_minion_claim_persistence_failed');
        if (draining) throw failure;
        if (!attempt) lifecycle.reportFailure(failure, 'claim_reconciliation');
        reconciling.add(job.id);
        launch();
        await waitForStore(attempt + 1);
      }
    }
  }

  async function run(job) {
    const controller = new AbortController();
    active.set(job.id, controller);
    try {
      const claimed = await acquireClaim(job, controller);
      if (!claimed) return;
      if (lifecycle.stopped || controller.signal.aborted) {
        const completed = await finishClaim(claimed, controller, { status: lifecycle.stopped ? 'interrupted' : 'cancelled',
          error: lifecycle.stopped ? 'service_shutdown' : 'cancelled' });
        notify(completed);
        return;
      }
      let result;
      let executionError;
      try {
        result = await execute(claimed.payload, {
          signal: AbortSignal.any([controller.signal, lifecycle.signal]),
          jobId: job.id, ownerModId: claimed.ownerModId, idempotencyKey: claimed.idempotencyKey,
          ...(claimed.payload.callingThreadEvidenceRef ? { claimToken: claimed.claimToken } : {}),
        });
      } catch (error) {
        executionError = error;
      }
      const completed = await finishClaim(claimed, controller, {
        status: !executionError && result?.ok === true ? 'succeeded' : 'failed',
        result: result ?? null, error: executionError ? executionFailureCode(executionError) : null,
      });
      notify(completed);
    } finally {
      active.delete(job.id);
    }
  }

  function launch() {
    while (!lifecycle.stopped && readyClaims.size && running - reconciling.size < concurrency) {
      readyClaims.values().next().value();
    }
    const capacity = reconciling.size
      ? recoverySlots + Math.min(recoverySlots, reconciling.size) : concurrency;
    while (!lifecycle.stopped && running < capacity && queue.length) {
      const job = queue.shift();
      running += 1;
      const work = lifecycle.track(() => run(job), 'dispatch');
      // Both settlements are handled: .finally() on a detached rejection would
      // create a second unhandled promise during database outages.
      const release = () => {
        reconciling.delete(job.id);
        running -= 1;
        launch();
      };
      void work.then(release, error => { drainFailures.push(error); release(); });
    }
  }

  function stop() {
    if (lifecycle.stopped) return;
    lifecycle.stop(new Error('service_shutdown'));
    for (const controller of active.values()) controller.abort(new Error('service_shutdown'));
    for (const job of queue.splice(0)) {
      const work = finishQueued(job);
      void work.then(undefined, error => { drainFailures.push(error); });
    }
  }

  return Object.freeze({
    supportsCallingThreadEvidence: execute.supportsCallingThreadEvidence === true,
    catalog: input => resolveCatalog(input),
    async submit({ ownerModId, idempotencyKey, payload }) {
      if (lifecycle.stopped) throw new Error('mod_minion_dispatcher_stopped');
      // The persisted owner/key identity is authoritative. A completed retry
      // must remain readable after its provider or host was removed.
      const existing = await store.getByKey(ownerModId, idempotencyKey);
      if (existing) {
        if (store.assertSamePayload) store.assertSamePayload(existing, payload);
        else if (!isDeepStrictEqual(existing.payload, payload)) throw new Error('mod_minion_idempotency_conflict');
        return { job: publicMinionJob(existing), replayed: true };
      }
      if (Object.hasOwn(payload, 'callingThreadEvidenceRef') && execute.supportsCallingThreadEvidence !== true) throw new Error('mod_calling_thread_evidence_unavailable');
      return lifecycle.track(async () => {
        const current = await resolveCatalog({ executionHostIds: [payload.executionHostId] });
        const eligible = await execute.validate?.(payload, current);
        if (eligible === false) throw new Error('mod_minion_selection_unavailable');
        // Reserve before the asynchronous insert. Existing-key reads above
        // still work under pressure; rejected jobs have no durable receipt.
        if (backpressured()) throw new Error('mod_minion_reconciliation_busy');
        let created;
        creating += 1;
        try { created = await store.create({ ownerModId, idempotencyKey, payload }); }
        finally { creating -= 1; }
        if (!created.replayed) {
          if (lifecycle.stopped) {
            const interrupted = await finishQueued(created.job);
            return { job: publicMinionJob(interrupted || created.job), replayed: false };
          }
          queue.push(created.job);
          launch();
        }
        return { job: publicMinionJob(created.job), replayed: created.replayed };
      }, 'admission');
    },
    async read(owner, id) {
      const job = await store.getOwned(owner, id);
      return job ? publicMinionJob(job) : null;
    },
    reconcile(host) {
      if (host?.hasMinionCompletionHandler && host.isAvailable()) void deliverHint(host, { jobId: null }).catch(() => {});
    },
    async cancel(owner, id) {
      if (lifecycle.stopped) throw new Error('mod_minion_dispatcher_stopped');
      return lifecycle.track(async () => {
        const job = await store.getOwned(owner, id);
        if (!job || TERMINAL.has(job.status)) return job ? publicMinionJob(job) : null;
        active.get(id)?.abort(new Error('cancelled'));
        const receipt = job.status === 'queued' ? await finishQueued(job) : null;
        const current = receipt || await store.getOwned(owner, id);
        return current ? publicMinionJob(current) : null;
      }, 'cancel');
    },
    stop,
    async close() {
      stop();
      await lifecycle.close();
      if (drainFailures.length) throw new AggregateError(drainFailures, 'mod_minion_dispatcher_drain_failed');
    },
    health: () => ({ ...lifecycle.health(), active: running - reconciling.size, queued: queue.length,
      reconciling: reconciling.size, backpressured: backpressured() }),
  });
}
