import { interruptedToolHistory, assistantHistorySuffix, historicalProviderTurnMessages, isCurrentTurnSupport } from './provider-turn-replay.mjs';
import { messagesToResponsesInput } from './model-adapters/openai-transport.mjs';
import { contextUsageFromRequest, providerInputAccounting } from './model-adapters/adapter-primitives.mjs';

// Retention and compression charge the same historical input that replay sends:
// original user text and media references, without old support or image bytes.
// Complete dispatch snapshots remain immutable archival evidence.
export function providerTurnsFromTranscript(entries = [], evidenceReplay = null) {
  const turns = new Map();
  const completed = new Set(evidenceReplay ? entries.filter(entry => entry.type === 'message' && entry.role === 'assistant'
    && entry.entersPrompt && entry.visibility === 'chat' && entry.metadata?.terminalStatus === 'completed'
    && entry.metadata.decision === 'answered').map(entry => entry.runId) : []);
  const interruptions = new Map();
  const steering = new Map();
  for (const entry of entries) {
    if (entry?.metadata?.steering?.status === 'delivered' && entry.metadata.providerTurn) {
      if (!steering.has(entry.runId)) steering.set(entry.runId, new Map());
      steering.get(entry.runId).set(entry.metadata.steering.id, entry.metadata.providerTurn);
    }
    if (entry?.type !== 'provider_history' || !entry.runId) continue;
    try {
      const snapshot = JSON.parse(entry.content);
      if (snapshot?.version === 1 && snapshot.interruption) {
        interruptions.set(entry.runId, snapshot.interruption);
        continue;
      }
      if (snapshot?.version === 1 && Array.isArray(snapshot.messages) && snapshot.messages.length > 0
        && snapshot.messages.at(-1)?.role === 'assistant'
        && snapshot.messages.every(item => ['assistant', 'tool'].includes(item?.role))
        && snapshot.messages.some(item => Array.isArray(item.responsesOutputOrder))) {
        // Repair older split batches on read only, before accounting and replay.
        const original = assistantHistorySuffix(snapshot.messages);
        const messages = completed.has(entry.runId) ? evidenceReplay(entry, original) : original;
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
  // The original prompt-visible user turn owns retention, accounting and
  // deletion. A diagnostic by itself must never resurrect a hidden turn.
  for (const [runId, record] of interruptions) {
    if (!turns.has(runId) || turns.has(`${runId}:assistant`)) continue;
    const { count, code, segments } = record;
    if (!Number.isSafeInteger(count) || count < 0 || typeof code !== 'string' || !/^[a-z0-9_]+$/.test(code) || !Array.isArray(segments)) continue;
    const delivered = steering.get(runId);
    let retained = 0;
    for (const segment of segments) {
      const key = segment?.steeringId ? delivered?.get(segment.steeringId) : runId;
      const owner = turns.get(key) ?? key; // Steering uses the delivered snapshot itself as its key.
      if (!Array.isArray(owner?.messages)) continue;
      const pairs = interruptedToolHistory(segment?.messages, count - retained);
      retained += pairs.filter(item => item.role === 'tool').length;
      turns.set(key, { ...owner, messages: [...owner.messages, ...pairs] });
    }
    const key = delivered ? [...delivered.values()].at(-1) : runId;
    const owner = turns.get(key) || key;
    if (!Array.isArray(owner?.messages)) continue;
    const reason = code === 'provider_response_empty' ? 'empty model response' : code;
    const content = `[Runtime interruption record, historical only: ${reason}. No final answer delivered. Tool results retained: ${retained}/${count}. Run ID: ${runId}.]`;
    turns.set(key, { ...owner, messages: [...owner.messages, { role: 'assistant', content }] });
  }
  return turns;
}

export function providerTurnForEntry(entry, turns) {
  // A2A records use the sender's sourceRunId on both sides of the delivery;
  // neither record is that run's provider input. An inbound peer message is
  // still external speech even when a run ID collides with a local snapshot.
  if (entry?.role === 'agent' && ['outbound', 'inbound'].includes(entry?.metadata?.direction)) return null;
  if (entry?.metadata?.providerTurn) return turns.get(entry.metadata.providerTurn) || entry.metadata.providerTurn;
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
