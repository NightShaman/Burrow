import { readConversationSettings, patchConversationSettings, withConversationSettingsScope } from '../../src/conversation-settings.mjs';

export function createConversationSettingsRoutes({ stores, runtimeDataRoot, readJsonBody, sendJson }) {
  return async ({ req, res, url, internal }) => {
    if (url.pathname !== '/api/conversation-settings') return false;
    if (!['GET', 'PATCH'].includes(req.method)) { sendJson(res, 405, { ok: false, error: 'method_not_allowed' }); return true; }
    const auth = req.burrowVerifiedAuth;
    if (internal || req.burrowApiToken || !auth || (auth.enabled && !auth.authenticated)) {
      sendJson(res, 403, { ok: false, error: 'boss_authorization_required' }); return true;
    }
    try {
      const options = { stores, rootDir: await runtimeDataRoot(), channelId: url.searchParams.get('channelId'), agentId: url.searchParams.get('agentId'), sessionId: url.searchParams.get('sessionId') };
      const patch = req.method === 'PATCH' ? await readJsonBody(req) : null;
      const result = await withConversationSettingsScope(options, scope => patch === null && req.method === 'GET' ? readConversationSettings({ stores, scope }) : patchConversationSettings({ stores, scope, patch }));
      sendJson(res, 200, result);
    } catch (error) {
      if (!error.status && !/^(model_|invalid model|invalid reasoning effort|group_channel_id_invalid|antigravity)/.test(error.message)) throw error;
      sendJson(res, error.status || 400, { ok: false, error: error.message });
    }
    return true;
  };
}
