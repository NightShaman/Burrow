import { beginAntigravityAdmission } from './codex-remote-process.mjs';
import { observeMod, recordMod, modScope, childObservation } from './mod-observability.mjs';
import { executionHostRows, validRemoteTargetId } from './execution-host-identity.mjs';
import { checkPromptEnvelope } from './request-resource-budgets.mjs';
import { redactThreadRefs } from './calling-thread-grants.mjs';
import { DEFAULT_PROCESS_TIMEOUT_MS } from './process-execution-timeout.mjs';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isCoreResponseOverflow } from './core-api-dispatch.mjs';
import { randomUUID } from 'node:crypto';
import { redactProtectedText } from './redaction.mjs';
import { validSharedParticipantTags } from './mod-shared-subscriptions.mjs';
import { remoteTelemetryConfiguration } from './remote-telemetry-configuration.mjs';

const CHILD_PATH = fileURLToPath(new URL('./mod-host-child.mjs', import.meta.url));
// A hung extension handler must not hold Burrow core's HTTP request open forever.
export const DEFAULT_MOD_ROUTE_TIMEOUT_MS = 300_000;
// Optional operator budgets. Kept at the host so direct and composed hosts agree.
function operationalTimeout(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback;
}
// Leave enough room for the gateway's TERM -> KILL -> forced-settlement path,
// while still bounding a lost terminal response at the core/mod boundary.
export const SYSTEM_PROCESS_WATCHDOG_GRACE_MS = 1_500;

function finiteTimeout(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(2_147_483_647, number) : fallback;
}
function hostError(code, detail = '') {
  const error = new Error(detail ? `${code}:${detail}` : code);
  error.code = code;
  return error;
}
function safeErrorDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const parsed = JSON.parse(JSON.stringify(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}
function capabilityErrorEnvelope(error, fallback = 'mod_capability_failed') {
  const message = String(error?.message || '');
  const code = /^[a-z0-9_]+$/.test(message) ? message : fallback;
  return { error: code, ...(safeErrorDetails(error?.details) ? { errorDetails: safeErrorDetails(error.details) } : {}) };
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const NATIVE_FILESYSTEM_TOOLS = new Set(['files_read', 'files_list', 'files_find', 'files_inspect', 'files_search', 'files_write', 'files_edit']);
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;
function traceContextCarrier(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw hostError('remote_trace_context_invalid');
  const traceparent = String(value.traceparent || '').trim().toLowerCase();
  const tracestate = value.tracestate == null ? '' : String(value.tracestate).trim();
  if (!TRACEPARENT.test(traceparent) || traceparent.slice(3, 35) === '0'.repeat(32) || traceparent.slice(36, 52) === '0'.repeat(16)
    || (tracestate && (tracestate.length > 512 || /[\r\n]/.test(tracestate)))) throw hostError('remote_trace_context_invalid');
  return { traceparent, ...(tracestate ? { tracestate } : {}) };
}
function validateJsonBody(value) {
  if (value === undefined) throw hostError('mod_route_response_invalid');
  let encoded;
  try { encoded = JSON.stringify(value); } catch { throw hostError('mod_route_response_invalid'); }
  if (encoded === undefined) throw hostError('mod_route_response_invalid');
  try { return JSON.parse(encoded); } catch { throw hostError('mod_route_response_invalid'); }
}
function validateResponseHeaders(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw hostError('mod_route_response_invalid');
  const output = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!HEADER_NAME.test(name)) throw hostError('mod_route_response_invalid');
    const values = Array.isArray(raw) ? raw : [raw];
    if (!values.length || values.some((entry) => typeof entry !== 'string' || /[\r\n]/.test(entry))) throw hostError('mod_route_response_invalid');
    output[name.toLowerCase()] = Array.isArray(raw) ? [...values] : values[0];
  }
  return output;
}
// Mod HTTP responses remain JSON-only. Streaming, buffers and arbitrary structured
// clone values are deliberately outside the generic mod-host contract.
// Providers may inadvertently echo their private request, including inside result
// metadata. Strip the reserved transport field recursively without inspecting or
// rewriting ordinary command, filesystem, or metadata content.
function stripPrivateTelemetryResult(value, code) {
  let result;
  try { result = JSON.parse(JSON.stringify(value)); } catch { throw hostError(code); }
  // The parsed JSON tree has no cycles. Iteration avoids imposing a new depth or
  // metadata limit on valid process and filesystem results.
  const pending = [result];
  while (pending.length) {
    const current = pending.pop();
    if (current && typeof current === 'object') {
      for (const key of Object.keys(current)) {
        if (key === 'telemetryConfiguration') { delete current[key]; continue; }
        pending.push(current[key]);
      }
    }
  }
  return result;
}

// Preserve known operational categories without trusting arbitrary exception text.
const SYSTEM_CONTROLLER_ERROR_CODES = new Set([
  'remote_process_failed', 'remote_filesystem_failed', 'remote_configuration_failed',
  'gateway_not_connected', 'gateway_not_ready', 'gateway_disconnected', 'gateway_dispatch_failed',
  'gateway_configuration_failed', 'gateway_configuration_timeout', 'gateway_operation_id_mismatch',
  'outcome_unknown', 'operation_acceptance_not_persisted', 'gateway_terminal_evidence_missing', 'operation_id_conflict', 'operation_in_progress',
  'protected_delivery_binding_invalid', 'protected_redelivery_forbidden',
  'operation_correlation_conflict', 'operation_correlation_missing',
  'telemetry_configuration_invalid', 'telemetry_endpoint_invalid', 'telemetry_headers_invalid',
]);
function safeSystemControllerError(value, fallback) {
  return SYSTEM_CONTROLLER_ERROR_CODES.has(value) ? value : fallback;
}

function validateSystemProcessResult(value, operationId, targetId) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.tool !== 'shell_exec'
    || value.operationId !== operationId || value.targetId !== targetId || typeof value.ok !== 'boolean') throw hostError('remote_process_result_invalid');
  const result = stripPrivateTelemetryResult(value, 'remote_process_result_invalid');
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.tool !== 'shell_exec'
    || result.operationId !== operationId || result.targetId !== targetId || typeof result.ok !== 'boolean') throw hostError('remote_process_result_invalid');
  return result;
}

function jsonObject(value, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw hostError(code);
  let encoded;
  try { encoded = JSON.stringify(value); } catch { throw hostError(code); }
  if (encoded === undefined) throw hostError(code);
  let parsed;
  try { parsed = JSON.parse(encoded); } catch { throw hostError(code); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw hostError(code);
  return parsed;
}

function validateSystemFilesystemResult(value, operationId, targetId, tool) {
  const result = stripPrivateTelemetryResult(value, 'remote_filesystem_result_invalid');
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw hostError('remote_filesystem_result_invalid');
  if (result.tool !== tool || typeof result.ok !== 'boolean' || result.operationId !== operationId || result.targetId !== targetId) {
    throw hostError('remote_filesystem_result_invalid');
  }
  return result;
}

function validateRouteResult(value) {
  const envelope = value && typeof value === 'object' && !Array.isArray(value) && ('status' in value || 'headers' in value || 'body' in value);
  if (!envelope) return validateJsonBody(value);
  const status = value.status === undefined ? 200 : value.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) throw hostError('mod_route_response_invalid');
  const body = value.body === undefined ? { ok: true } : validateJsonBody(value.body);
  const headers = validateResponseHeaders(value.headers);
  return { status, ...(headers === undefined ? {} : { headers }), body };
}

// Core owns lifecycle records; mod-supplied prose is never an error detail.
// Keep logging best-effort and instance-local, including for console-only callers.
export function emitModEvent(logger, type, fields = {}, level = 'info') {
  const fallback = () => {
    try {
      const sink = typeof logger?.[level] === 'function' ? logger : console;
      sink[level]?.(JSON.stringify({ event: type, component: 'mods', level, ...fields }));
    } catch { /* A broken log sink cannot take down Core. */ }
  };
  try {
    if (typeof logger?.event !== 'function') { fallback(); return; }
    const result = logger.event(type, fields, { level, component: 'mods' });
    if (result && typeof result.catch === 'function') result.catch(fallback);
  } catch { fallback(); }
}

export function modLogIdentity(mod) {
  const id = String(mod?.id || '');
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && id.length <= 120 ? id : '[invalid-mod-id]';
}

const MAX_CHILD_OUTPUT_BYTES = 1_048_576;
const CHILD_OUTPUT_DRAIN_MS = 100;
const MAX_MOD_LOG_INPUT_CHARS = 16_384;
const MAX_MOD_LOG_CHARS = 2_000;
const MOD_LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);

// This is an operational mod-logger boundary, not a conversation/prose policy.
// Known credential fields/headers and URL credentials are projected locally;
// exact secrets obtained from this host's store supplement those schemas.
const MOD_LOG_SENSITIVE_KEY = /^(?:callingthreadevidenceref|token|accesstoken|refreshtoken|idtoken|apikey|xapikey|secret|clientsecret|password|passwd|credential|credentials|privatekey|auth|authorization|proxyauthorization|cookie|cookies|setcookie|state|oauthstate|oidcstate|code|authorizationcode|authcode|nonce|codeverifier|codechallenge)$/i;
function modLogLocation(value) {
  try {
    const url = new URL(value);
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.toString();
  } catch {
    return value.split(/[?#]/, 1)[0].replace(/^((?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/)[^/]*@/, '$1');
  }
}
function projectModLog(args, protectedValues) {
  let remaining = MAX_MOD_LOG_INPUT_CHARS;
  let nodes = 512;
  const seen = new WeakSet();
  const consume = size => { remaining -= size; if (remaining < 0 || --nodes < 0) throw new Error('mod_log_too_large'); };
  // Include brackets in URL matches: an exact-value replacement in userinfo
  // must not interrupt parsing and leave a query/auth suffix intact.
  const text = value => redactThreadRefs(redactProtectedText(value, protectedValues), '[redacted]')
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"'(){}]+/g, modLogLocation)
    .replace(/\b((?:proxy-authorization|authorization)\s*[:=]?\s*(?:Bearer|Basic)\s+)[^\s"',;\]}]+/gi, '$1[redacted]')
    .replace(/\b((?:proxy-authorization|authorization|cookie|set-cookie|x-api-key)\s*:\s*)[^\r\n"'}]+/gi, '$1[redacted]');
  const visit = (value, depth = 0, key = '') => {
    consume(typeof value === 'string' ? value.length : 8);
    if (MOD_LOG_SENSITIVE_KEY.test(key.replace(/[-_]/g, ''))) return '[redacted]';
    // Exception prose/stacks can contain unmarked credentials. Preserve only the
    // fact that an exception was logged, never its message or enumerable fields.
    if (value instanceof Error) return { errorType: 'Error', contentOmitted: true };
    if (typeof value === 'string') {
      // Also support a single JSON string without weakening mixed-argument logs.
      if (/^\s*[\[{]/.test(value)) {
        let parsed;
        try { parsed = JSON.parse(value); } catch { /* Ordinary prose. */ }
        if (parsed && typeof parsed === 'object') return JSON.stringify(visit(parsed, depth + 1));
      }
      return /(?:url|uri|href|endpoint|issuer)$/i.test(key) ? modLogLocation(text(value)) : text(value);
    }
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value !== 'object') return '[unserializable]';
    if (depth >= 12 || seen.has(value)) return '[log traversal truncated]';
    seen.add(value);
    if (Array.isArray(value)) return value.map(entry => visit(entry, depth + 1));
    const result = Object.create(null);
    for (const name in value) {
      if (!Object.hasOwn(value, name)) continue;
      consume(name.length);
      result[text(name)] = visit(value[name], depth + 1, name);
    }
    return result;
  };
  try {
    const projected = visit(args);
    return { message: projected.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry)).join(' ').slice(0, MAX_MOD_LOG_CHARS) };
  } catch { return { messageOmitted: true, reason: 'message_too_large' }; }
}

const STORE_METHODS = Object.freeze({
  settings: Object.freeze({ get: 'get', set: 'set', delete: 'delete', keys: 'listKeys', getVersioned: 'getVersioned', compareAndSet: 'compareAndSet' }),
  secrets: Object.freeze({ get: 'getSecret', set: 'setSecret', clear: 'clearSecret', has: 'hasSecret' }),
});

export function startModHost({ mod, store, logger = console, systemCapability = null, modAuthority = null, operationHolds = null, capabilities = null, capabilityTimeoutMs = null, modelCapabilityTimeoutMs = null, activationTimeoutMs = operationalTimeout('BURROW_MOD_ACTIVATION_TIMEOUT_MS', 10_000), routeTimeoutMs = operationalTimeout('BURROW_MOD_ROUTE_TIMEOUT_MS', DEFAULT_MOD_ROUTE_TIMEOUT_MS), cleanupTimeoutMs = operationalTimeout('BURROW_MOD_CLEANUP_TIMEOUT_MS', 5_000), systemProcessWatchdogGraceMs = SYSTEM_PROCESS_WATCHDOG_GRACE_MS, onUnavailable = null, onSystemControllerReady = null, onSystemControllerUnavailable = null, deferRuntimeLogging = false } = {}) {
  if (!store) throw hostError('mod_store_required', mod?.id);
  const child = fork(CHILD_PATH, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'advanced' });
  const pending = new Map();
  let sequence = 0;
  let activationSettled = false;
  let activationSucceeded = false;
  let activationCommitted = !deferRuntimeLogging;
  let exitDetails = null;
  let disconnectTimer = null;
  let outputDrainTimer = null;
  let unavailableCode = null;
  const modId = modLogIdentity(mod);
  const logProtectedValues = new Set();
  const output = { stdout: { bytes: 0, capped: false }, stderr: { bytes: 0, capped: false } };
  // Drain continuously without buffering, decoding, or forwarding raw content. A
  // child can print credentials or megabytes without creating a log flood.
  for (const stream of ['stdout', 'stderr']) {
    child[stream].on('data', chunk => {
      const entry = output[stream];
      const first = entry.bytes === 0;
      entry.capped ||= entry.bytes + chunk.length > MAX_CHILD_OUTPUT_BYTES;
      entry.bytes = Math.min(MAX_CHILD_OUTPUT_BYTES, entry.bytes + chunk.length);
      if (first) emitModEvent(logger, 'mod_child_output', { modId, stream, contentOmitted: true, classification: 'unstructured_output' });
    });
  }
  const outputDiagnostics = () => ({ stdout: { ...output.stdout }, stderr: { ...output.stderr } });
  let runCompletionHandler = false;
  let minionCompletionHandler = false;
  let agentDeletedHandler = false;
  let operatorDecisionHandler = false;
  let stopped = false;
  let closing = false;
  let admissionsPaused = false;
  let closePromise = null;
  let shutdownError = null;
  let unavailable = false;
  let systemControllerReady = false;
  // A capability grant alone need not register a controller. Once activation
  // does register one, a live child without that controller is not a healthy
  // publication candidate (it can still serve routes and register again).
  let systemControllerRegistered = false;
  const controllerInstanceId = systemCapability ? randomUUID() : null;
  const pendingSystemProcess = new Map();
  const pendingSystemConfiguration = new Map();
  const pendingSystemHostDescriptions = new Map();
  const pendingOutputPages = new Map();
  const pendingSystemHostLists = new Map();
  const pendingCodex = new Map();
  // Native processes live between RPCs. Keep only their transport identities,
  // never prompts, credentials, stdin or output. An uncertain open remains busy
  // until terminal evidence or explicit controller shutdown reconciles it.
  const nativeSessions = new Map();
  const nativeSessionKey = (targetId, runtime, operationId) =>
    typeof targetId === 'string' && targetId && typeof operationId === 'string' && operationId
      ? JSON.stringify([targetId, runtime, operationId]) : null;
  const activeOperationCount = () => pending.size + activeCapabilities.size
    + pendingSystemProcess.size + pendingSystemFilesystem.size + pendingCodex.size + nativeSessions.size;
  function settleNativeSession(entry, result) {
    if (!entry.sessionKey || !entry.nativeSession || nativeSessions.get(entry.sessionKey) !== entry.nativeSession
      || !result || typeof result !== 'object') return;
    // A response about another operation is not terminal evidence for this one.
    if (result.operationId != null && result.operationId !== entry.operationId) return;
    if (entry.action === 'open' && result.readProtocol === 1) {
      entry.nativeSession.sequenced = true;
      entry.nativeSession.readProof = result.readProof;
    }
    if (entry.nativeSession.sequenced) {
      if (entry.action === 'read' && entry.ack && entry.proofMatches && result.operationId === entry.operationId
        && result.sequence === entry.sequence && result.acknowledged === true && result.done === true)
        nativeSessions.delete(entry.sessionKey);
      return;
    }
    if ((entry.action === 'read' && result.done === true)
      || (entry.action === 'close' && result.closed === true)) nativeSessions.delete(entry.sessionKey);
  }
  const activeCapabilities = new Map();
  const cancelCapabilities = () => { for (const { controller } of activeCapabilities.values()) controller.abort(hostError("mod_capability_shutdown")); activeCapabilities.clear(); capabilities?.dispose?.(); };
  // Only one unacknowledged page per request. A blocked or disconnected
  // consumer must not pin a PostgreSQL transaction indefinitely.
  async function deliverReportPage(requestId, rows) {
    const entry = activeCapabilities.get(requestId);
    if (!entry || entry.method !== 'readReport') throw hostError('mod_capability_cancelled');
    const { signal } = entry.controller;
    signal.throwIfAborted();
    const pageId = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers();
    const stop = () => reject(hostError('mod_capability_cancelled'));
    const timer = setTimeout(stop, operationalTimeout('BURROW_MOD_REPORT_PAGE_TIMEOUT_MS', 10_000));
    signal.addEventListener('abort', stop, { once: true });
    entry.ack = message => {
      if (message.pageId === pageId) message.ok === true ? resolve() : stop();
    };
    try {
      child.send({ type: 'report-page', requestId, pageId, rows }, error => { if (error) stop(); });
      await promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      delete entry.ack;
    }
  }
  async function serviceCapabilityRequest(message) {
    const requestId = String(message?.requestId || "");
    if (!requestId || requestId.length > 128 || closing || stopped || !child.connected) return;
    // Never replace the controller of an in-flight request with a forged ID.
    if (activeCapabilities.has(requestId)) return;
    if (admissionsPaused) {
      child.send({ type: "capability-result", requestId, error: "mod_busy" }, () => {}); return;
    }
    const controller = new AbortController();
    const parentInvocationId = String(message.parentInvocationId || "");
    const invocation = pending.get(parentInvocationId);
    const followThroughRegister = message.method === 'registerFollowThrough';
    // A pin read is admitted only inside a live Core-owned shared-context
    // resolution. It is not a tool invocation and grants no other authority.
    const pinTaskRead = message.method === 'readPinTask';
    const regularWrite = ['updateBoardTask', 'sendGroupMessage'].includes(message.method);
    const parentRequired = message.method === 'readRuntimeDiagnostics' || message.method === 'requestCoreApi' || message.method.startsWith('management') || followThroughRegister || pinTaskRead || regularWrite;
    if (parentRequired && parentInvocationId && !invocation) {
      child.send({ type: "capability-result", requestId, error: regularWrite ? 'mod_tool_caller_required' : message.method === 'requestCoreApi' ? 'core_api_caller_required' : message.method.startsWith('management') ? 'mod_management_caller_required' : followThroughRegister ? 'mod_follow_through_caller_required' : pinTaskRead ? 'pin_task_context_required' : 'mod_diagnostic_caller_required' }, () => {}); return;
    }
    if (!parentRequired && parentInvocationId && !invocation) { child.send({ type: "capability-result", requestId, error: "mod_capability_cancelled" }, () => {}); return; }
    if (!capabilities || !["readReport", "listBoardProjects", "listBoardTasks", "readBoardTask", "updateBoardTask", "listGroupRooms", "readGroupRoom", "sendGroupMessage", "requestModConversationV1", "registerContinuity", "recallContinuity", "requestCoreApi", "readPinTask", "managementInventory", "managementSubmit", "managementOperation", "readRuntimeDiagnostics", "listOwnedAgents", "createOwnedAgent", "readOwnedAgent", "updateOwnedAgent", "removeOwnedAgent", "getOwnedAgentReferenceImage", "putOwnedAgentReferenceImage", "removeOwnedAgentReferenceImage", "listAgents", "listAgentRunCompletions", "readAgentRunActivity", "getOperatorIdentity", "getOperatorTimezone", "requestOperatorDecision", "readOperatorDecision", "listOperatorDecisions", "listOperatorDecisionEvents", "listConversations", "readConversation", "listModels", "generateText", "submitGeneration", "readGeneration", "minionCatalog", "submitMinion", "readMinion", "cancelMinion", "registerFollowThrough", "completeFollowThrough", "submitExternalTurn", "readExternalTurn", "readExternalTurnAttachment", "cancelExternalTurn", "createExternalSession", "readExternalSessionModel", "setExternalSessionModel", "getForgeImageStatus", "createForgeImage", "readForgeImageJob", "publishForgeImageJob", "getForgeReferenceImage", "putForgeReferenceImage", "removeForgeReferenceImage", "listScheduledJobs", "readScheduledJob", "createScheduledJob", "updateScheduledJob", "deleteScheduledJob", "listScheduledJobRuns", "triggerScheduledJob"].includes(message.method)) {
      child.send({ type: "capability-result", requestId, error: "mod_capability_unavailable" }, () => {}); return;
    }
    // Recheck the serialized request independently of the child.
    activeCapabilities.set(requestId, { controller, parentInvocationId, method: message.method, startedAt: Date.now() });
    const configuredTimeout = message.method === "generateText" ? modelCapabilityTimeoutMs : capabilityTimeoutMs;
    const deadline = message.method === 'requestCoreApi' ? 0 : Number(configuredTimeout);
    const timer = Number.isFinite(deadline) && deadline > 0
      ? setTimeout(() => controller.abort(hostError("mod_capability_timeout")), deadline)
      : null;
    let onAbort;
    try {
      checkPromptEnvelope(message);
      // Install rejection before invoking even a synchronous reader. Deferring
      // invocation also catches synchronous throws and already-aborted signals.
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(controller.signal.reason || hostError("mod_capability_cancelled"));
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      });
      const result = await Promise.race([cancelled, Promise.resolve().then(() => {
        if (controller.signal.aborted) throw controller.signal.reason;
        let caller = ['readGroupRoom','readConversation'].includes(message.method) ? (invocation?.trustedCaller || invocation?.contextRecipient || null) : null;
        const management = message.method.startsWith('management');
        const coreApi = message.method === 'requestCoreApi';
        let parent = null;
        if (message.method === 'readRuntimeDiagnostics' || management || coreApi || regularWrite) {
          if (coreApi && !(mod.systemCapabilities || []).includes('core-api-v1')) throw hostError('mod_capability_unavailable');
          if (management && !(mod.systemCapabilities || []).includes('mod-management-v1')) throw hostError('mod_capability_unavailable');
          parent = pending.get(String(message.parentInvocationId || ''));
          if (!parent?.trustedCaller || !parent.routeId?.startsWith('tool:')) throw hostError(regularWrite ? 'mod_tool_caller_required' : coreApi ? 'core_api_caller_required' : management ? 'mod_management_caller_required' : 'mod_diagnostic_caller_required');
          caller = parent.trustedCaller;
        }
        if (followThroughRegister) {
          parent = pending.get(String(message.parentInvocationId || ''));
          if (!parent?.trustedCaller || !parent.routeId?.startsWith('tool:') || parent.trustedCaller.groupChannelId || parent.trustedCaller.groupChannelContext) throw hostError('mod_follow_through_caller_required');
          caller = parent.trustedCaller;
        }
        if (pinTaskRead) {
          // The child may never name the agent it is reading on behalf of.
          const supplied = message.input;
          if (supplied && typeof supplied === 'object' && !Array.isArray(supplied)
            && ['caller', 'agentId', 'agentIds', 'sessionId', 'runId'].some(key => key in supplied)) throw hostError('pin_task_caller_forbidden');
          parent = pending.get(String(message.parentInvocationId || ''));
          // Recipient identity comes from Core's own captured shared-context
          // request; a detached, expired or differently routed parent cannot read.
          if (!parent?.contextRecipient || parent.routeId !== 'shared-context') throw hostError('pin_task_context_required');
          caller = parent.contextRecipient;
        }
        const assertCallerActive = () => {
          if (controller.signal.aborted || !parent || pending.get(String(message.parentInvocationId || '')) !== parent) throw hostError(regularWrite ? 'mod_tool_caller_required' : coreApi ? 'core_api_caller_required' : followThroughRegister ? 'mod_follow_through_caller_required' : pinTaskRead ? 'pin_task_context_required' : 'mod_management_caller_required');
        };
        return observeMod(modId, `capability.${message.method}`, () => capabilities[message.method](message.input, { signal: controller.signal, caller, assertCallerActive, waitForCaller: parent?.completed, onContinuityRecall: invocation?.onContinuityRecall, ...(message.method === 'readReport' ? { onPage: rows => deliverReportPage(requestId, rows) } : {}) }), undefined, invocation?.observation);
      })]);
      if (result === undefined) throw hostError("mod_capability_output_invalid");
      if (!controller.signal.aborted && !closing && child.connected) child.send({ type: "capability-result", requestId, result }, () => {});
    } catch (error) {
      // Adapter abort errors can win the race; preserve the host cancellation cause.
      if (controller.signal.aborted) error = controller.signal.reason || hostError("mod_capability_cancelled");
      // A child-provided code or diagnostic is not evidence of a Core overflow.
      const overflow = invocation && message.method === 'requestCoreApi' && isCoreResponseOverflow(error);
      if (overflow) invocation.overflow ??= { receipt: randomUUID(), error };
      if (!closing && child.connected) child.send({ type: "capability-result", requestId, ...capabilityErrorEnvelope(error),
        ...(overflow ? { overflowReceipt: invocation.overflow.receipt } : {}) }, () => {});
    } finally { controller.signal.removeEventListener("abort", onAbort); clearTimeout(timer); if (activeCapabilities.get(requestId)?.controller === controller) activeCapabilities.delete(requestId); }
  }
  const cancelInvocationCapabilities = requestId => { for (const entry of activeCapabilities.values()) if (entry.parentInvocationId === requestId) entry.controller.abort(hostError("mod_capability_cancelled")); };
  const pendingSystemFilesystem = new Map();
  const operationIdentity = (kind, requestId, operationId, targetId, tool) => ({
    kind, modId: mod.id, controllerInstanceId, requestId, operationId, targetId, tool,
  });
  const persistOperation = identity => {
    const { operationId, targetId } = identity;
    if (operationHolds?.hasOperation(mod.id, operationId, targetId) || (tracksDispatch &&
      [...pendingSystemProcess.values(), ...pendingSystemFilesystem.values()].some(entry =>
        entry.operationId === operationId && entry.targetId === targetId))) {
      throw Object.assign(hostError('operation_in_progress'), { retryable: false });
    }
    if (!supportsRestoredLookup || !operationHolds) return false;
    try { operationHolds.persist(identity); return true; }
    catch { throw Object.assign(hostError('operation_acceptance_not_persisted'), { retryable: false }); }
  };
  const unknownOperationOutcome = () => Object.assign(hostError('outcome_unknown'), { retryable: false });
  const rejectSystemProcesses = (code = 'remote_process_controller_unavailable', { preserveOperations = false } = {}) => {
    const error = hostError(code);
    for (const [requestId, entry] of pendingSystemProcess) {
      clearTimeout(entry.dispatchTimer);
      clearTimeout(entry.watchdogTimer);
      entry.abortSignal?.removeEventListener?.('abort', entry.cancel);
      entry.clientSettled = true;
      entry.reject(entry.tracksDispatch && !child.connected ? unknownOperationOutcome() : error);
      // Rejecting a caller is not proof that the child handler terminated.
      // Keep its identity until the matching result or host shutdown/exit.
      if (!preserveOperations) pendingSystemProcess.delete(requestId);
    }
    for (const entry of pendingSystemConfiguration.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pendingSystemConfiguration.clear();
    for (const entry of pendingSystemHostDescriptions.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pendingSystemHostDescriptions.clear();
    for (const entry of pendingSystemHostLists.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pendingSystemHostLists.clear();
    for (const entry of pendingOutputPages.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pendingOutputPages.clear();
    for (const [requestId, entry] of pendingCodex) {
      clearTimeout(entry.timer);
      entry.clientSettled = true;
      entry.reject(error);
      // Withdrawal rejects the caller, not the remote process. Keep uncertain
      // opens correlated so a late completion after a racing close re-arms its
      // lifetime. Other RPCs can be reconciled by a fresh terminal read/close.
      if (!preserveOperations || entry.action !== 'open') pendingCodex.delete(requestId);
    }
    if (!preserveOperations) nativeSessions.clear();
  };
  const rejectSystemFilesystems = (code = 'remote_native_filesystem_controller_unavailable', { preserveOperations = false } = {}) => {
    const error = hostError(code);
    for (const [requestId, entry] of pendingSystemFilesystem) {
      entry.abortSignal?.removeEventListener?.('abort', entry.cancel);
      entry.clientSettled = true;
      entry.reject(entry.tracksDispatch && !child.connected ? unknownOperationOutcome() : error);
      if (!preserveOperations) pendingSystemFilesystem.delete(requestId);
    }
  };
  // A correlated child reply may only report a transport failure. Release work
  // on a validated result or the provider's explicit terminal/not-started proof,
  // never on correlation or caller rejection alone.
  const settleSystemOperation = (message, entries, validate, fallback, invalid) => {
    if (message.protocol !== systemCapability || message.controllerInstanceId !== controllerInstanceId) return;
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const entry = entries.get(requestId);
    if (!entry || message.operationId !== entry.operationId || message.targetId !== entry.targetId) return;
    let result, error;
    let terminal = false;
    if (message.ok === true) {
      try { result = validate(message.result, entry); terminal = true; }
      catch { error = hostError(invalid); }
    } else {
      error = hostError(safeSystemControllerError(message.error, fallback));
      if (error.code === 'outcome_unknown') error.retryable = false;
      terminal = message.ok === false && error.code !== 'outcome_unknown' && ['terminal', 'not-started'].includes(message.operationState);
    }
    clearTimeout(entry.dispatchTimer);
    clearTimeout(entry.watchdogTimer);
    entry.abortSignal?.removeEventListener?.('abort', entry.cancel);
    const clientSettled = entry.clientSettled;
    entry.clientSettled = true;
    if (terminal && entry.durable) {
      const identity = operationIdentity(entry.tool ? 'filesystem' : 'process', requestId, entry.operationId, entry.targetId, entry.tool ?? 'shell_exec');
      try { terminal = operationHolds.clearTerminal({ ...identity, state: message.ok ? 'terminal' : message.operationState }); }
      catch { terminal = false; logger.warn?.('core_operation_hold_cleanup_failed'); }
    }
    if (terminal) {
      entries.delete(requestId);
      // A deliberate same-identity replay may return terminal evidence for an
      // earlier uncertain dispatch. Never replay automatically or retain payloads.
      // Not-started proves only this call did not run; it cannot retire prior work.
      if (message.ok === true || message.operationState === 'terminal') {
        for (const [oldId, old] of entries) {
          if (!old.durable && old.clientSettled && old.operationId === entry.operationId && old.targetId === entry.targetId && old.tool === entry.tool)
            entries.delete(oldId);
        }
      }
    }
    if (!clientSettled) { if (error) entry.reject(error); else entry.resolve(result); }
  };
  // Restored holds have no execution payload or live caller. Probe using a
  // separate IPC request and keep the original controller/request IDs intact.
  let supportsRestoredLookup = false;
  let tracksDispatch = false;
  let restoredProbe = null;
  let restoredRetry = null;
  let restoredIndex = 0;
  const lookupAvailable = () => supportsRestoredLookup && activationCommitted && systemControllerReady
    && !admissionsPaused && !closing && !stopped && child.connected;
  function scheduleRestoredLookup() {
    if (restoredRetry || restoredProbe || !lookupAvailable() || !operationHolds?.restoredForMod?.(mod.id)?.length) return;
    restoredRetry = setTimeout(async () => {
      restoredRetry = null;
      if (!lookupAvailable() || !modAuthority) return;
      try { await modAuthority.assertAllowed(mod.id, 'execution-provider-v1'); }
      catch { scheduleRestoredLookup(); return; }
      if (!lookupAvailable() || restoredProbe) return;
      const records = operationHolds.restoredForMod(mod.id);
      if (!records.length) return;
      const original = records[restoredIndex++ % records.length];
      const requestId = randomUUID();
      const finish = () => {
        if (restoredProbe?.requestId !== requestId) return;
        clearTimeout(restoredProbe.timer);
        restoredProbe = null;
        scheduleRestoredLookup();
      };
      const timer = setTimeout(finish, 8_000);
      timer.unref?.();
      restoredProbe = { requestId, original, timer, finish };
      try {
        child.send({ type: 'system-controller-restored-lookup', protocol: systemCapability,
          controllerInstanceId, requestId, original }, error => { if (error) finish(); });
      } catch { finish(); }
    }, 1_000);
    restoredRetry.unref?.();
  }
  const revokeSystemController = (code) => {
    clearTimeout(restoredRetry);
    clearTimeout(restoredProbe?.timer);
    restoredRetry = restoredProbe = null;
    const shutdown = code === 'system_controller_shutdown';
    const options = { preserveOperations: !shutdown && (!stopped || (tracksDispatch && !closing)) };
    rejectSystemProcesses(shutdown ? 'remote_process_controller_closed' : 'remote_process_controller_unavailable', options);
    rejectSystemFilesystems(shutdown ? 'remote_native_filesystem_controller_closed' : 'remote_native_filesystem_controller_unavailable', options);
    if (!systemControllerReady) return;
    systemControllerReady = false;
    onSystemControllerUnavailable?.(code);
  };
  const markUnavailable = (code) => {
    if (unavailable || closing) return;
    unavailable = true;
    capabilities?.suspendContinuity?.();
    unavailableCode = code;
    revokeSystemController(code);
    onUnavailable?.(code);
  };
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });

  const rejectPending = (error) => {
    for (const [requestId, entry] of pending) { cancelInvocationCapabilities(requestId); clearTimeout(entry.timer); entry.abortSignal?.removeEventListener('abort', entry.cancel); entry.reject(error); }
    pending.clear();
  };

  function replyStore(requestId, payload) {
    if (!child.connected || stopped || closing) return;
    child.send({ type: 'store-result', requestId, ...payload }, () => {});
  }

  async function serviceStoreRequest(message) {
    const requestId = String(message?.requestId || '');
    if (!requestId || stopped || closing) return;
    const method = STORE_METHODS[message.scope]?.[message.method];
    if (!method) {
      replyStore(requestId, { error: 'mod_store_method_invalid' });
      return;
    }
    try {
      const args = Array.isArray(message.args) ? message.args : [];
      // The store was constructed from the manifest ID. Any child-supplied modId
      // is deliberately ignored and can never select another namespace.
      const result = await store[method](...args);
      // Record before replying: a child may immediately log the retrieved value.
      // Keep older values after rotation/clear while this process can retain them.
      if (method === 'getSecret' && typeof result === 'string' && result && child.connected && !stopped && !closing) logProtectedValues.add(result);
      replyStore(requestId, { result });
    } catch {
      // Store failures are intentionally opaque: values, keys, SQL and secrets
      // must not be reflected into IPC errors or logs.
      replyStore(requestId, { error: 'mod_store_operation_failed' });
    }
  }

  let resolveActivation;
  let rejectActivation;
  const activated = new Promise((resolve, reject) => { resolveActivation = resolve; rejectActivation = reject; });
  const activationTimer = setTimeout(() => {
    if (activationSettled) return;
    activationSettled = true;
    const error = hostError('mod_activation_timeout', mod.id);
    rejectActivation(error);
    child.kill('SIGKILL');
  }, finiteTimeout(activationTimeoutMs, 10_000));

  child.on('message', (message) => {
    if (message?.type === 'report-ack') { activeCapabilities.get(message.requestId)?.ack?.(message); return; }
    if (message?.type === 'capability-request') { serviceCapabilityRequest(message); return; }
    if (message?.type === 'capability-cancel') {
      const entry = activeCapabilities.get(message.requestId);
      if (entry) entry.controller.abort(hostError('mod_capability_cancelled'));
      return;
    }
    if (message?.type === 'store-request') {
      const write = serviceStoreRequest(message);
      const writes = pending.get(message.parentInvocationId)?.threadLifecycle?.writes;
      if (writes && message.scope === 'settings' && ['set', 'compareAndSet'].includes(message.method)) {
        writes.add(write);
        const done = () => writes.delete(write);
        write.then(done, done);
      }
      return;
    }
    if (message?.type === 'mod-observation') {
      childObservation(modId, message, pending.get(message.parentInvocationId)?.observation);
      return;
    }
    if (message?.type === 'log') {
      if (!MOD_LOG_LEVELS.has(message.level) || !Array.isArray(message.args)) return;
      const fields = { modId, ...projectModLog(message.args, [...logProtectedValues]) };
      if (['warn','error'].includes(message.level)) recordMod(modId, 'host.log', message.level);
      emitModEvent(logger, 'mod_log', fields, message.level);
      return;
    }
    if (message?.type === 'system-controller-ready') {
      if (systemCapability !== 'execution-provider-v1' || message.protocol !== systemCapability || systemControllerReady) {
        markUnavailable('system_controller_registration_invalid');
        if (!stopped) child.kill('SIGKILL');
        return;
      }
      tracksDispatch = message.tracksDispatch === true || message.restoredLookup === true;
      supportsRestoredLookup = message.restoredLookup === true;
      systemControllerReady = true;
      systemControllerRegistered = true;
      try {
        scheduleRestoredLookup();
        onSystemControllerReady?.(createSystemControllerProxy());
      } catch {
        // IPC EventEmitter callbacks are outside loadMods' async try/catch.
        // Reject activation here rather than crashing the core process.
        if (!activationSettled) {
          activationSettled = true;
          clearTimeout(activationTimer);
          rejectActivation(hostError('system_controller_registration_failed', mod.id));
        }
        markUnavailable('system_controller_registration_failed');
        if (!stopped) child.kill('SIGKILL');
      }
      return;
    }
    if (message?.type === 'system-controller-unregistered') {
      revokeSystemController('system_controller_unregistered');
      return;
    }
    if (message?.type === 'system-controller-filesystem-result') {
      settleSystemOperation(message, pendingSystemFilesystem,
        (result, entry) => validateSystemFilesystemResult(result, entry.operationId, entry.targetId, entry.tool),
        'remote_filesystem_failed', 'remote_filesystem_result_invalid');
      return;
    }
    if (message?.type === 'system-controller-configuration-result') {
      if (message.protocol !== systemCapability || message.controllerInstanceId !== controllerInstanceId) return;
      const requestId = typeof message.requestId === 'string' ? message.requestId : '';
      const entry = pendingSystemConfiguration.get(requestId);
      if (!entry) return;
      pendingSystemConfiguration.delete(requestId);
      clearTimeout(entry.timer);
      if (message.ok !== true) entry.reject(hostError(safeSystemControllerError(message.error, 'remote_configuration_failed')));
      else {
        try { entry.resolve(stripPrivateTelemetryResult(message.result, 'remote_configuration_result_invalid')); }
        catch { entry.reject(hostError('remote_configuration_result_invalid')); }
      }
      return;
    }
    if (message?.type === 'system-controller-codex-result') {
      if (message.protocol !== systemCapability || message.controllerInstanceId !== controllerInstanceId) return;
      const entry = pendingCodex.get(message.requestId); if (!entry) return;
      pendingCodex.delete(message.requestId); clearTimeout(entry.timer);
      // An earlier close can race an open still executing in the provider.
      // Rearm its lifetime on completion, including a late/uncertain outcome.
      if (entry.action === 'open' && entry.sessionKey && !nativeSessions.has(entry.sessionKey))
        nativeSessions.set(entry.sessionKey, entry.nativeSession);
      if (message.ok === true) {
        settleNativeSession(entry, message.result);
        if (!entry.clientSettled) entry.resolve(message.result);
      } else if (!entry.clientSettled) entry.reject(hostError(entry.action === 'read' && message.interrupted === true
        ? 'native_read_interrupted' : 'codex_remote_rpc_failed'));
      return;
    }
    if (message?.type === 'system-controller-output-result') {
      if (message.protocol !== systemCapability || message.controllerInstanceId !== controllerInstanceId) return;
      const entry = pendingOutputPages.get(message.requestId);
      if (!entry || message.targetId !== entry.targetId || message.operationId !== entry.operationId) return;
      pendingOutputPages.delete(message.requestId);
      clearTimeout(entry.timer);
      if (!message.ok || message.result?.operationId !== entry.operationId) entry.reject(hostError('output_unavailable'));
      else entry.resolve(message.result);
      return;
    }
    if (message?.type === 'system-controller-host-list-result') {
      if (message.protocol !== systemCapability || message.controllerInstanceId !== controllerInstanceId) return;
      const entry = pendingSystemHostLists.get(message.requestId);
      if (!entry) return;
      pendingSystemHostLists.delete(message.requestId);
      clearTimeout(entry.timer);
      if (message.ok !== true) entry.reject(hostError(message.unsupported === true ? 'remote_host_listing_unsupported' : 'remote_host_listing_failed'));
      else if (!Array.isArray(message.result)) entry.reject(hostError('remote_host_listing_invalid'));
      else entry.resolve(executionHostRows(message.result));
      return;
    }
    if (message?.type === 'system-controller-host-description-result') {
      if (message.protocol !== systemCapability || message.controllerInstanceId !== controllerInstanceId) return;
      const entry = pendingSystemHostDescriptions.get(message.requestId);
      if (!entry || message.targetId !== entry.targetId) return;
      pendingSystemHostDescriptions.delete(message.requestId);
      clearTimeout(entry.timer);
      if (message.ok !== true) entry.reject(hostError('remote_host_description_failed'));
      else {
        try {
          const encoded = JSON.stringify(message.result);
          if (encoded === undefined || encoded.length > 8_192) throw new Error('invalid');
          const result = JSON.parse(encoded);
          entry.resolve(result === null ? null : jsonObject(result, 'remote_host_description_invalid'));
        } catch { entry.reject(hostError('remote_host_description_invalid')); }
      }
      return;
    }
    if (message?.type === 'system-controller-restored-lookup-result') {
      const probe = restoredProbe;
      if (!probe || !lookupAvailable() || message.protocol !== systemCapability
        || message.controllerInstanceId !== controllerInstanceId || message.requestId !== probe.requestId) return;
      try {
        const evidence = message.evidence;
        if (evidence?.state === 'terminal' && Object.keys(probe.original).every(key => evidence[key] === probe.original[key])) {
          operationHolds.clearTerminal(evidence);
        }
      } catch { logger.warn?.('core_operation_hold_cleanup_failed'); }
      finally { probe.finish(); }
      return;
    }
    if (message?.type === 'system-controller-process-result') {
      settleSystemOperation(message, pendingSystemProcess,
        (result, entry) => validateSystemProcessResult(result, entry.operationId, entry.targetId),
        'remote_process_failed', 'remote_process_result_invalid');
      return;
    }
    if (message?.type === 'shutdown-failed') {
      shutdownError = hostError('mod_cleanup_failed', message.error);
      return;
    }
    if (!activationSettled && message?.type === 'activated') {
      activationSettled = true;
      clearTimeout(activationTimer);
      const routes = message.routes || [];
      if (message.scheduledCallbacks !== undefined && (!Array.isArray(message.scheduledCallbacks) || message.scheduledCallbacks.some(value => !value || typeof value.id !== 'string' || !/^[A-Za-z0-9._-]{1,96}$/.test(value.id)) || new Set(message.scheduledCallbacks.map(value => value.id)).size !== message.scheduledCallbacks.length)) { rejectActivation(hostError('mod_activation_failed')); return; }
      routes.scheduledCallbacks = message.scheduledCallbacks || [];
      routes.diagnosticsSupported = message.diagnostics === true;
      routes.secretReferenceSchemes = Array.isArray(message.secretReferenceSchemes) && message.secretReferenceSchemes.every(scheme => typeof scheme === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(scheme)) ? [...new Set(message.secretReferenceSchemes)] : [];
      const pages = message.secretReferencePageSchemes ?? [];
      if (!Array.isArray(pages) || pages.some(scheme => !routes.secretReferenceSchemes.includes(scheme))) {
        rejectActivation(hostError('mod_activation_failed')); return;
      }
      routes.secretReferencePageSchemes = [...new Set(pages)];
      if (message.runCompletionHandler !== undefined && typeof message.runCompletionHandler !== 'boolean') { rejectActivation(hostError('mod_activation_failed')); return; }
      runCompletionHandler = message.runCompletionHandler === true;
      if (message.minionCompletionHandler !== undefined && typeof message.minionCompletionHandler !== 'boolean') { rejectActivation(hostError('mod_activation_failed')); return; }
      minionCompletionHandler = message.minionCompletionHandler === true;
      if (message.agentDeletedHandler !== undefined && typeof message.agentDeletedHandler !== 'boolean') { rejectActivation(hostError('mod_activation_failed')); return; }
      agentDeletedHandler = message.agentDeletedHandler === true;
      if (message.operatorDecisionHandler !== undefined && typeof message.operatorDecisionHandler !== 'boolean') { rejectActivation(hostError('mod_activation_failed')); return; }
      operatorDecisionHandler = message.operatorDecisionHandler === true;
      if (typeof message.agentContext !== 'boolean') { rejectActivation(hostError('mod_activation_failed')); return; }
      routes.agentContextSupported = message.agentContext;
      routes.agentDeletedSupported = agentDeletedHandler;
      // Older hosts without shared registration remain compatible.
      if (message.sharedContext !== undefined && typeof message.sharedContext !== 'boolean') { rejectActivation(hostError('mod_activation_failed')); return; }
      routes.projectActivitySupported = message.projectActivity === true;
      routes.sharedContextSupported = message.sharedContext === true;
      if (message.sharedContextParticipantTags !== undefined) {
        if (!routes.sharedContextSupported || !validSharedParticipantTags(message.sharedContextParticipantTags)) { rejectActivation(hostError('mod_activation_failed')); return; }
        routes.sharedContextParticipantTags = Object.freeze([...message.sharedContextParticipantTags]);
      }
      routes.tools = message.tools;
      activationSucceeded = true;
      resolveActivation(routes);
      return;
    }
    if (!activationSettled && message?.type === 'activation-failed') {
      activationSettled = true;
      clearTimeout(activationTimer);
      rejectActivation(hostError('mod_activation_failed', message.error));
      return;
    }
    if (message?.type !== 'result') return;
    const entry = pending.get(message.requestId);
    if (!entry) return;
    if (entry.threadLifecycle) entry.threadLifecycle.awaitingReply = false;
    pending.delete(message.requestId);
    cancelInvocationCapabilities(message.requestId);
    clearTimeout(entry.timer);
    entry.abortSignal?.removeEventListener('abort', entry.cancel);
    if (message.error) {
      const diagnostic = message.diagnostic && typeof message.diagnostic === 'object' && /^[a-z0-9_]{1,80}$/.test(String(message.diagnostic.errorCode || ''))
        ? { errorCode: String(message.diagnostic.errorCode), errorType: ['Error','TypeError','RangeError'].includes(message.diagnostic.errorType) ? message.diagnostic.errorType : 'Error', stage: 'mod_route' } : null;
      if (entry.overflow && message.overflowReceipt === entry.overflow.receipt) {
        const error = entry.overflow.error;
        error.message = 'core_api_response_too_large: Outcome unknown. Verify before retrying; the operation may have completed.';
        error.details = { outcome: 'unknown', retrySafe: false };
        error.diagnostic = { errorCode: error.code, errorType: 'Error', stage: 'mod_route' };
        entry.reject(error);
        return;
      }
      const error = hostError('mod_route_failed');
      if (diagnostic) error.diagnostic = diagnostic;
      const status = Number(message.statusCode);
      error.statusCode = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
      entry.reject(error);
    } else {
      try { entry.resolve((entry.routeId === 'agent-run-completion' || entry.routeId === 'agent-deleted' || entry.routeId === 'minion-completion' || entry.routeId === 'operator-decision-changed')
        ? (message.result == null ? null : validateJsonBody(message.result))
        : (entry.routeId === 'project-activity' || entry.routeId === 'agent-context' || entry.routeId === 'shared-context') ? message.result
          : entry.routeId?.startsWith('diagnostic-') || entry.routeId?.startsWith('secret-reference-') || entry.routeId?.startsWith('tool:')
            ? validateJsonBody(message.result) : validateRouteResult(message.result)); }
      catch { entry.reject(hostError('mod_route_response_invalid')); }
    }
  });

  child.on('disconnect', () => {
    const error = hostError('mod_host_disconnected');
    if (!activationSettled) {
      activationSettled = true;
      clearTimeout(activationTimer);
      rejectActivation(error);
    }
    rejectPending(error);
    cancelCapabilities();
    markUnavailable('mod_host_disconnected');
    // An exiting process usually disconnects before its exit event. Give that
    // event time to preserve the real exit code/signal instead of overwriting it
    // with Core's SIGKILL. A child that only drops IPC is still bounded.
    if (!stopped && !closing) disconnectTimer = setTimeout(() => { if (!stopped) child.kill('SIGKILL'); }, 100);
  });
  child.once('exit', (code, signal) => {
    if (!closing) recordMod(modId, 'host.exit', 'error');
    stopped = true;
    // Controller exit cannot prove a remote operation terminated. Preserve
    // dispatch-aware holds; legacy controllers retain their prior exit boundary.
    rejectSystemProcesses('remote_process_controller_closed', { preserveOperations: tracksDispatch && !closing });
    rejectSystemFilesystems('remote_native_filesystem_controller_closed', { preserveOperations: tracksDispatch && !closing });
    exitDetails = { exitCode: code, signal: signal || null };
    clearTimeout(disconnectTimer);
    clearTimeout(activationTimer);
    const error = hostError('mod_host_exited', `${code ?? 'null'}:${signal || 'none'}`);
    if (!activationSettled) {
      activationSettled = true;
      rejectActivation(error);
    }
    rejectPending(error);
    cancelCapabilities();
    markUnavailable('mod_host_exited');
    resolveExit({ code, signal });
    // A mod may spawn descendants inheriting these pipes. They cannot delay
    // Core cleanup indefinitely after the owned child has already exited.
    outputDrainTimer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, CHILD_OUTPUT_DRAIN_MS);
  });
  // close follows exit AND drained stdio; one terminal record covers the
  // disconnect/error/exit cascade and contains actionable process status.
  child.once('close', (code, signal) => {
    clearTimeout(disconnectTimer);
    clearTimeout(outputDrainTimer);
    exitDetails ||= { exitCode: code, signal: signal || null };
    logProtectedValues.clear();
    resolveClosed({ code, signal });
    if (!activationSucceeded || !activationCommitted) return; // loadMods owns activation failure.
    if (unavailable) {
      emitModEvent(logger, 'mod_runtime_unavailable', { modId, errorCode: unavailableCode, ...exitDetails, classification: signal ? 'signal' : 'process_exit', output: outputDiagnostics() }, 'error');
    } else if (closing) {
      emitModEvent(logger, 'mod_runtime_stopped', { modId, intentional: true, ...exitDetails, output: outputDiagnostics() });
    }
  });
  child.once('error', () => {
    const wrapped = hostError('mod_host_error');
    if (!activationSettled) {
      activationSettled = true;
      clearTimeout(activationTimer);
      rejectActivation(wrapped);
    }
    rejectPending(wrapped);
    cancelCapabilities();
    markUnavailable('mod_host_error');
    if (!stopped) child.kill('SIGKILL');
  });

  // Deliberately send only identity and entrypoint. Database ownership and path
  // remain in core and are never part of the child activation context.
  child.send({ type: 'activate', modId: mod.id, serverPath: mod.server, continuity: capabilities?.continuitySupported === true, management: (mod.systemCapabilities || []).includes('mod-management-v1'), coreApi: (mod.systemCapabilities || []).includes('core-api-v1'), ...(systemCapability ? { systemCapability, controllerInstanceId } : {}) }, (error) => {
    if (!error || activationSettled) return;
    activationSettled = true;
    clearTimeout(activationTimer);
    rejectActivation(hostError('mod_host_send_failed', error.message));
    child.kill('SIGKILL');
  });

  function createSystemControllerProxy() {
    return Object.freeze({
      async configureTelemetry(configuration = {}) {
        if (!modAuthority) throw hostError('mod_authority_forbidden');
        await modAuthority.assertAllowed(mod.id, 'execution-provider-v1');
        if (!systemControllerReady || closing || stopped || !child.connected) throw hostError('remote_configuration_controller_unavailable');
        let value;
        try { value = jsonObject(configuration, 'remote_configuration_invalid'); }
        catch { throw hostError('remote_configuration_invalid'); }
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (!pendingSystemConfiguration.has(requestId)) return;
            pendingSystemConfiguration.delete(requestId);
            reject(hostError('remote_configuration_timeout'));
          }, finiteTimeout(routeTimeoutMs, DEFAULT_MOD_ROUTE_TIMEOUT_MS));
          timer.unref?.();
          pendingSystemConfiguration.set(requestId, { resolve, reject, timer });
          child.send({ type: 'system-controller-configure-telemetry', protocol: systemCapability, controllerInstanceId, requestId, configuration: value }, (error) => {
            if (!error || !pendingSystemConfiguration.has(requestId)) return;
            pendingSystemConfiguration.delete(requestId);
            clearTimeout(timer);
            reject(hostError('remote_configuration_send_failed'));
          });
        });
      },
      async codexRpc(request) {
        const opening = request?.method === 'antigravity.open' ? beginAntigravityAdmission(request) : null;
        if (!modAuthority) throw hostError('mod_authority_forbidden');
        await modAuthority.assertAllowed(mod.id, 'execution-provider-v1');
        opening?.signal?.throwIfAborted();
        if (admissionsPaused || !systemControllerReady || closing || stopped || !child.connected) throw hostError('codex_controller_unavailable');
        if (!['codex.open', 'codex.write', 'codex.read', 'codex.close', 'claude.open', 'claude.write', 'claude.read', 'claude.close', 'gemini.open', 'gemini.write', 'gemini.read', 'gemini.close', 'antigravity.open', 'antigravity.login', 'antigravity.read', 'antigravity.write', 'antigravity.close', 'antigravity.status', 'antigravity.clear-sign-in'].includes(request?.method)) throw hostError('codex_method_invalid');
        const requestId = randomUUID();
        const [runtime, methodAction] = request.method.split('.');
        const action = runtime === 'antigravity' && methodAction === 'login' ? 'open' : methodAction;
        const operationId = request.params?.operationId;
        const sessionKey = nativeSessionKey(request.targetId, runtime, operationId);
        // Admission and lifetime acquisition are synchronous after the authority
        // await, sharing the same barrier as pauseAdmissions(). A pending open
        // may have already spawned even when its response times out or fails.
        const nativeSession = action === 'open' ? {} : nativeSessions.get(sessionKey);
        if (action === 'open' && sessionKey) nativeSessions.set(sessionKey, nativeSession);
        return new Promise((resolve, reject) => {
          const entry = { resolve, reject, action, operationId, sessionKey, nativeSession,
            proofMatches: Boolean(nativeSession?.readProof && nativeSession.readProof === request.params?.readProof),
            ack: request.params?.ack === true, sequence: request.params?.sequence, clientSettled: false, timer: null };
          entry.timer = setTimeout(() => {
            entry.clientSettled = true;
            // Retain late open correlation: a close sent before a delayed open
            // response cannot establish that the subsequently opened process died.
            if (action !== 'open') pendingCodex.delete(requestId);
            reject(hostError('codex_rpc_timeout'));
          }, Math.min(finiteTimeout(routeTimeoutMs, DEFAULT_MOD_ROUTE_TIMEOUT_MS),
            action === 'read' && entry.proofMatches ? 5000 : Infinity));
          pendingCodex.set(requestId, entry);
          if (opening) opening.dispatched = true;
          child.send({ type: 'system-controller-codex', protocol: systemCapability, controllerInstanceId, requestId, request }, error => {
            if (!error || pendingCodex.get(requestId) !== entry) return;
            entry.clientSettled = true;
            if (action !== 'open') pendingCodex.delete(requestId);
            clearTimeout(entry.timer);
            reject(hostError('codex_rpc_send_failed'));
          });
        });
      },
      async describeHost(targetId) {
        if (!modAuthority) throw hostError('mod_authority_forbidden');
        await modAuthority.assertAllowed(mod.id, 'execution-provider-v1');
        if (admissionsPaused || !systemControllerReady || closing || stopped || !child.connected) return null;
        if (!validRemoteTargetId(targetId)) return null;
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingSystemHostDescriptions.delete(requestId);
            reject(hostError('remote_host_description_timeout'));
          }, finiteTimeout(routeTimeoutMs, DEFAULT_MOD_ROUTE_TIMEOUT_MS));
          timer.unref?.();
          pendingSystemHostDescriptions.set(requestId, { targetId, resolve, reject, timer });
          child.send({ type: 'system-controller-describe-host', protocol: systemCapability, controllerInstanceId, requestId, targetId }, error => {
            if (!error || !pendingSystemHostDescriptions.has(requestId)) return;
            pendingSystemHostDescriptions.delete(requestId);
            clearTimeout(timer);
            reject(hostError('remote_host_description_send_failed'));
          });
        });
      },
      async listHosts() {
        if (!modAuthority) throw hostError('mod_authority_forbidden');
        await modAuthority.assertAllowed(mod.id, 'execution-provider-v1');
        if (admissionsPaused || !systemControllerReady || closing || stopped || !child.connected) throw hostError('remote_host_listing_unavailable');
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingSystemHostLists.delete(requestId);
            reject(hostError('remote_host_listing_timeout'));
          }, finiteTimeout(routeTimeoutMs, DEFAULT_MOD_ROUTE_TIMEOUT_MS));
          timer.unref?.();
          pendingSystemHostLists.set(requestId, { resolve, reject, timer });
          child.send({ type: 'system-controller-list-hosts', protocol: systemCapability, controllerInstanceId, requestId }, error => {
            if (!error || !pendingSystemHostLists.has(requestId)) return;
            pendingSystemHostLists.delete(requestId);
            clearTimeout(timer);
            reject(hostError('remote_host_listing_send_failed'));
          });
        });
      },
      async readProcessOutput({ targetId, operationId, outputCaller, stream, offsetBytes, maxBytes }) {
        if (!modAuthority) throw hostError('mod_authority_forbidden');
        await modAuthority.assertAllowed(mod.id, 'execution-provider-v1');
        if (admissionsPaused || !systemControllerReady || closing || stopped || !child.connected
          || !validRemoteTargetId(targetId) || !/^shell-[a-f0-9]{24}$/.test(operationId)
          || !/^[a-f0-9]{64}$/.test(outputCaller)) throw hostError('output_unavailable');
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
          const fail = () => {
            if (!pendingOutputPages.delete(requestId)) return;
            clearTimeout(timer);
            reject(hostError('output_unavailable'));
          };
          const timer = setTimeout(fail, 7000).unref();
          pendingOutputPages.set(requestId, { targetId, operationId, timer, resolve, reject });
          child.send({ type: 'system-controller-output', protocol: systemCapability, controllerInstanceId,
            requestId, targetId, operationId, outputCaller, stream, offsetBytes, maxBytes }, error => { if (error) fail(); });
        });
      },
      async executeProcess(request = {}, { abortSignal = null } = {}) {
        if (!modAuthority) throw hostError('mod_authority_forbidden');
        await modAuthority.assertAllowed(mod.id, 'execution-provider-v1');
        if (admissionsPaused) return Promise.reject(Object.assign(hostError('mod_busy'), { statusCode: 409 }));
        if (!systemControllerReady || closing || stopped || !child.connected) return Promise.reject(hostError('remote_process_controller_unavailable'));
        const operationId = String(request.operationId || '');
        const targetId = request.targetId;
        const parentRunId = String(request.parentRunId || '');
        const toolCallId = String(request.toolCallId || '');
        if (!operationId || !validRemoteTargetId(targetId) || !parentRunId || !toolCallId || !request.process || typeof request.process !== 'object' || Array.isArray(request.process)) return Promise.reject(hostError('remote_process_request_invalid'));
        let operation;
        const traceContext = traceContextCarrier(request.traceContext);
        const telemetryConfiguration = remoteTelemetryConfiguration(request.telemetryConfiguration);
        try {
          operation = JSON.parse(JSON.stringify({ operationId, targetId, parentRunId, toolCallId, process: request.process,
            ...(request.outputCaller ? { outputCaller: request.outputCaller } : {}),
            ...(traceContext ? { traceContext } : {}),
            ...(telemetryConfiguration ? { telemetryConfiguration } : {}),
            ...(request.protectedBindingMetadata ? { protectedBindingMetadata: request.protectedBindingMetadata } : {}),
            ...(request.protectedValues ? { protectedValues: request.protectedValues } : {}) }));
        } catch { return Promise.reject(hostError('remote_process_request_invalid')); }
        const requestId = randomUUID();
        if (abortSignal?.aborted) throw hostError('remote_process_aborted');
        const durable = persistOperation(operationIdentity('process', requestId, operationId, targetId, 'shell_exec'));
        return new Promise((resolve, reject) => {
          const cancel = () => {
            const entry = pendingSystemProcess.get(requestId);
            if (!entry || entry.watchdogTimer) return;
            clearTimeout(entry.dispatchTimer);
            entry.watchdogTimer = setTimeout(() => {
              if (pendingSystemProcess.get(requestId) !== entry) return;
              // Cancellation timed out: the caller has an unknown outcome,
              // not terminal proof. A late child result still owns this entry.
              entry.clientSettled = true;
              abortSignal?.removeEventListener?.('abort', cancel);
              reject(entry.tracksDispatch ? unknownOperationOutcome() : hostError('remote_process_cancel_timeout'));
            }, finiteTimeout(systemProcessWatchdogGraceMs, SYSTEM_PROCESS_WATCHDOG_GRACE_MS));
            entry.watchdogTimer.unref?.();
            if (child.connected) child.send({ type: 'system-controller-process-cancel', protocol: systemCapability, controllerInstanceId, requestId, operationId, targetId }, () => {});
          };
          if (abortSignal?.aborted) {
            reject(hostError('remote_process_aborted'));
            return;
          }
          const grace = finiteTimeout(systemProcessWatchdogGraceMs, SYSTEM_PROCESS_WATCHDOG_GRACE_MS);
          // Allow a normally timed-out command to deliver its own terminal
          // receipt before demanding cancellation. A lost reply enters the
          // same cancellation/grace path as Stop, including unknown outcome.
          const dispatchTimer = setTimeout(cancel, Math.min(2_147_483_647, finiteTimeout(request.process.timeoutMs, DEFAULT_PROCESS_TIMEOUT_MS) + grace));
          dispatchTimer.unref?.();
          pendingSystemProcess.set(requestId, { tracksDispatch, durable, operationId, targetId, resolve, reject, abortSignal, cancel, dispatchTimer, watchdogTimer: null, clientSettled: false });
          abortSignal?.addEventListener?.('abort', cancel, { once: true });
          child.send({ type: 'system-controller-process-execute', protocol: systemCapability, controllerInstanceId, requestId, operation }, (error) => {
            const entry = pendingSystemProcess.get(requestId);
            if (!error || !entry) return;
            entry.clientSettled = true;
            clearTimeout(entry.dispatchTimer);
            clearTimeout(entry.watchdogTimer);
            abortSignal?.removeEventListener?.('abort', cancel);
            reject(hostError('remote_process_send_failed'));
            markUnavailable('system_controller_send_failed');
            if (!stopped) child.kill('SIGKILL');
          });
        });
      },
      async executeNativeFilesystem(request = {}, { abortSignal = null } = {}) {
        if (!modAuthority) throw hostError('mod_authority_forbidden');
        await modAuthority.assertAllowed(mod.id, 'execution-provider-v1');
        if (admissionsPaused) return Promise.reject(Object.assign(hostError('mod_busy'), { statusCode: 409 }));
        if (!systemControllerReady || closing || stopped || !child.connected) return Promise.reject(hostError('remote_native_filesystem_controller_unavailable'));
        const operationId = String(request.operationId || '');
        const targetId = request.targetId;
        const parentRunId = String(request.parentRunId || '');
        const toolCallId = String(request.toolCallId || '');
        const tool = String(request.operation?.tool || '');
        if (!operationId || !validRemoteTargetId(targetId) || !parentRunId || !toolCallId || !NATIVE_FILESYSTEM_TOOLS.has(tool)) return Promise.reject(hostError('remote_filesystem_request_invalid'));
        let operation;
        const traceContext = traceContextCarrier(request.traceContext);
        const telemetryConfiguration = remoteTelemetryConfiguration(request.telemetryConfiguration);
        try {
          const args = jsonObject(request.operation?.arguments || {}, 'remote_filesystem_request_invalid');
          operation = { operationId, targetId, parentRunId, toolCallId, tool, arguments: args, ...(traceContext ? { traceContext } : {}), ...(telemetryConfiguration ? { telemetryConfiguration } : {}) };
        } catch { return Promise.reject(hostError('remote_filesystem_request_invalid')); }
        const requestId = randomUUID();
        if (abortSignal?.aborted) throw hostError('remote_filesystem_aborted');
        const durable = persistOperation(operationIdentity('filesystem', requestId, operationId, targetId, tool));
        return new Promise((resolve, reject) => {
          const cancel = () => {
            const entry = pendingSystemFilesystem.get(requestId);
            if (!entry || entry.clientSettled) return;
            entry.clientSettled = true;
            abortSignal?.removeEventListener?.('abort', cancel);
            if (child.connected) child.send({ type: 'system-controller-filesystem-cancel', protocol: systemCapability, controllerInstanceId, requestId, operationId, targetId }, () => {});
            reject(entry.tracksDispatch ? unknownOperationOutcome() : hostError('remote_filesystem_aborted'));
          };
          if (abortSignal?.aborted) { reject(hostError('remote_filesystem_aborted')); return; }
          pendingSystemFilesystem.set(requestId, { tracksDispatch, durable, operationId, targetId, tool, resolve, reject, abortSignal, cancel, clientSettled: false });
          abortSignal?.addEventListener?.('abort', cancel, { once: true });
          child.send({ type: 'system-controller-filesystem-execute', protocol: systemCapability, controllerInstanceId, requestId, operation }, (error) => {
            const entry = pendingSystemFilesystem.get(requestId);
            if (!error || !entry) return;
            entry.clientSettled = true;
            abortSignal?.removeEventListener?.('abort', cancel);
            reject(hostError('remote_filesystem_send_failed'));
            markUnavailable('system_controller_send_failed');
            if (!stopped) child.kill('SIGKILL');
          });
        });
      },
    });
  }

  function invoke(routeId, request, options) {
    const phase = routeId?.startsWith('tool:') ? 'host.tool' : routeId?.startsWith('route-') ? 'host.route' : 'host.invoke';
    return observeMod(modId, phase, () => invokeObserved(routeId, request, options));
  }
  async function invokeObserved(routeId, request, { abortSignal = null, threadLifecycle, onContinuityRecall = null } = {}) {
    if (admissionsPaused) throw Object.assign(hostError('mod_busy'), { statusCode: 409 });
    if (abortSignal?.aborted) throw hostError('mod_tool_cancelled');
    if (stopped || closing || !child.connected) throw hostError('mod_host_unavailable', mod.id);
    const requestId = `${process.pid}-${Date.now()}-${++sequence}`;
    return new Promise((resolve, reject) => {
      let finish;
      const completed = new Promise(done => { finish = done; });
      const succeed = value => { finish(); resolve(value); };
      const fail = error => { finish(); reject(error); };
      const cancel = () => {
        if (!pending.has(requestId)) return;
        pending.delete(requestId);
        cancelInvocationCapabilities(requestId);
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', cancel);
        child.send({ type: 'invoke-cancel', requestId }, () => {});
        fail(hostError('mod_tool_cancelled'));
      };
      abortSignal?.addEventListener('abort', cancel, { once: true });
      const timer = routeId === 'tool:burrow_api_request' && (mod.systemCapabilities || []).includes('core-api-v1') ? null : setTimeout(() => {
        if (!pending.has(requestId)) return;
        pending.delete(requestId);
        abortSignal?.removeEventListener('abort', cancel);
        cancelInvocationCapabilities(requestId);
        child.send({ type: 'invoke-cancel', requestId }, () => {});
        fail(hostError('mod_route_timeout', mod.id));
      }, finiteTimeout(routeTimeoutMs, DEFAULT_MOD_ROUTE_TIMEOUT_MS));
      // Core builds the shared-context request from authenticated runtime
      // routing, so the recipient is host-bound for the life of this invocation.
      const contextRecipient = routeId === 'shared-context' && typeof request?.agentId === 'string' && request.agentId
        ? Object.freeze({ agentId: request.agentId, sessionId: typeof request?.sessionId === 'string' ? request.sessionId : null })
        : null;
      pending.set(requestId, { threadLifecycle, observation: modScope(), resolve: succeed, reject: fail, completed, timer, routeId, abortSignal, cancel, onContinuityRecall, contextRecipient, trustedCaller: routeId?.startsWith('tool:') ? Object.freeze({ ...(request?.caller || {}) }) : null });
      if (abortSignal?.aborted) { cancel(); return; }
      if (threadLifecycle) threadLifecycle.awaitingReply = true;
      child.send({ type: 'invoke', requestId, routeId, request }, (error) => {
        if (!error || !pending.has(requestId)) return;
        pending.delete(requestId);
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', cancel);
        const failure = hostError('mod_host_send_failed');
        fail(failure);
        rejectPending(hostError('mod_host_unavailable', mod.id));
        markUnavailable('mod_host_send_failed');
        if (!stopped) child.kill('SIGKILL');
      });
    });
  }

  function reportSharedContextFailure(reason) {
    emitModEvent(logger, 'mod_shared_context_skipped', { modId, reason }, 'warn');
  }

  function invokeTool(name, argumentsValue, caller, options = {}) {
    return invoke(`tool:${name}`, { arguments: argumentsValue, caller }, options);
  }

  function resolveProtectedReference(name, reference, caller) {
    return invoke(`protected:${name}`, { reference, caller });
  }

  // Acquire synchronously with the idle check: no work may enter while a
  // replacement awaits catalog storage. The caller owns release on rollback.
  function pauseAdmissions() {
    if (admissionsPaused || activeOperationCount() > 0) {
      throw Object.assign(hostError('mod_busy'), { statusCode: 409 });
    }
    admissionsPaused = true;
    capabilities?.suspendContinuity?.();
    return () => {
      admissionsPaused = false;
      scheduleRestoredLookup();
      if (!closing && !stopped && !unavailable) capabilities?.resumeContinuity?.();
    };
  }

  // loadMods commits after Core validates routes/tools and completes load-time
  // publication. A crash during that work is one activation failure, not a second
  // runtime failure for a mod that never became available.
  function isAvailable({ ignoreAdmissions = false } = {}) {
    return activationSucceeded && !unavailable && !stopped && !closing && (ignoreAdmissions || !admissionsPaused) && child.connected
      && (!systemControllerRegistered || systemControllerReady);
  }

  function commitActivation() {
    if (!isAvailable()) return false;
    activationCommitted = true;
    scheduleRestoredLookup();
    return true;
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    cancelCapabilities();
    revokeSystemController('system_controller_shutdown');
    closePromise = (async () => {
      if (stopped) return closed;
      if (!activationSettled) {
        activationSettled = true;
        clearTimeout(activationTimer);
        rejectActivation(hostError('mod_host_closed', mod.id));
      }
      rejectPending(hostError('mod_host_closed', mod.id));
      if (child.connected) child.send({ type: 'shutdown' }, () => {});
      const timer = setTimeout(() => { if (!stopped) child.kill('SIGKILL'); }, finiteTimeout(cleanupTimeoutMs, 5_000));
      try { await closed; } finally { clearTimeout(timer); }
      if (shutdownError) throw shutdownError;
    })();
    return closePromise;
  }

  return { child, activated, commitActivation, reportSharedContextFailure, callingThreadRoute: mod.manifest?.callingThreadRoute, supportsCallingThreadEvidence: capabilities?.supportsCallingThreadEvidence === true, get hasRunCompletionHandler() { return runCompletionHandler; }, get hasMinionCompletionHandler() { return minionCompletionHandler; }, get hasAgentDeletedHandler() { return agentDeletedHandler; }, get hasOperatorDecisionHandler() { return operatorDecisionHandler; }, isAvailable, get exitDetails() { return exitDetails; }, outputDiagnostics, pauseAdmissions, invoke, invokeTool, resolveProtectedReference, close, exited, closed, pendingCount: () => pending.size, activeOperationCount, pendingDiagnostics: () => [...activeCapabilities.values()].map(({ method, startedAt }) => ({ kind: "capability", operation: method, status: "pending", elapsedMs: Math.max(0, Date.now() - startedAt) })), pendingSystemProcessCount: () => pendingSystemProcess.size, pendingSystemFilesystemCount: () => pendingSystemFilesystem.size, controllerInstanceId };
}
