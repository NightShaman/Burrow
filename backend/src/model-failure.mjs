import { AsyncLocalStorage } from 'node:async_hooks';
import { redactProtectedText, redactStructuredJsonText } from './redaction.mjs';

const providerErrorScopes = new AsyncLocalStorage();
export const withProviderErrorScope = (protectedValues, operation) => providerErrorScopes.run(
  [...(providerErrorScopes.getStore() || []), ...(protectedValues || [])], () => {
    // Capture even unmarked parser/callback failures before configured secrets
    // leave scope. Keep identity and classification; never revisit raw text later.
    const capture = error => {
      if (isObject(error)) scopeSet(provenance, error, classifyModelFailure(error));
      else error = markModelCallbackError(new Error(typeof error === 'string' ? error : 'model_failure_unknown'));
      throw error;
    };
    try {
      const result = operation();
      return result && typeof result.then === 'function' ? Promise.resolve(result).catch(capture) : result;
    } catch (error) { return capture(error); }
  });

// Diagnostic text is sanitized independently of classification and retry policy.
export function providerErrorSecrets(config = {}, headers = {}) {
  const values = [config.apiKey, config.auth?.token, config.auth?.apiKey, config.auth?.accessToken, config.auth?.refreshToken];
  for (const [key, value] of Object.entries({ ...config.headers, ...headers })) {
    if (/authorization|api[-_]?key|token|secret|cookie|password|credential/i.test(key) && typeof value === 'string') {
      values.push(value);
      if (/^(?:Bearer|Basic)\s+/i.test(value)) values.push(value.replace(/^\S+\s+/, ''));
    }
  }
  for (const raw of [config.baseUrl, config.apiBaseUrl, config.url]) {
    try { const url = new URL(raw); values.push(url.username, url.password); for (const [key, value] of url.searchParams) if (/key|token|secret|password|credential/i.test(key)) values.push(value); } catch {}
  }
  return [...new Set(values.filter(value => typeof value === 'string' && value.length).flatMap(value => [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]))];
}

// Known diagnostic fields and recognizable credential syntax only. JSON uses
// the existing structured redactor; public conversation text is not a schema.
export function redactCredentialSyntax(text, { diagnosticFields = true } = {}) {
  // Valid diagnostic JSON is a structured boundary: use the existing parser-
  // based redactor so field whitespace, escapes and nested values follow JSON
  // grammar rather than HTTP line-folding rules. Public dialogue is untouched.
  if (diagnosticFields) text = redactStructuredJsonText(text);
  // Diagnostic payloads have labeled fields. A speaker saying e.g.
  // “authorization: ship it” is not a structured credential field.
  // Authorization is a complete header value, not just its first word. Schemes
  // can carry multiple tokens or comma-separated parameters (e.g. Digest).
  // Quoted fields retain their boundary; an unquoted header owns its whole line
  // and any whitespace-folded continuation lines.
  // Do not guess a scheme allowlist or leave the credential after a redacted one.
  const quotedSafe = diagnosticFields ? text.replace(
    /((?:["']?)\b(?:proxy-)?authorization(?:["']?)\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi,
    (_match, label, value) => `${label}${value[0]}[redacted]${value[0]}`,
  ) : text;
  const headerSafe = diagnosticFields ? quotedSafe.replace(
    /((?:["']?)\b(?:proxy-)?authorization(?:["']?)\s*[:=][ \t]*(?:\r?\n[ \t]+)?)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+(?:\r?\n[ \t]+[^\r\n]*)*)/gi,
    (_match, label, value) => `${label}${value[0] === '"' || value[0] === "'" ? `${value[0]}[redacted]${value[0]}` : '[redacted]'}`,
  ) : quotedSafe;
  const bearerSafe = headerSafe.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, '$1 [redacted]');
  const source = diagnosticFields ? bearerSafe
    .replace(/((?:["']?)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|credential)(?:["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi, '$1[redacted]') : bearerSafe;
  return source
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[redacted]');
}

export function sanitizeProviderMessage(value, protectedValues = providerErrorScopes.getStore() || []) {
  if (typeof value !== 'string') return undefined;
  // Redact before truncating: a credential crossing the limit must not leak.
  let source = redactProtectedText(value, protectedValues);
  for (const secret of protectedValues) {
    for (let length = Math.min(secret.length - 1, source.length); length >= 4; length--) {
      if (source.endsWith(secret.slice(0, length))) { source = source.slice(0, -length) + '[redacted]'; break; }
    }
  }
  const message = redactCredentialSyntax(redactProtectedText(source, protectedValues))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return message ? message.slice(0, 2048) : undefined;
}
const withMessage = (failure, value) => {
  const message = sanitizeProviderMessage(value);
  return message ? { ...failure, message } : failure;
};

const failureScopes = new AsyncLocalStorage();
export const withModelFailureScope = operation => failureScopes.run({}, operation);
// Failure classification is a bounded decision aid. Optional diagnostic message
// is separately sanitized display text. Thrown-error provenance belongs to the exact object that crossed a
// transport boundary; a TypeError name or a status property is not proof.
// Provenance and retained results are scoped to a single invocation. A frozen
// error (or the same error object used by overlapping calls) stays safe.
const provenance = new WeakMap();
const retainedFailures = new WeakMap();
const unscoped = {};
const scopeKey = () => failureScopes.getStore() || unscoped;
const scopeSet = (map, value, data) => {
  let scoped = map.get(value);
  if (!scoped) { scoped = new WeakMap(); map.set(value, scoped); }
  scoped.set(scopeKey(), data);
};
const scopeGet = (map, value) => map.get(value)?.get(scopeKey());
const isObject = (value) => value !== null && (typeof value === 'object' || typeof value === 'function');
const get = (value, key) => { try { return value?.[key]; } catch { return undefined; } };

const TRANSIENT_TRANSPORT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
  'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
]);
const INVALID_CONFIGURATION_CODES = new Set([
  'ERR_INVALID_URL', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE', 'ERR_INVALID_STATE',
  'ERR_MISSING_ARGS', 'UND_ERR_INVALID_ARG',
]);
// These are exact application-owned guard codes, not vendor messages matched
// by substring. Unknown thrown exceptions remain unknown and non-retryable.
const BURROW_CODES = new Set([
  'model_selection_required', 'model_selection_incomplete', 'model_reasoning_effort_not_supported',
  'model_connection_not_found', 'model_not_enabled_for_connection', 'model_settings_store_required', 'provider_pool_disabled',
  'model_result_invalid', 'superseded_by_newer_session_run', 'mod_continuity_unavailable',
  'time_budget_exhausted', 'empty_answer_after_tool_use', 'group_chat_agent_unavailable', 'group_chat_run_mismatch',
  'group_chat_wake_not_admitted', 'invalid_wake_override', 'agent_message_a2a_disabled', 'provider_pool_no_eligible_members',
  'provider_diagnostic_persistence_failed', 'runtime_database_ownership_lost',
  'provider_pool_signed_history_owner_missing', 'provider_pool_continuation_owner_missing',
  'provider_pool_continuation_owner_unavailable', 'provider_pool_member_resolver_required',
  'provider_pool_invalid_member_config', 'provider_pool_replay_incomplete_history',
  'provider_pool_replay_nonportable_history', 'provider_pool_retry_exhausted',
  'native_continuation_preparation_required', 'native_continuation_preparation_invalid',
  'continuation_evidence_preservation_budget_exceeded', 'continuation_evidence_prompt_builder_required',
  'context_preparation_prompt_over_budget', 'context_preparation_uncovered_history',
  'context_compression_unavailable', 'context_compression_failed', 'continuation_summary_invalid', 'CONTEXT_BOUNDARY_VIOLATION',
  'prepared_context_invalid', 'prepared_context_version_invalid', 'prepared_context_source_invalid',
  'prepared_context_turn_context_invalid', 'prepared_context_prepared_invalid',
  'context_engine_retired_use_prepared_context', 'initial_context_preparation_retired_use_prepared_context',
  'google_content_part_unsupported', 'google_tool_result_unpaired', 'google_tool_arguments_invalid',
  'google_chat_method_unsupported', 'google_developer_api_endpoint_unsupported',
  'google_developer_api_version_unsupported', 'google_developer_api_auth_unsupported',
  'google_developer_api_key_required', 'ERR_INVALID_URL', 'provider_tool_result_budget_required',
  'invalid_model_response_budget', 'model_response_budget_exhausted', 'provider_response_too_large',
  'model_request_serialization_failed', 'model_serialization_failed',
  'model baseUrl is required', 'model is required', 'fetch implementation is required',
  'prompt or messages are required',
]);
const BURROW_FIXED_CODE = new Map([
  ['continuation_summary_invalid', 'context_compression_failed'],
  ['model baseUrl is required', 'model_configuration_invalid'],
  ['model is required', 'model_configuration_invalid'],
  ['fetch implementation is required', 'model_configuration_invalid'],
  ['prompt or messages are required', 'model_request_invalid'],
]);
const cancelled = (value, signal) => Boolean(get(signal, 'aborted')) || get(value, 'cancelled') === true
  || get(value, 'name') === 'AbortError' || ['ABORT_ERR', 'ERR_CANCELED'].includes(get(value, 'code'));
const cancellation = () => ({ origin: 'cancelled', code: 'model_cancelled', retryable: false });
const unknown = () => ({ origin: 'unknown', code: 'model_failure_unknown', retryable: false });
const transientStatus = (status) => status === 408 || status === 429 || (status >= 500 && status <= 599);
const failureHttpStatus = (status) => Number.isInteger(status) && status >= 100 && status <= 599 && (status < 200 || status >= 300);
const httpFailure = (status) => ({ origin: 'upstream', code: `provider_http_${status}`, retryable: transientStatus(status), status });

// Keep cause traversal bounded; cause text is sanitized before projection.
function errorChain(error) {
  const seen = new Set();
  const chain = [];
  while (isObject(error) && !seen.has(error) && chain.length < 5) {
    chain.push(error); seen.add(error); error = get(error, 'cause');
  }
  return chain;
}

/** Called only around the actual fetch or response-read operation. */
export function markProviderTransportError(error, { stage } = {}) {
  if (!isObject(error) || !['fetch', 'read', 'configuration'].includes(stage) || cancelled(error)) return error;
  if (stage === 'configuration') {
    scopeSet(provenance, error, withMessage({ origin: 'burrow', code: 'provider_transport_configuration_invalid', retryable: false }, diagnosticText(error)));
    return error;
  }
  const chain = errorChain(error);
  if (chain.some((item) => INVALID_CONFIGURATION_CODES.has(get(item, 'code')))) {
    scopeSet(provenance, error, withMessage({ origin: 'burrow', code: 'provider_transport_configuration_invalid', retryable: false }, diagnosticText(error)));
    return error;
  }
  const recognized = chain.some((item) => TRANSIENT_TRANSPORT_CODES.has(get(item, 'code')));
  const fetchFailed = stage === 'fetch' && get(error, 'name') === 'TypeError'
    && ['fetch failed', 'Failed to fetch'].includes(get(error, 'message'));
  // A failed body read is itself a transport boundary. No parser, decoder,
  // callback, diagnostics or response processing runs within this boundary.
  if (recognized || fetchFailed || stage === 'read') {
    scopeSet(provenance, error, withMessage({ origin: 'upstream', code: stage === 'read' ? 'provider_read_failed' : 'provider_transport_failed', retryable: true }, diagnosticText(error)));
  }
  return error;
}

// Only stream parsers that actually reach EOF without their required terminal
// should call this; vendor error messages must never be matched as proof.
export function markProviderStreamTruncated(value) {
  if (isObject(value)) scopeSet(provenance, value, withMessage({ origin: 'upstream', code: 'provider_stream_truncated', retryable: true }, diagnosticText(value)));
  return value;
}

// Exact structured provider fields only: terminal evidence must not become
// retryable just because an error arrived over HTTP 200 or has an unfamiliar
// companion type. Vendor messages are sanitized separately from stable codes.
const TERMINAL_PROVIDER_ERRORS = new Set([
  'authentication_error', 'invalid_api_key', 'invalid_authentication',
  'permission_error', 'permission_denied', 'access_denied',
  'invalid_request_error', 'invalid_request', 'invalid_argument',
  'not_found_error', 'model_not_found', 'unsupported_parameter',
  'context_length_exceeded', 'insufficient_quota', 'billing_error',
  'billing_hard_limit_reached', 'content_policy_violation', 'content_filter',
  'content_filter_error', 'refusal',
  'UNAUTHENTICATED', 'PERMISSION_DENIED', 'INVALID_ARGUMENT',
  'NOT_FOUND', 'FAILED_PRECONDITION', 'OUT_OF_RANGE', 'UNIMPLEMENTED',
]);
const TRANSIENT_PROVIDER_ERRORS = new Set([
  'overloaded_error', 'api_error', 'server_error', 'internal_error',
  'upstream_error', 'UNAVAILABLE', 'INTERNAL',
]);
const RATE_LIMIT_PROVIDER_ERRORS = new Set([
  'rate_limit_error', 'rate_limit_exceeded', 'RESOURCE_EXHAUSTED',
]);

// Only parsers/adapters that actually observed a provider error envelope call
// this. Generic upstream generation failures get bounded recovery; unmarked
// exceptions and malformed/semantic response failures still remain unknown.
// Unknown vendor codes are intentionally eligible unless terminal evidence is
// present. This is a retry policy, not proof that every upstream error is transient.
export function markProviderEnvelopeFailure(value, error = {}) {
  if (!isObject(value)) return value;
  const fields = [get(error, 'type'), get(error, 'code'), get(error, 'status')];
  const statuses = [fields[2], fields[1]].filter(failureHttpStatus);
  const status = statuses.find(status => !transientStatus(status)) ?? statuses[0];
  const terminal = fields.some(field => TERMINAL_PROVIDER_ERRORS.has(field));
  const modelFailure = failureHttpStatus(status) && (!transientStatus(status) || !terminal) ? httpFailure(status)
    : terminal ? { origin: 'upstream', code: 'provider_generation_failed', retryable: false }
      : fields.some(field => RATE_LIMIT_PROVIDER_ERRORS.has(field)) ? { origin: 'upstream', code: 'provider_rate_limited', retryable: true }
        : fields.some(field => TRANSIENT_PROVIDER_ERRORS.has(field)) ? { origin: 'upstream', code: 'provider_unavailable', retryable: true }
          : { origin: 'upstream', code: 'provider_generation_failed', retryable: true };
  scopeSet(provenance, value, withMessage(modelFailure, typeof error === 'string' ? error : get(error, 'message')));
  return value;
}

// Only a provider parser that verified a normal, empty terminal may issue
// this classification. Matching an error message would also retry malformed
// tool calls, refusals and arbitrary local exceptions.
export function emptyGenerationFailure() {
  return { origin: 'upstream', code: 'provider_response_empty', retryable: true, message: 'model_response_empty' };
}

function safeClassification(value) {
  if (!isObject(value)) return null;
  const origin = get(value, 'origin'), code = get(value, 'code'), retryable = get(value, 'retryable'), status = get(value, 'status');
  if (origin === 'upstream' && failureHttpStatus(status) && code === `provider_http_${status}` && retryable === transientStatus(status)) return httpFailure(status);
  if (origin === 'upstream' && code === 'provider_generation_failed' && typeof retryable === 'boolean') return { origin, code, retryable };
  if (origin === 'upstream' && ['provider_response_empty', 'provider_unavailable', 'provider_rate_limited', 'provider_stream_truncated', 'provider_read_failed', 'provider_transport_failed'].includes(code) && retryable === true) return { origin, code, retryable };
  if (origin === 'cancelled' && code === 'model_cancelled' && retryable === false) return cancellation();
  if (origin === 'unknown' && code === 'model_failure_unknown' && retryable === false) return unknown();
  if (origin === 'burrow' && retryable === false && (BURROW_CODES.has(code) || ['model_configuration_invalid', 'model_request_invalid', 'provider_transport_configuration_invalid'].includes(code))) return { origin, code, retryable };
  return null;
}

function safeMetadata(value) {
  const failure = safeClassification(value);
  return failure ? failure.origin === 'cancelled' ? failure : withMessage(failure, get(value, 'message')) : null;
}

// Extract only explicit diagnostic text, never serialize arbitrary objects/configs.
function diagnosticText(value) {
  const seen = new Set();
  const parts = [];
  for (let depth = 0; depth < 5 && value != null; depth++) {
    if (typeof value === 'string') { if (value.trim()) parts.push(value); break; }
    if (!isObject(value) || seen.has(value)) break;
    seen.add(value);
    const message = get(value, 'message') ?? (get(value, 'ok') === false ? get(value, 'error') : undefined);
    if (typeof message === 'string' && message.trim() && !parts.includes(message)) parts.push(message);
    value = get(value, 'cause');
  }
  return parts.join(': ') || undefined;
}

export function classifyModelFailure(value, { signal } = {}) {
  const text = diagnosticText(value);
  if (cancelled(value, signal)) return cancellation();
  const marked = isObject(value) ? scopeGet(provenance, value) : null;
  if (marked) return { ...marked };
  if (get(value, 'ok') === false) {
    const metadata = safeMetadata(get(value, 'modelFailure'));
    if (metadata) return metadata;
  }
  const code = get(value, 'code');
  const message = get(value, 'message') ?? (get(value, 'ok') === false ? get(value, 'error') : undefined);
  const internal = BURROW_CODES.has(code) ? code : BURROW_CODES.has(message) ? message : null;
  if (internal) return withMessage({ origin: 'burrow', code: BURROW_FIXED_CODE.get(internal) || internal, retryable: false }, text);
  return withMessage(unknown(), text);
}

// Callbacks may be arbitrary user code; they are local but not necessarily a
// persistence fault. Clear any stale transport provenance in this scope.
export function markModelCallbackError(error) {
  if (isObject(error)) scopeSet(provenance, error, withMessage(unknown(), diagnosticText(error)));
  return error;
}

// Mark only a known local operation boundary. Arbitrary logger exception text
// and cause chains are never evidence of a provider failure (or a safe code).
export function markModelInternalError(error, code = 'provider_diagnostic_persistence_failed') {
  const safeCode = BURROW_CODES.has(code) ? BURROW_FIXED_CODE.get(code) || code : 'provider_diagnostic_persistence_failed';
  if (!isObject(error)) error = new Error(typeof error === 'string' ? error : safeCode);
  scopeSet(provenance, error, withMessage({ origin: 'burrow', code: safeCode, retryable: false }, diagnosticText(error)));
  return error;
}

/** A secondary fault must never authorize another provider dispatch. */
export function classifyRecoveryFailure(error) {
  const failure = classifyModelFailure(error);
  return failure.origin === 'burrow' ? failure : withMessage(unknown(), failure.message);
}

/** Keep the original receipt only in process, attached to this failure scope. */
export function retainModelFailure(error, result) {
  if (!isObject(error)) error = new Error(typeof error === 'string' ? error : 'model_failure_unknown');
  scopeSet(retainedFailures, error, { originalResult: result, recoveryFailure: classifyRecoveryFailure(error) });
  return error;
}

/** Called by an adapter only once it has an actual failed HTTP/stream result. */
export function providerFailureResult(result) {
  if (!isObject(result) || get(result, 'ok') !== false) return result;
  const status = get(result, 'status');
  const modelFailure = cancelled(result) ? cancellation()
    : failureHttpStatus(status) ? withMessage(httpFailure(status), classifyModelFailure(result).message)
      : classifyModelFailure(result);
  const error = modelFailure.origin === 'cancelled' ? modelFailure.code : modelFailure.message || sanitizeProviderMessage(get(result, 'error')) || modelFailure.code;
  const raw = get(result, 'raw');
  const details = get(get(raw, 'error'), 'details');
  const safeDetails = {};
  for (const key of ['type', 'code', 'param', 'status', 'message', 'eventType', 'responseStatus', 'reason', 'responseType']) {
    const value = get(details, key);
    if (typeof value === 'string') safeDetails[key] = sanitizeProviderMessage(value);
    else if (typeof value === 'number' && Number.isFinite(value)) safeDetails[key] = value;
  }
  return { ...result, error, ...(get(raw, 'error') ? { raw: { error: { message: error,
    ...(details ? { details: safeDetails } : {}),
  } } } : {}), modelFailure };
}

/** Convert a caught dispatch exception without losing its original receipt. */
export function modelFailureResult(error, { signal } = {}) {
  const retained = isObject(error) ? scopeGet(retainedFailures, error) : null;
  const originalResult = retained?.originalResult;
  if (isObject(originalResult) && typeof get(originalResult, 'ok') === 'boolean') {
    const originalFailed = get(originalResult, 'ok') === false;
    const modelFailure = cancelled(originalResult, signal) ? cancellation()
      : originalFailed ? classifyModelFailure(originalResult) : retained.recoveryFailure;
    // A successful answer is retained for local investigation but must not
    // escape as executable success after persistence or a callback fails.
    const result = { ...originalResult, ok: false,
      // Keep the complete successful receipt only on originalResult; expose an
      // inert choice so no downstream JSON/proposal/tool path can execute it.
      ...(originalFailed && modelFailure.origin !== 'cancelled' ? {} : { error: modelFailure.message || modelFailure.code, choice: { text: '' } }),
      ...(modelFailure.origin === 'cancelled' ? { cancelled: true } : {}),
      modelFailure, recoveryFailure: retained.recoveryFailure };
    Object.defineProperty(result, 'cause', { value: error });
    Object.defineProperty(result, 'originalResult', { value: originalResult });
    return result;
  }
  const modelFailure = classifyModelFailure(error, { signal });
  const status = get(error, 'status');
  const providerPool = get(error, 'providerPool');
  const result = {
    // The original thrown value remains available for investigation; decision
    // classification is separate from sanitized upstream display text.
    ok: false, error: modelFailure.message || modelFailure.code, usage: null, choice: { text: '' },
    ...(status !== undefined ? { status } : {}),
    ...(providerPool !== undefined ? { providerPool } : {}),
    ...(modelFailure.origin === 'cancelled' ? { cancelled: true } : {}),
    modelFailure,
  };
  // Preserve identity for local investigation without serializing causes into
  // the legacy JSON result or a broad spread into a durable receipt.
  Object.defineProperty(result, 'cause', { value: error });
  return result;
}
