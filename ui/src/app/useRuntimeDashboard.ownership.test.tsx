import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { api } from './api';
import { useRuntimeDashboard } from './useRuntimeDashboard';
vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  api: vi.fn(),
}));
it('hydrates local providers and operator identity through local endpoints only', async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/model-connections'
      ? {
          connections: [
            {
              id: 'local',
              provider: 'openai',
              apiType: 'openai',
              baseUrl: 'https://provider.invalid',
              models: [{ id: 'm', selected: true }],
            },
          ],
        }
      : path === '/api/settings/identities'
        ? { operator: { name: 'Rob', avatar: 'R' } }
        : { accounts: [] },
  );
  const runtimeProviders = { current: [] as any[] };
  const setAgents = vi.fn();
  const reportError = vi.fn();
  const { result } = renderHook(() =>
    useRuntimeDashboard({ runtimeProviders, setAgents, reportError }),
  );
  await waitFor(() => expect(result.current.savedProviders[0]?.id).toBe('local'));
  expect(result.current.operatorProfile.name).toBe('Rob');
  expect(
    vi
      .mocked(api)
      .mock.calls.every(([path]) => typeof path === 'string' && path.startsWith('/api/')),
  ).toBe(true);
});

it('exposes automatic pool union catalogs alongside direct accounts to normal model pickers', async () => {
  const connections = [
    {
      id: 'direct',
      provider: 'Personal',
      apiType: 'openai-responses',
      baseUrl: 'https://example.invalid',
      models: [{ id: 'gpt-5.5', selected: true }],
    },
    {
      id: 'pool',
      provider: 'Daily drivers',
      apiType: 'openai-lb',
      pool: { enabled: true, memberConnectionIds: ['direct', 'other'] },
      models: [
        { id: 'gpt-5.5', selected: true },
        { id: 'gpt-5.6', selected: true },
      ],
    },
    {
      id: 'second-pool',
      provider: 'Overflow',
      apiType: 'anthropic-lb',
      pool: { enabled: true, memberConnectionIds: ['claude'] },
      models: [{ id: 'claude-sonnet-4-6', selected: true }],
    },
  ];
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/model-connections'
      ? { connections }
      : path === '/api/settings/identities'
        ? { operator: { name: 'Rob', avatar: 'R' } }
        : { accounts: [] },
  );
  const runtimeProviders = { current: [] as any[] };
  const setAgents = vi.fn();
  const reportError = vi.fn();
  const { unmount } = renderHook(() =>
    useRuntimeDashboard({ runtimeProviders, setAgents, reportError }),
  );
  await waitFor(() => expect(runtimeProviders.current).toHaveLength(3));
  expect(runtimeProviders.current.map((p) => [p.id, p.models])).toEqual([
    ['direct', ['gpt-5.5']],
    ['pool', ['gpt-5.5', 'gpt-5.6']],
    ['second-pool', ['claude-sonnet-4-6']],
  ]);
  unmount();
});

it('does not poll an external account inventory on mount or after the old refresh interval', async () => {
  vi.mocked(api).mockClear();
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/model-connections'
      ? { connections: [] }
      : { operator: { name: 'Operator', avatar: 'OP' } },
  );
  const options = { runtimeProviders: { current: [] }, setAgents: vi.fn(), reportError: vi.fn() };
  const hook = renderHook(() => useRuntimeDashboard(options));
  await waitFor(() => expect(hook.result.current.modelConnectionsLoaded).toBe(true));
  vi.mocked(api).mockClear();
  hook.unmount();
  vi.useFakeTimers();
  try {
    const mounted = renderHook(() => useRuntimeDashboard(options));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(
      vi
        .mocked(api)
        .mock.calls.map(([path]) => path)
        .sort(),
    ).toEqual(['/api/settings/identities', '/api/settings/model-connections']);
    mounted.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it.each([undefined, false, true])(
  'hydrates auto-use reset policy %s from the connection inventory',
  async (policy) => {
    vi.mocked(api).mockImplementation(async (path) =>
      path === '/api/settings/model-connections'
        ? {
            connections: [
              {
                id: 'oauth-reset',
                provider: 'Personal ChatGPT',
                apiType: 'openai-responses',
                baseUrl: 'https://chatgpt.com/backend-api',
                models: [{ id: 'm', selected: true }],
                auth: { type: 'oauth', provider: 'openai' },
                ...(policy === undefined ? {} : { autoUseExpiringResets: policy }),
              },
            ],
          }
        : { operator: { name: 'Operator', avatar: 'OP' } },
    );
    const runtimeProviders = { current: [] as any[] };
    const options = { runtimeProviders, setAgents: vi.fn(), reportError: vi.fn() };
    const hook = renderHook(() => useRuntimeDashboard(options));
    await waitFor(() => expect(hook.result.current.savedProviders[0]?.id).toBe('oauth-reset'));
    expect(hook.result.current.savedProviders[0].autoUseExpiringResets).toBe(policy === true);
    expect(runtimeProviders.current[0].autoUseExpiringResets).toBe(policy === true);
    hook.unmount();
  },
);

it('keeps supported explicit generation choices in the chat catalog, behind text choices', async () => {
  const base = {
    provider: 'Fixture',
    apiType: 'openai-chat-completions',
    baseUrl: '',
    apiKeyConfigured: true,
  };
  const models = [
    { id: 'old-text', selected: false },
    { id: 'art', acceptedOutput: ['image'], discoveredOutput: ['text'] },
    { id: 'vision-only', acceptedInput: ['image'], discoveredInput: ['text'] },
    { id: 'audio', discoveredOutput: ['audio'] },
    { id: 'video', discoveredOutput: ['video'] },
    { id: 'legacy-text' },
    { id: 'text-with-vision', acceptedInput: ['text', 'image'], acceptedOutput: ['text'] },
  ];
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/model-connections'
      ? {
          connections: [
            { ...base, id: 'mixed', models },
            { ...base, id: 'only-art', models: [models[1]] },
            {
              ...base,
              id: 'native-media',
              apiType: 'google-generative-language',
              models: [models[1]],
            },
            { ...base, id: 'disabled', enabled: false, models: [models[4]] },
            { ...base, id: 'disabled-pool', pool: { enabled: false }, models: [models[4]] },
          ],
        }
      : { operator: { name: 'Operator', avatar: 'OP' } },
  );
  const runtimeProviders = { current: [] as import('./types').SavedProvider[] };
  const setAgents = vi.fn();
  const reportError = vi.fn();
  const { result } = renderHook(() =>
    useRuntimeDashboard({ runtimeProviders, setAgents, reportError }),
  );
  await waitFor(() => expect(result.current.modelConnectionsLoaded).toBe(true));
  expect(runtimeProviders.current.map(({ id, models }) => [id, models])).toEqual([
    ['mixed', ['legacy-text', 'text-with-vision', 'art', 'audio']],
    ['only-art', ['art']],
  ]);
  expect(result.current.savedProviders[0].models).toEqual([
    'art',
    'vision-only',
    'audio',
    'video',
    'legacy-text',
    'text-with-vision',
  ]);
});
