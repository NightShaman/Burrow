import { groupSessionId } from './group-session-id.mjs';
import { prepareContextForTurn } from './context-builder.mjs';
import { groupConversationAuthority } from './group-conversation-context.mjs';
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
  let buildConversation = null;
  return { configure(build) { buildConversation = build; }, assertCurrent: current, async refresh({ modelConfig = null, contextConfig = {} } = {}) {
    const fresh = await current();
    const conversation = buildConversation ? await buildConversation(fresh) : (await prepareContextForTurn({
      rootDir: fresh.rootDir, dataRoot: fresh.rootDir, sessionId: groupSessionId(fresh), agentId,
      stores: { conversations: conversationStore }, modelConfig, contextConfig, signal,
      conversation: groupConversationAuthority({ context: fresh, store: conversationStore, agentId, sessionId: groupSessionId(fresh) }),
    })).conversationContext;
    return groupChannelMessages(fresh, conversation);
  } };
}
