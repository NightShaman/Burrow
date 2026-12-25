// Request-local Responses continuation state, not assistant prose or a raw
// provider output graph. Position is the number of function calls preceding
// this item in its output round, so parallel calls need not be regrouped.
function hasSupportedReasoningFields(item) {
  return item && typeof item.id === 'string' && item.id &&
    (item.encrypted_content == null || typeof item.encrypted_content === 'string');
}

export function responseReasoningItem(item) {
  if (item?.type !== 'reasoning' || !hasSupportedReasoningFields(item)) return null;
  return { type: 'reasoning', id: item.id, summary: structuredClone(item.summary ?? []),
    ...(item.encrypted_content !== undefined ? { encrypted_content: item.encrypted_content } : {}),
    ...(Object.hasOwn(item, 'content') ? { content: structuredClone(item.content) } : {}),
    ...(Object.hasOwn(item, 'status') ? { status: item.status } : {}) };
}

export function isResponsesReasoning(value) {
  return value && typeof value.owner === 'string' && value.owner &&
    Object.keys(value).every(key => value[key] === undefined || ['owner', 'items'].includes(key)) &&
    Array.isArray(value.items) && value.items.length > 0 && value.items.every((item, index, items) =>
      item && Object.keys(item).every(key => item[key] === undefined || ['position', 'id', 'encrypted_content', 'summary', 'content', 'status'].includes(key)) &&
      Number.isSafeInteger(item.position) && item.position >= 0 && (!index || item.position >= items[index - 1].position) &&
      hasSupportedReasoningFields(item));
}

export function responseReasoningMessage(output, owner, assistant) {
  let position = 0;
  const items = [];
  for (const item of Array.isArray(output) ? output : []) {
    if (item?.type === 'function_call' || item?.type === 'tool_call') position++;
    const reasoning = responseReasoningItem(item);
    if (reasoning) { const { type: _type, ...fields } = reasoning; items.push({ position, ...fields }); }
  }
  return items.length ? { ...assistant, responsesReasoning: { owner, items } } : null;
}

// Timing payloads are provider protocol state, never assistant prose or local
// tools. Keep the four recognized item types intact; their wire fields may
// evolve independently of Burrow's tool schema.
const RESPONSES_TIMING_TYPES = new Set(['reasoning_deadline', 'current_time_reminder', 'clock_call', 'clock_call_output']);

export function responseTimingItem(item) {
  return item && RESPONSES_TIMING_TYPES.has(item.type) ? structuredClone(item) : null;
}

export function isResponsesOutputOrder(order) {
  return Array.isArray(order) && order.every(item => item && (
    ['call', 'text', 'reasoning'].includes(item.kind) ||
    (item.kind === 'timing' && responseTimingItem(item.item))
  ));
}

export function canReplayResponsesTiming(message, owner, persistentRunId) {
  return typeof owner === 'string' && owner.length > 0 && message.responsesOutputOwner === owner &&
    typeof persistentRunId === 'string' && persistentRunId.trim().length > 0 &&
    message.responsesPersistentRunId === persistentRunId;
}
