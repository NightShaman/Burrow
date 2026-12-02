import { runMcpAppSandboxRelay } from './mcpAppSandboxRelay';

/** A document-only snapshot handle, never an arbitrary/provider-selected URL. */
export function mcpAppDocumentUrl(value: string, hostUrl = window.location.href): URL {
  const host = new URL(hostUrl);
  if (
    !/^\/_burrow\/mcp-app-document\/[A-Za-z0-9_-]{43}$/.test(value) ||
    !['http:', 'https:'].includes(host.protocol) ||
    host.username ||
    host.password
  )
    throw new Error('The App document address is not supported.');
  return new URL(value, host.origin);
}

/** Only trusted proxy code and routing configuration enter this document. */
export function createMcpAppSandbox(value: string) {
  const documentUrl = mcpAppDocumentUrl(value);
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const bootstrapId = Array.from(nonce, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const config = JSON.stringify({
    parentOrigin: window.location.origin,
    documentUrl: documentUrl.href,
    bootstrapId,
  }).replaceAll('<', '\\u003c');
  // The proxy is intrinsically opaque because it is a data: document, even
  // with both sandbox grants required by SEP-1865. Its only frame destination
  // is the internal raw-HTML document path, never Core UI/API or another host.
  const frameSource = documentUrl.origin + documentUrl.pathname;
  const csp = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${frameSource}; base-uri 'none'; form-action 'none'; object-src 'none'; worker-src 'none'`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><title>MCP App sandbox</title><style>html,body,iframe{border:0;margin:0;width:100%;height:100%;display:block}body{overflow:hidden}</style></head><body><script>(${runMcpAppSandboxRelay.toString()})(${config});</script></body></html>`;
  return { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}`, bootstrapId };
}
