import { useEffect, useRef, useState } from 'react';
import { AccessibleModal } from '../../app/AccessibleModal';
import { api, jsonMutation } from '../../app/api';
import { secureUuid } from '../../app/secureUuid';
import './broadcast.css';

const endpoint = '/api/operator/broadcast';
type Recipient = { id: string; name: string; kind: 'agent' | 'resident' };
const audiences = ['Everyone', 'Agents', 'Residents', 'Individuals'] as const;
type Audience = (typeof audiences)[number];
type Result = { id: string; ok: boolean; error?: string };

export function OperatorBroadcast() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="broadcast-trigger"
        aria-label="Broadcast"
        title="Broadcast"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <svg
          aria-hidden="true"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M3 9h5l10-5v16L8 15H3z M8 9v6l2 6H6l-2-6 M21 9q2 3 0 6" />
        </svg>
        <span>Broadcast</span>
      </button>
      {open && <BroadcastDialog close={() => setOpen(false)} />}
    </>
  );
}
function BroadcastDialog({ close }: { close: () => void }) {
  const [people, setPeople] = useState<Recipient[]>();
  const [attempt, reload] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [audience, setAudience] = useState<Audience>();
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'message' | 'announcement'>('message');
  const [message, setMessage] = useState('');
  const pending = useRef<{
    sendId: string;
    mode: typeof mode;
    text: string;
    recipients: Set<string>;
  } | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setLoadError(false);
    api<{ recipients: Recipient[] }>(`${endpoint}/recipients`, { signal: controller.signal })
      .then(({ recipients }) => {
        if (!Array.isArray(recipients)) throw new Error();
        setPeople(recipients);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError(true);
      });
    return () => controller.abort();
  }, [attempt]);
  const visible = people?.filter((r) =>
    `${r.name} ${r.id}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  function choose(value: Audience) {
    if (value === audience) return;
    setAudience(value);
    setQuery('');
    setNotice('');
    if (value === 'Individuals') {
      if (audience) setSelected([]);
      return;
    }
    const kind = value === 'Agents' ? 'agent' : 'resident';
    setSelected(
      (people ?? []).filter((r) => value === 'Everyone' || r.kind === kind).map((r) => r.id),
    );
  }
  async function send() {
    if (sending || !message.trim() || !selected.length) return;
    setSending(true);
    setNotice('');
    try {
      // Retain the original audience across uncertain responses and subset retries.
      const prior = pending.current;
      const intent =
        prior &&
        prior.mode === mode &&
        prior.text === message &&
        selected.every((id) => prior.recipients.has(id))
          ? prior
          : { sendId: secureUuid(), mode, text: message, recipients: new Set(selected) };
      pending.current = intent;
      const { results } = await api<{ results: Result[] }>(
        endpoint,
        jsonMutation('POST', { recipientIds: selected, message, mode, sendId: intent.sendId }),
      );
      const byId = new Map(results.map((r) => [r.id, r]));
      const remaining = selected.filter((id) => byId.get(id)?.ok !== true);
      setSelected(remaining);
      if (!remaining.length || audience !== 'Individuals') setAudience(undefined);
      setQuery('');
      if (!remaining.length) {
        pending.current = null;
        setMessage('');
      }
      const failures = remaining.map(
        (id) =>
          `${people?.find((r) => r.id === id)?.name ?? id}: ${byId.get(id)?.error || 'Delivery not confirmed'}`,
      );
      setNotice(
        [`Sent to ${selected.length - remaining.length} of ${selected.length}.`, ...failures].join(
          ' ',
        ),
      );
    } catch {
      setNotice('Delivery not confirmed. Check private chats before resending.');
    } finally {
      setSending(false);
    }
  }
  return (
    <AccessibleModal
      role="dialog"
      className="broadcast-dialog"
      aria-labelledby="broadcast-title"
      onClose={() => {
        if (!sending) close();
      }}
    >
      <header className="decisions-heading">
        <h2 id="broadcast-title">Broadcast</h2>
        <button
          type="button"
          className="decisions-close"
          aria-label="Close Broadcast"
          disabled={sending}
          onClick={close}
        >
          ×
        </button>
      </header>
      <fieldset disabled={sending} className="broadcast-fields">
        <strong>Recipients</strong>
        <div className="broadcast-row" role="group" aria-label="Recipients">
          {audiences.map((label) =>
            label === 'Residents' && !people?.some((r) => r.kind === 'resident') ? null : (
              <button
                key={label}
                className="secondary"
                disabled={!people}
                aria-pressed={audience === label}
                onClick={() => choose(label)}
              >
                {label}
              </button>
            ),
          )}
        </div>
        {loadError ? (
          <span role="alert">
            Could not load recipients.{' '}
            <button className="secondary" onClick={() => reload(attempt + 1)}>
              Retry
            </button>
          </span>
        ) : !visible ? (
          'Loading recipients…'
        ) : audience === 'Individuals' ? (
          <>
            <div className="broadcast-search">
              <input
                type="search"
                aria-label="Search recipients"
                placeholder="Search by name or ID"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button className="secondary" onClick={() => setSelected([])}>
                Clear
              </button>
            </div>
            <div className="broadcast-list">
              {!visible.length
                ? 'No recipients found'
                : visible.map(({ id, name, kind }) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        checked={selected.includes(id)}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked ? [...selected, id] : selected.filter((x) => x !== id),
                          )
                        }
                      />
                      <span>
                        {name} <small>{id}</small>
                      </span>
                      <small>{kind}</small>
                    </label>
                  ))}
            </div>
          </>
        ) : null}
        <div className="broadcast-row">
          {(['message', 'announcement'] as const).map((value) => (
            <label key={value}>
              <input
                type="radio"
                name="broadcast-mode"
                checked={mode === value}
                onChange={() => setMode(value)}
              />
              {value === 'message' ? 'Message' : 'Announcement'}
            </label>
          ))}
        </div>
        <small>
          {mode === 'message'
            ? 'Wakes recipients. Replies arrive in private chats.'
            : 'Posts to private chats without waking recipients.'}
        </small>
        <textarea
          rows={4}
          aria-label="Broadcast text"
          placeholder="Write your message…"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
        />
      </fieldset>
      <footer className="broadcast-row">
        <span role="status">{notice}</span>
        <button
          className="primary"
          disabled={sending || !message.trim() || !selected.length}
          onClick={send}
        >
          {sending ? 'Sending…' : `Send to ${selected.length}`}
        </button>
      </footer>
    </AccessibleModal>
  );
}
