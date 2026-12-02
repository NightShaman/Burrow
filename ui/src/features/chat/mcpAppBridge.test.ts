import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectMcpApp,
  mcpAppExternalUrl,
  mcpAppSandboxUrl,
  type McpAppResource,
} from './mcpAppBridge';

const resource: McpAppResource = {
  sandboxUrl: 'https://sandbox.example/app',
  html: '<!doctype html><html><body>App</body></html>',
  input: { city: 'Chicago' },
  result: {
    content: [{ type: 'text', text: '72°F' }],
    structuredContent: { temperature: 72 },
    _meta: { private: true },
  },
  tool: { name: 'weather', inputSchema: { type: 'object' } },
};
const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});
function setup(overrides: Partial<Parameters<typeof connectMcpApp>[0]> = {}) {
  const iframe = document.createElement('iframe');
  document.body.appendChild(iframe);
  const frame = iframe.contentWindow!;
  const post = vi.spyOn(frame, 'postMessage').mockImplementation(() => {});
  const rpc = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'refreshed' }] });
  const openLink = vi.fn().mockResolvedValue(undefined);
  const onReady = vi.fn();
  const onError = vi.fn();
  const onSize = vi.fn();
  const bridge = connectMcpApp({
    iframe,
    resource,
    hostContext: { theme: 'dark', containerDimensions: { width: 600, maxHeight: 720 } },
    rpc,
    openLink,
    onReady,
    onError,
    onSize,
    ...overrides,
  });
  disposers.push(bridge.dispose);
  const receive = (data: unknown, origin = 'https://sandbox.example', source: Window = frame) => {
    window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
  };
  const notification = (method: string, params = {}) => receive({ jsonrpc: '2.0', method, params });
  const request = (method: string, params = {}, id: string | number = 1) =>
    receive({ jsonrpc: '2.0', id, method, params });
  const initialize = () => {
    notification('ui/notifications/sandbox-proxy-ready');
    request('ui/initialize', {
      protocolVersion: '2026-01-26',
      appInfo: { name: 'Official-style App', version: '1' },
      appCapabilities: {},
    });
  };
  const ready = () => {
    initialize();
    notification('ui/notifications/initialized');
  };
  return {
    bridge,
    iframe,
    frame,
    post,
    receive,
    notification,
    request,
    initialize,
    ready,
    rpc,
    openLink,
    onReady,
    onError,
    onSize,
  };
}

describe('MCP App host boundary', () => {
  it('rejects same-origin, mixed-content, non-web and credential-bearing sandbox URLs', () => {
    for (const value of [
      'https://host.example/path',
      'http://sandbox.example',
      'data:text/html,bad',
      'javascript:alert(1)',
      'https://user:pass@sandbox.example',
    ])
      expect(() => mcpAppSandboxUrl(value, 'https://host.example/chat')).toThrow();
    expect(
      mcpAppSandboxUrl('https://sandbox.example/app', 'https://host.example/chat').origin,
    ).toBe('https://sandbox.example');
  });
  it('rejects unsafe external links', () => {
    for (const value of [
      'javascript:alert(1)',
      'data:text/html,bad',
      '/relative',
      'https://user:pass@example.com',
    ])
      expect(() => mcpAppExternalUrl(value)).toThrow();
    expect(mcpAppExternalUrl('https://example.com/docs')).toBe('https://example.com/docs');
  });
  it('accepts only the exact source window AND sandbox origin', () => {
    const s = setup();
    const message = { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' };
    s.receive(message, 'https://attacker.example');
    s.receive(message, 'https://sandbox.example', window);
    s.receive({ ...message, jsonrpc: '1.0' });
    expect(s.post).not.toHaveBeenCalled();
    s.receive(message);
    expect(s.post).toHaveBeenCalledOnce();
    expect(s.post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'ui/notifications/sandbox-resource-ready',
        params: expect.objectContaining({ html: resource.html, sandbox: 'allow-scripts' }),
      }),
      'https://sandbox.example',
    );
    s.receive(message);
    expect(s.post).toHaveBeenCalledOnce();
  });
  it('negotiates the stable protocol and waits for initialized before sending input/result exactly once', () => {
    const s = setup();
    s.initialize();
    const handshake = s.post.mock.calls[1][0];
    expect(handshake.result).toMatchObject({
      protocolVersion: '2026-01-26',
      hostCapabilities: { serverTools: {}, serverResources: {} },
      hostContext: {
        displayMode: 'inline',
        availableDisplayModes: ['inline'],
        toolInfo: { tool: resource.tool },
      },
    });
    expect(handshake.result.hostCapabilities).not.toHaveProperty('updateModelContext');
    expect(
      s.post.mock.calls.some(([message]) => message.method === 'ui/notifications/tool-input'),
    ).toBe(false);
    s.notification('ui/notifications/initialized');
    s.notification('ui/notifications/initialized');
    expect(s.onReady).toHaveBeenCalledOnce();
    expect(s.post.mock.calls.slice(2).map(([message]) => message.method)).toEqual([
      'ui/notifications/tool-input',
      'ui/notifications/tool-result',
    ]);
    expect(s.post.mock.calls[3][0].params).toEqual(resource.result);
  });
  it('does not dispatch tools before initialization or accept unsupported versions', () => {
    const s = setup();
    s.notification('ui/notifications/sandbox-proxy-ready');
    s.request('tools/call', { name: 'weather' });
    expect(s.rpc).not.toHaveBeenCalled();
    expect(s.post.mock.lastCall?.[0]).toMatchObject({ error: { code: -32000 } });
    s.request('ui/initialize', { protocolVersion: 'wrong', appInfo: {}, appCapabilities: {} });
    expect(s.post.mock.lastCall?.[0]).toMatchObject({ error: { code: -32602 } });
    s.notification('ui/notifications/initialized');
    expect(s.onReady).not.toHaveBeenCalled();
  });
  it('proxies only tools/call and resources/read, without replacing IDs or metadata', async () => {
    const s = setup();
    s.ready();
    const params = { name: 'refresh', arguments: { day: 2 }, _meta: { progressToken: 'test' } };
    s.request('tools/call', params, 'request-22');
    await vi.waitFor(() =>
      expect(s.post.mock.lastCall?.[0]).toMatchObject({
        id: 'request-22',
        result: { content: [{ text: 'refreshed' }] },
      }),
    );
    expect(s.rpc).toHaveBeenCalledWith('tools/call', params, expect.any(AbortSignal));
    s.request('resources/read', { uri: 'ui://weather/detail' }, 23);
    await vi.waitFor(() =>
      expect(s.rpc).toHaveBeenCalledWith(
        'resources/read',
        { uri: 'ui://weather/detail' },
        expect.any(AbortSignal),
      ),
    );
    for (const method of [
      'ui/message',
      'ui/update-model-context',
      'sampling/createMessage',
      'mcp_call',
    ])
      s.request(method);
    expect(s.post.mock.lastCall?.[0]).toMatchObject({ error: { code: -32601 } });
    expect(s.rpc).toHaveBeenCalledTimes(2);
  });
  it('isolates RPC errors, malformed/oversized messages and invalid tools', async () => {
    const s = setup({ rpc: vi.fn().mockRejectedValue(new Error('Tool access denied.')) });
    s.ready();
    s.request('tools/call', { name: 'denied' });
    await vi.waitFor(() =>
      expect(s.post.mock.lastCall?.[0]).toMatchObject({
        error: { message: 'Tool access denied.' },
      }),
    );
    s.request('tools/call', { name: 'x', arguments: { x: 'a'.repeat(262144) } });
    expect(s.post.mock.lastCall?.[0]).toMatchObject({ error: { code: -32602 } });
    s.request('tools/call');
    await vi.waitFor(() =>
      expect(s.post.mock.lastCall?.[0]).toMatchObject({
        error: { message: 'A tool name is required.' },
      }),
    );
    const count = s.post.mock.calls.length;
    s.receive({ jsonrpc: '2.0', method: 'tools/call', id: null, params: {} });
    s.receive({ jsonrpc: '2.0', method: 'tools/call', id: {}, params: {} });
    s.receive({ jsonrpc: '2.0', method: 'tools/call', id: 10, result: {}, params: {} });
    expect(s.post).toHaveBeenCalledTimes(count);
  });
  it('clamps hostile size notifications, keeps inline mode and updates host context', () => {
    const s = setup();
    s.ready();
    s.notification('ui/notifications/size-changed', { height: 999999 });
    s.notification('ui/notifications/size-changed', { height: -1 });
    s.notification('ui/notifications/size-changed', { height: Infinity });
    expect(s.onSize.mock.calls).toEqual([[720], [120]]);
    s.request('ui/request-display-mode', { mode: 'fullscreen' });
    expect(s.post.mock.lastCall?.[0]).toMatchObject({ result: { mode: 'inline' } });
    s.bridge.updateContext({ theme: 'light', containerDimensions: { width: 420, maxHeight: 720 } });
    expect(s.post.mock.lastCall?.[0]).toMatchObject({
      method: 'ui/notifications/host-context-changed',
      params: { theme: 'light' },
    });
  });
  it('opens only valid links through explicit host approval', async () => {
    const s = setup();
    s.ready();
    s.request('ui/open-link', { url: 'javascript:alert(1)' });
    await vi.waitFor(() =>
      expect(s.post.mock.lastCall?.[0]).toMatchObject({ error: { code: -32000 } }),
    );
    expect(s.openLink).not.toHaveBeenCalled();
    s.request('ui/open-link', { url: 'https://example.com/path' });
    await vi.waitFor(() => expect(s.openLink).toHaveBeenCalledWith('https://example.com/path'));
  });
  it('bounds outstanding calls and aborts them on teardown before removing listeners', async () => {
    const rpc = vi.fn().mockImplementation(() => new Promise(() => {}));
    const s = setup({ rpc });
    s.ready();
    for (let id = 0; id < 10; id++) s.request('tools/call', { name: 'slow' }, id);
    expect(rpc).toHaveBeenCalledTimes(8);
    const signal = rpc.mock.calls[0][2];
    s.bridge.dispose();
    expect(signal.aborted).toBe(true);
    expect(s.post.mock.lastCall?.[0]).toMatchObject({ method: 'ui/resource-teardown' });
    const count = s.post.mock.calls.length;
    s.request('tools/call', { name: 'after-close' }, 20);
    s.bridge.dispose();
    expect(s.post).toHaveBeenCalledTimes(count);
    expect(rpc).toHaveBeenCalledTimes(8);
  });
  it('surfaces a finite startup timeout and cancels it after successful initialization', () => {
    vi.useFakeTimers();
    const first = setup();
    vi.advanceTimersByTime(15000);
    expect(first.onError).toHaveBeenCalledWith('The App did not respond.');
    const second = setup();
    second.ready();
    vi.advanceTimersByTime(15000);
    expect(second.onError).not.toHaveBeenCalled();
  });
});

it('waits for the exact teardown response before resolving controlled close', async () => {
  const s = setup();
  s.ready();
  let done = false;
  const closing = s.bridge.close().then(() => {
    done = true;
  });
  await Promise.resolve();
  expect(done).toBe(false);
  s.receive({ jsonrpc: '2.0', id: 'burrow:teardown', result: {} }, 'https://attacker.example');
  await Promise.resolve();
  expect(done).toBe(false);
  s.receive({ jsonrpc: '2.0', id: 'burrow:teardown', result: {} });
  await closing;
  expect(done).toBe(true);
});

it('bounds teardown waiting and refuses new work during graceful close', async () => {
  vi.useFakeTimers();
  const s = setup();
  s.ready();
  let done = false;
  const closing = s.bridge.close().then(() => {
    done = true;
  });
  s.request('tools/call', { name: 'late' });
  expect(s.rpc).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(499);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await closing;
  expect(done).toBe(true);
});
