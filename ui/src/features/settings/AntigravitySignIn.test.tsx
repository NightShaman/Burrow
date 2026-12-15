import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
const target = { provider: 'Fixture Google' };
const startedBody = JSON.stringify(target);
const enrolled = {
  ok: true,
  status: 'signed_in',
  connection: {
    id: 'account',
    provider: target.provider,
    apiType: 'antigravity',
    authConfigured: true,
    models: [],
  },
};
const authorized = vi.fn();

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Antigravity OAuth</button>
      {open && (
        <AntigravitySignIn
          target={target}
          onAuthorized={authorized}
          onClose={() => setOpen(false)}
        />
      )}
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
  authorized.mockReset();
});

async function open() {
  const opener = await screen.findByRole('button', { name: 'Sign in with Google' });
  opener.focus();
  fireEvent.click(opener);
  return opener;
}

const restarted = {
  ...started,
  id: 'fresh-attempt',
  authorizationUrl: 'https://example.invalid/oauth-fresh-fixture',
};

it.each([
  ['rejected', 409, 'antigravity_oauth_code_rejected', 'This sign-in attempt was rejected.'],
  ['expired', 409, 'antigravity_oauth_login_expired', 'This sign-in attempt expired.'],
  ['missing', 404, 'antigravity_oauth_login_not_found', 'This sign-in attempt has ended.'],
  [
    'unreadable credential',
    500,
    'antigravity_oauth_credential_unreadable',
    'The Antigravity CLI finished, but Burrow could not read its saved Google credential.',
  ],
])(
  'replaces a %s challenge and submits only to the new attempt',
  async (_, status, code, message) => {
    request
      .mockResolvedValueOnce(started)
      .mockRejectedValueOnce(
        Object.assign(new Error('sensitive fixture diagnostic'), { status, code }),
      )
      .mockResolvedValueOnce(restarted)
      .mockResolvedValueOnce(enrolled);
    mount();
    await open();
    const link = await screen.findByRole('link', { name: 'Open URL' });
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
    expect(screen.queryByRole('link', { name: 'Open URL' })).toBeNull();
    const retry = screen.getByRole('button', { name: 'Start again' });
    await waitFor(() => expect(document.activeElement).toBe(retry));
    fireEvent.click(retry);
    const freshCode = await screen.findByLabelText('Authorization code');
    expect(freshCode).toHaveProperty('value', '');
    expect(screen.getByRole('link', { name: 'Open URL' }).getAttribute('href')).toBe(
      restarted.authorizationUrl,
    );
    fireEvent.change(freshCode, { target: { value: 'accepted-fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
    await waitFor(() => expect(authorized).toHaveBeenCalledWith(enrolled.connection));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByLabelText('Authorization code')).toBeNull();
    expect(request.mock.calls.map(([url, init]) => [url, init?.body])).toEqual([
      [`${base}/start`, startedBody],
      [`${base}/fixture%2Fid/submit-code`, JSON.stringify({ code: 'rejected-fixture' })],
      [`${base}/start`, startedBody],
      [`${base}/fresh-attempt/submit-code`, JSON.stringify({ code: 'accepted-fixture' })],
    ]);
  },
);

it('tries to release the old attempt before restarting after a transport failure', async () => {
  request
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
  fireEvent.click(screen.getByRole('button', { name: 'Cancel login' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(opener);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    `${base}/start`,
    `${base}/fixture%2Fid/submit-code`,
    `${base}/fixture%2Fid/cancel`,
    `${base}/start`,
    `${base}/fresh-attempt/cancel`,
  ]);
});

it('releases an uncertain attempt on close without offering the old code again', async () => {
  request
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
  request.mockResolvedValueOnce(started).mockResolvedValueOnce({ ok: true });
  const opener = mount();
  await open();
  await screen.findByLabelText('Authorization code');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(request.mock.calls[1]).toEqual([`${base}/fixture%2Fid/cancel`, { method: 'POST' }]);
  expect(document.activeElement).toBe(opener);
});

it.each([
  [30_000, 150_000],
  [210_000, 210_000],
])('recovers a lost start response with configured budget %d', async (configured, expected) => {
  const original = clientBudgets.requestDeadlineMs;
  applyClientBudgets({ requestDeadlineMs: configured });
  try {
    request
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
    expect(screen.getByRole('link', { name: 'Open URL' }).getAttribute('href')).toBe(
      started.authorizationUrl,
    );
    expect(request.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        `${base}/start`,
        {
          method: 'POST',
          signal: expect.any(AbortSignal),
          headers: { 'content-type': 'application/json' },
          body: startedBody,
        },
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
  request.mockImplementationOnce(() => new Promise((resolve) => (resolveStart = resolve)));
  request.mockResolvedValueOnce(started).mockResolvedValueOnce({ ok: true });
  const opener = mount();
  await open();
  const abandonedSignal = request.mock.calls[0]?.[1]?.signal;
  expect(abandonedSignal?.aborted).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Close OAuth dialog' }));
  expect(abandonedSignal?.aborted).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
  fireEvent.click(opener);
  await open();
  await screen.findByLabelText('Authorization code');
  await act(() => resolveStart(started));
  expect(screen.getByRole('link', { name: 'Open URL' }).getAttribute('href')).toBe(
    started.authorizationUrl,
  );
  expect(request.mock.calls.map(([url]) => url)).toEqual([`${base}/start`, `${base}/start`]);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel login' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(request.mock.calls.at(-1)).toEqual([`${base}/fixture%2Fid/cancel`, { method: 'POST' }]);
});

it('does not re-offer an unconfirmed submission when a failed cancel leaves the same challenge', async () => {
  request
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
  expect(screen.queryByRole('link', { name: 'Open URL' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Submit code' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
  expect(await screen.findByLabelText('Authorization code')).toHaveProperty('value', '');
  expect(screen.getByRole('link', { name: 'Open URL' }).getAttribute('href')).toBe(
    restarted.authorizationUrl,
  );
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    `${base}/start`,
    `${base}/fixture%2Fid/submit-code`,
    `${base}/fixture%2Fid/cancel`,
    `${base}/start`,
    `${base}/fixture%2Fid/cancel`,
    `${base}/start`,
  ]);
});

it('closes and restores focus when the CLI attempt has already ended', async () => {
  request.mockResolvedValueOnce(started).mockRejectedValueOnce(
    Object.assign(new Error('attempt ended'), {
      status: 404,
      code: 'antigravity_oauth_login_not_found',
    }),
  );
  const opener = mount();
  await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel login' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(opener);
});

it('offers retry for other cancellation failures without exposing diagnostics', async () => {
  request
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(Object.assign(new Error('internal fixture diagnostic'), { status: 404 }))
    .mockResolvedValueOnce({ ok: true });
  mount();
  await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel login' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    'Could not cancel Google sign-in. Try cancelling again.',
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel login' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('keeps a challenge after Core rejects malformed input before submission, then accepts a corrected code', async () => {
  request
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(
      Object.assign(new Error('do-not-render'), {
        status: 400,
        code: 'antigravity_oauth_code_invalid',
      }),
    )
    .mockResolvedValueOnce(enrolled);
  mount();
  await open();
  const code = await screen.findByLabelText('Authorization code');
  const submit = screen.getByRole('button', { name: 'Submit code' });
  expect(screen.getByRole('button', { name: 'Copy URL' })).toBeTruthy();
  fireEvent.change(code, { target: { value: 'bad fixture' } });
  fireEvent.click(submit);
  expect((await screen.findByRole('alert')).textContent).toMatch(
    /^That authorization code is not valid/,
  );
  expect(screen.queryByText('do-not-render')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start again' })).toBeNull();
  expect(screen.getByLabelText('Google authorization URL')).toHaveProperty(
    'value',
    started.authorizationUrl,
  );
  fireEvent.change(code, { target: { value: 'corrected-fixture' } });
  fireEvent.click(submit);
  await waitFor(() => expect(authorized).toHaveBeenCalledWith(enrolled.connection));
  expect(request.mock.calls.slice(1).map(([url, init]) => [url, init?.body])).toEqual([
    [`${base}/fixture%2Fid/submit-code`, JSON.stringify({ code: 'bad fixture' })],
    [`${base}/fixture%2Fid/submit-code`, JSON.stringify({ code: 'corrected-fixture' })],
  ]);
});

it('distinguishes a failed connection write from a rejected code without rendering opaque server details', async () => {
  request.mockResolvedValueOnce(started).mockRejectedValueOnce(
    Object.assign(new Error('do-not-render'), {
      status: 500,
      code: 'antigravity_oauth_status_write_failed',
      details: { diagnostic: 'do-not-render' },
    }),
  );
  mount();
  await open();
  fireEvent.change(await screen.findByLabelText('Authorization code'), {
    target: { value: 'fixture' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    'Burrow could not save the Antigravity connection change. Check the runtime and try again.',
  );
  expect(screen.queryByLabelText('Authorization code')).toBeNull();
  expect(screen.getByRole('button', { name: 'Start again' })).toBeTruthy();
});
