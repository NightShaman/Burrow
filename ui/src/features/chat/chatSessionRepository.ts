import { api, type ChatSession, type SessionSummary } from '../../app/api';
import { secureUuid } from '../../app/secureUuid';
import { clientBudgets } from '../../app/clientBudgets';
import { readStoredValue, removeStorage, writeStoredValue } from '../../app/browserStorage';
import { conversationCacheGeneration } from './chatConversationCache';
import {
  conversationAccessLost,
  conversationHistoryPrefix,
  createConversationReadLane,
  createWarmConversations,
} from './conversationLifecycle';

export const sessionListCacheStorageKey = 'hc.chatSessions.v1';
const sessionListCacheVersion = 1;
const sessionListCacheLimit = 16;

type SessionListCacheEntry = { savedAt: number; sessions: SessionSummary[] };
type SessionListCache = Record<string, SessionListCacheEntry>;

function isSessionListCacheEntry(value: unknown): value is SessionListCacheEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.savedAt === 'number' &&
    Number.isFinite(entry.savedAt) &&
    Array.isArray(entry.sessions)
  );
}

function isSessionListCache(value: unknown): value is SessionListCache {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(isSessionListCacheEntry)
  );
}

function readSessionListEntries(storage?: Storage | null): SessionListCache {
  return readStoredValue({
    key: sessionListCacheStorageKey,
    version: sessionListCacheVersion,
    fallback: {},
    validate: isSessionListCache,
    decodeLegacy: (_raw, parsed) => (isSessionListCache(parsed) ? parsed : undefined),
    storage,
  });
}

export function clearSessionListCache() {
  removeStorage(sessionListCacheStorageKey);
}

export function readSessionListCache(
  agentId: string,
  storage?: Storage | null,
): SessionSummary[] | null {
  return readSessionListEntries(storage)[agentId]?.sessions ?? null;
}

export function writeSessionListCache(
  agentId: string,
  sessions: SessionSummary[],
  storage?: Storage | null,
) {
  const stored = readSessionListEntries(storage);
  const newestSavedAt = Object.values(stored).reduce(
    (latest, entry) => Math.max(latest, entry.savedAt),
    0,
  );
  const savedAt = Math.max(Date.now(), newestSavedAt + 1);
  const entries = Object.entries({ ...stored, [agentId]: { savedAt, sessions } })
    .sort(([aKey, a], [bKey, b]) => b.savedAt - a.savedAt || aKey.localeCompare(bKey))
    .slice(0, sessionListCacheLimit);
  writeStoredValue(
    sessionListCacheStorageKey,
    sessionListCacheVersion,
    Object.fromEntries(entries),
    storage,
  );
}

export type ChatSessionRepository = {
  listSessions: (agentId: string) => Promise<SessionSummary[]>;
  loadSession: (agentId: string, sessionId: string) => Promise<ChatSession>;
  loadSessionIfCurrent: (
    agentId: string,
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<ChatSession | null>;
  loadOlder: (agentId: string, sessionId: string) => Promise<ChatSession>;
  captureIdentity: (agentId: string, sessionId: string) => Promise<string>;
  invalidateSession: (agentId: string, sessionId: string) => void;
  resetSession: (
    agentId: string,
    sessionId: string,
    deletion?: { expectedSessionUuid: string },
  ) => Promise<void>;
  revokeAgentAccess: (agentId: string, sessionIds: string[], error: unknown) => void;
};

/** Provides local-runtime chat session requests. */
export function createChatSessionRepository(
  onAccessLost?: (agentId: string, sessionId: string, error: unknown) => void,
): ChatSessionRepository {
  const pages = createWarmConversations<ChatSession>();
  const loaded = pages.entries;
  // Only rows actually returned by an explicit older-page request may survive
  // a newest-page refresh. Missing rows from a previous newest page are not a
  // known older prefix and may have been removed on the server.
  const olderPrefixIds = new Map<string, Set<string>>();
  let cacheGeneration = conversationCacheGeneration;
  const syncCacheGeneration = () => {
    if (cacheGeneration === conversationCacheGeneration) return;
    cacheGeneration = conversationCacheGeneration;
    pages.clear();
    olderPrefixIds.clear();
    // In-flight reads from before a purge must not win against a new read.
    for (const { lane } of readLanes.values()) lane.invalidate();
    readLanes.clear();
    olderRequests.clear();
  };
  const epochs = new Map<string, number>();
  const readLanes = new Map<
    string,
    { lane: ReturnType<typeof createConversationReadLane>; reads: number }
  >();
  const olderRequests = new Map<string, object>();
  const resets = new Map<string, Promise<void>>();
  const remember = (key: string, session: ChatSession) => {
    for (const evicted of pages.remember(key, session)) olderPrefixIds.delete(evicted);
  };
  const key = (agentId: string, sessionId: string) => JSON.stringify([agentId, sessionId]);
  const invalidateSession = (agentId: string, sessionId: string) => {
    const cacheKey = key(agentId, sessionId);
    pages.forget(cacheKey);
    olderPrefixIds.delete(cacheKey);
    olderRequests.delete(cacheKey);
    readLanes.get(cacheKey)?.lane.invalidate();
  };
  const revokeAccess = (agentId: string, sessionId: string, error: unknown) => {
    invalidateSession(agentId, sessionId);
    onAccessLost?.(agentId, sessionId, error);
  };
  const read = async (
    agentId: string,
    sessionId: string,
    before?: string | null,
    signal?: AbortSignal,
  ) => {
    const path = `/api/sessions/${encodeURIComponent(sessionId)}?agentId=${encodeURIComponent(agentId)}${before ? `&before=${encodeURIComponent(before)}` : ''}`;
    const response = signal
      ? await api<{ session: ChatSession }>(path, { signal })
      : await api<{ session: ChatSession }>(path);
    return response.session;
  };
  const sameGeneration = (a: ChatSession, b: ChatSession) =>
    a.sessionUuid === b.sessionUuid &&
    (a.metadata?.resetGeneration ?? 0) === (b.metadata?.resetGeneration ?? 0) &&
    a.metadata?.resetAt === b.metadata?.resetAt;
  const merge = (older: ChatSession, newer: ChatSession): ChatSession => {
    const olderTurns = conversationHistoryPrefix(older.turns ?? [], newer.turns ?? []);
    const olderRuns = new Set(
      olderTurns.filter((turn) => turn.role === 'assistant').map((turn) => turn.runId),
    );
    const newerRuns = new Set(
      newer.turns?.filter((turn) => turn.role === 'assistant').map((turn) => turn.runId),
    );
    for (const activity of newer.activities ?? []) newerRuns.add(activity.runId);
    const olderActivities = older.activities?.filter(
      (activity) =>
        activity.runId && olderRuns.has(activity.runId) && !newerRuns.has(activity.runId),
    );
    return {
      ...newer,
      turns: [...olderTurns, ...(newer.turns ?? [])],
      ...(olderActivities?.length
        ? { activities: [...olderActivities, ...(newer.activities ?? [])] }
        : {}),
    };
  };
  // Recovery must not acknowledge a superseded read using a cached fallback.
  function loadNewest(agentId: string, sessionId: string): Promise<ChatSession>;
  function loadNewest(
    agentId: string,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<ChatSession | null>;
  async function loadNewest(
    agentId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ChatSession | null> {
    syncCacheGeneration();
    const cacheGenerationAtStart = cacheGeneration;
    const cacheKey = key(agentId, sessionId);
    if (resets.has(cacheKey)) await resets.get(cacheKey);
    const epoch = epochs.get(cacheKey) ?? 0;
    const active = readLanes.get(cacheKey) ?? { lane: createConversationReadLane(), reads: 0 };
    readLanes.set(cacheKey, active);
    const { lane } = active;
    active.reads++;
    const isLatest = lane.begin();
    const valid = lane.capture();
    let page: ChatSession;
    try {
      page = await read(agentId, sessionId, undefined, signal);
    } catch (error) {
      if (epoch !== (epochs.get(cacheKey) ?? 0))
        return signal ? null : loadNewest(agentId, sessionId);
      if (
        !signal?.aborted &&
        cacheGenerationAtStart === conversationCacheGeneration &&
        isLatest() &&
        conversationAccessLost(error)
      )
        revokeAccess(agentId, sessionId, error);
      throw error;
    } finally {
      active.reads--;
      if (!active.reads && readLanes.get(cacheKey) === active) readLanes.delete(cacheKey);
    }
    syncCacheGeneration();
    if (epoch !== (epochs.get(cacheKey) ?? 0))
      return signal ? null : loadNewest(agentId, sessionId);
    if (cacheGenerationAtStart !== cacheGeneration)
      return signal ? null : { id: sessionId, turns: [] };
    if (!valid()) {
      if (signal) return null;
      throw new Error('Conversation read invalidated');
    }
    if (signal?.aborted || !isLatest()) return signal ? null : (loaded.get(cacheKey) ?? page);
    const previous = loaded.get(key(agentId, sessionId));
    if (
      previous &&
      previous.sessionUuid === page.sessionUuid &&
      (previous.metadata?.resetGeneration ?? 0) > (page.metadata?.resetGeneration ?? 0)
    )
      return previous;
    // Preserve only explicitly paginated older rows, not every missing row
    // previously returned by a newest-page read. Adopt the fresh cursor.
    if (previous && !sameGeneration(previous, page)) olderPrefixIds.delete(cacheKey);
    const prefix = olderPrefixIds.get(cacheKey);
    const session =
      previous && sameGeneration(previous, page) && prefix?.size
        ? merge(
            {
              ...previous,
              turns: previous.turns?.filter((turn) => turn.id && prefix.has(turn.id)),
            },
            page,
          )
        : page;
    remember(cacheKey, session);
    return session;
  }
  const repository: ChatSessionRepository = {
    invalidateSession(agentId, sessionId) {
      syncCacheGeneration();
      const cacheKey = key(agentId, sessionId);
      epochs.set(cacheKey, (epochs.get(cacheKey) ?? 0) + 1);
      invalidateSession(agentId, sessionId);
    },
    async listSessions(agentId) {
      const generation = conversationCacheGeneration;
      const response = await api<{ sessions: SessionSummary[] }>(
        `/api/sessions?agentId=${encodeURIComponent(agentId)}`,
      );
      if (generation === conversationCacheGeneration)
        writeSessionListCache(agentId, response.sessions);
      return response.sessions;
    },
    loadSession: loadNewest,
    loadSessionIfCurrent: loadNewest,
    revokeAgentAccess(agentId, sessionIds, error) {
      const sessions = new Set(sessionIds);
      for (const cacheKey of [...loaded.keys(), ...readLanes.keys(), ...olderRequests.keys()]) {
        const [agent, id] = JSON.parse(cacheKey) as [string, string];
        if (agent === agentId) sessions.add(id);
      }
      for (const id of sessions) revokeAccess(agentId, id, error);
      const lists = readSessionListEntries();
      if (!Object.hasOwn(lists, agentId)) return;
      delete lists[agentId];
      writeStoredValue(sessionListCacheStorageKey, sessionListCacheVersion, lists);
    },
    async loadOlder(agentId, sessionId) {
      syncCacheGeneration();
      const cacheGenerationAtStart = cacheGeneration;
      const cacheKey = key(agentId, sessionId);
      if (resets.has(cacheKey)) await resets.get(cacheKey);
      const epoch = epochs.get(cacheKey) ?? 0;
      const previous = loaded.get(cacheKey);
      if (!previous?.hasMore || !previous.nextCursor)
        return previous ?? this.loadSession(agentId, sessionId);
      const request = {};
      olderRequests.set(cacheKey, request);
      try {
        let page = await read(agentId, sessionId, previous.nextCursor);
        // Refresh may have moved the cursor back to the newest page. Walk only
        // on explicit demand until the already loaded prefix is crossed.
        const oldestId = previous.turns?.find((turn) => turn.id)?.id;
        const visited = new Set([previous.nextCursor]);
        while (
          oldestId &&
          cacheGenerationAtStart === conversationCacheGeneration &&
          olderRequests.get(cacheKey) === request &&
          epoch === (epochs.get(cacheKey) ?? 0) &&
          sameGeneration(previous, page) &&
          !page.turns?.some((turn) => turn.id === oldestId) &&
          page.hasMore &&
          page.nextCursor &&
          !visited.has(page.nextCursor) &&
          visited.size < clientBudgets.conversationCacheEntries &&
          page.turns?.every((turn) => previous.turns?.some((old) => old.id === turn.id))
        ) {
          visited.add(page.nextCursor);
          page = await read(agentId, sessionId, page.nextCursor);
        }
        syncCacheGeneration();
        if (epoch !== (epochs.get(cacheKey) ?? 0)) return this.loadSession(agentId, sessionId);
        const current = loaded.get(cacheKey) ?? previous;
        if (cacheGenerationAtStart !== cacheGeneration || olderRequests.get(cacheKey) !== request) {
          const latest = loaded.get(cacheKey);
          if (latest) return latest;
          throw new Error('Conversation history read invalidated');
        }
        if (!sameGeneration(current, page)) return current;
        const prefix = olderPrefixIds.get(cacheKey) ?? new Set<string>();
        // A concurrent newest refresh may already have replaced the boundary
        // we paginated from. Keep that boundary only after this page succeeds.
        const boundary = merge(previous, current);
        // Once an older page is fetched, the current newest boundary belongs
        // to the loaded scrollback as well; the next newest page can shift.
        for (const turn of [...(page.turns ?? []), ...(previous.turns ?? [])])
          if (turn.id) prefix.add(turn.id);
        olderPrefixIds.set(cacheKey, prefix);
        const session = {
          ...merge(page, boundary),
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        };
        remember(cacheKey, session);
        return session;
      } catch (error) {
        // A reset owns the boundary even when the obsolete request failed.
        if (epoch !== (epochs.get(cacheKey) ?? 0)) return this.loadSession(agentId, sessionId);
        if (
          cacheGenerationAtStart === conversationCacheGeneration &&
          olderRequests.get(cacheKey) === request &&
          conversationAccessLost(error)
        )
          revokeAccess(agentId, sessionId, error);
        if (!(error instanceof Error) || !error.message.includes('archive_cursor_invalid'))
          throw error;
        if (olderRequests.get(cacheKey) !== request) return loaded.get(cacheKey) ?? previous;
        // Append/compaction invalidates cursors; a reset instead replaces the
        // generation. Never clear a conversation just because a cursor expired.
        return this.loadSession(agentId, sessionId);
      } finally {
        if (olderRequests.get(cacheKey) === request) olderRequests.delete(cacheKey);
      }
    },
    async captureIdentity(agentId, sessionId) {
      syncCacheGeneration();
      const known = loaded.get(key(agentId, sessionId))?.sessionUuid;
      if (known) return known;
      const session = await read(agentId, sessionId);
      if (
        session.id !== sessionId ||
        typeof session.sessionUuid !== 'string' ||
        !session.sessionUuid.trim()
      )
        throw new Error('Session identity unavailable. Refresh the session.');
      return session.sessionUuid;
    },
    async resetSession(agentId, sessionId, deletion) {
      const sessionPath = `/api/sessions/${encodeURIComponent(sessionId)}?agentId=${encodeURIComponent(agentId)}`;
      if (deletion) {
        const result = await api<{
          ok: boolean;
          deletedSessionUuid: string;
          sessionUuid: string;
          sessionId: string;
          agentId: string;
        }>(
          sessionPath,
          {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(deletion),
          },
          { deadlineMs: clientBudgets.sessionResetDeadlineMs },
        );
        if (
          result?.ok !== true ||
          result.agentId !== agentId ||
          result.sessionId !== sessionId ||
          result.deletedSessionUuid !== deletion.expectedSessionUuid ||
          typeof result.sessionUuid !== 'string' ||
          !result.sessionUuid.trim() ||
          result.sessionUuid === result.deletedSessionUuid
        )
          throw new Error('Deletion could not be confirmed. Refresh the session.');
        pages.forget(key(agentId, sessionId));
        olderPrefixIds.delete(key(agentId, sessionId));
        return;
      }
      pages.forget(key(agentId, sessionId));
      olderPrefixIds.delete(key(agentId, sessionId));
      const operationId = secureUuid();
      try {
        await api(
          `/api/sessions/${encodeURIComponent(sessionId)}/reset?agentId=${encodeURIComponent(agentId)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operationId }),
          },
          { deadlineMs: clientBudgets.sessionResetDeadlineMs },
        );
      } catch (error) {
        // A lost response is not proof the destructive operation failed. Never retry
        // the POST: only accept an authoritative read of this exact operation.
        const status = (error as { status?: number } | null)?.status;
        if (status && status >= 400 && status < 500 && status !== 408) throw error;
        try {
          const { session } = await api<{ session: ChatSession }>(sessionPath, {
            cache: 'no-store',
          });
          if (
            session.id === sessionId &&
            session.metadata?.resetOperationId === operationId &&
            typeof session.metadata.resetGeneration === 'number' &&
            Number.isSafeInteger(session.metadata.resetGeneration) &&
            session.metadata.resetGeneration > 0 &&
            Array.isArray(session.turns) &&
            session.turns.length === 0
          )
            return;
        } catch {
          // Preserve the current conversation/composer when verification is unavailable.
        }
        throw new Error(
          'Reset outcome could not be confirmed. Refresh the session before trying again.',
        );
      }
    },
  };
  return {
    ...repository,
    resetSession(agentId, sessionId, deletion) {
      syncCacheGeneration();
      const cacheKey = key(agentId, sessionId);
      epochs.set(cacheKey, (epochs.get(cacheKey) ?? 0) + 1);
      const reset = (resets.get(cacheKey) ?? Promise.resolve()).then(() =>
        repository.resetSession(agentId, sessionId, deletion),
      );
      resets.set(cacheKey, reset);
      void reset
        .finally(() => {
          if (resets.get(cacheKey) === reset) resets.delete(cacheKey);
        })
        .catch(() => undefined);
      return reset;
    },
  };
}
