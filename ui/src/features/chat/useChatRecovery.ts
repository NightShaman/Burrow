import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type ActiveChatRunsResponse, type ProgressEntry } from '../../app/api';
import { chatValuesEqual, shareChatRows } from './chatValueEquality';
import { isChatRunNotFoundError } from './useLiveSteering';
import { conversationCacheGeneration } from './chatConversationCache';
import type { ChatInput } from './chatInputs';
import { projectChatActivity, type RuntimeRunForSelection } from './chatActivityProjection';

type RunIdentity = Pick<RuntimeRunForSelection, 'agentId' | 'sessionId' | 'runId'>;
const runKey = (run: RunIdentity) => JSON.stringify([run.agentId, run.sessionId, run.runId]);
type Projection = ReturnType<typeof projectChatActivity>;
type RecoveryContext = {
  current: () => boolean;
  generation: number;
  signal: AbortSignal;
  recoveredProgress: Record<string, ProgressEntry[]>;
};
type Options = {
  agentId: string;
  sessionId: string;
  enabled: boolean;
  isChildSession: boolean;
  onRefresh: (context: RecoveryContext) => Promise<boolean>;
  onError: (message: string) => void;
};
const emptyActivity = {
  runtimeRun: null,
  childActivities: [],
  a2aActivities: [],
  backgroundActivities: [],
};

/** Owns supplemental activity polling/cancellation, never a second transcript/cache. */
export function useChatRecovery({
  agentId,
  sessionId,
  enabled,
  isChildSession,
  onRefresh,
  onError,
}: Options) {
  const [activity, setActivity] =
    useState<
      Pick<Projection, 'runtimeRun' | 'childActivities' | 'a2aActivities' | 'backgroundActivities'>
    >(emptyActivity);
  const callbacks = useRef({ onRefresh, onError });
  useLayoutEffect(() => {
    callbacks.current = { onRefresh, onError };
  });
  // Keep acknowledged stops retired even if an in-flight/stale poll repeats
  // them. Reconciliation remains pending until the runtime no longer reports
  // the retired identity and one final transcript refresh succeeds.
  const retiredRuns = useRef(new Set<string>());
  const retiredRefreshNeeded = useRef(new Set<string>());
  const activityRefreshNeeded = useRef(new Map<string, symbol>());
  const retireRuntimeRun = useCallback((run: RunIdentity) => {
    const key = runKey(run);
    retiredRuns.current.add(key);
    retiredRefreshNeeded.current.add(key);
    setActivity((current) =>
      current.runtimeRun && runKey(current.runtimeRun) === key
        ? { ...current, runtimeRun: null }
        : current,
    );
  }, []);
  const recoveredProgress = useRef<Record<string, ProgressEntry[]>>({});
  const scopeKey = JSON.stringify([agentId, sessionId, enabled, isChildSession]);
  const scope = useRef({ key: scopeKey });
  if (scope.current.key !== scopeKey) scope.current = { key: scopeKey };
  const recovery = useRef<{
    owner: typeof scope.current;
    observeInputs: (inputs: ChatInput[]) => void;
    refresh: () => Promise<void>;
  } | null>(null);
  const observeChatInputs = useCallback((inputs: ChatInput[]) => {
    if (recovery.current?.owner === scope.current) recovery.current.observeInputs(inputs);
  }, []);
  const clearActivity = useCallback(() => {
    setActivity(emptyActivity);
  }, []);
  useLayoutEffect(clearActivity, [clearActivity, scopeKey]);

  useEffect(() => {
    if (!enabled || !agentId || !sessionId) return;
    const owner = scope.current;
    const controller = new AbortController();
    const current = () => scope.current === owner && !controller.signal.aborted;
    let timer: number | undefined;
    let hadRuns = false;
    let backgroundStages = new Map<string, string | undefined>();
    let refreshedTerminalRuns: ActiveChatRunsResponse['runs'] | undefined;
    let refreshedGeneration: number | undefined;
    const conversationKey = JSON.stringify([agentId, sessionId]);
    let previousRuntimeKey: string | undefined;
    let queueRevision = 0;
    let settledQueueRuns = new Set<string>();
    let refreshing: Promise<void> | undefined;
    let latestPoll:
      | {
          generation: number;
          runs: ActiveChatRunsResponse['runs'];
          reportedRunKeys: Set<string>;
          backgroundIds: Set<string>;
        }
      | undefined;
    const invalidateTranscript = () => activityRefreshNeeded.current.set(conversationKey, Symbol());
    const refresh = () => {
      if (refreshing) return refreshing;
      const generation = conversationCacheGeneration;
      const snapshot = latestPoll?.generation === generation ? latestPoll : undefined;
      const pending = activityRefreshNeeded.current.get(conversationKey);
      const receiptRevision = queueRevision;
      const settledRetired = snapshot
        ? [...retiredRefreshNeeded.current].filter((key) => {
            const [retiredAgentId, retiredSessionId] = JSON.parse(key) as [string, string, string];
            return (
              retiredAgentId === agentId &&
              retiredSessionId === sessionId &&
              !snapshot.reportedRunKeys.has(key)
            );
          })
        : [];
      refreshing = Promise.resolve().then(async () => {
        try {
          if (!current() || conversationCacheGeneration !== generation) return;
          const applied = await callbacks.current.onRefresh({
            current,
            generation,
            signal: controller.signal,
            recoveredProgress: recoveredProgress.current,
          });
          if (!current() || !applied || conversationCacheGeneration !== generation) return;
          refreshedTerminalRuns = snapshot?.runs;
          refreshedGeneration = generation;
          if (activityRefreshNeeded.current.get(conversationKey) === pending) {
            activityRefreshNeeded.current.delete(conversationKey);
            if (snapshot)
              setActivity((previous) => {
                // Do not prune rows seen by a newer poll while this read was slow.
                const rows = previous.backgroundActivities.filter(
                  ({ id }) => snapshot.backgroundIds.has(id) || latestPoll?.backgroundIds.has(id),
                );
                return rows.length === previous.backgroundActivities.length
                  ? previous
                  : { ...previous, backgroundActivities: rows };
              });
          }
          settledRetired.forEach((key) => retiredRefreshNeeded.current.delete(key));
        } catch {
          // A later poll retries pending reconciliation without blocking activity.
        } finally {
          refreshing = undefined;
          // One trailing reconciliation for receipts received during the read.
          // An unchanged failed read still retries on the poll cadence.
          if (current() && receiptRevision !== queueRevision) void refresh();
        }
      });
      return refreshing;
    };
    const observeInputs = (inputs: ChatInput[]) => {
      const settled = inputs.filter(
        (input) =>
          input.agentId === agentId &&
          input.sessionId === sessionId &&
          input.intent === 'queue_next' &&
          input.runId &&
          (input.status === 'succeeded' ||
            (input.startedAt && ['failed', 'cancelled', 'interrupted'].includes(input.status))),
      );
      const next = new Set(settled.map(runKey));
      const changed = [...next].some((key) => !settledQueueRuns.has(key));
      settledQueueRuns = next;
      if (!changed || !next.size) return;
      setActivity((previous) =>
        previous.runtimeRun && next.has(runKey(previous.runtimeRun))
          ? { ...previous, runtimeRun: null }
          : previous,
      );
      // The durable receipt can be the only observation of a fast queue run.
      queueRevision++;
      invalidateTranscript();
      void refresh();
    };
    const driver = { owner, observeInputs, refresh };
    recovery.current = driver;
    const poll = async () => {
      const generation = conversationCacheGeneration;
      try {
        const response = await api<ActiveChatRunsResponse>(
          `/api/chat/runs/active?agentId=${encodeURIComponent(agentId)}&sessionId=${encodeURIComponent(sessionId)}`,
          { signal: controller.signal },
        );
        if (!current() || conversationCacheGeneration !== generation) return;
        const reportedRunKeys = new Set(
          (response.runs ?? [])
            .filter((run) =>
              ['running', 'cancelling'].includes(String(run.status || '').toLowerCase()),
            )
            .map(runKey),
        );
        const projection = projectChatActivity(
          {
            ...response,
            runs: (response.runs ?? []).filter(
              (run) => !retiredRuns.current.has(runKey(run)) && !settledQueueRuns.has(runKey(run)),
            ),
            subagents: response.subagents?.filter(
              (child) =>
                !retiredRuns.current.has(
                  runKey({
                    agentId: child.agentId || '',
                    sessionId:
                      child.sessionId ||
                      (typeof child.trace?.childSessionId === 'string'
                        ? child.trace.childSessionId
                        : ''),
                    runId: child.runId || child.id,
                  }),
                ),
            ),
          },
          { agentId, sessionId, isChildSession, hadRuns, now: Date.now() },
        );
        if (projection.runtimeRun)
          recoveredProgress.current[projection.runtimeRun.runId] = projection.runtimeRun.progress;
        const reportedBackground = new Map(
          projection.backgroundActivities.map((row) => [row.id, row]),
        );
        setActivity((previous) => {
          const runtimeRun = chatValuesEqual(previous.runtimeRun, projection.runtimeRun)
            ? previous.runtimeRun
            : projection.runtimeRun;
          const childActivities = shareChatRows(
            previous.childActivities,
            projection.childActivities,
          );
          const a2aActivities = shareChatRows(previous.a2aActivities, projection.a2aActivities);
          const backgroundActivities = shareChatRows(
            previous.backgroundActivities,
            // Keep settled rows mounted until their transcript refresh applies.
            [
              ...new Map([
                ...previous.backgroundActivities.map((row) => [row.id, row] as const),
                ...reportedBackground,
              ]).values(),
            ],
          );
          return runtimeRun === previous.runtimeRun &&
            childActivities === previous.childActivities &&
            a2aActivities === previous.a2aActivities &&
            backgroundActivities === previous.backgroundActivities
            ? previous
            : { runtimeRun, childActivities, a2aActivities, backgroundActivities };
        });
        const runtimeKey = projection.runtimeRun ? runKey(projection.runtimeRun) : undefined;
        if (
          (hadRuns && !projection.hadRuns) ||
          (previousRuntimeKey && previousRuntimeKey !== runtimeKey)
        )
          invalidateTranscript();
        previousRuntimeKey = runtimeKey;
        hadRuns = projection.hadRuns;
        // A continuation can write commentary and park on a new stage between
        // polls, keeping the same row id. Reconcile settlement or stage changes,
        // but do not reload the transcript while the same wait is idle.
        const nextBackgroundStages = new Map(
          projection.backgroundActivities.map(({ id, stageId }) => [id, stageId]),
        );
        for (const [id, stageId] of backgroundStages) {
          if (!nextBackgroundStages.has(id) || nextBackgroundStages.get(id) !== stageId) {
            invalidateTranscript();
            break;
          }
        }
        backgroundStages = nextBackgroundStages;
        latestPoll = {
          generation,
          runs: response.runs,
          reportedRunKeys,
          backgroundIds: new Set(reportedBackground.keys()),
        };
        const hasSettledStop = [...retiredRefreshNeeded.current].some((key) => {
          const [retiredAgentId, retiredSessionId] = JSON.parse(key) as [string, string, string];
          return (
            retiredAgentId === agentId &&
            retiredSessionId === sessionId &&
            !reportedRunKeys.has(key)
          );
        });
        if (
          (projection.shouldRefresh &&
            (projection.hadRuns ||
              isChildSession ||
              refreshedGeneration !== generation ||
              !chatValuesEqual(refreshedTerminalRuns, response.runs))) ||
          activityRefreshNeeded.current.has(conversationKey) ||
          hasSettledStop
        )
          void refresh();
      } catch {
        // A failed activity read must not hold an already-known receipt hostage.
        if (current() && activityRefreshNeeded.current.has(conversationKey)) void refresh();
      } finally {
        if (current()) timer = window.setTimeout(poll, 1000);
      }
    };
    void poll();
    return () => {
      controller.abort();
      if (recovery.current === driver) recovery.current = null;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [agentId, sessionId, enabled, isChildSession]);

  const cancelController = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      cancelController.current?.abort();
    },
    [scopeKey],
  );
  const cancelRuntimeRun = useCallback(
    async (run: RuntimeRunForSelection) => {
      const owner = scope.current;
      cancelController.current?.abort();
      const controller = new AbortController();
      cancelController.current = controller;
      try {
        await api(`/api/chat/${encodeURIComponent(run.runId)}/cancel`, {
          signal: controller.signal,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agentId: run.agentId, reason: 'Stopped by operator' }),
        });
      } catch (error) {
        if (controller.signal.aborted || scope.current !== owner) return;
        if (!isChatRunNotFoundError(error)) {
          callbacks.current.onError(
            error instanceof Error ? `Could not stop run: ${error.message}` : 'Could not stop run.',
          );
          return;
        }
      }
      if (controller.signal.aborted || scope.current !== owner) return;
      retireRuntimeRun(run);
      if (recovery.current?.owner === owner) await recovery.current.refresh();
    },
    [retireRuntimeRun],
  );
  return {
    a2aActivities: activity.a2aActivities,
    runtimeRun: activity.runtimeRun,
    runtimeChildActivities: activity.childActivities,
    backgroundActivities: activity.backgroundActivities,
    clearActivity,
    cancelRuntimeRun,
    retireRuntimeRun,
    observeChatInputs,
  };
}
