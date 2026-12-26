import { prepareAccountHandoff } from './pool-replay.mjs';
import { requestWindow } from '../request-window.mjs';
import { providerIdentity, providerUsageValues } from './provider-responsiveness.mjs';
import { invokeProviderFetch, providerTiming, settleProviderDiagnostics, providerDiagnostic, providerCallback, readProviderChunk, readProviderText } from './provider-fetch.mjs';
import { providerErrorSecrets, emptyGenerationFailure, classifyModelFailure, markProviderEnvelopeFailure, providerFailureResult, markProviderStreamTruncated } from '../model-failure.mjs';
import { CLAUDE_CODE_VERSION, CLAUDE_CODE_BILLING_SYSTEM_BLOCK } from './anthropic-transport.mjs';
import { redactStructuredJsonText } from '../redaction.mjs';
import { DEFAULT_MODEL_OUTPUT_TOKENS } from '../config.mjs';
import { anthropicSupportsSamplingParameters, anthropicThinkingCapabilities, anthropicLegacyThinkingMode, normalizeAnthropicThinkingMode, validateAnthropicThinkingSelection, ANTHROPIC_MANUAL_BUDGETS } from '../anthropic-model-capabilities.mjs';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  boundedText,
  providerInputAccounting,
  contextUsageFromRequest,
  contextUsageFromResponse,
  contextUsageCallback,
  providerResponseModel,
  providerResponseIdentifier,
  normalizeProviderMessage,
  normalizeProviderMessages,
  normalizeToolCall,
  parseArguments,
  randomUUID,
  redactHeaders,
  serializedMessageHash,
  toolOutputText,
  attachmentViewUserMessage,
  trimSlash,
  readResponseTextBounded,
} from './adapter-primitives.mjs';

function anthropicUrl(config = {}) {
  const baseUrl = trimSlash(config.baseUrl || config.apiBaseUrl || config.url || 'https://api.anthropic.com');
  if (config.messagesPath) return `${baseUrl}/${String(config.messagesPath).replace(/^\/+/, '')}`;
  if (baseUrl.endsWith('/messages')) return baseUrl;
  if (baseUrl.endsWith('/v1')) return `${baseUrl}/messages`;
  return `${baseUrl}/v1/messages`;
}

function anthropicHeaders(config = {}) {
  const token = config.auth?.token || config.apiKey || '';
  const authType = String(config.auth?.type || 'api_key').toLowerCase();
  const oauthLike = authType === 'oauth' || authType === 'token' || authType === 'bearer_token';
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    'anthropic-version': config.anthropicVersion || '2023-06-01',
    ...(oauthLike ? { 'anthropic-beta': config.auth?.beta || config.anthropicBeta || 'claude-code-20250219,oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14' } : {}),
    ...(oauthLike
      ? { authorization: `Bearer ${token}`, 'x-app': config.auth?.xApp || 'cli', 'user-agent': config.auth?.userAgent || config.userAgent || `claude-cli/${CLAUDE_CODE_VERSION}` }
      : token ? { 'x-api-key': token } : {}),
    ...(config.headers || {}),
  };
}

function compactAnthropicContentParts(parts = []) {
  return parts.filter((part) => {
    if (!part || typeof part !== 'object') return false;
    if (part.type === 'text') return String(part.text || '').trim().length > 0;
    return true;
  });
}

function anthropicContentParts(content, { toolResult = false } = {}) {
  if (Array.isArray(content)) {
    return compactAnthropicContentParts(content.map((part) => {
      if (typeof part === 'string') return { type: 'text', text: part };
      if (part?.type === 'text') return { type: 'text', text: String(part.text || '') };
      if (!toolResult && part?.type === 'tool_use') return { type: 'tool_use', id: String(part.id || randomUUID()), name: String(part.name || ''), input: parseArguments(part.input || {}) };
      if (!toolResult && part?.type === 'thinking') return { type: 'thinking', thinking: String(part.thinking || ''), ...('signature' in part ? { signature: String(part.signature ?? '') } : {}) };
      if (!toolResult && part?.type === 'redacted_thinking') return { type: 'redacted_thinking', ...('data' in part ? { data: String(part.data ?? '') } : {}), ...('signature' in part ? { signature: String(part.signature ?? '') } : {}) };
      if (part?.type === 'image_url') {
        const url = part.image_url?.url || part.url || '';
        const m = /^data:([^;]+);base64,(.*)$/i.exec(url);
        if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
        if (/^https?:\/\//i.test(url)) return { type: 'image', source: { type: 'url', url } };
      }
      if (part?.type === 'image' && part.source) return part;
      const fallback = JSON.stringify(part || {});
      return { type: 'text', text: fallback };
    }));
  }
  return compactAnthropicContentParts([{ type: 'text', text: String(content || '') }]);
}

function anthropicMessages(messages = [], prompt = '') {
  const source = messages?.length ? messages : [{ role: 'user', content: String(prompt || '') }];
  const system = [];
  const converted = [];
  let resultBlocks = null;
  for (const message of source) {
    if (['system', 'developer'].includes(message?.role)) {
      const text = String(message.content || '').trim();
      if (text) system.push({ text, stable: message.role === 'system' });
      continue;
    }
    const role = message?.role === 'assistant' ? 'assistant' : 'user';
    if (message?.role === 'tool') {
      // Tool results use the same image conversion as user content; keep the
      // result nested under its paired tool_use_id.
      const resultContent = Array.isArray(message.content)
        ? anthropicContentParts(message.content, { toolResult: true })
        : String(message.content || '');
      // Claude merges consecutive user messages and requires every result
      // before any text or images. Append to the first receipt's wire block,
      // leaving each attachment beside its receipt in the runtime transcript.
      if (!resultBlocks) {
        resultBlocks = [];
        converted.push({ role: 'user', content: resultBlocks });
      }
      resultBlocks.push({ type: 'tool_result', tool_use_id: String(message.tool_call_id || message.id || 'tool-call'), content: resultContent });
      continue;
    }
    if (role === 'assistant') resultBlocks = null;
    const content = anthropicContentParts(message?.content);
    if (Array.isArray(message?.tool_calls) && message.tool_calls.length) {
      for (const call of message.tool_calls) {
        const fn = call.function || call;
        content.push({ type: 'tool_use', id: String(call.id || call.call_id || randomUUID()), name: String(fn.name || call.name || ''), input: parseArguments(fn.arguments ?? call.arguments ?? {}) });
      }
    }
    converted.push({ role, content });
  }
  return { system, messages: converted };
}

function anthropicPromptCachingEnabled(config = {}) {
  return config.anthropicPromptCaching !== false && config.promptCaching !== false;
}

function anthropicCacheControl() {
  return { type: 'ephemeral' };
}

function anthropicCacheableSystem(system) {
  const lastStable = system.findLastIndex(block => block.stable);
  return system.map(({ text }, index) => ({ type: 'text', text, ...(index === lastStable ? { cache_control: anthropicCacheControl() } : {}) }));
}

// Anthropic rejects composition keywords on the input_schema root. This is a
// descriptive wire projection, NOT a replacement for the source/IPC validator.
// Keep nested constraints visible; exact cross-field branch validation remains
// with the original runtime schema, not this descriptive wire projection.
function anthropicObjectProjection(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { properties: {}, required: [] };
  const properties = { ...(schema.properties || {}) };
  const required = new Set(schema.required || []);
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    const branches = schema[key];
    if (!Array.isArray(branches) || !branches.length) continue;
    const projected = branches.map(anthropicObjectProjection);
    const branchRequired = key === 'allOf'
      ? new Set(projected.flatMap(branch => branch.required))
      : new Set(projected[0].required.filter(name => projected.every(branch => branch.required.includes(name))));
    for (const name of branchRequired) required.add(name);
    const names = new Set(projected.flatMap(branch => Object.keys(branch.properties)));
    for (const name of names) {
      const definitions = projected.map(branch => branch.properties[name] || {});
      // Composition is supported below the root. Keep each argument's complete
      // schema (especially the native mod bridge's arguments) visible to Claude.
      const alternatives = [...new Map(definitions.map(value => [JSON.stringify(value), value])).values()];
      const combined = alternatives.length === 1 ? alternatives[0] : { [key === 'allOf' ? 'allOf' : 'anyOf']: alternatives };
      if (!Object.hasOwn(properties, name)) properties[name] = combined;
      else if (JSON.stringify(properties[name]) !== JSON.stringify(combined)) {
        properties[name] = { allOf: [properties[name], combined] };
      }
    }
  }
  return { properties, required: [...required] };
}

function anthropicWireInputSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  if (!['oneOf', 'anyOf', 'allOf'].some(key => Object.hasOwn(schema, key))) return schema;
  const { oneOf, anyOf, allOf, ...plain } = schema;
  const { properties, required } = anthropicObjectProjection(schema);
  return { ...plain, type: 'object', properties, ...(required.length ? { required } : {}) };
}

function anthropicOperationGuidance(schema) {
  const branches = schema?.oneOf || schema?.anyOf;
  if (!Array.isArray(branches)) return '';
  const operations = branches.map(branch => {
    const operation = branch?.properties?.operation?.const;
    return typeof operation === 'string' ? `${operation}: ${[...(branch.required || [])].filter(key => key !== 'operation').join(', ') || 'no other required fields'}` : null;
  });
  return operations.every(Boolean) ? ` Operations (required fields by operation): ${operations.join('; ')}. Follow the original operation-specific constraints.` : '';
}

function anthropicTool(tool = {}) {
  const fn = tool.function || tool;
  const schema = fn.parameters || tool.input_schema || tool.inputSchema || { type: 'object', properties: {} };
  return { name: fn.name || tool.name, description: (fn.description || tool.description || '') + anthropicOperationGuidance(schema), input_schema: anthropicWireInputSchema(schema) };
}

function anthropicCacheableTools(tools = []) {
  if (!Array.isArray(tools) || !tools.length) return tools;
  return tools.map((tool, index) => index === tools.length - 1 ? { ...tool, cache_control: anthropicCacheControl() } : tool);
}

function anthropicCachedTokens(usage = {}) {
  return providerUsageValues(usage, { provider:'anthropic' }).cached;
}

function supportsAnthropicThinking(model = '') {
  return anthropicThinkingCapabilities({ model }).thinkingModes.some(mode => !['default', 'disabled'].includes(mode));
}

function supportsAdaptiveAnthropicThinking(model = '') {
  return anthropicThinkingCapabilities({ model }).thinkingModes.includes('adaptive');
}

function anthropicThinkingConfig({ model, config = {}, maxTokens = DEFAULT_MODEL_OUTPUT_TOKENS } = {}) {
  const selected = normalizeAnthropicThinkingMode(config.thinkingMode);
  const native = config.extra?.thinking;
  const rawEffort = config.reasoningEffort ?? config.extra?.reasoning?.effort;
  const hasEffort = rawEffort !== undefined && rawEffort !== null && rawEffort !== '';
  const legacy = selected === null && !native;
  const mode = selected ?? (native ? normalizeAnthropicThinkingMode(native.type)
    : anthropicLegacyThinkingMode({ ...config, model, reasoningEffort: rawEffort }));
  let effort = hasEffort ? String(rawEffort).trim().toLowerCase() : config.extra?.output_config?.effort;
  // Only old generic effort records retain their established aliases. Explicit
  // native selections use exact native effort names, never a silent downgrade.
  if (legacy && mode !== 'enabled') effort = ({ minimal: 'low', ultra: 'max' })[effort] ?? effort;
  if (effort === 'off') effort = undefined;
  validateAnthropicThinkingSelection({ ...config, model, thinkingMode: mode, reasoningEffort: legacy && mode === 'enabled' ? 'off' : effort ?? 'off' });
  const { reasoning: _reasoning, thinking: _thinking, ...extra } = config.extra || {};
  if (extra.output_config) {
    extra.output_config = { ...extra.output_config };
    delete extra.output_config.effort;
    if (!Object.keys(extra.output_config).length) delete extra.output_config;
  }
  const outputConfig = effort && !(legacy && mode === 'enabled') ? { ...(extra.output_config || {}), effort } : undefined;
  if (outputConfig) delete extra.output_config;
  let thinking;
  let budgetTokens;
  if (mode === 'adaptive') thinking = { ...(selected === null ? native : {}), type: 'adaptive', display: native?.display || config.anthropicThinkingDisplay || 'summarized' };
  if (mode === 'disabled' || mode === 'between_tools') thinking = { type: mode };
  if (mode === 'enabled') {
    const total = Number(maxTokens);
    if (!Number.isSafeInteger(total) || total <= 1024) throw new Error(`Anthropic manual thinking requires max_tokens greater than 1024; received ${maxTokens}`);
    const suppliedBudget = native?.budget_tokens;
    if (suppliedBudget !== undefined && (!Number.isSafeInteger(suppliedBudget) || suppliedBudget < 1024 || suppliedBudget >= total)) throw new Error('model_thinking_budget_invalid');
    budgetTokens = suppliedBudget ?? Math.min((legacy ? ANTHROPIC_MANUAL_BUDGETS[effort] : undefined) ?? ANTHROPIC_MANUAL_BUDGETS.medium, total - 1);
    thinking = { ...(selected === null ? native : {}), type: 'enabled', budget_tokens: budgetTokens };
  }
  const caps = anthropicThinkingCapabilities({ ...config, model });
  const enabled = !['disabled', 'default'].includes(mode) || (mode === 'default' && caps.thinkingDefault === 'adaptive');
  // Thinking disallows temperature/top_k; legacy top_p is permitted only
  // from 0.95 to 1. Newer models reject all sampling knobs.
  if (enabled || !anthropicSupportsSamplingParameters(model)) {
    delete extra.temperature;
    if (!anthropicSupportsSamplingParameters(model) || !(extra.top_p >= 0.95 && extra.top_p <= 1)) delete extra.top_p;
    delete extra.top_k;
  }
  return { enabled, mode, effort, budgetTokens, thinking, outputConfig, maxTokens, extra };
}

function safeAnthropicAssistantBlocks(content = []) {
  if (!Array.isArray(content)) return [];
  return content.map((part) => {
    if (!part || typeof part !== 'object') return null;
    if (part.type === 'text') return { type: 'text', text: String(part.text || '') };
    if (part.type === 'tool_use') return { type: 'tool_use', id: String((part.id || '') ?? ''), name: String((part.name || '') ?? ''), input: Object.hasOwn(part, 'input') ? part.input : {} };
    // Anthropic signs the complete opaque thinking block. These fields are
    // protocol material, not display text: changing even one byte makes a
    // valid tool-use continuation unverifiable.
    if (part.type === 'thinking') return { type: 'thinking', thinking: String(part.thinking ?? ''), ...('signature' in part ? { signature: String(part.signature ?? '') } : {}) };
    if (part.type === 'redacted_thinking') return { type: 'redacted_thinking', ...('data' in part ? { data: String(part.data ?? '') } : {}), ...('signature' in part ? { signature: String(part.signature ?? '') } : {}) };
    return null;
  }).filter(Boolean);
}

function anthropicMessageManifest(messages = []) {
  return (Array.isArray(messages) ? messages : []).map((message, index) => {
    const blocks = Array.isArray(message?.content) ? message.content : [];
    return {
      index,
      role: String(message?.role || 'unknown'),
      blockTypes: blocks.map((block) => String(block?.type || 'unknown')),
      blocks: blocks.map((block, blockIndex) => {
        const value = block?.type === 'thinking' ? block.thinking
          : block?.type === 'redacted_thinking' ? block.data
            : block?.type === 'tool_use' ? JSON.stringify(block.input ?? {})
              : block?.type === 'tool_result' ? JSON.stringify(block.content ?? '')
                : block?.text ?? '';
        return { index: blockIndex, type: String(block?.type || 'unknown'), chars: String(value ?? '').length, contentHash: serializedMessageHash(value ?? '') };
      }),
      contentHash: serializedMessageHash(message?.content ?? ''),
    };
  });
}

function toolCallIds(toolCalls = []) {
  return (toolCalls || []).map((call, index) => String(call?.id || `tool-call-${index}`));
}

function assistantToolUseIds(message = {}) {
  if (message?.role !== 'assistant') return [];
  if (Array.isArray(message.content)) return message.content.filter((part) => part?.type === 'tool_use').map((part) => String(part.id || ''));
  return (message.tool_calls || []).map((call) => String(call?.id || call?.call_id || ''));
}

function sameProtocolCallIdentity(message, toolCalls = []) {
  const expected = toolCallIds(toolCalls);
  const actual = assistantToolUseIds(message);
  return expected.length > 0 && actual.length === expected.length && actual.every((id, index) => id === expected[index]);
}

function anthropicContinuationBlocksForToolCalls(previousModel = null, toolCalls = [], baseMessages = []) {
  const persisted = [...(Array.isArray(baseMessages) ? baseMessages : [])].reverse()
    .find((message) => sameProtocolCallIdentity(message, toolCalls) && Array.isArray(message.content))?.content;
  const blocks = previousModel?.anthropicContinuation?.assistantBlocks || persisted;
  if (!Array.isArray(blocks) || !blocks.length) return null;
  return sameProtocolCallIdentity({ role: 'assistant', content: blocks }, toolCalls) ? blocks : null;
}

function preparedAnthropicContinuation(preparedMessages = [], toolCalls = [], preservedBlocks = null) {
  const transcript = normalizeProviderMessages(preparedMessages);
  const matching = transcript.map((message, index) => sameProtocolCallIdentity(message, toolCalls) ? index : -1).filter((index) => index >= 0);
  if (!matching.length) return transcript;
  const opaque = matching.find((index) => Array.isArray(transcript[index]?.content)
    && transcript[index].content.some((part) => part?.type === 'thinking' || part?.type === 'redacted_thinking'));
  const keep = opaque ?? matching[0];
  const result = transcript.filter((_message, index) => !matching.includes(index) || index === keep);
  const kept = result.find((message) => sameProtocolCallIdentity(message, toolCalls));
  if (preservedBlocks && kept && !Array.isArray(kept.content)) {
    const index = result.indexOf(kept);
    result[index] = { role: 'assistant', content: preservedBlocks };
  }
  const expectedIds = toolCallIds(toolCalls);
  const resultIds = result.filter((message) => message?.role === 'tool').map((message) => String(message.tool_call_id || ''));
  const paired = result.some((message) => sameProtocolCallIdentity(message, toolCalls))
    && expectedIds.every((id) => resultIds.filter((resultId) => resultId === id).length === 1);
  if (!paired) throw new Error('native_continuation_preparation_invalid');
  return result;
}

function anthropicErrorLooksLikeSignedThinking(result = {}) {
  if (Number(result?.status) !== 400) return false;
  const type = String(result?.raw?.error?.details?.type || '');
  const message = String(result?.error || '');
  return (!type || type === 'invalid_request_error')
    && /(?:invalid|mismatch|verification|verify|corrupt(?:ed)?)\s+(?:thinking\s+)?signature|thinking\s+signature\s+(?:is\s+)?(?:invalid|mismatch|corrupt(?:ed)?)/i.test(message);
}

function anthropicAssistantMessageFromChoice(choice = {}) {
  const toolCalls = (choice.toolCalls || []).map((call, index) => ({
    id: call.id || `tool-call-${index}`,
    type: 'function',
    function: { name: call.name || '', arguments: call.rawArguments || JSON.stringify(call.arguments || {}) },
  }));
  return normalizeProviderMessage({ role: 'assistant', content: choice.text || '', ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
}

function normalizeAnthropicChoice(data = {}) {
  const content = Array.isArray(data.content) ? data.content : [];
  const text = content.filter((part) => part?.type === 'text').map((part) => part.text || '').join('');
  const toolCalls = content.filter((part) => part?.type === 'tool_use').map((part, index) => normalizeToolCall({ id: part.id || `tool-call-${index}`, name: part.name, arguments: Object.hasOwn(part, 'input') ? part.input : {} }, index));
  const assistantBlocks = safeAnthropicAssistantBlocks(content);
  return { index: 0, finishReason: data.stop_reason || null, message: { role: 'assistant', content: text }, text, toolCalls, anthropic: assistantBlocks.length ? { assistantBlocks } : null };
}

function mergeAnthropicStreamEvent(state, event) {
  const type = event?.type;
  if (type === 'error') {
    state.error = event.error || { message: event.message || 'model_stream_failed' };
    state.errorEventType = type;
  } else if (type === 'message_start') state.message = event.message || state.message || {};
  else if (type === 'content_block_start') state.blocks[event.index || 0] = event.content_block || {};
  else if (type === 'content_block_delta') {
    const block = state.blocks[event.index || 0] || (state.blocks[event.index || 0] = {});
    if (event.delta?.type === 'text_delta') block.text = `${block.text || ''}${event.delta.text || ''}`;
    if (event.delta?.type === 'thinking_delta') block.thinking = `${block.thinking || ''}${event.delta.thinking || ''}`;
    if (event.delta?.type === 'signature_delta') block.signature = `${block.signature || ''}${event.delta.signature || ''}`;
    if (event.delta?.type === 'input_json_delta') block.partial_json = `${block.partial_json || ''}${event.delta.partial_json || ''}`;
  } else if (type === 'content_block_stop') {
    const block = state.blocks[event.index || 0];
    if (block?.type === 'tool_use' && block.partial_json) {
      try { block.input = JSON.parse(block.partial_json); }
      catch (error) { state.malformedToolInput = { index: event.index || 0, message: error?.message || 'invalid tool input JSON' }; }
    }
  } else if (type === 'message_delta') {
    // Usage deltas are cumulative field updates, not a complete replacement:
    // output-only updates must retain message_start input and cache counts.
    state.message = { ...(state.message || {}), stop_reason: event.delta?.stop_reason || state.message?.stop_reason, usage: event.usage ? { ...state.message?.usage, ...event.usage } : state.message?.usage };
  }
}

async function readAnthropicSse(response, { maxBytes = DEFAULT_MAX_RESPONSE_BYTES, onTextDelta = null, onThoughtDelta = null, onToolDelta = null, signal = null } = {}) {
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : DEFAULT_MAX_RESPONSE_BYTES;
  const state = { message: {}, blocks: [] };
  const eventSequence = [];
  let textChars = 0;
  let thoughtChars = 0;
  let bytes = 0;
  let text = '';
  let lineCarry = '';
  let pendingCr = false;
  let eventName = '';
  let dataLines = [];
  let sawEvent = false;
  let sawMessageStop = false;
  let sawMessageStart = false;
  let sawStopReason = false;
  let validEmptyStream = true;
  const openBlocks = new Set();
  let failure = null;

  const fail = (error, details = {}) => {
    if (!failure) failure = { error, errorDetails: details };
  };
  const recordEvent = (event, declaredType) => {
    const type = boundedText(event?.type || declaredType || 'unknown', 64);
    eventSequence.push(type);
    if (eventSequence.length > 256) eventSequence.shift();
    return type;
  };
  const dispatch = async () => {
    if (!dataLines.length) { eventName = ''; return; }
    const payload = dataLines.join('\n');
    const declaredType = eventName;
    eventName = '';
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    let event;
    try { event = JSON.parse(payload); }
    catch (error) {
      if (sawMessageStop) return;
      fail('model_stream_malformed_event', { eventType: boundedText(declaredType || 'unknown', 64), message: boundedText(error?.message || 'invalid JSON event payload', 500) });
      return;
    }
    sawEvent = true;
    const type = recordEvent(event, declaredType);
    if (sawMessageStop) return; // Completion is sticky; trailing metadata cannot undo it.
    if (declaredType && event?.type && declaredType !== event.type) {
      fail('model_stream_event_type_mismatch', { eventType: boundedText(declaredType, 64), payloadType: boundedText(event.type, 64) });
      return;
    }
    if (type === 'message_start') {
      validEmptyStream &&= !sawMessageStart && event?.message?.type !== 'error'
        && Array.isArray(event?.message?.content) && event.message.content.length === 0;
      sawMessageStart = true;
    } else if (type === 'content_block_start') {
      validEmptyStream &&= sawMessageStart && !sawStopReason && Number.isInteger(event.index)
        && event.index >= 0 && !state.blocks[event.index];
      openBlocks.add(event.index);
    } else if (type === 'content_block_delta') {
      validEmptyStream &&= openBlocks.has(event.index) && (
        (event.delta?.type === 'text_delta' && typeof event.delta.text === 'string' && state.blocks[event.index]?.type === 'text') ||
        (['thinking_delta', 'signature_delta'].includes(event.delta?.type) && state.blocks[event.index]?.type === 'thinking')
      );
    } else if (type === 'content_block_stop') {
      validEmptyStream &&= openBlocks.has(event.index);
      openBlocks.delete(event.index);
    } else if (type === 'message_delta' && event.delta?.stop_reason) {
      validEmptyStream &&= sawMessageStart && !sawStopReason && openBlocks.size === 0;
      sawStopReason = true;
    } else if (type === 'message_stop') {
      sawMessageStop = true;
    }
    if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      const delta = event.delta.text || '';
      textChars += delta.length;
      await onTextDelta?.({ delta, totalChars: textChars });
    }
    if (event?.type === 'content_block_delta' && event.delta?.type === 'thinking_delta') {
      const delta = event.delta.thinking || '';
      thoughtChars += delta.length;
      await onThoughtDelta?.({ delta, totalChars: thoughtChars });
    }
    // Tool starts/names/signatures are metadata; partial JSON bytes are content.
    if (type === 'content_block_delta' && event.delta?.type === 'input_json_delta' && typeof event.delta.partial_json === 'string' && event.delta.partial_json.length) await onToolDelta?.();
    mergeAnthropicStreamEvent(state, event);
  };
  const consumeLine = async (line) => {
    if (line === '') { await dispatch(); return; }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  };
  const consumeText = async (chunk, final = false) => {
    let input = lineCarry + chunk;
    lineCarry = '';
    if (pendingCr) {
      pendingCr = false;
      if (input.startsWith('\n')) input = input.slice(1);
    }
    let start = 0;
    for (let index = 0; index < input.length; index += 1) {
      const char = input[index];
      if (char !== '\r' && char !== '\n') continue;
      await consumeLine(input.slice(start, index));
      if (char === '\r' && index + 1 === input.length && !final) { pendingCr = true; start = input.length; break; }
      if (char === '\r' && input[index + 1] === '\n') index += 1;
      start = index + 1;
    }
    lineCarry = input.slice(start);
    if (final) {
      if (pendingCr) { pendingCr = false; await consumeLine(''); }
      if (lineCarry) { await consumeLine(lineCarry); lineCarry = ''; }
      await dispatch();
    }
  };

  const contentType = String(response?.headers?.get?.('content-type') || '').toLowerCase();
  const decoder = new TextDecoder();
  if (response?.body?.getReader) {
    const reader = response.body.getReader();
    let ended = false;
    let onAbort;
    const aborted = signal && new Promise((_, reject) => {
      onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      while (!failure && !sawMessageStop) {
        const { value, done } = await (aborted ? Promise.race([readProviderChunk(reader), aborted]) : readProviderChunk(reader));
        if (done) { ended = true; break; }
        bytes += value?.byteLength || 0;
        if (bytes > limit) { fail('provider_response_too_large', { maxBytes: limit }); break; }
        const decoded = decoder.decode(value, { stream: true });
        text += decoded;
        await consumeText(decoded);
      }
      signal?.throwIfAborted();
      if (!failure && !sawMessageStop) {
        const tail = decoder.decode();
        text += tail;
        await consumeText(tail, true);
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (!ended) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {} }
      try { reader.releaseLock(); } catch {}
    }
  } else {
    text = String((typeof response?.text === 'function' ? await readProviderText(response) : '') || '');
    bytes = Buffer.byteLength(text);
    if (bytes > limit) fail('provider_response_too_large', { maxBytes: limit });
    else await consumeText(text, true);
  }

  const looksJson = /^\s*[\[{]/.test(text);
  if (!sawEvent && (contentType.includes('application/json') || looksJson)) {
    try {
      const json = text ? JSON.parse(text) : {};
      const providerError = json?.error || json;
      const failure = { ok: false, text, bytes, data: null, error: boundedText(providerError?.message || `HTTP ${response?.status || 0}`, 500), errorDetails: { ...(providerError?.type ? { type: boundedText(providerError.type, 128) } : {}), ...(providerError?.code ? { code: boundedText(providerError.code, 128) } : {}), status: response?.status || null, responseType: 'json' }, eventSequence };
      return json?.error ? markProviderEnvelopeFailure(failure, json.error) : failure;
    } catch (error) {
      if (contentType.includes('application/json')) fail('model_response_malformed_json', { message: boundedText(error?.message, 500), status: response?.status || null });
    }
  }
  if (failure) return { ok: false, text, bytes, data: null, ...failure, eventSequence };
  if (state.malformedToolInput) return { ok: false, text, bytes, data: null, error: 'model_stream_malformed_tool_input', errorDetails: { index: state.malformedToolInput.index, message: boundedText(state.malformedToolInput.message, 500) }, eventSequence };
  if (state.error) {
    const details = {
      eventType: boundedText(state.errorEventType || eventSequence.at(-1) || 'error', 64),
      ...(state.error.type ? { type: boundedText(state.error.type, 128) } : {}),
      ...(state.error.code ? { code: boundedText(state.error.code, 128) } : {}),
      ...(state.error.message ? { message: boundedText(state.error.message, 500) } : {}),
    };
    return markProviderEnvelopeFailure({ ok: false, text, bytes, data: null, error: boundedText(state.error.message || 'model_stream_failed', 500), errorDetails: details, eventSequence }, state.error);
  }
  const data = { ...(state.message || {}), content: state.blocks.filter(Boolean) };
  if (!sawEvent) return markProviderStreamTruncated({ ok: false, text, bytes, data: null, error: 'model_stream_empty', errorDetails: { status: response?.status || null }, eventSequence });
  if (!sawMessageStop) return markProviderStreamTruncated({ ok: false, text, bytes, data, error: 'model_stream_truncated', errorDetails: { lastEventType: eventSequence.at(-1) || null }, eventSequence });
  if (!data.stop_reason) return { ok: false, text, bytes, data, error: 'model_stream_missing_stop_reason', eventSequence };
  return { ok: true, text, bytes, data, eventSequence, validEmptyStream: validEmptyStream && sawStopReason };
}

export function createAnthropicMessagesModelAdapter({ config = {}, fetchImpl = globalThis.fetch, clock = () => new Date().toISOString(), idFactory = randomUUID } = {}) {
  if (!fetchImpl) throw new Error('fetch implementation is required');
  // One adapter owns one logical turn and all of its tool continuations. Later
  // settings changes cannot switch mode/effort midway through that turn.
  config = { ...config, ...(config.extra ? { extra: structuredClone(config.extra) } : {}), ...(config.anthropicMetadata ? { anthropicMetadata: structuredClone(config.anthropicMetadata) } : {}) };
  const url = anthropicUrl(config);
  const model = config.model;
  if (!model) throw new Error('model is required');


  // Native max_tokens is required. Use model-owned output capacity when known;
  // the legacy workload allowance is an explicitly diagnosed unknown fallback.
  const buildRequest = ({ prompt, messages, temperature = config.temperature ?? 0.2, maxTokens = config.maxTokens ?? config.outputTokens ?? DEFAULT_MODEL_OUTPUT_TOKENS, tools = null, effortOverride, streaming = false } = {}) => {
    const sourceTranscript = normalizeProviderMessages(messages?.length ? messages : [{ role: 'user', content: String(prompt || '') }]);
    const converted = anthropicMessages(sourceTranscript);
    if (!converted.messages.length || !converted.messages.some((message) => Array.isArray(message.content) && message.content.length)) throw new Error('prompt or messages are required');
    const resolvedTools = Array.isArray(tools) && tools.length ? tools.map(anthropicTool) : null;
    const oauthLike = ['oauth', 'token', 'bearer_token'].includes(String(config.auth?.type || '').toLowerCase());
    const system = [...(oauthLike ? [{ text: CLAUDE_CODE_BILLING_SYSTEM_BLOCK, stable: true }] : []), ...converted.system];
    const promptCaching = anthropicPromptCachingEnabled(config);
    const thinking = anthropicThinkingConfig({ model, config: effortOverride ? { ...config, reasoningEffort: effortOverride } : config, maxTokens });
    const body = {
      model,
      messages: converted.messages,
      ...(system.length ? { system: promptCaching ? anthropicCacheableSystem(system) : system.map(block => block.text).join('\n\n') } : {}),
      ...(thinking.enabled || config.supportsTemperature === false || !anthropicSupportsSamplingParameters(model) ? {} : { temperature }),
      max_tokens: thinking.maxTokens,
      ...(resolvedTools ? { tools: promptCaching ? anthropicCacheableTools(resolvedTools) : resolvedTools } : {}),
      ...(thinking.extra || {}),
      ...(thinking.thinking ? { thinking: thinking.thinking } : {}),
      ...(thinking.outputConfig ? { output_config: thinking.outputConfig } : {}),
      ...(streaming ? { stream: true } : {}),
    };
    delete body.allowEmptyResponse;
    const serializedBody = JSON.stringify(body);
    const { promptChars, imageCount } = providerInputAccounting([body.system, body.messages, body.tools]);
    return { body, serializedBody, promptChars, imageCount, sourceTranscript, resolvedTools, promptCaching, thinking, providerMessageManifest: anthropicMessageManifest(body.messages) };
  };

  const estimateRequest = (options = {}) => {
    const request = buildRequest(options);
    return { ...contextUsageFromRequest({ promptChars: request.promptChars, bodyChars: request.serializedBody.length, imageCount: request.imageCount, model, api: 'anthropic-messages', modelCall: options.modelCall, clock }), requestedOutputTokens: request.body.max_tokens };
  };

  const complete = async ({ prompt, messages, temperature = config.temperature ?? 0.2, maxTokens = config.maxTokens ?? config.outputTokens ?? DEFAULT_MODEL_OUTPUT_TOKENS, tools = null, traceLogger, signal = null, onTextDelta = null, onThoughtDelta = null, onContextUsage = null, modelCall = null, recoveryContext = null, allowEmptyResponse = false } = {}) => {
    if (recoveryContext?.nextModelCall) modelCall = await recoveryContext.nextModelCall();
    const requestId = idFactory();
    const identity = providerIdentity(config);
    const callbackIdentity = { requestId, modelCall, ...requestWindow(config), provider: 'anthropic', providerName: identity.accountName, connectionId: identity.accountId };
    const timing = providerTiming({ identity, traceLogger, requestId, provider: 'anthropic', api: 'anthropic-messages', model, modelCall, contextBudgetTokens: config.contextTokens ?? config.contextWindow, clock });
    return settleProviderDiagnostics(traceLogger, async (recordResult) => {
      const streaming = typeof onTextDelta === 'function' || typeof onThoughtDelta === 'function';
      const { body, serializedBody, promptChars, imageCount, sourceTranscript, resolvedTools, promptCaching, thinking, providerMessageManifest } = buildRequest({ prompt, messages, temperature, maxTokens, tools, streaming, effortOverride: recoveryContext?.effortOverride });
      const headers = anthropicHeaders(config);
      // Keep trace inspection useful without retaining raw operator secrets.
      const diagnosticBody = { ...body, messages: body.messages.map((message) => ({
        ...message,
        content: message.content.map((block) => block?.type === 'thinking'
          ? { ...block, thinking: '[redacted]', ...('signature' in block ? { signature: '[redacted]' } : {}) }
          : block?.type === 'redacted_thinking'
            ? { ...block, ...('data' in block ? { data: '[redacted]' } : {}), ...('signature' in block ? { signature: '[redacted]' } : {}) }
            : block),
      })) };
      const providerRequestArtifact = await providerDiagnostic(() => traceLogger?.artifact?.(`provider-request-${requestId}.json`, redactStructuredJsonText(JSON.stringify(diagnosticBody)))) || null;
      const requestContextUsage = contextUsageFromRequest({ promptChars, bodyChars: serializedBody.length, imageCount, model, api: 'anthropic-messages', modelCall, clock });
      await providerCallback(() => onContextUsage?.(contextUsageCallback(requestContextUsage, requestContextUsage, { stage: 'request-estimate', ...callbackIdentity })));
      const stablePrefixHash = serializedMessageHash({ system: Array.isArray(body.system) ? body.system.slice(0, body.system.findLastIndex(block => block.cache_control) + 1) : sourceTranscript.filter(message => message.role === 'system').map(message => message.content), tools: body.tools || [] });
      await providerDiagnostic(() => traceLogger?.model?.({ stage: 'model-request', providerTiming: timing.projected, ...timing.ownership, requestId, modelCall, provider: 'anthropic', api: 'anthropic-messages', model, url, headers: redactHeaders(headers), messageCount: body.messages.length, promptChars, bodyChars: serializedBody.length, continuation: false, toolCount: resolvedTools?.length || 0, toolNames: resolvedTools?.map((tool) => tool.name).filter(Boolean) || [], providerMessageManifest, stablePrefixHash, promptCaching, thinking: thinking.enabled ? { mode: thinking.mode, effort: thinking.effort || null, budgetTokens: thinking.budgetTokens || null } : null, providerRequestArtifact, ts: clock() }));
      const response = await invokeProviderFetch(fetchImpl, url, { method: 'POST', headers, body: serializedBody, ...(signal ? { signal } : {}) }, { traceLogger, requestId, provider: 'anthropic', api: 'anthropic-messages', model, modelCall, recoveryContext, clock, timing });
      const responseBody = streaming ? await readAnthropicSse(response, { signal, maxBytes: config.maxResponseBytes, onTextDelta: timing.wrap(onTextDelta, 'text'), onThoughtDelta: timing.wrap(onThoughtDelta, 'thought'), onToolDelta: () => { try { timing.stream('tool'); } catch {} } }) : await readResponseTextBounded(response, config.maxResponseBytes);
      let data = streaming ? responseBody.data : null;
      if (!streaming) {
        try { data = responseBody.ok ? (responseBody.text ? JSON.parse(responseBody.text) : {}) : { error: { message: responseBody.error } }; }
        catch { data = { raw: responseBody.text }; }
      }
      const providerErrorEnvelope = responseBody.ok ? data?.error : null;
      const validation = responseBody.ok
        ? validateAnthropicEnvelope(data, allowEmptyResponse === true && (!streaming || responseBody.validEmptyStream))
        : {};
      const envelopeError = validation.error;
      if (envelopeError) data = { ...data, error: { message: envelopeError } };
      const ok = Boolean(response.ok) && responseBody.ok && !envelopeError;
      const candidateChoice = ok ? normalizeAnthropicChoice(data) : null;
      const maxTokensIncomplete = ok && candidateChoice?.finishReason === 'max_tokens';
      const success = ok && !maxTokensIncomplete;
      // An incomplete generation is still a failed call, but its accepted partial
      // text and protocol blocks remain available for diagnostics and recovery.
      const choice = candidateChoice;
      const assistantMessage = choice && !(choice.toolCalls || []).length ? anthropicAssistantMessageFromChoice(choice) : null;
      // Persist the exact provider assistant block sequence, including opaque
      // signed thinking, so continuation replay does not depend on an in-memory
      // side channel. continueWithToolResults recognizes this pending assistant
      // turn and appends only its matching tool results.
      const assistantBlocks = choice?.anthropic?.assistantBlocks;
      const pendingAssistantMessage = choice && (choice.toolCalls || []).length && assistantBlocks?.length
        ? { role: 'assistant', content: assistantBlocks }
        : null;
      const nativeTranscript = normalizeProviderMessages([...sourceTranscript, ...(pendingAssistantMessage ? [pendingAssistantMessage] : assistantMessage ? [assistantMessage] : [])]);
      const failureMessage = maxTokensIncomplete ? (candidateChoice?.text || (candidateChoice?.toolCalls || []).length ? 'model_max_tokens_incomplete' : 'model_max_tokens_empty') : (responseBody.error || data?.error?.message || `HTTP ${response.status}`);
      const failureDetails = responseBody.errorDetails || ((data?.error || data?.type) ? { ...(data?.error?.type ? { type: boundedText(data.error.type, 128) } : data?.type ? { type: boundedText(data.type, 128) } : {}), ...(data?.error?.code ? { code: boundedText(data.error.code, 128) } : {}), status: response.status } : null);
      const normalizedUsage = providerUsageValues(data?.usage, { provider:'anthropic', api:'anthropic-messages' });
      const result = { ok: success, ...(success && validation.emptyResponse ? { emptyResponse: true } : {}), requestId, provider: 'anthropic', api: 'anthropic-messages', model, status: response.status, choice, modelCall, responseId: providerResponseIdentifier(data?.id), responseModel: providerResponseModel(data?.model), usage: data?.usage || null, normalizedUsage, contextUsage: normalizedUsage.input === null ? requestContextUsage : contextUsageFromResponse(requestContextUsage, { input_tokens:normalizedUsage.input }, clock), error: success ? null : failureMessage, raw: success ? { responseBytes: responseBody.bytes, ...(streaming ? { streamedTextChars: choice?.text?.length || 0 } : {}) } : { error: { message: failureMessage, ...(failureDetails ? { details: failureDetails } : {}) } }, nativeTranscript, ...(choice?.anthropic?.assistantBlocks?.length ? { anthropicContinuation: { assistantBlocks: choice.anthropic.assistantBlocks } } : {}) };
      if (!success && !responseBody.ok) result.modelFailure = classifyModelFailure(responseBody, { signal });
      if (!success && providerErrorEnvelope) result.modelFailure = classifyModelFailure(markProviderEnvelopeFailure({}, providerErrorEnvelope));
      if (!success && response.ok && validation.validEmpty && (!streaming || responseBody.validEmptyStream)) result.modelFailure = emptyGenerationFailure();
      if (!success && signal?.aborted) result.cancelled = true;
      const settledResult = recordResult(providerFailureResult(result));
      if (result.choice?.text || result.choice?.toolCalls?.length) timing.useful(result.choice?.toolCalls?.length ? 'tool' : 'final-text');
      await providerCallback(() => onContextUsage?.(contextUsageCallback(requestContextUsage, result.contextUsage, {
        stage: 'response', ...callbackIdentity, responseModel: result.responseModel, responseId: result.responseId,
        responseStatus: response.status, responseOk: success,
      })));
      await providerDiagnostic(() => traceLogger?.model?.({ stage: 'model-response', requestId, modelCall, provider: 'anthropic', api: 'anthropic-messages', model, status: response.status, ok: success, usage: result.usage, normalizedUsage, contextUsage:result.contextUsage, contextBudgetTokens:config.contextTokens ?? config.contextWindow ?? null, cachedTokens: normalizedUsage.cached, stablePrefixHash, finishReason: result.choice?.finishReason || candidateChoice?.finishReason || null, responseChars: result.choice?.text?.length || 0, responseBytes: responseBody.bytes, streamed: streaming, ...(streaming ? { streamEventSequence: responseBody.eventSequence || [] } : {}), error: settledResult.error, ...(responseBody.errorDetails ? { errorDetails: settledResult.raw?.error?.details || {} } : {}), ts: clock() }));
      return settledResult;
    }, { timing, signal, protectedValues: providerErrorSecrets(config) });
  };

  return { provider: 'anthropic', api: 'anthropic-messages', model, url, supportsVision: true, estimateRequest, complete,
    prepareAccountHandoff: (method, args) => prepareAccountHandoff(method, args, 'anthropic'),
    async continueWithToolResults({ previousModel = null, baseMessages = [], toolCalls = [], toolResults = [], preparedMessages = null, ...options } = {}) {
    const preservedBlocks = anthropicContinuationBlocksForToolCalls(previousModel, toolCalls, baseMessages);
    const hasPreparedMessages = Array.isArray(preparedMessages) && preparedMessages.length > 0;
    const transcript = hasPreparedMessages
      ? preparedAnthropicContinuation(preparedMessages, toolCalls, preservedBlocks)
      : [...baseMessages];
    const persistedPendingAssistant = transcript.some((message) => sameProtocolCallIdentity(message, toolCalls));
    if (toolCalls.length && !persistedPendingAssistant) {
      transcript.push(preservedBlocks
        ? { role: 'assistant', content: preservedBlocks }
        : { role: 'assistant', content: '', tool_calls: toolCalls.map((call, index) => ({ id: call.id || `tool-call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments || {}) } })) });
    }
    if (!hasPreparedMessages) for (let index = 0; index < toolResults.length; index += 1) {
      transcript.push({ role: 'tool', tool_call_id: toolCalls[index]?.id || `tool-call-${index}`, content: toolOutputText(toolResults[index]) });
      const imageMessage = attachmentViewUserMessage(toolResults[index], toolCalls[index], index);
      if (imageMessage) transcript.push(imageMessage);
    }
    const result = await complete({ ...options, messages: transcript });
    if (result.ok || result.recoveryFailure || !preservedBlocks || !anthropicErrorLooksLikeSignedThinking(result)) return result;
    // Any failure during repair (including a denied physical dispatch) keeps
    // the original rejected provider receipt. Never repair again after a local
    // failure; the common gate owns the physical request budget.
    return settleProviderDiagnostics(options.traceLogger, async (recordResult) => {
      recordResult(result);
      await providerDiagnostic(() => options.traceLogger?.model?.({ stage: 'model-request-repair', requestId: result.requestId, provider: 'anthropic', api: 'anthropic-messages', model, reason: 'signed_thinking_rejected', error: result.error, ts: clock() }));
      const repairedTranscript = transcript.map((message) => {
        if (!sameProtocolCallIdentity(message, toolCalls) || !Array.isArray(message.content)) return message;
        return { ...message, content: message.content.filter((part) => part?.type !== 'thinking' && part?.type !== 'redacted_thinking') };
      });
      const repaired = await complete({ ...options, messages: repairedTranscript });
      if (repaired && typeof repaired === 'object') repaired.repairedContinuation = { reason: 'signed_thinking_rejected', originalRequestId: result.requestId };
      return repaired;
    });
  } };
}

export const __test__ = { anthropicUrl, normalizeAnthropicChoice, anthropicCachedTokens, anthropicThinkingConfig, supportsAnthropicThinking, supportsAdaptiveAnthropicThinking };


function validateAnthropicEnvelope(data, allowEmptyResponse) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'model_response_malformed_envelope' };
  if (data.error || data.type === 'error') return { error: data.error?.message || 'model_response_provider_error' };
  if (!Array.isArray(data.content)) return { error: 'model_response_malformed_envelope' };
  // max_tokens keeps the established bounded partial-result diagnostics.
  if (data.stop_reason === 'max_tokens') return {};
  if (!['end_turn', 'tool_use', 'stop_sequence'].includes(data.stop_reason)) return { error: `model_response_${data.stop_reason || 'missing_stop_reason'}` };
  // Preserve the established tool path: normalized invalid arguments become
  // paired tool errors so the model can correct them. Empty completion must
  // never swallow those calls or promote a malformed block to a no-op.
  const usable = data.content.some(block =>
    (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) ||
    (block?.type === 'tool_use' && typeof block.name === 'string' && block.name &&
      typeof block.id === 'string' && block.input && typeof block.input === 'object') ||
    (block?.type === 'image' && block.source));
  if (usable) return {};
  const empty = data.content.every(block =>
    (block?.type === 'text' && typeof block.text === 'string' && !block.text.trim()) ||
    (block?.type === 'thinking' && typeof block.thinking === 'string' && typeof block.signature === 'string') ||
    (block?.type === 'redacted_thinking' && typeof block.data === 'string'));
  if (!empty || data.stop_reason === 'tool_use') return { error: 'model_response_empty' };
  return allowEmptyResponse ? { emptyResponse: true } : { error: 'model_response_empty', validEmpty: true };
}
