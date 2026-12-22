import { createHash } from 'node:crypto';

// Reporting only, never authentication. Derive from the actual bearer, not a
// second connection lookup. A workspace can have independently metered seats.
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
export function openaiAccountKey(token, selectedAccount, reportedAccount) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    const auth = claims['https://api.openai.com/auth'];
    const account = text(auth?.chatgpt_account_id);
    const seat = text(auth?.chatgpt_user_id) || text(auth?.user_id) || text(claims.sub);
    if (!account || !seat || [selectedAccount,reportedAccount].some(id => id != null && text(id) !== account)) return null;
    return createHash('sha256').update(JSON.stringify(['openai-quota-v1',account,seat])).digest('hex');
  } catch { return null; }
}

export function wireAccountKey(auth, headers) {
  try {
    if (auth?.type !== 'oauth' || auth.provider?.toLowerCase() !== 'openai' || !auth.token) return null;
    const wire = new Headers(headers);
    if (wire.get('authorization') !== `Bearer ${auth.token}`) return null;
    return openaiAccountKey(auth.token,wire.get('chatgpt-account-id'));
  } catch { return null; }
}

export function observedEffort(value) {
  return ['none','off','minimal','low','medium','high','ultra','xhigh','max'].includes(value) ? value : null;
}

// Do not coerce malformed readings into a return to 100%. Scope is the
// primary rate_limit object only; feature-specific limits can overlap it.
export function quotaEvidence(source, data, usage) {
  const limit = data.rate_limit ?? data.rateLimit;
  // Personal WHAM responses can use an empty string for an omitted ID.
  // Keep the actual bearer, seat and requested workspace checks intact.
  const reported = [data.account_id, data.accountId].filter(id => id != null && id !== '');
  const accountKey = reported.length === 2 && reported[0] !== reported[1]
    ? null : openaiAccountKey(source.token, source.accountId, reported[0]);
  const windows = usage.windows.flatMap(({key,windowSeconds,resetAt}) => {
    if (!['primary','secondary'].includes(key)) return [];
    const raw = limit[`${key}_window`] ?? limit[`${key}Window`];
    const used = raw.used_percent ?? raw.usedPercent ?? raw.utilization;
    const value = typeof used === 'number' || (typeof used === 'string' && used.trim()) ? Number(used) : NaN;
    return [{key, seconds:Number.isSafeInteger(windowSeconds) && windowSeconds > 0 ? windowSeconds : null,
      remaining:value >= 0 && value <= 100 ? 100 - value : null,resetAt}];
  });
  return {accountKey,connectionId:source.connectionId,observedAt:usage.accountStatus.checkedAt,windows};
}
