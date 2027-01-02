import { reasoningEffortsForModel } from '../../app/modelSelectionOptions';
import { useGeneralActions } from './GeneralDraft';
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type ModelConnection } from '../../app/api';
import { useUnsavedNavigation } from '../../app/UnsavedChanges';
import { Field, SettingSection } from './SettingsPrimitives';
import { ProviderModelFields } from './ProviderModelFields';
import { minionProviders } from './minionProviders';

type Selection = { connectionId: string; model: string } | null;

const nativeHarnessLabels = {
  codex: 'Codex',
  claude: 'Claude',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
} as const;
const nativeHarnesses = Object.keys(nativeHarnessLabels) as (keyof typeof nativeHarnessLabels)[];
const modelHarnesses = ['burrow', ...nativeHarnesses] as const;
type ModelHarness = (typeof modelHarnesses)[number];

function validSelection(model: Selection): boolean {
  return (
    model === null ||
    (!!model && typeof model.connectionId === 'string' && typeof model.model === 'string')
  );
}
type Defaults = {
  maxDepth: number;
  defaultHarness: 'burrow' | 'codex' | 'claude';
  burrowModel: (Selection & { reasoningEffort?: string }) | null;
  burrowModelLocked?: boolean;
  codexModelLocked?: boolean;
  claudeModelLocked?: boolean;
  geminiModelLocked?: boolean;
  antigravityModelLocked?: boolean;
  codexEnabled: boolean;
  claudeEnabled: boolean;
  geminiEnabled: boolean;
  antigravityEnabled?: boolean;
  codexModel: Selection;
  claudeModel: Selection;
  geminiModel: Selection;
  antigravityModel?: Selection;
};
type Settings = Defaults & {
  ok: boolean;
  overrideEnabled?: boolean;
  effective?: Defaults;
};
const fields = [
  'burrowModelLocked',
  'codexModelLocked',
  'claudeModelLocked',
  'geminiModelLocked',
  'antigravityModelLocked',
  'maxDepth',
  'codexModel',
  'claudeModel',
  'geminiModel',
  'antigravityModel',
  'burrowModel',
  'codexEnabled',
  'claudeEnabled',
  'geminiEnabled',
  'antigravityEnabled',
] as const;
function canonical(value: unknown): string | undefined {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}
function validate(result: Settings, agent: boolean) {
  const defaults = (d: Defaults | undefined) =>
    d &&
    Number.isSafeInteger(d.maxDepth) &&
    d.maxDepth >= 0 &&
    ['burrow', 'codex', 'claude'].includes(d.defaultHarness) &&
    typeof d.codexEnabled === 'boolean' &&
    typeof d.claudeEnabled === 'boolean' &&
    typeof d.geminiEnabled === 'boolean' &&
    (d.antigravityEnabled === undefined || typeof d.antigravityEnabled === 'boolean') &&
    modelHarnesses.every(
      (h) => d[`${h}ModelLocked`] === undefined || typeof d[`${h}ModelLocked`] === 'boolean',
    ) &&
    [d.burrowModel, d.codexModel, d.claudeModel, d.geminiModel].every(validSelection) &&
    (d.burrowModel?.reasoningEffort === undefined ||
      typeof d.burrowModel.reasoningEffort === 'string') &&
    (d.antigravityModel === undefined || validSelection(d.antigravityModel));
  if (
    !result ||
    !result.ok ||
    !defaults(result) ||
    (agent && (typeof result.overrideEnabled !== 'boolean' || !defaults(result.effective)))
  )
    throw new Error('Invalid minion settings response.');
  const normalize = (d: Defaults): Defaults => ({
    ...d,
    burrowModelLocked: d.burrowModelLocked ?? false,
    codexModelLocked: d.codexModelLocked ?? false,
    claudeModelLocked: d.claudeModelLocked ?? false,
    geminiModelLocked: d.geminiModelLocked ?? false,
    antigravityEnabled: d.antigravityEnabled ?? false,
    antigravityModel: d.antigravityModel ?? null,
    antigravityModelLocked: d.antigravityModelLocked ?? false,
  });
  return {
    ...result,
    ...normalize(result),
    ...(result.effective ? { effective: normalize(result.effective) } : {}),
  };
}
export function MinionSettings({
  agentId,
  overflowTarget,
}: {
  agentId?: string;
  overflowTarget?: HTMLElement | null;
}) {
  const depthErrorId = useId();
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [connections, setConnections] = useState<ModelConnection[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [depthState, setDepthState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [depthError, setDepthError] = useState('');
  const [retry, setRetry] = useState(0);
  const owner = useRef<object | null>(null);
  const saving = useRef(false);
  const navigate = useUnsavedNavigation();
  const path = agentId
    ? `/api/agents/${encodeURIComponent(agentId)}/minion-settings`
    : '/api/settings/minion-settings';
  useEffect(() => {
    const token = {};
    owner.current = token;
    const controller = new AbortController();
    setSaved(null);
    setOverride(undefined);
    setDraft(null);
    setError('');
    setBusy(false);
    setDepthState('idle');
    setDepthError('');
    saving.current = false;
    void (async () => {
      try {
        const [settings, catalog] = await Promise.all([
          api<Settings>(path, { signal: controller.signal }),
          api<{ connections: ModelConnection[] }>('/api/settings/model-connections', {
            signal: controller.signal,
          }),
        ]);
        const loaded = validate(settings, !!agentId);
        if (!Array.isArray(catalog.connections))
          throw new Error('Invalid minion catalog response.');
        if (owner.current !== token) return;
        setSaved(loaded);
        setDraft(loaded);
        setConnections(catalog.connections);
      } catch (e) {
        if (owner.current === token) setError(String(e));
      }
    })();
    return () => {
      owner.current = null;
      controller.abort();
    };
  }, [path, agentId, retry]);
  const patch = Object.fromEntries(
    fields
      .filter((key) => key !== 'maxDepth' && canonical(draft?.[key]) !== canonical(saved?.[key]))
      .map((key) => [key, draft?.[key]]),
  );
  // A cleared model and its lock are one atomic intent, even if already unlocked.
  for (const h of modelHarnesses) {
    if (`${h}Model` in patch && !draft?.[`${h}Model`]?.model) patch[`${h}ModelLocked`] = false;
  }
  const depthDirty = !!saved && canonical(draft?.maxDepth) !== canonical(saved.maxDepth);
  // Depth commits independently; the shared Save owns only the remaining defaults.
  const dirty = !!saved && Object.keys(patch).length > 0;
  async function write(body: object, depthOnly = false) {
    if (!saved || saving.current) return false;
    const token = owner.current;
    saving.current = true;
    setBusy(true);
    if (depthOnly) {
      setDepthState('saving');
      setDepthError('');
    } else setError('');
    const submitted = draft;
    try {
      const result = validate(
        await api<Settings>(path, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        !!agentId,
      );
      if (
        Object.entries(body).some(
          ([key, value]) => canonical(result[key as keyof Settings]) !== canonical(value),
        )
      )
        throw new Error('Minion settings were not acknowledged.');
      if (owner.current !== token) return false;
      setSaved(result);
      setDraft((current) => {
        const retained = Object.fromEntries(
          fields
            .filter((key) =>
              key in body
                ? canonical(current?.[key]) !== canonical(submitted?.[key])
                : canonical(current?.[key]) !== canonical(saved[key]),
            )
            .map((key) => [key, current?.[key]]),
        );
        return { ...result, ...retained };
      });
      if (depthOnly) setDepthState('saved');
      return true;
    } catch (e) {
      if (owner.current === token) {
        if (depthOnly) {
          setDepthState('error');
          setDepthError(String(e));
        } else setError(String(e));
      }
      return false;
    } finally {
      if (owner.current === token) {
        saving.current = false;
        setBusy(false);
      }
    }
  }
  const depthValid = !draft || (Number.isSafeInteger(draft.maxDepth) && draft.maxDepth >= 0);
  const modelsValid =
    !draft ||
    modelHarnesses.every((h) => {
      if (draft[`${h}ModelLocked`] && !draft[`${h}Model`]?.model) return false;
      if (!(`${h}Model` in patch) && patch[`${h}ModelLocked`] !== true) return true;
      const model = draft[`${h}Model`];
      return (
        !model ||
        minionProviders(connections, h).some(
          (p) => p.id === model.connectionId && p.models.includes(model.model),
        )
      );
    });
  const saveDepth = async () =>
    !depthDirty || (depthValid && (await write({ maxDepth: draft!.maxDepth }, true)));
  const save = async () => !dirty || (modelsValid && (await write(patch)));
  const depthActions = useGeneralActions(
    {
      dirty: depthDirty,
      busy,
      save: saveDepth,
      discard: () => {
        change({ maxDepth: saved?.maxDepth });
        setDepthState('idle');
        setDepthError('');
      },
    },
    !depthValid,
  );
  const actions = useGeneralActions(
    {
      dirty,
      busy,
      save,
      discard: () => {
        setDraft(saved && { ...saved, maxDepth: draft?.maxDepth ?? saved.maxDepth });
        setError('');
      },
    },
    !modelsValid,
  );
  const [override, setOverride] = useState<boolean>();
  const overrideActions = useGeneralActions({
    dirty: override !== undefined && override !== saved?.overrideEnabled,
    busy,
    save: async () => {
      if (override === undefined) return true;
      if (!(await write({ overrideEnabled: override }))) return false;
      setOverride(undefined);
      return true;
    },
    discard: () => {
      setOverride(undefined);
      setError('');
    },
  });
  const change = (body: Partial<Defaults>) => setDraft((d) => (d ? { ...d, ...body } : d));
  const enabled = !agentId || saved?.overrideEnabled === true;
  const shown = enabled ? draft : saved?.effective;
  const burrowProviders = minionProviders(connections, 'burrow');
  const burrowModel = shown?.burrowModel;
  const provider = burrowProviders.find((p) => p.id === burrowModel?.connectionId);
  const efforts =
    burrowModel && provider?.models.includes(burrowModel.model)
      ? [
          ...new Set(
            reasoningEffortsForModel(provider, burrowModel.model).filter(
              (value) => value !== 'auto',
            ),
          ),
        ]
      : [];
  const effort = burrowModel?.reasoningEffort ?? '';
  const selectModel = (h: ModelHarness, connectionId: string | null, model: string | null) =>
    change({
      [`${h}Model`]: connectionId ? { connectionId, model: model ?? '' } : null,
      ...(!connectionId || !model ? { [`${h}ModelLocked`]: false } : {}),
    });
  const lockControl = (h: ModelHarness, label: string) => {
    const selected = shown?.[`${h}Model`];
    const locked = shown?.[`${h}ModelLocked`] ?? false;
    const available =
      !!selected?.model &&
      minionProviders(connections, h).some(
        (p) => p.id === selected.connectionId && p.models.includes(selected.model),
      );
    return (
      <label
        className="minion-default-enabled"
        title="When unlocked, the agent can request another model. When locked, this model is required."
      >
        <input
          type="checkbox"
          aria-label={`Lock ${label} model`}
          checked={locked}
          disabled={!locked && !available}
          onChange={(e) => change({ [`${h}ModelLocked`]: e.target.checked })}
        />
        Lock model
      </label>
    );
  };
  const nativeEditor = (
    <fieldset
      disabled={busy || !enabled || override !== undefined}
      className="minion-model-settings nativeGrid"
    >
      {nativeHarnesses.map((h) => {
        const label = nativeHarnessLabels[h];
        const harnessEnabled = shown?.[`${h}Enabled`] ?? false;
        return (
          <div key={h}>
            <header>
              <h3>{label}</h3>
              <label className="minion-default-enabled">
                <input
                  type="checkbox"
                  aria-label={`${label} Enabled`}
                  checked={harnessEnabled}
                  onChange={(e) => {
                    const next = e.target.checked;
                    change({
                      [`${h}Enabled`]: next,
                    });
                  }}
                />
                <span>Enabled</span>
              </label>
            </header>

            <ProviderModelFields
              providers={minionProviders(connections, h)}
              connectionId={shown?.[`${h}Model`]?.connectionId}
              model={shown?.[`${h}Model`]?.model}
              providerLabel={`${label} provider`}
              modelLabel={`${label} model`}
              inheritLabel="No native model configured"
              onChange={(connectionId, model) => selectModel(h, connectionId, model)}
            />
            {lockControl(h, label)}
          </div>
        );
      })}
    </fieldset>
  );
  const defaultEditor = (
    <fieldset
      disabled={busy || !enabled || override !== undefined}
      className="minion-model-settings"
    >
      <Field label="Maximum minion depth">
        <input
          aria-label="Maximum minion depth"
          aria-invalid={enabled && !depthValid}
          aria-describedby={enabled && !depthValid ? depthErrorId : undefined}
          type="number"
          min="0"
          max={Number.MAX_SAFE_INTEGER}
          step="1"
          value={Number.isNaN(shown?.maxDepth) ? '' : (shown?.maxDepth ?? 1)}
          onChange={(e) => {
            change({ maxDepth: e.target.valueAsNumber });
            setDepthState('idle');
            setDepthError('');
          }}
        />
        {enabled && !depthValid && (
          <p id={depthErrorId} role="alert">
            Enter a nonnegative whole number no greater than {Number.MAX_SAFE_INTEGER}.
          </p>
        )}
      </Field>
      {depthState === 'saving' && <p role="status">Saving minion depth…</p>}
      {depthState === 'saved' && !depthDirty && <p role="status">Minion depth saved.</p>}
      {depthState === 'error' && (
        <>
          <p className="settings-request-error" role="alert">
            {depthError}
          </p>
        </>
      )}
      {depthActions}
      <div className="baseHarness">
        <h3>Burrow</h3>
        <ProviderModelFields
          providers={burrowProviders}
          connectionId={shown?.burrowModel?.connectionId}
          model={shown?.burrowModel?.model}
          providerLabel="Burrow provider"
          modelLabel="Burrow model"
          inheritLabel="Inherit parent turn model"
          onChange={(connectionId, model) => selectModel('burrow', connectionId, model)}
        >
          <Field label="Effort">
            <select
              aria-label="Burrow effort"
              disabled={!efforts.length}
              value={effort}
              onChange={(event) => {
                if (!burrowModel) return;
                const { connectionId, model } = burrowModel;
                const reasoningEffort = event.target.value;
                change({
                  burrowModel: {
                    connectionId,
                    model,
                    ...(reasoningEffort ? { reasoningEffort } : {}),
                  },
                });
              }}
            >
              <option value="">
                {!burrowModel ? 'Inherit' : !efforts.length ? 'Choose model' : 'Default'}
              </option>
              {effort && !efforts.includes(effort) && (
                <option disabled value={effort}>
                  Unavailable · {effort}
                </option>
              )}
              {efforts.map((e) => (
                <option key={e} value={e}>
                  {e[0].toUpperCase() + e.slice(1)}
                </option>
              ))}
            </select>
          </Field>
        </ProviderModelFields>
        {lockControl('burrow', 'Burrow')}
      </div>
      {!overflowTarget && nativeEditor}
      {!modelsValid && enabled && (
        <p role="alert">Choose an enabled eligible provider and model before saving.</p>
      )}
      {actions}
    </fieldset>
  );
  return (
    <>
      <SettingSection title="Minion defaults">
        {error && <p role="alert">{error}</p>}
        {!saved && !error && <p role="status">Loading minion settings…</p>}
        {!saved && error && (
          <button type="button" className="secondary" onClick={() => setRetry((n) => n + 1)}>
            Retry minion settings
          </button>
        )}
        {saved && draft && (
          <>
            {agentId && (
              <label className="minion-default-enabled">
                <input
                  type="checkbox"
                  checked={override ?? saved.overrideEnabled}
                  disabled={busy}
                  onChange={(e) => {
                    const next = e.target.checked;
                    if (override !== undefined) setOverride(undefined);
                    else navigate(() => setOverride(next));
                  }}
                />
                Override global minion settings
              </label>
            )}
            {agentId && overrideActions}
            {agentId && !enabled && (
              <p>Inheriting global defaults. Saved overrides are preserved.</p>
            )}
            <p className="settings-description">
              Agents can request another model unless Lock model is on.
            </p>
            {defaultEditor}
            {overflowTarget &&
              createPortal(
                <SettingSection title="Native minion defaults">{nativeEditor}</SettingSection>,
                overflowTarget,
              )}
          </>
        )}
      </SettingSection>
    </>
  );
}
