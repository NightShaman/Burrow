import { redactStructuredJsonText } from './redaction.mjs';

// A user-role tool image can split a parallel batch at the history boundary.
// Results before the first retained assistant belong to calls outside this
// snapshot. Keep the subsequent rounds verbatim, including their wire order.
export function assistantHistorySuffix(messages) {
  let start = 0;
  while (messages[start]?.role === 'tool') start++;
  return start ? messages.slice(start) : messages;
}

// Current automatic support is captured for evidence but excluded from later
// dialogue replay. Classification uses trusted provenance, never content text.
export function isCurrentTurnSupport(message) {
  const source = message?.metadata?.providerMessageSource;
  return ['support-context-provider', 'mod-shared-context-provider', 'mod-agent-context-provider'].includes(source)
    && ['user', 'developer'].includes(message?.role);
}

const HISTORICAL_IMAGE = '[Historical image not resent; reopen its attachment reference with attachment_view when needed.]';

function attachmentReferences(attachments) {
  const seen = new Set();
  const references = (Array.isArray(attachments) ? attachments : []).flatMap(item => {
    const attachmentId = item?.artifactPath || item?.id;
    if (typeof attachmentId !== 'string' || !attachmentId || seen.has(attachmentId)) return [];
    seen.add(attachmentId);
    return [{ attachmentId, name: item.name || 'attachment', type: item.type || item.mimeType || 'application/octet-stream',
      ...(Number.isFinite(item.size) ? { size: item.size } : {}) }];
  });
  return references.length ? `Retained attachment references (not bytes):\n${references.map(item => JSON.stringify(item)).join('\n')}` : '';
}

// Only historical replay crosses this boundary. Current uploads, explicit views,
// retries and native tool continuations retain their images for the active turn.
// Keep adjacent text and reference identity, never rewrite immutable evidence or
// scan ordinary operator text for URLs/base64 that might be quoted examples.
export function historicalProviderMessage(message, { attachments = message?.metadata?.attachments } = {}) {
  const references = attachmentReferences(attachments);
  const original = message?.content;
  let content = Array.isArray(original) ? original.map(part =>
    part?.type === 'image_url' || part?.type === 'input_image' || part?.image_url || part?.input_image
      ? { type: 'text', text: HISTORICAL_IMAGE } : part) : original;
  if (references) content = Array.isArray(content)
    ? [...content, { type: 'text', text: references }]
    : [content, references].filter(Boolean).join('\n\n');
  return { ...message, ...(message?.metadata ? { metadata: message.metadata } : {}), content };
}

// Dispatch snapshots preserve exactly what an earlier request saw. Replay uses
// fresh support and reference-only historical media instead. Classification is
// by trusted provenance, never by user-authored headings/content.
export function historicalProviderTurnMessages(snapshot, { attachments = [] } = {}) {
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.messages)) return [];
  const messages = snapshot.messages.filter(message => !['system', 'developer'].includes(message?.role)
    && !['session-suggestions', 'brain-suggestions', 'support-context-provider', 'historical-support-snapshot', 'prior-execution-continuity', 'mod-shared-context-provider', 'mod-agent-context-provider', 'historical-execution-evidence']
      .includes(message?.metadata?.providerMessageSource));
  const lastUser = messages.findLastIndex(message => message?.role === 'user');
  return messages.map((message, index) => historicalProviderMessage(message, { attachments: index === lastUser ? attachments : [] }));
}

// Keep only paired function calls and their results from this request. Never
// carry the abandoned assistant text, reasoning, inline images, or old support.
// Some adapters also have a signed assistant immediately before a normalized
// round. Only the assistant adjacent to the matching outputs owns that round.
export function interruptedSegments(input) {
  const segments = [];
  let end = input.length;
  for (let i = end - 1; i >= 0; i--) {
    const item = input[i];
    if (item?.role !== 'user' || item.metadata?.providerMessageSource === 'attachment-view-image') continue;
    const steeringId = item.metadata?.providerMessageSource === 'live-steering' ? item.metadata.steeringId : null;
    segments.unshift({ steeringId, messages: interruptedToolHistory(input.slice(i + 1, end)) });
    if (!steeringId) break;
    end = i;
  }
  return segments;
}

// Earlier Anthropic rounds carry their calls in native content blocks. Project
// only the tool_use fields; never copy thought signatures or abandoned text.
function interruptionCalls(item) {
  if (item.tool_calls != null || !Array.isArray(item.content)) return item.tool_calls;
  return item.content.filter(part => part?.type === 'tool_use').map(({ id, name, input }) => ({
    id, function: { name, arguments: JSON.stringify(input ?? {}) },
  }));
}

// Never retain a partial parallel batch or pass through non-protocol fields.
export function interruptedToolHistory(input = [], resultCount = Infinity) {
  if (!Array.isArray(input) || !resultCount) return [];
  const rounds = [];
  let outputs = [];
  for (let i = input.length - 1; i >= 0 && resultCount > 0; i--) {
    const item = input[i];
    if (item?.role === 'tool') {
      if (!item.tool_call_id || typeof item.content !== 'string') break;
      outputs.push({ role: 'tool', tool_call_id: item.tool_call_id, content: redactStructuredJsonText(item.content) });
    } else if (item?.role === 'assistant' && outputs.length) {
      const calls = interruptionCalls(item);
      outputs.reverse();
      if (!Array.isArray(calls) || calls.length !== outputs.length || calls.length > resultCount ||
          !calls.every((call, index) => call?.id === outputs[index].tool_call_id && call.function?.name)) break;
      const tool_calls = calls.map(({ id, function: fn }) => ({ id, type: 'function',
        function: { name: fn.name, arguments: redactStructuredJsonText(typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})) } }));
      rounds.push([{ role: 'assistant', content: '', tool_calls }, ...outputs]);
      resultCount -= outputs.length;
      outputs = [];
    } else if (item?.role === 'user' && item.metadata?.providerMessageSource !== 'attachment-view-image') break;
  }
  return rounds.reverse().flat();
}
