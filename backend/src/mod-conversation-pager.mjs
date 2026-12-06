import { isChatMessage } from './session-entry.mjs';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { settingsKeyFromEnvironment } from './settings-key.mjs';
import { MOD_CAPABILITY_RESULT_MAX_BYTES, modCapabilityResultBytes } from './mod-capability-envelope.mjs';

// Domain-separated from encryption and archive cursors; the runtime settings key
// is persisted across Core restarts, unlike a module-local random UUID.
function signature(value) { return createHmac('sha256', settingsKeyFromEnvironment()).update('burrow-mod-conversation-cursor-v1\0').update(JSON.stringify(value)).digest('hex'); }
function badCursor() { throw new Error('mod_conversation_cursor_invalid'); }
function encode(value) { return Buffer.from(JSON.stringify({ ...value, mac: signature(value) })).toString('base64url'); }
function decode(value) {
  try {
    if (!/^[A-Za-z0-9_-]{1,8192}$/.test(value)) badCursor();
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const { mac, ...payload } = parsed || {};
    if (typeof mac !== 'string' || !/^[a-f0-9]{64}$/.test(mac) || !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(payload)))) badCursor();
    if (![1, 2].includes(parsed?.v) || (parsed.v === 1 && typeof parsed.before !== 'string' && parsed.before !== null) || !Number.isSafeInteger(parsed.offset) || parsed.offset < 1 || typeof parsed.digest !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.digest)) badCursor();
    return parsed;
  } catch { badCursor(); }
}
function digest(turn) { return createHash('sha256').update(JSON.stringify(turn)).digest('hex'); }
function warnings(status, turns, gaps) {
  return [...(status === 'unavailable' ? ['archive_history_unavailable'] : []),
    ...(turns.some((turn) => turn.contentTruncated) ? ['stored_turn_content_truncated'] : []),
    ...new Set(gaps.map(gap => gap.reason))];
}
function output(target, turns, gaps, hasMore, nextCursor, status) {
  const historyStatus = gaps.length ? 'unavailable' : status;
  return { ...target, turns, gaps, hasMore, nextCursor, historyStatus, historyWarnings: warnings(historyStatus, turns, gaps) };
}

function postgresCursor(value) { return encode({ v: 2, ...value }); }
function decodePostgresCursor(value, scope) {
  const parsed = decode(value);
  if (parsed.v !== 2 || parsed.scope !== scope || !Number.isSafeInteger(parsed.offset) || parsed.offset < 1 || typeof parsed.digest !== 'string') badCursor();
  return parsed;
}
function entryTime(entry) {
  const value = Date.parse(entry?.ts || '');
  return Number.isNaN(value) ? null : value;
}
async function readPostgresConversationPage({ conversationStore, agentId, sessionId, archiveId, limit, before, from, to, scope }) {
  let source;
  if (archiveId) {
    const archive = await conversationStore.readArchive({ agentId, sessionId, archiveId });
    if (!archive) return null;
    const transcript = archive.kind === 'reset' && typeof conversationStore.exportArchiveTranscript === 'function'
      ? await conversationStore.exportArchiveTranscript({ agentId, sessionId, archiveId }) : archive;
    if (!transcript) return null;
    source = transcript.entries || [];
  } else {
    const transcript = await conversationStore.exportTranscript({ agentId, sessionId });
    if (!transcript) return null;
    source = transcript.entries || [];
  }
  const fromTime = from ? Date.parse(from) : null;
  const toTime = to ? Date.parse(to) : null;
  const entries = source.map((entry, recordIndex) => ({ entry, recordIndex })).filter(({ entry }) => {
    if (!isChatMessage(entry)) return false;
    const time = entryTime(entry);
    return !(fromTime !== null && time !== null && time < fromTime) && !(toTime !== null && time !== null && time > toTime);
  }).map(({ entry, recordIndex }) => {
    const invalidFields = [];
    if (typeof entry.id !== 'string' || !entry.id.trim()) invalidFields.push('id');
    if (typeof entry.ts !== 'string' || entryTime(entry) === null) invalidFields.push('ts');
    return invalidFields.length ? { invalidSourceRecord: true, recordIndex, turnId: typeof entry.id === 'string' && entry.id ? entry.id : null, invalidFields } : entry;
  }).reverse();
  const sourceDigest = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  let offset = 0;
  if (before) {
    const parsed = decodePostgresCursor(before, scope);
    if (parsed.digest !== sourceDigest) throw new Error('mod_conversation_cursor_stale');
    offset = parsed.offset;
  }
  const turns = entries.slice(offset, offset + limit);
  const turnReadCursors = turns.map((_entry, index) => offset + index > 0 ? postgresCursor({ scope, offset: offset + index, digest: sourceDigest }) : null);
  const turnCursors = turns.map((_entry, index) => offset + index + 1 < entries.length ? postgresCursor({ scope, offset: offset + index + 1, digest: sourceDigest }) : null);
  const nextCursor = turnCursors.at(-1) || null;
  return { turns, turnReadCursors, turnCursors, hasMore: Boolean(nextCursor), nextCursor, historyStatus: 'complete' };
}

// Segment content at Unicode scalar boundaries. Offsets are code-point indexes,
// allowing exact reassembly without splitting UTF-16 surrogate pairs.
function segmentTurn(turn, offset, target, status, before, next, scope) {
  const chars = Array.from(turn.content);
  if (offset >= chars.length) badCursor();
  const hash = digest(turn);
  let low = 1, high = chars.length - offset, best = 0;
  const make = (length) => {
    const end = offset + length;
    const piece = { ...turn, content: chars.slice(offset, end).join(''), segment: { turnId: turn.id, index: offset, start: offset, end, total: chars.length, digest: hash } };
    const more = end < chars.length || Boolean(next);
    const cursor = end < chars.length ? encode({ v: 1, before, offset: end, digest: hash, scope }) : next;
    return output(target, [piece], [], more, cursor, status);
  };
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (modCapabilityResultBytes(make(mid)) <= MOD_CAPABILITY_RESULT_MAX_BYTES) { best = mid; low = mid + 1; }
    else high = mid - 1;
  }
  return best ? make(best) : null;
}

export async function readModConversationPage({ rootDir, conversationStore = null, readArchivePage = null,
  sessionId, archiveId, limit, before, from, to, agentId, signal = null }) {
  if (!conversationStore) throw new Error('conversation_store_required');
  const identity = { agentId, sessionId, archiveId };
  const scope = createHash('sha256').update(JSON.stringify({ source: 'postgres', target: identity, from, to,
    ...(readArchivePage ? { rootDir } : {}) })).digest('hex');
  let segment = null;
  if (before) {
    let raw;
    try { raw = JSON.parse(Buffer.from(before, 'base64url').toString('utf8')); } catch {}
    if (raw?.v === 1) segment = decode(before);
  }
  if (segment && segment.scope !== scope) badCursor();
  const cursor = segment ? segment.before : before;

  // Native pages supply snapshot-bound positions for every member. Keep the
  // byte envelope and Unicode segmentation identical for both authorities.
  signal?.throwIfAborted();
  const page = readArchivePage
    ? await readArchivePage({ limit, before: cursor, from, to, signal })
    : await readPostgresConversationPage({ conversationStore, agentId, sessionId, archiveId, limit, before: cursor, from, to, scope });
  signal?.throwIfAborted();
  if (!page) return null;
  // The native room clock was read in the same snapshot as these turns.
  // Include it in the byte budget for every page and Unicode segment.
  const target = readArchivePage ? { ...identity, updatedAt: page.updatedAt } : identity;
  const status = page.historyStatus;
  if (!page.turns.length) return output(target, [], [], false, null, status);
  const turns = [];
  const gaps = [];
  for (let index = 0; index < page.turns.length; index += 1) {
    if (signal?.aborted) throw signal.reason || new Error('mod_capability_cancelled');
    const turn = page.turns[index];
    const beforeTurn = page.turnReadCursors[index];
    const afterTurn = page.turnCursors[index];
    if (turn.invalidSourceRecord) {
      if (segment) badCursor();
      const gap = { turnId: turn.turnId, recordIndex: turn.recordIndex, reason: 'invalid_source_turn', invalidFields: turn.invalidFields };
      const candidate = output(target, turns, [...gaps, gap], Boolean(afterTurn), afterTurn, status);
      if (modCapabilityResultBytes(candidate) > MOD_CAPABILITY_RESULT_MAX_BYTES) return output(target, turns, gaps, true, beforeTurn, status);
      gaps.push(gap);
      continue;
    }
    if (segment) {
      if (index !== 0 || digest(turn) !== segment.digest || typeof turn.content !== 'string') badCursor();
      const piece = segmentTurn(turn, segment.offset, target, status, beforeTurn, afterTurn, scope);
      if (!piece) badCursor();
      return piece;
    }
    const hasMore = Boolean(afterTurn);
    const candidate = output(target, [...turns, turn], gaps, hasMore, afterTurn, status);
    if (modCapabilityResultBytes(candidate) > MOD_CAPABILITY_RESULT_MAX_BYTES) {
      if (turns.length || gaps.length) return output(target, turns, gaps, true, beforeTurn, status);
      if (typeof turn.content === 'string' && turn.content.length) {
        const piece = segmentTurn(turn, 0, target, status, beforeTurn, afterTurn, scope);
        if (piece) return piece;
      }
      // Even one content scalar cannot fit with the turn's metadata. Report
      // the omitted turn explicitly and advance instead of retrying forever.
      const gap = { turnId: turn.id, reason: 'turn_metadata_exceeds_envelope' };
      const omitted = output(target, turns, [gap], hasMore, afterTurn, status);
      if (modCapabilityResultBytes(omitted) > MOD_CAPABILITY_RESULT_MAX_BYTES) throw new Error('mod_capability_output_limit');
      return omitted;
    }
    turns.push(turn);
  }
  return output(target, turns, gaps, page.hasMore, page.nextCursor, status);
}
