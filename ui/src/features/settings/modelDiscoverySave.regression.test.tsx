import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type RuntimeModel } from '../../app/api';
import type { SavedProvider } from '../../app/types';
import { useModelConnectionEditor } from './useModelConnectionEditor';

vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
vi.mock('../../app/ConfirmDialog', () => ({ useConfirm: () => vi.fn() }));

const apiMock = vi.mocked(api);
const prior: RuntimeModel = {
  id: 'existing',
  selected: true,
  contextWindow: 8192,
  discoveredContextWindow: 32768,
  contextWindowOverride: 8192,
  contextWindowMode: 'manual',
  acceptedInput: ['text'],
  acceptedInputOverride: ['text'],
  discoveredInput: ['text', 'image'],
  acceptedOutput: ['gif'],
  acceptedOutputOverride: ['gif'],
  discoveredOutput: ['image'],
};
const provider: SavedProvider = {
  id: 'provider',
  provider: 'Example',
  apiType: 'openai-responses',
  url: 'https://example.test/v1',
  apiKey: '',
  models: ['existing'],
  connectionModels: [prior],
};

function editor() {
  const hook = renderHook(() =>
    useModelConnectionEditor({ onModelConnectionsChanged: vi.fn().mockResolvedValue(undefined) }),
  );
  act(() => hook.result.current.editProvider(provider));
  return hook;
}
function savedModels(): RuntimeModel[] {
  const writes = apiMock.mock.calls.filter(([path]) => path === '/api/settings/model-connections');
  expect(writes).toHaveLength(1);
  expect(writes[0][1]?.method).toBe('POST');
  return JSON.parse(writes[0][1]!.body as string).models;
}
function auto(editor: ReturnType<typeof useModelConnectionEditor>) {
  editor.setModelContextAuto('existing', true);
  editor.setModelInputAuto('existing', true);
  editor.setModelOutputAuto('existing', true);
}

describe('discovery → editor → serialized save contract', () => {
  beforeEach(() => vi.resetAllMocks());

  it.each([undefined, 65536])(
    'round-trips a successful snapshot and Auto replacements (discovered context=%s)',
    async (capacity) => {
      // Mock only the HTTP boundary, not modelConnectionsApi.discover or the editor.
      // JSON round-trip models the unknown fields actually absent from the response.
      const refreshed: RuntimeModel = {
        ...prior,
        discoverySnapshot: true,
        discoveredContextWindow: capacity,
        discoveredInput: ['image'],
        discoveredOutput: ['video'],
      };
      apiMock.mockResolvedValueOnce(JSON.parse(JSON.stringify({ models: [refreshed] })));
      apiMock.mockResolvedValueOnce({});
      const { result } = editor();
      await act(() => result.current.connect());
      expect(apiMock.mock.calls[0][0]).toBe('/api/settings/model-connections/discover');
      expect(result.current.availableModels[0].discoverySnapshot).toBe(true);
      act(() => {
        // Ordinary selection edits must not strip the transient receipt.
        result.current.toggleModel('existing');
        result.current.toggleModel('existing');
        auto(result.current);
      });
      await act(() => result.current.saveProvider());
      const [model] = savedModels();
      expect(model).toEqual({
        id: 'existing',
        selected: true,
        discoverySnapshot: true,
        contextWindowMode: 'auto',
        ...(capacity === undefined
          ? {}
          : { contextWindow: capacity, discoveredContextWindow: capacity }),
        acceptedInput: ['image'],
        discoveredInput: ['image'],
        acceptedOutput: ['video'],
        discoveredOutput: ['video'],
      });
      for (const field of [
        'contextWindowOverride',
        'acceptedInputOverride',
        'acceptedOutputOverride',
      ])
        expect(model).not.toHaveProperty(field);
      if (capacity === undefined) {
        expect(model).not.toHaveProperty('contextWindow');
        expect(model).not.toHaveProperty('discoveredContextWindow');
      }
    },
  );

  it('round-trips the receipt while retaining unchanged operator overrides', async () => {
    const refreshed: RuntimeModel = {
      ...prior,
      discoverySnapshot: true,
      discoveredContextWindow: 65536,
    };
    apiMock.mockResolvedValueOnce({ models: [refreshed] });
    apiMock.mockResolvedValueOnce({});
    const { result } = editor();
    await act(() => result.current.connect());
    await act(() => result.current.saveProvider());
    expect(savedModels()).toEqual([refreshed]);
  });

  it('serializes Auto clears on a saved connection without inventing a discovery receipt', async () => {
    apiMock.mockResolvedValue({});
    const { result } = editor();
    act(() => auto(result.current));
    await act(() => result.current.saveProvider());
    const [model] = savedModels();
    expect(model.contextWindowMode).toBe('auto');
    expect(model.contextWindow).toBe(32768);
    expect(model.acceptedInput).toEqual(['text', 'image']);
    expect(model.acceptedOutput).toEqual(['image']);
    for (const field of [
      'discoverySnapshot',
      'contextWindowOverride',
      'acceptedInputOverride',
      'acceptedOutputOverride',
    ])
      expect(model).not.toHaveProperty(field);
  });

  it('preserves prior facts and overrides without a receipt when discovery fails', async () => {
    apiMock.mockResolvedValueOnce({
      models: [prior],
      discovery: { status: 'manual_only', error: 'offline' },
    });
    apiMock.mockResolvedValueOnce({});
    const { result } = editor();
    await act(() => result.current.connect());
    expect(result.current.requestError).toContain('offline');
    await act(() => result.current.saveProvider());
    expect(savedModels()).toEqual([prior]);
    expect(savedModels()[0]).not.toHaveProperty('discoverySnapshot');
  });
});
