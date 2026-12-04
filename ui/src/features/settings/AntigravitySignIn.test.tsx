import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { applyClientBudgets, clientBudgets } from '../../app/clientBudgets';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { AntigravitySignIn } from './AntigravitySignIn';

vi.mock('../../app/api', () => ({ api: vi.fn() }));
const request = vi.mocked(api);
const base = '/api/settings/model-connections/antigravity-oauth';
const started = {
  ok: true,
  status: 'awaiting_code',
  id: 'fixture/id',
  authorizationUrl: 'https://example.invalid/oauth-fixture',
};
const mockStatus = (status = 'not_configured') =>
  request.mockResolvedValueOnce({ ok: true, status });

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Antigravity OAuth</button>
      {open && <AntigravitySignIn onClose={() => setOpen(false)} />}
    </>
  );
}

function mount() {
  render(
    <ConfirmProvider>
      <Harness />
    </ConfirmProvider>,
  );
  const opener = screen.getByRole('button', { name: 'Antigravity OAuth' });
  opener.focus();
  fireEvent.click(opener);
  return opener;
}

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

it('reports unavailable CLI without offering any connection actions', async () => {
  mockStatus('cli_unavailable');
  mount();
  expect(await screen.findByText('Antigravity CLI unavailable on this runtime')).toBeTruthy();
  for (const name of ['Sign in with Google', 'Reconnect', 'Remove connection']) {
    expect(screen.queryByRole('button', { name })).toBeNull();
  }
  expect(request.mock.calls.map(([url]) => url)).toEqual([base]);
});

const restarted = {
  ...started,
  id: 'fresh-attempt',
  authorizationUrl: 'https://example.invalid/oauth-fresh-fixture',
};

it.each([
  ['rejected', 409, 'antigravity_oauth_code_rejected', 'This sign-in attempt was rejected.'],
  ['expired', 409, 'antigravity_oauth_login_expired', 'This sign-in attempt has ended.'],
  ['missing', 404, 'antigravity_oauth_login_not_found', 'This sign-in attempt has ended.'],
])(
  'replaces a %s challenge and submits only to the new attempt',
  async (_, status, code, message) => {
    mockStatus()
      .mockResolvedValueOnce(started)
      .mockRejectedValueOnce(
        Object.assign(new Error('sensitive fixture diagnostic'), { status, code }),
      )
      .mockResolvedValueOnce(restarted)
      .mockResolvedValueOnce({ ok: true, status: 'signed_in' });
    mount();
    await open();
    const link = await screen.findByRole('link', { name: 'Open Google sign-in' });
    expect(link.getAttribute('href')).toBe(started.authorizationUrl);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noreferrer');
    const submit = screen.getByRole('button', { name: 'Submit code' });
    expect(submit).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('Authorization code'), {
      target: { value: '  rejected-fixture  ' },
    });
    fireEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      `${message} Start again to get a new code.`,
    );
    expect(screen.queryByLabelText('Authorization code')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit code' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open Google sign-in' })).toBeNull();
    const retry = screen.getByRole('button', { name: 'Start again' });
    expect(document.activeElement).toBe(retry);
    fireEvent.click(retry);
    const freshCode = await screen.findByLabelText('Authorization code');
    expect(freshCode).toHaveProperty('value', '');
    expect(screen.getByRole('link', { name: 'Open Google sign-in' }).getAttribute('href')).toBe(
      restarted.authorizationUrl,
    );
    fireEvent.change(freshCode, { target: { value: 'accepted-fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
    expect(await screen.findByText('Signed in with Google')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByLabelText('Authorization code')).toBeNull();
    expect(request.mock.calls.map(([url, init]) => [url, init?.body])).toEqual([
      [base, undefined],
      [`${base}/start`, undefined],
      [`${base}/fixture%2Fid/submit-code`, JSON.stringify({ code: 'rejected-fixture' })],
      [`${base}/start`, undefined],
      [`${base}/fresh-attempt/submit-code`, JSON.stringify({ code: 'accepted-fixture' })],
    ]);
  },
);

it('tries to release the old attempt before restarting after a transport failure', async () => {
  mockStatus()
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(new TypeError('sensitive fixture diagnostic'))
    .mockRejectedValueOnce(new TypeError('could not reach cancellation endpoint'))
    .mockResolvedValueOnce(restarted)
    .mockResolvedValueOnce(undefined);
  const opener = mount();
  await open();
  const code = await screen.findByLabelText('Authorization code');
  fireEvent.change(code, { target: { value: 'fixture-code' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    'Could not confirm Google sign-in. Start again to get a new code.',
  );
  expect(screen.queryByRole('button', { name: 'Submit code' })).toBeNull();
  expect(screen.queryByText('Not signed in')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
  expect(await screen.findByLabelText('Authorization code')).toHaveProperty('value', '');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(opener);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    base,
    `${base}/start`,
    `${base}/fixture%2Fid/submit-code`,
    `${base}/fixture%2Fid/cancel`,
    `${base}/start`,
    `${base}/fresh-attempt/cancel`,
  ]);
});

it('releases an uncertain attempt on close without offering the old code again', async () => {
  mockStatus()
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(new TypeError('lost response'))
    .mockResolvedValueOnce(undefined);
  const opener = mount();
  await open();
  const code = await screen.findByLabelText('Authorization code');
  fireEvent.change(code, { target: { value: 'fixture-code' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
  const retry = await screen.findByRole('button', { name: 'Start again' });
  fireEvent.keyDown(retry, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(opener);
  expect(request.mock.calls.at(-1)).toEqual([`${base}/fixture%2Fid/cancel`, { method: 'POST' }]);
});

it('cancels on Escape, clears the dialog, and restores focus to the opener', async () => {
  mockStatus().mockResolvedValueOnce(started).mockResolvedValueOnce({ ok: true });
  const opener = mount();
  await open();
  await screen.findByLabelText('Authorization code');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(request.mock.calls[2]).toEqual([`${base}/fixture%2Fid/cancel`, { method: 'POST' }]);
  expect(document.activeElement).toBe(opener);
});

it.each([
  [30_000, 150_000],
  [210_000, 210_000],
])('recovers a lost start response with configured budget %d', async (configured, expected) => {
  const original = clientBudgets.requestDeadlineMs;
  applyClientBudgets({ requestDeadlineMs: configured });
  try {
    mockStatus()
      .mockRejectedValueOnce(new DOMException('Request deadline exceeded', 'TimeoutError'))
      .mockResolvedValueOnce(started);
    mount();
    await open();
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Could not start Google sign-in. Try again.',
    );
    expect(screen.queryByLabelText('Authorization code')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
    expect(await screen.findByLabelText('Authorization code')).toHaveProperty('value', '');
    expect(screen.getByRole('link', { name: 'Open Google sign-in' }).getAttribute('href')).toBe(
      started.authorizationUrl,
    );
    expect(request.mock.calls.slice(1)).toEqual(
      Array.from({ length: 2 }, () => [
        `${base}/start`,
        { method: 'POST', signal: expect.any(AbortSignal) },
        { deadlineMs: expected },
      ]),
    );
  } finally {
    applyClientBudgets({ requestDeadlineMs: original });
  }
});

it('aborts an unknown start and ignores its late response after a reopened dialog recovers it', async () => {
  let resolveStart!: (response: typeof started) => void;
  // Intentionally resolve despite the signal to exercise the stale-response guard separately.
  mockStatus().mockImplementationOnce(() => new Promise((resolve) => (resolveStart = resolve)));
  mockStatus().mockResolvedValueOnce(started).mockResolvedValueOnce({ ok: true });
  const opener = mount();
  await open();
  const abandonedSignal = request.mock.calls[1]?.[1]?.signal;
  expect(abandonedSignal?.aborted).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Close Google sign-in' }));
  expect(abandonedSignal?.aborted).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
  fireEvent.click(opener);
  await open();
  await screen.findByLabelText('Authorization code');
  await act(() => resolveStart(started));
  expect(screen.getByRole('link', { name: 'Open Google sign-in' }).getAttribute('href')).toBe(
    started.authorizationUrl,
  );
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    base,
    `${base}/start`,
    base,
    `${base}/start`,
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(request.mock.calls.at(-1)).toEqual([`${base}/fixture%2Fid/cancel`, { method: 'POST' }]);
});

it('does not re-offer an unconfirmed submission when a failed cancel leaves the same challenge', async () => {
  mockStatus()
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(new TypeError('lost submission response'))
    .mockRejectedValueOnce(new TypeError('lost cancel response'))
    .mockResolvedValueOnce(started)
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce(restarted);
  mount();
  await open();
  fireEvent.change(await screen.findByLabelText('Authorization code'), {
    target: { value: 'fixture-code' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Start again' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    'Could not start Google sign-in. Try again.',
  );
  expect(screen.queryByRole('link', { name: 'Open Google sign-in' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Submit code' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
  expect(await screen.findByLabelText('Authorization code')).toHaveProperty('value', '');
  expect(screen.getByRole('link', { name: 'Open Google sign-in' }).getAttribute('href')).toBe(
    restarted.authorizationUrl,
  );
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    base,
    `${base}/start`,
    `${base}/fixture%2Fid/submit-code`,
    `${base}/fixture%2Fid/cancel`,
    `${base}/start`,
    `${base}/fixture%2Fid/cancel`,
    `${base}/start`,
  ]);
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
  const opener = mount();
  await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(opener);
});

it('offers retry for other cancellation failures without exposing diagnostics', async () => {
  mockStatus()
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(Object.assign(new Error('internal fixture diagnostic'), { status: 404 }))
    .mockResolvedValueOnce({ ok: true });
  mount();
  await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    'Could not cancel Google sign-in. Try cancelling again.',
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('reconnects the existing connection through the same challenge without removing it', async () => {
  mockStatus('signed_in').mockResolvedValueOnce(started).mockResolvedValueOnce({ ok: true });
  mount();
  expect(await screen.findByText('Signed in with Google')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
  await screen.findByLabelText('Authorization code');
  expect(screen.queryByRole('button', { name: 'Remove connection' })).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    base,
    `${base}/start`,
    `${base}/fixture%2Fid/cancel`,
  ]);
});

it('retries the connection status on the base endpoint without showing diagnostics', async () => {
  request.mockRejectedValueOnce(new Error('internal fixture diagnostic'));
  mockStatus();
  mount();
  expect(await screen.findByText('Could not check Google sign-in.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry sign-in status' }));
  expect(await screen.findByText('Not signed in')).toBeTruthy();
  expect(request.mock.calls.map(([url]) => url)).toEqual([base, base]);
});

async function removeConfirmation() {
  const button = await screen.findByRole('button', { name: 'Remove connection' });
  button.focus();
  fireEvent.click(button);
  return within(await screen.findByRole('alertdialog', { name: 'Remove Antigravity connection?' }));
}

it('requires confirmation to delete the managed connection and reloads its status after success', async () => {
  mockStatus('signed_in').mockResolvedValueOnce(undefined);
  mockStatus();
  mount();
  const dismissed = await removeConfirmation();
  fireEvent.click(dismissed.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.getByRole('button', { name: 'Remove connection' })).toBe(document.activeElement);
  expect(request).toHaveBeenCalledTimes(1);
  const confirmed = await removeConfirmation();
  fireEvent.click(confirmed.getByRole('button', { name: 'Remove connection' }));
  expect(await screen.findByText('Not signed in')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Remove connection' })).toBeNull();
  expect(request.mock.calls).toEqual([
    [base, { signal: expect.any(AbortSignal) }],
    [base, { method: 'DELETE' }],
    [base, { signal: expect.any(AbortSignal) }],
  ]);
});

it('keeps the signed-in actions available if removal fails', async () => {
  mockStatus('signed_in').mockRejectedValueOnce(new Error('internal fixture diagnostic'));
  mount();
  const confirmation = await removeConfirmation();
  fireEvent.click(confirmation.getByRole('button', { name: 'Remove connection' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    'Could not remove the Antigravity connection. Try again.',
  );
  expect(screen.getByText('Signed in with Google')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove connection' })).toHaveProperty(
    'disabled',
    false,
  );
  expect(request).toHaveBeenCalledTimes(2);
});
