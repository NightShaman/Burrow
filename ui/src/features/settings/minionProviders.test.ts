import { expect, it } from 'vitest';
import type { ModelConnection } from '../../app/api';
import { minionProviders } from './minionProviders';
it('admits only enabled eligible native Google connections and enabled catalog model IDs', () => {
  const native = {
    id: 'google',
    provider: 'Google',
    apiType: 'google-generative-language',
    geminiEligible: true,
    enabled: true,
    models: [
      { id: 'gemini-latest', displayName: 'Gemini Latest' },
      { id: 'hidden', selected: false },
    ],
  };
  const connections = [
    native,
    { ...native, id: 'lb', apiType: 'google-lb' },
    { ...native, id: 'disabled', enabled: false },
    { ...native, id: 'unknown', geminiEligible: undefined },
    { ...native, id: 'ineligible', geminiEligible: false },
  ] as ModelConnection[];
  expect(minionProviders(connections, 'gemini')).toEqual([
    expect.objectContaining({
      id: 'google',
      models: ['gemini-latest'],
      modelLabels: expect.objectContaining({ 'gemini-latest': 'Gemini Latest' }),
    }),
  ]);
});

it('offers only enabled authenticated Antigravity connections with selected text models', () => {
  const native: ModelConnection = {
    id: 'ag',
    provider: 'Antigravity',
    apiType: 'antigravity',
    baseUrl: '',
    enabled: true,
    authConfigured: true,
    apiKeyConfigured: false,
    models: [
      {
        id: 'ag-latest',
        displayName: 'Antigravity Latest',
        selected: true,
        acceptedInput: ['text'],
      },
      {
        id: 'multimodal',
        selected: true,
        acceptedInput: ['text', 'image'],
        acceptedOutput: ['text'],
      },
      { id: 'legacy' },
      { id: 'unselected', selected: false, acceptedInput: ['text'] },
      { id: 'image-input', selected: true, discoveredInput: ['image'] },
      { id: 'image-output', selected: true, discoveredOutput: ['image'] },
      { id: 'text-disabled', selected: true, discoveredInput: ['text'], acceptedInput: [] },
    ],
  };
  expect(minionProviders([native], 'burrow')).toEqual([]);
  expect(
    minionProviders(
      [
        native,
        { ...native, id: 'other', apiType: 'google-generative-language' },
        { ...native, id: 'disabled', enabled: false },
        { ...native, id: 'signed-out', authConfigured: false },
        { ...native, id: 'missing-auth', authConfigured: undefined },
        { ...native, id: 'no-eligible-model', models: [{ id: 'off', selected: false }] },
      ],
      'antigravity',
    ),
  ).toEqual([
    expect.objectContaining({
      id: 'ag',
      models: ['ag-latest', 'multimodal', 'legacy'],
      modelLabels: expect.objectContaining({ 'ag-latest': 'Antigravity Latest' }),
    }),
  ]);
});
