// The caller owns the session guard, transaction, mod continuity and authority
// deletion. Some installations (including the standalone session store) don't
// have the optional application stores.
export async function purgeSessionDerivedData(client, agentId, sessionId) {
  const exists = async name => (await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [name])).rows[0].present;
  const ids = [agentId, sessionId];
  const ref = `session:${sessionId}`;
  const scope = `conversation:${sessionId}`;
  const matches = value => value === ref || (typeof value === 'string' && value.startsWith(`${ref}:`));

  // Inspect native JSON in JS: NUL and lone surrogates cannot be cast through
  // jsonb. Match identity fields, not arbitrary mentions in prose. Native
  // source_sessions alone misses bare refs, recentRefs and conversationId.
  function references(value, field = '') {
    if (Array.isArray(value)) return value.some(item => references(item, field));
    if (value && typeof value === 'object') {
      if (value.agentId && value.agentId !== agentId) return false;
      return Object.entries(value).some(([key, item]) => references(item, key));
    }
    if (field === 'sessionId' || field === 'session_id') return value === sessionId;
    if (field === 'conversationId') return value === sessionId || value === `${agentId}:${sessionId}`;
    if (field === 'project' || field === 'scope') return value === scope;
    return ['ref', 'sourceRef', 'sourceRefs', 'recentRefs'].includes(field) && matches(value);
  }

  if (await exists('albdruck_evidence')) await purgeEvidence(client, ids, await exists('brain_legacy_albdruck'));

  // Migration quarantine stores whole pre-conversion rows, not just dates.
  if (await exists('legacy_timestamp_values')) {
    await client.query(`DELETE FROM legacy_timestamp_values WHERE row_identity->>'agent_id'=$1
      AND row_identity->>'session_id'=$2 AND table_name IN ('conversation_sessions','conversation_entries',
        'conversation_archives','conversation_archive_entries','conversation_original_rows')`, ids);
  }

  for (const table of ['working_memory', 'continuity_handoffs']) {
    if (!await exists(table)) continue;
    // Directly owned records must not reappear on a fresh session at this route.
    // Also remove unpinned derivatives (e.g. Dream scope review) recorded under
    // another identity with no independent support. Strip only the affected
    // citations from shared or separately pinned records.
    const match = `(r = $2 OR starts_with(r, $2 || ':'))`;
    await client.query(`DELETE FROM ${table} WHERE agent_id=$1 AND (session_id=$3 OR (
      ${table === 'working_memory' ? 'NOT pinned AND' : ''}
      EXISTS (SELECT FROM jsonb_array_elements_text(source_refs) r WHERE ${match}) AND NOT EXISTS (
        SELECT FROM jsonb_array_elements_text(source_refs) r WHERE NOT ${match})))`, [agentId, ref, sessionId]);
    await client.query(`UPDATE ${table} SET source_refs=(SELECT coalesce(jsonb_agg(r ORDER BY n),'[]'::jsonb)
      FROM jsonb_array_elements_text(source_refs) WITH ORDINALITY refs(r,n) WHERE NOT ${match})
      WHERE agent_id=$1 AND EXISTS (SELECT FROM jsonb_array_elements_text(source_refs) r WHERE ${match})`, [agentId, ref]);
  }
  if (await exists('working_memory_meta')) {
    const { rows } = await client.query("SELECT key,value_json FROM working_memory_meta WHERE value_json->>'agentId'=$1 FOR UPDATE", [agentId]);
    for (const { key, value_json: value } of rows) {
      if (!references(value)) continue;
      const { items, entries, ...metadata } = value;
      const collection = Array.isArray(items) ? 'items' : Array.isArray(entries) ? 'entries' : null;
      const keep = collection && value[collection].flatMap((item, index) => references(item) ? [] : [index + 1]);
      if (!keep?.length || references(metadata)) {
        await client.query('DELETE FROM working_memory_meta WHERE key=$1', [key]);
      } else {
        await client.query(`UPDATE working_memory_meta SET value_json=jsonb_set(value_json,ARRAY[$2::text],(
          SELECT jsonb_agg(item ORDER BY n) FROM jsonb_array_elements(value_json->$2::text) WITH ORDINALITY a(item,n)
          WHERE n=ANY($3::bigint[]))) WHERE key=$1`, [key, collection, keep]);
      }
    }
  }
  if (await exists('dream_extraction_batches')) {
    await client.query(`DELETE FROM dream_extraction_batches WHERE agent_id=$1 AND EXISTS (
      SELECT FROM jsonb_array_elements(sources) s WHERE s->>'sessionId'=$2 OR s->>'session_id'=$2
        OR s->>'sourceRef'=$3 OR starts_with(s->>'sourceRef',$3 || ':'))`, [...ids, ref]);
  }
  if (await exists('dream_diary_entries')) {
    await client.query(`DELETE FROM dream_diary_entries WHERE agent_id=$1 AND EXISTS (
      SELECT FROM jsonb_array_elements_text(source_refs) r WHERE r=$2 OR starts_with(r,$2 || ':'))`, [agentId, ref]);
  }
  if (await exists('dream_state_envelopes')) {
    await client.query('DELETE FROM dream_state_envelopes WHERE agent_id=$1 AND (project=$2 OR scope=$2)', [agentId, scope]);
    for (const kind of ['ledger', 'preload', 'scope_review']) {
      const table = `dream_${kind}_entries`;
      const { rows } = await client.query(`SELECT d.envelope_id,d.position,d.payload FROM ${table} d
        JOIN dream_state_envelopes e USING(envelope_id) WHERE e.agent_id=$1 AND
        (d.source_sessions @> ARRAY[$2]::text[] OR strpos(d.payload::text,$2)>0) FOR UPDATE OF d`, ids);
      const remove = rows.filter(row => references(row.payload));
      if (remove.length) await client.query(`DELETE FROM ${table} d USING
        unnest($1::bigint[],$2::bigint[]) r(envelope_id,position)
        WHERE d.envelope_id=r.envelope_id AND d.position=r.position`,
        [remove.map(row => row.envelope_id), remove.map(row => row.position)]);
    }
  }
  const erasedCards = await exists('rolling_continuity_cards') ? await purgeCards(client, agentId, scope, references) : new Set();
  const erasedCard = (project, id) => id && erasedCards.has(JSON.stringify([project, id]));
  if (await exists('tiddle_envelopes')) {
    await client.query('LOCK TABLE tiddle_entries,tiddle_envelopes IN SHARE ROW EXCLUSIVE MODE');
    const { rows } = await client.query(`SELECT envelope_id,project,scope,kind,value_json FROM tiddle_envelopes
      WHERE agent_id=$1 AND NOT starts_with(kind,'tiddle-mod-')`, [agentId]);
    for (const row of rows) {
      const scoped = row.project === scope || (row.kind === 'tiddle-pass-scope' && row.scope === scope);
      // A pass receipt may describe several independent projects. Drop only
      // the affected outcomes, preserving survivor JSON without JS roundtrips.
      if (!scoped && row.kind === 'tiddle-pass-receipt' && Array.isArray(row.value_json?.scopes)) {
        const { scopes, ...metadata } = row.value_json;
        const keep = scopes.flatMap((item, index) => references(item) || erasedCard(item?.scope, item?.card?.id) ? [] : [index + 1]);
        if (keep.length && keep.length < scopes.length && !references(metadata)) {
          await client.query(`UPDATE tiddle_envelopes SET value_json=(SELECT json_object_agg(key,
            CASE WHEN key='scopes' THEN (SELECT json_agg(item ORDER BY n) FROM json_array_elements(value) WITH ORDINALITY a(item,n)
              WHERE n=ANY($2::bigint[])) ELSE value END) FROM json_each(value_json)) WHERE envelope_id=$1`, [row.envelope_id, keep]);
          continue;
        }
        if (!keep.length && scopes.length) {
          await client.query('DELETE FROM tiddle_envelopes WHERE envelope_id=$1', [row.envelope_id]);
          continue;
        }
      }
      if (!scoped && ['tiddle-history', 'tiddle-residue'].includes(row.kind) && references(row.value_json)) {
        // The collection envelope is shared; cascading it would destroy other
        // sessions' independent entries. Remove only affected metadata fields.
        const fields = Object.entries(row.value_json).filter(([key, item]) => references(item, key)).map(([key]) => key);
        await client.query(`UPDATE tiddle_envelopes SET value_json=(SELECT coalesce(json_object_agg(key,value),'{}'::json)
          FROM json_each(value_json) WHERE NOT key=ANY($2::text[])) WHERE envelope_id=$1`, [row.envelope_id, fields]);
        continue;
      }
      if (scoped || references(row.value_json)) {
        await client.query('DELETE FROM tiddle_envelopes WHERE envelope_id=$1', [row.envelope_id]);
      }
    }
    const entries = await client.query(`SELECT t.id,t.ref,t.value_json FROM tiddle_entries t JOIN tiddle_envelopes e USING(envelope_id)
      WHERE e.agent_id=$1 AND NOT starts_with(e.kind,'tiddle-mod-') AND (t.source_sessions @> ARRAY[$2]::text[]
        OR strpos(t.value_json::text,$2)>0 OR t.ref=$3 OR starts_with(t.ref,$3 || ':')
        OR ($4 AND e.kind='tiddle-history'))`, [...ids, ref, erasedCards.size > 0]);
    const remove = entries.rows.filter(row => matches(row.ref) || references(row.value_json)
      || erasedCard(row.value_json?.scope, row.value_json?.cardId)).map(row => row.id);
    if (remove.length) await client.query('DELETE FROM tiddle_entries WHERE id=ANY($1::bigint[])', [remove]);
  }
}

async function purgeCards(client, agentId, scope, references) {
  await client.query('LOCK TABLE rolling_continuity_cards,rolling_continuity_envelopes IN SHARE ROW EXCLUSIVE MODE');
  const { rows } = await client.query(`SELECT project,card_id,card_json,legacy_card_json
    FROM rolling_continuity_cards WHERE agent_id=$1`, [agentId]);
  // Only propagate erasure through unsupported syntheses, including cycles.
  // Track the actual rows: card IDs are not unique across project boundaries.
  const direct = rows.filter(row => row.project === scope || references(row.card_json) || references(row.legacy_card_json));
  const children = new Map();
  for (const row of rows) {
    const sources = row.card_json?.sourceCardIds;
    if (!Array.isArray(sources)) continue;
    for (const id of sources) {
      if (!children.has(id)) children.set(id, []);
      children.get(id).push(row);
    }
  }
  function descendants(seeds, blocked = new Set()) {
    const reached = new Set(seeds);
    for (const row of reached) {
      for (const child of children.get(row.card_id) || []) if (!blocked.has(child)) reached.add(child);
    }
    return reached;
  }
  const affected = descendants(direct);
  const supported = descendants(rows.filter(row => !affected.has(row)), new Set(direct));
  const erased = new Set();
  for (const row of affected) if (!supported.has(row)) {
    erased.add(JSON.stringify([row.project, row.card_id]));
    await client.query('DELETE FROM rolling_continuity_cards WHERE agent_id=$1 AND project=$2 AND card_id=$3', [agentId, row.project, row.card_id]);
  }
  const prefix = `rolling-continuity:${agentId}:`;
  const envelopes = await client.query('SELECT legacy_source,legacy_key,envelope_agent_id,envelope_project,extra_metadata FROM rolling_continuity_envelopes');
  for (const row of envelopes.rows) {
    const owned = row.envelope_agent_id ? row.envelope_agent_id === agentId : row.legacy_key.startsWith(prefix);
    if (owned && ((row.envelope_project || row.legacy_key.slice(prefix.length)) === scope || references(row.extra_metadata))) {
      await client.query('DELETE FROM rolling_continuity_envelopes WHERE legacy_source=$1 AND legacy_key=$2', [row.legacy_source, row.legacy_key]);
    }
  }
  return erased;
}

async function purgeEvidence(client, ids, snapshots) {
  await client.query('LOCK TABLE albdruck_knowledge,albdruck_evidence,albdruck_revisions IN SHARE ROW EXCLUSIVE MODE');
  const { rows } = await client.query(`DELETE FROM albdruck_evidence WHERE source_ref->>'agentId'=$1 AND source_ref->>'sessionId'=$2
    RETURNING knowledge_id,evidence_key`, ids);
  if (rows.length) await client.query(`DELETE FROM albdruck_knowledge k WHERE k.id=ANY($1::text[])
    AND NOT EXISTS (SELECT FROM albdruck_evidence e WHERE e.knowledge_id=k.id)
    AND NOT EXISTS (SELECT FROM albdruck_revisions r WHERE r.knowledge_id=k.id AND r.operation='correct')`, [rows.map(row => row.knowledge_id)]);
  if (!snapshots) return;
  // v46 copied verbatim evidence twice, including global records. Match the
  // immutable key too: rename changes the live source_ref but not these copies.
  // Never remove a saved Brain, its edits, or independent evidence.
  const match = `((item->'source_ref'->>'agentId'=$1 AND item->'source_ref'->>'sessionId'=$2)
    OR (item->'source_ref'->>'agentId'=$1 AND item->>'evidence_key'=ANY($3::text[]))) IS TRUE`;
  for (const [table, column] of [['brain_legacy_albdruck', 'snapshot'], ['brain_memories', 'legacy_snapshot']]) {
    const evidence = `jsonb_array_elements(${column}->'evidence')`;
    const refs = table === 'brain_memories' ? `, source_refs=(SELECT coalesce(json_agg(r ORDER BY n),'[]'::json)
      FROM json_array_elements(source_refs) WITH ORDINALITY refs(r,n) WHERE NOT EXISTS (
        SELECT FROM ${evidence} item WHERE ${match} AND (r #>> '{}')=(item->'source_ref')::text))` : '';
    await client.query(`UPDATE ${table} SET ${column}=jsonb_set(${column},'{evidence}',
      (SELECT coalesce(jsonb_agg(item ORDER BY n),'[]'::jsonb) FROM ${evidence} WITH ORDINALITY entries(item,n) WHERE NOT (${match})))${refs}
      WHERE EXISTS (SELECT FROM ${evidence} item WHERE ${match})`, [...ids, rows.map(row => row.evidence_key)]);
  }
}
