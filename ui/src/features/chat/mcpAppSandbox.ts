/** A Core-issued capability URL for the dedicated sandbox listener, never provider metadata. */
export function mcpAppSandboxUrl(value: string, hostUrl = window.location.href): URL {
  const host = new URL(hostUrl);
  let sandbox: URL;
  try {
    sandbox = new URL(value);
  } catch {
    throw new Error('The App sandbox address is not supported.');
  }
  if (
    !['http:', 'https:'].includes(host.protocol) ||
    host.username ||
    host.password ||
    !['http:', 'https:'].includes(sandbox.protocol) ||
    sandbox.username ||
    sandbox.password ||
    sandbox.origin === host.origin ||
    (host.protocol === 'https:' && sandbox.protocol !== 'https:') ||
    !/^\/_burrow\/mcp-app-sandbox\/[A-Za-z0-9_-]{43}$/.test(sandbox.pathname) ||
    value !== sandbox.origin + sandbox.pathname
  )
    throw new Error('The App sandbox address is not supported.');
  return sandbox;
}

/** Relay code and its immutable document binding belong to Core's sandbox listener. */
export function createMcpAppSandbox(value: string, bootstrapId: string) {
  const sandbox = mcpAppSandboxUrl(value);
  if (!/^[A-Za-z0-9_-]{43}$/.test(bootstrapId))
    throw new Error('The App sandbox identity is not supported.');
  return { url: sandbox.href, origin: sandbox.origin, bootstrapId };
}
