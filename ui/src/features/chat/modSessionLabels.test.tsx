import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { loadModSessionLabels, sessionDisplayLabel, useModSessionLabels } from './modSessionLabels';

afterEach(() => vi.unstubAllGlobals());
const provider = 'catalog-provider';
const endpoint = { modId: provider, path: '/api/mods/catalog-provider/session-labels' };
const row = { sessionId: 'shared:id', agentId: 'a', label: 'Workshop' };

it('scopes claims by exact agent and session, disambiguates duplicate names, and ignores conflicting claims', async () => {
  const fetch = vi.fn(async (url: string) =>
    url === endpoint.path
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
  const other = { modId: 'independent', path: '/api/mods/independent/labels' };
  const offline = { modId: 'unavailable', path: '/api/mods/unavailable/offline' };
  const labels = await loadModSessionLabels(
    [endpoint, other, offline],
    new AbortController().signal,
  );
  expect(labels.get('a')).toEqual(
    new Map([
      ['shared:id', { modId: provider, label: 'Workshop · shared:id' }],
      ['another', { modId: provider, label: 'Workshop · West' }],
    ]),
  );
  expect(labels.get('b')?.get('shared:id')?.label).toBe('Other owner');
  expect(
    sessionDisplayLabel(
      { id: 'conflict', agentId: 'a', label: 'Recorded', externalModOwnerId: provider },
      'a',
      labels.get('a'),
    ),
  ).toBe('Recorded');
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([endpoint.path, other.path, offline.path]);
  expect(fetch).toHaveBeenCalledWith(endpoint.path, expect.objectContaining({ redirect: 'error' }));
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
    ({ paths }: { paths: (typeof endpoint)[] }) => useModSessionLabels(paths),
    { initialProps: { paths: [endpoint] } },
  );
  await waitFor(() => expect(result.current.get('a')?.get('shared:id')?.label).toBe('Workshop'));
  rerender({ paths: [endpoint] });
  expect(fetch).toHaveBeenCalledTimes(2);
  rerender({ paths: [] });
  expect(result.current.size).toBe(0);
  await act(async () => finish(Response.json({ labels: [{ ...row, label: 'Stale' }] })));
  expect(result.current.size).toBe(0);
  unmount();
});

it('requires exact ownership and address from Core rather than a payload-supplied owner', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        labels: [{ ...row, modId: 'some-other-owner', externalModOwnerId: 'some-other-owner' }],
      }),
    ),
  );
  const labels = (await loadModSessionLabels([endpoint], new AbortController().signal)).get('a');
  const session = { id: row.sessionId, agentId: 'a', label: 'Recorded' };
  expect(sessionDisplayLabel({ ...session, externalModOwnerId: provider }, 'a', labels)).toBe(
    'Workshop',
  );
  expect(sessionDisplayLabel(session, 'a', labels)).toBe('Recorded');
  expect(
    sessionDisplayLabel({ ...session, externalModOwnerId: 'some-other-owner' }, 'a', labels),
  ).toBe('Recorded');
  expect(sessionDisplayLabel({ ...session, externalModOwnerId: provider }, 'b', labels)).toBe(
    'Recorded',
  );
  expect(sessionDisplayLabel({ id: row.sessionId }, 'a', labels)).toBe(row.sessionId);
  expect(
    sessionDisplayLabel({ ...session, id: 'unclaimed', externalModOwnerId: provider }, 'a', labels),
  ).toBe('Recorded');
});

it('treats omitted discovery endpoints like an empty catalog without calling a provider', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useModSessionLabels());
  expect(result.current.size).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps the reserved Core inbox presentation outside provider label resolution', () => {
  const labels = new Map([['a2a', { modId: provider, label: 'Provider display' }]]);
  const inbox = { id: 'a2a', agentId: 'a', externalModOwnerId: provider };
  expect(sessionDisplayLabel(inbox, 'a', labels)).toBe('A2A');
  expect(sessionDisplayLabel({ ...inbox, label: 'Saved inbox' }, 'a', labels)).toBe('Saved inbox');
});

it('uses the session display name instead of a Mod address, including while metadata loads', () => {
  const id = 'mod:' + 'a'.repeat(64);
  expect(sessionDisplayLabel({ id }, 'a')).toBe('Mod chat');
  expect(
    sessionDisplayLabel(
      { id, agentId: 'a', displayName: 'Planning', externalModOwnerId: provider },
      'a',
    ),
  ).toBe('Planning');
});

it('prefers a verified Mod label over the Core display name only for the exact session', () => {
  const session = {
    id: 'mod:' + 'a'.repeat(64),
    agentId: 'a',
    externalModOwnerId: provider,
    displayName: 'Project manager',
  };
  const labels = new Map([[session.id, { modId: provider, label: 'Workshop' }]]);
  expect(sessionDisplayLabel(session, 'a', labels)).toBe('Workshop');
  expect(sessionDisplayLabel(session, 'a')).toBe(session.displayName);
  expect(sessionDisplayLabel(session, 'b', labels)).toBe(session.displayName);
  expect(sessionDisplayLabel({ ...session, externalModOwnerId: 'other' }, 'a', labels)).toBe(
    session.displayName,
  );
  expect(sessionDisplayLabel({ ...session, id: 'mod:' + 'b'.repeat(64) }, 'a', labels)).toBe(
    session.displayName,
  );
});
