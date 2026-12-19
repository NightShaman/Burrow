import { useUnsavedChanges } from '../../app/UnsavedChanges';
import { useEffect, useState } from 'react';
import { api } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import {
  defaultReasoningEffort,
  isNativeThinkingProvider,
  selectableChatProviders,
} from '../../app/modelSelectionOptions';
import { useModelSelectionWriter } from '../../app/useModelSelectionWriter';
import type { AgentSettingsProps } from './AgentSettings';
import { ProviderModelFields } from './ProviderModelFields';
import { SettingSection } from './SettingsPrimitives';

export function AgentDefaultModel({
  selected,
  savedProviders,
  onAgentsChanged,
}: AgentSettingsProps) {
  const confirm = useConfirm();
  const providers = selectableChatProviders(savedProviders);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  type Choice = { modelConnectionId: string; model: string };
  const [draft, setDraft] = useState<Choice>();
  const [ack, setAck] = useState<Choice>();
  const shown = draft ?? ack ?? selected;
  useEffect(() => {
    if (ack && selected.modelConnectionId === ack.modelConnectionId && selected.model === ack.model)
      setAck(undefined);
  }, [ack, selected.modelConnectionId, selected.model]);
  const write = useModelSelectionWriter(
    providers,
    (_, patch) => {
      setAck({ modelConnectionId: patch.modelConnectionId!, model: patch.model! });
      setDraft(undefined);
    },
    setError,
  );
  const save = async (id: string | null, model: string | null) => {
    const provider = providers.find((item) => item.id === id);
    if (!provider || !model || busy) return false;
    setDraft({ modelConnectionId: provider.id, model });
    setBusy(true);
    setError('');
    setNotice('');
    const native = isNativeThinkingProvider(provider);
    try {
      if (
        !(await write(selected, {
          modelConnectionId: provider.id,
          provider: provider.provider,
          model,
          effort: native ? 'off' : defaultReasoningEffort(provider, model),
          thinkingMode: native ? 'default' : null,
        }))
      )
        return false;
      await onAgentsChanged();
    } catch {
      setError('Default model saved, but agent settings could not be refreshed.');
    } finally {
      setBusy(false);
    }
    return true;
  };
  useUnsavedChanges({
    dirty: Boolean(draft),
    busy,
    resumeAfterAutosave: true,
    save: () => (draft ? save(draft.modelConnectionId, draft.model) : Promise.resolve(true)),
    discard: () => {
      setDraft(undefined);
      setError('');
    },
  });
  const reset = async () => {
    if (
      !(await confirm({
        title: 'Reset all to default?',
        message: `Clear ${selected.name}’s model overrides across private chats, group chats and operator scheduled jobs, including reasoning, temperature and persistent mode settings? Chat history and projects stay intact.`,
        confirmLabel: 'Reset all to default',
      }))
    )
      return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api<{ ok: boolean; clearedOverrides: number }>(
        `/api/agents/${encodeURIComponent(selected.resourceId ?? selected.id)}/model-selection/reset`,
        { method: 'POST' },
      );
      if (!result.ok) throw new Error('Could not reset model overrides.');
      setNotice(`Model overrides cleared: ${result.clearedOverrides}`);
      await onAgentsChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingSection title="Default model">
      <ProviderModelFields
        providers={providers}
        connectionId={shown.modelConnectionId}
        model={shown.model}
        disabled={busy}
        onChange={save}
      />
      <div className="setting-actions">
        {draft && !busy && (
          <button
            className="secondary"
            type="button"
            onClick={() => void save(draft.modelConnectionId, draft.model)}
          >
            Retry
          </button>
        )}
        <button
          className="secondary"
          type="button"
          disabled={busy || Boolean(draft)}
          onClick={reset}
        >
          Reset all to default
        </button>
      </div>
      {notice && <span role="status">{notice}</span>}
      {error && (
        <span className="settings-request-error" role="alert">
          {error}
        </span>
      )}
    </SettingSection>
  );
}
