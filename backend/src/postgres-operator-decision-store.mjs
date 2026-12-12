import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withPostgresTransaction } from './postgres-foundation.mjs';
import { MOD_CAPABILITY_RESULT_MAX_BYTES } from './mod-capability-envelope.mjs';

function fail(code, statusCode = 400) {
  throw Object.assign(new Error(`operator_decision_${code}`), { statusCode });
}
function text(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !value.isWellFormed()) fail('text_invalid');
  return value;
}
function idOf(id) {
  if (typeof id !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) fail('id_invalid');
  return id;
}
function cursorOf(cursor) {
  if (cursor == null) return null;
  if (typeof cursor !== 'string' || !/^\d{1,19}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)
    fail('cursor_invalid');
  return cursor;
}
function scope(owner) {
  if (owner.modId) return JSON.stringify(['mod', text(owner.modId)]);
  return JSON.stringify([
    'agent',
    text(owner.agentId),
    text(owner.sessionId),
    text(owner.conversationId),
    text(owner.resetIdentity),
  ]);
}
function project(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.answer ? 'answered' : 'pending',
    ...row.origin,
    ...row.request,
    createdAt: new Date(row.created_at).toISOString(),
    answer: row.answer,
  };
}
function completion(row) {
  return { decisionId: row.id, question: row.request.question, options: row.request.options, answer: row.answer };
}
// Registration and answering take the same decision row lock. Either order
// produces one durable match; neither a request nor a Mod answer admits work.
export async function matchDecision(c, row) {
  if (!row.answer) return false;
  const result = await c.query(
    `UPDATE workflow_follow_through_waits SET status='matched',matched_at=clock_timestamp(),completion=$2
    WHERE decision_id=$1 AND status='waiting'`,
    [row.id, completion(row)],
  );
  return result.rowCount > 0;
}
export async function lockOwnedDecision(c, id, owner) {
  const { rows } = await c.query('SELECT * FROM operator_decisions WHERE id=$1 AND owner_key=$2 FOR UPDATE', [
    idOf(id),
    scope(owner),
  ]);
  if (!rows.length) fail('not_found', 404);
  return rows[0];
}
// A cursor is visible in commit order, not merely sequence allocation order.
// Serialize only these short local writes; never hold a lock across dispatch.
async function nextSequence(c) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext('burrow.operator_decisions'))");
  return (await c.query("SELECT nextval('operator_decision_seq') AS seq")).rows[0].seq;
}
export class PostgresOperatorDecisionStore {
  #listeners = new Set();
  constructor({ pool, workflowFollowThrough }) {
    this.pool = pool;
    this.waits = workflowFollowThrough;
  }
  subscribe(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }
  #publish(row, type) {
    const event = Object.freeze({
      modId: row.origin.modId,
      id: row.id,
      type,
      cursor: String(row.answered_seq || row.requested_seq),
    });
    for (const fn of this.#listeners) {
      try {
        fn(event);
      } catch {
        /* advisory; replay via events */
      }
    }
  }
  async request(input, owner) {
    const ownerKey = scope(owner);
    const key = text(input.idempotencyKey);
    if (key.length > 256 || key !== key.trim()) fail('key_invalid');
    const optional = (value) => (value == null ? null : text(value));
    if (input.options !== undefined && (!Array.isArray(input.options) || !input.options.length))
      fail('options_invalid');
    const options = (input.options ?? []).map(text);
    if (new Set(options.map((v) => v.trim())).size !== options.length) fail('options_invalid');
    const request = {
      question: text(input.question),
      options,
      context: optional(input.context),
      recommendation: optional(input.recommendation),
      workRef: optional(input.workRef),
    };
    const origin = {
      modId: owner.modId ?? null,
      agentId: owner.agentId ?? null,
      sessionId: owner.sessionId ?? null,
      runId: owner.runId ?? null,
      projectId: owner.projectId ?? null,
      projectName: owner.projectName ?? null,
      taskId: owner.taskId ?? null,
    };
    // Leave room for either an option echoed back verbatim or a free-form answer.
    if (Buffer.byteLength(JSON.stringify({ origin, request })) > MOD_CAPABILITY_RESULT_MAX_BYTES / 2 - 1024)
      fail('request_too_large');
    const { row, created } = await withPostgresTransaction(this.pool, async (c) => {
      const seq = await nextSequence(c);
      const inserted = await c.query(
        `INSERT INTO operator_decisions(id,owner_key,request_key,origin,request,requested_seq)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(owner_key,request_key) DO NOTHING RETURNING *`,
        [randomUUID(), ownerKey, key, origin, request, seq],
      );
      if (inserted.rowCount) return { row: inserted.rows[0], created: true };
      const row = (
        await c.query('SELECT * FROM operator_decisions WHERE owner_key=$1 AND request_key=$2', [ownerKey, key])
      ).rows[0];
      if (!isDeepStrictEqual(row.request, request)) fail('key_conflict', 409);
      return { row };
    });
    if (created) this.#publish(row, 'requested');
    return project(row);
  }
  async read({ id }, owner) {
    return project(
      (await this.pool.query('SELECT * FROM operator_decisions WHERE id=$1 AND owner_key=$2', [idOf(id), scope(owner)]))
        .rows[0],
    );
  }
  async answer(input, owner) {
    if (owner?.operator !== true) fail('forbidden', 403);
    const { row, matched } = await withPostgresTransaction(this.pool, async (c) => {
      const current = (await c.query('SELECT * FROM operator_decisions WHERE id=$1 FOR UPDATE', [idOf(input.id)]))
        .rows[0];
      if (!current) fail('not_found', 404);
      if (current.answer) fail('already_answered', 409);
      const choice = Object.hasOwn(input, 'optionIndex');
      if (choice === Object.hasOwn(input, 'text')) fail('answer_invalid');
      if (
        choice &&
        (!Number.isSafeInteger(input.optionIndex) ||
          input.optionIndex < 0 ||
          input.optionIndex >= current.request.options.length)
      )
        fail('option_index_invalid');
      const answer = {
        text: choice ? current.request.options[input.optionIndex] : text(input.text),
        optionIndex: choice ? input.optionIndex : null,
        answeredBy: text(owner.answeredBy),
      };
      if (Buffer.byteLength(JSON.stringify(answer)) > MOD_CAPABILITY_RESULT_MAX_BYTES / 2) fail('answer_too_large');
      const seq = await nextSequence(c);
      const row = (
        await c.query(
          `UPDATE operator_decisions SET answer=$2::jsonb || jsonb_build_object('answeredAt',clock_timestamp()),answered_seq=$3 WHERE id=$1 RETURNING *`,
          [current.id, answer, seq],
        )
      ).rows[0];
      return { row, matched: await matchDecision(c, row) };
    });
    if (matched) this.waits.publish();
    this.#publish(row, 'answered');
    return project(row);
  }
  async list({ status = 'pending', cursor, limit = 25 }, owner) {
    const key = owner.operator === true ? null : scope(owner);
    if (!['pending', 'answered'].includes(status) || !Number.isInteger(limit) || limit < 1 || limit > 100)
      fail('query_invalid');
    const col = status === 'pending' ? 'requested_seq' : 'answered_seq';
    const { rows } = await this.pool.query(
      `SELECT totals.n,page.* FROM
      (SELECT count(*)::int n FROM operator_decisions WHERE ($1::text IS NULL OR owner_key=$1) AND answer IS NULL) totals
      LEFT JOIN (SELECT * FROM operator_decisions WHERE ($1::text IS NULL OR owner_key=$1) AND answer IS ${status === 'pending' ? '' : 'NOT'} NULL
        AND ($2::bigint IS NULL OR ${col}<$2) ORDER BY ${col} DESC LIMIT $3) page ON true ORDER BY page.${col} DESC`,
      [key, cursorOf(cursor), limit + 1],
    );
    const decisions = [];
    let bytes = 256;
    for (const row of rows) {
      if (!row.id || decisions.length === limit) break;
      const item = project(row);
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (owner.modId && bytes > MOD_CAPABILITY_RESULT_MAX_BYTES) break;
      decisions.push(item);
    }
    return {
      pendingCount: rows[0].n,
      decisions,
      nextCursor: decisions.length && decisions.length < rows.length ? String(rows[decisions.length - 1][col]) : null,
    };
  }
  async events({ cursor, limit = 50 }, owner) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('limit_invalid');
    const { rows } = await this.pool.query(
      `SELECT * FROM (
      SELECT id,requested_seq AS cursor,'requested' AS type FROM operator_decisions WHERE owner_key=$1 AND requested_seq>$2
      UNION ALL SELECT id,answered_seq,'answered' FROM operator_decisions WHERE owner_key=$1 AND answered_seq>$2
    ) events ORDER BY cursor LIMIT $3`,
      [scope(owner), cursorOf(cursor) ?? '0', limit + 1],
    );
    const events = rows.slice(0, limit).map((row) => ({ ...row, cursor: String(row.cursor) }));
    return { events, hasMore: rows.length > limit, nextCursor: events.at(-1)?.cursor ?? cursor ?? null };
  }
}
