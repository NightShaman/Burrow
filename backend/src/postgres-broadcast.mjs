import { createHash } from 'node:crypto';

// Operational tombstones survive session reset and queue pruning. Store no
// message body, login name or session token. One binding per logical send.
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function bindBroadcast(pool, { sender, sendId, mode, message, requested, label }) {
  const key = [digest(sender), sendId];
  const payload = digest([mode, message]);
  const audience = [...requested].map(digest);
  const inserted = await pool.query(`INSERT INTO operator_broadcast_sends(sender_key, send_id, payload, audience, label)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [...key, payload, audience, label]);
  if (!inserted.rowCount) {
    // Separate statement sees a concurrent winner after waiting on its insert.
    const existing = await pool.query(`SELECT label FROM operator_broadcast_sends
      WHERE sender_key=$1 AND send_id=$2 AND payload=$3 AND audience @> $4::text[]`, [...key, payload, audience]);
    if (!existing.rowCount) return null;
    label = existing.rows[0].label;
  }
  // Called only inside the destination write transaction. A failed append or
  // admission rolls back its claim; concurrent duplicates wait for commit.
  const claimFor = recipient => async client => {
    const result = await client.query(`INSERT INTO operator_broadcast_receipts(sender_key, send_id, recipient_key)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [...key, digest(recipient)]);
    return result.rowCount === 1;
  };
  return { claimFor, label };
}
