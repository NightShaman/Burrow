import { canAdministerCore, coreApiCaller } from '../../src/core-api-dispatch.mjs';
export async function memoryEraRoute({ req, res, url, internal, service, readJsonBody, sendJson }) {
  const archive = url.pathname === '/api/memory/eras/archive';
  if (!archive && url.pathname !== '/api/memory/eras') return false;
  res.setHeader('Cache-Control', 'private, no-store');
  const reply = (status, body) => {
    sendJson(res, status, { ok: status === 200, ...body });
    return true;
  };
  if (internal || coreApiCaller(req) || !canAdministerCore(req, internal))
    return reply(403, { error: 'boss_authorization_required' });
  try {
    if (req.method === 'GET')
      return reply(
        200,
        archive
          ? await service.inspect(Object.fromEntries(url.searchParams))
          : await service.catalog(url.searchParams.get('agentId')),
      );
    if (!archive && req.method === 'POST') return reply(200, await service.change(await readJsonBody(req)));
    return reply(405, { error: 'method_not_allowed' });
  } catch (e) {
    if (['40001', '40P01', '55P03'].includes(e.code)) return reply(409, { error: 'memory_era_busy' });
    const status = {
      memory_era_legacy_constraint: 409,
      memory_era_invalid: 400,
      memory_era_not_found: 404,
      memory_era_changed: 409,
      memory_era_busy: 409,
    }[e.message];
    return reply(status || 500, { error: status ? e.message : 'memory_era_unavailable' });
  }
}
