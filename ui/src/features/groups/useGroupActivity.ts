import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { api } from '../../app/api';
import type { Tab } from '../../app/types';
import { usePolling } from '../../app/usePolling';
import {
  conversationAuthBlocked,
  conversationCacheGeneration,
  conversationCacheInvalidated,
} from '../chat/chatConversationCache';

type Cursor = { generation: string; lastMessageSequence: string };
type Activity = Cursor & { id: string; name: string };
function validRoom(room: Activity) {
  return (
    room &&
    typeof room.id === 'string' &&
    room.id &&
    typeof room.name === 'string' &&
    typeof room.generation === 'string' &&
    typeof room.lastMessageSequence === 'string' &&
    /^\d+$/.test(room.lastMessageSequence)
  );
}

export function useGroupActivity(
  enabled: readonly string[] = [],
  setEnabled: Dispatch<SetStateAction<string[]>>,
  activeRoom: string | undefined,
  setTabs: Dispatch<SetStateAction<Tab[]>>,
) {
  const cursors = useRef(new Map<string, Cursor>());
  const [unread, setUnread] = useState<string[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const active = useRef(activeRoom);
  useLayoutEffect(() => {
    function invalidate() {
      cursors.current.clear();
      setUnread([]);
      setRevision((n) => n + 1);
    }
    window.addEventListener(conversationCacheInvalidated, invalidate);
    return () => window.removeEventListener(conversationCacheInvalidated, invalidate);
  }, []);
  const clear = useCallback((id: string) => {
    setUnread((ids) => (ids.includes(id) ? ids.filter((key) => key !== id) : ids));
  }, []);
  useLayoutEffect(() => {
    active.current = activeRoom;
    if (activeRoom) clear(activeRoom);
  }, [activeRoom, clear]);

  // Closing dismisses the indicator, not the observed sequence: the very
  // next message must still count, including after an interrupted refresh.
  const dismiss = clear;

  function toggle(id: string, on: boolean) {
    cursors.current.delete(id);
    clear(id);
    setEnabled((ids) =>
      on === ids.includes(id) ? ids : on ? [...ids, id] : ids.filter((key) => key !== id),
    );
  }

  // The transcript can beat the poll. Don't announce an already rendered message
  // when the operator switches away or closes the room between refreshes.
  const markRead = useCallback(
    (id: string, generation: string, sequence: string) => {
      if (!enabled.includes(id) || !/^\d+$/.test(sequence)) return;
      const prior = cursors.current.get(id);
      if (prior?.generation !== generation || BigInt(sequence) > BigInt(prior.lastMessageSequence))
        cursors.current.set(id, { generation, lastMessageSequence: sequence });
    },
    [enabled],
  );

  usePolling(
    async (cancelled, signal) => {
      if (cancelled() || conversationAuthBlocked) return;
      const owner = conversationCacheGeneration;
      const before = new Map(cursors.current);
      const stale = () =>
        cancelled() || conversationAuthBlocked || owner !== conversationCacheGeneration;
      try {
        const result = await api<{ ok: boolean; channels: Activity[] }>(
          '/api/group-channels?view=activity',
          { signal, cache: 'no-store' },
        );
        if (stale()) return;
        if (
          signal.aborted ||
          !result.ok ||
          !Array.isArray(result.channels) ||
          !result.channels.every(validRoom)
        )
          throw new Error('Invalid room activity');
        setUnavailable(false);
        const rooms = new Map(result.channels.map((room) => [room.id, room]));
        const arrived: Activity[] = [];
        for (const id of enabled) {
          const room = rooms.get(id);
          if (!room) {
            toggle(id, false);
            continue;
          }
          const prior = before.get(id);
          if (prior !== cursors.current.get(id)) continue;
          if (
            prior?.generation === room.generation &&
            BigInt(room.lastMessageSequence) <= BigInt(prior.lastMessageSequence)
          )
            continue;
          cursors.current.set(id, room);
          // Initial snapshot is a baseline, never a notification for history.
          if (!prior) continue;
          const reset = prior.generation !== room.generation;
          if (reset) clear(id);
          if (active.current !== id && BigInt(room.lastMessageSequence) > 0n) arrived.push(room);
        }
        if (!arrived.length) return;
        setUnread((ids) => [...new Set([...ids, ...arrived.map((room) => room.id)])]);
        setTabs((current) => {
          const added = arrived.filter(
            (room) => !current.some((tab) => tab.kind === 'group' && tab.channelId === room.id),
          );
          return added.length
            ? [
                ...current,
                ...added.map(
                  ({ id, name }): Tab => ({
                    kind: 'group',
                    id: `group:${id}`,
                    channelId: id,
                    label: name,
                  }),
                ),
              ]
            : current;
        });
      } catch {
        // Retain the last successful cursor for catch-up after a transient outage.
        if (!stale()) setUnavailable(true);
      }
    },
    5_000,
    enabled.length > 0 && !conversationAuthBlocked,
    JSON.stringify([enabled, revision]),
  );
  return {
    enabled,
    toggle,
    dismiss,
    unread,
    markRead,
    unavailable: enabled.length > 0 && unavailable,
  };
}
