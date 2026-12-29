import { checkPromptEnvelope } from './request-resource-budgets.mjs';
import { coreOperationIdentity } from './core-operation-holds.mjs';
import { invokePage } from './secret-reference-pages.mjs';
import { pathToFileURL } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { validSharedParticipantTags } from './mod-shared-subscriptions.mjs';
import { remoteTelemetryConfiguration } from './remote-telemetry-configuration.mjs';
import { boundaryDiagnostic } from './diagnostic-boundary.mjs';

// Validate, never coerce, default, or silently strip model-supplied arguments.
const toolSchemaValidator = new Ajv({ strict: false, coerceTypes: false, useDefaults: false, removeAdditional: false });
addFormats(toolSchemaValidator);
const toolValidators = new Map();

let cleanup = null;
let sequence = 0;
let stopping = false;
let systemController = null;
const handlers = new Map();
const scheduledCallbacks = new Map();
let scheduledRegistrationOpen = true;
const toolHandlers = new Map();
const protectedResolvers = new Map();
const secretReferenceProviders = new Map();
const activeInvocations = new Map();
const cancelledInvocations = new Set();
let diagnosticHandlers = null;
let agentContextProvider = null;
let sharedContextProvider = null;
let projectActivity = null;
let sharedContextParticipantTags;
let runCompletionHandler = null;
let minionCompletionHandler = null;
let agentDeletedHandler = null;
let operatorDecisionHandler = null;
const pendingStore = new Map();
const pendingCapabilities = new Map();
const overflowReceipts = new WeakMap();
const invocationScope = new AsyncLocalStorage();
// Keep each host request bounded. Never publish a partial activity observation.
async function readActivity(input = {}) {
  if (!Array.isArray(input?.agentIds) || input.agentIds.length <= 100) return capabilityRequest('readAgentRunActivity', input);
  const ids = [...new Set(input.agentIds)];
  const runs = [];
  for (let i = 0; i < ids.length; i += 100) {
    const batch = await capabilityRequest('readAgentRunActivity', { ...input, agentIds: ids.slice(i, i + 100) });
    if (!Array.isArray(batch?.runs)) throw new Error('mod_activity_unavailable');
    runs.push(...batch.runs);
  }
  return { runs };
}

function capabilityRequest(method, input, { signal } = {}, onPage) {
  if (stopping || !process.connected) return Promise.reject(new Error("mod_capability_unavailable"));
  const inheritedInvocation = invocationScope.getStore();
  const activeInvocation = inheritedInvocation && activeInvocations.get(inheritedInvocation.invocationId)?.signal === inheritedInvocation.signal
    ? inheritedInvocation
    : null;
  const invocationSignal = activeInvocation?.signal;
  signal = signal && invocationSignal ? AbortSignal.any([signal, invocationSignal]) : signal || invocationSignal;
  if (signal?.aborted) return Promise.reject(new Error("mod_capability_cancelled"));
  const requestId = `cap-${process.pid}-${++sequence}`;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      if (!pendingCapabilities.delete(requestId)) return;
      send({ type: "capability-cancel", requestId }, () => {});
      reject(new Error("mod_capability_cancelled"));
    };
    signal?.addEventListener("abort", cancel, { once: true });
    pendingCapabilities.set(requestId, { resolve, reject, signal, cancel, onPage });
    send({ type: "capability-request", requestId, method, input, parentInvocationId: activeInvocation?.invocationId || null }, (error) => {
      if (error && pendingCapabilities.delete(requestId)) { signal?.removeEventListener("abort", cancel); reject(error.message === "request_body_too_large" ? error : new Error("mod_capability_unavailable")); }
    });
    if (signal?.aborted) cancel();
  });
}

const activeSystemProcesses = new Map();
const activeSystemFilesystems = new Map();
const NATIVE_FILESYSTEM_TOOLS = new Set(['files_read', 'files_list', 'files_find', 'files_inspect', 'files_search', 'files_write', 'files_edit']);
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;
function traceContextCarrier(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('remote_trace_context_invalid');
  const traceparent = String(value.traceparent || '').trim().toLowerCase();
  const tracestate = value.tracestate == null ? '' : String(value.tracestate).trim();
  if (!TRACEPARENT.test(traceparent) || traceparent.slice(3, 35) === '0'.repeat(32) || traceparent.slice(36, 52) === '0'.repeat(16)
    || (tracestate && (tracestate.length > 512 || /[\r\n]/.test(tracestate)))) throw new Error('remote_trace_context_invalid');
  return { traceparent, ...(tracestate ? { tracestate } : {}) };
}
let systemModId = null;
let restoredLookupPending = false;
let controllerInstanceId = null;
const SYSTEM_PROTOCOL = 'execution-provider-v1';

function send(message, callback) {
  if (!process.connected) {
    callback?.(new Error('mod_host_disconnected'));
    return;
  }
  if (message.type === 'capability-request') {
    try { checkPromptEnvelope(message); } catch (error) { callback(error); return; }
  }
  process.send(message, callback);
}

function errorText(error) {
  return String(error?.message || error || 'mod_host_failed');
}

function opaqueCode(error, fallback = 'remote_process_failed') {
  const code = String(error?.code || error?.message || '');
  return /^[a-z0-9_]+$/.test(code) ? code : fallback;
}
function operationErrorState(error) {
  return error?.operationState === 'terminal' || error?.operationState === 'not-started'
    ? error.operationState : 'unknown';
}
function safeErrorDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const parsed = JSON.parse(JSON.stringify(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function validSystemMessage(message, type, { operation = true } = {}) {
  return message?.type === type && message.protocol === SYSTEM_PROTOCOL && message.controllerInstanceId === controllerInstanceId
    && typeof message.requestId === 'string' && message.requestId.length > 0
    && (!operation || (typeof message.operationId === 'string' && message.operationId.length > 0
      && typeof message.targetId === 'string' && message.targetId.length > 0));
}

function rejectStoreRequests(error) {
  for (const entry of pendingStore.values()) entry.reject(error);
  pendingStore.clear();
}

function storeRequest(scope, method, args) {
  if (stopping || !process.connected) return Promise.reject(new Error('mod_store_unavailable'));
  const requestId = `store-${process.pid}-${++sequence}`;
  return new Promise((resolve, reject) => {
    pendingStore.set(requestId, { resolve, reject });
    send({ type: 'store-request', requestId, parentInvocationId: invocationScope.getStore()?.invocationId, scope, method, args }, (error) => {
      if (!error || !pendingStore.has(requestId)) return;
      pendingStore.delete(requestId);
      reject(new Error('mod_store_unavailable'));
    });
  });
}

function settingsApi() {
  return Object.freeze({
    get: (name, fallback = null) => storeRequest('settings', 'get', [name, fallback]),
    getVersioned: name => storeRequest('settings', 'getVersioned', [name]),
    compareAndSet: (name, revision, value) => storeRequest('settings', 'compareAndSet', [name, revision, value]),
    keys: (input = {}) => storeRequest('settings', 'keys', [input]),
    set: (name, value) => storeRequest('settings', 'set', [name, value]),
    delete: (name) => storeRequest('settings', 'delete', [name]),
  });
}

function secretsApi() {
  return Object.freeze({
    get: (name) => storeRequest('secrets', 'get', [name]),
    set: (name, value) => storeRequest('secrets', 'set', [name, value]),
    clear: (name) => storeRequest('secrets', 'clear', [name]),
    has: (name) => storeRequest('secrets', 'has', [name]),
  });
}

function registrar(modId) {
  const routes = [];
  const add = (method, routePath, handler) => {
    const value = String(routePath || '').trim();
    if (!value.startsWith('/') || value.includes('?') || value.split('/').includes('..') || typeof handler !== 'function') throw new Error(`mod_route_invalid:${modId}`);
    const routeId = `route-${routes.length + 1}`;
    handlers.set(routeId, handler);
    routes.push({ routeId, method, path: value === '/' ? '' : value.replace(/\/$/, '') });
  };
  const tools = [];
  let registrationOpen = true;
  return {
    routes, tools, closeRegistration() { registrationOpen = false; },
    onDeleted(handler) { if (!registrationOpen || agentDeletedHandler || typeof handler !== 'function') throw new Error('mod_agent_deleted_handler_invalid'); agentDeletedHandler = handler; },
    // Advisory nudge only. Registration is activation-only so Core learns at
    // activation whether this owner can be nudged at all.
    onOperatorDecisionChanged(handler) { if (!registrationOpen || operatorDecisionHandler || typeof handler !== 'function') throw new Error('mod_operator_decision_handler_invalid'); operatorDecisionHandler = handler; },
    agentContext: Object.freeze({ register(provider) {
      if (!registrationOpen || agentContextProvider || typeof provider !== 'function') throw new Error('mod_agent_context_registration_invalid');
      agentContextProvider = provider;
    }, registerProjectActivity(handler) {
      if (!registrationOpen || projectActivity || typeof handler !== 'function') throw Error('mod_project_activity_invalid');
      projectActivity = handler;
    }, registerShared(provider, options) {
      if (!registrationOpen || sharedContextProvider || typeof provider !== 'function'
        || (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options)
          || !Object.hasOwn(options, 'participantTags') || Object.keys(options).some(key => key !== 'participantTags')
          || !validSharedParticipantTags(options.participantTags)))) throw new Error('mod_shared_context_registration_invalid');
      sharedContextParticipantTags = options && [...options.participantTags];
      sharedContextProvider = provider;
    } }),
    toolsApi: Object.freeze({ register({ name, description, inputSchema, handler, resolveProtectedReference, availability = 'grant-required' }) {
      if (!registrationOpen || typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || toolHandlers.has(name) || typeof description !== 'string' || !description.trim() || !inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema) || inputSchema.type !== 'object' || typeof handler !== 'function') throw new Error('mod_tool_registration_invalid');
      // IPC catalog is JSON. Reject non-serializable schemas rather than advertising a different contract.
      const schema = JSON.parse(JSON.stringify(inputSchema));
      if (JSON.stringify(schema) !== JSON.stringify(inputSchema)) throw new Error('mod_tool_registration_invalid');
      if (resolveProtectedReference !== undefined && typeof resolveProtectedReference !== 'function') throw new Error('mod_tool_registration_invalid');
      if (!['grant-required', 'mod-authorized'].includes(availability)) throw new Error('mod_tool_registration_invalid');
      let validate;
      try { validate = toolSchemaValidator.compile(schema); }
      catch { throw new Error('mod_tool_registration_invalid'); }
      toolValidators.set(name, validate);
      toolHandlers.set(name, handler);
      if (resolveProtectedReference) protectedResolvers.set(name, resolveProtectedReference);
      tools.push({ name, description, inputSchema: schema, availability });
    } }),
    secretReferences: Object.freeze({ register({ scheme, list, resolve, listPage }) {
      if (!registrationOpen || typeof scheme !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(scheme) || secretReferenceProviders.has(scheme) || typeof list !== 'function' || typeof resolve !== 'function') throw new Error('mod_secret_reference_provider_invalid');
      if (listPage !== undefined && typeof listPage !== 'function') throw new Error('mod_secret_reference_provider_invalid');
      secretReferenceProviders.set(scheme, { list, resolve, listPage });
    } }),
    diagnostics: Object.freeze({ register(adapter) {
      if (diagnosticHandlers || !adapter || typeof adapter.listJobs !== "function" || typeof adapter.getJob !== "function") throw new Error("mod_diagnostics_invalid");
      diagnosticHandlers = { listJobs: adapter.listJobs, getJob: adapter.getJob };
    } }),
    api: Object.freeze({
      get: (path, handler) => add('GET', path, handler),
      post: (path, handler) => add('POST', path, handler),
      put: (path, handler) => add('PUT', path, handler),
      patch: (path, handler) => add('PATCH', path, handler),
      delete: (path, handler) => add('DELETE', path, handler),
    }),
  };
}

function logger(modId) {
  return Object.freeze(Object.fromEntries(['debug', 'info', 'warn', 'error'].map((level) => [level, (...args) => {
    // Preserve argument structure (including Error objects) for Core's log-only
    // projection. Joining JSON with prose first loses sensitive field boundaries.
    try { send({ type: 'log', level, args, modId }, () => {}); }
    catch { send({ type: 'log', level, args: ['[unserializable]'], modId }, () => {}); }
  }])));
}

async function activate(message) {
  const { modId, serverPath } = message;
  const registration = registrar(modId);
  const module = await import(`${pathToFileURL(serverPath).href}?hosted=${Date.now()}`);
  if (typeof module.activate !== 'function') throw new Error(`mod_activate_missing:${modId}`);
  const context = {
    id: modId,
    api: registration.api,
    tools: registration.toolsApi,
    diagnostics: registration.diagnostics,
    secretReferences: registration.secretReferences,
    runtimeDiagnostics: Object.freeze({ read: (input, options) => capabilityRequest("readRuntimeDiagnostics", input, options) }),
    reporting: Object.freeze({
      read(query, onPage, options) {
        if (typeof onPage !== 'function') throw new TypeError('mod_reporting_consumer_required');
        return capabilityRequest('readReport', query, options, AsyncLocalStorage.bind(onPage));
      },
    }),
    settings: settingsApi(),
    secrets: secretsApi(),
    conversations: Object.freeze({ v1: Object.freeze({ request: input => capabilityRequest("requestModConversationV1", input) }), list: (input) => capabilityRequest("listConversations", input), read: (input, options) => capabilityRequest("readConversation", input, options) }),
    models: Object.freeze({ list: (input = {}) => capabilityRequest("listModels", input), generateText: (input, options) => capabilityRequest("generateText", input, options), generations: Object.freeze({ submit: (input) => capabilityRequest("submitGeneration", input), read: (jobId) => capabilityRequest("readGeneration", { jobId }) }) }),
    minions: Object.freeze({ catalog: (input = {}) => capabilityRequest('minionCatalog', input), submit: input => capabilityRequest('submitMinion', input), read: jobId => capabilityRequest('readMinion', {jobId}), cancel: jobId => capabilityRequest('cancelMinion', {jobId}), onCompleted(handler) { if (minionCompletionHandler || typeof handler !== 'function') throw new Error('mod_minion_handler_invalid'); minionCompletionHandler = handler; } }),
    followThrough: Object.freeze({ register: input => capabilityRequest('registerFollowThrough', input), complete: input => capabilityRequest('completeFollowThrough', input) }),
    forge: Object.freeze({ references: Object.freeze({ get: key => capabilityRequest('getForgeReferenceImage', { key }), put: (key, body) => capabilityRequest('putForgeReferenceImage', { key, body }), remove: key => capabilityRequest('removeForgeReferenceImage', { key }) }), images: Object.freeze({ status: () => capabilityRequest("getForgeImageStatus", {}), create: (input) => capabilityRequest("createForgeImage", input) }), jobs: Object.freeze({ read: (jobId) => capabilityRequest("readForgeImageJob", { jobId }), publish: (jobId) => capabilityRequest("publishForgeImageJob", { jobId }) }) }),
    agents: Object.freeze({ onDeleted: registration.onDeleted, runs: Object.freeze({ list: (input = {}) => capabilityRequest("listAgentRunCompletions", input), activity: readActivity, onCompleted(handler) { if (runCompletionHandler || typeof handler !== "function") throw new Error("mod_agent_run_handler_invalid"); runCompletionHandler = handler; } }), owned: Object.freeze({ referenceImages: Object.freeze({ get: agentId => capabilityRequest('getOwnedAgentReferenceImage', {agentId}), put: (agentId, body) => capabilityRequest('putOwnedAgentReferenceImage', {agentId, body}), remove: agentId => capabilityRequest('removeOwnedAgentReferenceImage', {agentId}) }), list: () => capabilityRequest('listOwnedAgents', {}), create: input => capabilityRequest('createOwnedAgent', input), read: agentId => capabilityRequest('readOwnedAgent', { agentId }), update: (agentId, patch) => capabilityRequest('updateOwnedAgent', { agentId, patch }), remove: agentId => capabilityRequest('removeOwnedAgent', { agentId }) }), context: registration.agentContext, sessions: Object.freeze({ create: input => capabilityRequest("createExternalSession", input), model: input => capabilityRequest("readExternalSessionModel", input), setModel: input => capabilityRequest("setExternalSessionModel", input) }), list: (input = {}) => capabilityRequest("listAgents", input), turns: Object.freeze({ submit: (input) => capabilityRequest("submitExternalTurn", input), read: (turnId) => capabilityRequest("readExternalTurn", { turnId }), readAttachment: (turnId, attachmentId) => capabilityRequest("readExternalTurnAttachment", { turnId, attachmentId }), cancel: (turnId) => capabilityRequest("cancelExternalTurn", { turnId }) }) }),
    operator: Object.freeze({ timezone: () => capabilityRequest("getOperatorTimezone", {}), displayIdentity: () => capabilityRequest("getOperatorIdentity", {}),
      // Owner-bound: Core supplies the installed mod identity for every call.
      // There is deliberately no answer path; only the operator answers.
      decisions: Object.freeze({
        request: input => capabilityRequest('requestOperatorDecision', input),
        read: id => capabilityRequest('readOperatorDecision', { id }),
        list: (input = {}) => capabilityRequest('listOperatorDecisions', input),
        events: (input = {}) => capabilityRequest('listOperatorDecisionEvents', input),
        onChanged: registration.onOperatorDecisionChanged,
      }) }),
    scheduler: Object.freeze({ register(input, handler) {
      if (!scheduledRegistrationOpen || !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['id','name','cron','enabled'].includes(key)) || typeof input.id !== 'string' || !/^[A-Za-z0-9._-]{1,96}$/.test(input.id) || scheduledCallbacks.has(input.id) || (input.enabled !== undefined && typeof input.enabled !== 'boolean') || typeof handler !== 'function') throw new Error('mod_scheduler_registration_invalid');
      scheduledCallbacks.set(input.id, { input: { ...input }, handler });
    }, list: (input = {}) => capabilityRequest("listScheduledJobs", input), read: (jobId) => capabilityRequest("readScheduledJob", { jobId }), create: (input) => capabilityRequest("createScheduledJob", input), update: (jobId, patch) => capabilityRequest("updateScheduledJob", { jobId, patch }), delete: (jobId) => capabilityRequest("deleteScheduledJob", { jobId }), runs: (jobId, input = {}) => capabilityRequest("listScheduledJobRuns", { ...input, jobId }), trigger: (jobId) => capabilityRequest("triggerScheduledJob", { jobId }) }),
    logger: logger(modId),
    telemetry: Object.freeze({ async observe(phase, fn) {
      const start = performance.now();
      let status = 'error';
      try {
        const result = await fn();
        status = 'ok';
        try { if (result?.ok === false || (typeof result?.status === 'number' && result.status >= 400)) status = 'error'; } catch {}
        return result;
      } finally {
        try { send({type:'mod-observation', parentInvocationId:invocationScope.getStore()?.invocationId,
          phase, status, duration: Math.round(performance.now()-start)}, () => {}); } catch {}
      }
    }}),
  };
  if (message.continuity === true) {
    context.continuity = Object.freeze({
      register: input => capabilityRequest('registerContinuity', input),
      recall: input => capabilityRequest('recallContinuity', input),
    });
  }
  if (message.coreApi === true) {
    context.coreApi = Object.freeze({ request: (input, options) => capabilityRequest('requestCoreApi', input, options) });
  }
  context.taskBoard = Object.freeze({
    projects: (input = {}, options) => capabilityRequest('listBoardProjects', input, options),
    tasks: (input = {}, options) => capabilityRequest('listBoardTasks', input, options),
    read: (input, options) => capabilityRequest('readBoardTask', input, options),
    update: (input, options) => capabilityRequest('updateBoardTask', input, options),
    readPinTask: (input, options) => capabilityRequest('readPinTask', input, options),
  });
  context.groupChat = Object.freeze({
    rooms: (input = {}, options) => capabilityRequest('listGroupRooms', input, options),
    read: (input, options) => capabilityRequest('readGroupRoom', input, options),
    send: (input, options) => capabilityRequest('sendGroupMessage', input, options),
  });
  if (message.management === true) {
    context.modManagement = Object.freeze({
      inventory: (input = {}) => capabilityRequest('managementInventory', input),
      refresh: () => capabilityRequest('managementSubmit', { action: 'refresh' }),
      submit: input => capabilityRequest('managementSubmit', input),
      operation: operationId => capabilityRequest('managementOperation', { operationId }),
    });
  }
  if (message.systemCapability === SYSTEM_PROTOCOL) {
    systemModId = modId;
    controllerInstanceId = String(message.controllerInstanceId || '');
    if (!controllerInstanceId) throw new Error('system_controller_instance_invalid');
    let registration = null;
    context.processExecution = Object.freeze({
      registerController(controller) {
        if (stopping || registration || !controller || typeof controller.executeProcess !== 'function' || typeof controller.executeNativeFilesystem !== 'function') throw new Error('system_controller_invalid');
        // Ownership belongs to this registration, not the reusable controller
        // object. A saved cleanup callback must never withdraw its successor.
        const owner = {};
        registration = owner;
        systemController = controller;
        send({ type: 'system-controller-ready', protocol: SYSTEM_PROTOCOL, operationLifecycle: controller.operationLifecycle === true,
          tracksDispatch: typeof controller.operationLifecycle === 'boolean', restoredLookup: typeof controller.lookupRestoredOperation === 'function' });
        return () => {
          if (registration !== owner) return;
          registration = null;
          systemController = null;
          send({ type: 'system-controller-unregistered', protocol: SYSTEM_PROTOCOL }, () => {});
        };
      },
    });
  }
  const result = await module.activate(Object.freeze(context));
  registration.closeRegistration();
  scheduledRegistrationOpen = false;
  cleanup = typeof result === 'function' ? result : result && typeof result.close === 'function' ? () => result.close() : null;
  const secretReferencePageSchemes = [...secretReferenceProviders].filter(([, provider]) => provider.listPage).map(([scheme]) => scheme);
  send({ type: 'activated', projectActivity: Boolean(projectActivity), secretReferencePageSchemes, scheduledCallbacks: [...scheduledCallbacks.values()].map(value => value.input), routes: registration.routes, tools: registration.tools, diagnostics: Boolean(diagnosticHandlers), secretReferenceSchemes: [...secretReferenceProviders.keys()], runCompletionHandler: Boolean(runCompletionHandler), minionCompletionHandler: Boolean(minionCompletionHandler), agentDeletedHandler: Boolean(agentDeletedHandler), operatorDecisionHandler: Boolean(operatorDecisionHandler), agentContext: Boolean(agentContextProvider), sharedContext: Boolean(sharedContextProvider), sharedContextParticipantTags });
}

async function invoke(message) {
  const pagePrefix = 'secret-reference-page:';
  const pageScheme = message.routeId?.startsWith(pagePrefix) ? message.routeId.slice(pagePrefix.length) : null;
  const secretListScheme = message.routeId?.startsWith("secret-reference-list:") ? message.routeId.slice(22) : null;
  const secretResolveScheme = message.routeId?.startsWith("secret-reference-resolve:") ? message.routeId.slice(25) : null;
  const handler = message.routeId === 'project-activity' ? projectActivity : message.routeId?.startsWith('scheduled-callback:') ? scheduledCallbacks.get(message.routeId.slice(19))?.handler : message.routeId === 'agent-deleted' ? agentDeletedHandler : message.routeId === 'agent-run-completion' ? runCompletionHandler : message.routeId === 'minion-completion' ? minionCompletionHandler : message.routeId === 'operator-decision-changed' ? operatorDecisionHandler : message.routeId === 'agent-context' ? agentContextProvider : message.routeId === 'shared-context' ? sharedContextProvider : pageScheme ? secretReferenceProviders.get(pageScheme)?.listPage : secretListScheme ? secretReferenceProviders.get(secretListScheme)?.list : secretResolveScheme ? secretReferenceProviders.get(secretResolveScheme)?.resolve : message.routeId?.startsWith("protected:") ? protectedResolvers.get(message.routeId.slice(10)) : message.routeId?.startsWith("tool:") ? toolHandlers.get(message.routeId.slice(5)) : message.routeId === "diagnostic-list" ? diagnosticHandlers?.listJobs : message.routeId === "diagnostic-detail" ? diagnosticHandlers?.getJob : handlers.get(message.routeId);
  if (!handler) throw new Error('mod_route_handler_not_found');
  const controller = new AbortController();
  activeInvocations.set(message.requestId, controller);
  try {
    return await invocationScope.run(Object.freeze({ invocationId: message.requestId, signal: controller.signal }), async () => {
      if (pageScheme) return invokePage(handler, message, pageScheme, controller.signal);
      if (message.routeId?.startsWith('protected:')) return handler(message.request.reference, Object.freeze(message.request.caller));
      if (message.routeId?.startsWith('tool:')) {
        const validate = toolValidators.get(message.routeId.slice(5));
        if (!validate || !validate(message.request.arguments)) throw Object.assign(new Error('mod_tool_input_invalid'), { statusCode: 400 });
        return handler(message.request.arguments, Object.freeze({ ...message.request.caller, signal: controller.signal }));
      }
      return handler(message.request, Object.freeze({ signal: controller.signal }));
    });
  } finally { if (activeInvocations.get(message.requestId) === controller) activeInvocations.delete(message.requestId); }
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  rejectStoreRequests(new Error('mod_store_unavailable'));
  for (const entry of pendingCapabilities.values()) entry.reject(new Error("mod_capability_unavailable"));
  pendingCapabilities.clear();
  for (const active of activeSystemProcesses.values()) active.abort.abort();
  activeSystemProcesses.clear();
  for (const active of activeSystemFilesystems.values()) active.abort.abort();
  activeSystemFilesystems.clear();
  for (const controller of activeInvocations.values()) controller.abort();
  activeInvocations.clear();
  if (cleanup) await cleanup();
  cleanup = null;
}

process.on('message', async (message) => {
  if (message?.type === 'invoke-cancel') { const controller = activeInvocations.get(message.requestId); if (controller) { cancelledInvocations.add(message.requestId); controller.abort(); } return; }
  if (message?.type === 'system-controller-configure-telemetry') {
    if (!validSystemMessage(message, 'system-controller-configure-telemetry', { operation: false }) || !systemController?.configureTelemetry) return;
    try {
      const configuration = message.configuration && typeof message.configuration === 'object' && !Array.isArray(message.configuration)
        ? JSON.parse(JSON.stringify(message.configuration)) : null;
      if (!configuration) throw new Error('remote_configuration_invalid');
      const result = await systemController.configureTelemetry(configuration);
      send({ type: 'system-controller-configuration-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId, ok: true, result }, () => {});
    } catch (error) {
      send({ type: 'system-controller-configuration-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId, ok: false, error: opaqueCode(error, 'remote_configuration_failed') }, () => {});
    }
    return;
  }
  if (message?.type === 'system-controller-codex') {
    if (!validSystemMessage(message, 'system-controller-codex', { operation: false }) || stopping) return;
    try {
      const result = await systemController.codexRpc(message.request);
      send({ type: 'system-controller-codex-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId, ok: true, result }, () => {});
    } catch (error) {
      send({ type: 'system-controller-codex-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId,
        requestId: message.requestId, ok: false, interrupted: error?.code === 'native_read_interrupted' }, () => {});
    }
    return;
  }
  if (message?.type === 'system-controller-describe-host') {
    if (!validSystemMessage(message, 'system-controller-describe-host', { operation: false })
      || typeof message.targetId !== 'string' || !message.targetId || stopping) return;
    try {
      const result = typeof systemController?.describeHost === 'function'
        ? await systemController.describeHost(message.targetId) : null;
      send({ type: 'system-controller-host-description-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId,
        requestId: message.requestId, targetId: message.targetId, ok: true, result: result ?? null }, () => {});
    } catch {
      send({ type: 'system-controller-host-description-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId,
        requestId: message.requestId, targetId: message.targetId, ok: false }, () => {});
    }
    return;
  }
  if (message?.type === 'system-controller-list-hosts') {
    if (!validSystemMessage(message, 'system-controller-list-hosts', { operation: false }) || stopping) return;
    if (typeof systemController?.listHosts !== 'function') {
      send({ type: 'system-controller-host-list-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId,
        requestId: message.requestId, ok: false, unsupported: true }, () => {});
      return;
    }
    try {
      const result = await systemController.listHosts();
      send({ type: 'system-controller-host-list-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId,
        requestId: message.requestId, ok: true, result }, () => {});
    } catch {
      send({ type: 'system-controller-host-list-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId,
        requestId: message.requestId, ok: false }, () => {});
    }
    return;
  }
  if (message?.type === 'system-controller-restored-lookup') {
    if (!validSystemMessage(message, 'system-controller-restored-lookup', { operation: false })
      || stopping || restoredLookupPending || typeof systemController?.lookupRestoredOperation !== 'function') return;
    const controller = systemController;
    let evidence = null;
    try {
      const original = Object.freeze(coreOperationIdentity(message.original));
      if (original.modId !== systemModId || original.controllerInstanceId === controllerInstanceId
        || !(original.kind === 'process' ? original.tool === 'shell_exec' : NATIVE_FILESYSTEM_TOOLS.has(original.tool))) return;
      restoredLookupPending = true;
      const receipt = await controller.lookupRestoredOperation(original);
      if (receipt?.state === 'terminal' && Object.keys(original).every(key => receipt[key] === original[key])) {
        evidence = { ...original, state: 'terminal' };
      }
    } catch { /* Missing evidence retains the hold. */ }
    finally { restoredLookupPending = false; }
    if (!stopping && systemController === controller) send({ type: 'system-controller-restored-lookup-result',
      protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId, evidence }, () => {});
    return;
  }
  if (message?.type === 'system-controller-filesystem-cancel') {
    if (!validSystemMessage(message, 'system-controller-filesystem-cancel')) return;
    activeSystemFilesystems.get(message.requestId)?.abort.abort();
    return;
  }
  if (message?.type === 'system-controller-filesystem-execute') {
    const operation = message.operation;
    let argumentsValue = null;
    let traceContext = null;
    let telemetryConfiguration = null;
    try {
      argumentsValue = operation?.arguments && typeof operation.arguments === 'object' && !Array.isArray(operation.arguments)
        ? JSON.parse(JSON.stringify(operation.arguments)) : null;
      traceContext = traceContextCarrier(operation?.traceContext);
      telemetryConfiguration = remoteTelemetryConfiguration(operation?.telemetryConfiguration);
    } catch { return; }
    if (!validSystemMessage({ ...message, operationId: operation?.operationId, targetId: operation?.targetId }, 'system-controller-filesystem-execute')
      || typeof operation.parentRunId !== 'string' || !operation.parentRunId || typeof operation.toolCallId !== 'string' || !operation.toolCallId
      || !NATIVE_FILESYSTEM_TOOLS.has(operation.tool) || !argumentsValue || !systemController?.executeNativeFilesystem) return;
    const originalIdentity = Object.freeze({ modId: systemModId, controllerInstanceId, requestId: message.requestId,
      operationId: operation.operationId, targetId: operation.targetId, kind: 'filesystem', tool: operation.tool });
    const abort = new AbortController();
    activeSystemFilesystems.set(message.requestId, { abort, operationId: operation.operationId, targetId: operation.targetId });
    try {
      const result = await systemController.executeNativeFilesystem({ operationId: operation.operationId, targetId: operation.targetId,
        parentRunId: operation.parentRunId, toolCallId: operation.toolCallId, ...(traceContext ? { traceContext } : {}),
        ...(telemetryConfiguration ? { telemetryConfiguration } : {}), operation: { tool: operation.tool, arguments: argumentsValue } }, { abortSignal: abort.signal, originalIdentity, onReconciled(result) {
        send({ type: 'system-controller-filesystem-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId,
          operationId: operation.operationId, targetId: operation.targetId, ok: true, result }, () => {});
      } });
      if (!activeSystemFilesystems.has(message.requestId)) return;
      send({ type: 'system-controller-filesystem-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId,
        operationId: operation.operationId, targetId: operation.targetId, ok: true, result }, () => {});
    } catch (error) {
      if (!activeSystemFilesystems.has(message.requestId)) return;
      send({ type: 'system-controller-filesystem-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId,
        operationId: operation.operationId, targetId: operation.targetId, ok: false, error: opaqueCode(error, 'remote_filesystem_failed'), operationState: operationErrorState(error) }, () => {});
    } finally { activeSystemFilesystems.delete(message.requestId); }
    return;
  }
  if (message?.type === 'system-controller-output') {
    if (!validSystemMessage(message, 'system-controller-output') || stopping) return;
    const { requestId, targetId, operationId, outputCaller, stream, offsetBytes, maxBytes } = message;
    const reply = { type: 'system-controller-output-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId,
      requestId, targetId, operationId };
    try {
      const result = await systemController.readProcessOutput({ targetId, operationId, outputCaller, stream, offsetBytes, maxBytes });
      send({ ...reply, ok: true, result }, () => {});
    } catch { send({ ...reply, ok: false }, () => {}); }
    return;
  }
  if (message?.type === 'system-controller-process-cancel') {
    if (!validSystemMessage(message, 'system-controller-process-cancel')) return;
    activeSystemProcesses.get(message.requestId)?.abort.abort();
    return;
  }
  if (message?.type === 'system-controller-process-execute') {
    const operation = message.operation;
    let traceContext; let telemetryConfiguration;
    try {
      traceContext = traceContextCarrier(operation?.traceContext);
      telemetryConfiguration = remoteTelemetryConfiguration(operation?.telemetryConfiguration);
    } catch { return; }
    if (!validSystemMessage({ ...message, operationId: operation?.operationId, targetId: operation?.targetId }, 'system-controller-process-execute')
      || typeof operation.parentRunId !== 'string' || !operation.parentRunId || typeof operation.toolCallId !== 'string' || !operation.toolCallId
      || !operation.process || typeof operation.process !== 'object' || Array.isArray(operation.process) || !systemController?.executeProcess) return;
    const originalIdentity = Object.freeze({ modId: systemModId, controllerInstanceId, requestId: message.requestId,
      operationId: operation.operationId, targetId: operation.targetId, kind: 'process', tool: 'shell_exec' });
    const abort = new AbortController();
    activeSystemProcesses.set(message.requestId, { abort, operationId: operation.operationId, targetId: operation.targetId });
    try {
      const result = await systemController.executeProcess({ operationId: operation.operationId, targetId: operation.targetId,
        parentRunId: operation.parentRunId, toolCallId: operation.toolCallId, process: operation.process,
        ...(operation.outputCaller ? { outputCaller: operation.outputCaller } : {}),
        ...(operation.protectedValues ? { protectedValues: operation.protectedValues } : {}),
        ...(operation.protectedBindingMetadata ? { protectedBindingMetadata: operation.protectedBindingMetadata } : {}),
        ...(traceContext ? { traceContext } : {}), ...(telemetryConfiguration ? { telemetryConfiguration } : {}) }, { abortSignal: abort.signal, originalIdentity, onReconciled(result) {
        send({ type: 'system-controller-process-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId,
          operationId: operation.operationId, targetId: operation.targetId, ok: true, result }, () => {});
      } });
      if (!activeSystemProcesses.has(message.requestId)) return;
      send({ type: 'system-controller-process-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId,
        operationId: operation.operationId, targetId: operation.targetId, ok: true, result }, () => {});
    } catch (error) {
      if (!activeSystemProcesses.has(message.requestId)) return;
      send({ type: 'system-controller-process-result', protocol: SYSTEM_PROTOCOL, controllerInstanceId, requestId: message.requestId,
        operationId: operation.operationId, targetId: operation.targetId, ok: false, error: opaqueCode(error), operationState: operationErrorState(error) }, () => {});
    } finally { activeSystemProcesses.delete(message.requestId); }
    return;
  }
  if (message?.type === 'report-page') {
    const { requestId, pageId } = message;
    const entry = pendingCapabilities.get(requestId);
    if (!entry?.onPage) return;
    try {
      await entry.onPage(message.rows);
      send({ type: 'report-ack', requestId, pageId, ok: true }, error => { if (error) entry.cancel(); });
    } catch (error) {
      pendingCapabilities.delete(requestId);
      entry.signal?.removeEventListener('abort', entry.cancel);
      send({ type: 'report-ack', requestId, pageId, ok: false }, () => {});
      entry.reject(error);
    }
    return;
  }
  if (message?.type === 'capability-result') {
    const entry = pendingCapabilities.get(message.requestId);
    if (!entry) return;
    pendingCapabilities.delete(message.requestId);
    entry.signal?.removeEventListener("abort", entry.cancel);
    if (message.error) {
      const error = new Error(message.error);
      if (message.overflowReceipt) overflowReceipts.set(error, message.overflowReceipt);
      const details = safeErrorDetails(message.errorDetails);
      if (details) error.details = details;
      entry.reject(error);
    } else entry.resolve(message.result);
    return;
  }
  if (message?.type === 'store-result') {
    const entry = pendingStore.get(message.requestId);
    if (!entry) return;
    pendingStore.delete(message.requestId);
    if (message.error) entry.reject(new Error(message.error));
    else entry.resolve(message.result);
    return;
  }
  try {
    if (message?.type === 'activate') await activate(message);
    else if (message?.type === 'invoke') { const result = await invoke(message); if (!cancelledInvocations.delete(message.requestId)) send({ type: 'result', requestId: message.requestId, result }); }
    else if (message?.type === 'shutdown') {
      try { await shutdown(); send({ type: 'shutdown-complete' }); }
      catch (error) { send({ type: 'shutdown-failed', error: errorText(error) }); }
      process.disconnect();
    }
  } catch (error) {
    if (message?.type === 'invoke') { if (!cancelledInvocations.delete(message.requestId)) send({ type: 'result', requestId: message.requestId, error: 'mod_route_failed', overflowReceipt: overflowReceipts.get(error), diagnostic: boundaryDiagnostic(error, 'mod_route'), statusCode: Number(error?.statusCode) || 500 }); }
    else {
      try { await shutdown(); } catch {}
      send({ type: 'activation-failed', error: errorText(error) });
      process.disconnect();
    }
  }
});

process.on('disconnect', async () => {
  rejectStoreRequests(new Error('mod_store_unavailable'));
  for (const entry of pendingCapabilities.values()) entry.reject(new Error("mod_capability_unavailable"));
  pendingCapabilities.clear();
  try { await shutdown(); } finally { process.exit(process.exitCode || 0); }
});
