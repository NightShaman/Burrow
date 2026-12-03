import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createMcpAppSandboxHandler, mcpAppDocumentFailure } from './mcp-app-sandbox.mjs';
import { safeOperationalError } from './runtime-server-log.mjs';

const KEY = 'mcp_apps_settings';
const DEFAULT_SETTINGS = Object.freeze({ enabled: false, sandboxPort: null, sandboxPublicOrigin: null });
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const validPort = value => Number.isInteger(value) && value >= 1 && value <= 65535;

export function parseMcpAppSettings(value, parentOrigin) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return null;
  const { enabled, sandboxPort, sandboxPublicOrigin } = value;
  if (typeof enabled !== 'boolean' || (sandboxPort !== null && !validPort(sandboxPort))) return null;
  let origin = null;
  if (sandboxPublicOrigin !== null) {
    if (typeof sandboxPublicOrigin !== 'string' || sandboxPublicOrigin.length > 270
      || !/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/i.test(sandboxPublicOrigin)) return null;
    try {
      const url = new URL(sandboxPublicOrigin);
      if (url.port === '0' || url.origin === parentOrigin || (!url.hostname.startsWith('[')
        && !url.hostname.replace(/\.$/, '').split('.').every(label => DNS_LABEL.test(label)))) return null;
      origin = url.origin;
    } catch { return null; }
  }
  return { enabled, sandboxPort, sandboxPublicOrigin: origin };
}

export function createMcpAppListener({ service, metadata, host, corePort, tls, authorityConfig = { trustedProxies: [] } }) {
  let settings = DEFAULT_SETTINGS;
  let status = 'disabled';
  let error = null;
  let active = null;
  let generation = null;
  let queue = Promise.resolve();
  let stopped = false;
  let closing;
  const currentGeneration = () => !stopped && settings.enabled && active && status === 'listening' ? generation : null;
  const serve = createMcpAppSandboxHandler({ service, authorityConfig, currentGeneration });

  function serialize(operation) {
    const pending = queue.then(operation);
    queue = pending.catch(() => {});
    return pending;
  }

  async function unbind() {
    if (!active) return;
    const server = active;
    active = null;
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }

  function snapshot(parentOrigin) {
    const sandboxPort = settings.sandboxPort ?? corePort + 1;
    const effective = { status: stopped ? 'disabled' : status, sandboxPort: settings.enabled && validPort(sandboxPort) ? sandboxPort : null,
      sandboxOrigin: null, error: stopped ? null : error };
    if (currentGeneration() && parentOrigin) {
      const direct = new URL(parentOrigin);
      const origin = settings.sandboxPublicOrigin ?? new URL(`${tls ? 'https' : 'http'}://${direct.hostname}:${sandboxPort}`).origin;
      if (origin === parentOrigin) {
        effective.status = 'error';
        effective.error = 'The MCP Apps sandbox origin must differ from the Core origin.';
      } else if (direct.protocol === 'https:' && !origin.startsWith('https://')) {
        effective.status = 'error';
        effective.error = 'Core uses HTTPS. Set an HTTPS public origin for the MCP Apps sandbox.';
      } else {
        effective.sandboxOrigin = origin;
      }
    }
    return { ok: true, settings, effective };
  }

  async function apply(next) {
    const previousPort = settings.sandboxPort ?? corePort + 1;
    const previousOrigin = settings.sandboxPublicOrigin;
    const port = next.sandboxPort ?? corePort + 1;
    settings = next;
    error = null;
    if (!stopped && next.enabled && status === 'listening' && previousPort === port) {
      if (previousOrigin !== next.sandboxPublicOrigin) generation = randomUUID();
      return;
    }
    status = next.enabled && !stopped ? 'starting' : 'disabled';
    await unbind();
    if (stopped || !next.enabled) return;
    if (!validPort(port) || port === corePort) {
      status = 'error';
      error = !validPort(port) ? 'Set an MCP Apps sandbox port between 1 and 65535.' : 'The MCP Apps sandbox port conflicts with the Core port.';
      return;
    }
    let server;
    try {
      const handler = (req, res) => {
        if (active !== server) return mcpAppDocumentFailure(req, res);
        void serve(req, res).catch(() => res.destroy());
      };
      server = tls ? createHttpsServer(tls, handler) : createHttpServer(handler);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      server.on('error', failure => {
        if (active !== server) return;
        status = 'error';
        const { errorCode } = safeOperationalError(failure, 'listener_failed');
        error = `The MCP Apps sandbox listener failed (${errorCode}).`;
        void serialize(() => active === server && unbind());
      });
      active = server;
      generation = randomUUID();
      status = 'listening';
    } catch (failure) {
      server?.close();
      status = 'error';
      const { errorCode } = safeOperationalError(failure, 'listener_failed');
      error = errorCode === 'EADDRINUSE'
        ? `MCP Apps sandbox port ${port} is already in use.`
        : errorCode === 'EACCES'
          ? `Permission denied binding MCP Apps sandbox port ${port}.`
          : `Could not bind MCP Apps sandbox port ${port} (${errorCode}).`;
    }
  }

  return {
    start: () => serialize(async () => {
      if (stopped) return;
      try {
        const saved = await metadata.get(KEY);
        const next = saved == null ? DEFAULT_SETTINGS : parseMcpAppSettings(saved);
        if (!next) throw new Error('invalid settings');
        await apply(next);
      } catch {
        status = 'error';
        error = 'Could not load MCP Apps settings.';
      }
    }),
    snapshot,
    binding(parentOrigin) {
      const { sandboxOrigin } = snapshot(parentOrigin).effective;
      return sandboxOrigin ? { sandboxOrigin, listenerGeneration: currentGeneration() } : null;
    },
    update: (next, parentOrigin) => serialize(async () => {
      if (stopped) return null;
      await metadata.set(KEY, next);
      await apply(next);
      return snapshot(parentOrigin);
    }),
    close() {
      stopped = true;
      closing ??= serialize(async () => {
        await unbind();
        status = 'disabled';
        error = null;
      });
      return closing;
    },
  };
}
