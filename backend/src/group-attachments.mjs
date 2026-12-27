import { groupEraRanges, readGroupMessageTail } from './group-era-visibility.mjs';
import { groupSessionId } from './group-session-id.mjs';
import { assertTrustedGroupChannelContext } from './group-channel-a2a.mjs';
import { readGroupChannel } from './group-channel-store.mjs';
import { pageSessionAttachments, readAttachmentArtifact } from './attachment-store.mjs';

// Shared by attachment discovery and exact dialogue references. A link to
// the message does not confer membership or change the original audience.
export function isRoomUploadFor(entry, room, agentId) {
  const m = entry.metadata;
  return entry.role === 'user' && !m?.failed && m?.replyEntersPrompt !== false && m?.sender === 'operator' &&
    m.channelId === room.id && m.kind === 'group-channel' && Array.isArray(m.attachments) &&
    Array.isArray(m.recipientAgentIds) && m.recipientAgentIds.includes(agentId) && m.recipientAgentIds.includes(m.attachmentAgentId) &&
    room.participantAgentIds.includes(agentId) && room.participantAgentIds.includes(m.attachmentAgentId);
}

// A room upload has one canonical ID. Only the persisted operator entry can
// name its byte owner; a participant cannot supply another workspace or path.
export function groupAttachments({ context, agentId, conversationStore, resolveAgentRuntime, signal, operatorPreview = false }) {
  if (!context) return null;
  assertTrustedGroupChannelContext(context);
  const { rootDir, channelId, channelCreatedAt } = context;
  async function current() {
    signal?.throwIfAborted();
    const room = await readGroupChannel({ rootDir, id: channelId, signal });
    if (!room || (room.generation ?? '0') !== (context.generation ?? '0') || !channelCreatedAt || room.createdAt !== channelCreatedAt || !room.participantAgentIds.includes(agentId)) {
      throw new Error('group_attachment_scope_unavailable');
    }
    return room;
  }
  async function sources(id) {
    const room = await current();
    const ranges = operatorPreview ? null : await groupEraRanges(conversationStore, agentId);
    const roots = new Map();
    const items = new Map();
    // Room originals outlive participant compaction. Page past the prompt tail.
    let before = null;
    do {
      signal?.throwIfAborted();
      const page = await readGroupMessageTail(conversationStore, { channelId, ranges, before, signal });
      for (const entry of page.entries) {
        const m = entry.metadata;
        if (!isRoomUploadFor(entry, room, agentId)) continue;
        const owner = m.attachmentAgentId;
        for (const item of m.attachments) {
          if (!item?.artifactPath || (id && id !== item.artifactPath)) continue;
          if (!roots.has(owner)) {
            const runtime = await resolveAgentRuntime(owner);
            roots.set(owner, runtime?.agentId === owner ? runtime.agentWorkspaceRoot : null);
          }
          if (roots.get(owner)) items.set(item.artifactPath, { agentWorkspaceRoot: roots.get(owner), attachment: item });
        }
      }
      if (before && before === page.olderCursor) throw new Error('group_context_paging_invalid');
      before = page.olderCursor;
    } while (before && !(id && items.has(id)));
    // Forge deliveries and older participant-local copies belong to this
    // participant's room session only. Never fall back to a workspace scan.
    if (!id || !items.has(id)) {
      const sessionId = groupSessionId(context);
      const transcript = await conversationStore.exportTranscript({ agentId, sessionId });
      for (const entry of transcript?.entries || []) {
        signal?.throwIfAborted();
        const m = entry.metadata;
        if (entry.type !== 'message' || m?.lane === 'side_question' || !Array.isArray(m?.attachments)
          || (m.groupChannelId && m.groupChannelId !== channelId)
          || !(Date.parse(entry.ts) >= Date.parse(channelCreatedAt))) continue;
        for (const item of m.attachments) {
          if (!item?.artifactPath || (id && id !== item.artifactPath) || items.has(item.artifactPath)) continue;
          if (!roots.has(agentId)) {
            const runtime = await resolveAgentRuntime(agentId);
            roots.set(agentId, runtime?.agentId === agentId ? runtime.agentWorkspaceRoot : null);
          }
          if (roots.get(agentId)) items.set(item.artifactPath, { agentWorkspaceRoot: roots.get(agentId), attachment: item });
        }
      }
    }
    return items;
  }
  return {
    async read(id, maxImageBytes) {
      if (!id) return null;
      const source = (await sources(id)).get(id);
      if (!source) return null;
      const result = await readAttachmentArtifact({ ...source, artifactPath: id, maxImageBytes });
      await current();
      return result;
    },
    async page({ sessionId, agentWorkspaceRoot, cursor, limit }) {
      const items = await sources();
      const sessionTurns = [{ metadata: { attachments: [...items.values()].map(source => source.attachment) } }];
      const result = await pageSessionAttachments({ agentWorkspaceRoot, sessionTurns, sessionId, cursor, limit,
        rootForAttachment: id => items.get(id)?.agentWorkspaceRoot });
      await current();
      return result;
    },
  };
}
