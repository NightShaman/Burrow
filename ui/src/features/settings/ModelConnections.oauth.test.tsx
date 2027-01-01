import { waitFor, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SavedProvider } from '../../app/types';
import { ModelConnections } from './ModelConnections';
import { SettingsWorkspace, useSettingsDrafts } from './SettingsDrafts';

vi.mock('../../app/ConfirmDialog', () => ({ useConfirm: () => vi.fn() }));
afterEach(cleanup);

it('shows masked replacement tokens only for an edited OAuth Responses connection, clearing on switch and cancel', () => {
  const base: SavedProvider = {
    id: 'oauth',
    provider: 'OAuth account',
    apiType: 'openai-responses',
    url: 'https://example.test',
    apiKey: '',
    models: ['model'],
    auth: { provider: 'OpenAI' },
  };
  const key = { ...base, id: 'key', provider: 'Key account', auth: { type: 'api_key' } };
  render(
    <ModelConnections
      savedProviders={[base, key]}
      onModelConnectionsChanged={vi.fn().mockResolvedValue(undefined)}
      mcpConnections={null}
    />,
  );
  expect(screen.queryByLabelText('OpenAI ID token')).toBeNull();
  fireEvent.click(screen.getByText('Saved providers'));
  fireEvent.click(screen.getByRole('button', { name: /OAuth account.*1 model/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit connection' }));
  for (const label of ['OpenAI ID token', 'OpenAI access token', 'OpenAI refresh token']) {
    const input = screen.getByLabelText(label) as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('off');
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'draft-secret' } });
  }
  fireEvent.change(screen.getByLabelText('API type'), { target: { value: 'anthropic-messages' } });
  expect(screen.queryByLabelText('OpenAI ID token')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Key account.*1 model/ }));
  expect(screen.queryByLabelText('OpenAI ID token')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /OAuth account.*1 model/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit connection' }));
  expect((screen.getByLabelText('OpenAI access token') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('OpenAI ID token'), {
    target: { value: 'cancel-secret' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByLabelText('OpenAI ID token')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /OAuth account.*1 model/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit connection' }));
  expect((screen.getByLabelText('OpenAI ID token') as HTMLInputElement).value).toBe('');
});

it('sends only a refresh replacement through shared Save, never through Connect', async () => {
  const value = crypto.randomUUID();
  const requests: string[] = [];
  let exact = false;
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (path, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(path).endsWith('/discover')) {
      if (!JSON.stringify(body).includes(value) && !body.oauthTokens) requests.push('saved');
      return Response.json({
        models: [],
        discovery: { status: 'error', error: 'model_auth_refresh_failed:400' },
      });
    }
    exact =
      body.id === 'example' &&
      JSON.stringify(body.oauthTokens) === JSON.stringify({ refresh_token: value });
    requests.push('save');
    return Response.json({});
  });
  function Workspace() {
    const drafts = useSettingsDrafts();
    return (
      <>
        {drafts.actions}
        <SettingsWorkspace drafts={drafts} id="models">
          {() => (
            <ModelConnections
              savedProviders={[
                {
                  id: 'example',
                  provider: 'Example',
                  apiType: 'openai-responses',
                  url: 'https://example.test',
                  apiKey: '',
                  models: ['sample'],
                  oauthConfigured: true,
                },
              ]}
              onModelConnectionsChanged={async () => {}}
              mcpConnections={null}
            />
          )}
        </SettingsWorkspace>
      </>
    );
  }
  try {
    render(<Workspace />);
    fireEvent.click(screen.getByText('Example'));
    fireEvent.click(screen.getByText('Edit connection'));
    const input = screen.getByLabelText('OpenAI refresh token') as HTMLInputElement;
    fireEvent.change(input, { target: { value } });
    expect(screen.queryByText(/Connect ignores unsaved/) !== null).toBe(true);
    expect(screen.queryByText(/may not use the saved refresh token/) !== null).toBe(true);
    fireEvent.click(screen.getByText('Connect'));
    await waitFor(() =>
      expect(screen.queryByText(/Credential refresh failed/) !== null).toBe(true),
    );
    expect(input.value === value).toBe(true);
    fireEvent.click(screen.getByText('Save changes'));
    await waitFor(() => expect(requests).toEqual(['saved', 'save']));
    expect(exact).toBe(true);
  } finally {
    transport.mockRestore();
  }
});
