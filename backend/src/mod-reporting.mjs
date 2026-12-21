import { REPORTING_VIEWS } from './postgres-reporting-views.mjs';
import { withPostgresTransaction } from './postgres-foundation.mjs';
import { MOD_CAPABILITY_RESULT_MAX_BYTES, modCapabilityResultBytes } from './mod-capability-envelope.mjs';

const invalid = () => { throw new Error('mod_reporting_invalid'); };
function shape(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some(key => !keys.includes(key))) invalid();
}
export function declaredReports(views = []) {
  if (!Array.isArray(views) || !Array.from(views).every(view => REPORTING_VIEWS.includes(view))) invalid();
  return new Set(views);
}

const quote = name => `"${name.replaceAll('"','""')}"`;
const operators = new Map([['eq','='],['lt','<'],['lte','<='],['gt','>'],['gte','>=']]);

// Discover the actual view fields; only names from Core's catalog and PostgreSQL
// can become identifiers. No base tables, system columns or caller SQL.
async function source(client, schema, spec, alias, allowed, projection, ordering) {
  if (!allowed.has(spec.view)) invalid();
  const relation = schema === 'public' ? `reporting.${quote(spec.view)}`
    : `${quote(schema)}.${quote('reporting_' + spec.view)}`;
  const { fields } = await client.query(`SELECT * FROM ${relation} LIMIT 0`);
  const names = fields.map(field => field.name);
  const column = key => {
    if (!names.includes(key)) invalid();
    return `${alias}.${quote(key)}`;
  };
  const { columns = names, orderBy = [] } = spec;
  if (!Array.isArray(columns) || !columns.length || new Set(columns).size !== columns.length || !Array.isArray(orderBy)) invalid();
  const pairs = Array.from(columns, key => {
    const label = `f${projection.length}`;
    projection.push(`${column(key)} AS ${label}`);
    return [key, label];
  });
  for (const key of orderBy) ordering.push(column(key));
  return { table: `${relation} ${alias}`, column, record: row => Object.fromEntries(pairs.map(([key,label]) => [key,row[label]])) };
}

async function open(client, spec, allowed) {
  shape(spec, ['view','columns','where','orderBy','leftJoin']);
  const { rows: [{ schema }] } = await client.query('SELECT current_schema() AS schema');
  const projection = [], ordering = [], values = [];
  const base = await source(client, schema, spec, 'a', allowed, projection, ordering);
  let from = base.table, related;
  const { leftJoin, where = [] } = spec;
  if (leftJoin !== undefined) {
    shape(leftJoin, ['view','columns','local','foreign','orderBy']);
    related = await source(client, schema, leftJoin, 'b', allowed, projection, ordering);
    const foreign = related.column(leftJoin.foreign);
    projection.push(`${foreign} IS NOT NULL AS matched`);
    from += ` LEFT JOIN ${related.table} ON ${base.column(leftJoin.local)} = ${foreign}`;
  }
  if (!Array.isArray(where)) invalid();
  const predicates = Array.from(where, filter => {
    shape(filter, ['column','op','value']);
    const { column, op, value } = filter;
    if (!operators.has(op) || !(typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value))) invalid();
    return `${base.column(column)} ${operators.get(op)} $${values.push(value)}`;
  });
  const condition = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
  const order = ordering.length ? ` ORDER BY ${ordering.join(', ')}` : '';
  await client.query(`DECLARE report_rows NO SCROLL CURSOR FOR SELECT ${projection.join(', ')} FROM ${from}${condition}${order}`, values);
  return row => ({ row: base.record(row), ...(related ? { joined: row.matched ? related.record(row) : null } : {}) });
}

// Stream one statement snapshot with backpressure and no total-row cutoff.
// A failed read rejects the operation, never a successful partial report.
export function createModReporting(pool) {
  // A consumer holds a checkout until it acknowledges its last page. Leave
  // room for ordinary application traffic, even if multiple Mods stall.
  const capacity = Math.max(1, (pool.options?.max ?? 2) - 1);
  let active = 0;
  return async function read(spec, allowed, { signal, onPage }) {
    if (active >= capacity) throw new Error('mod_reporting_busy');
    active++;
    // Unlike an ordinary query the client can disconnect while awaiting IPC.
    // Listen through rollback/release as a checked-out client has no pool listener.
    const lost = new AbortController();
    const disconnect = () => lost.abort();
    let checkout;
    const guardedPool = { async connect() {
      const client = await pool.connect();
      if (signal?.aborted) return client;
      checkout = client;
      client.on('error', disconnect);
      return client;
    } };
    try {
      return await withPostgresTransaction(guardedPool, async client => {
        await client.query('SET TRANSACTION READ ONLY');
        await client.query("SET LOCAL statement_timeout = '3s'");
        const decode = await open(client, spec, allowed);
        let count = 0;
        for (;;) {
          const { rows } = await client.query('FETCH FORWARD 256 FROM report_rows');
          if (!rows.length) return { count };
          let page = [], size = 2;
          for (const row of rows) {
            const item = decode(row);
            const bytes = modCapabilityResultBytes(item);
            if (bytes + 2 > MOD_CAPABILITY_RESULT_MAX_BYTES) throw new Error('mod_capability_output_limit');
            if (size + bytes + 1 > MOD_CAPABILITY_RESULT_MAX_BYTES && page.length) {
              await onPage(page);
              page = []; size = 2;
            }
            size += bytes + (page.length ? 1 : 0);
            page.push(item);
          }
          await onPage(page);
          count += rows.length;
        }
      }, { signal: signal ? AbortSignal.any([signal,lost.signal]) : lost.signal });
    } catch (error) {
      if (['mod_reporting_invalid','mod_capability_output_limit'].includes(error.message)) throw error;
      throw new Error('mod_reporting_unavailable');
    } finally {
      checkout?.off('error', disconnect);
      active--;
    }
  };
}
