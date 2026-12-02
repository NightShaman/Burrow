/**
 * Trusted proxy code only. Emitted into a data: document by mcpAppSandbox.
 * Keep this function self-contained: production builds serialize its body.
 * No MCP server HTML, tool data, credentials or module closures belong here.
 */
export function runMcpAppSandboxRelay(config: {
  parentOrigin: string;
  documentUrl: string;
  bootstrapId: string;
}) {
  'use strict';
  const host = window.parent;
  if (host === window) return;
  const sandboxMethod = 'ui/notifications/sandbox-';
  const encoder = new TextEncoder();
  const maxHtmlBytes = 2 * 1024 * 1024;
  const maxViewMessage = 256 * 1024;
  const maxHostMessage = 8 * 1024 * 1024 + 16 * 1024;
  const channel = new MessageChannel();
  let view: HTMLIFrameElement | undefined;
  let stopped = false;
  let resourceReceived = false;

  type JsonObject = Record<string, unknown>;
  const object = (value: unknown): value is JsonObject =>
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const owns = (value: JsonObject, key: string) => Object.hasOwn(value, key);
  const idValue = (value: unknown): value is string | number =>
    typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
  function keysWithin(value: JsonObject, keys: string[]) {
    return Object.keys(value).every((key) => keys.includes(key));
  }
  function validEnvelope(data: unknown): data is JsonObject {
    if (!object(data) || data.jsonrpc !== '2.0') return false;
    if (owns(data, 'id') && !idValue(data.id)) return false;
    if (owns(data, 'method'))
      return (
        typeof data.method === 'string' &&
        (data.params === undefined || object(data.params) || Array.isArray(data.params)) &&
        keysWithin(data, ['jsonrpc', 'id', 'method', 'params'])
      );
    if (!owns(data, 'id')) return false;
    if (owns(data, 'result'))
      return keysWithin(data, ['jsonrpc', 'id', 'result']) && data.result !== undefined;
    return (
      object(data.error) &&
      Number.isInteger(data.error.code) &&
      typeof data.error.message === 'string' &&
      keysWithin(data, ['jsonrpc', 'id', 'error']) &&
      keysWithin(data.error, ['code', 'message', 'data'])
    );
  }
  // Bound structured clones before forwarding: JSON-RPC is JSON, not an
  // arbitrary graph of buffers, cycles, non-finite numbers or exotic objects.
  function boundedJson(data: unknown, byteBudget: number) {
    let nodes = 65_536;
    const spend = (bytes: number) => (byteBudget -= bytes) >= 0;
    const string = (value: string) =>
      value.length <= byteBudget && spend(encoder.encode(JSON.stringify(value)).byteLength);
    function visit(value: unknown, depth: number): boolean {
      if (--nodes < 0 || depth > 64) return false;
      if (value === null) return spend(4);
      if (typeof value === 'string') return string(value);
      if (typeof value === 'number') return Number.isFinite(value) && spend(String(value).length);
      if (typeof value === 'boolean') return spend(value ? 4 : 5);
      if (!spend(2)) return false;
      if (Array.isArray(value)) {
        if (value.length > byteBudget || value.length > nodes) return false;
        for (const item of value) if (!spend(1) || !visit(item, depth + 1)) return false;
        return true;
      }
      if (!object(value)) return false;
      for (const key of Object.keys(value)) {
        if (
          !spend(2) ||
          !string(key) ||
          (value[key] !== undefined && !visit(value[key], depth + 1))
        )
          return false;
      }
      return true;
    }
    return visit(data, 0);
  }
  function stop(report = false) {
    if (stopped) return;
    stopped = true;
    if (report)
      channel.port1.postMessage({
        jsonrpc: '2.0',
        method: `${sandboxMethod}proxy-error`,
        params: {},
      });
    channel.port1.close();
    window.removeEventListener('message', receiveView);
    window.removeEventListener('pagehide', pagehide);
    view?.remove();
  }
  const pagehide = () => stop(true);
  function installView() {
    const frame = document.createElement('iframe');
    frame.title = 'MCP App';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute(
      'allow',
      "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'",
    );
    frame.setAttribute('credentialless', '');
    frame.referrerPolicy = 'no-referrer';
    // This internal URL serves the exact immutable raw-HTML snapshot sent in
    // resource-ready, with its enforcing HTTP CSP (including sandbox). It is
    // never a provider-selected externalUrl and never a fresh resource lookup.
    frame.src = config.documentUrl;
    let loaded = false;
    frame.addEventListener('load', () => {
      if (loaded) stop(true);
      loaded = true;
    });
    view = frame;
    document.body.append(frame);
  }
  function forward(data: JsonObject, fromHost: boolean) {
    const inner = view?.contentWindow;
    if (!inner || !boundedJson(data, fromHost ? maxHostMessage : maxViewMessage)) return;
    // Forward the exact bounded JSON representation, not the incoming
    // structured clone. Named array properties are not JSON array elements,
    // but would otherwise survive another postMessage clone outside the budget.
    // Correlation, duplicate IDs and authorization belong to the MCP endpoints,
    // not the transparent proxy (which creates no RPC requests of its own).
    const message = JSON.parse(JSON.stringify(data));
    if (fromHost) inner.postMessage(message, '*');
    else channel.port1.postMessage(message);
  }
  function receiveView(event: MessageEvent) {
    if (
      stopped ||
      event.source !== view?.contentWindow ||
      event.origin !== 'null' ||
      !validEnvelope(event.data)
    )
      return;
    const data = event.data;
    // The entire prefix belongs to the proxy, never to the untrusted View.
    if (typeof data.method === 'string' && data.method.startsWith(sandboxMethod)) return;
    forward(data, false);
  }
  channel.port1.onmessage = (event: MessageEvent) => {
    if (stopped || !validEnvelope(event.data)) return;
    const data = event.data;
    if (typeof data.method === 'string' && data.method.startsWith(sandboxMethod)) {
      if (
        data.method === `${sandboxMethod}resource-ready` &&
        !resourceReceived &&
        !owns(data, 'id') &&
        object(data.params)
      ) {
        const html = data.params.html;
        if (
          typeof html === 'string' &&
          html.length > 0 &&
          html.length <= maxHtmlBytes &&
          encoder.encode(html).byteLength <= maxHtmlBytes
        ) {
          resourceReceived = true;
          // Browser payloads cannot alter the bound URL, CSP or permissions.
          installView();
        }
      }
      return;
    }
    forward(data, true);
  };
  channel.port1.onmessageerror = () => stop(true);
  channel.port1.start();
  window.addEventListener('message', receiveView);
  window.addEventListener('pagehide', pagehide);
  // A port is bound to this document, unlike a WindowProxy (which survives
  // navigation). Bootstrap carries no App content; all later host traffic uses
  // this port, never a wildcard Window.postMessage to an opaque replacement.
  host.postMessage(
    {
      jsonrpc: '2.0',
      method: `${sandboxMethod}proxy-ready`,
      params: { _meta: { 'burrow/channel': config.bootstrapId } },
    },
    config.parentOrigin,
    [channel.port2],
  );
}
