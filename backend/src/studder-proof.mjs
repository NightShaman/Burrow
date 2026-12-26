import { createHash } from 'node:crypto';
import { archiveReadCheckpoint } from './archive-read-scope.mjs';
import { clean, INDEX_BYTES } from './brain-suggestions.mjs';
import { SESSION_BYTES, eligibleHintEntry, sessionHintRow } from './session-suggestions.mjs';
import { parseReference } from './shared-reference.mjs';
import { groupSessionId } from './group-session-id.mjs';

// Keep excerpts out of the context meter, assembly traces and replay. Only the
// initial request crossing the dispatch gate owns a snapshot for the run receipt.
const dispatched = new WeakMap();
const fingerprint = row => createHash('sha256').update(JSON.stringify(row)).digest('hex');
export function recordStudderDispatch(prompt, messages) {
  const providers = prompt.contextBuildReceipt?.providers;
  if (dispatched.has(prompt) || !(providers?.brainSuggestions?.bytes || providers?.sessionSuggestions?.bytes)) return;
  const snapshot = {};
  dispatched.set(prompt, snapshot);
  for (const kind of ['brain', 'session']) {
    const stats = providers[`${kind}Suggestions`];
    if (!stats?.bytes) continue;
    const isHint = m => m?.role === 'user' && m.metadata?.providerSpeaker === 'runtime' &&
      m.metadata.providerMessageSource === `${kind}-suggestions`;
    const hint = prompt.modelMessages?.find(isHint);
    if (!hint || !Array.isArray(messages) || !messages.some(m => isHint(m) && m.content === hint.content)) continue;
    snapshot[kind] = null; // Present but not interpretable is not an omission.
    // Both bounded hint formats have two framing lines followed by whole JSON
    // records. Never interpret a heading in ordinary conversation as provenance.
    try {
      const rows = hint.content.split('\n').slice(2).map(line => JSON.parse(line));
      if (rows.length === stats.selected && Buffer.byteLength(hint.content) === stats.bytes) {
        // A digest and a locator, never another copy of erasable source text.
        snapshot[kind] = rows.map(row => ({
          ...(kind === 'brain' && safeId(row.id) ? { id: row.id } : {}), digest: fingerprint(row),
        }));
      }
    } catch { /* An unreadable diagnostic must not interrupt inference. */ }
  }
}
export function studderSnapshot(prompt) { return dispatched.get(prompt); }

const reasons = new Map([
  ['turn', 'Not eligible for this turn.'], ['no_model', 'No model call requested.'],
  ['budget', 'No prompt budget left for lookup.'], ['access', 'Required tools, store or agent unavailable.'],
  ['source', 'No eligible search source ready.'], ['query', 'No usable search terms.'],
  ['cancelled', 'Lookup canceled.'],
]);
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const safeId = id => typeof id === 'string' && id.length > 0 && clean(id) === id && !id.includes('[redacted]');

// Materialize only unchanged, currently authorized rows. The dispatch digest
// prevents a later edit or reused identifier from misrepresenting the request.
async function authorizedRows(kind, rows, stats, { conversationStore, agentId, sessionId, signal, deadline }) {
  const items = [];
  const opts = {agentId,signal,deadline};
  if (kind === 'brain') {
    const ids = rows.map(row => row?.id).filter(safeId);
    const titles = await conversationStore?.studderTitles?.({...opts,ids});
    for (const row of rows) {
      const id = row?.id, title = titles?.get(id);
      if (!safeId(id) || typeof title !== 'string') continue;
      const item = {title:clean(title),id};
      if (fingerprint(item) === row.digest) items.push(item);
    }
  } else for (const [i,row] of rows.entries()) {
    const raw = stats.references?.[i], ref = parseReference(raw), start = count(stats.offsets?.[i]);
    if (!ref || ref.kind !== stats.source || !Object.values(ref).every(safeId) || start === null) continue;
    const room = ref.kind === 'group' ? ref : null;
    if (room ? groupSessionId(room) !== sessionId : ref.kind !== 'message' || ref.agentId !== agentId) continue;
    const entry = await conversationStore?.studderEntry?.({...opts,ref});
    if (entry?.id !== ref.entryId || !eligibleHintEntry(entry,room)) continue;
    const item = sessionHintRow(entry,raw,start);
    if (fingerprint(item) === row?.digest) items.push(item);
  }
  return items;
}

async function result(kind, stats, dispatch, scope) {
  const elapsedMs = count(stats?.elapsedMs), candidates = count(stats?.candidates), selected = count(stats?.selected);
  const timedOut = stats?.timedOut === true, failed = stats?.failed === true;
  const base = { elapsedMs, candidates, selected, timedOut, failed, bytes: 0, suggestions: [], reason: null };
  const unavailable = { ...base, status: 'unavailable', bytes: null, reason: 'Complete telemetry not recorded.' };
  // Legacy receipts lack the explicit skip marker, even for swallowed errors.
  if (stats?.version !== 1) return unavailable;
  if (reasons.has(stats.skipped)) return { ...base, status: 'skipped', reason: reasons.get(stats.skipped) };
  if (stats.omitted === 'budget') return { ...base, status: 'omitted', reason: 'Selected hints exceeded the prompt budget.' };
  if (stats.bytes > 0) {
    if (!dispatch) return { ...unavailable, reason: 'Assembled, but dispatch not recorded.' };
    const rows = dispatch[kind];
    if (!Object.hasOwn(dispatch, kind)) return { ...base, status: 'omitted', reason: 'Not in the dispatched model context.' };
    if (!Array.isArray(rows) || !selected || rows.length !== selected || !count(stats.bytes) ||
        stats.bytes > (kind === 'brain' ? INDEX_BYTES : SESSION_BYTES)) return unavailable;
    let suggestions = [];
    try { suggestions = await authorizedRows(kind, rows, stats, scope); }
    catch { archiveReadCheckpoint(scope); } // Optional evidence cannot break unrelated Proof.
    return { ...base, status: 'surfaced', suggestions, bytes: stats.bytes,
      reason: [suggestions.length < selected && 'Some sources changed or are no longer available.',
        stats.hintBudget && 'Some matches exceeded the hint byte budget.'].filter(Boolean).join(' ') || null };
  }
  if (stats.hintBudget && !stats.selected) return { ...base, status: 'omitted', reason: 'Matches exceeded the hint byte budget.' };
  if (timedOut || failed) return { ...base, status: timedOut ? 'timed_out' : 'failed' };
  if (elapsedMs == null || candidates == null || selected !== 0 || stats.bytes !== 0) return unavailable;
  return { ...base, status: 'no_matches', reason: candidates ? 'No eligible matches after filtering.' : null };
}

export async function studderProof(receipt, scope) {
  const providers = receipt.contextBuildReceipt?.providers;
  return {
    brain: await result('brain', providers?.brainSuggestions, receipt.studderDispatch, scope),
    session: await result('session', providers?.sessionSuggestions, receipt.studderDispatch, scope),
  };
}
