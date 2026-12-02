import { appendTiddle, readTiddle, writeTiddle } from './postgres-tiddle-store.mjs';

const kindPrefix = 'tiddle-mod-';
const identity = ({ ownerModId, agentId, subjectId }, kind) => ({
  agentId, project: ownerModId, scope: subjectId, kind: kindPrefix + kind,
});

export async function isModContinuityOwnerEnabled(client, ownerModId, { lock = false } = {}) {
  const { rowCount } = await client.query(`
    SELECT 1 FROM mod_lifecycle WHERE mod_id=$1 AND enabled=TRUE
    ${lock ? 'FOR SHARE' : ''}`, [ownerModId]);
  return rowCount > 0;
}

export async function lockModContinuitySubjects(client, { ownerModId, agentId }, subjectIds) {
  const { rows } = await client.query(`
    SELECT id,mod_agent_json->>'ownerModId' AS owner FROM agents
    WHERE id=ANY($1::text[]) AND enabled=TRUE ORDER BY id FOR SHARE`, [[agentId, ...subjectIds]]);
  const goblin = rows.find(row => row.id === agentId);
  if (!goblin) return new Set();
  const requested = new Set(subjectIds);
  return new Set(rows.filter(row => requested.has(row.id) && row.owner === ownerModId && (!goblin.owner || row.id === agentId))
    .map(row => row.id));
}

export async function lockModContinuitySource(client, { agentId, sessionId, entryId }) {
  // Acquire the source lock before the Tiddle locks, in the same order as
  // conversation erasure. A postcommit capture may arrive after erasure.
  const source = await client.query('SELECT 1 FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR KEY SHARE', [agentId, sessionId]);
  if (!source.rowCount) return false;
  const entry = await client.query(`
    SELECT 1 FROM conversation_entries WHERE agent_id=$1 AND session_id=$2 AND entry_id=$3
    UNION ALL
    SELECT 1 FROM conversation_archive_entries WHERE agent_id=$1 AND session_id=$2 AND entry_id=$3
    LIMIT 1`, [agentId, sessionId, entryId]);
  if (!entry.rowCount) return false;
  await client.query('LOCK TABLE tiddle_entries,tiddle_envelopes IN ROW EXCLUSIVE MODE');
  return true;
}

export async function captureModResidue(client, scope, turn, cutoff) {
  const key = identity(scope, 'residue');
  // A turn replay must retain its original position relative to a checkpoint.
  // Lock the stream before checking for replay and assigning an entry ID.
  await client.query(`
    INSERT INTO tiddle_envelopes(agent_id,project,kind,scope,value_json,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
  [key.agentId, key.project, key.kind, key.scope, { version: 1 }, turn.at]);
  const { rows: [stream] } = await client.query(`SELECT envelope_id FROM tiddle_envelopes
    WHERE agent_id=$1 AND project=$2 AND kind=$3 AND scope=$4 FOR UPDATE`,
  [key.agentId, key.project, key.kind, key.scope]);
  const seen = await client.query('SELECT 1 FROM tiddle_entries WHERE envelope_id=$1 AND ref=$2', [stream.envelope_id, turn.ref]);
  if (!seen.rowCount) await appendTiddle(client, key, turn, { version: 1 }, turn.at, cutoff);
}

export async function pruneModResidue(client, cutoff) {
  await client.query(`
    DELETE FROM tiddle_entries t USING tiddle_envelopes e
    WHERE t.envelope_id=e.envelope_id AND e.kind='tiddle-mod-residue' AND t.entry_at < $1`, [cutoff]);
}

export async function dueModContinuityScopes(client, ownerModId, subjectIds, at, cutoff) {
  const { rows } = await client.query(`
    SELECT e.agent_id AS "agentId", e.scope AS "subjectId"
    FROM tiddle_envelopes e JOIN agents a ON a.id=e.agent_id AND a.enabled=TRUE
    LEFT JOIN tiddle_envelopes p ON p.agent_id=e.agent_id AND p.project=e.project AND p.scope=e.scope AND p.kind='tiddle-mod-pass'
    WHERE e.kind='tiddle-mod-residue' AND e.project=$1 AND e.scope=ANY($2::text[])
      AND (p.next_run_at IS NULL OR p.next_run_at <= $3)
      AND EXISTS (SELECT 1 FROM tiddle_entries t WHERE t.envelope_id=e.envelope_id
        AND t.id > COALESCE((p.value_json->>'checkpoint')::bigint,0) AND t.entry_at >= $4 AND t.entry_at <= $3)
    ORDER BY e.agent_id,e.scope`, [ownerModId, subjectIds, at, cutoff]);
  return rows.map(row => ({ ...row, ownerModId }));
}

export function readModPass(client, scope) { return readTiddle(client, identity(scope, 'pass')); }

export async function readModResidue(client, scope, { checkpoint, cutoff, limit }) {
  const key = identity(scope, 'residue');
  const { rows } = await client.query(`
    SELECT t.id::text AS cursor,t.value_json AS turn FROM tiddle_entries t JOIN tiddle_envelopes e USING (envelope_id)
    WHERE e.agent_id=$1 AND e.project=$2 AND e.kind=$3 AND e.scope=$4
      AND t.id > $5::bigint AND t.entry_at >= $6
    ORDER BY t.id LIMIT $7`, [key.agentId, key.project, key.kind, key.scope, checkpoint, cutoff, limit]);
  return rows;
}

export async function readModCards(client, scope, cutoff, options) {
  const state = await readTiddle(client, identity(scope, 'cards'), options);
  return (state?.cards || []).filter(card => card.updatedAt >= cutoff);
}

async function modCardEnvelopesForSession(client, sessionId) {
  const { rows } = await client.query(`
    SELECT envelope_id,value_json FROM tiddle_envelopes
    WHERE kind='tiddle-mod-cards' AND source_sessions @> ARRAY[$1]::text[] ORDER BY envelope_id FOR UPDATE`, [sessionId]);
  return rows;
}

const isConversationSource = (source, agentId, sessionId) => source.agentId === agentId && source.sessionId === sessionId;

// Conversation deletion owns the Tiddle table locks when it calls this.
export async function purgeModContinuitySource(client, agentId, sessionId) {
  const deleted = await client.query(`
    DELETE FROM tiddle_entries t USING tiddle_envelopes e
    WHERE e.envelope_id=t.envelope_id AND e.kind='tiddle-mod-residue'
      AND t.source_sessions @> ARRAY[$2]::text[]
      AND t.value_json->>'agentId'=$1 AND t.value_json->>'sessionId'=$2`, [agentId, sessionId]);
  for (const { envelope_id, value_json: envelope } of await modCardEnvelopesForSession(client, sessionId)) {
    const cards = envelope.cards.filter(card => !card.sources.some(source => isConversationSource(source, agentId, sessionId)));
    if (cards.length !== envelope.cards.length) {
      await client.query('UPDATE tiddle_envelopes SET value_json=$2 WHERE envelope_id=$1', [envelope_id, { ...envelope, cards }]);
    }
  }
  return deleted.rowCount;
}

export async function renameModContinuitySource(client, agentId, sessionId, rewriteSource) {
  const { rows } = await client.query(`
    SELECT t.id,t.value_json FROM tiddle_entries t JOIN tiddle_envelopes e USING (envelope_id)
    WHERE e.kind='tiddle-mod-residue' AND t.source_sessions @> ARRAY[$2]::text[]
      AND t.value_json->>'agentId'=$1 AND t.value_json->>'sessionId'=$2
    ORDER BY t.id FOR UPDATE OF t`, [agentId, sessionId]);
  for (const { id, value_json: turn } of rows) {
    const rewritten = rewriteSource(turn);
    await client.query('UPDATE tiddle_entries SET value_json=$2,ref=$3 WHERE id=$1', [id, rewritten, rewritten.ref]);
  }
  for (const { envelope_id, value_json: envelope } of await modCardEnvelopesForSession(client, sessionId)) {
    let changed = false;
    const cards = envelope.cards.map(card => {
      const refs = new Map();
      const sources = card.sources.map(source => {
        if (!isConversationSource(source, agentId, sessionId)) return source;
        const rewritten = rewriteSource(source);
        refs.set(source.ref, rewritten.ref);
        return rewritten;
      });
      if (!refs.size) return card;
      changed = true;
      return { ...card, sources, sourceRefs: card.sourceRefs.map(ref => refs.get(ref) ?? ref) };
    });
    if (changed) await client.query('UPDATE tiddle_envelopes SET value_json=$2 WHERE envelope_id=$1', [envelope_id, { ...envelope, cards }]);
  }
}

export async function commitModPass(client, scope, { pass, cards, previousCards, turns, cutoff, at, assertActive }) {
  await client.query('BEGIN');
  try {
    assertActive();
    if (!await isModContinuityOwnerEnabled(client, scope.ownerModId, { lock: true })) throw new Error('mod_continuity_unavailable');
    if (!(await lockModContinuitySubjects(client, scope, [scope.subjectId])).has(scope.subjectId)) throw new Error('mod_continuity_unavailable');
    // Erasure can run while the curator is working. Recheck the exact input
    // under the write lock so an old snapshot cannot restore deleted evidence.
    await client.query('LOCK TABLE tiddle_entries,tiddle_envelopes IN ROW EXCLUSIVE MODE');
    const { rows } = await client.query(`
      SELECT ref FROM tiddle_entries
      WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE`, [turns.map(({ cursor }) => cursor)]);
    const currentCards = await readModCards(client, scope, cutoff, { lock: true });
    if (rows.length !== turns.length || rows.some(({ ref }, index) => ref !== turns[index].turn.ref) ||
        JSON.stringify(currentCards) !== JSON.stringify(previousCards)) {
      await client.query('ROLLBACK');
      return;
    }
    assertActive();
    if (cards) await writeTiddle(client, identity(scope, 'cards'), { version: 1, cards }, at);
    await writeTiddle(client, identity(scope, 'pass'), pass, at);
    assertActive();
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* The isolated occurrence connection will close. */ }
    throw error;
  }
}
