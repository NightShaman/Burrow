import { useGeneralActions } from './GeneralDraft';
import { Field } from './SettingsPrimitives';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../app/api';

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
  const [draft, setDraft] = useState<Record<string, Override>>({});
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
    setDraft({});
    setError('');
  };
  const save = async (row: Override) => {
    if (saving.current) return false;
    saving.current = true;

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
      setDraft((current) => {
        const next = { ...current };
        delete next[toolKey(row)];
        return next;
      });
      return true;
    } catch {
      setError(`Could not verify the minimum for ${row.toolName}.`);
      return false;
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const actions = useGeneralActions({
    dirty: Object.keys(draft).length > 0,
    busy,

    save: async () => {
      for (const row of Object.values(draft)) {
        if (!(await save(row))) return false;
      }
      return true;
    },
    discard,
  });
  const control = (connectionId: string | null, toolName: string) => {
    if (!policy) return null;
    const key = toolKey({ connectionId, toolName });
    const value = draft[key]?.effort ?? policy.values.get(key) ?? '';
    return (
      <Field label="Minimum effort">
        <select
          aria-label={`Minimum effort for ${toolName}`}
          disabled={busy}
          value={value}
          onChange={(e) => {
            const effort = e.target.value;
            setDraft((current) => {
              const next = { ...current };
              if (effort === (policy.values.get(key) ?? '')) delete next[key];
              else next[key] = { connectionId, toolName, effort };
              return next;
            });
            setError('');
          }}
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
  const status = (
    <>
      {policy && (
        <div aria-label="Global tool minimums" role="group">
          {actions}
        </div>
      )}
      {error && (
        <div role="alert">
          {error}
          {!policy && (
            <button type="button" onClick={() => setRetry((n) => n + 1)}>
              Reload minimums
            </button>
          )}
        </div>
      )}
      {busy && <p role="status">Saving minimum…</p>}
    </>
  );
  return { control, status, nativeTools: policy?.nativeTools ?? [] };
}
