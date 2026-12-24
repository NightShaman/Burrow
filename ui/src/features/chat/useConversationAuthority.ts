import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clientBudgets } from '../../app/clientBudgets';
import { type ChatSession, type SessionTurn } from '../../app/api';
import {
  conversationCacheGeneration,
  conversationCacheKey,
  conversationCacheInvalidated,
  suspendConversationAccess,
  resumeConversationAccess,
  readConversationCache,
  writeConversationCache,
  type ConversationCache,
} from './chatConversationCache';
import { cachedTurnsForSession, reconcileSessionTurns } from './chatTurnReconciliation';
import {
  conversationAccessRevoked,
  createWarmConversations,
  type ConversationAccessScope,
} from './conversationLifecycle';
import { createChatSessionRepository } from './chatSessionRepository';

/** Mounted-workspace read authority. Owns repository lifetime, navigation read
 * deduplication, persisted reconciliation input, pending acknowledgements and
 * bounded live freshness. Selection/UI state never grants disk snapshots freshness.
 */
export function useConversationAuthority(
  onInvalidate: (key?: string, error?: unknown) => void,
  agentId = '',
  sessionId = '',
) {
  const [olderState, setOlderState] = useState({ key: '', hasMore: false, loading: false });
  const olderRequest = useRef<object | null>(null);
  const olderBySession = useRef(new Map<string, boolean>());
  // Conversation ownership is independent of composer/attachment lifetime.
  const selectionKey = conversationCacheKey(agentId, sessionId);
  const selection = useRef({ key: selectionKey });
  if (selection.current.key !== selectionKey) {
    selection.current = { key: selectionKey };
    olderRequest.current = null;
  }
  const showOlderState = useCallback((agentId: string, id: string, session: ChatSession) => {
    const key = conversationCacheKey(agentId, id);
    if (conversationCacheRef.current[key] !== undefined)
      olderBySession.current.set(key, Boolean(session.hasMore));
    if (selection.current.key !== key) return;
    setOlderState({
      key,
      hasMore: Boolean(session.hasMore),
      loading: olderRequest.current !== null,
    });
  }, []);
  const restoreOlderState = useCallback((key: string) => {
    setOlderState({ key, hasMore: olderBySession.current.get(key) ?? false, loading: false });
  }, []);
  const invalidateRef = useRef(onInvalidate);
  invalidateRef.current = onInvalidate;
  const accessLost = useRef<(scope: ConversationAccessScope, error: unknown) => void>(() => {});
  const denied = useMemo(() => createWarmConversations<true>(), []);
  const hasAccess = useCallback((key: string) => !denied.entries.has(key), [denied]);
  const sessionRepository = useMemo(
    () =>
      createChatSessionRepository((agent, id, error) =>
        accessLost.current({ agentId: agent, sessionId: id }, error),
      ),
    [],
  );
  // A read may finish after navigation. Only its caller, after validating its
  // scope, may change the pagination state of the displayed conversation.
  const loadSession = useCallback(
    (agentId: string, id: string) => sessionRepository.loadSession(agentId, id),
    [sessionRepository],
  );
  const navigationReads = useRef(new Map<string, Promise<ChatSession>>());
  const loadNavigationSession = useCallback(
    (agentId: string, id: string) => {
      const key = JSON.stringify([conversationCacheGeneration, agentId, id]);
      const existing = navigationReads.current.get(key);
      if (existing) return existing;
      const pending = loadSession(agentId, id);
      navigationReads.current.set(key, pending);
      void pending
        .finally(() => {
          if (navigationReads.current.get(key) === pending) navigationReads.current.delete(key);
        })
        .catch(() => undefined);
      return pending;
    },
    [loadSession],
  );
  const recoveryReads = useRef(new Map<string, AbortSignal>());
  const loadRecoverySession = useCallback(
    async (agentId: string, id: string, signal: AbortSignal) => {
      const key = JSON.stringify([conversationCacheGeneration, agentId, id]);
      // A pending navigation or warm read already owns this slot. Recovery must
      // retry, not acknowledge their potentially pre-completion snapshot.
      if (navigationReads.current.has(key)) return null;
      recoveryReads.current.set(key, signal);
      try {
        return await sessionRepository.loadSessionIfCurrent(agentId, id, signal);
      } finally {
        if (recoveryReads.current.get(key) === signal) recoveryReads.current.delete(key);
      }
    },
    [sessionRepository],
  );
  const pendingTurnsRef = useRef(new Map<string, SessionTurn[]>());
  const conversationCacheRef = useRef<ConversationCache>({});
  // Local turns bridge persistence lag only until the server acknowledges each
  // run/role. Completing a stream is not a transcript acknowledgement.
  const reconcileSnapshot = useCallback(
    (cacheKey: string, session: ChatSession, cachedTurns: SessionTurn[]) => {
      const pending = cachedTurnsForSession(session, pendingTurnsRef.current.get(cacheKey) ?? []);
      const next = reconcileSessionTurns(session, cachedTurns, pending);
      const acknowledged = new Set(
        (session.turns ?? []).map((turn) => `${turn.runId}:${turn.role}`),
      );
      const remaining = pending.filter((turn) => !acknowledged.has(`${turn.runId}:${turn.role}`));
      if (remaining.length) pendingTurnsRef.current.set(cacheKey, remaining);
      else pendingTurnsRef.current.delete(cacheKey);
      return next;
    },
    [],
  );
  // Disk snapshots are restoration/reconciliation input only. Only snapshots
  // confirmed during this mounted workspace can paint an instant return.
  const warm = useMemo(() => createWarmConversations<string>(), []);
  const liveSnapshots = useRef(warm.entries);
  const staleSnapshots = useRef(warm.stale);
  const restoreSnapshot = useCallback(
    (key: string) =>
      warm.restore(key) !== undefined ? conversationCacheRef.current[key] : undefined,
    [warm],
  );
  const cacheInitialized = useRef(false);
  if (!cacheInitialized.current) {
    conversationCacheRef.current = readConversationCache();
    cacheInitialized.current = true;
  }
  // Keep serialization and synchronous storage off the transcript paint path.
  // Coalesce rapid stream completion + refresh; purges discard queued writes.
  const dirty = useRef(new Set<string>());
  const idle = useRef<number | null>(null);
  const flush = useCallback(() => {
    if (idle.current !== null) window.cancelIdleCallback(idle.current);
    idle.current = null;
    for (const key of dirty.current) writeConversationCache(conversationCacheRef.current, key);
    dirty.current.clear();
  }, []);
  const forgetSnapshot = useCallback(
    (key: string) => {
      if (selection.current.key === key) {
        olderRequest.current = null;
        setOlderState({ key, hasMore: false, loading: false });
      }
      olderBySession.current.delete(key);
      pendingTurnsRef.current.delete(key);
      warm.forget(key);
    },
    [warm],
  );
  const rememberLiveSnapshot = useCallback(
    (key: string, version: string) => {
      denied.forget(key);
      warm.remember(key, version);
    },
    [denied, warm],
  );
  accessLost.current = (scope, error) => {
    const key = conversationCacheKey(scope.agentId, scope.sessionId);
    denied.remember(key, true);
    forgetSnapshot(key);
    delete conversationCacheRef.current[key];
    dirty.current.delete(key);
    writeConversationCache({}, key);
    window.dispatchEvent(new CustomEvent(conversationAccessRevoked, { detail: scope }));
    if (selection.current.key === key) invalidateRef.current(key, error);
  };
  useEffect(() => {
    window.addEventListener('pagehide', flush);
    const invalidate = () => {
      dirty.current.clear();
      conversationCacheRef.current = {};
      olderBySession.current.clear();
      olderRequest.current = null;
      setOlderState({ key: selection.current.key, hasMore: false, loading: false });
      navigationReads.current.clear();
      recoveryReads.current.clear();
      pendingTurnsRef.current.clear();
      warm.clear();
      denied.clear();
      invalidateRef.current();
    };
    window.addEventListener(conversationCacheInvalidated, invalidate);
    window.addEventListener('burrow:auth-required', suspendConversationAccess);
    window.addEventListener('burrow:auth-restored', resumeConversationAccess);
    return () => {
      window.removeEventListener(conversationCacheInvalidated, invalidate);
      window.removeEventListener('burrow:auth-required', suspendConversationAccess);
      window.removeEventListener('burrow:auth-restored', resumeConversationAccess);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [denied, flush, warm]);
  const commitSnapshot = useCallback(
    (key: string, turns: SessionTurn[]) => {
      const cache = conversationCacheRef.current;
      delete cache[key];
      cache[key] = turns;
      dirty.current.add(key);
      const keys = Object.keys(cache);
      if (keys.length > clientBudgets.conversationCacheEntries) {
        const evicted = keys.find((candidate) => candidate !== selection.current.key)!;
        if (dirty.current.has(evicted)) flush();
        delete cache[evicted];
        forgetSnapshot(evicted);
      }
      if (!turns.length || typeof window.requestIdleCallback !== 'function') flush();
      else if (idle.current === null)
        idle.current = window.requestIdleCallback(flush, { timeout: 1000 });
    },
    [flush, forgetSnapshot],
  );
  const appendLocalTurn = useCallback(
    (key: string, turn: SessionTurn) => {
      if (turn.runId && (turn.role === 'user' || turn.role === 'assistant'))
        pendingTurnsRef.current.set(key, [
          ...(pendingTurnsRef.current.get(key) ?? []).filter(
            (pending) => pending.runId !== turn.runId || pending.role !== turn.role,
          ),
          turn,
        ]);
      const next = [...(conversationCacheRef.current[key] ?? []), turn];
      commitSnapshot(key, next);
      return next;
    },
    [commitSnapshot],
  );
  const resetSnapshot = useCallback(
    (key: string) => {
      // A successful same-session reset invalidates paging ownership, not just
      // the snapshot. Old completions (including errors) cannot repaint it.
      forgetSnapshot(key);
      commitSnapshot(key, []);
    },
    [commitSnapshot, forgetSnapshot],
  );
  const revokeAgentAccess = useCallback(
    (agent: string, error: unknown) => {
      const prefix = `${agent}:`;
      const keys = new Set([...Object.keys(conversationCacheRef.current), selection.current.key]);
      const ids = [...keys]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
      for (const id of ids)
        navigationReads.current.delete(JSON.stringify([conversationCacheGeneration, agent, id]));
      sessionRepository.revokeAgentAccess(agent, ids, error);
    },
    [sessionRepository],
  );
  const loadOlder = useCallback(
    async (
      agentId: string,
      id: string,
      display: (turns: SessionTurn[]) => void,
      reportError: (message: string) => void,
    ) => {
      if (olderRequest.current || !agentId || !id) return;
      const scope = selection.current;
      const key = conversationCacheKey(agentId, id);
      const generation = conversationCacheGeneration;
      const request = {};
      olderRequest.current = request;
      setOlderState((current) => ({ ...current, loading: true }));
      try {
        const session = await sessionRepository.loadOlder(agentId, id);
        if (
          selection.current !== scope ||
          olderRequest.current !== request ||
          generation !== conversationCacheGeneration
        )
          return;
        const next = reconcileSnapshot(key, session, conversationCacheRef.current[key] ?? []);
        commitSnapshot(key, next);
        display(next);
        showOlderState(agentId, id, session);
      } catch (error) {
        if (
          selection.current === scope &&
          olderRequest.current === request &&
          generation === conversationCacheGeneration
        )
          reportError(`Could not load older messages: ${(error as Error).message}`);
      } finally {
        if (selection.current === scope && olderRequest.current === request) {
          olderRequest.current = null;
          setOlderState((current) => ({ ...current, loading: false }));
        }
      }
    },
    [sessionRepository, reconcileSnapshot, commitSnapshot, showOlderState],
  );
  return {
    olderState,
    hasAccess,
    revokeAgentAccess,
    restoreSnapshot,
    showOlderState,
    restoreOlderState,
    loadOlder,
    commitSnapshot,
    appendLocalTurn,
    resetSnapshot,
    forgetSnapshot,
    sessionRepository,
    loadSession,
    navigationReads,
    loadRecoverySession,
    recoveryReads,
    loadNavigationSession,
    pendingTurnsRef,
    conversationCacheRef,
    reconcileSnapshot,
    liveSnapshots,
    staleSnapshots,
    rememberLiveSnapshot,
  };
}
