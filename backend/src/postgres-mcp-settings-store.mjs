import { withPostgresChangeTransaction } from './postgres-change-actor.mjs';
import { normalizePostgresPool } from './postgres-foundation.mjs';
import { randomUUID } from 'node:crypto';
import { closePostgresPool, withPostgresTransaction } from './postgres-foundation.mjs';
import { decryptMcpSecret, encryptMcpSecret, normalizeMcpInput, normalizeMcpTools } from './mcp-settings-store.mjs';

export const POSTGRES_MCP_SETTINGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mcp_connections (
 id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, transport TEXT NOT NULL DEFAULT 'http',
 connection_kind TEXT NOT NULL DEFAULT 'http', base_url TEXT NOT NULL DEFAULT '', command TEXT,
 args_json TEXT NOT NULL DEFAULT '[]', lifecycle TEXT NOT NULL DEFAULT 'ephemeral', enabled BOOLEAN NOT NULL DEFAULT TRUE,
 tools_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_connection_secrets (
 id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
 name TEXT NOT NULL, ciphertext BYTEA NOT NULL, nonce BYTEA NOT NULL, auth_tag BYTEA NOT NULL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(connection_id,name)
);
CREATE TABLE IF NOT EXISTS agent_mcp_tools (
 agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
 tool_name TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(agent_id,connection_id,tool_name)
);
CREATE INDEX IF NOT EXISTS agent_mcp_tools_agent_idx ON agent_mcp_tools(agent_id,enabled);
`;
// Append-only migration: do not change the v1 schema SQL above.
export const POSTGRES_MCP_VERIFY_TLS_SQL = `ALTER TABLE mcp_connections ADD COLUMN verify_tls BOOLEAN NOT NULL DEFAULT TRUE;`;

export const POSTGRES_MCP_TIMEOUT_SQL = `ALTER TABLE mcp_connections ADD COLUMN timeout_ms INTEGER NOT NULL DEFAULT 300000 CHECK (timeout_ms > 0);`;

const text = (v) => String(v ?? '').trim();
const ident = (v, field='id') => { const x=text(v); if (!/^[A-Za-z0-9._-]{1,96}$/.test(x)) throw new Error(`${field}_invalid`); return x; };
const iso = (v) => v instanceof Date ? v.toISOString() : v;
const parse = (v, fallback=[]) => { try { return JSON.parse(v); } catch { return fallback; } };
function pub(row, env=[], headerNames=[]) { if (!row) return null; const mod=row.id.startsWith('mod.') && row.base_url?.startsWith('mod://'); const transport=mod?'mod':row.connection_kind||row.transport; const raw=parse(row.tools_json); const catalog=normalizeMcpTools(raw); if(mod) catalog.forEach(t=>{t.availability=raw.find(x=>x?.name===t.name)?.availability==='mod-authorized'?'mod-authorized':'grant-required';}); return {id:row.id,name:row.name,transport,baseUrl:transport==='http'?row.base_url:null,command:row.command||null,args:parse(row.args_json),lifecycle:row.lifecycle||'ephemeral',enabled:Boolean(row.enabled),verifyTls:row.verify_tls !== false,timeoutMs:row.timeout_ms ?? 300_000,tools:catalog,apiKeyConfigured:Boolean(row.secret_id),environmentVariables:env,headerNames,createdAt:iso(row.created_at),updatedAt:iso(row.updated_at)}; }
export class PostgresMcpSettingsStore {
 constructor({pool,ownsPool=false,key}={}) { if(!pool?.query||!pool?.connect) throw new Error('mcp_settings_postgres_pool_required'); this.pool=normalizePostgresPool(pool); this.ownsPool=ownsPool; this.key=key; if(!Buffer.isBuffer(key)||key.length!==32) throw new Error('settings_encryption_key_invalid'); }
 async close(){if(this.ownsPool) await closePostgresPool(this.pool);}
 async secrets(c, id){const r=await c.query('SELECT * FROM mcp_connection_secrets WHERE connection_id=$1 ORDER BY name COLLATE "C"',[ident(id,'mcp_connection_id')]); return r.rows;}
 async env(c,id){return (await this.secrets(c,id)).filter(x=>x.name!=='apiKey'&&!x.name.startsWith('header:')).map(x=>({name:x.name,configured:true}));}
 async headerNames(c,id){return (await this.secrets(c,id)).filter(x=>x.name.startsWith('header:')).map(x=>x.name.slice(7));}
 async secretHeaders(id){return withPostgresTransaction(this.pool,async c=>Object.fromEntries((await this.secrets(c,id)).filter(x=>x.name.startsWith('header:')).map(x=>[x.name.slice(7),decryptMcpSecret(this.key,x)])));}
 async get(id){const x=ident(id,'mcp_connection_id'); return withPostgresTransaction(this.pool,async c=>{const r=await c.query("SELECT m.*,m.args_json::text AS args_json,m.tools_json::text AS tools_json,s.id AS secret_id FROM mcp_connections m LEFT JOIN mcp_connection_secrets s ON s.connection_id=m.id AND s.name='apiKey' WHERE m.id=$1",[x]); return pub(r.rows[0],r.rows[0]?await this.env(c,x):[],r.rows[0]?await this.headerNames(c,x):[]);});}
 async list(){return withPostgresTransaction(this.pool,async c=>{const r=await c.query("SELECT m.*,m.args_json::text AS args_json,m.tools_json::text AS tools_json,s.id AS secret_id FROM mcp_connections m LEFT JOIN mcp_connection_secrets s ON s.connection_id=m.id AND s.name='apiKey' ORDER BY m.updated_at DESC"); return Promise.all(r.rows.map(async x=>pub(x,await this.env(c,x.id),await this.headerNames(c,x.id))));});}
 async apiKey(id){return withPostgresTransaction(this.pool,async c=>{const r=await c.query("SELECT * FROM mcp_connection_secrets WHERE connection_id=$1 AND name='apiKey'",[ident(id,'mcp_connection_id')]); return r.rows[0]?decryptMcpSecret(this.key,r.rows[0]):null;});}
 async secretEnvironment(id){return withPostgresTransaction(this.pool,async c=>Object.fromEntries((await this.secrets(c,id)).filter(x=>x.name!=='apiKey'&&!x.name.startsWith('header:')).map(x=>[x.name,decryptMcpSecret(this.key,x)])));}
 async save(value={}){if(text(value.id).startsWith('mod.')||text(value.baseUrl).startsWith('mod://'))throw new Error('mcp_mod_connection_managed'); const n=normalizeMcpInput(value), explicit=Boolean(value.id), cid=explicit?ident(value.id,'mcp_connection_id'):randomUUID(); return withPostgresTransaction(this.pool,async c=>{if(explicit)await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`mcp-connection-write:${cid}`]); await c.query('SELECT id FROM mcp_connections WHERE id=$1 FOR UPDATE',[cid]); const old=(await c.query('SELECT *,args_json::text AS args_json,tools_json::text AS tools_json FROM mcp_connections WHERE id=$1',[cid])).rows[0]; if(old && value.tools === undefined) n.tools = normalizeMcpTools(parse(old.tools_json)); if(old && value.timeoutMs === undefined) n.timeoutMs = old.timeout_ms ?? n.timeoutMs; const at=new Date().toISOString(); if(old) await c.query('UPDATE mcp_connections SET name=$1,transport=\'http\',connection_kind=$2,base_url=$3,command=$4,args_json=$5,lifecycle=$6,enabled=$7,tools_json=$8,verify_tls=$9,timeout_ms=$10,updated_at=$11 WHERE id=$12',[n.name,n.transport,n.baseUrl,n.command,JSON.stringify(n.args),n.lifecycle,n.enabled,JSON.stringify(n.tools),n.verifyTls,n.timeoutMs,at,cid]); else await c.query('INSERT INTO mcp_connections(id,name,transport,connection_kind,base_url,command,args_json,lifecycle,enabled,tools_json,verify_tls,timeout_ms,created_at,updated_at) VALUES($1,$2,\'http\',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)',[cid,n.name,n.transport,n.baseUrl,n.command,JSON.stringify(n.args),n.lifecycle,n.enabled,JSON.stringify(n.tools),n.verifyTls,n.timeoutMs,at]); const put=async(name,val)=>{const row=(await c.query('SELECT id FROM mcp_connection_secrets WHERE connection_id=$1 AND name=$2 FOR UPDATE',[cid,name])).rows[0]; const sid=row?.id||randomUUID(), z=encryptMcpSecret(this.key,sid,cid,name,val); if(row) await c.query('UPDATE mcp_connection_secrets SET ciphertext=$1,nonce=$2,auth_tag=$3,updated_at=$4 WHERE id=$5',[z.ciphertext,z.nonce,z.authTag,at,sid]); else await c.query('INSERT INTO mcp_connection_secrets(id,connection_id,name,ciphertext,nonce,auth_tag,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)',[sid,cid,name,z.ciphertext,z.nonce,z.authTag,at]);}; if(value.apiKey!==undefined&&text(value.apiKey))await put('apiKey',text(value.apiKey)); if(n.headers!==null){const existing=(await this.secrets(c,cid)).filter(x=>x.name.startsWith('header:')); for(const [name,val] of Object.entries(n.headers)){if(val===null){if(!existing.some(x=>x.name==='header:'+name))throw new Error('mcp_header_value_required');}else await put('header:'+name,val);} for(const x of existing)if(!Object.hasOwn(n.headers,x.name.slice(7)))await c.query('DELETE FROM mcp_connection_secrets WHERE id=$1',[x.id]);} if(n.environmentVariables!==null){const existing=(await this.secrets(c,cid)).filter(x=>x.name!=='apiKey'&&!x.name.startsWith('header:')), names=n.environmentVariables.map(x=>x.name); for(const x of existing)if(!names.includes(x.name))await c.query('DELETE FROM mcp_connection_secrets WHERE id=$1',[x.id]); for(const x of n.environmentVariables){const prior=existing.find(y=>y.name===x.name); if(text(x.value))await put(x.name,text(x.value)); else if(!prior)throw new Error('mcp_environment_variable_value_required');}} const r=await c.query('SELECT m.*,m.args_json::text AS args_json,m.tools_json::text AS tools_json,s.id AS secret_id FROM mcp_connections m LEFT JOIN mcp_connection_secrets s ON s.connection_id=m.id AND s.name=\'apiKey\' WHERE m.id=$1',[cid]); return pub(r.rows[0],await this.env(c,cid),await this.headerNames(c,cid));});}
 async refreshTools(id,tools=[]){if(text(id).startsWith('mod.'))throw new Error('mcp_mod_connection_managed'); const cid=ident(id,'mcp_connection_id'); return withPostgresTransaction(this.pool,async c=>{const locked=(await c.query('SELECT m.*,m.args_json::text AS args_json,m.tools_json::text AS tools_json,s.id AS secret_id FROM mcp_connections m LEFT JOIN mcp_connection_secrets s ON s.connection_id=m.id AND s.name=\'apiKey\' WHERE m.id=$1 FOR UPDATE OF m',[cid])).rows[0]; if(!locked)throw new Error('mcp_connection_not_found'); const at=new Date().toISOString(); await c.query('UPDATE mcp_connections SET tools_json=$1,updated_at=$2 WHERE id=$3',[JSON.stringify(normalizeMcpTools(tools).map(tool => { const prior = parse(locked.tools_json).find(entry => entry.name === tool.name); return { ...tool, ...(prior?.timeoutMs !== undefined ? { timeoutMs: prior.timeoutMs } : {}) }; })),at,cid]); const row=(await c.query("SELECT m.*,m.args_json::text AS args_json,m.tools_json::text AS tools_json,s.id AS secret_id FROM mcp_connections m LEFT JOIN mcp_connection_secrets s ON s.connection_id=m.id AND s.name='apiKey' WHERE m.id=$1",[cid])).rows[0]; return pub(row,await this.env(c,cid),await this.headerNames(c,cid));});}
 async remove(id){if(text(id).startsWith('mod.'))throw new Error('mcp_mod_connection_managed');return withPostgresChangeTransaction(this.pool,async c=>(await c.query('DELETE FROM mcp_connections WHERE id=$1',[ident(id,'mcp_connection_id')])).rowCount>0);}
 async agentTools(agent,{availableOnly=false}={}){return withPostgresTransaction(this.pool,async c=>{const r=await c.query('SELECT g.connection_id,c.name AS connection_name,g.tool_name,g.enabled FROM agent_mcp_tools g JOIN mcp_connections c ON c.id=g.connection_id WHERE g.agent_id=$1 AND (NOT $2 OR EXISTS(SELECT 1 FROM mcp_tool_catalog t WHERE t.connection_id=g.connection_id AND t.tool_name=g.tool_name AND t.available)) ORDER BY c.name COLLATE "C",g.tool_name COLLATE "C"',[ident(agent,'agent_id'),availableOnly]);return r.rows.map(x=>({connectionId:x.connection_id,connectionName:x.connection_name,toolName:x.tool_name,enabled:Boolean(x.enabled)}));});}
 // Current App authority uses one provider and a coherent grant/catalog/secret
 // read. Take the same agent/connection lock order as setAgentTools; release
 // it before external dispatch so a provider cannot block grant revocation.
 async appAccess(agentId, connectionId) {
   const agent = ident(agentId, 'agent_id'), id = ident(connectionId, 'mcp_connection_id');
   return withPostgresTransaction(this.pool, async client => {
     const owner = (await client.query('SELECT enabled FROM agents WHERE id=$1 FOR SHARE', [agent])).rows[0];
     if (!owner) return { missing: true };
     const row = (await client.query('SELECT m.*,m.args_json::text AS args_json,m.tools_json::text AS tools_json FROM mcp_connections m WHERE m.id=$1 FOR SHARE', [id])).rows[0];
     if (!row) return { missing: true };
     const connection = pub(row);
     if (!owner.enabled || !connection.enabled || !['http', 'stdio'].includes(connection.transport)) return { denied: true };
     const { rows } = await client.query(`SELECT g.tool_name FROM agent_mcp_tools g JOIN mcp_tool_catalog t
       USING (connection_id,tool_name) WHERE g.agent_id=$1 AND g.connection_id=$2 AND g.enabled AND t.available`, [agent, id]);
     const grants = new Map(rows.map(({ tool_name }) => [`${id}:${tool_name}`, true]));
     if (!grants.size) return { denied: true };
     const credentials = Object.fromEntries((await this.secrets(client, id)).map(secret => [secret.name, decryptMcpSecret(this.key, secret)]));
     return { grants, connection: { ...connection, apiKey: credentials.apiKey || null,
       headers: Object.fromEntries(Object.entries(credentials).filter(([key]) => key.startsWith('header:')).map(([key, value]) => [key.slice(7), value])),
       environmentVariables: Object.fromEntries(Object.entries(credentials).filter(([key]) => key !== 'apiKey' && !key.startsWith('header:'))),
     } };
   });
 }
 async setAgentTools(agent,entries=[]){const a=ident(agent,'agent_id'); return withPostgresChangeTransaction(this.pool,async c=>{if(!(await c.query('SELECT id FROM agents WHERE id=$1 FOR UPDATE',[a])).rows[0])throw new Error('agent_not_found');const n=(Array.isArray(entries)?entries:[]).map(x=>({connectionId:ident(x.connectionId,'mcp_connection_id'),toolName:text(x.toolName),enabled:x.enabled!==false})).filter(x=>x.toolName&&x.toolName.length<=240);for(const x of n)if(!(await c.query('SELECT id FROM mcp_connections WHERE id=$1 FOR SHARE',[x.connectionId])).rows[0])throw new Error('mcp_connection_not_found');// Replacement updates may retain an unchanged historical grant after discovery
// stops advertising it. This is not permission to grant a new unavailable tool
// or change its enabled state. Runtime availability is still checked separately.
for(const x of n)if(!(await c.query('SELECT tool_name FROM mcp_tool_catalog WHERE connection_id=$1 AND tool_name=$2 AND available FOR SHARE',[x.connectionId,x.toolName])).rows[0]){
 const prior=(await c.query('SELECT enabled FROM agent_mcp_tools WHERE agent_id=$1 AND connection_id=$2 AND tool_name=$3 FOR UPDATE',[a,x.connectionId,x.toolName])).rows[0];
 if(!prior||Boolean(prior.enabled)!==x.enabled)throw new Error('mcp_tool_not_available');
} await c.query('DELETE FROM agent_mcp_tools WHERE agent_id=$1',[a]);const at=new Date().toISOString();for(const x of n)await c.query('INSERT INTO agent_mcp_tools(agent_id,connection_id,tool_name,enabled,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)',[a,x.connectionId,x.toolName,x.enabled,at]);const r=await c.query('SELECT g.connection_id,c.name AS connection_name,g.tool_name,g.enabled FROM agent_mcp_tools g JOIN mcp_connections c ON c.id=g.connection_id WHERE g.agent_id=$1 AND (NOT $2 OR EXISTS(SELECT 1 FROM mcp_tool_catalog t WHERE t.connection_id=g.connection_id AND t.tool_name=g.tool_name AND t.available)) ORDER BY c.name COLLATE "C",g.tool_name COLLATE "C"',[a,false]);return r.rows.map(x=>({connectionId:x.connection_id,connectionName:x.connection_name,toolName:x.tool_name,enabled:Boolean(x.enabled)}));});}
}
export default PostgresMcpSettingsStore;
export const MCP_SETTINGS_SCHEMA_SQL = POSTGRES_MCP_SETTINGS_SCHEMA_SQL;
export { closePostgresPool };
