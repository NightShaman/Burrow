import { MOD_CAPABILITY_RESULT_MAX_BYTES } from './mod-capability-envelope.mjs';

function invalid() {
  throw new Error('mod_capability_input_invalid');
}
function input(value, keys) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    invalid();
  return value;
}
function text(value, max = MOD_CAPABILITY_RESULT_MAX_BYTES) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid();
  return value;
}
function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value) || ['.', '..'].includes(value)) invalid();
  return value;
}
function cursor(value) {
  if (typeof value !== 'string' || !value || value.length > 4_096 || /[\s]/.test(value)) invalid();
  return value;
}
function limit(value, max = 100) {
  if (!Number.isInteger(value) || value < 1 || value > max) invalid();
  return value;
}
function choices(value) {
  if (!Array.isArray(value) || !value.length) invalid();
  for (const item of value) {
    text(item);
  }
  if (new Set(value.map((v) => v.trim())).size !== value.length) invalid();
  return [...value];
}
function bounded(value) {
  if (Buffer.byteLength(JSON.stringify(value ?? null)) > MOD_CAPABILITY_RESULT_MAX_BYTES)
    throw new Error('mod_capability_result_too_large');
  return value;
}
// Core's store is already owner-scoped. This is a second, cheap invariant: a
// projection that names a different owner is a defect, never a mod's to read.
function owned(decision, modId) {
  if (decision && typeof decision === 'object' && !Array.isArray(decision) && decision.modId !== modId)
    throw new Error('mod_operator_decision_owner_mismatch');
  return decision ?? null;
}
// Declared event contract: an advisory locator, never decision content.
function event(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    typeof value.type !== 'string' ||
    !/^[a-z][a-z_]{0,31}$/.test(value.type)
  )
    throw new Error('mod_operator_decision_event_invalid');
  return { cursor: cursorOrFail(value.cursor), id: idOrFail(value.id), type: value.type };
}
function cursorOrFail(value) {
  if (typeof value !== 'string' || !value || value.length > 4_096)
    throw new Error('mod_operator_decision_event_invalid');
  return value;
}
function idOrFail(value) {
  if (typeof value !== 'string' || !value || value.length > 128) throw new Error('mod_operator_decision_event_invalid');
  return value;
}

// Ordinary enabled-mod access, bound to the installed mod that owns this host.
// Identity is never read from capability input: the child cannot name another
// owner, and there is deliberately no capability that answers a decision. Only
// the operator answers, through Core's own surface.
export function createModOperatorDecisions({ stores, ownerModId }) {
  const owner = () => {
    if (typeof ownerModId !== 'string' || !ownerModId) throw new Error('mod_operator_decisions_owner_unavailable');
    return ownerModId;
  };
  const store = () => {
    if (!stores?.operatorDecisions) throw new Error('mod_operator_decisions_unavailable');
    return stores.operatorDecisions;
  };
  const identity = () => Object.freeze({ modId: owner() });
  return {
    async requestOperatorDecision(value) {
      input(value, ['question', 'context', 'options', 'recommendation', 'workRef', 'idempotencyKey']);
      const modId = owner();
      // The key is required: a retried request must never become a second
      // question in the operator's queue.
      const idempotencyKey = text(value.idempotencyKey, 256);
      if (idempotencyKey !== idempotencyKey.trim()) invalid();
      const payload = { question: text(value.question), idempotencyKey };
      if (value.context !== undefined) payload.context = text(value.context);
      if (value.options !== undefined) payload.options = choices(value.options);
      if (value.recommendation !== undefined) payload.recommendation = text(value.recommendation);
      if (value.workRef !== undefined) payload.workRef = text(value.workRef);
      return bounded({ decision: owned(await store().request(payload, identity()), modId) });
    },
    async readOperatorDecision(value) {
      input(value, ['id']);
      const modId = owner();
      // Absence is represented explicitly, never as a transport failure.
      return bounded({ decision: owned(await store().read({ id: identifier(value.id) }, identity()), modId) });
    },
    async listOperatorDecisions(value = {}) {
      input(value, ['status', 'cursor', 'limit']);
      const modId = owner();
      const query = {};
      if (value.status !== undefined) {
        if (!['pending', 'answered'].includes(value.status)) invalid();
        query.status = value.status;
      }
      if (value.cursor !== undefined && value.cursor !== null) query.cursor = cursor(value.cursor);
      if (value.limit !== undefined) query.limit = limit(value.limit);
      const result = await store().list(query, identity());
      if (!Array.isArray(result?.decisions) || !Number.isSafeInteger(result?.pendingCount) || result.pendingCount < 0)
        throw new Error('mod_operator_decision_page_invalid');
      return bounded({
        decisions: result.decisions.map((decision) => owned(decision, modId)),
        pendingCount: result.pendingCount,
        nextCursor: result.nextCursor ?? null,
      });
    },
    async listOperatorDecisionEvents(value = {}) {
      input(value, ['cursor', 'limit']);
      owner();
      const query = {};
      if (value.cursor !== undefined && value.cursor !== null) query.cursor = cursor(value.cursor);
      if (value.limit !== undefined) query.limit = limit(value.limit);
      const result = await store().events(query, identity());
      if (!Array.isArray(result?.events)) throw new Error('mod_operator_decision_page_invalid');
      return bounded({
        events: result.events.map(event),
        nextCursor: result.nextCursor ?? null,
        hasMore: result.hasMore === true,
      });
    },
  };
}
