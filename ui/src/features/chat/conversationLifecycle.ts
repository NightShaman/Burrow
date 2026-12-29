import { clientBudgets } from '../../app/clientBudgets';

/** Refresh callers may overlap. Only the current request within a lane can publish. */
export function createConversationReadLane() {
  let current: object | undefined;
  let generation = 0;
  return {
    begin() {
      const request = {};
      current = request;
      return () => current === request;
    },
    capture() {
      const captured = generation;
      return () => captured === generation;
    },
    invalidate() {
      generation++;
      current = undefined;
    },
  };
}

/** Newest rows win overlaps. Only durable IDs can carry older rows across reads. */
export function conversationHistoryPrefix<T extends { id?: string }>(older: T[], newest: T[]) {
  const ids = new Set(newest.map((turn) => turn.id));
  return older.filter((turn) => {
    if (!turn.id || ids.has(turn.id)) return false;
    ids.add(turn.id);
    return true;
  });
}

/** A bounded set of server-confirmed snapshots eligible for immediate restore. */
export function createWarmConversations<T>(measure?: (value: T) => number) {
  const entries = new Map<string, T>();
  const stale = new Set<string>();
  const sizes = new Map<string, number>();
  let bytes = 0;
  const forget = (key: string) => {
    entries.delete(key);
    stale.delete(key);
    bytes -= sizes.get(key) ?? 0;
    sizes.delete(key);
  };
  return {
    entries,
    stale,
    remember(key: string, value: T) {
      forget(key);
      const size = measure?.(value) ?? 0;
      if (size > clientBudgets.conversationCacheTotalTextBytes) return [key];
      entries.set(key, value);
      sizes.set(key, size);
      bytes += size;
      const evicted: string[] = [];
      while (
        entries.size > clientBudgets.conversationCacheEntries ||
        bytes > clientBudgets.conversationCacheTotalTextBytes
      ) {
        const oldest = entries.keys().next().value!;
        forget(oldest);
        evicted.push(oldest);
      }
      return evicted;
    },
    restore(key: string) {
      return stale.has(key) ? undefined : entries.get(key);
    },
    forget,
    clear() {
      entries.clear();
      stale.clear();
      sizes.clear();
      bytes = 0;
    },
  };
}

export const conversationAccessRevoked = 'burrow:conversation-access-revoked';
export type ConversationAccessScope = { agentId: string; sessionId: string };

export function conversationAccessLost(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return status === 401 || status === 403 || status === 404 || status === 410;
}

/** Serialize background refreshes and coalesce notifications received during a read. */
export function createConversationRefresh(refresh: () => Promise<void>, current: () => boolean) {
  let active = false;
  let dirty = false;
  return async () => {
    dirty = true;
    if (active) return;
    active = true;
    try {
      while (dirty && current()) {
        dirty = false;
        await refresh();
      }
    } finally {
      active = false;
    }
  };
}

/** Publish only while the caller still owns the conversation read. */
export async function revalidateConversation<T>(
  read: () => Promise<T>,
  current: () => boolean,
  apply: (snapshot: T) => void,
) {
  try {
    const snapshot = await read();
    if (current()) apply(snapshot);
  } catch (error) {
    if (current()) throw error;
  }
}

export const conversationReset = 'burrow:conversation-reset';
