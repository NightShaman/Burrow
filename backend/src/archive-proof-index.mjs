import { subagentDatabase } from './postgres-subagent-store.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { archiveReadCheckpoint } from './archive-read-scope.mjs';
import { __subagentStore__, subagentVisibilitySummary } from './subagent-store.mjs';

// One foreground Archive reader, no detached rebuilds. Only identity, order,
// membership and fingerprints survive a request. Eviction invalidates cursors.
const roots = new Map();
const MAX_ROOTS = 16, ROOT_BUDGET = 4 * 1024 * 1024, FILE_LIMIT = 512 * 1024;
const key = (session, run) => createHash('sha256').update(JSON.stringify([session, run])).digest('hex');
const empty = () => ({ ids: new Set(), children: [], checks: [], events: [] });
const order = (a,b) => b.updated.localeCompare(a.updated) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
function insert(rows, item, compare = order) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(rows[mid], item) < 0) lo = mid + 1;
    else hi = mid;
  }
  rows.splice(lo, 0, item);
}
async function revision(dir,options) {
  const db = subagentDatabase(path.dirname(dir));
  if (db) return db.generation(options);
  try {
    const s = await fs.lstat(dir, { bigint:true });
    if (!s.isDirectory()) throw new Error('archive_child_root_invalid');
    return `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}`;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function load(root, id, options) {
  archiveReadCheckpoint(options);
  const db = subagentDatabase(path.dirname(root));
  if (db) {
    const record = await db.record(id, FILE_LIMIT, options);
    archiveReadCheckpoint(options);
    if (record?.id !== id) return null;
    return {record, digest:createHash('sha256').update(JSON.stringify(record)).digest('hex')};
  }
  const dir = path.join(root, id);
  const file = path.join(dir, 'subagent.json');
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return null;
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > FILE_LIMIT) return null;
    // The writer replaces whole files. Pin the checked inode before reading
    // so replacement by a larger report cannot bypass the file budget.
    const handle = await fs.open(file, 'r');
    let data;
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size > FILE_LIMIT) return null;
      data = await fs.readFile(handle, { signal: options.signal });
    } finally { await handle.close(); }
    archiveReadCheckpoint(options);
    if (data.length > FILE_LIMIT) return null;
    const record = JSON.parse(data.toString());
    if (record?.id !== id) return null;
    return { record, digest: createHash('sha256').update(data).digest('hex') };
  } catch (error) {
    archiveReadCheckpoint(options);
    if (['ENOENT','EACCES','ENOTDIR'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}
async function discard(index) {
  clearTimeout(index.expiry);
  if (roots.get(index.name) === index) roots.delete(index.name);
  await index.reader?.close();
  index.reader = null;
}
function add(index, value, agentId, verify) {
  const record = value?.record, owner = record?.owner;
  if (!owner) { index.partial = true; return; }
  if (owner.agentId != null && owner.agentId !== agentId) return;
  if (typeof owner.parentRunId !== 'string' || !owner.parentRunId || typeof owner.sessionId !== 'string' || !owner.sessionId) { index.partial = true; return; }
  const occurrence = key(owner.sessionId, owner.parentRunId);
  const group = index.groups.get(occurrence) || empty();
  const visible = subagentVisibilitySummary(record);
  const updated = String(visible.updatedAt || '');
  const ts = String((visible.final && visible.updatedAt) || visible.createdAt || '');
  if (updated.length > 64 || ts.length > 64 || group.ids.has(record.id)) { index.partial = true; return; }
  // Conservative allocation charge includes maps, three order vectors and strings.
  index.remaining -= 1024 + 2 * record.id.length + (group.ids.size ? 0 : 1024);
  if (index.remaining < 0) { index.partial = true; return; }
  const item = { id: record.id, updated, ts, digest: value.digest };
  group.ids.add(item.id);
  insert(group.children, item);
  insert(group.events, item, (a,b) => a.ts.localeCompare(b.ts) || order(a,b));
  if (verify(record)) insert(group.checks, item);
  index.groups.set(occurrence, group);
}
export async function proofIndex(dataRoot, agentId, options, verify, budget = { left:64 }) {
  archiveReadCheckpoint(options);
  const unavailable = { state:'partial', complete:false, revision:'missing', get:empty, validate:async () => {} };
  if (!dataRoot) return unavailable;
  const root = __subagentStore__.subagentRoot(dataRoot);
  const name = JSON.stringify([root, agentId]);
  const generation = await revision(root,options);
  let index = roots.get(name);
  if (index?.busy) return unavailable;
  clearTimeout(index?.expiry);
  if (index && index.generation !== generation) { await discard(index); index = null; }
  if (!generation) return { ...unavailable, state:'ready', complete:true, revision:'empty' };
  if (!index) {
    if (roots.size >= MAX_ROOTS) {
      const victim = [...roots.values()].find(item => !item.busy);
      if (!victim) return unavailable;
      await discard(victim);
    }
    index = { name, generation, revision:randomUUID(), remaining:ROOT_BUDGET, groups:new Map(), done:false };
  }
  roots.delete(name);
  roots.set(name,index);
  index.busy = true;
  try {
    if (!index.done && budget.left > 0) {
      index.reader ??= subagentDatabase(dataRoot)?.reader() ?? await fs.opendir(root, { bufferSize: 8 });
      while (budget.left > 0) {
        archiveReadCheckpoint(options);
        const entry = await (index.reader.readPageEntry?.(options) ?? index.reader.read());
        if (!entry || index.remaining < 0) {
          await index.reader.close(); index.reader = null; index.done = true; break;
        }
        budget.left--;
        if (budget.left % 8 === 0) await yieldTurn();
        if (!entry.isDirectory()) { if (entry.isSymbolicLink()) index.partial = true; continue; }
        if (__subagentStore__.safeId(entry.name) !== entry.name) { index.partial = true; continue; }
        add(index, await load(root, entry.name, options), agentId, verify);
      }
    }
    const validate = async () => {
      archiveReadCheckpoint(options);
      if (await revision(root,options) !== generation) throw new Error('archive_cursor_invalid');
    };
    await validate();
    const state = !index.done ? 'building' : index.partial ? 'partial' : 'ready';
    return { state, complete:state === 'ready', revision:index.revision, validate,
      get: (session,run) => index.done && index.groups.get(key(session,run)) || empty(),
      async read(item) {
        const value = await load(root, item.id, options);
        if (value?.digest !== item.digest) { await discard(index); throw new Error('archive_cursor_invalid'); }
        return value.record;
      } };
  } catch (error) { await discard(index); throw error; }
  finally {
    index.busy = false;
    // Abandoned cursorless builds must not pin open directory descriptors.
    if (index.reader) index.expiry = setTimeout(() => {
      void discard(index).catch(() => {});
    }, 60_000).unref();
  }
}
