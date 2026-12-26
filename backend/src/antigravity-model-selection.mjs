import { ANTIGRAVITY_API } from './antigravity-api.mjs';
import { antigravityModelSlug } from './antigravity-credential.mjs';

const fail = code => { throw Object.assign(new Error(code), { statusCode: 400 }); };

export const ANTIGRAVITY_SELECTION_ACTIONS = Object.freeze({
  antigravity_model_selection_required: 'Choose an Antigravity connection and model in Minion settings.',
  antigravity_model_selection_invalid: 'Supply antigravityModel as null or a complete connectionId and model pair.',
  antigravity_connection_not_found: 'Choose an existing Antigravity model connection in Minion settings.',
  antigravity_connection_ineligible: 'Choose an enabled Google Antigravity model connection in Minion settings.',
  antigravity_auth_required: 'Connect Antigravity in Settings → Connections → Models.',
  antigravity_model_not_enabled: 'Discover and enable the exact model on the selected Antigravity connection, or choose another model.',
  antigravity_model_settings_store_required: 'Restore the model settings store before spawning Antigravity.',
});

export function normalizeAntigravityModelSelection(input) {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['connectionId', 'model'].includes(key))
    || !['connectionId', 'model'].every(key => typeof input[key] === 'string' && input[key].trim())
    || !antigravityModelSlug.test(input.model.trim())) fail('antigravity_model_selection_invalid');
  return { connectionId: input.connectionId.trim(), model: input.model.trim() };
}

export async function validateAntigravityModelSelection(models, selection) {
  if (!selection) fail('antigravity_model_selection_required');
  const normalized = normalizeAntigravityModelSelection(selection);
  if (!models?.get) fail('antigravity_model_settings_store_required');
  const connection = await models.get(normalized.connectionId);
  requireAntigravityModel(connection, normalized.model);
  return normalized;
}

function requireAntigravityModel(connection, model) {
  if (!connection) fail('antigravity_connection_not_found');
  if (connection.enabled === false || (connection.auth?.provider ?? connection.provider) !== 'google-antigravity' || connection.apiType !== ANTIGRAVITY_API) fail('antigravity_connection_ineligible');
  if (connection.authConfigured !== true) fail('antigravity_auth_required');
  const match = (connection.models || []).find(item => item.id === model && item.selected !== false && item.manual !== true
    && (item.acceptedInput ?? item.discoveredInput ?? ['text']).includes('text')
    && (item.acceptedOutput ?? item.discoveredOutput ?? ['text']).includes('text'));
  if (!match) fail('antigravity_model_not_enabled');
  return match;
}

// Chat requires both official CLI discovery facts and effective text access.
// User-projected capabilities alone must not turn an arbitrary model into a runner.
export function requireAntigravityChatModel(connection, { connectionId, model, reasoningEffort, autoReasoning, thinkingMode, temperature }) {
  if (!connection || connection.disabled || connection.id !== connectionId || connection.auth?.type !== 'oauth') fail('antigravity_connection_ineligible');
  if (typeof model !== 'string' || !antigravityModelSlug.test(model)) fail('antigravity_model_selection_invalid');
  const match = requireAntigravityModel(connection, model);
  if (match.selected !== true || match.manual !== false || !match.discoveredInput?.includes('text') || !match.discoveredOutput?.includes('text')) fail('antigravity_model_not_enabled');
  if (autoReasoning || (reasoningEffort != null && reasoningEffort !== 'off') || thinkingMode != null || temperature != null) fail('antigravity_tuning_unsupported');
  return match;
}
