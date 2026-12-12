// Connection workflows also return connections inside OAuth results. Apply this
// projection at their shared UI boundary so provider prompts never leave it.
export function projectModelSettings(value) {
  if (Array.isArray(value)) return value.map(projectModelSettings);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['persistentProfile', 'persistent_turn_budget', 'model_messages'].includes(key))
    .map(([key, item]) => [key, projectModelSettings(item)]));
}
