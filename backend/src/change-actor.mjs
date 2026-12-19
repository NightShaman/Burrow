import { AsyncLocalStorage } from 'node:async_hooks';

const changes = new AsyncLocalStorage();
const system = Object.freeze({ type: 'system' });

export function currentChangeActor() {
  return changes.getStore()?.actor ?? system;
}

// Background producers can run before the request that queued them ends.
export function withoutChangeActor(work) {
  return changes.exit(work);
}

export async function withChangeActor({ type, id }, work) {
  if (!['operator', 'api', 'agent', 'system'].includes(type)) throw new TypeError('invalid_change_actor');
  const scope = { actor: Object.freeze({ type, ...(typeof id === 'string' && id ? { id } : {}) }) };
  try {
    return await changes.run(scope, work);
  } finally {
    // Timers and detached promises retain the store even after run() exits.
    // Revoke their attribution once the originating operation settles.
    scope.actor = null;
  }
}

// Called only after authorization. internal is Core's WeakMap lookup, not a
// property supplied by the HTTP client. Never copy headers or token material.
export function authorizedChangeActor(req, internal) {
  if (internal) return { type: 'agent', id: internal.caller.agentId };
  if (req.burrowApiToken) return { type: 'api', id: req.burrowApiToken.id };
  return { type: 'operator', id: req.burrowOperatorId || 'default' };
}
