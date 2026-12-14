// Provider-local IDs and provider-qualified minion selections have separate
// budgets. A provider prefix must not consume the paired target's capacity.
export const MAX_REMOTE_TARGET_ID = 255;
export function validRemoteTargetId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_REMOTE_TARGET_ID
    && id.trim() === id && !id.includes('\0') && id.isWellFormed();
}

export function remoteHostId(id) {
  // Preserve legacy composite IDs; allow the full target for managed Mod IDs.
  if (typeof id !== 'string' || id.length > 128 + 1 + MAX_REMOTE_TARGET_ID || /[\s\0]/.test(id)) return null;
  const colon = id.indexOf(':');
  if (colon < 1 || (id.length > 256 && colon > 128)) return null;
  const targetId = id.slice(colon + 1);
  return validRemoteTargetId(targetId) ? { providerId: id.slice(0, colon), targetId } : null;
}

// Preserve partial-list disclosure across the trusted host → registry hop
// without returning invalid records or Mod-supplied metadata to consumers.
export const incompleteHostList = Symbol('incompleteHostList');
export function executionHostRows(rows) {
  const hosts = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !validRemoteTargetId(row.id)
      || (row.name != null && (typeof row.name !== 'string' || (row.name.length > 240 && row.name !== row.id)))) continue;
    hosts.push({ id: row.id, name: row.name || row.id });
  }
  if (rows[incompleteHostList] || hosts.length !== rows.length) hosts[incompleteHostList] = true;
  return hosts;
}
