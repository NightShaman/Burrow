import { groupEntryVisible, groupEraRanges, readGroupMessageTail } from './group-era-visibility.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { conversationAuthority } from './conversation-authority.mjs';

const ID = /^[a-zA-Z0-9._-]{1,96}$/;
const safe = (value, field) => {
  const id = String(value || '').trim();
  if (!ID.test(id) || id === '.' || id === '..') throw new Error(`${field}_invalid`);
  return id;
};
// Process-local display invalidations; payloads never contain room/runtime data.
const channelObservers = new Map();
export function subscribeGroupChannelChanges({ rootDir, channelId }, listener) {
  const key = admissionKey(path.resolve(rootDir), channelId);
  const listeners = channelObservers.get(key) || new Set();
  listeners.add(listener);
  channelObservers.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) channelObservers.delete(key);
  };
}
export function notifyGroupChannelChange({ rootDir, channelId }) {
  const listeners = channelObservers.get(admissionKey(path.resolve(rootDir), channelId));
  for (const listener of listeners || []) {
    try { listener(); } catch { /* Display observers must not fail mutations. */ }
  }
}
const metadataStores = new Map();
export async function configureGroupChannelStore({ rootDir, store, importLegacy = true }) {
  if (!rootDir || !store) throw new Error('group_channel_store_required');
  if (importLegacy) await store.importLegacy(rootDir);
  metadataStores.set(path.resolve(rootDir), store);
}
function metadataStore(rootDir) {
  const store = metadataStores.get(path.resolve(rootDir));
  if (!store) throw new Error('group_channel_store_required');
  return store;
}
const admissionKey = (rootDir, id) => path.join(rootDir, 'group-channels', safe(id, 'group_channel_id'));
const now = () => new Date().toISOString();

// One process owns group metadata and run admission. Hold this same gate from
// existence check through append/admission, and through cancellation + deletion.
const channelOperations = new Map();
export async function withGroupChannelAdmission({ rootDir, channelId }, operation) {
  const key = admissionKey(path.resolve(rootDir), channelId);
  const previous = channelOperations.get(key) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => operation({
    appendTurn: (turn) => appendTurnUnlocked({ ...turn, rootDir, channelId }),
  }));
  channelOperations.set(key, pending);
  try { return await pending; }
  finally { if (channelOperations.get(key) === pending) channelOperations.delete(key); }
}

export function assertRoomGeneration(channel, expectedGeneration) {
  if ((channel.generation ?? '0') !== expectedGeneration) throw Object.assign(new Error('group_session_changed'), { statusCode: 409 });
}

export async function resetGroupChannel({rootDir, channelId, expectedGeneration, groupChannelRuns = new Map()}) {
  const id = safe(channelId, 'group_channel_id');
  return withGroupChannelAdmission({rootDir, channelId:id}, async () => {
    const channel = await readGroupChannel({rootDir,id});
    if (!channel) throw Object.assign(new Error('group_channel_not_found'), {statusCode:404});
    assertRoomGeneration(channel, expectedGeneration);
    const result = await metadataStore(rootDir).reset(id, randomUUID());
    for (const [key,run] of groupChannelRuns) {
      if (run.channelId !== id) continue;
      run.cancelled = true;
      run.reason = 'group_session_changed';
      run.controller.abort(new Error(run.reason));
      groupChannelRuns.delete(key);
    }
    notifyGroupChannelChange({rootDir,channelId:id});
    return result;
  });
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
    const deleted = await metadataStore(rootDir).delete(id);
    if (deleted) notifyGroupChannelChange({ rootDir, channelId: id });
    return deleted;
  });
}

export async function updateGroupChannelTimestamp(rootDir, channelId, ts) {
  await metadataStore(rootDir).touch(safe(channelId, 'group_channel_id'), ts);
  notifyGroupChannelChange({ rootDir, channelId });
}

export async function renameGroupChannel({ rootDir, channelId, name }) {
  const id = safe(channelId, 'group_channel_id');
  return withGroupChannelAdmission({ rootDir, channelId: id }, async () => {
    const channel = await metadataStore(rootDir).rename(id, name);
    if (channel) notifyGroupChannelChange({ rootDir, channelId: id });
    return channel;
  });
}

export async function addGroupChannelParticipants({ rootDir, channelId, participantAgentIds } = {}) {
  const participants = participantAgentIds.map(id => safe(id, 'group_participant_agent_id'));
  const channel = await metadataStore(rootDir).addParticipants(safe(channelId, 'group_channel_id'), participants);
  if (channel) notifyGroupChannelChange({ rootDir, channelId });
  return channel;
}

export async function createGroupChannel({ rootDir, id = null, name = '', participantAgentIds = [] } = {}) {
  if (!rootDir) throw new Error('rootDir_required');
  const channelId = safe(id || `group-${randomUUID()}`, 'group_channel_id');
  const participants = [...new Set((participantAgentIds || []).map((agentId) => safe(agentId, 'group_participant_agent_id')))];
  if (!participants.length) throw new Error('group_participants_required');
  const createdAt = now();
  const channel = { id: channelId, name: String(name || '').trim().slice(0, 240) || channelId, participantAgentIds: participants, createdAt, updatedAt: createdAt };
  return metadataStore(rootDir).insert(channel);
}

export async function readGroupChannel({ rootDir, id, signal, deadline } = {}) {
  signal?.throwIfAborted();
  const channel = await metadataStore(rootDir).read(safe(id, 'group_channel_id'), { signal, deadline });
  signal?.throwIfAborted();
  return channel;
}

export async function listGroupChannelActivity({ rootDir }) {
  return metadataStore(rootDir).listActivity();
}

export async function listGroupChannels({ rootDir, signal, deadline } = {}) {
  signal?.throwIfAborted();
  const channels = await metadataStore(rootDir).list({ signal, deadline });
  signal?.throwIfAborted();
  return channels;
}

export async function appendGroupChannelTurn(options = {}) {
  return withGroupChannelAdmission(options, ({ appendTurn }) => appendTurn(options));
}

async function appendTurnUnlocked({ rootDir, conversationStore = null, channelId, expectedGeneration = '0', role, content, runId = null, metadata = {}, idempotencyKey = null, updateChannelMetadata = true } = {}) {
  const channel = await readGroupChannel({ rootDir, id: channelId });
  if (!channel) throw new Error('group_channel_not_found');
  if (!conversationStore) throw new Error('conversation_store_required');
  assertRoomGeneration(channel, expectedGeneration);
  const entry = await conversationAuthority({ store: conversationStore, agentId: 'group-channel' }).append({ sessionId: channelId, type: 'message', role, content, runId, metadata: { kind: 'group-channel', channelId, ...metadata }, visibility: 'chat', entersPrompt: false }, { idempotencyKey });
  // Transactional callers notify only after their transaction commits.
  if (!updateChannelMetadata) return { ...entry, persistence: { message: 'pending_transaction', metadata: 'deferred' } };
  try {
    await updateGroupChannelTimestamp(rootDir, channelId, entry.ts);
    return { ...entry, persistence: { message: 'persisted', metadata: 'updated' } };
  } catch (error) {
    notifyGroupChannelChange({ rootDir, channelId });
    // Never report a committed message as an append failure (callers may retry it).
    return { ...entry, persistence: { message: 'persisted', metadata: 'failed', error: String(error?.message || error) } };
  }
}

export async function readGroupChannelTurns({ rootDir, conversationStore = null, channelId, limit = 200, before = null,
  includeDisplayActivity = false, viewerAgentId, roomRanges, signal } = {}) {
  const channel = await readGroupChannel({ rootDir, id: channelId });
  if (!channel) return null;
  if (!conversationStore) throw new Error('conversation_store_required');
  const ranges = roomRanges === undefined ? await groupEraRanges(conversationStore, viewerAgentId) : roomRanges;
  // Activity is for operator hydration. Shared tool reads and model context
  // receive transcript content without progress, minion outcomes or diagnostics.
  const project = turns => includeDisplayActivity ? turns : turns.map(turn => {
    const metadata = { ...turn.metadata };
    delete metadata.activity;
    delete metadata.progress;
    delete metadata.modelFailure;
    delete metadata.modelRecovery;
    return { ...turn, metadata };
  });
  if (typeof conversationStore.readMessageTail === 'function') {
    const page = await readGroupMessageTail(conversationStore, { channelId, ranges, limit, before, signal });
    return { channel, turns: project(page.entries), olderCursor: page.olderCursor };
  }
  // Compatibility for injected stores: page the authority rather than silently returning an old prefix.
  const authority = conversationAuthority({ store: conversationStore, agentId: 'group-channel' });
  const initial = await authority.entries(channelId, { limit: 256 });
  const entries = (initial.some(entry => entry.sequence != null) ? await authority.entriesAll(channelId) : initial)
    .filter(entry => entry.type === 'message' && groupEntryVisible(entry, ranges) && (before == null || BigInt(entry.sequence) < BigInt(before)));
  const size = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 200)));
  const turns = entries.slice(-size);
  return { channel, turns: project(turns), olderCursor: entries.length > size ? String(turns[0].sequence) : null };
}
