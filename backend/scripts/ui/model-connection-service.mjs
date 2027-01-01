import { veniceCatalog } from '../../src/model-adapters/venice-catalog.mjs';
import { isChatGptBackendUrl, openAiLikeProvider } from '../../src/model-settings-auth.mjs';
import { openAiDiscoveryFailure } from '../../src/model-settings-diagnostics.mjs';
import { projectModelSettings } from '../../src/model-settings-projection.mjs';
import { NATIVE_REASONING_TOOLS } from '../../src/tool-reasoning-settings.mjs';
import { MODEL_REASONING_EFFORTS } from '../../src/model-settings-normalization.mjs';
import { effectiveAgentModelSelection } from '../../src/agent-model-selection.mjs';
import path from 'node:path';
import {
  assertConnection,
  assertProviderPoolMembers,
  discoverModels,
  isProviderPool,
  normalizeModels,
  providerPoolModels,
} from '../../src/model-settings-store.mjs';
import { readMinionSettings, readMinionSettingsState, saveMinionSettings } from '../../src/minion-depth.mjs';
import { listMinionProfiles as listProfiles, createMinionProfile as createProfile, updateMinionProfile as updateProfile, minionProfileAction as minionProfileActionText } from '../../src/minion-profiles.mjs';
import { CODEX_SELECTION_ACTIONS } from '../../src/codex-model-selection.mjs';
import {
  claudeCredentialAuthPayload,
  detectClaudeCliCredential,
} from '../../src/claude-cli-credentials.mjs';
import {
  cancelClaudeCodeLogin,
  getClaudeCodeLogin,
  importClaudeCodeLoginCredential,
  startClaudeCodeLogin,
  submitClaudeCodeLoginCode,
} from '../../src/claude-code-login.mjs';
import {
  cancelOpenAiOAuthLogin,
  getOpenAiOAuthLogin,
  openaiOAuthIdentity,
  startOpenAiOAuthLogin,
  submitOpenAiOAuthCode,
} from '../../src/openai-oauth-login.mjs';

const tokenEditMessages = new Map([
  ['model_oauth_access_token_expiry_required', 'Paste only the access_token value, without quotes or Bearer. It must be a complete JWT with a numeric exp claim. Leave it blank to keep the saved access token.'],
  ['model_oauth_tokens_conflicting_auth', 'Remove the API key or other authentication before saving OAuth token changes.'],
  ['model_oauth_tokens_invalid', 'Supply only individual text values for id_token, access_token and refresh_token.'],
  ['model_openai_oauth_connection_required', 'Select an existing OpenAI OAuth connection before replacing its tokens.'],
]);
const tokenEditValidation = new Set(['provider_required', 'api_type_required', 'base_url_invalid', 'provider_label_duplicate',
  'provider_pool_credentials_forbidden', 'provider_pool_member_family_mismatch', 'antigravity_oauth_connection_required']);

function tokenEditFailure(error) {
  const code = error?.message;
  const message = tokenEditMessages.get(code);
  if (message) return { ok: false, status: 400, error: code, code, message };
  if (tokenEditValidation.has(code)) return { ok: false, status: 400, error: code };
  return { ok: false, status: 400, error: 'model_oauth_save_failed', message: 'Could not save OAuth changes. Check the connection settings and retry.' };
}

export function mergeDiscoveredModels(discovered = [], existing = [], normalize = normalizeModels, selectNew = true) {
  const prior = new Map((Array.isArray(existing) ? existing : []).map((model) => [String(model?.id || '').trim(), model]).filter(([id]) => id));
  const merged = [];
  for (const model of discovered) {
    const priorModel = prior.get(model.id);
    // Discovery refreshes provider/catalog metadata, but it must not erase
    // explicit operator overrides. Those overrides are the authority when a
    // provider's /models response omits output modalities (as Azure Foundry
    // currently does for image and speech deployments).
    const operatorOverrides = priorModel ? {
      ...(Array.isArray(priorModel.acceptedInputOverride) ? { acceptedInputOverride: priorModel.acceptedInputOverride } : {}),
      ...(Array.isArray(priorModel.acceptedOutputOverride) ? { acceptedOutputOverride: priorModel.acceptedOutputOverride } : {}),
      ...(priorModel.contextWindowOverride !== undefined ? { contextWindowOverride: priorModel.contextWindowOverride } : {}),
    } : {};
    const snapshot = normalize([{ ...model, ...operatorOverrides, selected: priorModel ? priorModel.selected !== false : selectNew, manual: Boolean(priorModel?.manual) }])[0];
    // This transient receipt survives HTTP/save transit; it is not persisted as
    // model metadata. Successful unknowns replace old facts, unlike failures.
    merged.push({ ...snapshot, discoverySnapshot: true });
    prior.delete(model.id);
  }
  for (const model of prior.values()) merged.push({ ...model, selected: model.selected !== false, manual: Boolean(model.manual) });
  return merged;
}

/**
 * Model-connection HTTP workflows. Persistent stores, agent authority, and
 * logging are explicit dependencies; provider protocols remain in their named
 * model-settings and login adapters.
 */
export function createModelConnectionService({
  modelsStore,
  metadataStore,
  agentsStore = null,
  resolveAgentRuntime,
  logger,
  runtimeRoot = null,
  projectRoot = process.cwd(),
  environment = process.env,
  normalizeModelsImpl = normalizeModels,
  discoverModelsImpl = discoverModels,
  isProviderPoolImpl = isProviderPool,
  assertConnectionImpl = assertConnection,
  assertProviderPoolMembersImpl = assertProviderPoolMembers,
  providerPoolModelsImpl = providerPoolModels,
  readMinionSettingsImpl = readMinionSettings,
  saveMinionSettingsImpl = saveMinionSettings,
  startClaudeCodeLoginImpl = startClaudeCodeLogin,
  getClaudeCodeLoginImpl = getClaudeCodeLogin,
  submitClaudeCodeLoginCodeImpl = submitClaudeCodeLoginCode,
  cancelClaudeCodeLoginImpl = cancelClaudeCodeLogin,
  importClaudeCodeLoginCredentialImpl = importClaudeCodeLoginCredential,
  startOpenAiOAuthLoginImpl = startOpenAiOAuthLogin,
  getOpenAiOAuthLoginImpl = getOpenAiOAuthLogin,
  submitOpenAiOAuthCodeImpl = submitOpenAiOAuthCode,
  cancelOpenAiOAuthLoginImpl = cancelOpenAiOAuthLogin,
  detectClaudeCliCredentialImpl = detectClaudeCliCredential,
  claudeCredentialAuthPayloadImpl = claudeCredentialAuthPayload,
} = {}) {
  if (typeof modelsStore !== 'function') throw new TypeError('models_store_required');
  if (typeof resolveAgentRuntime !== 'function') throw new TypeError('resolve_agent_runtime_required');
  const claudeCodeLoginConnectionIds = new Map();

  async function modelConnections({ includeAccountEmail = false } = {}) {
    const store = modelsStore();
    const connections = await store.list();
    if (!includeAccountEmail) return { ok: true, connections };
    // Read existing credentials only. Opening Settings must never rotate tokens
    // or copy email addresses into the shared catalog or plaintext previews.
    const isOpenAI = auth => auth?.type === 'oauth' && auth.provider?.toLowerCase() === 'openai';
    const rows = await Promise.all(connections.map(async connection => {
      if (!isOpenAI(connection.auth) || isProviderPool(connection)) return connection;
      try {
        const auth = await store.auth(connection.id);
        if (!isOpenAI(auth)) return connection;
        const email = openaiOAuthIdentity(auth.accessToken).email || auth.email;
        if (typeof email === 'string' && /^[^\s@]+@[^\s@]+$/u.test(email.trim())) {
          return { ...connection, accountEmail: email.trim() };
        }
      } catch {
        // An unreadable credential must not prevent managing other connections.
      }
      return connection;
    }));
    return { ok: true, connections: rows };
  }

  async function ensureClaudeCodeConnection(body = {}) {
    const store = modelsStore();
    const explicitId = String(body.connectionId || body.modelConnectionId || '').trim();
    if (explicitId) {
      const connection = await store.get(explicitId);
      if (!connection) { const error = new Error('model_connection_not_found'); error.statusCode = 404; throw error; }
      return connection;
    }
    const defaults = {
      provider: 'Anthropic',
      apiType: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      acceptedInput: ['text', 'image'],
    };
    const provider = String(body.provider || defaults.provider).trim() || defaults.provider;
    const apiType = String(body.apiType || defaults.apiType).trim() || defaults.apiType;
    const baseUrl = String(body.baseUrl || defaults.baseUrl).trim() || defaults.baseUrl;
    // A login without an explicit connection ID starts a new account flow. Reusing
    // the first connection with the same Anthropic endpoint causes its eventual
    // Save to overwrite that account instead of preserving the new one.
    let selectedProvider = provider;
    for (let suffix = 0; suffix < 10; suffix += 1) {
      try {
        return await store.save({ provider: selectedProvider, apiType, baseUrl, acceptedInput: Array.isArray(body.acceptedInput) ? body.acceptedInput : defaults.acceptedInput, models: Array.isArray(body.models) ? body.models : [] });
      } catch (error) {
        if (!/provider_label_duplicate/.test(String(error?.message || error))) throw error;
        selectedProvider = suffix === 0 ? 'Anthropic OAuth' : `Anthropic OAuth ${suffix + 1}`;
      }
    }
    throw new Error('claude_code_connection_label_unavailable');
  }

  async function startClaudeCodeLoginApi(body = {}) {
    try {
      const connection = await ensureClaudeCodeConnection(body);
      const login = await startClaudeCodeLoginImpl({ runtimeRoot: runtimeRoot || environment.BURROW_RUNTIME_ROOT || path.dirname(projectRoot) });
      if (login?.id) claudeCodeLoginConnectionIds.set(login.id, connection.id);
      return { ok: true, connection, login };
    } catch (error) {
      return { ok: false, status: error?.statusCode || 400, error: String(error?.message || error) };
    }
  }

  function claudeCodeLoginStatus(id) {
    const login = getClaudeCodeLoginImpl({ id });
    return login ? { ok: true, login } : { ok: false, status: 404, error: 'claude_code_login_not_found' };
  }

  function submitClaudeCodeLoginApi(id, body = {}) {
    return submitClaudeCodeLoginCodeImpl({ id, code: body.code });
  }

  async function cancelClaudeCodeLoginApi(id) {
    try { return await cancelClaudeCodeLoginImpl({ id }); }
    finally { claudeCodeLoginConnectionIds.delete(String(id || '')); }
  }

  async function importClaudeCodeLoginApi(id, body = {}) {
    try {
      const store = modelsStore();
      const mappedConnectionId = claudeCodeLoginConnectionIds.get(String(id || ''));
      const connection = await ensureClaudeCodeConnection(mappedConnectionId && !body.connectionId && !body.modelConnectionId ? { ...body, connectionId: mappedConnectionId } : body);
      const result = await importClaudeCodeLoginCredentialImpl({ id, persistAuth: async (auth) => { await store.persistAuth(connection.id, auth); return await store.get(connection.id); } });
      if (result.ok) claudeCodeLoginConnectionIds.delete(String(id || ''));
      return result;
    } catch (error) {
      return { ok: false, status: error?.statusCode || 400, error: String(error?.message || error) };
    }
  }

  async function persistOpenAiOauthForConnection(connectionId) {
    const store = modelsStore();
    const connection = await store.get(connectionId);
    if (!connection) throw new Error('model_connection_not_found');
    return async (auth) => { await store.persistAuth(connection.id, auth); return await store.get(connection.id); };
  }

  async function ensureOpenAiOAuthConnection(body = {}) {
    const store = modelsStore();
    const explicitId = String(body.connectionId || body.modelConnectionId || '').trim();
    if (explicitId) {
      const connection = await store.get(explicitId);
      if (!connection) { const error = new Error('model_connection_not_found'); error.statusCode = 404; throw error; }
      return connection;
    }

    const defaults = {
      provider: 'OpenAI',
      apiType: 'openai-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      acceptedInput: ['text', 'image'],
    };
    const provider = String(body.provider || defaults.provider).trim() || defaults.provider;
    const apiType = String(body.apiType || defaults.apiType).trim() || defaults.apiType;
    const baseUrl = String(body.baseUrl || defaults.baseUrl).trim() || defaults.baseUrl;
    // A login without an explicit connection ID starts a new account flow. Reusing
    // the first matching OpenAI endpoint overwrites that account's OAuth token.
    let selectedProvider = provider;
    for (let suffix = 0; suffix < 10; suffix += 1) {
      try {
        return await store.save({
          provider: selectedProvider,
          apiType,
          baseUrl,
          acceptedInput: Array.isArray(body.acceptedInput) ? body.acceptedInput : defaults.acceptedInput,
          models: Array.isArray(body.models) ? body.models : [],
        });
      } catch (error) {
        if (!/provider_label_duplicate/.test(String(error?.message || error))) throw error;
        selectedProvider = suffix === 0 ? 'OpenAI OAuth' : `OpenAI OAuth ${suffix + 1}`;
      }
    }
    throw new Error('openai_oauth_connection_label_unavailable');
  }

  async function startOpenAiOAuthLoginApi(body = {}) {
    try {
      const connection = await ensureOpenAiOAuthConnection(body);
      return { ok: true, connection, login: await startOpenAiOAuthLoginImpl({ connectionId: connection.id, persistAuth: await persistOpenAiOauthForConnection(connection.id) }) };
    } catch (error) {
      return { ok: false, status: error?.statusCode || 400, error: String(error?.message || error) };
    }
  }

  function openAiOAuthLoginStatus(id) {
    const login = getOpenAiOAuthLoginImpl({ id });
    return login ? { ok: true, login } : { ok: false, status: 404, error: 'openai_oauth_login_not_found' };
  }

  async function submitOpenAiOAuthLoginApi(id, body = {}) {
    const existing = getOpenAiOAuthLoginImpl({ id });
    const connectionId = existing?.connectionId || String(body.connectionId || body.modelConnectionId || '').trim();
    return submitOpenAiOAuthCodeImpl({ id, input: body.code || body.redirectUrl || body.input, persistAuth: connectionId ? await persistOpenAiOauthForConnection(connectionId) : undefined });
  }

  async function cancelOpenAiOAuthLoginApi(id) {
    return cancelOpenAiOAuthLoginImpl({ id });
  }

  async function claudeCliCredentialStatus() {
    return { ok: true, credential: detectClaudeCliCredentialImpl({ allowKeychainPrompt: false }) };
  }

  async function importClaudeCliCredential(body = {}) {
    try {
      const store = modelsStore();
      const connection = await ensureClaudeCodeConnection(body);
      const auth = claudeCredentialAuthPayloadImpl({ allowKeychainPrompt: false });
      const saved = await store.persistAuth(connection.id, { ...auth, source: 'claude-code-import' });
      return { ok: true, connection: await store.get(connection.id), auth: { configured: true, type: saved.type, provider: saved.provider, source: saved.source, expiresAt: saved.expiresAt } };
    } catch (error) {
      return { ok: false, status: 400, error: String(error?.message || error) };
    }
  }

  async function toolReasoningSettings() {
    const overrides = await modelsStore().toolReasoningEfforts();
    return { ok: true, overrides, nativeTools: NATIVE_REASONING_TOOLS, efforts: MODEL_REASONING_EFFORTS };
  }

  async function saveToolReasoningSettings(body) {
    await modelsStore().saveToolReasoningEffort(body);
    return toolReasoningSettings();
  }

  async function agentModelSelection(agentId) {
    return selectionForRuntime(await resolveAgentRuntime(agentId));
  }

  async function selectionForRuntime(runtime) {
    const models = modelsStore();
    const defaultSelection = await models.modelSelection(runtime.agentId);
    const selection = defaultSelection ?? await effectiveAgentModelSelection({ models, agent: runtime.agent, agentId: runtime.agentId });
    return { ok: true, selection, defaultSelection };
  }

  async function resetAgentModelSelection(agentId) {
    const runtime = await resolveAgentRuntime(agentId);
    const clearedOverrides = await metadataStore().resetAgentModelOverrides(runtime.agentId);
    return { ...await selectionForRuntime(runtime), clearedOverrides };
  }

  async function saveAgentModelSelection(agentId, body = {}) {
    try {
      const runtime = await resolveAgentRuntime(agentId);
      return { ok: true, selection: await modelsStore().saveModelSelection({ agentId: runtime.agentId, connectionId: body.connectionId || body.modelConnectionId, model: body.model || body.modelId, reasoningEffort: body.reasoningEffort, autoReasoning: body.autoReasoning, thinkingMode: body.thinkingMode, temperature: body.temperature }) };
    } catch (error) {
      return { ok: false, status: error?.statusCode || 400, error: String(error?.message || error) };
    }
  }

  async function agentMinionModelSelection(agentId) {
    const runtime = await resolveAgentRuntime(agentId);
    return { ok: true, selection: await modelsStore().modelSelection(runtime.agentId, { minion: true }) };
  }

  async function saveAgentMinionModelSelection(agentId, body = {}) {
    try {
      const runtime = await resolveAgentRuntime(agentId);
      return { ok: true, selection: await modelsStore().saveModelSelection({ agentId: runtime.agentId, connectionId: body.connectionId || body.modelConnectionId, model: body.model || body.modelId, reasoningEffort: body.reasoningEffort, thinkingMode: body.thinkingMode, temperature: body.temperature, minion: true }) };
    } catch (error) {
      return { ok: false, status: error?.statusCode || 400, error: String(error?.message || error) };
    }
  }

  async function agentMinionSettings(agentId) {
    const runtime = await resolveAgentRuntime(agentId);
    return { ok: true, ...await readMinionSettingsState(metadataStore(), runtime.agentId) };
  }

  async function saveAgentMinionSettings(agentId, body = {}) {
    const runtime = await resolveAgentRuntime(agentId);
    try {
      await saveMinionSettingsImpl(metadataStore(), runtime.agentId, body, { models: modelsStore() });
      return { ok: true, ...await readMinionSettingsState(metadataStore(), runtime.agentId) };
    } catch (error) {
      if (error?.statusCode === 400 && CODEX_SELECTION_ACTIONS[error.message]) {
        return { ok: false, status: 400, error: error.message, message: CODEX_SELECTION_ACTIONS[error.message] };
      }
      throw error;
    }
  }

  async function globalMinionSettings() {
    return { ok: true, ...await readMinionSettingsState(metadataStore()) };
  }
  async function saveGlobalMinionSettings(body = {}) {
    return { ok: true, ...await saveMinionSettingsImpl(metadataStore(), null, body, { models: modelsStore() }) };
  }

  // agentId supplies migration/default context only; the roster is global.
  async function minionProfileAgentId(agentId) {
    const selected = (await resolveAgentRuntime(agentId)).agentId;
    const registry = typeof agentsStore === 'function' ? agentsStore() : agentsStore;
    if (registry?.list) {
      for (const agent of await registry.list({ includeDisabled: true })) {
        await listProfiles(metadataStore(), agent.id, { agentName: agent.name || agent.id });
      }
    }
    return agentId ? selected : null;
  }
  async function minionProfileResult(run) {
    try { return await run(); }
    catch (error) {
      const message = String(error?.message || error);
      const action = minionProfileActionText(message) || CODEX_SELECTION_ACTIONS[message] || null;
      return { ok: false, status: error?.statusCode || 400, error: message, ...(action ? { message: action } : {}) };
    }
  }
  async function minionProfiles(agentId = null) {
    return minionProfileResult(async () => listProfiles(metadataStore(), await minionProfileAgentId(agentId)));
  }
  async function createMinionProfile(body = {}, agentId = null) {
    return minionProfileResult(async () => createProfile(metadataStore(), await minionProfileAgentId(agentId), body, { models: modelsStore() }));
  }
  async function updateMinionProfile(id, body = {}, agentId = null) {
    return minionProfileResult(async () => updateProfile(metadataStore(), await minionProfileAgentId(agentId), id, body, { models: modelsStore() }));
  }

  async function chatIdentities() { return { ok: true, ...await modelsStore().identities() }; }
  async function saveChatIdentity(body = {}) {
    try { return { ok: true, ...await modelsStore().saveIdentity(body) }; }
    catch (error) { return { ok: false, status: 400, error: String(error?.message || error) }; }
  }

  async function discoverModelConnection(body = {}) {
    const store = modelsStore();
    const existing = body.id ? await store.get(String(body.id)) : null;
    let auth = body.auth || (existing ? await store.auth(existing.id) : null) || {};
    const baseUrl = body.baseUrl || existing?.baseUrl;
    const apiType = body.apiType || existing?.apiType;
    const priorModels = body.models || existing?.models || [];
    const openAiOAuth = auth.type === 'oauth' && openAiLikeProvider(auth.provider || existing?.provider);
    try {
      if (apiType === 'antigravity' || existing?.apiType === 'antigravity') {
        if (existing?.apiType !== 'antigravity' || apiType !== existing.apiType || !existing.authConfigured || body.auth || body.apiKey) {
          return { ok: false, status: 400, error: 'antigravity_oauth_connection_required' };
        }
        const discovered = await store.discoverModels({ id: existing.id, signal: AbortSignal.timeout(15_000) });
        return { ok: true, models: mergeDiscoveredModels(discovered, priorModels, normalizeModelsImpl), discovery: { status: 'discovered', count: discovered.length } };
      }
      if (isProviderPoolImpl({ apiType })) {
        const connection = { ...assertConnectionImpl({ ...existing, ...body, apiType }), id: existing?.id };
        const members = await Promise.all(connection.pool.memberConnectionIds.map(id => store.get(id)));
        assertProviderPoolMembersImpl(connection, members.filter(Boolean));
        const catalogs = await Promise.all(members.map(async member => {
          const models = await store.discoverModels({ id: member.id, useModelsDev: true, signal: AbortSignal.timeout(15_000) });

          return { ...member, models };
        }));
        const discovered = providerPoolModelsImpl(catalogs);
        return { ok: true, models: discovered, discovery: { status: discovered.length ? 'discovered' : 'manual_only', count: discovered.length } };
      }
      const useSaved = existing && auth.type === 'oauth' && !body.auth && !body.apiKey && baseUrl === existing.baseUrl && apiType === existing.apiType;
      let discovered;
      if (useSaved) {
        // The store owns resolution and rotation. Resolving here first would
        // also join an older in-flight exchange before the fresh read.
        discovered = await store.discoverModels({ id: existing.id, useModelsDev: true, signal: AbortSignal.timeout(15_000), freshRead: openAiOAuth });
      } else {
        if (existing && openAiOAuth && isChatGptBackendUrl(baseUrl)) {
          auth = { ...auth, ...(await store.resolveAuth(existing.id, { freshRead: true })) };
        }
        const apiKey = String(body.apiKey || '').trim() || (auth?.token ? String(auth.token).trim() : '') || (auth?.apiKey ? String(auth.apiKey).trim() : '') || (auth?.accessToken ? String(auth.accessToken).trim() : '') || (existing ? await store.apiKey(existing.id) : null);
        if (!apiKey) return { ok: false, status: 400, error: 'api_key_required' };
        discovered = await discoverModelsImpl({ baseUrl, provider: body.provider || existing?.provider || auth?.provider, useModelsDev: true, apiType, apiKey, auth, store, signal: AbortSignal.timeout(15_000) });
      }
      // Expanding Venice from text-only to all media must not opt an existing
      // connection into new models, including when nothing is selected.
      const selectNew = !veniceCatalog(baseUrl, apiType) || (!existing && !Array.isArray(body.models));
      return { ok: true, models: mergeDiscoveredModels(discovered, priorModels, normalizeModelsImpl, selectNew), discovery: { status: discovered.length ? 'discovered' : 'manual_only', count: discovered.length } };
    } catch (error) {
      const discovery = openAiOAuth ? openAiDiscoveryFailure(error)
        : { status: 'manual_only', count: 0, error: String(error?.message || error) };
      return { ok: true, models: mergeDiscoveredModels([], priorModels, normalizeModelsImpl), discovery };
    }
  }

  async function saveModelConnection(body = {}) {
    try {
      const existing = body.id ? await modelsStore().get(String(body.id)) : null;
      const baseUrl = body.baseUrl || existing?.baseUrl;
      const apiType = body.apiType || existing?.apiType;
      const hosted = apiType === 'openai-responses' && (() => { try { return new URL(baseUrl).origin === 'https://api.openai.com'; } catch { return false; } })();
      const models = Array.isArray(body.models) ? body.models.map(model => {
        if (!model || typeof model !== 'object') return model;
        const { persistentProfile, ...metadata } = model;
        const prior = existing?.models?.find(item => item.id === model.id);
        const sameConnection = apiType === existing?.apiType && baseUrl === existing?.baseUrl;
        // Discovery owns this profile; UI redaction and capability flags cannot
        // replace or revoke provider instructions. Refresh removes stale support.
        const profile = hosted && model.id === 'gpt-6.3-astra' && !model.manual ? { hosted: true }
          : sameConnection && !model.manual ? prior?.persistentProfile : null;
        return { ...metadata, persistentSupported: Boolean(profile), ...(profile ? { persistentProfile: profile } : {}) };
      }) : body.models;
      return { ok: true, connection: await modelsStore().save({ ...body, models }, { uiSave: true }) };
    } catch (error) {
      if (body?.oauthTokens !== undefined) return tokenEditFailure(error);
      return { ok: false, status: 400, error: String(error?.message || error) };
    }
  }

  async function resolveModelConnectionChatBody(body = {}) {
    const connectionId = String(body.modelConnectionId || body.modelProviderId || '').trim();
    const model = String(body.model || body.modelId || '').trim();
    if (!connectionId || !model || model === 'off') return body;
    const store = modelsStore();
    const connection = await store.get(connectionId);
    if (!connection) {
      const error = new Error('model_connection_not_found');
      error.statusCode = 400;
      throw error;
    }
    const selected = (connection.models || []).some((item) => item.id === model && item.selected !== false);
    if (!selected) {
      const error = new Error('model_not_enabled_for_connection');
      error.statusCode = 400;
      throw error;
    }
    if (!await store.hasAuth(connection.id)) {
      const error = new Error('model_connection_auth_required');
      error.statusCode = 400;
      throw error;
    }
    return {
      ...body,
      // Only the connection record ID and exact enabled model cross the API boundary.
      // Runtime resolution retrieves connection metadata and its encrypted secret
      // directly from the settings database.
      modelConnectionId: connection.id,
      model,
      modelConnection: undefined,
      modelBaseUrl: undefined,
      modelApi: undefined,
      modelApiKey: undefined,
    };
  }

  return Object.fromEntries(Object.entries({
    modelConnections,
    ensureClaudeCodeConnection,
    startClaudeCodeLoginApi,
    claudeCodeLoginStatus,
    submitClaudeCodeLoginApi,
    cancelClaudeCodeLoginApi,
    importClaudeCodeLoginApi,
    ensureOpenAiOAuthConnection,
    startOpenAiOAuthLoginApi,
    openAiOAuthLoginStatus,
    submitOpenAiOAuthLoginApi,
    cancelOpenAiOAuthLoginApi,
    claudeCliCredentialStatus,
    importClaudeCliCredential,
    toolReasoningSettings,
    saveToolReasoningSettings,
    agentModelSelection,
    saveAgentModelSelection,
    resetAgentModelSelection,
    agentMinionModelSelection,
    saveAgentMinionModelSelection,
    globalMinionSettings,
    saveGlobalMinionSettings,
    agentMinionSettings,
    saveAgentMinionSettings,
    minionProfiles,
    createMinionProfile,
    updateMinionProfile,
    chatIdentities,
    saveChatIdentity,
    discoverModelConnection,
    saveModelConnection,
    resolveModelConnectionChatBody,
  }).map(([name, operation]) => [name, (...args) => {
    const result = operation(...args);
    return result && typeof result.then === 'function' ? result.then(projectModelSettings) : projectModelSettings(result);
  }]));
}
