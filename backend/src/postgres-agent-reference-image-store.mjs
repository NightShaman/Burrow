import { constants as fsConstants, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { normalizePostgresPool, withPostgresTransaction } from './postgres-foundation.mjs';
import { persistGeneratedArtifact, resolveGeneratedArtifact, deleteGeneratedArtifact } from './generated-artifact-store.mjs';
import { REFERENCE_IMAGE_MAX_BYTES } from './model-adapters/reference-image-capability.mjs';

// As with legacy portraits, SQL owns metadata; Core-managed artifacts own bytes.
export const POSTGRES_AGENT_REFERENCE_SHEET_SQL = `
CREATE TABLE agent_reference_sheets (
 agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 id TEXT PRIMARY KEY,
 role TEXT NOT NULL CHECK (role IN ('look','colors','tattoos')),
 default_position INTEGER CHECK (default_position > 0),
 file_name TEXT NOT NULL,
 mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp')),
 size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 20971520),
 storage_reference TEXT NOT NULL UNIQUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(agent_id,default_position)
);
ALTER TABLE identity_deletion_events ADD COLUMN additional_storage_references TEXT[] NOT NULL DEFAULT '{}';`;
export const POSTGRES_SHEET_DETAILS_SQL = `
ALTER TABLE agent_reference_sheets
 DROP CONSTRAINT agent_reference_sheets_role_check,
 ADD COLUMN display_name TEXT CHECK (length(display_name) BETWEEN 1 AND 120),
 ADD COLUMN custom_role TEXT,
 ADD COLUMN settings_portrait BOOLEAN NOT NULL DEFAULT FALSE,
 ADD CHECK (role IN ('look','colors','tattoos','custom')),
 ADD CHECK (custom_role IS NULL OR (role='custom' AND length(custom_role) BETWEEN 1 AND 80));
CREATE UNIQUE INDEX agent_settings_portrait ON agent_reference_sheets(agent_id) WHERE settings_portrait;`;
export const SHEET_PREFIX = 'agent-reference-sheet:';
const sheetColumns = 's.agent_id,s.id,s.role,s.display_name,s.custom_role,s.reference_text,s.settings_portrait,s.default_position,s.file_name,s.mime_type,s.size_bytes,s.updated_at';
function sheetMetadata(row) {
  return { ...metadata(row), role: row.role, name: row.display_name ?? row.file_name.slice(0,120),
    customRole: row.custom_role, referenceText: row.reference_text, attachmentId: SHEET_PREFIX + row.id,
    contentUrl: `/api/agents/${encodeURIComponent(row.agent_id)}/reference-sheets/${row.id}/content` };
}
function checkRole(role) {
  if (!['look','colors','tattoos','custom'].includes(role)) fail('reference_sheet_role_invalid');
}

function sheetText(value, limit) {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value) ||
      !value.trim() || value.trim().length > limit) fail('reference_sheet_invalid');
  return value.trim();
}
function referenceTextValue(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0')) fail('reference_sheet_invalid');
  return value.trim() ? value : null;
}
function roleLabel(role, value) {
  checkRole(role);
  if (value == null) return null;
  if (role !== 'custom') fail('reference_sheet_role_invalid');
  return sheetText(value, 80);
}

export const POSTGRES_AGENT_REFERENCE_IMAGE_SQL = `
CREATE TABLE agent_reference_images (
 agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
 id TEXT NOT NULL UNIQUE,
 storage_reference TEXT NOT NULL UNIQUE,
 file_name TEXT NOT NULL,
 mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp')),
 size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
 updated_at TIMESTAMPTZ NOT NULL
);
`;
export const POSTGRES_MOD_REFERENCE_IMAGE_SQL = `
CREATE TABLE mod_reference_images (
 mod_id TEXT NOT NULL,
 image_key TEXT NOT NULL,
 id TEXT NOT NULL UNIQUE,
 storage_reference TEXT NOT NULL UNIQUE,
 file_name TEXT NOT NULL,
 mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp')),
 size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
 updated_at TIMESTAMPTZ NOT NULL,
 PRIMARY KEY(mod_id,image_key)
);
`;
export const POSTGRES_OPERATOR_REFERENCE_IMAGE_SQL = `
CREATE TABLE operator_reference_images (
 operator_id TEXT PRIMARY KEY CHECK (operator_id = 'default'),
 id TEXT NOT NULL UNIQUE,
 storage_reference TEXT NOT NULL UNIQUE,
 file_name TEXT NOT NULL,
 mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp')),
 size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
 updated_at TIMESTAMPTZ NOT NULL
);
`;
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export const REFERENCE_IMAGE_ATTACHMENT_PREFIX = 'agent-reference-image:';
export const OPERATOR_REFERENCE_IMAGE_ATTACHMENT_PREFIX = 'operator-reference-image:';

export function validateReferenceImageUpload(body) {
  if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).some(key => !['fileName', 'content'].includes(key)) ||
    typeof body.fileName !== 'string' || !body.fileName.trim() || typeof body.content !== 'string') fail('agent_reference_image_invalid');
  if (body.content.length > Math.ceil(REFERENCE_IMAGE_MAX_BYTES / 3) * 4 + 64) fail('agent_reference_image_too_large', 413);
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.content);
  if (!match || match[2].length % 4 !== 0) fail('agent_reference_image_invalid');
  const [, mimeType, encoded] = match;
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.toString('base64') !== encoded) fail('agent_reference_image_invalid');
  if (bytes.length > REFERENCE_IMAGE_MAX_BYTES) fail('agent_reference_image_too_large', 413);
  const validSignature = mimeType === 'image/png'
    ? bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0
    : mimeType === 'image/jpeg'
      ? bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217
      : bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) + 8 === bytes.length;
  if (!validSignature) fail('agent_reference_image_invalid');
  const fileName = path.basename(body.fileName).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 160) || `reference.${extensions[mimeType]}`;
  return { bytes, mimeType, fileName };
}

function operatorMetadata(row) {
  if (!row) return null;
  return { id: row.id,
    attachmentId: `${OPERATOR_REFERENCE_IMAGE_ATTACHMENT_PREFIX}${row.id}`,
    contentUrl: `/api/operator/reference-image/content?id=${encodeURIComponent(row.id)}`,
    mimeType: row.mime_type, fileName: row.file_name, sizeBytes: row.size_bytes,
    updatedAt: new Date(row.updated_at).toISOString() };
}
function modMetadata(row) {
  if (!row) return null;
  return { id: row.id,
    contentUrl: `/api/mod-reference-images/${encodeURIComponent(row.mod_id)}/${encodeURIComponent(row.image_key)}/content?id=${encodeURIComponent(row.id)}`,
    mimeType: row.mime_type, fileName: row.file_name, sizeBytes: row.size_bytes,
    updatedAt: new Date(row.updated_at).toISOString() };
}
function modTarget(modId, key) {
  if (typeof modId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(modId) ||
    typeof key !== 'string' || !key.trim() || key !== key.trim() || key.length > 160 || /[\u0000-\u001f]/.test(key)) fail('mod_reference_image_invalid');
}
function metadata(row) {
  if (!row) return null;
  return {
    id: row.id,
    attachmentId: `${REFERENCE_IMAGE_ATTACHMENT_PREFIX}${row.id}`,
    contentUrl: `/api/agents/${encodeURIComponent(row.agent_id)}/reference-image/content?id=${encodeURIComponent(row.id)}`,
    mimeType: row.mime_type,
    fileName: row.file_name,
    sizeBytes: row.size_bytes,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** Global Core-owned image bytes; SQL owns the agent link. Never a Node Goblin
 * workspace file or an expiring conversation attachment. Ordinary attachment
 * retention and execution-host changes cannot discard the canonical portrait. */
export class PostgresAgentReferenceImageStore {
  constructor({ pool, runtimeRoot, logger = console } = {}) {
    this.pool = normalizePostgresPool(pool);
    this.runtimeRoot = runtimeRoot;
    this.logger = logger;
  }
  async requireAgent(agentId, client = this.pool, lock = '') {
    if (typeof agentId !== 'string' || !agentId) fail('agent_not_found', 404);
    const result = await client.query(`SELECT id FROM agents WHERE id=$1${lock}`, [agentId]);
    if (!result.rowCount) fail('agent_not_found', 404);
  }
  async library(agentId, change = null) {
    return withPostgresTransaction(this.pool, async client => {
      await this.requireAgent(agentId, client, change ? ' FOR UPDATE' : ' FOR SHARE');
      if (change) await change(client);
      const { rows } = await client.query(`SELECT ${sheetColumns} FROM agent_reference_sheets s WHERE agent_id=$1 ORDER BY created_at,id`, [agentId]);
      const legacy = await client.query('SELECT * FROM agent_reference_images WHERE agent_id=$1', [agentId]);
      return { sheets: rows.map(sheetMetadata), legacyPortrait: metadata(legacy.rows[0]),
        portraitSheetId: rows.find(r => r.settings_portrait)?.id ?? null,
        defaultSheetIds: rows.filter(r => r.default_position !== null).sort((a,b) => a.default_position-b.default_position).map(r => r.id) };
    });
  }
  async addSheet(agentId, body) {
    const { role = 'custom', name, customRole, referenceText, ...upload } = body ?? {};
    const label = roleLabel(role, customRole);
    const text = referenceTextValue(referenceText);
    const displayName = name === undefined ? null : sheetText(name, 120);
    const { bytes, mimeType, fileName } = validateReferenceImageUpload(upload);
    let created;
    try {
      return await this.library(agentId, async client => {
        created = await persistGeneratedArtifact({ agentWorkspaceRoot: this.runtimeRoot, metadata: { kind: 'image', name: fileName, mimeType }, bytes });
        await client.query(`INSERT INTO agent_reference_sheets
          (agent_id,id,role,file_name,mime_type,size_bytes,storage_reference,display_name,custom_role,reference_text)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [agentId, randomUUID(), role, fileName, mimeType, bytes.length, created.storageReference, displayName, label, text]);
      });
    } catch (error) {
      // Reconcile ambiguous COMMIT acknowledgements before unlinking any file.
      if (created) {
        try {
          const retained = await this.pool.query('SELECT 1 FROM agent_reference_sheets WHERE storage_reference=$1', [created.storageReference]);
          if (!retained.rowCount) await this.discard(created.storageReference);
        } catch { this.logger.warn?.('Reference sheet commit outcome could not be reconciled'); }
      }
      throw error;
    }
  }
  async editSheet(agentId, id, body) {
    const keys = Object.keys(body ?? {});
    if (!keys.length || keys.some(k => !['name','role','customRole','referenceText'].includes(k))) fail('reference_sheet_invalid');
    const name = body.name === undefined ? null : sheetText(body.name, 120);
    return this.library(agentId, async client => {
      const { rows: [current] } = await client.query('SELECT role,custom_role,reference_text FROM agent_reference_sheets WHERE agent_id=$1 AND id=$2', [agentId,id]);
      if (!current) fail('reference_sheet_not_found',404);
      const { role = current.role, customRole = role === 'custom' ? current.custom_role : null } = body;
      await client.query(`UPDATE agent_reference_sheets SET role=$3,custom_role=$4,
        display_name=COALESCE($5,display_name),reference_text=$6,updated_at=now() WHERE agent_id=$1 AND id=$2`,
        [agentId,id,role,roleLabel(role,customRole),name,
          body.referenceText === undefined ? current.reference_text : referenceTextValue(body.referenceText)]);
    });
  }
  async setSheetPortrait(agentId, body) {
    const id = body?.portraitSheetId;
    if ((id !== null && (typeof id !== 'string' || !id)) || Object.keys(body).length !== 1) fail('reference_sheet_portrait_invalid');
    return this.library(agentId, async client => {
      await client.query('UPDATE agent_reference_sheets SET settings_portrait=false WHERE agent_id=$1 AND settings_portrait', [agentId]);
      if (id === null) return;
      const result = await client.query('UPDATE agent_reference_sheets SET settings_portrait=true WHERE agent_id=$1 AND id=$2', [agentId,id]);
      if (!result.rowCount) fail('reference_sheet_not_found',404);
    });
  }
  async removeSheet(agentId, id) {
    let removed;
    const library = await this.library(agentId, async client => {
      const result = await client.query('DELETE FROM agent_reference_sheets WHERE agent_id=$1 AND id=$2 RETURNING storage_reference', [agentId,id]);
      if (!result.rowCount) fail('reference_sheet_not_found',404);
      removed = result.rows[0].storage_reference;
    });
    await this.discard(removed);
    return library;
  }
  async setSheetDefaults(agentId, body) {
    const ids = body?.defaultSheetIds;
    if (!Array.isArray(ids) || Object.keys(body).length !== 1 || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length)
      fail('reference_sheet_defaults_invalid');
    return this.library(agentId, async client => {
      await client.query('UPDATE agent_reference_sheets SET default_position=NULL WHERE agent_id=$1 AND default_position IS NOT NULL', [agentId]);
      const result = await client.query(`UPDATE agent_reference_sheets s SET default_position=d.pos
        FROM unnest($2::text[]) WITH ORDINALITY d(id,pos) WHERE s.agent_id=$1 AND s.id=d.id`, [agentId,ids]);
      if (result.rowCount !== ids.length) fail('reference_sheet_defaults_invalid');
    });
  }
  async readSheet(agentId, id, client = null) {
    if (!client) return withPostgresTransaction(this.pool, async connection => {
      await this.requireAgent(agentId, connection, ' FOR SHARE');
      return this.readSheet(agentId, id, connection);
    });
    const { rows } = await client.query(`SELECT ${sheetColumns},s.storage_reference FROM agent_reference_sheets s WHERE agent_id=$1 AND id=$2`, [agentId,id]);
    if (!rows.length) fail('reference_sheet_not_found',404);
    return this.readStored(rows[0], sheetMetadata(rows[0]));
  }
  async listDefaults() {
    const { rows } = await this.pool.query(`SELECT ${sheetColumns},a.name AS agent_name FROM agent_reference_sheets s
      JOIN agents a ON a.id=s.agent_id WHERE default_position IS NOT NULL ORDER BY agent_id,default_position`);
    return rows.map(row => ({ agentId: row.agent_id, agentName: row.agent_name, ...sheetMetadata(row) }));
  }
  async readDefaults(agentId, maxBytes) {
    return withPostgresTransaction(this.pool, async client => {
      await this.requireAgent(agentId, client, ' FOR SHARE');
      const { rows } = await client.query(`SELECT id,size_bytes FROM agent_reference_sheets
        WHERE agent_id=$1 AND default_position IS NOT NULL ORDER BY default_position`, [agentId]);
      if (!rows.length) {
        const legacy = (await client.query('SELECT * FROM agent_reference_images WHERE agent_id=$1', [agentId])).rows[0];
        if (!legacy) fail('agent_reference_image_not_found',404);
        return [await this.readStored(legacy, metadata(legacy))];
      }
      if (rows.reduce((sum,row) => sum + row.size_bytes, 0) > maxBytes) fail('reference_images_too_large',413);
      const saved = [];
      for (const row of rows) saved.push(await this.readSheet(agentId,row.id,client));
      return saved;
    });
  }
  async get(agentId) {
    await this.requireAgent(agentId);
    const result = await this.pool.query('SELECT * FROM agent_reference_images WHERE agent_id=$1', [agentId]);
    return metadata(result.rows[0]);
  }
  async list() {
    const result = await this.pool.query('SELECT i.*,a.name AS agent_name FROM agent_reference_images i JOIN agents a ON a.id=i.agent_id ORDER BY i.agent_id');
    return result.rows.map(row => ({ agentId: row.agent_id, agentName: row.agent_name, ...metadata(row) }));
  }
  async viewShared(attachmentId) {
    if (typeof attachmentId === 'string' && attachmentId.startsWith(SHEET_PREFIX)) {
      const id = attachmentId.slice(SHEET_PREFIX.length);
      const { rows } = await this.pool.query('SELECT agent_id FROM agent_reference_sheets WHERE id=$1', [id]);
      if (!rows.length) fail('reference_sheet_not_found',404);
      const { image, bytes } = await this.readSheet(rows[0].agent_id,id);
      return { id: image.attachmentId, name: image.fileName, type: image.mimeType, size: image.sizeBytes, storedAt: image.updatedAt, kind: 'image', dataUrl: `data:${image.mimeType};base64,${bytes.toString('base64')}` };
    }
    if (typeof attachmentId !== 'string' || !attachmentId.startsWith(REFERENCE_IMAGE_ATTACHMENT_PREFIX)) fail('agent_reference_image_not_found', 404);
    const id = attachmentId.slice(REFERENCE_IMAGE_ATTACHMENT_PREFIX.length);
    const result = await this.pool.query('SELECT agent_id FROM agent_reference_images WHERE id=$1', [id]);
    if (!result.rowCount) fail('agent_reference_image_not_found', 404);
    return this.view(result.rows[0].agent_id, attachmentId);
  }
  async discard(storageReference, { throwOnError = false } = {}) {
    if (!storageReference) return;
    try { await deleteGeneratedArtifact({ agentWorkspaceRoot: this.runtimeRoot, storageReference }); }
    catch (error) { this.logger.warn?.('Agent reference image file cleanup failed'); if (throwOnError) throw error; }
  }
  async put(agentId, body) {
    const { bytes, mimeType, fileName } = validateReferenceImageUpload(body);
    let created, previous;
    try {
      const image = await withPostgresTransaction(this.pool, async client => {
        // Serializes replace/remove/read and agent deletion without allocating a
        // second database connection (also works with max:1 pools).
        await this.requireAgent(agentId, client, ' FOR UPDATE');
        const old = await client.query('SELECT storage_reference FROM agent_reference_images WHERE agent_id=$1', [agentId]);
        previous = old.rows[0]?.storage_reference;
        created = await persistGeneratedArtifact({ agentWorkspaceRoot: this.runtimeRoot, metadata: { kind: 'image', name: fileName, mimeType }, bytes });
        const result = await client.query(`INSERT INTO agent_reference_images(agent_id,id,storage_reference,file_name,mime_type,size_bytes,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,CURRENT_TIMESTAMP)
          ON CONFLICT(agent_id) DO UPDATE SET id=EXCLUDED.id,storage_reference=EXCLUDED.storage_reference,file_name=EXCLUDED.file_name,mime_type=EXCLUDED.mime_type,size_bytes=EXCLUDED.size_bytes,updated_at=EXCLUDED.updated_at RETURNING *`,
        [agentId, randomUUID(), created.storageReference, fileName, mimeType, bytes.length]);
        return metadata(result.rows[0]);
      });
      await this.discard(previous);
      return image;
    } catch (error) {
      if (created) {
        // A lost COMMIT acknowledgement is not proof of rollback. Only remove
        // the new bytes after SQL confirms they are not the current portrait.
        // If reconciliation is unavailable, leave the owned file intact.
        try {
          const retained = await this.pool.query('SELECT 1 FROM agent_reference_images WHERE storage_reference=$1', [created.storageReference]);
          if (!retained.rowCount) await this.discard(created.storageReference);
          else await this.discard(previous);
        } catch { this.logger.warn?.('Agent reference image commit outcome could not be reconciled'); }
      }
      throw error;
    }
  }
  async remove(agentId) {
    const old = await withPostgresTransaction(this.pool, async client => {
      await this.requireAgent(agentId, client, ' FOR UPDATE');
      const result = await client.query('DELETE FROM agent_reference_images WHERE agent_id=$1 RETURNING storage_reference', [agentId]);
      return result.rows[0]?.storage_reference;
    });
    await this.discard(old);
    return null;
  }
  async read(agentId, id = null) {
    return withPostgresTransaction(this.pool, async client => {
      await this.requireAgent(agentId, client, ' FOR SHARE');
      const result = await client.query('SELECT * FROM agent_reference_images WHERE agent_id=$1', [agentId]);
      const row = result.rows[0];
      if (!row || (id !== null && id !== row.id)) fail('agent_reference_image_not_found', 404);
      return this.readStored(row, metadata(row));
    });
  }
  async readStored(row, image) {
    const resolved = await resolveGeneratedArtifact({ agentWorkspaceRoot: this.runtimeRoot, storageReference: row.storage_reference });
    if (!resolved || resolved.stat.size !== row.size_bytes || resolved.stat.size > REFERENCE_IMAGE_MAX_BYTES) fail('agent_reference_image_not_found', 404);
    const handle = await fs.open(resolved.filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== row.size_bytes) fail('agent_reference_image_not_found', 404);
      const bytes = Buffer.alloc(row.size_bytes);
      let offset = 0;
      while (offset < bytes.length) {
        const next = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!next.bytesRead) fail('agent_reference_image_not_found', 404);
        offset += next.bytesRead;
      }
      return { image, bytes };
    } finally { await handle.close(); }
  }
  async operatorLock(client) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('operator-reference-image',0))");
  }
  async getOperator() {
    return operatorMetadata((await this.pool.query("SELECT * FROM operator_reference_images WHERE operator_id='default'")).rows[0]);
  }
  async putOperator(body) {
    const { bytes, mimeType, fileName } = validateReferenceImageUpload(body);
    let created, previous;
    try {
      const image = await withPostgresTransaction(this.pool, async client => {
        await this.operatorLock(client);
        previous = (await client.query("SELECT storage_reference FROM operator_reference_images WHERE operator_id='default'")).rows[0]?.storage_reference;
        created = await persistGeneratedArtifact({ agentWorkspaceRoot: this.runtimeRoot, metadata: { kind: 'image', name: fileName, mimeType }, bytes });
        const result = await client.query(`INSERT INTO operator_reference_images(operator_id,id,storage_reference,file_name,mime_type,size_bytes,updated_at)
          VALUES('default',$1,$2,$3,$4,$5,CURRENT_TIMESTAMP)
          ON CONFLICT(operator_id) DO UPDATE SET id=EXCLUDED.id,storage_reference=EXCLUDED.storage_reference,file_name=EXCLUDED.file_name,mime_type=EXCLUDED.mime_type,size_bytes=EXCLUDED.size_bytes,updated_at=EXCLUDED.updated_at RETURNING *`,
          [randomUUID(), created.storageReference, fileName, mimeType, bytes.length]);
        return operatorMetadata(result.rows[0]);
      });
      await this.discard(previous);
      return image;
    } catch (error) {
      if (created) {
        // A failed COMMIT acknowledgement does not prove rollback.
        try {
          const retained = await this.pool.query('SELECT 1 FROM operator_reference_images WHERE storage_reference=$1', [created.storageReference]);
          if (!retained.rowCount) await this.discard(created.storageReference);
          else await this.discard(previous);
        } catch { this.logger.warn?.('Operator reference image commit outcome could not be reconciled'); }
      }
      throw error;
    }
  }
  async removeOperator() {
    const previous = await withPostgresTransaction(this.pool, async client => {
      await this.operatorLock(client);
      return (await client.query("DELETE FROM operator_reference_images WHERE operator_id='default' RETURNING storage_reference")).rows[0]?.storage_reference;
    });
    await this.discard(previous);
    return null;
  }
  async readOperator(id = null) {
    return withPostgresTransaction(this.pool, async client => {
      await this.operatorLock(client);
      const row = (await client.query("SELECT * FROM operator_reference_images WHERE operator_id='default'")).rows[0];
      if (!row || (id !== null && id !== row.id)) fail('operator_reference_image_not_found', 404);
      return this.readStored(row, operatorMetadata(row));
    });
  }
  async viewOperator(attachmentId) {
    if (typeof attachmentId !== 'string' || !attachmentId.startsWith(OPERATOR_REFERENCE_IMAGE_ATTACHMENT_PREFIX)) fail('operator_reference_image_not_found', 404);
    const { image, bytes } = await this.readOperator(attachmentId.slice(OPERATOR_REFERENCE_IMAGE_ATTACHMENT_PREFIX.length));
    return { id: image.attachmentId, name: image.fileName, type: image.mimeType, size: image.sizeBytes, storedAt: image.updatedAt, kind: 'image', dataUrl: `data:${image.mimeType};base64,${bytes.toString('base64')}` };
  }
  async modLock(client, modId, key) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['mod-reference-image', modId, key])]);
  }
  async getMod(modId, key) {
    modTarget(modId, key);
    const result = await this.pool.query('SELECT * FROM mod_reference_images WHERE mod_id=$1 AND image_key=$2', [modId, key]);
    return modMetadata(result.rows[0]);
  }
  async putMod(modId, key, body) {
    modTarget(modId, key);
    const { bytes, mimeType, fileName } = validateReferenceImageUpload(body);
    let created, previous;
    try {
      const image = await withPostgresTransaction(this.pool, async client => {
        await this.modLock(client, modId, key);
        previous = (await client.query('SELECT storage_reference FROM mod_reference_images WHERE mod_id=$1 AND image_key=$2', [modId, key])).rows[0]?.storage_reference;
        created = await persistGeneratedArtifact({ agentWorkspaceRoot: this.runtimeRoot, metadata: { kind: 'image', name: fileName, mimeType }, bytes });
        const result = await client.query(`INSERT INTO mod_reference_images(mod_id,image_key,id,storage_reference,file_name,mime_type,size_bytes,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP)
          ON CONFLICT(mod_id,image_key) DO UPDATE SET id=EXCLUDED.id,storage_reference=EXCLUDED.storage_reference,file_name=EXCLUDED.file_name,mime_type=EXCLUDED.mime_type,size_bytes=EXCLUDED.size_bytes,updated_at=EXCLUDED.updated_at RETURNING *`,
          [modId, key, randomUUID(), created.storageReference, fileName, mimeType, bytes.length]);
        return modMetadata(result.rows[0]);
      });
      await this.discard(previous);
      return image;
    } catch (error) {
      if (created) {
        try {
          const retained = await this.pool.query('SELECT 1 FROM mod_reference_images WHERE storage_reference=$1', [created.storageReference]);
          if (!retained.rowCount) await this.discard(created.storageReference);
          else await this.discard(previous);
        } catch { this.logger.warn?.('Mod reference image commit outcome could not be reconciled'); }
      }
      throw error;
    }
  }
  async removeMod(modId, key) {
    modTarget(modId, key);
    const previous = await withPostgresTransaction(this.pool, async client => {
      await this.modLock(client, modId, key);
      return (await client.query('DELETE FROM mod_reference_images WHERE mod_id=$1 AND image_key=$2 RETURNING storage_reference', [modId, key])).rows[0]?.storage_reference;
    });
    await this.discard(previous);
    return null;
  }
  async readMod(modId, key, id = null) {
    modTarget(modId, key);
    return withPostgresTransaction(this.pool, async client => {
      await this.modLock(client, modId, key);
      const row = (await client.query('SELECT * FROM mod_reference_images WHERE mod_id=$1 AND image_key=$2', [modId, key])).rows[0];
      if (!row || (id !== null && id !== row.id)) fail('mod_reference_image_not_found', 404);
      return this.readStored(row, modMetadata(row));
    });
  }
  async view(agentId, attachmentId) {
    const id = attachmentId.slice(REFERENCE_IMAGE_ATTACHMENT_PREFIX.length);
    const { image, bytes } = await this.read(agentId, id);
    return { id: image.attachmentId, name: image.fileName, type: image.mimeType, size: image.sizeBytes, storedAt: image.updatedAt, kind: 'image', dataUrl: `data:${image.mimeType};base64,${bytes.toString('base64')}` };
  }
}
