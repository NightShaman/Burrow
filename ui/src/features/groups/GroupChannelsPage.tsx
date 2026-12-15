import { useConfirm } from '../../app/ConfirmDialog';
import { JumpToLatest } from '../chat/JumpToLatest';
import { isAgentEnabled } from '../../app/agentCatalog';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { api, jsonMutation } from '../../app/api';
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
import { ChatComposer } from '../chat/ChatComposer';
import { ChatMessage, formatTime } from '../chat/ChatMessage';
import { useTranscriptScroll } from '../chat/useTranscriptScroll';
import { chatTerminalMetadata } from '../chat/chatTerminal';
import { projectBackgroundMinions } from '../chat/chatActivityProjection';
import { watchGroupChannel } from './groupChannelEvents';
import { groupDrafts } from './groupDrafts';
import { usePolling } from '../../app/usePolling';
import { useComposerHistory } from '../chat/useComposerHistory';
import { admitAttachments, useAttachmentAdmission } from '../chat/useAttachmentAdmission';

type GroupTurn = {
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

function normalizeTurn(value: unknown, index: number): GroupTurn {
  const item = record(value);
  const metadata = record(item.metadata);
  const provenance = record(metadata.provenance);
  const authorId =
    text(provenance.agentId) ||
    text(metadata.fromAgentId) ||
    text(item.agentId) ||
    text(item.authorId);
  return {
    id: text(item.id) || `turn-${index}`,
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
    turns: array(item.turns ?? item.messages ?? item.transcript).map(normalizeTurn),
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
      className="new-session group-room-reset"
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
  participantControlsHost,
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
  onParticipantsChange?: (ids: string[]) => void;
  participantControlsHost?: HTMLElement | null;
}) {
  const [channel, setChannel] = useState<GroupChannel | null>(null);
  const [identityAvatars, setIdentityAvatars] = useState<Record<string, string>>({});
  const [operatorIdentity, setOperatorIdentity] = useState<OperatorProfile | undefined>(operator);
  const [message, setMessage] = useState(() => groupDrafts.get(channelId)?.message ?? '');
  const [reply, setReply] = useState<ChatReplyReference | undefined>(
    () => groupDrafts.get(channelId)?.reply,
  );
  const draftState = useRef({ channelId, message, attached: [] as ChatAttachment[], reply });
  const history = useRef<GroupTurn[]>([]);
  const hasPaged = useRef(false);
  const [olderError, setOlderError] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderPending = useRef(false);
  const [memberError, setMemberError] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [adding, setAdding] = useState(false);
  const [addId, setAddId] = useState('');
  const [streamConnected, setStreamConnected] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionStart, setMentionStart] = useState(-1);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [attached, setAttached] = useState<ChatAttachment[]>(
    () => groupDrafts.get(channelId)?.attached ?? [],
  );
  const attachedRef = useRef(attached);
  if (draftState.current.channelId === channelId) {
    draftState.current = { channelId, message, attached, reply };
    if (channel?.id === channelId)
      groupDrafts.set(channelId, { message, attached, reply, generation: channel.generation });
  }
  const admit = useAttachmentAdmission();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [attachmentError, setAttachmentError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [syncError, setSyncError] = useState('');
  const scope = useRef({ channelId });
  if (scope.current.channelId !== channelId) scope.current = { channelId };
  const requestNumber = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const session = useRef<{ generation?: string }>({});
  const [resetting, setResetting] = useState(false);
  const resetPending = useRef(false);
  const applyDetail = useCallback(
    (response: RoomDetail, reset = false) => {
      const channelValue = record(response.channel ?? response);
      const next = normalizeChannel({
        ...channelValue,
        turns: channelValue.turns ?? response.turns,
        runs: channelValue.runs ?? response.runs,
        olderCursor: channelValue.olderCursor ?? response.olderCursor,
      });
      if (next.id && next.id !== channelId) throw new Error('Group response scope mismatch');
      const previous = session.current.generation;
      if (previous !== undefined && next.generation === undefined)
        throw new Error('Missing room generation');
      if (reset && (next.generation === undefined || next.generation === previous || !next.id))
        throw new Error('Missing fresh room');
      setRefreshError('');
      setSyncError('');
      if (next.generation !== previous) {
        session.current = { generation: next.generation };
        if (previous !== undefined || groupDrafts.get(channelId)?.generation !== next.generation) {
          setReply(undefined);
          history.current = [];
          hasPaged.current = false;
          olderPending.current = false;
          setLoadingOlder(false);
          setOlderError('');
          setCancelError('');
          setSending(false);
          setError('');
          setChannel(next);
          return;
        }
      }
      setChannel((current) => ({
        ...next,
        turns: [
          ...new Map(
            [...(current?.turns ?? []), ...history.current, ...next.turns].map((turn) => [
              turn.id,
              turn,
            ]),
          ).values(),
        ],
        olderCursor: hasPaged.current ? current?.olderCursor : next.olderCursor,
      }));
    },
    [channelId],
  );
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const owner = scope.current;
      const request = ++requestNumber.current;
      if (!channelId) return;
      let response: RoomDetail;
      try {
        response = await api(`/api/group-channels/${encodeURIComponent(channelId)}`, { signal });
      } catch (reason) {
        if (mounted.current && scope.current === owner && request === requestNumber.current)
          throw reason;
        return;
      }
      if (!mounted.current || scope.current !== owner || request !== requestNumber.current) return;
      applyDetail(response);
    },
    [channelId, applyDetail],
  );
  useEffect(() => {
    session.current = {};
    resetPending.current = false;
    setResetting(false);
    const saved = groupDrafts.get(channelId) ?? { message: '', attached: [] };
    draftState.current = { channelId, ...saved, reply: saved.reply };
    setMessage(saved.message);
    attachedRef.current = saved.attached;
    setAttached(saved.attached);
    setReply(saved.reply);
    history.current = [];
    hasPaged.current = false;
    olderPending.current = false;
    setLoadingOlder(false);
    setOlderError('');
    setMemberError('');
    setCancelError('');
    setAdding(false);
    setAddId('');
    setMentionQuery(null);
    setMentionStart(-1);
    setAttachmentError('');
    setSending(false);
    setError('');
    setRefreshError('');
    setSyncError('');
    setChannel(null);
  }, [load]);
  useEffect(() => {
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
  }, [operator]);
  usePolling(
    async (isCancelled, signal) => {
      const owner = scope.current;
      try {
        await load(signal);
      } catch (reason) {
        if (!isCancelled() && scope.current === owner)
          setSyncError(`Could not refresh group chat: ${(reason as Error).message}`);
      }
    },
    streamConnected ? 30_000 : 2_000,
    Boolean(channelId),
    channelId,
  );
  useEffect(() => {
    const owner = scope.current;
    const controller = new AbortController();
    let retry: number | undefined;
    let hydrating = false;
    let dirty = false;
    const hydrate = async () => {
      dirty = true;
      if (hydrating) return;
      hydrating = true;
      try {
        while (dirty && !controller.signal.aborted && scope.current === owner) {
          dirty = false;
          try {
            await load(controller.signal);
          } catch (reason) {
            if (!controller.signal.aborted && scope.current === owner)
              setSyncError(`Could not refresh group chat: ${(reason as Error).message}`);
          }
        }
      } finally {
        hydrating = false;
      }
    };
    const connect = async () => {
      try {
        await watchGroupChannel(
          channelId,
          controller.signal,
          () => void hydrate(),
          () => {
            if (scope.current === owner && !controller.signal.aborted) {
              setStreamConnected(true);
              void hydrate();
            }
          },
        );
      } catch {
        /* Polling remains active when auth, limits or transport reject SSE. */
      }
      if (controller.signal.aborted || scope.current !== owner) return;
      setStreamConnected(false);
      retry = window.setTimeout(() => void connect(), 5_000);
    };
    setStreamConnected(false);
    if (channelId) void connect();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [channelId, load]);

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
  const composerHistory = useComposerHistory(
    message,
    (channel?.turns ?? [])
      .filter((turn) => ['user', 'operator', 'human'].includes((turn.role || '').toLowerCase()))
      .map((turn) => turn.content),
    updateMessage,
  );
  function chooseMention(agent: Agent) {
    if (mentionStart < 0) return;
    setMessage(insertMention(message, mentionStart, mentionQuery?.length || 0, agent.name));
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
    composerHistory.onKeyDown(event);
  }
  async function refreshSentMessage() {
    const owner = scope.current;
    try {
      await load();
    } catch (reason) {
      if (mounted.current && scope.current === owner)
        setRefreshError(
          `Message sent, but could not refresh group chat: ${(reason as Error).message}`,
        );
    }
  }
  async function refreshChangedRoom() {
    const owner = scope.current;
    try {
      await load();
    } catch {
      if (mounted.current && scope.current === owner)
        setSyncError('Could not refresh the room. Reload before sending.');
    }
    if (mounted.current && scope.current === owner)
      setError('The room changed. Review your draft before sending.');
  }
  async function resetRoom(expectedGeneration: string) {
    if (
      !mounted.current ||
      scope.current.channelId !== channelId ||
      session.current.generation !== expectedGeneration ||
      resetPending.current
    )
      return;
    const owner = scope.current,
      original = session.current;
    resetPending.current = true;
    setResetting(true);
    setError('');
    try {
      const detail = await api<RoomDetail>(
        `/api/group-channels/${encodeURIComponent(channelId)}/reset`,
        jsonMutation('POST', { expectedGeneration }),
      );
      if (!mounted.current || scope.current !== owner || session.current !== original) return;
      requestNumber.current++;
      applyDetail(detail, true);
    } catch (reason) {
      if (!mounted.current || scope.current !== owner || session.current !== original) return;
      if (record(reason).status === 409 && record(reason).code === 'group_session_changed')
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
      resetPending.current ||
      selectionBlocked
    )
      return;
    const owner = session.current;
    const submittedMessage = message;
    const submittedAttachments = attached;
    const submittedReply = reply;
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
        ok: true;
        channelId: string;
        operatorTurn?: unknown;
        runs?: GroupRun[];
      }>(
        `/api/group-channels/${encodeURIComponent(channelId)}/messages`,
        jsonMutation('POST', {
          message: content,
          ...(channel?.generation !== undefined ? { expectedGeneration: channel.generation } : {}),
          ...(submittedReply ? { replyToEntryId: submittedReply.entryId } : {}),
          ...(recipients.length ? { agentIds: recipients } : {}),
          ...(submittedAttachments.length ? { attachments: submittedAttachments } : {}),
        }),
      );
      if (!mounted.current || session.current !== owner) return;
      if (!response.ok) throw new Error(text(record(response).error, 'Message was not accepted'));
      setMessage((current) => (current === submittedMessage ? '' : current));
      setReply((current) => (current === submittedReply ? undefined : current));
      // Do not discard files merely because a legacy backend accepted the text.
      const persistedAttachments = array(
        record(record(response.operatorTurn).metadata).attachments,
      );
      const attachmentsAccepted =
        !submittedAttachments.length ||
        (persistedAttachments.length === submittedAttachments.length &&
          persistedAttachments.every(
            (item, index) =>
              text(record(item).name) === submittedAttachments[index].name &&
              Boolean(text(record(item).artifactPath)),
          ));
      if (attachmentsAccepted) {
        const remaining = attachedRef.current.filter(
          (attachment) => !submittedAttachments.includes(attachment),
        );
        attachedRef.current = remaining;
        setAttached(remaining);
      }
      await refreshSentMessage();
      if (!mounted.current || session.current !== owner) return;
      if (!attachmentsAccepted)
        setError(
          'The message was sent, but the server did not confirm attachment persistence. Files remain attached; do not resend the message automatically.',
        );
    } catch (reason) {
      if (
        mounted.current &&
        session.current === owner &&
        record(reason).status === 409 &&
        record(reason).code === 'group_session_changed'
      ) {
        await refreshChangedRoom();
        return;
      }
      if (mounted.current && session.current === owner)
        setError(`Could not send message: ${(reason as Error).message}`);
    } finally {
      if (mounted.current && session.current === owner) setSending(false);
    }
  }
  function attachImage(files: File[]) {
    const owner = session.current;
    return admit(
      files,
      () => mounted.current && session.current === owner,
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
    if (!channel?.olderCursor || olderPending.current) return;
    const owner = session.current;
    const cursor = channel.olderCursor;
    olderPending.current = true;
    setLoadingOlder(true);
    setOlderError('');
    try {
      const response = await api<{ channel?: unknown; turns?: unknown; olderCursor?: unknown }>(
        `/api/group-channels/${encodeURIComponent(channelId)}?before=${encodeURIComponent(cursor)}`,
      );
      if (!mounted.current || session.current !== owner) return;
      const value = record(response.channel ?? response);
      if (text(value.id) && text(value.id) !== channelId)
        throw new Error('Group response scope mismatch');
      if (value.generation !== owner.generation) {
        await load();
        return;
      }
      const turns = array(response.turns ?? value.turns).map(normalizeTurn);
      hasPaged.current = true;
      history.current = [
        ...new Map([...turns, ...history.current].map((turn) => [turn.id, turn])).values(),
      ];
      const nextCursor = response.olderCursor ?? value.olderCursor;
      setChannel(
        (current) =>
          current && {
            ...current,
            turns: [
              ...new Map(
                [...history.current, ...current.turns].map((turn) => [turn.id, turn]),
              ).values(),
            ],
            olderCursor:
              typeof nextCursor === 'string' && nextCursor !== cursor ? nextCursor : null,
          },
      );
    } catch (reason) {
      if (mounted.current && session.current === owner)
        setOlderError(`Could not load older messages: ${(reason as Error).message}`);
    } finally {
      if (mounted.current && session.current === owner) {
        olderPending.current = false;
        setLoadingOlder(false);
      }
    }
  }
  const { messagesRef, showJumpToLatest, updateScrollIntent, loadOlder, jumpToLatest } =
    useTranscriptScroll({
      isLoading: !channel,
      isNewSession: false,
      messageCount: channel?.turns.length ?? 0,
      isSending: sending,
      liveProgress: [],
      liveAnswer: channel?.runs.map((run) => run.answerText).join('') ?? '',
      chatInputs: [],
      error,
      onLoadOlder: fetchOlder,
    });

  async function cancel(run: GroupRun) {
    const owner = scope.current;
    setCancelError('');
    try {
      await api(
        `/api/group-channels/${encodeURIComponent(channelId)}/runs/${encodeURIComponent(run.runId)}/cancel`,
        jsonMutation('POST', {}),
      );
      if (mounted.current && scope.current === owner) await load();
    } catch (reason) {
      if (mounted.current && scope.current === owner)
        setCancelError(`Could not cancel run: ${(reason as Error).message}`);
    }
  }
  async function addParticipant() {
    if (!addId || adding) return;
    const owner = scope.current;
    setAdding(true);
    setMemberError('');
    try {
      const response = await api<{ ok: boolean; channel: unknown }>(
        `/api/group-channels/${encodeURIComponent(channelId)}/participants`,
        jsonMutation('POST', { participantAgentIds: [addId] }),
      );
      if (!mounted.current || scope.current !== owner) return;
      const updated = normalizeChannel(response.channel);
      if (!response.ok || updated.id !== channelId)
        throw new Error('Participant update was not accepted');
      setChannel(
        (current) => current && { ...current, participantAgentIds: updated.participantAgentIds },
      );
      setAddId('');

      // The mutation already returned authoritative membership. A detail refresh
      // failure is a sync error, not a failed add.
      try {
        await load();
      } catch (reason) {
        if (mounted.current && scope.current === owner)
          setSyncError(`Could not refresh group chat: ${(reason as Error).message}`);
      }
    } catch (reason) {
      if (mounted.current && scope.current === owner)
        setMemberError(`Could not add participant: ${(reason as Error).message}`);
    } finally {
      if (mounted.current && scope.current === owner) setAdding(false);
    }
  }
  useEffect(() => {
    if (channel) onParticipantsChange?.(channel.participantAgentIds);
  }, [channel?.participantAgentIds, onParticipantsChange]);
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
  const activeRuns =
    channel?.runs.filter(
      (run) =>
        !['completed', 'complete', 'failed', 'cancelled', 'superseded'].includes(run.status || ''),
    ) ?? [];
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
      {channel.generation !== undefined && (
        <RoomReset
          key={channel.generation}
          name={channel.name}
          pending={resetting}
          disabled={sending || resetting}
          onReset={() => void resetRoom(channel.generation!)}
        />
      )}
    </>
  );
  return (
    <div className="group-page">
      {/* Membership and its refresh stay scoped to the mounted room. */}
      {participantControlsHost && createPortal(participantControls, participantControlsHost)}
      <section className="group-transcript" aria-labelledby={roomHeadingId}>
        <h1 id={roomHeadingId} className="sr-only">
          {channel.name}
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
            <button type="button" className="secondary" onClick={() => void refreshSentMessage()}>
              Retry refresh
            </button>
          </div>
        )}
        <div className="group-message-viewport">
          <div
            className="group-messages"
            ref={messagesRef}
            onScroll={updateScrollIntent}
            aria-busy={Boolean(activeRuns.length)}
          >
            {channel.olderCursor && (
              <button type="button" disabled={loadingOlder} onClick={() => void loadOlder()}>
                {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
              </button>
            )}
            {channel.turns
              .filter((turn) => turn.type !== 'activity' && turn.metadata?.visibility !== 'debug')
              .map((turn) => {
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
                const activity = (displayMetadata.toolActivity ?? matchingRun?.activity) as
                  | ToolActivity
                  | undefined;
                const replyId = text(turn.metadata?.replyToEntryId);
                const target = turnsById.get(replyId);
                const sentReply = record(turn.metadata?.replyTo);
                const progress = displayMetadata.progress as RunProgress | undefined;
                return (
                  <ChatMessage
                    key={turn.id}
                    side={isOperator ? 'operator' : 'agent'}
                    name={
                      isOperator
                        ? operatorIdentity?.name || operator?.name || turn.authorName
                        : turn.authorName
                    }
                    avatar={avatar}
                    time={timeLabel(turn.createdAt)}
                    text={turn.content}
                    replyTarget={turn.replyEligible ? replyReference(turn) : undefined}
                    onReply={setReply}
                    replyTo={
                      replyId
                        ? target
                          ? replyReference(target)
                          : { entryId: replyId, excerpt: 'Original message unavailable' }
                        : sentReply.entryId
                          ? (sentReply as ChatReplyReference)
                          : undefined
                    }
                    terminal={chatTerminalMetadata({ chatResultVersion: 2, ...displayMetadata })}
                    followThroughMinions={projectBackgroundMinions(
                      record(displayMetadata.workflowFollowThrough).subagents as
                        | ActiveSubagent[]
                        | undefined,
                      turn.authorId || '',
                    )}
                    actions={
                      text(displayMetadata.decision) ? (
                        <span>Decision: {text(displayMetadata.decision)}</span>
                      ) : undefined
                    }
                    activity={activity}
                    progress={progress}
                    activityLive={Boolean(activity && !turn.content)}
                    attachments={
                      Array.isArray(turn.metadata?.attachments)
                        ? (turn.metadata.attachments as SessionAttachment[])
                        : []
                    }
                    outputArtifacts={
                      Array.isArray(turn.metadata?.outputArtifacts)
                        ? (turn.metadata.outputArtifacts as GeneratedArtifact[])
                        : []
                    }
                    attachmentAgentId={
                      text(turn.metadata?.attachmentAgentId) || turn.authorId || undefined
                    }
                  />
                );
              })}
            {channel.runs
              .filter((run) => !turnRunIndex.messages.has(run.runId))
              .map((run) => (
                <ChatMessage
                  key={run.runId}
                  side="agent"
                  name={agentById.get(run.agentId)?.name || run.agentId}
                  avatar={identityAvatars[run.agentId] || agentById.get(run.agentId)?.avatar || 'A'}
                  time="Now"
                  text={run.answerText}
                  activity={run.activity}
                  activityLive={activeRuns.includes(run)}
                  persistentActivity={
                    activeRuns.includes(run) &&
                    run.sessionId &&
                    isPersistentRun(run.metadata.persistent)
                      ? {
                          runId: run.runId,
                          sessionId: run.sessionId,
                          agentId: run.agentId,
                          persistent: run.metadata.persistent,
                          cancelling: run.status === 'cancelling',
                        }
                      : undefined
                  }
                  progress={run.metadata.progress as RunProgress | undefined}
                  terminal={chatTerminalMetadata({ chatResultVersion: 2, ...run.metadata })}
                  followThroughMinions={projectBackgroundMinions(
                    record(run.metadata.workflowFollowThrough).subagents as
                      | ActiveSubagent[]
                      | undefined,
                    run.agentId,
                  )}
                  actions={
                    text(run.metadata.decision) ? (
                      <span>Decision: {text(run.metadata.decision)}</span>
                    ) : undefined
                  }
                />
              ))}
          </div>
          {showJumpToLatest && <JumpToLatest onClick={jumpToLatest} />}
        </div>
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
                    {run && <span className="group-agent-state" aria-label="Working" />}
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
        </div>
        <div className="group-composer">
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
          <ChatComposer
            onChatSettings={onChatSettings}
            chatSettingsOpen={chatSettingsOpen}
            activeProjectId={projectId}
            onProjectChange={onProjectChange}
            sendDisabled={selectionBlocked || resetting}
            key={channelId}
            commandsEnabled={false}
            projectContextEnabled={Boolean(onProjectChange)}
            reply={reply}
            onDismissReply={() => setReply(undefined)}
            draft={message}
            setDraft={composerHistory.setDraft}
            onKeyDown={handleComposerKeyDown}
            attached={attached}
            onAttach={attachImage}
            onRemoveAttachment={(index) => {
              const next = attachedRef.current.filter(
                (_, attachmentIndex) => attachmentIndex !== index,
              );
              attachedRef.current = next;
              setAttached(next);
            }}
            disabled={sending || resetting}
            onSend={() => void send()}
            conversationTurns={channel.turns.map(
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
            )}
            operatorName={operatorIdentity?.name || operator?.name || 'You'}
            agentNames={new Map(Array.from(agentById, ([id, agent]) => [id, agent.name]))}
            placeholder="Message the group…"
          />
        </div>
      </section>
    </div>
  );
}
