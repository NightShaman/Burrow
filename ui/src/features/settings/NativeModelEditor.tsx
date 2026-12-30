import { RequestFeedback } from './SettingsPrimitives';
import { useGeneralActions } from './GeneralDraft';
import { useEffect, useRef, useState } from 'react';
import { api, type ModelConnection } from '../../app/api';
import type { SavedProvider } from '../../app/types';

import { ProviderModelFields } from './ProviderModelFields';

const profiles = {
  Codex: {
    field: 'codexModel',
    provider: 'OpenAI',
    help: 'Connect an OpenAI OAuth account or enable an eligible OpenAI pool in Models.',
    eligible: (connection: ModelConnection) =>
      (connection.apiType === 'openai-lb' && connection.codexEligible === true) ||
      (['openai-responses', 'openai-chat-completions'].includes(connection.apiType) &&
        connection.auth?.type?.toLowerCase() === 'oauth' &&
        connection.auth?.provider?.toLowerCase() === 'openai'),
  },
  Claude: {
    field: 'claudeModel',
    provider: 'Anthropic',
    help: 'Connect an Anthropic OAuth account in Models.',
    eligible: (connection: ModelConnection) =>
      connection.claudeEligible === true &&
      connection.enabled !== false &&
      (connection.apiType === 'anthropic-lb' ||
        (connection.apiType === 'anthropic-messages' &&
          connection.auth?.type === 'oauth' &&
          ['anthropic', 'claude'].includes(connection.auth?.provider?.toLowerCase() ?? ''))),
  },
} as const;
type Harness = keyof typeof profiles;

type Selection = { connectionId: string; model: string } | null;
const sameSelection = (left: Selection, right: Selection) =>
  left?.connectionId === right?.connectionId && left?.model === right?.model;

function responseSelection(harness: Harness, value: unknown, legacy = false): Selection {
  const { field } = profiles[harness];
  const response = value as Record<string, unknown> | null;
  if (response?.ok !== true) throw new Error(`Invalid ${harness} model response.`);
  if (response[field] === null || (legacy && response[field] === undefined)) return null;
  const selection = response[field] as Partial<NonNullable<Selection>> | undefined;
  if (
    !selection ||
    typeof selection.connectionId !== 'string' ||
    !selection.connectionId.trim() ||
    typeof selection.model !== 'string' ||
    !selection.model.trim()
  )
    throw new Error(`Invalid ${harness} model response.`);
  return { connectionId: selection.connectionId, model: selection.model };
}

export function NativeModelEditor({
  resourceId,
  harness,
}: {
  resourceId: string;
  harness: Harness;
}) {
  const { field, provider, help, eligible } = profiles[harness];
  const [selection, setSelection] = useState<Selection>(null);
  const [baseline, setBaseline] = useState<Selection>(null);
  const [providers, setProviders] = useState<SavedProvider[]>([]);
  const [state, setState] = useState<'loading' | 'idle' | 'saving' | 'error'>('loading');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [retry, setRetry] = useState(0);
  const owner = useRef<object | null>(null);
  const busy = useRef(false);
  const path = `/api/agents/${encodeURIComponent(resourceId)}/minion-settings`;
  useEffect(() => {
    const token = {};
    owner.current = token;
    busy.current = false;
    const controller = new AbortController();
    setState('loading');
    setSelection(null);
    setBaseline(null);
    setProviders([]);
    setError('');
    setSaved(false);
    Promise.all([
      api<unknown>(path, { signal: controller.signal }),
      api<{ ok?: boolean; connections: ModelConnection[] }>('/api/settings/model-connections', {
        signal: controller.signal,
      }),
    ])
      .then(([settings, catalog]) => {
        if (owner.current !== token) return;
        const loaded = responseSelection(harness, settings, true);
        if (catalog.ok === false || !Array.isArray(catalog.connections))
          throw new Error('Invalid model connections response.');
        const connections = catalog.connections.filter(eligible);
        setProviders(
          connections.map((connection) => ({
            id: connection.id,
            provider: connection.provider,
            apiType: connection.apiType,
            url: connection.baseUrl,
            apiKey: '',
            models: connection.models
              .filter((model) => model.selected !== false)
              .map((model) => model.id),
            modelLabels: Object.fromEntries(
              connection.models.map((model) => [model.id, model.displayName ?? model.id]),
            ),
          })),
        );
        setSelection(loaded);
        setBaseline(loaded);
        setState('idle');
      })
      .catch((cause) => {
        if (owner.current !== token) return;
        setError(
          `Could not load ${harness} model: ${cause instanceof Error ? cause.message : 'Unknown error'}`,
        );
        setState('error');
      });
    return () => {
      owner.current = null;
      controller.abort();
    };
  }, [path, retry, harness, eligible]);
  const valid = (value: Selection) =>
    !value ||
    Boolean(
      providers
        .find((provider) => provider.id === value.connectionId)
        ?.models.includes(value.model),
    );
  const save = async (next = selection) => {
    if (state !== 'idle' || busy.current || !owner.current || !valid(next)) return false;
    if (sameSelection(next, baseline)) return true;
    const token = owner.current;
    busy.current = true;
    setState('saving');
    setError('');
    setSaved(false);
    try {
      const result = await api<unknown>(path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [field]: next }),
      });
      if (owner.current !== token) return false;
      const accepted = responseSelection(harness, result);
      if (!sameSelection(next, accepted)) throw new Error(`${harness} model was not acknowledged.`);
      setSelection(accepted);
      setBaseline(accepted);
      setSaved(true);
      return true;
    } catch (cause) {
      if (owner.current === token)
        setError(
          `Could not save ${harness} model: ${cause instanceof Error ? cause.message : 'Unknown error'}`,
        );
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
        setSelection(baseline);
        setError('');
        setSaved(false);
      },
    },
    !valid(selection),
  );
  return (
    <>
      <ProviderModelFields
        providers={providers}
        connectionId={selection?.connectionId}
        model={selection?.model}
        providerLabel="Account"
        modelLabel="Model"
        inheritLabel="Not configured"
        disabled={state !== 'idle'}
        onChange={(connectionId, model) => {
          const next = connectionId ? { connectionId, model: model ?? '' } : null;
          setSelection(next);
          setError('');
          setSaved(false);
        }}
      />
      {state === 'loading' && <RequestFeedback>Loading {harness} model…</RequestFeedback>}
      {state === 'saving' && <RequestFeedback>Saving {harness} model…</RequestFeedback>}
      {state === 'idle' && !providers.length && <p className="settings-help">{help}</p>}
      {state === 'idle' &&
        providers.length > 0 &&
        !providers.some((provider) => provider.models.length) && (
          <p className="settings-help">Enable a model on an {provider} OAuth account in Models.</p>
        )}
      {state === 'idle' && !valid(selection) && (
        <p className="settings-help">
          The selected account or model is unavailable. Choose an enabled model or clear the
          account.
        </p>
      )}
      {state === 'error' && (
        <button type="button" className="secondary" onClick={() => setRetry((value) => value + 1)}>
          Retry {harness} model
        </button>
      )}
      {error && <RequestFeedback error>{error}</RequestFeedback>}
      {actions}
      {saved && <RequestFeedback>{harness} model saved.</RequestFeedback>}
    </>
  );
}
