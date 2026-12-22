import { withPostgresTransaction } from './postgres-foundation.mjs';

function wakeRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    deliveryId: row.delivery_id,
    agentId: row.agent_id,
    channelId: row.channel_id,
    channelCreatedAt: row.channel_created_at instanceof Date ? row.channel_created_at.toISOString() : String(row.channel_created_at),
    entryId: row.entry_id,
    runId: row.run_id,
    status: row.status,
  };
}

export class PostgresGroupChatWakeStore {
  constructor({ pool } = {}) { this.pool = pool; }

  async enqueue(targets, { pool = this.pool } = {}) {
    return withPostgresTransaction(pool, async client => {
      const wakes = new Array(targets.length);
      // Order overlapping inserts consistently while returning the requested order.
      const ordered = [...targets.entries()].sort(([, a], [, b]) =>
        a.deliveryId.localeCompare(b.deliveryId) || a.agentId.localeCompare(b.agentId));
      for (const [index, target] of ordered) {
        const { deliveryId, agentId, channelId, channelCreatedAt, entryId, runId } = target;
        const { rows } = await client.query(`
          INSERT INTO group_chat_wakes(delivery_id,agent_id,channel_id,channel_created_at,entry_id,run_id)
          VALUES($1,$2,$3,$4,$5,$6)
          ON CONFLICT (delivery_id,agent_id) DO UPDATE SET delivery_id=EXCLUDED.delivery_id
          WHERE group_chat_wakes.channel_id=EXCLUDED.channel_id
            AND group_chat_wakes.channel_created_at=EXCLUDED.channel_created_at
            AND group_chat_wakes.entry_id=EXCLUDED.entry_id
            AND group_chat_wakes.run_id=EXCLUDED.run_id
          RETURNING *`, [deliveryId, agentId, channelId, channelCreatedAt, entryId, runId]);
        if (!rows.length) throw new Error('group_chat_wake_identity_conflict');
        wakes[index] = wakeRow(rows[0]);
      }
      if (wakes.length) await client.query("SELECT pg_notify('burrow_group_chat_wakes','')");
      return wakes;
    });
  }

  async subscribe(onWake, onError = () => {}) {
    const client = await this.pool.connect();
    const notify = message => { if (message.channel === 'burrow_group_chat_wakes') onWake(); };
    const fail = error => onError(error);
    client.on('notification', notify);
    client.on('error', fail);
    try { await client.query('LISTEN burrow_group_chat_wakes'); }
    catch (error) { client.removeListener('notification', notify); client.removeListener('error', fail); client.release(true); throw error; }
    return async () => {
      client.removeListener('notification', notify);
      try { await client.query('UNLISTEN burrow_group_chat_wakes'); }
      finally { client.removeListener('error', fail); client.release(); }
    };
  }

  async get(id) {
    const { rows } = await this.pool.query('SELECT * FROM group_chat_wakes WHERE id=$1', [id]);
    return wakeRow(rows[0]);
  }

  async listPending() {
    const { rows } = await this.pool.query("SELECT * FROM group_chat_wakes WHERE status='pending' ORDER BY enqueued_at,id");
    return rows.map(wakeRow);
  }

  async claim(id) {
    const { rows } = await this.pool.query(`
      UPDATE group_chat_wakes SET status='running' WHERE id=$1 AND status='pending' RETURNING *`, [id]);
    return wakeRow(rows[0]);
  }

  async complete(id, outcome, { from = 'running' } = {}) {
    if (!['running', 'pending'].includes(from) || !['completed', 'failed', 'cancelled'].includes(outcome)
      || (from === 'pending' && outcome === 'completed')) throw new Error('group_chat_wake_outcome_invalid');
    const { rows } = await this.pool.query(`
      UPDATE group_chat_wakes SET status=$2 WHERE id=$1 AND status=$3 RETURNING *`, [id, outcome, from]);
    return wakeRow(rows[0]);
  }

  // Commit the handled recipient's pending wakes with the covering room answer.
  async completeSteered({ agentId, channelId, channelCreatedAt, ids }, transaction) {
    const { rows } = await transaction.query(`UPDATE group_chat_wakes SET status='completed'
      WHERE id=ANY($1::uuid[]) AND agent_id=$2 AND channel_id=$3 AND channel_created_at=$4
        AND status='pending' RETURNING id`, [ids, agentId, channelId, channelCreatedAt]);
    return new Set(rows.map(row => row.id));
  }

  async markInterrupted() {
    const { rowCount } = await this.pool.query("UPDATE group_chat_wakes SET status='interrupted' WHERE status='running'");
    return rowCount;
  }
}
