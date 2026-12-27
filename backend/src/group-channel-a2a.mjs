import { groupEntryVisible, groupEraRanges } from './group-era-visibility.mjs';
import { assertRoomGeneration, readGroupChannel, readGroupChannelTurns, withGroupChannelAdmission } from './group-channel-store.mjs';

// Only runtime ingress mints these capabilities. Tool arguments, transcript text,
// and serialized request bodies cannot supply room authority.
const contexts = new WeakSet();
export function createGroupChannelContext(context) {
  const value = Object.freeze({ ...context, participantAgentIds: Object.freeze([...context.participantAgentIds]) });
  contexts.add(value);
  return value;
}
export function assertTrustedGroupChannelContext(context) {
  if (!contexts.has(context)) throw new Error('agent_message_room_context_untrusted');
}
export async function refreshGroupChannelContext(context, { conversationStore, sender, recipient, triggerEntryId = context.triggerEntryId }) {
  assertTrustedGroupChannelContext(context);
  const ranges = await groupEraRanges(conversationStore, recipient);
  const room = await readGroupChannelTurns({ ...context, conversationStore, limit: 500, roomRanges: ranges });
  assertMembers(room?.channel, sender, recipient);
  assertRoomGeneration(room.channel, context.generation ?? '0');
  if (context.channelCreatedAt && context.channelCreatedAt !== room.channel.createdAt) throw new Error('group_channel_replaced');
  // Recheck at actual runtime admission, including continuations. A trigger
  // outside the bounded tail is not necessarily hidden.
  if (ranges !== null && triggerEntryId && !room.turns.some(turn => turn.id === triggerEntryId)) {
    const trigger = await conversationStore.readActiveEntryById({ agentId: 'group-channel', sessionId: context.channelId, entryId: triggerEntryId });
    if (trigger?.id !== triggerEntryId || !groupEntryVisible(trigger, ranges)) throw new Error('group_trigger_unavailable');
  }
  return createGroupChannelContext({ ...context, triggerEntryId, channelName: room.channel.name,
    participantAgentIds: room.channel.participantAgentIds, turns: room.turns.filter(turn => turn.metadata?.replyEntersPrompt !== false && turn.metadata?.failed !== true && turn.metadata?.terminalStatus !== 'failed') });
}
function assertMembers(channel, sender, recipient) {
  if (!channel) throw new Error('group_channel_not_found');
  if (![sender, recipient].every(id => channel.participantAgentIds.includes(id))) throw new Error('agent_message_room_membership_required');
}
export async function assertGroupChannelMembers(context, sender, recipient) {
  const channel = await readGroupChannel({ rootDir: context.rootDir, id: context.channelId });
  assertMembers(channel, sender, recipient);
  assertRoomGeneration(channel, context.generation ?? '0');
}
export async function appendGroupChannelA2A(context, { conversationStore, sender, recipient, ...turn }) {
  assertTrustedGroupChannelContext(context);
  return withGroupChannelAdmission(context, async ({ appendTurn }) => {
    await assertGroupChannelMembers(context, sender, recipient);
    return appendTurn({ ...turn, conversationStore, expectedGeneration: context.generation ?? '0' });
  });
}
