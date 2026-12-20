import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { followModOperation, pendingOperation } from './modOperation';
const path = '/api/mod-management/operations';
const id = 'a63401d5-7d5a-4c07-8459-d1191e18650a';
vi.mock('../../app/secureUuid', () => ({ secureUuid: () => id }));
const fetchMock = vi.fn();
const receipt = (status: string, extra = {}) =>
  Response.json({ operation: { operationId: id, status, ...extra } });
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});
it('reconciles a dropped install acknowledgment without a second mutation and resumes after navigation', async () => {
  const report = vi.fn(),
    first = new AbortController();
  fetchMock
    .mockRejectedValueOnce(new TypeError('network'))
    .mockResolvedValueOnce(receipt('running', { phase: 'downloading', currentModId: 'pm' }))
    .mockResolvedValueOnce(receipt('succeeded', { restartRequired: true }));
  const task = followModOperation({ kind: 'install', modId: 'pm' }, first.signal, report);
  await vi.advanceTimersByTimeAsync(1000);
  expect(report).toHaveBeenCalledWith(expect.stringContaining('Connection interrupted'));
  expect(report).toHaveBeenCalledWith('Downloading · pm…');
  first.abort();
  await task;
  expect(pendingOperation()).toBe(id);
  expect(
    await followModOperation({ resume: id }, new AbortController().signal, report),
  ).toMatchObject({ restartRequired: true });
  expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method ?? 'GET'])).toEqual([
    [path, 'POST'],
    [path + '/' + id, 'GET'],
    [path + '/' + id, 'GET'],
  ]);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    kind: 'install',
    modId: 'pm',
    operationId: id,
  });
  expect(pendingOperation()).toBeNull();
});
it('tracks source checks past 30 seconds and reports a confirmed failure', async () => {
  const report = vi.fn();
  let count = 0;
  fetchMock.mockImplementation(async () =>
    ++count < 33
      ? receipt('running', { phase: 'checking', completedSources: 1, totalSources: 3 })
      : receipt('failed', { error: 'mod_source_timeout' }),
  );
  const task = followModOperation({ kind: 'refresh' }, new AbortController().signal, report);
  await vi.advanceTimersByTimeAsync(31000);
  expect(pendingOperation()).toBe(id);
  expect(report).toHaveBeenCalledWith('Checking sources · 1 of 3…');
  await vi.advanceTimersByTimeAsync(1000);
  expect(await task).toMatchObject({ error: 'mod_source_timeout' });
  expect(pendingOperation()).toBeNull();
});
it('distinguishes an expired receipt from a failed operation', async () => {
  fetchMock.mockImplementation(async () =>
    Response.json({ error: 'mod_operation_unknown' }, { status: 404 }),
  );
  const task = followModOperation({ resume: id }, new AbortController().signal, vi.fn());
  await vi.runAllTimersAsync();
  expect(await task).toEqual({ unknown: true });
  expect(pendingOperation()).toBeNull();
});
