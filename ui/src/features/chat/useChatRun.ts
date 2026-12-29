import { beginComposerSend, composerSubmission } from './composerSend';
import { mcpAppDescriptor } from './mcpApps';
import {
  chatProvider,
  isAntigravity,
  isNativeThinkingProvider,
} from '../../app/modelSelectionOptions';
import { contextReportFromResult } from './contextReport';
import { chatToolIdentity } from './chatToolIdentity';
import { conversationAuthBlocked, conversationCacheInvalidated } from './chatConversationCache';
import { reconcileLostChat } from './chatRecovery';
import {
  conversationReset,
  conversationAccessRevoked,
  type ConversationAccessScope,
} from './conversationLifecycle';
import { useEffect, useRef, useState } from 'react';
import {
  api,
  createRunId,
  type ChatAttachment,
  type ProgressEntry,
  type RunProgress,
  type SessionTurn,
  type ChatReplyReference,
  type ToolActivityItem,
} from '../../app/api';
import type { Agent, SavedProvider } from '../../app/types';
import { streamChat } from './chatStream';
import { chatAnswerText, chatTerminalResult } from './chatTerminal';
import { isChatRunNotFoundError } from './useLiveSteering';
import { appendThoughtDelta, finalizeThoughtProgress } from './chatThoughtProgress';

import { projectLiveStage, type LiveStageProjection, type ChatLiveStage } from './chatLiveStage';

type ActiveRun = {
  runId: string;
  agentId: string;
  sessionId: string;
  submittedMessage: string | { pendingTurn: SessionTurn; draft: string };
  stage?: ChatLiveStage;
  projection?: LiveStageProjection;
};
type StreamToolEvent = {
  mcpApp?: unknown;
  tool?: unknown;
  rawTool?: unknown;
  activityId?: unknown;
  ok?: unknown;
  status?: unknown;
  label?: unknown;
  detail?: unknown;
  provider?: unknown;
  mcpToolName?: unknown;
  modToolName?: unknown;
  skillId?: unknown;
  skillName?: unknown;
  version?: unknown;
  command?: unknown;
  cwd?: unknown;
  filePath?: unknown;
  dirPath?: unknown;
  query?: unknown;
  reason?: unknown;
  result?: unknown;
  output?: unknown;
  error?: unknown;
};

type ChatRunSession = {
  attached: ChatAttachment[];
  clearAttachment: (sent?: ChatAttachment[]) => void;
  sessionId: string;
  draft: string;
  setDraft: (value: string, expected?: string) => void;
  clearError: () => void;
  reportError: (message: string, agentId?: string, sessionId?: string) => void;
  leaveNewSessionForMessage: () => void;
  appendTurn: (agentId: string, sessionId: string, turn: SessionTurn) => void;
  appendTransientTurn: (agentId: string, sessionId: string, turn: SessionTurn) => void;
  storeToolActivity: (activity: {
    runId: string;
    items: ToolActivityItem[];
    status: 'running' | 'ok' | 'warn';
  }) => void;
  toolActivityForRun: (runId: string) => { items?: ToolActivityItem[] } | undefined;
  clearRunState: (agentId: string, sessionId: string, runId: string) => void;
  refreshSessions: (agentId?: string) => Promise<void>;
  refreshConversation: (
    agentId?: string,
    sessionId?: string,
    observe?: (turns: SessionTurn[]) => void,
    signal?: AbortSignal,
  ) => Promise<void>;
};

type UseChatRunOptions = {
  selectedAgentId: string;
  selected: Agent | undefined;
  resolveModelInCore?: boolean;
  savedProviders: SavedProvider[];
  session: ChatRunSession;
  setAgentActivity: (agentId: string, status: string) => void;
  onCompactionFinished?: () => void;
  onRunStopped?: (run: { agentId: string; sessionId: string; runId: string }) => void;
};

const runKey = (agentId: string, sessionId: string) => `${agentId}:${sessionId}`;
const minimumStreamOverlap = 16;

/**
 * Remove an exact stream suffix repeated at the start of the terminal answer.
 * KMP keeps repetitive responses linear; retained text is always an original
 * slice, never whitespace-normalized (code and list indentation are content).
 */
export function trimStreamedAnswer(streamedAnswer: string, finalAnswer: string) {
  const limit = Math.min(streamedAnswer.length, finalAnswer.length);
  if (limit < minimumStreamOverlap) return streamedAnswer;
  const pattern = finalAnswer.slice(0, limit);
  const prefixes = new Uint32Array(limit);
  for (let index = 1, matched = 0; index < limit; index += 1) {
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = prefixes[matched - 1];
    if (pattern[index] === pattern[matched]) matched += 1;
    prefixes[index] = matched;
  }
  let overlap = 0;
  for (let index = streamedAnswer.length - limit; index < streamedAnswer.length; index += 1) {
    while (overlap > 0 && (overlap === limit || streamedAnswer[index] !== pattern[overlap]))
      overlap = prefixes[overlap - 1];
    if (streamedAnswer[index] === pattern[overlap]) overlap += 1;
  }
  return overlap >= minimumStreamOverlap
    ? streamedAnswer.slice(0, streamedAnswer.length - overlap)
    : streamedAnswer;
}

function removeRunKey<T>(runs: Record<string, T>, key: string) {
  if (!Object.hasOwn(runs, key)) return runs;
  const next = { ...runs };
  delete next[key];
  return next;
}

/** Owns one-to-one chat run state, stream lifecycle, and cancellation. */
export function useChatRun({
  selectedAgentId,
  selected,
  savedProviders,
  resolveModelInCore = false,
  session,
  setAgentActivity,
  onRunStopped,
  onCompactionFinished,
}: UseChatRunOptions) {
  const [activeRuns, setActiveRuns] = useState<Record<string, ActiveRun>>({});
  const [liveProgressByRun, setLiveProgressByRun] = useState<Record<string, ProgressEntry[]>>({});
  const [liveAnswerByRun, setLiveAnswerByRun] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  const dismissed = useRef(new WeakSet<AbortController>());
  const recoveries = useRef(new Map<string, AbortController>());
  const streamAbortRef = useRef<Record<string, AbortController>>({});
  const cancelController = useRef<{ key: string; controller: AbortController } | null>(null);
  useEffect(() => {
    const stopReads = () => {
      for (const controller of recoveries.current.values()) controller.abort();
      recoveries.current.clear();
    };
    const invalidate = () => {
      stopReads();
      setNotices({});
      for (const stream of Object.values(streamAbortRef.current)) stream.abort();
      streamAbortRef.current = {};
      cancelController.current?.controller.abort();
      setActiveRuns({});
      setLiveProgressByRun({});
      setLiveAnswerByRun({});
    };
    const revoke = (event: Event) => {
      const { agentId, sessionId } = (event as CustomEvent<ConversationAccessScope>).detail;
      const key = runKey(agentId, sessionId);
      recoveries.current.get(key)?.abort();
      recoveries.current.delete(key);
      setNotices((current) => removeRunKey(current, key));
      streamAbortRef.current[key]?.abort();
      delete streamAbortRef.current[key];
      if (cancelController.current?.key === key) cancelController.current.controller.abort();
      setActiveRuns((current) => removeRunKey(current, key));
      setLiveProgressByRun((current) => removeRunKey(current, key));
      setLiveAnswerByRun((current) => removeRunKey(current, key));
    };
    window.addEventListener(conversationCacheInvalidated, invalidate);
    window.addEventListener(conversationReset, revoke);
    window.addEventListener(conversationAccessRevoked, revoke);
    return () => {
      window.removeEventListener(conversationCacheInvalidated, invalidate);
      stopReads();
      for (const controller of Object.values(streamAbortRef.current)) controller.abort();
      window.removeEventListener(conversationReset, revoke);
      window.removeEventListener(conversationAccessRevoked, revoke);
    };
  }, []);
  const activeRunForSelection =
    selectedAgentId && session.sessionId
      ? (activeRuns[runKey(selectedAgentId, session.sessionId)] ?? null)
      : null;

  useEffect(() => {
    const runId = activeRunForSelection?.runId;
    if (
      !runId ||
      !(
        liveAnswerByRun[runKey(selectedAgentId, session.sessionId)] ||
        liveProgressByRun[runKey(selectedAgentId, session.sessionId)]?.some((item) => item.text)
      )
    )
      return;
    if (
      !performance.getEntriesByName(`chat:${runId}:first-useful`).length ||
      performance.getEntriesByName(`chat:${runId}:react-commit-observed`).length
    )
      return;
    performance.mark(`chat:${runId}:react-commit-observed`);
    performance.measure(
      `chat:${runId}:first-useful-to-react-commit-observed`,
      `chat:${runId}:first-useful`,
      `chat:${runId}:react-commit-observed`,
    );
  }, [
    activeRunForSelection,
    liveAnswerByRun,
    liveProgressByRun,
    selectedAgentId,
    session.sessionId,
  ]);

  // Composer acceptance follows HTTP success; the returned promise tracks run completion.
  const sendMessage = async (
    draftOverride?: string,
    onAccepted?: () => void | false,
    reply?: ChatReplyReference,
  ) => {
    const message = (draftOverride ?? session.draft).trim();
    if (
      (!message && !session.attached.length) ||
      conversationAuthBlocked ||
      !selectedAgentId ||
      !session.sessionId ||
      activeRunForSelection ||
      streamAbortRef.current[runKey(selectedAgentId, session.sessionId)]
    )
      return;
    const transientContextCommand = /^\/context(?:\s+full)?$/i.test(message);
    const target = {
      agentId: selectedAgentId,
      resourceAgentId: selected?.resourceId ?? selectedAgentId,
      sessionId: session.sessionId,
    };
    const sentAt = performance.now();
    const runId = createRunId(target.sessionId);
    const provider = chatProvider(selected, savedProviders);
    const model = selected?.model;
    const validSelection = provider && model && provider.models.includes(model);
    if ((selected?.modAgent || selected?.modelConnectionId || model) && !validSelection) {
      session.reportError(
        'The saved model connection or model is unavailable. Select an available provider and model before sending.',
      );
      return;
    }
    const attachments = session.attached;
    const requestBody = {
      agentId: target.resourceAgentId,
      sessionId: target.sessionId,
      runId,
      message,
      ...(reply ? { replyToEntryId: reply.entryId } : {}),
      ...(attachments.length ? { attachments } : {}),
      // With no effective selection, let Core handle commands or return the
      // same no-model failure as headless chat; don't send synthetic tuning.
      ...(!resolveModelInCore && validSelection
        ? {
            model,
            modelConnectionId: provider.id,
            reasoningEffort: isAntigravity(provider) ? 'off' : selected?.effort,
            ...(isNativeThinkingProvider(provider)
              ? { thinkingMode: selected?.thinkingMode ?? null }
              : {}),
            ...(!isAntigravity(provider) ? { temperature: selected?.temperature } : {}),
          }
        : {}),
    };
    const abortController = new AbortController();
    const targetKey = runKey(target.agentId, target.sessionId);
    recoveries.current.get(targetKey)?.abort();
    recoveries.current.delete(targetKey);
    setNotices((current) => removeRunKey(current, targetKey));
    streamAbortRef.current[targetKey] = abortController;
    const submission = composerSubmission(
      message,
      draftOverride ?? session.draft,
      attachments,
      reply,
    );
    const pendingTurn = { ...submission.pendingTurn, runId };
    const appendVisibleTurn = transientContextCommand
      ? session.appendTransientTurn
      : session.appendTurn;
    const acceptDraft = () => {
      if (!onAccepted || onAccepted() === false) {
        session.setDraft('', submission.draft);
        session.clearAttachment(submission.attachments);
      }
      session.leaveNewSessionForMessage();
    };
    const send = beginComposerSend(
      () =>
        !abortController.signal.aborted && streamAbortRef.current[targetKey] === abortController,
      () =>
        setActiveRuns((current) => ({
          ...current,
          [targetKey]: {
            runId,
            ...target,
            submittedMessage: { pendingTurn, draft: submission.draft },
            stage: 'accepted',
          },
        })),
      () => {
        acceptDraft();
        appendVisibleTurn(target.agentId, target.sessionId, pendingTurn);
        setActiveRuns((current) => {
          const owner = current[targetKey];
          if (owner?.runId !== runId) return current;
          return { ...current, [targetKey]: { ...owner, submittedMessage: message } };
        });
      },
      () =>
        setActiveRuns((current) =>
          current[targetKey]?.runId === runId ? removeRunKey(current, targetKey) : current,
        ),
    );
    setLiveProgressByRun((current) => ({ ...current, [targetKey]: [] }));
    setLiveAnswerByRun((current) => ({ ...current, [targetKey]: '' }));
    setAgentActivity(target.agentId, 'thinking');
    performance.mark(`chat:${runId}:send`, { startTime: sentAt });
    let firstUseful = false;
    let streamedAnswer = '';
    let answerModelCall: number | undefined;
    let recovering = false;
    let progressEntries: ProgressEntry[] = [];
    let toolSequence = 0;
    let frame = 0;
    const flushLiveText = () => {
      frame = 0;
      if (streamAbortRef.current[targetKey] !== abortController || abortController.signal.aborted)
        return;
      setLiveProgressByRun((current) => ({ ...current, [targetKey]: progressEntries }));
      setLiveAnswerByRun((current) => ({ ...current, [targetKey]: streamedAnswer }));
    };
    const scheduleLiveFlush = () => {
      if (!frame) frame = requestAnimationFrame(flushLiveText);
    };
    try {
      const handleEvent = (event: unknown) => {
        if (
          streamAbortRef.current[targetKey] !== abortController ||
          abortController.signal.aborted ||
          !event ||
          typeof event !== 'object'
        )
          return;
        const envelope = event as {
          type?: string;
          runId?: unknown;
          sessionId?: unknown;
          ts?: unknown;
          data?: {
            delta?: unknown;
            response?: unknown;
            message?: unknown;
            status?: unknown;
            modelCall?: unknown;
            compressed?: unknown;
            reason?: unknown;
            state?: unknown;
          } & StreamToolEvent;
        };
        if (
          (envelope.runId !== undefined && envelope.runId !== runId) ||
          (envelope.sessionId !== undefined && envelope.sessionId !== target.sessionId)
        )
          return;
        if (envelope.type === 'context.compaction.completed') onCompactionFinished?.();
        // Recovery is not terminal. Discard abandoned attempt text and reject
        // late deltas from older calls, even if they arrive after a new call.
        const modelCall =
          typeof envelope.data?.modelCall === 'number' && Number.isFinite(envelope.data.modelCall)
            ? envelope.data.modelCall
            : undefined;
        if (envelope.type === 'model.recovery' && envelope.data?.state === 'recovering') {
          streamedAnswer = '';
          recovering = true;
          scheduleLiveFlush();
        }
        if (
          envelope.type === 'model.started' &&
          modelCall !== undefined &&
          (answerModelCall === undefined || modelCall > answerModelCall)
        ) {
          streamedAnswer = '';
          answerModelCall = modelCall;
          recovering = false;
          scheduleLiveFlush();
        }
        if (envelope.type === 'assistant.delta') {
          if (
            modelCall !== undefined &&
            answerModelCall !== undefined &&
            modelCall < answerModelCall
          )
            return;
          if (recovering && (modelCall === undefined || modelCall === answerModelCall)) return;
          if (modelCall !== undefined && modelCall !== answerModelCall) {
            streamedAnswer = '';
            answerModelCall = modelCall;
            recovering = false;
          }
        }
        const useful =
          ((envelope.type === 'assistant.delta' || envelope.type === 'assistant.thought') &&
            typeof envelope.data?.delta === 'string' &&
            envelope.data.delta.length > 0) ||
          ((envelope.type === 'tool.started' || envelope.type === 'tool.completed') &&
            typeof envelope.data?.tool === 'string' &&
            Boolean(envelope.data.tool.trim()));
        if (useful && !firstUseful) {
          firstUseful = true;
          performance.mark(`chat:${runId}:first-useful`);
          performance.measure(
            `chat:${runId}:send-to-first-useful`,
            `chat:${runId}:send`,
            `chat:${runId}:first-useful`,
          );
        }
        setActiveRuns((current) => {
          const owner = current[targetKey];
          if (owner?.runId !== runId) return current;
          const projection = projectLiveStage(owner.projection ?? { stage: owner.stage }, envelope);
          return { ...current, [targetKey]: { ...owner, stage: projection.stage, projection } };
        });
        if (envelope.type === 'assistant.thought' && typeof envelope.data?.delta === 'string') {
          progressEntries = appendThoughtDelta(progressEntries, envelope, runId);
          scheduleLiveFlush();
        } else if (
          envelope.type === 'assistant.delta' &&
          typeof envelope.data?.delta === 'string'
        ) {
          streamedAnswer += envelope.data.delta;
          scheduleLiveFlush();
        } else if (envelope.type === 'tool.started' || envelope.type === 'tool.completed') {
          const data = envelope.data ?? {};
          const tool = typeof data.tool === 'string' ? data.tool.trim() : '';
          if (!tool) return;
          const identity = chatToolIdentity(data);
          const label =
            identity?.label ??
            (typeof data.label === 'string' && data.label.trim()
              ? data.label.trim()
              : tool.replace(/[-_]/g, ' '));
          const activityId =
            typeof data.activityId === 'string' && data.activityId
              ? data.activityId
              : `${runId}:tool:${++toolSequence}`;
          const previous = session.toolActivityForRun(runId);
          const items = [...(previous?.items ?? [])];
          const index = items.findIndex((item) => item.id === activityId);
          const status: ToolActivityItem['status'] =
            envelope.type === 'tool.started'
              ? 'pending'
              : data.ok === false || data.status === 'failed'
                ? 'error'
                : 'ok';
          const detailSource = identity
            ? identity.detail
            : (data.detail ??
              data.command ??
              data.filePath ??
              data.dirPath ??
              data.query ??
              data.result ??
              data.output ??
              data.error);
          const detail =
            typeof detailSource === 'string'
              ? detailSource
              : detailSource == null
                ? undefined
                : JSON.stringify(detailSource, null, 2);
          const app =
            envelope.type === 'tool.completed' ? mcpAppDescriptor(data.mcpApp) : undefined;
          const item: ToolActivityItem = {
            ...(app ? { mcpApp: app } : {}),
            id: activityId,
            label,
            status,
            ...(detail === undefined ? {} : { detail }),
          };
          if (index >= 0) items[index] = { ...items[index], ...item };
          else items.push(item);
          const hasError = items.some((entry) => entry.status === 'error');
          const hasPending = items.some((entry) => entry.status === 'pending');
          session.storeToolActivity({
            runId,
            items,
            status: hasError ? 'warn' : hasPending ? 'running' : 'ok',
          });
        }
      };
      const { terminalType, finalResult } = await streamChat({
        requestBody,
        signal: abortController.signal,
        owner: { runId, sessionId: target.sessionId },
        onEvent: handleEvent,
        onAccepted: send.accept,
      });
      if (streamAbortRef.current[targetKey] !== abortController || abortController.signal.aborted)
        return;
      if (frame) {
        cancelAnimationFrame(frame);
        flushLiveText();
      }
      const terminal = chatTerminalResult(finalResult, terminalType);
      const runStatus: NonNullable<RunProgress['status']> =
        terminal.terminalStatus === 'completed' ? 'complete' : terminal.terminalStatus;
      if (runStatus === 'superseded') {
        // The newer run owns the transcript; retire only this run's local state.
        session.clearRunState(target.agentId, target.sessionId, runId);
      } else {
        // Only explicit terminal answer fields are authoritative. For failures
        // without one, retain genuine deltas from the last physical attempt.
        const finalAnswer = chatAnswerText(finalResult);
        const answer = finalAnswer ?? streamedAnswer;
        const activity = session.toolActivityForRun(runId);
        const progress = finalizeThoughtProgress(progressEntries, runStatus, answer);
        const retainedStream =
          runStatus === 'complete' &&
          finalAnswer &&
          streamedAnswer.trim() &&
          answer !== streamedAnswer
            ? trimStreamedAnswer(streamedAnswer, answer) || undefined
            : undefined;
        const report =
          transientContextCommand && runStatus === 'complete'
            ? contextReportFromResult(finalResult)
            : undefined;
        const metadata = {
          ...terminal,
          ...(report ? { kind: 'context-command-report', contextReport: report } : {}),
          ...(activity?.items?.length ? { toolActivity: activity } : {}),
          ...(progress ? { progress } : {}),
          ...(retainedStream ? { streamedAnswer: retainedStream } : {}),
        };
        appendVisibleTurn(target.agentId, target.sessionId, {
          type: 'message',
          role: 'assistant',
          content: answer,
          ts: new Date().toISOString(),
          runId,
          metadata,
        });
      }
      setLiveProgressByRun((current) => {
        const next = { ...current };
        delete next[targetKey];
        return next;
      });
      setLiveAnswerByRun((current) => {
        const next = { ...current };
        delete next[targetKey];
        return next;
      });
      setActiveRuns((current) => {
        const next = { ...current };
        if (next[targetKey]?.runId === runId) delete next[targetKey];
        return next;
      });
      void Promise.all([
        session.refreshSessions(target.agentId),
        ...(transientContextCommand
          ? []
          : [session.refreshConversation(target.agentId, target.sessionId)]),
      ]).catch((error) =>
        session.reportError(
          error instanceof Error
            ? `Could not refresh chat: ${error.message}`
            : 'Could not refresh chat.',
          target.agentId,
          target.sessionId,
        ),
      );
    } catch (error) {
      if (
        streamAbortRef.current[targetKey] === abortController &&
        !abortController.signal.aborted
      ) {
        const rejected =
          error instanceof Error &&
          (error.message === 'reply_target_not_found' ||
            ('code' in error && error.code === 'reply_target_not_found') ||
            ('status' in error &&
              typeof error.status === 'number' &&
              (error.status >= 400 ||
                (error.status === 202 && error.message !== 'invalid_json_response'))));
        if (!transientContextCommand && (send.accepted || !rejected)) {
          const read = new AbortController();
          recoveries.current.set(targetKey, read);
          const notice = (message: string) =>
            setNotices((current) =>
              read.signal.aborted || dismissed.current.has(read)
                ? current
                : message
                  ? { ...current, [targetKey]: message }
                  : removeRunKey(current, targetKey),
            );
          notice('Checking message status. Resending could repeat work.');
          void session.refreshSessions(target.agentId).catch(() => {});
          void reconcileLostChat({
            agentId: target.resourceAgentId,
            sessionId: target.sessionId,
            runId,
            signal: read.signal,
            accepted: send.accepted,
            accept: acceptDraft,
            notice,
            refresh: (observe) =>
              session.refreshConversation(target.agentId, target.sessionId, observe, read.signal),
          }).finally(() => {
            if (recoveries.current.get(targetKey) === read) recoveries.current.delete(targetKey);
          });
          return;
        }
        session.reportError(
          reply &&
            error instanceof Error &&
            (error.message === 'reply_target_not_found' ||
              ('code' in error && error.code === 'reply_target_not_found'))
            ? 'That message is no longer available to reply to. Your draft was kept.'
            : error instanceof Error
              ? `Message failed: ${error.message}`
              : 'Message failed.',
          target.agentId,
          target.sessionId,
        );
        // HTTP acceptance means the server may have committed a run even when
        // the terminal event was lost. Polling can miss a fast completed run.
        // Re-read this origin; never manufacture an assistant terminal turn.
        if (send.accepted)
          void Promise.all([
            session.refreshSessions(target.agentId),
            ...(transientContextCommand
              ? []
              : [session.refreshConversation(target.agentId, target.sessionId)]),
          ]).catch((refreshError) =>
            session.reportError(
              refreshError instanceof Error
                ? `Could not refresh chat: ${refreshError.message}`
                : 'Could not refresh chat.',
              target.agentId,
              target.sessionId,
            ),
          );
      }
    } finally {
      send.finish();
      if (frame) cancelAnimationFrame(frame);
      // A stopped stream may settle after a replacement started in this session.
      if (streamAbortRef.current[targetKey] === abortController) {
        delete streamAbortRef.current[targetKey];
        setLiveProgressByRun((current) => {
          const next = { ...current };
          delete next[targetKey];
          return next;
        });
        setLiveAnswerByRun((current) => {
          const next = { ...current };
          delete next[targetKey];
          return next;
        });
        setAgentActivity(target.agentId, 'idle');
        setActiveRuns((current) => {
          const next = { ...current };
          if (next[targetKey]?.runId === runId) delete next[targetKey];
          return next;
        });
      }
    }
  };

  useEffect(
    () => () => {
      cancelController.current?.controller.abort();
    },
    [selectedAgentId, selected?.id, session.sessionId],
  );
  const cancelRun = async () => {
    if (!activeRunForSelection) return;
    const run = activeRunForSelection;
    const targetKey = runKey(run.agentId, run.sessionId);
    const streamController = streamAbortRef.current[targetKey];
    const resourceAgentId = selected?.resourceId ?? run.agentId;
    // Stop owns this exact local run even if navigation aborts the request
    // observer. Retire the stream immediately; the runtime projection/polling
    // remains authoritative if cancellation itself fails.
    if (streamAbortRef.current[targetKey] === streamController) {
      streamController?.abort();
      delete streamAbortRef.current[targetKey];
      setActiveRuns((current) => {
        if (current[targetKey]?.runId !== run.runId) return current;
        const next = { ...current };
        delete next[targetKey];
        return next;
      });
      setLiveProgressByRun((current) => {
        const next = { ...current };
        delete next[targetKey];
        return next;
      });
      setLiveAnswerByRun((current) => {
        const next = { ...current };
        delete next[targetKey];
        return next;
      });
      setAgentActivity(run.agentId, 'idle');
    }
    cancelController.current?.controller.abort();
    const controller = new AbortController();
    cancelController.current = { key: targetKey, controller };
    try {
      await api(`/api/chat/${encodeURIComponent(run.runId)}/cancel`, {
        signal: controller.signal,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: resourceAgentId, reason: 'Stopped by operator' }),
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!isChatRunNotFoundError(error)) {
        session.reportError(
          error instanceof Error ? `Could not stop run: ${error.message}` : 'Could not stop run.',
          run.agentId,
          run.sessionId,
        );
        return;
      }
    }
    if (controller.signal.aborted) return;
    // Acknowledged Stop (including an already-gone run) is a terminal runtime
    // projection boundary. Local stream ownership was retired at request start.
    onRunStopped?.({ agentId: resourceAgentId, sessionId: run.sessionId, runId: run.runId });
    void Promise.all([
      session.refreshSessions(run.agentId),
      session.refreshConversation(run.agentId, run.sessionId),
    ]).catch((error) =>
      session.reportError(
        error instanceof Error
          ? `Could not refresh chat: ${error.message}`
          : 'Could not refresh chat.',
        run.agentId,
        run.sessionId,
      ),
    );
  };

  return {
    dismissRecoveryNotice: () => {
      const key = runKey(selectedAgentId, session.sessionId);
      const read = recoveries.current.get(key);
      if (read) dismissed.current.add(read);
      setNotices((current) => removeRunKey(current, key));
    },
    recoveryNotice: notices[runKey(selectedAgentId, session.sessionId)],
    liveStage: activeRunForSelection?.stage,
    activeRunForSelection,
    activeAgentIds: [...new Set(Object.values(activeRuns).map((run) => run.agentId))],
    activeRunSessions: Object.values(activeRuns).map(({ agentId, sessionId }) => ({
      agentId,
      sessionId,
    })),
    activeRunId: activeRunForSelection?.runId ?? '',
    sendMessage,
    cancelRun,
    liveProgress: activeRunForSelection
      ? (liveProgressByRun[
          runKey(activeRunForSelection.agentId, activeRunForSelection.sessionId)
        ] ?? [])
      : [],
    liveAnswer: activeRunForSelection
      ? (liveAnswerByRun[runKey(activeRunForSelection.agentId, activeRunForSelection.sessionId)] ??
        '')
      : '',
  };
}
