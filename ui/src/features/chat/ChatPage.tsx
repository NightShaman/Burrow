import { displayModMetadata } from '../../app/modSpeaker';
import { ChatView } from './ChatView';
import type { BackgroundMinion, BackgroundRuntimeActivity } from './chatActivityProjection';
import { sessionDisplayLabel, type SessionLabels } from './modSessionLabels';
import type { PersistentActivity } from './persistentRun';
import type { ChatLiveStage } from './chatLiveStage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../app/api';
import { nativeMinionLabels } from '../../app/minionLabels';
import type {
  ChatAttachment,
  ChatReplyReference,
  ProgressEntry,
  SessionSummary,
  SessionTurn,
  ToolActivity,
} from '../../app/api';
import type { Agent, Subagent } from '../../app/types';
import { isComposerSlashCommand } from './ChatComposer';
import type { ComposerInputHandle } from './ComposerInput';
import { useLiveSteering } from './useLiveSteering';
import { useChatInputs } from './useChatInputs';
import {
  pendingChatInput,
  reconcileChatInputs,
  type BusyIntent,
  type ChatInput,
} from './chatInputs';
import { reconcileSteeringTurns } from './chatTurnReconciliation';
export { ChatMessage } from './ChatTranscript';
export { ChatComposer } from './ChatComposer';

type OperatorProfile = { name: string; avatar: string };

export function Chat({
  selected,
  parent,
  sessionSummary,
  sessionLabels,
  agents,
  operator,
  draft,
  setDraft,
  attached,
  onAttach,
  onRemoveAttachment,
  isNewSession,
  turns,
  isLoading,
  onLoadOlder,
  hasOlder,
  isLoadingOlder,
  error,
  onDismissError,
  isSending,
  steeringReady,
  activeRunId,
  submittedMessage,
  activeToolActivity,
  runtimeChildActivities,
  backgroundActivities,
  onOpenBackgroundMinion,
  liveProgress,
  liveAnswer,
  liveStage,
  persistentActivity,
  a2aActivities,
  runtimeUserMessage,
  runtimeUserMessageMetadata,
  onSend,
  onCancel,
  selectedAgentId,
  resourceAgentId,
  sessionId,
  composerResetGeneration = 0,
  onChatInputs,
  selectionBlocked = false,
  onChatSettings,
  chatSettingsOpen,
  activeProjectId,
  onProjectChange,
}: {
  selected: Agent | Subagent;
  parent: Agent;
  sessionSummary?: SessionSummary;
  sessionLabels?: SessionLabels;
  agents?: Agent[];
  operator: OperatorProfile;
  draft: string;
  setDraft: (value: string) => void;
  attached: ChatAttachment[];
  onAttach: (files: File[]) => void;
  onRemoveAttachment: (index: number) => void;
  isNewSession: boolean;
  turns: SessionTurn[];
  isLoading: boolean;
  error: string;
  onDismissError?: () => void;
  isSending: boolean;
  steeringReady?: boolean;
  activeRunId: string;
  submittedMessage?: string | { pendingTurn: SessionTurn; draft: string };
  activeToolActivity?: ToolActivity;
  runtimeChildActivities?: ToolActivity[];
  backgroundActivities?: BackgroundRuntimeActivity[];
  onOpenBackgroundMinion?: (child: BackgroundMinion) => void;
  liveProgress: ProgressEntry[];
  liveAnswer: string;
  liveStage?: ChatLiveStage;
  persistentActivity?: PersistentActivity;
  a2aActivities?: import('../../app/api').ActiveA2AActivity[];
  onLoadOlder?: () => Promise<void>;
  hasOlder?: boolean;
  isLoadingOlder?: boolean;
  runtimeUserMessage?: string;
  runtimeUserMessageMetadata?: SessionTurn['metadata'];
  onSend: (draft?: string, onAccepted?: () => void | false, reply?: ChatReplyReference) => void;
  onCancel: () => void;
  selectedAgentId?: string;
  resourceAgentId?: string;
  sessionId?: string;
  composerResetGeneration?: number;
  onChatInputs?: (inputs: ChatInput[]) => void;
  selectionBlocked?: boolean;
  onChatSettings?: () => void;
  chatSettingsOpen?: boolean;
  activeProjectId?: string | null;
  onProjectChange?: (id: string | null) => Promise<void>;
}) {
  const nativeMinionName =
    'stream' in selected && selected.harness ? nativeMinionLabels[selected.harness] : undefined;
  // Show the owning conversation, not the child's stream id or the agent's
  // last selected chat. Nested minions share their recorded root session.
  const parentSessionId =
    'stream' in selected
      ? selected.rootSessionId ||
        (selected.depth === 1 ? selected.parentSessionId || undefined : undefined)
      : undefined;
  const parentAgentId = parent.resourceId ?? parent.id;
  const [recordedParent, setRecordedParent] = useState<{
    requestedAgentId: string;
    session: SessionSummary;
  }>();
  useEffect(() => {
    if (!parentSessionId) return;
    const controller = new AbortController();
    void api<{ sessions: SessionSummary[] }>(
      `/api/sessions?agentId=${encodeURIComponent(parentAgentId)}&summaryOnly=true&sessionId=${encodeURIComponent(parentSessionId)}`,
      { signal: controller.signal },
    )
      .then((detail) => {
        const session = detail?.sessions?.find((row) => row.id === parentSessionId);
        if (!controller.signal.aborted)
          setRecordedParent(session ? { requestedAgentId: parentAgentId, session } : undefined);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [parentSessionId, parentAgentId]);
  const parentSessionName =
    parentSessionId &&
    sessionDisplayLabel(
      recordedParent?.requestedAgentId === parentAgentId &&
        recordedParent.session.id === parentSessionId
        ? recordedParent.session
        : { id: parentSessionId },
      parentAgentId,
      sessionLabels,
    );
  const draftContext = `${selectedAgentId ?? ''}:${sessionId ?? ''}`;
  const [localDraft, setLocalDraft] = useState(draft);
  const localDraftRef = useRef(localDraft);
  const persistedDraftRef = useRef(draft);
  const draftContextRef = useRef(draftContext);
  const resetGenerationRef = useRef(composerResetGeneration);
  localDraftRef.current = localDraft;
  persistedDraftRef.current = draft;

  const persistDraft = useCallback(
    (value = localDraftRef.current) => {
      if (value !== persistedDraftRef.current) setDraft(value);
    },
    [setDraft],
  );

  useEffect(() => {
    if (
      draftContextRef.current === draftContext &&
      resetGenerationRef.current === composerResetGeneration
    )
      return;
    resetGenerationRef.current = composerResetGeneration;
    draftContextRef.current = draftContext;
    localDraftRef.current = draft;
    setLocalDraft(draft);
  }, [draft, draftContext, composerResetGeneration]);

  useEffect(() => {
    const timeout = window.setTimeout(() => persistDraft(), 250);
    return () => window.clearTimeout(timeout);
  }, [localDraft, persistDraft]);

  useEffect(() => {
    const flush = () => persistDraft();
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      persistDraft();
    };
  }, [persistDraft]);

  const pending =
    typeof submittedMessage === 'object' &&
    isSending &&
    submittedMessage.pendingTurn.runId === activeRunId
      ? submittedMessage
      : undefined;
  // Hide only the submitted revision. Keep the underlying draft for a rejection;
  // typing again (even identical text) starts a separate revision.
  const editRevision = useRef(0);
  const [editedRun, setEditedRun] = useState<string>();
  const composerDraft =
    pending && editedRun !== activeRunId && localDraft === pending.draft ? '' : localDraft;
  const updateLocalDraft = useCallback(
    (value: string) => {
      editRevision.current++;
      if (pending) setEditedRun(pending.pendingTurn.runId ?? undefined);
      localDraftRef.current = value;
      setLocalDraft(value);
    },
    [pending],
  );

  const attachmentsRef = useRef(attached);
  attachmentsRef.current = attached;
  const steering = useLiveSteering(
    resourceAgentId ?? selected.id,
    sessionId ?? '',
    activeRunId,
    composerResetGeneration,
  );
  const inputs = useChatInputs(
    resourceAgentId ?? selected.id,
    sessionId ?? '',
    composerResetGeneration,
  );
  useEffect(() => onChatInputs?.(inputs.inputs), [inputs.inputs, onChatInputs]);
  const previousPending = useRef(pending);
  useEffect(() => {
    // On a return to this conversation before acceptance the original page
    // has unmounted. Mirror its conditional cache clear, not a newer edit.
    const prior = previousPending.current;
    previousPending.current = pending;
    if (
      prior &&
      editedRun !== prior.pendingTurn.runId &&
      !pending &&
      !draft &&
      localDraftRef.current === prior.draft &&
      turns.some((turn) => turn.role === 'user' && turn.runId === prior.pendingTurn.runId)
    )
      updateLocalDraft('');
  }, [pending, draft, turns, updateLocalDraft, editedRun]);
  const visibleTurns = useMemo(() => {
    if (
      !pending ||
      turns.some(
        (turn) =>
          turn.role === 'user' &&
          turn.runId === activeRunId &&
          !turn.metadata?.chatInput &&
          !turn.metadata?.steering,
      )
    )
      return turns;
    return [...turns, pending.pendingTurn];
  }, [turns, pending, activeRunId]);
  const sessionOwner =
    sessionSummary &&
    sessionSummary.id === sessionId &&
    sessionSummary.agentId === parentAgentId &&
    !('stream' in selected)
      ? sessionSummary.externalModOwnerId
      : undefined;
  const transcriptTurns = useMemo(() => {
    const rows = reconcileChatInputs(
      reconcileSteeringTurns(visibleTurns, steering.inputs),
      // The input poll can beat history. Don't render past inputs as a standalone transcript.
      isLoading ? inputs.inputs.filter(pendingChatInput) : inputs.inputs,
    );
    if (!sessionOwner) return rows;
    return rows.map((turn) => {
      const metadata = displayModMetadata(turn.metadata, sessionOwner);
      return metadata === turn.metadata ? turn : { ...turn, metadata };
    });
  }, [visibleTurns, steering.inputs, inputs.inputs, isLoading, sessionOwner]);
  const [steeringError, setSteeringError] = useState('');
  const [intent, setIntent] = useState<BusyIntent>('queue_next');
  const [intentRunId, setIntentRunId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [promotion, setPromotion] = useState<string | null>(null);
  const context = useMemo(
    () => ({ key: JSON.stringify([draftContext, composerResetGeneration]) }),
    [draftContext, composerResetGeneration],
  );
  const composerInput = useRef<ComposerInputHandle>(null);
  const [stagedReply, setStagedReply] = useState<{
    context: typeof context;
    reference: ChatReplyReference;
  } | null>(null);
  const reply = stagedReply?.context === context ? stagedReply.reference : undefined;
  const stageReply = useCallback(
    (reference: ChatReplyReference) => {
      setStagedReply({ context, reference });
      setIntent('queue_next');
      setIntentRunId('');
      composerInput.current?.focus();
    },
    [context],
  );
  const currentContext = useRef(context);
  currentContext.current = context;
  useEffect(() => {
    currentContext.current = context;
    setIntent('queue_next');
    setIntentRunId('');
    setPromotion(null);
    setStagedReply(null);
    setSteeringError('');
    setSubmitting(false);
    submittingRef.current = false;
    return () => {
      if (currentContext.current === context) currentContext.current = { key: 'retired' };
    };
  }, [context]);
  const backlog = inputs.inputs.some(
    (input) => input.intent === 'queue_next' && pendingChatInput(input),
  );
  const explicitDelivery = isSending || backlog || intent !== 'queue_next';
  const replyBlockedReason = !reply
    ? undefined
    : isComposerSlashCommand(localDraft)
      ? 'Remove the reply to run a chat command.'
      : isSending || backlog
        ? 'You can send this reply when the conversation is idle.'
        : promotion
          ? 'Remove the side-answer link to send this reply.'
          : undefined;
  const exactTargetAvailable = Boolean(
    isSending && activeRunId && (!intentRunId || intentRunId === activeRunId),
  );
  // Exact-run intents remain selected but unavailable when their target ends.
  // Never reinterpret a stale steer/side question as Send, or retarget a newer run.
  const chooseIntent = (next: BusyIntent) => {
    setIntent(next);
    setIntentRunId(activeRunId);
  };
  const promote = useCallback(
    (id: string, text: string) => {
      setPromotion(id);
      setIntent('queue_next');
      updateLocalDraft(localDraftRef.current.trim() ? `${localDraftRef.current}\n\n${text}` : text);
      document.getElementById('chat-message')?.focus();
    },
    [updateLocalDraft],
  );
  const sendLocalDraft = useCallback(() => {
    if (submittingRef.current || (intent !== 'queue_next' && !exactTargetAvailable)) return;
    const value = localDraftRef.current;
    if (reply && (explicitDelivery || promotion || isComposerSlashCommand(value))) return;
    const submittedRevision = editRevision.current;
    const accepted = (): void | false => {
      if (currentContext.current !== context) return false;
      if (localDraftRef.current === value && submittedRevision === editRevision.current) {
        setDraft('');
        updateLocalDraft('');
      }
      setIntent('queue_next');
      setPromotion(null);
      if (reply) setStagedReply((staged) => (staged?.reference === reply ? null : staged));
      for (let index = attachmentsRef.current.length - 1; index >= 0; index--) {
        if (attached.includes(attachmentsRef.current[index])) onRemoveAttachment(index);
      }
    };
    if (explicitDelivery || promotion) {
      const message = value.trim();
      if (!message && !attached.length) return;
      submittingRef.current = true;
      setSubmitting(true);
      setSteeringError('');
      const operation =
        intent === 'steer'
          ? steering.submit(
              message,
              attached,
              promotion && inputs.generation !== null
                ? { promotedFrom: promotion, generation: inputs.generation }
                : undefined,
            )
          : inputs.submit(intent, message, attached, activeRunId, promotion);
      void operation
        .then((input) => {
          if (!input || currentContext.current !== context) return;
          accepted();
        })
        .catch((error) => {
          if (currentContext.current === context)
            setSteeringError(
              `Could not ${intent === 'steer' ? 'steer this run' : intent === 'side_question' ? 'ask this side question' : 'queue this message'}: ${error instanceof Error ? error.message : 'Unknown error'}. Your draft has been preserved.`,
            );
        })
        .finally(() => {
          if (currentContext.current === context) {
            submittingRef.current = false;
            setSubmitting(false);
          }
        });
      return;
    }
    if (!selectionBlocked) {
      if (reply) onSend(value, accepted, reply);
      else onSend(value, accepted);
    }
  }, [
    onSend,
    setDraft,
    explicitDelivery,
    intent,
    attached,
    steering,
    inputs,
    onRemoveAttachment,
    promotion,
    activeRunId,
    context,
    updateLocalDraft,
    exactTargetAvailable,
    reply,
    selectionBlocked,
  ]);
  const inputAction = useCallback(
    (...args: Parameters<typeof inputs.action>) => {
      const [, action] = args;
      setSteeringError('');
      void inputs.action(...args).catch((error) => {
        if (currentContext.current === context)
          setSteeringError(
            `Could not ${action === 'resume' ? 'resume queue' : action}: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
      });
    },
    [inputs.action, context],
  );

  return (
    <ChatView
      mode="direct"
      scope={JSON.stringify([selected.id, sessionId])}
      transcript={{
        selected,
        parent,
        agents,
        referenceSession:
          !selectionBlocked && sessionId && !('stream' in selected) ? sessionId : undefined,
        parentSessionName,
        parentSessionId,
        operator,
        isNewSession,
        turns: transcriptTurns,
        isLoading,
        onLoadOlder,
        hasOlder,
        isLoadingOlder,
        error,
        onDismissError,
        isSending,
        activeRunId,
        submittedMessage:
          typeof submittedMessage === 'string' ? submittedMessage : pending?.draft.trim(),
        activeToolActivity,
        liveProgress,
        liveAnswer,
        liveStage,
        persistentActivity,
        a2aActivities,
        runtimeUserMessage,
        runtimeUserMessageMetadata: displayModMetadata(runtimeUserMessageMetadata, sessionOwner),
        runtimeChildActivities,
        backgroundActivities,
        onOpenBackgroundMinion,
        attachmentAgentId: resourceAgentId ?? selected.id,
        chatInputs: inputs.inputs,
        onPromote: promote,
        onReply: !selectionBlocked && sessionId && !('stream' in selected) ? stageReply : undefined,
        onInputAction: inputAction,
        showInputResume: inputs.holdMain === undefined,
        inputActionPending: inputs.pending,
      }}
      beforeComposer={
        <>
          {intent !== 'queue_next' && !exactTargetAvailable && (
            <p className="chat-promotion" role="status">
              The selected run is no longer active. Choose Queue next or select an intent for the
              current run.
            </p>
          )}
          {inputs.error && (
            <p className="error" role="alert">
              {inputs.error}
            </p>
          )}
          {promotion && (
            <div className="chat-promotion" role="status">
              Side answer staged for editing
              <button onClick={() => setPromotion(null)}>Remove link</button>
            </div>
          )}
          {steeringError && (
            <p className="error" role="alert">
              {steeringError}
            </p>
          )}
        </>
      }
      history={turns.filter((turn) => turn.role === 'user').map((turn) => turn.content ?? '')}
      composer={{
        draft: composerDraft,
        setDraft: updateLocalDraft,
        onChatSettings,
        chatSettingsOpen,
        activeProjectId: activeProjectId,
        onProjectChange,
        inputRef: composerInput,
        reply,
        replyBlockedReason,
        onDismissReply: () => setStagedReply(null),
        attached,
        onAttach,
        attachmentDisabledReason: nativeMinionName
          ? `${nativeMinionName} minions accept text only.`
          : undefined,
        onRemoveAttachment,
        disabled: false,
        sendDisabled:
          selectionBlocked ||
          Boolean(pending) ||
          submitting ||
          Boolean(replyBlockedReason) ||
          (explicitDelivery &&
            ((intent !== 'steer' && Boolean(inputs.pending)) ||
              (intent === 'steer'
                ? !steeringReady || !exactTargetAvailable
                : intent === 'side_question'
                  ? !exactTargetAvailable || inputs.generation === null
                  : inputs.generation === null))) ||
          Boolean(promotion && inputs.generation === null),
        steeringActive: isSending,
        onResumeQueue: inputs.holdMain === true ? () => inputAction(null, 'resume') : undefined,
        resumeQueueDisabled: selectionBlocked || Boolean(inputs.pending),
        showIntent: explicitDelivery && !reply,
        busyIntent: intent,
        onIntentChange: chooseIntent,
        canSteer: Boolean(isSending && activeRunId && steeringReady),
        canAskSide: Boolean(isSending && activeRunId),
        onSend: sendLocalDraft,
        selectedAgentId,
        resourceAgentId,
        sessionId,
        onCancel,
        conversationTurns: transcriptTurns,
        assistantName: selected.name,
        operatorName: operator.name,
        agentNames: new Map([
          [parent.id, parent.name],
          [selected.id, selected.name],
        ]),
        placeholder: nativeMinionName
          ? `Message ${nativeMinionName} minion (text only)…`
          : isNewSession
            ? `Message ${selected.name}…`
            : 'Message the active agent…',
      }}
    />
  );
}

export { ChatModelSelector } from './ChatModelSelector';
