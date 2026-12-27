import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import { useUnsavedChanges } from '../../app/UnsavedChanges';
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
  async function write(agent?: AgentStatus) {
    if (!snapshot || busy || duplicate) return false;
    if (
      agent &&
      !(await confirm({
        title: `Reset ${agent.name}’s Inner Self?`,
        message: `Remove all of ${agent.name} (${agent.id})’s answers, including retired questions. They will answer again when enabled. No other agent or memory is affected.`,
        tone: 'danger',
        confirmLabel: 'Reset Inner Self',
      }))
    )
      return false;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const revision = snapshot.revision;
      const saved = await api<Settings>(agent ? `${path}/reset` : path, {
        method: agent ? 'POST' : 'PUT',
        body: JSON.stringify(
          agent
            ? { revision, agentId: agent.id, generation: agent.generation }
            : { revision, enabled, questions: cleaned },
        ),
      });
      restore(saved);
      setNotice(agent ? `Reset ${agent.name}’s Inner Self.` : 'Saved.');
      return true;
    } catch {
      setError('Could not confirm the change. Reload the saved settings before trying again.');
      return false;
    } finally {
      setBusy(false);
    }
  }
  useUnsavedChanges({
    dirty,
    busy,
    save: () => write(),
    discard: () => {
      if (snapshot) restore(snapshot);
    },
  });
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
          <button
            type="button"
            className="danger"
            disabled={busy || dirty || !agent?.hasAnswers}
            onClick={() => agent && void write(agent)}
          >
            Reset Inner Self
          </button>
        </div>
        <p className="hint">
          Reset clears every answer for the selected agent only. It leaves memories intact.
        </p>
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
            <label className="settings-checkbox-row">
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
                disabled={busy}
                onClick={() => setQuestions([...questions, ''])}
              >
                Add question
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || duplicate || (!dirty && !retry)}
                onClick={() => void write()}
              >
                {retry && !dirty ? 'Retry unanswered' : 'Save Inner Self'}
              </button>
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
