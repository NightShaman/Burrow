import path from 'node:path';
import { archiveReadCheckpoint } from './archive-read-scope.mjs';
import { listGroupChannels, readGroupChannel } from './group-channel-store.mjs';
import { validArchiveTranscriptInstant } from './postgres-archive-page.mjs';
import { staleGroupTranscriptCursor } from './postgres-group-channel-read.mjs';

// Public Archive/mod identity only. PostgreSQL room storage still owns its
// rows as 'group-channel', which is also a valid registry agent ID.
export const GROUP_CHANNEL_AGENT_ID = '@group-channel';
const validRoomId = id => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,96}$/.test(id) && id !== '.' && id !== '..';

// The runtime data root selects the configured PostgreSQL metadata store, never
// a mod's own root or a participant's workspace. Resolve it once per capability call.
export async function resolveGroupChannelArchiveRoot(root) {
  const rootDir = typeof root === 'function' ? await root() : root;
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) throw new Error('archive_group_channel_root_required');
  return path.resolve(rootDir);
}

function validateRoom(room, id) {
  if (!validRoomId(room?.id) || room.id !== id || typeof room.name !== 'string' || !room.name
    || !Array.isArray(room.participantAgentIds) || !room.participantAgentIds.length
    || room.participantAgentIds.some(agentId => !validRoomId(agentId))
    || !validArchiveTranscriptInstant(room.createdAt) || !validArchiveTranscriptInstant(room.updatedAt)) throw new Error('archive_group_metadata_invalid');
  return room;
}

export async function listGroupChannelArchiveMetadata({ rootDir, agentId, ...options }) {
  archiveReadCheckpoint(options);
  const rooms = await listGroupChannels({ rootDir, signal: options.signal, deadline: options.deadline });
  archiveReadCheckpoint(options);
  const seen = new Set();
  return rooms.filter(room => {
    validateRoom(room, room.id);
    if (seen.has(room.id)) throw new Error('archive_group_metadata_invalid');
    seen.add(room.id);
    return !agentId || agentId === GROUP_CHANNEL_AGENT_ID || room.participantAgentIds.includes(agentId);
  });
}

export function groupChannelConversation(room, agentNames) {
  const participantAgentIds = [...new Set(room.participantAgentIds)];
  return { id: room.id, agentId: GROUP_CHANNEL_AGENT_ID, archiveId: null, kind: 'group-channel', channelId: room.id,
    archiveTitle: room.name, participantAgentIds, participants: participantAgentIds.map(id => ({ id, name: agentNames.get(id) || id })),
    createdAt: room.createdAt, archived: false };
}

export function groupParticipantConversation(record, legacySessions) {
  const metadata = record?.metadata || record;
  const sessionId = record?.sessionId || record?.sourceSessionId || record?.id;
  const legacy = legacySessions?.has(sessionId);
  if (metadata?.sessionKind !== 'group-channel' && !legacy) return null;
  const channelId = metadata?.groupChannelId || (legacy ? sessionId.slice(6) : null);
  return { kind: 'group-participant', ...(validRoomId(channelId) ? { channelId } : {}) };
}

export async function readGroupArchivePage({ rootDir, conversationStore, sessionId, before, ...options }) {
  if (!validRoomId(sessionId)) throw new Error('archive_group_channel_target_invalid');
  archiveReadCheckpoint(options);
  const room = await readGroupChannel({ rootDir, id: sessionId, signal: options.signal, deadline: options.deadline });
  archiveReadCheckpoint(options);
  if (!room) {
    if (before) throw staleGroupTranscriptCursor();
    return null;
  }
  validateRoom(room, sessionId);
  const page = await conversationStore.readGroupChannelArchivePage({ rootDir, channel: room, before, ...options });
  archiveReadCheckpoint(options);
  // Metadata and transcript reads use separate PostgreSQL transactions. Recheck
  // deletion/identity after the transcript transaction has released its checkout.
  const current = await readGroupChannel({ rootDir, id: sessionId, signal: options.signal, deadline: options.deadline });
  archiveReadCheckpoint(options);
  if (!current || current.createdAt !== room.createdAt || (current.generation ?? '0') !== (room.generation ?? '0')) {
    if (before) throw staleGroupTranscriptCursor();
    return null;
  }
  return { ...page, room };
}

export function compactGroupArchiveTurn(turn, compactChatTurn) {
  const compact = compactChatTurn(turn);
  const metadata = { ...compact.metadata };
  // Group attachment and output references belong to a participant's workspace,
  // not to the synthetic transcript owner. Preserve the stored descriptors.
  for (const key of ['kind', 'channelId', 'sender', 'fromAgentId', 'fromAgentName', 'attachmentAgentId',
    'attachments', 'outputArtifacts', 'participantSessionId', 'recipientAgentIds', 'delivery', 'audience', 'replyToSpeaker', 'replyToEntryId', 'failed', 'terminalStatus']) {
    if (turn.metadata?.[key] !== undefined) metadata[key] = turn.metadata[key];
  }
  return { ...compact, entersPrompt: turn.entersPrompt, metadata };
}
