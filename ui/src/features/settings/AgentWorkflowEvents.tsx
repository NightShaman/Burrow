import {
  useWebhookSources,
  WebhookFields,
  blankWebhook,
  webhookBody,
  type WebhookDraft,
} from './WebhookFields';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, jsonMutation } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import { useUnsavedChanges, useUnsavedNavigation } from '../../app/UnsavedChanges';
import { Field, SettingSection } from './SettingsPrimitives';
import { WorkflowReceiverSettings } from './WorkflowReceiverSettings';
import './workflowEvents.css';

export type WorkflowWatch = {
  id: string;

  agentId: string;
  sessionId: string;
  instruction: string;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
} & (
  | { sourceType?: 'github'; repository: string; workflow: string }
  | {
      sourceType: 'webhook';
      sourceId: string;
      sourceName?: string;
      name: string;
      conditions: { path: string; equals: string | number | boolean | null }[];
      cooldownSeconds?: number;
    }
);
type Draft = { repository: string; workflow: string; webhook?: WebhookDraft } & Pick<
  WorkflowWatch,
  'sessionId' | 'instruction' | 'enabled'
>;
const emptyDraft = (): Draft => ({
  repository: '',
  workflow: '',
  sessionId: 'ci-releases',
  instruction: '',
  enabled: false,
});
const draftFor = (w: WorkflowWatch): Draft => ({
  ...emptyDraft(),
  sessionId: w.sessionId,
  instruction: w.instruction,
  enabled: w.enabled,
  ...(w.sourceType === 'webhook'
    ? {
        webhook: {
          name: w.name,
          sourceId: w.sourceId,
          cooldown: String(w.cooldownSeconds ?? ''),
          conditions: w.conditions.map((c) => ({ path: c.path, value: JSON.stringify(c.equals) })),
        },
      }
    : { repository: w.repository, workflow: w.workflow }),
});
const title = (w: WorkflowWatch) => (w.sourceType === 'webhook' ? w.name : w.workflow);
const message = (cause: unknown) => (cause instanceof Error ? cause.message : 'Request failed.');
export function AgentWorkflowEvents({
  agentId,
  overflowTarget,
}: {
  agentId: string;
  overflowTarget?: HTMLElement | null;
}) {
  const resourceId = agentId.includes('::') ? agentId.slice(agentId.indexOf('::') + 2) : agentId;
  // Keying the inner editor gives every destination its own request lifetime.
  return <WorkflowEditor key={resourceId} agentId={resourceId} overflowTarget={overflowTarget} />;
}
function WorkflowEditor({
  agentId,
  overflowTarget,
}: {
  agentId: string;
  overflowTarget?: HTMLElement | null;
}) {
  const confirm = useConfirm();
  const navigate = useUnsavedNavigation();
  const [watches, setWatches] = useState<WorkflowWatch[]>([]);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const directory = useWebhookSources(
    Boolean(draft.webhook) || watches.some((w) => w.sourceType === 'webhook'),
  );
  const origin = (w: WorkflowWatch) =>
    w.sourceType === 'webhook'
      ? directory.sources.find((s) => s.id === w.sourceId)?.name || w.sourceName || w.sourceId
      : w.repository;
  const [baseline, setBaseline] = useState<Draft>(emptyDraft);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [watchError, setWatchError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const lifetime = useRef(new AbortController());
  const lock = useRef(false);
  const firstInput = useRef<HTMLInputElement>(null);
  const loadWatches = async () => {
    const { signal } = lifetime.current;
    try {
      const result = await api<{ ok: boolean; watches: WorkflowWatch[] }>('/api/events/watches', {
        signal,
      });
      if (!result.ok || !Array.isArray(result.watches))
        throw new Error('Invalid watches response.');
      if (!signal.aborted) {
        setWatches(result.watches.filter((watch) => watch.agentId === agentId));
        setWatchError('');
      }
    } catch (cause) {
      if (!signal.aborted) setWatchError(`Could not load watches: ${message(cause)}`);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  };
  useEffect(() => {
    lifetime.current = new AbortController();
    void loadWatches();
    return () => lifetime.current.abort();
  }, []);
  const choose = (watch?: WorkflowWatch) => {
    const next = watch
      ? draftFor(watch)
      : draft.webhook
        ? { ...emptyDraft(), webhook: blankWebhook(), sessionId: 'default' }
        : emptyDraft();
    setDraft(next);
    setBaseline(next);
    setEditingId(watch?.id ?? null);
    setError('');
    setNotice('');
    firstInput.current?.focus();
  };
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((previous) => ({ ...previous, [key]: value }));
  const post = async (value: Draft, id?: string | null) => {
    const { webhook, repository, workflow, ...common } = value;
    const fields = webhook ? webhookBody(webhook) : { repository, workflow };
    const result = await api<{ ok: boolean; watch: WorkflowWatch }>(
      '/api/events/watches',
      jsonMutation('POST', { ...common, ...fields, ...(id ? { id } : {}), agentId }),
    );
    if (!result.ok || !result.watch?.id) throw new Error('Watch was not saved.');
    return result.watch;
  };
  const save = async (): Promise<boolean> => {
    if (lock.current || loading || watchError) return false;
    if (
      (!draft.webhook &&
        (!/^[^/\s]+\/[^/\s]+$/.test(draft.repository.trim()) || !draft.workflow.trim())) ||
      !draft.sessionId.trim() ||
      !draft.instruction.trim()
    ) {
      setError(
        draft.webhook
          ? 'Enter a destination session and an instruction.'
          : 'Enter owner/repo, the exact workflow name, a destination session, and an instruction.',
      );
      return false;
    }
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const watch = await post(
        {
          ...draft,
          repository: draft.repository.trim(),
          workflow: draft.workflow.trim(),
          sessionId: draft.sessionId.trim(),
          instruction: draft.instruction.trim(),
        },
        editingId,
      );
      if (lifetime.current.signal.aborted) return false;
      setWatches((items) => [watch, ...items.filter((item) => item.id !== watch.id)]);
      const next = draftFor(watch);
      setDraft(next);
      setBaseline(next);
      setEditingId(watch.id);
      setNotice('Watch saved.');
      return true;
    } catch (cause) {
      if (!lifetime.current.signal.aborted) setError(`Could not save watch: ${message(cause)}`);
      return false;
    } finally {
      lock.current = false;
      if (!lifetime.current.signal.aborted) setBusy(false);
    }
  };
  useUnsavedChanges({
    dirty: JSON.stringify(draft) !== JSON.stringify(baseline),
    busy,
    save,
    discard: () => setDraft(baseline),
  });
  const toggle = async (watch: WorkflowWatch) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await post({ ...draftFor(watch), enabled: !watch.enabled }, watch.id);
      if (lifetime.current.signal.aborted) return;
      setWatches((items) => items.map((item) => (item.id === saved.id ? saved : item)));
      if (editingId === saved.id) {
        setDraft(draftFor(saved));
        setBaseline(draftFor(saved));
      }
      setNotice(saved.enabled ? 'Watch enabled.' : 'Watch disabled.');
    } catch (cause) {
      if (!lifetime.current.signal.aborted) setError(`Could not update watch: ${message(cause)}`);
    } finally {
      lock.current = false;
      if (!lifetime.current.signal.aborted) setBusy(false);
    }
  };
  const remove = async (watch: WorkflowWatch) => {
    if (
      lock.current ||
      !(await confirm({
        title: 'Delete workflow watch?',
        message: `Stop watching ${origin(watch)} · ${title(watch)}? Recent events are retained.`,
        confirmLabel: 'Delete watch',
        tone: 'danger',
      })) ||
      lifetime.current.signal.aborted
    )
      return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ ok: boolean }>(
        `/api/events/watches/${encodeURIComponent(watch.id)}`,
        jsonMutation('DELETE'),
      );
      if (!result.ok) throw new Error('Watch was not deleted.');
      if (lifetime.current.signal.aborted) return;
      setWatches((items) => items.filter((item) => item.id !== watch.id));
      if (editingId === watch.id) choose();
      setNotice('Watch deleted.');
    } catch (cause) {
      if (!lifetime.current.signal.aborted) setError(`Could not delete watch: ${message(cause)}`);
    } finally {
      lock.current = false;
      if (!lifetime.current.signal.aborted) setBusy(false);
    }
  };
  const inventory = (
    <>
      <SettingSection title="Saved watches">
        {loading ? (
          <p role="status">Loading watches…</p>
        ) : watchError ? (
          <p className="settings-request-error" role="alert">
            {watchError}{' '}
            <button type="button" className="secondary" onClick={() => void loadWatches()}>
              Retry
            </button>
          </p>
        ) : watches.length ? (
          <div className="schedule-list">
            {watches.map((watch) => (
              <article className="schedule-card workflow-watch" key={watch.id}>
                <button
                  type="button"
                  className="schedule-card-select schedule-card-details"
                  aria-pressed={editingId === watch.id}
                  disabled={busy}
                  onClick={() => navigate(() => choose(watch))}
                >
                  <strong>{title(watch)}</strong>
                  <small>{origin(watch)}</small>
                  <small>
                    {watch.enabled ? 'Enabled' : 'Disabled'} · {watch.sessionId}
                  </small>
                </button>
                <div className="schedule-card-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => navigate(() => void toggle(watch))}
                  >
                    {watch.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    onClick={() => navigate(() => void remove(watch))}
                  >
                    Delete
                  </button>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <p className="settings-empty">No watches for this agent.</p>
        )}
      </SettingSection>
    </>
  );
  return (
    <>
      <SettingSection title="Workflow events">
        <div className="schedule-form">
          <Field label="Event type">
            <select
              disabled={busy}
              value={draft.webhook ? 'webhook' : 'github'}
              onChange={(e) => {
                const webhook = e.target.value === 'webhook';
                navigate(() => {
                  const next = {
                    ...emptyDraft(),
                    ...(webhook ? { webhook: blankWebhook(), sessionId: 'default' } : {}),
                  };
                  setEditingId(null);
                  setDraft(next);
                  setBaseline(next);
                  setError('');
                  setNotice('');
                });
              }}
            >
              <option value="github">GitHub workflow completion</option>
              <option value="webhook">Webhook</option>
            </select>
          </Field>
          {draft.webhook ? (
            <WebhookFields
              directory={directory}
              busy={busy}
              draft={draft.webhook}
              change={(edit) =>
                setDraft((d) => (d.webhook ? { ...d, webhook: edit(d.webhook) } : d))
              }
            />
          ) : (
            <div className="schedule-field-pair">
              <Field label="Repository">
                <input
                  ref={firstInput}
                  value={draft.repository}
                  onChange={(event) => update('repository', event.target.value)}
                  placeholder="owner/repo"
                  disabled={busy}
                />
              </Field>
              <Field label="Workflow name">
                <input
                  value={draft.workflow}
                  onChange={(event) => update('workflow', event.target.value)}
                  placeholder="CI"
                  disabled={busy}
                />
                <small className="field-hint">Exact GitHub workflow name, not the filename.</small>
              </Field>
            </div>
          )}
          <Field label="Destination session">
            <input
              value={draft.sessionId}
              onChange={(event) => update('sessionId', event.target.value)}
              disabled={busy}
            />
          </Field>
          <Field label="Instruction">
            <textarea
              rows={4}
              value={draft.instruction}
              onChange={(event) => update('instruction', event.target.value)}
              placeholder={
                draft.webhook
                  ? 'Respond to the incoming event…'
                  : 'Inspect the completed run and report the result…'
              }
              disabled={busy}
            />
          </Field>
          <div className="schedule-footer">
            <label className="schedule-enabled">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) => update('enabled', event.target.checked)}
                disabled={busy}
              />
              <span>Enabled</span>
            </label>
            <div className="setting-actions">
              <button
                type="button"
                className="secondary"
                onClick={() => navigate(() => choose())}
                disabled={busy}
              >
                {editingId ? 'New watch' : 'Clear'}
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void save()}
                disabled={busy || loading || Boolean(watchError)}
              >
                {busy ? 'Saving…' : editingId ? 'Save watch' : 'Add watch'}
              </button>
            </div>
          </div>
        </div>
        {error && (
          <p className="settings-request-error" role="alert">
            {error}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        {!draft.webhook && (
          <details className="workflow-setup">
            <summary>GitHub webhook setup</summary>
            <p>
              Point a GitHub repository webhook at <code>/api/events/github</code>, select{' '}
              <code>workflow_run</code> events, and use JSON payloads. Use the same secret
              configured in the global receiver above. Burrow verifies each delivery signature; the
              secret is never returned to this form.
            </p>
            <p>
              GitHub conclusion describes the workflow. Burrow handling describes the agent work it
              triggered. Open the destination session for existing live activity and conversation
              history.
            </p>
          </details>
        )}
      </SettingSection>
      <div hidden={Boolean(draft.webhook)}>
        <WorkflowReceiverSettings />
      </div>
      {overflowTarget
        ? createPortal(<div className="settings-overflow-content">{inventory}</div>, overflowTarget)
        : inventory}
    </>
  );
}
