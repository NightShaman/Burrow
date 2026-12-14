import { createModelAdapter } from './model-adapter.mjs';
import { contextUsageFromRequest } from './model-adapters/adapter-primitives.mjs';
import { requestWindow } from './request-window.mjs';
import { assertRequestBytes } from './request-resource-budgets.mjs';

// Use the actual adapter's request projection. Media and external harnesses
// have no chat envelope: charge their final text and each reference once.
export function admitPrompt({ config, adapter, request, imageCount = 0, error = 'prompt_context_over_budget' }) {
  assertRequestBytes(request);
  const usage = adapter?.estimateRequest?.(request) ?? contextUsageFromRequest({
    promptChars: request.prompt?.length ?? JSON.stringify(request).length, imageCount,
  });
  const output = usage.requestedOutputTokens ?? request.maxTokens ?? config?.maxTokens;
  const { inputAllowance } = requestWindow(config, output);
  if ((inputAllowance !== null && usage.estimatedTokens > inputAllowance) ||
      (config?.outputTokens > 0 && output > config.outputTokens)) {
    throw Object.assign(new Error(error), { statusCode: 413 });
  }
}

// Match the logical estimator used by provider-pool without resolving a
// member or requesting credentials for admission.
export function admissionAdapter(config) {
  const api = { 'anthropic-lb': 'anthropic-messages', 'openai-lb': 'openai-responses' }[config.api];
  return createModelAdapter({ config: api ? { ...config, providerPool: null, api, apiType: api } : config,
    fetchImpl: async () => { throw new Error('estimate_only_no_fetch'); } });
}
