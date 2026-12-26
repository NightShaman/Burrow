import { broadcastAttribution } from './broadcast-delivery.mjs';
// Structural, durable authorship shared by replay and compaction. Content never
// supplies authority (including quoted labels that look like operator speech).
export function conversationSpeaker(entry = {}) {
  const metadata = entry.metadata || {};
  if (entry.role === 'assistant' || (entry.role === 'agent' && metadata.direction === 'outbound')) return 'assistant';
  if (metadata.sender === 'scheduler' || metadata.providerSpeaker === 'scheduler'
    || metadata.source === 'scheduled') return 'Scheduler';
  if (entry.role === 'agent') return metadata.direction === 'outbound' ? 'assistant'
    : `[Agent message from ${metadata.fromAgentName || metadata.fromAgentId || 'another agent'}]`;
  if (metadata.providerSpeaker === 'runtime') return 'Runtime';
  if (entry.role === 'user' && metadata.providerSpeaker === 'operator' && metadata.broadcast) {
    return broadcastAttribution(metadata.broadcast) || 'user';
  }
  if (entry.role === 'user') return 'user';
  return entry.role || 'Runtime';
}

export function attributedConversationText(entry = {}) {
  return `${conversationSpeaker(entry)}: ${String(entry.content || '').trim()}`;
}
