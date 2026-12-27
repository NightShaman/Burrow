// Room rows belong to a shared owner. Only a participant projection has a
// viewer: an operator/display read must never inherit one member's windows.
export async function groupEraRanges(store, viewerAgentId) {
  if (!viewerAgentId || typeof store.eraRanges !== 'function') return null;
  const ranges = await store.eraRanges(viewerAgentId);
  if (ranges !== null && !Array.isArray(ranges)) throw new Error('group_era_ranges_invalid');
  return ranges;
}

export function groupEntryVisible(entry, ranges) {
  if (ranges === null) return true;
  // An ID, timestamp or payload without a storage sequence proves nothing.
  const value = entry?.sequence;
  if (
    !(
      typeof value === 'bigint' ||
      Number.isSafeInteger(value) ||
      (typeof value === 'string' && /^\d+$/.test(value))
    )
  )
    return false;
  const sequence = BigInt(value);
  return ranges.some(
    ({ after, through }) => sequence > BigInt(after) && (through === null || sequence <= BigInt(through)),
  );
}

// Apply the same scope before PostgreSQL sampling, ranking and pagination.
export function groupEraSQL(values, ranges) {
  if (ranges === null) return '';
  if (!ranges.length) return 'AND FALSE';
  return (
    'AND (' +
    ranges
      .map(({ after, through }) => {
        const lower = `e.sequence > $${values.push(after)}::bigint`;
        return through === null ? lower : `(${lower} AND e.sequence <= $${values.push(through)}::bigint)`;
      })
      .join(' OR ') +
    ')'
  );
}

// Injected stores can ignore roomRanges. Fill the page across invisible gaps,
// and never let a hidden row become an agent's pagination cursor.
export async function readGroupMessageTail(store, { channelId, ranges, limit = 200, before = null, signal }) {
  const request = { agentId: 'group-channel', sessionId: channelId, limit, before };
  if (ranges === null) return store.readMessageTail(request);
  if (!ranges.length) return { entries: [], olderCursor: null };
  const entries = [];
  request.limit = Math.min(Number(limit) + 1, 500);
  for (;;) {
    signal?.throwIfAborted();
    const page = await store.readMessageTail({ ...request, roomRanges: ranges });
    entries.unshift(...page.entries.filter((entry) => groupEntryVisible(entry, ranges)));
    if (!page.olderCursor || entries.length > limit) break;
    if (request.before != null && BigInt(page.olderCursor) >= BigInt(request.before))
      throw new Error('group_context_paging_invalid');
    request.before = page.olderCursor;
  }
  const turns = entries.slice(-limit);
  return { entries: turns, olderCursor: entries.length > limit ? String(turns[0].sequence) : null };
}
