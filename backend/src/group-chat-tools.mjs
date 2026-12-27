import { assertTrustedGroupChannelContext } from './group-channel-a2a.mjs';
import { createHash } from 'node:crypto';
import { assertRoomGeneration, addGroupChannelParticipants, createGroupChannel, listGroupChannels, readGroupChannel, readGroupChannelTurns, withGroupChannelAdmission } from './group-channel-store.mjs';
import { groupChatServiceForStores } from './group-chat-service.mjs';

import { validateGroupChatArguments } from './group-chat-contract.mjs';

export async function executeGroupChatTool({ action, groupChannelContext, agentId, sessionId, stores, rootDir, resolveAgentRuntime, runId, abortSignal } = {}) {
  const tool = action.tool;
  try {
    const args = action.groupArguments || {};
    validateGroupChatArguments(tool, args);
    abortSignal?.throwIfAborted();
    const service = groupChatServiceForStores(stores) || await (await import('./group-chat-runtime.mjs')).ensureRuntimeGroupChatService({ stores, rootDir, resolveAgentRuntime });
    const actor = await service.participant(agentId);
    const dataRoot = await service.rootDir();
    const memberRoom = async id => {
      const channel = await readGroupChannel({ rootDir: dataRoot, id });
      if (!channel) throw new Error('group_channel_not_found');
      if (!channel.participantAgentIds.includes(actor.agentId)) throw new Error('group_chat_membership_required');
      if (groupChannelContext?.channelId === id) assertRoomGeneration(channel, groupChannelContext.generation ?? '0');
      return channel;
    };
    if (tool === 'group_chats_ack') {
      assertTrustedGroupChannelContext(groupChannelContext);
      if (!groupChannelContext.steering) throw new Error('group_steer_not_available');
      const channelId = groupChannelContext.channelId;
      await memberRoom(channelId);
      abortSignal?.throwIfAborted();
      const stagedEntryIds = groupChannelContext.steering.acknowledge(actor.agentId, runId, args.entryIds);
      return { tool, ok: true, channelId, stagedEntryIds };
    }
    if (tool === 'group_chats_list') {
      let after = '';
      if (args.cursor) {
        let cursor;
        try { cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8')); } catch { throw new Error('cursor_invalid'); }
        if (cursor?.agentId !== actor.agentId || typeof cursor?.after !== 'string') throw new Error('cursor_invalid');
        after = cursor.after;
      }
      const channels = (await listGroupChannels({ rootDir: dataRoot })).filter(room => room.participantAgentIds.includes(actor.agentId))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const remaining = channels.filter(channel => channel.id > after);
      const selected = remaining.slice(0, args.limit ?? 50);
      const hasMore = selected.length < remaining.length;
      return { tool, ok: true, channels: selected, resultCount: selected.length, totalCount: channels.length, hasMore,
        nextCursor: hasMore ? Buffer.from(JSON.stringify({ agentId: actor.agentId, after: selected.at(-1).id })).toString('base64url') : null };
    }
    if (tool === 'group_chats_create') {
      const participants = [...new Set([actor.agentId, ...await Promise.all(args.participantAgentIds.map(async id => (await service.participant(id)).agentId))])];
      // Repeated immutable provider calls create one room, not a trail of clones.
      const id = runId && action.toolCallId ? `group-${createHash('sha256').update(JSON.stringify([actor.agentId, runId, action.toolCallId])).digest('hex').slice(0, 40)}` : null;
      abortSignal?.throwIfAborted();
      let channel = id ? await readGroupChannel({ rootDir: dataRoot, id }) : null;
      if (channel && (JSON.stringify(channel.participantAgentIds) !== JSON.stringify(participants) || channel.name !== (args.name?.trim().slice(0, 240) || id))) throw new Error('group_chat_create_conflict');
      channel ||= await createGroupChannel({ rootDir: dataRoot, ...(id ? { id } : {}), name: args.name, participantAgentIds: participants });
      return { tool, ok: true, channel };
    }
    if (tool === 'group_chats_add_participants') {
      return await withGroupChannelAdmission({ rootDir: dataRoot, channelId: args.channelId }, async () => {
        await memberRoom(args.channelId);
        const participants = await Promise.all(args.participantAgentIds.map(async id => (await service.participant(id)).agentId));
        abortSignal?.throwIfAborted();
        const channel = await addGroupChannelParticipants({ rootDir: dataRoot, channelId: args.channelId, participantAgentIds: participants });
        return { tool, ok: true, channel };
      });
    }
    if (tool === 'group_chats_read') {
      return await withGroupChannelAdmission({ rootDir: dataRoot, channelId: args.channelId }, async () => {
        await memberRoom(args.channelId);
        const detail = await readGroupChannelTurns({ rootDir: dataRoot, conversationStore: stores.conversations,
          viewerAgentId: actor.agentId, signal: abortSignal, channelId: args.channelId, limit: args.limit ?? 200, before: args.before });
        if (!detail) throw new Error('group_channel_not_found');
        return { tool, ok: true, ...detail, resultCount: detail.turns.length };
      });
    }
    if (tool === 'group_chats_send') return { tool, ...await service.send({ channelId: args.channelId, senderAgentId: actor.agentId,
      content: args.content, recipientAgentIds: args.recipientAgentIds, wake: args.wake ?? true,
      expectedGeneration: groupChannelContext?.channelId === args.channelId ? groupChannelContext.generation ?? '0' : undefined,
      sourceRunId: runId, sourceSessionId: sessionId, toolCallId: action.toolCallId, abortSignal }) };
    throw new Error('group_chat_tool_unsupported');
  } catch (error) { return { tool, ok: false, error: String(error?.message || error) }; }
}
