import { antigravityApi, ANTIGRAVITY_RUNNER_ONLY } from './antigravity-api.mjs';
import { withModelUsage } from './model-usage-recording.mjs';
import { createProviderPoolModelAdapter } from './model-adapters/provider-pool.mjs';
import { googleNativeApi } from './model-adapters/google-native-catalog.mjs';
import { createGoogleNativeModelAdapter } from './model-adapters/google.mjs';
import { normalizeChoice, normalizeResponseChoice, toolNames, readResponseSseBounded, compactResponseCompletion, mergeStreamToolCall } from './model-adapters/openai-transport.mjs';
import { apiMode, completionUrl, responsesUrl } from './model-adapters/openai-transport.mjs';
import { createOpenAICompatibleModelAdapter } from './model-adapters/openai.mjs';
import { createAnthropicMessagesModelAdapter, __test__ as anthropicTest } from './model-adapters/anthropic.mjs';
import { createOpenAIGeneratedArtifactAdapter, generatedArtifactKind, __test__ as generatedArtifactTest } from './model-adapters/openai-generated-artifacts.mjs';
import {
  redactHeaders,
  readResponseTextBounded,
  chatToolContinuationMessages,
  contextUsageFromRequest,
  contextUsageFromResponse,
  MAX_MODEL_TEXT_CHARS,
  DEFAULT_MAX_RESPONSE_BYTES,
} from './model-adapters/adapter-primitives.mjs';

export { createOpenAICompatibleModelAdapter } from './model-adapters/openai.mjs';
export { createAnthropicMessagesModelAdapter } from './model-adapters/anthropic.mjs';
export { createOpenAIGeneratedArtifactAdapter } from './model-adapters/openai-generated-artifacts.mjs';

export function createModelAdapter(options = {}) {
  const adapter = createUnrecordedModelAdapter(options);
  // Generated media uses separate job/polling transports, outside chat usage.
  return adapter.api === 'openai-generated-artifact' ? adapter : withModelUsage(adapter, options.config || {});
}

function createUnrecordedModelAdapter(options = {}) {
  const config = options.config || {};
  if (antigravityApi(config)) throw new Error(ANTIGRAVITY_RUNNER_ONLY);
  if (config.providerPool || ['openai-lb', 'anthropic-lb'].includes(config.api || config.apiType)) return createProviderPoolModelAdapter(options, createUnrecordedModelAdapter);
  if (googleNativeApi(config)) return createGoogleNativeModelAdapter(options);
  const mode = apiMode(config);
  if (mode === 'anthropic-messages') return createAnthropicMessagesModelAdapter(options);
  // Lyria is a separate Forge dispatch path, not a chat model transport.
  if (generatedArtifactKind(config)) return createOpenAIGeneratedArtifactAdapter(options);
  return createOpenAICompatibleModelAdapter(options);
}

export const __test__ = {
  completionUrl,
  responsesUrl,
  anthropicUrl: anthropicTest.anthropicUrl,
  apiMode,
  normalizeChoice,
  normalizeResponseChoice,
  normalizeAnthropicChoice: anthropicTest.normalizeAnthropicChoice,
  redactHeaders,
  toolNames,
  readResponseTextBounded,
  readResponseSseBounded,
  chatToolContinuationMessages,
  contextUsageFromRequest,
  contextUsageFromResponse,
  compactResponseCompletion,
  anthropicCachedTokens: anthropicTest.anthropicCachedTokens,
  anthropicThinkingConfig: anthropicTest.anthropicThinkingConfig,
  defaultMaxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
  maxModelTextChars: MAX_MODEL_TEXT_CHARS,
  mergeStreamToolCall,
  generatedArtifactKind,
  generatedArtifactEndpoint: generatedArtifactTest.endpoint,
  generatedArtifactRequestHeaders: generatedArtifactTest.requestHeaders,
};

export { createGoogleNativeModelAdapter } from './model-adapters/google.mjs';
