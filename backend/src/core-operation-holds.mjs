import fs from 'node:fs';
import path from 'node:path';

const FIELDS = ['modId', 'controllerInstanceId', 'requestId', 'operationId', 'targetId', 'kind', 'tool'];
const UUID = /^[a-f0-9-]{36}$/;
const RECORD = /^[a-f0-9-]{36}\.json$/;

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function coreOperationIdentity(value) {
  const record = Object.fromEntries(FIELDS.map(key => [key, value?.[key]]));
  if (FIELDS.some(key => typeof record[key] !== 'string' || !record[key])
    || !UUID.test(record.requestId) || !UUID.test(record.controllerInstanceId)
    || !['process', 'filesystem'].includes(record.kind)) throw new Error('core_operation_hold_invalid');
  return record;
}

// Core-owned, identity-only crash records. Synchronous I/O keeps persistence
// in the same admission turn as the host's busy check and IPC send.
export function openCoreOperationHolds(runtimeRoot) {
  const root = path.join(runtimeRoot, '.core-operation-holds');
  try { fs.mkdirSync(root, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!fs.lstatSync(root).isDirectory()) throw new Error('core_operation_hold_invalid');
  syncDirectory(runtimeRoot);
  const records = new Map();
  for (const file of fs.readdirSync(root, { withFileTypes: true })) {
    // Unpublished temporary records cannot have reached dispatch.
    if (/^[a-f0-9-]{36}\.tmp$/.test(file.name) && file.isFile()) continue;
    if (!RECORD.test(file.name) || !file.isFile()) throw new Error('core_operation_hold_invalid');
    const stored = JSON.parse(fs.readFileSync(path.join(root, file.name), 'utf8'));
    const record = coreOperationIdentity(stored);
    if (stored.version !== 1 || file.name !== `${record.requestId}.json`) throw new Error('core_operation_hold_invalid');
    records.set(record.requestId, record);
  }
  const restored = [...records.keys()];
  const hasOperation = (modId, operationId, targetId) => [...records.values()].some(record => record.modId === modId && record.operationId === operationId && record.targetId === targetId);
  return Object.freeze({
    hasMod: modId => [...records.values()].some(record => record.modId === modId),
    hasOperation,
    restoredForMod: modId => restored.map(key => records.get(key)).filter(record => record?.modId === modId).map(record => ({ ...record })),
    persist(value) {
      const record = coreOperationIdentity(value);
      if (records.has(record.requestId) || hasOperation(record.modId, record.operationId, record.targetId)) throw new Error('core_operation_hold_conflict');
      const tmp = path.join(root, `${record.requestId}.tmp`);
      const file = path.join(root, `${record.requestId}.json`);
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ version: 1, ...record })); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      // Keep an in-memory hold even if the directory sync is ambiguous.
      records.set(record.requestId, record);
      syncDirectory(root);
    },
    clearTerminal(evidence) {
      const record = records.get(evidence?.requestId);
      if (!record || !FIELDS.every(key => record[key] === evidence[key])
        || !['terminal', 'not-started'].includes(evidence.state)) return false;
      try { fs.unlinkSync(path.join(root, `${record.requestId}.json`)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      syncDirectory(root);
      records.delete(record.requestId);
      return true;
    },
  });
}
