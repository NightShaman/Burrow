// Redaction is boundary-driven. Free-form prose is not a credential schema: words
// such as "token" and "password" are ordinary conversation and must not cause
// destructive rewriting. Secrets are removed when a producer marks them, when a
// structured field is known to be sensitive, or when an exact protected value is
// supplied by the credential/tool boundary.
const SECRET_BLOCK = /<secret(?:\s+[^>]*)?>[\s\S]*?<\/secret>/gi;
const SENSITIVE_FIELD = /^(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|secret|client[_-]?secret|password|passwd|credential|credentials|private[_-]?key|auth|(?:proxy[_-]?)?authorization|encrypted_content)$/i;

function isSensitiveField(key) {
  return SENSITIVE_FIELD.test(String(key || ''));
}

export function redactProtectedText(value, protectedValues = []) {
  const text = redactText(value);
  const values = [...new Set((protectedValues || []).map((item) => String(item ?? '')).filter(Boolean))];
  if (!values.length || !text) return text;

  // Replacing matches one value at a time destroys later matches when protected
  // occurrences overlap (including a value overlapping with itself). Find every
  // occurrence against the unchanged source, merge their covered ranges, and
  // only then rewrite the text.
  const ranges = [];
  for (const secret of values) {
    let from = 0;
    while (from <= text.length - secret.length) {
      const start = text.indexOf(secret, from);
      if (start < 0) break;
      ranges.push([start, start + secret.length]);
      from = start + 1;
    }
  }
  if (!ranges.length) return text;
  ranges.sort((left, right) => left[0] - right[0] || right[1] - left[1]);
  const merged = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else merged.push([...range]);
  }
  let redacted = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    redacted += `${text.slice(cursor, start)}[redacted]`;
    cursor = end;
  }
  return redacted + text.slice(cursor);
}

/**
 * Redact only Burrow's explicit free-text sensitivity envelope. This function
 * deliberately does not guess credentials from prose or token-looking syntax.
 */
export function redactText(value) {
  return String(value ?? '').replace(SECRET_BLOCK, '<secret>[redacted]</secret>');
}

export function redactValue(value, { maxDepth = 12, maxItems = 64, maxKeys = 64, protectedValues = [] } = {}, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return redactProtectedText(value, protectedValues);
  if (!value || typeof value !== 'object') return value;
  if (depth >= maxDepth || seen.has(value)) return '[redaction traversal truncated]';
  seen.add(value);
  if (Array.isArray(value)) {
    const result = [];
    const count = Math.min(value.length, maxItems);
    for (let index = 0; index < count; index += 1) result.push(redactValue(value[index], { maxDepth, maxItems, maxKeys, protectedValues }, depth + 1, seen));
    if (value.length > count) result.push(`[${value.length - count} items omitted]`);
    return result;
  }
  const result = {};
  let count = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (count >= maxKeys) { result.__redactionTruncated = 'keys omitted'; break; }
    count += 1;
    if (isSensitiveField(key)) result[key] = '[redacted]';
    else result[key] = redactValue(value[key], { maxDepth, maxItems, maxKeys, protectedValues }, depth + 1, seen);
  }
  return result;
}

// Durable metadata and operational receipts are projections, not arbitrary
// object-graph stores. This traversal bounds allocation while it walks: it
// never materializes Object.entries()/Object.keys() for an untrusted object and
// it shares one aggregate character budget across the entire returned graph.
export function boundedRedactedValue(value, {
  maxChars = 64_000,
  maxStringChars = 8_000,
  maxDepth = 8,
  maxItems = 40,
  maxKeys = 60,
  protectedValues = [],
  redactKeys = false,
} = {}) {
  const state = { remaining: Math.max(0, Number(maxChars) || 0), seen: new WeakSet() };
  const marker = (text) => {
    const available = Math.max(0, Math.min(String(text).length, state.remaining));
    state.remaining -= available;
    return String(text).slice(0, available);
  };
  const visit = (item, depth = 0) => {
    if (item === null || item === undefined || typeof item === 'boolean' || typeof item === 'number') return item;
    if (state.remaining <= 0) return '[metadata budget exhausted]';
    if (typeof item === 'string') {
      const redacted = redactProtectedText(item, protectedValues);
      const limit = Math.max(0, Math.min(maxStringChars, state.remaining));
      const kept = redacted.slice(0, limit);
      state.remaining -= kept.length;
      return redacted.length > limit ? `${kept}[${redacted.length - limit} chars omitted]` : kept;
    }
    if (typeof item !== 'object') return marker(String(item));
    if (depth >= maxDepth || state.seen.has(item)) return marker('[metadata traversal truncated]');
    state.seen.add(item);
    if (Array.isArray(item)) {
      const result = [];
      const count = Math.min(item.length, maxItems);
      for (let index = 0; index < count && state.remaining > 0; index += 1) result.push(visit(item[index], depth + 1));
      if (item.length > count) result.push(marker(`[${item.length - count} items omitted]`));
      return result;
    }
    const result = {};
    let count = 0;
    let omitted = false;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      if (count >= maxKeys || state.remaining <= 0) { omitted = true; break; }
      count += 1;
      const safeKey = (redactKeys ? redactProtectedText(key, protectedValues) : String(key)).slice(0, 256);
      if (redactKeys && safeKey === '__proto__') continue;
      if (isSensitiveField(redactKeys ? key : safeKey)) result[safeKey] = '[redacted]';
      else {
        try { result[safeKey] = visit(item[key], depth + 1); }
        catch { result[safeKey] = '[metadata field unreadable]'; }
      }
    }
    if (omitted) result.__metadataTruncated = marker('keys or aggregate content omitted');
    return result;
  };
  return visit(value);
}

/**
 * Serialized provider artifacts are complete diagnostic records, not bounded
 * metadata projections. Traverse the JSON itself so message arrays, tool schemas
 * and nested content survive intact while applying the same redaction boundary.
 */
export function redactStructuredJsonText(value, options = {}) {
  const source = String(value ?? '');
  try {
    return JSON.stringify(JSON.parse(source, (key, item) => {
      if (isSensitiveField(key)) return '[redacted]';
      // Function arguments are often JSON encoded inside the outer JSON record.
      if (key === 'arguments' && typeof item === 'string') {
        try {
          const normalized = JSON.stringify(JSON.parse(item));
          const redacted = redactStructuredJsonText(normalized, options);
          return redacted === normalized ? item : redacted;
        } catch {}
      }
      return typeof item === 'string' ? redactProtectedText(item, options.protectedValues || []) : item;
    }));
  }
  catch { return redactProtectedText(source, options.protectedValues || []); }
}

export function truncateText(value, { maxChars = 100_000 } = {}) {
  const text = String(value ?? '');
  if (!Number.isFinite(maxChars) || maxChars < 0 || text.length <= maxChars) {
    return { text, truncated: false, originalChars: text.length };
  }
  return { text: text.slice(0, maxChars), truncated: true, originalChars: text.length };
}

export function redactAndTruncateText(value, options = {}) {
  const redacted = redactProtectedText(value, options.protectedValues || []);
  return truncateText(redacted, options);
}
