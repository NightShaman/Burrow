export function createAgentRoutes({ readJsonBody, sendJson, validateBoundaryBody, agentsStore, createAgent, updateAgent, deleteAgent, agentProfileDocuments, selectedAgentRuntime, agentStatusForSession, agentOverview, listDeletionCleanup = async () => [] } = {}) {
  const resultResponse = (res, result, success = 200) => {
    sendJson(res, result.ok ? success : (result.status || 500), result);
    return true;
  };
  return async function handleAgentRoute({ req, res, url } = {}) {
    if (req.method === 'GET' && url.pathname === '/api/agents/deletions') {
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const cursor = url.searchParams.get('cursor');
      if (!Number.isInteger(limit) || limit < 1 || limit > 500 || url.searchParams.getAll('limit').length > 1
        || url.searchParams.getAll('cursor').length > 1 || cursor === '' || cursor?.length > 256) {
        sendJson(res, 400, { ok: false, error: 'agent_deletion_query_invalid' });
        return true;
      }
      try {
        const page = await listDeletionCleanup({ limit, cursor, paged: true });
        sendJson(res, 200, { ok: true, ...(Array.isArray(page) ? { deletions: page } : page) });
      } catch (error) {
        if (error.statusCode !== 400 || error.message !== 'agent_deletion_query_invalid') throw error;
        sendJson(res, 400, { ok: false, error: error.message });
      }
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/agents') {
      sendJson(res, 200, { ok: true, agents: await agentsStore().list({ includeDisabled: url.searchParams.get('includeDisabled') !== 'false' }) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/agents') return resultResponse(res, await createAgent(validateBoundaryBody('agent-create', await readJsonBody(req))), 201);
    if (req.method === 'POST' && url.pathname === '/api/agents/overview') {
      sendJson(res, 200, await agentOverview(validateBoundaryBody('agent-overview', await readJsonBody(req))));
      return true;
    }
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/agents/') && !url.pathname.endsWith('/mcp-tools') && !url.pathname.endsWith('/model-selection')) {
      const id = decodeURIComponent(url.pathname.slice('/api/agents/'.length));
      return resultResponse(res, await updateAgent(id, validateBoundaryBody('agent-patch', await readJsonBody(req))));
    }
    if (url.pathname.startsWith('/api/agents/') && url.pathname.endsWith('/profile-documents')) {
      const agentId = decodeURIComponent(url.pathname.slice('/api/agents/'.length, -'/profile-documents'.length));
      if (req.method === 'GET') return resultResponse(res, await agentProfileDocuments(agentId));
      if (req.method === 'PUT') return resultResponse(res, await agentProfileDocuments(agentId, await readJsonBody(req)));
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/agents/') && !url.pathname.endsWith('/mcp-tools') && !url.pathname.endsWith('/model-selection')) {
      const id = decodeURIComponent(url.pathname.slice('/api/agents/'.length));
      return resultResponse(res, await deleteAgent(id));
    }
    if (req.method === 'GET' && url.pathname === '/api/agent-status') {
      const agentRuntime = await selectedAgentRuntime(url.searchParams.get('agentId'));
      sendJson(res, 200, { ok: true, ...(await agentStatusForSession(url.searchParams.get('sessionId') || 'default', agentRuntime)) });
      return true;
    }
    return false;
  };
}
