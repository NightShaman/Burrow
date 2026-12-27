import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { withPostgresTransaction } from './postgres-foundation.mjs';
import { redactText, redactValue } from './redaction.mjs';

export const POSTGRES_MEMORY_ERAS_SCHEMA_SQL = `
ALTER TABLE brain_memories ADD COLUMN restoration JSON;
CREATE TABLE memory_eras (
 agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 id text NOT NULL, name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 active boolean NOT NULL, PRIMARY KEY(agent_id,id));
CREATE UNIQUE INDEX memory_era_active ON memory_eras(agent_id) WHERE active;
CREATE TABLE memory_era_windows (
 agent_id text NOT NULL, era_id text NOT NULL, lower_bound bigint NOT NULL, upper_bound bigint,
 PRIMARY KEY(agent_id,era_id,lower_bound), FOREIGN KEY(agent_id,era_id) REFERENCES memory_eras ON DELETE CASCADE);
CREATE TABLE memory_era_archive (
 agent_id text NOT NULL, era_id text NOT NULL, collection text NOT NULL,
 ordinal bigint GENERATED ALWAYS AS IDENTITY, payload jsonb NOT NULL,
 PRIMARY KEY(agent_id,era_id,collection,ordinal), FOREIGN KEY(agent_id,era_id) REFERENCES memory_eras ON DELETE CASCADE);
`;
const initial = 'era-initial';
const busy = 'memory_era_busy';
function check(condition, error = 'memory_era_invalid') {
  if (!condition) throw new Error(error);
}
const eraKey = `hashtextextended(current_schema() || ':memory-era:' || $1,0)`;
const dreamChild = 'envelope_id IN (SELECT envelope_id FROM dream_state_envelopes WHERE agent_id=$1)';
// Dependency order. Only the active era lives in runtime tables. In particular,
// dormant originals have no recall rows, embedding refs, summaries or Dream inputs.
// Derived projections are maintained by the same triggers as normal writes.
const tables = {
  conversation_sessions: null,
  conversation_archives: null,
  conversation_entries: null,
  conversation_archive_entries: null,
  conversation_live_chat_grandfathered: null,
  conversation_archive_chat_grandfathered: null,
  conversation_archive_runs: null,
  continuity_state: null,
  continuity_log: null,
  chat_input_sessions: null,
  chat_inputs: null,
  chat_steering_runs: null,
  chat_steering_inputs: null,
  mcp_app_invocations: null,
  mcp_app_documents: 'app_id IN (SELECT app_id FROM mcp_app_invocations WHERE agent_id=$1)',
  brain_memories: null,
  working_memory: null,
  continuity_handoffs: null,
  working_memory_meta: `value_json->>'agentId'=$1 OR key='brain-promotion-candidates:' || $1 OR starts_with(key,'dream-ledger:' || $1 || ':') OR starts_with(key,'dream-preload:' || $1 || ':') OR starts_with(key,'dream-scope-review:' || $1 || ':')`,
  rolling_continuity_envelopes: `coalesce(envelope_agent_id #>> '{}',split_part(legacy_key,':',2))=$1`,
  rolling_continuity_cards: null,
  tiddle_envelopes: null,
  tiddle_entries: 'envelope_id IN (SELECT envelope_id FROM tiddle_envelopes WHERE agent_id=$1)',
  dream_state_envelopes: null,
  dream_ledger_entries: dreamChild,
  dream_preload_entries: dreamChild,
  dream_scope_review_entries: dreamChild,
  dream_diary_entries: null,
  dream_cycle_occurrences: null,
  dream_cycle_receipts: null,
  dream_cycle_state: null,
  dream_extraction_batches: null,
  settings_meta: `key IN ('dream-processing:'||$1,'tiddle-occurrence:pass:'||$1,'tiddle-occurrence:synthesis:'||$1)`,
  agent_change_history: `agent_id=$1 AND kind='profile' AND key='AGENT_RULES'`,
  agent_profile_documents: `agent_id=$1 AND kind='AGENT_RULES'`,
};
const sections = {
  brains: ['brain_memories'],
  sessions: ['conversation_entries', 'conversation_archive_entries'],
  dreams: [
    'dream_diary_entries',
    'dream_ledger_entries',
    'dream_preload_entries',
    'dream_scope_review_entries',
    'dream_cycle_receipts',
  ],
  tiddle: ['tiddle_entries', 'tiddle_envelopes', 'rolling_continuity_cards'],
  working: ['working_memory', 'agent_profile_documents'],
  handoffs: ['continuity_handoffs', 'continuity_log'],
  evidence: [
    'conversation_archives',
    'conversation_archive_runs',
    'conversation_sessions',
    'conversation_entries',
    'conversation_archive_entries',
  ],
};
const pageSize = 25;
function item({ ordinal, collection, payload: p }) {
  const entry = p.entry && JSON.parse(p.entry);
  // Never serialize provider snapshots, tool payloads, or side-question context.
  const body = ['conversation_archives', 'conversation_sessions'].includes(collection)
    ? JSON.stringify(redactValue(JSON.parse(p.metadata)?.runEvidence || []))
    : entry?.metadata?.runEvidence
      ? JSON.stringify(redactValue(entry.metadata.runEvidence))
      : entry
        ? entry.type === 'message' && typeof entry.content === 'string'
          ? entry.content
          : JSON.stringify({
              type: entry.type,
              runId: entry.runId ?? entry.metadata?.runId,
              role: entry.role,
              status: entry.metadata?.terminalStatus,
            })
        : (p.content ??
          p.narrative ??
          p.markdown ??
          p.value_json ??
          p.payload ??
          p.card_json ??
          JSON.stringify(redactValue(p)));
  return {
    id: collection === 'brain_memories' ? p.id : String(ordinal),
    title: redactText(p.title || p.run_id || p.session_id || p.kind || collection),
    content: redactText(body),
    at: p.created_at || p.updated_at,
    ...(collection === 'brain_memories' ? { revision: Number(p.revision) } : {}),
    ...(p.source_refs && Array.isArray(JSON.parse(p.source_refs))
      ? { sourceRefs: JSON.parse(p.source_refs).map((x) => redactText(String(x))) }
      : {}),
  };
}
// Preserve native JSON spelling (including escaped NUL), bigint precision,
// SQL NULL vs JSON null and timestamps without a JS/JSONB value round trip.
async function layout(c) {
  const { rows } = await c.query(
    `SELECT attrelid::regclass::text AS rel,quote_ident(attname) AS col,quote_literal(attname) AS field,format_type(atttypid,atttypmod) AS type FROM pg_attribute WHERE attrelid=ANY($1::regclass[]) AND attnum>0 AND NOT attisdropped AND attgenerated='' ORDER BY attnum`,
    [Object.keys(tables)],
  );
  return Object.keys(tables).map((table) => {
    const cols = rows.filter((r) => r.rel === table);
    check(cols.length, 'memory_era_schema_unavailable');
    return {
      table,
      where: tables[table] || 'agent_id=$1',
      fields: cols.map((r) => r.col).join(','),
      pack: cols.map((r) => `${r.field},t.${r.col}::text`).join(','),
      unpack: cols.map((r) => `(payload->>${r.field})::${r.type}`).join(','),
    };
  });
}
async function exchange(c, id, old, next) {
  const schema = await layout(c);
  // NOT VALID checks still run on reinsertion. Never strand grandfathered
  // records in a dormant era after a successful switch away.
  const pending = await c.query(
    `SELECT conrelid::regclass::text AS rel,pg_get_expr(conbin,conrelid) AS predicate FROM pg_constraint WHERE contype='c' AND NOT convalidated AND conrelid=ANY($1::regclass[])`,
    [Object.keys(tables)],
  );
  for (const { rel, predicate } of pending.rows) {
    const { table, where } = schema.find((x) => x.table === rel);
    check(
      !(await c.query(`SELECT 1 FROM ${table} WHERE (${where}) AND NOT (${predicate}) LIMIT 1`, [id])).rowCount,
      'memory_era_legacy_constraint',
    );
  }
  // Preserve current project and task choices even when a focused session
  // needs a new empty shell in the incoming era.
  const focus = (await c.query('SELECT * FROM task_board_focus WHERE agent_id=$1 FOR UPDATE', [id])).rows;
  for (const { table, where, pack } of [...schema].reverse()) {
    // Profile deletion records an intermediate audit event. Keep prior
    // revisions with their era, not a synthetic deletion or a cross-era diff.
    if (table === 'agent_change_history')
      await c.query(
        `DELETE FROM agent_change_history WHERE ${where} AND change_xid=nullif(current_setting('burrow.history_tx',true),'')::uuid`,
        [id],
      );
    await c.query(
      `WITH moved AS (DELETE FROM ${table} WHERE ${where} RETURNING *)
 INSERT INTO memory_era_archive(agent_id,era_id,collection,payload) SELECT $1,$2,$3,jsonb_build_object(${pack}) FROM moved t`,
      [id, old, table],
    );
  }
  await c.query('DELETE FROM conversation_embedding_documents WHERE agent_id=$1', [id]);
  for (const { table, fields, unpack } of schema) {
    // Session metadata may already have populated the derived Proof index.
    if (table === 'conversation_archive_runs')
      await c.query('DELETE FROM conversation_archive_runs WHERE agent_id=$1', [id]);
    await c.query(
      `WITH incoming AS (DELETE FROM memory_era_archive WHERE agent_id=$1 AND era_id=$2 AND collection=$3 RETURNING payload,ordinal)
 INSERT INTO ${table}(${fields}) OVERRIDING SYSTEM VALUE SELECT ${unpack} FROM incoming ORDER BY ordinal`,
      [id, next, table],
    );
  }
  check(
    !(await c.query('SELECT 1 FROM memory_era_archive WHERE agent_id=$1 AND era_id=$2 LIMIT 1', [id, next]))
      .rowCount,
    'memory_era_schema_unavailable',
  );
  await c.query(
    `INSERT INTO agent_profile_documents(agent_id,kind,markdown,created_at,updated_at) SELECT id,'AGENT_RULES','',now(),now() FROM agents WHERE id=$1 AND mod_agent_json IS NULL ON CONFLICT DO NOTHING`,
    [id],
  );
  for (const f of focus) {
    await c.query(
      `INSERT INTO conversation_sessions(agent_id,session_id,metadata,created_at,updated_at) VALUES($1,$2,'{}',now(),now()) ON CONFLICT DO NOTHING`,
      [id, f.session_id],
    );
    await c.query(`INSERT INTO task_board_focus(agent_id,scope,task_id,session_id) VALUES($1,$2,$3,$4)`, [
      id,
      f.scope,
      f.task_id,
      f.session_id,
    ]);
  }
}
async function idle(c, id) {
  const r = await c.query(
    `SELECT 1 WHERE
 EXISTS(SELECT FROM continuity_state WHERE agent_id=$1 AND (head_state IN ('running','finalizing') OR queue_status='running')) OR
 EXISTS(SELECT FROM chat_inputs WHERE agent_id=$1 AND status IN ('queued','running','held')) OR
 EXISTS(SELECT FROM group_chat_wakes WHERE agent_id=$1 AND status IN ('pending','running')) OR
 EXISTS(SELECT FROM scheduled_job_runs WHERE agent_id=$1 AND status='running') OR
 EXISTS(SELECT FROM agent_message_deliveries WHERE status='executing' AND (request->>'sender'=$1 OR request->>'recipient'=$1)) OR
 EXISTS(SELECT FROM mod_follow_through_returns WHERE agent_id=$1 AND state IN ('waiting','ready','delivering') AND NOT wait_only) OR
 EXISTS(SELECT FROM mod_external_turns WHERE agent_id=$1 AND status IN ('queued','running')) OR
 EXISTS(SELECT FROM workflow_follow_through_waits WHERE agent_id=$1 AND status IN ('waiting','matched','claimed','report_ready')) OR
 EXISTS(SELECT FROM task_workflow_waits WHERE agent_id=$1 AND status IN ('waiting','matched'))`,
    [id],
  );
  check(!r.rowCount, busy);
}
async function catalog(c, id, lock = false) {
  check(typeof id === 'string' && id.trim() && id !== 'group-channel');
  const owner = (await c.query(`SELECT created_at FROM agents WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [id]))
    .rows[0];
  check(owner, 'memory_era_not_found');
  const { rows } = await c.query(
    'SELECT id,name,created_at AS "createdAt",active FROM memory_eras WHERE agent_id=$1 ORDER BY created_at,id',
    [id],
  );
  if (!rows.length)
    rows.push({ id: initial, name: 'Original history', createdAt: owner.created_at, active: true });
  const activeId = rows.find((x) => x.active)?.id;
  check(activeId, 'memory_era_not_found');
  return { activeId, eras: rows };
}
async function restore(c, id, source, memory, revision) {
  check(Number.isSafeInteger(revision));
  check(typeof memory === 'string' && memory);
  const result = await c.query(
    `INSERT INTO brain_memories(agent_id,id,title,content,source_refs,operator_owned,origin,legacy_status,legacy_snapshot,restoration)
 SELECT $1,$4,payload->>'title',payload->>'content',
 (SELECT json_agg(ref) FROM (SELECT value AS ref FROM json_array_elements((payload->>'source_refs')::json) UNION ALL SELECT to_json('memory-era:'||$2||':brain:'||$3||':revision:'||(payload->>'revision'))) provenance),
 (payload->>'operator_owned')::boolean,payload->>'origin',payload->>'legacy_status',(payload->>'legacy_snapshot')::jsonb,
 json_build_object('eraId',$2::text,'memoryId',$3::text,'revision',($5::text)::integer,
   'sourceRefs',(payload->>'source_refs')::json,'previous',(payload->>'restoration')::json)
 FROM memory_era_archive WHERE agent_id=$1 AND era_id=$2 AND collection='brain_memories' AND payload->>'id'=$3 AND payload->>'revision'=$5 AND payload->>'deleted_at' IS NULL RETURNING id`,
    [id, source, memory, randomUUID(), String(revision)],
  );
  check(result.rowCount === 1, 'memory_era_changed');
  return { memoryId: result.rows[0].id };
}
export class PostgresMemoryEraStore {
  constructor({ pool }) {
    this.pool = pool;
  }
  catalog(id) {
    return catalog(this.pool, id);
  }
  async ranges(id) {
    const { rows } = await this.pool.query(
      `SELECT lower_bound::text AS after,upper_bound::text AS through FROM memory_eras e LEFT JOIN memory_era_windows w ON e.agent_id=w.agent_id AND e.id=w.era_id AND e.active WHERE e.agent_id=$1 ORDER BY lower_bound`,
      [id],
    );
    return rows.length ? rows.filter((r) => r.after !== null) : null;
  }
  async inspect({ agentId, eraId, section, offset = 0 }) {
    check(
      Object.hasOwn(sections, section) &&
        typeof agentId === 'string' &&
        typeof eraId === 'string' &&
        Number.isSafeInteger(+offset) &&
        +offset >= 0,
    );
    const { rows } = await this.pool.query(
      `SELECT collection,payload,ordinal FROM memory_era_archive WHERE agent_id=$1 AND era_id=$2 AND collection=ANY($3::text[]) AND (collection<>'brain_memories' OR payload->>'deleted_at' IS NULL) ORDER BY collection,ordinal LIMIT $4 OFFSET $5`,
      [agentId, eraId, sections[section], pageSize + 1, +offset],
    );
    return {
      items: rows.slice(0, pageSize).map(item),
      nextOffset: rows.length > pageSize ? +offset + pageSize : null,
    };
  }
  async change(input) {
    const { agentId: id, action, expectedActiveId: old, eraId, name, memoryId } = input || {};
    check(typeof id === 'string' && ['create', 'switch', 'restore'].includes(action));
    return withPostgresTransaction(this.pool, async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      check((await c.query(`SELECT pg_try_advisory_xact_lock(${eraKey}) AS locked`, [id])).rows[0].locked, busy);
      const { activeId, eras } = await catalog(c, id, true);
      check(old === activeId, 'memory_era_changed');
      if (action !== 'create') check(eraId !== old && eras.some((x) => x.id === eraId), 'memory_era_not_found');
      if (action === 'restore') return restore(c, id, eraId, memoryId, input.expectedRevision);
      await idle(c, id);
      if (eras.length === 1) {
        await c.query(`INSERT INTO memory_eras VALUES($1,$2,$3,coalesce($4::timestamptz,now()),true)`, [
          id,
          initial,
          eras[0].name,
          eras[0].createdAt,
        ]);
        await c.query('INSERT INTO memory_era_windows VALUES($1,$2,0,NULL)', [id, initial]);
      }
      const next = action === 'create' ? randomUUID() : eraId;
      if (action === 'create') {
        check(typeof name === 'string' && name.trim());
        await c.query('INSERT INTO memory_eras(agent_id,id,name,active) VALUES($1,$2,$3,false)', [
          id,
          next,
          name.trim(),
        ]);
      }
      // Reserve a boundary even for consecutive switches without intervening traffic.
      const cut = (
        await c.query("SELECT nextval(pg_get_serial_sequence('conversation_entries','sequence'))::text AS n")
      ).rows[0].n;
      await c.query(
        'UPDATE memory_era_windows SET upper_bound=$3 WHERE agent_id=$1 AND era_id=$2 AND upper_bound IS NULL',
        [id, old, cut],
      );
      await c.query('INSERT INTO memory_era_windows VALUES($1,$2,$3,NULL)', [id, next, cut]);
      await exchange(c, id, old, next);
      await c.query('UPDATE memory_eras SET active=false WHERE agent_id=$1 AND id=$2', [id, old]);
      await c.query('UPDATE memory_eras SET active=true WHERE agent_id=$1 AND id=$2', [id, next]);
      return { activeId: next };
    });
  }
  // Do not pin a pooled client while waiting on provider calls or nested work.
  async during(id, operation, existing = null) {
    if (!id) return operation();
    const client =
      existing ||
      new pg.Client({
        ...this.pool.options,
        password: this.pool.options.password,
        connectionTimeoutMillis: this.pool.options.connectionTimeoutMillis || 10000,
      });
    if (!existing) client.on('error', () => {});
    try {
      if (!existing) await client.connect();
      await client.query(`SELECT pg_advisory_lock_shared(${eraKey})`, [id]);
      return await operation();
    } finally {
      if (existing) await client.query(`SELECT pg_advisory_unlock_shared(${eraKey})`, [id]);
      else await client.end();
    }
  }
}
