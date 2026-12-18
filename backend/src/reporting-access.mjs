import { credentials, enforceSocketPassword, quoteIdentifier, quoteLiteral } from './managed-postgres-access.mjs';
import { REPORTING_VIEWS } from './postgres-reporting-views.mjs';

const marker = 'burrow managed reporting reader v1';
const groupMarker = 'burrow managed reporting group v1';
const group = 'burrow_reporting';

function roleName(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,48}$/.test(name || ''))
    throw new Error('name must be 1–49 lowercase ASCII letters, digits or underscores, starting with a letter');
  return `burrow_report_${name}`;
}

async function ensureGroup(client) {
  const result = await client.query(
    "SELECT oid, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, shobj_description(oid, 'pg_authid') AS marker FROM pg_roles WHERE rolname=$1",
    [group],
  );
  if (!result.rows.length) {
    await client.query(
      `CREATE ROLE ${quoteIdentifier(group)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await client.query(`COMMENT ON ROLE ${quoteIdentifier(group)} IS ${quoteLiteral(groupMarker)}`);
  } else {
    const g = result.rows[0];
    if (
      g.marker !== groupMarker ||
      g.rolcanlogin ||
      g.rolsuper ||
      g.rolcreatedb ||
      g.rolcreaterole ||
      g.rolreplication ||
      g.rolbypassrls
    )
      throw new Error('reporting group is unsafe or unmanaged');
  }
  const unsafe = await client.query(
    `SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.member WHERE g.rolname=$1
    UNION ALL SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.roleid JOIN pg_roles r ON r.oid=m.member
    WHERE g.rolname=$1 AND (r.rolname NOT LIKE 'burrow\\_report\\_%' ESCAPE '\\' OR shobj_description(r.oid, 'pg_authid') IS DISTINCT FROM $2 OR m.admin_option)
    LIMIT 1`,
    [group, marker],
  );
  if (unsafe.rows.length) throw new Error('reporting group has unsafe memberships');
}

async function checkSafety(client, role) {
  const result = await client.query(
    `SELECT
    EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member JOIN pg_roles parent ON parent.oid=m.roleid
      WHERE r.rolname=$1 AND parent.rolname <> $2) OR
    EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND has_schema_privilege($1,n.oid,'CREATE')) OR
    EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND CASE WHEN c.relkind='S' THEN has_sequence_privilege($1,c.oid,'USAGE,SELECT,UPDATE') ELSE false END) OR
    EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','f','S') AND (
        (NOT (n.nspname='reporting' AND c.relname=ANY($3::text[]) AND c.relkind='v') AND
          (has_table_privilege($1,c.oid,'SELECT') OR has_any_column_privilege($1,c.oid,'SELECT'))) OR
        has_table_privilege($1,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
        has_any_column_privilege($1,c.oid,'INSERT,UPDATE,REFERENCES'))) OR
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND p.prosecdef AND has_function_privilege($1,p.oid,'EXECUTE')) AS unsafe`,
    [role, group, REPORTING_VIEWS],
  );
  if (result.rows[0]?.unsafe)
    throw new Error('existing grants or memberships permit access outside approved reporting views');
}

/** Requires the managed cluster owner, connected to the application database. */
export async function administerReportingAccess(client, { action, name } = {}) {
  if (!['create', 'rotate', 'list', 'revoke'].includes(action))
    throw new Error('action must be create, rotate, revoke or list');
  const role = action === 'list' ? null : roleName(name);
  const id = role && quoteIdentifier(role);
  await client.query('BEGIN');
  let committed = false;
  try {
    await client.query('SET LOCAL standard_conforming_strings = on');
    await client.query('SELECT pg_advisory_xact_lock(712903418)');
    if (action === 'list') {
      const result = await client.query(
        "SELECT rolname AS username, rolcanlogin AS login FROM pg_roles WHERE rolname LIKE 'burrow\\_report\\_%' ESCAPE '\\' AND shobj_description(oid, 'pg_authid')=$1 ORDER BY rolname",
        [marker],
      );
      await client.query('COMMIT');
      return { roles: result.rows };
    }
    const existing = (
      await client.query(
        "SELECT oid, shobj_description(oid, 'pg_authid') AS marker FROM pg_roles WHERE rolname=$1",
        [role],
      )
    ).rows[0];
    if (action === 'create' ? existing : !existing || existing.marker !== marker)
      throw new Error('role already exists or is not a managed reporting role');
    let password;
    if (action === 'revoke') {
      const owned = await client.query(
        "SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=$1 AND deptype='o' LIMIT 1",
        [existing.oid],
      );
      if (owned.rows.length) throw new Error('reporting role owns objects; refusing destructive revoke');
      await client.query(`ALTER ROLE ${id} NOLOGIN`);
      await client.query(`DROP OWNED BY ${id} RESTRICT`);
      await client.query(`DROP ROLE ${id}`);
    } else {
      await ensureGroup(client);
      await enforceSocketPassword(client, role);
      const secret = credentials();
      password = secret.password;
      await client.query(
        `${action === 'create' ? 'CREATE' : 'ALTER'} ROLE ${id} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD ${quoteLiteral(secret.verifier)}`,
      );
      if (action === 'create') {
        await client.query(`COMMENT ON ROLE ${id} IS ${quoteLiteral(marker)}`);
        await client.query(`GRANT ${quoteIdentifier(group)} TO ${id} WITH INHERIT FALSE, SET FALSE`);
        await client.query(`GRANT USAGE ON SCHEMA reporting TO ${id}`);
        for (const view of REPORTING_VIEWS)
          await client.query(`GRANT SELECT ON TABLE reporting.${quoteIdentifier(view)} TO ${id}`);
        await client.query(`ALTER ROLE ${id} SET default_transaction_read_only = on`);
      }
      await checkSafety(client, role);
    }
    await client.query('COMMIT');
    committed = true;
    if (action === 'rotate' || action === 'revoke') {
      const terminated = await client.query(
        'SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity WHERE usesysid=$1 AND pid <> pg_backend_pid()',
        [existing.oid],
      );
      if (terminated.rows.some((row) => !row.terminated)) throw new Error('session termination refused');
    }
    return { username: role, ...(password ? { password } : {}) };
  } catch (error) {
    if (!committed) await client.query('ROLLBACK').catch(() => {});
    if (committed)
      throw new Error(
        'Reporting access change committed, but session termination failed; terminate remaining sessions and rotate again if needed',
      );
    if (!error.code && !error.query) throw error;
    throw new Error(
      `Reporting access ${action} failed (PostgreSQL ${/^[A-Z0-9]{5}$/.test(error.code || '') ? error.code : 'operation error'}); transaction rolled back`,
    );
  }
}
