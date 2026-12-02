// @ts-expect-error Tests run in Node; the browser production build intentionally omits Node typings.
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpAppSandbox, mcpAppDocumentUrl } from './mcpAppSandbox';
import { runMcpAppSandboxRelay } from './mcpAppSandboxRelay';

const path = '/_burrow/mcp-app-document/' + 'a'.repeat(43);
const envelope = (method: string, params: unknown = {}, id?: string | number) => ({
  jsonrpc: '2.0',
  method,
  params,
  ...(id === undefined ? {} : { id }),
});
const resources = envelope('ui/notifications/sandbox-resource-ready', {
  html: '<!doctype html><html><body>Exact snapshot</body></html>',
  sandbox: 'allow-scripts allow-same-origin allow-top-navigation',
  permissions: { camera: {} },
  csp: { connectDomains: ['https://not-authority.example'] },
  documentUrl: 'https://not-authority.example',
});

afterEach(() => vi.restoreAllMocks());

describe('internal MCP App document address', () => {
  it.each([
    'http://localhost:3000/chat',
    'http://127.0.0.1:3000/chat',
    'http://10.10.20.105:3000/chat',
    'http://[::1]:3000/chat',
    'https://burrow.example/chat',
    'https://burrow.example:8443/proxy/chat',
  ])('resolves the exact snapshot path at the existing origin: %s', (host) => {
    expect(mcpAppDocumentUrl(path, host).href).toBe(new URL(host).origin + path);
  });
  it.each([
    'https://burrow.example' + path,
    '//attacker.example' + path,
    '/api/mcp/apps/a/resource',
    path + '?ticket=ignored',
    path + '#ignored',
    path + '/',
    path.slice(0, -1),
    path + 'a',
    path.replace('document/', 'document/../'),
    path.replace('document/', 'document/%2e%2e/'),
    path.replace('document/', 'document/%2f'),
    path.replace('document/', 'document/\\'),
    'data:text/html,untrusted',
    'javascript:alert(1)',
    '/_burrow/mcp-app-document/' + 'a'.repeat(42) + '=',
  ])('rejects arbitrary, noncanonical and malformed document addresses: %s', (value) => {
    expect(() => mcpAppDocumentUrl(value, 'https://burrow.example/chat')).toThrow();
  });
  it('rejects non-web and credential-bearing host addresses', () => {
    for (const host of ['file:///app', 'data:text/html,app', 'https://u:p@burrow.example'])
      expect(() => mcpAppDocumentUrl(path, host)).toThrow();
  });
  it('creates unique host-owned opaque proxy documents with no server HTML or tool data', () => {
    const first = createMcpAppSandbox(path);
    const second = createMcpAppSandbox(path);
    expect(first.url.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    expect(first.bootstrapId).toMatch(/^[a-f0-9]{64}$/);
    expect(first.bootstrapId).not.toBe(second.bootstrapId);
    const html = decodeURIComponent(first.url.slice(first.url.indexOf(',') + 1));
    expect(html).toContain('frame-src ' + window.location.origin + path);
    expect(html).not.toContain('connect-src https');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("base-uri 'none'");
    expect(html).not.toContain('allow-same-origin'); // Only the host sets the outer grant.
    expect(html).not.toContain('Exact snapshot');
    expect(html).not.toContain('structuredContent');
    expect(html).toContain(JSON.stringify(window.location.origin));
  });
});

/** This tests emitted proxy code, not browser SOP/CSP (covered by browser acceptance). */
function setup() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  const frameListeners = new Map<string, () => void>();
  const host = { postMessage: vi.fn() };
  const inner = { postMessage: vi.fn() };
  const frame = {
    contentWindow: inner,
    setAttribute: vi.fn(),
    addEventListener: vi.fn((name, callback) => frameListeners.set(name, callback)),
    remove: vi.fn(),
    src: '',
    referrerPolicy: '',
    title: '',
  };
  const append = vi.fn();
  const port = {
    postMessage: vi.fn(),
    start: vi.fn(),
    close: vi.fn(),
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onmessageerror: null as (() => void) | null,
  };
  const transferred = {};
  const relayWindow = {
    parent: host,
    addEventListener: (name: string, callback: (event: any) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(callback);
    },
    removeEventListener: (name: string, callback: (event: any) => void) =>
      listeners.get(name)?.delete(callback),
  };
  runInNewContext(`(${runMcpAppSandboxRelay.toString()})(config)`, {
    config: {
      parentOrigin: 'https://burrow.example',
      documentUrl: 'https://burrow.example' + path,
      bootstrapId: 'trusted-nonce',
    },
    window: relayWindow,
    document: { createElement: () => frame, body: { append } },
    MessageChannel: class {
      port1 = port;
      port2 = transferred;
    },
    TextEncoder,
    Object,
    Array,
    Number,
    JSON,
    Set,
  });
  const emit = (name: string, event: unknown = {}) =>
    listeners.get(name)?.forEach((callback) => callback(event));
  const fromHost = (data: unknown) => port.onmessage?.({ data });
  const fromView = (data: unknown, origin = 'null', source = inner) =>
    emit('message', { data, origin, source });
  return {
    host,
    port,
    transferred,
    frame,
    inner,
    append,
    fromHost,
    fromView,
    emit,
    frameListeners,
  };
}

describe('trusted opaque MCP App relay', () => {
  it('transfers one document-bound port to the exact parent with its bootstrap nonce and no data', () => {
    const s = setup();
    expect(s.host.postMessage).toHaveBeenCalledExactlyOnceWith(
      envelope('ui/notifications/sandbox-proxy-ready', {
        _meta: { 'burrow/channel': 'trusted-nonce' },
      }),
      'https://burrow.example',
      [s.transferred],
    );
    expect(s.port.start).toHaveBeenCalledOnce();
    expect(s.append).not.toHaveBeenCalled();
  });
  it('loads the fixed immutable document only after raw HTML arrives and ignores message overrides', () => {
    const s = setup();
    s.emit('message', { data: resources, source: s.host, origin: 'https://burrow.example' });
    expect(s.append).not.toHaveBeenCalled(); // Window messages do not control the relay.
    s.fromHost(resources);
    expect(s.append).toHaveBeenCalledExactlyOnceWith(s.frame);
    expect(s.frame.src).toBe('https://burrow.example' + path);
    expect(s.frame).not.toHaveProperty('srcdoc');
    expect(s.frame.setAttribute).toHaveBeenCalledWith('sandbox', 'allow-scripts');
    expect(s.frame.setAttribute).toHaveBeenCalledWith('credentialless', '');
    expect(s.frame.setAttribute).toHaveBeenCalledWith(
      'allow',
      expect.stringContaining("camera 'none'"),
    );
    expect(s.frame.referrerPolicy).toBe('no-referrer');
    s.fromHost(resources);
    expect(s.append).toHaveBeenCalledOnce();
  });
  it('never accepts resource installation from the View or without raw bounded HTML', () => {
    const s = setup();
    for (const html of [
      undefined,
      '',
      new ArrayBuffer(10),
      'a'.repeat(2 * 1024 * 1024 + 1),
      'é'.repeat(1024 * 1024 + 1),
    ])
      s.fromHost(envelope('ui/notifications/sandbox-resource-ready', { html }));
    s.fromHost({ ...resources, id: 1 });
    s.fromView(resources);
    expect(s.append).not.toHaveBeenCalled();
    s.fromHost(
      envelope('ui/notifications/sandbox-resource-ready', { html: 'a'.repeat(2 * 1024 * 1024) }),
    );
    expect(s.append).toHaveBeenCalledOnce();
  });
  it('forwards unknown valid methods both ways, correlated results/errors, and unchanged numeric/string IDs', () => {
    const s = setup();
    s.fromHost(resources);
    const request = envelope('future/app-method', { value: 1 }, 7);
    s.fromView(request);
    expect(s.port.postMessage).toHaveBeenLastCalledWith(request);
    const result = { jsonrpc: '2.0', id: 7, result: { metadata: true } };
    s.fromHost(result);
    expect(s.inner.postMessage).toHaveBeenLastCalledWith(result, '*');
    const hostRequest = envelope('future/host-method', { value: 2 }, '7');
    s.fromHost(hostRequest);
    expect(s.inner.postMessage).toHaveBeenLastCalledWith(hostRequest, '*');
    const error = { jsonrpc: '2.0', id: '7', error: { code: -32000, message: 'Not supported' } };
    s.fromView(error);
    expect(s.port.postMessage).toHaveBeenLastCalledWith(error);
    s.fromView(envelope('unknown/notification', []));
    expect(s.port.postMessage).toHaveBeenLastCalledWith(envelope('unknown/notification', []));
    expect(s.host.postMessage).toHaveBeenCalledOnce(); // No host↔relay WindowProxy data traffic.
  });
  it('consumes the entire reserved sandbox prefix in both directions', () => {
    const s = setup();
    s.fromHost(resources);
    for (const method of ['proxy-ready', 'resource-ready', 'proxy-error', 'future-control']) {
      s.fromView(envelope('ui/notifications/sandbox-' + method));
      s.fromHost(envelope('ui/notifications/sandbox-' + method));
    }
    expect(s.port.postMessage).not.toHaveBeenCalled();
    expect(s.inner.postMessage).not.toHaveBeenCalled();
    expect(s.append).toHaveBeenCalledOnce();
  });
  it('authenticates the exact View window AND null origin rather than trusting all opaque frames', () => {
    const s = setup();
    s.fromHost(resources);
    const request = envelope('tools/call', { name: 'refresh' }, 1);
    s.fromView(request, 'https://burrow.example');
    s.fromView(request, 'null', s.host as typeof s.inner);
    expect(s.port.postMessage).not.toHaveBeenCalled();
    s.fromView(request);
    expect(s.port.postMessage).toHaveBeenCalledExactlyOnceWith(request);
  });
  it('rejects malformed, non-JSON, deep and oversized clones without widening permissions', () => {
    const s = setup();
    s.fromHost(resources);
    let deep: unknown = {};
    for (let i = 0; i < 70; i++) deep = { deep };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const data of [
      null,
      [],
      { jsonrpc: '1.0', method: 'x' },
      { ...envelope('x'), id: null },
      { ...envelope('x'), id: true },
      { ...envelope('x'), result: {} },
      { jsonrpc: '2.0', id: 1, result: {}, error: { code: -1, message: 'x' } },
      envelope('x', { value: new ArrayBuffer(16) }),
      envelope('x', { value: Infinity }),
      envelope('x', { value: new Date() }),
      envelope('x', { value: deep }),
      envelope('x', { value: cycle }),
      envelope('x', { value: 'a'.repeat(256 * 1024) }),
      envelope('x', { value: 'é'.repeat(128 * 1024) }),
    ])
      s.fromView(data);
    expect(s.port.postMessage).not.toHaveBeenCalled();
  });
  it('does not impose MCP correlation or short method/ID limits on transparent forwarding', () => {
    const s = setup();
    s.fromHost(resources);
    for (let id = 0; id < 65; id++) s.fromView(envelope('future/method', {}, id));
    expect(s.port.postMessage).toHaveBeenCalledTimes(65);
    const request = envelope('future/' + 'm'.repeat(300), {}, 'id-' + 'i'.repeat(300));
    s.fromView(request);
    s.fromView(request);
    expect(s.port.postMessage).toHaveBeenLastCalledWith(request);
    expect(s.port.postMessage).toHaveBeenCalledTimes(67);
    const response = { jsonrpc: '2.0', id: 'unrecognized-by-proxy', result: {} };
    s.fromHost(response);
    expect(s.inner.postMessage).toHaveBeenCalledExactlyOnceWith(response, '*');
  });
  it('never reclones unbudgeted named array properties into the host or View', () => {
    const s = setup();
    s.fromHost(resources);
    const value: unknown[] & { extra?: unknown } = [1];
    value.extra = { payload: 'a'.repeat(300000), buffer: new ArrayBuffer(300000) };
    const request = envelope('future/method', { value });
    s.fromView(request);
    expect(s.port.postMessage).toHaveBeenLastCalledWith(envelope('future/method', { value: [1] }));
    const outgoing = s.port.postMessage.mock.lastCall![0];
    expect(outgoing.params.value).not.toHaveProperty('extra');
    const response = { jsonrpc: '2.0', id: 1, result: { value } };
    s.fromHost(response);
    expect(s.inner.postMessage).toHaveBeenLastCalledWith(
      { jsonrpc: '2.0', id: 1, result: { value: [1] } },
      '*',
    );
  });
  it('allows large host results without applying the smaller View request budget to them', () => {
    const s = setup();
    s.fromHost(resources);
    s.fromView(envelope('tools/call', { name: 'large' }, 1));
    const result = { jsonrpc: '2.0', id: 1, result: { text: 'a'.repeat(1024 * 1024) } };
    s.fromHost(result);
    expect(s.inner.postMessage).toHaveBeenCalledExactlyOnceWith(result, '*');
  });
  it('closes its document channel on pagehide and invalidates subsequent inner navigation', () => {
    const first = setup();
    first.fromHost(resources);
    first.emit('pagehide');
    expect(first.port.close).toHaveBeenCalledOnce();
    expect(first.frame.remove).toHaveBeenCalledOnce();
    first.fromHost(envelope('late/method'));
    first.fromView(envelope('late/method'));
    expect(first.port.postMessage).toHaveBeenCalledExactlyOnceWith(
      envelope('ui/notifications/sandbox-proxy-error'),
    );
    const second = setup();
    second.fromHost(resources);
    second.frameListeners.get('load')!();
    expect(second.port.close).not.toHaveBeenCalled();
    second.frameListeners.get('load')!();
    expect(second.port.close).toHaveBeenCalledOnce();
    expect(second.port.postMessage).toHaveBeenLastCalledWith(
      envelope('ui/notifications/sandbox-proxy-error'),
    );
  });
});
