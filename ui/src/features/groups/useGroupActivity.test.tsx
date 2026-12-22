import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { useAppTabs } from '../../app/useAppTabs';
import { useGroupActivity } from './useGroupActivity';

vi.mock('../../app/api', () => ({ api: vi.fn() }));
const fetchActivity = vi.mocked(api);
const room = (id: string, sequence: string, generation = '0') => ({
  id,
  name: 'Studio',
  generation,
  lastMessageSequence: sequence,
});
const advance = async (ms = 5000) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
function mount() {
  return renderHook(() => {
    const { autoOpen, setAutoOpen, tabs, setTabs, activeTabId, setActiveTabId } = useAppTabs();
    const active = tabs.find((t) => t.id === activeTabId)?.channelId;
    const activity = useGroupActivity(autoOpen, setAutoOpen, active, setTabs);
    return {
      ...activity,
      tabs,
      activeTabId,
      setActiveTabId,
      close: (id: string) => {
        activity.dismiss(id);
        setTabs((current) => current.filter((t) => t.channelId !== id));
      },
    };
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  fetchActivity.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('persists opt-ins by ID separately from open tabs; only advancing messages open an inactive tab', async () => {
  const base = '9007199254740992';
  let channels = [room('a', base), room('b', '4')];
  fetchActivity.mockImplementation(async () => ({ ok: true, channels }));
  const first = mount();
  await advance();
  expect(fetchActivity).not.toHaveBeenCalled();
  act(() => first.result.current.toggle('a', true));
  await advance(0);
  first.unmount();
  const { result } = mount();
  await advance(0);
  expect(result.current.enabled).toEqual(['a']);
  channels = [{ ...room('a', base), name: 'Renamed' }, room('b', '5')];
  await advance();
  expect(result.current.tabs).toHaveLength(1);
  channels = [{ ...room('a', '9007199254740993'), name: 'Renamed' }];
  await advance();
  expect(result.current.tabs[1]).toMatchObject({ label: 'Renamed', channelId: 'a' });
  expect(result.current.activeTabId).toBe('chat');
  expect(result.current.unread).toEqual(['a']);
  act(() => result.current.setActiveTabId('group:a'));
  expect(result.current.unread).toEqual([]);
  channels = [room('a', '9007199254740994')];
  await advance();
  expect(result.current.unread).toEqual([]);
  act(() => {
    result.current.markRead('a', '0', '9007199254740995');
    result.current.setActiveTabId('chat');
  });
  channels = [room('a', '9007199254740995')];
  await advance();
  expect(result.current.unread).toEqual([]);
  channels = [room('a', '9007199254740996')];
  await advance();
  expect(result.current.unread).toEqual(['a']);
  expect(result.current.tabs).toHaveLength(2);
  act(() => result.current.close('a'));
  await advance();
  expect(result.current.tabs).toHaveLength(1);
  channels = [room('a', '0', 'new')];
  await advance();
  expect(result.current.tabs).toHaveLength(1);
  channels = [room('a', '123', 'new')];
  await advance();
  expect(result.current.tabs).toHaveLength(2);
  act(() => result.current.toggle('a', false));
  expect(result.current.unread).toEqual([]);
  expect(result.current.tabs).toHaveLength(2);
  fetchActivity.mockClear();
  await advance();
  expect(fetchActivity).not.toHaveBeenCalled();
});

it('shares a request, survives failed refresh, and forgets a deleted room', async () => {
  fetchActivity
    .mockResolvedValueOnce({ ok: true, channels: [room('a', '1'), room('b', '0')] })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ ok: true, channels: [room('b', '8')] });
  const { result } = mount();
  act(() => {
    result.current.toggle('a', true);
    result.current.toggle('b', true);
  });
  await advance(0);
  expect(fetchActivity).toHaveBeenCalledTimes(1);
  expect(fetchActivity).toHaveBeenCalledWith(
    '/api/group-channels?view=activity',
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  await advance();
  expect(result.current.unavailable).toBe(true);
  expect(result.current.enabled).toEqual(['a', 'b']);
  await advance();
  expect(result.current.unavailable).toBe(false);
  expect(result.current.enabled).toEqual(['b']);
  expect(result.current.unread).toEqual(['b']);
});

it('ignores a late response after switch-off and does not replay history on re-enable', async () => {
  let release!: (value: unknown) => void;
  fetchActivity
    .mockResolvedValueOnce({ ok: true, channels: [room('a', '1')] })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValue({ ok: true, channels: [room('a', '3')] });
  const { result } = mount();
  act(() => result.current.toggle('a', true));
  await advance(0);
  await advance();
  act(() => result.current.toggle('a', false));
  release({ ok: true, channels: [room('a', '2')] });
  await advance(0);
  act(() => result.current.toggle('a', true));
  await advance(0);
  expect(result.current.tabs).toHaveLength(1);
  expect(result.current.unread).toEqual([]);
});

it('announces the first new message immediately after closing, even if the next read fails', async () => {
  fetchActivity
    .mockResolvedValueOnce({ ok: true, channels: [room('a', '1')] })
    .mockResolvedValueOnce({ ok: true, channels: [room('a', '2')] })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ ok: true, channels: [room('a', '3')] });
  const { result } = mount();
  act(() => result.current.toggle('a', true));
  await advance(0);
  await advance();
  expect(result.current.unread).toEqual(['a']);
  act(() => result.current.close('a'));
  expect(result.current.unread).toEqual([]);
  expect(result.current.tabs).toHaveLength(1);
  await advance(10000);
  expect(result.current.tabs).toHaveLength(2);
  expect(result.current.unread).toEqual(['a']);
});
