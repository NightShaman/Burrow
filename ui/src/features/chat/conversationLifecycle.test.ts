import { expect, it, vi } from 'vitest';
import { clientBudgets } from '../../app/clientBudgets';
import {
  conversationAccessLost,
  conversationHistoryPrefix,
  createConversationReadLane,
  createConversationRefresh,
  createWarmConversations,
  revalidateConversation,
} from './conversationLifecycle';

it('restores only fresh entries and evicts by entry count and total size', () => {
  const snapshots = createWarmConversations<number>((size) => size);
  const budget = clientBudgets.conversationCacheTotalTextBytes;
  snapshots.remember('direct', 1);
  snapshots.remember('room', budget - 1);
  snapshots.stale.add('room');
  expect(snapshots.restore('room')).toBeUndefined();
  expect(snapshots.restore('direct')).toBe(1);
  snapshots.remember('room', budget);
  expect(snapshots.restore('room')).toBe(budget);
  expect(snapshots.restore('direct')).toBeUndefined();
  snapshots.remember('room', budget + 1);
  expect(snapshots.entries.size).toBe(0);

  for (let i = 0; i <= clientBudgets.conversationCacheEntries; i++)
    snapshots.remember(String(i), 1);
  expect(snapshots.entries.size).toBe(clientBudgets.conversationCacheEntries);
  expect(snapshots.restore('0')).toBeUndefined();
});

it('keeps older history in order and gives the newest page authority over overlaps', () => {
  const first = { id: 'old', content: 'Older message' };
  const overlap = { id: 'shared', content: 'Old copy' };
  const fresh = { id: 'shared', content: 'Updated copy' };
  const legacy = { id: undefined, content: 'No durable identity' };
  expect(conversationHistoryPrefix([first, first, overlap, legacy], [fresh])).toEqual([first]);
});

it('fences superseded results and revoked reads without touching another conversation', async () => {
  const direct = createConversationReadLane();
  const room = createConversationReadLane();
  const apply = vi.fn();
  const staleRoom = room.begin();
  const validRoom = room.capture();
  const freshRoom = room.begin();
  const directRead = direct.begin();
  await revalidateConversation(async () => 'old', staleRoom, apply);
  expect(validRoom()).toBe(true);
  room.invalidate();
  expect(validRoom()).toBe(false);
  await revalidateConversation(
    async () => {
      throw new Error('old failure');
    },
    freshRoom,
    apply,
  );
  await revalidateConversation(async () => 'direct result', directRead, apply);
  expect(apply.mock.calls).toEqual([['direct result']]);
  expect(conversationAccessLost({ status: 403 })).toBe(true);
  expect(conversationAccessLost({ status: 409 })).toBe(false);
});

it('coalesces live signals and stops reading when their owner leaves', async () => {
  let finish!: () => void;
  let current = true;
  const read = vi.fn(async () => {});
  read.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const refresh = createConversationRefresh(read, () => current);
  const pending = refresh();
  await Promise.all([refresh(), refresh(), refresh()]);
  expect(read).toHaveBeenCalledTimes(1);
  finish();
  await pending;
  expect(read).toHaveBeenCalledTimes(2);
  current = false;
  await refresh();
  expect(read).toHaveBeenCalledTimes(2);
});
