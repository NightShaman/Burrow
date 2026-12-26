import type { ModelConnection, RuntimeModel } from './api';
import type { Agent, SavedProvider } from './types';

const supportsTextConversation = (model: RuntimeModel) =>
  (model.acceptedInput ?? model.discoveredInput ?? ['text']).includes('text') &&
  (model.acceptedOutput ?? model.discoveredOutput ?? ['text']).includes('text');

/** Antigravity enrolls real catalog entries only. Disconnected accounts remain in Settings. */
export function antigravitySelectableModels(connection: ModelConnection) {
  if (connection.enabled === false || connection.authConfigured !== true) return [];
  return connection.models.filter(
    (model) => model.selected !== false && model.manual !== true && supportsTextConversation(model),
  );
}

// Keep auxiliary settings (Dreams, schedules, Curator, etc.) on direct providers.
export const isAntigravity = (provider?: SavedProvider) => provider?.apiType === 'antigravity';
export const selectableConversationProviders = (providers: SavedProvider[]) =>
  providers.filter((provider) => !isAntigravity(provider));

/** Explicit choices include the OpenAI-compatible generated-artifact adapter.
 * Core alone resolves the unsaved default, which still requires text in/out. */
export function selectableChatProviders(
  providers: SavedProvider[],
  agent?: Pick<Agent, 'modAgent'>,
): SavedProvider[] {
  return providers.flatMap((provider) => {
    if (
      provider.enabled === false ||
      provider.disabled === true ||
      provider.pool?.enabled === false
    )
      return [];
    const acp = isAntigravity(provider);
    if (
      acp &&
      (agent?.modAgent ||
        provider.authConfigured !== true ||
        (provider.auth?.provider ?? provider.provider) !== 'google-antigravity' ||
        provider.auth?.type !== 'oauth')
    )
      return [];
    const metadata = new Map(provider.connectionModels?.map((model) => [model.id, model]));
    const isGoogleNative = ['google-generative-language', 'google-gemini', 'gemini'].includes(
      provider.apiType,
    );
    const canGenerate = ['openai-chat-completions', 'openai-responses', 'openai-lb'].includes(
      provider.apiType,
    );
    const text: string[] = [];
    const generated: string[] = [];
    for (const id of provider.models) {
      const model = metadata.get(id);
      if (!id.trim() || model?.selected === false) continue;
      // ACP accepts exact discovered CLI slugs, never manual or label-only inventory.
      if (
        acp &&
        (model?.selected !== true ||
          model.manual !== false ||
          !model.discoveredInput?.includes('text') ||
          !model.discoveredOutput?.includes('text') ||
          !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id))
      )
        continue;
      // Match Core's googleSupportsChat: omitted metadata is legacy-compatible;
      // a declared method list (including an empty one) is binding.
      const methods = model?.supportedGenerationMethods;
      if (isGoogleNative && methods && !methods.includes('generateContent')) continue;
      if (!model || supportsTextConversation(model)) {
        text.push(id);
      } else if (canGenerate) {
        const outputs = model.acceptedOutput ?? model.discoveredOutput ?? ['text'];
        if (
          !outputs.includes('text') &&
          (outputs.includes('image') || outputs.includes('gif') || outputs.includes('audio'))
        )
          generated.push(id);
      }
    }
    // Changing providers still starts with text when that provider offers it.
    const models = [...text, ...generated];
    return models.length
      ? [
          models.every((id, index) => id === provider.models[index]) &&
          models.length === provider.models.length
            ? provider
            : { ...provider, models },
        ]
      : [];
  });
}

export const reasoningEffortsForModel = (provider: SavedProvider | undefined, model: string) => [
  'off',
  ...(provider?.modelEfforts?.[model] ?? []).filter((effort) => effort !== 'off'),
];
export const defaultReasoningEffort = (provider: SavedProvider | undefined, model: string) =>
  isAntigravity(provider)
    ? 'off'
    : (provider?.defaultEfforts?.[model] ?? provider?.modelEfforts?.[model]?.[0] ?? 'off');

export const isNativeThinkingProvider = (provider: SavedProvider | undefined) =>
  provider?.apiType === 'anthropic-messages' || provider?.apiType === 'anthropic-lb';

export const thinkingModeLabel = (mode: string) =>
  ({
    default: 'Default',
    disabled: 'Disabled',
    adaptive: 'Adaptive',
    enabled: 'Manual',
    between_tools: 'No up-front thinking',
  })[mode] ?? mode;

/** Use the server's native capability projection, never model-name guesses.
 * A null mode is retained legacy intent, not an explicit provider default. */
export function nativeThinkingOptions(
  provider: SavedProvider | undefined,
  model: string,
  mode: string | null | undefined,
  effort: string,
) {
  const capabilities = provider?.connectionModels?.find((item) => item.id === model);
  const known = Array.isArray(capabilities?.thinkingModes);
  const modes = capabilities?.thinkingModes ?? ['default'];
  const legacyMode = !effort
    ? 'default'
    : effort === 'off'
      ? 'disabled'
      : modes.includes('adaptive')
        ? 'adaptive'
        : 'enabled';
  const resolvedMode = mode ?? legacyMode;
  const modeInvalid = (known || mode != null) && !modes.includes(resolvedMode);
  const efforts =
    mode == null
      ? [effort]
      : [
          'off',
          ...(capabilities?.thinkingEfforts?.[mode] ?? []).filter((value) => value !== 'off'),
        ];
  // Validate retained legacy intent using its established backend interpretation
  // only. These aliases never become editable choices or rewrite the raw value.
  const legacyEffort =
    ({ minimal: 'low', ultra: 'max' } as Record<string, string>)[effort] ?? effort;
  const legacyValid =
    effort === 'off' ||
    !effort ||
    (legacyMode === 'enabled'
      ? ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)
      : (capabilities?.thinkingEfforts?.[legacyMode]?.includes(legacyEffort) ?? !known));
  const effortInvalid = mode == null ? !legacyValid : !efforts.includes(effort);
  const legacyLabel = `Legacy · ${effort === 'off' ? 'Off' : thinkingModeLabel(legacyMode)}${modeInvalid ? ' (unsupported)' : ''}`;
  const issue = modeInvalid
    ? mode == null && effort === 'off'
      ? 'Saved Off cannot disable thinking on this model. Choose a thinking mode.'
      : 'The saved thinking mode is unavailable for this model. Choose a thinking mode.'
    : effortInvalid
      ? `Saved effort “${effort}” is unavailable for this mode. Choose an effort.`
      : '';
  return { modes, efforts, modeInvalid, effortInvalid, legacyLabel, issue };
}

/** Keep a known connection authoritative, even if it is no longer eligible.
 * A blank Core selection never inherits a browser catalog default. */
export function chatProvider(
  selected: Pick<Agent, 'provider' | 'modelConnectionId' | 'modAgent'> | undefined,
  providers: SavedProvider[],
): SavedProvider | undefined {
  const available = selectableChatProviders(providers, selected);
  if (selected?.modelConnectionId)
    return available.find((item) => item.id === selected.modelConnectionId);
  if (selected?.provider && !selected.modAgent)
    return available.find((item) => !isAntigravity(item) && item.provider === selected.provider);
}
