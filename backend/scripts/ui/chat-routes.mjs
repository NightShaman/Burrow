import { sharedLinks } from '../../src/conversation-privacy.mjs';
import { canAdministerCore, coreApiCaller } from '../../src/core-api-dispatch.mjs';
const sharesLinks = (req, body) => !coreApiCaller(req) && canAdministerCore(req) && sharedLinks(body?.message).length > 0;
export function createChatRoutes({ handleChat, readJsonBody, sendJson, selectedAgentRuntime, cancelChatRun, steerChatRun, listChatSteering, extendChatRun, chatInputs = null } = {}) {
  return async function handleChatRoute({ req, res, url } = {}) {
    if (chatInputs && url.pathname === '/api/chat/inputs' && ['GET','POST'].includes(req.method)) {
      try {
        const body = req.method === 'POST' ? await readJsonBody(req) : Object.fromEntries(url.searchParams);
        sendJson(res, req.method === 'POST' ? 202 : 200, (req.method === 'POST' ? await chatInputs.submit(body, sharesLinks(req, body)) : await chatInputs.list(body)));
      } catch(error) { sendJson(res, error.statusCode || 500, { ok:false, error:String(error.message || error) }); }
      return true;
    }
    if (chatInputs && url.pathname === '/api/chat/inputs/resume' && req.method === 'POST') {
      try { sendJson(res, 200, await chatInputs.resume(await readJsonBody(req))); }
      catch(error) { sendJson(res, error.statusCode || 500, { ok:false, error:String(error.message || error) }); }
      return true;
    }
    const inputAction = url.pathname.match(/^\/api\/chat\/inputs\/([^/]+)\/(cancel|resume)$/);
    if (chatInputs && inputAction && req.method === 'POST') {
      try { sendJson(res, 200, await chatInputs.action(decodeURIComponent(inputAction[1]), inputAction[2], await readJsonBody(req))); }
      catch(error) { sendJson(res, error.statusCode || 500, { ok:false, error:String(error.message || error) }); }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') return await handleChat(req, res) || true;
    const extendRoute = url.pathname.match(/^\/api\/chat\/([^/]+)\/extend$/);
    if (extendRoute && req.method === 'POST') {
      try {
        if (coreApiCaller(req)) { sendJson(res, 403, {ok:false,error:'operator_required'}); return true; }
        const runId = decodeURIComponent(extendRoute[1]);
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('invalid_request_body'), { statusCode: 400 });
        const runtime = await selectedAgentRuntime(body.agentId);
        sendJson(res, 200, await extendChatRun(runId, body, runtime));
      } catch (error) { sendJson(res, error.statusCode || 500, { ok: false, error: String(error.message || error) }); }
      return true;
    }
    const steeringRoute = url.pathname.match(/^\/api\/chat\/([^/]+)\/(steer|steering)$/);
    if (steeringRoute && ((req.method === 'POST' && steeringRoute[2] === 'steer') || (req.method === 'GET' && steeringRoute[2] === 'steering'))) {
      const runId = decodeURIComponent(steeringRoute[1]);
      const body = req.method === 'POST' ? await readJsonBody(req) : Object.fromEntries(url.searchParams);
      try {
        const runtime = await selectedAgentRuntime(body.agentId);
        const response = req.method === 'POST' ? await steerChatRun(runId, body, runtime, sharesLinks(req, body)) : await listChatSteering(runId, body, runtime);
        sendJson(res, 200, response);
      } catch (error) { sendJson(res, error.statusCode || 500, { ok: false, error: String(error.message || error) }); }
      return true;
    }
    if (url.pathname.startsWith('/api/chat/') && url.pathname.endsWith('/cancel') && req.method === 'POST') {
      const runId = decodeURIComponent(url.pathname.slice('/api/chat/'.length, -'/cancel'.length));
      const body = await readJsonBody(req);
      sendJson(res, 200, await cancelChatRun(runId, body, await selectedAgentRuntime(body.agentId)));
      return true;
    }
    return false;
  };
}
