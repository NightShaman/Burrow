import { responseReasoningItem, isResponsesReasoning, responseTimingItem, canReplayResponsesTiming } from './openai-reasoning.mjs';
import { DEFAULT_MAX_RESPONSE_BYTES, MAX_MODEL_TEXT_CHARS, boundedText, normalizeToolCall, jsonText, providerResponseModel, providerResponseIdentifier } from './adapter-primitives.mjs';
import { isGoogleOpenAICompatible } from './google-wire.mjs';
import { readProviderChunk } from './provider-fetch.mjs';
import { markProviderEnvelopeFailure, markProviderStreamTruncated } from '../model-failure.mjs';
function trimSlash(value) { return String(value || '').replace(/\/+$/, ''); }

function isEmptyResponsesText(part) {
  return part?.type === 'output_text' && typeof part.text === 'string' && !part.text.trim();
}

function isEmptyResponsesOutput(data) {
  if (data.incomplete_details != null || (data.output_text != null && (
    typeof data.output_text !== 'string' || data.output_text.trim()
  ))) return false;
  if (data.output === undefined) return typeof data.output_text === 'string';
  return Array.isArray(data.output) && data.output.every(item =>
    (item?.status == null || item.status === 'completed') && (
      item?.type === 'reasoning' || responseTimingItem(item) ||
      (item?.type === 'message' && (item.role == null || item.role === 'assistant') &&
        Array.isArray(item.content) && item.content.every(isEmptyResponsesText))
    ));
}

function isEmptyChatMessage(message) {
  return (message.role == null || message.role === 'assistant') &&
    (message.content == null || (typeof message.content === 'string' && !message.content.trim())) &&
    message.refusal == null && message.audio == null && message.function_call == null &&
    (message.tool_calls == null || (Array.isArray(message.tool_calls) && !message.tool_calls.length));
}

function emptyGeneration(valid, allowEmptyResponse) {
  if (!valid) return { error: 'model_response_empty' };
  return allowEmptyResponse === true ? { emptyResponse: true } : { error: 'model_response_empty', validEmpty: true };
}

export function validateOpenAIEnvelope(data, mode, allowEmptyResponse = false) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'model_response_malformed_envelope' };
  if (data.error) return { error: data.error.message || 'model_response_provider_error' };
  if (mode === 'openai-responses') {
    if (data.status === 'incomplete' && data.incomplete_details?.reason === 'reasoning_deadline_exceeded') return { error: 'model_response_reasoning_deadline_exceeded' };
    if (data.status !== 'completed') return { error: `model_response_${data.status || 'missing_status'}` };
    if (!Array.isArray(data.output) && typeof data.output_text !== 'string') return { error: 'model_response_malformed_envelope' };
    if (Array.isArray(data.output) && data.output.some(item => Array.isArray(item?.content) && item.content.some(part => part?.type === 'refusal'))) {
      return { error: 'model_response_refusal' };
    }
    const choice = normalizeResponseChoice(data);
    if (choice.toolCalls.some(call => call.argumentsError)) return { error: 'model_tool_call_arguments_invalid' };
    const media = Array.isArray(data.output) && data.output.some(item => item?.type === 'image_generation_call' && typeof item.result === 'string' && item.result.length);
    if (choice.text.trim() || choice.toolCalls.length || media) return {};
    return emptyGeneration(isEmptyResponsesOutput(data), allowEmptyResponse);
  }
  const choice = data.choices?.[0];
  if (!Array.isArray(data.choices) || !choice || !choice.message || typeof choice.message !== 'object' || Array.isArray(choice.message)) {
    return { error: 'model_response_malformed_envelope' };
  }
  if (!['stop', 'tool_calls', 'function_call'].includes(choice.finish_reason)) return { error: `model_response_${choice.finish_reason || 'missing_finish_reason'}` };
  if (choice.message.content != null && typeof choice.message.content !== 'string') {
    return { error: 'model_response_malformed_envelope' };
  }
  if (choice.message.refusal != null) return { error: 'model_response_refusal' };
  if (choice.message.tool_calls != null && (!Array.isArray(choice.message.tool_calls) || choice.message.tool_calls.some(call => !call || typeof call !== 'object'))) {
    return { error: 'model_response_malformed_envelope' };
  }
  const normalized = normalizeChoice(data);
  if (normalized.toolCalls.some(call => call.argumentsError)) return { error: 'model_tool_call_arguments_invalid' };
  const media = choice.message.audio && typeof choice.message.audio === 'object'
    && (typeof choice.message.audio.data === 'string' || typeof choice.message.audio.id === 'string');
  if (normalized.text.trim() || normalized.toolCalls.length || media) return {};
  return emptyGeneration(choice.finish_reason === 'stop' && isEmptyChatMessage(choice.message) &&
    (choice.message.role === 'assistant' || Object.hasOwn(choice.message, 'content')), allowEmptyResponse);
}
export function isChatGptBackendBaseUrl(value) { const raw=trimSlash(value); if (!raw) return false; try { const url=new URL(raw); const pathname=url.pathname.replace(/\/+$/,''); return url.hostname.toLowerCase()==='chatgpt.com' && ['/backend-api','/backend-api/v1','/backend-api/codex','/backend-api/codex/v1'].includes(pathname); } catch { return false; } }

// Native ChatGPT OAuth uses the Codex backend contract; generic compatible
// endpoints must not acquire native affinity behavior from names or ports.
export function isCodexBackendConfig(config = {}) {
  return isChatGptBackendBaseUrl(config.baseUrl || config.apiBaseUrl || config.url);
}
function codexResponsesUrl(baseUrl) { const url=new URL(trimSlash(baseUrl)); url.pathname='/backend-api/codex/responses'; url.search=''; url.hash=''; return url.toString(); }
export function completionUrl(config={}) { const baseUrl=trimSlash(config.baseUrl||config.apiBaseUrl||config.url); if(!baseUrl) throw new Error('model baseUrl is required'); if(isChatGptBackendBaseUrl(baseUrl)) return codexResponsesUrl(baseUrl); if(config.chatCompletionsPath) return `${baseUrl}/${String(config.chatCompletionsPath).replace(/^\/+/, '')}`; if(baseUrl.endsWith('/chat/completions')) return baseUrl; if(baseUrl.endsWith('/v1')||(isGoogleOpenAICompatible(config)&&baseUrl.endsWith('/openai'))) return `${baseUrl}/chat/completions`; return `${baseUrl}/v1/chat/completions`; }
export function responsesUrl(config={}) { const baseUrl=trimSlash(config.baseUrl||config.apiBaseUrl||config.url); if(!baseUrl) throw new Error('model baseUrl is required'); if(isChatGptBackendBaseUrl(baseUrl)) return codexResponsesUrl(baseUrl); if(config.responsesPath) return `${baseUrl}/${String(config.responsesPath).replace(/^\/+/, '')}`; if(baseUrl.endsWith('/responses')) return baseUrl; if(baseUrl.endsWith('/v1')||(isGoogleOpenAICompatible(config)&&baseUrl.endsWith('/openai'))) return `${baseUrl}/responses`; return `${baseUrl}/v1/responses`; }
export function apiMode(config={}) { const requested=config.api||config.mode||'openai-chat-completions'; return isChatGptBackendBaseUrl(config.baseUrl||config.apiBaseUrl||config.url)?'openai-responses':requested; }
export { trimSlash };


function normalizeChoice(data = {}) {
  const choice = data.choices?.[0] || null;
  const text = String(choice?.message?.content ?? choice?.text ?? '');
  return {
    index: choice?.index ?? 0,
    finishReason: choice?.finish_reason ?? choice?.finishReason ?? null,
    // Do not retain the provider's message object: compatible servers often
    // add reasoning/debug fields here that the runtime never consumes.
    message: { role: boundedText(choice?.message?.role || 'assistant', 64), content: text },
    text,
    toolCalls: (choice?.message?.tool_calls || []).map(normalizeToolCall),
  };
}

function textFromResponses(data = {}) {
  if (typeof data.output_text === 'string') return data.output_text;
  const chunks = [];
  for (const item of (Array.isArray(data.output) ? data.output : [])) {
    if (item?.type !== 'message') continue;
    for (const part of (Array.isArray(item?.content) ? item.content : [])) {
      if (typeof part?.text === 'string') chunks.push(part.text);
    }
  }
  return chunks.join('');
}

function normalizeResponseToolCalls(data = {}) {
  return compactResponseToolOutput(data.output).map(normalizeToolCall);
}

function compactResponseToolOutput(output = []) {
  if (!Array.isArray(output)) return [];
  return output
    .filter((item) => item?.type === 'function_call' || item?.type === 'tool_call')
    .map((item, index) => ({
      type: item.type === 'tool_call' ? 'tool_call' : 'function_call',
      id: String((item.call_id || item.id || `tool-call-${index}`) ?? ''),
      call_id: String((item.call_id || item.id || `tool-call-${index}`) ?? ''),
      providerItemId: String(item.providerItemId ?? item.id ?? ''),
      name: String((item.name || item.function?.name) ?? ''),
      arguments: typeof item.arguments === 'string' ? item.arguments : jsonText(item.arguments !== undefined ? item.arguments : item.function?.arguments),
    }));
}

function mergeResponseFunctionCall(calls, fragment = {}) {
  let outputIndex = Number.isInteger(fragment.output_index) ? fragment.output_index : Number.isInteger(fragment.index) ? fragment.index : calls.length;
  if (outputIndex < 0) return false;
  const callId = fragment.call_id || fragment.item?.call_id || fragment.item?.id || fragment.id || `tool-call-${outputIndex}`;
  const explicitCallId = fragment.call_id || fragment.item?.call_id;
  const matchingIndex = explicitCallId ? calls.findIndex((call) => call?.call_id === explicitCallId) : -1;
  if (matchingIndex >= 0) outputIndex = matchingIndex;
  const providerItemId = Object.hasOwn(fragment, 'providerItemId')
    ? fragment.providerItemId : fragment.item?.id || fragment.id || '';
  const prior = calls[outputIndex] || { type: 'function_call', id: callId, call_id: callId, providerItemId, name: null, arguments: '' };
  const name = fragment.name || fragment.item?.name || fragment.function?.name || prior.name;
  const argumentFragment = typeof fragment.delta === 'string'
    ? fragment.delta
    : typeof fragment.arguments === 'string'
      ? fragment.arguments
      : typeof fragment.item?.arguments === 'string'
        ? fragment.item.arguments
        : typeof fragment.function?.arguments === 'string'
          ? fragment.function.arguments
          : '';
  const replaceArguments = typeof fragment.arguments === 'string' || typeof fragment.item?.arguments === 'string' || typeof fragment.function?.arguments === 'string';
  if (explicitCallId && calls[outputIndex] && prior.call_id !== explicitCallId) return false;
  if (prior.name && name && prior.name !== name) return false;
  if (replaceArguments && prior.arguments && !argumentFragment.startsWith(prior.arguments)) return false;
  const nextArguments = replaceArguments ? argumentFragment : `${prior.arguments || ''}${argumentFragment}`;
  calls[outputIndex] = {
    type: 'function_call',
    id: String((prior.call_id || callId) ?? ''),
    call_id: String((prior.call_id || callId) ?? ''),
    providerItemId: String((prior.providerItemId || providerItemId) ?? ''),
    name: String((name) ?? ''),
    arguments: nextArguments,
  };
  return true;
}

// A Responses output item carries more than the prose and call payload the
// runtime consumes: the provider's item identity, its terminal status, and the
// structure of its output text. Those fields belong to the round the provider
// returned, so ordered replay must return them unchanged. Nothing is
// synthesized, and unknown vendor fields stay excluded.
function supportedOutputTextPart(part) {
  if (part?.type !== 'output_text' || typeof part.text !== 'string') return null;
  return {
    type: 'output_text',
    text: part.text,
    ...(Array.isArray(part.annotations) ? { annotations: structuredClone(part.annotations) } : {}),
    ...(Array.isArray(part.logprobs) ? { logprobs: structuredClone(part.logprobs) } : {}),
  };
}

function structuredOutputContent(content) {
  if (!Array.isArray(content)) return null;
  const parts = content.map(supportedOutputTextPart);
  // Retain every supported part, including plain text and empty parts: their
  // boundaries cannot be recovered from the flattened display text.
  return parts.every(Boolean) ? parts : null;
}

function supportedMessageItemFields(item) {
  const content = structuredOutputContent(item?.content);
  return {
    ...(typeof item?.id === 'string' && item.id ? { id: item.id } : {}),
    ...(item && Object.hasOwn(item, 'status') ? { status: item.status } : {}),
    ...(content ? { content } : {}),
  };
}

function supportedCallItemFields(item) {
  // Raw provider items carry their own identity in `id`. The streaming assembly
  // mirrors `call_id` there and keeps a supplied item id in `providerItemId`,
  // which is empty when no item id was supplied. Equality with call_id does
  // not imply that a supplied identity is a fallback.
  const itemId = item && Object.hasOwn(item, 'providerItemId') ? item.providerItemId : item?.id;
  return {
    ...(typeof itemId === 'string' && itemId ? { itemId } : {}),
    ...(item && Object.hasOwn(item, 'status') ? { status: item.status } : {}),
  };
}

// Opaque continuation state is the account-bound part of a round: only it is
// withheld from another adapter owner. A supplied item id, status and
// output-text structure are visible fields of items replayed in full, so they
// travel with the text and calls they belong to.
function portableResponsesOutputOrder(order) {
  return (Array.isArray(order) ? order : []).filter(item => !['reasoning', 'timing'].includes(item?.kind));
}

function normalizeResponseChoice(data = {}) {
  const text = textFromResponses(data);
  return {
    index: 0,
    finishReason: boundedText(data.status, 128) || null,
    message: { role: 'assistant', content: text },
    text,
    toolCalls: normalizeResponseToolCalls(data),
    outputOrder: (Array.isArray(data.output) ? data.output : []).flatMap(item => {
      if (item?.type === 'function_call' || item?.type === 'tool_call') return [{ kind: 'call', callId: item.call_id || item.id, ...supportedCallItemFields(item) }];
      const timing = responseTimingItem(item);
      if (timing) return [{ kind: 'timing', item: timing }];
      if (responseReasoningItem(item)) return [{ kind: 'reasoning', id: item.id }];
      const text = (Array.isArray(item?.content) ? item.content : []).filter(part => typeof part?.text === 'string').map(part => part.text).join('');
      return item?.type === 'message' ? [{ kind: 'text', text, ...(Object.hasOwn(item, 'phase') ? { phase: item.phase } : {}), ...supportedMessageItemFields(item) }] : [];
    }),
  };
}

function contentPartToResponses(part = {}) {
  if (part.type === 'text') return { type: 'input_text', text: String(part.text || '') };
  if (part.type === 'image_url') return { type: 'input_image', image_url: part.image_url?.url || part.image_url || part.url || '' };
  return part;
}

function messageContentToResponses(content) {
  if (!Array.isArray(content)) return String(content || '');
  return content.map(contentPartToResponses);
}

// Replay the provider's supported message content, including plain-part
// boundaries. Legacy entries without retained content or item fields use their
// prose fallback. Both shapes are rebuilt from supported fields so unknown
// fields in stored or foreign order entries stay off the wire.
function orderedResponsesMessage(part) {
  const identity = {
    ...(typeof part.id === 'string' && part.id ? { id: part.id } : {}),
    ...(Object.hasOwn(part, 'status') ? { status: part.status } : {}),
  };
  const content = structuredOutputContent(part.content);
  const phase = Object.hasOwn(part, 'phase') ? { phase: part.phase } : {};
  if (!content && !Object.keys(identity).length) return { role: 'assistant', content: String(part.text ?? ''), ...phase };
  return { type: 'message', role: 'assistant', ...identity, content: content || [{ type: 'output_text', text: String(part.text ?? '') }], ...phase };
}

function orderedResponsesFunctionCall(call, part = {}) {
  const fn = call.function || call;
  return {
    type: 'function_call',
    ...(typeof part.itemId === 'string' && part.itemId ? { id: part.itemId } : {}),
    call_id: String(call.id || call.call_id),
    name: String(fn.name || ''),
    arguments: typeof fn.arguments === 'string' ? fn.arguments : jsonText(fn.arguments ?? {}),
    ...(Object.hasOwn(part, 'status') ? { status: part.status } : {}),
  };
}

function messagesToResponsesInput(messages, prompt, reasoningOwner = null, estimate = false, persistentRunId = null) {
  if (!messages?.length) return String(prompt || '');
  const input = [];
  for (const message of messages) {
    const order = message?.role === 'assistant' && message.responsesOutputOrder;
    if (Array.isArray(order)) {
      const calls = message.tool_calls || [];
      let callIndex = 0;
      for (const part of order) {
        if (part.kind === 'text') input.push(orderedResponsesMessage(part));
        else if (part.kind === 'call') {
          const call = calls[callIndex++];
          if (!call) continue;
          input.push(orderedResponsesFunctionCall(call, part));
        } else if (part.kind === 'timing' && canReplayResponsesTiming(message, reasoningOwner, persistentRunId)) {
          const timing = responseTimingItem(part.item);
          if (timing) input.push(timing);
        } else if (part.kind === 'reasoning' && (estimate || message.responsesOutputOwner === reasoningOwner)) {
          const state = message.responsesReasoning?.items?.find(item => item.id === part.id);
          const reasoning = responseReasoningItem({ ...state, type: 'reasoning' });
          if (reasoning) input.push(reasoning);
        }
      }
      for (; callIndex < calls.length; callIndex++) input.push(orderedResponsesFunctionCall(calls[callIndex]));
      continue;
    }
    const state = message?.role === 'assistant' && message.responsesReasoning;
    const items = isResponsesReasoning(state) && (estimate || (reasoningOwner !== null && state.owner === reasoningOwner)) ? state.items : [];
    let reasoningIndex = 0;
    const emitReasoning = (position) => {
      while (items[reasoningIndex]?.position === position) {
        input.push(responseReasoningItem({ ...items[reasoningIndex++], type: 'reasoning' }));
      }
    };
    emitReasoning(0);
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      // Chat-style assistants can carry prose and calls in the same message.
      // Responses needs both items: keep the prose once, before the calls,
      // without manufacturing an empty message for tool-only rounds. Reasoning
      // positions count calls, so this text must not advance that cursor.
      const content = messageContentToResponses(message.content);
      if (content.length) input.push({ role: 'assistant', content, ...(Object.hasOwn(message, 'phase') ? { phase: message.phase } : {}) });
      for (const [index, call] of message.tool_calls.entries()) {
        const fn = call.function || call;
        input.push({
          type: 'function_call',
          call_id: String(call.id || call.call_id || `tool-call-${input.length}`),
          name: String(fn.name || call.name || ''),
          arguments: typeof fn.arguments === 'string' ? fn.arguments : jsonText(fn.arguments ?? call.arguments ?? {}),
        });
        emitReasoning(index + 1);
      }
      continue;
    }
    if (message?.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: String(message.tool_call_id || message.id || `tool-call-${input.length}`),
        output: typeof message.content === 'string' ? message.content : JSON.stringify(message.content || ''),
      });
      continue;
    }
    const item = { role: message.role || 'user', content: messageContentToResponses(message.content), ...(message.role === 'assistant' && Object.hasOwn(message, 'phase') ? { phase: message.phase } : {}) };
    if (message?.metadata?.providerMessageSource) {
      Object.defineProperty(item, 'metadata', {
        value: { providerMessageSource: message.metadata.providerMessageSource },
        enumerable: false,
      });
    }
    input.push(item);
  }
  return input;
}

function responseApiTool(tool = {}) {
  const fn = tool.function || tool;
  return {
    type: 'function',
    name: fn.name,
    description: fn.description || '',
    // Preserve optional arguments; Responses otherwise normalizes tools into strict schemas.
    strict: false,
    parameters: fn.parameters || { type: 'object', properties: {} },
  };
}

function toolNames(tools = []) {
  if (!Array.isArray(tools)) return [];
  return tools.map((tool) => tool?.function?.name || tool?.name).filter(Boolean);
}

async function notifyStreamDelta(callback, delta, totalChars, thoughtPartial = false) {
  if ((!delta && !thoughtPartial) || typeof callback !== 'function') return;
  // Delivery is advisory. A client transport failure must not invalidate a
  // provider response or the authoritative final transcript.
  try { await callback({ delta, totalChars, ...(thoughtPartial ? { thoughtPartial: true } : {}) }); } catch {}
}

function streamToolCallFailure(calls, fragment = {}) {
  const index = Number.isInteger(fragment.index) ? fragment.index : calls.length;
  return index < 0 ? `model_tool_call_index_invalid:${index}` : null;
}

function responseFunctionCallFailure(calls, fragment = {}) {
  const outputIndex = Number.isInteger(fragment.output_index) ? fragment.output_index : Number.isInteger(fragment.index) ? fragment.index : calls.length;
  return outputIndex < 0 ? `model_tool_call_index_invalid:${outputIndex}` : null;
}

function mergeStreamToolCall(calls, fragment = {}) {
  const index = Number.isInteger(fragment.index) ? fragment.index : calls.length;
  if (index < 0) return false;
  const prior = calls[index] || { id: null, type: 'function', function: { name: null, arguments: '' } };
  const argumentFragment = String(fragment.function?.arguments || '');
  const priorArguments = String(prior.function?.arguments || '');
  calls[index] = {
    ...prior,
    id: String((fragment.id || prior.id) ?? ''),
    type: boundedText(fragment.type || prior.type || 'function', 64),
    function: {
      ...prior.function,
      ...(fragment.function?.name ? { name: String((fragment.function.name) ?? '') } : {}),
      arguments: priorArguments + argumentFragment,
    },
  };
  return true;
}

// OpenAI-compatible servers commonly use SSE for both Chat Completions and
// Responses. Output text becomes the persisted assistant answer. Provider
// thought deltas are transient and separate from the encrypted items used
// exclusively by the native continuation transcript.
function compactUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  // Usage is telemetry, not provider output. Retain the bounded token counters
  // and their nested cache/detail counters (not arbitrary vendor graphs).
  const compact = {};
  const scalarKeys = ['prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens', 'total_tokens', 'cached_tokens', 'reasoning_tokens'];
  for (const key of scalarKeys) {
    if (usage[key] !== null && usage[key] !== undefined && usage[key] !== '' && typeof usage[key] !== 'boolean' && Number.isFinite(Number(usage[key]))) compact[key] = Number(usage[key]);
  }
  for (const key of ['prompt_tokens_details', 'input_tokens_details', 'completion_tokens_details', 'output_tokens_details']) {
    const details = usage[key];
    if (!details || typeof details !== 'object' || Array.isArray(details)) continue;
    const compactDetails = {};
    for (const detailKey of ['cached_tokens', 'audio_tokens', 'text_tokens', 'reasoning_tokens']) {
      if (details[detailKey] !== null && details[detailKey] !== undefined && details[detailKey] !== '' && typeof details[detailKey] !== 'boolean' && Number.isFinite(Number(details[detailKey]))) compactDetails[detailKey] = Number(details[detailKey]);
    }
    if (Object.keys(compactDetails).length) compact[key] = compactDetails;
  }
  return Object.keys(compact).length ? compact : null;
}

function compactResponseCompletion(response = {}) {
  // `response.completed` can contain vendor reasoning, annotations, and output
  // graphs. The streaming adapter already owns bounded deltas; keep only the
  // terminal identifiers and usage telemetry it actually needs.
  const usage = compactUsage(response?.usage);
  const outputText = typeof response?.output_text === 'string'
    ? response.output_text
    : '';
  const toolOutput = compactResponseToolOutput(response?.output);
  return {
    ...(providerResponseIdentifier(response?.id) ? { id: providerResponseIdentifier(response.id) } : {}),
    ...(providerResponseModel(response?.model) ? { model: providerResponseModel(response.model) } : {}),
    ...(typeof response?.status === 'string' ? { status: boundedText(response.status, 64) } : {}),
    ...(outputText ? { output_text: outputText } : {}),
    ...(toolOutput.length ? { output: toolOutput } : {}),
    ...(usage ? { usage: Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined)) } : {}),
  };
}

async function readResponseSseBounded(response, { mode, allowEmptyResponse = false, maxBytes = DEFAULT_MAX_RESPONSE_BYTES, onTextDelta = null, onThoughtDelta = null, onToolDelta = null } = {}) {
  // The existing transport allocation owns each parser envelope as well as
  // retained answer text. Preserve the prior 1 MiB parser allocation floor
  // for small answer budgets, which must still report text-budget overflow.
  // A separate 1 MiB ceiling rejected valid terminal snapshots even when they
  // fit that configured allocation. Count UTF-8 bytes.
  maxBytes = Number(maxBytes);
  if (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    try { await response?.body?.cancel?.(); } catch {}
    return { ok: false, bytes: 0, error: 'invalid_model_response_budget', data: null, streamedTextChars: 0 };
  }
  if (maxBytes === 0) {
    try { await response?.body?.cancel?.(); } catch {}
    return { ok: false, bytes: 0, error: 'model_response_budget_exhausted', data: null, streamedTextChars: 0 };
  }
  const parserBytes = Math.max(1024 * 1024, maxBytes);
  // A provider terminal owns the result; transport teardown is best effort and
  // must not keep a completed/failed generation waiting for the peer's EOF.
  const cancelStream = (stream) => {
    try { Promise.resolve(stream?.cancel?.()).catch(() => {}); } catch {}
  };
  // SSE is consumed incrementally. Cumulative wire traffic is not retained
  // memory; event, carry, text and tool-argument bounds apply below instead.
  const reader = response?.body?.getReader?.();
  if (!reader) return { ok: false, bytes: 0, error: 'model_stream_unavailable', data: null, streamedTextChars: 0 };
  const decoder = new TextDecoder();
  let buffer = '';
  let bytes = 0;
  let text = '';
  let textBytes = 0;
  let thoughtChars = 0;
  let finalData = null;
  let emptyTerminal = false;
  let emptyStream = true;
  let streamError = null;
  let streamErrorDetails = null;
  let providerErrorEnvelope = null;
  let finishReason = null;
  let terminalSeen = false;
  let terminalEventSeen = false;
  let usage = null;
  let responsesModel = null;
  let responsesId = null;
  let chatResponseModel = null;
  let chatResponseId = null;
  const toolCalls = [];
  const responseToolCalls = [];
  const responseReasoning = new Map();
  const responseOutputItems = new Map();
  // The incremental call assembly below owns call identity and arguments. Only
  // the supported item fields it does not model are kept here, and only from
  // completed snapshots: an added item's status is not the round's status.
  const responseCallItems = new Map();
  const collectCallItem = (item) => {
    if (!['function_call', 'tool_call'].includes(item?.type) || !Object.hasOwn(item, 'status')) return;
    const key = String(item.call_id ?? item.id ?? '');
    if (key) responseCallItems.set(key, { status: item.status });
  };
  const collectReasoning = (item, index) => {
    const reasoning = responseReasoningItem(item);
    if (!reasoning || !Number.isInteger(index) || index < 0) return;
    // Only completed snapshots are collected. Replace rather than merge: an
    // added item's ciphertext may be incomplete, and absence/null in the
    // completed snapshot must remain authoritative.
    responseReasoning.set(reasoning.id, { index, item: reasoning });
  };
  let toolCallFailure = null;
  const recordToolCallFailure = (failure) => {
    if (!toolCallFailure && failure) toolCallFailure = failure;
  };
  let dataLines = [];
  let dataBytes = 0;
  const emit = async (delta, terminalSnapshot = false) => {
    const deltaBytes = Buffer.byteLength(String(delta || ''));
    if (textBytes + deltaBytes > maxBytes) {
      streamError = 'model_response_text_budget_exceeded';
      return;
    }
    const safe = String(delta || '');
    if (!safe) return;
    text += safe;
    textBytes += deltaBytes;
    if (terminalSnapshot) { try { await onTextDelta?.({ delta: safe, totalChars: text.length }, true); } catch {} }
    else await notifyStreamDelta(onTextDelta, safe, text.length);
  };
  // JSON escapes can split a scalar across SSE events. Hold only the high
  // surrogate, never publish half a pair or resume after dropping a scalar.
  let pendingHigh = '';
  let thoughtPartial = false;
  const emitThought = async (delta) => {
    if (!delta || thoughtPartial) return;
    const input = pendingHigh + delta;
    const remaining = MAX_MODEL_TEXT_CHARS - thoughtChars;
    thoughtPartial = input.length > remaining;
    let safe = input.slice(0, remaining);
    pendingHigh = '';
    if (/[\uD800-\uDBFF]$/.test(safe)) {
      if (!thoughtPartial) pendingHigh = safe.at(-1);
      safe = safe.slice(0, -1);
    }
    thoughtChars += safe.length;
    // A nonempty delta after an exact fit yields a single flag-only update.
    await notifyStreamDelta(onThoughtDelta, safe.toWellFormed(), thoughtChars, thoughtPartial);
  };
  const consumeEvent = async () => {
    if (!dataLines.length) return;
    const raw = dataLines.join('\n');
    dataLines = [];
    dataBytes = 0;
    if (!raw) return;
    if (raw === '[DONE]') {
      if (mode !== 'openai-responses') terminalSeen = terminalEventSeen = true;
      return;
    }
    let event;
    try { event = JSON.parse(raw); } catch { streamError = 'model_stream_malformed_event'; return; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      streamError = 'model_stream_malformed_event';
      return;
    }
    if (mode === 'openai-responses') {
      if (typeof event.type !== 'string') emptyStream = false;
      // Failure evidence can arrive on an in-progress snapshot before an
      // apparently clean terminal. It cannot be erased by a later completion.
      if ((event.response?.error || event.error) && !['response.failed', 'response.incomplete', 'error'].includes(event.type)) {
        providerErrorEnvelope = event.response?.error || event.error;
        streamError = boundedText(providerErrorEnvelope.message || 'model_response_provider_error', 500);
        streamErrorDetails = { eventType: event.type, ...(providerErrorEnvelope.type ? { type: boundedText(providerErrorEnvelope.type, 128) } : {}),
          ...(providerErrorEnvelope.code ? { code: boundedText(providerErrorEnvelope.code, 128) } : {}),
          ...(providerErrorEnvelope.param ? { param: boundedText(providerErrorEnvelope.param, 128) } : {}) };
        return;
      }
      if (event?.type === 'response.created' || event?.type === 'response.in_progress') {
        if (providerResponseModel(event.response?.model)) responsesModel = providerResponseModel(event.response.model);
        if (providerResponseIdentifier(event.response?.id)) responsesId = providerResponseIdentifier(event.response.id);
      }
      if ((typeof event.type === 'string' && event.type.startsWith('response.refusal.')) ||
        (['response.content_part.added', 'response.content_part.done'].includes(event.type) && event.part?.type === 'refusal')) { streamError = 'model_response_refusal'; return; }
      if (emptyStream &&
        (event.type === 'response.output_item.added' || event.type === 'response.output_item.done')) {
        const item = event.type === 'response.output_item.added' && event.item
          ? { ...event.item, status: null }
          : event.item;
        emptyStream = isEmptyResponsesOutput({ output: [item] });
      }
      if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') {
        emptyStream &&= isEmptyResponsesText(event.part);
      }
      if (event?.type === 'response.output_text.delta' && typeof event.delta !== 'string') emptyStream = false;
      if (event?.type === 'response.output_text.done' && (typeof event.text !== 'string' || event.text.trim())) emptyStream = false;
      if (event?.type === 'response.output_text.delta' && typeof event.delta === 'string') await emit(event.delta);
      if ((event?.type === 'response.reasoning.delta' || event?.type === 'response.reasoning_summary_text.delta') && typeof event.delta === 'string') await emitThought(event.delta);
      if (event?.type === 'response.output_item.done') { collectReasoning(event.item, event.output_index); collectCallItem(event.item); }
      if (event?.type === 'response.output_item.done' && Number.isInteger(event.output_index) && event.item && !['function_call', 'tool_call', 'reasoning'].includes(event.item.type)) responseOutputItems.set(event.output_index, event.item);
      if ((event?.type === 'response.output_item.added' || event?.type === 'response.output_item.done') && (event.item?.type === 'function_call' || event.item?.type === 'tool_call')) {
        recordToolCallFailure(responseFunctionCallFailure(responseToolCalls, event));
        if (!toolCallFailure && !mergeResponseFunctionCall(responseToolCalls, event)) recordToolCallFailure('model_tool_call_conflict');
      }
      // IDs, function names, item-added and final snapshots are metadata.
      // Only nonempty argument bytes constitute a streaming tool delta.
      if (event?.type === 'response.function_call_arguments.delta') {
        recordToolCallFailure(responseFunctionCallFailure(responseToolCalls, event));
        if (!toolCallFailure && !mergeResponseFunctionCall(responseToolCalls, event)) recordToolCallFailure('model_tool_call_conflict');
        if (!toolCallFailure && typeof event.delta === 'string' && event.delta.length) await onToolDelta?.();
      }
      if (event?.type === 'response.function_call_arguments.done') {
        recordToolCallFailure(responseFunctionCallFailure(responseToolCalls, event));
        if (!toolCallFailure && !mergeResponseFunctionCall(responseToolCalls, event)) recordToolCallFailure('model_tool_call_conflict');
      }
      if (event?.type === 'response.completed') terminalEventSeen = true;
      if (event?.type === 'response.completed' && event.response && typeof event.response === 'object') {
        terminalSeen = event.response.status === 'completed';
        emptyTerminal = !event.response.error && isEmptyResponsesOutput(event.response);
        if (Array.isArray(event.response.output) && event.response.output.some(item =>
          Array.isArray(item?.content) && item.content.some(part => part?.type === 'refusal'))) {
          streamError = 'model_response_refusal';
          return;
        }
        if (Buffer.byteLength(textFromResponses(event.response)) > maxBytes) { streamError = 'model_response_text_budget_exceeded'; return; }
        finalData = compactResponseCompletion(event.response);
        if (!text && !finalData.output_text) {
          const snapshotText = textFromResponses(event.response);
          if (snapshotText) finalData.output_text = snapshotText;
        }
        if (!finalData.model && responsesModel) finalData.model = responsesModel;
        if (!finalData.id && responsesId) finalData.id = responsesId;
        usage = finalData.usage || usage;
        if (!text && finalData.output_text) await emit(finalData.output_text, true);
        let callIndex = 0;
        for (const [index, item] of (Array.isArray(event.response.output) ? event.response.output : []).entries()) {
          collectReasoning(item, index);
          if (item?.type === 'message' || responseTimingItem(item)) responseOutputItems.set(index, item);
          if (!['function_call', 'tool_call'].includes(item?.type)) continue;
          collectCallItem(item);
          const call = finalData.output[callIndex++];
          const prior = responseToolCalls.find((item) => item?.call_id === call.call_id);
          if (prior && ((prior.name && prior.name !== call.name) || (prior.arguments && prior.arguments !== call.arguments))) {
            recordToolCallFailure('model_tool_call_conflict');
          } else if (!mergeResponseFunctionCall(responseToolCalls, { ...call, output_index: responseToolCalls[index] ? responseToolCalls.length : index })) recordToolCallFailure('model_tool_call_conflict');
        }
      }
      if (event?.type === 'response.incomplete') {
        terminalEventSeen = true;
        streamError = event.response?.incomplete_details?.reason === 'reasoning_deadline_exceeded'
          ? 'model_response_reasoning_deadline_exceeded' : 'model_response_incomplete';
        streamErrorDetails = {
          eventType: 'response.incomplete',
          responseStatus: boundedText(event.response?.status || 'incomplete', 128),
          ...(event.response?.incomplete_details?.reason ? { reason: boundedText(event.response.incomplete_details.reason, 128) } : {}),
        };
      }
      if (event?.type === 'response.failed' || event?.type === 'error') {
        terminalEventSeen = true;
        const responseError = event.response?.error && typeof event.response.error === 'object' ? event.response.error : {};
        const eventError = event.error && typeof event.error === 'object' ? event.error : {};
        // Responses `error` events also carry code/message directly on the
        // event. Preserve that structured terminal evidence, not just its prose.
        const providerError = Object.keys(eventError).length ? eventError
          : Object.keys(responseError).length ? responseError : event.type === 'error' ? event : {};
        providerErrorEnvelope = Object.keys(providerError).length ? providerError : typeof event.error === 'string' ? { message: event.error } : providerError;
        const fallbackMessage = typeof event.error === 'string' ? event.error : null;
        streamError = boundedText(providerError.message || event.message || fallbackMessage || 'model_stream_failed', 500);
        streamErrorDetails = {
          eventType: boundedText(event.type, 64),
          ...(providerError.type ? { type: boundedText(providerError.type, 128) } : {}),
          ...(providerError.code ? { code: boundedText(providerError.code, 128) } : {}),
          ...(providerError.param ? { param: boundedText(providerError.param, 128) } : {}),
          ...(providerError.status ? { status: providerError.status } : {}),
          ...(providerError.message ? { message: boundedText(providerError.message, 500) } : {}),
          ...(event.response?.status ? { responseStatus: boundedText(event.response.status, 128) } : {}),
        };
      }
      return;
    }
    // Providers may send a terminal usage-only event with choices: []. Keep
    // its bounded telemetry and returned identifiers before the choice path.
    if (providerResponseModel(event?.model)) chatResponseModel = providerResponseModel(event.model);
    if (providerResponseIdentifier(event?.id)) chatResponseId = providerResponseIdentifier(event.id);
    if (event?.usage && typeof event.usage === 'object') usage = compactUsage(event.usage) || usage;
    if (event?.error && ['object', 'string'].includes(typeof event.error)) {
      providerErrorEnvelope = event.error; streamError = boundedText(event.error.message || 'model_stream_failed', 500); return;
    }
    if (!Array.isArray(event.choices)) emptyStream = false;
    const choice = event.choices?.[0];
    if (!choice) {
      if (event.choices?.length) emptyStream = false;
      return;
    }
    if (typeof choice !== 'object' || Array.isArray(choice)) emptyStream = false;
    const delta = choice.delta;
    if (delta?.refusal != null) { streamError = 'model_response_refusal'; return; }
    if (delta != null && (typeof delta !== 'object' || Array.isArray(delta) || !isEmptyChatMessage(delta))) emptyStream = false;
    if (delta?.tool_calls != null && !Array.isArray(delta.tool_calls)) { streamError = 'model_stream_malformed_event'; return; }
    if (typeof choice.delta?.content === 'string') await emit(choice.delta.content);
    // OpenAI-compatible chat streams use these vendor-compatible
    // fields for the transient work/reasoning channel.
    if (typeof choice.delta?.reasoning_content === 'string') await emitThought(choice.delta.reasoning_content);
    if (typeof choice.delta?.reasoning === 'string') await emitThought(choice.delta.reasoning);
    for (const call of choice.delta?.tool_calls || []) {
      recordToolCallFailure(streamToolCallFailure(toolCalls, call));
      if (!toolCallFailure && !mergeStreamToolCall(toolCalls, call)) recordToolCallFailure('model_tool_call_conflict');
      if (!toolCallFailure && typeof call?.function?.arguments === 'string' && call.function.arguments.length) await onToolDelta?.();
    }
    if (choice.finish_reason) {
      if (!['stop', 'tool_calls', 'function_call'].includes(choice.finish_reason)) {
        streamError = `model_response_${choice.finish_reason}`;
        return;
      }
      if (finishReason && finishReason !== choice.finish_reason) {
        streamError = 'model_stream_conflicting_finish_reason';
        return;
      }
      finishReason = choice.finish_reason;
    }
  };
  try {
    while (true) {
      const { done, value } = await readProviderChunk(reader);
      if (done) break;
      bytes += value?.byteLength ?? value?.length ?? 0;
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const match = buffer.match(/\r?\n/);
        if (!match || match.index === undefined) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (!line) {
          await consumeEvent();
          if (terminalEventSeen || streamError) break;
        }
        else if (line.startsWith('data:')) {
          const dataLine = line.slice(5).trimStart();
          dataBytes += Buffer.byteLength(dataLine) + (dataLines.length ? 1 : 0);
          if (dataBytes > parserBytes) {
            cancelStream(reader);
            return { ok: false, bytes, error: `model_stream_event_too_large:${dataBytes}>${parserBytes}`, data: null, streamedTextChars: text.length };
          }
          dataLines.push(dataLine);
        }
      }
      if (toolCallFailure) {
        cancelStream(reader);
        return { ok: false, bytes, error: toolCallFailure, data: null, streamedTextChars: text.length };
      }
      if (terminalEventSeen || streamError) {
        cancelStream(reader);
        break;
      }
      // A missing newline must not turn buffer concatenation into an unbounded
      // rope. This protects against malformed SSE without storing raw output.
      if (Buffer.byteLength(buffer) > parserBytes) {
        cancelStream(reader);
        return { ok: false, bytes, error: `model_stream_line_too_large:${Buffer.byteLength(buffer)}>${parserBytes}`, data: null, streamedTextChars: text.length };
      }
    }
    // Only EOF may finalize an unterminated SSE event. Bytes after a semantic
    // terminal do not belong to this generation and must not replace its result.
    if (!terminalEventSeen && !streamError) {
      buffer += decoder.decode();
      if (Buffer.byteLength(buffer) > parserBytes) return { ok: false, bytes, error: `model_stream_line_too_large:${Buffer.byteLength(buffer)}>${parserBytes}`, data: null, streamedTextChars: text.length };
      if (buffer.startsWith('data:')) {
        const dataLine = buffer.slice(5).trimStart();
        dataBytes += Buffer.byteLength(dataLine) + (dataLines.length ? 1 : 0);
        if (dataBytes > parserBytes) return { ok: false, bytes, error: `model_stream_event_too_large:${dataBytes}>${parserBytes}`, data: null, streamedTextChars: text.length };
        dataLines.push(dataLine);
      }
      await consumeEvent();
    }
    if (toolCallFailure) return { ok: false, bytes, error: toolCallFailure, data: null, streamedTextChars: text.length };
  } finally {
    reader.releaseLock?.();
    // The held unit already fit. An unmatched surrogate is malformed, not overflow.
    if (pendingHigh) await notifyStreamDelta(onThoughtDelta, pendingHigh.toWellFormed(), thoughtChars + 1);
  }
  if (!streamError && (!terminalSeen || (mode !== 'openai-responses' && !finishReason))) {
    // A malformed explicit terminal is not the same as a truncated transport.
    if (!terminalEventSeen) return markProviderStreamTruncated({ ok: false, bytes, error: 'model_stream_incomplete', errorDetails: streamErrorDetails, data: null, streamedTextChars: text.length });
    streamError = 'model_stream_incomplete';
  }
  if (streamError) {
    const failure = { ok: false, bytes, error: streamError, errorDetails: streamErrorDetails, data: null, streamedTextChars: text.length };
    return providerErrorEnvelope ? markProviderEnvelopeFailure(failure, providerErrorEnvelope) : failure;
  }
  const orderedResponseOutput = mode === 'openai-responses' ? [
    ...Object.keys(responseToolCalls).map(index => {
      const call = responseToolCalls[index];
      const supported = responseCallItems.get(String(call?.call_id ?? ''));
      return { index: Number(index), item: supported ? { ...call, ...supported } : call };
    }),
    ...responseReasoning.values(), ...[...responseOutputItems].map(([index, item]) => ({ index, item })),
  ].sort((a, b) => a.index - b.index).map(entry => entry.item) : null;
  const data = mode === 'openai-responses'
    ? { ...finalData, ...(text ? { output_text: text } : {}), output: orderedResponseOutput }
    : { choices: [{ index: 0, finish_reason: finishReason, message: { role: 'assistant', content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } }], usage,
      ...(chatResponseModel ? { model: chatResponseModel } : {}), ...(chatResponseId ? { id: chatResponseId } : {}) };
  // Streaming must apply the same terminal semantic contract as one-shot
  // responses. Do this before returning any data so callers cannot execute
  // tool calls or persist a transcript from length/content-filter/refusal,
  // incomplete, malformed, or empty terminals.
  const validEmptyTerminal = emptyStream && (mode !== 'openai-responses' || emptyTerminal);
  const validation = mode === 'openai-responses' && !validEmptyTerminal && data.output.length === 0 && !data.output_text
    ? { error: 'model_response_malformed_envelope' }
    : validateOpenAIEnvelope(data, mode, validEmptyTerminal && allowEmptyResponse);
  if (validation.error) return { ok: false, bytes, error: validation.error, data: null, streamedTextChars: text.length,
    ...(validEmptyTerminal && validation.validEmpty ? { validEmpty: true } : {}) };
  return { ok: true, bytes, error: null, errorDetails: streamErrorDetails, data, streamedTextChars: text.length, ...validation };
}


export { normalizeChoice, normalizeResponseChoice, responseApiTool, messagesToResponsesInput, toolNames, readResponseSseBounded, compactResponseCompletion, mergeStreamToolCall, portableResponsesOutputOrder };
