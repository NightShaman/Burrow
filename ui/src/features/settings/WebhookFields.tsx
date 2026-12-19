import { useEffect, useState } from 'react';
import { api, jsonMutation } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import { useUnsavedChanges } from '../../app/UnsavedChanges';
import { Field } from './SettingsPrimitives';

type Source = { id: string; name: string; secretConfigured: boolean };
export type WebhookDraft = {
  sourceId: string;
  name: string;
  cooldown: string;
  conditions: { path: string; value: string }[];
};
export const blankWebhook = (): WebhookDraft => ({
  sourceId: '',
  name: '',
  cooldown: '',
  conditions: [],
});
export function webhookBody({ name, sourceId, cooldown, conditions }: WebhookDraft) {
  if (!sourceId || !name.trim()) throw Error('Choose a source and enter a watch name.');
  return {
    sourceType: 'webhook',
    sourceId,
    name: name.trim(),
    cooldownSeconds: Number(cooldown),
    conditions: conditions.map(({ path, value }, i) => {
      if (!path.trim()) throw Error(`Enter a path for condition ${i + 1}.`);
      let equals: unknown;
      try {
        equals = JSON.parse(value);
      } catch {
        equals = undefined;
      }
      if (
        !(
          equals === null ||
          typeof equals === 'boolean' ||
          typeof equals === 'string' ||
          Number.isFinite(equals)
        )
      )
        throw Error(`Condition ${i + 1} needs a JSON string, number, boolean or null.`);
      return { path: path.trim(), equals };
    }),
  };
}
const endpoint = '/api/events/sources';
export function useWebhookSources(enabled: boolean) {
  const [sources, setSources] = useState<Source[]>([]);
  const [error, setError] = useState('');
  const [retry, refresh] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const c = new AbortController();
    api<{ ok: boolean; sources: Source[] }>(endpoint, { signal: c.signal })
      .then((r) => {
        if (!r.ok || !Array.isArray(r.sources)) throw Error('Invalid sources response.');
        if (!c.signal.aborted) {
          setSources(r.sources);
          setError('');
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(String(e));
      });
    return () => c.abort();
  }, [enabled, retry]);
  return { sources, setSources, error, reload: () => refresh(retry + 1) };
}
export function WebhookFields({
  directory,
  draft,
  change,
  busy,
}: {
  directory: ReturnType<typeof useWebhookSources>;
  draft: WebhookDraft;
  change: (edit: (d: WebhookDraft) => WebhookDraft) => void;
  busy: boolean;
}) {
  const { sources, setSources, error, reload } = directory;
  const patch = (data: Partial<WebhookDraft>) => change((d) => ({ ...d, ...data }));
  const selected = sources.find((s) => s.id === draft.sourceId);
  return (
    <>
      <div className="schedule-field-pair">
        <Field label="Webhook source">
          <select
            disabled={busy}
            value={draft.sourceId}
            onChange={(e) => patch({ sourceId: e.target.value })}
          >
            <option value="">Choose source…</option>
            {!selected && draft.sourceId && (
              <option value={draft.sourceId}>{draft.sourceId}</option>
            )}
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Watch name">
          <input
            disabled={busy}
            value={draft.name}
            onChange={(e) => patch({ name: e.target.value })}
          />
        </Field>
      </div>
      {error && (
        <p role="alert">
          {error}{' '}
          <button type="button" className="secondary" onClick={reload}>
            Retry
          </button>
        </p>
      )}
      <SourceEditor
        sources={sources}
        onSave={(s) => {
          setSources((prev) => [s, ...prev.filter((x) => x.id !== s.id)]);
          change((d) => (d.sourceId ? d : { ...d, sourceId: s.id }));
        }}
        onRemove={(id) => {
          setSources((prev) => prev.filter((s) => s.id !== id));
          change((d) => (id === d.sourceId ? { ...d, sourceId: '' } : d));
        }}
      />
      <small className="field-hint">
        {draft.conditions.length
          ? 'All conditions must match. Quote text values, e.g. "firing".'
          : 'No conditions: match every event from this source.'}
      </small>
      {draft.conditions.map((row, i) => {
        const edit = (data: Partial<typeof row>) =>
          patch({ conditions: draft.conditions.map((v, j) => (j === i ? { ...v, ...data } : v)) });
        return (
          <div className="webhook-condition" key={i}>
            <Field label="Payload path">
              <input
                disabled={busy}
                placeholder="alerts.0.status"
                value={row.path}
                onChange={(e) => edit({ path: e.target.value })}
              />
            </Field>
            <Field label="Equals (JSON)">
              <input
                disabled={busy}
                value={row.value}
                onChange={(e) => edit({ value: e.target.value })}
              />
            </Field>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              aria-label={`Remove condition ${i + 1}`}
              onClick={() => patch({ conditions: draft.conditions.filter((_, j) => i !== j) })}
            >
              Remove
            </button>
          </div>
        );
      })}
      <div className="setting-actions">
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => patch({ conditions: [...draft.conditions, { path: '', value: '' }] })}
        >
          Add condition
        </button>
      </div>
      <Field label="Cooldown (seconds)">
        <input
          type="number"
          placeholder="Optional"
          disabled={busy}
          value={draft.cooldown}
          onChange={(e) => patch({ cooldown: e.target.value })}
        />
      </Field>
    </>
  );
}
function SourceEditor({
  sources,
  onSave,
  onRemove,
}: {
  sources: Source[];
  onSave: (s: Source) => void;
  onRemove: (id: string) => void;
}) {
  const confirm = useConfirm();
  const [id, select] = useState(''),
    [name, rename] = useState(''),
    [secret, replace] = useState(''),
    [error, fail] = useState(''),
    [busy, lock] = useState(false);
  const current = sources.find((s) => s.id === id);
  function choose(s?: Source) {
    select(s?.id ?? '');
    rename(s?.name ?? '');
    replace('');
    fail('');
  }
  const dirty = Boolean(secret) || name !== (current?.name ?? '');
  async function mutate(remove = false) {
    if (busy) return false;
    if (
      remove &&
      !(await confirm({
        title: 'Delete webhook source?',
        message: `Remove ${current?.name} for all agents?`,
        tone: 'danger',
        confirmLabel: 'Delete source',
      }))
    )
      return false;
    lock(true);
    fail('');
    try {
      if (remove) {
        const r = await api<{ ok: boolean }>(
          `${endpoint}/${encodeURIComponent(id)}`,
          jsonMutation('DELETE'),
        );
        if (!r.ok) throw Error('Source not deleted.');
        onRemove(id);
        choose();
      } else {
        const r = await api<{ ok: boolean; source: Source }>(
          endpoint,
          jsonMutation('POST', {
            ...(id ? { id } : {}),
            name: name.trim(),
            ...(secret ? { secret } : {}),
          }),
        );
        if (!r.ok || !r.source?.id) throw Error('Source not saved.');
        onSave(r.source);
        choose(r.source);
      }
      return true;
    } catch (e) {
      fail(e instanceof Error ? e.message : 'Source update failed.');
      return false;
    } finally {
      lock(false);
    }
  }
  useUnsavedChanges({ busy, dirty, save: () => mutate(), discard: () => choose(current) });
  return (
    <details className="workflow-setup">
      <summary>Manage webhook sources · global</summary>
      <div className="schedule-form">
        <p>
          Send JSON to <code>POST /api/events</code> with{' '}
          <code>Authorization: Bearer &lt;secret&gt;</code>. Sources are shared by all agents.
        </p>
        <Field label="Edit source">
          <select
            value={id}
            disabled={busy || dirty}
            onChange={(e) => choose(sources.find((s) => s.id === e.target.value))}
          >
            <option value="">New source</option>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <div className="schedule-field-pair">
          <Field label="Source name">
            <input disabled={busy} value={name} onChange={(e) => rename(e.target.value)} />
          </Field>
          <Field label="Bearer secret">
            <input
              disabled={busy}
              type="password"
              autoComplete="new-password"
              placeholder={current?.secretConfigured ? 'Leave blank to keep current secret' : ''}
              value={secret}
              onChange={(e) => replace(e.target.value)}
            />
          </Field>
        </div>
        <div className="setting-actions">
          {id && (
            <button
              type="button"
              className="danger"
              disabled={busy || dirty}
              onClick={() => void mutate(true)}
            >
              Delete source
            </button>
          )}
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => choose(current)}
          >
            Discard changes
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !dirty}
            onClick={() => void mutate()}
          >
            Save source
          </button>
        </div>
        {error && (
          <p role="alert" className="settings-request-error">
            {error}
          </p>
        )}
      </div>
    </details>
  );
}
