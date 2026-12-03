import { normalizeAuthority } from './http-authority.mjs';

// The checked request authority remains authoritative. Browser headers may
// identify its public scheme behind TLS termination, never a different host or
// port. This follows Core's existing same-authority HTTP(S) browser policy.
export function mcpAppParentOrigin(req, url, authority) {
  const checked = new URL(`${authority.protocol}//${normalizeAuthority(authority.authority, authority.protocol)}`);
  if (checked.origin !== url.origin) throw new Error('browser_origin_not_allowed');
  const origin = req.headers.origin;
  const referer = req.method === 'GET' && origin === undefined ? req.headers.referer : undefined;
  if (origin === undefined && referer === undefined) return checked.origin;
  const value = origin ?? referer;
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f]/u.test(value)) throw new Error('browser_origin_not_allowed');
  let browser;
  try { browser = new URL(value); }
  catch { throw new Error('browser_origin_not_allowed'); }
  if (!['http:', 'https:'].includes(browser.protocol) || browser.username || browser.password
    || (origin !== undefined && browser.origin !== origin)
    || browser.host !== normalizeAuthority(authority.authority, browser.protocol)) {
    throw new Error('browser_origin_not_allowed');
  }
  // Construct from checked authority, not an arbitrary Origin/Referer URL.
  return new URL(`${browser.protocol}//${normalizeAuthority(authority.authority, browser.protocol)}`).origin;
}
