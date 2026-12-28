import { useGeneralActions } from './GeneralDraft';
import { useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';

import { Field, SettingSection } from './SettingsPrimitives';

type AgentStatus = {
  id: string;
  name: string;
  enabled: boolean;
  generation: string | null;
  answered: number;
  hasAnswers: boolean;
  failed: boolean;
};
type Settings = { enabled: boolean; revision: string; questions: string[]; agents: AgentStatus[] };
const path = '/api/settings/inner-self';

function status(agent: AgentStatus, settings: Settings) {
  const progress = `${agent.answered} of ${settings.questions.length} answered`;
  if (!agent.enabled) return `Agent disabled · ${progress}`;
  if (!settings.enabled) return `Off · ${progress}`;
  if (!settings.questions.length) return 'No questions';
  if (agent.failed) return `Could not finish · ${progress}`;
  return `${agent.answered === settings.questions.length ? 'Sealed' : 'Pending'} · ${progress}`;
}

export function InnerSelf({ overflowTarget }: { overflowTarget?: HTMLElement | null }) {
  const confirm = useConfirm();
  const [snapshot, setSnapshot] = useState<Settings | null>(null);
  const [questions, setQuestions] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState('');
  const dirty = Boolean(
    snapshot &&
      (enabled !== snapshot.enabled ||
        JSON.stringify(questions) !== JSON.stringify(snapshot.questions)),
  );
  const cleaned = questions.map((q) => q.trim()).filter(Boolean);
  const duplicate = new Set(cleaned).size !== cleaned.length;
  const retry = enabled && snapshot?.agents.some((a) => a.failed && a.enabled);
  function restore(saved: Settings) {
    setSnapshot(saved);
    setEnabled(saved.enabled);
    setQuestions(saved.questions);
    setNotice('');
    setError('');
  }
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setBusy(true);
    api<Settings>(path, { signal: controller.signal })
      .then((saved) => {
        if (!controller.signal.aborted) restore(saved);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load Inner Self.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [attempt]);
  async function write() {
    if (!snapshot || busy || duplicate) return false;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const revision = snapshot.revision;
      const saved = await api<Settings>(path, {
        method: 'PUT',
        body: JSON.stringify({ revision, enabled, questions: cleaned }),
      });
      restore(saved);
      setNotice('Saved.');
      return true;
    } catch {
      setError('Could not confirm the change. Reload the saved settings before trying again.');
      return false;
    } finally {
      setBusy(false);
    }
  }
  const actions = useGeneralActions(
    {
      dirty,
      busy,
      save: () => write(),
      discard: () => {
        if (snapshot) restore(snapshot);
      },
    },
    duplicate,
  );
  async function reload() {
    if (
      dirty &&
      !(await confirm({
        title: 'Discard changes?',
        message: 'Reload the saved questionnaire and discard your unsaved changes.',
        confirmLabel: 'Reload',
      }))
    )
      return;
    setAttempt((v) => v + 1);
  }
  const agent = snapshot?.agents.find((a) => a.id === selected);
  const supporting = snapshot && (
    <div className="settings-overflow-content">
      <SettingSection title="Agent status">
        <Field label="Agent">
          <select
            disabled={busy}
            value={agent?.id ?? ''}
            onChange={(e) => {
              setSelected(e.target.value);
              setNotice('');
            }}
          >
            <option value="">Select an agent</option>
            {snapshot.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.id}) · {status(a, snapshot)}
              </option>
            ))}
          </select>
        </Field>
        {agent && <p role="status">{status(agent, snapshot)}</p>}
        <div className="card-actions">
          <button type="button" disabled={busy || dirty} onClick={() => void reload()}>
            Refresh status
          </button>
        </div>
        <p className="hint">To reset one agent’s answers, open Agent details.</p>
        {retry && (
          <p className="hint">
            Check the agent’s model connection, then retry unanswered questions.
          </p>
        )}
      </SettingSection>
    </div>
  );
  return (
    <>
      <SettingSection title="Inner Self">
        {snapshot && (
          <>
            <label className="settings-checkbox-row inner-self-toggle">
              <input
                type="checkbox"
                checked={enabled}
                disabled={busy}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              Enable Inner Self
            </label>
            <p className="hint">
              Each Core agent answers privately using its chat model. Turning this off keeps the
              answers out of new context without deleting them.
            </p>
            {questions.map((question, i) => (
              <div key={i}>
                <Field label={`Question ${i + 1}`}>
                  <textarea
                    className="inner-self-question"
                    rows={2}
                    disabled={busy}
                    value={question}
                    onChange={(e) =>
                      setQuestions(questions.map((q, j) => (j === i ? e.target.value : q)))
                    }
                  />
                </Field>
              </div>
            ))}
            <p className="hint">
              Only new wording prompts an answer. Clear a question to retire it. Restore the same
              wording to reuse its sealed answer.
            </p>
            {duplicate && <p role="alert">Each question must be unique.</p>}
            <div className="card-actions">
              <button
                type="button"
                className="secondary inner-self-add"
                disabled={busy}
                onClick={() => setQuestions([...questions, ''])}
              >
                Add question
              </button>
              {actions}
              {retry && !dirty && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => void write()}
                >
                  Retry unanswered
                </button>
              )}
            </div>
          </>
        )}
        {busy && <p role="status">Working…</p>}
        {notice && !dirty && <p role="status">{notice}</p>}
        {error && (
          <>
            <p role="alert">{error}</p>
            <button type="button" onClick={() => void reload()} disabled={busy}>
              Reload saved settings
            </button>
          </>
        )}
      </SettingSection>
      {overflowTarget ? createPortal(supporting, overflowTarget) : supporting}
    </>
  );
}

export function ResetInnerSelf({ agentId, disabled }: { agentId: string; disabled: boolean }) {
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const lifetime = useRef(false);
  useEffect(() => {
    lifetime.current = true;
    return () => {
      lifetime.current = false;
    };
  }, [lifetime]);
  async function reset() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { agents, revision } = await api<Settings>(path, { cache: 'no-store' });
      if (!lifetime.current) return;
      const agent = agents.find((a) => a.id === agentId);
      if (!agent) throw Error();
      if (!agent.hasAnswers) {
        setNotice('No Inner Self answers to reset.');
        return;
      }
      if (
        !(await confirm({
          title: `Reset ${agent.name}’s Inner Self?`,
          message: `Remove all of ${agent.name} (${agent.id})’s answers, including retired questions. They will answer again when enabled. No other agent or memory is affected.`,
          tone: 'danger',
          confirmLabel: 'Reset Inner Self',
        }))
      )
        return false;

      if (!lifetime.current) return;
      const saved = await api<Settings>(`${path}/reset`, {
        method: 'POST',
        body: JSON.stringify({ revision, agentId, generation: agent.generation }),
      });
      if (!saved.agents.some((a) => a.id === agentId)) throw Error();
      setNotice(`Reset ${agent.name}’s Inner Self.`);
    } catch {
      setError('Could not confirm the reset. Try again to check the latest answers.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        data-agent-immediate
        className="danger"
        disabled={disabled || busy}
        onClick={() => void reset()}
      >
        Reset Inner Self
      </button>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
