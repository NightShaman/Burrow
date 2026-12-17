import { validTraceRunId } from '../../src/trace-summary.mjs';

export function createObservabilityRoutes({ readJsonBody, sendJson, validateBoundaryBody, runtimeStatus, runtimeMetrics, providerPoolMetrics, antigravityOauthUsage, anthropicOauthUsage, anthropicResetInventory, activateAnthropicFullReset, openaiOauthUsage, openaiResetCredits, consumeOpenaiResetCredit, currentActiveChatRunSummaries, selectedAgentRuntime, resolveAgentRuntime, listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile, listTraces, runtimeConfig, traceRootForRun, readProviderRequestHistory, resolveAgentContext, conversationStore, summarizeTrace, authorityExplanationFromTraceSummary, projectRoot } = {}) {
  return async function handleObservabilityRoute({ req, res, url } = {}) {
    if (req.method === 'GET' && url.pathname === '/api/antigravity/oauth/usage') { const result = await antigravityOauthUsage({ connectionId: url.searchParams.get('connectionId') || '' }); sendJson(res, result.ok ? 200 : (result.status || 500), result); return true; }
    if (req.method === 'GET' && url.pathname === '/api/anthropic/oauth/usage') { const result = await anthropicOauthUsage({ connectionId: url.searchParams.get('connectionId') || '', force: url.searchParams.get('force') === 'true' }); sendJson(res, result.ok ? 200 : (result.status || 500), result); return true; }
    if (req.method === 'GET' && url.pathname === '/api/models/anthropic/reset-inventory') {
      const result = await anthropicResetInventory({ connectionId: url.searchParams.get('connectionId') || '' });
      sendJson(res, result.ok ? 200 : (result.status || 500), result); return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/models/anthropic/reset-activation') {
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirmed !== true) {
        sendJson(res, 400, { ok: false, error: 'anthropic_full_reset_confirmation_required' }); return true;
      }
      const result = await activateAnthropicFullReset({ connectionId: body.connectionId, requestId: body.requestId, confirmed: body.confirmed });
      sendJson(res, result.ok ? 200 : (result.status || 500), result); return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/openai/oauth/usage') { const result = await openaiOauthUsage({ connectionId: url.searchParams.get('connectionId') || '', force: url.searchParams.get('force') === 'true' }); sendJson(res, result.ok ? 200 : (result.status || 500), result); return true; }
    if (req.method === 'GET' && url.pathname === '/api/openai/oauth/reset-credits') {
      const result = await openaiResetCredits({ connectionId: url.searchParams.get('connectionId') });
      sendJson(res, result.ok ? 200 : (result.status || 500), result); return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/openai/oauth/reset-credits/consume') {
      const body = await readJsonBody(req);
      const result = await consumeOpenaiResetCredit(body && typeof body === 'object' ? body : {});
      sendJson(res, result.ok ? 200 : (result.status || 500), result); return true;
    }
    if (req.method === 'GET' && (url.pathname === '/api/health' || url.pathname === '/api/status')) { sendJson(res, 200, await runtimeStatus(url.searchParams.get('agentId'))); return true; }
    if (req.method === 'GET' && url.pathname === '/api/metrics/provider-pools') { sendJson(res, 200, await providerPoolMetrics()); return true; }
    if (req.method === 'GET' && url.pathname === '/api/metrics') { sendJson(res, 200, await runtimeMetrics()); return true; }
    if (req.method === 'GET' && url.pathname === '/api/chat/runs/active') { sendJson(res, 200, { ok: true, ...(await currentActiveChatRunSummaries({ agentId: url.searchParams.get('agentId'), sessionId: url.searchParams.get('sessionId') })) }); return true; }
    if (req.method === 'GET' && url.pathname === '/api/workspace/files') {
      const params = url.searchParams;
      if (['limit', 'cursor'].some(key => params.getAll(key).length > 1)) {
        sendJson(res, 400, { ok: false, error: 'workspace_files_pagination_invalid', complete: false, nextCursor: null }); return true;
      }
      const agentRuntime = await selectedAgentRuntime(params.get('agentId'));
      const result = await listWorkspaceFiles({ scope: params.get('scope') || 'workspaces', agentRuntime, limit: params.get('limit') ?? 1000, cursor: params.get('cursor') });
      sendJson(res, result.ok ? 200 : (result.status || 500), result); return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/workspace/file') { const agentRuntime = await selectedAgentRuntime(url.searchParams.get('agentId')); const result = await readWorkspaceFile(url.searchParams.get('path'), url.searchParams.get('scope') || 'workspaces', agentRuntime); sendJson(res, result.ok ? 200 : (result.status || 500), result); return true; }
    if (req.method === 'POST' && url.pathname === '/api/workspace/file') { const body = validateBoundaryBody('workspace-write', await readJsonBody(req)); const result = await writeWorkspaceFile(body, await selectedAgentRuntime(body.agentId)); sendJson(res, result.ok ? 200 : (result.status || 500), result); return true; }
    if (req.method === 'GET' && url.pathname === '/api/traces') {
      const params = url.searchParams;
      const agent = await resolveAgentRuntime(params.get('agentId'));
      const limit = Math.min(100, Number(params.get('limit') ?? 100));
      try {
        const page = await listTraces(params.get('sessionId') || 'default', agent.agentId, params.get('cursor'), limit);
        sendJson(res, 200, { ok: true, ...page });
      } catch (error) {
        if (error.message !== 'invalid_diagnostics_query') throw error;
        sendJson(res, 400, { ok: false, error: error.message });
      }
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/traces/') && url.pathname.endsWith('/provider-requests')) {
      let runId;
      try { runId = decodeURIComponent(url.pathname.slice('/api/traces/'.length, -'/provider-requests'.length)); } catch {}
      if (!validTraceRunId(runId)) { sendJson(res, 400, { ok: false, error: 'trace_run_id_invalid' }); return true; }
      const params = url.searchParams;
      const requestId = params.get('requestId');
      if (params.getAll('requestId').length > 1 || (requestId !== null && !validTraceRunId(requestId))) {
        sendJson(res, 400, { ok: false, error: 'provider_request_id_invalid' }); return true;
      }
      const { agentId } = await resolveAgentContext(params.get('agentId'));
      const sessionId = params.get('sessionId') || 'default';
      const result = await readProviderRequestHistory({ agentId, sessionId, runId, requestId });
      res.setHeader('cache-control', 'no-store');
      sendJson(res, result?.ok ? 200 : 404, result ?? { ok: false, error: 'trace_not_found' });
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/traces/')) {
      let runId;
      try { runId = decodeURIComponent(url.pathname.slice('/api/traces/'.length).replace(/\/authority$/, '')); } catch {}
      if (!validTraceRunId(runId)) { sendJson(res, 400, { ok: false, error: 'trace_run_id_invalid' }); return true; }
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/traces/')) {
      const authority = url.pathname.endsWith('/authority');
      const runId = decodeURIComponent(url.pathname.slice('/api/traces/'.length).replace(/\/authority$/, ''));
      const runtime = await runtimeConfig();
      const sessionId = url.searchParams.get('sessionId') || 'default';
      const legacyLookup = !url.searchParams.has('sessionId');
      const agent = await resolveAgentRuntime(url.searchParams.get('agentId'));
      const rootDir = await traceRootForRun({ rootDir: agent.agentWorkspaceRoot, sessionId, runId, runtime, agentId: agent.agentId, legacyLookup });
      try {
        const trace = await summarizeTrace({ conversationStore, agentDataRoot: agent.agentDataRoot, agentId: agent.agentId, rootDir, runId,
          requestedSessionId: legacyLookup ? undefined : sessionId, workItemsCursor: authority ? undefined : url.searchParams.get('workItemsCursor'),
          includeToolOutput: !authority && url.searchParams.get('output') === 'true' });
        sendJson(res, 200, authority ? { ok: true, runId, authority: authorityExplanationFromTraceSummary(trace) } : { ok: true, trace });
      } catch (error) {
        if (error.message !== 'invalid_work_items_cursor') throw error;
        sendJson(res, 400, { ok: false, error: error.message });
      }
      return true;
    }
    return false;
  };
}
