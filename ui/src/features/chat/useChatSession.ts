import { useConversationAuthority } from './useConversationAuthority';
import { useConversationSelection } from './useConversationSelection';
import { useConversationRevalidation } from './useConversationRevalidation';
import { conversationAccessLost, revalidateConversation } from './conversationLifecycle';
import { shareChatRows } from './chatValueEquality';
import { useChatRecovery } from './useChatRecovery';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useChatComposer } from './useChatComposer';
import {
  textFromChatValue,
  type SessionSummary,
  type SessionTurn,
  type ToolActivity,
} from '../../app/api';
import {
  conversationAuthBlocked,
  conversationCacheGeneration,
  conversationCacheKey,
  conversationOwnerGeneration,
} from './chatConversationCache';
import { finalizeThoughtProgress } from './chatThoughtProgress';
import { chatTerminalMetadata } from './chatTerminal';
import { clearSessionListCache, readSessionListCache } from './chatSessionRepository';

export { conversationCacheKey } from './chatConversationCache';

/** Owns conversation freshness, navigation, and runtime reconciliation. */
export function useChatSession(selectedAgentId: string) {
  const [sessionId, setSessionId] = useState('');
  const [ownerGeneration, setOwnerGeneration] = useState(conversationOwnerGeneration);
  const authority = useConversationAuthority(
    (key, error) => {
      setTurns([]);
      if (ownerGeneration !== conversationOwnerGeneration) {
        setOwnerGeneration(conversationOwnerGeneration);
        setSessions([]);
        clearSessionListCache();
        setErrorsByConversation({});
        sessionIdByAgentRef.current = {};
        parentSessionIdByAgentRef.current = {};
        childSessionsRef.current.clear();
        toolActivityByRunRef.current = {};
        setSessionId('');
        setIsNewSession(false);
        clearActivity();
      } else if (key) {
        clearActivity();
        setIsLoadingConversation(false);
        setErrorsByConversation((current) => ({
          ...current,
          [key]: `Could not access conversation: ${(error as Error).message}`,
        }));
      }
    },
    selectedAgentId,
    sessionId,
  );
  const {
    commitSnapshot,
    hasAccess,
    revokeAgentAccess,
    appendLocalTurn,
    resetSnapshot,
    forgetSnapshot,
    sessionRepository,
    loadSession,
    navigationReads,
    loadNavigationSession,
    loadRecoverySession,
    pendingTurnsRef,
    conversationCacheRef,
    reconcileSnapshot,
    restoreSnapshot,
    rememberLiveSnapshot,
    olderState,
    showOlderState,
    restoreOlderState,
  } = authority;
  const [isNewSession, commitIsNewSession] = useState(false);
  const isNewSessionRef = useRef(false);
  const setIsNewSession = useCallback((next: boolean) => {
    isNewSessionRef.current = next;
    commitIsNewSession(next);
  }, []);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [turns, setTurns] = useState<SessionTurn[]>([]);
  const attachmentKey = JSON.stringify([ownerGeneration, selectedAgentId, sessionId]);
  const attachmentScopeRef = useRef({ key: attachmentKey });
  if (attachmentScopeRef.current.key !== attachmentKey) {
    attachmentScopeRef.current = { key: attachmentKey };
  }
  const attachmentScope = attachmentScopeRef.current;
  const isAttachmentScopeCurrent = useCallback(
    () => attachmentScopeRef.current === attachmentScope,
    [attachmentScope],
  );
  const {
    draft,
    setDraft,
    attached,
    setAttachment,
    clearAttachment,
    removeAttachment,
    composerResetGeneration,
    noteComposerReset,
  } = useChatComposer(selectedAgentId, sessionId, attachmentScope, isAttachmentScopeCurrent);

  const [isLoadingConversation, setIsLoadingConversation] = useState(false);
  const childSessionsRef = useRef(new Set<string>());
  const [, setToolActivityVersion] = useState(0);
  // Track the displayed session separately from each agent’s return anchor.
  // A child selection must not replace the root used when returning to its agent.
  const sessionIdByAgentRef = useRef<Record<string, string>>({});
  const parentSessionIdByAgentRef = useRef<Record<string, string>>({});
  const toolActivityByRunRef = useRef<Record<string, ToolActivity>>({});
  // Sending the first message of a reset session already supplies the local
  // transcript. Do not let the loader replace that optimistic turn with the
  // reset session's still-empty server snapshot.
  const skipNextConversationLoadRef = useRef<string | null>(null);
  const selectedChatRef = useRef({ agentId: selectedAgentId, sessionId });
  // State updates from an effect cannot protect the render that follows an
  // agent selection. Keep the last committed agent so consumers can treat that
  // handoff as loading synchronously, before the empty-session view is eligible.
  const committedAgentIdRef = useRef(selectedAgentId);
  const isSwitchingAgent = committedAgentIdRef.current !== selectedAgentId;
  const [errorsByConversation, setErrorsByConversation] = useState<Record<string, string>>({});
  const errorKey = conversationCacheKey(selectedAgentId, sessionId);
  const chatError = isSwitchingAgent
    ? ''
    : (errorsByConversation[errorKey] ??
      errorsByConversation[conversationCacheKey(selectedAgentId, '')] ??
      '');
  // An async run reports against its captured origin, not the currently selected chat.
  const reportError = useCallback(
    (message: string, agentId?: string, targetSessionId?: string) => {
      if (ownerGeneration !== conversationOwnerGeneration || conversationAuthBlocked) return;
      const current = selectedChatRef.current;
      const key = conversationCacheKey(
        agentId ?? current.agentId,
        targetSessionId ?? current.sessionId,
      );
      setErrorsByConversation((errors) => ({ ...errors, [key]: message }));
    },
    [ownerGeneration],
  );
  const setChatError = reportError;
  const clearError = useCallback(() => {
    const { agentId, sessionId: selectedSessionId } = selectedChatRef.current;
    setErrorsByConversation((errors) => ({
      ...errors,
      [conversationCacheKey(agentId, selectedSessionId)]: '',
      [conversationCacheKey(agentId, '')]: '',
    }));
  }, []);
  useEffect(() => {
    selectedChatRef.current = { agentId: selectedAgentId, sessionId };
  }, [selectedAgentId, sessionId]);

  const isChildSession = childSessionsRef.current.has(
    conversationCacheKey(selectedAgentId, sessionId),
  );
  const {
    a2aActivities,
    runtimeRun,
    runtimeChildActivities,
    backgroundActivities,
    clearActivity,
    cancelRuntimeRun,
    retireRuntimeRun,
    observeChatInputs,
  } = useChatRecovery({
    agentId: selectedAgentId,
    sessionId,
    enabled: !isNewSession && !conversationAuthBlocked,
    isChildSession,
    onError: setChatError,
    onRefresh: async ({ current, generation, signal, recoveredProgress }) => {
      const cacheKey = conversationCacheKey(selectedAgentId, sessionId);
      const cachedTurns = conversationCacheRef.current[cacheKey];
      const session = await loadRecoverySession(selectedAgentId, sessionId, signal);
      if (
        !session ||
        !current() ||
        conversationCacheGeneration !== generation ||
        conversationCacheRef.current[cacheKey] !== cachedTurns
      )
        return false;
      const recoveredTurns = reconcileSnapshot(cacheKey, session, cachedTurns ?? []).map((turn) => {
        if (turn.role !== 'assistant' || !turn.runId || turn.metadata?.progress) return turn;
        const recovered = recoveredProgress[turn.runId];
        if (!recovered?.length) return turn;
        const content = textFromChatValue(turn.content);
        const status = chatTerminalMetadata(turn.metadata)?.terminalStatus;
        // Unversioned successful rows predate terminal metadata. Never decode text.
        const terminalStatus = status === 'completed' ? 'complete' : (status ?? 'complete');
        const progress = finalizeThoughtProgress(recovered, terminalStatus, content);
        delete recoveredProgress[turn.runId];
        return progress ? { ...turn, metadata: { ...turn.metadata, progress } } : turn;
      });
      const nextTurns = shareChatRows(cachedTurns ?? [], recoveredTurns);
      rememberLiveSnapshot(cacheKey, session.metadata?.updatedAt ?? '');
      if (nextTurns !== cachedTurns) commitSnapshot(cacheKey, nextTurns);
      if (current()) showOlderState(selectedAgentId, sessionId, session);
      if (
        current() &&
        selectedChatRef.current.agentId === selectedAgentId &&
        selectedChatRef.current.sessionId === sessionId
      )
        setTurns(nextTurns);
      return true;
    },
  });

  // This must run before paint. A regular effect runs after React commits the
  // new rail selection, leaving one frame where Chat sees no turns and no
  // loading flag and therefore renders the new-session logo.
  useLayoutEffect(() => {
    committedAgentIdRef.current = selectedAgentId;
    clearActivity();
    if (!selectedAgentId || conversationAuthBlocked) {
      setIsNewSession(false);
      setIsLoadingConversation(false);
      setSessionId('');
      setTurns([]);
      return;
    }
    // Agent changes invalidate the previous agent's session immediately. This
    // prevents the chat frame from showing the old transcript while the new
    // agent's session list is hydrating.
    setSessionId('');
    // The session effect restores only a live, validated snapshot for this
    // destination. Persisted snapshots must not masquerade as current history.
    setTurns([]);
    // The session list must resolve before the new agent's conversation can
    // load. Mark that whole handoff as loading so an empty-state logo only
    // represents a deliberate new/reset session, never an agent switch.
    const rememberedSession = sessionIdByAgentRef.current[selectedAgentId];
    const cachedSessions =
      readSessionListCache(selectedAgentId) ??
      (rememberedSession ? [{ id: rememberedSession }] : null);
    if (cachedSessions) {
      setSessions(cachedSessions);
      setIsLoadingConversation(
        Boolean(cachedSessions.length || sessionIdByAgentRef.current[selectedAgentId]),
      );
      setSessionId((current) => {
        const remembered = sessionIdByAgentRef.current[selectedAgentId];
        const availableSessionIds = new Set(cachedSessions.map((session) => session.id));
        const rememberedSelection = remembered || '';
        const nextSessionId =
          rememberedSelection ||
          ([current, 'default', cachedSessions[0]?.id].find((id): id is string =>
            Boolean(id && availableSessionIds.has(id)),
          ) ??
            '');
        if (nextSessionId) sessionIdByAgentRef.current[selectedAgentId] = nextSessionId;
        if (!parentSessionIdByAgentRef.current[selectedAgentId])
          parentSessionIdByAgentRef.current[selectedAgentId] = availableSessionIds.has('default')
            ? 'default'
            : (cachedSessions[0]?.id ?? 'default');
        return nextSessionId;
      });
    } else {
      setIsLoadingConversation(true);
    }
    let cancelled = false;
    const generation = conversationCacheGeneration;
    sessionRepository
      .listSessions(selectedAgentId)
      .then((nextSessions) => {
        if (cancelled || generation !== conversationCacheGeneration) return;
        setSessions(nextSessions);
        if (!nextSessions.length && !sessionIdByAgentRef.current[selectedAgentId])
          setIsLoadingConversation(false);
        setSessionId((current) => {
          const remembered = sessionIdByAgentRef.current[selectedAgentId];
          const availableSessionIds = new Set(nextSessions.map((session) => session.id));
          // `remembered` is the authoritative selection for this agent. A child
          // session intentionally is not required to appear in the parent's
          // `/api/sessions` collection, so do not discard it during the list
          // refresh that follows a rail click.
          const rememberedSelection = remembered || '';
          const nextSessionId =
            rememberedSelection ||
            ([current, 'default', nextSessions[0]?.id].find((id): id is string =>
              Boolean(id && availableSessionIds.has(id)),
            ) ??
              '');
          if (nextSessionId) sessionIdByAgentRef.current[selectedAgentId] = nextSessionId;
          if (!parentSessionIdByAgentRef.current[selectedAgentId]) {
            // Initialize the return anchor when no explicit parent or root is known.
            parentSessionIdByAgentRef.current[selectedAgentId] = availableSessionIds.has('default')
              ? 'default'
              : (nextSessions[0]?.id ?? 'default');
          }
          return nextSessionId;
        });
      })
      .catch((error: Error) => {
        if (cancelled || generation !== conversationCacheGeneration) return;
        if (conversationAccessLost(error)) revokeAgentAccess(selectedAgentId, error);
        setChatError(`Could not load sessions: ${error.message}`);
        setIsLoadingConversation(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAgentId, sessionRepository, clearActivity, ownerGeneration]);

  useEffect(() => {
    // A blank composer belongs to the agent that requested it, not whichever
    // agent is selected next.
    setIsNewSession(false);
  }, [selectedAgentId]);

  useLayoutEffect(() => {
    // Fetch the newest page before exposing a navigated conversation. A cached
    // transcript may predate work completed while another agent was selected.
    if (!selectedAgentId || isNewSession || conversationAuthBlocked) {
      setTurns([]);
      setIsLoadingConversation(false);
      return;
    }
    if (!sessionId || ownerGeneration !== conversationOwnerGeneration || conversationAuthBlocked)
      return;
    const skipLoad = skipNextConversationLoadRef.current === attachmentKey;
    skipNextConversationLoadRef.current = null;
    if (skipLoad) {
      setIsLoadingConversation(false);
      return;
    }
    let cancelled = false;
    const generationAtRequestStart = conversationCacheGeneration;
    const cacheKey = conversationCacheKey(selectedAgentId, sessionId);
    const cachedTurns = conversationCacheRef.current[cacheKey];
    const restored = restoreSnapshot(cacheKey);
    setTurns(restored ?? []);
    setIsLoadingConversation(restored === undefined);
    if (restored !== undefined) restoreOlderState(cacheKey);
    // Background/session hydration must not erase a reported failure.
    void revalidateConversation(
      () => loadNavigationSession(selectedAgentId, sessionId),
      () =>
        !cancelled &&
        conversationCacheGeneration === generationAtRequestStart &&
        conversationCacheRef.current[cacheKey] === cachedTurns,
      (session) => {
        const nextTurns = reconcileSnapshot(cacheKey, session, cachedTurns ?? []);
        rememberLiveSnapshot(cacheKey, session.metadata?.updatedAt ?? '');
        commitSnapshot(cacheKey, nextTurns);
        showOlderState(selectedAgentId, sessionId, session);
        setTurns(nextTurns);
      },
    )
      .catch(
        (error: Error) =>
          !cancelled &&
          generationAtRequestStart === conversationCacheGeneration &&
          setChatError(`Could not load conversation: ${error.message}`),
      )
      .finally(() => !cancelled && setIsLoadingConversation(false));
    return () => {
      cancelled = true;
    };
  }, [isNewSession, selectedAgentId, sessionId, sessionRepository, ownerGeneration]);

  const refreshSessions = useCallback(
    async (agentId = selectedAgentId) => {
      if (!agentId || ownerGeneration !== conversationOwnerGeneration || conversationAuthBlocked)
        return;
      const generation = conversationCacheGeneration;
      try {
        const nextSessions = await sessionRepository.listSessions(agentId);
        if (
          generation === conversationCacheGeneration &&
          selectedChatRef.current.agentId === agentId
        )
          setSessions(nextSessions);
      } catch (error) {
        if (generation === conversationCacheGeneration && conversationAccessLost(error))
          revokeAgentAccess(agentId, error);
        throw error;
      }
    },
    [selectedAgentId, sessionRepository, ownerGeneration, revokeAgentAccess],
  );
  const refreshConversation = useCallback(
    async (agentId = selectedAgentId, targetSessionId = sessionId) => {
      if (
        !agentId ||
        !targetSessionId ||
        ownerGeneration !== conversationOwnerGeneration ||
        conversationAuthBlocked
      )
        return;
      const cacheKey = conversationCacheKey(agentId, targetSessionId);
      const generationAtRequestStart = conversationCacheGeneration;
      const turnsAtRequestStart = conversationCacheRef.current[cacheKey];
      const session = await loadSession(agentId, targetSessionId);
      // A refresh started before a direct send may resolve after appendTurn has
      // added the optimistic user message. That older server snapshot must not
      // erase newer local turns; the run's terminal refresh will reconcile once
      // persistence is complete.
      if (
        conversationCacheGeneration !== generationAtRequestStart ||
        conversationCacheRef.current[cacheKey] !== turnsAtRequestStart
      )
        return;
      const nextTurns = reconcileSnapshot(
        cacheKey,
        session,
        conversationCacheRef.current[cacheKey] ?? [],
      ).map((turn) => {
        const activity = turn.runId ? toolActivityByRunRef.current[turn.runId] : undefined;
        const normalizedTurn = { ...turn, content: textFromChatValue(turn.content) };
        return normalizedTurn.role === 'assistant' && activity?.items?.length
          ? { ...normalizedTurn, metadata: { ...normalizedTurn.metadata, toolActivity: activity } }
          : normalizedTurn;
      });
      rememberLiveSnapshot(cacheKey, session.metadata?.updatedAt ?? '');
      commitSnapshot(cacheKey, nextTurns);
      showOlderState(agentId, targetSessionId, session);
      const current = selectedChatRef.current;
      if (current.agentId === agentId && current.sessionId === targetSessionId) setTurns(nextTurns);
    },
    [selectedAgentId, sessionId, sessionRepository, ownerGeneration],
  );

  useConversationRevalidation({
    authority,
    showOlderState,
    selectedChatRef,
    setTurns,
    setIsLoadingConversation,
  });

  const loadOlder = useCallback(
    () => authority.loadOlder(selectedAgentId, sessionId, setTurns, setChatError),
    [selectedAgentId, sessionId, authority.loadOlder],
  );

  const { selectSession, prepareAgentSelection, selectChildSession, parentSessionIdForAgent } =
    useConversationSelection({
      selectedAgentId,
      sessionId,
      clearActivity,
      childSessionsRef,
      sessionIdByAgentRef,
      parentSessionIdByAgentRef,
      setSessionId,
      setTurns,
      setIsLoadingConversation,
      setIsNewSession,
    });
  const captureSessionIdentity = () =>
    sessionRepository.captureIdentity(selectedAgentId, sessionId || 'default');
  const resetSession = useCallback(
    async (deletion?: { expectedSessionUuid: string }) => {
      if (
        !selectedAgentId ||
        ownerGeneration !== conversationOwnerGeneration ||
        conversationAuthBlocked
      )
        return false;
      const resetSessionId = sessionId || 'default';
      navigationReads.current.delete(
        JSON.stringify([conversationCacheGeneration, selectedAgentId, resetSessionId]),
      );
      if (deletion) await sessionRepository.resetSession(selectedAgentId, resetSessionId, deletion);
      else await sessionRepository.resetSession(selectedAgentId, resetSessionId);
      if (ownerGeneration !== conversationOwnerGeneration || conversationAuthBlocked) return false;
      const cacheKey = conversationCacheKey(selectedAgentId, resetSessionId);
      resetSnapshot(cacheKey);
      if (!isAttachmentScopeCurrent()) return false;
      noteComposerReset();
      setSessionId(resetSessionId);
      sessionIdByAgentRef.current[selectedAgentId] = resetSessionId;
      setTurns([]);
      setIsNewSession(true);
      setChatError('');
      return true;
    },
    [
      selectedAgentId,
      sessionId,
      sessionRepository,
      isAttachmentScopeCurrent,
      noteComposerReset,
      ownerGeneration,
    ],
  );
  const leaveNewSessionForMessage = useCallback(() => {
    if (!isAttachmentScopeCurrent() || !isNewSessionRef.current) return;
    skipNextConversationLoadRef.current = attachmentKey;
    setIsNewSession(false);
  }, [attachmentKey, isAttachmentScopeCurrent, setIsNewSession]);
  const appendTurn = useCallback(
    (agentId: string, targetSessionId: string, turn: SessionTurn) => {
      if (ownerGeneration !== conversationOwnerGeneration || conversationAuthBlocked) return;
      const cacheKey = conversationCacheKey(agentId, targetSessionId);
      if (!hasAccess(cacheKey)) return;
      const nextTurns = appendLocalTurn(cacheKey, turn);
      if (
        selectedChatRef.current.agentId === agentId &&
        selectedChatRef.current.sessionId === targetSessionId
      )
        setTurns(nextTurns);
    },
    [ownerGeneration],
  );
  const appendTransientTurn = useCallback(
    (agentId: string, targetSessionId: string, turn: SessionTurn) => {
      if (
        ownerGeneration !== conversationOwnerGeneration ||
        conversationAuthBlocked ||
        !hasAccess(conversationCacheKey(agentId, targetSessionId))
      )
        return;
      if (
        selectedChatRef.current.agentId === agentId &&
        selectedChatRef.current.sessionId === targetSessionId
      )
        setTurns((current) => [...current, turn]);
    },
    [ownerGeneration],
  );
  const storeToolActivity = useCallback(
    (activity: ToolActivity) => {
      if (
        !activity.runId ||
        ownerGeneration !== conversationOwnerGeneration ||
        conversationAuthBlocked
      )
        return;
      toolActivityByRunRef.current = {
        ...toolActivityByRunRef.current,
        [activity.runId]: activity,
      };
      setToolActivityVersion((version) => version + 1);
    },
    [ownerGeneration],
  );
  const toolActivityForRun = useCallback(
    (runId: string) => toolActivityByRunRef.current[runId],
    [],
  );
  const clearRunState = useCallback(
    (agentId: string, targetSessionId: string, runId: string) => {
      if (ownerGeneration !== conversationOwnerGeneration || conversationAuthBlocked) return;
      const cacheKey = conversationCacheKey(agentId, targetSessionId);
      const pending = pendingTurnsRef.current.get(cacheKey)?.filter((turn) => turn.runId !== runId);
      if (pending?.length) pendingTurnsRef.current.set(cacheKey, pending);
      else pendingTurnsRef.current.delete(cacheKey);
      const cachedTurns = conversationCacheRef.current[cacheKey] ?? [];
      // Preserve the operator's submitted message until the authoritative refresh
      // reconciles it. Only terminal assistant artifacts from this superseded run
      // are invalid; removing the user turn here can make the request blink away.
      const nextTurns = cachedTurns.filter((turn) => turn.runId !== runId || turn.role === 'user');
      if (nextTurns.length !== cachedTurns.length) {
        commitSnapshot(cacheKey, nextTurns);
        if (
          selectedChatRef.current.agentId === agentId &&
          selectedChatRef.current.sessionId === targetSessionId
        )
          setTurns(nextTurns);
      }
      if (toolActivityByRunRef.current[runId]) {
        const { [runId]: _, ...remaining } = toolActivityByRunRef.current;
        toolActivityByRunRef.current = remaining;
        setToolActivityVersion((version) => version + 1);
      }
    },
    [ownerGeneration],
  );

  return {
    loadOlder,
    hasOlder:
      !isNewSession &&
      !isLoadingConversation &&
      !isSwitchingAgent &&
      olderState.key === conversationCacheKey(selectedAgentId, sessionId) &&
      olderState.hasMore,
    isLoadingOlder:
      olderState.key === conversationCacheKey(selectedAgentId, sessionId) && olderState.loading,
    composerResetGeneration,
    isAttachmentScopeCurrent,
    attached,
    setAttachment,
    clearAttachment,
    removeAttachment,
    isNewSession,
    leaveNewSessionForMessage,
    sessions,
    sessionId,
    isChildSession,
    turns,
    chatError,
    reportError,
    clearError,
    isLoadingConversation: isLoadingConversation || isSwitchingAgent,
    draft,
    setDraft,
    refreshSessions,
    refreshConversation,
    selectSession,
    prepareAgentSelection,
    selectChildSession,
    parentSessionIdForAgent,
    captureSessionIdentity,
    resetSession,
    async applyDefaultResets(ids: string[]) {
      if (ownerGeneration !== conversationOwnerGeneration || conversationAuthBlocked) return;
      const current = selectedChatRef.current;
      for (const agent of ids) {
        navigationReads.current.delete(
          JSON.stringify([conversationCacheGeneration, agent, 'default']),
        );
        sessionRepository.invalidateSession(agent, 'default');
        const key = conversationCacheKey(agent, 'default');
        if (
          conversationCacheRef.current[key] ||
          (current.agentId === agent && current.sessionId === 'default')
        )
          resetSnapshot(key);
        else forgetSnapshot(key);
      }
      if (current.sessionId !== 'default' || !ids.includes(current.agentId)) return;
      setTurns([]);
      await Promise.all([
        refreshSessions(current.agentId),
        refreshConversation(current.agentId, 'default'),
      ]);
    },
    appendTurn,
    appendTransientTurn,
    storeToolActivity,
    toolActivityForRun,
    clearRunState,
    a2aActivities,
    runtimeRun,
    runtimeChildActivities,
    backgroundActivities,
    cancelRuntimeRun,
    retireRuntimeRun,
    observeChatInputs,
  };
}
