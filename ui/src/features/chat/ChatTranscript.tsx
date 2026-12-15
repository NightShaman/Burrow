import { Fragment } from 'react';
import { JumpToLatest } from './JumpToLatest';
import { mcpAppDescriptor } from './mcpApps';
import {
  projectBackgroundMinions,
  type BackgroundMinion,
  type BackgroundRuntimeActivity,
} from './chatActivityProjection';
import { BackgroundActivityCard } from './BackgroundActivityCard';
import { contextReport } from './contextReport';
import type { ChatInput } from './chatInputs';
import { chatTerminalMetadata } from './chatTerminal';
import { PersistentRunActivity } from './PersistentRunActivity';
import type { PersistentActivity } from './persistentRun';
import type { ChatLiveStage } from './chatLiveStage';
import { memo } from 'react';
import { useTranscriptScroll } from './useTranscriptScroll';
import {
  textFromChatValue,
  type ChatReplyReference,
  type ProgressEntry,
  type SessionTurn,
  type ToolActivity,
} from '../../app/api';
import type { Agent, Subagent } from '../../app/types';
import { ChatMessage, formatTime, A2AActivityCard, ToolActivityCard } from './ChatMessage';

export type OperatorProfile = { name: string; avatar: string };

function isHiddenChatCommand(value: string) {
  const text = value.trim();
  return /^\/[A-Za-z][A-Za-z0-9_-]*(?:\s+.*)?$/u.test(text) && !/^\/compact$/i.test(text);
}

export type ChatParticipant = Pick<Agent, 'id' | 'name' | 'avatar' | 'resourceId'>;

type ChatTranscriptProps = {
  /** Fictional dialogue is literal, including slash-prefixed messages. */
  hideChatCommands?: boolean;
  actionsForTurn?: (turn: SessionTurn) => import('react').ReactNode;
  identityForTurn?: (turn: SessionTurn) => { name: string; avatar: string } | undefined;
  chatInputs?: ChatInput[];
  onReply?: (reference: ChatReplyReference) => void;
  onPromote?: (id: string, text: string) => void;
  onInputAction?: (id: string, action: 'cancel' | 'resume') => void;
  inputActionPending?: string;
  showInputResume?: boolean;
  selected: ChatParticipant | Subagent;
  parent: ChatParticipant;
  agents?: Agent[];
  parentSessionName?: string;
  operator: OperatorProfile;
  isNewSession: boolean;
  turns: SessionTurn[];
  isLoading: boolean;
  onLoadOlder?: () => Promise<void>;
  hasOlder?: boolean;
  isLoadingOlder?: boolean;
  error: string;
  onDismissError?: () => void;
  isSending: boolean;
  activeRunId: string;
  submittedMessage?: string;
  activeToolActivity?: ToolActivity;
  liveProgress: ProgressEntry[];
  liveAnswer: string;
  liveStage?: ChatLiveStage;
  persistentActivity?: PersistentActivity;
  a2aActivities?: import('../../app/api').ActiveA2AActivity[];
  runtimeUserMessage?: string;
  runtimeUserMessageMetadata?: SessionTurn['metadata'];
  runtimeChildActivities?: ToolActivity[];
  backgroundActivities?: BackgroundRuntimeActivity[];
  onOpenBackgroundMinion?: (child: BackgroundMinion) => void;
  attachmentAgentId?: string;
  resolveAttachment?: import('./ChatMessage').AttachmentResolver;
};

const noBackgroundActivities: BackgroundRuntimeActivity[] = [];

export const ChatTranscript = memo(function ChatTranscript({
  hideChatCommands = true,
  identityForTurn,
  actionsForTurn,
  selected,
  parent,
  agents = [],
  parentSessionName,
  operator,
  isNewSession,
  turns,
  isLoading,
  onLoadOlder,
  hasOlder,
  isLoadingOlder,
  error,
  onDismissError,
  isSending,
  activeRunId,
  submittedMessage,
  activeToolActivity,
  liveProgress,
  liveAnswer,
  liveStage,
  persistentActivity,
  a2aActivities = [],
  runtimeUserMessage = '',
  runtimeUserMessageMetadata,
  runtimeChildActivities = [],
  backgroundActivities = noBackgroundActivities,
  onOpenBackgroundMinion,
  attachmentAgentId,
  resolveAttachment,
  chatInputs = [],
  onReply,
  onPromote,
  onInputAction,
  inputActionPending,
  showInputResume,
}: ChatTranscriptProps) {
  const isSubagent = 'stream' in selected;
  const agentId = attachmentAgentId ?? parent.resourceId ?? parent.id;
  function recordedMinions(turn: SessionTurn) {
    const children = turn.role === 'assistant' && turn.metadata?.workflowFollowThrough?.subagents;
    return children
      ? projectBackgroundMinions(children, agentId).filter((child) => child.tone !== 'pending')
      : undefined;
  }
  const messages = turns.filter(
    (turn) =>
      (turn.type === 'message' ||
        (turn.type === 'event' &&
          turn.role === 'user' &&
          (turn.metadata?.visibility === 'chat' || turn.metadata?.chatInput))) &&
      turn.metadata?.visibility !== 'debug' &&
      turn.metadata?.kind !== 'subagent-runtime-context' &&
      turn.metadata?.kind !== 'subagent-task' &&
      (turn.content ||
        (turn.role === 'assistant' && turn.metadata?.progress?.items?.length) ||
        (turn.role === 'assistant' &&
          turn.metadata?.toolActivity?.items?.some((item) => mcpAppDescriptor(item.mcpApp))) ||
        (turn.role === 'assistant' &&
          chatTerminalMetadata(turn.metadata)?.terminalStatus !== undefined &&
          chatTerminalMetadata(turn.metadata)?.terminalStatus !== 'completed') ||
        turn.metadata?.attachments?.length ||
        turn.metadata?.outputArtifacts?.length ||
        recordedMinions(turn)?.length ||
        (turn.role === 'assistant' &&
          turn.metadata?.kind === 'context-command-report' &&
          contextReport(turn.metadata.contextReport))) &&
      (turn.role === 'user' || turn.role === 'assistant' || turn.role === 'agent') &&
      !(
        hideChatCommands &&
        turn.role === 'user' &&
        !turn.metadata?.chatInput &&
        isHiddenChatCommand(textFromChatValue(turn.content))
      ),
  );
  // A locally sent chat should show the operator turn before its live reply.
  // Background runs and commands whose input is intentionally hidden need no bubble.
  const waitingForUserTurn =
    submittedMessage !== undefined &&
    (!hideChatCommands || !isHiddenChatCommand(submittedMessage)) &&
    !messages.some(
      (turn) =>
        turn.role === 'user' &&
        turn.runId === activeRunId &&
        !turn.metadata?.chatInput &&
        !turn.metadata?.steering,
    );
  // Provider role=user is not speaker identity. Workflow and delegation
  // provenance (including legacy saved markers) identify non-operator input.
  const userIdentity = (metadata?: SessionTurn['metadata']) => {
    if (metadata?.source === 'workflow-event')
      return {
        name: `GitHub · ${metadata.completionEvent?.workflow?.trim() || 'workflow event'}`,
        avatar: 'G',
      };
    const delegated =
      metadata?.kind === 'subagent-delegated-task' ||
      Boolean(metadata?.parentAgentId) ||
      (isSubagent && Boolean(metadata?.workerProfile || metadata?.subagentId));
    if (!delegated)
      return {
        name: operator.name,
        avatar: operator.avatar || operator.name.slice(0, 1).toUpperCase(),
      };
    const parentId = metadata?.parentAgentId;
    const knownParent = Boolean(parentId && [parent.id, parent.resourceId].includes(parentId));
    const name = knownParent ? parent.name : parentId || 'Parent agent';
    return { name, avatar: (knownParent && parent.avatar) || name.slice(0, 1).toUpperCase() };
  };
  const runtimeIdentity = userIdentity(runtimeUserMessageMetadata);
  const inputById = new Map(chatInputs.map((input) => [input.id, input]));
  const activityOwner = new Map<string, SessionTurn>();
  for (const turn of messages) {
    if (turn.role === 'assistant' && turn.runId) activityOwner.set(turn.runId, turn);
  }
  const activityByRun = new Map<string, ToolActivity>();
  for (const turn of turns) {
    const activity = turn.metadata?.toolActivity;
    if (activity && (turn.runId || activity.runId))
      activityByRun.set(turn.runId || activity.runId || '', activity);
  }
  const activeActivity = activeRunId
    ? (activeToolActivity ?? activityByRun.get(activeRunId))
    : undefined;
  const showLiveAssistantTurn =
    isSending &&
    !waitingForUserTurn &&
    !messages.some(
      (turn) =>
        turn.role === 'assistant' &&
        turn.runId === activeRunId &&
        Boolean(
          turn.metadata?.progress ||
            turn.metadata?.toolActivity ||
            turn.content ||
            recordedMinions(turn)?.length ||
            chatTerminalMetadata(turn.metadata),
        ),
    );
  const visibleRuntimeChildActivities = runtimeChildActivities.filter(
    (activity) => activity.runId !== activeActivity?.runId,
  );
  const visibleBackgroundActivities = backgroundActivities.filter(
    // Only suppress the passive card when the initiating sender still renders
    // its own live card. A stale/empty run must not hide the durable receipt.
    ({ originRunId, waiting }) =>
      !(
        waiting &&
        showLiveAssistantTurn &&
        activeActivity &&
        activeRunId &&
        originRunId === activeRunId
      ),
  );
  // An externally started task run can reach this destination session before
  // its first durable turn. Keep the live run visible instead of replacing it
  // with the empty-session watermark.
  const isEmptySession =
    !isLoading &&
    !isSending &&
    !runtimeUserMessage &&
    !a2aActivities.length &&
    !visibleRuntimeChildActivities.length &&
    !visibleBackgroundActivities.length &&
    (isNewSession || !messages.length);
  const { messagesRef, showJumpToLatest, updateScrollIntent, loadOlder, jumpToLatest } =
    useTranscriptScroll({
      isLoading,
      isNewSession,
      messageCount: messages.length,
      isSending,
      liveProgress,
      liveAnswer,
      activeActivity,
      backgroundActivities,
      chatInputs,
      error,
      onLoadOlder,
    });
  // Bridge the stream, local final and saved row only for unambiguous runs.
  const userCounts = new Map<string, number>();
  for (const turn of messages)
    if (turn.role === 'user' && turn.runId)
      userCounts.set(turn.runId, (userCounts.get(turn.runId) ?? 0) + 1);
  const newerCount = showLiveAssistantTurn && liveAnswer ? 1 : 0;
  const latestAnswer = messages.reduce(
    (last, t, i) => (t.role === 'assistant' || t.role === 'agent' ? i : last),
    -1,
  );
  const assistantCounts = new Map<string, number>();
  for (const turn of messages)
    if (turn.role === 'assistant' && turn.runId)
      assistantCounts.set(turn.runId, (assistantCounts.get(turn.runId) ?? 0) + 1);
  const legacyMessageOccurrences = new Map<string, number>();
  return (
    <div className="chat-transcript">
      <div
        className={`chat-messages ${isEmptySession ? 'new-session-view' : ''}`}
        data-follow-latest={!showJumpToLatest}
        ref={messagesRef}
        onScroll={updateScrollIntent}
        aria-busy={isLoading || isSending}
      >
        {isEmptySession ? (
          <div className="new-session-empty">
            <img src="/burrow-logo.png" alt="Burrow" />
          </div>
        ) : (
          <>
            {hasOlder && onLoadOlder && (
              <button className="secondary" disabled={isLoadingOlder} onClick={loadOlder}>
                {isLoadingOlder ? 'Loading older messages…' : 'Load older messages'}
              </button>
            )}
            {isSubagent && (
              <div className="stream-banner">
                <span>Minion stream</span>
                <strong>{selected.name}</strong>
                <small>
                  Workspace remains attached to {parent.name}
                  {parentSessionName && <> · {parentSessionName}</>}
                </small>
              </div>
            )}
            {isLoading && (
              <p className="chat-state">
                {messages.length ? 'Refreshing conversation…' : 'Loading conversation…'}
              </p>
            )}
            {runtimeUserMessage &&
              !messages.some(
                (turn) =>
                  turn.role === 'user' &&
                  (!activeRunId || turn.runId === activeRunId) &&
                  textFromChatValue(turn.content) === runtimeUserMessage,
              ) && (
                <ChatMessage
                  side="operator"
                  name={runtimeIdentity.name}
                  avatar={runtimeIdentity.avatar}
                  time="Now"
                  text={runtimeUserMessage}
                />
              )}
            {[
              ...messages.map((turn, index) => {
                // A run can emit multiple messages. Persisted entry IDs survive
                // prepends and hydration; synthetic/legacy rows have no such ID.
                let key: string;
                if (
                  turn.role === 'assistant' &&
                  turn.runId &&
                  assistantCounts.get(turn.runId) === 1
                ) {
                  key = `answer:${turn.runId}`;
                } else if (turn.role === 'user' && turn.runId && userCounts.get(turn.runId) === 1) {
                  key = `prompt:${turn.runId}`;
                } else if (turn.id) {
                  key = `entry:${turn.id}`;
                } else {
                  const identity = JSON.stringify([turn.type, turn.role, turn.runId, turn.ts]);
                  const occurrence = legacyMessageOccurrences.get(identity) ?? 0;
                  legacyMessageOccurrences.set(identity, occurrence + 1);
                  key = `legacy:${identity}:${occurrence}`;
                }
                const identity = identityForTurn?.(turn);
                const { name: userName, avatar: userAvatar } = userIdentity(turn.metadata);
                const isAgentMessage = turn.role === 'agent';
                const senderId = turn.metadata?.fromAgentId;
                const fromCurrentAgent = Boolean(
                  senderId && [selected.id, selected.resourceId].includes(senderId),
                );
                const sender = senderId
                  ? [selected, parent, ...agents].find((agent) =>
                      [agent.id, agent.resourceId].includes(senderId),
                    )
                  : undefined;
                const senderName =
                  turn.metadata?.fromAgentName ?? turn.metadata?.fromAgentId ?? 'Agent';
                const recipientName = turn.metadata?.toAgentId ?? selected.name;
                const messageName = isAgentMessage
                  ? `${senderName} → ${recipientName}`
                  : selected.name;
                const text = textFromChatValue(turn.content);
                const replyTarget =
                  onReply && turn.replyEligible === true && turn.id
                    ? {
                        entryId: turn.id,
                        authorLabel:
                          turn.role === 'user'
                            ? userName
                            : isAgentMessage
                              ? senderName
                              : (identity?.name ?? selected.name),
                      }
                    : undefined;
                const persistedActivity = turn.metadata?.toolActivity;
                const followThroughMinions = recordedMinions(turn);
                const isPersistedTerminalTurn =
                  turn.role === 'assistant' &&
                  turn.runId === activeRunId &&
                  Boolean(
                    turn.metadata?.progress ||
                      persistedActivity ||
                      turn.content ||
                      followThroughMinions?.length ||
                      chatTerminalMetadata(turn.metadata),
                  );
                return (
                  <ChatMessage
                    actions={actionsForTurn?.(turn)}
                    chatInput={turn.metadata?.chatInput}
                    input={
                      turn.metadata?.chatInput
                        ? inputById.get(turn.metadata.chatInput.id)
                        : undefined
                    }
                    onPromote={onPromote}
                    onInputAction={onInputAction}
                    inputActionPending={inputActionPending}
                    showInputResume={showInputResume}
                    key={key}
                    foldable={
                      turn.role === 'user' ||
                      (messages.length - index - 1 + newerCount >= 2 &&
                        (newerCount > 0 || index < latestAnswer))
                    }
                    side={
                      turn.role === 'user' || (isAgentMessage && !fromCurrentAgent)
                        ? 'operator'
                        : 'agent'
                    }
                    name={
                      identity?.name ??
                      (turn.role === 'user'
                        ? userName
                        : isAgentMessage
                          ? messageName
                          : selected.name)
                    }
                    avatar={
                      identity?.avatar ??
                      (turn.role === 'user'
                        ? userAvatar
                        : isAgentMessage && !fromCurrentAgent
                          ? sender?.avatar?.trim() || senderName.slice(0, 1).toUpperCase()
                          : selected.avatar)
                    }
                    time={
                      turn.metadata?.steering
                        ? `${formatTime(turn.ts)} · ${turn.metadata.steering.status === 'pending' ? 'Pending — next model boundary' : turn.metadata.steering.status === 'delivered' ? 'Delivered to run' : 'Not delivered — retained as follow-up'}`
                        : formatTime(turn.ts)
                    }
                    text={text}
                    replyTo={turn.metadata?.replyTo}
                    replyTarget={replyTarget}
                    onReply={replyTarget ? onReply : undefined}
                    activity={
                      turn.role === 'assistant' &&
                      (!turn.runId || activityOwner.get(turn.runId) === turn)
                        ? (persistedActivity ??
                          (turn.runId === activeRunId
                            ? activeActivity
                            : activityByRun.get(turn.runId ?? '')))
                        : undefined
                    }
                    followThroughMinions={followThroughMinions}
                    onOpenBackgroundMinion={
                      followThroughMinions?.length ? onOpenBackgroundMinion : undefined
                    }
                    thoughtPartial={
                      turn.role === 'assistant' && turn.metadata?.thoughtPartial === true
                    }
                    progress={turn.role === 'assistant' ? turn.metadata?.progress : undefined}
                    terminal={
                      turn.role === 'assistant' ? chatTerminalMetadata(turn.metadata) : undefined
                    }
                    streamedAnswer={
                      turn.role === 'assistant' ? turn.metadata?.streamedAnswer : undefined
                    }
                    report={
                      turn.role === 'assistant' && turn.metadata?.kind === 'context-command-report'
                        ? contextReport(turn.metadata.contextReport)
                        : undefined
                    }
                    activityLive={
                      turn.role === 'assistant' &&
                      turn.runId === activeRunId &&
                      !isPersistedTerminalTurn
                    }
                    attachments={turn.metadata?.attachments}
                    outputArtifacts={
                      turn.role === 'assistant' ? turn.metadata?.outputArtifacts : undefined
                    }
                    attachmentAgentId={attachmentAgentId ?? parent.id}
                    resolveAttachment={resolveAttachment}
                  />
                );
              }),
              <Fragment key="activities">
                {a2aActivities.length > 0 && (
                  <section className="a2a-activity-list" aria-label="Agent-to-agent activity">
                    {a2aActivities.map((activity) => (
                      <A2AActivityCard
                        key={activity.id}
                        activity={activity}
                        selectedName={selected.name}
                      />
                    ))}
                  </section>
                )}
                {visibleBackgroundActivities.length > 0 && (
                  <section aria-label="Background runtime actions">
                    {visibleBackgroundActivities.map((row) => (
                      <BackgroundActivityCard
                        key={row.id}
                        row={row}
                        onOpenMinion={onOpenBackgroundMinion}
                      />
                    ))}
                  </section>
                )}
                {visibleRuntimeChildActivities.length > 0 && (
                  <section className="a2a-activity-list" aria-label="Minion activity">
                    {visibleRuntimeChildActivities.map((activity) => (
                      <ToolActivityCard
                        key={activity.runId}
                        activity={activity}
                        live={activity.status === 'running'}
                      />
                    ))}
                  </section>
                )}
                {!showLiveAssistantTurn && persistentActivity && (
                  <PersistentRunActivity run={persistentActivity} />
                )}
              </Fragment>,
              showLiveAssistantTurn && (
                <ChatMessage
                  key={
                    assistantCounts.has(activeRunId)
                      ? `live:${activeRunId}`
                      : `answer:${activeRunId}`
                  }
                  side="agent"
                  name={selected.name}
                  avatar={selected.avatar}
                  time="NOW"
                  text={liveAnswer}
                  progress={{ items: liveProgress }}
                  activity={activeActivity}
                  activityLive
                  live={{ stage: liveStage, persistentActivity }}
                />
              ),
            ]}
          </>
        )}
        {error && (
          <div className="chat-error" role="alert">
            <span>{error}</span>
            {onDismissError && (
              <button
                type="button"
                className="secondary"
                onClick={onDismissError}
                aria-label="Dismiss chat error"
              >
                Dismiss
              </button>
            )}
          </div>
        )}
      </div>
      {showJumpToLatest && <JumpToLatest onClick={jumpToLatest} />}
    </div>
  );
});

export { ChatMessage, TerminalErrorCard, formatTime } from './ChatMessage';
