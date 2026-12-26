import { isPersistentRun, type PersistentActivity } from './persistentRun';
import { mcpAppDescriptor } from './mcpApps';
import { chatToolIdentity } from './chatToolIdentity';
import { minionOutcome } from '../../app/minionOutcome';
import { toolDisplayName } from '../../app/toolDisplayName';
import {
  chatLiveStageLabel,
  projectLiveStage,
  type LiveStageProjection,
  type ChatLiveStage,
} from './chatLiveStage';
import type {
  ActiveA2AActivity,
  ActiveBackgroundFollowThrough,
  ActiveChatRun,
  ActiveChatRunsResponse,
  ActiveSubagent,
  SessionTurn,
  ProgressEntry,
  ToolActivity,
  ToolActivityItem,
  WorkflowWaitRecovery,
} from '../../app/api';
import { thoughtProgressFromEvents } from './chatThoughtProgress';

export type BackgroundMinion = {
  id: string;
  sessionId?: string;
  harness?: ActiveSubagent['harness'];
  label: string;
  status: string;
  tone: 'pending' | 'ok' | 'error';
  currentWork?: string;
  result?: string;
};

export type BackgroundRuntimeActivity = {
  id: string;
  originRunId?: string;
  waiting: boolean;
  sourceLabel?: string;
  minions?: BackgroundMinion[];
  stageId?: string;
  cancelTarget?: { runId: string; agentId: string };
  recovery?: Omit<WorkflowWaitRecovery, 'elapsedMs'> & { elapsedMinutes: number };
  activity: ToolActivity;
};

export type RuntimeRunForSelection = {
  targetId: string;
  runId: string;
  agentId: string;
  sessionId: string;
  steeringReady: boolean;
  persistentActivity?: PersistentActivity;
  latestUserMessage: string;
  userMessageMetadata?: SessionTurn['metadata'];
  answerText?: string;
  progress: ProgressEntry[];
  stage?: ChatLiveStage;
  toolActivity?: ToolActivity;
  subagent?: ActiveSubagent;
};

function runtimeRunProgress(run: ActiveChatRun): ProgressEntry[] {
  const items = thoughtProgressFromEvents(run.progress ?? [], run.runId);
  if (run.thoughtPartial === true && !items.some((item) => item.thoughtPartial))
    items.unshift({ id: `${run.runId}:partial`, text: '', ts: '', thoughtPartial: true });
  return items;
}

function runtimeToolActivity({
  runId,
  sessionId,
  progress,
}: Pick<ActiveChatRun, 'runId' | 'sessionId' | 'progress'>): ToolActivity | undefined {
  const itemsById = new Map<string, ToolActivityItem>();
  for (const [index, event] of (progress ?? []).entries()) {
    if (event.runId !== undefined && event.runId !== runId) continue;
    if (event.sessionId !== undefined && event.sessionId !== sessionId) continue;
    if (event.type !== 'tool.started' && event.type !== 'tool.completed') continue;
    const data = event.data ?? {};
    const tool = typeof data.tool === 'string' ? data.tool.trim() : '';
    if (!tool) continue;
    const identity = chatToolIdentity(data);
    const label =
      identity?.label ??
      (typeof data.label === 'string' && data.label.trim()
        ? data.label.trim()
        : tool.replace(/[-_]/g, ' '));
    const id =
      typeof data.activityId === 'string' && data.activityId
        ? data.activityId
        : `${runId}:tool:${index}`;
    const status =
      event.type === 'tool.started'
        ? ('pending' as const)
        : data.ok === false || data.status === 'failed'
          ? ('error' as const)
          : ('ok' as const);
    const app = event.type === 'tool.completed' ? mcpAppDescriptor(data.mcpApp) : undefined;
    itemsById.set(id, {
      ...itemsById.get(id),
      ...(app ? { mcpApp: app } : {}),
      id,
      label,
      status,
      ...(identity?.detail ? { detail: identity.detail } : {}),
    });
  }
  const items = [...itemsById.values()];
  if (!items.length) return undefined;
  const hasError = items.some((item) => item.status === 'error');
  const hasPending = items.some((item) => item.status === 'pending');
  return { runId, items, status: hasError ? 'warn' : hasPending ? 'running' : 'ok' };
}

function runtimeRunForSelection(
  run: ActiveChatRun | undefined,
  targetId: string,
): RuntimeRunForSelection | null {
  if (!run) return null;
  const owner = run;
  run = {
    ...run,
    progress: (run.progress ?? []).filter(
      (event) =>
        (event.runId === undefined || event.runId === owner.runId) &&
        (event.sessionId === undefined || event.sessionId === owner.sessionId),
    ),
  };
  return {
    targetId,
    ...(run.source === 'queue_next' && run.latestUserMessageMetadata?.broadcast
      ? { userMessageMetadata: { broadcast: run.latestUserMessageMetadata.broadcast } }
      : {}),
    ...(run.source === 'a2a' || run.a2a?.inboundEntryId
      ? {
          userMessageMetadata: {
            source: 'a2a' as const,
            inboundEntryId: run.a2a?.inboundEntryId,
            fromAgentId: run.a2a?.senderAgentId || run.a2a?.parentAgentId,
            toAgentId: run.agentId,
          },
        }
      : run.source === 'workflow-event'
        ? {
            userMessageMetadata: {
              source: 'workflow-event' as const,
              completionEvent: run.completionEvent,
            },
          }
        : run.source === 'mod/external' || run.source === 'mod/follow-through'
          ? { userMessageMetadata: { source: run.source } }
          : {}),
    runId: run.runId,
    agentId: run.agentId,
    sessionId: run.sessionId,
    steeringReady: run.steeringReady === true,
    ...(isPersistentRun(run.persistent)
      ? {
          persistentActivity: {
            runId: run.runId,
            agentId: run.agentId,
            sessionId: run.sessionId,
            persistent: run.persistent,
            cancelling: run.status === 'cancelling',
          },
        }
      : {}),
    answerText: typeof run.answerText === 'string' ? run.answerText : '',
    latestUserMessage: typeof run.latestUserMessage === 'string' ? run.latestUserMessage : '',
    stage: (run.progress ?? []).reduce<LiveStageProjection>(
      (state, event) =>
        (event.runId !== undefined && event.runId !== run.runId) ||
        (event.sessionId !== undefined && event.sessionId !== run.sessionId)
          ? state
          : projectLiveStage(state, event),
      {},
    ).stage,
    progress: runtimeRunProgress(run),
    toolActivity: runtimeToolActivity(run),
  };
}

function formatElapsed(from: string | null | undefined, to: number) {
  if (!from) return '';
  const at = new Date(from).getTime();
  if (!Number.isFinite(at)) return '';
  const seconds = Math.max(0, Math.floor((to - at) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function subagentToolActivity(child: ActiveSubagent, now: number): ToolActivity {
  const activity = child.activity ?? {};
  const status = String(activity.status || child.status || '').toLowerCase();
  const final =
    child.final === true ||
    ['completed', 'succeeded', 'failed', 'cancelled', 'incomplete', 'timed_out'].includes(status);
  const outcome = minionOutcome(child.status, child.result);
  const hasError =
    Boolean(activity.error) ||
    outcome.label === 'Error' ||
    (status === 'failed' && outcome.label !== 'Incomplete');
  const hasWarning = hasError || outcome.label === 'Incomplete';
  const rawLabel =
    activity.tool ||
    activity.label ||
    activity.model ||
    activity.phase ||
    child.phase ||
    child.status ||
    'Subagent activity';
  const age = formatElapsed(activity.lastActualActivityAt || child.lastActualActivityAt, now);
  const elapsed = formatElapsed(activity.startedAt, now);
  const detail = [
    activity.kind ? `${activity.kind}` : null,
    activity.model ? `model ${activity.model}` : null,
    elapsed ? `elapsed ${elapsed}` : null,
    age ? `last actual event ${age} ago` : null,
    activity.error || null,
    outcome.reason,
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    runId: child.runId || child.id,
    status: hasWarning ? 'warn' : final ? 'ok' : 'running',
    title: final ? 'Minion activity' : 'Minion running',
    summary: detail || undefined,
    items: [
      {
        id: `${child.id}:${activity.sequence ?? 'activity'}`,
        label: activity.error ? 'Error' : (outcome.label ?? String(rawLabel)),
        status: hasWarning ? 'error' : final ? 'ok' : 'pending',
        ...(detail ? { detail } : {}),
      },
    ],
  };
}

function runtimeRunForSubagent(
  child: ActiveSubagent | undefined,
  targetId: string,
  now: number,
): RuntimeRunForSelection | null {
  if (
    !child ||
    child.final ||
    [
      'cancelled',
      'completed',
      'failed',
      'superseded',
      'succeeded',
      'incomplete',
      'timed_out',
    ].includes(String(child.status || child.activity?.status || '').toLowerCase())
  )
    return null;
  const runId = child.runId || child.id;
  const agentId = child.agentId || '';
  const traceChildSessionId =
    child.trace && 'childSessionId' in child.trace && typeof child.trace.childSessionId === 'string'
      ? child.trace.childSessionId
      : '';
  const sessionId = child.sessionId || traceChildSessionId || '';
  if (!runId || !agentId || !sessionId) return null;
  const phase = subagentToolActivity(child, now);
  const tools = runtimeToolActivity({ runId, sessionId, progress: child.progress });
  // /chat/active serializes a subagent's owning agent as agentId; this
  // provenance applies to its purpose, not arbitrary user turns in the session.
  return {
    targetId,
    runId,
    agentId,
    sessionId,
    steeringReady: false,
    latestUserMessage: child.purpose || child.label || '',
    userMessageMetadata: {
      kind: 'subagent-delegated-task',
      parentAgentId: agentId,
      subagentId: child.id,
    },
    progress: [],
    toolActivity: tools
      ? {
          ...phase,
          items: tools.items,
          ...(child.activity?.kind !== 'tool' ? { liveLabel: phase.items?.[0]?.label } : {}),
        }
      : phase,
    subagent: child,
  };
}

function backgroundMinion(child: ActiveSubagent): BackgroundMinion {
  const status = (child.status || child.activity?.status || '').toLowerCase();
  const outcome = minionOutcome(status, child.result);
  const terminal =
    child.final ||
    [
      'completed',
      'succeeded',
      'failed',
      'cancelled',
      'incomplete',
      'timed_out',
      'superseded',
    ].includes(status);
  const failed = outcome.label || (terminal && (status === 'failed' || child.result?.ok === false));
  const phase = child.activity?.phase || child.phase;
  const currentWork = terminal
    ? undefined
    : phase === 'verifying'
      ? 'Verifying results'
      : child.activity?.label?.trim() || (phase === 'streaming' ? 'Responding' : undefined);
  return {
    id: child.id,
    sessionId:
      child.sessionId ||
      (typeof child.trace?.childSessionId === 'string' ? child.trace.childSessionId : undefined),
    harness: child.harness,
    label: child.label?.trim() || 'Minion',
    status:
      status === 'timed_out'
        ? 'Timed out'
        : status === 'cancelled'
          ? 'Cancelled'
          : status === 'superseded'
            ? 'Superseded'
            : outcome.label === 'Incomplete'
              ? 'Incomplete'
              : failed
                ? 'Failed'
                : terminal
                  ? 'Finished'
                  : status === 'queued'
                    ? 'Queued'
                    : 'Running',
    tone: !terminal
      ? 'pending'
      : failed || ['cancelled', 'superseded'].includes(status)
        ? 'error'
        : 'ok',
    currentWork,
    result: terminal ? outcome.reason : undefined,
  };
}

export function projectBackgroundMinions(children: ActiveSubagent[] | undefined, agentId: string) {
  // The payload is already scoped to a continuation chain, not the global rail.
  const unique = new Map<string, ActiveSubagent>();
  for (const child of Array.isArray(children) ? children : []) {
    if (child?.id && (!child.agentId || child.agentId === agentId)) unique.set(child.id, child);
  }
  return [...unique.values()].map(backgroundMinion);
}

function backgroundWork(row: ActiveBackgroundFollowThrough) {
  const waiting = row.status === 'waiting';
  const runId = row.executionRunId || row.id;
  const sessionId = row.executionSessionId || row.sessionId;
  const progress = (row.progress ?? []).filter(
    (event) =>
      (event.runId === undefined || event.runId === runId) &&
      (event.sessionId === undefined || event.sessionId === sessionId),
  );
  const tools = runtimeToolActivity({ runId, sessionId, progress });
  const minions = projectBackgroundMinions(row.subagents, row.agentId);
  if (waiting) return { tools, minions };
  const activeMinions = minions.filter((child) => child.tone === 'pending');
  const tool = tools?.items?.filter((item) => item.status === 'pending').at(-1);
  const toolLabel = tool ? toolDisplayName(tool.label) : undefined;
  const activeMinion = activeMinions[0];
  const minionLabel =
    activeMinions.length > 1
      ? `${activeMinions.length} Minions running`
      : activeMinion
        ? `${activeMinion.label}: ${activeMinion.currentWork || activeMinion.status}`
        : undefined;
  const stage = progress.reduce<LiveStageProjection>(
    (state, event) => projectLiveStage(state, event),
    {},
  ).stage;
  return {
    tools,
    minions,
    workLabel:
      (toolLabel === 'Spawn Minion' ? (minionLabel ?? toolLabel) : (toolLabel ?? minionLabel)) ??
      (stage ? chatLiveStageLabel(stage) : 'Resuming background work…'),
  };
}

/** Pure active-run projection. Selection and clock are inputs, never global state. */
export function projectChatActivity(
  response: ActiveChatRunsResponse,
  {
    agentId,
    sessionId,
    isChildSession,
    hadRuns,
    now,
  }: { agentId: string; sessionId: string; isChildSession: boolean; hadRuns: boolean; now: number },
) {
  // The active endpoint can retain terminal summaries; only live statuses own
  // the composer lock (and a terminal summary must not hide a newer live run).
  const liveRuns = (response.runs ?? []).filter(
    (run) => run.status === 'running' || run.status === 'cancelling',
  );
  const selectedRuntimeRun = liveRuns.find(
    (run) => run.lane !== 'side_question' && run.agentId === agentId && run.sessionId === sessionId,
  );
  const matchingLiveSubagents = (response.subagents ?? []).filter((child) => {
    const traceChildSessionId =
      child.trace &&
      'childSessionId' in child.trace &&
      typeof child.trace.childSessionId === 'string'
        ? child.trace.childSessionId
        : '';
    const childAgentId = child.agentId || '';
    const parentRunId =
      child.parentRunId ||
      (child.trace && 'runId' in child.trace && typeof child.trace.runId === 'string'
        ? child.trace.runId
        : '');
    const terminalRun = response.runs?.some(
      (run) =>
        run.runId === (child.runId || child.id) &&
        run.agentId === childAgentId &&
        run.sessionId === (child.sessionId || traceChildSessionId) &&
        !liveRuns.includes(run),
    );
    return (
      !child.final &&
      !terminalRun &&
      (child.parentSessionId === sessionId ||
        (isChildSession && (child.sessionId === sessionId || traceChildSessionId === sessionId))) &&
      (!childAgentId || childAgentId === agentId) &&
      (!parentRunId || !selectedRuntimeRun || parentRunId === selectedRuntimeRun.runId)
    );
  });
  const childActivities = matchingLiveSubagents.map((child) => subagentToolActivity(child, now));
  const projectedRuntimeRun =
    runtimeRunForSelection(selectedRuntimeRun, 'local') ??
    (isChildSession
      ? (matchingLiveSubagents
          .map((child) => runtimeRunForSubagent(child, 'local', now))
          .find(Boolean) ?? null)
      : null);
  const activities = liveRuns.flatMap((run) => {
    if (run.a2aActivities?.length) return run.a2aActivities;
    if (run.source !== 'a2a' || !run.a2a) return [];
    const status: ActiveA2AActivity['status'] = run.phase === 'streaming' ? 'streaming' : 'running';
    return [
      {
        id: `a2a:${run.runId}`,
        status,
        parentAgentId: run.a2a.parentAgentId,
        recipient: { agentId: run.agentId, sessionId: run.sessionId, runId: run.runId },
        messageMode: run.a2a.messageMode,
        progress: run.progress ?? [],
      },
    ];
  });
  const backgroundActivities = (
    response.backgroundFollowThrough ?? []
  ).flatMap<BackgroundRuntimeActivity>((row) => {
    if (
      !row.id ||
      row.agentId !== agentId ||
      row.sessionId !== sessionId ||
      (row.kind !== 'mod' && row.kind !== 'github' && row.kind !== 'decision') ||
      (row.status !== 'waiting' && row.status !== 'running')
    )
      return [];
    const waiting = row.status === 'waiting';
    const subject =
      row.kind === 'decision'
        ? 'operator decision'
        : row.kind === 'github'
          ? 'GitHub'
          : 'mod result';
    const recovery = waiting && row.kind === 'github' ? row.recovery : null;
    const hasRecoveryIssue = Boolean(recovery?.diagnostic || recovery?.unresolvedSince);
    const { tools, minions, workLabel } = backgroundWork(row);
    return [
      {
        id: row.id,
        originRunId: row.originRunId,
        waiting,
        sourceLabel: waiting
          ? undefined
          : `${subject === 'mod result' ? 'Mod' : row.kind === 'decision' ? 'Decision' : subject} follow-up`,
        minions,
        stageId: row.stageId,
        cancelTarget: waiting && row.cancelRunId ? { runId: row.cancelRunId, agentId } : undefined,
        recovery: recovery
          ? {
              diagnostic: recovery.diagnostic,
              lastCheckedAt: recovery.lastCheckedAt,
              lastVerifiedAt: recovery.lastVerifiedAt,
              nextRetryAt: recovery.nextRetryAt,
              unresolvedSince: recovery.unresolvedSince,
              // Keep one-second polls from changing otherwise identical transcript rows.
              elapsedMinutes: Math.floor(recovery.elapsedMs / 60_000),
            }
          : undefined,
        activity: {
          ...tools,
          runId: row.id,
          liveLabel: hasRecoveryIssue
            ? 'Could not check GitHub workflow'
            : waiting
              ? `Waiting for ${subject}`
              : workLabel,
        },
      },
    ];
  });
  const hasLiveSubagents = Boolean(matchingLiveSubagents.length);
  const hasPendingForgeDeliveries = (response.pendingForgeDeliveries ?? 0) > 0;
  // Running continuations can write ordinary assistant turns to this session.
  // Refresh those while work is happening, but not on every idle wait poll.
  const hasRunningBackground = backgroundActivities.some((row) => !row.waiting);
  const hasActivity =
    Boolean(liveRuns.length) ||
    hasLiveSubagents ||
    hasPendingForgeDeliveries ||
    hasRunningBackground;
  // Retained terminal summaries need reconciliation, but are not live activity.
  // The polling owner acknowledges an unchanged settled summary after success.
  const shouldRefresh = isChildSession || hasActivity || hadRuns || Boolean(response.runs?.length);
  return {
    runtimeRun: projectedRuntimeRun,
    childActivities,
    backgroundActivities,
    a2aActivities: activities.slice(-12),
    shouldRefresh,
    hadRuns: hasActivity,
  };
}
