import { currentChangeActor } from './change-actor.mjs';
import { isPostgresTransactionContext, withPostgresTransaction } from './postgres-foundation.mjs';

// Opt in at audited write sites, including formerly single-statement writes.
// Do not patch pool.query or prepend a SELECT to unrelated transactions:
// some must set their isolation level before running any queries.
export function withPostgresChangeTransaction(pool, work, options) {
  const actor = currentChangeActor();
  const borrowed = isPostgresTransactionContext(pool);
  if (!borrowed && actor.type === 'system' && !actor.id) return withPostgresTransaction(pool, work, options);
  return withPostgresTransaction(pool, async client => {
    // SET LOCAL survives RELEASE SAVEPOINT. Restore the prior value on
    // success; on failure ROLLBACK TO SAVEPOINT already does that for us.
    const prior = borrowed && (await client.query("SELECT current_setting('burrow.change_actor', true) AS actor")).rows[0].actor;
    const set = value => client.query("SELECT set_config('burrow.change_actor', $1, true)", [value]);
    await set(JSON.stringify(actor));
    const result = await work(client);
    if (borrowed) await set(prior ?? '');
    return result;
  }, options);
}
