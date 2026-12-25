import { proveHandoffTranscript } from '../account-handoff.mjs';
import { isResponsesReasoning, isResponsesOutputOrder } from './openai-reasoning.mjs';
import { portableResponsesOutputOrder } from './openai-transport.mjs';

const fail = reason => { throw new Error(`provider_pool_replay_${reason}`); };
const MESSAGE_KEYS = ['role', 'phase', 'content', 'tool_calls', 'tool_call_id', 'continuationRecap'];
const RESPONSES_KEYS = [...MESSAGE_KEYS, 'responsesReasoning', 'responsesOutputOrder', 'responsesOutputOwner', 'responsesPersistentRunId'];
const REPLAY_PHASES = ['commentary', 'final_answer'];
const signed = part => ['thinking', 'redacted_thinking'].includes(part?.type);

// Undefined object members disappear on the wire. In particular, do not
// confuse an omitted optional field with a malformed, null or opaque value.
// Do not JSON-roundtrip whole messages: it would drop Core's non-wire anchors.
function onlyKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => value[key] === undefined || keys.includes(key));
}

function anthropicToolCalls(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content.filter(part => part?.type === 'tool_use')
    .map(part => ({ id: part.id, name: part.name, arguments: part.input }));
}

function requiresNativeOwner(messages) {
  // Historical Responses envelopes have their own checked owner fingerprint.
  // Raw protocol items and Claude signatures do not, so require a route.
  return Array.isArray(messages) && messages.some(message => message?.type !== undefined ||
    (Array.isArray(message?.content) && message.content.some(part => signed(part) || part?.type === 'reasoning' ||
      part?.signature !== undefined || part?.encrypted_content !== undefined)));
}

// Account selection and retry policy live in the pool. This adapter decision
// is synchronous, credential-free, and never re-executes a tool. A nonportable
// request can still be complete and usable on its original member.
export function prepareAccountHandoff(method, args = {}, family) {
  const { previousModel, toolContinuation, messages, baseMessages, preparedMessages, ...options } = args;
  const route = previousModel?.providerPool;
  const fresh = method === 'complete' && !route;
  const requiresOwner = !fresh || Boolean(toolContinuation) ||
    [messages, baseMessages, preparedMessages].some(requiresNativeOwner);
  let transcriptComplete = false;
  try {
    if (toolContinuation) fail('incomplete_history');
    if (fresh && requiresOwner) fail('nonportable_history');
    // Prompt-only requests (including injected clients with their own prompt)
    // have no history to prove. Keep the original string input on the wire.
    if (!requiresOwner && messages == null && !previousModel && !baseMessages && !preparedMessages) {
      return { requiresOwner, portableArgs: args };
    }
    // Claude's buildRequest uses the prompt for an empty messages array.
    // Prove that same input without treating a missing continuation as fresh.
    const proofArgs = family === 'anthropic' && method === 'complete' && Array.isArray(messages) && !messages.length &&
      typeof args.prompt === 'string' && args.prompt.trim() ? { ...args, messages: undefined } : args;
    const complete = proveHandoffTranscript(method, proofArgs, {
      nativeToolCalls: family === 'anthropic' ? anthropicToolCalls : undefined,
    });
    // Claude can restore a pending assistant from an owner-only side channel.
    // A neutral call shell alone cannot prove that assistant's visible blocks.
    if (family === 'anthropic' && method === 'continueWithToolResults' &&
        previousModel.anthropicContinuation?.assistantBlocks?.length &&
        !anthropicToolCalls(previousModel.nativeTranscript.at(-1)).length) fail('incomplete_history');
    transcriptComplete = true;
    const portableArgs = { ...options, ...(route ? { previousModel: { providerPool: route } } : {}) };
    if (method === 'complete') {
      if (proofArgs.messages != null) portableArgs.messages = portableReplayMessages(complete, family);
    } else {
      // Normalization for the proof may omit unknown fields. Inspect the
      // original source and base too, not just the attested projection.
      for (const message of previousModel.nativeTranscript) validateMessage(message, family);
      if (baseMessages !== previousModel.nativeTranscript) {
        for (const message of baseMessages) validateMessage(message, family);
      }
      const clean = portableReplayMessages(complete, family);
      portableArgs.preparedMessages = clean;
      // Refresh/compaction can change the prefix length. Use only the proven
      // projection, never inject the old base or the previous native response.
      const firstReceipt = clean.findLastIndex(m => m.role === 'tool' && m.tool_call_id === args.toolCalls[0].id);
      portableArgs.baseMessages = clean.slice(0, firstReceipt);
    }
    return { requiresOwner, portableArgs };
  } catch (error) {
    return { requiresOwner, error, transcriptComplete };
  }
}

// Direct projection for callers that do not select an account.
export function portablePoolReplay(args, family) {
  const plan = prepareAccountHandoff('continueWithToolResults', args, family);
  if (plan.error) throw plan.error;
  return plan.portableArgs;
}

function portableOutputText(part) {
  // URL citations travel with their text; file and container citations refer
  // to the old account. Never flatten a cited answer to make it portable.
  return onlyKeys(part, ['type', 'text', 'annotations', 'logprobs']) && part.type === 'output_text' && typeof part.text === 'string' &&
    (part.annotations === undefined || (Array.isArray(part.annotations) && part.annotations.every(citation =>
      onlyKeys(citation, ['type', 'start_index', 'end_index', 'url', 'title']) && citation.type === 'url_citation'))) &&
    (part.logprobs === undefined || Array.isArray(part.logprobs));
}

function validOutputOrder(order) {
  // The order is the authoritative wire sequence, not just a display hint.
  // Unknown entries cannot simply disappear when filtering opaque items.
  return isResponsesOutputOrder(order) && order.every(item => {
    if (item.kind === 'reasoning') return onlyKeys(item, ['kind', 'id']) && typeof item.id === 'string';
    if (item.kind === 'timing') return onlyKeys(item, ['kind', 'item']);
    if (item.status != null && typeof item.status !== 'string') return false;
    if (item.kind === 'call') return onlyKeys(item, ['kind', 'callId', 'itemId', 'status']);
    return item.kind === 'text' && onlyKeys(item, ['kind', 'id', 'status', 'phase', 'text', 'content']) &&
      (item.phase === undefined || REPLAY_PHASES.includes(item.phase)) && typeof item.text === 'string' &&
      (item.content === undefined || (Array.isArray(item.content) && item.content.every(portableOutputText)));
  });
}

function validateMessage(message, family) {
  const assistant = message?.role === 'assistant';
  const responses = family === 'openai' && assistant;
  if (!onlyKeys(message, responses ? RESPONSES_KEYS : MESSAGE_KEYS) ||
      !['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role) ||
      (message.phase !== undefined && !(assistant && REPLAY_PHASES.includes(message.phase))) ||
      (message.continuationRecap !== undefined && message.continuationRecap !== true) ||
      (message.responsesReasoning !== undefined && !isResponsesReasoning(message.responsesReasoning)) ||
      (message.responsesOutputOrder !== undefined && !validOutputOrder(message.responsesOutputOrder)) ||
      (message.responsesOutputOwner != null && typeof message.responsesOutputOwner !== 'string') ||
      (message.responsesPersistentRunId !== undefined && typeof message.responsesPersistentRunId !== 'string')) fail('nonportable_history');
  if (message.tool_call_id !== undefined && (message.role !== 'tool' || typeof message.tool_call_id !== 'string' || !message.tool_call_id)) fail('nonportable_history');
  if (message.tool_calls !== undefined && (!assistant || !Array.isArray(message.tool_calls) || message.tool_calls.some(call =>
    !onlyKeys(call, ['id', 'type', 'function']) || !call.id || call.type !== 'function' ||
    !onlyKeys(call.function, ['name', 'arguments']) || !call.function.name || typeof call.function.arguments !== 'string'))) fail('nonportable_history');
  const content = message.content;
  if (typeof content === 'string' || (content == null && assistant && message.tool_calls?.length)) return;
  if (!Array.isArray(content) || content.some(part => !portablePart(part, family, assistant))) fail('nonportable_history');
}

export function portableReplayMessages(messages, family) {
  return messages.map(message => {
    validateMessage(message, family);
    // Only the outbound copy loses account-bound state. Preserve visible
    // content, call arguments, item identities, phases and receipt order.
    const content = family === 'anthropic' && Array.isArray(message.content)
      ? message.content.filter(part => !signed(part)) : message.content;
    if (Array.isArray(message.content) && message.content.length && !content.length && !message.tool_calls?.length) fail('nonportable_history');
    const portable = { role: message.role, content,
      ...(message.phase !== undefined ? { phase: message.phase } : {}),
      ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
      ...(message.responsesOutputOrder ? { responsesOutputOrder: portableResponsesOutputOrder(message.responsesOutputOrder) } : {}) };
    // Keep replaceable slots, attribution and image anchors local to Core.
    const { providerMessageSource: source, steeringId, providerSpeaker } = message.metadata || {};
    if (['group-channel-provider', 'task-board-objective', 'mod-shared-context-provider', 'session-suggestions',
      'brain-suggestions', 'current-task', 'live-steering', 'attachment-view-image'].includes(source)) {
      Object.defineProperty(portable, 'metadata', { value: { providerMessageSource: source,
        ...(source === 'live-steering' && steeringId ? { steeringId } : {}),
        ...(typeof providerSpeaker === 'string' ? { providerSpeaker } : {}) } });
    }
    return portable;
  });
}

function portableImageUrl(url) {
  return typeof url === 'string' && /^(https?:\/\/|data:image\/[^;]+;base64,)/i.test(url);
}
function portablePart(part, family, assistant) {
  if (['text', 'input_text', 'output_text'].includes(part?.type)) return onlyKeys(part, ['type', 'text']) && typeof part.text === 'string';
  // Inline bytes and public URLs are self-contained. File IDs and vendor
  // handles are not: never silently omit an image to make replay possible.
  if (part?.type === 'image_url') return onlyKeys(part, ['type', 'image_url']) &&
    onlyKeys(part.image_url, ['url', 'detail']) && portableImageUrl(part.image_url.url);
  if (family === 'anthropic' && part?.type === 'image') return onlyKeys(part, ['type', 'source']) && (
    (onlyKeys(part.source, ['type', 'url']) && part.source.type === 'url' && portableImageUrl(part.source.url)) ||
    (onlyKeys(part.source, ['type', 'media_type', 'data']) && part.source.type === 'base64' && /^image\//.test(part.source.media_type) && typeof part.source.data === 'string'));
  if (part?.type === 'input_image') return onlyKeys(part, ['type', 'image_url', 'detail']) && portableImageUrl(part.image_url);
  if (family !== 'anthropic' || !assistant) return false;
  if (part?.type === 'thinking') return onlyKeys(part, ['type', 'thinking', 'signature']);
  if (part?.type === 'redacted_thinking') return onlyKeys(part, ['type', 'data', 'signature']);
  if (part?.type === 'tool_use') return onlyKeys(part, ['type', 'id', 'name', 'input']) &&
    typeof part.id === 'string' && typeof part.name === 'string' && part.input && typeof part.input === 'object' && !Array.isArray(part.input);
  return false;
}
