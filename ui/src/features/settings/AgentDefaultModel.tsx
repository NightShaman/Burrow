import { useGeneralActions } from './GeneralDraft';

import { useEffect, useRef, useState } from 'react';
import { api } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import {
  defaultReasoningEffort,
  isNativeThinkingProvider,
  isAntigravity,
  selectableChatProviders,
  nativeThinkingOptions,
  reasoningEffortsForModel,
  thinkingModeLabel,
} from '../../app/modelSelectionOptions';
import { useModelSelectionWriter } from '../../app/useModelSelectionWriter';
import type { AgentSettingsProps } from './AgentSettings';
import { ProviderModelFields } from './ProviderModelFields';
import type { Agent } from '../../app/types';
import { RequestFeedback, Field, SettingSection } from './SettingsPrimitives';

export function AgentDefaultModel({
  selected,
  savedProviders,
  onAgentsChanged,
}: AgentSettingsProps) {
  const confirm = useConfirm();
  const providers = selectableChatProviders(savedProviders, selected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  type Choice = Pick<
    Agent,
    'modelConnectionId' | 'model' | 'effort' | 'autoReasoning' | 'thinkingMode' | 'temperature'
  > & { autoOnly?: boolean };
  const [draft, setDraft] = useState<Choice>();
  const [ack, setAck] = useState<Choice>();
  const saving = useRef(false);
  const shown = draft ?? ack ?? selected;
  const provider = providers.find((item) => item.id === shown.modelConnectionId);
  const native = isNativeThinkingProvider(provider);
  const thinking = nativeThinkingOptions(provider, shown.model, shown.thinkingMode, shown.effort);
  const efforts = native ? thinking.efforts : reasoningEffortsForModel(provider, shown.model);
  const catalog = provider?.connectionModels?.find((item) => item.id === shown.model);
  const sameChoice = (left: Choice, right: Choice) =>
    left.modelConnectionId === right.modelConnectionId &&
    left.model === right.model &&
    left.effort === right.effort &&
    !!left.autoReasoning === !!right.autoReasoning &&
    (left.thinkingMode ?? null) === (right.thinkingMode ?? null) &&
    left.temperature === right.temperature;
  useEffect(() => {
    if (ack && sameChoice(selected, ack)) setAck(undefined);
  }, [ack, selected]);
  const stage = (value: Choice) => {
    setError('');
    setNotice('');
    setDraft(sameChoice(ack ?? selected, value) ? undefined : value);
  };
  const write = useModelSelectionWriter(
    providers,
    (_, patch) => {
      setAck({
        modelConnectionId: patch.modelConnectionId,
        model: patch.model!,
        effort: patch.effort!,
        autoReasoning: patch.autoReasoning,
        thinkingMode: patch.thinkingMode,
        temperature: patch.temperature!,
      });
      setDraft(undefined);
    },
    setError,
  );
  const save = async (choice: Choice) => {
    if (busy || saving.current) return false;
    setDraft(choice);
    setNotice('');
    setError('');
    const connection = providers.find((item) => item.id === choice.modelConnectionId);
    if (!connection) {
      setError('Choose an available provider.');
      return false;
    }
    if (isNativeThinkingProvider(connection)) {
      const { issue } = nativeThinkingOptions(
        connection,
        choice.model,
        choice.thinkingMode,
        choice.effort,
      );
      if (issue) {
        setError(issue);
        return false;
      }
    }
    saving.current = true;
    setBusy(true);

    try {
      // Keep the original edit kind through a failed save or a concurrent overview refresh.
      const { autoOnly, autoReasoning, ...tuning } = choice;
      const intent = autoOnly
        ? { autoReasoning }
        : {
            ...tuning,
            ...(!!autoReasoning !== !!(ack ?? selected).autoReasoning ? { autoReasoning } : {}),
            provider: connection.provider,
          };
      if (!(await write({ ...selected, ...(ack ?? {}) }, intent))) return false;
      setNotice('Default model saved.');
      await onAgentsChanged();
    } catch {
      setNotice('');
      setError('Default model saved, but agent settings could not be refreshed.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
    return true;
  };
  const changeModel = (id: string | null, model: string | null) => {
    const next = providers.find((item) => item.id === id);
    if (!next || !model) return;
    const isNative = isNativeThinkingProvider(next);
    stage({
      modelConnectionId: next.id,
      model,
      effort: isNative ? 'off' : defaultReasoningEffort(next, model),
      thinkingMode: isNative ? 'default' : null,
      autoReasoning: shown.autoReasoning,
      temperature: shown.temperature,
    });
  };
  const choiceWith = (patch: Partial<Choice>): Choice => ({
    modelConnectionId: shown.modelConnectionId,
    model: shown.model,
    effort: shown.effort,
    autoReasoning: shown.autoReasoning,
    thinkingMode: shown.thinkingMode,
    temperature: shown.temperature,
    ...patch,
  });
  const tune = (patch: Partial<Choice>) => {
    stage(choiceWith(patch));
  };
  const discard = () => {
    setDraft(undefined);
    setError('');
  };
  const pairInvalid = native && Boolean(thinking.issue);
  const locked = busy;
  const actions = useGeneralActions(
    {
      dirty: Boolean(draft),
      busy,

      save: () => (draft ? save(draft) : Promise.resolve(true)),
      discard,
    },
    pairInvalid,
  );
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
  const temperature = shown.temperature ?? 0.2;
  const temperatureControl = (
    <Field label={`Temperature ${temperature.toFixed(1)}`}>
      <input
        type="range"
        min="0"
        max="2"
        step="0.1"
        value={temperature}
        disabled={busy || pairInvalid}
        onChange={(e) => tune({ temperature: e.target.valueAsNumber })}
      />
    </Field>
  );
  return (
    <SettingSection title="Default model">
      <ProviderModelFields
        providers={providers}
        connectionId={shown.modelConnectionId}
        model={shown.model}
        disabled={locked}
        onChange={changeModel}
      />
      {provider?.models.includes(shown.model) && !isAntigravity(provider) && (
        <>
          <div className="field-pair">
            {native && (
              <Field label="Thinking">
                <select
                  disabled={locked}
                  value={shown.thinkingMode ?? ''}
                  aria-invalid={thinking.modeInvalid || undefined}
                  onChange={(e) => void tune({ thinkingMode: e.target.value })}
                >
                  {shown.thinkingMode == null ? (
                    <option value="">{thinking.legacyLabel}</option>
                  ) : (
                    !thinking.modes.includes(shown.thinkingMode) && (
                      <option value={shown.thinkingMode}>
                        Unavailable · {thinkingModeLabel(shown.thinkingMode)}
                      </option>
                    )
                  )}
                  {thinking.modes.map((mode) => (
                    <option key={mode} value={mode}>
                      {thinkingModeLabel(mode)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field label="Effort">
              <select
                disabled={locked || (native && shown.thinkingMode == null)}
                value={shown.effort}
                aria-invalid={(native && thinking.effortInvalid) || undefined}
                onChange={(e) => void tune({ effort: e.target.value })}
              >
                {!efforts.includes(shown.effort) && (
                  <option disabled value={shown.effort}>
                    Unavailable · {shown.effort}
                  </option>
                )}
                {efforts.map((value) => (
                  <option key={value} value={value}>
                    {native && shown.thinkingMode != null && value === 'off' ? 'Default' : value}
                  </option>
                ))}
              </select>
            </Field>
            {!native && catalog?.supportsTemperature !== false && temperatureControl}
          </div>
          {native && catalog?.supportsTemperature !== false && temperatureControl}
          <label className="agent-enabled">
            <input
              type="checkbox"
              checked={shown.autoReasoning === true}
              disabled={locked || pairInvalid}
              aria-describedby="auto-reasoning-help"
              onChange={(event) =>
                void tune({
                  autoReasoning: event.target.checked,
                  autoOnly: !draft || draft.autoOnly,
                })
              }
            />
            <span>Auto reasoning</span>
          </label>
          <p className="settings-description" id="auto-reasoning-help">
            Raise effort before tools run without changing chat effort. Set minimums under MCP
            tools. If the model or mode cannot meet a minimum, the batch stops.
          </p>
        </>
      )}
      <div className="setting-actions">
        {busy && draft && <RequestFeedback as="span">Saving…</RequestFeedback>}
        {actions}
        <button
          className="secondary"
          type="button"
          disabled={busy || Boolean(draft)}
          onClick={reset}
        >
          Reset all to default
        </button>
      </div>
      {notice && <RequestFeedback as="span">{notice}</RequestFeedback>}
      {pairInvalid && !error && <span role="alert">{thinking.issue}</span>}
      {error && (
        <RequestFeedback as="span" error>
          {error}
        </RequestFeedback>
      )}
    </SettingSection>
  );
}
