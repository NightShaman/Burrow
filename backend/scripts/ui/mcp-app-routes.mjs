import { normalizeAuthority } from '../../src/http-authority.mjs';
import { resourceBytes } from '../../src/request-resource-budgets.mjs';
import { MAX_MCP_APP_ARGUMENT_BYTES, validMcpAppId } from '../../src/mcp-app-protocol.mjs';
import { parseMcpAppSettings } from '../../src/mcp-app-listener.mjs';
import { McpAppError } from '../../src/mcp-app-service.mjs';

export const isMcpAppPath = pathname => pathname.startsWith('/api/mcp/apps/');

export const MCP_APPS_SETTINGS_PATH = '/api/settings/mcp-apps';

export function createMcpAppRoutes({ service, listener, readJsonBody, sendJson }) {
  return async function routeMcpApp({ req, res, url, authority, internal }) {
    const settings = url.pathname === MCP_APPS_SETTINGS_PATH;
    if (!settings && !isMcpAppPath(url.pathname)) return false;
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    // App HTML and private MCP data are for the authenticated operator UI, not
    // for agents/internal dispatch or diagnostics/reporting-scoped API tokens.
    const fail = (status, error) => sendJson(res, status, { ok: false, error });
    if (internal || req.burrowApiToken) { fail(403, 'mcp_app_operator_required'); return true; }
    if (req.burrowVerifiedAuth?.authenticated !== true) { fail(401, 'mcp_app_authentication_required'); return true; }
    // Never derive ticket authority from query, JSON, Origin or Referer.
    let parentOrigin;
    try { parentOrigin = new URL(`${authority.protocol}//${normalizeAuthority(authority.authority)}`).origin; }
    catch { fail(403, 'host_authority_not_allowed'); return true; }
    if (parentOrigin !== url.origin || (req.headers.origin && req.headers.origin !== parentOrigin)) {
      fail(403, 'browser_origin_not_allowed'); return true;
    }
    if (settings) {
      if (url.search) fail(400, 'mcp_app_request_invalid');
      else if (req.method === 'GET') sendJson(res, 200, listener.snapshot(parentOrigin));
      else if (req.method === 'PUT') {
        if (req.headers.origin !== parentOrigin) { fail(403, 'browser_origin_not_allowed'); return true; }
        let body;
        try { body = await readJsonBody(req, { maxBytes: 4096 }); }
        catch { fail(400, 'mcp_app_settings_invalid'); return true; }
        const next = parseMcpAppSettings(body, parentOrigin);
        if (!next) { fail(400, 'mcp_app_settings_invalid'); return true; }
        const result = await listener.update(next, parentOrigin);
        if (result) sendJson(res, 200, result);
        else fail(503, 'runtime_shutting_down');
      } else fail(404, 'mcp_app_not_found');
      return true;
    }
    const resourceMatch = /^\/api\/mcp\/apps\/([^/]+)\/resource$/.exec(url.pathname);
    const rpcMatch = /^\/api\/mcp\/apps\/([^/]+)\/rpc$/.exec(url.pathname);
    const match = req.method === 'GET' ? resourceMatch : req.method === 'POST' ? rpcMatch : null;
    if (!match || !validMcpAppId(match[1])) { fail(404, 'mcp_app_not_found'); return true; }
    if (url.search) { fail(400, 'mcp_app_request_invalid'); return true; }
    const binding = listener.binding(parentOrigin);
    if (!binding) { fail(503, 'mcp_app_sandbox_unavailable'); return true; }
    const assertListenerCurrent = () => {
      if (listener.binding(parentOrigin)?.listenerGeneration !== binding.listenerGeneration) {
        throw new McpAppError('mcp_app_sandbox_unavailable', 503);
      }
    };
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(new Error('mcp_app_request_cancelled')); };
    req.once('aborted', cancel);
    res.once('close', cancel);
    if (req.aborted || res.destroyed) cancel();
    try {
      const options = { parentOrigin, signal: controller.signal, assertListenerCurrent };
      let result;
      if (req.method === 'GET') {
        result = await service.resource(match[1], { ...options, ...binding });
        assertListenerCurrent();
      } else {
        let body;
        try { body = await readJsonBody(req, { signal: controller.signal, maxBytes: Math.min(resourceBytes(process.env.BURROW_REQUEST_MAX_BYTES, 96 * 1024 * 1024), MAX_MCP_APP_ARGUMENT_BYTES + 4096) }); }
        catch { throw new McpAppError('mcp_app_rpc_invalid', 400); }
        assertListenerCurrent();
        result = await service.rpc(match[1], body, options);
      }
      if (!controller.signal.aborted) sendJson(res, 200, result);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof McpAppError) fail(error.statusCode, error.message);
        else fail(500, 'mcp_app_request_failed'); // No upstream payload, SQL detail, secret, or path.
      }
    } finally {
      req.off('aborted', cancel);
      res.off('close', cancel);
    }
    return true;
  };
}
