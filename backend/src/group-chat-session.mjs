import { readGroupChannel } from './group-channel-store.mjs';

// A room participant session is not a private inbox address. The room's
// existence/metadata owns this distinction, not a blanket naming restriction.
export async function assertPrivateGroupSession({ conversationStore, agentId, sessionId, groupRoot } = {}) {
  const metadata = await conversationStore.getMetadata({ agentId, sessionId });
  if (metadata?.sessionKind === 'group-channel') throw new Error('group_chat_context_required');
  if (!String(sessionId).startsWith('group-') || !groupRoot) return;
  const rootDir = typeof groupRoot === 'function' ? await groupRoot() : groupRoot;
  if (await readGroupChannel({ rootDir, id: sessionId.slice(6) })) throw new Error('group_chat_context_required');
}
