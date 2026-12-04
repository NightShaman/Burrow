import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { AntigravitySignIn } from './AntigravitySignIn';

vi.mock('../../app/api', () => ({ api: vi.fn() }));
const request = vi.mocked(api);
const base = '/api/settings/minion-settings/antigravity-oauth';
const started = {
  ok: true,
  status: 'awaiting_code',
  id: 'fixture/id',
  authorizationUrl: 'https://example.invalid/oauth-fixture',
};
const mockStatus = (status = 'not_configured') =>
  request.mockResolvedValueOnce({ ok: true, status });

afterEach(() => {
  cleanup();
  request.mockReset();
});

async function open() {
  const opener = await screen.findByRole('button', { name: 'Sign in with Google' });
  opener.focus();
  fireEvent.click(opener);
  return opener;
}

it.each([
  ['cli_unavailable', 'Antigravity CLI unavailable on this runtime'],
  ['signed_in', 'Signed in with Google'],
])('reports %s without offering an OAuth start', async (status, label) => {
  mockStatus(status);
  render(<AntigravitySignIn />);
  expect(await screen.findByText(label)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it('submits a trimmed code, hides server diagnostics, and updates status on success', async () => {
  mockStatus()
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(new Error('sensitive fixture diagnostic'))
    .mockResolvedValueOnce({ ok: true, status: 'signed_in' });
  render(<AntigravitySignIn />);
  await open();
  const link = await screen.findByRole('link', { name: 'Open Google sign-in' });
  expect(link.getAttribute('href')).toBe(started.authorizationUrl);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noreferrer');
  const code = screen.getByLabelText('Authorization code');
  const submit = screen.getByRole('button', { name: 'Submit code' });
  expect(submit).toHaveProperty('disabled', true);
  fireEvent.change(code, { target: { value: '  rejected-fixture  ' } });
  fireEvent.click(submit);
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    'Could not confirm sign-in. Check the code or start again.',
  );
  expect(code).toHaveProperty('value', '');
  expect(request.mock.calls[2][0]).toBe(`${base}/fixture%2Fid/submit-code`);
  expect(request.mock.calls[2][1]?.body).toBe(JSON.stringify({ code: 'rejected-fixture' }));
  fireEvent.change(code, { target: { value: 'accepted-fixture' } });
  fireEvent.click(submit);
  expect(await screen.findByText('Signed in with Google')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(request.mock.calls.some(([path]) => path.endsWith('/cancel'))).toBe(false);
});

it('cancels on Escape, clears the dialog, and restores focus to the opener', async () => {
  mockStatus().mockResolvedValueOnce(started).mockResolvedValueOnce({ ok: true });
  render(<AntigravitySignIn />);
  const opener = await open();
  await screen.findByLabelText('Authorization code');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(request.mock.calls[2]).toEqual([
    `${base}/fixture%2Fid/cancel`,
    expect.objectContaining({ method: 'POST' }),
  ]);
  expect(document.activeElement).toBe(opener);
});

it('cancels a CLI attempt that arrives after the dialog closes', async () => {
  let resolveStart!: (response: typeof started) => void;
  mockStatus()
    .mockImplementationOnce(() => new Promise((resolve) => (resolveStart = resolve)))
    .mockResolvedValueOnce(undefined);
  render(<AntigravitySignIn />);
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Close Google sign-in' }));
  await act(() => resolveStart(started));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(request.mock.calls[2]?.[0]).toBe(`${base}/fixture%2Fid/cancel`);
});

it('closes and restores focus when the CLI attempt has already ended', async () => {
  mockStatus()
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(
      Object.assign(new Error('attempt ended'), {
        status: 404,
        code: 'antigravity_oauth_login_not_found',
      }),
    );
  render(<AntigravitySignIn />);
  const opener = await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(opener);
});

it('offers retry for other cancellation failures without exposing diagnostics', async () => {
  mockStatus()
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(Object.assign(new Error('internal fixture diagnostic'), { status: 404 }))
    .mockResolvedValueOnce({ ok: true });
  render(<AntigravitySignIn />);
  await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    'Could not cancel Google sign-in. Try cancelling again.',
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('routes a remote challenge and code to the same encoded gateway target', async () => {
  mockStatus()
    .mockResolvedValueOnce(started)
    .mockResolvedValueOnce({ ok: true, status: 'signed_in' });
  render(<AntigravitySignIn targetId="Hatchet & Lab" />);
  await open();
  fireEvent.change(await screen.findByLabelText('Authorization code'), {
    target: { value: 'fixture' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
  await screen.findByText('Signed in with Google');
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    `${base}?targetId=Hatchet+%26+Lab`,
    `${base}/start?targetId=Hatchet+%26+Lab`,
    `${base}/fixture%2Fid/submit-code?targetId=Hatchet+%26+Lab`,
  ]);
});
