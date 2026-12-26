import {
  chatProvider,
  isAntigravity,
  selectableChatProviders,
  isNativeThinkingProvider,
  nativeThinkingOptions,
  thinkingModeLabel,
  reasoningEffortsForModel,
  defaultReasoningEffort,
} from '../../app/modelSelectionOptions';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Agent, SavedProvider } from '../../app/types';
import { PersistentRunDuration } from './PersistentHoursInput';
import { providerOptionLabel } from '../settings/ProviderModelFields';
import { sessionDisplayLabel, type SessionLabels } from './modSessionLabels';

export function ChatModelSelector({
  selected,
  savedProviders,
  updateAgent,
  sessions,
  sessionLabels,
  sessionId,
  onSessionChange,
  onNewSession,
  onResetDefaults,
  resettingDefaults,
  onDeleteSession,
  deleting = false,
  onNewNamedSession,
  onCreateGroup,
  ownerEditor,
  section = 'all',
  allowPersistent = false,
  locked = false,
  isResettingSession = false,
  savingSelection = false,
  onSelectionBlockedChange,
}: {
  selected: Agent;
  savedProviders: SavedProvider[];
  updateAgent: (patch: Partial<Agent>) => void | boolean | Promise<void | boolean>;
  sessionLabels?: SessionLabels;
  sessions: import('../../app/api').SessionSummary[];
  sessionId: string;
  onSessionChange: (sessionId: string) => void;
  onDeleteSession?: () => void;
  deleting?: boolean;
  onNewSession: () => void;
  onResetDefaults?: () => void;
  resettingDefaults?: boolean;
  onNewNamedSession: () => void;
  onCreateGroup?: () => void;
  section?: 'all' | 'agent' | 'room';
  allowPersistent?: boolean;
  ownerEditor?: { label: string; onOpen: () => void };
  locked?: boolean;
  isResettingSession?: boolean;
  savingSelection?: boolean;
  onSelectionBlockedChange?: (blocked: boolean) => void;
}) {
  const providers = selectableChatProviders(savedProviders, selected);
  const provider = chatProvider(selected, providers);
  const acp = isAntigravity(savedProviders.find((item) => item.id === selected.modelConnectionId));
  const models = provider?.models ?? [];
  const catalogModel = provider?.connectionModels?.find(({ id }) => id === selected.model);
  const showTemperature = catalogModel?.supportsTemperature !== false;
  const showPersistent =
    !acp &&
    allowPersistent &&
    models.includes(selected.model) &&
    catalogModel?.persistentSupported === true;
  const model = selected.model;
  const native = isNativeThinkingProvider(provider);
  const identity = JSON.stringify([selected.id, provider?.id, model]);
  type Draft = { patch: Partial<Agent>; displayPair: boolean; pending: boolean; failed: boolean };
  // Keep local intent per owner/model. Leaving and returning cannot erase a
  // still-pending write or move its failure onto a different agent.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const busyOwners = useRef(new Set<string>());
  const [temperatureDrafts, setTemperatureDrafts] = useState<
    Record<string, { value: number; revision: number }>
  >({});
  const temperatureRevision = useRef(0);
  const temperatureDraft = temperatureDrafts[identity];
  const nativeDraft = drafts[identity];
  const persistent = nativeDraft?.patch.persistent ??
    selected.persistent ?? { enabled: false, hours: 4 };
  const persistentOn = showPersistent && persistent.enabled;
  const savingNative = savingSelection || nativeDraft?.pending === true;
  // Preserve native disabled guards, but distinguish transient persistence from
  // a run lock or an unavailable choice for stable save-only styling.
  const savingOnly = savingNative && !locked;
  const retryNative = nativeDraft?.failed === true;
  const thinkingMode = nativeDraft?.displayPair
    ? (nativeDraft.patch.thinkingMode ?? null)
    : (selected.thinkingMode ?? null);
  // Catalog efforts are editable choices, not a substitute for the effort Core returned.
  const effort = nativeDraft?.displayPair ? nativeDraft.patch.effort! : selected.effort;
  const thinking = nativeThinkingOptions(provider, model, thinkingMode, effort);
  const efforts = native ? thinking.efforts : reasoningEffortsForModel(provider, model);
  const blocked =
    Boolean(
      (selected.modAgent || selected.modelConnectionId || model) &&
        (!provider || !models.includes(model)),
    ) ||
    savingNative ||
    Boolean(nativeDraft) ||
    Boolean(temperatureDraft) ||
    (native && (thinking.modeInvalid || thinking.effortInvalid));
  useLayoutEffect(() => {
    onSelectionBlockedChange?.(blocked);
  }, [blocked, onSelectionBlockedChange]);
  const saveModelPatch = async (patch: Partial<Agent>, displayPair: boolean) => {
    if (busyOwners.current.has(identity) || savingSelection) return;
    const value: Draft = { patch, displayPair, pending: false, failed: false };
    setDrafts((current) => ({ ...current, [identity]: value }));
    if (displayPair) {
      const next = nativeThinkingOptions(provider, model, patch.thinkingMode, patch.effort!);
      // Preserve an incompatible counterpart for deliberate correction, never
      // save half a pair or substitute a native effort behind the operator.
      if (next.modeInvalid || next.effortInvalid) return;
    }
    busyOwners.current.add(identity);
    setDrafts((current) => ({ ...current, [identity]: { ...value, pending: true } }));
    try {
      const accepted = await updateAgent(patch);
      setDrafts((current) => {
        if (accepted === false) return { ...current, [identity]: { ...value, failed: true } };
        const next = { ...current };
        delete next[identity];
        return next;
      });
    } catch {
      setDrafts((current) => ({ ...current, [identity]: { ...value, failed: true } }));
    } finally {
      busyOwners.current.delete(identity);
    }
  };
  const saveNative = (nextMode: string | null, nextEffort: string) =>
    saveModelPatch({ thinkingMode: nextMode, effort: nextEffort }, true);
  const savedTemperature = Number.isFinite(selected.temperature)
    ? Math.max(0, Math.min(2, selected.temperature))
    : 0.2;
  const temperature = temperatureDraft?.value ?? savedTemperature;
  const a2aInDefault = selected.contextConfig?.a2aInDefault !== false;
  const selectableSessions = sessions.filter((session) => {
    const id = session.id.toLowerCase();
    return (
      session.metadata?.kind !== 'subagent' &&
      session.metadata?.kind !== 'group' &&
      !session.parentSessionId &&
      session.ownerTaskId == null &&
      !id.startsWith('group:') &&
      !id.startsWith('group-') &&
      !id.startsWith('artifact-')
    );
  });
  const updateForModel = (next: SavedProvider | undefined, nextModel: string) => {
    const patch = {
      provider: next?.provider ?? '',
      modelConnectionId: next?.id,
      model: nextModel,
      effort: isNativeThinkingProvider(next) ? 'off' : defaultReasoningEffort(next, nextModel),
      thinkingMode: isNativeThinkingProvider(next) ? 'default' : null,
    };
    // Identity changes are full intents too. Lock tuning against the old model
    // while its new identity is in flight, rather than merging across models.
    return native || isNativeThinkingProvider(next)
      ? saveModelPatch(patch, false)
      : updateAgent(patch);
  };
  const chooseProvider = (connectionId: string) => {
    const next = providers.find((item) => item.id === connectionId);
    updateForModel(next, next?.models[0] ?? '');
  };
  const chooseModel = (nextModel: string) => updateForModel(provider, nextModel);
  const chooseTemperature = async (value: string) => {
    const revision = ++temperatureRevision.current;
    const temperature = Number(value);
    // Drag feedback must not wait for persistence. The owner-scoped writer
    // serializes/coalesces saves; only the newest intent may clear its draft.
    setTemperatureDrafts((current) => ({
      ...current,
      [identity]: { value: temperature, revision },
    }));
    try {
      await updateAgent({ temperature });
    } catch {
      // The writer reports save errors. Restore the acknowledged value below.
    } finally {
      setTemperatureDrafts((current) => {
        if (current[identity]?.revision !== revision) return current;
        const next = { ...current };
        delete next[identity];
        return next;
      });
    }
  };
  const visibleSessions = [...selectableSessions];
  // Keep the selected address represented while session metadata is pending.
  if (sessionId && !visibleSessions.some((session) => session.id === sessionId)) {
    visibleSessions.push({ id: sessionId });
  }
  const effortControl = (
    <label htmlFor="chat-effort">
      Effort{' '}
      <select
        id="chat-effort"
        name="effort"
        value={effort}
        aria-invalid={(native && thinking.effortInvalid) || undefined}
        onChange={(event) =>
          native
            ? void saveNative(thinkingMode, event.target.value)
            : void updateAgent({ effort: event.target.value })
        }
        disabled={
          persistentOn || locked || savingNative || !provider || (native && thinkingMode == null)
        }
        data-saving-disabled={
          (!persistentOn && savingOnly && !!provider && (!native || thinkingMode != null)) ||
          undefined
        }
      >
        {!efforts.includes(effort) && (
          <option value={effort} disabled={!native}>
            {native ? `Unavailable · ${effort}` : `${effort} (not listed)`}
          </option>
        )}
        {efforts.map((value) => (
          <option key={value} value={value}>
            {native && thinkingMode != null && value === 'off' ? 'Default' : value}
          </option>
        ))}
      </select>
    </label>
  );
  const temperatureControl = (
    <label className="temperature-control" htmlFor="chat-temperature">
      Temp <span>{temperature.toFixed(1)}</span>
      <input
        id="chat-temperature"
        name="temperature"
        type="range"
        min="0"
        max="2"
        step="0.1"
        value={temperature}
        onChange={(e) => void chooseTemperature(e.target.value)}
        disabled={
          locked || Boolean(nativeDraft) || (savingSelection && !temperatureDraft) || !provider
        }
        data-saving-disabled={
          (savingOnly &&
            !!provider &&
            !temperatureDraft &&
            (Boolean(nativeDraft) || savingSelection)) ||
          undefined
        }
      />
    </label>
  );
  return (
    <div
      className={`workspace-toolbar${native || ownerEditor ? ' native-model-toolbar' : ''}${ownerEditor ? ' owner-editor-toolbar' : ''}`}
    >
      {section !== 'room' && (
        <>
          <label htmlFor="chat-provider">
            Provider{' '}
            <select
              id="chat-provider"
              name="provider"
              value={provider?.id ?? ''}
              onChange={(e) => chooseProvider(e.target.value)}
              disabled={locked || savingNative || !providers.length}
              data-saving-disabled={(savingOnly && !!providers.length) || undefined}
            >
              {!provider && (
                <option value="">
                  {selected.modelConnectionId
                    ? `Unavailable · ${selected.modelConnectionId}`
                    : 'Select provider'}
                </option>
              )}
              {providers.map((item) => (
                <option value={item.id} key={item.id}>
                  {providerOptionLabel(providers, item)}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="chat-model">
            Model{' '}
            <select
              id="chat-model"
              name="model"
              value={model}
              onChange={(e) => chooseModel(e.target.value)}
              disabled={locked || savingNative || !models.length}
              data-saving-disabled={(savingOnly && !!models.length) || undefined}
            >
              {!models.includes(model) && (
                <option value={model}>{model ? `Unavailable · ${model}` : 'Select model'}</option>
              )}
              {models.map((item) => (
                <option key={item} value={item}>
                  {provider?.modelLabels?.[item] ?? item}
                </option>
              ))}
            </select>
          </label>
          {showPersistent && (
            <>
              <label className="a2a-default-control">
                <span>Persistent Mode</span>
                <input
                  id="chat-persistent-mode"
                  className="a2a-default-switch"
                  type="checkbox"
                  role="switch"
                  checked={persistent.enabled}
                  disabled={locked || savingNative}
                  onChange={(event) =>
                    void saveModelPatch(
                      { persistent: { ...persistent, enabled: event.target.checked } },
                      false,
                    )
                  }
                />
              </label>
              {persistentOn && (
                <PersistentRunDuration
                  key={JSON.stringify([identity, sessionId])}
                  hours={persistent.hours}
                  disabled={locked || savingNative}
                  onSave={(hours) =>
                    void saveModelPatch({ persistent: { enabled: true, hours } }, false)
                  }
                />
              )}
            </>
          )}
          {!native && !acp && (
            <>
              {effortControl}
              {showTemperature && temperatureControl}
            </>
          )}
          {native && (
            <div className="model-tuning-controls">
              <label htmlFor="chat-thinking">
                Thinking{' '}
                <select
                  id="chat-thinking"
                  name="thinkingMode"
                  value={thinkingMode ?? ''}
                  aria-invalid={thinking.modeInvalid || undefined}
                  disabled={locked || savingNative || !provider}
                  data-saving-disabled={(savingOnly && !!provider) || undefined}
                  onChange={(event) => void saveNative(event.target.value, effort)}
                >
                  {thinkingMode == null && <option value="">{thinking.legacyLabel}</option>}
                  {thinkingMode != null && !thinking.modes.includes(thinkingMode) && (
                    <option value={thinkingMode}>
                      Unavailable · {thinkingModeLabel(thinkingMode)}
                    </option>
                  )}
                  {thinking.modes.map((value) => (
                    <option key={value} value={value}>
                      {thinkingModeLabel(value)}
                    </option>
                  ))}
                </select>
              </label>
              {effortControl}
              {showTemperature && temperatureControl}
            </div>
          )}
        </>
      )}
      {section !== 'agent' && (
        <div className="session-controls">
          {section === 'all' && onCreateGroup && (
            <button className="new-session group-chat-trigger" onClick={onCreateGroup}>
              Group Chat
            </button>
          )}
          <button className="new-session" onClick={onNewNamedSession}>
            New session
          </button>
          <button
            className="new-session"
            onClick={onNewSession}
            disabled={locked || isResettingSession || deleting || resettingDefaults}
          >
            {isResettingSession ? 'Resetting…' : 'Reset Session'}
          </button>
          {onResetDefaults && (
            <button
              className="new-session"
              onClick={onResetDefaults}
              aria-disabled={resettingDefaults || undefined}
              disabled={isResettingSession || deleting}
            >
              {resettingDefaults ? 'Resetting defaults…' : 'Reset All Default Sessions'}
            </button>
          )}
          <label className="a2a-default-control" htmlFor="chat-a2a-in-default">
            <span>A2A in default</span>
            <input
              id="chat-a2a-in-default"
              className="a2a-default-switch"
              type="checkbox"
              role="switch"
              checked={a2aInDefault}
              onChange={(event) =>
                updateAgent({ contextConfig: { a2aInDefault: event.target.checked } })
              }
            />
          </label>
          <label className="session-selector-control" htmlFor="chat-session">
            <span className="sr-only">Session</span>
            <select
              id="chat-session"
              name="session"
              value={sessionId}
              onChange={(e) => onSessionChange(e.target.value)}
              disabled={!visibleSessions.length}
            >
              {visibleSessions.map((session) => (
                <option
                  key={session.id}
                  value={session.id}
                  title={session.id.startsWith('mod:') ? undefined : session.id}
                >
                  {sessionDisplayLabel(session, selected.resourceId ?? selected.id, sessionLabels)}
                </option>
              ))}
            </select>
          </label>
          {onDeleteSession && (
            <button
              type="button"
              className="new-session delete-session"
              disabled={locked || isResettingSession || deleting || resettingDefaults}
              onClick={onDeleteSession}
            >
              {deleting ? 'Deleting…' : 'Delete Session'}
            </button>
          )}
        </div>
      )}
      {section !== 'room' && ownerEditor && (
        <button className="new-session" type="button" onClick={ownerEditor.onOpen}>
          {ownerEditor.label}
        </button>
      )}
      {section !== 'room' && (
        <span className="sr-only" role="status" aria-live="polite">
          {savingNative ? 'Saving model selection…' : ''}
        </span>
      )}
      {section !== 'room' && retryNative && (
        <button
          className="new-session"
          disabled={locked}
          onClick={() =>
            nativeDraft && void saveModelPatch(nativeDraft.patch, nativeDraft.displayPair)
          }
        >
          Retry model selection
        </button>
      )}
    </div>
  );
}
