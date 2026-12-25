import { ChatView } from '../chat/ChatView';
import { beginComposerSend, composerSubmission } from '../chat/composerSend';
import { useConfirm } from '../../app/ConfirmDialog';
import type { TranscriptRow } from '../chat/TranscriptSurface';
import { isAgentEnabled } from '../../app/agentCatalog';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { api, createRunId, jsonMutation } from '../../app/api';
import type { Agent } from '../../app/types';
import type {
  ChatAttachment,
  ChatReplyReference,
  ActiveSubagent,
  GeneratedArtifact,
  SessionAttachment,
  RunProgress,
  SessionTurn,
  ToolActivity,
} from '../../app/api';
import { isPersistentRun } from '../chat/persistentRun';
import { formatTime } from '../chat/ChatMessage';
import { chatTerminalMetadata } from '../chat/chatTerminal';
import { projectBackgroundMinions } from '../chat/chatActivityProjection';
import { watchGroupChannel } from './groupChannelEvents';
import { groupDrafts } from './groupDrafts';
import { usePolling } from '../../app/usePolling';
import { clientBudgets } from '../../app/clientBudgets';
import {
  conversationAuthBlocked,
  conversationCacheGeneration,
  conversationCacheInvalidated,
  conversationOwnerGeneration,
} from '../chat/chatConversationCache';
import {
  conversationAccessLost,
  conversationHistoryPrefix,
  createConversationReadLane,
  createConversationRefresh,
  createWarmConversations,
  revalidateConversation,
} from '../chat/conversationLifecycle';
import { admitAttachments, useAttachmentAdmission } from '../chat/useAttachmentAdmission';

type GroupTurn = {
  sequence?: string;
  id: string;
  content: string;
  createdAt?: string;
  authorName: string;
  authorId?: string;
  role?: string;
  metadata?: Record<string, unknown>;
  runId?: string;
  type?: string;
  replyEligible: boolean;
};
type GroupRun = {
  runId: string;
  agentId: string;
  status?: string;
  sessionId?: string;
  answerText: string;
  activity?: ToolActivity;
  metadata: Record<string, unknown>;
};
type GroupChannel = {
  generation?: string;
  id: string;
  name: string;
  description?: string;
  participantAgentIds: string[];
  turns: GroupTurn[];
  runs: GroupRun[];
  olderCursor?: string | null;
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);

function activityMetadata(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value))
    return value && typeof value === 'object' ? { toolActivity: value } : {};
  const toolRows: ToolActivity[] = value.filter(
    (row): row is ToolActivity =>
      typeof record(row).runId === 'string' && Array.isArray(record(row).items),
  );
  const last = toolRows.at(-1);
  const merged = last && {
    ...last,
    items: toolRows.flatMap((row) => row.items ?? []),
    totalCalls: toolRows.reduce((count, row) => count + (row.items?.length ?? 0), 0),
  };
  // Private activity rows carry display metadata; their raw content stays private.
  return value.reduce<Record<string, unknown>>(
    (result, row) => {
      const metadata = record(record(row).metadata);
      for (const key of [
        'toolActivity',
        'progress',
        'workflowFollowThrough',
        'chatResultVersion',
        'terminalStatus',
        'modelFailure',
        'modelRecovery',
        'decision',
      ])
        if (metadata[key] !== undefined) result[key] = metadata[key];
      return result;
    },
    merged ? { toolActivity: merged } : {},
  );
}

// Room detail returns a run from admission onward, even while it is queued.
// Lifecycle events (progress arrays) aren't displayable RunProgress cards.
function runRow(
  run: GroupRun,
  active: boolean,
  name: string,
  avatar: string,
): TranscriptRow | false {
  const { metadata, sessionId, agentId, runId } = run;
  const progress = metadata.progress as RunProgress | undefined;
  const terminal = chatTerminalMetadata({
    chatResultVersion: 2,
    terminalStatus: run.status === 'failed' ? 'failed' : undefined,
    ...metadata,
  });
  const decision = text(metadata.decision).trim();
  const followThroughMinions = projectBackgroundMinions(
    record(metadata.workflowFollowThrough).subagents as ActiveSubagent[] | undefined,
    agentId,
  );
  const persistentActivity =
    active && sessionId && isPersistentRun(metadata.persistent)
      ? {
          runId,
          sessionId,
          agentId,
          persistent: metadata.persistent,
          cancelling: run.status === 'cancelling',
        }
      : undefined;
  if (
    !run.answerText.trim() &&
    !run.activity?.items?.length &&
    !progress?.items?.length &&
    !followThroughMinions.length &&
    !persistentActivity &&
    !decision &&
    (!terminal || terminal.terminalStatus === 'completed')
  )
    return false;
  return {
    key: `run:${runId}`,
    message: {
      side: 'agent',
      name,
      avatar,
      time: 'Now',
      text: run.answerText,
      activity: run.activity,
      activityLive: active,
      persistentActivity,
      progress,
      terminal,
      followThroughMinions,
      actions: decision ? <span>Decision: {decision}</span> : undefined,
    },
  };
}

function GroupWorkStatus({ runs, agents }: { runs: GroupRun[]; agents: Map<string, Agent> }) {
  if (!runs.length) return null;
  const working = new Set<string>();
  let queued = 0;
  for (const run of runs) {
    if (run.status === 'queued') queued++;
    else working.add(run.agentId);
  }
  const names = [...working].map((id) => agents.get(id)?.name || id).join(', ');
  return (
    <div className="group-work-status" role="status" aria-atomic="true">
      {names && (
        <span className="group-workers" title={names}>
          Working: {names}
        </span>
      )}
      {queued > 0 && <span className="group-queued">{queued} queued</span>}
    </div>
  );
}

function normalizeTurn(value: unknown, index: number, page = ''): GroupTurn {
  const item = record(value);
  const metadata = record(item.metadata);
  const provenance = record(metadata.provenance);
  const authorId =
    text(provenance.agentId) ||
    text(metadata.fromAgentId) ||
    text(item.agentId) ||
    text(item.authorId);
  return {
    id: text(item.id) || JSON.stringify(['legacy', page, index]),
    sequence: text(item.sequence),
    content: text(item.content) || text(item.message) || text(item.text),
    createdAt: text(item.ts) || text(item.createdAt) || text(item.timestamp),
    authorId,
    role: text(item.role) || text(metadata.role),
    authorName:
      text(provenance.agentName) ||
      text(metadata.fromAgentName) ||
      text(item.authorName) ||
      text(item.agentName) ||
      (text(item.role, 'Operator').toLowerCase() === 'user' ? 'You' : authorId || 'Agent'),
    metadata: { ...activityMetadata(metadata.activity ?? item.activity), ...metadata },
    runId: text(item.runId) || text(record(metadata.toolActivity).runId),
    replyEligible: Boolean(text(item.id)),
    type: text(item.type),
  };
}

function normalizeChannel(value: unknown): GroupChannel {
  const item = record(value);
  const turns = array(item.turns ?? item.messages ?? item.transcript).map((turn, index) =>
    normalizeTurn(turn, index),
  );
  const runs = array(item.runs)
    .map((run) => {
      const current = record(run);
      return {
        runId: text(current.runId) || text(current.id),
        agentId: text(current.agentId),
        status:
          current.cancelled === true ? 'cancelled' : text(current.status) || text(current.phase),
        sessionId: text(current.sessionId),
        answerText: text(current.answerText),
        activity: activityMetadata(current.activity).toolActivity as ToolActivity | undefined,
        metadata: {
          ...activityMetadata(current.activity),
          ...record(current.metadata),
          ...current,
        },
      };
    })
    .filter((run) => run.runId && run.agentId);
  return {
    id: text(item.id) || text(item.channelId),
    generation:
      typeof item.generation === 'string' && item.generation.length ? item.generation : undefined,
    name: text(item.name) || text(item.title) || 'Untitled group chat',
    description: text(item.description) || text(item.topic),
    participantAgentIds: array(item.participantAgentIds).filter(
      (id): id is string => typeof id === 'string',
    ),
    turns: [...new Map(turns.map((turn) => [turn.id, turn])).values()],
    runs,
    olderCursor: typeof item.olderCursor === 'string' ? item.olderCursor : null,
  };
}

function timeLabel(value?: string) {
  if (!value) return 'Time unavailable';
  return Number.isNaN(new Date(value).getTime()) ? 'Time unavailable' : formatTime(value);
}

function avatarImage(value?: string) {
  const avatar = value?.trim() || '';
  return /^(?:data:image\/[\w+.-]+;base64,|https?:\/\/|blob:|\/)/.test(avatar) ? avatar : null;
}

import { getMentionMatch, groupMentionIds } from './groupMentions';
export { getMentionMatch } from './groupMentions';

export function insertMention(
  value: string,
  mentionStart: number,
  queryLength: number,
  agentName: string,
) {
  if (mentionStart < 0) return value;
  return `${value.slice(0, mentionStart)}@${agentName}${value.slice(mentionStart + queryLength + 1)}`;
}

type OperatorProfile = { id?: string; name: string; avatar: string };

function RoomReset({
  name,
  pending,
  disabled,
  onReset,
}: {
  name: string;
  pending: boolean;
  disabled: boolean;
  onReset: () => void;
}) {
  const confirm = useConfirm();
  return (
    <button
      type="button"
      className="new-session"
      disabled={pending || disabled}
      onClick={async () => {
        if (
          await confirm({
            title: `Reset session for ${name}?`,
            message:
              'Archive this conversation and start fresh for everyone in the room. Active replies will stop. Members and settings stay the same.',
            confirmLabel: 'Reset Session',
          })
        )
          onReset();
      }}
    >
      {pending ? 'Resetting…' : 'Reset Session'}
    </button>
  );
}

type RoomDetail = { channel?: unknown; turns?: unknown; runs?: unknown; olderCursor?: unknown };

// Only server-confirmed newest pages can warm a return visit. Runs and paged
// history stay with the active visit, and unknown operators have no warm cache.
const roomSnapshots = createWarmConversations<GroupChannel>((room) => {
  const encoder = new TextEncoder();
  if (
    room.turns.length > clientBudgets.conversationCacheTurnsPerEntry ||
    room.turns.some(
      (turn) =>
        encoder.encode(turn.content).byteLength > clientBudgets.conversationCacheTextBytesPerTurn,
    )
  )
    return Infinity;
  return encoder.encode(JSON.stringify(room)).byteLength;
});
let roomCacheGeneration = conversationCacheGeneration;
let draftOwnerGeneration = conversationOwnerGeneration;
function syncRoomCache() {
  if (roomCacheGeneration !== conversationCacheGeneration) {
    roomSnapshots.clear();
    roomCacheGeneration = conversationCacheGeneration;
  }
  if (draftOwnerGeneration !== conversationOwnerGeneration) {
    groupDrafts.clear();
    draftOwnerGeneration = conversationOwnerGeneration;
  }
}

function roomSession(generation?: string, mustChange = false) {
  return {
    generation,
    mustChange,
    history: [] as GroupTurn[],
    usedCursors: new Set<string>(),
    hasPaged: false,
    paging: false,
    pending: undefined as { turn: GroupTurn; draftRevision: number } | undefined,
    receipts: new Map<string, GroupTurn>(),
  };
}

function roomScope(channelId: string, operatorId: string, revision: number) {
  const key = JSON.stringify([operatorId, channelId]);
  const warm = operatorId ? (roomSnapshots.restore(key) ?? null) : null;
  return {
    key,
    channelId,
    operatorId,
    revision,
    reads: createConversationReadLane(),
    streamConnected: false,
    lastHydration: -Infinity,
    session: roomSession(warm?.generation),
    access: {},
    warm,
    detail: null as GroupChannel | null,
    newest: null as GroupChannel | null,
    cacheGeneration: conversationCacheGeneration,
  };
}

export function GroupChannelsPage({
  channelId,
  agents,
  operator,
  onChatSettings,
  chatSettingsOpen,
  projectId,
  onProjectChange,
  selectionBlocked,
  onParticipantSettings,
  onParticipantsChange,
  onRoomName,
  onRead,
  roomLabel,
  participantControlsHost,
  sessionControlsHost,
}: {
  channelId: string;
  agents: Agent[];
  operator?: OperatorProfile;
  projectId?: string | null;
  onProjectChange?: (id: string | null) => Promise<void>;
  onChatSettings?: () => void;
  chatSettingsOpen?: boolean;
  selectionBlocked?: boolean;
  onParticipantSettings?: (id: string) => void;
  onRead?: (id: string, generation: string, sequence: string) => void;
  onRoomName?: (id: string, name: string) => void;
  roomLabel?: string;
  onParticipantsChange?: (ids: string[]) => void;
  participantControlsHost?: HTMLElement | null;
  sessionControlsHost?: HTMLElement | null;
}) {
  const [identityAvatars, setIdentityAvatars] = useState<Record<string, string>>({});
  const [persistedIdentity, setOperatorIdentity] = useState<OperatorProfile>();
  const operatorIdentity =
    operator?.id && persistedIdentity?.id !== operator.id ? operator : persistedIdentity;
  const [revision, setRevision] = useState(0);
  const operatorId = operator?.id || operatorIdentity?.id || '';
  syncRoomCache();
  const scope = useRef(roomScope(channelId, operatorId, revision));
  if (
    scope.current.channelId !== channelId ||
    scope.current.operatorId !== operatorId ||
    scope.current.revision !== revision
  )
    scope.current = roomScope(channelId, operatorId, revision);
  const visit = scope.current;
  const draftKey = visit.key;
  const [view, setView] = useState<{ owner: typeof visit; detail: GroupChannel | null }>();
  const channel = view?.owner === visit ? view.detail : visit.warm;
  const [message, setMessage] = useState(() => groupDrafts.get(draftKey)?.message ?? '');
  const draftRevision = useRef(0);
  const [reply, setReply] = useState<ChatReplyReference | undefined>(
    () => groupDrafts.get(draftKey)?.reply,
  );
  const draftOwner = useRef<typeof visit>(undefined);
  const [olderError, setOlderError] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [memberError, setMemberError] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [adding, setAdding] = useState(false);
  const [addId, setAddId] = useState('');
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionStart, setMentionStart] = useState(-1);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [attached, setAttached] = useState<ChatAttachment[]>(
    () => groupDrafts.get(draftKey)?.attached ?? [],
  );
  const attachedRef = useRef(attached);
  if (draftOwner.current === visit && channel) {
    groupDrafts.set(draftKey, { message, attached, reply, generation: channel.generation });
  }
  const admit = useAttachmentAdmission();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [attachmentError, setAttachmentError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [syncError, setSyncError] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [resetting, setResetting] = useState(false);
  const resetPending = useRef(false);
  const publish = useCallback((owner: typeof visit, detail: GroupChannel | null) => {
    owner.detail = detail;
    for (const turn of detail?.turns ?? []) owner.session.receipts.delete(turn.id);
    setView({ owner, detail });
  }, []);
  const clearHistoryState = useCallback(() => {
    setLoadingOlder(false);
    setOlderError('');
    setCancelError('');
    setSending(false);
    setError('');
  }, []);
  const discardSession = useCallback(
    (owner: typeof visit, mustChange = false) => {
      owner.reads.invalidate();
      roomSnapshots.forget(owner.key);
      owner.newest = null;
      owner.lastHydration = -Infinity;
      const saved = groupDrafts.get(owner.key);
      if (saved) groupDrafts.set(owner.key, { ...saved, reply: undefined });
      owner.session = roomSession(owner.session.generation, mustChange);
      clearHistoryState();
      setReply(undefined);
      setRefreshError('');
      publish(owner, null);
    },
    [clearHistoryState, publish],
  );
  const loseAccess = useCallback(
    (owner: typeof visit, reason: unknown) => {
      owner.access = {};
      setAdding(false);
      discardSession(owner);
      setSyncError(`Could not refresh group chat: ${(reason as Error).message}`);
    },
    [discardSession],
  );
  const applyDetail = useCallback(
    (owner: typeof visit, response: RoomDetail, reset = false) => {
      const channelValue = record(response.channel ?? response);
      const next = normalizeChannel({
        ...channelValue,
        turns: channelValue.turns ?? response.turns,
        runs: channelValue.runs ?? response.runs,
        olderCursor: channelValue.olderCursor ?? response.olderCursor,
      });
      if (next.id !== owner.channelId) throw new Error('Group response scope mismatch');
      const previous = owner.session.generation;
      if (previous !== undefined && next.generation === undefined)
        throw new Error('Missing room generation');
      if (
        (reset || owner.session.mustChange) &&
        (next.generation === undefined || next.generation === previous)
      )
        throw new Error('Missing fresh room');

      if (next.generation !== previous) {
        owner.reads.invalidate();
        roomSnapshots.forget(owner.key);
        owner.session = roomSession(next.generation);
        clearHistoryState();
      }
      if (
        (owner.detail && previous !== next.generation) ||
        (!owner.detail && groupDrafts.get(owner.key)?.generation !== next.generation)
      )
        setReply(undefined);
      setRefreshError('');
      setSyncError('');
      owner.newest = next;
      owner.lastHydration = Date.now();
      const { history, hasPaged } = owner.session;
      publish(owner, {
        ...next,
        turns: [...conversationHistoryPrefix(history, next.turns), ...next.turns],
        olderCursor: hasPaged ? owner.detail?.olderCursor : next.olderCursor,
      });
    },
    [clearHistoryState, publish],
  );
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const owner = visit;
      if (
        !channelId ||
        scope.current !== owner ||
        !mounted.current ||
        signal?.aborted ||
        conversationAuthBlocked
      )
        return;
      const latest = owner.reads.begin();
      const current = () =>
        mounted.current && scope.current === owner && latest() && !signal?.aborted;
      try {
        await revalidateConversation(
          () => api<RoomDetail>(`/api/group-channels/${encodeURIComponent(channelId)}`, { signal }),
          current,
          (response) => applyDetail(owner, response),
        );
      } catch (reason) {
        if (!current()) return;
        if (conversationAccessLost(reason)) loseAccess(owner, reason);
        throw reason;
      }
    },
    [visit, channelId, applyDetail, loseAccess],
  );
  useEffect(() => {
    const invalidate = () => {
      syncRoomCache();
      scope.current.reads.invalidate();
      scope.current.detail = null;
      scope.current.session = roomSession();
      scope.current.access = {};
      setView({ owner: scope.current, detail: null });
      setRevision((current) => current + 1);
    };
    window.addEventListener(conversationCacheInvalidated, invalidate);
    return () => window.removeEventListener(conversationCacheInvalidated, invalidate);
  }, []);
  useLayoutEffect(() => {
    return () => {
      if (
        visit.cacheGeneration === conversationCacheGeneration &&
        visit.operatorId &&
        visit.newest?.generation !== undefined
      )
        roomSnapshots.remember(visit.key, { ...visit.newest, runs: [] });
    };
  }, [visit]);
  useLayoutEffect(() => {
    resetPending.current = false;
    setResetting(false);
    const saved = groupDrafts.get(draftKey) ?? { message: '', attached: [] };
    const savedReply =
      !visit.warm || visit.warm.generation === saved.generation ? saved.reply : undefined;
    draftOwner.current = visit;
    setMessage(saved.message);
    attachedRef.current = saved.attached;
    setAttached(saved.attached);
    setReply(savedReply);
    clearHistoryState();
    setMemberError('');
    setAdding(false);
    setAddId('');
    setMentionQuery(null);
    setMentionStart(-1);
    setAttachmentError('');
    setRefreshError('');
    setSyncError('');
  }, [visit, draftKey, clearHistoryState]);
  useEffect(() => {
    if (conversationAuthBlocked) return;
    let cancelled = false;
    api<{ operator?: unknown; agents?: Array<{ id?: string; avatar?: string }> }>(
      '/api/settings/identities',
    )
      .then((response) => {
        if (cancelled) return;
        const persistedOperator = record(response.operator);
        if (persistedOperator.id || persistedOperator.name || persistedOperator.avatar) {
          setOperatorIdentity({
            id: text(persistedOperator.id) || undefined,
            name: text(persistedOperator.name, operator?.name || 'You'),
            avatar: text(persistedOperator.avatar, operator?.avatar || ''),
          });
        }
        setIdentityAvatars(
          Object.fromEntries(
            array(response.agents)
              .map((item) => [text(record(item).id), text(record(item).avatar)])
              .filter(([id, avatar]) => id && avatar),
          ),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [operator, revision]);
  usePolling(
    async (isCancelled, signal) => {
      const owner = visit;
      if (owner.detail && owner.streamConnected && Date.now() - owner.lastHydration < 30_000)
        return;
      try {
        await load(signal);
      } catch (reason) {
        if (!isCancelled() && scope.current === owner)
          setSyncError(`Could not refresh group chat: ${(reason as Error).message}`);
      }
    },
    2_000,
    Boolean(channelId) && !conversationAuthBlocked,
    JSON.stringify([visit.key, revision]),
  );
  useEffect(() => {
    const owner = visit;
    const controller = new AbortController();
    let retry: number | undefined;
    const current = () => scope.current === owner && !controller.signal.aborted;
    const hydrate = createConversationRefresh(async () => {
      try {
        await load(controller.signal);
      } catch (reason) {
        if (current()) setSyncError(`Could not refresh group chat: ${(reason as Error).message}`);
      }
    }, current);
    const connect = async () => {
      try {
        await watchGroupChannel(
          channelId,
          controller.signal,
          () => {
            if (!current()) return;
            owner.newest = null;
            roomSnapshots.forget(owner.key);
            void hydrate();
          },
          () => {
            if (current()) owner.streamConnected = true;
          },
        );
      } catch {
        /* Polling remains active when auth, limits or transport reject SSE. */
      }
      if (controller.signal.aborted || scope.current !== owner) return;
      owner.streamConnected = false;
      retry = window.setTimeout(() => void connect(), 5_000);
    };
    if (channelId && !conversationAuthBlocked) void connect();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [channelId, load, visit]);

  const agentById = useMemo(
    () => new Map(agents.map((agent) => [agent.resourceId ?? agent.id, agent])),
    [agents],
  );
  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null || !channel) return [];
    const query = mentionQuery.toLowerCase();
    return channel.participantAgentIds
      .map((id) => agentById.get(id))
      .filter((agent): agent is Agent =>
        Boolean(agent && isAgentEnabled(agent) && agent.name.toLowerCase().includes(query)),
      )
      .slice(0, 6);
  }, [agentById, channel, mentionQuery]);
  function updateMessage(value: string) {
    draftRevision.current++;
    setMessage(value);
    const match = getMentionMatch(value);
    if (!match) {
      setMentionQuery(null);
      setMentionStart(-1);
      return;
    }
    setMentionQuery(match[2]);
    setMentionStart(value.length - match[2].length - 1);
    setMentionIndex(0);
  }
  const composerDraft =
    visit.session.pending?.draftRevision === draftRevision.current ? '' : message;

  function chooseMention(agent: Agent) {
    if (mentionStart < 0) return;
    updateMessage(insertMention(message, mentionStart, mentionQuery?.length || 0, agent.name));
    setMentionQuery(null);
    setMentionStart(-1);
  }
  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionCandidates.length && (event.key === 'Tab' || event.key === 'Enter')) {
      event.preventDefault();
      chooseMention(mentionCandidates[mentionIndex]);
      return;
    }
    if (mentionCandidates.length && event.key === 'ArrowDown') {
      event.preventDefault();
      setMentionIndex((index) => (index + 1) % mentionCandidates.length);
    }
    if (mentionCandidates.length && event.key === 'ArrowUp') {
      event.preventDefault();
      setMentionIndex((index) => (index + mentionCandidates.length - 1) % mentionCandidates.length);
    }
    if (event.key === 'Escape') setMentionQuery(null);
  }
  async function refreshSentMessage() {
    const owner = visit.session;
    try {
      await load();
    } catch (reason) {
      if (isCurrentSession(owner))
        setRefreshError(
          `Message sent, but could not refresh group chat: ${(reason as Error).message}`,
        );
    }
  }
  const reviewChangedRoom = 'The room changed. Review your draft before sending.';
  async function refreshChangedRoom(reviewDraft = true) {
    discardSession(visit, true);
    try {
      await load();
    } catch {
      if (mounted.current && scope.current === visit)
        setSyncError('Could not refresh the room. Reload before sending.');
    }
    if (reviewDraft && mounted.current && scope.current === visit) setError(reviewChangedRoom);
  }
  function isCurrentSession(owner: typeof visit.session) {
    return mounted.current && scope.current === visit && visit.session === owner;
  }
  async function resetRoom(expectedGeneration: string) {
    if (
      !mounted.current ||
      scope.current !== visit ||
      !visit.detail ||
      visit.session.generation !== expectedGeneration ||
      resetPending.current
    )
      return;
    const owner = visit,
      original = visit.session;
    resetPending.current = true;
    setResetting(true);
    setError('');
    try {
      const detail = await api<RoomDetail>(
        `/api/group-channels/${encodeURIComponent(channelId)}/reset`,
        jsonMutation('POST', { expectedGeneration }),
      );
      if (!isCurrentSession(original)) return;
      applyDetail(owner, detail, true);
    } catch (reason) {
      if (!isCurrentSession(original)) return;
      if (conversationAccessLost(reason)) loseAccess(owner, reason);
      else if (record(reason).status === 409 && record(reason).code === 'group_session_changed')
        await refreshChangedRoom();
      else {
        setError('Could not confirm the reset. Check the room before trying again.');
        await load().catch(() => {});
      }
    } finally {
      if (mounted.current && scope.current === owner) {
        resetPending.current = false;
        setResetting(false);
      }
    }
  }
  async function send() {
    // Keep the original composer value intact: the backend owns mention parsing
    // and delivery routing. Only use trim() to decide whether the composer is empty.
    const content = message;
    if (
      (!content.trim() && !attached.length) ||
      sending ||
      visit.session.pending ||
      !channel ||
      scope.current !== visit ||
      conversationAuthBlocked ||
      resetPending.current ||
      selectionBlocked
    )
      return;
    const owner = visit.session;
    const access = visit.access;
    const currentAccess = () =>
      mounted.current && scope.current === visit && visit.access === access;
    const renderSend = () => setView({ owner: visit, detail: visit.detail ?? channel });
    const submission = composerSubmission(content, message, attached, reply);
    const { attachments: submittedAttachments, reply: submittedReply } = submission;
    const pendingTurn = {
      ...normalizeTurn({ ...submission.pendingTurn, id: `pending:${createRunId(channelId)}` }, 0),
      replyEligible: false,
    };
    const submittedRevision = draftRevision.current;
    let receipt: GroupTurn | undefined;
    let attachmentsAccepted = false;
    const submissionSend = beginComposerSend(
      () => isCurrentSession(owner),
      () => {
        owner.pending = { turn: pendingTurn, draftRevision: submittedRevision };
        setMentionQuery(null);
        setMentionStart(-1);
        renderSend();
      },
      () => {
        owner.pending = undefined;
        // Detail reads started before the acknowledgement cannot reconcile this send.
        visit.reads.invalidate();
        const acceptedTurn = receipt;
        if (acceptedTurn && !visit.detail?.turns.some((turn) => turn.id === acceptedTurn.id))
          owner.receipts.set(acceptedTurn.id, acceptedTurn);
        if (!acceptedTurn || !visit.newest?.turns.some((turn) => turn.id === acceptedTurn.id)) {
          visit.newest = null;
          roomSnapshots.forget(visit.key);
        }
        renderSend();
        if (draftRevision.current === submittedRevision)
          setMessage((current) => (current === submission.draft ? '' : current));
        setReply((current) => (current === submittedReply ? undefined : current));
        if (attachmentsAccepted) {
          const remaining = attachedRef.current.filter(
            (attachment) => !submittedAttachments.includes(attachment),
          );
          attachedRef.current = remaining;
          setAttached(remaining);
        }
      },
      () => {
        owner.pending = undefined;
        renderSend();
      },
    );
    const recipients = groupMentionIds(
      content,
      channel?.participantAgentIds.flatMap((id) => {
        const agent = agentById.get(id);
        return agent && isAgentEnabled(agent) ? [{ id, name: agent.name }] : [];
      }) ?? [],
    );
    setSending(true);
    setError('');
    try {
      const response = await api<{
        ok?: boolean;
        channelId?: string;
        operatorTurn?: unknown;
        runs?: GroupRun[];
      }>(
        `/api/group-channels/${encodeURIComponent(channelId)}/messages`,
        jsonMutation('POST', {
          message: content,
          ...(owner.generation !== undefined ? { expectedGeneration: owner.generation } : {}),
          ...(submittedReply ? { replyToEntryId: submittedReply.entryId } : {}),
          ...(recipients.length ? { agentIds: recipients } : {}),
          ...(submittedAttachments.length ? { attachments: submittedAttachments } : {}),
        }),
      );
      if (!isCurrentSession(owner)) return;
      if (!response.ok || (response.channelId && response.channelId !== channelId))
        throw new Error(text(record(response).error, 'Message was not accepted'));
      if (text(record(response.operatorTurn).id)) receipt = normalizeTurn(response.operatorTurn, 0);
      // Do not discard files merely because a legacy backend accepted the text.
      const persistedAttachments = array(
        record(record(response.operatorTurn).metadata).attachments,
      );
      attachmentsAccepted =
        !submittedAttachments.length ||
        (persistedAttachments.length === submittedAttachments.length &&
          persistedAttachments.every(
            (item, index) =>
              text(record(item).name) === submittedAttachments[index].name &&
              Boolean(text(record(item).artifactPath)),
          ));
      submissionSend.accept();
      setSending(false);
      await refreshSentMessage();
      if (!isCurrentSession(owner)) return;
      if (!attachmentsAccepted)
        setError(
          'The message was sent, but the server did not confirm attachment persistence. Files remain attached; do not resend the message automatically.',
        );
    } catch (reason) {
      if (!currentAccess()) return;
      if (conversationAccessLost(reason)) {
        loseAccess(visit, reason);
        return;
      }
      if (record(reason).status === 409 && record(reason).code === 'group_session_changed') {
        if (isCurrentSession(owner)) await refreshChangedRoom();
        else setError(reviewChangedRoom);
        return;
      }
      if (isCurrentSession(owner)) setError(`Could not send message: ${(reason as Error).message}`);
    } finally {
      submissionSend.finish();
      if (!submissionSend.accepted && isCurrentSession(owner)) setSending(false);
    }
  }
  function attachImage(files: File[]) {
    const owner = visit.session;
    return admit(
      files,
      () => isCurrentSession(owner),
      (candidates) => {
        const { files: next, rejected } = admitAttachments(attachedRef.current, candidates);
        attachedRef.current = next;
        setAttached(next);
        return rejected;
      },
      setAttachmentError,
    );
  }

  async function fetchOlder() {
    const owner = visit.session;
    const boundary = visit.detail;
    const cursor = boundary?.olderCursor;
    if (!isCurrentSession(owner) || !cursor || owner.paging) return;
    owner.paging = true;
    setLoadingOlder(true);
    setOlderError('');
    try {
      const response = await api<RoomDetail>(
        `/api/group-channels/${encodeURIComponent(channelId)}?before=${encodeURIComponent(cursor)}`,
      );
      if (!isCurrentSession(owner)) return;
      const value = record(response.channel ?? response);
      if ((text(value.id) || text(value.channelId)) !== channelId)
        throw new Error('Group response scope mismatch');
      if (value.generation !== owner.generation) {
        if (typeof value.generation !== 'string' || !value.generation)
          throw new Error('Missing room generation');
        await refreshChangedRoom(false);
        return;
      }
      const turns = array(response.turns ?? value.turns).map((turn, index) =>
        normalizeTurn(turn, index, cursor),
      );
      const current = visit.detail!;
      owner.history = [...conversationHistoryPrefix(turns, boundary.turns), ...boundary.turns];
      owner.hasPaged = true;
      owner.usedCursors.add(cursor);
      const nextCursor = response.olderCursor ?? value.olderCursor;
      publish(visit, {
        ...current,
        turns: [...conversationHistoryPrefix(owner.history, current.turns), ...current.turns],
        olderCursor:
          typeof nextCursor === 'string' && !owner.usedCursors.has(nextCursor) ? nextCursor : null,
      });
    } catch (reason) {
      if (!isCurrentSession(owner)) return;
      if (conversationAccessLost(reason)) loseAccess(visit, reason);
      else setOlderError(`Could not load older messages: ${(reason as Error).message}`);
    } finally {
      if (isCurrentSession(owner)) {
        owner.paging = false;
        setLoadingOlder(false);
      }
    }
  }
  async function cancel(run: GroupRun) {
    const owner = visit.session;
    if (!visit.detail || !isCurrentSession(owner)) return;
    setCancelError('');
    try {
      await api(
        `/api/group-channels/${encodeURIComponent(channelId)}/runs/${encodeURIComponent(run.runId)}/cancel`,
        jsonMutation('POST', {}),
      );
      if (isCurrentSession(owner)) await load();
    } catch (reason) {
      if (!isCurrentSession(owner)) return;
      if (conversationAccessLost(reason)) loseAccess(visit, reason);
      else setCancelError(`Could not cancel run: ${(reason as Error).message}`);
    }
  }
  async function addParticipant() {
    if (!addId || adding || !visit.detail || scope.current !== visit) return;
    const owner = visit;
    const access = owner.access;
    const current = () => mounted.current && scope.current === owner && owner.access === access;
    setAdding(true);
    setMemberError('');
    try {
      const response = await api<{ ok: boolean; channel: unknown }>(
        `/api/group-channels/${encodeURIComponent(channelId)}/participants`,
        jsonMutation('POST', { participantAgentIds: [addId] }),
      );
      if (!current()) return;
      const updated = normalizeChannel(response.channel);
      if (!response.ok || updated.id !== channelId)
        throw new Error('Participant update was not accepted');
      if (!owner.detail) return;
      owner.reads.invalidate();
      if (owner.newest)
        owner.newest = { ...owner.newest, participantAgentIds: updated.participantAgentIds };
      publish(owner, { ...owner.detail, participantAgentIds: updated.participantAgentIds });
      setAddId('');

      // The mutation already returned authoritative membership. A detail refresh
      // failure is a sync error, not a failed add.
      try {
        await load();
      } catch (reason) {
        if (current()) setSyncError(`Could not refresh group chat: ${(reason as Error).message}`);
      }
    } catch (reason) {
      if (!current()) return;
      if (conversationAccessLost(reason)) loseAccess(owner, reason);
      else setMemberError(`Could not add participant: ${(reason as Error).message}`);
    } finally {
      if (current()) setAdding(false);
    }
  }
  const latest = visit.newest;
  useEffect(() => {
    if (!latest?.generation || !onRead) return;
    const sequence = latest.turns
      .slice()
      .reverse()
      .find(
        (turn) =>
          turn.sequence &&
          turn.type === 'message' &&
          (turn.role === 'user' || turn.role === 'agent'),
      )?.sequence;
    onRead(channelId, latest.generation, sequence || '0');
  }, [channelId, latest, onRead]);
  const verifiedName = visit.detail?.name;
  useEffect(() => {
    if (verifiedName) onRoomName?.(channelId, verifiedName);
  }, [channelId, verifiedName, onRoomName]);
  const verifiedParticipants = visit.detail?.participantAgentIds;
  useEffect(() => {
    onParticipantsChange?.(verifiedParticipants ?? []);
  }, [visit, verifiedParticipants, onParticipantsChange]);
  const turnsById = useMemo(
    () => new Map(channel?.turns.map((turn) => [turn.id, turn])),
    [channel?.turns],
  );
  const runsById = useMemo(
    () => new Map(channel?.runs.map((run) => [run.runId, run])),
    [channel?.runs],
  );
  const turnRunIndex = useMemo(() => {
    const messages = new Set<string>();
    const activities = new Map<string, GroupTurn>();
    for (const turn of channel?.turns ?? []) {
      if (!turn.runId) continue;
      if (turn.type === 'activity') activities.set(turn.runId, turn);
      else messages.add(turn.runId);
    }
    return { messages, activities };
  }, [channel?.turns]);
  const activeRuns = (channel?.runs ?? []).filter(
    (run) =>
      !['completed', 'complete', 'failed', 'cancelled', 'superseded'].includes(run.status || ''),
  );
  const active = new Set(activeRuns);
  function replyReference(turn: GroupTurn): ChatReplyReference {
    return { entryId: turn.id, authorLabel: turn.authorName, excerpt: turn.content.slice(0, 280) };
  }
  const addParticipantInputId = useId();
  const roomHeadingId = useId();
  if (!channel)
    return (
      <div className="group-page">
        <div className="group-empty">
          {syncError || refreshError || error || 'Loading group chat…'}
        </div>
      </div>
    );

  const eligibleParticipants = agents.filter(
    (agent) =>
      isAgentEnabled(agent) && !channel.participantAgentIds.includes(agent.resourceId ?? agent.id),
  );
  const participantControls = (
    <>
      <div className="group-add-participant">
        {participantControlsHost && (
          <label className="group-add-label" htmlFor={addParticipantInputId}>
            Add participant
          </label>
        )}
        <select
          id={participantControlsHost ? addParticipantInputId : undefined}
          className="chat-compact-select"
          aria-label={participantControlsHost ? undefined : 'Add participant'}
          value={addId}
          disabled={adding || !eligibleParticipants.length}
          onChange={(event) => setAddId(event.target.value)}
        >
          <option value="">
            {participantControlsHost ? 'Choose a participant…' : 'Add participant…'}
          </option>
          {eligibleParticipants.map((agent) => (
            <option key={agent.id} value={agent.resourceId ?? agent.id}>
              {agent.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={
            adding ||
            !eligibleParticipants.some((agent) => (agent.resourceId ?? agent.id) === addId)
          }
          onClick={() => void addParticipant()}
        >
          {adding ? 'Adding…' : 'Add'}
        </button>
        {memberError && (
          <p className="group-error" role="alert">
            {memberError}
          </p>
        )}
      </div>
    </>
  );
  return (
    <div className="group-page">
      {/* Membership and its refresh stay scoped to the mounted room. */}
      {participantControlsHost && createPortal(participantControls, participantControlsHost)}
      {sessionControlsHost &&
        channel.generation !== undefined &&
        createPortal(
          <RoomReset
            key={channel.generation}
            name={roomLabel || channel.name}
            pending={resetting}
            disabled={sending || resetting}
            onReset={() => void resetRoom(channel.generation!)}
          />,
          sessionControlsHost,
        )}
      <ChatView
        mode="group"
        scope={channelId}
        labelledBy={roomHeadingId}
        beforeTranscript={
          <>
            <h1 id={roomHeadingId} className="sr-only">
              {roomLabel || channel.name}
            </h1>
            {[olderError, cancelError].filter(Boolean).map((message) => (
              <p className="group-error" role="alert" key={message}>
                {message}
              </p>
            ))}
            {error && (
              <p className="group-error" role="alert">
                {error}
              </p>
            )}
            {syncError && (
              <p className="group-error" role="alert">
                {syncError}
              </p>
            )}
            {attachmentError && (
              <p className="group-error" role="alert">
                {attachmentError}
              </p>
            )}
            {refreshError && (
              <div className="group-error" role="alert">
                <span>{refreshError}</span>{' '}
                <button
                  type="button"
                  className="secondary"
                  onClick={() => void refreshSentMessage()}
                >
                  Retry refresh
                </button>
              </div>
            )}
          </>
        }
        onMentionKeyDown={handleComposerKeyDown}
        transcript={{
          onReply: setReply,
          scroll: {
            isLoading: !channel,
            isNewSession: false,
            messageCount:
              (channel?.turns.length ?? 0) +
              visit.session.receipts.size +
              Number(!!visit.session.pending),
            isSending: sending,
            liveProgress: [],
            liveAnswer: channel?.runs.map((run) => run.answerText).join('') ?? '',
            chatInputs: [],
            error,
            onLoadOlder: fetchOlder,
          },
          busy: Boolean(activeRuns.length),
          hasOlder: Boolean(channel.olderCursor),
          isLoadingOlder: loadingOlder,
          rows: [
            ...[
              ...channel.turns,
              ...visit.session.receipts.values(),
              ...(visit.session.pending ? [visit.session.pending.turn] : []),
            ]
              .filter((turn) => turn.type !== 'activity' && turn.metadata?.visibility !== 'debug')
              .map<TranscriptRow>((turn) => {
                const agent = turn.authorId ? agentById.get(turn.authorId) : undefined;
                const isOperator =
                  !turn.authorId &&
                  ['user', 'operator', 'human'].includes((turn.role || '').toLowerCase());
                const avatar = isOperator
                  ? operatorIdentity?.avatar || operator?.avatar || 'You'
                  : identityAvatars[turn.authorId || ''] ||
                    agent?.avatar ||
                    turn.authorName.slice(0, 1).toUpperCase();
                const activityRow = turn.runId
                  ? turnRunIndex.activities.get(turn.runId)
                  : undefined;
                const matchingRun =
                  !isOperator && turn.runId ? runsById.get(turn.runId) : undefined;
                const displayMetadata = {
                  ...matchingRun?.metadata,
                  ...activityRow?.metadata,
                  ...turn.metadata,
                };
                const legacyFailure =
                  !isOperator &&
                  turn.metadata?.failed === true &&
                  turn.metadata.chatResultVersion === undefined &&
                  turn.content.trim() === 'Request failed.';
                const activity = (displayMetadata.toolActivity ?? matchingRun?.activity) as
                  | ToolActivity
                  | undefined;
                const replyId = text(turn.metadata?.replyToEntryId);
                const target = turnsById.get(replyId);
                const sentReply = record(turn.metadata?.replyTo);
                const progress = displayMetadata.progress as RunProgress | undefined;
                return {
                  key: `turn:${turn.id}`,
                  message: {
                    side: isOperator ? 'operator' : 'agent',
                    name: isOperator
                      ? operatorIdentity?.name || operator?.name || turn.authorName
                      : turn.authorName,
                    avatar,
                    time: timeLabel(turn.createdAt),
                    text: legacyFailure ? '' : turn.content,
                    reference: turn.replyEligible
                      ? {
                          kind: 'group',
                          channelId,
                          generation: channel.generation ?? '0',
                          id: turn.id,
                        }
                      : undefined,
                    replyTarget: turn.replyEligible ? replyReference(turn) : undefined,
                    replyTo: replyId
                      ? target
                        ? replyReference(target)
                        : { entryId: replyId, excerpt: 'Original message unavailable' }
                      : sentReply.entryId
                        ? (sentReply as ChatReplyReference)
                        : undefined,
                    terminal: chatTerminalMetadata({
                      chatResultVersion: 2,
                      terminalStatus: legacyFailure ? 'failed' : undefined,
                      ...displayMetadata,
                    }),
                    followThroughMinions: projectBackgroundMinions(
                      record(displayMetadata.workflowFollowThrough).subagents as
                        | ActiveSubagent[]
                        | undefined,
                      turn.authorId || '',
                    ),
                    actions: text(displayMetadata.decision) ? (
                      <span>Decision: {text(displayMetadata.decision)}</span>
                    ) : undefined,
                    activity,
                    progress,
                    activityLive: Boolean(activity && !turn.content),
                    attachments: Array.isArray(turn.metadata?.attachments)
                      ? (turn.metadata.attachments as SessionAttachment[])
                      : [],
                    outputArtifacts: Array.isArray(turn.metadata?.outputArtifacts)
                      ? (turn.metadata.outputArtifacts as GeneratedArtifact[])
                      : [],
                    attachmentAgentId:
                      text(turn.metadata?.attachmentAgentId) || turn.authorId || undefined,
                  },
                };
              }),
            ...channel.runs
              .filter((run) => !turnRunIndex.messages.has(run.runId))
              .map((run) =>
                runRow(
                  run,
                  active.has(run),
                  agentById.get(run.agentId)?.name || run.agentId,
                  identityAvatars[run.agentId] || agentById.get(run.agentId)?.avatar || 'A',
                ),
              ),
          ],
        }}
        beforeComposer={
          <>
            <div className="group-members" aria-label="Group members">
              {channel.participantAgentIds
                .filter((id) => {
                  const agent = agentById.get(id);
                  return agent && isAgentEnabled(agent);
                })
                .map((id) => {
                  const agent = agentById.get(id);
                  const run = activeRuns.find((item) => item.agentId === id);
                  const image = avatarImage(identityAvatars[id] || agent?.avatar);
                  return (
                    <div
                      className="group-agent"
                      key={id}
                      title={`${agent?.name || id}${run ? ` · ${run.status || 'Working'}` : ''}`}
                    >
                      <span className="group-agent-icon">
                        <span className="group-avatar">
                          {image ? <img src={image} alt="" /> : agent?.name.slice(0, 1) || '?'}
                        </span>
                        {run && (
                          <span
                            className="group-agent-state"
                            aria-label={run.status === 'queued' ? 'Queued' : 'Working'}
                          />
                        )}
                        {run && (
                          <button
                            className="group-cancel"
                            onClick={() => void cancel(run)}
                            aria-label={`Stop ${agent?.name || id}`}
                          >
                            ×
                          </button>
                        )}
                      </span>
                      {onParticipantSettings ? (
                        <button
                          type="button"
                          onClick={() => onParticipantSettings(id)}
                          aria-label={`Settings for ${agent?.name || id}`}
                        >
                          {agent?.name || id}
                        </button>
                      ) : (
                        <span>{agent?.name || id}</span>
                      )}
                    </div>
                  );
                })}
              {participantControlsHost === undefined && participantControls}
              <GroupWorkStatus runs={activeRuns} agents={agentById} />
            </div>

            {mentionCandidates.length > 0 && (
              <div className="group-mention-menu" role="listbox" aria-label="Mention an agent">
                {mentionCandidates.map((agent, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === mentionIndex}
                    className={index === mentionIndex ? 'is-active' : ''}
                    key={agent.id}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      chooseMention(agent);
                    }}
                  >
                    <span>@{agent.name}</span>
                    <small>Tab to insert</small>
                  </button>
                ))}
              </div>
            )}
          </>
        }
        history={(channel?.turns ?? [])
          .filter((turn) => ['user', 'operator', 'human'].includes((turn.role || '').toLowerCase()))
          .map((turn) => turn.content)}
        composer={{
          draft: composerDraft,
          setDraft: updateMessage,
          onChatSettings,
          chatSettingsOpen,
          activeProjectId: projectId,
          onProjectChange,
          sendDisabled: sending || resetting || selectionBlocked,
          reply,
          onDismissReply: () => setReply(undefined),
          attached,
          onAttach: attachImage,
          onRemoveAttachment: (index) => {
            const next = attachedRef.current.filter(
              (_, attachmentIndex) => attachmentIndex !== index,
            );
            attachedRef.current = next;
            setAttached(next);
          },
          disabled: resetting,
          onSend: () => void send(),
          conversationTurns: channel.turns.map(
            (turn): SessionTurn => ({
              role: turn.role,
              content: turn.content,
              ts: turn.createdAt,
              metadata: {
                ...turn.metadata,
                ...(turn.authorId ? { fromAgentId: turn.authorId } : {}),
                ...(turn.authorName ? { fromAgentName: turn.authorName } : {}),
              },
            }),
          ),
          operatorName: operatorIdentity?.name || operator?.name || 'You',
          agentNames: new Map(Array.from(agentById, ([id, agent]) => [id, agent.name])),
          placeholder: 'Message the group…',
        }}
      />
    </div>
  );
}
