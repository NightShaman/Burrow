import { traceDatabase } from './postgres-trace-store.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { normalizePostgresPool } from './postgres-foundation.mjs';
import { validMcpAppId } from './mcp-app-protocol.mjs';

export const POSTGRES_MCP_APPS_SQL = `
CREATE TABLE mcp_app_invocations (
 app_id UUID PRIMARY KEY,
 agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL,
 conversation_id TEXT NOT NULL,
 run_id TEXT NOT NULL,
 activity_id TEXT NOT NULL,
 tool_call_id TEXT,
 connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
 tool_name TEXT NOT NULL,
 resource_uri TEXT NOT NULL CHECK (left(resource_uri,5)='ui://'),
 trace_dir TEXT NOT NULL,
 tool_json JSON NOT NULL CHECK (json_typeof(tool_json)='object'),
 input_json JSON NOT NULL CHECK (json_typeof(input_json)='object'),
 result_json JSON NOT NULL CHECK (json_typeof(result_json)='object'),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE (agent_id,session_id,run_id,activity_id),
 FOREIGN KEY (agent_id,session_id) REFERENCES conversation_sessions(agent_id,session_id) ON DELETE CASCADE
);
CREATE INDEX mcp_app_connection_idx ON mcp_app_invocations(connection_id);
CREATE INDEX mcp_app_trace_idx ON mcp_app_invocations(trace_dir);
`;

// Additive: published invocation migration bytes stay immutable.
export const POSTGRES_MCP_APP_DOCUMENTS_SQL = `
CREATE TABLE mcp_app_documents (
 token_hash TEXT PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
 app_id UUID NOT NULL REFERENCES mcp_app_invocations(app_id) ON DELETE CASCADE,
 parent_origin TEXT NOT NULL,
 html TEXT NOT NULL CHECK (octet_length(html) BETWEEN 1 AND 2097152),
 policy TEXT NOT NULL,
 expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '2 minutes')
);
CREATE INDEX mcp_app_documents_expiry_idx ON mcp_app_documents(expires_at);
CREATE INDEX mcp_app_documents_app_idx ON mcp_app_documents(app_id);
`;
export const POSTGRES_MCP_APP_SANDBOX_SQL = `
ALTER TABLE mcp_app_documents
 ADD COLUMN sandbox_origin TEXT,
 ADD COLUMN bootstrap_id TEXT CHECK (bootstrap_id ~ '^[A-Za-z0-9_-]{43}$'),
 ADD COLUMN listener_generation UUID,
 ADD CHECK ((sandbox_origin IS NULL) = (bootstrap_id IS NULL)
   AND (sandbox_origin IS NULL) = (listener_generation IS NULL));
`;
const documentHash = token => createHash('sha256').update(token).digest('hex');
const validDocumentId = token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)
  && Buffer.from(token, 'base64url').toString('base64url') === token;

export const mcpAppSourceName = appId => `mcp-app-${appId}.txt`;

function readRow(row) {
  return row && {
    appId: row.app_id, agentId: row.agent_id, sessionId: row.session_id, conversationId: row.conversation_id,
    runId: row.run_id, activityId: row.activity_id, toolCallId: row.tool_call_id,
    connectionId: row.connection_id, toolName: row.tool_name, resourceUri: row.resource_uri, traceDir: row.trace_dir,
    tool: row.tool_json, input: row.input_json, result: row.result_json,
  };
}

export class PostgresMcpAppStore {
  constructor({ pool }) { this.pool = normalizePostgresPool(pool); }

  async create({ agentId, sessionId, conversationId, runId, activityId, toolCallId = null, connectionId, toolName, resourceUri, traceDir, tool, input, result }) {
    const appId = randomUUID();
    // No upsert. An ID owns a particular occurrence forever and a repeated
    // provider tool-call ID in a later iteration must not replace that record.
    await this.pool.query(`INSERT INTO mcp_app_invocations
      (app_id,agent_id,session_id,conversation_id,run_id,activity_id,tool_call_id,connection_id,tool_name,resource_uri,trace_dir,tool_json,input_json,result_json)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::json,$13::json,$14::json)`,
    [appId, agentId, sessionId, conversationId, runId, activityId, toolCallId, connectionId, toolName, resourceUri, traceDir,
      JSON.stringify(tool), JSON.stringify(input), JSON.stringify(result)]);
    return appId;
  }

  async get(appId) {
    if (!validMcpAppId(appId)) return null;
    return readRow((await this.pool.query('SELECT * FROM mcp_app_invocations WHERE app_id=$1', [appId])).rows[0]) || null;
  }

  async createDocument({ appId, parentOrigin, html, policy, sandboxOrigin, bootstrapId, listenerGeneration }) {
    // A fresh random read-only capability, never an upsert or serialized private data.
    const token = randomBytes(32).toString('base64url');
    await this.pool.query('DELETE FROM mcp_app_documents WHERE expires_at <= now()');
    await this.pool.query(`INSERT INTO mcp_app_documents(token_hash,app_id,parent_origin,html,policy,sandbox_origin,bootstrap_id,listener_generation)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [documentHash(token), appId, parentOrigin, html, policy, sandboxOrigin, bootstrapId, listenerGeneration]);
    return token;
  }

  async getDocument(token) {
    if (!validDocumentId(token)) return null;
    const row = (await this.pool.query(`SELECT app_id,parent_origin,html,policy,sandbox_origin,bootstrap_id,listener_generation FROM mcp_app_documents
      WHERE token_hash=$1 AND expires_at > now()`, [documentHash(token)])).rows[0];
    return row ? { appId: row.app_id, parentOrigin: row.parent_origin, html: row.html, policy: row.policy,
      sandboxOrigin: row.sandbox_origin, bootstrapId: row.bootstrap_id, listenerGeneration: row.listener_generation } : null;
  }

  async remove(appId) {
    if (validMcpAppId(appId)) await this.pool.query('DELETE FROM mcp_app_invocations WHERE app_id=$1', [appId]);
  }

  async removeForTrace(traceDir) {
    await this.pool.query('DELETE FROM mcp_app_invocations WHERE trace_dir=$1', [traceDir]);
  }
}

// The source is an exact server-written trace occurrence marker, not merely
// "some run with this ID" (which could have been deleted and recreated). This
// makes restored/partial DB records fail closed even after out-of-band loss.
// Its only contents are the trusted opaque ID; HTML and results live nowhere
// under the trace tree. No request-supplied paths are interpreted.
export async function hasMcpAppSource({ appId, traceDir, runId }) {
  if (!validMcpAppId(appId) || !traceDir || path.basename(traceDir) !== runId || !path.isAbsolute(traceDir)) return false;
  const db = traceDatabase(traceDir);
  if (db) return await db.has(traceDir,'tool-calls.jsonl') && (await db.artifact(traceDir,mcpAppSourceName(appId)))?.bytes.toString('utf8') === appId;
  let handle;
  try {
    if (!(await lstat(path.join(traceDir, 'tool-calls.jsonl'))).isFile()) return false;
    handle = await open(path.join(traceDir, 'artifacts', mcpAppSourceName(appId)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size !== appId.length) return false;
    const bytes = Buffer.alloc(appId.length);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return bytesRead === bytes.length && bytes.toString('ascii') === appId;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)) return false;
    throw error;
  } finally { await handle?.close(); }
}
