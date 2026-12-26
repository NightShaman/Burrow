import { Field } from './SettingsPrimitives';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../app/api';
import { useUnsavedChanges } from '../../app/UnsavedChanges';

type Tool = { connectionId: string | null; toolName: string };
type Override = Tool & { effort: string };
type Policy = { ok: boolean; nativeTools: string[]; efforts: string[]; overrides: Override[] };
const path = '/api/settings/tool-reasoning';
const toolKey = ({ connectionId, toolName }: Tool) => JSON.stringify([connectionId, toolName]);
function readPolicy(data: Policy) {
  if (
    data?.ok !== true ||
    !Array.isArray(data.nativeTools) ||
    !Array.isArray(data.efforts) ||
    !Array.isArray(data.overrides)
  )
    throw new Error('Invalid tool reasoning settings.');
  return { ...data, values: new Map(data.overrides.map((row) => [toolKey(row), row.effort])) };
}
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// Global settings, independent of the selected agent's grant transaction.
export function useToolReasoning() {
  const [policy, setPolicy] = useState<ReturnType<typeof readPolicy>>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState<Override>();
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    api<Policy>(path, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setPolicy(readPolicy(data));
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load global tool minimums.');
      });
    return () => controller.abort();
  }, [retry]);
  const discard = () => {
    setDraft(undefined);
    setError('');
  };
  const save = async (row: Override) => {
    if (saving.current) return false;
    saving.current = true;
    setDraft(row);
    setBusy(true);
    setError('');
    try {
      const updated = readPolicy(
        await api<Policy>(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...row, effort: row.effort || null }),
        }),
      );
      if ((updated.values.get(toolKey(row)) ?? '') !== row.effort)
        throw new Error('Minimum not acknowledged.');
      setPolicy(updated);
      setDraft(undefined);
      return true;
    } catch {
      setError(`Could not verify the minimum for ${row.toolName}.`);
      return false;
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  useUnsavedChanges({
    dirty: !!draft,
    busy,
    resumeAfterAutosave: true,
    save: () => (draft ? save(draft) : Promise.resolve(true)),
    discard,
  });
  const control = (connectionId: string | null, toolName: string) => {
    if (!policy) return null;
    const key = toolKey({ connectionId, toolName });
    const value = draft && key === toolKey(draft) ? draft.effort : (policy.values.get(key) ?? '');
    return (
      <Field label="Minimum effort">
        <select
          aria-label={`Minimum effort for ${toolName}`}
          disabled={!!draft}
          value={value}
          onChange={(e) => void save({ connectionId, toolName, effort: e.target.value })}
        >
          <option value="">Inherit · {connectionId === null ? 'None' : 'Medium'}</option>
          {policy.efforts.map((e) => (
            <option key={e} value={e}>
              {title(e)}
            </option>
          ))}
        </select>
      </Field>
    );
  };
  const status = error ? (
    <div role="alert" className="settings-request-error">
      {error}{' '}
      {draft ? (
        <>
          <button type="button" className="secondary" onClick={() => void save(draft)}>
            Retry minimum
          </button>
          <button type="button" className="secondary" onClick={discard}>
            Discard minimum change
          </button>
        </>
      ) : (
        <button type="button" className="secondary" onClick={() => setRetry((n) => n + 1)}>
          Reload minimums
        </button>
      )}
    </div>
  ) : !policy || draft ? (
    <p role="status">{draft ? 'Saving minimum…' : 'Loading minimums…'}</p>
  ) : null;
  return { control, status, nativeTools: policy?.nativeTools ?? [] };
}
