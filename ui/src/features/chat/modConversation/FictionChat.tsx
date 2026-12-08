import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { secureUuid } from '../../../app/secureUuid';
import { fetchApi } from '../../../app/api';
import type { ChatAttachment, SessionAttachment } from '../../../app/api';
import './fictionChat.css';
import { useComposerHistory } from '../useComposerHistory';
import { ChatComposer } from '../ChatComposer';
import { ChatTranscript } from '../ChatTranscript';
import { admitAttachments, useAttachmentAdmission } from '../useAttachmentAdmission';
import {
  FictionConversation,
  illustrationTurns,
  withIllustrations,
  pendingAttempt,
  publicThoughtModelCall,
  type ConversationRequest,
  type FictionChatOptions,
  type FictionIllustration,
} from './transport';

function FictionChat({
  options,
  request,
}: {
  options: FictionChatOptions;
  request: ConversationRequest;
}) {
  const [conversation] = useState(() => new FictionConversation(options.conversationId, request));
  const [, repaint] = useState(0);
  const draftKey = `fiction-draft:${options.conversationId}`;
  const [draft, setDraft] = useState(() => {
    try {
      return localStorage.getItem(draftKey) ?? '';
    } catch {
      return '';
    }
  });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const updateDraft = useCallback(
    (value: string) => {
      draftRef.current = value;
      setDraft(value);
      try {
        if (value) localStorage.setItem(draftKey, value);
        else localStorage.removeItem(draftKey);
      } catch {
        /* Storage may be disabled. */
      }
    },
    [draftKey],
  );
  const [attached, setAttached] = useState<ChatAttachment[]>([]);
  const attachmentRef = useRef(attached);
  attachmentRef.current = attached;
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState('');
  const [syncError, setSyncError] = useState('');
  const alive = useRef(true);
  const admission = useAttachmentAdmission();
  const refresh = () => {
    if (alive.current) repaint((value) => value + 1);
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const surfaceActive = options.active !== false;
  useEffect(() => {
    if (!surfaceActive) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let initialized = false;
    const sync = async () => {
      try {
        if (!initialized) {
          await conversation.load();
          initialized = true;
        }
        await conversation.sync();
        if (!stopped && alive.current) {
          setLoading(false);
          setSyncError('');
          refresh();
        }
      } catch (cause) {
        if (!stopped && alive.current) {
          setLoading(false);
          setSyncError(
            cause instanceof Error ? cause.message : 'Could not synchronize conversation.',
          );
        }
      } finally {
        if (!stopped && alive.current) timer = setTimeout(() => void sync(), 700);
      }
    };
    void sync();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [conversation, surfaceActive]);
  const perform = async (action: () => Promise<unknown>) => {
    try {
      await action();
      if (alive.current) {
        setError('');
        refresh();
      }
    } catch (cause) {
      if (alive.current)
        setError(cause instanceof Error ? cause.message : 'Conversation request failed.');
    }
  };
  const sendReceipt = useRef<{
    message: string;
    attachments: ChatAttachment[];
    idempotencyKey: string;
  } | null>(null);
  const sendPending = useRef(false);
  const send = async () => {
    if (sendPending.current || sending || options.disabled) return;
    const candidate = { message: draft, attachments: attached };
    // Reuse admission identity after an ambiguous transport failure. Editing starts a new input.
    const prior = sendReceipt.current;
    const input =
      prior && prior.message === draft && prior.attachments === attached
        ? prior
        : { ...candidate, idempotencyKey: secureUuid() };
    sendReceipt.current = input;
    sendPending.current = true;
    setSending(true);
    try {
      await options.send(input);
      sendReceipt.current = null;
      if (alive.current) {
        if (draftRef.current === input.message) updateDraft('');
        setAttached((current) => current.filter((item) => !input.attachments.includes(item)));
        setError('');
      }
      await conversation.sync();
      refresh();
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : 'Send failed.');
    } finally {
      sendPending.current = false;
      if (alive.current) setSending(false);
    }
  };
  const retries = useRef(new Map<string, { key: string; pending: boolean; accepted: boolean }>());
  const retry = async (id: string) => {
    let receipt = retries.current.get(id);
    if (receipt?.pending || receipt?.accepted) return;
    const storageKey = `fiction-retry:${options.conversationId}:${id}`;
    if (!receipt) {
      let key: string | null = null;
      try {
        key = sessionStorage.getItem(storageKey);
      } catch {
        /* Optional storage. */
      }
      receipt = { key: key ?? secureUuid(), pending: false, accepted: false };
      retries.current.set(id, receipt);
      try {
        sessionStorage.setItem(storageKey, receipt.key);
      } catch {
        /* Optional storage. */
      }
    }
    receipt.pending = true;
    refresh();
    try {
      await conversation.retry(id, receipt.key);
      receipt.accepted = true;
      // Retain the receipt: the failed original remains in history after retry.
      if (alive.current) setError('');
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : 'Retry failed.');
    } finally {
      receipt.pending = false;
      refresh();
    }
  };
  // Bootstrap recreates DTO arrays; unchanged cards must not reset open image previews.
  const cardIdentity = JSON.stringify(options.illustrations ?? []);
  const cards = useMemo(() => JSON.parse(cardIdentity) as FictionIllustration[], [cardIdentity]);
  const cardTurns = useMemo(() => illustrationTurns(cards ?? []), [cards]);
  const resolveAttachment = useCallback(
    async (attachment: SessionAttachment) => {
      if (
        cardTurns.some((turn) => turn.metadata?.attachments?.includes(attachment)) &&
        attachment.preview
      ) {
        const response = await fetchApi(attachment.preview);
        if (!response.ok) throw new Error('Illustration unavailable.');
        return response.blob();
      }
      const owner = conversation.attachmentOwner(attachment);
      if (owner) return conversation.attachment(owner.inputId, owner.attachmentId);
      throw new Error('Attachment identity unavailable.');
    },
    [conversation, cardTurns],
  );
  const attempts = [...conversation.attempts.values()];
  const retryable = attempts.filter(
    (turn) => turn.status === 'failed' || turn.status === 'interrupted',
  );
  const pending = attempts.filter(pendingAttempt);
  const active = pending.find((turn) => turn.status === 'running') ?? pending[0];
  const identity = options.participants.find((person) => person.id === active?.speakerId) ??
    options.participants[0] ?? { id: 'fiction', name: 'Character', avatar: '' };
  const live = active ? conversation.live.get(active.id) : undefined;
  const turns = withIllustrations(conversation.projected(), cards ?? [], cardTurns);
  const composerHistory = useComposerHistory(
    draft,
    turns.filter((turn) => turn.role === 'user').map((turn) => turn.content ?? ''),
    updateDraft,
  );
  const agentNames = new Map(options.participants.map((person) => [person.id, person.name]));
  return (
    <>
      <ChatTranscript
        selected={identity}
        parent={identity}
        operator={options.operator}
        turns={turns}
        isNewSession={false}
        isLoading={loading}
        error={error || syncError}
        onDismissError={() => {
          setError('');
          setSyncError('');
        }}
        hideChatCommands={false}
        identityForTurn={(turn) =>
          options.participants.find((person) => person.id === turn.metadata?.fromAgentId)
        }
        actionsForTurn={(message) => {
          const attempt = retryable.find((item) => item.id === message.id);
          if (!attempt || retries.current.get(attempt.id)?.accepted) return null;
          return (
            <button
              type="button"
              className="secondary"
              disabled={retries.current.get(attempt.id)?.pending}
              onClick={() => void retry(attempt.id)}
            >
              Retry{' '}
              {options.participants.find((person) => person.id === attempt.speakerId)?.name ??
                'character'}{' '}
              reply
            </button>
          );
        }}
        isSending={Boolean(active)}
        activeRunId={active?.runId ?? ''}
        liveProgress={
          live?.thought && active
            ? [
                {
                  id: `thought:${active.id}`,
                  text: live.thought,
                  ts: active.createdAt,
                  status: 'streaming',
                  modelCall: publicThoughtModelCall(live.modelCall),
                },
              ]
            : []
        }
        liveAnswer={live?.text ?? ''}
        hasOlder={conversation.hasOlder}
        isLoadingOlder={loadingOlder}
        onLoadOlder={async () => {
          setLoadingOlder(true);
          await perform(() => conversation.older());
          if (alive.current) setLoadingOlder(false);
        }}
        resolveAttachment={resolveAttachment}
      />
      {pending.length > 1 && (
        <p role="status">{pending.length - (active ? 1 : 0)} character replies queued</p>
      )}
      <ChatComposer
        commandsEnabled={false}
        projectContextEnabled={false}
        draft={draft}
        setDraft={composerHistory.setDraft}
        onKeyDown={composerHistory.onKeyDown}
        agentNames={agentNames}
        attached={attached}
        onRemoveAttachment={(index) => setAttached((items) => items.filter((_, i) => i !== index))}
        onAttach={(files) => {
          void admission(
            files,
            () => alive.current,
            (candidates) => {
              const result = admitAttachments(attachmentRef.current, candidates);
              attachmentRef.current = result.files;
              setAttached(result.files);
              return result.rejected;
            },
            setError,
          );
        }}
        disabled={Boolean(options.disabled) || sending}
        sendDisabled={loading}
        steeringActive={Boolean(active)}
        onCancel={active ? () => void perform(() => conversation.cancel(active.id)) : undefined}
        onSend={() => void send()}
        placeholder={options.placeholder ?? `Message ${identity.name}…`}
        conversationTurns={turns}
        assistantName={identity.name}
        operatorName={options.operator.name}
      />
    </>
  );
}

/** Core owns React and component lifecycle; Mods pass only fiction identity and admission. */
export function mountFictionChat(
  root: HTMLElement,
  options: FictionChatOptions,
  request: ConversationRequest,
) {
  const reactRoot = createRoot(root);
  const render = (next: FictionChatOptions) =>
    reactRoot.render(<FictionChat key={next.conversationId} options={next} request={request} />);
  render(options);
  return { update: render, unmount: () => reactRoot.unmount() };
}
