import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, type ModelConnection } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { UnsavedChangesProvider } from '../../app/UnsavedChanges';
import { asSavedProvider } from '../../app/useRuntimeDashboard';
import { ChatModelSelector } from '../chat/ChatModelSelector';
import type { Agent } from '../../app/types';
import { ModelConnections } from './ModelConnections';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const request = vi.mocked(api);
const base = '/api/settings/model-connections';
const oauth = `${base}/antigravity-oauth`;
const discovered = [
  { id: 'catalog/text-primary', displayName: 'Discovered Chat', selected: true },
  { id: 'catalog/text-alternate', displayName: 'Discovered Alternate', selected: true },
];
const account = (id: string, provider: string): ModelConnection => ({
  id,
  provider,
  apiType: 'antigravity',
  baseUrl: '',
  apiKeyConfigured: false,
  authConfigured: true,
  auth: { type: 'oauth', provider: 'google-antigravity' },
  models: [],
});

afterEach(() => {
  cleanup();
  request.mockReset();
});

it('enrolls a named connection, discovers and saves real models, reconnects by ID, and deletes only that account', async () => {
  let connections = [account('existing', 'Google Personal')];
  const plans = new Map<string, { provider?: string; connectionId?: string }>();
  const payloads: Array<[string, string, unknown]> = [];
  request.mockImplementation(async (path, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    payloads.push([path, method, body]);
    if (path === base && method === 'GET') return { connections };
    if (path === `${oauth}/start` && method === 'POST') {
      const id = `attempt-${plans.size + 1}`;
      plans.set(id, body);
      return {
        ok: true,
        status: 'awaiting_code',
        id,
        authorizationUrl: 'https://example.invalid/auth',
      };
    }
    if (path.startsWith(oauth) && path.endsWith('/submit-code')) {
      const plan = plans.get(path.split('/').at(-2)!);
      const current = connections.find((connection) => connection.id === plan?.connectionId);
      const connection = current ?? account('work', plan!.provider!);
      if (!current) connections = [...connections, connection];
      return { ok: true, status: 'signed_in', connection };
    }
    if (path === `${base}/discover` && method === 'POST') return { models: discovered };
    if (path === base && method === 'POST') {
      connections = connections.map((connection) =>
        connection.id === body.id ? { ...connection, ...body } : connection,
      );
      return { ok: true };
    }
    if (path === `${base}/work` && method === 'DELETE') {
      connections = connections.filter((connection) => connection.id !== 'work');
      return { ok: true };
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  function Harness() {
    const [list, setList] = useState(connections);
    return (
      <ModelConnections
        savedProviders={list.map(asSavedProvider)}
        onModelConnectionsChanged={async () =>
          setList((await api<{ connections: ModelConnection[] }>(base)).connections)
        }
        mcpConnections={null}
      />
    );
  }
  render(
    <ConfirmProvider>
      <UnsavedChangesProvider>
        <Harness />
      </UnsavedChangesProvider>
    </ConfirmProvider>,
  );
  const button = (name: string) => screen.getByRole('button', { name });
  const authorize = async () => {
    const dialog = within(screen.getByRole('dialog', { name: 'Antigravity OAuth' }));
    expect(dialog.queryByRole('combobox')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Sign in with Google' }));
    fireEvent.change(await dialog.findByLabelText('Authorization code'), {
      target: { value: 'fixture-code' },
    });
    fireEvent.click(dialog.getByRole('button', { name: 'Submit code' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  };
  const google = () => button('Antigravity OAuthSign in with Google');
  expect(google().closest('.oauth-shortcuts')).toBe(
    button('OpenAI OAuthSign in with ChatGPT').closest('.oauth-shortcuts'),
  );
  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'Draft' } });
  fireEvent.click(google());
  fireEvent.click(button('Close OAuth dialog'));
  expect(screen.getByLabelText('Provider')).toHaveProperty('value', 'Draft');
  expect(screen.getByLabelText('API key')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: '  ' } });
  fireEvent.change(screen.getByLabelText('API type'), { target: { value: 'antigravity' } });
  expect(button('Connect')).toHaveProperty('disabled', true);
  expect(button('Save changes')).toHaveProperty('disabled', true);
  expect(google()).toHaveProperty('disabled', false);
  expect(button('OpenAI OAuthSign in with ChatGPT')).toBeTruthy();
  expect(screen.queryByLabelText('URL')).toBeNull();
  expect(screen.queryByLabelText('API key')).toBeNull();
  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: '  Google Work  ' } });
  fireEvent.click(google());
  await authorize();
  await screen.findByRole('heading', { name: 'Google Work' });
  expect(screen.getByRole('button', { name: /Google Personal.*Antigravity/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Google Work.*Antigravity/ })).toBeTruthy();
  const alternate = await screen.findByRole('checkbox', { name: 'Use Discovered Alternate' });
  expect(screen.queryByRole('button', { name: 'Add model' })).toBeNull();
  fireEvent.click(button('Edit connection'));
  fireEvent.click(alternate);
  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'Work Draft' } });
  fireEvent.click(button('Antigravity OAuthReconnect'));
  await authorize();
  expect(screen.getByLabelText('Provider')).toHaveProperty('value', 'Work Draft');
  expect(alternate).toHaveProperty('checked', false);
  fireEvent.click(button('Save changes'));
  await screen.findByRole('button', { name: /Work Draft.*1 model/ });
  fireEvent.click(button('Delete Work Draft'));
  const confirm = within(await screen.findByRole('alertdialog', { name: 'Delete provider?' }));
  fireEvent.click(confirm.getByRole('button', { name: 'Cancel' }));
  expect(payloads.some(([, method]) => method === 'DELETE')).toBe(false);
  fireEvent.click(button('Delete Work Draft'));
  fireEvent.click(
    within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete provider' }),
  );
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: /Work Draft.*Antigravity/ })).toBeNull(),
  );
  expect(screen.getByRole('button', { name: /Google Personal.*Antigravity/ })).toBeTruthy();
  expect(payloads.filter(([, method]) => method !== 'GET')).toEqual([
    [`${oauth}/start`, 'POST', { provider: 'Google Work' }],
    [`${oauth}/attempt-1/submit-code`, 'POST', { code: 'fixture-code' }],
    [
      `${base}/discover`,
      'POST',
      { id: 'work', provider: 'Google Work', apiType: 'antigravity', models: [] },
    ],
    [`${oauth}/start`, 'POST', { connectionId: 'work' }],
    [`${oauth}/attempt-2/submit-code`, 'POST', { code: 'fixture-code' }],
    [
      `${base}/discover`,
      'POST',
      {
        id: 'work',
        provider: 'Google Work',
        apiType: 'antigravity',
        models: [discovered[0], { ...discovered[1], selected: false }],
      },
    ],
    [
      base,
      'POST',
      {
        id: 'work',
        provider: 'Work Draft',
        apiType: 'antigravity',
        models: [discovered[0], { ...discovered[1], selected: false }],
      },
    ],
    [`${base}/work`, 'DELETE', null],
  ]);
  expect(payloads.some(([path]) => path === oauth)).toBe(false);
});

it('blocks a retained unavailable Antigravity chat choice and offers only eligible chat connections', () => {
  const shared = account('work', 'Google');
  const models = [
    ...discovered,
    { id: 'hidden', selected: false },
    { id: 'image-only', acceptedOutput: ['image'] as ['image'] },
  ];
  const selected = {
    id: 'agent',
    provider: 'Google',
    modelConnectionId: 'work',
    model: discovered[0].id,
  } as Agent;
  const update = vi.fn();
  const blocked = vi.fn();
  render(
    <ChatModelSelector
      selected={selected}
      savedProviders={[
        { ...shared, models },
        { ...shared, id: 'personal', models },
        { ...shared, id: 'offline', provider: 'Offline', authConfigured: false, models },
        {
          ...shared,
          id: 'chat',
          provider: 'Native Chat',
          apiType: 'openai-responses',
          models: [{ id: 'chat-model' }],
        },
      ].map(asSavedProvider)}
      updateAgent={update}
      onSelectionBlockedChange={blocked}
      sessions={[]}
      sessionId="default"
      onSessionChange={() => {}}
      onNewSession={() => {}}
      onNewNamedSession={() => {}}
      onCreateGroup={() => {}}
    />,
  );
  const provider = screen.getByRole('combobox', { name: 'Provider' });
  const model = screen.getByRole('combobox', { name: 'Model' });
  expect(
    within(provider)
      .getAllByRole('option')
      .map((option) => option.textContent),
  ).toEqual(['Unavailable · work', 'Native Chat']);
  expect((model as HTMLSelectElement).disabled).toBe(true);
  expect(blocked).toHaveBeenLastCalledWith(true);
  expect(update).not.toHaveBeenCalled();
  fireEvent.change(provider, { target: { value: 'chat' } });
  expect(update).toHaveBeenLastCalledWith(
    expect.objectContaining({ modelConnectionId: 'chat', model: 'chat-model' }),
  );
});

it('keeps unsaved model choices until explicit discard across the Antigravity boundary', async () => {
  request.mockResolvedValue({ models: discovered });
  render(
    <ConfirmProvider>
      <UnsavedChangesProvider>
        <ModelConnections
          mcpConnections={null}
          savedProviders={[]}
          onModelConnectionsChanged={async () => {}}
        />
      </UnsavedChangesProvider>
    </ConfirmProvider>,
  );
  const change = (name: string, value: string) =>
    fireEvent.change(screen.getByLabelText(name), { target: { value } });
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  change('Provider', 'Draft');
  change('URL', 'https://fixture.invalid');
  change('API key', 'fixture');
  click('Connect');
  const choice = await screen.findByLabelText('Use Discovered Chat');
  fireEvent.click(choice);
  expect(choice).toHaveProperty('checked', true);
  change('API type', 'antigravity');
  click('Cancel');
  expect(screen.getByLabelText('Use Discovered Chat')).toHaveProperty('checked', true);
  change('API type', 'antigravity');
  fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Discard'));
  await waitFor(() => expect(screen.queryByLabelText('API key')).toBeNull());
  change('API type', 'openai-chat-completions');
  click('Connect');
  expect(await screen.findByLabelText('Use Discovered Chat')).toHaveProperty('checked', false);
});
