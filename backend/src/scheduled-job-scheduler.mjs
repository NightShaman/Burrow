import { runGlobalPrompt } from './global-scheduled-prompt.mjs';
import { createBackgroundLifecycle } from './background-lifecycle.mjs';
import { classifyRuntimeOutcome } from './runtime-outcome.mjs';

const applicationSchedulers = new WeakMap();
export function scheduledJobSchedulerForStores(stores) { return stores ? applicationSchedulers.get(stores) || null : null; }

function boundedResult(result = {}) {
  return {
    answerText: String(result.answerText || '') || null,
    blockers: Array.isArray(result.blockers) ? result.blockers.slice(0, 20) : [],
    verification: result.verification ? { required: Boolean(result.verification.required), ok: result.verification.ok ?? null, reason: result.verification.reason || null } : null,
    completionEvidence: result.completionEvidence || null,
  };
}

export function createScheduledJobScheduler({ storeFactory, closeStore: closeStoreOverride, resolveAgentRuntime, rootDir, stores = null, executeTurn, executeGroupTurn = null, executeTask = null, createRunId, telemetry = null, intervalMs = 30_000, retryDelayMs = intervalMs, activeOwnerModIds = () => [], clock = () => new Date().toISOString() } = {}) {
  if (typeof storeFactory !== 'function' || typeof resolveAgentRuntime !== 'function' || typeof executeTurn !== 'function' || typeof createRunId !== 'function') throw new Error('scheduled_job_scheduler_dependencies_required');
  const lifecycle = createBackgroundLifecycle({ name: 'scheduled_job_scheduler', clock });
  const active = new Map(), receipts = new Map(), callbackOwners = new Map();
  const availableOwners = () => { const owners = activeOwnerModIds(); return Array.isArray(owners) ? owners : []; };
  const ownerAvailable = (job) => !job.ownerModId || availableOwners().includes(job.ownerModId);
  const openStore = () => Promise.resolve(storeFactory());
  const closeStore = async (store) => { if (typeof closeStoreOverride === 'function') return closeStoreOverride(store); await store.close(); };
  let timer = null, receiptTimer = null, closing = null;
  let ticking = false;
  let retryAt = 0;
  let failureCount = 0;
  let lastFailure = null;
  function reportFailure(error, phase, run = null) {
    failureCount += 1;
    lastFailure = { at: clock(), phase, runId: run?.id || null, error: String(error?.message || error).slice(0, 2000) };
    console.error('scheduled_job_scheduler_failure', JSON.stringify(lastFailure));
  }
  async function writeReceipt(receipt) {
    receipt.writing ||= (async () => {
      let store;
      try {
        receipt.terminal ??= await receipt.resolveTerminal();
        store = await openStore();
        if (store.stageRunResult) await store.stageRunResult(receipt.run.id, receipt.terminal);
        const completed = await store.completeRun(receipt.run.id, receipt.terminal);
        receipts.delete(receipt.run.id); // authoritative terminal (or deleted occurrence)
        return { completed };
      } catch (error) {
        if (error?.message === 'scheduled_job_receipt_fenced') { receipts.delete(receipt.run.id); return { completed: null }; }
        reportFailure(error, 'receipt_persistence', receipt.run);
        return null;
      } finally {
        if (store) try { await closeStore(store); } catch (error) { reportFailure(error, 'receipt_store_close', receipt.run); }
      }
    })().finally(() => { receipt.writing = null; });
    return receipt.writing;
  }
  async function flushReceipts(jobId) {
    for (const receipt of receipts.values()) {
      if (jobId === undefined || receipt.jobId === jobId) await writeReceipt(receipt);
    }
  }
  function scheduleReceiptRetry() {
    if (receiptTimer || lifecycle.stopped || !receipts.size) return;
    receiptTimer = setTimeout(() => {
      receiptTimer = null;
      if (!lifecycle.stopped) void lifecycle.track(() => flushReceipts(), 'receipt_retry').finally(scheduleReceiptRetry).catch(() => {});
    }, Math.max(1, retryDelayMs));
    receiptTimer.unref?.();
  }
  async function persistOutcome(job, run, terminal, resolveTerminal = null) {
    // Preserve the first terminal outcome independently of execution ownership.
    const receipt = { jobId: job.id, run, terminal, resolveTerminal, writing: null };
    receipts.set(run.id, receipt);
    const saved = await writeReceipt(receipt) || await writeReceipt(receipt);
    if (saved) return saved.completed;
    reportFailure(new Error('scheduled_job_receipt_persistence_failed'), 'receipt_reconciliation', run);
    scheduleReceiptRetry();
    return run;
  }
  async function prepareModCallbacks(ownerModId, host, registrations, isLoaded) {
    const store = await openStore();
    try { for (const { id, ...input } of registrations) await store.registerCallback(ownerModId, { ...input, callbackId: id }); }
    finally { await closeStore(store); }
    const registration = { host, ids: new Set(registrations.map(value => value.id)), isLoaded };
    return () => {
      const previous = callbackOwners.get(ownerModId);
      callbackOwners.set(ownerModId, registration);
      for (const record of active.values()) if (previous && record.callbackRegistration === previous) record.controller.abort('scheduled_job_registration_replaced');
      return () => {
        if (callbackOwners.get(ownerModId) === registration) callbackOwners.delete(ownerModId);
        for (const record of active.values()) if (record.callbackRegistration === registration) record.controller.abort('scheduled_job_owner_inactive');
      };
    };
  }
  const callbackRegistrationFor = (job, registrations = callbackOwners) => job.jobKind === 'mod_callback' ? registrations.get(job.ownerModId) || null : null;
  function launch(job, run, callbackRegistration) {
    let admit;
    const admission = job.jobKind === 'task' ? new Promise(resolve => { admit = resolve; }) : null;
    void lifecycle.track(() => dispatch(job, run, admit, callbackRegistration), 'dispatch').catch(error => { admit?.({ ok: false, error: String(error?.message || error), job, run }); reportFailure(error, 'failure_persistence', run); });
    return admission;
  }
  function timerTick() {
    if (Date.now() < retryAt) return;
    void tick().then(() => { retryAt = 0; }, error => {
      retryAt = Date.now() + Math.max(1, retryDelayMs);
      reportFailure(error, 'tick');
    });
  }

  function sendPrivate(job, agentRuntime, runId, boundaryId, signal, validateSessionAdmission = null) {
    return executeTurn({
      body: { message: job.prompt, sessionId: job.sessionId, runId, abortSignal: signal, ...(job.modelConnectionId ? { modelConnectionId: job.modelConnectionId, model: job.model } : {}) },
      validateSessionAdmission,
      contextBoundary: job.contextMode === 'fresh' ? { key: `scheduled:${boundaryId}`, resetHistory: true } : null,
      rootDir,
      stores,
      agentRuntime,
      resolveAgentRuntime,
      turnSource: 'scheduled',
      telemetry,
      runSource: 'scheduled',
    });
  }

  async function dispatch(job, run, admit = null, callbackRegistration = null) {
    const controller = new AbortController();
    const global = job.jobKind === 'global_prompt';
    const runId = global || job.jobKind === 'mod_callback' ? null : createRunId({ sessionId: job.sessionId, prefix: 'scheduled' });
    const record = { global, callbackRegistration, ownerModId: job.ownerModId, jobId: job.id, runId: run.id, chatRunId: runId, controller, startedAt: clock() };
    active.set(run.id, record);
    let taskAdmitted = false, retryTaskReceipt = null;
    const taskTerminal = result => {
      if (!result) throw new Error('scheduled_task_completion_required');
      const outcome = classifyRuntimeOutcome(result);
      return { ...outcome, runId, dispatchedAt: record.startedAt, traceDir: result.traceDir || null, decision: result.decision || null, error: outcome.ok ? null : result.error || result.decision || outcome.status, result: boundedResult(result) };
    };
    try {
      if (lifecycle.stopped) controller.abort(lifecycle.signal.reason);
      controller.signal.throwIfAborted();
      if (!ownerAvailable(job)) throw new Error('scheduled_job_owner_inactive');
      if (job.jobKind === 'mod_callback') {
        const store = await openStore();
        let current;
        try {
          await store.markDispatched?.(run.id, { at: record.startedAt });
          current = await store.getOwnedJob(job.ownerModId, job.id);
        }
        finally { await closeStore(store); }
        controller.signal.throwIfAborted();
        if (!current?.enabled || current.jobKind !== 'mod_callback' || current.callbackId !== job.callbackId) throw new Error('scheduled_job_callback_disabled_or_changed');
        const valid = () => callbackRegistration && callbackOwners.get(job.ownerModId) === callbackRegistration && callbackRegistration.isLoaded() && callbackRegistration.host.isAvailable() && callbackRegistration.ids.has(job.callbackId);
        if (!valid() || !ownerAvailable(job)) throw new Error('scheduled_job_callback_unavailable');
        // Invoke immediately after the last durable enabled/identity and loaded
        // registration checks. Host admission fences unload/disable transitions.
        const result = await callbackRegistration.host.invoke(`scheduled-callback:${job.callbackId}`, { jobId: job.id, scheduledRunId: run.id, scheduledFor: run.scheduledFor }, { abortSignal: controller.signal });
        controller.signal.throwIfAborted();
        if (result?.ok === false) throw new Error(result.error || 'scheduled_job_callback_failed');
        await persistOutcome(job, run, { status: 'completed', ok: true, dispatchedAt: record.startedAt, result: { callbackId: job.callbackId } });
        return;
      }
      const grouped = job.groupChannelId != null;
      const validateSessionAdmission = job.sessionId?.startsWith('mod:') ? async () => {
        const store = await openStore();
        try {
          const owner = await store.validateModSessionTarget(job);
          if (!availableOwners().includes(owner)) throw new Error('scheduled_job_mod_session_invalid');
        } finally { await closeStore(store); }
      } : null;
      if (validateSessionAdmission) await validateSessionAdmission();
      const validate = async () => {
        const validationStore = await openStore();
        try {
          if (grouped) await validationStore.validateGroupTarget(job);
          await validationStore.validateModel(job);
        } finally { await closeStore(validationStore); }
      };
      if (grouped || job.jobKind !== 'task') await validate();
      if (lifecycle.stopped) controller.abort(lifecycle.signal.reason);
      controller.signal.throwIfAborted();
      if (!ownerAvailable(job)) throw new Error('scheduled_job_owner_inactive');
      if (global) {
        const store = await openStore();
        try {
          const { checkpointError, ...terminal } = await runGlobalPrompt({
            job, run, signal: controller.signal, registry: stores.agents, store, resolveAgentRuntime, createRunId,
            send: (agent, childId) => sendPrivate(job, agent, childId, childId, controller.signal),
          });
          if (checkpointError) reportFailure(checkpointError, 'global_target_checkpoint', run);
          record.finalizing = true;
          await persistOutcome(job, run, { ...terminal, dispatchedAt: record.startedAt });
        } finally { await closeStore(store); }
        return;
      }
      if (job.jobKind === 'task') {
        if (typeof executeTask !== 'function') throw new Error('scheduled_task_executor_required');
        const accepted = await executeTask(job.taskId, {
          scheduled: true, agentId: job.agentId, runId, scheduledRunId: run.id, validate,
          extraInstructions: job.extraInstructions, abortSignal: controller.signal,
          onFinalizing: () => { record.finalizing = true; },
          onTerminalReceipt: retry => { retryTaskReceipt = retry; },
          modelConnectionId: job.modelConnectionId, model: job.model,
          onAdmitted: async () => {
            const store = await openStore();
            try { await store.markDispatched?.(run.id, { chatRunId: runId, at: record.startedAt }); } finally { await closeStore(store); }
          },
        });
        if (!accepted.ok) {
          const skipped = accepted.skipped === true;
          const terminal = await persistOutcome(job, run, { status: skipped ? 'skipped' : 'failed', ok: false, error: accepted.error });
          admit?.({ ok: skipped, skipped, reason: accepted.error, ...(skipped ? {} : { error: accepted.error }), job, run: terminal });
          return;
        }
        // Admission is not completion: trigger may respond now, but the durable
        // scheduler receipt remains running until this very task turn settles.
        taskAdmitted = true;
        admit?.({ ok: true, job, run: { ...run, runId, dispatchedAt: record.startedAt } });
        await persistOutcome(job, run, taskTerminal(await accepted.completion));
        return;
      }
      const dispatchStore = await openStore();
      try { await dispatchStore.markDispatched?.(run.id, { chatRunId: runId, at: record.startedAt }); } finally { await closeStore(dispatchStore); }
      let result;
      if (grouped) {
        controller.signal.throwIfAborted();
        if (!ownerAvailable(job)) throw new Error('scheduled_job_owner_inactive');
        if (typeof executeGroupTurn !== 'function') throw new Error('scheduled_job_group_executor_required');
        result = await executeGroupTurn({ job, runId, scheduledRunId: run.id, abortSignal: controller.signal });
      } else {
        const agentRuntime = await resolveAgentRuntime(job.agentId);
        if (lifecycle.stopped) controller.abort(lifecycle.signal.reason);
        controller.signal.throwIfAborted();
        if (!ownerAvailable(job)) throw new Error('scheduled_job_owner_inactive');
        if (validateSessionAdmission && agentRuntime.agentId !== job.agentId) throw new Error('scheduled_job_mod_session_invalid');
        result = await sendPrivate(job, agentRuntime, runId, run.id, controller.signal, validateSessionAdmission);
      }
      // A scheduled claim owns only its dispatched chat run; a different run's
      // success must never be staged as this claim's completed receipt.
      if (result.runId && result.runId !== runId) throw new Error('scheduled_job_chat_run_mismatch');
      const outcome = classifyRuntimeOutcome(result, { cancelled: controller.signal.aborted });
      const terminal = { ...outcome, runId, dispatchedAt: record.startedAt, traceDir: result.traceDir || null, decision: result.decision || null, error: outcome.ok ? null : (result.error || result.blockedReason || result.decision || outcome.status), result: boundedResult(result) };
      // Only the execution path above may classify its failure. No later
      // receipt-write error may replace this canonical result with a failure.
      await persistOutcome(job, run, terminal);
    } catch (error) {
      admit?.({ ok: false, error: String(error?.message || error), job, run });
      reportFailure(error, 'dispatch', run);
      // The task owns its terminal outcome. A persistence failure after admission
      // must remain reconcilable, not manufacture a new failed schedule outcome.
      if (taskAdmitted) {
        if (retryTaskReceipt) await persistOutcome(job, run, null, async () => taskTerminal(await retryTaskReceipt()));
        return;
      }
      await persistOutcome(job, run, { runId, dispatchedAt: record.startedAt, status: controller.signal.aborted ? 'cancelled' : 'failed', ok: false, error: String(error?.message || error), result: { answerText: null, blockers: [String(error?.message || error)], verification: null, completionEvidence: null } });
    } finally { active.delete(run.id); }
  }

  function tick() { return lifecycle.stopped ? Promise.resolve([]) : lifecycle.track(runTick); }
  async function runTick() {
    if (ticking || lifecycle.stopped) return [];
    ticking = true;
    try {
      await flushReceipts();
      const store = await openStore();
      let claims, registrations;
      try {
        if (lifecycle.stopped) return [];
        // Bind the occurrence before awaiting its durable claim. Replacement
        // may happen after SQL commits but before delivery; launch must never
        // rebind an already-claimed occurrence to the successor registration.
        registrations = new Map(callbackOwners);
        claims = await store.claimDueJobs({ at: clock(), activeOwnerModIds: availableOwners() });
      } finally { await closeStore(store); }
      for (const claim of claims) if (claim.run.status === 'running') launch(claim.job, claim.run, callbackRegistrationFor(claim.job, registrations));
      return claims;
    } finally { ticking = false; }
  }

  function trigger(jobId, options = {}) {
    if (lifecycle.stopped) return Promise.resolve({ ok: false, error: 'scheduled_job_scheduler_stopped' });
    return lifecycle.track(() => runTrigger(jobId, options), 'trigger');
  }
  async function runTrigger(jobId, { ownerModId, expectedAgentId } = {}) {
    let job; let run;
    const lookupStore = await openStore();
    try { job = ownerModId == null ? await lookupStore.getJob(jobId) : await lookupStore.getOwnedJob(ownerModId, jobId); }
    finally { await closeStore(lookupStore); }
    if (!job || (ownerModId === null && job.ownerModId !== null) ||
        (expectedAgentId !== undefined && job.agentId !== expectedAgentId)) return { ok: false, error: 'scheduled_job_not_found' };
    if (!ownerAvailable(job)) return { ok: false, error: 'scheduled_job_owner_inactive' };
    await flushReceipts(job.id);
    if (lifecycle.stopped) return { ok: false, error: 'scheduled_job_scheduler_stopped' };
    const store = await openStore();
    let callbackRegistration;
    try {
      callbackRegistration = callbackRegistrationFor(job);
      run = await store.createManualRun(job.id, { at: clock(), ownerModId, expectedAgentId, ownerAvailable });
      if (!run) return { ok: false, error: 'scheduled_job_not_found' };
      job = run.job || job;
      if (run.onceConsumed) return { ok: false, error: 'scheduled_job_once_consumed', job };
      if (run.overlap) return { ok: false, error: 'scheduled_job_already_running', job, run };
    } finally { await closeStore(store); }
    const admission = launch(job, run, callbackRegistration);
    return admission || { ok: true, job, run };
  }

  function cancel(runId, reason) {
    const record = active.get(runId);
    if (!record || record.finalizing || receipts.has(runId)) return false;
    record.controller.abort(reason || 'cancelled by operator');
    return true;
  }
  function start() { if (lifecycle.stopped) return Promise.resolve([]); if (!timer) { timer = setInterval(timerTick, intervalMs); timer.unref?.(); } return tick(); }
  function stop() {
    lifecycle.stop();
    if (timer) clearInterval(timer); timer = null;
    clearTimeout(receiptTimer); receiptTimer = null;
    for (const record of active.values()) record.controller.abort(lifecycle.signal.reason);
  }
  function close() { stop(); return closing ||= lifecycle.close().then(() => flushReceipts()); }
  const scheduler = { ownerAvailable, prepareModCallbacks, start, stop, close, tick, trigger, cancel, health: () => ({ stopped: lifecycle.stopped, pending: lifecycle.health().pending, terminalReceipts: receipts.size, failureCount, lastFailure: lastFailure && { ...lastFailure }, retryAt }), activeRuns: ({ global } = {}) => [...active.values()].filter(item => (global === undefined || item.global === global) && ownerAvailable(item)).map(({ controller, callbackRegistration, ownerModId, global: _global, ...record }) => ({ ...record, cancelled: controller.signal.aborted })) };
  if (stores) applicationSchedulers.set(stores, scheduler);
  return scheduler;
}
