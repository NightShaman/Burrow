import { canAdministerCore } from '../../src/core-api-dispatch.mjs';
import { classifyModelFailure } from '../../src/model-failure.mjs';

import { conversationPrivacy } from '../../src/conversation-privacy.mjs';

export function createSettingsRoutes({ privacyMetadata, globalProfileDocuments, timezoneSettings, saveTimezoneSettings, antigravityOAuth, readJsonBody, sendJson, modelConnections, claudeCliCredentialStatus, importClaudeCliCredential, startOpenAiOAuthLoginApi, openAiOAuthLoginStatus, submitOpenAiOAuthLoginApi, cancelOpenAiOAuthLoginApi, startClaudeCodeLoginApi, claudeCodeLoginStatus, submitClaudeCodeLoginApi, cancelClaudeCodeLoginApi, importClaudeCodeLoginApi, mcpConnections, discoverMcpConnection, diagnoseMcpConnection, saveMcpConnection, removeMcpConnection, agentMcpTools, saveAgentMcpTools, toolReasoningSettings, saveToolReasoningSettings, agentModelSelection, saveAgentModelSelection, resetAgentModelSelection, agentMinionModelSelection, saveAgentMinionModelSelection, agentMinionSettings, saveAgentMinionSettings, globalMinionSettings, saveGlobalMinionSettings, minionProfiles, createMinionProfile, updateMinionProfile, archiveSummaryModelSelection, saveArchiveSummaryModelSelection, discoverModelConnection, saveModelConnection, removeModelConnection, setupStatus, completeSetup, completeSetupOperation, listSkills, createSkill, getSkill, updateSkill, deleteSkill, agentSkills, saveAgentSkills } = {}) {
  const resultResponse = (res, result, success = 200) => {
    sendJson(res, result.ok ? success : (result.status || 500), result);
    return true;
  };
  const invoke = async (operation, fallback = 'skill_settings_failed') => {
    try { return await operation(); }
    catch (error) {
      // Respect diagnostics captured while provider secrets were still in scope.
      const message = classifyModelFailure(error).message;
      return { ok: false, status: error?.statusCode || 500, error: error?.statusCode ? message || fallback : fallback, ...(message ? { message } : {}) };
    }
  };
  return async function handleSettingsRoute({ req, res, url, internal } = {}) {
    if (url.pathname === '/api/settings/tool-reasoning' && ['GET', 'POST'].includes(req.method)) {
      if (!canAdministerCore(req, internal)) {
        return resultResponse(res, { ok: false, status: 403, error: 'boss_authorization_required' });
      }
      return resultResponse(res, await invoke(async () => req.method === 'POST'
        ? saveToolReasoningSettings(await readJsonBody(req)) : toolReasoningSettings(), 'tool_reasoning_settings_failed'));
    }
    if (url.pathname === '/api/settings/agent-conversation-privacy' && ['GET','PUT'].includes(req.method)) {
      if (req.method === 'PUT' && (internal || !canAdministerCore(req, internal)))
        return resultResponse(res, { ok: false, status: 403, error: 'operator_required' });
      return resultResponse(res, await invoke(async () => conversationPrivacy(privacyMetadata,
        req.method === 'PUT' ? (await readJsonBody(req)) ?? null : undefined), 'conversation_privacy_failed'));
    }
    if (req.method === 'GET' && url.pathname === '/api/settings/global-profile-documents') return resultResponse(res, await globalProfileDocuments());
    if (req.method === 'PUT' && url.pathname === '/api/settings/global-profile-documents') return resultResponse(res, await globalProfileDocuments(await readJsonBody(req)));
    if (req.method === 'GET' && url.pathname === '/api/settings/timezone') { sendJson(res, 200, await timezoneSettings()); return true; }
    if (req.method === 'PUT' && url.pathname === '/api/settings/timezone') return resultResponse(res, await saveTimezoneSettings(await readJsonBody(req)));
    if (req.method === 'POST' && url.pathname === '/api/setup/operation') return resultResponse(res, await completeSetupOperation(await readJsonBody(req)));
    if (req.method === 'GET' && url.pathname === '/api/setup/status') { sendJson(res, 200, await setupStatus()); return true; }
    if (req.method === 'POST' && url.pathname === '/api/setup/complete') return resultResponse(res, await completeSetup(await readJsonBody(req)));
    if (req.method === 'GET' && url.pathname === '/api/settings/skills') { sendJson(res, 200, await listSkills()); return true; }
    if (req.method === 'POST' && url.pathname === '/api/settings/skills') return resultResponse(res, await invoke(async () => createSkill(await readJsonBody(req))), 201);
    if (url.pathname.startsWith('/api/settings/skills/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/settings/skills/'.length));
      if (req.method === 'GET') return resultResponse(res, await invoke(() => getSkill(id)));
      if (req.method === 'PATCH') return resultResponse(res, await invoke(async () => updateSkill(id, await readJsonBody(req))));
      if (req.method === 'DELETE') return resultResponse(res, await invoke(() => deleteSkill(id)));
    }
    if (url.pathname.startsWith('/api/agents/') && url.pathname.endsWith('/skills')) {
      const agentId = decodeURIComponent(url.pathname.slice('/api/agents/'.length, -'/skills'.length));
      if (req.method === 'GET') return resultResponse(res, await invoke(() => agentSkills(agentId)));
      if (req.method === 'PUT') return resultResponse(res, await invoke(async () => saveAgentSkills(agentId, await readJsonBody(req))));
    }
    if (req.method === 'GET' && url.pathname === '/api/settings/model-connections') { sendJson(res, 200, await modelConnections({ includeAccountEmail: canAdministerCore(req, internal) })); return true; }
    const antigravityOAuthPath = '/api/settings/model-connections/antigravity-oauth';
    if (antigravityOAuth && (url.pathname === antigravityOAuthPath || url.pathname.startsWith(`${antigravityOAuthPath}/`))) {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'GET' && url.pathname === `${antigravityOAuthPath}/hosts`) return resultResponse(res, { ok: true, hosts: [] });
      if (req.method === 'GET' && url.pathname === antigravityOAuthPath) return resultResponse(res, await antigravityOAuth.status());
      if (req.method === 'DELETE' && url.pathname === antigravityOAuthPath) return resultResponse(res, await antigravityOAuth.remove());
      if (req.method === 'POST' && url.pathname === `${antigravityOAuthPath}/start`) return resultResponse(res, await antigravityOAuth.start(await readJsonBody(req)));
      const match = /^\/([a-f0-9-]+)\/(submit-code|cancel)$/.exec(url.pathname.slice(antigravityOAuthPath.length));
      if (req.method === 'POST' && match?.[2] === 'submit-code') return resultResponse(res, await antigravityOAuth.submit(match[1], (await readJsonBody(req))?.code));
      if (req.method === 'POST' && match?.[2] === 'cancel') return resultResponse(res, await antigravityOAuth.cancel(match[1]));
      return resultResponse(res, { ok: false, status: 404, error: 'not_found' });
    }
    if (req.method === 'GET' && url.pathname === '/api/settings/model-connections/claude-cli-credential') { sendJson(res, 200, await claudeCliCredentialStatus()); return true; }
    if (req.method === 'POST' && url.pathname === '/api/settings/model-connections/import-claude-cli-credential') { return resultResponse(res, await importClaudeCliCredential(await readJsonBody(req))); }
    if (req.method === 'POST' && url.pathname === '/api/settings/model-connections/openai-oauth/start') { return resultResponse(res, await startOpenAiOAuthLoginApi(await readJsonBody(req))); }
    if (url.pathname.startsWith('/api/settings/model-connections/openai-oauth/')) {
      const rest = url.pathname.slice('/api/settings/model-connections/openai-oauth/'.length).split('/').map(decodeURIComponent);
      const id = rest[0]; const action = rest[1] || '';
      if (req.method === 'GET' && !action) { sendJson(res, 200, openAiOAuthLoginStatus(id)); return true; }
      if (req.method === 'POST' && action === 'submit-code') return resultResponse(res, await submitOpenAiOAuthLoginApi(id, await readJsonBody(req)));
      if (req.method === 'POST' && action === 'cancel') return resultResponse(res, await cancelOpenAiOAuthLoginApi(id));
    }
    if (req.method === 'POST' && url.pathname === '/api/settings/model-connections/claude-code-login/start') return resultResponse(res, await startClaudeCodeLoginApi(await readJsonBody(req)));
    if (url.pathname.startsWith('/api/settings/model-connections/claude-code-login/')) {
      const rest = url.pathname.slice('/api/settings/model-connections/claude-code-login/'.length).split('/').map(decodeURIComponent);
      const id = rest[0]; const action = rest[1] || '';
      if (req.method === 'GET' && !action) { sendJson(res, 200, claudeCodeLoginStatus(id)); return true; }
      if (req.method === 'POST' && action === 'submit-code') return resultResponse(res, submitClaudeCodeLoginApi(id, await readJsonBody(req)));
      if (req.method === 'POST' && action === 'cancel') return resultResponse(res, await cancelClaudeCodeLoginApi(id));
      if (req.method === 'POST' && action === 'import') return resultResponse(res, await importClaudeCodeLoginApi(id, await readJsonBody(req)));
    }
    if (req.method === 'GET' && url.pathname === '/api/settings/mcp-connections') { sendJson(res, 200, await mcpConnections()); return true; }
    // Shared specialists; optional agentId requests effective overrides.
    if (url.pathname === '/api/settings/minions') {
      const agentId = url.searchParams.get('agentId');
      if (req.method === 'GET') return resultResponse(res, await invoke(async () => minionProfiles(agentId)));
      if (req.method === 'POST') return resultResponse(res, await invoke(async () => createMinionProfile(await readJsonBody(req), agentId)), 201);
    }
    if (/^\/api\/settings\/minions\/[^/]+$/.test(url.pathname) && req.method === 'PUT') {
      const id = decodeURIComponent(url.pathname.slice('/api/settings/minions/'.length));
      return resultResponse(res, await invoke(async () => updateMinionProfile(id, await readJsonBody(req), url.searchParams.get('agentId'))));
    }
    if (req.method === 'POST' && url.pathname === '/api/settings/mcp-connections/discover') return resultResponse(res, await discoverMcpConnection(await readJsonBody(req)));
    if (req.method === 'POST' && url.pathname === '/api/settings/mcp-connections/diagnose') return resultResponse(res, await diagnoseMcpConnection(await readJsonBody(req)));
    if (req.method === 'POST' && url.pathname === '/api/settings/mcp-connections') return resultResponse(res, await saveMcpConnection(await readJsonBody(req)));
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/settings/mcp-connections/')) { const id = decodeURIComponent(url.pathname.slice('/api/settings/mcp-connections/'.length)); sendJson(res, 200, { ok: await removeMcpConnection(id) }); return true; }
    if (url.pathname.startsWith('/api/agents/') && url.pathname.endsWith('/mcp-tools')) {
      const agentId = decodeURIComponent(url.pathname.slice('/api/agents/'.length, -'/mcp-tools'.length));
      if (req.method === 'GET') return resultResponse(res, await agentMcpTools(agentId));
      if (req.method === 'PUT') return resultResponse(res, await saveAgentMcpTools(agentId, await readJsonBody(req)));
    }
    if (url.pathname.startsWith('/api/agents/') && url.pathname.endsWith('/archive-summary-model-selection')) {
      const agentId = decodeURIComponent(url.pathname.slice('/api/agents/'.length, -'/archive-summary-model-selection'.length));
      if (req.method === 'GET') { sendJson(res, 200, await archiveSummaryModelSelection(agentId)); return true; }
      if (req.method === 'PUT') return resultResponse(res, await saveArchiveSummaryModelSelection(agentId, await readJsonBody(req)));
    }
    if (url.pathname === '/api/settings/minion-settings') {
      if (req.method === 'GET') return resultResponse(res, await invoke(() => globalMinionSettings()));
      if (req.method === 'PUT') return resultResponse(res, await invoke(async () => saveGlobalMinionSettings(await readJsonBody(req))));
    }
    if (/^\/api\/agents\/[^/]+\/minion-settings$/.test(url.pathname)) {
      const agentId = decodeURIComponent(url.pathname.slice('/api/agents/'.length, -'/minion-settings'.length));
      if (req.method === 'GET') return resultResponse(res, await invoke(() => agentMinionSettings(agentId)));
      if (req.method === 'PUT') return resultResponse(res, await invoke(async () => saveAgentMinionSettings(agentId, await readJsonBody(req))));
    }
    if (url.pathname.startsWith('/api/agents/') && url.pathname.endsWith('/minion-model-selection')) {
      const agentId = decodeURIComponent(url.pathname.slice('/api/agents/'.length, -'/minion-model-selection'.length));
      if (req.method === 'GET') { sendJson(res, 200, await agentMinionModelSelection(agentId)); return true; }
      if (req.method === 'PUT') return resultResponse(res, await saveAgentMinionModelSelection(agentId, await readJsonBody(req)));
    }
    const resetModelMatch = /^\/api\/agents\/([^/]+)\/model-selection\/reset$/.exec(url.pathname);
    if (req.method === 'POST' && resetModelMatch) {
      if (!canAdministerCore(req, internal)) {
        return resultResponse(res, { ok: false, status: 403, error: 'boss_authorization_required' });
      }
      return resultResponse(res, await invoke(() => resetAgentModelSelection(decodeURIComponent(resetModelMatch[1])), 'model_selection_reset_failed'));
    }
    if (url.pathname.startsWith('/api/agents/') && url.pathname.endsWith('/model-selection')) {
      const agentId = decodeURIComponent(url.pathname.slice('/api/agents/'.length, -'/model-selection'.length));
      if (req.method === 'GET') { sendJson(res, 200, await agentModelSelection(agentId)); return true; }
      if (req.method === 'PUT') return resultResponse(res, await saveAgentModelSelection(agentId, await readJsonBody(req)));
    }
    if (req.method === 'POST' && url.pathname === '/api/settings/model-connections/discover') return resultResponse(res, await discoverModelConnection(await readJsonBody(req)));
    if (req.method === 'POST' && url.pathname === '/api/settings/model-connections') return resultResponse(res, await saveModelConnection(await readJsonBody(req)));
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/settings/model-connections/')) { const id = decodeURIComponent(url.pathname.slice('/api/settings/model-connections/'.length)); sendJson(res, 200, { ok: await removeModelConnection(id) }); return true; }
    return false;
  };
}
