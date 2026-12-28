import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { ReportingSettings } from './ReportingSettings';

vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const apiMock = vi.mocked(api);
afterEach(cleanup);
const listener = {
  enabled: false,
  listenAddress: '127.0.0.1',
  port: 5432,
  allowedNetworks: [],
  certFile: null,
  keyFile: null,
};
const username = 'burrow_report_metrics';
const data = {
  ok: true,
  mode: 'managed',
  listener,
  roles: [{ username, login: true }],
  restartRequired: false,
  views: ['tasks'],
};
function mount(mode = 'managed', overrides = {}) {
  apiMock.mockReset().mockResolvedValue({ ...data, mode, ...overrides });
  render(
    <ConfirmProvider>
      <ReportingSettings />
    </ConfirmProvider>,
  );
}
it.each([false, true])('allows blank networks (previously restricted: %s)', async (restricted) => {
  mount('managed', { listener: restricted ? enabledListener : listener });
  const toggle = await screen.findByRole('checkbox');
  if (restricted)
    fireEvent.change(screen.getByLabelText(/Allowed networks/), { target: { value: '' } });
  else fireEvent.click(toggle);
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/Listener saved/);
  expect(JSON.parse(String(apiMock.mock.calls.at(-1)?.[1]?.body))).toEqual({
    ...listener,
    enabled: true,
  });
});
it('submits full listener and shows restart only when requested', async () => {
  mount();
  fireEvent.click(await screen.findByRole('checkbox'));
  const save = screen.getByText('Save changes');
  const address = screen.getByLabelText(/Listen address/);
  fireEvent.change(address, { target: { value: '' } });
  fireEvent.click(save);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(apiMock).toHaveBeenCalledTimes(1);
  fireEvent.change(address, { target: { value: listener.listenAddress } });
  for (const [label, value] of [
    [/Allowed networks/, '192.0.2.0/24\n::1/128'],
    [/TLS certificate/, '/cert'],
    [/TLS private/, '/key'],
  ] as const)
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  apiMock.mockResolvedValueOnce({ ok: false, error: 'Invalid network' });
  fireEvent.click(save);
  await screen.findByText('Invalid network');
  apiMock.mockResolvedValueOnce({ ok: true, restartRequired: true });
  fireEvent.click(save);
  await screen.findByText(/Restart managed/);
  expect(JSON.parse(String(apiMock.mock.calls.at(-1)?.[1]?.body))).toEqual({
    ...listener,
    enabled: true,
    allowedNetworks: ['192.0.2.0/24', '::1/128'],
    certFile: '/cert',
    keyFile: '/key',
  });
});
it('keeps both external sections read-only', async () => {
  mount('external');
  expect(await screen.findAllByText(/database administrator/)).toHaveLength(2);
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(screen.queryByRole('checkbox')).toBeNull();
});
it.each(['create', 'rotate', 'revoke'])(
  'handles %s with correct account suffix and secret lifetime',
  async (action) => {
    mount();
    await screen.findByText(username);
    apiMock.mockResolvedValueOnce({
      ok: true,
      username,
      ...(action === 'revoke' ? {} : { password: 'only-once' }),
    });
    if (action === 'create') {
      const field = screen.getByLabelText('Account name');
      fireEvent.change(field, { target: { value: 'Bad' } });
      fireEvent.click(screen.getByText('Create account'));
      await screen.findByRole('alert');
      expect(apiMock).toHaveBeenCalledTimes(1);
      fireEvent.change(field, { target: { value: 'metrics' } });
      fireEvent.click(screen.getByText('Create account'));
    } else {
      fireEvent.click(screen.getByText(action === 'rotate' ? 'Rotate' : 'Revoke'));
      fireEvent.click(
        await screen.findByText(action === 'rotate' ? 'Rotate password' : 'Revoke access'),
      );
    }
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(3));
    expect(apiMock.mock.calls[1][0]).toBe('/api/settings/sql-reporting/accounts');
    expect(JSON.parse(String(apiMock.mock.calls[1][1]?.body))).toEqual({ action, name: 'metrics' });
    if (action !== 'revoke') {
      await screen.findByDisplayValue('only-once');
      fireEvent.click(screen.getByText('Done'));
    }
    expect(screen.queryByDisplayValue('only-once')).toBeNull();
  },
);
it('saves edited networks even when toggled back off', async () => {
  mount();
  const toggle = await screen.findByRole('checkbox');
  fireEvent.click(toggle);
  fireEvent.change(screen.getByLabelText(/Allowed networks/), {
    target: { value: '192.0.2.0/24' },
  });
  fireEvent.click(toggle);
  fireEvent.click(screen.getByText('Save changes'));
  expect(screen.getByText('Save changes')).toHaveProperty('disabled', true);
  await screen.findByText(/Listener saved/);
  expect(JSON.parse(String(apiMock.mock.calls.at(-1)?.[1]?.body))).toEqual({
    ...listener,
    allowedNetworks: ['192.0.2.0/24'],
  });
  expect((screen.getByText('Save changes') as HTMLButtonElement).disabled).toBe(true);
});

it.each([
  ['managed', 'reporting', 'tasks'],
  ['managed', undefined, 'tasks'],
  ['external', 'analytics', 'reporting_tasks'],
] as const)('shows actual %s view names in schema %s', async (mode, viewSchema, view) => {
  mount(mode, { viewSchema, views: [view] });
  fireEvent.click(await screen.findByText('Reporting views'));
  await screen.findByText(viewSchema ?? 'reporting');
  expect(screen.getByRole('listitem').textContent).toBe(view);
});
const enabledListener = { ...listener, enabled: true, allowedNetworks: ['192.0.2.0/24'] };
it.each([/TLS certificate/, /TLS private/])(
  'rejects a lone %s and allows both paths blank',
  async (label) => {
    mount('managed', { listener: { ...enabledListener, enabled: false } });
    fireEvent.click(await screen.findByRole('checkbox'));
    const input = screen.getByLabelText(label);
    fireEvent.change(input, { target: { value: '/path' } });
    const save = screen.getByText('Save changes');
    fireEvent.click(save);
    expect((await screen.findByRole('alert')).textContent).toMatch(/both TLS paths/);
    expect(apiMock).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: '  ' } });
    fireEvent.click(save);
    await screen.findByText(/Listener saved/);
    expect(JSON.parse(String(apiMock.mock.calls[1][1]?.body))).toEqual(enabledListener);
  },
);
it('preserves existing TLS when changing the listen IP', async () => {
  const tls = { ...enabledListener, certFile: '/cert', keyFile: '/key' };
  mount('managed', { listener: tls });
  fireEvent.change(await screen.findByLabelText(/Listen address/), {
    target: { value: '192.0.2.1' },
  });
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/Listener saved/);
  expect(JSON.parse(String(apiMock.mock.calls[1][1]?.body))).toEqual({
    ...tls,
    listenAddress: '192.0.2.1',
  });
});
