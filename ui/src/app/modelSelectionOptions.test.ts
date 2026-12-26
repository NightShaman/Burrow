import { describe, expect, it } from 'vitest';
import type { SavedProvider } from './types';
import {
  chatProvider,
  nativeThinkingOptions,
  selectableChatProviders,
  selectableConversationProviders,
  thinkingModeLabel,
} from './modelSelectionOptions';
const provider: SavedProvider = {
  id: 'native',
  provider: 'Native',
  apiType: 'anthropic-messages',
  url: '',
  apiKey: '',
  models: ['future-native'],
  modelEfforts: { 'future-native': ['low', 'high', 'xhigh'] },
  connectionModels: [
    {
      id: 'future-native',
      thinkingModes: ['default', 'adaptive', 'between_tools'],
      thinkingEfforts: {
        default: ['low', 'high', 'max'],
        adaptive: ['low', 'high', 'max'],
        between_tools: ['low', 'high'],
      },
    },
  ],
};
describe('native thinking projection', () => {
  it('uses projected modes and efforts without model-name inference or aliases', () => {
    const result = nativeThinkingOptions(provider, 'future-native', 'adaptive', 'max');
    expect(result.modes).toEqual(['default', 'adaptive', 'between_tools']);
    expect(result.efforts).toEqual(['off', 'low', 'high', 'max']);
    expect(result.issue).toBe('');
  });
  it('retains unsupported raw Off rather than selecting Default or Adaptive', () => {
    const result = nativeThinkingOptions(provider, 'future-native', null, 'off');
    expect(result.modeInvalid).toBe(true);
    expect(result.legacyLabel).toBe('Legacy · Off (unsupported)');
    expect(result.issue).toContain('Choose a thinking mode');
    expect(result.efforts).toEqual(['off']);
  });
  it('keeps legacy positive effort visible without offering new generic choices', () => {
    const result = nativeThinkingOptions(provider, 'future-native', null, 'xhigh');
    expect(result.legacyLabel).toBe('Legacy · Adaptive');
    expect(result.efforts).toEqual(['xhigh']);
  });
  it('does not convert incompatible saved effort on a mode change', () => {
    const result = nativeThinkingOptions(provider, 'future-native', 'between_tools', 'max');
    expect(result.effortInvalid).toBe(true);
    expect(result.efforts).toEqual(['off', 'low', 'high']);
    expect(result.issue).toContain('max');
  });
  it('explicit Default/Default is not legacy Off', () => {
    expect(nativeThinkingOptions(provider, 'future-native', 'default', 'off').issue).toBe('');
  });
  it('unknown model offers only explicit provider default, not guessed native modes', () => {
    expect(nativeThinkingOptions(provider, 'unrecognized', 'default', 'off').modes).toEqual([
      'default',
    ]);
  });
  it('retains unknown explicit values as invalid', () => {
    expect(nativeThinkingOptions(provider, 'future-native', 'other', 'ultra').issue).toContain(
      'thinking mode',
    );
  });
  it('labels native API values without changing them', () => {
    expect(thinkingModeLabel('enabled')).toBe('Manual');
    expect(thinkingModeLabel('between_tools')).toBe('No up-front thinking');
  });
});

it('validates retained manual budgets independently from unavailable native efforts', () => {
  const manual = {
    ...provider,
    connectionModels: [
      {
        id: 'future-native',
        thinkingModes: ['default', 'disabled', 'enabled'],
        thinkingEfforts: { default: [], disabled: [], enabled: [] },
      },
    ],
  };
  for (const effort of ['high', 'ultra'])
    expect(nativeThinkingOptions(manual, 'future-native', null, effort).issue).toBe('');
});
it('validates legacy adaptive aliases without silently converting their stored values', () => {
  expect(nativeThinkingOptions(provider, 'future-native', null, 'xhigh').effortInvalid).toBe(true);
  const result = nativeThinkingOptions(provider, 'future-native', null, 'ultra');
  expect(result.effortInvalid).toBe(false);
  expect(result.efforts).toEqual(['ultra']);
});

it('keeps a saved GIF-only model available without selecting it as a conversational default', () => {
  const gifProvider: SavedProvider = {
    id: 'compatible',
    provider: 'Compatible',
    apiType: 'openai-chat-completions',
    url: '',
    apiKey: '',
    models: ['gif-only'],
    connectionModels: [{ id: 'gif-only', discoveredOutput: ['gif'] }],
  };

  expect(
    chatProvider({ provider: '', modelConnectionId: gifProvider.id }, [gifProvider])?.models,
  ).toEqual(['gif-only']);
  expect(chatProvider({ provider: '' }, [gifProvider])).toBeUndefined();
  expect(selectableChatProviders([{ ...gifProvider, apiType: 'anthropic-messages' }])).toEqual([]);
});

it.each(['google-generative-language', 'google-gemini', 'gemini'])(
  'honors declared Google chat methods for %s without excluding legacy models',
  (apiType) => {
    const google = {
      ...provider,
      apiType,
      models: ['embed', 'empty', 'chat', 'manual'],
      connectionModels: [
        { id: 'embed', supportedGenerationMethods: ['embedContent'] },
        { id: 'empty', supportedGenerationMethods: [] },
        { id: 'chat', supportedGenerationMethods: ['countTokens', 'generateContent'] },
        { id: 'manual', manual: true },
      ],
    };
    expect(selectableChatProviders([google])[0]?.models).toEqual(['chat', 'manual']);
    expect(selectableChatProviders([{ ...google, models: ['embed', 'empty'] }])).toEqual([]);
  },
);

it('exposes only connected, discovered and still text-enabled ACP slugs to regular agents', () => {
  const valid = {
    id: 'Exact-v2.1',
    manual: false,
    selected: true,
    discoveredInput: ['text'] as ['text'],
    discoveredOutput: ['text'] as ['text'],
  };
  const connectionModels: NonNullable<SavedProvider['connectionModels']> = [
    valid,
    { ...valid, id: 'unselected', selected: false },
    { ...valid, id: 'manual', manual: true },
    { ...valid, id: 'label instead of slug' },
    { ...valid, id: 'missing', discoveredOutput: undefined },
    { ...valid, id: 'overridden', discoveredInput: ['image'], acceptedInput: ['text'] },
    { ...valid, id: 'restricted', acceptedOutput: ['image'] },
  ];
  const acp: SavedProvider = {
    id: 'personal',
    provider: 'Google',
    apiType: 'antigravity',
    authConfigured: true,
    auth: { type: 'oauth', provider: 'google-antigravity' },
    url: '',
    apiKey: '',
    models: [...connectionModels.map((m) => m.id), 'stale'],
    connectionModels,
  };
  const pool = [
    acp,
    { ...acp, id: 'offline', authConfigured: false },
    { ...acp, id: 'disabled', enabled: false },
    { ...acp, id: 'wrong', auth: { type: 'api_key' } },
    { ...acp, id: 'empty', connectionModels: [] },
  ];
  expect(selectableChatProviders(pool)).toEqual([{ ...acp, models: [valid.id] }]);
  const modAgent = { ownerModId: 'test', visibility: {}, capabilities: { a2a: true } };
  expect(selectableChatProviders(pool, { modAgent })).toEqual([]);
  expect(
    chatProvider({ modelConnectionId: 'personal', provider: 'Google', modAgent }, pool),
  ).toBeUndefined();
  expect(selectableConversationProviders(pool)).toEqual([]);
});
