import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { callMcpApp, loadMcpApp, mcpAppDescriptor } from './mcpApps';
vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
beforeEach(() => vi.mocked(api).mockReset());
afterEach(() => vi.restoreAllMocks());
const resource = {
  mimeType: 'text/html;profile=mcp-app',
  sandboxUrl: 'http://sandbox.localhost:4201/_burrow/mcp-app-sandbox/' + 'a'.repeat(43),
  bootstrapId: 'b'.repeat(43),
  html: '<!doctype html><html></html>',
  tool: { name: 'weather' },
  input: {},
  result: { content: [] },
  ui: { csp: { connectDomains: [] } },
};
it('accepts only explicit bounded Core descriptors, stripping unexpected transcript payloads', () => {
  expect(
    mcpAppDescriptor({
      appId: 'id',
      resourceUri: 'ui://weather',
      title: 'Weather',
      html: '<script>bad()</script>',
      token: 'secret',
    }),
  ).toEqual({ appId: 'id', resourceUri: 'ui://weather', title: 'Weather' });
  for (const bad of [
    undefined,
    'ui://weather',
    [],
    {},
    { appId: 'id', resourceUri: 'https://external' },
    { appId: 'a'.repeat(257), resourceUri: 'ui://weather' },
  ])
    expect(mcpAppDescriptor(bad)).toBeUndefined();
});
it('loads resource through the authenticated Core API with opaque ID encoded', async () => {
  vi.mocked(api).mockResolvedValue({ app: resource });
  const signal = new AbortController().signal;
  expect(await loadMcpApp('a/b', signal)).toEqual(resource);
  expect(api).toHaveBeenCalledWith('/api/mcp/apps/a%2Fb/resource', { signal });
});
it.each([
  { ...resource, mimeType: 'text/html' },
  { ...resource, html: null },
  { ...resource, html: 'a'.repeat(2097153) },
  { ...resource, sandboxUrl: window.location.href },
  {
    ...resource,
    sandboxUrl: window.location.origin + '/_burrow/mcp-app-sandbox/' + 'a'.repeat(43),
  },
  { ...resource, bootstrapId: 'wrong' },
  { ...resource, sandboxUrl: undefined },
  { ...resource, bootstrapId: undefined },
  { ...resource, result: {} },
  { ...resource, tool: null },
  { ...resource, input: [] },
])('fails closed on invalid App resources', async (app) => {
  vi.mocked(api).mockResolvedValue({ app });
  await expect(loadMcpApp('id', new AbortController().signal)).rejects.toThrow();
});
it('forwards App RPC through Core only, retaining method and params with cancellation', async () => {
  vi.mocked(api).mockResolvedValue({ result: { content: [], isError: true, _meta: { x: 1 } } });
  const signal = new AbortController().signal;
  const params = { name: 'refresh', arguments: { city: 'Chicago' } };
  expect(await callMcpApp('a/b', 'tools/call', params, signal)).toEqual({
    content: [],
    isError: true,
    _meta: { x: 1 },
  });
  const [path, init] = vi.mocked(api).mock.calls[0];
  expect(path).toBe('/api/mcp/apps/a%2Fb/rpc');
  expect(init?.method).toBe('POST');
  expect(init?.signal).toBe(signal);
  expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
  expect(JSON.parse(String(init?.body))).toEqual({ method: 'tools/call', params });
});
it('projects the official SDK tool progress envelope into the strict Core REST schema', async () => {
  vi.mocked(api).mockResolvedValue({ result: { content: [] } });
  // App.callServerTool supplies progress metadata even without a caller callback.
  const params = Object.freeze({
    name: 'get-time',
    arguments: Object.freeze({}),
    _meta: Object.freeze({ progressToken: 1 }),
  });
  await callMcpApp('id', 'tools/call', params, new AbortController().signal);
  expect(JSON.parse(String(vi.mocked(api).mock.calls[0][1]?.body))).toEqual({
    method: 'tools/call',
    params: { name: 'get-time', arguments: {} },
  });
  expect(params._meta).toEqual({ progressToken: 1 });
});
it.each([undefined, { payload: { _meta: { applicationData: true }, uri: 'app-data' } }])(
  'preserves optional tool arguments without forwarding protocol or routing fields: %j',
  async (args) => {
    vi.mocked(api).mockResolvedValue({ result: { content: [] } });
    const params = {
      name: 'refresh',
      ...(args === undefined ? {} : { arguments: args }),
      _meta: { progressToken: 'sdk-progress' },
      uri: 'ui://not-a-tool-field',
      agentId: 'not-routing-authority',
      connectionId: 'not-routing-authority',
    };
    await callMcpApp('id', 'tools/call', params, new AbortController().signal);
    expect(JSON.parse(String(vi.mocked(api).mock.calls[0][1]?.body))).toEqual({
      method: 'tools/call',
      params: { name: 'refresh', ...(args === undefined ? {} : { arguments: args }) },
    });
  },
);
it('projects SDK resource metadata into the URI-only Core REST schema', async () => {
  vi.mocked(api).mockResolvedValue({ result: { contents: [] } });
  const params = Object.freeze({
    uri: 'ui://get-time/mcp-app.html',
    _meta: Object.freeze({ progressToken: 2 }),
    name: 'not-a-resource-field',
    arguments: Object.freeze({}),
    agentId: 'not-routing-authority',
    connectionId: 'not-routing-authority',
  });
  await callMcpApp('id', 'resources/read', params, new AbortController().signal);
  expect(JSON.parse(String(vi.mocked(api).mock.calls[0][1]?.body))).toEqual({
    method: 'resources/read',
    params: { uri: 'ui://get-time/mcp-app.html' },
  });
  expect(params._meta).toEqual({ progressToken: 2 });
});
it('does not synthesize successful RPC outcomes for empty server responses', async () => {
  vi.mocked(api).mockResolvedValue({});
  await expect(
    callMcpApp('id', 'resources/read', { uri: 'x' }, new AbortController().signal),
  ).rejects.toThrow('invalid response');
});
