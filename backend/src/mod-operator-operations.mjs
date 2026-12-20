import { setImmediate } from 'node:timers/promises';

// Browser receipts, not the durable Mod capability queue. Never replay an
// operator install (including execution-provider approval) across restarts.
const reconnectWindow = 24 * 60 * 60 * 1000;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const publicErrors = new Set([
  'mod_source_conflict', 'mod_source_unbound', 'mod_source_binding_unavailable',
  'mod_source_not_resolved', 'mod_version_unavailable', 'mod_install_in_progress',
  'mod_source_authentication_failed', 'mod_source_timeout', 'mod_source_git_failed',
  'mod_archive_resources_exceeded', 'mod_archive_resources_unavailable',
  'mod_core_incompatible', 'mod_manifest_id_mismatch', 'mod_manifest_invalid',
]);

export function createOperatorOperations({ validModId, validVersion }) {
  const receipts = new Map();
  const pending = new Set();
  let closed = false;
  const snapshot = entry => ({ ...entry.operation, ...entry.progress });

  async function run(entry, distribution) {
    await setImmediate(); // Admission is independent of the HTTP connection.
    const { operation, version } = entry;
    const { kind, modId } = operation;
    operation.status = 'running';
    entry.progress = { phase: 'preparing', currentModId: modId };
    try {
      const value = kind === 'refresh'
        ? await distribution.refresh({ observe: progress => { entry.progress = progress; } })
        : await distribution.install(modId, version, { operatorInitiated: true, progress: entry.progress });
      if (value?.ok !== true) throw new Error('mod_management_failed');
      operation.restartRequired = value.restartRequired === true;
      operation.result = { ok: true, restartRequired: operation.restartRequired,
        ...(modId ? { modId, version: value.version } : {}) };
      operation.status = 'succeeded';
    } catch (error) {
      operation.error = publicErrors.has(error?.message) ? error.message : 'mod_management_failed';
      operation.status = 'failed';
    } finally {
      Object.assign(operation, entry.progress, { phase: operation.status, currentModId: null });
      entry.progress = null;
      setTimeout(() => receipts.delete(entry.key), reconnectWindow).unref();
    }
  }

  function submit(scope, body, distribution, send) {
    const { operationId, kind, modId = null, version = null } = body ?? {};
    if (typeof operationId !== 'string' || !uuid.test(operationId) ||
        !['refresh', 'install'].includes(kind) ||
        (kind === 'refresh' ? modId !== null || version !== null :
          !validModId(modId) || (version !== null && !validVersion(version)))) {
      return send(400, { ok: false, error: 'mod_management_input_invalid' });
    }
    const key = JSON.stringify([scope, operationId.toLowerCase()]);
    const existing = receipts.get(key);
    if (existing) {
      if (existing.operation.kind !== kind || existing.operation.modId !== modId || existing.version !== version)
        return send(409, { ok: false, error: 'mod_operation_conflict' });
      return send(202, { ok: true, operation: snapshot(existing) });
    }
    if (closed) return send(503, { ok: false, error: 'mod_runtime_unavailable' });
    const operation = { operationId, kind, modId, status: 'queued', phase: 'queued', currentModId: null,
      completedSources: 0, totalSources: null, restartRequired: false, error: null, result: null };
    const entry = { key, scope, version, operation };
    receipts.set(key, entry);
    const work = run(entry, distribution).finally(() => pending.delete(work));
    pending.add(work);
    return send(202, { ok: true, operation: snapshot(entry) });
  }
  function read(scope, id, send) {
    if (!id) {
      const operations = Array.from(receipts.values()).filter(entry => entry.scope === scope &&
        ['queued', 'running'].includes(entry.operation.status)).map(snapshot);
      return send(200, { ok: true, operations });
    }
    const entry = receipts.get(JSON.stringify([scope, id.toLowerCase()]));
    return entry ? send(200, { ok: true, operation: snapshot(entry) })
      : send(404, { ok: false, error: 'mod_operation_unknown' });
  }
  return { submit, read, async close() { closed = true; await Promise.all(pending); } };
}
