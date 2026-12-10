export const executionTargetDiscoveryHint = 'Call runtime_context_inspect with {"section":"environment"} and omit executionTarget. Use the exact environment.executionTargets[].id, not a hostname, display label, or targetId.';

/** Select an assigned host for a single operation; never probe or fall back. */
export function selectOperationExecutionContext(context, selection) {
  if (selection === undefined) return context;
  if (typeof selection !== 'string' || !selection) throw new Error(`execution_target_selection_invalid: ${executionTargetDiscoveryHint}`);
  const assignment = context?.executionTargets?.find(target => target.id === selection);
  if (!assignment) throw new Error(`execution_target_not_assigned:${selection.slice(0, 80)}. ${executionTargetDiscoveryHint}`);
  if (!['local', 'remote'].includes(assignment.kind)) throw new Error(`execution_target_unresolved:${selection}`);
  const { id, ...environment } = assignment;
  // Even explicit default selection must not mask an unavailable provider.
  const controller = assignment.kind === 'remote' ? context.executionProviders?.get?.(assignment.providerId) : null;
  if (assignment.kind === 'remote' && !controller) throw new Error(`execution_provider_unavailable:${assignment.providerId}`);
  const isDefault = selection === context.defaultExecutionTargetId;
  const selected = Object.freeze(environment);
  const descriptors = Object.getOwnPropertyDescriptors(context);
  const replace = (key, value) => { descriptors[key] = { value, enumerable: true, writable: false, configurable: false }; };
  if (!isDefault) {
    replace('workspaceRoot', assignment.workspaceRoot);
    replace('target', Object.freeze({ kind: 'filesystem', root: assignment.workspaceRoot, boundaries: Object.freeze([]) }));
  }
  replace('executionEnvironment', selected);
  replace('processExecutionTarget', selected);
  replace('processExecutionController', controller);
  // A turn-specific router may close over the default host. Dispatch selected
  // operations with their explicit target and exact provider controller instead.
  replace('processExecutionRouter', null);
  replace('selectedExecutionTargetId', selection);
  return Object.freeze(Object.defineProperties({}, descriptors));
}

/** Assigned configurations only; provider discovery never adds assignments. */
export function assignedOperationExecutionTargets(context) {
  return Object.freeze((context?.executionTargets || []).map(target => Object.freeze({ ...target })));
}
