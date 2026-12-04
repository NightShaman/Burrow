import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientBudgetsGate } from './ClientBudgetsGate';
import { clientBudgets, applyClientBudgets, isWithinAttachmentBudget } from './clientBudgets';
import { clearBasicCredentials, setBasicCredentials } from './auth';
vi.mock('../features/auth/LoginPage', () => ({
  LoginPage: ({ onAuthenticated }: { onAuthenticated: () => void }) => (
    <button onClick={onAuthenticated}>Reauthenticate fixture</button>
  ),
}));
const original = { ...clientBudgets };
afterEach(() => {
  cleanup();
  applyClientBudgets(original);
  clearBasicCredentials();
  vi.useRealTimers();
});
it('waits for authenticated normal runtime configuration before mounting consumers', async () => {
  let finish!: (response: Response) => void;
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  setBasicCredentials('operator', 'fixture');
  render(
    <ClientBudgetsGate>
      <p>Admission ready</p>
    </ClientBudgetsGate>,
  );
  expect(screen.queryByText('Admission ready')).toBeNull();
  expect(fetchMock).toHaveBeenCalledWith(
    '/api/client-budgets',
    expect.objectContaining({
      headers: expect.objectContaining({ authorization: expect.stringMatching(/^Basic /) }),
      cache: 'no-store',
    }),
  );
  await act(async () =>
    finish(
      Response.json({
        clientBudgets: {
          attachmentFileBytes: 24 * 1024 * 1024,
          attachmentBatchBytes: 48 * 1024 * 1024,
          attachmentCount: 12,
          conversationCacheEntries: 32,
        },
      }),
    ),
  );
  expect(await screen.findByText('Admission ready')).toBeTruthy();
  expect(isWithinAttachmentBudget(Array(10).fill(1), 20 * 1024 * 1024)).toBe(true);
  expect(clientBudgets.conversationCacheEntries).toBe(32);
  expect(Object.isFrozen(clientBudgets)).toBe(true);
});
it.each([404, 503])(
  'keeps defaults for unsupported or unavailable backend (%s)',
  async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    render(
      <ClientBudgetsGate>
        <p>Ready</p>
      </ClientBudgetsGate>,
    );
    expect(await screen.findByText('Ready')).toBeTruthy();
    expect(clientBudgets).toEqual(original);
  },
);
it('ignores malformed and unsafe tuning, accepting only known positive safe integers', () => {
  applyClientBudgets({
    attachmentCount: 0,
    attachmentFileBytes: Infinity,
    attachmentBatchBytes: '100',
    conversationCacheEntries: 1.5,
    unknown: 10,
    toString: 10,
  });
  expect(clientBudgets).toEqual(original);
  applyClientBudgets(null);
  applyClientBudgets([]);
  expect(clientBudgets).toEqual(original);
});
it('bounds a stalled bootstrap and falls back without blocking the workspace', async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    ),
  );
  render(
    <ClientBudgetsGate>
      <p>Ready</p>
    </ClientBudgetsGate>,
  );
  await act(() => vi.advanceTimersByTimeAsync(original.requestDeadlineMs));
  expect(screen.getByText('Ready')).toBeTruthy();
});

it('retries unauthorized bootstrap after reauthentication before mounting consumers', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ clientBudgets: { attachmentCount: 15 } }));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <ClientBudgetsGate>
      <p>Ready</p>
    </ClientBudgetsGate>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Reauthenticate fixture' }));
  expect(await screen.findByText('Ready')).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(clientBudgets.attachmentCount).toBe(15);
});
