import { archiveBodyCandidateSQL, archiveBodyMatchSQL } from './postgres-archive-lexical.mjs';
import { archiveReadCheckpoint } from './archive-read-scope.mjs';
import { archiveTranscriptBounds, archiveTranscriptPageSize, makeArchiveTranscriptCursor,
  parseArchiveTranscriptCursor, validArchiveTranscriptInstant } from './postgres-archive-page.mjs';
import { withArchiveRead } from './postgres-archive-read.mjs';

// The room identity is a reserved, display-only owner, not an agent namespace.
// Every row in its live partition is a room message. No prompt/chat eligibility
// predicate, participant history, reset generation or model is involved.
const roomClock = `CASE WHEN e.archive_chat_projected THEN e.archive_chat_at ELSE
  COALESCE((SELECT g.instant FROM conversation_live_chat_grandfathered g
    WHERE g.agent_id=e.agent_id AND g.session_id=e.session_id AND g.sequence=e.sequence),
    burrow_archive_instant((burrow_json_members(e.entry,ARRAY['ts']))[1])) END`;
const roomCatalog = `WITH rooms AS (
  SELECT f.id,COALESCE(s.updated_at::timestamptz,f.created_at) AS updated_at,
    CASE WHEN s.metadata->>'turnCount' ~ '^[0-9]+$' THEN (s.metadata->>'turnCount')::bigint ELSE
      (SELECT count(*) FROM conversation_entries e WHERE e.agent_id='group-channel' AND e.session_id=s.session_id) END AS turn_count
  FROM unnest($1::text[],$2::timestamptz[]) AS f(id,created_at)
  LEFT JOIN conversation_sessions s ON s.agent_id='group-channel' AND s.session_id=f.id
)`;
const localDay = (clock, zone) => `to_char((${clock}) AT TIME ZONE ${zone},'YYYY-MM-DD')`;
const utcTimestamp = clock => `to_char((${clock}) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

// Only scalar catalog rows leave SQL. PostgreSQL group metadata owns room
// identity; its advisory updatedAt is never the catalog or cursor clock.
export async function listGroupChannelArchiveCatalog(pool, { channels, search = '', metadataMatches = [], date = null, timezone = 'UTC', signal, deadline }) {
  if (!channels.length) return [];
  const params = [channels.map(room => room.id), channels.map(room => room.createdAt)];
  const message = `SELECT 1 FROM conversation_entries e WHERE e.agent_id='group-channel' AND e.session_id=r.id
    ${date ? `AND ${localDay(roomClock, '$4')}=$3` : ''}`;
  const onDay = date ? `(${localDay('r.updated_at', '$4')}=$3 OR EXISTS (${message}))` : 'true';
  if (date) params.push(date, timezone);
  let where = `WHERE ${onDay}`;
  if (search) {
    const ids = params.push(metadataMatches);
    const body = archiveBodyMatchSQL(`$${params.push(search)}::text`);
    where = `WHERE (r.id=ANY($${ids}::text[]) AND ${onDay}) OR EXISTS (${message} ${archiveBodyCandidateSQL(search, params)} AND ${body})`;
  }
  const { rows } = await withArchiveRead(pool, client => client.query(`${roomCatalog}
    SELECT r.id,${utcTimestamp('r.updated_at')} AS sort_timestamp,r.turn_count FROM rooms r ${where}`, params), { signal, deadline });
  return rows.map(row => ({ id: row.id, sortTimestamp: row.sort_timestamp, turnCount: Number(row.turn_count) }));
}

export async function listGroupChannelArchiveCalendarDates(pool, { channels, month, timezone, signal, deadline }) {
  if (!channels.length) return [];
  const { rows } = await withArchiveRead(pool, client => client.query(`${roomCatalog}
    SELECT DISTINCT day FROM (
      SELECT ${localDay('updated_at', '$4')} AS day FROM rooms
      UNION ALL SELECT ${localDay(roomClock, '$4')} FROM conversation_entries e
        WHERE e.agent_id='group-channel' AND e.session_id=ANY($1::text[])
    ) days WHERE left(day,7)=$3 ORDER BY day`,
  [channels.map(room => room.id), channels.map(room => room.createdAt), month, timezone]), { signal, deadline });
  return rows.map(row => row.day);
}

const historyUnavailable = () => Object.assign(new Error('archive_group_history_unavailable'), { statusCode: 409 });
export const staleGroupTranscriptCursor = () => Object.assign(new Error('archive_cursor_invalid'), { code: 'archive_group_cursor_stale' });
const countsByPool = new WeakMap();
const COUNT_CACHE_LIMIT = 128;

export async function readGroupChannelArchivePage(pool, { channel, rootDir, from = null, to = null, limit, before = null,
  cursorSecret, signal, deadline }) {
  const { id, createdAt, updatedAt } = channel;
  const scope = ['group-channel-display', rootDir, id, createdAt, from, to];
  const [lower, upper] = archiveTranscriptBounds(from, to);
  const cursor = parseArchiveTranscriptCursor(cursorSecret, before, scope, { groupChannel: true });
  const size = archiveTranscriptPageSize(limit);
  const read = async client => {
    const { rows: [source] } = await client.query(`SELECT s.session_id,s.metadata->>'turnCount' AS expected,
        ${utcTimestamp('s.updated_at::timestamptz')} AS updated_at,
        json_build_array(epoch.revision::text,r.revision::text,s.xmin::text,s.ctid::text)::text AS revision,
        r.revision IS NOT NULL AS previously_written,
        EXISTS (SELECT 1 FROM conversation_archives a WHERE a.agent_id='group-channel' AND a.session_id=$1) AS has_archives
      FROM conversation_archive_revision_epoch epoch
      LEFT JOIN conversation_sessions s ON s.agent_id='group-channel' AND s.session_id=$1
      LEFT JOIN conversation_archive_revisions r ON r.agent_id='group-channel' AND r.session_id=$1 AND r.scope='live' AND r.source_id=''
      WHERE epoch.singleton`, [id]);
    if (!source) throw historyUnavailable();
    if (cursor && (cursor.revision !== source.revision || !source.session_id || source.has_archives)) throw staleGroupTranscriptCursor();
    if (source.has_archives) throw historyUnavailable(); // No supported room write path compacts/resets this source.
    if (!source.session_id) {
      if (source.previously_written || updatedAt !== createdAt) throw historyUnavailable();
      return { entries: [], turnCount: 0, updatedAt: createdAt, hasMore: false, nextCursor: null,
        turnReadCursors: [], turnCursors: [], historyStatus: 'complete' };
    }

    // A direct retained-row delete must not masquerade as a complete room.
    // Count one time per revision using the PK range, never rehash turn bodies.
    let counts = countsByPool.get(pool);
    if (!counts) { counts = new Map(); countsByPool.set(pool, counts); }
    const countKey = JSON.stringify([id, source.revision]);
    let turnCount = counts.get(countKey);
    if (turnCount === undefined) {
      const { rows: [count] } = await client.query(`SELECT count(*) AS n FROM conversation_entries
        WHERE agent_id='group-channel' AND session_id=$1`, [id]);
      turnCount = Number(count.n);
      if (turnCount === 0 || (/^[0-9]+$/.test(source.expected) && BigInt(count.n) < BigInt(source.expected))) throw historyUnavailable();
      if (counts.size >= COUNT_CACHE_LIMIT) counts.delete(counts.keys().next().value);
      counts.set(countKey, turnCount);
    }
    archiveReadCheckpoint({ signal, deadline });
    const { rows } = await client.query(`SELECT e.sequence::text AS ordinal,e.entry FROM conversation_entries e
      WHERE e.agent_id='group-channel' AND e.session_id=$1 AND ($2::bigint IS NULL OR e.sequence<$2)
        AND (($3::timestamptz IS NULL AND $4::timestamptz IS NULL) OR EXISTS (
          SELECT 1 FROM (SELECT ${roomClock} AS at OFFSET 0) clock WHERE at IS NULL OR
            (($3 IS NULL OR at >= $3) AND ($4 IS NULL OR at <= $4))))
      ORDER BY e.sequence DESC LIMIT $5`, [id, cursor?.position.ordinal ?? null, lower, upper, size + 1]);
    const selected = rows.slice(0, size);
    const entries = selected.map(({ entry, ordinal }) => {
      // Unexpected/corrupt records must not be silently omitted from an export.
      if (entry?.type !== 'message' || entry.visibility !== 'chat' || typeof entry.id !== 'string' || !entry.id.trim()
        || !['user', 'agent', 'system', 'assistant'].includes(entry.role) || typeof entry.content !== 'string'
        || !validArchiveTranscriptInstant(entry.ts)) throw historyUnavailable();
      return { ...entry, sequence: ordinal };
    });
    const at = ordinal => makeArchiveTranscriptCursor(cursorSecret, scope, source.revision, { kind: 'group-channel', ordinal });
    // A cursor for the *first* turn must also name this revision. A segmented
    // mod turn can resume there after newer messages have appeared or changed.
    const turnReadCursors = selected.map((_row, i) => at(i ? selected[i - 1].ordinal : cursor?.position.ordinal ?? null));
    const turnCursors = selected.map((row, i) => i < rows.length - 1 ? at(row.ordinal) : null);
    const nextCursor = turnCursors.at(-1) ?? null;
    return { entries: entries.reverse(), turnCount, updatedAt: source.updated_at, hasMore: Boolean(nextCursor), nextCursor,
      turnReadCursors, turnCursors, historyStatus: 'complete' };
  };
  return withArchiveRead(pool, read, { signal, deadline });
}
