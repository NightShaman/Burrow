import { chatTelemetry } from './telemetry';
import { admissionRefusal } from '../../admission';
import { fingerprint, readReceipt, forgetReceipt } from './sendReceipt';
import { useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { secureUuid } from '../../../app/secureUuid';
import { fetchApi } from '../../../app/api';
import type { ChatAttachment, SessionAttachment, SessionTurn } from '../../../app/api';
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
  fictionThoughtEntries,
  type ConversationRequest,
  type FictionChatOptions,
  type FictionIllustration,
} from './transport';

function FictionChat({
  options,
  request,
  telemetry,
}: {
  telemetry: ReturnType<typeof chatTelemetry>;
  options: FictionChatOptions;
  request: ConversationRequest;
}) {
  const [conversation] = useState(
    () =>
      new FictionConversation(options.conversationId, telemetry.observe(request), telemetry.stream),
  );
  const frame = telemetry.frame;
  useLayoutEffect(() => telemetry.committed(frame), [telemetry, frame]);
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
  const [commandTurns, setCommandTurns] = useState<{ generation: number; turn: SessionTurn }[]>([]);
  const commandReceipt = useRef<{ command: string; key: string; generation: number } | null>(null);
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
  const receiptKey = `fiction-send:${options.conversationId}`;
  const [receipt, setReceipt] = useState(() => readReceipt(receiptKey));
  const pendingReceipt = receipt?.generation === conversation.generation ? receipt : null;
  const sendPending = useRef(false);
  const send = async () => {
    if (sendPending.current || sending || options.disabled || loading || !conversation.initialized)
      return;
    const command = draft.trim();
    if (conversation.commandsSupported && /^\/[A-Za-z][A-Za-z0-9_-]*(?:\s+.*)?$/u.test(command)) {
      const prior = commandReceipt.current;
      const retry = prior?.command === command ? prior : null;
      const receipt = retry ?? { command, key: secureUuid(), generation: conversation.generation };
      commandReceipt.current = receipt;
      sendPending.current = true;
      // Disable admission, not the editor or attachment tray, while awaiting a receipt.
      setSending(true);
      const discardArchivedReceipt = (
        notice = 'Conversation was reset. Submit again to run this command in the new conversation.',
      ) => {
        commandReceipt.current = null;
        setError(notice);
        refresh();
      };
      try {
        if (retry) {
          // The first request may never have made it to Core. Don't offer its
          // old key as a new admission after a reset we've already observed.
          await conversation.syncAfterWrite();
          if (!alive.current) return;
          if (receipt.generation !== conversation.generation) {
            discardArchivedReceipt();
            return;
          }
        }
        const { response, replayed } = await conversation.command(
          command,
          receipt.key,
          receipt.generation,
        );
        if (!alive.current) return;
        const result = response.result;
        const reset = response.ok && result.command === 'new';
        if (replayed) commandReceipt.current = null;
        await conversation.syncAfterWrite().catch((cause: unknown) => {
          // An acknowledged replay stays acknowledged even if catch-up fails.
          if (!replayed) throw cause;
        });
        if (!alive.current) return;
        const currentGeneration = conversation.generation;
        // A reset's receipt belongs to the generation it created. Other
        // commands are scoped to their original admission generation.
        const feedbackGeneration = reset
          ? (result.commandReceipt.generation ?? receipt.generation)
          : receipt.generation;
        if (feedbackGeneration !== currentGeneration) {
          discardArchivedReceipt(
            replayed
              ? 'This command already ran in the previous conversation. The conversation was reset.'
              : undefined,
          );
          return;
        }
        commandReceipt.current = null;
        if (reset) {
          forgetReceipt(receiptKey, pendingReceipt);
          setReceipt(null);
        }
        // An exact replay acknowledges previous execution. Even a matching
        // snapshot cannot make a historical response current at render time.
        // Durable feedback comes from the synchronized projection instead.
        if (replayed) {
          setError('This command already ran. Submit again to run it now.');
          refresh();
          return;
        }
        if (draftRef.current === draft) updateDraft('');
        setError('');
        // Invalid arguments are not recorded. Executed compactions (including a
        // failed compression) carry a run ID and persist their outcome in Core.
        const durableCompact =
          result.command === 'compact' && Boolean(result.runId) && conversation.feedbackSupported;
        if (!durableCompact) {
          setCommandTurns((current) => [
            ...current.filter((item) => item.generation === currentGeneration),
            {
              generation: currentGeneration,
              turn: {
                id: `command:${receipt.key}`,
                type: 'message',
                role: 'assistant',
                content: result.answerText,
                ts: new Date().toISOString(),
                metadata: result.contextReport
                  ? { kind: 'context-command-report', contextReport: result.contextReport }
                  : undefined,
              },
            },
          ]);
        }
        refresh();
      } catch (cause) {
        if (!alive.current) return;
        const failure = cause as { status?: number; code?: string } | null;
        if (failure?.status === 409 && failure.code === 'mod_conversation_generation_stale') {
          discardArchivedReceipt(
            'This command did not run because the conversation was reset. Submit again to run it in the new conversation.',
          );
          // Refresh the successor, but never re-admit the rejected command.
          // If catch-up fails, ordinary polling will retry it.
          await conversation.syncAfterWrite().then(refresh, () => {});
        } else {
          setError(cause instanceof Error ? cause.message : 'Command failed.');
        }
      } finally {
        sendPending.current = false;
        if (alive.current) setSending(false);
      }
      return;
    }
    const digest = fingerprint(draft, attached);
    if (pendingReceipt?.withFiles && pendingReceipt.digest !== digest) {
      setError('Reattach the original files to retry, or treat this as a new message.');
      return;
    }
    const admission =
      pendingReceipt?.digest === digest
        ? pendingReceipt
        : {
            generation: conversation.generation,
            digest,
            withFiles: attached.length > 0,
            idempotencyKey: secureUuid(),
          };
    // Write before dispatch: a reload can interrupt even the first response.
    try {
      sessionStorage.setItem(receiptKey, JSON.stringify(admission));
    } catch {
      setError('Cannot save retry information. Enable tab storage before sending.');
      return;
    }
    setReceipt(admission);
    const input = {
      message: draft,
      attachments: attached,
      idempotencyKey: admission.idempotencyKey,
    };
    sendPending.current = true;
    setSending(true);
    let accepted = false;
    try {
      const result = await options.send({
        message: input.message,
        attachments: input.attachments,
        idempotencyKey: input.idempotencyKey,
      });
      accepted = true;
      telemetry.submit('ok', result);
      if (alive.current) {
        forgetReceipt(receiptKey, admission);
        setReceipt(null);
        if (draftRef.current === input.message) updateDraft('');
        setAttached((current) => current.filter((item) => !input.attachments.includes(item)));
        setError('');
      }
      await conversation.sync();
      refresh();
    } catch (cause) {
      if (!accepted) telemetry.submit('error');
      if (!alive.current) return;
      if (accepted) {
        setError('Message accepted. Could not refresh the conversation.');
        return;
      }
      const refusal = admissionRefusal(cause, admission === pendingReceipt);
      if (refusal && admission !== pendingReceipt) {
        // A rejected retry cannot resolve an earlier ambiguous delivery.
        forgetReceipt(receiptKey, admission);
        setReceipt(null);
      }
      setError(refusal ?? (cause instanceof Error ? cause.message : 'Send failed.'));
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
  const generationBounded = Boolean(conversation.boundary) || !conversation.initialized;
  const visibleCards = useMemo(
    () => (generationBounded ? cards.filter((card) => card.afterTurnId) : cards),
    [cards, generationBounded],
  );
  const cardTurns = useMemo(() => illustrationTurns(visibleCards), [visibleCards]);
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
  const turns = withIllustrations(conversation.projected(), visibleCards, cardTurns);
  // Insert transient feedback by time without reordering the authoritative import projection.
  for (const { generation, turn } of commandTurns) {
    if (generation !== conversation.generation) continue;
    let index = turns.length;
    while (index > 0 && (turns[index - 1].ts ?? '') > (turn.ts ?? '')) index--;
    turns.splice(index, 0, turn);
  }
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
          turn.id?.startsWith('command:')
            ? { name: 'Burrow', avatar: 'B' }
            : options.participants.find((person) => person.id === turn.metadata?.fromAgentId)
        }
        actionsForTurn={(message) => {
          if (message.role !== 'assistant') return null;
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
        liveProgress={live && active ? fictionThoughtEntries(live.segments, active) : []}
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
      {pendingReceipt && !sending && !loading && (
        <div className="fiction-chat-actions" role="status">
          Send unconfirmed.{' '}
          {pendingReceipt.withFiles
            ? 'Use the same text and files to retry.'
            : 'Send the unchanged message to retry.'}{' '}
          <button
            type="button"
            onClick={() => {
              forgetReceipt(receiptKey, pendingReceipt);
              setError('');
              setReceipt(null);
            }}
          >
            Treat as new message
          </button>
        </div>
      )}
      <ChatComposer
        commandsEnabled={conversation.commandsSupported}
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
        disabled={Boolean(options.disabled)}
        sendDisabled={loading || sending || !conversation.initialized}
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
  modId?: string,
) {
  let id = options.conversationId;
  let telemetry = chatTelemetry(modId, id);
  const reactRoot = createRoot(root, {
    onUncaughtError(error) {
      telemetry.failed();
      if (typeof reportError === 'function') reportError(error);
      else console.error(error);
    },
  });
  const render = (next: FictionChatOptions) => {
    if (id !== next.conversationId) {
      id = next.conversationId;
      telemetry = chatTelemetry(modId, id);
    }
    reactRoot.render(
      <FictionChat key={id} options={next} request={request} telemetry={telemetry} />,
    );
  };
  render(options);
  return { update: render, unmount: () => reactRoot.unmount() };
}
