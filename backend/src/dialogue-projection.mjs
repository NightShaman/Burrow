import { conversationSpeaker } from './conversation-speaker.mjs';
import { redactText } from './redaction.mjs';
import { parseReference } from './shared-reference.mjs';

const text = value => typeof value === 'string' ? value : undefined;

// Transport roles alone don't distinguish scheduled/runtime input or a peer
// from an operator. Never derive authorship from the words of the message.
function speaker(entry, metadata, ownRoomPost) {
  if (ownRoomPost && metadata.sender !== 'scheduler') return 'assistant';
  if (metadata.sender === 'mod') return 'mod';
  if (entry.role === 'agent' && metadata.direction !== 'outbound' && metadata.sender !== 'scheduler' &&
      metadata.providerSpeaker !== 'scheduler' && metadata.source !== 'scheduled') return 'peer';
  if (entry.role === 'user' && ['operator', 'peer', 'scheduler', 'runtime', 'mod'].includes(metadata.providerSpeaker)) {
    return metadata.providerSpeaker;
  }
  if (entry.role === 'user' && metadata.sender === 'operator') return 'operator';
  return text(conversationSpeaker(entry))?.toLowerCase() ?? 'unknown';
}

function proofReference(agentId, sessionId, runId) {
  const parts = [agentId, sessionId, runId];
  if (!parts.every(id => text(id)?.isWellFormed() && redactText(id) === id)) return;
  const ref = `[proof:${parts.map(encodeURIComponent).join(':')}]`;
  if (parseReference(ref)) return ref;
}

// A stored upload ID is a locator, not a file read or a grant. Don't forward
// attachment records: older ones can still include inline bytes or paths.
function uploadIds(metadata) {
  if (metadata.lane === 'side_question' || !Array.isArray(metadata.attachments)) return [];
  return metadata.attachments.map(item => text(item?.artifactPath ?? item?.id)).filter(id =>
    id && redactText(id) === id && /^artifacts\/attachments\/(?!\.{1,2}$)[^/\\\x00-\x1f]+$/.test(id));
}

// Only callers that verified ownership provide ownTools. A shared reference or
// open conversation privacy allows reading speech, never another agent's Proof.
export function dialogueTurn(entry, { agentId, sessionId, resetArchive, ownTools, group, roomUpload = false }) {
  const metadata = entry.metadata || {};
  const id = text(entry.id);
  const content = text(entry.content);
  const sourceRef = group
    ? { kind: 'group_entry', channelId: group.channelId, generation: group.generation, entryId: id }
    : { kind: 'conversation_entry', agentId, sessionId, entryId: id };
  const turn = {
    id, ts: text(entry.ts) ?? text(entry.timestamp) ?? (Number.isFinite(entry.ts) ? entry.ts : null), role: text(entry.role) ?? null,
    speaker: speaker(entry, metadata, group && metadata.fromAgentId === agentId), sourceRef,
    content: redactText(content ?? ''),
    contentTruncated: Boolean(entry.contentTruncated) || (entry.content != null && content === undefined),
  };
  if (typeof resetArchive === 'boolean') turn.resetArchive = resetArchive;
  if (text(metadata.fromAgentId)) turn.fromAgentId = metadata.fromAgentId;
  if (text(metadata.fromAgentName)) turn.fromAgentName = redactText(metadata.fromAgentName);
  if (group) {
    if (text(metadata.sender)) turn.sender = metadata.sender;
    if (text(metadata.replyToEntryId)) turn.replyToEntryId = metadata.replyToEntryId;
  } else if (ownTools) {
    if (text(metadata.replyTo?.entryId)) turn.replyToEntryId = metadata.replyTo.entryId;
    if (['inbound', 'outbound'].includes(metadata.direction)) turn.direction = metadata.direction;
  }
  const offered = name => ownTools?.some(schema => schema.function?.name === name);
  // Inbound A2A entries carry the *sender's* runId, not a local run.
  if (entry.runId && agentId !== 'group-channel' && turn.speaker !== 'peer' &&
      (!turn.fromAgentId || turn.fromAgentId === agentId) && metadata.direction !== 'inbound' &&
      offered('reference_read') && offered('run_evidence_search')) {
    const ref = proofReference(agentId, sessionId, entry.runId);
    if (ref) turn.proofRef = ref;
  }
  if (group ? roomUpload : !metadata.groupChannelId && offered('attachment_view')) {
    const ids = uploadIds(metadata);
    if (ids.length) turn.attachmentIds = ids;
  }
  return turn;
}

export function dialogueSnippet(turn, contentSnippet, expand = false) {
  const { content, ...identity } = turn;
  return { ...identity, contentSnippet, snippetTruncated: contentSnippet !== content,
    ...(expand ? { original: turn } : {}) };
}
