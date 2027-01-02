import type { MinionHarness, ModelConnection } from '../../app/api';
import { antigravitySelectableModels } from '../../app/modelSelectionOptions';
import type { SavedProvider } from '../../app/types';
export function minionProviders(
  connections: ModelConnection[],
  harness: MinionHarness,
): SavedProvider[] {
  return connections
    .filter(
      (c) =>
        c.enabled !== false &&
        (harness === 'antigravity'
          ? c.apiType === 'antigravity'
          : harness === 'burrow'
            ? c.apiType !== 'antigravity'
            : harness === 'gemini'
              ? c.apiType === 'google-generative-language' && c.geminiEligible === true
              : harness === 'codex'
                ? (c.apiType === 'openai-lb' && c.codexEligible === true) ||
                  (['openai-responses', 'openai-chat-completions'].includes(c.apiType) &&
                    c.auth?.type?.toLowerCase() === 'oauth' &&
                    c.auth?.provider?.toLowerCase() === 'openai')
                : (c.apiType === 'anthropic-lb' && c.claudeEligible === true) ||
                  (c.apiType === 'anthropic-messages' &&
                    c.auth?.type?.toLowerCase() === 'oauth' &&
                    ['anthropic', 'claude'].includes(c.auth?.provider?.toLowerCase() ?? ''))),
    )
    .map((c) =>
      savedProvider(
        c,
        c.apiType === 'antigravity'
          ? antigravitySelectableModels(c)
          : c.models.filter((m) => m.selected !== false),
      ),
    )
    .filter((p) => p.apiType !== 'antigravity' || p.models.length > 0);
}

function savedProvider(c: ModelConnection, models: ModelConnection['models']): SavedProvider {
  return {
    id: c.id,
    provider: c.provider,
    apiType: c.apiType,
    url: c.baseUrl,
    apiKey: '',
    connectionModels: models,
    modelEfforts: Object.fromEntries(models.map((m) => [m.id, m.reasoningEfforts ?? []])),
    models: models.map((m) => m.id),
    modelLabels: Object.fromEntries(c.models.map((m) => [m.id, m.displayName ?? m.id])),
  };
}
