import { MAX_MCP_APP_HTML_BYTES } from './mcp-app-protocol.mjs';

const MAX_ORIGIN_LENGTH = 270;
const MAX_CSP_GROUP_LENGTH = 512;
const CSP_GROUPS = ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'];
const ORIGIN = /^(?:https?|wss):\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?\/?$/i;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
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

function boundCsp(csp, parent) {
  const approved = {};
  for (const group of CSP_GROUPS) {
    if (!Array.isArray(csp?.[group])) continue;
    const sources = new Set();
    let length = 0;
    for (const value of csp[group].slice(0, 32)) {
      const url = parseOrigin(value, { connect: group === 'connectDomains' });
      if (!url || url.hostname.replace(/\.$/, '') === parent.hostname.replace(/\.$/, '') || sources.has(url.origin)) continue;
      // Count the JSON string's quotes and separator as well as the source.
      if (length + url.origin.length + 3 > MAX_CSP_GROUP_LENGTH) continue;
      length += url.origin.length + 3;
      sources.add(url.origin);
    }
    if (sources.size) approved[group] = [...sources];
  }
  return approved;
}

function compileCsp(csp) {
  const sources = (group, ...prefix) => [...prefix, ...(csp[group] ?? [])].join(' ') || "'none'";
  return [
    "default-src 'none'",
    `script-src ${sources('resourceDomains', "'unsafe-inline'")}`,
    `style-src ${sources('resourceDomains', "'unsafe-inline'")}`,
    `img-src ${sources('resourceDomains', 'data:')}`,
    `font-src ${sources('resourceDomains')}`,
    `media-src ${sources('resourceDomains', 'data:')}`,
    `connect-src ${sources('connectDomains')}`,
    `frame-src ${sources('frameDomains')}`,
    // SEP permits further restriction. WebKit treats 'self' permissively in
    // this opaque nested topology; deny base overrides unless explicitly approved.
    `base-uri ${csp.baseUriDomains?.join(' ') || "'none'"}`,
    "object-src 'none'",
    "form-action 'none'",
    "worker-src 'none'",
    'sandbox allow-scripts',
  ].join('; ');
}


export function mcpAppDocumentPolicy({ parentOrigin, csp } = {}) {
  // Checked Core authority may be any normal HTTP LAN/IP/localhost or HTTPS
  // origin. Only optional external CSP sources use the stricter parseOrigin.
  let parent;
  try {
    parent = new URL(parentOrigin);
    if (!['http:', 'https:'].includes(parent.protocol) || parent.origin !== parentOrigin || parent.username || parent.password) throw new Error();
  } catch { throw new Error('mcp_app_resource_invalid'); }
  const approved = boundCsp(csp, parent);
  return { csp: approved, policy: compileCsp(approved) };
}

function namespace(req) {
  // Claim the path before URL normalization/auth/static decoding. The query
  // cannot hide an encoded namespace by containing malformed percent escapes.
  // Decode ASCII escape bytes only for ownership (never for serving). Each
  // substitution shortens the input, so repeated encoding terminates naturally.
  let candidate = (req.url || '/').split(/[?#]/, 1)[0];
  let previous;
  do {
    previous = candidate;
    candidate = candidate.replace(/%([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
    if (candidate.includes('/mcp-app-document') || candidate.includes('/mcp-app-sandbox')) return true;
  } while (candidate !== previous);
  return false;
}

export function mcpAppDocumentFailure(req, res, status = 404) {
  res.writeHead(status, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; sandbox" });
  res.end(req.method === 'HEAD' ? undefined : 'App document unavailable\n');
  return true;
}

/** Same listener, checked authority, before Core authentication/CORS/SPA. */
export function createMcpAppDocuments({ service } = {}) {
  async function handleRequest(req, res, { url, internal } = {}) {
    if (!namespace(req)) return false;
    const match = /^\/_burrow\/mcp-app-document\/([A-Za-z0-9_-]{43})$/.exec(req.url || '');
    if (internal || !match || !['GET', 'HEAD'].includes(req.method)) return mcpAppDocumentFailure(req, res);
    try {
      const snapshot = await service.document(match[1], { parentOrigin: url.origin });
      if (!snapshot || Buffer.byteLength(snapshot.html) > MAX_MCP_APP_HTML_BYTES) return mcpAppDocumentFailure(req, res);
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': snapshot.policy });
      res.end(req.method === 'HEAD' ? undefined : snapshot.html);
      return true;
    } catch { return mcpAppDocumentFailure(req, res); }
  }
  return { handleRequest };
}
