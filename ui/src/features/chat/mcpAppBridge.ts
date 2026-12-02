/** SEP-1865 (stable 2026-01-26). The host never executes server HTML itself. */
export const MCP_APP_PROTOCOL = '2026-01-26';
export const MCP_APP_MAX_HEIGHT = 720;

type JsonObject = Record<string, unknown>;
type RpcId = string | number;
export type McpAppResource = {
  sandboxUrl: string;
  html: string;
  tool: JsonObject;
  input: JsonObject;
  result: JsonObject;
  ui?: {
    csp?: JsonObject;
    prefersBorder?: boolean;
  };
};
export type McpAppHostContext = {
  theme: 'light' | 'dark';
  styles?: { variables: Record<string, string> };
  containerDimensions: { width: number; maxHeight: number };
};

export function mcpAppSandboxUrl(value: string, hostUrl = window.location.href): URL {
  const url = new URL(value);
  const host = new URL(hostUrl);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.origin === host.origin ||
    (host.protocol === 'https:' && url.protocol !== 'https:')
  )
    throw new Error('A separate, secure App sandbox is required.');
  return url;
}

export function mcpAppExternalUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid link.');
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Only HTTP and HTTPS links are supported.');
  return url.href;
}

const object = (value: unknown): value is JsonObject =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const idValue = (value: unknown): value is RpcId =>
  typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

/** Each bridge is scoped to one frame, one exact origin, and one server-bound App. */
export function connectMcpApp({
  iframe,
  resource,
  hostContext,
  rpc,
  openLink,
  onReady,
  onError,
  onSize,
}: {
  iframe: HTMLIFrameElement;
  resource: McpAppResource;
  hostContext: McpAppHostContext;
  rpc: (
    method: 'tools/call' | 'resources/read',
    params: JsonObject,
    signal: AbortSignal,
  ) => Promise<unknown>;
  openLink: (url: string) => Promise<void>;
  onReady: () => void;
  onError: (message: string) => void;
  onSize: (height: number) => void;
}) {
  const url = mcpAppSandboxUrl(resource.sandboxUrl);
  const frame = iframe.contentWindow;
  if (!frame) throw new Error('App frame is unavailable.');
  let closed = false;
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let resolveClose: (() => void) | undefined;
  let teardownTimer: number | undefined;
  let proxyReady = false;
  let initializing = false;
  let initialized = false;
  const pending = new Map<RpcId, AbortController>();
  const send = (message: JsonObject) => {
    if (!closed) frame.postMessage({ jsonrpc: '2.0', ...message }, url.origin);
  };
  const notify = (method: string, params: unknown) => send({ method, params });
  const failure = (id: RpcId, code: number, message: string) =>
    send({ id, error: { code, message } });
  const timer = window.setTimeout(() => {
    if (!initialized && !closed) onError('The App did not respond.');
  }, 15000);

  const receive = (event: MessageEvent) => {
    if (closed || event.source !== frame || event.origin !== url.origin) return;
    const data: unknown = event.data;
    if (!object(data) || data.jsonrpc !== '2.0') return;
    if (closing) {
      if (
        data.id === 'burrow:teardown' &&
        !('method' in data) &&
        ((object(data.result) && !('error' in data)) || (object(data.error) && !('result' in data)))
      )
        finishClose();
      return;
    }
    if (typeof data.method !== 'string') return;
    const id = idValue(data.id) ? data.id : undefined;
    // Reject malformed request IDs and response-shaped messages masquerading as requests.
    if (('id' in data && id === undefined) || 'result' in data || 'error' in data) return;
    const params = data.params === undefined ? {} : data.params;
    if (!object(params)) {
      if (id !== undefined) failure(id, -32602, 'Expected object parameters.');
      return;
    }
    // Bound work before stringifying a potentially large message.
    try {
      if (JSON.stringify(data).length > 262144) {
        if (id !== undefined) failure(id, -32602, 'App request is too large.');
        return;
      }
    } catch {
      return;
    }
    if (data.method === 'ui/notifications/sandbox-proxy-ready' && id === undefined) {
      if (proxyReady) return;
      proxyReady = true;
      notify('ui/notifications/sandbox-resource-ready', {
        html: resource.html,
        // No server-supplied sandbox flags or browser permissions are honored.
        sandbox: 'allow-scripts',
        csp: resource.ui?.csp,
      });
      return;
    }
    if (!proxyReady) return;
    if (data.method === 'ui/initialize' && id !== undefined) {
      if (initializing || initialized) {
        failure(id, -32600, 'The App is already initialized.');
        return;
      }
      if (
        params.protocolVersion !== MCP_APP_PROTOCOL ||
        !object(params.appInfo) ||
        typeof params.appInfo.name !== 'string' ||
        typeof params.appInfo.version !== 'string' ||
        !object(params.appCapabilities)
      ) {
        failure(id, -32602, 'Unsupported App initialization.');
        return;
      }
      initializing = true;
      send({
        id,
        result: {
          protocolVersion: MCP_APP_PROTOCOL,
          hostInfo: { name: 'Burrow', version: '1.0.0' },
          hostCapabilities: {
            serverTools: {},
            serverResources: {},
            openLinks: {},
            sandbox: { csp: resource.ui?.csp ?? {}, permissions: {} },
          },
          hostContext: {
            ...hostContext,
            toolInfo: { tool: resource.tool },
            displayMode: 'inline',
            availableDisplayModes: ['inline'],
            platform: 'web',
            locale: navigator.language,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
        },
      });
      return;
    }
    if (data.method === 'ui/notifications/initialized' && id === undefined) {
      if (!initializing || initialized) return;
      initialized = true;
      window.clearTimeout(timer);
      // Required ordering: initialized -> complete input exactly once -> result.
      notify('ui/notifications/tool-input', { arguments: resource.input });
      notify('ui/notifications/tool-result', resource.result);
      onReady();
      return;
    }
    if (!initialized) {
      if (id !== undefined) failure(id, -32000, 'The App has not initialized.');
      return;
    }
    if (data.method === 'ui/notifications/size-changed' && id === undefined) {
      if (typeof params.height === 'number' && Number.isFinite(params.height))
        onSize(Math.max(120, Math.min(MCP_APP_MAX_HEIGHT, Math.ceil(params.height))));
      return;
    }
    if (id === undefined) return;
    if (data.method === 'ping') {
      send({ id, result: {} });
      return;
    }
    if (data.method === 'ui/request-display-mode') {
      send({ id, result: { mode: 'inline' } });
      return;
    }
    if (!['tools/call', 'resources/read', 'ui/open-link'].includes(data.method)) {
      failure(id, -32601, 'This App request is not supported by Burrow.');
      return;
    }
    if (pending.has(id)) return;
    if (pending.size >= 8) {
      failure(id, -32000, 'Too many pending App requests.');
      return;
    }
    const controller = new AbortController();
    pending.set(id, controller);
    const run = async () => {
      try {
        let result: unknown;
        if (data.method === 'ui/open-link') {
          await openLink(mcpAppExternalUrl(params.url));
          result = {};
        } else {
          if (data.method === 'tools/call' && typeof params.name !== 'string')
            throw new Error('A tool name is required.');
          if (data.method === 'resources/read' && typeof params.uri !== 'string')
            throw new Error('A resource URI is required.');
          result = await rpc(
            data.method as 'tools/call' | 'resources/read',
            params,
            controller.signal,
          );
        }
        if (!controller.signal.aborted) send({ id, result });
      } catch (error) {
        if (!controller.signal.aborted)
          failure(id, -32000, error instanceof Error ? error.message : 'App request failed.');
      } finally {
        pending.delete(id);
      }
    };
    void run();
  };
  const finishClose = () => {
    if (closed) return;
    closed = true;
    window.clearTimeout(timer);
    window.clearTimeout(teardownTimer);
    window.removeEventListener('message', receive);
    resolveClose?.();
  };
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    if (closed) return Promise.resolve();
    closing = true;
    window.clearTimeout(timer);
    for (const controller of pending.values()) controller.abort();
    pending.clear();
    closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    if (initialized) {
      teardownTimer = window.setTimeout(finishClose, 500);
      send({
        id: 'burrow:teardown',
        method: 'ui/resource-teardown',
        params: { reason: 'View closed' },
      });
    } else finishClose();
    return closePromise;
  };
  window.addEventListener('message', receive);
  iframe.src = url.href;
  return {
    updateContext(context: McpAppHostContext) {
      hostContext = context;
      if (initialized && !closing) notify('ui/notifications/host-context-changed', context);
    },
    close,
    // Forced navigation/unmount cannot delay React removal. Still notify before
    // detachment; controlled Hide uses close() and keeps the frame for its reply.
    dispose() {
      void close();
      finishClose();
    },
  };
}
