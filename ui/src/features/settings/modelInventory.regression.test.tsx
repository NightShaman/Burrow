import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useRuntimeDashboard } from '../../app/useRuntimeDashboard';
import { api } from '../../app/api';
import { useModelConnectionEditor } from './useModelConnectionEditor';
vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
vi.mock('../../app/ConfirmDialog', () => ({ useConfirm: () => vi.fn() }));
it('FE009 preserves full unchecked and manual records through dashboard edit and save', async () => {
  const models = [
    { id: 'off', selected: false, discoveredContextWindow: 100, contextWindow: 100 },
    {
      id: 'manual',
      selected: true,
      manual: true,
      contextWindow: 42,
      contextWindowOverride: 42,
      acceptedInputOverride: [],
      acceptedOutputOverride: [],
    },
  ];
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/model-connections'
      ? {
          connections: [
            {
              id: 'p',
              provider: 'P',
              apiType: 'openai-responses',
              baseUrl: 'https://example.test',
              models,
            },
          ],
        }
      : ({} as any),
  );
  const runtimeProviders = { current: [] };
  const setAgents = vi.fn();
  const reportError = vi.fn();
  const dashboard = renderHook(() =>
    useRuntimeDashboard({ setAgents, runtimeProviders, reportError }),
  );
  await act(async () => {
    await dashboard.result.current.refreshModelConnections();
  });
  const saved = dashboard.result.current.savedProviders[0];
  expect(saved.models).toEqual(['manual']);
  const editor = renderHook(() =>
    useModelConnectionEditor({ onModelConnectionsChanged: vi.fn().mockResolvedValue(undefined) }),
  );
  act(() => editor.result.current.editProvider(saved));
  expect(editor.result.current.availableModels).toEqual(models);
  vi.mocked(api).mockResolvedValue({});
  await act(() => editor.result.current.saveProvider());
  const payload = JSON.parse(vi.mocked(api).mock.calls.at(-1)![1]!.body as string);
  expect(payload.models).toEqual(models);
  dashboard.unmount();
  editor.unmount();
});
it('FE010 API key authentication is not OAuth', async () => {
  const { isOpenAiOAuthConnection } = await import('../../app/useRuntimeDashboard');
  const setAgents = vi.fn(),
    reportError = vi.fn(),
    runtimeProviders = { current: [] };
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/model-connections'
      ? {
          connections: [
            {
              id: 'key',
              provider: 'OpenAI',
              apiType: 'openai-responses',
              baseUrl: 'https://example.test',
              authConfigured: true,
              auth: { type: 'api_key' },
              models: [{ id: 'm' }],
            },
          ],
        }
      : ({} as any),
  );
  const hook = renderHook(() => useRuntimeDashboard({ setAgents, reportError, runtimeProviders }));
  await act(async () => {
    await hook.result.current.refreshModelConnections();
  });
  expect(isOpenAiOAuthConnection(hook.result.current.savedProviders[0])).toBe(false);
  expect(isOpenAiOAuthConnection({ auth: { type: 'oauth' } })).toBe(true);
  expect(isOpenAiOAuthConnection({ authSource: 'openai-oauth' })).toBe(true);
  expect(isOpenAiOAuthConnection({})).toBe(false);
  hook.unmount();
});
it('preserves pool flags and compatible OAuth accounts with empty catalogs through refresh', async () => {
  const pool = {
    enabled: false,
    memberConnectionIds: ['oauth'],
    sticky: true,
    preferEarlierReset: false,
  };
  const connections = [
    {
      id: 'oauth',
      provider: 'Personal',
      apiType: 'openai-responses',
      baseUrl: 'https://example.test',
      auth: { type: 'oauth', provider: 'OpenAI' },
      models: [],
    },
    {
      id: 'lb',
      provider: 'OpenAI LB',
      apiType: 'openai-lb',
      pool,
      baseUrl: 'https://pool.invalid',
      models: [{ id: 'shared', selected: true }],
    },
  ];
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/model-connections' ? { connections } : ({} as any),
  );
  const options = { setAgents: vi.fn(), reportError: vi.fn(), runtimeProviders: { current: [] } };
  const hook = renderHook(() => useRuntimeDashboard(options));
  await act(async () => {
    await hook.result.current.refreshModelConnections();
  });
  expect(hook.result.current.savedProviders.map((p) => p.id)).toEqual(['oauth', 'lb']);
  expect(hook.result.current.savedProviders[1].pool).toEqual(pool);
  const { compatiblePoolMembers } = await import('./providerPools');
  expect(
    compatiblePoolMembers('openai-lb', hook.result.current.savedProviders).map((p) => p.id),
  ).toEqual(['oauth']);
  hook.unmount();
});

it('resolves explicitly saved Antigravity connections without selecting a default or matching by label', async () => {
  const antigravity = {
    id: 'ag',
    provider: 'Google Work',
    apiType: 'antigravity',
    baseUrl: '',
    authConfigured: true,
    auth: { type: 'oauth', provider: 'google-antigravity' },
    models: [
      {
        id: 'ag-model',
        selected: true,
        manual: false,
        discoveredInput: ['text'],
        discoveredOutput: ['text'],
      },
    ],
  };
  const regular = {
    ...antigravity,
    id: 'regular',
    provider: 'Ordinary Chat',
    apiType: 'openai-responses',
    models: [{ id: 'regular-model', selected: true }],
  };
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/model-connections'
      ? { connections: [antigravity, regular] }
      : ({} as any),
  );
  const runtimeProviders = { current: [] };
  const options = { setAgents: vi.fn(), reportError: vi.fn(), runtimeProviders };
  const hook = renderHook(() => useRuntimeDashboard(options));
  await act(async () => {
    await hook.result.current.refreshModelConnections();
  });
  const { savedProviders } = hook.result.current;
  expect(savedProviders[0]).toMatchObject({
    id: 'ag',
    models: ['ag-model'],
    connectionModels: antigravity.models,
  });
  expect(runtimeProviders.current).toEqual([
    expect.objectContaining({ id: 'ag' }),
    expect.objectContaining({ id: 'regular' }),
  ]);
  const { chatProvider } = await import('../../app/modelSelectionOptions');
  expect(chatProvider({ modelConnectionId: 'regular', provider: '' }, savedProviders)?.id).toBe(
    'regular',
  );
  expect(
    chatProvider({ modelConnectionId: 'ag', provider: 'Google Work' }, savedProviders)?.id,
  ).toBe('ag');
  expect(chatProvider({ provider: 'Google Work' }, savedProviders)).toBeUndefined();
  expect(chatProvider({ provider: '' }, savedProviders)).toBeUndefined();
  hook.unmount();
});
