// This self-contained function is emitted inline by mcp-app-sandbox.mjs. It
// must not close over module state or include a literal HTML script end tag.
export function runMcpAppSandboxRelay(parentOrigin, maxHtmlBytes, maxResultBytes, innerAllow) {
  'use strict';
  const host = window.parent;
  if (host === window) return;
  // The srcdoc's fallback base URL should not carry the ticket. The
  // response's no-referrer policy also applies before this inline script runs.
  try { window.history.replaceState(null, '', window.location.pathname); } catch { /* No security authority relies on history. */ }
  const sandboxMethod = 'ui/notifications/sandbox-';
  const resourceReady = `${sandboxMethod}resource-ready`;
  const encoder = new TextEncoder();
  const maxViewMessage = 256 * 1024;
  const maxHostMessage = maxResultBytes + 16 * 1024; // Include the JSON-RPC wrapper.
  const maxPendingRequests = 64;
  const hostRequests = new Set();
  const viewRequests = new Set();
  let view;

  const object = value => value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const idValue = value => (typeof value === 'string' && value.length <= 256) || Number.isFinite(value);
  const owns = (object, key) => Object.hasOwn(object, key);
  function keysWithin(value, keys) {
    for (const key in value) if (owns(value, key) && !keys.includes(key)) return false;
    return true;
  }

  function validEnvelope(data) {
    if (!object(data) || data.jsonrpc !== '2.0') return false;
    if (owns(data, 'id') && !idValue(data.id)) return false;
    if (owns(data, 'method')) {
      return typeof data.method === 'string' && data.method.length > 0 && data.method.length <= 256
        && (data.params === undefined || object(data.params) || Array.isArray(data.params))
        && keysWithin(data, ['jsonrpc', 'id', 'method', 'params']);
    }
    if (!owns(data, 'id')) return false;
    if (owns(data, 'result')) return keysWithin(data, ['jsonrpc', 'id', 'result']) && data.result !== undefined;
    return object(data.error) && Number.isInteger(data.error.code) && typeof data.error.message === 'string'
      && keysWithin(data, ['jsonrpc', 'id', 'error']) && keysWithin(data.error, ['code', 'message', 'data']);
  }

  // postMessage carries structured clones, not necessarily JSON. Reject exotic
  // objects, cycles/deep graphs, non-finite numbers and oversized messages
  // before re-cloning them into the receiving document. Visit only a bounded
  // number of nodes and account for UTF-8 and JSON string escaping.
  function boundedJson(data, byteBudget) {
    let nodes = 65_536;
    const spend = bytes => (byteBudget -= bytes) >= 0;
    const string = value => value.length <= byteBudget && spend(encoder.encode(JSON.stringify(value)).byteLength);
    function visit(value, depth) {
      if (--nodes < 0 || depth > 64) return false;
      if (value === null) return spend(4);
      if (typeof value === 'string') return string(value);
      if (typeof value === 'number') return Number.isFinite(value) && spend(String(value).length);
      if (typeof value === 'boolean') return spend(value ? 4 : 5);
      if (!spend(2)) return false;
      if (Array.isArray(value)) {
        if (value.length > byteBudget || value.length > nodes) return false;
        for (let i = 0; i < value.length; i++) {
          if (!spend(1) || !visit(value[i], depth + 1)) return false;
        }
        return true;
      }
      if (!object(value)) return false;
      for (const key in value) {
        if (!owns(value, key)) continue;
        // As on a JSON wire, optional object properties may be omitted.
        if (!spend(2) || !string(key) || (value[key] !== undefined && !visit(value[key], depth + 1))) return false;
      }
      return true;
    }
    return visit(data, 0);
  }

  function installView(html) {
    const frame = document.createElement('iframe');
    frame.title = 'MCP App';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('allow', innerAllow);
    frame.setAttribute('credentialless', '');
    frame.referrerPolicy = 'no-referrer';
    // Only the opaque child receives server HTML. The owner's HTTP CSP is
    // inherited by srcdoc and cannot be relaxed by any meta tag in the App.
    frame.srcdoc = html;
    view = frame;
    document.body.append(frame);
  }

  window.addEventListener('message', event => {
    const fromHost = event.source === host && event.origin === parentOrigin;
    const inner = view?.contentWindow;
    const fromView = inner && event.source === inner && event.origin === 'null';
    if (!fromHost && !fromView) return;
    const data = event.data;
    if (!validEnvelope(data)) return;
    if (data.method?.startsWith(sandboxMethod)) {
      if (fromHost && data.method === resourceReady && !view && !owns(data, 'id') && object(data.params)) {
        const html = data.params.html;
        if (typeof html === 'string' && html.length > 0 && html.length <= maxHtmlBytes && encoder.encode(html).byteLength <= maxHtmlBytes) {
          // csp, permissions and sandbox in the browser message are never
          // authority. The ticket and fixed iframe attributes already bind them.
          installView(html);
        }
      }
      return;
    }
    if (!inner || !boundedJson(data, fromHost ? maxHostMessage : maxViewMessage)) return;

    const outgoing = fromHost ? hostRequests : viewRequests;
    const incoming = fromHost ? viewRequests : hostRequests;
    if (owns(data, 'id')) {
      if (owns(data, 'method')) {
        if (outgoing.has(data.id) || outgoing.size >= maxPendingRequests) return;
        outgoing.add(data.id);
      } else if (!incoming.delete(data.id)) return; // No duplicate or unsolicited responses.
    }
    if (fromHost) inner.postMessage(data, '*'); // Opaque origins require '*', with the exact WindowProxy.
    else host.postMessage(data, parentOrigin);
  });

  host.postMessage({ jsonrpc: '2.0', method: `${sandboxMethod}proxy-ready`, params: {} }, parentOrigin);
}
