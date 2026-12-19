import { withPostgresChangeTransaction } from './postgres-change-actor.mjs';
import { POSTGRES_MOD_AUTHORITY_SCHEMA_SQL } from './mod-authority.mjs';
import { normalizePostgresPool, postgresTransactionContext, withPostgresTransaction } from './postgres-foundation.mjs';

export const POSTGRES_MOD_DISTRIBUTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mod_sources (
  id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
  mod_id TEXT, mod_name TEXT, latest_version TEXT, archive_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending', error TEXT, last_checked_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mod_source_secrets (
  source_id TEXT PRIMARY KEY REFERENCES mod_sources(id) ON DELETE CASCADE,
  ciphertext BYTEA NOT NULL, nonce BYTEA NOT NULL, auth_tag BYTEA NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mod_installations (
  mod_id TEXT PRIMARY KEY, source_id TEXT REFERENCES mod_sources(id) ON DELETE SET NULL,
  version TEXT, archive_sha256 TEXT, installed_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
`;

// Kept separate from the immutable v7 SQL above: existing installations verify
// its migration checksum. The application ledger appends this additive schema;
// standalone management startup also ensures it idempotently in the same Core
// application database. No provider-owned store is involved.
export const POSTGRES_MOD_MANAGEMENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mod_management_operations (
  sequence BIGSERIAL UNIQUE NOT NULL,
  id UUID PRIMARY KEY,
  owner_mod_id VARCHAR(128) NOT NULL,
  agent_id VARCHAR(256) NOT NULL, session_id VARCHAR(256),
  conversation_id VARCHAR(256), run_id VARCHAR(256),
  action TEXT NOT NULL CHECK (action IN ('install','update','enable','disable','uninstall','refresh')),
  mod_id VARCHAR(128), version VARCHAR(128),
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','interrupted')),
  created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ,
  result JSONB CHECK (result IS NULL OR octet_length(result::text) <= 8192),
  error_code VARCHAR(80),
  CHECK ((action = 'refresh' AND mod_id IS NULL AND version IS NULL) OR (action <> 'refresh' AND mod_id IS NOT NULL)),
  CHECK (version IS NULL OR action IN ('install','update'))
);
CREATE INDEX IF NOT EXISTS mod_management_operations_queue ON mod_management_operations(sequence) WHERE status='queued';
CREATE INDEX IF NOT EXISTS mod_management_operations_owner ON mod_management_operations(owner_mod_id,id);
`;

export const POSTGRES_MOD_AUTO_UPDATE_SCHEMA_SQL = `
ALTER TABLE mod_installations ADD COLUMN auto_update_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE mod_installations ADD COLUMN auto_update_reason TEXT;
`;

const changes = (result) => ({ changes: result.rowCount ?? 0 });
const rows = (result) => result.rows;
const first = (result) => result.rows[0];

export function createPostgresModDistributionRepository({ pool } = {}) {
  if (!pool?.query || !pool?.connect) throw new Error('mod_distribution_postgres_pool_required');
  pool = normalizePostgresPool(pool);

  function make(queryer) {
    const query = (sql, params = []) => queryer.query(sql, params);
    return {
      async close() {},
      async ensureAuthoritySchema() { await query(POSTGRES_MOD_AUTHORITY_SCHEMA_SQL); },
      async readModAuthority(id) { return first(await query('SELECT grants,mod_management_agent_ids,core_api_agent_ids,diagnostic_agent_ids FROM core_mod_authority WHERE mod_id=$1', [id])); },
      async replaceModAuthority(id, value) { await query(`INSERT INTO core_mod_authority(mod_id,grants,diagnostic_agent_ids,mod_management_agent_ids,core_api_agent_ids)
        VALUES($1,$2::jsonb,$3::jsonb,$4::jsonb,$5::jsonb) ON CONFLICT(mod_id) DO UPDATE SET grants=EXCLUDED.grants,
        diagnostic_agent_ids=EXCLUDED.diagnostic_agent_ids,mod_management_agent_ids=EXCLUDED.mod_management_agent_ids,core_api_agent_ids=EXCLUDED.core_api_agent_ids,updated_at=now()`,
        [id,JSON.stringify(value.grants),JSON.stringify(value.diagnosticAgentIds),JSON.stringify(value.modManagementAgentIds),JSON.stringify(value.coreApiAgentIds)]); },
      async executionProviderInstallation(id) {
        return first(await query(`SELECT i.version,i.archive_sha256,s.url AS source_url
          FROM mod_installations i JOIN mod_sources s ON s.id=i.source_id WHERE i.mod_id=$1`, [id]));
      },
      async beginExecutionProviderApprovalMigration() {
        const result = await query(`INSERT INTO settings_meta(key,value_json,updated_at)
          VALUES ('execution-provider-approval-migration-v1','true'::jsonb,now())
          ON CONFLICT(key) DO NOTHING RETURNING key`);
        return result.rows.length === 1;
      },
      async grantExecutionProvider(id, { restoreRevoked = false } = {}) {
        if (queryer === pool) return withPostgresTransaction(pool, client => make(client).grantExecutionProvider(id, { restoreRevoked }));
        const previous = first(await query('SELECT grants,mod_management_agent_ids,core_api_agent_ids,diagnostic_agent_ids FROM core_mod_authority WHERE mod_id=$1 FOR UPDATE', [id]));
        if (previous && (!restoreRevoked || previous.grants.includes('execution-provider-v1'))) return null;
        if (previous) {
          const changed = first(await query(`UPDATE core_mod_authority SET grants=$2::jsonb,updated_at=now()
            WHERE mod_id=$1 RETURNING xmin::text AS revision`, [id,JSON.stringify([...previous.grants,'execution-provider-v1'])]));
          return { id, previous, revision: changed.revision };
        }
        const row = first(await query(`INSERT INTO core_mod_authority(mod_id,grants)
          VALUES($1,$2::jsonb) ON CONFLICT(mod_id) DO NOTHING RETURNING xmin::text AS revision`,
          [id,JSON.stringify(['execution-provider-v1'])]));
        return row ? { id, previous: null, revision: row.revision } : null;
      },
      async restoreExecutionProviderApproval(receipt) {
        if (!receipt) return;
        if (!receipt.previous) {
          await query('DELETE FROM core_mod_authority WHERE mod_id=$1 AND xmin::text=$2', [receipt.id,receipt.revision]);
        } else {
          const previous = receipt.previous;
          await query(`UPDATE core_mod_authority SET grants=$3::jsonb,mod_management_agent_ids=$4::jsonb,core_api_agent_ids=$5::jsonb,diagnostic_agent_ids=$6::jsonb,updated_at=now()
            WHERE mod_id=$1 AND xmin::text=$2`, [receipt.id,receipt.revision,JSON.stringify(previous.grants),JSON.stringify(previous.mod_management_agent_ids),JSON.stringify(previous.core_api_agent_ids),JSON.stringify(previous.diagnostic_agent_ids)]);
        }
      },
      async recordModDenial(id, capability, agentId) { await query('INSERT INTO core_mod_denials(owner_mod_id,capability,agent_id) VALUES($1,$2,$3)', [id,capability,agentId]); },
      async ensureManagementSchema() { await query(POSTGRES_MOD_MANAGEMENT_SCHEMA_SQL); },
      async createManagementOperation(row) {
        return changes(await query(`INSERT INTO mod_management_operations
          (id,owner_mod_id,agent_id,session_id,conversation_id,run_id,action,mod_id,version,status,created_at,updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued',$10,$10)`,
        [row.id,row.owner_mod_id,row.agent_id,row.session_id,row.conversation_id,row.run_id,row.action,row.mod_id,row.version,row.created_at]));
      },
      async managementOperation(id, ownerModId) {
        return first(await query('SELECT * FROM mod_management_operations WHERE id=$1 AND owner_mod_id=$2', [id,ownerModId]));
      },
      async interruptManagementOperations(timestamp) {
        return changes(await query(`UPDATE mod_management_operations SET status='interrupted',updated_at=$1,finished_at=$1,
          result='{"outcome":"unknown"}'::jsonb,error_code='mod_management_interrupted' WHERE status='running'`, [timestamp]));
      },
      async claimManagementOperation(timestamp) {
        return first(await query(`UPDATE mod_management_operations SET status='running',started_at=$1,updated_at=$1
          WHERE id=(SELECT id FROM mod_management_operations WHERE status='queued' ORDER BY sequence LIMIT 1 FOR UPDATE SKIP LOCKED)
          AND status='queued' RETURNING *`, [timestamp]));
      },
      async finishManagementOperation(id, { status, result, errorCode, timestamp }) {
        if (!['succeeded','failed'].includes(status)) throw new Error('mod_management_status_invalid');
        const changed = changes(await query(`UPDATE mod_management_operations SET status=$2,result=$3::jsonb,error_code=$4,updated_at=$5,finished_at=$5
          WHERE id=$1 AND status='running'`, [id,status,JSON.stringify(result),errorCode,timestamp]));
        if (changed.changes !== 1) throw new Error('mod_management_operation_conflict');
        return changed;
      },
      async sourceRows() { return rows(await query('SELECT id,url,provider,mod_id,mod_name,latest_version,archive_url,status,error,last_checked_at,EXISTS(SELECT 1 FROM mod_source_secrets secret WHERE secret.source_id=mod_sources.id) AS credential_configured FROM mod_sources ORDER BY created_at')); },
      async installationRows() { return rows(await query('SELECT mod_id,source_id,version,archive_sha256,installed_at,updated_at,auto_update_enabled,auto_update_reason FROM mod_installations')); },
      async installation(id) { return first(await query('SELECT mod_id,source_id,version,auto_update_enabled,auto_update_reason FROM mod_installations WHERE mod_id=$1', [id])); },
      async setAutoUpdate(id, enabled, expectedSourceId) { return changes(await query(`UPDATE mod_installations i SET auto_update_enabled=$2,auto_update_reason=NULL WHERE i.mod_id=$1 AND
        (NOT $2 OR (i.source_id=$3 AND EXISTS (SELECT 1 FROM mod_sources s WHERE s.id=i.source_id AND s.mod_id=i.mod_id AND s.status='ready')))`, [id,enabled,expectedSourceId])); },
      async setAutoUpdateReason(id, sourceId, reason) { return changes(await query('UPDATE mod_installations SET auto_update_reason=$3 WHERE mod_id=$1 AND source_id IS NOT DISTINCT FROM $2 AND auto_update_enabled=TRUE', [id,sourceId,reason])); },
      async sourceById(id) { return first(await query('SELECT * FROM mod_sources WHERE id=$1', [id])); },
      async lifecycleRows() { return rows(await query('SELECT mod_id,enabled,created_at,updated_at FROM mod_lifecycle')); },
      async refreshSettings() { return first(await query("SELECT value_json::text AS value_json FROM settings_meta WHERE key='mod_source_refresh'")); },
      async saveRefreshSettings(value, timestamp) { return changes(await query("INSERT INTO settings_meta (key,value_json,updated_at) VALUES ('mod_source_refresh',$1,$2) ON CONFLICT(key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=EXCLUDED.updated_at", [JSON.stringify(value), timestamp])); },
      async sourceCredential(id) { return first(await query('SELECT ciphertext,nonce,auth_tag FROM mod_source_secrets WHERE source_id=$1', [id])); },
      async updateSourceReady(row, timestamp) { if (queryer === pool) return withPostgresTransaction(pool, client => make(client).updateSourceReady(row, timestamp)); const result = changes(await query("UPDATE mod_sources SET mod_id=$1,mod_name=$2,latest_version=$3,archive_url=$4,status='ready',error=NULL,last_checked_at=$5,updated_at=$5 WHERE id=$6", [row.modId,row.modName,row.latestVersion,row.archiveUrl,timestamp,row.id])); await query("UPDATE mod_installations SET auto_update_enabled=FALSE,auto_update_reason='mod_auto_update_source_rebound' WHERE source_id=$1 AND mod_id<>$2 AND auto_update_enabled=TRUE", [row.id,row.modId]); return result; },
      async updateSourceFailed(id, message, timestamp) { return changes(await query("UPDATE mod_sources SET status='failed',error=$1,last_checked_at=$2,updated_at=$2 WHERE id=$3", [message,timestamp,id])); },
      async ensureSource(id,url,timestamp) { await query("INSERT INTO mod_sources (id,url,provider,status,created_at,updated_at) VALUES ($1,$2,$3,'pending',$4,$4) ON CONFLICT(url) DO NOTHING", [id,url,'git',timestamp]); return first(await query('SELECT * FROM mod_sources WHERE url=$1',[url])); },
      async saveCredential(row, encrypted, timestamp) { return changes(await query('INSERT INTO mod_source_secrets (source_id,ciphertext,nonce,auth_tag,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT(source_id) DO UPDATE SET ciphertext=EXCLUDED.ciphertext,nonce=EXCLUDED.nonce,auth_tag=EXCLUDED.auth_tag,updated_at=EXCLUDED.updated_at', [row.id,encrypted.ciphertext,encrypted.nonce,encrypted.authTag,timestamp])); },
      async removeCredential(id) { return changes(await query('DELETE FROM mod_source_secrets WHERE source_id=$1',[id])); },
      async removeSource(id) {
        if (queryer === pool) return withPostgresTransaction(pool, client => make(client).removeSource(id));
        // Take the source lock before installation locks, as in saveInstallation.
        await query('LOCK TABLE mod_sources IN ROW EXCLUSIVE MODE');
        await query("UPDATE mod_installations SET auto_update_enabled=FALSE,auto_update_reason='mod_auto_update_source_unavailable' WHERE source_id=$1 AND auto_update_enabled=TRUE", [id]);
        return changes(await query('DELETE FROM mod_sources WHERE id=$1',[id]));
      },
      async installationExists(id) { return first(await query('SELECT 1 AS present FROM mod_installations WHERE mod_id=$1',[id])); },
      async installationOperation(id) { return first(await query("SELECT value_json FROM settings_meta WHERE key=$1", [`mod_install_operation:${id}`]))?.value_json ?? null; },
      async lifecycle(id) { return first(await query('SELECT enabled FROM mod_lifecycle WHERE mod_id=$1',[id])); },
      // Only installation-owned fields; no conversation, credential or Mod data.
      async installationSnapshot(id, sourceId) {
        return {
          modId: id,
          installation: first(await query('SELECT * FROM mod_installations WHERE mod_id=$1', [id])) ?? null,
          lifecycle: first(await query('SELECT * FROM mod_lifecycle WHERE mod_id=$1', [id])) ?? null,
          operation: await make(queryer).installationOperation(id),
          source: first(await query('SELECT id,mod_id,mod_name,latest_version,status,error,updated_at FROM mod_sources WHERE id=$1', [sourceId])) ?? null,
        };
      },
      async restoreInstallation(snapshot, operationId, approval = null) {
        // A later operator installation must never be undone by stale recovery.
        const currentOperation = await make(queryer).installationOperation(snapshot.modId);
        if (currentOperation === snapshot.operation) return; // already rolled back
        if (currentOperation !== operationId) throw new Error('mod_install_recovery_conflict');
        await make(queryer).restoreMetadata(snapshot);
        if (!snapshot.installation) await query('DELETE FROM mod_installations WHERE mod_id=$1', [snapshot.modId]);
        if (!snapshot.lifecycle) await query('DELETE FROM mod_lifecycle WHERE mod_id=$1', [snapshot.modId]);
        const source = snapshot.source;
        if (source) await query('UPDATE mod_sources SET mod_id=$2,mod_name=$3,latest_version=$4,status=$5,error=$6,updated_at=$7 WHERE id=$1',
          [source.id, source.mod_id, source.mod_name, source.latest_version, source.status, source.error, source.updated_at]);
        if (snapshot.operation === null) await query('DELETE FROM settings_meta WHERE key=$1', [`mod_install_operation:${snapshot.modId}`]);
        else await query('UPDATE settings_meta SET value_json=$2::jsonb,updated_at=now() WHERE key=$1', [`mod_install_operation:${snapshot.modId}`, JSON.stringify(snapshot.operation)]);
        if (approval) await make(queryer).restoreExecutionProviderApproval(approval);
      },
      async saveInstallation(source, prepared, version, digest, timestamp, operationId = null) {
        if (queryer === pool) return withPostgresTransaction(pool, client => make(client).saveInstallation(source, prepared, version, digest, timestamp, operationId));
        // A concurrent refresh may discover another claimant during staging.
        // Serialize this short metadata write with source configuration changes.
        await query('LOCK TABLE mod_sources IN SHARE ROW EXCLUSIVE MODE');
        const sourceRow = first(await query('SELECT id,url,mod_id FROM mod_sources WHERE id=$1', [source.id]));
        const conflict = code => Object.assign(new Error(code), { statusCode: 409 });
        if (!sourceRow || sourceRow.url !== source.url || (source.mod_id && sourceRow.mod_id !== source.mod_id) || (sourceRow.mod_id && sourceRow.mod_id !== prepared.id)) throw conflict('mod_source_binding_unavailable');
        const installed = first(await query('SELECT source_id FROM mod_installations WHERE mod_id=$1', [prepared.id]));
        if (installed && installed.source_id !== source.id) throw conflict(installed.source_id ? 'mod_source_conflict' : 'mod_source_unbound');
        if (!installed && first(await query('SELECT 1 FROM mod_sources WHERE mod_id=$1 AND id<>$2 LIMIT 1', [prepared.id, source.id]))) throw conflict('mod_source_conflict');
        await query("UPDATE mod_sources SET mod_id=$1,mod_name=$2,latest_version=$3,status='ready',error=NULL,updated_at=$4 WHERE id=$5", [prepared.id,prepared.name,version,timestamp,source.id]);
        const saved = await query(`INSERT INTO mod_installations (mod_id,source_id,version,archive_sha256,installed_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5)
          ON CONFLICT(mod_id) DO UPDATE SET version=EXCLUDED.version,archive_sha256=EXCLUDED.archive_sha256,installed_at=EXCLUDED.installed_at,updated_at=EXCLUDED.updated_at,auto_update_reason=NULL
          WHERE mod_installations.source_id=EXCLUDED.source_id`, [prepared.id,source.id,version,digest,timestamp]);
        if (saved.rowCount !== 1) throw conflict('mod_source_conflict');
        await query('INSERT INTO mod_lifecycle (mod_id,enabled,created_at,updated_at) VALUES ($1,FALSE,$2,$2) ON CONFLICT(mod_id) DO NOTHING', [prepared.id,timestamp]);
        if (operationId) await query("INSERT INTO settings_meta(key,value_json,updated_at) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=EXCLUDED.updated_at", [`mod_install_operation:${prepared.id}`, JSON.stringify(operationId), timestamp]);
      },
      async setLifecycle(id, enabled, timestamp) { return changes(await query('INSERT INTO mod_lifecycle (mod_id,enabled,created_at,updated_at) VALUES ($1,$2,$3,$3) ON CONFLICT(mod_id) DO UPDATE SET enabled=EXCLUDED.enabled,updated_at=EXCLUDED.updated_at',[id,Boolean(enabled),timestamp])); },
      async previousLifecycle(id) { return first(await query('SELECT enabled FROM mod_lifecycle WHERE mod_id=$1',[id])); },
      async restoreLifecycle(id, previous, timestamp) { return previous ? changes(await query('UPDATE mod_lifecycle SET enabled=$1,updated_at=$2 WHERE mod_id=$3',[previous.enabled,timestamp,id])) : changes(await query('DELETE FROM mod_lifecycle WHERE mod_id=$1',[id])); },
      async uninstallMetadata(id) { const [installation,lifecycle] = await Promise.all([query('SELECT mod_id,source_id,version,archive_sha256,installed_at,updated_at,auto_update_enabled,auto_update_reason FROM mod_installations WHERE mod_id=$1',[id]),query('SELECT mod_id,enabled,created_at,updated_at FROM mod_lifecycle WHERE mod_id=$1',[id])]); const connection = first(await query('SELECT * FROM mcp_connections WHERE id=$1 AND base_url=$2',[`mod.${id}`,`mod://${id}`]));
        const catalog = connection ? rows(await query('SELECT * FROM mcp_tool_catalog WHERE connection_id=$1',[connection.id])) : [];
        const grants = connection ? rows(await query('SELECT * FROM agent_mcp_tools WHERE connection_id=$1',[connection.id])) : [];
        const secrets = connection ? rows(await query('SELECT * FROM mcp_connection_secrets WHERE connection_id=$1',[connection.id])).map(row => ({ ...row, ciphertext: row.ciphertext.toString('base64'), nonce: row.nonce.toString('base64'), auth_tag: row.auth_tag.toString('base64') })) : [];
        return { installation:first(installation), lifecycle:first(lifecycle), connection, catalog, grants, secrets }; },
      async removeMetadata(id) {
        // Reinstalling under a previous identity cannot revive private access.
        await query(`UPDATE core_mod_authority SET grants=grants-'calling-thread-v1',updated_at=now()
          WHERE mod_id=$1 AND grants ? 'calling-thread-v1'`,[id]);
        await query('DELETE FROM mod_installations WHERE mod_id=$1',[id]); await query('DELETE FROM mod_lifecycle WHERE mod_id=$1',[id]); await query('DELETE FROM mcp_connections WHERE id=$1 AND base_url=$2',[`mod.${id}`,`mod://${id}`]); },
      async restoreMetadata(metadata) {
        if (metadata.connection) {
          const c = metadata.connection;
          await query(`INSERT INTO mcp_connections(id,name,transport,connection_kind,base_url,command,args_json,lifecycle,enabled,tools_json,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(id) DO NOTHING`,[c.id,c.name,c.transport,c.connection_kind,c.base_url,c.command,typeof c.args_json === 'string' ? c.args_json : JSON.stringify(c.args_json),c.lifecycle,c.enabled,typeof c.tools_json === 'string' ? c.tools_json : JSON.stringify(c.tools_json),c.created_at,c.updated_at]);
          for (const s of metadata.secrets || []) await query('INSERT INTO mcp_connection_secrets(id,connection_id,name,ciphertext,nonce,auth_tag,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO NOTHING',[s.id,s.connection_id,s.name,Buffer.from(s.ciphertext,'base64'),Buffer.from(s.nonce,'base64'),Buffer.from(s.auth_tag,'base64'),s.created_at,s.updated_at]);
          for (const row of metadata.catalog || []) await query('INSERT INTO mcp_tool_catalog(connection_id,tool_name,metadata,available) VALUES($1,$2,$3,$4) ON CONFLICT(connection_id,tool_name) DO UPDATE SET metadata=EXCLUDED.metadata,available=EXCLUDED.available',[row.connection_id,row.tool_name,JSON.stringify(row.metadata),row.available]);
          for (const g of metadata.grants || []) await query('INSERT INTO agent_mcp_tools(agent_id,connection_id,tool_name,enabled,created_at,updated_at) SELECT $1,$2,$3,$4,$5,$6 WHERE EXISTS(SELECT 1 FROM agents WHERE id=$1) ON CONFLICT(agent_id,connection_id,tool_name) DO NOTHING',[g.agent_id,g.connection_id,g.tool_name,g.enabled,g.created_at,g.updated_at]);
        }
 if(metadata.installation) await query('INSERT INTO mod_installations (mod_id,source_id,version,archive_sha256,installed_at,updated_at,auto_update_enabled,auto_update_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(mod_id) DO UPDATE SET source_id=EXCLUDED.source_id,version=EXCLUDED.version,archive_sha256=EXCLUDED.archive_sha256,installed_at=EXCLUDED.installed_at,updated_at=EXCLUDED.updated_at,auto_update_enabled=EXCLUDED.auto_update_enabled,auto_update_reason=EXCLUDED.auto_update_reason',[metadata.installation.mod_id,metadata.installation.source_id,metadata.installation.version,metadata.installation.archive_sha256,metadata.installation.installed_at,metadata.installation.updated_at,metadata.installation.auto_update_enabled ?? false,metadata.installation.auto_update_reason ?? null]); if(metadata.lifecycle) await query('INSERT INTO mod_lifecycle (mod_id,enabled,created_at,updated_at) VALUES ($1,$2,$3,$4) ON CONFLICT(mod_id) DO UPDATE SET enabled=EXCLUDED.enabled,created_at=EXCLUDED.created_at,updated_at=EXCLUDED.updated_at',[metadata.lifecycle.mod_id,metadata.lifecycle.enabled,metadata.lifecycle.created_at,metadata.lifecycle.updated_at]); },
      async transaction(callback) { return withPostgresChangeTransaction(queryer === pool ? pool : postgresTransactionContext(queryer), (client) => callback(make(client))); },
    };
  }
  return make(pool);
}

export default createPostgresModDistributionRepository;

