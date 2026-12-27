import { antigravityApi } from './antigravity-api.mjs';
import { conversationalModel } from './agent-model-selection.mjs';
import { ANTHROPIC_THINKING_MODES } from './anthropic-model-capabilities.mjs';
import { resolveModelConfig } from './config.mjs';
import { groupSessionId, isRotatedLaneCandidate } from './group-session-id.mjs';
import { listGroupChannels, readGroupChannel, withGroupChannelAdmission } from './group-channel-store.mjs';
import { assertTrustedGroupChannelContext } from './group-channel-a2a.mjs';

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const identity = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 240;
const key = scope => `conversation-settings:${JSON.stringify(scope.channelId ? ['group', scope.channelId, scope.createdAt] : ['private', scope.agentId, scope.sessionId])}`;
const empty = () => ({ models: {} });
export async function isRoomSession({ stores, agentId, sessionId, rootDir }) {
  const metadata = await stores.conversations.getMetadata({ agentId, sessionId });
  if (metadata?.groupChannelId || metadata?.sessionKind === 'group-channel') return true;
  if (rootDir && isRotatedLaneCandidate(sessionId)) {
    const root = typeof rootDir === 'function' ? await rootDir() : rootDir;
    const channels = await listGroupChannels({ rootDir: root });
    return channels.some(({ id, generation, participantAgentIds }) => participantAgentIds.includes(agentId) &&
      groupSessionId({ channelId: id, generation }) === sessionId);
  }
  const channelId = sessionId.startsWith('group-') ? sessionId.slice(6) : null;
  if (!rootDir || !channelId || !/^[A-Za-z0-9._-]{1,96}$/.test(channelId) || ['.', '..'].includes(channelId)) return false;
  const root = typeof rootDir === 'function' ? await rootDir() : rootDir;
  return Boolean(await readGroupChannel({ rootDir: root, id: channelId }));
}

export async function conversationSettingsScope({ channelId, agentId, sessionId, rootDir, stores }) {
  if (channelId != null) {
    if (agentId != null || sessionId != null) fail('conversation_target_ambiguous');
    const channel = await readGroupChannel({ rootDir, id: channelId });
    if (!channel) fail('group_channel_not_found', 404);
    if (!channel.createdAt) fail('group_channel_identity_required', 409);
    return { channelId: channel.id, createdAt: channel.createdAt, participants: channel.participantAgentIds };
  }
  if (!identity(agentId) || !identity(sessionId)) fail('conversation_target_required');
  await settingsAgent(stores, agentId);
  // A group participant session is never an alternate private settings address.
  if (await isRoomSession({ stores, agentId, sessionId, rootDir })) fail('conversation_channel_required');
  return { agentId, sessionId, participants: [agentId] };
}
async function settingsAgent(stores, id, channelId) {
  const agent = await stores.agents.get(id);
  if (!agent || agent.enabled === false || (agent.modAgent && (!channelId || agent.modAgent.capabilities?.a2a !== true))) fail('conversation_agent_unavailable', 404);
  return agent;
}
async function validateOverride(stores, agentId, value) {
  if (!object(value) || Object.keys(value).some(k => !['modelConnectionId', 'model', 'effort', 'temperature', 'thinkingMode', 'persistent'].includes(k)) || !identity(value.modelConnectionId) || !identity(value.model)) fail('conversation_model_invalid');
  let persistent;
  if (value.persistent !== undefined) {
    const input = value.persistent;
    if (!object(input) || Object.keys(input).some(k => !['enabled', 'hours'].includes(k)) || typeof input.enabled !== 'boolean' ||
        (input.hours !== undefined && (!Number.isInteger(input.hours) || input.hours < 1 || input.hours > 24))) fail('conversation_persistent_invalid');
    persistent = { enabled: input.enabled, hours: input.hours ?? 4 };
  }
  if (value.thinkingMode !== undefined && value.thinkingMode !== null && !ANTHROPIC_THINKING_MODES.includes(value.thinkingMode)) fail('conversation_thinking_mode_invalid');
  if (value.effort !== undefined && (typeof value.effort !== 'string' || value.effort.trim().toLowerCase() === 'persistent')) fail('conversation_effort_invalid');
  if (value.temperature !== undefined && (typeof value.temperature !== 'number' || !Number.isFinite(value.temperature) || value.temperature < 0 || value.temperature > 2)) fail('conversation_temperature_invalid');
  const connection = await stores.models.get(value.modelConnectionId);
  if (!connection || connection.enabled === false || connection.disabled === true || connection.pool?.enabled === false) fail('conversation_model_unavailable');
  const model = connection.models?.find(item => item.id === value.model && item.selected !== false);
  if (!model || !(model.acceptedInput ?? model.discoveredInput ?? ['text']).includes('text') || !(model.acceptedOutput ?? model.discoveredOutput ?? ['text']).includes('text')) fail('conversation_model_unavailable');
  if (persistent && antigravityApi(connection)) fail('conversation_persistent_unsupported');
  if (persistent?.enabled && model.persistentSupported !== true) fail('conversation_persistent_unsupported');
  if (value.effort !== undefined && value.effort !== 'off' && Array.isArray(model.reasoningEfforts) && !model.reasoningEfforts.includes(value.effort)) fail('conversation_effort_invalid');
  if (value.temperature !== undefined && model.supportsTemperature === false) fail('conversation_temperature_unsupported');
  try {
    const config = await resolveModelConfig({ stores, agentId, modelConnectionId: value.modelConnectionId, model: value.model, model_selection_snapshot: true, thinkingMode: value.thinkingMode ?? null, reasoningEffort: value.effort ?? 'off', temperature: value.temperature }, { resolveCredentials: false, agentChat: true });
    if (!config) fail('conversation_model_unavailable');
    if (value.temperature !== undefined && config.supportsTemperature === false) fail('conversation_temperature_unsupported');
  } catch (error) {
    if (error.status) throw error;
    fail('conversation_model_invalid');
  }
  return { ...value, ...(persistent ? { persistent } : {}) };
}
export async function readConversationSettings({ stores, scope }) {
  const saved = await stores.metadata.get(key(scope)) || empty();
  const models = Object.fromEntries(Object.entries(saved.models || {}).filter(([id]) => scope.participants.includes(id)));
  const project = scope.channelId
    ? (saved.projectId ? await stores.tasks.getProject(saved.projectId) : null)
    : await stores.tasks.getConversationProject({ agentId: scope.agentId, sessionId: scope.sessionId });
  return { ok: true, projectId: project?.id || null, models };
}
export async function patchConversationSettings({ stores, scope, patch }) {
  if (!object(patch) || !Object.keys(patch).length || Object.keys(patch).some(k => !['projectId', 'models'].includes(k))) fail('conversation_settings_invalid');
  if (Object.hasOwn(patch, 'projectId') && patch.projectId !== null && (!identity(patch.projectId) || !/^[A-Za-z0-9._-]{1,96}$/.test(patch.projectId) || !await stores.tasks.getProject(patch.projectId))) fail('project_not_found', 404);
  const changes = Object.create(null);
  if (Object.hasOwn(patch, 'models')) {
    if (!object(patch.models)) fail('conversation_models_invalid');
    for (const [id, value] of Object.entries(patch.models)) {
      if (!scope.participants.includes(id)) fail('conversation_participant_required', 403);
      const target = await settingsAgent(stores, id, scope.channelId);
      if (target.modAgent && value?.persistent?.enabled === true) fail('conversation_persistent_unsupported');
      changes[id] = value === null ? null : await validateOverride(stores, id, value);
    }
  }
  await stores.metadata.atomicUpdate(key(scope), current => {
    const next = { ...(current || empty()), models: { ...(current?.models || {}) } };
    for (const [id, value] of Object.entries(changes)) {
      if (value === null) delete next.models[id]; else Object.defineProperty(next.models, id, { value, enumerable: true, configurable: true, writable: true });
    }
    if (scope.channelId && Object.hasOwn(patch, 'projectId')) next.projectId = patch.projectId;
    return next;
  });
  if (!scope.channelId && Object.hasOwn(patch, 'projectId')) {
    const target = { agentId: scope.agentId, sessionId: scope.sessionId, projectId: patch.projectId };
    if (patch.projectId === null) await stores.tasks.clearConversationProject(target);
    else await stores.tasks.setConversationProject(target);
  }
  return readConversationSettings({ stores, scope });
}

export async function runtimeConversationScope({ stores, agentId, sessionId, groupChannelContext }) {
  if (groupChannelContext) {
    assertTrustedGroupChannelContext(groupChannelContext);
    const scope = await conversationSettingsScope({ stores, rootDir: groupChannelContext.rootDir, channelId: groupChannelContext.channelId });
    if (!scope.participants.includes(agentId)) fail('conversation_participant_required', 403);
    if (groupChannelContext.channelCreatedAt && scope.createdAt !== groupChannelContext.channelCreatedAt) fail('group_channel_replaced', 409);
    return scope;
  }
  if (await isRoomSession({ stores, agentId, sessionId, rootDir: stores.scheduledJobs?.rootDir })) return null;
  return { agentId, sessionId, participants: [agentId] };
}
export async function conversationRuntimeArgs(options) {
  return (await conversationRuntimeSelection(options)).args;
}
export async function conversationRuntimeSelection({ stores, args, agentId, sessionId, groupChannelContext }) {
  const session = await stores.conversations.getMetadata({ agentId, sessionId });
  if (session?.sessionKind === 'subagent' || session?.parentChild || session?.minionDepth?.depth > 0) {
    const { conversationPersistent, ...childArgs } = args;
    return { args: childArgs, agentChat: false };
  }
  const scope = await runtimeConversationScope({ stores, agentId, sessionId, groupChannelContext });
  return { args: scope ? await applyConversationSelection({ stores, scope, agentId, args }) : args, agentChat: true };
}
async function applyConversationSelection({ stores, scope, agentId, args }) {
  const saved = await stores.metadata.get(key(scope));
  const override = saved?.models && Object.hasOwn(saved.models, agentId) ? saved.models[agentId] : null;
  if (!override) return args;
  // Explicit job model pairs and their sampling settings retain full precedence.
  if (['model_connection_id', 'modelConnectionId', 'model', 'model_id', 'modelId'].some(k => args[k] != null && args[k] !== '')) return args;
  await settingsAgent(stores, agentId, scope.channelId);
  const validated = await validateOverride(stores, agentId, override);
  return { ...args, ...(validated.persistent ? { conversationPersistent: validated.persistent } : {}), model_connection_id: override.modelConnectionId, model: override.model,
    ...(!['model_reasoning_effort', 'reasoning_effort', 'reasoningEffort'].some(k => args[k] !== undefined) && override.effort !== undefined ? { model_reasoning_effort: override.effort } : {}),
    ...(!['model_thinking_mode', 'thinking_mode', 'thinkingMode'].some(k => args[k] !== undefined) ? { model_thinking_mode: override.thinkingMode ?? null } : {}),
    ...(args.temperature === undefined && args.model_temperature === undefined && override.temperature !== undefined ? { temperature: override.temperature } : {}) };
}
export async function conversationRuntimeProject(options) {
  const scope = await runtimeConversationScope(options);
  if (!scope) return null;
  if (!scope.channelId) return options.stores.tasks.getConversationProject({ agentId: scope.agentId, sessionId: scope.sessionId });
  const saved = await options.stores.metadata.get(key(scope));
  return saved?.projectId ? options.stores.tasks.getProject(saved.projectId) : null;
}

// Serialize route reads/writes with room deletion/replacement and membership changes.
export async function withConversationSettingsScope(options, operation) {
  const run = async () => operation(await conversationSettingsScope(options));
  return options.channelId != null ? withGroupChannelAdmission({ rootDir: options.rootDir, channelId: options.channelId }, run) : run();
}

// Check the effective selection without writing a room preference. Inherited
// fields remain absent on the outbox entry, including across pending recovery.
export async function validateRoomWakeOverride({ stores, channel, agentId, wakeOverride }) {
  const { modelConnectionId, model, reasoningEffort } = wakeOverride;
  const scope = { channelId: channel.id, createdAt: channel.createdAt };
  const args = await applyConversationSelection({ stores, scope, agentId,
    args: { ...(model ? { modelConnectionId, model } : {}), reasoningEffort } });
  const config = await resolveModelConfig({ stores, agentId, ...args }, { resolveCredentials: false, agentChat: true });
  if (!config) fail('model_selection_required');
  // ACP selection has already checked the current connection, account metadata,
  // model and agent. Only the runner needs the actual OAuth credential.
  const selection = { ...(model ? { modelConnectionId, model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
  if (antigravityApi(config)) return selection;
  const connection = await stores.models.get(config.connectionId);
  const item = connection?.models?.find(row => row.id === config.selectedModel);
  if (!item || !conversationalModel(connection, item)) fail('conversation_model_unavailable');
  if (reasoningEffort && reasoningEffort !== 'off' && !item.reasoningEfforts?.includes(reasoningEffort)) fail('conversation_effort_invalid');
  if (!await stores.models.hasAuth(config.connectionId)) fail('model_connection_auth_required');
  return selection;
}
