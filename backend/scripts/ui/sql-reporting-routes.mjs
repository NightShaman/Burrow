import { canAdministerCore } from '../../src/core-api-dispatch.mjs';
import { randomUUID } from 'node:crypto';
import { open, rename, unlink, stat, readFile } from 'node:fs/promises';
import { createSecureContext } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import path from 'node:path';
import { readReportingListener, validateReportingListener } from '../../src/reporting-listener.mjs';
import { administerReportingAccess } from '../../src/reporting-access.mjs';
import { REPORTING_VIEWS } from '../../src/postgres-reporting-views.mjs';

async function saveListener(root, input) {
  if (typeof input?.enabled !== 'boolean') throw new Error('enabled is required');
  const listener = validateReportingListener(input);
  if (listener.enabled && !listener.certFile && (input.certFile !== null || input.keyFile !== null))
    throw new Error('Set certFile and keyFile to null to explicitly disable TLS');
  if (listener.enabled && listener.certFile) {
    try {
      const { certFile, keyFile } = listener;
      const [crt, pem] = await Promise.all([stat(certFile), stat(keyFile)]);
      if (
        !crt.isFile() ||
        !pem.isFile() ||
        ![0, process.getuid()].includes(pem.uid) ||
        pem.mode & (pem.uid === 0 ? 0o037 : 0o077)
      )
        throw new Error();
      const cert = await readFile(certFile);
      const leaf = new X509Certificate(cert);
      if (Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) throw new Error();
      createSecureContext({ cert, key: await readFile(keyFile) });
    } catch {
      throw new Error(
        'Check server TLS certificate, matching unencrypted private key, validity and file permissions',
      );
    }
  }
  const file = path.join(root, 'reporting-listener.json');
  const tmp = `${file}.${randomUUID()}`;
  const fd = await open(tmp, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(JSON.stringify(listener));
      await fd.sync();
    } finally {
      await fd.close();
    }
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return listener;
}

export function createSqlReportingRoutes({ pool, runtimeRoot, readJsonBody, sendJson, env = process.env }) {
  const managed = (env.BURROW_POSTGRES_LIFECYCLE || env.BURROW_POSTGRES_MODE) === 'managed';
  const active = managed ? readReportingListener(runtimeRoot) : null;
  const pending = (next) =>
    Boolean(active?.enabled || next?.enabled) && JSON.stringify(active) !== JSON.stringify(next);
  async function account(command) {
    const client = await pool.connect();
    try {
      return await administerReportingAccess(client, command);
    } finally {
      client.release();
    }
  }
  return async function route({ req, res, url, internal }) {
    const settings = url.pathname === '/api/settings/sql-reporting';
    if (!settings && url.pathname !== '/api/settings/sql-reporting/accounts') return false;
    res.setHeader('cache-control', 'no-store');
    const reply = (status, result) => {
      sendJson(res, status, { ok: status === 200, ...result });
      return true;
    };
    if (!canAdministerCore(req, internal))
      return reply(403, { error: 'boss_authorization_required' });
    try {
      if (settings && req.method === 'GET') {
        // Match the migration's current_schema() selection on external pools.
        const schema = managed ? 'public' : (await pool.query('SELECT current_schema() AS name')).rows[0].name;
        if (!schema) return reply(500, { error: 'Application schema unavailable' });
        const listener = managed ? readReportingListener(runtimeRoot) : null;
        const { roles } = managed ? await account({ action: 'list' }) : { roles: [] };
        return reply(200, {
          mode: managed ? 'managed' : 'external',
          listener,
          restartRequired: pending(listener),
          roles,
          viewSchema: schema === 'public' ? 'reporting' : schema,
          views: schema === 'public' ? REPORTING_VIEWS : REPORTING_VIEWS.map((name) => `reporting_${name}`),
        });
      }
      if (!managed) return reply(403, { error: 'External PostgreSQL is managed by your database administrator' });
      if (req.method !== (settings ? 'PUT' : 'POST')) return reply(405, { error: 'method_not_allowed' });
      const body = await readJsonBody(req);
      if (settings) return reply(200, { restartRequired: pending(await saveListener(runtimeRoot, body)) });
      if (!['create', 'rotate', 'revoke'].includes(body?.action) || typeof body.name !== 'string')
        return reply(400, { error: 'Invalid account action or name' });
      return reply(200, await account({ action: body.action, name: body.name }));
    } catch (error) {
      if (error.code || error.query || error instanceof SyntaxError)
        return reply(500, { error: 'SQL reporting settings unavailable' });
      return reply(400, { error: error.message });
    }
  };
}
