import { act, renderHook, waitFor } from '@testing-library/react';
import type { Dispatch, SetStateAction } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import type { Tab } from '../../app/types';
import { useWorkspaceFiles } from './useWorkspaceFiles';
vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const request = vi.mocked(api);
const setTabs: Dispatch<SetStateAction<Tab[]>> = vi.fn();
const setActiveTabId: Dispatch<SetStateAction<string>> = vi.fn();
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
describe('useWorkspaceFiles local runtime', () => {
  beforeEach(() => request.mockReset());
  it('does not poll until workspace panel is visible', async () => {
    request.mockResolvedValue({
      files: [{ path: 'visible.txt', type: 'file' }],
      complete: true,
      nextCursor: null,
    });
    const { result, rerender } = renderHook(
      ({ pollingEnabled }) =>
        useWorkspaceFiles({ selectedAgentId: 'agent-a', setTabs, setActiveTabId, pollingEnabled }),
      { initialProps: { pollingEnabled: false } },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).not.toHaveBeenCalled();
    rerender({ pollingEnabled: true });
    await waitFor(() =>
      expect(result.current.workspaceFiles).toEqual([
        { name: 'visible.txt', path: 'visible.txt', type: 'file' },
      ]),
    );
  });
  it('retains the selected agent workspace when a prior response resolves late', async () => {
    const first = deferred<{ files: Array<{ path: string; type: 'file' }> }>();
    request.mockImplementation(async (path) =>
      typeof path === 'string' && path.includes('agentId=agent-a')
        ? first.promise
        : { files: [{ path: 'agent-b.txt', type: 'file' }], complete: true, nextCursor: null },
    );
    const { result, rerender } = renderHook(
      ({ selectedAgentId }) => useWorkspaceFiles({ selectedAgentId, setTabs, setActiveTabId }),
      { initialProps: { selectedAgentId: 'agent-a' } },
    );
    rerender({ selectedAgentId: 'agent-b' });
    await waitFor(() =>
      expect(result.current.workspaceFiles).toEqual([
        { name: 'agent-b.txt', path: 'agent-b.txt', type: 'file' },
      ]),
    );
    await act(async () => {
      first.resolve({ files: [{ path: 'agent-a.txt', type: 'file' }] });
      await first.promise;
    });
    expect(result.current.workspaceFiles).toEqual([
      { name: 'agent-b.txt', path: 'agent-b.txt', type: 'file' },
    ]);
  });
  it('reuses a loaded dirty tab without replacing its draft', async () => {
    const tabs: Tab[] = [];
    const update: Dispatch<SetStateAction<Tab[]>> = (change) => {
      tabs.splice(0, tabs.length, ...(typeof change === 'function' ? change(tabs) : change));
    };
    request.mockResolvedValue({ content: 'server' });
    const { result } = renderHook(() =>
      useWorkspaceFiles({
        selectedAgentId: 'agent-a',
        tabs,
        setTabs: update,
        setActiveTabId,
        pollingEnabled: false,
      }),
    );
    const file = { name: 'a.txt', path: 'a.txt', type: 'file' as const };
    await act(async () => {
      await result.current.openFile(file);
    });
    tabs[0] = { ...tabs[0], content: 'draft' };
    await act(async () => {
      await result.current.openFile(file);
    });
    expect(tabs[0].content).toBe('draft');
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('does not overwrite edits made while a file read is pending', async () => {
    const tabs: Tab[] = [];
    const update: Dispatch<SetStateAction<Tab[]>> = (change) => {
      tabs.splice(0, tabs.length, ...(typeof change === 'function' ? change(tabs) : change));
    };
    const read = deferred<{ content: string }>();
    request.mockReturnValue(read.promise);
    const { result } = renderHook(() =>
      useWorkspaceFiles({
        selectedAgentId: 'agent-a',
        tabs,
        setTabs: update,
        setActiveTabId,
        pollingEnabled: false,
      }),
    );
    let opening!: Promise<void>;
    act(() => {
      opening = result.current.openFile({ name: 'a', path: 'a', type: 'file' });
    });
    tabs[0] = { ...tabs[0], content: 'new edit' };
    await act(async () => {
      read.resolve({ content: 'old server' });
      await opening;
    });
    expect(tabs[0].content).toBe('new edit');
  });
});

it('audit: reopening a tab while its original read is pending must recreate the tab', async () => {
  const tabs: Tab[] = [];
  const update: Dispatch<SetStateAction<Tab[]>> = (change) => {
    tabs.splice(0, tabs.length, ...(typeof change === 'function' ? change(tabs) : change));
  };
  const read = deferred<{ content: string }>();
  request.mockReturnValue(read.promise);
  const { result } = renderHook(() =>
    useWorkspaceFiles({
      selectedAgentId: 'agent-a',
      tabs,
      setTabs: update,
      setActiveTabId,
      pollingEnabled: false,
    }),
  );
  const file = { name: 'a.txt', path: 'a.txt', type: 'file' as const };
  let first!: Promise<void>;
  act(() => {
    first = result.current.openFile(file);
  });
  tabs.splice(0); // close the loading tab through App.closeTab
  await act(async () => {
    await result.current.openFile(file);
  });
  await act(async () => {
    read.resolve({ content: 'loaded' });
    await first;
  });
  expect(tabs).toHaveLength(1);
  expect(tabs[0].content).toBe('loaded');
});

it('does not reopen a closed tab solely because its pending read completed', async () => {
  const tabs: Tab[] = [];
  const update: Dispatch<SetStateAction<Tab[]>> = (change) => {
    tabs.splice(0, tabs.length, ...(typeof change === 'function' ? change(tabs) : change));
  };
  const read = deferred<{ content: string }>();
  request.mockReturnValue(read.promise);
  const { result } = renderHook(() =>
    useWorkspaceFiles({
      selectedAgentId: 'agent-a',
      tabs,
      setTabs: update,
      setActiveTabId,
      pollingEnabled: false,
    }),
  );
  let opening!: Promise<void>;
  act(() => {
    opening = result.current.openFile({ name: 'a', path: 'a', type: 'file' });
  });
  tabs.splice(0);
  await act(async () => {
    read.resolve({ content: 'server' });
    await opening;
  });
  expect(tabs).toEqual([]);
});

describe('workspace listing pagination', () => {
  beforeEach(() => request.mockReset());
  const mount = () =>
    renderHook(() =>
      useWorkspaceFiles({
        selectedAgentId: 'agent-a',
        setTabs,
        setActiveTabId,
        pollingEnabled: false,
      }),
    );
  const page = (paths: string[], complete = true, nextCursor: string | null = null) => ({
    files: paths.map((path) => ({ path, type: 'file' as const })),
    complete,
    nextCursor,
  });

  it('accumulates more than 1000 files atomically using the same agent, scope and signal', async () => {
    const last = deferred<ReturnType<typeof page>>();
    const paths = Array.from({ length: 1000 }, (_, i) => `file-${i}.txt`);
    request.mockResolvedValueOnce(page(paths, false, 'next+/=')).mockReturnValueOnce(last.promise);
    const { result } = mount();
    const controller = new AbortController();
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refreshWorkspaceFiles('agent-a', () => true, controller.signal);
    });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(result.current.workspaceFiles).toEqual([]);
    const queries = request.mock.calls.map(
      ([url]) => new URL(String(url), 'http://localhost').searchParams,
    );
    for (const query of queries) {
      expect(query.get('agentId')).toBe('agent-a');
      expect(query.get('scope')).toBe('agent');
      expect(query.get('limit')).toBe('1000');
    }
    expect(queries[0].has('cursor')).toBe(false);
    expect(queries[1].get('cursor')).toBe('next+/=');
    expect(request.mock.calls.every(([, options]) => options?.signal === controller.signal)).toBe(
      true,
    );
    await act(async () => {
      last.resolve(page(['last.txt']));
      await refresh;
    });
    expect(result.current.workspaceFiles).toHaveLength(1001);
    expect(result.current.workspaceFiles.at(-1)?.path).toBe('last.txt');
  });

  it('preserves the previous complete tree when a later page fails', async () => {
    request.mockResolvedValueOnce(page(['old.txt']));
    const { result } = mount();
    await act(async () => {
      await result.current.refreshWorkspaceFiles('agent-a');
    });
    const previous = result.current.workspaceFiles;
    request
      .mockResolvedValueOnce(page(['new.txt'], false, 'next'))
      .mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await expect(result.current.refreshWorkspaceFiles('agent-a')).rejects.toThrow('offline');
    });
    expect(result.current.workspaceFiles).toBe(previous);
    expect(result.current.workspaceListingError).toBe('Could not refresh workspace files.');
    expect(result.current.workspaceListingStale).toBe(true);
  });

  it.each([
    ['missing cursor', [page(['a'], false)]],
    ['empty cursor', [page(['a'], false, '')]],
    ['empty continuation page', [page([], false, 'next')]],
    ['repeated cursor', [page(['a'], false, 'one'), page(['b'], false, 'one')]],
    [
      'cursor cycle',
      [page(['a'], false, 'one'), page(['b'], false, 'two'), page(['c'], false, 'one')],
    ],
    ['invalid completion', [{ files: [], nextCursor: null }]],
    ['completed page with cursor', [page(['a'], true, 'next')]],
  ])('rejects %s without committing a partial tree', async (_label, pages) => {
    for (const value of pages) request.mockResolvedValueOnce(value);
    const { result } = mount();
    await act(async () => {
      await expect(result.current.refreshWorkspaceFiles('agent-a')).rejects.toThrow();
    });
    expect(request).toHaveBeenCalledTimes(pages.length);
    expect(result.current.workspaceFiles).toEqual([]);
  });

  it('aborts an old agent mid-pagination and neither commits nor continues its late page', async () => {
    const pending = deferred<ReturnType<typeof page>>();
    request
      .mockResolvedValueOnce(page(['old-partial.txt'], false, 'one'))
      .mockReturnValueOnce(pending.promise);
    const { result, rerender } = renderHook(
      ({ selectedAgentId }) => useWorkspaceFiles({ selectedAgentId, setTabs, setActiveTabId }),
      { initialProps: { selectedAgentId: 'agent-a' } },
    );
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    const signal = request.mock.calls[0][1]?.signal;
    expect(request.mock.calls[1][1]?.signal).toBe(signal);
    request.mockResolvedValueOnce(page(['agent-b.txt']));
    rerender({ selectedAgentId: 'agent-b' });
    expect(signal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.workspaceFiles[0]?.path).toBe('agent-b.txt'));
    await act(async () => {
      pending.resolve(page(['stale.txt'], false, 'two'));
      await pending.promise;
    });
    expect(request).toHaveBeenCalledTimes(3);
    expect(result.current.workspaceFiles.map((file) => file.path)).toEqual(['agent-b.txt']);
  });
});

describe('workspace listing failure visibility', () => {
  beforeEach(() => request.mockReset());
  const page = {
    files: [{ path: 'retained.txt', type: 'file' }],
    complete: true,
    nextCursor: null,
  };
  it('shows a sanitized initial polling failure and clears it on identical successful refresh', async () => {
    request.mockRejectedValue(new Error('HTTP500 /secret/server/path <private>'));
    const { result } = renderHook(() =>
      useWorkspaceFiles({ selectedAgentId: 'a', setTabs, setActiveTabId }),
    );
    await waitFor(() =>
      expect(result.current.workspaceListingError).toBe('Could not refresh workspace files.'),
    );
    expect(result.current.workspaceFiles).toEqual([]);
    expect(result.current.workspaceListingStale).toBe(false);
    request.mockResolvedValue({ files: [], complete: true, nextCursor: null });
    await act(async () => {
      await result.current.refreshWorkspaceFiles('a');
    });
    expect(result.current.workspaceListingError).toBeNull();
  });
  it('marks the retained complete tree stale, clears on same-tree recovery and resets on agent switch', async () => {
    request.mockResolvedValue(page);
    const { result, rerender } = renderHook(
      ({ selectedAgentId }) =>
        useWorkspaceFiles({ selectedAgentId, setTabs, setActiveTabId, pollingEnabled: false }),
      { initialProps: { selectedAgentId: 'a' } },
    );
    await act(async () => {
      await result.current.refreshWorkspaceFiles('a');
    });
    const previous = result.current.workspaceFiles;
    request.mockRejectedValueOnce(new Error('HTTP500'));
    await act(async () => {
      await expect(result.current.refreshWorkspaceFiles('a')).rejects.toThrow();
    });
    expect(result.current.workspaceFiles).toBe(previous);
    expect(result.current.workspaceListingStale).toBe(true);
    request.mockResolvedValue(page);
    await act(async () => {
      await result.current.refreshWorkspaceFiles('a');
    });
    expect(result.current.workspaceFiles).toBe(previous);
    expect(result.current.workspaceListingError).toBeNull();
    expect(result.current.workspaceListingStale).toBe(false);
    request.mockRejectedValueOnce(new Error('HTTP500'));
    await act(async () => {
      await expect(result.current.refreshWorkspaceFiles('a')).rejects.toThrow();
    });
    rerender({ selectedAgentId: 'b' });
    expect(result.current.workspaceFiles).toEqual([]);
    expect(result.current.workspaceListingError).toBeNull();
    expect(result.current.workspaceListingStale).toBe(false);
  });
  it('does not show a cancelled old agent failure in the new workspace', async () => {
    let reject!: (error: Error) => void;
    request.mockReturnValueOnce(
      new Promise((_resolve, r) => {
        reject = r;
      }),
    );
    const { result, rerender } = renderHook(
      ({ selectedAgentId }) => useWorkspaceFiles({ selectedAgentId, setTabs, setActiveTabId }),
      { initialProps: { selectedAgentId: 'a' } },
    );
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    request.mockResolvedValue(page);
    rerender({ selectedAgentId: 'b' });
    await waitFor(() => expect(result.current.workspaceFiles).toHaveLength(1));
    await act(async () => {
      reject(new Error('late500'));
    });
    expect(result.current.workspaceListingError).toBeNull();
    expect(result.current.workspaceListingStale).toBe(false);
  });
});
