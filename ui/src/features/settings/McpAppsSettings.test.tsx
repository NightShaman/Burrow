import { useSettingsDrafts, SettingsWorkspace } from './SettingsDrafts';
import { within } from '@testing-library/react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { mcpAppsSettingsChanged } from '../../app/mcpAppsSettings';
import { UnsavedChangesProvider, useUnsavedNavigation } from '../../app/UnsavedChanges';
import { McpAppsSettings } from './McpAppsSettings';

vi.mock('../../app/api', () => ({
  api: vi.fn(),
  jsonMutation: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const response = (enabled = false) => ({
  ok: true as const,
  settings: { enabled, sandboxPort: null, sandboxPublicOrigin: null },
  effective: {
    status: 'error',
    sandboxPort: 4201,
    sandboxOrigin: 'http://localhost:4201',
    error: 'HTTPS requires a public origin',
  },
});

it('rejects malformed loads and retries, showing actual listener status and errors', async () => {
  vi.mocked(api).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(response());
  render(<McpAppsSettings />);
  await screen.findByRole('alert');
  fireEvent.click(screen.getByText('Retry loading'));
  await screen.findByText('Listener: Unavailable');
  expect(screen.getByText('HTTPS requires a public origin')).toBeTruthy();
  expect(screen.getByText(/Effective port: 4201/)).toBeTruthy();
});

it('isolates toggle from invalid drafts, retries failed writes, and only emits on success', async () => {
  vi.mocked(api)
    .mockResolvedValueOnce(response())
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(response(true));
  const event = vi.fn();
  window.addEventListener(mcpAppsSettingsChanged, event);
  render(<McpAppsSettings />);
  await screen.findByLabelText('Sandbox port');
  fireEvent.change(screen.getByLabelText('Sandbox port'), { target: { value: '70000' } });
  fireEvent.click(screen.getByLabelText('Enable MCP Apps'));
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  await screen.findByText(/offline/);
  expect(api).toHaveBeenLastCalledWith(
    '/api/settings/mcp-apps',
    expect.objectContaining({
      body: JSON.stringify({ enabled: true, sandboxPort: null, sandboxPublicOrigin: null }),
    }),
  );
  expect(event).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  await waitFor(() => expect(event).toHaveBeenCalledTimes(1));
  expect((screen.getByLabelText('Sandbox port') as HTMLInputElement).value).toBe('70000');
  expect((screen.getAllByText('Save changes')[1] as HTMLButtonElement).disabled).toBe(true);
  window.removeEventListener(mcpAppsSettingsChanged, event);
});

it('validates and preserves sandbox drafts on failure, then saves both fields', async () => {
  vi.mocked(api)
    .mockResolvedValueOnce(response())
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      ...response(),
      settings: { enabled: false, sandboxPort: 1234, sandboxPublicOrigin: 'https://example.com' },
    });
  render(<McpAppsSettings />);
  await screen.findByLabelText('Sandbox port');
  fireEvent.change(screen.getByLabelText('Sandbox port'), { target: { value: '1234' } });
  fireEvent.change(screen.getByLabelText('Sandbox public origin'), {
    target: { value: 'https://user@example.com/path' },
  });
  expect(screen.getByText(/Enter an absolute HTTP/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Sandbox public origin'), {
    target: { value: 'https://example.com' },
  });
  fireEvent.click(screen.getAllByText('Save changes')[1]);
  await screen.findByText(/Could not save MCP Apps settings/);
  await waitFor(() =>
    expect((screen.getByLabelText('Sandbox port') as HTMLInputElement).value).toBe('1234'),
  );
  fireEvent.click(screen.getAllByText('Save changes')[1]);
  await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
  expect(api).toHaveBeenLastCalledWith(
    '/api/settings/mcp-apps',
    expect.objectContaining({
      body: JSON.stringify({
        enabled: false,
        sandboxPort: 1234,
        sandboxPublicOrigin: 'https://example.com',
      }),
    }),
  );
});

it('guards navigation for drafts', async () => {
  vi.mocked(api).mockResolvedValue(response());
  function Leave() {
    const navigate = useUnsavedNavigation();
    return <button onClick={() => navigate(() => {})}>Leave</button>;
  }
  render(
    <UnsavedChangesProvider>
      <McpAppsSettings />
      <Leave />
    </UnsavedChangesProvider>,
  );
  await screen.findByLabelText('Sandbox port');
  fireEvent.change(screen.getByLabelText('Sandbox port'), { target: { value: '1234' } });
  fireEvent.click(screen.getByText('Leave'));
  expect(await screen.findByRole('alertdialog')).toBeTruthy();
});

it('ignores a write response after unmount', async () => {
  let resolve!: (value: unknown) => void;
  vi.mocked(api)
    .mockResolvedValueOnce(response())
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
  const event = vi.fn();
  window.addEventListener(mcpAppsSettingsChanged, event);
  const view = render(<McpAppsSettings />);
  await screen.findByLabelText('Enable MCP Apps');
  fireEvent.click(screen.getByLabelText('Enable MCP Apps'));
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  view.unmount();
  resolve(response(true));
  await Promise.resolve();
  expect(event).not.toHaveBeenCalled();
  window.removeEventListener(mcpAppsSettingsChanged, event);
});

it.each(['Stay', 'Discard', 'Save'] as const)(
  'handles guarded %s with real sandbox drafts',
  async (action) => {
    vi.mocked(api).mockImplementation(async (_path, init) =>
      init?.method === 'PUT'
        ? { ...response(), settings: JSON.parse(String(init.body)) }
        : response(),
    );
    const leave = vi.fn();
    function Leave() {
      const navigate = useUnsavedNavigation();
      return <button onClick={() => navigate(leave)}>Leave</button>;
    }
    render(
      <UnsavedChangesProvider>
        <McpAppsSettings />
        <Leave />
      </UnsavedChangesProvider>,
    );
    const port = (await screen.findByLabelText('Sandbox port')) as HTMLInputElement;
    fireEvent.change(port, { target: { value: '1234' } });
    fireEvent.click(screen.getByText('Leave'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: action }));
    if (action === 'Stay') {
      expect(port.value).toBe('1234');
      expect(leave).not.toHaveBeenCalled();
      expect(api).toHaveBeenCalledTimes(1);
    } else {
      await waitFor(() => expect(leave).toHaveBeenCalledOnce());
      expect(port.value).toBe(action === 'Save' ? '1234' : '');
      expect(api).toHaveBeenCalledTimes(action === 'Save' ? 2 : 1);
    }
  },
);
it('does not silently save a failed enable draft with the sandbox form', async () => {
  vi.mocked(api)
    .mockResolvedValueOnce(response())
    .mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(async (_path, init) => ({
      ...response(),
      settings: JSON.parse(String(init?.body)),
    }));
  render(<McpAppsSettings />);
  await screen.findByLabelText('Enable MCP Apps');
  fireEvent.click(screen.getByLabelText('Enable MCP Apps'));
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  await screen.findByRole('alert');
  fireEvent.change(screen.getByLabelText('Sandbox port'), { target: { value: '1234' } });
  fireEvent.click(screen.getAllByText('Save changes')[1]);
  await screen.findByText('Sandbox settings saved.');
  expect(JSON.parse(String(vi.mocked(api).mock.calls[2][1]?.body))).toEqual({
    enabled: false,
    sandboxPort: 1234,
    sandboxPublicOrigin: null,
  });
  expect((screen.getByLabelText('Enable MCP Apps') as HTMLInputElement).checked).toBe(true);
  expect(screen.getAllByText('Save changes')[0]).toBeTruthy();
});
it.each(['0', '65536', '-1', '1.2', '12e3'])(
  'rejects malformed port draft %s without a write',
  async (port) => {
    vi.mocked(api).mockResolvedValue(response());
    render(<McpAppsSettings />);
    fireEvent.change(await screen.findByLabelText('Sandbox port'), { target: { value: port } });
    expect((screen.getAllByText('Save changes')[1] as HTMLButtonElement).disabled).toBe(true);
    expect(api).toHaveBeenCalledTimes(1);
  },
);
it('canonicalizes an origin trailing slash and default port before the strict backend write', async () => {
  vi.mocked(api).mockImplementation(async (_path, init) =>
    init?.method === 'PUT'
      ? { ...response(), settings: JSON.parse(String(init.body)) }
      : response(),
  );
  render(<McpAppsSettings />);
  fireEvent.change(await screen.findByLabelText('Sandbox public origin'), {
    target: { value: 'https://sandbox.example.com:443/' },
  });
  fireEvent.click(screen.getAllByText('Save changes')[1]);
  await screen.findByText('Sandbox settings saved.');
  expect(JSON.parse(String(vi.mocked(api).mock.calls[1][1]?.body))).toEqual({
    enabled: false,
    sandboxPort: null,
    sandboxPublicOrigin: 'https://sandbox.example.com',
  });
});
function GlobalSettings() {
  const d = useSettingsDrafts();
  return (
    <>
      {d.actions}
      <SettingsWorkspace drafts={d} id="mcp">
        {() => <McpAppsSettings />}
      </SettingsWorkspace>
    </>
  );
}
it.each(['port', 'origin', 'enabled', 'transport', 'invalid', 'confirmed'])(
  'global MCP Apps receipt: %s',
  async (mode) => {
    const reply = {
      ...response(mode === 'enabled'),
      settings: {
        enabled: mode === 'enabled',
        sandboxPort: mode === 'port' ? 4300 : 4301,
        sandboxPublicOrigin: mode === 'origin' ? null : 'https://example.org/',
      },
    };
    vi.mocked(api).mockResolvedValueOnce(response());
    if (mode === 'transport') vi.mocked(api).mockRejectedValueOnce(new Error('offline'));
    else vi.mocked(api).mockResolvedValueOnce(reply);
    render(<GlobalSettings />);
    const port = await screen.findByLabelText<HTMLInputElement>('Sandbox port');
    const draft = mode === 'invalid' ? '70000' : '4301';
    fireEvent.change(port, { target: { value: draft } });
    fireEvent.change(screen.getByLabelText('Sandbox public origin'), {
      target: { value: ' https://EXAMPLE.ORG:443/ ' },
    });
    fireEvent.click(screen.getByText('Save changes'));
    const status =
      mode === 'invalid' ? 'Not attempted' : mode === 'confirmed' ? 'Acknowledged' : 'Unverified';
    await waitFor(() =>
      expect(document.body.textContent).toContain(status + ': MCP Apps settings.'),
    );
    expect(api).toHaveBeenCalledTimes(mode === 'invalid' ? 1 : 2);
    expect(port.value).toBe(draft);
    expect(document.body.textContent?.includes('Retrying may repeat')).toBe(
      status === 'Unverified',
    );
  },
);
it.each(['toggle', 'sandbox'])(
  'retains the direct %s draft when the server returns unchanged settings',
  async (mode) => {
    vi.mocked(api).mockResolvedValue(response());
    render(<McpAppsSettings />);
    const port = await screen.findByLabelText<HTMLInputElement>('Sandbox port');
    fireEvent.change(port, { target: { value: '1234' } });
    const toggle = screen.getByLabelText<HTMLInputElement>('Enable MCP Apps');
    fireEvent.click(toggle);
    fireEvent.click(screen.getAllByText('Save changes')[mode === 'toggle' ? 0 : 1]);
    await screen.findByText(/MCP Apps settings were not confirmed/);
    expect(toggle.checked).toBe(true);
    expect(port.value).toBe('1234');
  },
);
