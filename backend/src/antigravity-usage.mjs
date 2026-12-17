import { createHash } from 'node:crypto';
import { runAntigravityCli } from './antigravity-catalog.mjs';

// The top-level usage object counts tokens for the command, not account quota.
async function readWindows(credential, runCli) {
  const lines = [];
  let protectedValues = [];
  const exit = await runCli({ credential, usage: true, timeoutMs: 15_000,
    onLine(line, secrets = []) { lines.push(line); protectedValues = secrets; },
  });
  if (!exit.ok) throw new Error('usage failed');
  const { command } = JSON.parse(lines.join('\n'));
  if (command?.name !== 'usage' || !Array.isArray(command.data?.groups)) throw new Error('invalid usage');
  const windows = [];
  for (const group of command.data.groups) {
    if (!Array.isArray(group?.buckets)) throw new Error('invalid group');
    for (const bucket of group.buckets) {
      const fraction = bucket?.remaining_fraction;
      if (![group.name, bucket?.name].every(name => typeof name === 'string' && name.trim() && !protectedValues.some(value => name.includes(value))) ||
          !Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new Error('invalid bucket');
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      // Keep the exhausted state exclusive to a real zero.
      const remainingPercent = fraction === 0 ? 0 : Math.max(1, Math.round(fraction * 100));
      windows.push({ key: `quota-${windows.length}`, group: group.name, label: bucket.name,
        remainingPercent, resetAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null });
    }
  }
  return windows;
}

export function createAntigravityUsage({ modelLookup, clock = Date.now, runCli = runAntigravityCli }) {
  const cache = new Map();
  return async function antigravityOauthUsage({ connectionId } = {}) {
    if (!connectionId) return { ok: false, status: 400, error: 'connection_id_required' };
    let entry;
    try {
      const store = modelLookup();
      const connected = await store.antigravityCredential(connectionId);
      if (!connected?.accountId || !connected.credential) {
        cache.delete(connectionId);
        return { ok: false, status: 404, error: 'antigravity_connection_unavailable' };
      }
      const { accountId, credential } = connected;
      const fingerprint = createHash('sha256').update(credential).digest('hex');
      entry = cache.get(connectionId);
      if (entry?.accountId !== accountId || entry.fingerprint !== fingerprint || clock() >= entry.expires) {
        entry = { accountId, fingerprint, expires: clock() + 30_000, windows: readWindows(credential, runCli) };
        cache.set(connectionId, entry);
      }
      const windows = await entry.windows;
      const current = await store.auth(connectionId);
      if (current?.accountId !== accountId || current.credential !== credential) throw new Error('account changed');
      return { ok: true, usage: { windows } };
    } catch {
      if (entry && cache.get(connectionId) === entry) cache.delete(connectionId);
      return { ok: false, status: 503, error: 'antigravity_usage_unavailable' };
    }
  };
}
