import { MODEL_REASONING_EFFORTS } from './model-settings-normalization.mjs';
import { normalizeCodexModelSelection } from './codex-model-selection.mjs';

export function supportedEfforts(harness, model) {
  // Only Burrow and Codex implement explicit effort control.
  if (harness !== 'burrow' && harness !== 'codex') return [];
  const declared = (Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : [])
    .filter(value => MODEL_REASONING_EFFORTS.includes(value));
  // Burrow's direct adapter has an explicit off control. Codex's app-server
  // forwards an explicit effort verbatim; off is only valid if advertised.
  return [...new Set(harness === 'burrow' ? ['off', ...declared] : declared)];
}

// Effort belongs to the selected pair, never to a sibling harness or model.
export function normalizeBurrowModelSelection(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return normalizeCodexModelSelection(input);
  const { reasoningEffort, ...selection } = input;
  const pair = normalizeCodexModelSelection(selection);
  if (reasoningEffort == null) return pair;
  if (!MODEL_REASONING_EFFORTS.includes(reasoningEffort)) {
    throw Object.assign(new Error('model_reasoning_effort_invalid'), { statusCode: 400 });
  }
  return { ...pair, reasoningEffort };
}
