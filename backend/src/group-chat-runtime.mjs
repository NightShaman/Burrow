// Composition for CLI/manual turns. The group transport has no static chat
// runtime back edge; server composition supplies its own shared service.
import { createGroupChatService, groupChatServiceForStores } from './group-chat-service.mjs';
import { runChatTurnFromBody } from './chat-turn-controller.mjs';
export function ensureRuntimeGroupChatService({ stores, rootDir, resolveAgentRuntime, executeTurn = runChatTurnFromBody } = {}) {
  const existing = groupChatServiceForStores(stores);
  if (existing) return existing;
  const configuredRoot = stores?.scheduledJobs?.rootDir;
  if (!configuredRoot) throw new Error('group_chat_root_required');
  return createGroupChatService({ projectRoot: rootDir, runtimeDataRoot: async () => typeof configuredRoot === 'function' ? configuredRoot() : configuredRoot,
    stores, resolveAgentRuntime, executeTurn });
}
