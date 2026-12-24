import { redactStructuredJsonText } from './redaction.mjs';

// Only explicit native notes, never legacy records, derived Dream rows or Tiddle.
export const notePrefix = generation => `note:${generation}:`;

export const DEFAULT_WORKING_CONTINUITY_LIMIT = 12_000;
export const DEFAULT_WORKING_CONTINUITY_ITEM_LIMIT = 1_800;
export const DEFAULT_WORKING_CONTINUITY_RECORD_LIMIT = 12;

function text(value) { return String(value ?? '').trim(); }

// Continuity scope is selected by explicit operator/runtime session state. It
// is never derived from chat prose, file paths, or model output.
export function normalizeContinuityScope(value) {
  const scope = text(value);
  return scope && scope.length <= 160 ? scope : null;
}

// Compatibility export for callers not yet migrated to the generic name.
export const normalizeWorkingMemoryProject = normalizeContinuityScope;

export function selectWorkingContinuity({ records = [], note = null, agentId = null, continuityScope = null, project = null, maxChars = DEFAULT_WORKING_CONTINUITY_LIMIT, maxItemChars = DEFAULT_WORKING_CONTINUITY_ITEM_LIMIT } = {}) {
  const scope = normalizeContinuityScope(continuityScope ?? project);
  if (!text(agentId)) return { scope: null, reason: 'agent_unavailable', records: [], cards: [], omittedCount: 0, chars: 0, candidateCount: 0, cardCount: 0 };
  if (!scope) return { scope: null, reason: 'scope_unavailable', records: [], cards: [], omittedCount: 0, chars: 0, candidateCount: 0, cardCount: 0 };

  // Tiddle rolling cards are recall-only. They remain in the store and are
  // available through the explicit memory_rolling_search tool, but ordinary
  // prompt assembly must not inject them as ambient context.
  const activeRecords = (Array.isArray(records) ? records : [])
    .filter((record) => record?.agentId === agentId && record?.project === scope && record?.state === 'active');
  const candidates = activeRecords.filter(record => note && record.sessionId === note.sessionId
    && record.conversationId === note.conversationId && record.id?.startsWith(note.prefix));
  const notes = [];
  let chars = 0;
  for (const { id, kind, title, content, sourceRefs, updatedAt } of candidates) {
    const item = { id, kind, title, content, sourceRefs, updatedAt };
    let line = redactStructuredJsonText(JSON.stringify(item));
    if (line.length > maxItemChars) {
      // Do not clip a hypothesis into a finding, or split a source reference.
      line = redactStructuredJsonText(JSON.stringify({ id, kind, title, updatedAt, details: 'omitted; use memory_working_search' }));
    }
    if (line.length > maxItemChars || chars + line.length > maxChars || notes.length >= DEFAULT_WORKING_CONTINUITY_RECORD_LIMIT) continue;
    notes.push(line);
    chars += line.length;
  }
  return {
    scope,
    reason: notes.length ? 'active_working_notes' : 'no_ambient_records',
    notes,
    records: [],
    cards: [],
    omittedCount: candidates.length - notes.length,
    chars,
    candidateCount: candidates.length,
    cardCount: 0,
  };
}

export function loadWorkingContinuity() { throw new Error('working_memory_postgres_store_required'); }

/** PostgreSQL working-memory boundary. */
export async function loadWorkingContinuityAsync(options = {}) {
  if (!options.store) return loadWorkingContinuity(options);
  const { store, agentId = null, continuityScope = null, project = null, ...limits } = options;
  const scope = normalizeContinuityScope(continuityScope ?? project);
  if (!scope || !text(agentId)) return selectWorkingContinuity({ records: [], agentId, continuityScope: scope, ...limits });
  const records = await store.list({ agentId, project: scope, includeInactive: false, limit: DEFAULT_WORKING_CONTINUITY_RECORD_LIMIT + 1, note: options.note });
  return selectWorkingContinuity({ records, agentId, continuityScope: scope, ...limits });
}

export function projectHandoffsIntoWorkingContinuity({ continuity = null, handoffs = [], agentId = null, continuityScope = null } = {}) {
  const scope = normalizeContinuityScope(continuity?.scope ?? continuityScope);
  const base = continuity && typeof continuity === 'object'
    ? { ...continuity, records: [], cards: [] }
    : selectWorkingContinuity({ records: [], agentId, continuityScope: scope });
  if (!scope || !text(agentId)) return base;
  const matchingHandoffs = (Array.isArray(handoffs) ? handoffs : [])
    .filter((handoff) => handoff?.agentId === agentId && handoff?.title && handoff?.content);
  if (!matchingHandoffs.length) return base;
  // Handoffs are now recall metadata only. They can be found through explicit
  // session handoff/search tools; they are not projected as active handoff rows.
  return {
    ...base,
    records: [],
    handoffCount: Number(base.handoffCount || 0) + matchingHandoffs.length,
    reason: `${base.reason || 'rolling_continuity_available'}+handoff_metadata_only`,
  };
}
