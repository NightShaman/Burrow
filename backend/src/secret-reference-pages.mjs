import { createHash, randomBytes } from 'node:crypto';
import { serialize } from 'node:v8';
import { cleanEntry, listSecretReferences, providers } from './secret-references.mjs';

const LIMIT = 100;
const BYTES = 512 * 1024;
const CURSOR_RESERVE = 'x'.repeat(128);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value, null, 2));
const fail = (statusCode, reason) => { throw Object.assign(new Error(`secret_reference_${reason}`), { statusCode }); };
const invalid = () => fail(503, 'provider_result_invalid');
class StaleCursor extends Error {}
const stale = () => { throw Object.assign(new StaleCursor('secret_reference_cursor_stale'), { statusCode: 409 }); };

function scalar(object, key, optional = false) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor && optional) return undefined;
  if (!descriptor || !('value' in descriptor)) invalid();
  return descriptor.value;
}

function project(row, scheme) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid();
  const entry = { reference: scalar(row, 'reference'), label: scalar(row, 'label') };
  for (const key of ['type', 'username', 'url', 'service']) {
    const value = scalar(row, key, true);
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > 500) invalid();
    entry[key] = value;
  }
  const unavailable = scalar(row, 'unavailableMetadata', true);
  if (unavailable !== undefined) {
    if (!unavailable || typeof unavailable !== 'object' || Array.isArray(unavailable)) invalid();
    entry.unavailableMetadata = {};
    for (const key of Object.keys(unavailable)) {
      if (!['username', 'url', 'service'].includes(key) || Object.hasOwn(entry, key) || scalar(unavailable, key) !== 'over_budget') invalid();
      entry.unavailableMetadata[key] = 'over_budget';
    }
  }
  if (typeof entry.label !== 'string' || entry.label.length > 240) invalid();
  return cleanEntry(entry, scheme);
}

function fits(result, requestId) {
  const { references, hasMore } = result;
  return bytes({ references, hasMore, nextCursor: hasMore ? CURSOR_RESERVE : null }) <= BYTES
    && serialize({ type: 'result', requestId, result }).length + 4 <= BYTES;
}

// Only the explicit provider helper may shorten a candidate batch. Raw responses
// are validated independently before child.send and again in the parent.
export function checkPage(value, { scheme, after, revision, requestId }, pack = false) {
  if (!value || typeof value !== 'object') invalid();
  const rows = scalar(value, 'references');
  const current = scalar(value, 'revision');
  const hasMore = scalar(value, 'hasMore');
  if (typeof current !== 'string' || current.length > 128 || !/^[A-Za-z0-9_-]+$/.test(current)) invalid();
  if (revision !== null && revision !== current) stale();
  if (!Array.isArray(rows) || rows.length > LIMIT || typeof hasMore !== 'boolean' || (!rows.length && (hasMore || after !== null))) invalid();
  const references = [];
  let last = after;
  for (let i = 0; i < rows.length; i++) {
    const entry = project(scalar(rows, i), scheme);
    if (last !== null && entry.reference <= last) invalid();
    references.push(entry);
    last = entry.reference;
  }
  const result = { references, revision: current, hasMore };
  if (fits(result, requestId)) return result;
  if (!pack) invalid();
  let low = 0, high = references.length;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (fits({ ...result, references: references.slice(0, mid), hasMore: true }, requestId)) low = mid;
    else high = mid;
  }
  if (!low) invalid();
  return { ...result, references: references.slice(0, low), hasMore: true };
}

export async function invokePage(handler, message, scheme, signal) {
  const { after, revision } = message.request;
  const context = { scheme, after, revision, requestId: message.requestId };
  const input = Object.freeze({ after, revision, limit: LIMIT });
  const helpers = Object.freeze({ signal, pack: batch => checkPage(batch, context, true) });
  try { return checkPage(await handler(input, helpers), context); }
  catch (error) {
    // IPC sanitizes thrown errors. Only a checked revision mismatch gets
    // this distinct child result, never an arbitrary provider/host conflict.
    if (revision !== null && error instanceof StaleCursor) return { cursorStale: true };
    invalid();
  }
}

// Compatibility only: old providers cannot bound IPC. Keep the legacy 10k
// validator, bind the sorted projection to a digest and never cache the list.
async function legacyPage(owner, context) {
  const { references } = await listSecretReferences([owner], { scheme: context.scheme });
  references.sort((a, b) => a.reference < b.reference ? -1 : a.reference > b.reference ? 1 : 0);
  if (references.some((entry, i) => i && entry.reference === references[i - 1].reference)) invalid();
  const start = context.after === null ? 0 : references.findIndex(row => row.reference === context.after) + 1;
  if (context.after !== null && !start) stale();
  return checkPage({ references: references.slice(start, start + LIMIT), revision: digest(references),
    hasMore: start + LIMIT < references.length }, context, true);
}

export function createReferencePager(getMods, now = Date.now) {
  // Bounded, process-local capabilities for position only, never authorization.
  const cursors = new Map();
  const discover = scheme => {
    const matches = providers(getMods(), scheme);
    if (!matches.length) fail(503, 'provider_unavailable');
    if (matches.length !== 1) fail(409, 'provider_ambiguous');
    return matches[0];
  };
  return async (params, principal) => {
    if (!principal) fail(403, 'forbidden');
    const scheme = params.get('scheme');
    const cursor = params.get('cursor');
    if (!scheme || !/^[a-z][a-z0-9-]{0,31}$/.test(scheme) || params.getAll('scheme').length !== 1
        || params.getAll('cursor').length > 1 || [...params.keys()].some(k => k !== 'scheme' && k !== 'cursor')
        || (cursor !== null && !/^[A-Za-z0-9_-]{128}$/.test(cursor))) fail(400, 'query_invalid');
    const scope = digest(principal);
    const owner = discover(scheme);
    const host = owner.host;
    const paged = owner.secretReferencePageSchemes?.includes(scheme) === true;
    const prior = cursors.get(cursor);
    if (cursor !== null && (!prior || prior.expires <= now() || prior.scheme !== scheme || prior.scope !== scope
        || prior.host.deref() !== host || prior.paged !== paged)) stale();
    const context = { scheme, after: prior?.after ?? null, revision: prior?.revision ?? null, requestId: '0'.repeat(48) };
    let page;
    try {
      if (paged) {
        const raw = await host.invoke(`secret-reference-page:${scheme}`, { after: context.after, revision: context.revision });
        if (prior && raw?.cursorStale === true) stale();
        page = checkPage(raw, context);
      } else page = await legacyPage(owner, context);
    } catch (error) {
      if (prior && error instanceof StaleCursor) throw error;
      fail(503, 'provider_unavailable');
    }
    if (discover(scheme).host !== host) {
      if (prior) stale();
      fail(503, 'provider_unavailable');
    }
    if (prior && prior.expires <= now()) stale();
    const { references, hasMore } = page;
    const nextCursor = hasMore ? randomBytes(96).toString('base64url') : null;
    const body = { references, hasMore, nextCursor };
    if (bytes(body) > BYTES) invalid();
    if (hasMore) {
      if (cursors.size >= 4096) cursors.delete(cursors.keys().next().value);
      cursors.set(nextCursor, { scheme, scope, host: new WeakRef(host), paged, expires: now() + 300_000,
        after: references.at(-1).reference, revision: page.revision });
    }
    return body;
  };
}
