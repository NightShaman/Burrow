import { antigravityApi } from './antigravity-api.mjs';
import { anthropicThinkingCapabilities, isAnthropicMessagesConnection } from './anthropic-model-capabilities.mjs';
import { googleNativeApi, googleSupportsChat } from './model-adapters/google-native-catalog.mjs';

const text = value => String(value ?? '').trim();

export function conversationalModel(connection, item) {
  if (antigravityApi(connection) || connection.enabled === false || connection.disabled === true || connection.pool?.enabled === false) return false;
  return item?.selected !== false && Boolean(text(item?.id))
    && (!googleNativeApi(connection) || googleSupportsChat(item))
    && (item.acceptedInput ?? item.discoveredInput ?? ['text']).includes('text')
    && (item.acceptedOutput ?? item.discoveredOutput ?? ['text']).includes('text');
}

/**
 * One read-only effective selection for native UI and headless turns. Saved
 * intent is authoritative, even if it is no longer usable. Only registered
 * native agents without saved intent inherit the conversation catalog default;
 * Mod-owned identities and pinned/explicit requests never inherit it.
 */
export async function effectiveAgentModelSelection({ models, agents = null, agent = null, agentId, allowDefault = true } = {}) {
  const id = text(agentId ?? agent?.id);
  if (!models || !id) return null;
  const saved = await models.modelSelection(id);
  if (saved || !allowDefault) return saved;
  const owner = agent ?? await agents?.get?.(id);
  if (!owner || owner.id !== id || owner.modAgent || owner.enabled === false || typeof models.list !== 'function') return null;
  // Preserve catalog order (the same inventory shown by regular chat). Do not
  // invent a provider/model name, select disabled entries, or use runner-only
  // connections or an explicitly non-text model for conversational execution.
  for (const connection of await models.list({ migrateLegacy: false })) {
    const model = (connection.models || []).find(item => conversationalModel(connection, item));
    if (!model) continue;
    const nativeThinking = isAnthropicMessagesConnection(connection);
    // No saved record means no legacy effort intent. Let the native provider
    // choose its thinking mode; only send an advertised default effort when the
    // existing native capability boundary supports it for that mode.
    const nativeEfforts = nativeThinking ? anthropicThinkingCapabilities({ ...model, model: model.id }).thinkingEfforts.default : [];
    const reasoningEffort = nativeThinking
      ? (nativeEfforts.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : 'off')
      : model.defaultReasoningEffort ?? 'medium';
    return { agentId: id, connectionId: connection.id, model: model.id,
      reasoningEffort, autoReasoning: false, thinkingMode: nativeThinking ? 'default' : null, temperature: 0.2 };
  }
  return null;
}
