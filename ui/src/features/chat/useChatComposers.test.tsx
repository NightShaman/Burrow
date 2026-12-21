import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { useChatComposers } from './useChatComposers';

vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));

const apiMock = vi.mocked(api);

function renderComposers(overrides: Partial<Parameters<typeof useChatComposers>[0]> = {}) {
  const options: Parameters<typeof useChatComposers>[0] = {
    selectedAgentId: 'smatchet',
    activeRunId: null,
    sessions: [{ id: 'default' }],
    refreshSessions: vi.fn().mockResolvedValue(undefined),
    selectSession: vi.fn(),
    reportError: vi.fn(),
    clearError: vi.fn(),
    tabs: [],
    setTabs: vi.fn(),
    setActiveTabId: vi.fn(),
    ...overrides,
  };
  return { ...renderHook(() => useChatComposers(options)), options };
}

describe('useChatComposers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    apiMock.mockResolvedValue({ id: 'design', name: 'Design' });
  });

  it('creates named sessions through the owning runtime and selects the result', async () => {
    const { result, options } = renderComposers();
    act(() => {
      result.current.session.open();
      result.current.session.setName('planning');
    });
    await act(() => result.current.session.create());

    expect(apiMock).toHaveBeenCalledWith(
      '/api/sessions',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('"operationId"') }),
    );
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(options.refreshSessions).toHaveBeenCalledWith('smatchet');
    expect(options.selectSession).toHaveBeenCalledWith('planning');
    expect(result.current.session.isOpen).toBe(false);
  });

  it('accepts session identifiers beyond the former 80-character UI cap', async () => {
    const { result, options } = renderComposers();
    const name = 'session-' + 'x'.repeat(120);
    act(() => result.current.session.setName(name));
    await act(() => result.current.session.create());
    expect(JSON.parse(apiMock.mock.calls[0][1]!.body as string).sessionId).toBe(name);
    expect(options.selectSession).toHaveBeenCalledWith(name);
  });

  it('creates a new session while the current session has an active run', async () => {
    const { result, options } = renderComposers({ activeRunId: 'running-original-session' });
    act(() => {
      result.current.session.open();
      result.current.session.setName('parallel');
    });
    await act(() => result.current.session.create());

    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(apiMock.mock.calls[0][1]!.body as string)).toMatchObject({
      agentId: 'smatchet',
      sessionId: 'parallel',
    });
    expect(options.selectSession).toHaveBeenCalledWith('parallel');
    expect(result.current.session.error).toBe('');
    expect(options.activeRunId).toBe('running-original-session');
  });

  it('reports a missing agent without blaming an active run', async () => {
    const { result } = renderComposers({ selectedAgentId: '' });
    act(() => result.current.session.setName('planning'));
    await act(() => result.current.session.create());
    expect(apiMock).not.toHaveBeenCalled();
    expect(result.current.session.error).toBe('Select an agent before creating a session.');
  });

  it.each(['agent', 'session'])('discards late create after %s navigation', async (navigation) => {
    let resolve!: (value: unknown) => void;
    apiMock.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const { result, options, rerender } = renderComposers();
    act(() => result.current.session.setName('planning'));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.session.create();
    });
    if (navigation === 'agent') options.selectedAgentId = 'other';

    if (navigation === 'session') options.sessionId = 'other';
    rerender();
    await act(async () => {
      resolve({});
      await pending;
    });
    expect(options.selectSession).not.toHaveBeenCalled();
    expect(options.reportError).not.toHaveBeenCalled();
  });

  it('discards a late create failure after session navigation away and back', async () => {
    let reject!: (reason: Error) => void;
    apiMock.mockReturnValueOnce(
      new Promise((_done, fail) => {
        reject = fail;
      }),
    );
    const { result, options, rerender } = renderComposers();
    act(() => result.current.session.setName('planning'));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.session.create();
    });
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(1));
    options.sessionId = 'other';
    rerender();
    options.sessionId = '';
    rerender();
    await act(async () => {
      reject(new Error('offline'));
      await pending;
    });
    expect(options.reportError).not.toHaveBeenCalled();
    expect(options.selectSession).not.toHaveBeenCalled();
    expect(result.current.session.error).toBe('');
  });

  it('replays the identical submission after a lost response and reload', async () => {
    apiMock.mockRejectedValueOnce(new Error('response lost'));
    const first = renderComposers();
    act(() => first.result.current.session.setName('planning'));
    await act(() => first.result.current.session.create());
    const submitted = apiMock.mock.calls[0][1]?.body;
    first.unmount();
    const second = renderComposers({ sessions: [{ id: 'planning' }] });
    act(() => second.result.current.session.setName('planning'));
    await act(() => second.result.current.session.create());
    expect(apiMock.mock.calls[1][1]?.body).toBe(submitted);
    expect(second.options.selectSession).toHaveBeenCalledWith('planning');
    expect(localStorage.length).toBe(0);
  });

  it('keeps invalid or duplicate session names in the dialog without network work', async () => {
    const { result } = renderComposers({ sessions: [{ id: 'planning' }] });
    act(() => {
      result.current.session.open();
      result.current.session.setName('planning');
    });
    await act(() => result.current.session.create());

    expect(result.current.session.error).toContain('already exists');
    expect(apiMock).not.toHaveBeenCalled();
  });

  it('discovers server rooms, reopens a restored tab without duplication, and reloads after closing', async () => {
    apiMock.mockResolvedValue({
      ok: true,
      channels: [{ id: 'design', name: 'Design', participantAgentIds: ['smatchet', 'hatchet'] }],
    });
    const existing = {
      id: 'group:local:design',
      label: 'Design',
      kind: 'group' as const,
      channelId: 'design',
    };
    const { result, options, rerender } = renderComposers({ tabs: [existing], groupVisible: true });
    await waitFor(() => expect(result.current.group.rooms).toHaveLength(1));
    act(() => result.current.group.openExisting(result.current.group.rooms[0]));
    expect(options.setTabs).not.toHaveBeenCalled();
    expect(options.setActiveTabId).toHaveBeenCalledWith(existing.id);
    options.groupVisible = false;
    rerender();
    options.groupVisible = true;
    rerender();
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));
    // Closing a tab is a local view operation: the next fetch still discovers the server room.
    rerender();
    expect(result.current.group.rooms[0].id).toBe('design');
  });

  it('opens a server room in a fresh browser without saved tabs', async () => {
    apiMock.mockResolvedValue({
      ok: true,
      channels: [{ id: 'from-server', name: 'Saved room', participantAgentIds: [] }],
    });
    const { result, options } = renderComposers({ groupVisible: true });
    await waitFor(() => expect(result.current.group.rooms).toHaveLength(1));
    act(() => result.current.group.openExisting(result.current.group.rooms[0]));
    const updater = vi.mocked(options.setTabs).mock.calls[0][0] as (
      tabs: never[],
    ) => Array<{ id: string; channelId?: string; targetId?: string }>;
    expect(updater([])).toEqual([
      expect.objectContaining({ id: 'group:from-server', channelId: 'from-server' }),
    ]);
    expect(options.setActiveTabId).toHaveBeenCalledWith('group:from-server');
  });

  it('keeps a failed discovery distinct from an empty room inventory', async () => {
    apiMock.mockRejectedValue(new Error('offline'));
    const { result } = renderComposers({ groupVisible: true });
    await waitFor(() => expect(result.current.group.roomsError).toContain('offline'));
    expect(result.current.group.roomsLoading).toBe(false);
    expect(result.current.group.rooms).toEqual([]);
  });
});

it('never resets a session whose create succeeds after navigation', async () => {
  let resolveFork!: (value: unknown) => void;
  apiMock
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFork = resolve;
      }),
    )
    .mockResolvedValueOnce({});
  const { result, options, rerender } = renderComposers();
  act(() => result.current.session.setName('planning'));
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.session.create();
  });
  options.sessionId = 'other';
  rerender();
  await act(async () => {
    resolveFork({});
    await pending;
  });
  expect(apiMock).toHaveBeenCalledTimes(1);
  expect(options.selectSession).not.toHaveBeenCalled();
});

describe('group deletion', () => {
  const room = { id: 'design', name: 'Design', participantAgentIds: [] };
  beforeEach(() => {
    vi.resetAllMocks();
    apiMock.mockResolvedValue({ ok: true, channels: [room] });
  });
  it('cancels without a request and preserves rooms on server failure', async () => {
    const { result, options } = renderComposers({ groupVisible: true });
    await waitFor(() => expect(result.current.group.rooms).toHaveLength(1));
    act(() => result.current.group.requestDelete(room));
    act(() => result.current.group.cancelDelete());
    await act(() => result.current.group.deleteGroup());
    expect(apiMock).toHaveBeenCalledTimes(1);
    act(() => result.current.group.requestDelete(room));
    apiMock.mockRejectedValueOnce(new Error('offline'));
    await act(() => result.current.group.deleteGroup());
    expect(result.current.group.deleteError).toContain('offline');
    expect(result.current.group.rooms).toHaveLength(1);
    expect(options.setTabs).not.toHaveBeenCalled();
  });
  it.each(['group:design', 'chat', 'group:other'])(
    'removes only matching tabs with active %s and filters stale lists',
    async (active) => {
      const tabs = [
        { id: 'group:design', kind: 'group', channelId: 'design', label: 'Design' },
        { id: 'group:other', kind: 'group', channelId: 'other', label: 'Other' },
      ] as Parameters<typeof useChatComposers>[0]['tabs'];
      const { result, options, rerender } = renderComposers({ tabs, groupVisible: true });
      await waitFor(() => expect(result.current.group.rooms).toHaveLength(1));
      act(() => result.current.group.requestDelete(room));
      apiMock.mockResolvedValueOnce({ ok: true, id: room.id });
      await act(() => result.current.group.deleteGroup());
      expect(apiMock).toHaveBeenLastCalledWith('/api/group-channels/design', { method: 'DELETE' });
      const updateTabs = vi.mocked(options.setTabs).mock.calls.at(-1)![0] as (
        value: typeof tabs,
      ) => typeof tabs;
      expect(updateTabs(tabs)).toEqual([tabs[1]]);
      const updateActive = vi.mocked(options.setActiveTabId).mock.calls.at(-1)![0] as (
        value: string,
      ) => string;
      expect(updateActive(active)).toBe(active === 'group:design' ? 'chat' : active);
      expect(result.current.group.rooms).toEqual([]);
      options.groupVisible = false;
      rerender();
      options.groupVisible = true;
      rerender();
      await waitFor(() => expect(result.current.group.roomsLoading).toBe(false));
      expect(result.current.group.rooms).toEqual([]);
    },
  );
});

it('uses current tab ownership after a pending deletion and blocks reopening', async () => {
  vi.resetAllMocks();
  const room = { id: 'design', name: 'Design', participantAgentIds: [] };
  apiMock.mockResolvedValue({ ok: true, channels: [room] });
  const { result, options, rerender } = renderComposers({ groupVisible: true });
  await waitFor(() => expect(result.current.group.rooms).toHaveLength(1));
  act(() => result.current.group.requestDelete(room));
  let resolve!: (value: unknown) => void;
  apiMock.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.group.deleteGroup();
  });
  act(() => result.current.group.openExisting(room));
  expect(options.setActiveTabId).not.toHaveBeenCalled();
  options.tabs = [{ id: 'restored', kind: 'group', channelId: 'design', label: 'Design' }];
  rerender();
  await act(async () => {
    resolve({ ok: true, id: 'design' });
    await pending;
  });
  const update = vi.mocked(options.setActiveTabId).mock.calls.at(-1)![0] as (id: string) => string;
  expect(update('restored')).toBe('chat');
  expect(update('elsewhere')).toBe('elsewhere');
});

it('records a created room without switching conversations after the operator navigates away', async () => {
  const room = { id: 'created', name: 'New room', participantAgentIds: ['smatchet', 'hatchet'] };
  apiMock.mockResolvedValue({ ok: true, channels: [] });
  const { result, options, rerender } = renderComposers({
    groupVisible: true,
    activeTabId: 'chat',
  });
  await waitFor(() => expect(result.current.group.roomsLoading).toBe(false));
  act(() => {
    result.current.group.open();
    result.current.group.setName(room.name);
    for (const id of room.participantAgentIds) result.current.group.toggleAgent(id);
  });
  let resolve!: (value: unknown) => void;
  apiMock.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.group.create();
    void result.current.group.create();
  });
  expect(apiMock).toHaveBeenCalledTimes(2); // initial directory GET and one POST
  options.groupVisible = false;
  options.activeTabId = 'elsewhere';
  rerender();
  await act(async () => {
    resolve({ ok: true, channel: room });
    await pending;
  });
  expect(result.current.group.rooms).toContainEqual(room);
  expect(options.setTabs).toHaveBeenCalledOnce();
  expect(options.setActiveTabId).not.toHaveBeenCalled();
});

it('renames a background group tab without changing its ID, selecting it, or altering other tabs', async () => {
  apiMock.mockReset();
  const room = { id: 'room-a', name: 'Studio', participantAgentIds: ['a', 'b'] };
  const updated = { ...room, name: 'Council 🐉' };
  const tabs = [
    { id: 'restored', label: 'Studio', kind: 'group' as const, channelId: room.id },
    { id: 'other', label: 'Studio', kind: 'group' as const, channelId: 'room-b' },
  ];
  apiMock
    .mockResolvedValueOnce({ ok: true, channels: [room] })
    .mockResolvedValueOnce({ ok: true, channel: { ...updated, id: 'other' } })
    .mockResolvedValueOnce({ ok: true, channel: updated })
    .mockResolvedValue({ ok: true, channels: [updated] });
  const { result, options } = renderComposers({ groupVisible: true, tabs });
  await waitFor(() => expect(result.current.group.rooms).toHaveLength(1));
  await expect(result.current.group.renameRoom(room.id, updated.name)).rejects.toThrow(
    'Invalid rename',
  );
  expect(options.setTabs).not.toHaveBeenCalled();
  await act(() => result.current.group.renameRoom(room.id, `  ${updated.name}  `));
  expect(apiMock).toHaveBeenNthCalledWith(
    3,
    '/api/group-channels/room-a',
    expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: updated.name }) }),
  );
  expect(result.current.group.rooms).toEqual([updated]);
  const updater = vi.mocked(options.setTabs).mock.calls[0][0];
  expect(typeof updater === 'function' && updater(tabs)).toEqual([
    { ...tabs[0], label: updated.name },
    tabs[1],
  ]);
  expect(options.setActiveTabId).not.toHaveBeenCalled();
});
