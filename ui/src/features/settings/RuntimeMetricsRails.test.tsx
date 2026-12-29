import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { SystemPanel } from '../workspace/WorkspaceRail';
import { SystemStatsRail } from './SystemStatsRail';

vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));

afterEach(cleanup);

it('renders both system rails when metrics omit the retired settings database footprint', async () => {
  const metrics = {
    ok: true,
    filesystem: { totalBytes: 1000, usedBytes: 500, availableBytes: 500, error: null },
    process: {
      rssBytes: 1024,
      heapUsedBytes: 512,
      heapTotalBytes: 1024,
      externalBytes: 0,
      uptimeSeconds: 60,
      cpu: { percent: 2 },
    },
    load: { oneMinute: 0, fiveMinutes: 0, fifteenMinutes: 0 },
  };
  const health = { ok: true, version: 'dev', traces: { logicalBytes: 0, count: 0 } };
  vi.mocked(api).mockImplementation(async (path) => (path === '/api/metrics' ? metrics : health));

  render(
    <>
      <SystemPanel provider="Test" providerConnectionStatus="connected" />
      <SystemStatsRail active />
    </>,
  );
  expect(await screen.findByText('Healthy')).toBeTruthy();
  // Trace storage remains in the workspace rail, not the consolidated stats rail.
  expect(screen.getAllByText('Trace storage')).toHaveLength(1);
  expect(screen.getByText('UI').nextElementSibling?.textContent).toBe('development');
  expect(screen.getByText('Local runtime')).toBeTruthy();
  expect(screen.queryByText('Settings database')).toBeNull();
});

it('shares one pending refresh until the last active slot leaves and retries after timeout', async () => {
  vi.useFakeTimers();
  try {
    let fail!: () => void;
    const mock = vi
      .mocked(api)
      .mockReset()
      .mockImplementation(async (path) =>
        path === '/api/health'
          ? { ok: true }
          : new Promise((_, reject) => {
              fail = () => reject(new DOMException('Deadline', 'TimeoutError'));
            }),
      );
    const first = render(<SystemStatsRail active />);
    const second = render(<SystemPanel provider="Test" providerConnectionStatus="connected" />);
    await act(() => vi.advanceTimersByTimeAsync(20000));
    expect(mock.mock.calls.map(([path]) => path)).toEqual(['/api/health', '/api/metrics']);
    second.unmount();
    expect(mock.mock.calls[1][1]?.signal?.aborted).toBe(false);
    await act(async () => fail());
    expect(mock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(mock).toHaveBeenCalledTimes(4);
    first.rerender(<SystemStatsRail active={false} />);
    expect(mock.mock.calls[3][1]?.signal?.aborted).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(20000));
    expect(mock).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});
