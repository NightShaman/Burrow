import { refreshGroupChannelContext, assertTrustedGroupChannelContext } from './group-channel-a2a.mjs';
import { groupChannelMessages } from './prompt-assembler.mjs';

export function groupChatContinuation({ context, agentId, conversationStore, resolveAgentRuntime, signal } = {}) {
  if (!context) return null;
  assertTrustedGroupChannelContext(context);
  const sender = context.peerMessage?.senderAgentId || agentId;
  async function current() {
    signal?.throwIfAborted();
    const fresh = await refreshGroupChannelContext(context, { conversationStore, sender, recipient: agentId });
    if (resolveAgentRuntime) for (const id of new Set([sender, agentId])) {
      const runtime = await resolveAgentRuntime(id);
      if (!runtime || runtime.agent?.enabled === false) throw new Error('group_chat_agent_unavailable');
    }
    signal?.throwIfAborted();
    return fresh;
  }
  return { assertCurrent: current, async refresh() {
    return groupChannelMessages(await current());
  } };
}
