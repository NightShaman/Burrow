import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';

/** Validate the restart-only managed reporting listener configuration. */
export function validateReportingListener(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('reporting listener must be an object');
  const enabled = input.enabled ?? false;
  if (typeof enabled !== 'boolean') throw new Error('reporting listener enabled must be boolean');
  const listenAddress = input.listenAddress ?? '127.0.0.1';
  const port = input.port ?? 5432;
  const allowedNetworks = input.allowedNetworks ?? [];
  const certFile = input.certFile ?? null;
  const keyFile = input.keyFile ?? null;
  if (typeof listenAddress !== 'string' || listenAddress.includes('%') || !isIP(listenAddress))
    throw new Error('listenAddress must be a single IP address');
  if (port !== 5432) throw new Error('reporting listener port must be 5432; map external ports to 5432');
  if (
    !Array.isArray(allowedNetworks) ||
    allowedNetworks.some((value) => {
      if (typeof value !== 'string') return true;
      const match = /^(.*?)\/(\d+)$/.exec(value);
      if (!match || match[1].includes('%')) return true;
      const family = isIP(match[1]);
      return !family || Number(match[2]) > (family === 4 ? 32 : 128);
    })
  )
    throw new Error('allowedNetworks must contain explicit IPv4 or IPv6 CIDRs');
  for (const [name, value] of Object.entries({ certFile, keyFile })) {
    if (value !== null && (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/.test(value)))
      throw new Error(`${name} must be an absolute file path`);
  }
  if (enabled && !allowedNetworks.length) throw new Error('enabled reporting listener requires explicit CIDRs');
  if (enabled && (certFile === null) !== (keyFile === null))
    throw new Error('Provide both TLS paths or leave both blank');
  return Object.freeze({
    enabled,
    listenAddress,
    port,
    allowedNetworks: Object.freeze([...new Set(allowedNetworks)]),
    certFile,
    keyFile,
  });
}

export function readReportingListener(runtimeRoot) {
  let content;
  try {
    content = readFileSync(path.join(runtimeRoot, 'reporting-listener.json'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return validateReportingListener();
    throw error;
  }
  return validateReportingListener(JSON.parse(content));
}
