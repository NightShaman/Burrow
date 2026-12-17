import { hasActiveAgentOwner } from '../../src/mod-agent-runtime.mjs';

export function createAgentRoutes({ executionProviders, readJsonBody, sendJson, validateBoundaryBody, agentsStore, createAgent, updateAgent, deleteAgent, agentProfileDocuments, selectedAgentRuntime, agentStatusForSession, agentOverview, listDeletionCleanup = async () => [] } = {}) {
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
      const agents = await agentsStore().list({ includeDisabled: url.searchParams.get('includeDisabled') !== 'false' });
      sendJson(res, 200, { ok: true, agents: url.searchParams.get('includeUnavailable') === 'true' ? agents : agents.filter(hasActiveAgentOwner) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/execution/hosts') {
      const { hosts, errors } = await executionProviders.discoverHosts();
      const owners = new Map([...hosts, ...errors].map(({ providerId }) => [providerId, executionProviders.get(providerId)]));
      const rows = await Promise.all(hosts.map(async ({ providerId, id: targetId, name }) => {
        const provider = executionProviders.get(providerId);
        let connected = false;
        try { connected = Boolean(await executionProviders.describeHost(providerId, targetId)); }
        catch { /* An approved offline target remains selectable. */ }
        if (!provider || executionProviders.get(providerId) !== provider) return null;
        return { providerId, targetId, name, connected, executionHostId: `${providerId}:${targetId}` };
      }));
      const current = row => row && owners.get(row.providerId) && owners.get(row.providerId) === executionProviders.get(row.providerId);
      sendJson(res, 200, { ok: true, hosts: rows.filter(current), errors: errors.filter(current) });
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
