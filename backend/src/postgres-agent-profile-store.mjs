import { withPostgresChangeTransaction } from './postgres-change-actor.mjs';
import { normalizePostgresPool } from './postgres-foundation.mjs';
import { closePostgresPool, withPostgresTransaction } from './postgres-foundation.mjs';
import {
  AGENT_PROFILE_KINDS,
  agentId,
  kind,
  markdown,
  profileFilesFromDocuments,
} from './agent-profile-store.mjs';

export { AGENT_PROFILE_KINDS, profileFilesFromDocuments };

export const GLOBAL_PROFILE_KINDS = Object.freeze(['RULES', 'ORIENTATION']);
// Published v1 SQL is immutable; migration 121 retires the legacy document kind.
export const V1_AGENT_PROFILE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_profile_documents (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('SOUL','RULES','ORIENTATION','PREFERENCES','TOOLS','DREAM_MEMORY')),
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, kind)
);
`;
// Standalone schema for consumers that do not replay application migrations.
export const POSTGRES_AGENT_PROFILE_SCHEMA_SQL = V1_AGENT_PROFILE_SCHEMA_SQL.replace("'PREFERENCES','TOOLS','DREAM_MEMORY'", "'AGENT_RULES','TOOLS'");
export const AGENT_PROFILE_SCHEMA_SQL = POSTGRES_AGENT_PROFILE_SCHEMA_SQL;
const order = "CASE kind WHEN 'SOUL' THEN 0 WHEN 'RULES' THEN 1 WHEN 'ORIENTATION' THEN 2 WHEN 'AGENT_RULES' THEN 3 WHEN 'TOOLS' THEN 4 END";
const now = () => new Date().toISOString();
const globalProfile = row => ({ useGlobalRules: Boolean(row?.use_global_rules), useGlobalOrientation: Boolean(row?.use_global_orientation) });
function document(row) { return row && { kind: row.kind, markdown: row.markdown, format: 'markdown', createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at, updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at }; }
function toolsDocument(row) {
  if (!row?.kind) return { kind: 'TOOLS', markdown: '', updatedAt: null, rowVersion: null };
  return { ...document(row), rowVersion: row.row_version };
}
export class PostgresAgentProfileStore {
  constructor({ pool, ownsPool = false, clock = now } = {}) {
    if (!pool?.query || !pool?.connect) throw new Error('agent_profile_postgres_pool_required');
    this.pool = normalizePostgresPool(pool); this.ownsPool = ownsPool; this.clock = clock;
  }
  async close() { if (this.ownsPool) await closePostgresPool(this.pool); }
  async globalProfile(agent) {
    const id = agentId(agent);
    const result = await this.pool.query('SELECT use_global_rules,use_global_orientation FROM agents WHERE id=$1', [id]);
    if (!result.rows[0]) throw new Error('agent_not_found');
    return globalProfile(result.rows[0]);
  }
  /** One coherent Settings/export snapshot, serialized with every profile writer. */
  async readWithGlobalProfile(agent) {
    const id = agentId(agent);
    return withPostgresTransaction(this.pool, async client => {
      const found = await client.query('SELECT use_global_rules,use_global_orientation FROM agents WHERE id=$1 FOR SHARE', [id]);
      if (!found.rows[0]) throw new Error('agent_not_found');
      const rows = await client.query(`SELECT kind,markdown,created_at,updated_at FROM agent_profile_documents WHERE agent_id=$1 ORDER BY ${order}`, [id]);
      return { documents: rows.rows.map(document), globalProfile: globalProfile(found.rows[0]) };
    });
  }
  async listGlobal() {
    const result = await this.pool.query("SELECT kind,markdown,created_at,updated_at FROM global_profile_documents ORDER BY CASE kind WHEN 'RULES' THEN 0 ELSE 1 END");
    return result.rows.map(document);
  }
  async replaceGlobal(documents = []) {
    const normalized = (Array.isArray(documents) ? documents : []).map(item => ({ kind: String(item?.kind || '').toUpperCase(), markdown: markdown(item?.markdown) }));
    if (normalized.length !== 2 || new Set(normalized.map(item => item.kind)).size !== 2 || normalized.some(item => !GLOBAL_PROFILE_KINDS.includes(item.kind))) throw new Error('global_profile_documents_complete_set_required');
    return withPostgresChangeTransaction(this.pool, async client => {
      const stamp = this.clock();
      for (const item of normalized) await client.query('INSERT INTO global_profile_documents(kind,markdown,created_at,updated_at) VALUES($1,$2,$3,$3) ON CONFLICT(kind) DO UPDATE SET markdown=EXCLUDED.markdown,updated_at=EXCLUDED.updated_at', [item.kind,item.markdown,stamp]);
      const result = await client.query("SELECT kind,markdown,created_at,updated_at FROM global_profile_documents ORDER BY CASE kind WHEN 'RULES' THEN 0 ELSE 1 END");
      return result.rows.map(document);
    });
  }
  async replaceWithGlobalProfile(agent, documents, value) {
    if (typeof value?.useGlobalRules !== 'boolean' || typeof value?.useGlobalOrientation !== 'boolean') throw new Error('agent_global_profile_booleans_required');
    const id = agentId(agent);
    const normalized = (Array.isArray(documents) ? documents : []).map((item) => ({ kind: kind(item?.kind), markdown: markdown(item?.markdown) }));
    if (normalized.length !== AGENT_PROFILE_KINDS.length || new Set(normalized.map((item) => item.kind)).size !== AGENT_PROFILE_KINDS.length) throw new Error('agent_profile_documents_complete_set_required');
    return withPostgresChangeTransaction(this.pool, async (client) => {
      const found = await client.query('SELECT id FROM agents WHERE id=$1 FOR UPDATE', [id]);
      if (!found.rows[0]) throw new Error('agent_not_found');
      const stamp = this.clock();
      for (const item of normalized) await client.query(`INSERT INTO agent_profile_documents (agent_id,kind,markdown,created_at,updated_at) VALUES ($1,$2,$3,$4,$4) ON CONFLICT (agent_id,kind) DO UPDATE SET markdown=EXCLUDED.markdown,updated_at=CASE WHEN agent_profile_documents.kind IN ('AGENT_RULES','RULES') AND agent_profile_documents.markdown=EXCLUDED.markdown THEN agent_profile_documents.updated_at ELSE EXCLUDED.updated_at END`, [id, item.kind, item.markdown, stamp]);
      await client.query('UPDATE agents SET use_global_rules=$2,use_global_orientation=$3 WHERE id=$1', [id, value.useGlobalRules, value.useGlobalOrientation]);
      const rows = await client.query(`SELECT kind,markdown,created_at,updated_at FROM agent_profile_documents WHERE agent_id=$1 ORDER BY ${order}`, [id]);
      return { documents: rows.rows.map(document), globalProfile: value };
    });
  }
  async list(agent) {
    const id = agentId(agent);
    return withPostgresTransaction(this.pool, async (client) => {
      const result = await client.query('SELECT id FROM agents WHERE id=$1 FOR SHARE', [id]);
      if (!result.rows[0]) throw new Error('agent_not_found');
      const rows = await client.query(`SELECT kind,markdown,created_at,updated_at FROM agent_profile_documents WHERE agent_id=$1 ORDER BY ${order}`, [id]);
      return rows.rows.map(document);
    });
  }
  async get(agent, documentKind) {
    const result = await this.pool.query('SELECT kind,markdown,created_at,updated_at FROM agent_profile_documents WHERE agent_id=$1 AND kind=$2', [agentId(agent), kind(documentKind)]);
    return document(result.rows[0]);
  }
  async replace(agent, documents = []) {
    const id = agentId(agent);
    const normalized = (Array.isArray(documents) ? documents : []).map((item) => ({ kind: kind(item?.kind), markdown: markdown(item?.markdown) }));
    if (normalized.length !== AGENT_PROFILE_KINDS.length || new Set(normalized.map((item) => item.kind)).size !== AGENT_PROFILE_KINDS.length) throw new Error('agent_profile_documents_complete_set_required');
    return withPostgresChangeTransaction(this.pool, async (client) => {
      const found = await client.query('SELECT id FROM agents WHERE id=$1 FOR UPDATE', [id]);
      if (!found.rows[0]) throw new Error('agent_not_found');
      const stamp = this.clock();
      for (const item of normalized) await client.query(`INSERT INTO agent_profile_documents (agent_id,kind,markdown,created_at,updated_at) VALUES ($1,$2,$3,$4,$4) ON CONFLICT (agent_id,kind) DO UPDATE SET markdown=EXCLUDED.markdown,updated_at=CASE WHEN agent_profile_documents.kind IN ('AGENT_RULES','RULES') AND agent_profile_documents.markdown=EXCLUDED.markdown THEN agent_profile_documents.updated_at ELSE EXCLUDED.updated_at END`, [id, item.kind, item.markdown, stamp]);
      const rows = await client.query(`SELECT kind,markdown,created_at,updated_at FROM agent_profile_documents WHERE agent_id=$1 ORDER BY ${order}`, [id]);
      return rows.rows.map(document);
    });
  }
  async ensure(agent, documents = []) {
    const id = agentId(agent);
    const byKind = new Map((Array.isArray(documents) ? documents : []).map((item) => [String(item?.kind || '').toUpperCase(), String(item?.markdown || '')]));
    return withPostgresChangeTransaction(this.pool, async (client) => {
      const found = await client.query('SELECT id FROM agents WHERE id=$1 FOR UPDATE', [id]);
      if (!found.rows[0]) throw new Error('agent_not_found');
      const existing = await client.query('SELECT kind,markdown,created_at,updated_at FROM agent_profile_documents WHERE agent_id=$1 ORDER BY ' + order, [id]);
      if (existing.rows.length === AGENT_PROFILE_KINDS.length) return existing.rows.map(document);
      const values = new Map(AGENT_PROFILE_KINDS.map(k => [k, markdown(byKind.get(k) || '')]));
      const stamp = this.clock();
      for (const documentKind of AGENT_PROFILE_KINDS) {
        await client.query(`INSERT INTO agent_profile_documents (agent_id,kind,markdown,created_at,updated_at) VALUES ($1,$2,$3,$4,$4) ON CONFLICT (agent_id,kind) DO NOTHING`, [id, documentKind, values.get(documentKind), stamp]);
      }
      const rows = await client.query('SELECT kind,markdown,created_at,updated_at FROM agent_profile_documents WHERE agent_id=$1 ORDER BY ' + order, [id]);
      return rows.rows.map(document);
    });
  }
  async editOwnRules(agent, expectedMarkdown, replacement) {
    const id = agentId(agent), expected = markdown(expectedMarkdown), content = markdown(replacement);
    return withPostgresChangeTransaction(this.pool, async client => {
      // Same owning-row lock as Settings, imports and other profile writers.
      const found = await client.query('SELECT id FROM agents WHERE id=$1 FOR UPDATE', [id]);
      if (!found.rows.length) throw new Error('agent_not_found');
      const result = await client.query("SELECT markdown FROM agent_profile_documents WHERE agent_id=$1 AND kind='AGENT_RULES'", [id]);
      const current = result.rows[0]?.markdown ?? '';
      if (current !== expected) throw new Error('agent_rules_conflict');
      if (content === current) return 'already_current';
      await client.query(`INSERT INTO agent_profile_documents(agent_id,kind,markdown,created_at,updated_at) VALUES($1,'AGENT_RULES',$2,$3,$3)
        ON CONFLICT(agent_id,kind) DO UPDATE SET markdown=EXCLUDED.markdown,updated_at=EXCLUDED.updated_at`, [id, content, this.clock()]);
      return 'updated';
    });
  }
  async replaceTools(agent, value) { return this.replaceSingle(agent, 'TOOLS', value); }
  async readOwnTools(agent) {
    const id = agentId(agent);
    const row = (await this.pool.query(`SELECT p.kind,p.markdown,p.created_at,p.updated_at,p.xmin::text AS row_version
      FROM agents a LEFT JOIN agent_profile_documents p ON p.agent_id=a.id AND p.kind='TOOLS' WHERE a.id=$1`, [id])).rows[0];
    if (!row) throw new Error('agent_not_found');
    return toolsDocument(row);
  }
  async changeOwnTools(agent, change) {
    const id = agentId(agent);
    return withPostgresChangeTransaction(this.pool, async (client) => {
      const found = await client.query('SELECT id FROM agents WHERE id=$1 FOR UPDATE', [id]);
      if (!found.rows[0]) throw new Error('agent_not_found');
      const row = (await client.query("SELECT kind,markdown,created_at,updated_at,xmin::text AS row_version FROM agent_profile_documents WHERE agent_id=$1 AND kind='TOOLS'", [id])).rows[0];
      const current = toolsDocument(row);
      const content = markdown(change(current));
      if (row && content === current.markdown) return { ...current, changed: false };
      const result = await client.query(`INSERT INTO agent_profile_documents (agent_id,kind,markdown,created_at,updated_at) VALUES ($1,'TOOLS',$2,$3,$3)
        ON CONFLICT (agent_id,kind) DO UPDATE SET markdown=EXCLUDED.markdown,updated_at=EXCLUDED.updated_at
        RETURNING kind,markdown,created_at,updated_at,xmin::text AS row_version`, [id, content, this.clock()]);
      return { ...toolsDocument(result.rows[0]), changed: true };
    });
  }
  async replaceSingle(agent, documentKind, value) {
    const id = agentId(agent), normalizedKind = kind(documentKind), content = markdown(value);
    if (normalizedKind === 'TOOLS') {
      const { rowVersion: _rowVersion, ...result } = await this.changeOwnTools(id, () => content);
      return result;
    }
    return withPostgresChangeTransaction(this.pool, async (client) => {
      const found = await client.query('SELECT id FROM agents WHERE id=$1 FOR UPDATE', [id]);
      if (!found.rows[0]) throw new Error('agent_not_found');
      const stamp = this.clock();
      const result = await client.query(`INSERT INTO agent_profile_documents (agent_id,kind,markdown,created_at,updated_at) VALUES ($1,$2,$3,$4,$4) ON CONFLICT (agent_id,kind) DO UPDATE SET markdown=EXCLUDED.markdown,updated_at=CASE WHEN agent_profile_documents.kind IN ('AGENT_RULES','RULES') AND agent_profile_documents.markdown=EXCLUDED.markdown THEN agent_profile_documents.updated_at ELSE EXCLUDED.updated_at END RETURNING kind,markdown,created_at,updated_at`, [id, normalizedKind, content, stamp]);
      return document(result.rows[0]);
    });
  }
}
export default PostgresAgentProfileStore;
