import { readHistory, restoreHistory } from '../../src/agent-change-history.mjs';

export async function agentHistoryRoute({ req, res, url, internal, pool, sendJson, readJsonBody }) {
  const all = /^\/api\/agent-change-history(?:\/([0-9]+)(\/restore)?)?$/.exec(url.pathname);
  const match = /^\/api\/agents\/([^/]+)\/change-history(?:\/runs\/([^/]+)|\/([0-9]+)(\/restore)?)?$/.exec(
    url.pathname,
  );
  if (!match && !all) return false;
  const id = all ? all[1] : match[3];
  const restore = all ? all[2] : match[4];
  const respond = (status, result) => {
    sendJson(res, status, { ok: status === 200, ...result });
    return true;
  };
  const auth = req.burrowVerifiedAuth;
  if (internal || req.burrowApiToken || !auth || (auth.enabled && !auth.authenticated))
    return respond(403, { error: 'boss_authorization_required' });
  if (req.method !== (restore ? 'POST' : 'GET')) return respond(405, { error: 'method_not_allowed' });
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const agentId = all ? null : decodeURIComponent(match[1]);
    if (!all && !(await pool.query('SELECT id FROM agents WHERE id=$1', [agentId])).rowCount)
      return respond(404, { error: 'agent_not_found' });
    if (restore) return respond(200, await restoreHistory(pool, agentId, id, await readJsonBody(req)));
    return respond(
      200,
      await readHistory(pool, agentId, {
        id,
        runId: match?.[2] && decodeURIComponent(match[2]),
        sessionId: url.searchParams.get('sessionId'),
        before: url.searchParams.get('before'),
        limit: url.searchParams.get('limit') ?? undefined,
      }),
    );
  } catch (error) {
    if (error.historyError) return respond(error.statusCode, { error: error.historyError });
    if (['23503', '23505', '40001', '40P01'].includes(error.code))
      return respond(409, { error: 'revision_dependency_conflict' });
    if (error instanceof URIError || error instanceof SyntaxError)
      return respond(400, { error: 'invalid_history_request' });
    throw error;
  }
}
