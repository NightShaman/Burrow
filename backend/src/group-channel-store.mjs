import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { conversationAuthority } from './conversation-authority.mjs';

const ID = /^[a-zA-Z0-9._-]{1,96}$/;
const safe = (value, field) => {
  const id = String(value || '').trim();
  if (!ID.test(id) || id === '.' || id === '..') throw new Error(`${field}_invalid`);
  return id;
};
const channelsRoot = (rootDir) => path.join(rootDir, 'group-channels');
const channelDir = (rootDir, id) => path.join(channelsRoot(rootDir), safe(id, 'group_channel_id'));
const metaFile = (rootDir, id) => path.join(channelDir(rootDir, id), 'channel.json');
const now = () => new Date().toISOString();

// One process owns group metadata and run admission. Hold this same gate from
// existence check through append/admission, and through cancellation + deletion.
const channelOperations = new Map();
export async function withGroupChannelAdmission({ rootDir, channelId }, operation) {
  const key = metaFile(path.resolve(rootDir), channelId);
  const previous = channelOperations.get(key) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => operation({
    appendTurn: (turn) => appendTurnUnlocked({ ...turn, rootDir, channelId }),
  }));
  channelOperations.set(key, pending);
  try { return await pending; }
  finally { if (channelOperations.get(key) === pending) channelOperations.delete(key); }
}

export async function deleteGroupChannel({ rootDir, conversationStore, channelId, groupChannelRuns = new Map() } = {}) {
  // Validate before any cancellation or filesystem/database mutation.
  const id = safe(channelId, 'group_channel_id');
  return withGroupChannelAdmission({ rootDir, channelId: id }, async () => {
    if (!await readGroupChannel({ rootDir, id })) return false;
    if (typeof conversationStore?.deleteGroupChannelTranscript !== 'function') throw new Error('conversation_store_required');
    for (const run of groupChannelRuns.values()) {
      if (run.channelId !== id) continue;
      run.cancelled = true;
      run.reason = 'group_channel_deleted';
      run.controller.abort(new Error(run.reason));
    }
    // Delete only the display transcript identity, never participant/individual
    // sessions. On database failure leave metadata in place so deletion is retryable.
    await conversationStore.deleteGroupChannelTranscript({ channelId: id });
    await fs.rm(channelDir(rootDir, id), { recursive: true, force: true });
    return true;
  });
}

const metadataWrites = new Map();
async function atomicMetadata(file, channel) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(channel, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
}
async function updateGroupChannelMetadata(rootDir, channelId, update) {
  const file = metaFile(rootDir, channelId);
  const previous = metadataWrites.get(file) || Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    const channel = await readGroupChannel({ rootDir, id: channelId });
    if (!channel) throw new Error('group_channel_not_found');
    await update(channel);
    await atomicMetadata(file, channel);
    return channel;
  });
  metadataWrites.set(file, pending);
  try { return await pending; } finally { if (metadataWrites.get(file) === pending) metadataWrites.delete(file); }
}

export async function updateGroupChannelTimestamp(rootDir, channelId, ts) {
  await updateGroupChannelMetadata(rootDir, channelId, channel => {
    channel.updatedAt = String(channel.updatedAt) > String(ts) ? channel.updatedAt : ts;
  });
}

// Caller holds the room admission gate, shared with send/read/delete. Serialize
// metadata writes with transcript timestamp updates too, so neither loses fields.
export async function addGroupChannelParticipants({ rootDir, channelId, participantAgentIds } = {}) {
  const participants = participantAgentIds.map(id => safe(id, 'group_participant_agent_id'));
  return updateGroupChannelMetadata(rootDir, channelId, channel => {
    const merged = [...new Set([...channel.participantAgentIds, ...participants])];
    if (merged.length !== channel.participantAgentIds.length) {
      channel.participantAgentIds = merged;
      const ts = now();
      channel.updatedAt = String(channel.updatedAt) > ts ? channel.updatedAt : ts;
    }
  });
}

export async function createGroupChannel({ rootDir, id = null, name = '', participantAgentIds = [] } = {}) {
  if (!rootDir) throw new Error('rootDir_required');
  const channelId = safe(id || `group-${randomUUID()}`, 'group_channel_id');
  const participants = [...new Set((participantAgentIds || []).map((agentId) => safe(agentId, 'group_participant_agent_id')))];
  if (!participants.length) throw new Error('group_participants_required');
  const dir = channelDir(rootDir, channelId);
  await fs.mkdir(channelsRoot(rootDir), { recursive: true });
  await fs.mkdir(dir, { recursive: false }).catch((error) => { if (error?.code === 'EEXIST') throw new Error('group_channel_exists'); throw error; });
  const createdAt = now();
  const channel = { id: channelId, name: String(name || '').trim().slice(0, 240) || channelId, participantAgentIds: participants, createdAt, updatedAt: createdAt };
  await atomicMetadata(metaFile(rootDir, channelId), channel);
  return channel;
}

export async function readGroupChannel({ rootDir, id, signal } = {}) {
  try { return JSON.parse(await fs.readFile(metaFile(rootDir, id), { encoding: 'utf8', signal: signal ?? undefined })); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

export async function listGroupChannels({ rootDir, signal } = {}) {
  signal?.throwIfAborted();
  let entries = [];
  try { entries = await fs.readdir(channelsRoot(rootDir), { withFileTypes: true }); } catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
  const channels = (await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) => readGroupChannel({ rootDir, id: entry.name, signal })))).filter(Boolean);
  return channels.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export async function appendGroupChannelTurn(options = {}) {
  return withGroupChannelAdmission(options, ({ appendTurn }) => appendTurn(options));
}

async function appendTurnUnlocked({ rootDir, conversationStore = null, channelId, role, content, runId = null, metadata = {}, idempotencyKey = null, updateChannelMetadata = true } = {}) {
  const channel = await readGroupChannel({ rootDir, id: channelId });
  if (!channel) throw new Error('group_channel_not_found');
  if (!conversationStore) throw new Error('conversation_store_required');
  const entry = await conversationAuthority({ store: conversationStore, agentId: 'group-channel' }).append({ sessionId: channelId, type: 'message', role, content, runId, metadata: { kind: 'group-channel', channelId, ...metadata }, visibility: 'chat', entersPrompt: false }, { idempotencyKey });
  if (!updateChannelMetadata) return { ...entry, persistence: { message: 'pending_transaction', metadata: 'deferred' } };
  try {
    await updateGroupChannelTimestamp(rootDir, channelId, entry.ts);
    return { ...entry, persistence: { message: 'persisted', metadata: 'updated' } };
  } catch (error) {
    // Never report a committed message as an append failure (callers may retry it).
    return { ...entry, persistence: { message: 'persisted', metadata: 'failed', error: String(error?.message || error) } };
  }
}

export async function readGroupChannelTurns({ rootDir, conversationStore = null, channelId, limit = 200, before = null } = {}) {
  const channel = await readGroupChannel({ rootDir, id: channelId });
  if (!channel) return null;
  if (!conversationStore) throw new Error('conversation_store_required');
  if (typeof conversationStore.readMessageTail === 'function') {
    const page = await conversationStore.readMessageTail({ agentId: 'group-channel', sessionId: channelId, limit, before });
    return { channel, turns: page.entries, olderCursor: page.olderCursor };
  }
  // Compatibility for injected stores: page the authority rather than silently returning an old prefix.
  const authority = conversationAuthority({ store: conversationStore, agentId: 'group-channel' });
  const initial = await authority.entries(channelId, { limit: 256 });
  const entries = (initial.some(entry => entry.sequence != null) ? await authority.entriesAll(channelId) : initial)
    .filter(entry => entry.type === 'message' && (before == null || BigInt(entry.sequence) < BigInt(before)));
  const size = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 200)));
  const turns = entries.slice(-size);
  return { channel, turns, olderCursor: entries.length > size ? String(turns[0].sequence) : null };
}
