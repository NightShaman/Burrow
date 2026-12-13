import { isChatGptBackendBaseUrl } from './model-adapters/openai-transport.mjs';
import { isGoogleOpenAICompatible } from './model-adapters/google-wire.mjs';

export function requestWindow(modelConfig, outputTokens = 0) {
  const nativeWindow = Number.isFinite(Number(modelConfig?.contextWindow)) && Number(modelConfig.contextWindow) > 0 ? Number(modelConfig.contextWindow) : null;
  const effectiveWindow = Number.isFinite(Number(modelConfig?.contextTokens)) && Number(modelConfig.contextTokens) > 0
    ? Number(modelConfig.contextTokens)
    : nativeWindow;
  // The OpenAI public API's model context is shared by input and requested
  // output. Anthropic max_input_tokens and Google inputTokenLimit (the source
  // of their discovered contextWindow) are *input* limits: subtracting output
  // there rejects valid separate-window requests. Missing model capacity stays
  // unknown. ChatGPT/Codex strips output caps.
  const api = String(modelConfig?.api || modelConfig?.mode || '').toLowerCase();
  const provider = String(modelConfig?.provider || '').toLowerCase();
  const isOpenAI = !api.includes('anthropic') && !api.includes('google') && (provider.includes('openai') || api.includes('openai-'));
  const baseUrl = modelConfig?.baseUrl || modelConfig?.apiBaseUrl || modelConfig?.url;
  const hasTotalWindow = isOpenAI && !isGoogleOpenAICompatible(modelConfig || {}) && !isChatGptBackendBaseUrl(baseUrl) && nativeWindow !== null;
  const requestedOutputTokens = Math.max(0, Number(outputTokens) || 0);
  const outputReservedTokens = hasTotalWindow && effectiveWindow !== null ? requestedOutputTokens : 0;
  const inputAllowance = effectiveWindow === null ? null : hasTotalWindow
    ? Math.max(0, Math.min(effectiveWindow, nativeWindow - outputReservedTokens))
    : effectiveWindow;
  // Reserving a reply limits admission, not the measured window or threshold.
  return { contextWindow: nativeWindow, capacityTokens: effectiveWindow, contextTokens: effectiveWindow, inputAllowance, outputReservedTokens };
}
