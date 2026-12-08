import { PostgresSessionStore } from './postgres-session-store.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { normalizePostgresPool, withPostgresTransaction } from './postgres-foundation.mjs';
import { withArchiveRead } from './postgres-archive-read.mjs';

export const POSTGRES_GROUP_CHANNEL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_channels (
 id TEXT PRIMARY KEY,
 name TEXT NOT NULL,
 participant_agent_ids TEXT[] NOT NULL,
 created_at TIMESTAMPTZ NOT NULL,
 updated_at TIMESTAMPTZ NOT NULL,
 deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS group_channel_legacy_import (
 singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
 completed_at TIMESTAMPTZ
);
INSERT INTO group_channel_legacy_import(singleton) VALUES(TRUE) ON CONFLICT DO NOTHING;
`;
const project = row => row ? { id: row.id, name: row.name, participantAgentIds: row.participant_agent_ids, createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() } : null;
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,96}$/.test(value) && value !== '.' && value !== '..';
function validateLegacy(channel, id) {
  if (!validId(id) || channel?.id !== id || typeof channel.name !== 'string' || !Array.isArray(channel.participantAgentIds) || !channel.participantAgentIds.length || !channel.participantAgentIds.every(validId) || ![channel.createdAt, channel.updatedAt].every(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))) throw new Error(`group_channel_legacy_invalid:${id}`);
  return channel;
}

/** Metadata only. No agent FK: legacy membership survives agent removal. IDs are
 * database-wide, matching the single runtime ownership convention. Tombstones
 * permanently fence imports and accidental reuse of deleted transcript IDs. */
export class PostgresGroupChannelStore {
  constructor({ pool } = {}) { this.pool = normalizePostgresPool(pool); }
  async importLegacy(rootDir) {
    // Database-wide checkpoint matches single runtime ownership of metadata.
    // Lock before inspecting sources: concurrent configure calls must recheck
    // completion after the first importer commits (or retry after its rollback).
    await withPostgresTransaction(this.pool, async client => {
      const { rows } = await client.query('SELECT completed_at FROM group_channel_legacy_import WHERE singleton=TRUE FOR UPDATE');
      if (rows[0].completed_at !== null) return;
      const root = path.join(rootDir, 'group-channels');
      let entries;
      try { entries = await fs.readdir(root, { withFileTypes: true }); }
      catch (error) { if (error.code !== 'ENOENT') throw error; entries = []; }
      const channels = [];
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        if (!validId(entry.name)) throw new Error('group_channel_legacy_id_invalid');
        const file = path.join(root, entry.name, 'channel.json');
        let stat;
        try { stat = await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!stat.isFile()) throw new Error('group_channel_legacy_file_invalid');
        channels.push(validateLegacy(JSON.parse(await fs.readFile(file, 'utf8')), entry.name));
      }
      // Retain sources for recovery, but commit the entire batch and checkpoint
      // together, including an absent/empty root. Files cease to be authority.
      for (const channel of channels) await this.insert(channel, client, true);
      await client.query('UPDATE group_channel_legacy_import SET completed_at=CURRENT_TIMESTAMP WHERE singleton=TRUE');
    });
  }

  async insert(channel, client = this.pool, importing = false) {
    const result = await client.query(`INSERT INTO group_channels(id,name,participant_agent_ids,created_at,updated_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING RETURNING *`, [channel.id, channel.name, channel.participantAgentIds, channel.createdAt, channel.updatedAt]);
    if (!result.rowCount && !importing) throw new Error('group_channel_exists');
    return project(result.rows[0]);
  }
  async read(id, { signal, deadline } = {}) {
    const read = async client => project((await client.query('SELECT * FROM group_channels WHERE id=$1 AND deleted_at IS NULL', [id])).rows[0]);
    return signal || deadline !== undefined ? withArchiveRead(this.pool, read, { signal, deadline }) : read(this.pool);
  }
  async list({ signal, deadline } = {}) {
    const read = async client => (await client.query('SELECT * FROM group_channels WHERE deleted_at IS NULL ORDER BY updated_at DESC,id')).rows.map(project);
    return signal || deadline !== undefined ? withArchiveRead(this.pool, read, { signal, deadline }) : read(this.pool);
  }
  async touch(id, ts) {
    const result = await this.pool.query('UPDATE group_channels SET updated_at=GREATEST(updated_at,$2::timestamptz) WHERE id=$1 AND deleted_at IS NULL', [id, ts]);
    if (!result.rowCount) throw new Error('group_channel_not_found');
  }
  async addParticipants(id, participants) {
    const result = await this.pool.query(`UPDATE group_channels SET
      participant_agent_ids = ARRAY(SELECT value FROM unnest(participant_agent_ids || $2::text[]) WITH ORDINALITY AS p(value, position) GROUP BY value ORDER BY min(position)),
      updated_at = CASE WHEN participant_agent_ids @> $2::text[] THEN updated_at ELSE GREATEST(updated_at,CURRENT_TIMESTAMP) END
      WHERE id=$1 AND deleted_at IS NULL RETURNING *`, [id, participants]);
    if (!result.rowCount) throw new Error('group_channel_not_found');
    return project(result.rows[0]);
  }
  async delete(id) {
    return withPostgresTransaction(this.pool, async client => {
      const result = await client.query('UPDATE group_channels SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1 AND deleted_at IS NULL RETURNING id', [id]);
      if (!result.rowCount) return false;
      // The conversation owner deletes its display transcript in our transaction.
      await new PostgresSessionStore({ pool: client }).deleteGroupChannelTranscript({ channelId: id });
      return true;
    });
  }
}
