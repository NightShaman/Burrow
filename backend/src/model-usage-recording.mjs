import { boundaryDiagnostic } from './diagnostic-boundary.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { configuredProviderId, ledgerUsageValues } from './model-adapters/provider-responsiveness.mjs';

export const MODEL_USAGE_RECORDER = Symbol('modelUsageRecorder');
export const MODEL_USAGE_AGENT = Symbol('modelUsageAgent');
const scope = new AsyncLocalStorage();
const observations = new AsyncLocalStorage();
const recoveryStates = new WeakMap();
export const currentModelUsage = () => scope.getStore();
export async function persistModelUsage(operation, stage = 'record', logger = console) {
  try { return await operation(); }
  catch (error) {
    try { logger?.warn?.('model_usage_persistence_failed', boundaryDiagnostic(error, stage)); } catch {}
    return undefined;
  }
}

// One logical invocation, including pool failover, signed-history repair and
// recovery retries. The factory leaves pool members unwrapped: their physical
// calls inherit this scope. Independent nested calls get their own scope.
export function withModelUsage(adapter, config) {
  const store = config[MODEL_USAGE_RECORDER];
  if (!store) return adapter;
  const wrapped = { ...adapter };
  for (const method of ['complete', 'continueWithToolResults']) {
    if (typeof adapter[method] !== 'function') continue;
    wrapped[method] = async (args = {}) => {
      const recovery = args.recoveryContext;
      let state = recovery && recoveryStates.get(recovery);
      if (!state) {
        state = { store, id: recovery?.logicalRequestId || randomUUID(), attempts: 0, started: performance.now() };
        await persistModelUsage(() => store.start({ id: state.id, reasoning: args.reasoningRequest?.reasoning, model: config.model, agentId: configuredProviderId(config[MODEL_USAGE_AGENT]),
          connectionId: configuredProviderId(config.connectionId), poolId: config.providerPool ? configuredProviderId(config.connectionId) : null }), 'start');
        if (recovery) recoveryStates.set(recovery, state);
      }
      const finish = async (result, error) => {
        const outcome = args.signal?.aborted || result?.cancelled || result?.modelFailure?.origin === 'cancelled' || error?.name === 'AbortError' ? 'cancelled'
          : !error && result?.ok === true ? 'success' : 'failed';
        await persistModelUsage(() => store.finish(state.id, { outcome, durationMs: performance.now() - state.started }), 'finish');
      };
      let result, error;
      try { result = await scope.run(state, () => adapter[method](args)); return result; }
      catch (caught) { error = caught; throw caught; }
      finally {
        if (recovery) (recovery.completionFinalizers || recovery.finalizers).set(store, result => finish(result));
        if (!recovery) {
          try { await finish(result, error); }
          catch { /* Accounting never changes execution. */ }
        }
      }
    };
  }
  return wrapped;
}

// Record one observed unit: a physical embedding call or an aggregate media job.
// The caller supplies only normalized usage; never estimate missing tokens.
export async function recordObservedWork(store, metadata, operation) {
  if (!store) return operation();
  const id = randomUUID(), started = performance.now();
  await persistModelUsage(() => store.start({ id, ...metadata }), 'start');
  await persistModelUsage(() => store.dispatch(id, 1, { provider: metadata.provider, api: metadata.api, accountId: metadata.connectionId }), 'dispatch');
  let result, error;
  const observed = {store,id};
  try { result = await observations.run(observed,operation); return result; }
  catch (caught) { error = caught; throw caught; }
  finally {
    const outcome = error?.name === 'AbortError' ? 'cancelled' : !error && result?.ok !== false ? 'success' : 'failure';
    const durationMs = performance.now() - started;
    await persistModelUsage(() => store.complete(id, 1, { outcome, status: result?.status, durationMs,
      normalizedUsage: observed.usage || result?.normalizedUsage || {} }), 'complete');
    await persistModelUsage(() => store.finish(id, { outcome: outcome === 'failure' ? 'failed' : outcome, durationMs }), 'finish');
  }
}

// Persist supplied media usage before decoding/downloading/storing artifacts can
// fail. This records no content and never creates a second workload unit.
export async function captureObservedUsage(usage, context, subsets) {
  const observed = observations.getStore();
  if (!observed || !usage) return;
  observed.usage = ledgerUsageValues(usage,context);
  if (subsets) {
    for (const key of ['imageInput','imageOutput','imageCached']) {
      if (Number.isSafeInteger(subsets[key]) && subsets[key] >= 0) observed.usage[key] = subsets[key];
    }
  }
  await persistModelUsage(() => observed.store.captureUsage(observed.id,1,observed.usage),'capture');
}
