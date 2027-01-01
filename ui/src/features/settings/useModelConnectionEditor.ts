import { useGeneralActions } from './GeneralDraft';
import { useEffect, useRef, useState } from 'react';
import { api, type ProviderPool, type ModelConnection, type RuntimeModel } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import { useUnsavedNavigation } from '../../app/UnsavedChanges';
import type { SavedProvider } from '../../app/types';
import { asSavedProvider, isOpenAiOAuthConnection } from '../../app/useRuntimeDashboard';
import { modelConnectionsApi, type OpenAiOAuthConnection } from './modelConnectionsApi';
import { compatiblePoolMembers, isProviderPool } from './providerPools';
import { useClaudeCodeLoginFlow } from './useClaudeCodeLoginFlow';
import { useOpenAiOAuthConnectionFlow } from './useOpenAiOAuthConnectionFlow';

// Only render local copy: legacy OAuth responses can include provider diagnostics.
function oauthProblem(error: unknown, saving: boolean) {
  const { code, message, status } = (error ?? {}) as {
    code?: unknown;
    message?: unknown;
    status?: number;
  };
  for (const value of [code, message]) {
    if (typeof value !== 'string') continue;
    if (value === 'model_oauth_access_token_expiry_required')
      return 'The access token has no readable expiry. Paste the complete access token, or leave it blank to replace only the refresh token.';
    if (value === 'model_oauth_tokens_conflicting_auth')
      return 'Clear the API key before saving OAuth tokens.';
    if (value === 'model_oauth_tokens_invalid')
      return 'Paste individual token values, not the entire credentials file.';
    if (
      /^model_auth_refresh_(invalid_grant|token_(expired|invalidated|required|reused|revoked))$/.test(
        value,
      )
    )
      return 'The saved refresh token cannot be used. Save a current refresh token or sign in again.';
    if (/^(model_auth_refresh_|openai_oauth_)/.test(value))
      return 'Credential refresh failed. Retry, or save a current refresh token or sign in again.';
    if (/^model_discovery_failed:(401|403)$/.test(value))
      return 'The provider denied access. Check account permissions or sign in again.';
  }
  if (status === 401 || status === 403) return 'Access denied. Check your sign-in and permissions.';
  return saving ? 'Check the connection and token fields, then save again.' : null;
}

function routingDraft(item?: SavedProvider) {
  const pool = item?.pool;
  return {
    sticky: pool?.sticky ?? true,
    routingStrategy:
      pool?.routingStrategy ?? (item?.apiType === 'openai-lb' ? 'five_hour_first' : 'balanced'),
    headroomPercent: String(pool?.headroomPercent ?? 5),
    memberPriorities: Object.fromEntries(
      Object.entries(pool?.memberPriorities ?? {}).map(([id, value]) => [id, String(value)]),
    ),
  } satisfies {
    sticky: boolean;
    routingStrategy: NonNullable<ProviderPool['routingStrategy']>;
    headroomPercent: string;
    memberPriorities: Record<string, string>;
  };
}

const selectedRuntimeModels = (models: Array<string | RuntimeModel> = []): RuntimeModel[] =>
  models.map((model) => {
    if (typeof model === 'string') return { id: model, selected: true, acceptedInput: ['text'] };
    return {
      ...model,
      selected: model.selected ?? true,
      acceptedInput: model.acceptedInput ?? model.discoveredInput ?? ['text'],
    };
  });

type Options = {
  savedProviders?: SavedProvider[];
  loadBalancing?: boolean;
  onModelConnectionsChanged: () => Promise<void>;
};

export function useModelConnectionEditor({
  savedProviders = [],
  onModelConnectionsChanged,
  loadBalancing = false,
}: Options) {
  const confirm = useConfirm();
  const navigate = useUnsavedNavigation();
  const editorGeneration = useRef(0);
  const isEditorCurrent = (generation: number) => generation === editorGeneration.current;
  useEffect(
    () => () => {
      editorGeneration.current += 1;
    },
    [],
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [provider, setProvider] = useState(loadBalancing ? 'OpenAI LB' : '');
  const [apiType, setApiType] = useState(loadBalancing ? 'openai-lb' : 'openai-chat-completions');
  const [poolEnabled, setPoolEnabled] = useState(true);
  const [preferEarlierReset, setPreferEarlierReset] = useState(false);
  const [memberConnectionIds, setMemberConnectionIds] = useState<string[]>([]);
  const poolConnection = isProviderPool(apiType);
  const poolMembers = compatiblePoolMembers(apiType, savedProviders);
  const missingPoolMembers = memberConnectionIds.filter(
    (id) => !poolMembers.some((member) => member.id === id),
  );
  const [routing, setRouting] = useState(() => routingDraft());
  const headroomPercent = Number(routing.headroomPercent);
  const memberPriorities = Object.fromEntries(
    memberConnectionIds.map((id) => [
      id,
      Number(Object.hasOwn(routing.memberPriorities, id) ? routing.memberPriorities[id] : 1),
    ]),
  );
  const routingError =
    !routing.headroomPercent.trim() || !(headroomPercent >= 0 && headroomPercent <= 100)
      ? 'Headroom must be between 0 and 100%.'
      : Object.values(memberPriorities).some((n) => !Number.isSafeInteger(n) || n < 1)
        ? 'Custom priorities must be whole numbers from 1 to 9007199254740991.'
        : '';
  const pool = {
    enabled: poolEnabled,
    memberConnectionIds,
    ...routing,
    headroomPercent,
    memberPriorities,
    preferEarlierReset,
  };
  const [url, setUrl] = useState('');
  const antigravity = apiType === 'antigravity';
  const [antigravityAuthenticated, setAntigravityAuthenticated] = useState(false);
  const connectionReady = Boolean(
    provider.trim() &&
      (antigravity
        ? editingId && antigravityAuthenticated
        : poolConnection
          ? memberConnectionIds.length && !missingPoolMembers.length && !routingError
          : url.trim()),
  );
  const [apiKey, setApiKey] = useState('');
  const [apiKeyConfigured, setApiKeyConfigured] = useState(false);
  const [oauthConnection, setOauthConnection] = useState(false);
  const [autoUseExpiringResets, setAutoUseExpiringResets] = useState(false);
  const canAutoUseExpiringResets = Boolean(
    editingId &&
      !loadBalancing &&
      !poolConnection &&
      oauthConnection &&
      apiType === 'openai-responses',
  );
  const [oauthIdToken, setOauthIdToken] = useState('');
  const [oauthAccessToken, setOauthAccessToken] = useState('');
  const [oauthRefreshToken, setOauthRefreshToken] = useState('');
  // Count user edits independently of the saved value: clearing and retyping the
  // same secret during refresh is still a new draft, not the submitted secret.
  const secretEdits = useRef([0, 0, 0, 0]);
  const editSecret = (index: number, setter: (value: string) => void, value: string) => {
    secretEdits.current[index] += 1;
    setter(value);
  };
  const [availableModels, setAvailableModels] = useState<RuntimeModel[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [manualModel, setManualModel] = useState('');
  const [connected, setConnected] = useState(false);
  const [savedProvidersOpen, setSavedProvidersOpen] = useState(false);
  const [requestState, setRequestState] = useState<'idle' | 'connecting' | 'saving'>('idle');
  const [tokenSaveError, setTokenSaveError] = useState('');
  const [requestError, setRequestError] = useState('');
  // Disclosure state belongs to the current editor, not to generic save/delete errors.
  const [connectionRecoveryRequired, setConnectionRecoveryRequired] = useState(false);
  const [oauthModal, setOauthModal] = useState<'openai' | 'anthropic' | null>(null);
  const draft = JSON.stringify([
    editingId,
    provider,
    apiType,
    poolEnabled,
    memberConnectionIds,
    url,
    apiKey,
    oauthIdToken,
    oauthAccessToken,
    oauthRefreshToken,
    availableModels,
    autoUseExpiringResets,
    preferEarlierReset,
    routing,
  ]);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const writePending = useRef(false);
  const savedFingerprint = useRef<string | null>(null);
  const [baseline, setBaseline] = useState(() =>
    JSON.stringify([
      null,
      loadBalancing ? 'OpenAI LB' : '',
      loadBalancing ? 'openai-lb' : 'openai-chat-completions',
      true,
      [],
      '',
      '',
      '',
      '',
      '',
      [],
      false,
      false,
      routingDraft(),
    ]),
  );

  const resetProvider = () => {
    editorGeneration.current += 1;
    savedFingerprint.current = null;
    writePending.current = false;
    setEditingId(null);
    setConnectionRecoveryRequired(false);
    setPoolEnabled(true);
    setPreferEarlierReset(false);
    setRouting(routingDraft());
    setMemberConnectionIds([]);
    setProvider(loadBalancing ? 'OpenAI LB' : '');
    setApiType(loadBalancing ? 'openai-lb' : 'openai-chat-completions');
    setUrl('');
    setApiKey('');
    setApiKeyConfigured(false);
    setAntigravityAuthenticated(false);
    setOauthConnection(false);
    setAutoUseExpiringResets(false);
    setTokenSaveError('');
    setOauthIdToken('');
    setOauthAccessToken('');
    setOauthRefreshToken('');
    setAvailableModels([]);
    setSelectedModelId(null);
    setManualModel('');
    setConnected(false);
    setRequestState('idle');
    setRequestError('');
    setBaseline(
      JSON.stringify([
        null,
        loadBalancing ? 'OpenAI LB' : '',
        loadBalancing ? 'openai-lb' : 'openai-chat-completions',
        true,
        [],
        '',
        '',
        '',
        '',
        '',
        [],
        false,
        false,
        routingDraft(),
      ]),
    );
    resetClaudeLogin();
    resetOpenAiOAuth();
  };

  const connect = async (
    connection?: OpenAiOAuthConnection,
    isCurrent = () => true,
    importingClaude = false,
  ) => {
    if (writePending.current) return [];
    const google = connection ? connection.apiType === 'antigravity' : antigravity;
    const discoveryProvider = connection ? (connection.provider ?? 'OpenAI') : provider;
    const discoveryUrl = connection
      ? (connection.baseUrl ?? 'https://chatgpt.com/backend-api')
      : url;
    if (
      connection ? !discoveryProvider.trim() || (!google && !discoveryUrl.trim()) : !connectionReady
    )
      return availableModels;
    const reconnectingDraft =
      google && connection && editingId === connection.id && draft !== baseline;
    const submitted =
      connection && !reconnectingDraft ? selectedRuntimeModels(connection.models) : availableModels;
    const generation = ++editorGeneration.current;
    const current = () => isEditorCurrent(generation) && isCurrent();
    setRequestState('connecting');
    setRequestError('');
    try {
      const result = await modelConnectionsApi.discover({
        ...((connection?.id ?? editingId) ? { id: connection?.id ?? editingId! } : {}),
        provider: discoveryProvider.trim(),
        apiType: connection ? (connection.apiType ?? 'openai-responses') : apiType,
        ...(google
          ? {}
          : !connection && poolConnection
            ? { pool }
            : { baseUrl: discoveryUrl.trim(), apiKey: connection ? '' : apiKey }),
        models: submitted,
      });
      if (!current()) return [];
      if (result.discovery?.status === 'error' || result.discovery?.error)
        throw Object.assign(new Error(result.discovery.error || 'Discovery failed'), {
          code: result.discovery.code,
        });
      // Discovery supplies defaults for new OAuth IDs, never an override of user choices.
      const prior = new Map(submitted.map((model) => [model.id, model]));
      const models =
        poolConnection || loadBalancing
          ? result.models
          : result.models.map((model) => {
              const existing = prior.get(model.id);
              if (existing) return { ...model, selected: existing.selected ?? true };
              return connection || oauthConnection || google || importingClaude
                ? model
                : { ...model, selected: false };
            });
      setAvailableModels((current) => {
        if (!google) return models;
        // A reconnect can finish while the operator is editing a saved model.
        const latest = new Map(current.map((model) => [model.id, model]));
        return models.map((model) => {
          const edited = latest.get(model.id);
          const original = prior.get(model.id);
          if (!edited || !original) return model;
          return {
            ...model,
            selected: edited.selected ?? model.selected,
            ...(edited.contextWindowMode ||
            edited.contextWindowOverride !== undefined ||
            model.contextWindowOverride !== undefined ||
            edited.contextWindowOverride !== original.contextWindowOverride
              ? {
                  contextWindowMode: edited.contextWindowMode,
                  contextWindowOverride: edited.contextWindowOverride,
                  contextWindow:
                    edited.contextWindowMode === 'auto'
                      ? model.discoveredContextWindow
                      : edited.contextWindow,
                }
              : {}),
            ...(edited.acceptedInputOverride ||
            model.acceptedInputOverride ||
            edited.acceptedInputOverride !== original.acceptedInputOverride
              ? {
                  acceptedInputOverride: edited.acceptedInputOverride,
                  acceptedInput: edited.acceptedInputOverride ?? model.discoveredInput ?? ['text'],
                }
              : {}),
            ...(edited.acceptedOutputOverride ||
            model.acceptedOutputOverride ||
            edited.acceptedOutputOverride !== original.acceptedOutputOverride
              ? {
                  acceptedOutputOverride: edited.acceptedOutputOverride,
                  acceptedOutput: edited.acceptedOutputOverride ??
                    model.discoveredOutput ?? ['text'],
                }
              : {}),
          };
        });
      });
      setSelectedModelId((id) =>
        google && models.some((model) => model.id === id) ? id : (models[0]?.id ?? null),
      );
      setConnected(true);
      setConnectionRecoveryRequired(false);
      return models;
    } catch (error) {
      if (!current()) return [];
      setConnected(true);
      // Network and discovery-envelope errors may also need URL/credential repair.
      // Keep recovery open through retries without guessing from error messages.
      setConnectionRecoveryRequired(true);
      const oauth = !google && (connection ? connection.authConfigured : oauthConnection);
      const reason = oauthProblem(error, false);
      if (oauth || reason) {
        const safe = reason ?? 'Check the connection and retry.';
        setRequestError(`Could not discover models: ${safe}`);
        if (connection && !google) throw new Error(safe);
      } else {
        setRequestError(
          error instanceof Error
            ? `Could not discover models: ${error.message}.${google ? '' : ' Add model IDs manually.'}`
            : `Could not discover models.${google ? '' : ' Add model IDs manually.'}`,
        );
      }
      if (importingClaude || (connection && !google)) throw error;
      return availableModels;
    } finally {
      if (current()) setRequestState('idle');
    }
  };

  const saveProvider = async (modelsOverride?: RuntimeModel[], onSaved?: () => void) => {
    const models = modelsOverride ?? availableModels;
    if (writePending.current || requestState !== 'idle' || !connectionReady) return false;
    if (savedFingerprint.current === draft) {
      setRequestError('Provider already saved. Refresh the connection list before editing again.');
      return false;
    }
    writePending.current = true;
    const snapshot = draft;
    const submittedSecretEdits = [...secretEdits.current];
    const generation = ++editorGeneration.current;
    setRequestState('saving');
    setTokenSaveError('');
    setRequestError('');
    try {
      await api('/api/settings/model-connections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(editingId ? { id: editingId } : {}),
          provider: provider.trim(),
          apiType,
          ...(canAutoUseExpiringResets ? { autoUseExpiringResets } : {}),
          ...(poolConnection ? { pool } : antigravity ? {} : { baseUrl: url.trim() }),
          ...(!antigravity && !poolConnection && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(!antigravity &&
          !poolConnection &&
          (oauthIdToken.trim() || oauthAccessToken.trim() || oauthRefreshToken.trim())
            ? {
                oauthTokens: {
                  ...(oauthIdToken.trim() ? { id_token: oauthIdToken.trim() } : {}),
                  ...(oauthAccessToken.trim() ? { access_token: oauthAccessToken.trim() } : {}),
                  ...(oauthRefreshToken.trim() ? { refresh_token: oauthRefreshToken.trim() } : {}),
                },
              }
            : {}),
          ...(!poolConnection ? { models } : {}),
        }),
      });
      // Only clear fields untouched since this POST began. An intervening edit
      // must survive even when the user retypes the exact submitted value.
      if (isEditorCurrent(generation)) {
        if (secretEdits.current[0] === submittedSecretEdits[0]) setApiKey('');
        if (secretEdits.current[1] === submittedSecretEdits[1]) setOauthIdToken('');
        if (secretEdits.current[2] === submittedSecretEdits[2]) setOauthAccessToken('');
        if (secretEdits.current[3] === submittedSecretEdits[3]) setOauthRefreshToken('');
      }
      // The write succeeded even if the subsequent inventory refresh fails. Do not
      // retry a POST with consumed credentials or discard edits made while saving.
      const accepted = JSON.stringify(
        JSON.parse(snapshot).map((value: unknown, index: number) =>
          index >= 6 && index <= 9 ? '' : value,
        ),
      );
      if (isEditorCurrent(generation)) {
        savedFingerprint.current = accepted;
        setBaseline(accepted);
      }
      try {
        await onModelConnectionsChanged();
      } catch (error) {
        if (isEditorCurrent(generation))
          setRequestError(
            error instanceof Error
              ? `Provider saved, but refresh failed: ${error.message}`
              : 'Provider saved, but refresh failed.',
          );
        return false;
      }
      if (!isEditorCurrent(generation)) return false;
      // The post-write clear may already have rendered. Compare edit sequence,
      // not current values, so cleared secrets do not look like fresh changes.
      if (secretEdits.current.some((count, index) => count !== submittedSecretEdits[index]))
        return false;
      if (
        JSON.stringify(
          JSON.parse(latestDraft.current).map((value: unknown, index: number) =>
            index >= 6 && index <= 9 ? '' : value,
          ),
        ) !==
        JSON.stringify(
          JSON.parse(snapshot).map((value: unknown, index: number) =>
            index >= 6 && index <= 9 ? '' : value,
          ),
        )
      )
        return false;
      setSavedProvidersOpen(true);
      resetProvider();
      onSaved?.();
      return true;
    } catch (error) {
      if (!isEditorCurrent(generation)) return false;
      if (oauthIdToken || oauthAccessToken || oauthRefreshToken) {
        setTokenSaveError(`Could not save provider: ${oauthProblem(error, true)}`);
      } else if (oauthConnection) {
        setRequestError(`Provider save failed. ${oauthProblem(error, true)}`);
      } else
        setRequestError(
          error instanceof Error
            ? `Could not save provider: ${error.message}`
            : 'Could not save provider.',
        );
      return false;
    } finally {
      if (isEditorCurrent(generation)) {
        writePending.current = false;
        setRequestState('idle');
      }
    }
  };

  const applyOAuthConnection = (connection: OpenAiOAuthConnection) => {
    editorGeneration.current += 1;
    savedFingerprint.current = null;
    writePending.current = false;
    setTokenSaveError('');
    setOauthAccessToken('');
    setOauthRefreshToken('');
    setOauthIdToken('');
    setEditingId(connection.id);
    setConnectionRecoveryRequired(false);
    setProvider(connection.provider ?? 'OpenAI');
    setApiType(connection.apiType ?? 'openai-responses');
    setUrl(connection.baseUrl ?? 'https://chatgpt.com/backend-api');
    setApiKey('');
    setApiKeyConfigured(Boolean(connection.apiKeyConfigured || connection.authConfigured));
    setOauthConnection(Boolean(connection.authConfigured));
    setAutoUseExpiringResets(connection.autoUseExpiringResets === true);
    setPreferEarlierReset(false);
    setRouting(routingDraft());
    const models = selectedRuntimeModels(connection.models);
    setAvailableModels(models);
    setSelectedModelId(models[0]?.id ?? null);
    setConnected(Boolean(connection.authConfigured || connection.apiKeyConfigured));
    setBaseline(
      JSON.stringify([
        connection.id,
        connection.provider ?? 'OpenAI',
        connection.apiType ?? 'openai-responses',
        true,
        [],
        connection.baseUrl ?? 'https://chatgpt.com/backend-api',
        '',
        '',
        '',
        '',
        models,
        connection.autoUseExpiringResets === true,
        false,
        routingDraft(),
      ]),
    );
  };

  const openAiFlow = useOpenAiOAuthConnectionFlow({
    onConnection: applyOAuthConnection,
    onAuthorized: async (connection, isCurrent) => {
      await connect(connection, isCurrent);
      if (!isCurrent()) return;
      const generation = editorGeneration.current;
      await onModelConnectionsChanged();
      if (isEditorCurrent(generation) && isCurrent()) setOauthModal(null);
    },
  });
  const claudeFlow = useClaudeCodeLoginFlow({
    onConnection: applyOAuthConnection,
    onImported: async (_login, isCurrent) => {
      const generation = editorGeneration.current;
      await onModelConnectionsChanged();
      if (!isCurrent() || !isEditorCurrent(generation)) return;
      // Discovery advances the editor generation; retain that owner across its await.
      const discovery = connect(undefined, isCurrent, true);
      const discoveryGeneration = editorGeneration.current;
      const discoveredModels = await discovery;
      if (!isCurrent() || !isEditorCurrent(discoveryGeneration)) return;
      await saveProvider(discoveredModels, () => setOauthModal(null));
    },
  });
  const { reset: resetOpenAiOAuth } = openAiFlow;
  const { reset: resetClaudeLogin } = claudeFlow;

  const toggleModel = (id: string) =>
    setAvailableModels((all) =>
      all.map((model) =>
        model.id === id ? { ...model, selected: model.selected === false } : model,
      ),
    );

  const toggleModelInput = (id: string, input: 'text' | 'image') =>
    setAvailableModels((all) =>
      all.map((model) => {
        if (model.id !== id) return model;
        const acceptedInput = model.acceptedInput ?? model.discoveredInput ?? ['text'];
        const acceptedInputOverride = acceptedInput.includes(input)
          ? acceptedInput.filter((type) => type !== input)
          : [...acceptedInput, input];
        return { ...model, acceptedInput: acceptedInputOverride, acceptedInputOverride };
      }),
    );

  const toggleModelOutput = (
    id: string,
    output: 'text' | 'audio' | 'image' | 'gif' | 'video' | 'file',
  ) =>
    setAvailableModels((all) =>
      all.map((model) => {
        if (model.id !== id) return model;
        const acceptedOutput = model.acceptedOutput ?? model.discoveredOutput ?? ['text'];
        const acceptedOutputOverride = acceptedOutput.includes(output)
          ? acceptedOutput.filter((type) => type !== output)
          : [...acceptedOutput, output];
        return { ...model, acceptedOutput: acceptedOutputOverride, acceptedOutputOverride };
      }),
    );

  const setModelOutputAuto = (id: string, enabled: boolean) =>
    setAvailableModels((all) =>
      all.map((model) => {
        if (model.id !== id) return model;
        if (enabled)
          return {
            ...model,
            acceptedOutput: model.discoveredOutput ?? ['text'],
            acceptedOutputOverride: undefined,
          };
        const acceptedOutput = model.acceptedOutput ?? model.discoveredOutput ?? ['text'];
        return { ...model, acceptedOutput, acceptedOutputOverride: acceptedOutput };
      }),
    );

  const setModelContextAuto = (id: string, enabled: boolean) =>
    setAvailableModels((all) =>
      all.map((model) => {
        if (model.id !== id) return model;
        if (enabled)
          return {
            ...model,
            contextWindow: model.discoveredContextWindow,
            contextWindowOverride: undefined,
            contextWindowMode: 'auto',
          };
        const value =
          model.contextWindowOverride ?? model.contextWindow ?? model.discoveredContextWindow;
        return {
          ...model,
          contextWindow: value,
          contextWindowMode: 'manual',
          ...(value ? { contextWindowOverride: value } : { contextWindowOverride: undefined }),
        };
      }),
    );

  const setModelContextOverride = (id: string, value: number | undefined) =>
    setAvailableModels((all) =>
      all.map((model) =>
        model.id === id
          ? {
              ...model,
              contextWindow: value,
              contextWindowOverride: value,
              contextWindowMode: 'manual',
            }
          : model,
      ),
    );

  const setModelInputAuto = (id: string, enabled: boolean) =>
    setAvailableModels((all) =>
      all.map((model) => {
        if (model.id !== id) return model;
        if (enabled)
          return {
            ...model,
            acceptedInput: model.discoveredInput ?? ['text'],
            acceptedInputOverride: undefined,
          };
        const acceptedInput = model.acceptedInput ?? model.discoveredInput ?? ['text'];
        return { ...model, acceptedInput, acceptedInputOverride: acceptedInput };
      }),
    );

  const addManualModel = () => {
    const id = manualModel.trim();
    if (!id) return;
    setAvailableModels((all) =>
      all.some((model) => model.id === id)
        ? all
        : [...all, { id, selected: true, manual: true, acceptedInput: ['text'] }],
    );
    setManualModel('');
  };

  const deleteManualModel = (id: string) =>
    setAvailableModels((all) => all.filter((model) => model.id !== id));

  const editProvider = (item: SavedProvider) => {
    editorGeneration.current += 1;
    savedFingerprint.current = null;
    writePending.current = false;
    setRequestState('idle');
    setEditingId(item.id);
    setConnectionRecoveryRequired(false);
    setProvider(item.provider);
    setApiType(item.apiType);
    setPoolEnabled(item.pool?.enabled ?? true);
    setRouting(routingDraft(item));
    setPreferEarlierReset(item.pool?.preferEarlierReset === true);
    setMemberConnectionIds(item.pool?.memberConnectionIds ?? []);
    setUrl(item.url);
    setApiKey('');
    setTokenSaveError('');
    setOauthIdToken('');
    setOauthAccessToken('');
    setOauthRefreshToken('');
    setApiKeyConfigured(item.apiKeyConfigured === true);
    setAntigravityAuthenticated(item.authConfigured === true);
    setOauthConnection(isOpenAiOAuthConnection(item));
    setAutoUseExpiringResets(item.autoUseExpiringResets === true);
    const models =
      item.connectionModels ??
      item.models.map((id) => {
        const discoveredInput = item.modelDiscoveredInputs?.[id];
        const acceptedInputOverride = item.modelInputOverrides?.[id];
        return {
          id,
          selected: true,
          manual: item.manualModels?.[id] === true,
          displayName: item.modelLabels?.[id],
          reasoningEfforts: item.modelEfforts?.[id],
          defaultReasoningEffort: item.defaultEfforts?.[id],
          contextWindow: item.modelContextWindows?.[id],
          discoveredContextWindow: item.modelDiscoveredContextWindows?.[id],
          contextWindowOverride: item.modelContextWindowOverrides?.[id],
          discoveredInput,
          acceptedInputOverride,
          acceptedInput: acceptedInputOverride ?? discoveredInput ?? ['text'],
          discoveredOutput: item.modelDiscoveredOutputs?.[id],
          acceptedOutputOverride: item.modelOutputOverrides?.[id],
          acceptedOutput: item.modelOutputOverrides?.[id] ??
            item.modelDiscoveredOutputs?.[id] ?? ['text'],
        };
      });
    setAvailableModels(models);
    setSelectedModelId(models[0]?.id ?? null);
    setConnected(item.apiType !== 'antigravity' || item.authConfigured === true);
    setBaseline(
      JSON.stringify([
        item.id,
        item.provider,
        item.apiType,
        item.pool?.enabled ?? true,
        item.pool?.memberConnectionIds ?? [],
        item.url,
        '',
        '',
        '',
        '',
        models,
        item.autoUseExpiringResets === true,
        item.pool?.preferEarlierReset === true,
        routingDraft(item),
      ]),
    );
    setRequestError('');
    resetClaudeLogin();
    resetOpenAiOAuth();
  };

  const acceptAntigravity = (connection: ModelConnection) => {
    const current = savedProviders.find((provider) => provider.id === connection.id);
    if (editingId === connection.id && draft !== baseline) {
      // Re-authentication must not discard a pending rename or model edits.
      setAntigravityAuthenticated(true);
      setConnected(true);
    } else {
      editProvider(asSavedProvider(connection));
    }
    void connect(connection);
    const generation = editorGeneration.current;
    void onModelConnectionsChanged().catch(() => {
      if (isEditorCurrent(generation)) {
        setRequestError(
          `Google sign-in succeeded. Could not refresh saved providers${current ? '.' : '; reopen Models to reload the list.'}`,
        );
      }
    });
  };

  const deleteProvider = async (item: SavedProvider) => {
    const generation = editorGeneration.current;
    if (
      !(await confirm({
        title: 'Delete provider?',
        message:
          item.apiType === 'antigravity'
            ? `Delete ${item.provider}? This removes its saved Google sign-in and connection.`
            : `Delete ${item.provider}? This removes its saved connection.`,
        confirmLabel: 'Delete provider',
        tone: 'danger',
      }))
    )
      return;
    if (isEditorCurrent(generation)) setRequestError('');
    try {
      await api(`/api/settings/model-connections/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
      });
      await onModelConnectionsChanged();
      if (isEditorCurrent(generation) && editingId === item.id) resetProvider();
    } catch (error) {
      if (isEditorCurrent(generation))
        setRequestError(
          error instanceof Error
            ? `Could not delete provider: ${error.message}`
            : 'Could not delete provider.',
        );
    }
  };

  const draftActions = useGeneralActions(
    {
      dirty: draft !== baseline,
      busy: requestState !== 'idle',
      save: () => saveProvider(),
      discard: () => {
        const [
          id,
          name,
          type,
          enabled,
          members,
          baseUrl,
          ,
          ,
          ,
          ,
          models,
          autoResets,
          resetPreference,
          savedRouting,
        ] = JSON.parse(baseline) as [
          string | null,
          string,
          string,
          boolean,
          string[],
          string,
          string,
          string,
          string,
          string,
          RuntimeModel[],
          boolean,
          boolean,
          typeof routing,
        ];
        editorGeneration.current += 1;
        setEditingId(id);
        setConnectionRecoveryRequired(false);
        setProvider(name);
        setApiType(type);
        setPoolEnabled(enabled);
        setRouting(savedRouting);
        setPreferEarlierReset(resetPreference);
        setMemberConnectionIds(members);
        setUrl(baseUrl);
        setAutoUseExpiringResets(autoResets);
        setAvailableModels(models);
        setApiKey('');
        setTokenSaveError('');
        setOauthIdToken('');
        setOauthAccessToken('');
        setOauthRefreshToken('');
        setSelectedModelId(models[0]?.id ?? null);
        setConnected(Boolean(id && (type !== 'antigravity' || antigravityAuthenticated)));
        setManualModel('');
        setRequestError('');
      },
    },
    !connectionReady,
  );

  const openAntigravityOAuth = (
    open: (target: { connectionId: string } | { provider: string }) => void,
  ) => {
    if (requestState !== 'idle') return;
    if (editingId) {
      if (antigravity) open({ connectionId: editingId });
      return;
    }
    // Enrollment creates a saved connection. Leave the draft intact until authorization succeeds.
    const start = () => {
      const taken = new Set(savedProviders.map((item) => item.provider.trim().toLowerCase()));
      let name = 'Antigravity';
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `Antigravity ${n}`;
      open({ provider: provider.trim() || name });
    };
    if (
      url ||
      apiKey ||
      availableModels.length ||
      manualModel ||
      oauthIdToken ||
      oauthAccessToken ||
      oauthRefreshToken
    ) {
      const generation = editorGeneration.current;
      return confirm({
        title: 'Switch to Antigravity?',
        message:
          'Signing in will replace the current unsaved connection details. Canceling sign-in keeps your draft.',
        confirmLabel: 'Continue',
      }).then((accepted) => {
        if (accepted && isEditorCurrent(generation) && latestDraft.current === draft) start();
      });
    }
    start();
  };

  const openOpenAiOAuth = () =>
    navigate(() => {
      if (editingId) resetOpenAiOAuth();
      else resetProvider();
      setOauthModal('openai');
    });
  const openAnthropicOAuth = () => {
    setApiType('anthropic-messages');
    setOauthModal('anthropic');
  };

  const changeApiType = async (next: string) => {
    if (next === apiType || writePending.current) return;
    if (editingId && (antigravity || next === 'antigravity')) return;
    if (antigravity || next === 'antigravity') {
      if (availableModels.length || manualModel) {
        const generation = editorGeneration.current;
        const discard = await confirm({
          title: 'Discard model selections?',
          message: 'Changing API type clears this model list and any unsaved model edits.',
          confirmLabel: 'Discard',
        });
        if (
          !discard ||
          !isEditorCurrent(generation) ||
          latestDraft.current !== draft ||
          writePending.current
        )
          return;
      }
      setManualModel('');
      editorGeneration.current += 1;
      setRequestState('idle');
      setRequestError('');
      setConnectionRecoveryRequired(false);
      setConnected(false);
      setAvailableModels([]);
      setSelectedModelId(null);
    }
    if (isProviderPool(next) && poolConnection) {
      editorGeneration.current += 1;
      setMemberConnectionIds([]);
      setAvailableModels([]);
      setRequestError('');
      setRequestState('idle');
    } else if (isProviderPool(next) || poolConnection) {
      resetProvider();
      setProvider(
        next === 'openai-lb' ? 'OpenAI LB' : next === 'anthropic-lb' ? 'Anthropic LB' : '',
      );
    } else {
      editorGeneration.current += 1;
      setRequestState('idle');
    }
    setApiType(next);
  };
  const togglePoolMember = (id: string) => {
    if (writePending.current) return;
    editorGeneration.current += 1;
    setRequestState('idle');
    setRequestError('');
    setMemberConnectionIds((ids) =>
      ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id],
    );
    setAvailableModels([]);
    setSelectedModelId(null);
    setConnected(false);
  };

  return {
    antigravity,
    antigravityAuthenticated,
    acceptAntigravity,
    poolConnection,
    poolEnabled,
    setPoolEnabled,
    routing,
    setRouting,
    routingError,
    preferEarlierReset,
    setPreferEarlierReset,
    poolMembers,
    memberConnectionIds,
    missingPoolMembers,
    togglePoolMember,
    draftActions,
    connectionReady,
    editingId,
    provider,
    setProvider,
    apiType,
    setApiType: (next: string) => void changeApiType(next),
    url,
    setUrl,
    apiKey,
    setApiKey: (value: string) => editSecret(0, setApiKey, value),
    apiKeyConfigured,
    oauthConnection,
    canAutoUseExpiringResets,
    autoUseExpiringResets,
    setAutoUseExpiringResets,
    oauthIdToken,
    setOauthIdToken: (value: string) => editSecret(1, setOauthIdToken, value),
    oauthAccessToken,
    setOauthAccessToken: (value: string) => editSecret(2, setOauthAccessToken, value),
    oauthRefreshToken,
    setOauthRefreshToken: (value: string) => editSecret(3, setOauthRefreshToken, value),
    availableModels,
    manualModel,
    setManualModel,
    connected,
    savedProvidersOpen,
    setSavedProvidersOpen,
    requestState,
    tokenSaveError,
    requestError,
    connectionRecoveryRequired,
    oauthModal,
    setOauthModal,
    openAiFlow,
    claudeFlow,
    resetProvider: () => navigate(resetProvider),
    connect,
    saveProvider: async (modelsOverride?: RuntimeModel[], onSaved?: () => void) => {
      await saveProvider(modelsOverride, onSaved);
    },
    toggleModel,
    toggleModelInput,
    setModelInputAuto,
    setModelContextAuto,
    setModelContextOverride,
    toggleModelOutput,
    setModelOutputAuto,
    addManualModel,
    deleteManualModel,
    selectedModelId,
    setSelectedModelId,
    editProvider: (item: SavedProvider) => {
      if (item.id !== editingId) navigate(() => editProvider(item));
    },
    deleteProvider,
    openAntigravityOAuth,
    openOpenAiOAuth,
    openAnthropicOAuth,
  };
}
