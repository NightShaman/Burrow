import { assistantHistorySuffix, historicalProviderTurnMessages, isCurrentTurnSupport } from './provider-turn-replay.mjs';
import { messagesToResponsesInput } from './model-adapters/openai-transport.mjs';
import { contextUsageFromRequest, providerInputAccounting } from './model-adapters/adapter-primitives.mjs';

// Retention and compression charge the same historical input that replay sends:
// original user text and media references, without old support or image bytes.
// Complete dispatch snapshots remain immutable archival evidence.
export function providerTurnsFromTranscript(entries = []) {
  const turns = new Map();
  for (const entry of entries) {
    if (entry?.type !== 'provider_history' || !entry.runId) continue;
    try {
      const snapshot = JSON.parse(entry.content);
      if (snapshot?.version === 1 && Array.isArray(snapshot.messages) && snapshot.messages.length > 0
        && snapshot.messages.at(-1)?.role === 'assistant'
        && snapshot.messages.every(item => ['assistant', 'tool'].includes(item?.role))
        && snapshot.messages.some(item => Array.isArray(item.responsesOutputOrder))) {
        // Repair older split batches on read only, before accounting and replay.
        const messages = assistantHistorySuffix(snapshot.messages);
        if (!turns.has(`${entry.runId}:assistant`)) turns.set(`${entry.runId}:assistant`, { ...snapshot, messages });
      }
      if (snapshot?.version === 1 && Array.isArray(snapshot.messages)
        && snapshot.messages.length > 0
        && snapshot.messages.at(-1)?.role === 'user'
        && snapshot.messages.slice(0, -1).every(message => isCurrentTurnSupport(message)
          || (snapshot.messages.length <= 2 && message?.role === 'user'))
        && (typeof snapshot.messages.at(-1).content === 'string' || Array.isArray(snapshot.messages.at(-1).content))) {
        // First dispatch wins; a retry cannot rewrite historical input.
        if (!turns.has(entry.runId)) turns.set(entry.runId, snapshot);
      }
    } catch { /* Malformed diagnostics are not replayable input. */ }
  }
  return turns;
}

export function providerTurnForEntry(entry, turns) {
  // A2A records use the sender's sourceRunId on both sides of the delivery;
  // neither record is that run's provider input. An inbound peer message is
  // still external speech even when a run ID collides with a local snapshot.
  if (entry?.role === 'agent' && ['outbound', 'inbound'].includes(entry?.metadata?.direction)) return null;
  if (entry?.metadata?.providerTurn) return entry.metadata.providerTurn; // Delivered steering owns its own snapshot.
  if (entry?.runId && entry.role === 'assistant') return turns.get(`${entry.runId}:assistant`) || null;
  if (!entry?.runId || !['user', 'agent'].includes(entry.role)) return null;
  return turns.get(entry.runId) || null;
}

export function providerTurnChars(snapshot, options = {}) {
  let promptChars = 0;
  let imageCount = 0;
  const messages = historicalProviderTurnMessages(snapshot, options);
  // Assistant snapshots contain parallel normalized and ordered representations.
  // Charge the historical replay projection once, including calls and opaque
  // reasoning. No persistent run is supplied: expired timing is never history.
  if (messages.some(message => message.role === 'assistant')) {
    const accounting = providerInputAccounting([messagesToResponsesInput(messages, undefined, null, true)]);
    return contextUsageFromRequest(accounting).estimatedTokens * 4;
  }
  for (const entry of messages) {
    if (typeof entry.content === 'string') promptChars += entry.content.length;
    else for (const part of Array.isArray(entry.content) ? entry.content : []) {
      promptChars += String(part?.text || '').length;
      if (part?.type === 'image_url' || part?.type === 'input_image' || part?.image_url || part?.input_image) imageCount++;
    }
  }
  // Charge the replay projection, not original image bytes or image estimates.
  return contextUsageFromRequest({ promptChars, imageCount }).estimatedTokens * 4;
}
