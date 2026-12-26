import { scopedHistoryEntry } from './mod-conversation-images.mjs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isDisplayChatMessage as isChatMessage } from './session-entry.mjs';
import { archivePayloadKeySQL, archiveTruthyPayloadSQL } from './postgres-archive-lexical.mjs';
import { withArchiveRead } from './postgres-archive-read.mjs';

const required = (value, name) => {
  const result = String(value ?? '').trim();
  if (!result) throw new Error(`${name} is required`);
  return result;
};

// Same accepted interval syntax and microsecond rounding as the existing
// Archive detail projection. PostgreSQL does the actual instant comparison.
export function validArchiveTranscriptInstant(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2})(?::?(\d{2}))?))?$/.exec(value);
  if (!match || match[1].startsWith('0000')) return false;
  const midnight = Date.parse(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== match[1]) return false;
  const hour = Number(match[2] || 0), minute = Number(match[3] || 0), second = Number(match[4] || 0);
  const offsetHour = Number(match[8] || 0), offsetMinute = Number(match[9] || 0);
  if (hour > 24 || minute > 59 || second > 60 || offsetHour > 15 || offsetMinute > 59) return false;
  const fraction = Number(`0.${match[5] || '0'}`) * 1e6;
  let micros = Math.floor(fraction);
  if (fraction - micros > 0.5 || (fraction - micros === 0.5 && micros % 2 === 1)) micros++;
  const seconds = (hour * 60 + minute) * 60 + second;
  return seconds <= 86400 && (seconds !== 86400 || micros === 0);
}

export function archiveTranscriptPageSize(value) {
  // Match the HTTP boundary's boundedInteger, including numeric strings.
  const number = Number(value === undefined ? 100 : value);
  return Number.isFinite(number) ? Math.max(1, Math.min(500, Math.floor(number))) : 100;
}

const mac = (secret, body) => createHmac('sha256', secret).update(body).digest();
export function makeArchiveTranscriptCursor(secret, scope, revision, position) {
  const body = Buffer.from(JSON.stringify({ v: 1, scope: mac(secret, JSON.stringify(scope)).toString('base64url'), revision, position })).toString('base64url');
  return `${body}.${mac(secret, body).toString('base64url')}`;
}
export function parseArchiveTranscriptCursor(secret, before, scope, { groupChannel = false, allowStart = false } = {}) {
  if (!before) return null;
  try {
    if (typeof before !== 'string' || before.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(before)) throw Error();
    const [body, signature] = before.split('.');
    const expected = mac(secret, body), actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw Error();
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const position = parsed.position;
    const integer = value => typeof value === 'string' && /^-?\d{1,19}$/.test(value) && BigInt(value) >= -9223372036854775808n && BigInt(value) <= 9223372036854775807n;
    const validPosition = position && (groupChannel
      ? position.kind === 'group-channel' && (position.ordinal === null || integer(position.ordinal))
      : ['terminal', 'archive'].includes(position.kind) && (integer(position.ordinal) || (allowStart && position.kind === 'terminal' && position.ordinal === null))
        && (position.kind !== 'archive' || (typeof position.source === 'string' && integer(position.generation))));
    if (parsed.v !== 1 || parsed.scope !== mac(secret, JSON.stringify(scope)).toString('base64url')
      || typeof parsed.revision !== 'string' || !validPosition) throw Error();
    return parsed;
  } catch { throw new Error('archive_cursor_invalid'); }
}

export function archiveTranscriptBounds(from, to) {
  if ((from && !validArchiveTranscriptInstant(from)) || (to && !validArchiveTranscriptInstant(to))) throw new Error('archive_date_invalid');
  // Only normalize query binds; cursor scope keeps the original spelling.
  const utcBind = value => value ? (/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value) : null;
  return [utcBind(from), utcBind(to)];
}

// Both exports select snapshot windows from the archive catalog, not the copies'
// denormalized generation/kind fields. Later reset/live data must never alter an
// older reset. $1..$5 are agent, source session, terminal archive (or NULL),
// minimum generation, and maximum generation (or NULL for a live transcript).
const compactWindow = `a.agent_id=$1 AND a.session_id=$2 AND a.kind='compacted'
  AND a.generation >= $4::bigint AND ($5::bigint IS NULL OR a.generation <= $5::bigint)`;

// Archive UI auto-resolves reset IDs. Mod requests explicitly distinguish
// live session and (source session, reset ID), even when their IDs collide.
const targetSQL = `WITH target AS (
  SELECT a.agent_id,a.session_id,a.archive_id,a.generation,a.metadata,a.created_at,json_build_array(a.xmin::text,a.ctid::text)::text AS revision
  FROM conversation_archives a WHERE a.agent_id=$1 AND a.archive_id=$2 AND a.kind='reset'
    AND ($3::boolean IS NULL OR ($3 AND a.session_id=$4))
  ORDER BY a.created_at DESC,a.session_id DESC LIMIT 1
), selected AS (
  SELECT true AS reset,t.session_id AS source,t.archive_id,t.generation,t.metadata,t.created_at,t.created_at AS updated_at,t.revision,
    COALESCE((t.metadata->>'resetGeneration')::bigint,
      (SELECT max(r.generation)+1 FROM conversation_archives r WHERE r.agent_id=t.agent_id
        AND r.session_id=t.session_id AND r.kind='reset' AND r.generation<t.generation),0) AS min_generation
  FROM target t
  UNION ALL
  SELECT false,s.session_id,NULL::text,NULL::bigint,s.metadata,s.created_at,s.updated_at,json_build_array(s.xmin::text,s.ctid::text)::text,
    COALESCE((s.metadata->>'resetGeneration')::bigint,
      (SELECT max(r.generation)+1 FROM conversation_archives r WHERE r.agent_id=s.agent_id
        AND r.session_id=s.session_id AND r.kind='reset'),0)
  FROM conversation_sessions s WHERE s.agent_id=$1 AND s.session_id=$2 AND $3 IS NOT TRUE AND NOT EXISTS(SELECT 1 FROM target)
) SELECT * FROM selected`;

// One scalar per relevant snapshot, never one hash per retained row. A
// source revision is maintained transactionally on all ordinary SQL writes.
// Scope filters exclude post-reset live/future compact mutations.
const revisionSQL = `SELECT EXISTS(SELECT 1 FROM conversation_archives a WHERE ${compactWindow}) AS has_compact,
 count(*)::text AS n, COALESCE(sum(hashtextextended(stamp,0)::numeric),0)::text AS h1,
 COALESCE(sum(hashtextextended(stamp,1)::numeric),0)::text AS h2 FROM (
 SELECT json_build_array('compact',a.archive_id,a.generation::text,r.revision::text)::text AS stamp
 FROM conversation_archives a LEFT JOIN conversation_archive_revisions r
   ON r.agent_id=a.agent_id AND r.session_id=a.session_id AND r.scope='source' AND r.source_id=a.archive_id
 WHERE ${compactWindow}
 UNION ALL
 SELECT json_build_array('epoch',revision::text)::text FROM conversation_archive_revision_epoch
 UNION ALL
 SELECT json_build_array('terminal',r.revision::text)::text FROM conversation_archive_revisions r
 WHERE r.agent_id=$1 AND r.session_id=$2 AND ((r.scope='live' AND $3::text IS NULL)
   OR (r.scope='source' AND r.source_id=$3::text))
 UNION ALL
 SELECT json_build_array('prior-reset',a.archive_id,a.generation::text,a.xmin::text,a.ctid::text)::text
 FROM conversation_archives a WHERE a.agent_id=$1 AND a.session_id=$2 AND a.kind='reset'
 AND ($5::bigint IS NULL OR a.generation<$5::bigint)
) versions`;

// A logical occurrence without a payload or relational ID is its own position.
// Keys use lossless UTF-16 encoding for payload IDs, and disjoint prefixes for
// payload/relational/anonymous identity just like mergeTranscriptSnapshots.
const identity = alias => `COALESCE('p:' || ${archivePayloadKeySQL(alias)},
  'o:' || NULLIF(${alias}.entry_id,''), 'r:' || ${alias}.row_identity)`;
const countSQL = `SELECT count(DISTINCT identity COLLATE "C")::text AS count FROM (
  SELECT ${identity('e')} AS identity FROM (
    SELECT e.entry_key,e.entry,e.has_payload_id,e.entry_id,
      json_build_array('archive',e.source_store,e.source_id,e.ordinal::text)::text AS row_identity
    FROM conversation_archive_entries e JOIN conversation_archives a
      ON a.agent_id=e.agent_id AND a.session_id=e.session_id AND a.archive_id=e.source_id
    WHERE ${compactWindow} OR (a.agent_id=$1 AND a.session_id=$2 AND a.archive_id=$3 AND a.kind='reset')
    UNION ALL
    SELECT e.entry_key,e.entry,e.has_payload_id,e.entry_id,
      json_build_array('live',e.sequence::text)::text
    FROM conversation_entries e WHERE $3::text IS NULL AND e.agent_id=$1 AND e.session_id=$2
  ) e
) identities`;

// Indexed probes for ordinary string IDs and relational IDs. Scalar-coercion
// fallback handles non-string IDs, falsey IDs, and grandfathered projections.
// A truthy [] has payload identity "", which is distinct from a falsey id.
function identityBranches(candidate, other, anonymous) {
  return [
    `${candidate}.payload_key IS NOT NULL AND ${candidate}.payload_key<>'' AND ${other}.has_payload_id
      AND burrow_history_key(${other}.entry_key)=${candidate}.payload_key`,
    `${candidate}.payload_key IS NOT NULL AND ${other}.has_payload_id = true
      AND burrow_history_key(${other}.entry_key) IS NULL AND ${archivePayloadKeySQL(other)}=${candidate}.payload_key`,
    `${candidate}.payload_key IS NOT NULL AND ${other}.has_payload_id IS NULL
      AND ${archivePayloadKeySQL(other)}=${candidate}.payload_key`,
    `${candidate}.payload_key IS NULL AND NULLIF(${candidate}.entry_id,'') IS NOT NULL
      AND ${other}.entry_id<>'' AND ${other}.entry_id=${candidate}.entry_id AND NOT ${archiveTruthyPayloadSQL(other)}`,
    `${candidate}.payload_key IS NULL AND NULLIF(${candidate}.entry_id,'') IS NULL AND ${anonymous}`,
  ];
}

const liveFallback = `g.agent_id=n.agent_id AND g.session_id=n.session_id AND g.sequence=n.sequence`;
const archiveFallback = `g.agent_id=n.agent_id AND g.session_id=n.session_id AND g.source_store=n.source_store
  AND g.source_id=n.source_id AND g.ordinal=n.ordinal`;
// A NULL instant in an existing side projection is meaningful. Check row
// presence separately rather than COALESCE-ing its value with a payload parse.
const projection = (table, key, column) => `CASE WHEN n.archive_chat_projected THEN n.archive_chat_${column}
  WHEN EXISTS (SELECT 1 FROM ${table} g WHERE ${key}) THEN
    (SELECT g.${column === 'at' ? 'instant' : column} FROM ${table} g WHERE ${key})
  ELSE (SELECT p.${column === 'at' ? 'instant' : column} FROM burrow_archive_chat_projection(n.entry,
    COALESCE(n.search_projection,burrow_json_member(n.entry,'content')::text,'')) p) END`;

// Active Chat often runs out of visible live turns immediately after compaction.
// Resolve the current generation window once, not a correlated search through
// every fallback ID for every hidden tool row. Sort only identity, position and
// visibility; payloads still cross the SQL boundary only for the selected page.
// A later copy can make a previously hidden position visible (or vice versa).
// $3 is the exclusive ordinal, $6/$7 the optional compact generation/source.
const activeWindowSQL = `WITH occurrences AS MATERIALIZED (
  SELECT COALESCE('p:' || ${archivePayloadKeySQL('n')}, 'o:' || NULLIF(n.entry_id,''),
      'r:' || json_build_array(n.source_store,n.source_id,n.ordinal::text)::text) COLLATE "C" AS display_key,
    false AS live,a.generation,n.source_store,n.source_id,n.ordinal,
    ${projection('conversation_archive_chat_grandfathered',archiveFallback,'visible')} AS visible
  FROM conversation_archives a JOIN conversation_archive_entries n
    ON n.agent_id=a.agent_id AND n.session_id=a.session_id AND n.source_id=a.archive_id
  WHERE ${compactWindow}
  UNION ALL
  SELECT COALESCE('p:' || ${archivePayloadKeySQL('n')}, 'o:' || NULLIF(n.entry_id,''),
      'r:' || json_build_array('live',n.sequence::text,n.sequence::text)::text) COLLATE "C",
    true,NULL::bigint,'live',n.sequence::text,n.sequence,
    ${projection('conversation_live_chat_grandfathered',liveFallback,'visible')}
  FROM conversation_entries n WHERE n.agent_id=$1 AND n.session_id=$2
), resolved AS (
  SELECT DISTINCT ON (display_key) display_key,source_store,source_id,ordinal,visible,
    first_value(live) OVER pos AS first_live,first_value(generation) OVER pos AS first_generation,
    first_value(source_id) OVER pos AS first_source,first_value(ordinal) OVER pos AS first_ordinal
  FROM occurrences
  WINDOW pos AS (PARTITION BY display_key ORDER BY live,generation,CASE WHEN NOT live THEN source_id END,ordinal)
  ORDER BY display_key,live DESC,generation DESC,CASE WHEN NOT live THEN source_id END DESC,ordinal
)
SELECT display_key,source_store,source_id,ordinal::text AS winner_ordinal,first_live,
  first_generation::text AS generation,first_source,first_ordinal::text AS ordinal
FROM resolved WHERE visible AND ($3::bigint IS NULL OR
  CASE WHEN $6::bigint IS NULL THEN NOT first_live OR first_ordinal<$3
    ELSE NOT first_live AND (first_generation,first_source,first_ordinal)<($6,$7::text,$3) END)
ORDER BY first_live DESC,first_generation DESC,CASE WHEN NOT first_live THEN first_source END DESC,first_ordinal DESC
LIMIT $8`;

// Work one ordered snapshot at a time. The source/ordinal keyset is exclusive;
// neither OFFSET nor an array of retained transcript bodies is used. A row is
// emitted only at its *first* occurrence; the correlated winner is the first
// duplicate within the latest snapshot. Visibility/date apply to that winner.
function snapshotPageSQL(kind, { liveOnly = false } = {}) {
  const live = kind === 'live', terminal = kind !== 'compact';
  const table = live ? 'conversation_entries' : 'conversation_archive_entries';
  const ordinal = live ? 'e.sequence' : 'e.ordinal';
  const whereSource = live ? '' : 'AND e.source_id=$6';
  const candidatePosition = terminal ? 'true' : `(a.generation<$7::bigint OR
    (a.generation=$7::bigint AND (a.archive_id<$6 OR (a.archive_id=$6 AND n.ordinal<c.ordinal))))`;
  // Resolve ordinary string identity before joining source metadata. Without this
  // boundary, PostgreSQL can choose an archive ordering index that reads the
  // entire session for every candidate, including out-of-window reset rows.
  // Keep the existing join order available for fallback and anonymous probes.
  const archiveProbe = `FROM conversation_archive_entries n
    JOIN conversation_archives a ON a.agent_id=n.agent_id AND a.session_id=n.session_id AND a.archive_id=n.source_id`;
  const keyedArchiveProbe = match => `FROM (
    SELECT n.* FROM conversation_archive_entries n
    WHERE n.agent_id=$1 AND n.session_id=$2 AND ${match} OFFSET 0
  ) n JOIN conversation_archives a
    ON a.agent_id=n.agent_id AND a.session_id=n.session_id AND a.archive_id=n.source_id`;
  const priorArchive = identityBranches('c', 'n', 'false').slice(0, -1).map((match, index) => `NOT EXISTS (SELECT 1 ${index === 0 ? keyedArchiveProbe(match) : archiveProbe}
    WHERE ${compactWindow} AND ${candidatePosition}${index === 0 ? "" : ` AND ${match}`} OFFSET 0)`).join(' AND ');
  const priorTerminal = !terminal ? 'true' : identityBranches('c', 'n', 'false').slice(0, -1).map(match => {
    const from = live ? 'FROM conversation_entries n' : 'FROM conversation_archive_entries n';
    const position = live ? 'n.sequence<c.ordinal' : 'n.source_id=$3 AND n.ordinal<c.ordinal';
    return `NOT EXISTS (SELECT 1 ${from} WHERE n.agent_id=$1 AND n.session_id=$2 AND ${position} AND ${match} OFFSET 0)`;
  }).join(' AND ');
  const archiveAnonymous = live ? 'false' : `(n.source_store=c.source_store AND n.source_id=c.source_id AND n.ordinal=c.ordinal)`;
  const liveAnonymous = live ? 'n.sequence=c.ordinal' : 'false';
  const winnerLive = identityBranches('c','n',liveAnonymous).map(match => `
    (SELECT 'live'::text AS store,'live'::text AS source_store,n.sequence::text AS source_id,
      n.sequence AS ordinal,${projection('conversation_live_chat_grandfathered',liveFallback,'visible')} AS archive_chat_visible,
      ${projection('conversation_live_chat_grandfathered',liveFallback,'at')} AS archive_chat_at,2 AS rank,NULL::bigint AS generation
     FROM conversation_entries n WHERE $3::text IS NULL AND n.agent_id=$1 AND n.session_id=$2
       AND ${match} ORDER BY n.sequence LIMIT 1)`);
  const winnerArchive = identityBranches('c','n',archiveAnonymous).map((match, index) => `
    (SELECT 'archive'::text AS store,n.source_store,n.source_id,n.ordinal,
      ${projection('conversation_archive_chat_grandfathered',archiveFallback,'visible')} AS archive_chat_visible,
      ${projection('conversation_archive_chat_grandfathered',archiveFallback,'at')} AS archive_chat_at,
      CASE WHEN a.archive_id=$3 THEN 2 ELSE 1 END AS rank,a.generation
     ${index === 0 ? keyedArchiveProbe(match) : archiveProbe}
     WHERE (${compactWindow} OR (a.agent_id=$1 AND a.session_id=$2 AND a.archive_id=$3 AND a.kind='reset'))
     ${index === 0 ? '' : `AND ${match}`}
     ORDER BY rank DESC,a.generation DESC,n.source_id DESC,n.ordinal LIMIT 1)`);
  // After priorTerminal excludes earlier duplicates, a live candidate is
  // necessarily its own winner. Reuse its projection, including legacy rows.
  const winner = live ? `SELECT 'live'::text AS store,n.source_store,n.source_id,n.ordinal,
      ${projection('conversation_live_chat_grandfathered',liveFallback,'visible')} AS archive_chat_visible,
      ${projection('conversation_live_chat_grandfathered',liveFallback,'at')} AS archive_chat_at
    FROM (SELECT c.*) n WHERE $3::text IS NULL` : `SELECT choices.* FROM (
        ${[...winnerLive,...winnerArchive].join(' UNION ALL ')}
      ) choices ORDER BY rank DESC,generation DESC,CASE WHEN rank=1 THEN source_id END DESC,ordinal LIMIT 1`;
  // Keep candidate identity as one scalar per row: inlining this subquery
  // repeats the coercion in every prior/winner branch. Ordered OFFSET 0 is an
  // evaluation barrier, not pagination; it retains the streaming keyset LIMIT.
  // Only live rows can prefilter visibility: their first occurrence is also
  // their terminal winner. Compacted positions may have a later visible winner.
  return `WITH candidates AS (
    SELECT e.entry,e.entry_id,e.entry_key,e.has_payload_id,${ordinal} AS ordinal,
      ${live ? "'live'::text AS source_store,e.sequence::text AS source_id,e.agent_id,e.session_id,e.sequence,e.archive_chat_projected,e.archive_chat_visible,e.archive_chat_at,e.search_projection" : 'e.source_store,e.source_id'},
      ${archivePayloadKeySQL('e')} AS payload_key
    FROM ${table} e WHERE e.agent_id=$1 AND e.session_id=$2 ${whereSource}
      ${liveOnly ? 'AND $4::bigint IS NOT NULL AND $5::bigint IS NULL' : ''}
      AND $6::text IS NOT DISTINCT FROM $6::text AND $7::bigint IS NOT DISTINCT FROM $7::bigint
      AND ($8::bigint IS NULL OR ${ordinal}<$8::bigint)
      ${live ? 'AND (NOT e.archive_chat_projected OR e.archive_chat_visible)' : ''}
    ORDER BY ${ordinal} DESC OFFSET 0
  ) SELECT c.ordinal::text AS ordinal,w.store,w.source_store,w.source_id,w.ordinal::text AS winner_ordinal,
      COALESCE('p:' || c.payload_key,'o:' || NULLIF(c.entry_id,''),
        'r:' || json_build_array(c.source_store,c.source_id,c.ordinal::text)::text) AS display_key
    FROM candidates c
    CROSS JOIN LATERAL (${winner}) w
    WHERE ${liveOnly ? 'true' : priorArchive} AND ${priorTerminal}
      AND w.archive_chat_visible
      AND (($12::boolean AND w.archive_chat_at IS NULL) OR (
        ($9::text IS NULL OR w.archive_chat_at>=$9::timestamptz)
        AND ($10::text IS NULL OR w.archive_chat_at<=$10::timestamptz)))
    ORDER BY c.ordinal DESC LIMIT $11`;
}

const livePageSQL = snapshotPageSQL('live');
const liveOnlyPageSQL = snapshotPageSQL('live', { liveOnly: true });
const resetPageSQL = snapshotPageSQL('reset');
const compactPageSQL = snapshotPageSQL('compact');
const nextSourceSQL = `SELECT a.archive_id,a.generation::text FROM conversation_archives a
 WHERE ${compactWindow} AND $3::text IS NOT DISTINCT FROM $3::text AND ($6::bigint IS NULL OR
    a.generation<$6::bigint OR (a.generation=$6::bigint AND a.archive_id<$7))
 ORDER BY a.generation DESC,a.archive_id DESC LIMIT 1`;

const hydrationSQL = `SELECT requested.position,e.entry FROM
  unnest($3::integer[],$4::text[],$5::text[],$6::bigint[]) requested(position,source_store,source_id,ordinal)
  JOIN conversation_archive_entries e ON e.agent_id=$1 AND e.session_id=$2 AND e.source_store=requested.source_store
    AND e.source_id=requested.source_id AND e.ordinal=requested.ordinal
 UNION ALL
 SELECT requested.position,e.entry FROM
  unnest($3::integer[],$4::text[],$5::text[],$6::bigint[]) requested(position,source_store,source_id,ordinal)
  JOIN conversation_entries e ON e.agent_id=$1 AND e.session_id=$2 AND requested.source_store='live'
    AND e.sequence=requested.ordinal
 ORDER BY position`;

// Count caches are safe only for an identical target/window/content revision.
// They are process-local and bounded; the read transaction remains read-only.
// Restarts and other processes reconstruct on the first reset detail page.
const resetCountsByPool = new WeakMap();
const RESET_COUNT_CACHE_LIMIT = 512;

export async function readArchiveTranscriptPage(pool, {
  agentId: rawAgentId, sessionId: rawSessionId, limit, before = null, from = null, to = null,
  signal, deadline, cursorSecret, excludeGroupParticipants = false, modScope = null, archiveId = null,
} = {}, transactionClient = null) {
  const agentId = required(rawAgentId, 'agentId'), sessionId = required(rawSessionId, 'sessionId');
  const [lower, upper] = archiveTranscriptBounds(from, to);
  if (!(typeof cursorSecret === 'string' && cursorSecret.length || Buffer.isBuffer(cursorSecret) && cursorSecret.length)) throw new Error('archive_cursor_secret_required');
  const scope = modScope ? ['mod-history', modScope, agentId, sessionId, archiveId, from, to] : [agentId, sessionId, from, to];
  // Older signed cursors contain row-hash revisions; v82 uses transactional
  // source revisions, so an upgrade intentionally invalidates those cursors.
  const cursor = parseArchiveTranscriptCursor(cursorSecret, before, scope, { allowStart: Boolean(modScope) }), size = archiveTranscriptPageSize(limit);
  const read = async client => {
    const resetId = modScope && archiveId != null ? required(archiveId, 'archiveId') : null;
    const target = (await client.query(targetSQL, [agentId, resetId ?? sessionId, modScope ? Boolean(resetId) : null, sessionId])).rows[0];
    if (modScope && cursor && !target) throw new Error('mod_conversation_cursor_stale');
    if (!target || (excludeGroupParticipants && target.metadata?.sessionKind === 'group-channel')) return null;
    const params = [agentId, target.source, target.reset ? target.archive_id : null,
      String(target.min_generation), target.reset ? String(target.generation) : null];
    const version = (await client.query(revisionSQL, params)).rows[0];
    const revision = mac(cursorSecret, JSON.stringify([target.reset, target.source, target.archive_id, String(target.generation),
      String(target.min_generation), target.revision, version.n, version.h1, version.h2])).toString('base64url');
    if (cursor && cursor.revision !== revision) throw new Error(modScope ? 'mod_conversation_cursor_stale' : 'archive_cursor_invalid');
    // Live detail historically advertises the metadata tail count (or page
    // length), whereas resets advertise the complete reconstructed count.
    // A cached count is valid only with precisely the revision for which it was
    // computed; generation/SQL row edits invalidate it automatically. Cache
    // misses reconstruct once (no write from this read-only transaction).
    let count = null;
    if (target.reset && !modScope) {
      let resetCounts = resetCountsByPool.get(pool);
      if (!resetCounts) { resetCounts = new Map(); resetCountsByPool.set(pool, resetCounts); }
      const cacheKey = JSON.stringify([scope[0], scope[1], revision]);
      count = resetCounts.get(cacheKey);
      if (count === undefined) {
        count = Number((await client.query(countSQL, params)).rows[0].count);
        if (resetCounts.size >= RESET_COUNT_CACHE_LIMIT) resetCounts.delete(resetCounts.keys().next().value);
        resetCounts.set(cacheKey, count);
      }
    }
    const found = [];
    let snapshot = cursor?.position?.kind === 'archive'
      ? { kind: 'compact', source: cursor.position.source, generation: cursor.position.generation, before: cursor.position.ordinal }
      : { kind: target.reset ? 'reset' : 'live', source: target.archive_id, generation: null, before: cursor?.position?.ordinal ?? null };
    if (transactionClient && version.has_compact && !target.reset && !modScope && !lower && !upper) {
      // Only probe live winners when there are enough candidates to fill the
      // page AND its lookahead. Overlaps can still disqualify candidates, so
      // trust only the canonical pager, never the candidate count itself.
      signal?.throwIfAborted();
      if (snapshot.kind === 'live' && (await client.query(`SELECT 1 FROM conversation_entries
          WHERE agent_id=$1 AND session_id=$2 AND ($3::bigint IS NULL OR sequence<$3)
            AND (NOT archive_chat_projected OR archive_chat_visible)
          ORDER BY sequence DESC OFFSET $4 LIMIT 1`, [agentId, target.source, snapshot.before, size])).rows.length) {
        const tail = await client.query(livePageSQL, [...params, snapshot.source, null, snapshot.before, lower, upper, size + 1, false]);
        if (tail.rows.length > size) {
          for (const row of tail.rows) found.push({ ...row, position: { kind: 'terminal', ordinal: row.ordinal } });
        }
      }
      if (!found.length) {
        signal?.throwIfAborted();
        const { rows } = await client.query(activeWindowSQL, [agentId, target.source, snapshot.before,
          params[3], null, snapshot.generation, snapshot.source, size + 1]);
        for (const row of rows) found.push({ ...row, position: row.first_live
          ? { kind: 'terminal', ordinal: row.ordinal }
          : { kind: 'archive', source: row.first_source, generation: row.generation, ordinal: row.ordinal } });
      }
      snapshot = null;
    }
    while (snapshot && found.length <= size) {
      signal?.throwIfAborted();
      // The revision query already checked the exact generation window in this
      // snapshot. Older resets cannot supply a prior position or a winner. Omit
      // both probes entirely rather than relying on the planner to prune them.
      const liveOnly = snapshot.kind === 'live' && version.has_compact === false;
      const query = liveOnly ? liveOnlyPageSQL : snapshot.kind === 'live' ? livePageSQL
        : snapshot.kind === 'reset' ? resetPageSQL : compactPageSQL;
      const result = await client.query(query, [...params, snapshot.source, snapshot.generation, snapshot.before, lower, upper, size + 1 - found.length, Boolean(modScope)]);
      for (const row of result.rows) found.push({ ...row, position: snapshot.kind === 'compact'
        ? { kind: 'archive', source: snapshot.source, generation: snapshot.generation, ordinal: row.ordinal }
        : { kind: 'terminal', ordinal: row.ordinal } });
      if (liveOnly || found.length > size) break;
      const previous = snapshot.kind === 'compact' ? snapshot : null;
      const next = (await client.query(nextSourceSQL, [...params, previous?.generation ?? null, previous?.source ?? null])).rows[0];
      snapshot = next ? { kind: 'compact', source: next.archive_id, generation: next.generation, before: null } : null;
    }
    const selected = found.slice(0, size);
    const payloads = selected.length ? (await client.query(hydrationSQL, [agentId, target.source,
      selected.map((_, index) => index), selected.map(row => row.source_store),
      selected.map(row => row.source_id), selected.map(row => row.winner_ordinal)])).rows : [];
    if (payloads.length !== selected.length) throw new Error('archive_snapshot_invalid');
    // SQL has to decide eligibility before LIMIT; never silently return a row
    // that the canonical predicate would reject if legacy projections drift.
    if (payloads.some(row => !isChatMessage(row.entry))) throw new Error('archive_projection_invalid');
    const turns = payloads.map(row => scopedHistoryEntry(agentId, row.entry));
    if (modScope) {
      // Pin the revision even when re-reading the newest turn mid-segment.
      const at = position => makeArchiveTranscriptCursor(cursorSecret, scope, revision, position);
      const start = cursor?.position ?? { kind: 'terminal', ordinal: null };
      const turnCursors = selected.map((row, i) => i + 1 < found.length ? at(row.position) : null);
      const turnReadCursors = selected.map((_, i) => i ? turnCursors[i - 1] : at(start));
      const nextCursor = turnCursors.at(-1) ?? null;
      return { turns, turnReadCursors, turnCursors,
        nextCursor, hasMore: Boolean(nextCursor), historyStatus: 'complete' };
    }
    const entries = turns.reverse();
    // Display-only occurrence identity: never write synthetic IDs into evidence.
    // Relational IDs survive compaction copies, even when payload.id is absent.
    const displayIds = selected.map(row => 'display:' + mac(cursorSecret,
      JSON.stringify([agentId, target.source, String(target.min_generation), row.display_key])).toString('base64url')).reverse();
    const hasMore = found.length > size;
    const metadata = { ...target.metadata, ...(target.reset ? { archiveTranscriptTurnCount: count } : {}),
      createdAt: target.created_at, updatedAt: target.updated_at };
    const sourceSessionId = target.reset ? target.metadata?.sourceSessionId || target.source : target.source;
    return { entries, displayIds, hasMore, nextCursor: hasMore ? makeArchiveTranscriptCursor(cursorSecret, scope, revision, selected.at(-1).position) : null,
      historyStatus: 'complete', metadata, turnCount: target.reset ? count : metadata.turnCount ?? entries.length, archiveSnapshot: target.reset ? 'reset' : null,
      sourceSessionId, createdAt: target.created_at, updatedAt: target.updated_at,
      summary: target.reset ? target.metadata?.summary : metadata.summary,
      summaryStatus: target.metadata?.summaryStatus, title: target.metadata?.archiveTitle };
  };
  return transactionClient ? read(transactionClient) : withArchiveRead(pool, read, { signal, deadline });
}
