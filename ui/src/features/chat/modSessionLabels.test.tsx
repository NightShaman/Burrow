import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { loadModSessionLabels, sessionDisplayLabel, useModSessionLabels } from './modSessionLabels';

afterEach(() => vi.unstubAllGlobals());
const endpoint = '/api/mods/catalog-provider/session-labels';
const row = { sessionId: 'shared:id', agentId: 'a', label: 'Workshop' };

it('scopes claims by exact agent and session, disambiguates duplicate names, and ignores conflicting claims', async () => {
  const fetch = vi.fn(async (url: string) =>
    url === endpoint
      ? Response.json({
          labels: [
            row,
            { ...row, sessionId: 'another', disambiguator: 'West' },
            { ...row, agentId: 'b', label: 'Other owner' },
            { ...row, sessionId: 'conflict' },
            null,
          ],
        })
      : url.endsWith('/offline')
        ? new Response(null, { status: 503 })
        : Response.json({ labels: [{ ...row, sessionId: 'conflict', label: 'Competing' }] }),
  );
  vi.stubGlobal('fetch', fetch);
  const other = '/api/mods/independent/labels';
  const offline = '/api/mods/unavailable/offline';
  const labels = await loadModSessionLabels(
    [endpoint, other, offline],
    new AbortController().signal,
  );
  expect(labels.get('a')).toEqual(
    new Map([
      ['shared:id', 'Workshop · shared:id'],
      ['another', 'Workshop · West'],
    ]),
  );
  expect(labels.get('b')?.get('shared:id')).toBe('Other owner');
  expect(sessionDisplayLabel('conflict', 'Recorded', labels.get('a'))).toBe('Recorded');
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([endpoint, other, offline]);
  expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ redirect: 'error' }));
  expect(fetch.mock.calls.every(([, init]: unknown[]) => !(init as RequestInit).body)).toBe(true);
});

it('withdraws labels immediately when discovery removes the provider and rejects a late response', async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ labels: [row] }))
    .mockReturnValueOnce(pending);
  vi.stubGlobal('fetch', fetch);
  const { result, rerender, unmount } = renderHook(
    ({ paths }: { paths: string[] }) => useModSessionLabels(paths),
    { initialProps: { paths: [endpoint] } },
  );
  await waitFor(() => expect(result.current.get('a')?.get('shared:id')).toBe('Workshop'));
  rerender({ paths: [endpoint] });
  expect(fetch).toHaveBeenCalledTimes(2);
  rerender({ paths: [] });
  expect(result.current.size).toBe(0);
  await act(async () => finish(Response.json({ labels: [{ ...row, label: 'Stale' }] })));
  expect(result.current.size).toBe(0);
  unmount();
});
