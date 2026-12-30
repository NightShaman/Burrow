import { useGeneralActions } from './GeneralDraft';

import { useEffect, useRef, useState } from 'react';
import { api } from '../../app/api';
import type { SavedProvider } from '../../app/types';
import {
  isNativeThinkingProvider,
  defaultReasoningEffort,
  nativeThinkingOptions,
  thinkingModeLabel,
  reasoningEffortsForModel,
} from '../../app/modelSelectionOptions';
import { RequestFeedback, Field } from './SettingsPrimitives';
import { ProviderModelFields } from './ProviderModelFields';

type Selection = {
  connectionId: string;
  model: string;
  reasoningEffort: string;
  thinkingMode?: string | null;
  temperature?: number;
} | null;

const sameSelection = (left: Selection, right: Selection) =>
  left === right ||
  Boolean(
    left &&
      right &&
      left.connectionId === right.connectionId &&
      left.model === right.model &&
      left.reasoningEffort === right.reasoningEffort &&
      (left.thinkingMode ?? null) === (right.thinkingMode ?? null) &&
      left.temperature === right.temperature,
  );

// Read only the editable selection, not server metadata such as updatedAt.
// An absent selection is not an acknowledgement of Inherit: it must be null.
function responseSelection(value: unknown): Selection {
  const response = value as { ok?: unknown; selection?: unknown } | null;
  if (!response || response.ok !== true)
    throw new Error('Invalid minion model selection response.');
  if (response.selection === null) return null;
  const selection = response.selection as Partial<NonNullable<Selection>> | undefined;
  if (
    !selection ||
    typeof selection.connectionId !== 'string' ||
    !selection.connectionId.trim() ||
    typeof selection.model !== 'string' ||
    !selection.model.trim() ||
    typeof selection.reasoningEffort !== 'string' ||
    !selection.reasoningEffort.trim() ||
    (selection.thinkingMode !== undefined &&
      selection.thinkingMode !== null &&
      typeof selection.thinkingMode !== 'string') ||
    (selection.temperature !== undefined &&
      (typeof selection.temperature !== 'number' ||
        !Number.isFinite(selection.temperature) ||
        selection.temperature < 0 ||
        selection.temperature > 2))
  ) {
    throw new Error('Invalid minion model selection response.');
  }
  return {
    connectionId: selection.connectionId,
    model: selection.model,
    reasoningEffort: selection.reasoningEffort,
    ...(selection.thinkingMode !== undefined ? { thinkingMode: selection.thinkingMode } : {}),
    temperature: selection.temperature,
  };
}

// Keyed by the full UI identity at the mount boundary, not just the resource ID.
export function DefaultMinionModel({
  resourceId,
  savedProviders,
}: {
  resourceId: string;
  savedProviders: SavedProvider[];
}) {
  const [selection, setSelection] = useState<Selection>(null);
  const [baseline, setBaseline] = useState<Selection>(null);
  const [state, setState] = useState<'loading' | 'idle' | 'saving' | 'error'>('loading');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  const [retry, setRetry] = useState(0);
  const owner = useRef<object>({});
  const busy = useRef(false);
  const draft = useRef<Selection>(null);

  const path = `/api/agents/${encodeURIComponent(resourceId)}/minion-model-selection`;
  useEffect(() => {
    const token = {};
    owner.current = token;
    const controller = new AbortController();
    busy.current = false;
    draft.current = null;

    setSelection(null);
    setBaseline(null);
    setState('loading');
    setError('');
    setSaved(false);
    api<unknown>(path, { signal: controller.signal })
      .then((result) => {
        if (owner.current !== token) return;
        const loaded = responseSelection(result);
        draft.current = loaded;
        setSelection(loaded);
        setBaseline(loaded);
        setState('idle');
      })
      .catch((cause) => {
        if (owner.current !== token) return;
        setError(
          `Could not load default minion model: ${cause instanceof Error ? cause.message : 'Unknown error'}`,
        );
        setState('error');
      });
    return () => {
      owner.current = {};
      controller.abort();
    };
  }, [path, retry]);
  const valid = (value: Selection) => {
    if (!value) return true;
    const selectedProvider = savedProviders.find((item) => item.id === value.connectionId);
    return Boolean(
      value.connectionId && value.model && selectedProvider?.models.includes(value.model),
    );
  };
  const provider = savedProviders.find((item) => item.id === selection?.connectionId);
  const available = valid(selection);
  const native = isNativeThinkingProvider(provider);
  const thinking = nativeThinkingOptions(
    provider,
    selection?.model ?? '',
    selection?.thinkingMode,
    selection?.reasoningEffort ?? 'off',
  );
  const efforts = native
    ? thinking.efforts
    : reasoningEffortsForModel(provider, selection?.model ?? '');

  const change = (next: Selection) => {
    draft.current = next;
    setSelection(next);
    setSaved(false);
    setError('');
  };
  const save = async () => {
    if (state !== 'idle' || busy.current) return false;
    const value = draft.current;
    if (!valid(value)) return false;
    const valueProvider = savedProviders.find((item) => item.id === value?.connectionId);
    if (value && isNativeThinkingProvider(valueProvider)) {
      const options = nativeThinkingOptions(
        valueProvider,
        value.model,
        value.thinkingMode,
        value.reasoningEffort,
      );
      if (options.modeInvalid || options.effortInvalid) return false;
    }
    if (sameSelection(value, baseline)) return true;
    busy.current = true;
    const token = owner.current;
    setState('saving');
    setError('');
    setSaved(false);
    try {
      const result = await api<unknown>(path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value ?? { connectionId: null, model: null }),
      });
      if (owner.current !== token) return false;
      const accepted = responseSelection(result);
      if (
        (value === null) !== (accepted === null) ||
        (value &&
          accepted &&
          (value.connectionId !== accepted.connectionId || value.model !== accepted.model))
      ) {
        throw new Error('Invalid minion model selection acknowledgement.');
      }
      if (
        value &&
        accepted &&
        isNativeThinkingProvider(valueProvider) &&
        ((value.thinkingMode ?? null) !== (accepted.thinkingMode ?? null) ||
          value.reasoningEffort !== accepted.reasoningEffort)
      ) {
        throw new Error('Invalid native minion model selection acknowledgement.');
      }
      draft.current = accepted;
      setSelection(accepted);
      setBaseline(accepted);
      setSaved(true);
      return true;
    } catch (cause) {
      if (owner.current === token) {
        const message = `Could not save default minion model: ${cause instanceof Error ? cause.message : 'Unknown error'}`;
        setError(message);
      }
    } finally {
      if (owner.current === token) {
        busy.current = false;
        setState('idle');
      }
    }
    return false;
  };
  const dirty = (state === 'idle' || state === 'saving') && !sameSelection(selection, baseline);
  const actions = useGeneralActions(
    {
      dirty,
      busy: state === 'saving',

      save: () => save(),
      discard: () => {
        draft.current = baseline;

        setSelection(baseline);
        setError('');
        setSaved(false);
      },
    },
    !valid(selection),
  );
  const disabled = state !== 'idle';
  return (
    <>
      <ProviderModelFields
        providers={savedProviders}
        connectionId={selection?.connectionId}
        model={selection?.model}
        inheritLabel="Inherit current parent turn"
        disabled={disabled}
        providerLabel="Default minion provider"
        modelLabel="Default minion model"
        onChange={(connectionId, model) => {
          if (!connectionId) {
            change(null);
            return;
          }
          const nextProvider = savedProviders.find((item) => item.id === connectionId);
          const next = {
            connectionId,
            model: model ?? '',
            reasoningEffort: isNativeThinkingProvider(nextProvider)
              ? 'off'
              : defaultReasoningEffort(nextProvider, model ?? ''),
            ...(isNativeThinkingProvider(nextProvider) ? { thinkingMode: 'default' } : {}),
            temperature: selection?.temperature ?? 0.2,
          };
          change(next);
        }}
      />
      <p className="settings-description">
        Used when this agent spawns a minion. Inherit uses the current parent turn’s model
        selection. An explicit spawn model overrides this default.
      </p>
      {state === 'loading' && <RequestFeedback>Loading default minion model…</RequestFeedback>}
      {!available && (
        <p className="settings-help">
          The saved connection or model is unavailable. Choose an available model or inherit; no
          replacement has been selected automatically.
        </p>
      )}
      {selection && (
        <div className={native ? 'minion-native-controls' : undefined}>
          <div className={native ? 'settings-field-pair' : 'field-pair'}>
            {native && (
              <Field label="Minion thinking mode">
                <select
                  value={selection.thinkingMode ?? ''}
                  aria-invalid={thinking.modeInvalid || undefined}
                  disabled={disabled || !available}
                  onChange={(event) => {
                    const next = { ...selection, thinkingMode: event.target.value };
                    change(next);
                  }}
                >
                  {selection.thinkingMode == null && (
                    <option value="">{thinking.legacyLabel}</option>
                  )}
                  {selection.thinkingMode != null &&
                    !thinking.modes.includes(selection.thinkingMode) && (
                      <option value={selection.thinkingMode}>
                        Unavailable · {thinkingModeLabel(selection.thinkingMode)}
                      </option>
                    )}
                  {thinking.modes.map((mode) => (
                    <option key={mode} value={mode}>
                      {thinkingModeLabel(mode)}
                    </option>
                  ))}
                </select>
              </Field>
            )}

            <Field label="Minion reasoning effort">
              <select
                aria-invalid={(native && thinking.effortInvalid) || undefined}
                value={selection.reasoningEffort}
                disabled={disabled || !available || (native && selection.thinkingMode == null)}
                title={
                  native && selection.thinkingMode == null
                    ? 'Choose a thinking mode to change effort'
                    : undefined
                }
                onChange={(event) => {
                  const next = { ...selection, reasoningEffort: event.target.value };
                  change(next);
                }}
              >
                {!efforts.includes(selection.reasoningEffort) && (
                  <option value={selection.reasoningEffort}>
                    Unavailable · {selection.reasoningEffort}
                  </option>
                )}
                {efforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {native && selection.thinkingMode != null && effort === 'off'
                      ? 'Default'
                      : effort}
                  </option>
                ))}
              </select>
            </Field>
            <div className={native ? 'minion-native-temperature' : undefined}>
              <Field
                label={`Minion temperature${selection.temperature === undefined ? ' (runtime default)' : ` (${selection.temperature})`}`}
              >
                <input
                  aria-label="Minion temperature"
                  type="range"
                  min="0"
                  max="2"
                  step="0.1"
                  value={selection.temperature ?? 0.2}
                  disabled={disabled || !available || (native && !!thinking.issue)}
                  onChange={(event) => {
                    change({ ...selection, temperature: Number(event.target.value) });
                  }}
                />
              </Field>
            </div>
          </div>
          {native && thinking.issue && (
            <p className="settings-help" role="status">
              {thinking.issue}
            </p>
          )}
        </div>
      )}
      {state === 'saving' && <RequestFeedback>Saving default minion model…</RequestFeedback>}
      {actions}
      {state === 'error' && (
        <button type="button" className="secondary" onClick={() => setRetry((value) => value + 1)}>
          Retry minion model
        </button>
      )}

      {error && <RequestFeedback error>{error}</RequestFeedback>}
      {saved && <RequestFeedback>Default minion model saved.</RequestFeedback>}
    </>
  );
}
