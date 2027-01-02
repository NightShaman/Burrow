import { createGroupChatService, groupChatServiceForStores } from './group-chat-service.mjs';
import { assertRoomGeneration, readGroupChannel, withGroupChannelAdmission } from './group-channel-store.mjs';
import { resolveGroupMentionTargets } from './group-channel-routing.mjs';
import { persistChatAttachments } from './attachment-store.mjs';
import { attachmentSummary } from './runtime-turn-input.mjs';
export function createGroupChannelMessageStarter({ runtimeDataRoot, resolveAgentRuntime, conversationStore, stores, retentionDays, projectRoot, groupChannelRuns, groupChannelRunKey, runChatTurnFromBody, telemetry = null, lifecycle = null }) {
  const executionStores = stores || { conversations: conversationStore };
  const service = groupChatServiceForStores(executionStores) || createGroupChatService({ runtimeDataRoot,
    projectRoot, stores: executionStores, resolveAgentRuntime, executeTurn: runChatTurnFromBody,
    groupChannelRuns, groupChannelRunKey, telemetry });
  return async function startGroupChannelMessage(channelId, body = {}) {
    const rootDir = await runtimeDataRoot();
    return withGroupChannelAdmission({ rootDir, channelId }, async ({ appendTurn }) => {
      const channel = await readGroupChannel({ rootDir, id: channelId });
      if (!channel) return { ok: false, error: 'group_channel_not_found' };
      assertRoomGeneration(channel, body.expectedGeneration ?? '0');
      const message = String(body.message || '').trim();
      const attachments = Array.isArray(body.attachments) ? body.attachments.map(item => ({ name: String(item?.name || 'attachment'), type: String(item?.type || item?.mimeType || 'application/octet-stream'), ...(typeof item?.encoding === 'string' ? { encoding: item.encoding } : {}), content: String(item?.content || '') })) : [];
      if (attachments.some(item => !item.content)) return { ok: false, error: 'attachment_content_required' };
      if (!message && !attachments.length) return { ok: false, error: 'message_required' };
      const replyToEntryId = body.replyToEntryId;
      let replyTargets = null;
      if (replyToEntryId !== undefined) {
        if (typeof replyToEntryId !== 'string' || !replyToEntryId.trim()) return { ok: false, error: 'group_channel_reply_invalid' };
        const reply = await conversationStore.readActiveEntryById({ agentId: 'group-channel', sessionId: channelId, entryId: replyToEntryId });
        if (!reply || reply.type !== 'message') return { ok: false, error: 'group_channel_reply_not_found' };
        // Never widen a reply to a departed author into a broadcast.
        if (reply.role === 'agent') replyTargets = [reply.metadata?.fromAgentId];
      }
      const requested = Array.isArray(body.agentIds) ? body.agentIds.map(String) : [];
      const participantProfiles = await Promise.all(channel.participantAgentIds.map(async (agentId) => {
        const runtime = await resolveAgentRuntime(agentId);
        return { id: agentId, name: runtime.agent?.name || agentId };
      }));
      const mentions = resolveGroupMentionTargets({ message, participants: participantProfiles });
      if (!requested.length && mentions.unknown.length) return { ok: false, error: 'group_channel_unknown_mentions', mentions: mentions.unknown };
      const mentionTargets = mentions.targets;
      const addressed = requested.length ? requested : (mentionTargets.length ? mentionTargets : replyTargets);
      const targetIds = addressed ?? channel.participantAgentIds;
      const targets = [...new Set(targetIds.filter((agentId) => channel.participantAgentIds.includes(agentId)))];
      if (!targets.length) return { ok: false, error: 'group_channel_targets_required' };
      // The first routed participant owns the durable operator artifacts. Never trust
      // a client-supplied owner or filesystem reference; every recipient gets bytes.
      const owner = await resolveAgentRuntime(targets[0]);
      const persisted = await persistChatAttachments({ agentWorkspaceRoot: owner.agentWorkspaceRoot, attachments, retentionDays: await retentionDays() });
      lifecycle?.signal.throwIfAborted();
      const operatorTurn = await appendTurn({ expectedGeneration: channel.generation, rootDir, conversationStore, channelId, role: 'user', content: message, metadata: { sender: 'operator', ...(replyToEntryId !== undefined ? { replyToEntryId } : {}), ...(persisted.length ? { attachments: attachmentSummary(persisted), attachmentAgentId: owner.agentId } : {}), recipientAgentIds: targets, delivery: addressed ? 'targeted' : 'broadcast', mentions: mentions.mentions } });
      const launches = targets.map(agentId => service.launchOperatorTurn({ rootDir, channel,
        agentId, entry: operatorTurn, attachments, abortSignal: lifecycle?.signal }));
      return { ok: true, channelId, operatorTurn, runs: launches };
    });
  };
}
