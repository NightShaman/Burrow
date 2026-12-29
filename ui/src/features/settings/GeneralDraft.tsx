import { useSharedSettingsActions } from './SettingsDrafts';
import './GeneralDraft.css';
import { useState, type SetStateAction } from 'react';
import { useUnsavedChanges, type UnsavedDraft } from '../../app/UnsavedChanges';

export function useGeneralActions(draft: UnsavedDraft, invalid = false, allowInitialSave = false) {
  const shared = useSharedSettingsActions();
  useUnsavedChanges(
    shared && invalid ? { ...draft, saveWithReport: undefined, save: async () => false } : draft,
  );
  return <GeneralActions draft={draft} invalid={invalid} allowInitialSave={allowInitialSave} />;
}
export function GeneralActions({
  draft,
  invalid = false,
  allowInitialSave = false,
}: {
  draft: UnsavedDraft;
  invalid?: boolean;
  allowInitialSave?: boolean;
}) {
  if (useSharedSettingsActions()) return null;
  return (
    <div className="general-draft-actions">
      {draft.dirty && <span role="status">Unsaved changes</span>}
      <button
        type="button"
        className="secondary"
        disabled={!draft.dirty || draft.busy}
        onClick={draft.discard}
      >
        Discard
      </button>
      <button
        type="button"
        className="primary"
        disabled={draft.busy || invalid || (!draft.dirty && !allowInitialSave)}
        onClick={() => void draft.save()}
      >
        Save changes
      </button>
    </div>
  );
}

// Browser preferences use the current accepted prop until the first edit.
export function useLocalDraft<T>(accepted: T, commit: (next: T) => void) {
  const [pending, setPending] = useState<{ value: T }>();
  const value = pending ? pending.value : accepted;
  const [error, setError] = useState('');
  const discard = () => {
    setPending(undefined);
    setError('');
  };
  const actions = useGeneralActions({
    dirty: !!pending,
    busy: false,
    discard,
    save: async () => {
      try {
        commit(value);
        discard();
        return true;
      } catch {
        setError('Could not save preferences. Try again.');
        return false;
      }
    },
  });
  function update(next: SetStateAction<T>) {
    setError('');
    setPending((current) => {
      const previous = current ? current.value : accepted;
      const result = typeof next === 'function' ? (next as (v: T) => T)(previous) : next;
      return JSON.stringify(result) === JSON.stringify(accepted) ? undefined : { value: result };
    });
  }
  return [
    value,
    update,
    <>
      {actions}
      {error && <p role="alert">{error}</p>}
    </>,
    !!pending,
  ] as const;
}
