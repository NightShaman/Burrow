import { isUtf8 } from 'node:buffer';
import { redactProtectedText, redactStructuredJsonText } from './redaction.mjs';

export const MCP_APP_MIME = 'text/html;profile=mcp-app';
export const MAX_MCP_APP_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_MCP_APP_RESULT_BYTES = 8 * 1024 * 1024;
export const MAX_MCP_APP_ARGUMENT_BYTES = 64 * 1024;
export const mcpObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
export const validMcpAppId = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
// In-memory receipt field; not part of JSON/prompt/provider artifacts. The
// activity and trace projections publish only the explicit descriptor.
export const mcpAppActivity = Symbol('mcpAppActivity');

export function validMcpResourceUri(value, { ui = false } = {}) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\u0000-\u001f\u007f\\]/u.test(value) || !/^[a-z][a-z0-9+.-]*:.+/i.test(value) || (ui && !value.startsWith('ui://'))) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && (!ui || Boolean(url.hostname));
  } catch { return false; }
}

export function mcpVisibleTo(tool, surface) {
  const visibility = tool?._meta?.ui?.visibility;
  return visibility === undefined || (Array.isArray(visibility) && visibility.includes(surface));
}

export function mcpUiToolMeta(tool) {
  const raw = tool?._meta?.ui;
  const legacyUri = tool?._meta?.['ui/resourceUri'];
  const uri = raw?.resourceUri ?? legacyUri;
  const meta = {
    ...(validMcpResourceUri(uri, { ui: true }) ? { resourceUri: uri } : {}),
    ...(raw && Object.hasOwn(raw, 'visibility') ? {
      visibility: Array.isArray(raw.visibility) ? ['model', 'app'].filter(surface => raw.visibility.includes(surface)) : [],
    } : {}),
  };
  return Object.keys(meta).length ? meta : null;
}

export function mcpAppDescriptor(value) {
  if (!validMcpAppId(value?.appId) || !validMcpResourceUri(value.resourceUri, { ui: true })) return null;
  const display = (key, max) => typeof value[key] === 'string' && value[key] ? { [key]: value[key].slice(0, max) } : {};
  return { appId: value.appId, resourceUri: value.resourceUri, ...display('title', 256), ...display('provider', 128) };
}

// Standard MCP result only, never a Burrow receipt, transport wrapper, or
// arbitrary extra top-level fields. Keep image blocks as MCP data for the UI;
// the independent ordinary projection moves image bytes to attachments.
export function mcpCallToolResult(value, secrets = []) {
  if (!mcpObject(value) || !Array.isArray(value.content) || (value.isError !== undefined && typeof value.isError !== 'boolean')) return null;
  return {
    content: value.content.map(block => {
      if (block?.type === 'text' && typeof block.text !== 'string') return { ...block, text: JSON.stringify(block.text ?? null) };
      if (block?.type === 'resource' && typeof block.resource?.blob === 'string') {
        const text = Buffer.from(block.resource.blob, 'base64').toString('utf8');
        if (redactProtectedText(text, secrets) !== text) return { type: 'text', text: '[protected resource omitted]' };
      }
      return block;
    }),
    ...(mcpObject(value.structuredContent) ? { structuredContent: value.structuredContent } : {}),
    ...(typeof value.isError === 'boolean' ? { isError: value.isError } : {}),
    ...(mcpObject(value._meta) ? { _meta: value._meta } : {}),
  };
}

// Recognize standardized embedded App resources too. They are never an
// alternative way to send active HTML into the model's text/tool context.
export function modelMcpOutput(value, secrets = []) {
  const wire = mcpObject(value) && Array.isArray(value.content);
  const clean = item => {
    if (Array.isArray(item)) return item.map(clean);
    if (typeof item === 'string') return redactProtectedText(item, secrets);
    if (!mcpObject(item)) return item;
    return Object.fromEntries(Object.entries(item).filter(([key]) => redactProtectedText(key, secrets) === key).map(([key, data]) => [key, clean(data)]));
  };
  if (!wire) return clean(value);
  const withoutMeta = value => Object.fromEntries(Object.entries(value).filter(([key]) => key !== '_meta'));
  const content = value.content.filter(block => !(block?.type === 'resource'
    && (block.resource?.mimeType === MCP_APP_MIME || (block.resource?.uri?.startsWith?.('ui://') && block.resource?.mimeType?.startsWith?.('text/html')))))
    .map(block => {
      if (!mcpObject(block)) return block;
      const projected = withoutMeta(block);
      if (projected.type === 'resource' && mcpObject(projected.resource)) projected.resource = withoutMeta(projected.resource);
      return projected;
    });
  return clean({ ...withoutMeta(value), content });
}

export function safeMcpAppJson(value, secrets, limit = MAX_MCP_APP_RESULT_BYTES) {
  try {
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized) > limit) return null;
    const result = redactStructuredJsonText(serialized, { protectedValues: secrets });
    return Buffer.byteLength(result) <= limit ? JSON.parse(result, (key, item) => {
      // A secret used as a dynamic object key is still a secret.
      if (key && redactProtectedText(key, secrets) !== key) return undefined;
      return typeof item === 'string' ? item.replace(/protected:\/\/[A-Za-z0-9_-]+/g, '[protected]') : item;
    }) : null;
  } catch { return null; }
}

export function mcpConnectionValues(connection, registry = null) {
  const values = [connection?.apiKey, ...Object.values(connection?.headers || {}), ...Object.values(connection?.environmentVariables || {}),
    ...(registry instanceof Map ? [...registry.values()].map(value => value?.value) : [])];
  // Endpoint settings can have URL credentials (including sensitive query values).
  try {
    const url = new URL(connection.baseUrl);
    if (url.password) values.push(decodeURIComponent(url.password));
    for (const [key, value] of url.searchParams) if (/token|key|auth|secret|pass/i.test(key)) values.push(value);
  } catch { /* stdio/invalid setting: nothing to extract */ }
  return [...new Set(values.filter(value => typeof value === 'string' && value).flatMap(value => {
    // Configured authorization headers may be echoed without the scheme.
    const suffix = value.match(/^(?:Basic|Bearer) (.+)$/i)?.[1];
    return [value, suffix, encodeURIComponent(value.toWellFormed())].filter(Boolean);
  }))];
}

export function resourceHtml(resource) {
  if (resource?.mimeType !== MCP_APP_MIME) return null;
  if (typeof resource.text === 'string' && resource.blob === undefined) {
    return resource.text && Buffer.byteLength(resource.text) <= MAX_MCP_APP_HTML_BYTES && resource.text.isWellFormed() ? resource.text : null;
  }
  if (resource.text !== undefined || typeof resource.blob !== 'string' || resource.blob.length > 4 * Math.ceil(MAX_MCP_APP_HTML_BYTES / 3) || resource.blob.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(resource.blob)) return null;
  const bytes = Buffer.from(resource.blob, 'base64');
  return bytes.length && bytes.length <= MAX_MCP_APP_HTML_BYTES && isUtf8(bytes) && bytes.toString('base64') === resource.blob ? bytes.toString('utf8') : null;
}

// Deliberately narrower than the spec: exact HTTP(S) origins only (plus WSS
// for connect-src), no patterns, paths, directives, or permissions. Never
// include the Core authority as a resource/frame/connect/base exception.
export function mcpAppResourceUi(resource, parentOrigin, secrets = []) {
  const ui = resource?._meta?.ui;
  if (!mcpObject(ui)) return {};
  const parent = new URL(parentOrigin);
  const csp = {};
  for (const key of ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains']) {
    if (!Array.isArray(ui.csp?.[key])) continue;
    const domains = new Set();
    for (const origin of ui.csp[key].slice(0, 32)) {
      if (typeof origin !== 'string' || origin.length > 512 || redactProtectedText(origin, secrets) !== origin || /[;\s*'",\\]/.test(origin)) continue;
      try {
        const target = new URL(origin);
        if (!['https:', 'http:', ...(key === 'connectDomains' ? ['wss:'] : [])].includes(target.protocol) || (origin !== target.origin && origin !== `${target.origin}/`) || target.hostname === parent.hostname) continue;
        domains.add(target.origin);
      } catch { /* omit invalid source */ }
    }
    if (domains.size) csp[key] = [...domains];
  }
  return { ...(Object.keys(csp).length ? { csp } : {}), ...(typeof ui.prefersBorder === 'boolean' ? { prefersBorder: ui.prefersBorder } : {}) };
}
