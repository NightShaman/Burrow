import { useCallback, useId, useEffect, useRef, useState, type FormEvent } from 'react';
import { AccessibleModal } from '../../app/AccessibleModal';
import { answerDecision, type DecisionReply, type OperatorDecision } from './operatorDecisionsApi';
import { useDecisionEvents, useDecisionPages } from './useOperatorDecisions';
import './operator-decisions.css';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function timestamp(value: string) {
  const time = new Date(value);
  return (
    <time dateTime={value}>{Number.isNaN(time.valueOf()) ? value : dateFormat.format(time)}</time>
  );
}

type AnswerDraft = { choice: number | 'custom' | null; text: string };

function AnswerForm({
  decision,
  submitting,
  failure,
  onSubmit,
  draft,
  onDraftChange,
}: {
  decision: OperatorDecision;
  submitting: boolean;
  failure?: string;
  onSubmit: (reply: DecisionReply) => void;
  draft: AnswerDraft;
  onDraftChange: (draft: AnswerDraft) => void;
}) {
  const { choice, text } = draft;
  const reply =
    typeof choice === 'number'
      ? { optionIndex: choice }
      : choice === 'custom' && text.trim()
        ? { text }
        : null;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (reply && !submitting) onSubmit(reply);
  };
  return (
    <form onSubmit={submit} className="decisions-answer">
      <fieldset disabled={submitting}>
        <legend>{decision.options.length ? 'Choose an answer' : 'Answer'}</legend>
        {decision.options.map((option, index) => (
          <label className="decisions-choice" key={index}>
            <input
              type="radio"
              name="decision-choice"
              checked={choice === index}
              onChange={() => onDraftChange({ choice: index, text })}
            />
            <span>{option}</span>
          </label>
        ))}
        {decision.options.length > 0 && (
          <label className="decisions-choice">
            <input
              type="radio"
              name="decision-choice"
              checked={choice === 'custom'}
              onChange={() => onDraftChange({ choice: 'custom', text })}
            />
            <span>Write a custom answer</span>
          </label>
        )}
        {choice === 'custom' && (
          <textarea
            aria-label="Custom answer"
            rows={4}
            value={text}
            onChange={(event) => onDraftChange({ choice, text: event.target.value })}
          />
        )}
      </fieldset>
      {failure && (
        <p className="decisions-error" role="alert">
          {failure}
        </p>
      )}
      <button type="submit" className="primary" disabled={!reply || submitting}>
        {submitting ? 'Sending…' : 'Send answer'}
      </button>
    </form>
  );
}

type Agents = ReadonlyArray<{ id: string; name: string }>;
function DecisionDetail({
  decision,
  agent,
  children,
}: {
  decision: OperatorDecision;
  agent: string | null;
  children?: React.ReactNode;
}) {
  const questionId = useId();
  const source = [
    ['Agent', agent],
    ['Mod', decision.modId],
    ['Project', decision.projectName ?? decision.projectId],
    ['Work reference', decision.workRef],
    ['Task ID', decision.taskId],
    ['Session ID', decision.sessionId],
    ['Run ID', decision.runId],
  ].filter(([, value]) => value);
  return (
    <article className="decisions-detail" aria-labelledby={questionId}>
      <div className="decisions-requested">Requested {timestamp(decision.createdAt)}</div>
      <h3 id={questionId}>{decision.question}</h3>
      {source.length > 0 && (
        <dl className="decisions-source">
          {source.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {decision.context && (
        <section className="decisions-detail-section">
          <h4>Context</h4>
          <p>{decision.context}</p>
        </section>
      )}
      {decision.recommendation && (
        <section className="decisions-detail-section decisions-recommendation">
          <h4>Recommendation</h4>
          <p>{decision.recommendation}</p>
        </section>
      )}
      {decision.status === 'answered' ? (
        <>
          {decision.options.length > 0 && (
            <section className="decisions-detail-section">
              <h4>Offered options</h4>
              <ol>
                {decision.options.map((option, index) => (
                  <li key={index}>{option}</li>
                ))}
              </ol>
            </section>
          )}
          {decision.answer && (
            <section className="decisions-detail-section decisions-recorded">
              <h4>Recorded answer</h4>
              <p>{decision.answer.text}</p>
              <div className="decisions-requested">
                {decision.answer.answeredBy} · {timestamp(decision.answer.answeredAt)}
              </div>
            </section>
          )}
        </>
      ) : (
        children
      )}
    </article>
  );
}

export function OperatorDecisions({ agents }: { agents: Agents }) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const [settled, setSettled] = useState<string[]>([]);
  const [drafts, setDrafts] = useState(() => new Map<string, AnswerDraft>());
  const [sendingId, setSendingId] = useState<string | null>(null);
  const sending = useRef(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const refresh = useCallback(() => setRevision((prev) => prev + 1), []);
  // The persistent inbox owns the only SSE connection, even while Archive is open.
  const invalidate = useCallback(() => {
    refresh();
    window.dispatchEvent(new Event('burrow:decisions-changed'));
  }, [refresh]);
  useDecisionEvents(invalidate);
  const pending = useDecisionPages('pending', true, revision);
  const close = () => setOpen(false);
  useEffect(() => {
    if (!open) return;
    // The existing authentication overlay must be able to receive focus.
    window.addEventListener('burrow:auth-required', close);
    return () => window.removeEventListener('burrow:auth-required', close);
  }, [open]);

  const rows =
    pending.page?.decisions.filter(
      (row) => row.status === 'pending' && !settled.includes(row.id),
    ) ?? [];
  const selected = rows.find((row) => row.id === selectedId) ?? rows[0];
  const visibleId = selected?.id;
  useEffect(() => {
    // Pin the visible question so a new request at the top does not replace an in-progress answer.
    if (open && visibleId !== undefined && visibleId !== selectedId) setSelectedId(visibleId);
  }, [open, visibleId, selectedId]);
  const count = pending.page
    ? Math.max(
        0,
        pending.page.pendingCount -
          pending.page.decisions.filter((row) => settled.includes(row.id)).length,
      )
    : null;
  async function send(id: string, reply: DecisionReply) {
    if (sending.current) return;
    sending.current = true;
    setSendingId(id);
    setFailure(null);
    setNotice('');
    let completed = false;
    try {
      await answerDecision(id, reply);
      completed = true;
      setNotice('Answer recorded.');
    } catch (error) {
      if ((error as { status?: number } | null)?.status === 409) {
        completed = true;
        setNotice('This decision is no longer pending.');
      } else {
        setFailure({ id, message: 'Could not send your answer. Try again.' });
      }
    } finally {
      if (completed) {
        if (
          document.activeElement === document.body ||
          document.activeElement?.closest('.decisions-answer')
        )
          closeButton.current?.focus();
        setDrafts((previous) => {
          const next = new Map(previous);
          next.delete(id);
          return next;
        });
        setSettled((ids) => [...ids, id]);
        invalidate();
      }
      sending.current = false;
      setSendingId(null);
    }
  }
  return (
    <>
      <button
        type="button"
        className="decisions-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={count === null ? 'Operator Decisions' : `Operator Decisions, ${count} pending`}
        onClick={() => {
          setSelectedId(null);
          setNotice('');
          refresh();
          setOpen(true);
        }}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 5h16v11H9l-5 4V5Z M9 9l2 2 4-4" />
        </svg>
        <span className="decisions-trigger-label">Decisions</span>
        {count !== null && (
          <span className="decisions-count" data-pending={count > 0}>
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>
      {open && (
        <AccessibleModal
          className="decisions-dialog"
          role="dialog"
          aria-labelledby="decisions-title"
          onClose={close}
        >
          <header className="decisions-heading">
            <h2 id="decisions-title">Operator Decisions</h2>
            <button
              type="button"
              ref={closeButton}
              className="decisions-close"
              aria-label="Close Operator Decisions"
              onClick={close}
            >
              ×
            </button>
          </header>
          <div className="decisions-toolbar">
            <strong>
              Inbox{' '}
              {count !== null && (
                <span className="decisions-count" data-pending={count > 0}>
                  {count}
                </span>
              )}
            </strong>
            <p className="decisions-notice" role="status">
              {notice}
            </p>
          </div>
          <DecisionList
            inbox
            agents={agents}
            rows={rows}
            selected={selected}
            current={pending}
            refresh={refresh}
            onSelect={(id) => {
              setSelectedId(id);
              setNotice('');
            }}
          >
            {selected && (
              <AnswerForm
                decision={selected}
                submitting={sendingId !== null}
                failure={failure?.id === selected.id ? failure.message : undefined}
                draft={
                  drafts.get(selected.id) ?? {
                    choice: selected.options.length ? null : 'custom',
                    text: '',
                  }
                }
                onDraftChange={(draft) =>
                  setDrafts((previous) => new Map(previous).set(selected.id, draft))
                }
                onSubmit={(reply) => void send(selected.id, reply)}
              />
            )}
          </DecisionList>
        </AccessibleModal>
      )}
    </>
  );
}

function DecisionList({
  agents,
  rows,
  selected,
  current,
  refresh,
  onSelect,
  inbox = false,
  children,
}: {
  agents: Agents;
  rows: OperatorDecision[];
  selected?: OperatorDecision;
  current: ReturnType<typeof useDecisionPages>;
  refresh: () => void;
  onSelect: (id: string) => void;
  inbox?: boolean;
  children?: React.ReactNode;
}) {
  const agentName = (row: OperatorDecision) =>
    agents.find((agent) => agent.id === row.agentId)?.name ?? row.agentId;
  return (
    <>
      {current.failed && (
        <div className="decisions-load-error">
          <span role="alert">Could not load {inbox ? 'the inbox' : 'decision history'}.</span>
          <button type="button" className="secondary" onClick={refresh}>
            Retry
          </button>
        </div>
      )}
      {selected ? (
        <div className="decisions-body">
          <div className="decisions-queue">
            <ul aria-label={inbox ? 'Pending decisions' : 'Answered decisions'}>
              {rows.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    aria-current={row.id === selected.id || undefined}
                    onClick={() => {
                      onSelect(row.id);
                    }}
                  >
                    <span className="decisions-queue-source">
                      {agentName(row) ?? row.modId ?? 'Unknown source'}
                    </span>
                    <span className="decisions-queue-question">{row.question}</span>
                  </button>
                </li>
              ))}
            </ul>
            {current.page?.nextCursor !== null && (
              <button
                type="button"
                className="secondary decisions-more"
                disabled={current.loading}
                onClick={current.loadMore}
              >
                {current.loading ? 'Loading…' : 'Load more'}
              </button>
            )}
          </div>
          <DecisionDetail key={selected.id} decision={selected} agent={agentName(selected)}>
            {children}
          </DecisionDetail>
        </div>
      ) : (
        <div className="decisions-empty" role="status">
          {current.loading
            ? 'Loading decisions…'
            : current.failed
              ? null
              : inbox
                ? 'No pending decisions.'
                : 'No answered decisions yet.'}
        </div>
      )}
    </>
  );
}

export function DecisionHistory({ agents }: { agents: Agents }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((prev) => prev + 1), []);
  useEffect(() => {
    window.addEventListener('burrow:decisions-changed', refresh);
    return () => window.removeEventListener('burrow:decisions-changed', refresh);
  }, [refresh]);
  const history = useDecisionPages('answered', true, revision);
  const rows = history.page?.decisions.filter((row) => row.status === 'answered') ?? [];
  const selected = rows.find((row) => row.id === selectedId) ?? rows[0];
  return (
    <section className="decisions-history" aria-label="Decision history">
      <header className="decisions-heading">
        <h2>Answered decisions</h2>
      </header>
      <DecisionList
        agents={agents}
        rows={rows}
        selected={selected}
        current={history}
        refresh={refresh}
        onSelect={setSelectedId}
      />
    </section>
  );
}
