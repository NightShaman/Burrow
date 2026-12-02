import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MAX_MCP_APP_HTML_BYTES, MAX_MCP_APP_RESULT_BYTES } from './mcp-app-protocol.mjs';
import { runMcpAppSandboxRelay } from './mcp-app-sandbox-relay.js';

const RELAY_PATH = '/_burrow/mcp-app-sandbox';
const TICKET_PREFIX = `${RELAY_PATH}?ticket=`;
const TICKET_TTL_MS = 120_000;
const MAX_TICKET_LENGTH = 4096;
const MAX_ORIGIN_LENGTH = 270;
const MAX_CSP_GROUP_LENGTH = 512;
const CSP_GROUPS = ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'];
const ORIGIN = /^(?:https?|wss):\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?\/?$/i;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const APP_ID = /^[A-Za-z0-9_:-]+$/;
const DENIED_FEATURES = [
  'accelerometer', 'autoplay', 'bluetooth', 'camera', 'clipboard-read', 'clipboard-write', 'display-capture',
  'encrypted-media', 'fullscreen', 'geolocation', 'gyroscope', 'hid', 'magnetometer', 'microphone', 'midi',
  'payment', 'publickey-credentials-create', 'publickey-credentials-get', 'screen-wake-lock', 'serial',
  'storage-access', 'usb', 'xr-spatial-tracking',
];
const HEADERS = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': DENIED_FEATURES.map(feature => `${feature}=()`).join(', '),
  'origin-agent-cluster': '?1',
};
const INNER_ALLOW = DENIED_FEATURES.map(feature => `${feature} 'none'`).join('; ');

function loopback(url) {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.[0-9]{1,3}){3}$/.test(url.hostname);
}

function parseOrigin(value, { connect = false } = {}) {
  // Check the *input* shape first. URL alone normalizes controls, empty
  // credentials, dot segments, arbitrary percent escapes, and backslashes.
  if (typeof value !== 'string' || value.length > MAX_ORIGIN_LENGTH || /[^\x21-\x7e]/u.test(value) || !ORIGIN.test(value)) return null;
  try {
    const url = new URL(value);
    if ((!url.hostname.startsWith('[') && !url.hostname.split('.').every(label => DNS_LABEL.test(label)))
      || url.port === '0' || (url.protocol === 'wss:' && !connect)
      || (url.protocol === 'http:' && !loopback(url))) return null;
    return url;
  } catch { return null; }
}

function parentFor(value, sandbox) {
  const parent = parseOrigin(value);
  if (!parent || parent.host === sandbox.host || (parent.protocol === 'https:' && sandbox.protocol !== 'https:')) return null;
  // A different port does not separate cookie namespaces. Outside local
  // tests require a separate hostname, not merely a distinct TCP port.
  if (parent.hostname === sandbox.hostname && !(loopback(parent) && loopback(sandbox))) return null;
  return parent;
}

function boundCsp(csp, parent, sandbox) {
  const approved = {};
  for (const group of CSP_GROUPS) {
    if (!Array.isArray(csp?.[group])) continue;
    const sources = new Set();
    let length = 0;
    for (const value of csp[group].slice(0, 32)) {
      const url = parseOrigin(value, { connect: group === 'connectDomains' });
      if (!url || url.hostname === parent.hostname || url.hostname === sandbox.hostname || sources.has(url.origin)) continue;
      // Count the JSON string's quotes and separator as well as the source.
      if (length + url.origin.length + 3 > MAX_CSP_GROUP_LENGTH) continue;
      length += url.origin.length + 3;
      sources.add(url.origin);
    }
    if (sources.size) approved[group] = [...sources];
  }
  return approved;
}

function compileCsp(parentOrigin, csp) {
  const sources = (group, ...prefix) => [...prefix, ...(csp[group] ?? [])].join(' ') || "'none'";
  return [
    "default-src 'none'",
    `frame-ancestors ${parentOrigin}`,
    // srcdoc inherits this response policy. Inline scripts and styles must
    // work for the App, but the relay document contains only trusted markup.
    `script-src ${sources('resourceDomains', "'unsafe-inline'")}`,
    `style-src ${sources('resourceDomains', "'unsafe-inline'")}`,
    `img-src ${sources('resourceDomains', 'data:')}`,
    `font-src ${sources('resourceDomains')}`,
    `media-src ${sources('resourceDomains', 'data:')}`,
    `connect-src ${sources('connectDomains')}`,
    `frame-src ${sources('frameDomains')}`,
    `base-uri ${csp.baseUriDomains?.join(' ') || "'self'"}`,
    "object-src 'none'",
    "form-action 'none'",
    "worker-src 'none'",
    'sandbox allow-scripts allow-same-origin',
  ].join('; ');
}

function relayHtml(parentOrigin) {
  const args = JSON.stringify([parentOrigin, MAX_MCP_APP_HTML_BYTES, MAX_MCP_APP_RESULT_BYTES, INNER_ALLOW]).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>MCP App sandbox</title>
<style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>
</head><body><script>(${runMcpAppSandboxRelay})(...${args});</script></body></html>`;
}

function hostClaim(req, sandbox) {
  // Match the HTTP Host actually received, never X-Forwarded-Host, Origin,
  // Referer, or the request target. Ambiguous Host lists cannot serve a relay.
  const hosts = req.headersDistinct?.host ?? [req.headers?.host];
  const entries = hosts.flatMap(value => typeof value === 'string' ? value.split(',').map(host => host.trim()) : []);
  const owns = entries.some(host => {
    if (!host || host.length > MAX_ORIGIN_LENGTH || /[^\x21-\x7e]|[\/@?#\\]/u.test(host)) return false;
    try {
      // Also reserve DNS-equivalent spellings that may be normalized by Core
      // or a proxy, but do not allow them to serve the relay.
      const url = new URL(`${sandbox.protocol}//${host}`);
      return url.hostname.replace(/\.$/, '') === sandbox.hostname && (!loopback(sandbox) || url.port === sandbox.port);
    } catch { return false; }
  });
  if (!owns) return 'core';
  const exact = hosts.length === 1 && entries.length === 1 && parseOrigin(`${sandbox.protocol}//${entries[0]}`)?.host === sandbox.host;
  return exact ? 'relay' : 'reject';
}

function notFound(req, res) {
  res.writeHead(404, {
    ...HEADERS,
    'content-type': 'text/plain; charset=utf-8',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox",
  });
  res.end(req.method === 'HEAD' ? undefined : 'Not found\n');
  return true;
}

/** Install before Core authority, CORS or authentication, on the same listener. */
export function createMcpAppSandbox({ sandboxOrigin = process.env.BURROW_MCP_APPS_SANDBOX_ORIGIN, signingKey } = {}) {
  const sandbox = parseOrigin(sandboxOrigin);
  const failIssue = () => { throw new Error('mcp_app_sandbox_unconfigured'); };
  if (!sandbox) return { configured: false, issue: failIssue, handleRequest: async () => false };
  if (signingKey !== undefined && (!Buffer.isBuffer(signingKey) || signingKey.length !== 32)) throw new TypeError('invalid_mcp_app_sandbox_signing_key');
  // Separate this MAC from the settings key's other uses and bind it to the
  // sandbox audience even when deployments share a configured root key.
  const key = createHmac('sha256', signingKey ?? randomBytes(32)).update('burrow:mcp-app-sandbox:v1').digest();
  const sign = payload => createHmac('sha256', key).update(`${sandbox.origin}\0${payload}`).digest();
  const validId = value => typeof value === 'string' && value.length <= 128 && /^[\x21-\x7e]+$/u.test(value) && APP_ID.test(value);

  function issue({ appId, parentOrigin, csp } = {}) {
    const parent = parentFor(parentOrigin, sandbox);
    if (!parent || !validId(appId)) return failIssue();
    // Approval stays inside issuance; Core receives exactly the signed policy.
    const approvedCsp = boundCsp(csp, parent, sandbox);
    const payload = Buffer.from(JSON.stringify({
      v: 1, appId, parentOrigin: parent.origin, expiresAt: Date.now() + TICKET_TTL_MS,
      csp: approvedCsp,
    })).toString('base64url');
    const ticket = `${payload}.${sign(payload).toString('base64url')}`;
    if (ticket.length > MAX_TICKET_LENGTH) return failIssue();
    return { sandboxUrl: `${sandbox.origin}${TICKET_PREFIX}${ticket}`, csp: approvedCsp };
  }

  function verify(ticket) {
    if (ticket.length > MAX_TICKET_LENGTH || /[^A-Za-z0-9_.-]/.test(ticket)) return null;
    const pieces = ticket.split('.');
    if (pieces.length !== 2 || !pieces[0] || pieces[1].length !== 43) return null;
    const [payload, mac] = pieces;
    const supplied = Buffer.from(mac, 'base64url');
    if (supplied.toString('base64url') !== mac || !timingSafeEqual(supplied, sign(payload))) return null;
    try {
      const bytes = Buffer.from(payload, 'base64url');
      if (bytes.toString('base64url') !== payload) return null;
      const claims = JSON.parse(bytes.toString('utf8'));
      const parent = parentFor(claims.parentOrigin, sandbox);
      const now = Date.now();
      if (claims.v !== 1 || !validId(claims.appId) || !parent || claims.parentOrigin !== parent.origin
        || !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= now || claims.expiresAt > now + TICKET_TTL_MS) return null;
      return { parentOrigin: parent.origin, csp: boundCsp(claims.csp, parent, sandbox) };
    } catch { return null; }
  }

  async function handleRequest(req, res) {
    const claim = hostClaim(req, sandbox);
    if (claim === 'core') return false;
    if (claim !== 'relay' || !['GET', 'HEAD'].includes(req.method) || !req.url?.startsWith(TICKET_PREFIX)) return notFound(req, res);
    const claims = verify(req.url.slice(TICKET_PREFIX.length));
    if (!claims) return notFound(req, res);
    res.writeHead(200, {
      ...HEADERS,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': compileCsp(claims.parentOrigin, claims.csp),
    });
    res.end(req.method === 'HEAD' ? undefined : relayHtml(claims.parentOrigin));
    return true;
  }

  return { configured: true, issue, handleRequest };
}
