import { isIP } from 'node:net';

// Exact authority, never a suffix, wildcard, URL, credentials or header list.
export function normalizeAuthority(value, protocol = 'http:') {
  if (typeof value !== 'string' || !value || /[\s*,/@?#\\]/.test(value)) throw new Error('invalid_allowed_host_authority');
  const url = new URL(`${protocol}//${value}`);
  if (url.pathname !== '/' || url.username || url.password || !url.hostname) throw new Error('invalid_allowed_host_authority');
  return url.host;
}
const csv = value => String(value || '').split(',').map(x => x.trim()).filter(Boolean);
export function httpAuthorityConfig({ host = '127.0.0.1', port = 42817, env = process.env } = {}) {
  const explicit = csv(env.BURROW_UI_ALLOWED_HOSTS);
  // A non-empty explicit list opts in; existing LAN listeners need no migration.
  const allowedHosts = explicit.map(value => normalizeAuthority(value));
  const trustedProxies = csv(env.BURROW_UI_TRUSTED_PROXIES);
  if (trustedProxies.some(x => !isIP(x))) throw new Error('BURROW_UI_TRUSTED_PROXIES requires exact IP addresses');
  return { enabled: allowedHosts.length > 0, allowedHosts, trustedProxies };
}
function requestAuthorityHeaders(req, config, { forOrigin = false } = {}) {
  let authority = req.headers?.host;
  let protocol = req.socket?.encrypted ? 'https:' : 'http:';
  const address = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (config.trustedProxies.includes(address)) {
    authority = req.headers?.['x-forwarded-host'] ?? authority;
    const forwarded = req.headers?.['x-forwarded-proto'];
    if (forwarded !== undefined) {
      if (!['http', 'https'].includes(forwarded)) throw new Error('invalid_forwarded_protocol');
      protocol = `${forwarded}:`;
    }
  }
  if (forOrigin && (req.headersDistinct?.host?.length > 1 || typeof authority !== 'string'
    || !/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/i.test(authority))) {
    throw new Error('invalid_allowed_host_authority');
  }
  return { authority, protocol };
}
export function requestAuthority(req, config, { forOrigin = false } = {}) {
  const { authority, protocol } = requestAuthorityHeaders(req, config, { forOrigin });
  // Origin comparison uses the actual scheme's default port.
  return { authority: normalizeAuthority(authority, forOrigin ? protocol : undefined), protocol };
}

// A capability's immutable, operator-configured HTTPS origin may be served by
// a Host-preserving TLS terminator over HTTP. Match only that checked authority;
// do not trust arbitrary forwarded headers or browser-supplied destinations.
export function requestMatchesBoundOrigin(req, config, expectedOrigin) {
  const expected = new URL(expectedOrigin);
  if (!['http:', 'https:'].includes(expected.protocol) || expected.origin !== expectedOrigin) return false;
  const { authority, protocol } = requestAuthorityHeaders(req, config, { forOrigin: true });
  return (protocol === expected.protocol || (protocol === 'http:' && expected.protocol === 'https:'))
    && normalizeAuthority(authority, expected.protocol) === expected.host;
}
export function hostAuthorityPolicy(req, config, authMode) {
  if (!config.enabled) return { authority: req.headers?.host, protocol: 'http:' };
  try {
    const result = requestAuthority(req, config);
    if (authMode === 'none' && !config.allowedHosts.includes(result.authority)) return { status: 403, error: 'host_authority_not_allowed' };
    return result;
  } catch { return { status: 403, error: 'host_authority_not_allowed' }; }
}
