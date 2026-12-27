import { canAdministerCore } from '../../src/core-api-dispatch.mjs';

export async function innerSelfRoute({ req, res, url, internal, service, readJsonBody, sendJson }) {
  const reset = url.pathname === '/api/settings/inner-self/reset';
  if (!reset && url.pathname !== '/api/settings/inner-self') return false;
  res.setHeader('Cache-Control', 'private, no-store');
  const reply = (status, body) => {
    sendJson(res, status, { ok: status === 200, ...body });
    return true;
  };
  if (!canAdministerCore(req, internal))
    return reply(403, { error: 'boss_authorization_required' });
  if (!(reset ? req.method === 'POST' : ['GET', 'PUT'].includes(req.method)))
    return reply(405, { error: 'method_not_allowed' });
  try {
    if (reset) await service.reset(await readJsonBody(req));
    else if (req.method === 'PUT') await service.save(await readJsonBody(req));
    return reply(200, await service.settings());
  } catch (error) {
    if (error.message === 'inner_self_invalid')
      return reply(error.status, {
        error: error.status === 409 ? 'inner_self_changed' : 'inner_self_invalid',
      });
    return reply(500, { error: 'inner_self_unavailable' });
  }
}
