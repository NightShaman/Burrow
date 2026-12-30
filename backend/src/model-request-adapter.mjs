import { createModelAdapter } from './model-adapter.mjs';
import { providerErrorSecrets } from './model-failure.mjs';
import { createModelRequestRecovery } from './model-request-recovery.mjs';

// A supplied adapter already owns its usage scope. Never wrap usage twice.
// Direct callers can still have adapter-internal failover, but no outer replay.
export function createModelRequestAdapter({ config, adapter, persistentTurn, protectedValues, makeAdapter = createModelAdapter, invalidAdapterError }, recovery) {
  const target = adapter || makeAdapter({ config: persistentTurn ? { ...config, persistentTurn } : config });
  if (invalidAdapterError && typeof target?.complete !== 'function') throw new Error(invalidAdapterError);
  if (recovery === false) return target;
  if (!recovery) throw new TypeError('model_request_recovery_policy_required');
  return createModelRequestRecovery(target, {
    ...recovery,
    protectedValues: protectedValues ?? providerErrorSecrets(config || {}),
  });
}
