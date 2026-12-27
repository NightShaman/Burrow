import { conversationRuntimeArgs } from './conversation-settings.mjs';
import { conversationalModel } from './agent-model-selection.mjs';
import { isProviderPool } from './provider-pool-settings.mjs';
import { hasActiveAgentOwner } from './mod-agent-runtime.mjs';
import { remoteHostId } from './execution-host-identity.mjs';
import { admitPrompt, admissionAdapter } from './prompt-admission.mjs';
import { assertRequestBytes } from './request-resource-budgets.mjs';
import { MOD_CAPABILITY_RESULT_MAX_BYTES } from './mod-capability-envelope.mjs';
import { createModBoardAndGroups } from './mod-board-groups.mjs';
import { createModOperatorDecisions } from './mod-operator-decisions.mjs';
import { MOD_MINION_HARNESSES as HARNESSES } from './mod-minions.mjs';
import { authorizeThreadJob, threadAssignmentReader } from './calling-thread-grants.mjs';
import { declaredReports } from './mod-reporting.mjs';
import { continuityStateStore } from './postgres-continuity-state-store.mjs';
import { isInternalContextSession } from './model-context-boundary.mjs';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import path from 'node:path';
import { readModConversationPage } from './mod-conversation-pager.mjs';
import { GROUP_CHANNEL_AGENT_ID, groupChannelConversation, groupParticipantConversation,
  listGroupChannelArchiveMetadata, readGroupArchivePage, resolveGroupChannelArchiveRoot } from './group-channel-archive.mjs';
import { archiveReadTasks } from './archive-read-scope.mjs';
import { settingsKeyFromEnvironment } from './settings-key.mjs';
import { MODEL_REASONING_EFFORT_VALUES, modelSupportsTemperature, normalizeModelReasoningEffort, resolveModelConfig } from './config.mjs';
import { createModelAdapter } from './model-adapter.mjs';
import { normalizeExternalTurnAttachments } from './mod-external-turn-attachments.mjs';
import { normalizeModAgent } from './agent-registry.mjs';
import { assertIdentity } from './model-settings-normalization.mjs';

function invalid() { throw new Error('mod_capability_input_invalid'); }
function bounded(value, max) { if (typeof value !== 'string' || !value || value.length > max) invalid(); return value; }
function count(value, fallback, max) { if (value === undefined) return fallback; if (!Number.isInteger(value) || value < 1 || value > max) invalid(); return value; }
function positiveSafeInteger(value) { if (value === undefined) return undefined; if (!Number.isSafeInteger(value) || value < 1) invalid(); return value; }
function optionalTemperature(value) { if (value === undefined) return undefined; if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2) invalid(); return value; }
function exactKeys(value, allowed) { if (Object.keys(value).some((key) => !allowed.includes(key))) invalid(); return value; }
function publicReasoningEfforts(value) { return [...new Set((Array.isArray(value) ? value : []).map((item) => typeof item === 'string' ? item.trim().toLowerCase() : '').filter((item) => MODEL_REASONING_EFFORT_VALUES.includes(item)))]; }
function modelCatalogSupportsVision(model = {}, connection = {}) {
  // Use the same declared input capability as resolveModelConfig; discovery
  // flags alone must not advertise a route that generation will reject.
  return (model.acceptedInput ?? connection.acceptedInput ?? []).includes('image');
}
function plain(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(); return value; }
const SCHEDULER_PAGE_MAX_BYTES = 240_000;
function resultBytes(value) { return Buffer.byteLength(JSON.stringify(value)); }
function boundedDiagnosticText(value, max = 512) { return typeof value === 'string' ? value.slice(0, max) : null; }
function safeProviderErrorDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const key of ['type', 'code', 'param', 'eventType', 'responseStatus']) {
    const item = value[key];
    if (typeof item === 'string' && item) out[key] = boundedDiagnosticText(item, 128);
  }
  for (const key of ['status']) {
    const item = value[key];
    if (Number.isInteger(item) || (typeof item === 'string' && item)) out[key] = item;
  }
  return Object.keys(out).length ? out : null;
}
function parseLimitError(error) {
  const match = /^([a-z0-9_]+):(\d+)>(\d+)$/.exec(String(error || ''));
  return match ? { code: match[1], bytes: Number(match[2]), limit: Number(match[3]) } : null;
}
function modelGenerationFailure(result = {}, reason = 'model_generation_failed') {
  const error = new Error('mod_model_generation_failed');
  const limit = parseLimitError(result.error);
  const providerDetails = safeProviderErrorDetails(result.raw?.error?.details);
  const status = Number(result.status);
  const cause = limit ? 'output_limit' : Number.isInteger(status) && status >= 400 ? 'provider_rejection' : reason;
  error.details = {
    version: 1,
    cause,
    ...(typeof result.provider === 'string' ? { provider: boundedDiagnosticText(result.provider, 64) } : {}),
    ...(typeof result.api === 'string' ? { api: boundedDiagnosticText(result.api, 64) } : {}),
    ...(typeof result.model === 'string' ? { model: boundedDiagnosticText(result.model, 256) } : {}),
    ...(typeof result.requestId === 'string' ? { requestId: boundedDiagnosticText(result.requestId, 128) } : {}),
    ...(Number.isInteger(status) ? { status } : {}),
    ...(typeof result.choice?.finishReason === 'string' ? { finishReason: boundedDiagnosticText(result.choice.finishReason, 128) } : {}),
    ...(limit ? { outputLimit: { code: limit.code, bytes: limit.bytes, limit: limit.limit } } : {}),
    ...(providerDetails ? { providerError: providerDetails } : {}),
  };
  return error;
}
function summarizedRun(run) {
  return {
    id: run.id,
    jobId: run.jobId,
    scheduledFor: run.scheduledFor,
    status: run.status,
    agentId: run.agentId,
    sessionId: run.sessionId,
    runId: run.runId,
    dispatchedAt: run.dispatchedAt,
    completedAt: run.completedAt,
    ok: run.ok,
    error: run.error ? String(run.error).slice(0, 1024) : null,
    result: { truncated: true, reason: 'scheduled_job_run_output_limit' },
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

// Only this core-side service has access to PostgreSQL secrets and provider credentials.
export function createModCapabilities({ reportingViews, callingThreadEnabled = false, resolveAgentRuntime, resolveAgentWorkspaceRoot, fetchImpl = fetch, ownerModId, scheduledJobScheduler = null, externalTurnDispatcher = null, generationDispatcher = null, conversationService = null, minionDispatcher = null, stores = null, modStore = null, runtimeDiagnostics = null, activeAgentRuns = null, groupChannelRuns = null, pendingHttpRuns = null, modManagement = null, coreApi = null, groupChat = null, taskBoardReader = null, modAuthority = null, modContinuity = null, isContinuityAvailable = null, groupChannelRoot = null } = {}) {
  if (typeof resolveAgentRuntime !== 'function') throw new Error('mod_agent_resolver_required');
  const reports = declaredReports(reportingViews);
  const injected = stores || {};
  for (const key of ['agents','models','scheduledJobs','conversations']) if (!injected[key]) throw new Error(`mod_${key}_store_required`);
  const generateTextImpl = createModTextGenerator({ models: injected.models, fetchImpl });
  const withStore = async (key, fn) => fn(injected[key]);
  const withJobs = (fn) => withStore('scheduledJobs', fn);
  const conversationStore = injected.conversations;
  const schedulerOwner = () => { if (typeof ownerModId !== 'string' || !ownerModId) throw new Error('mod_scheduler_owner_unavailable'); return ownerModId; };
  const forgeOwner = () => { if (typeof ownerModId !== 'string' || !ownerModId) throw new Error('mod_forge_owner_unavailable'); return ownerModId; };
  const forgeKeyPrefix = () => `mod:${forgeOwner()}:`;
  const forgeStore = () => { if (!injected.forge) throw new Error('forge_unavailable'); return injected.forge; };
  function projectForgeImageJob(store, job) {
    const prefix = forgeKeyPrefix();
    if (!job || job.kind !== 'image' || job.modOwnerId !== forgeOwner() || typeof job.idempotencyKey !== 'string' || !job.idempotencyKey.startsWith(prefix)) throw new Error('forge_job_not_found');
    const projected = store.public(job);
    return {
      id: projected.id,
      kind: 'image',
      status: projected.status,
      createdAt: projected.createdAt,
      updatedAt: projected.updatedAt,
      error: projected.error || null,
      artifacts: (projected.artifacts || []).map(({ id, kind, name, mimeType, sizeBytes, previewUrl }) => ({ id, kind, name, mimeType, sizeBytes, previewUrl })),
    };
  }
  async function readRuntimeDiagnostics(input, { caller, signal } = {}) {
    if (!runtimeDiagnostics?.read || !modAuthority || !caller?.agentId) throw new Error('mod_diagnostic_caller_required');
    const value = plain(input);
    const global = await modAuthority.allowed(ownerModId, 'diagnostics-global', caller.agentId);
    try {
      return await runtimeDiagnostics.read(value, { caller: Object.freeze({ agentId: caller.agentId, sessionId: caller.sessionId || 'default', conversationId: caller.conversationId || null, runId: caller.runId || null }), global, signal });
    } catch (error) {
      if (!global && ['diagnostic_scope_forbidden', 'diagnostic_global_scope_required'].includes(error?.message)) await modAuthority.deny(ownerModId, 'diagnostics-global', caller.agentId);
      throw error;
    }
  }
  async function manage(method, input, { caller, assertCallerActive, waitForCaller } = {}) {
    if (!modManagement || !modAuthority || !caller?.agentId || typeof assertCallerActive !== 'function') throw new Error('mod_management_caller_required');
    assertCallerActive();
    await modAuthority.assertAllowed(ownerModId, 'mod-management-v1', caller.agentId);
    assertCallerActive();
    return modManagement[method](input, { ownerModId, caller: Object.freeze({ agentId: caller.agentId, sessionId: caller.sessionId || null, conversationId: caller.conversationId || null, runId: caller.runId || null }), waitForCaller, assertCallerActive });
  }
  // Narrow board projection for fresh shared-context resolution. The recipient
  // is host-bound by mod-host; this reader has no write, listing or HTTP path,
  // and it never inherits another agent's (for example the lead's) authority.
  async function readPinTask(input, { caller, signal, assertCallerActive } = {}) {
    if (typeof taskBoardReader !== 'function' || !caller?.agentId || typeof assertCallerActive !== 'function') throw new Error('pin_task_context_required');
    const value = exactKeys(plain(input), ['projectId', 'taskId']);
    const projectId = bounded(value.projectId, 96), taskId = bounded(value.taskId, 96);
    if (!/^[A-Za-z0-9._-]{1,96}$/.test(projectId) || !/^[A-Za-z0-9._-]{1,96}$/.test(taskId)) invalid();
    assertCallerActive();
    signal?.throwIfAborted();
    let task;
    // Storage failures must reject; a mod must never receive stale context
    // because a read failed.
    try { task = await taskBoardReader(taskId); }
    catch { throw new Error('pin_task_read_failed'); }
    assertCallerActive();
    if (signal?.aborted) throw new Error('mod_capability_cancelled');
    // Missing and deleted cards are represented explicitly, never as an error
    // the mod could confuse with a transport failure.
    if (task == null) return { task: null };
    if (typeof task !== 'object' || Array.isArray(task)) throw new Error('pin_task_read_failed');
    if (task.projectId !== projectId) throw new Error('pin_task_project_mismatch');
    const assignedAgentId = task.assignedAgentId ?? null;
    if (task.id !== taskId || typeof task.title !== 'string' || typeof task.status !== 'string'
      || (assignedAgentId !== null && typeof assignedAgentId !== 'string')) throw new Error('pin_task_read_failed');
    return { task: { id: task.id, projectId, title: task.title, status: task.status, assignedAgentId } };
  }
  async function requestCoreApi(input, { caller, signal, assertCallerActive } = {}) {
    if (!coreApi?.request || !modAuthority || !caller?.agentId || typeof assertCallerActive !== 'function') throw new Error('core_api_caller_required');
    assertCallerActive();
    await modAuthority.assertAllowed(ownerModId, 'core-api-v1', caller.agentId);
    assertCallerActive();
    // Identity and privilege never come from the request body or headers.
    return coreApi.request(input, { ownerModId, signal, assertCallerActive,
      caller: Object.freeze({ agentId: caller.agentId, sessionId: caller.sessionId || null,
        conversationId: caller.conversationId || null, runId: caller.runId || null }) });
  }
  const ownedJob = (store, jobId) => store.getOwnedJob(schedulerOwner(), bounded(jobId, 96));
  async function schedulerPage(key, input = {}) {
    const runs = key === 'runs';
    const value = exactKeys(plain(input), ['cursor', 'limit', runs ? 'jobId' : 'enabled']);
    const limit = count(value.limit, 50, 100);
    const owner = schedulerOwner();
    const jobId = runs ? bounded(value.jobId, 96) : null;
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') invalid();
    const enabled = value.enabled ?? null;
    const scope = JSON.stringify(['mod-scheduler-v1', owner, key, jobId, enabled]);
    const encode = position => {
      const data = Buffer.from(JSON.stringify(position)).toString('base64url');
      return data + '.' + createHmac('sha256', settingsKeyFromEnvironment()).update(scope).update(data).digest('base64url');
    };
    let after = null;
    if (value.cursor != null) {
      try {
        after = JSON.parse(Buffer.from(bounded(value.cursor, 2048).split('.')[0], 'base64url'));
        if (encode(after) !== value.cursor) invalid();
      } catch { invalid(); }
    }
    const page = await withJobs(async store => {
      if (runs && !await ownedJob(store, jobId)) throw new Error('scheduled_job_not_found');
      const options = { limit, after, includeTotal: false };
      if (runs && store.listRunsPage) return store.listRunsPage(jobId, options);
      if (!runs && store.listJobsPage) return store.listJobsPage({ ...options, ownerModId: owner, enabled });
      // Legacy injected stores lack native keysets. Resume only at a known anchor.
      const legacy = { ownerModId: owner, offset: 0, limit: Number.MAX_SAFE_INTEGER };
      const rows = runs ? await store.listRuns(jobId, legacy) : await store.listJobs({ ...legacy, enabled });
      if (!runs) rows.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
      const start = !after ? 0 : runs ? rows.findIndex(row => row.id === after) + 1
        : rows.filter(row => Buffer.compare(Buffer.from(row.id), Buffer.from(after)) <= 0).length;
      if (runs && after && !start) invalid();
      return { [key]: rows.slice(start, start + limit), hasMore: rows.length > start + limit };
    });
    const items = [];
    let nextCursor = null;
    for (const [i, row] of page[key].entries()) {
      const more = page.hasMore || i + 1 < page[key].length;
      const next = more ? encode(page.positions?.[i] ?? row.id) : null;
      const fits = rows => resultBytes({ [key]: rows, hasMore: more, nextCursor: next }) <= SCHEDULER_PAGE_MAX_BYTES;
      const item = fits([row]) ? row : runs ? summarizedRun(row) : { id: row.id, detailRequired: true };
      if (!fits([...items, item])) {
        if (!items.length) throw new Error('mod_scheduler_row_too_large');
        break;
      }
      items.push(item);
      nextCursor = next;
    }
    return { [key]: items, hasMore: Boolean(nextCursor), nextCursor };
  }
  async function agentRoot(id) {
    bounded(id, 96);
    const agent = await withStore('agents', (store) => store.get(id));
    if (!agent) throw new Error('agent_not_found');
    if (!agent.enabled && typeof resolveAgentWorkspaceRoot !== 'function') throw new Error('agent_disabled');
    const root = agent.enabled ? (await resolveAgentRuntime(id)).agentWorkspaceRoot : await resolveAgentWorkspaceRoot(id);
    if (typeof root !== 'string' || !root) throw new Error('agent_workspace_unavailable');
    return root;
  }
  async function groupConversationInventory(rootDir, signal) {
    const channels = await listGroupChannelArchiveMetadata({ rootDir, signal });
    if (!channels.length) return [];
    const [catalog, agents] = await archiveReadTasks([
      options => conversationStore.listGroupChannelArchiveCatalog({ channels, ...options }),
      // The ordinary directory may bootstrap default identities. Use the
      // non-bootstrapping registry read, not agent runtime/model resolution.
      options => injected.agents.listArchiveAgents?.({ includeDisabled: true, ...options }) ?? [],
    ], { signal });
    const names = new Map(agents.map(agent => [agent.id, agent.name]));
    const updated = new Map(catalog.map(row => [row.id, row.sortTimestamp]));
    return channels.map(room => {
      if (!updated.get(room.id)) throw new Error('archive_group_metadata_invalid');
      return { ...groupChannelConversation(room, names), updatedAt: updated.get(room.id) };
    });
  }
  async function enabledAgent(agentId) {
    bounded(agentId, 96);
    const agent = await injected.agents.get(agentId);
    if (!agent) throw new Error('agent_not_found');
    if (!agent.enabled) throw new Error('agent_disabled');
  }
  function sessionTarget(input, extra = []) {
    const value = exactKeys(plain(input), ['agentId', 'sessionId', ...extra]);
    bounded(value.agentId, 96); bounded(value.sessionId, 128);
    return value;
  }
  async function ownedSession(value) {
    const metadata = await conversationStore.getMetadata(value);
    if (metadata?.externalModOwnerId !== schedulerOwner()) throw new Error('mod_session_not_found');
    return metadata;
  }
  function sessionModel(value, metadata) {
    return { agentId: value.agentId, sessionId: value.sessionId, selection: metadata.externalModModel || null };
  }
  async function projectOwned(agent) {
    if (!agent || agent.modAgent?.ownerModId !== schedulerOwner()) throw new Error('mod_owned_agent_not_found');
    const selection = await injected.models.modelSelection(agent.id);
    const identities = await injected.models.identities?.();
    const avatar = identities?.agents?.find(identity => identity.id === agent.id)?.avatar || '';
    return { id: agent.id, name: agent.name, avatar, enabled: agent.enabled,
      modelConnectionId: selection?.connectionId || null, model: selection?.model || null,
      modAgent: agent.modAgent };
  }
  async function validateOwnedSelection(connectionId, model) {
    bounded(connectionId, 128); bounded(model, 256);
    if (connectionId !== connectionId.trim() || model !== model.trim()) invalid();
    if (!(await injected.models.hasAuth(connectionId))) throw new Error('model_connection_auth_required');
    // Native transactional store revalidates existence, catalogue availability and
    // selected flag in the same transaction that writes identity + selection.
  }
  function validateOwnedPatch(input, create = false) {
    const value = exactKeys(plain(input), create
      ? ['id','name','enabled','modelConnectionId','model','capabilities','visibility','participantTags']
      : ['name','avatar','enabled','modelConnectionId','model','capabilities','visibility','participantTags']);
    if (create) bounded(value.id, 96);
    if (create || value.name !== undefined) {
      bounded(value.name, 64);
      if (!value.name.trim()) invalid();
    }
    if (value.avatar !== undefined && typeof value.avatar !== 'string') invalid();
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') invalid();
    if (value.participantTags !== undefined && (!Array.isArray(value.participantTags) || value.participantTags.length > 32 || value.participantTags.some(tag => typeof tag !== 'string' || !/^[a-z0-9][a-z0-9._:-]{0,63}$/.test(tag)) || new Set(value.participantTags).size !== value.participantTags.length)) invalid();
    for (const key of ['modelConnectionId', 'model']) if (value[key] !== undefined) bounded(value[key], key === 'model' ? 256 : 128);
    const metadata = normalizeModAgent({ ...(value.capabilities === undefined ? {} : { capabilities: value.capabilities }),
      ...(value.visibility === undefined ? {} : { visibility: value.visibility }),
      ...(value.participantTags === undefined ? {} : { participantTags: value.participantTags }) }, { ownerModId: schedulerOwner() });
    return { value, metadata };
  }
  // Per-installed-mod host instance: opaque cursors cannot cross owners, roots,
  // filters or reloads. Fixed expiry bounds abandoned traversals; disposal clears
  // all inventory on host shutdown. Never evict an active traversal silently.
  const inventories = new Map();
  const inventoryTtlMs = 5 * 60_000;
  let disposed = false;
  let continuityHandle = null;
  let registrationOrder = 0;
  let appliedRegistration = 0;
  const unregisterContinuity = handle => modContinuity?.unregisterOwner(ownerModId, handle);
  const dispose = () => {
    disposed = true;
    unregisterContinuity(continuityHandle);
    continuityHandle = null;
    for (const item of inventories.values()) clearTimeout(item.timer);
    inventories.clear();
  };
  async function registerContinuity(input, { signal } = {}) {
    if (disposed || !modContinuity) throw new Error('mod_continuity_unavailable');
    const order = ++registrationOrder;
    let handle;
    handle = await modContinuity.registerOwner(ownerModId, input, {
      isAvailable: () => handle === continuityHandle && isContinuityAvailable?.(), signal,
    });
    if (disposed || signal?.aborted || order < appliedRegistration) {
      unregisterContinuity(handle);
      throw new Error('mod_continuity_unavailable');
    }
    appliedRegistration = order;
    if (modContinuity.sameRegistration(continuityHandle, handle)) {
      unregisterContinuity(handle);
      return { subjectIds: continuityHandle.subjectIds };
    }
    unregisterContinuity(continuityHandle);
    continuityHandle = handle;
    return { subjectIds: handle.subjectIds };
  }
  return Object.freeze({
    dispose,
    async requestModConversationV1(input) {
      if (!conversationService) throw new Error('mod_conversations_unavailable');
      return conversationService.request(schedulerOwner(), input);
    },
    continuitySupported: Boolean(modContinuity),
    supportsCallingThreadEvidence: callingThreadEnabled === true && minionDispatcher?.supportsCallingThreadEvidence === true && Boolean(modStore?.get && stores?.minions?.saveThreadView),
    suspendContinuity: () => modContinuity?.suspendOwner(continuityHandle),
    resumeContinuity: () => modContinuity?.resumeOwner(continuityHandle),
    registerContinuity,
    async recallContinuity(input, { signal, onContinuityRecall } = {}) {
      const handle = continuityHandle;
      if (!handle || disposed) throw new Error('mod_continuity_unavailable');
      const guard = onContinuityRecall && modContinuity.recallGuard(handle);
      const result = await modContinuity.recall(handle, input, { signal });
      if (result.cards.length) onContinuityRecall?.(handle, guard);
      return result;
    },
    readReport(input, options) {
      if (!reports.size || !injected.reporting) throw new Error('mod_reporting_unavailable');
      return injected.reporting(input, reports, options);
    },
    readRuntimeDiagnostics,
    requestCoreApi,
    readPinTask,
    ...createModBoardAndGroups({ stores: injected, ownerModId, groupChannelRoot, groupChat }),
    ...createModOperatorDecisions({ stores: injected, ownerModId }),
    managementInventory: (input, options) => manage('inventory', input, options),
    managementSubmit: (input, options) => manage('submit', input, options),
    managementOperation: (input, options) => manage('operation', input, options),
    async getOperatorTimezone() { return { timezone: await injected.scheduledJobs.effective(null) }; },
    async listScheduledJobs(input) { return schedulerPage('jobs', input); },
    async readScheduledJob(input) {
      const value = plain(input); const job = await withJobs((store) => ownedJob(store, value.jobId));
      if (!job) throw new Error('scheduled_job_not_found'); return job;
    },
    async createScheduledJob(input) {
      const value = plain(input);
      if ('ownerModId' in value || 'id' in value || value.jobKind === 'mod_callback' || 'callbackId' in value) invalid();
      return await withJobs((store) => store.createJob(value, { ownerModId: schedulerOwner() }));
    },
    async updateScheduledJob(input) {
      const value = plain(input); const jobId = bounded(value.jobId, 96); const patch = plain(value.patch);
      if ('ownerModId' in patch || 'id' in patch) invalid();
      const job = await withJobs((store) => store.updateJob(jobId, patch, { ownerModId: schedulerOwner() }));
      if (!job) throw new Error('scheduled_job_not_found'); return job;
    },
    async deleteScheduledJob(input) {
      const value = plain(input); const job = await withJobs((store) => store.deleteJob(value.jobId, { ownerModId: schedulerOwner() }));
      if (!job) throw new Error('scheduled_job_not_found'); return job;
    },
    async listScheduledJobRuns(input) { return schedulerPage('runs', input); },
    async triggerScheduledJob(input) {
      const value = plain(input); const jobId = bounded(value.jobId, 96);
      if (!(await withJobs((store) => ownedJob(store, jobId)))) throw new Error('scheduled_job_not_found');
      if (!scheduledJobScheduler) throw new Error('scheduled_job_scheduler_unavailable');
      return scheduledJobScheduler.trigger(jobId, { ownerModId: schedulerOwner() });
    },
    async submitExternalTurn(input) {
      if (!externalTurnDispatcher) throw new Error('mod_external_turns_unavailable');
      const value = exactKeys(plain(input), ['agentId', 'sessionId', 'message', 'displayMessage', 'idempotencyKey', 'attachments']);
      const agentId = bounded(value.agentId, 96).trim();
      const sessionId = bounded(value.sessionId, 128).trim();
      const message = bounded(value.message, 100_000);
      const displayMessage = value.displayMessage === undefined ? message : bounded(value.displayMessage, 100_000);
      const idempotencyKey = bounded(value.idempotencyKey, 256).trim();
      if (!agentId || !sessionId || !message.trim() || !displayMessage.trim() || !idempotencyKey) invalid();
      const attachments = normalizeExternalTurnAttachments(value.attachments);
      const request = { ownerModId: schedulerOwner(), agentId, sessionId, message, displayMessage, idempotencyKey, attachments };
      const replay = await externalTurnDispatcher.replay?.(request);
      if (replay) return replay;
      const agent = await withStore('agents', store => store.get(agentId));
      if (!agent) throw new Error('agent_not_found');
      if (!agent.enabled) throw new Error('agent_disabled');
      const metadata = await conversationStore.getMetadata?.({ agentId, sessionId });
      if (metadata?.externalModOwnerId && metadata.externalModOwnerId !== schedulerOwner()) throw new Error('mod_session_not_found');
      return externalTurnDispatcher.submit(request);
    },
    async readExternalTurn(input) {
      if (!externalTurnDispatcher) throw new Error('mod_external_turns_unavailable');
      const value = exactKeys(plain(input), ['turnId']);
      const turn = await externalTurnDispatcher.read(schedulerOwner(), bounded(value.turnId, 96));
      if (!turn) throw new Error('mod_external_turn_not_found');
      return turn;
    },
    async readExternalTurnAttachment(input) {
      if (!externalTurnDispatcher) throw new Error('mod_external_turns_unavailable');
      const value = exactKeys(plain(input), ['turnId', 'attachmentId']);
      return externalTurnDispatcher.readAttachment(schedulerOwner(), bounded(value.turnId, 96), bounded(value.attachmentId, 1024));
    },
    async cancelExternalTurn(input) {
      if (!externalTurnDispatcher) throw new Error('mod_external_turns_unavailable');
      const value = exactKeys(plain(input), ['turnId']);
      const result = await externalTurnDispatcher.cancel(schedulerOwner(), bounded(value.turnId, 96));
      if (!result) throw new Error('mod_external_turn_not_found');
      return result;
    },
    async createExternalSession(input) {
      const value = exactKeys(plain(input), ['agentId', 'idempotencyKey', 'displayName']);
      const displayName = value.displayName === undefined ? null : bounded(value.displayName, 160).trim();
      if (displayName !== null && (!displayName || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value.displayName))) invalid();
      await enabledAgent(value.agentId);
      const key = bounded(value.idempotencyKey, 256);
      if (!key.trim()) invalid();
      const operationId = 'mod:' + createHash('sha256').update(JSON.stringify([schedulerOwner(), value.agentId, key])).digest('hex');
      const sessionId = operationId;
      await conversationStore.createEmpty({ agentId: value.agentId, sessionId, operationId });
      await conversationStore.updateMetadata({ agentId: value.agentId, sessionId, update: metadata => {
        if (metadata.creationOperationId !== operationId || (metadata.externalModOwnerId && metadata.externalModOwnerId !== schedulerOwner())) throw new Error('mod_session_not_found');
        return { ...metadata, externalModOwnerId: schedulerOwner(), ...(displayName ? { displayName } : {}) };
      } });
      return { agentId: value.agentId, sessionId };
    },
    async readExternalSessionModel(input) {
      const value = sessionTarget(input);
      return sessionModel(value, await ownedSession(value));
    },
    async setExternalSessionModel(input) {
      const value = sessionTarget(input, ['connectionId', 'model', 'reasoningEffort']);
      await ownedSession(value);
      await enabledAgent(value.agentId);
      const pair = value.connectionId !== null || value.model !== null;
      const effort = value.reasoningEffort ?? null;
      if (effort !== null && !MODEL_REASONING_EFFORT_VALUES.includes(effort)) invalid();
      let selection = null;
      if (pair || effort !== null) {
        if (pair) {
          bounded(value.connectionId, 128); bounded(value.model, 256);
          if (!(await injected.models.hasAuth(value.connectionId))) throw new Error('model_connection_auth_required');
        }
        // An effort-only selection follows the same private conversation
        // override (if any) as dispatch. Do not pin the inherited pair.
        const args = {
          ...(pair ? { modelConnectionId: value.connectionId, model: value.model } : {}),
          ...(effort !== null ? { agentId: value.agentId, model_reasoning_effort: effort } : {}),
        };
        const scoped = !pair && injected.metadata
          ? await conversationRuntimeArgs({ stores: injected, args, agentId: value.agentId, sessionId: value.sessionId })
          : args;
        const config = await resolveModelConfig({ stores: injected, fetchImpl, ...scoped }, { resolveCredentials: pair });
        if (!config) throw new Error('model_selection_required');
        if (!pair && !(await injected.models.hasAuth(config.connectionId))) throw new Error('model_connection_auth_required');
        if (effort !== null && effort !== 'off' && Array.isArray(config.reasoningEfforts) && !config.reasoningEfforts.includes(effort)) {
          throw new Error('model_reasoning_effort_not_supported');
        }
        selection = { ...(pair ? { connectionId: value.connectionId, model: value.model } : {}),
          ...(effort !== null ? { reasoningEffort: effort } : {}) };
      }
      const metadata = await conversationStore.updateMetadata({ agentId: value.agentId, sessionId: value.sessionId, update: prior => {
        if (prior.externalModOwnerId !== schedulerOwner()) throw new Error('mod_session_not_found');
        return { ...prior, externalModModel: selection };
      } });
      return sessionModel(value, metadata);
    },
    async listOwnedAgents(input) {
      exactKeys(plain(input), []);
      return Promise.all((await injected.agents.list()).filter(a => a.modAgent?.ownerModId === schedulerOwner()).map(projectOwned));
    },
    async readOwnedAgent(input) {
      const value = exactKeys(plain(input), ['agentId']);
      return projectOwned(await injected.agents.get(bounded(value.agentId, 96)));
    },
    async createOwnedAgent(input) {
      const { value, metadata } = validateOwnedPatch(input, true);
      await validateOwnedSelection(value.modelConnectionId, value.model);
      if (typeof injected.agents.createOwned !== 'function') throw new Error('mod_owned_agents_unavailable');
      const agent = await injected.agents.createOwned({ id: value.id, name: value.name, enabled: value.enabled, modAgent: metadata },
        { ownerModId: schedulerOwner(), modelConnectionId: value.modelConnectionId, model: value.model });
      return projectOwned(agent);
    },
    async updateOwnedAgent(input) {
      const value = exactKeys(plain(input), ['agentId','patch']);
      const id = bounded(value.agentId, 96);
      const current = await projectOwned(await injected.agents.get(id));
      const { value: patch } = validateOwnedPatch(value.patch);
      if (patch.avatar !== undefined) assertIdentity({ kind: 'agent', id, avatar: patch.avatar });
      const changingModel = patch.modelConnectionId !== undefined || patch.model !== undefined;
      const connectionId = patch.modelConnectionId ?? current.modelConnectionId;
      const selectedModel = patch.model ?? current.model;
      if (changingModel) await validateOwnedSelection(connectionId, selectedModel);
      if (typeof injected.agents.updateOwned !== 'function') throw new Error('mod_owned_agents_unavailable');
      const metadata = { ...(patch.capabilities === undefined ? {} : { capabilities: patch.capabilities }),
        ...(patch.visibility === undefined ? {} : { visibility: patch.visibility }),
        ...(patch.participantTags === undefined ? {} : { participantTags: patch.participantTags }) };
      const agent = await injected.agents.updateOwned(id, { name: patch.name, enabled: patch.enabled, modAgent: metadata },
        { ownerModId: schedulerOwner(), modelConnectionId: changingModel ? connectionId : undefined, model: changingModel ? selectedModel : undefined });
      if (patch.avatar !== undefined) await injected.models.saveIdentity({ kind: 'agent', id, avatar: patch.avatar });
      return projectOwned(agent);
    },
    async removeOwnedAgent(input) {
      const value = exactKeys(plain(input), ['agentId']);
      const id = bounded(value.agentId, 96);
      if (id !== id.trim()) invalid();
      if (typeof injected.agents.deleteOwned !== 'function') throw new Error('mod_owned_agents_unavailable');
      const agent = await injected.agents.deleteOwned(id, { ownerModId: schedulerOwner(), activeAgentRuns });
      return { agentId: id, removed: Boolean(agent) };
    },
    async getOwnedAgentReferenceImage(input) {
      const value = exactKeys(plain(input), ['agentId']);
      const id = bounded(value.agentId, 96);
      await projectOwned(await injected.agents.get(id));
      if (!injected.referenceImages) throw new Error('reference_images_unavailable');
      return injected.referenceImages.get(id);
    },
    async putOwnedAgentReferenceImage(input) {
      const value = exactKeys(plain(input), ['agentId', 'body']);
      const id = bounded(value.agentId, 96);
      await projectOwned(await injected.agents.get(id));
      if (!injected.referenceImages) throw new Error('reference_images_unavailable');
      return injected.referenceImages.put(id, value.body);
    },
    async removeOwnedAgentReferenceImage(input) {
      const value = exactKeys(plain(input), ['agentId']);
      const id = bounded(value.agentId, 96);
      await projectOwned(await injected.agents.get(id));
      if (!injected.referenceImages) throw new Error('reference_images_unavailable');
      return injected.referenceImages.remove(id);
    },
    async listAgentRunCompletions(input) {
      if (!injected.agentRuns) throw new Error('agent_run_feed_unavailable');
      const value = exactKeys(plain(input), ['cursor','limit']);
      return injected.agentRuns.list(value);
    },
    async readAgentRunActivity(input) {
      const value = exactKeys(plain(input), ['agentIds']);
      if (value.agentIds !== undefined && (!Array.isArray(value.agentIds) || value.agentIds.length > 100 || value.agentIds.some(agentId => !agentId || typeof agentId !== 'string' || agentId.length > 96))) invalid();
      const allowed = value.agentIds === undefined ? null : new Set(value.agentIds);
      // Group workers have their own lifecycle map. Include them in this same
      // read-only feed so a collector cannot mistake active shared work for idle.
      const candidates = [...(activeAgentRuns?.values?.() || []),
        ...[...(groupChannelRuns?.values?.() || [])].map(run => ({ ...run,
          groupChannelId: run.channelId, source: run.source || 'group-channel' }))];
      const liveIds = new Set();
      const live = candidates.filter(run => {
        const key = JSON.stringify([run.agentId, run.runId]);
        if ((allowed && !allowed.has(run.agentId)) || liveIds.has(key)) return false;
        liveIds.add(key); return true;
      }).map(run => ({ agentId: run.agentId, sessionId: run.sessionId, runId: run.runId,
        startedAt: run.startedAt, status: run.controller?.signal?.aborted || run.cancelled ? 'cancelling' : 'running',
        source: run.source || 'operator-chat', ...(run.groupChannelId ? { groupChannelId: run.groupChannelId } : {}) }));
      const pending = typeof pendingHttpRuns === 'function' ? pendingHttpRuns() : [];
      return { runs: [...live, ...pending.filter(run => (!allowed || allowed.has(run.agentId))
        && !liveIds.has(JSON.stringify([run.agentId, run.runId])))
        .map(({ agentId, sessionId, runId, startedAt, source }) => ({ agentId, sessionId, runId, startedAt,
          status: 'response_pending', source }))] };
    },
    async listAgents(input = {}) {
      const value = exactKeys(plain(input), ['includeHidden']);
      if (value.includeHidden !== undefined && typeof value.includeHidden !== 'boolean') invalid();
      // Panel visibility is presentation, not an identity/history access boundary.
      // Existing consumers keep the visible directory unless they opt in.
      return await withStore('agents', async (store) => (await store.list())
        // Retention consumers reconcile deletion against includeHidden. Never
        // turn a temporary outage into a missing identity in that inventory.
        .filter(agent => value.includeHidden || (hasActiveAgentOwner(agent) && (!agent.modAgent || agent.modAgent.visibility.agents)))
        .map(({ id, name, enabled, modAgent }) => ({ id, name, enabled: enabled && hasActiveAgentOwner({modAgent}),
          identity: modAgent ? { type: 'mod-owned', ownerModId: modAgent.ownerModId } : { type: 'agent', ownerModId: null } })));
    },
    async getOperatorIdentity() {
      // Deliberately project only public display identity. Avatars and the rest of
      // the settings/profile surface are not mod capabilities.
      return await withStore('models', async (store) => {
        const operator = (await store.identities()).operator;
        return { id: operator.id, name: operator.name || null };
      });
    },
    async listConversations(input, { signal } = {}) {
      const { agentId, limit, includeArchived = true, cursor = null } = plain(input);
      if (typeof includeArchived !== 'boolean') invalid();
      if (cursor !== null) bounded(cursor, 8192);
      const isRoomInventory = agentId === GROUP_CHANNEL_AGENT_ID;
      const rootDir = isRoomInventory ? await resolveGroupChannelArchiveRoot(groupChannelRoot) : await agentRoot(agentId);
      signal?.throwIfAborted();
      const max = count(limit, 50, 100);
      if (disposed) throw new Error('mod_capability_shutdown');
      let snapshot;
      let offset = 0;
      if (cursor !== null) {
        let parsed;
        try { parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { invalid(); }
        snapshot = inventories.get(parsed?.id);
        if (!snapshot?.entries || snapshot.expiresAt <= Date.now() || snapshot.agentId !== agentId || snapshot.rootDir !== rootDir || snapshot.includeArchived !== includeArchived || !Number.isSafeInteger(parsed.offset) || parsed.offset < 1 || parsed.offset >= snapshot.entries.length) throw new Error('mod_conversation_cursor_stale');
        offset = parsed.offset;
      } else {
        if (inventories.size >= 16) throw new Error('mod_conversation_snapshot_capacity');
        const id = randomUUID();
        snapshot = { id, agentId, rootDir, includeArchived, expiresAt: Date.now() + inventoryTtlMs };
        snapshot.timer = setTimeout(() => inventories.delete(id), inventoryTtlMs);
        snapshot.timer.unref?.();
        inventories.set(id, snapshot);
        try {
          // Read the whole inventory only at traversal creation, never per page.
          let entries;
          if (isRoomInventory) entries = await groupConversationInventory(rootDir, signal);
          else {
            const fields = ['archiveTitle', 'archived', 'sessionKind', 'groupChannelId'];
            const sessions = (await conversationStore.listSessions({ agentId, includeArchived, signal,
              summaryFields: { top: fields, nested: fields } })).filter(record => !isInternalContextSession(record));
            const archives = !includeArchived ? [] : conversationStore.listResetInventory
              ? await conversationStore.listResetInventory({ agentId, signal })
              : await conversationStore.listArchives({ agentId, limit: null, signal });
            const resets = archives.filter(archive => archive.kind === 'reset' && !isInternalContextSession(archive));
            const legacyCandidates = [...new Set([...sessions, ...resets].filter(record => !groupParticipantConversation(record))
              .map(record => record.sessionId || record.sourceSessionId || record.id).filter(id => id?.startsWith('group-')))];
            const legacySessions = new Set(await conversationStore.listLegacyGroupParticipantSessions?.({ agentId, sessionIds: legacyCandidates, signal }) ?? []);
            entries = [...sessions.map((record) => {
              const id = record.sessionId || record.id;
              const metadata = record.metadata || record;
              return { id, agentId, archiveTitle: metadata?.archiveTitle || null, updatedAt: record.updatedAt, archived: Boolean(metadata?.archived), archiveId: null,
                ...groupParticipantConversation(record, legacySessions) };
            }), ...resets.map((record) => {
              const id = record.archiveId || record.id;
              const sourceSessionId = record.sessionId || record.sourceSessionId;
              return { id, agentId, sourceSessionId, archiveTitle: record.metadata?.archiveTitle || record.archiveTitle || null, updatedAt: record.createdAt || record.updatedAt, archived: true, archiveId: id,
                ...groupParticipantConversation(record, legacySessions) };
            })];
          }
          signal?.throwIfAborted();
          const entryKey = entry => entry.archiveId ? `archive:${entry.archiveId}` : `session:${entry.id}`;
          entries.sort((a, b) => entryKey(a) < entryKey(b) ? -1 : entryKey(a) > entryKey(b) ? 1 : 0);
          snapshot.entries = Object.freeze(entries.map(entry => Object.freeze(entry)));
          if (disposed) throw new Error('mod_capability_shutdown');
        } catch (error) { clearTimeout(snapshot.timer); inventories.delete(id); throw error; }
      }
      // Clone the public page: callers cannot mutate the retained snapshot.
      const conversations = snapshot.entries.slice(offset, offset + max).map(entry => isRoomInventory ? structuredClone(entry) : { ...entry });
      const hasMore = offset + conversations.length < snapshot.entries.length;
      const nextCursor = hasMore ? Buffer.from(JSON.stringify({ id: snapshot.id, offset: offset + conversations.length })).toString('base64url') : null;
      if (!hasMore) { clearTimeout(snapshot.timer); inventories.delete(snapshot.id); }
      return { conversations, hasMore, nextCursor };

    },
    async readConversation(input, { signal, caller } = {}) {
      const { agentId, sessionId, archiveId = null, limit, before = null, from = null, to = null, oversizedTurn } = plain(input);
      const isRoom = agentId === GROUP_CHANNEL_AGENT_ID;
      if (isRoom && archiveId !== null) invalid();
      if (isRoom && caller?.agentId && await conversationStore.eraRanges?.(caller.agentId) != null) throw new Error('use_scoped_room_reader');
      if (oversizedTurn !== undefined && oversizedTurn !== 'json-v1') invalid();
      bounded(sessionId, isRoom ? 128 : MOD_CAPABILITY_RESULT_MAX_BYTES);
      if (archiveId !== null) bounded(archiveId, 256);
      if (before !== null) bounded(before, 8192);
      for (const date of [from, to]) if (date !== null) bounded(date, 64);
      signal?.throwIfAborted();
      const rootDir = isRoom ? await resolveGroupChannelArchiveRoot(groupChannelRoot) : await agentRoot(agentId);
      const readArchivePage = !isRoom ? null : async pageOptions => {
        try {
          const page = await readGroupArchivePage({ rootDir, conversationStore, sessionId, ...pageOptions,
            cursorSecret: oversizedTurn ? createHash('sha256').update('mod-room-json-v1\0').update(settingsKeyFromEnvironment()).digest() : settingsKeyFromEnvironment() });
          return page ? { ...page, turns: page.entries.reverse() } : null;
        } catch (error) {
          if (error?.code === 'archive_group_cursor_stale') throw new Error('mod_conversation_cursor_stale');
          if (error?.message === 'archive_cursor_invalid') throw new Error('mod_conversation_cursor_invalid');
          throw error;
        }
      };
      const page = await readModConversationPage({ rootDir, conversationStore, readArchivePage, agentId, sessionId, archiveId, limit: count(limit, 50, 100), before, from, to, oversizedTurn, signal });
      if (!page) throw new Error('archive_conversation_not_found');
      // Preserve the archive reader's completeness marker: legacy snapshots can
      // still expose their retained turns without claiming the missing history.
      return page;
    },
    async listModels(input = {}) {
      const { conversational = false } = exactKeys(plain(input), ['conversational']);
      if (typeof conversational !== 'boolean') invalid();
      return withStore('models', async (store) => {
        const out = [];
        for (const connection of await store.list()) {
          if (!(await store.hasAuth(connection.id))) continue;
          for (const model of connection.models || []) {
            if (model.selected === false || (conversational && !conversationalModel(connection, model))) continue;
            const reasoningEfforts = publicReasoningEfforts(model.reasoningEfforts);
            const declaredDefaultReasoningEffort = typeof model.defaultReasoningEffort === 'string' ? model.defaultReasoningEffort.trim().toLowerCase() : '';
            const defaultReasoningEffort = MODEL_REASONING_EFFORT_VALUES.includes(declaredDefaultReasoningEffort)
              && (declaredDefaultReasoningEffort === 'off' || reasoningEfforts.includes(declaredDefaultReasoningEffort))
              ? declaredDefaultReasoningEffort
              : reasoningEfforts[0] ?? 'off';
            const supportsTemperature = modelSupportsTemperature({ provider: connection.provider, api: connection.apiType, model: model.id, declared: model.supportsTemperature });
            out.push({ connectionId: connection.id, model: model.id, provider: connection.provider,
              ...(conversational ? { pool: isProviderPool(connection) } : {}),
              ...(typeof model.displayName === 'string' && model.displayName.trim() ? { label: model.displayName.trim() } : {}),
              ...(Number(model.contextWindow) > 0 ? { contextWindow: Number(model.contextWindow) } : {}),
              reasoningEfforts,
              defaultReasoningEffort,
              supportsTemperature,
              supportsVision: modelCatalogSupportsVision(model, connection),
              ...(supportsTemperature ? { defaultTemperature: 0.2 } : {}) });
          }
        }
        return out;
      });
    },
    async getForgeImageStatus(input = {}) {
      exactKeys(plain(input), []);
      const store = forgeStore();
      const [catalog, selections] = await Promise.all([store.catalog(), store.selections()]);
      const selection = selections?.image;
      if (!selection) return { available: false, reason: 'forge_selection_missing' };
      const model = catalog?.models?.find((item) => item.connectionId === selection.connectionId && item.modelId === selection.modelId && item.kind === 'image' && item.available === true);
      if (!model) return { available: false, reason: 'forge_model_unavailable' };
      return { available: true };
    },
    async getForgeReferenceImage(input) {
      const value = exactKeys(plain(input), ['key']);
      if (!injected.referenceImages?.getMod) throw new Error('reference_images_unavailable');
      return injected.referenceImages.getMod(forgeOwner(), bounded(value.key, 160));
    },
    async putForgeReferenceImage(input) {
      const value = exactKeys(plain(input), ['key', 'body']);
      if (!injected.referenceImages?.putMod) throw new Error('reference_images_unavailable');
      return injected.referenceImages.putMod(forgeOwner(), bounded(value.key, 160), value.body);
    },
    async removeForgeReferenceImage(input) {
      const value = exactKeys(plain(input), ['key']);
      if (!injected.referenceImages?.removeMod) throw new Error('reference_images_unavailable');
      return injected.referenceImages.removeMod(forgeOwner(), bounded(value.key, 160));
    },
    async createForgeImage(input) {
      const value = exactKeys(plain(input), ['prompt', 'idempotencyKey', 'referenceImages']);
      const prompt = value.prompt;
      if (typeof prompt !== 'string' || !prompt) invalid();
      assertRequestBytes(value);
      const idempotencyKey = bounded(value.idempotencyKey, 256);
      const store = forgeStore();
      const result = await store.create({ mode: 'image', prompt, idempotencyKey: `${forgeKeyPrefix()}${idempotencyKey}` }, { ownerModId: forgeOwner(), ...(value.referenceImages === undefined ? {} : { referenceImages: value.referenceImages }) });
      return { job: projectForgeImageJob(store, await store.get(result.job.id)), replayed: result.replayed === true };
    },
    async readForgeImageJob(input) {
      const value = exactKeys(plain(input), ['jobId']);
      const store = forgeStore();
      return projectForgeImageJob(store, await store.get(bounded(value.jobId, 96)));
    },
    async publishForgeImageJob(input) {
      const value = exactKeys(plain(input), ['jobId']);
      return forgeStore().publishModImage(forgeOwner(), bounded(value.jobId, 96));
    },
    generateText: generateTextImpl,
    async submitGeneration(input) {
      if (!generationDispatcher) throw new Error('mod_generations_unavailable');
      const value = exactKeys(plain(input), ['connectionId', 'model', 'prompt', 'maxTokens', 'effort', 'reasoningEffort', 'temperature', 'attachments', 'idempotencyKey']);
      const idempotencyKey = bounded(value.idempotencyKey, 256);
      if (!idempotencyKey.trim()) invalid();
      const payload = canonicalGenerationInput(value);
      return generationDispatcher.submit({ ownerModId: schedulerOwner(), idempotencyKey, payload });
    },
    async readGeneration(input) {
      if (!generationDispatcher) throw new Error('mod_generations_unavailable');
      const value = exactKeys(plain(input), ['jobId']);
      const job = await generationDispatcher.read(schedulerOwner(), bounded(value.jobId, 96));
      if (!job) throw new Error('mod_generation_not_found');
      return job;
    },
    async minionCatalog(input = {}) {
      if (!minionDispatcher) throw new Error('mod_minions_unavailable');
      const value = exactKeys(plain(input), ['executionHostIds']);
      const ids = value.executionHostIds ?? [];
      if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => id !== 'local' && !remoteHostId(id))) invalid();
      return minionDispatcher.catalog({ executionHostIds: [...new Set(ids)] });
    },
    async submitMinion(input) {
      if (!minionDispatcher) throw new Error('mod_minions_unavailable');
      const value = exactKeys(plain(input), ['idempotencyKey', 'task', 'harness', 'connectionId', 'model',
        'reasoningEffort', 'executionHostId', 'target', 'callingThreadEvidenceRef']);
      const idempotencyKey = bounded(value.idempotencyKey, 256);
      const task = value.task;
      if (typeof task !== 'string' || !task) invalid();
      assertRequestBytes(value);
      if (!idempotencyKey.trim() || !task.trim() || !HARNESSES.includes(value.harness)) invalid();
      bounded(value.connectionId, 128);
      bounded(value.model, 256);
      if (value.reasoningEffort !== undefined && value.reasoningEffort !== null) bounded(value.reasoningEffort, 32);
      const executionHostId = value.executionHostId === undefined ? 'local' : value.executionHostId;
      if (executionHostId !== 'local' && !remoteHostId(executionHostId)) invalid();
      const target = exactKeys(plain(value.target), ['kind', 'root']);
      if (target.kind !== 'filesystem' || !path.isAbsolute(bounded(target.root, 4096))) invalid();
      const payload = { task, harness: value.harness, connectionId: value.connectionId, model: value.model,
        reasoningEffort: value.reasoningEffort ?? null, executionHostId,
        target: { kind: 'filesystem', root: target.root } };
      if (Object.hasOwn(value, 'callingThreadEvidenceRef')) {
        if (callingThreadEnabled !== true) throw new Error('mod_calling_thread_evidence_unavailable');
        await authorizeThreadJob({ ref: value.callingThreadEvidenceRef, ownerModId, key: idempotencyKey, payload,
          db: stores?.minions, readAssignment: modStore?.get && threadAssignmentReader(() => modStore) });
        payload.callingThreadEvidenceRef = value.callingThreadEvidenceRef;
      }
      return minionDispatcher.submit({ ownerModId: schedulerOwner(), idempotencyKey, payload });
    },
    async readMinion(input) {
      if (!minionDispatcher) throw new Error('mod_minions_unavailable');
      const value = exactKeys(plain(input), ['jobId']);
      const job = await minionDispatcher.read(schedulerOwner(), bounded(value.jobId, 96));
      if (!job) throw new Error('mod_minion_not_found');
      return { job };
    },
    async cancelMinion(input) {
      if (!minionDispatcher) throw new Error('mod_minions_unavailable');
      const value = exactKeys(plain(input), ['jobId']);
      const job = await minionDispatcher.cancel(schedulerOwner(), bounded(value.jobId, 96));
      if (!job) throw new Error('mod_minion_not_found');
      return { job };
    },
    async registerFollowThrough(input, { caller, assertCallerActive } = {}) {
      const value = exactKeys(plain(input), ['key', 'wait']);
      if (value.wait !== undefined && typeof value.wait !== 'boolean') invalid();
      if (caller?.followThroughOrigin?.waitOnly && value.wait !== true) throw new Error('mod_follow_through_caller_required');
      if (!caller?.agentId || !caller?.sessionId || !caller?.runId || !Number.isSafeInteger(caller.followThroughOrigin?.resetGeneration)) throw new Error('mod_follow_through_caller_required');
      bounded(value.key, 160);
      if (!value.key.trim()) invalid();
      assertCallerActive?.();
      const store = stores?.followThrough;
      if (!store) throw new Error('mod_follow_through_unavailable');
      const session = await stores?.conversations?.getMetadata?.({ agentId: caller.agentId, sessionId: caller.sessionId });
      const { continuityHead } = await continuityStateStore(stores.conversations, caller.agentId).read(caller.sessionId);
      if (!session?.createdAt || session.archived || session.deleted || continuityHead?.runId !== caller.runId
        || continuityHead?.state !== 'running' || Number(session.resetGeneration || 0) !== caller.followThroughOrigin.resetGeneration) throw new Error('mod_follow_through_session_unavailable');
      assertCallerActive?.();
      return store.register({ ownerModId: schedulerOwner(), agentId: caller.agentId, sessionId: caller.sessionId,
        conversationId: String(session.conversationId || caller.sessionId), resetIdentity: `${Number(session.resetGeneration || 0)}:${new Date(session.createdAt).toISOString()}`, originRunId: caller.runId, key: value.key, wait: value.wait === true });
    },
    async completeFollowThrough(input) {
      const value = exactKeys(plain(input), ['id', 'result']);
      const id = bounded(value.id, 64);
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) invalid();
      plain(value.result);
      return stores?.followThrough?.complete({ ownerModId: schedulerOwner(), id, result: value.result })
        ?? Promise.reject(new Error('mod_follow_through_unavailable'));
    },
  });
}

export function canonicalGenerationInput(value) {
  bounded(value.connectionId, 128); bounded(value.model, 256);
  if (typeof value.prompt !== 'string' || !value.prompt) invalid();
  positiveSafeInteger(value.maxTokens);
  optionalTemperature(value.temperature);
  if (value.effort !== undefined && value.reasoningEffort !== undefined && value.effort !== value.reasoningEffort) invalid();
  const effort = value.reasoningEffort ?? value.effort;
  let normalized;
  if (effort !== undefined) {
    if (typeof effort !== 'string') invalid();
    try { normalized = normalizeModelReasoningEffort(effort); } catch { invalid(); }
  }
  const attachments = normalizeGenerationImages(value.attachments);
  return { connectionId: value.connectionId, model: value.model, prompt: value.prompt,
    ...(attachments.length ? { attachments } : {}),
    ...(value.maxTokens === undefined ? {} : { maxTokens: value.maxTokens }),
    ...(normalized === undefined ? {} : { effort: normalized }),
    ...(value.temperature === undefined ? {} : { temperature: value.temperature }) };
}

function normalizeGenerationImages(value) {
  const attachments = normalizeExternalTurnAttachments(value);
  if (attachments.some(item => !item.type.toLowerCase().startsWith('image/'))) invalid();
  // Retain the generation protocol's canonical default, not upload provenance.
  return attachments.map(({ content, ...item }) => ({ ...item, encoding: item.encoding || 'utf8', content }));
}

export function createModTextGenerator({ models, fetchImpl = fetch }) {
  async function generateText(input, { signal, preflight = false } = {}) {
      assertRequestBytes(input);
      const { connectionId, model, prompt, maxTokens, effort, reasoningEffort, temperature } = plain(input);
      const attachments = normalizeGenerationImages(plain(input).attachments);
      bounded(connectionId, 128); bounded(model, 256);
      if (typeof prompt !== 'string' || !prompt) invalid();
      if (effort !== undefined && reasoningEffort !== undefined && effort !== reasoningEffort) invalid();
      const tokens = positiveSafeInteger(maxTokens);
      const requestedEffortValue = reasoningEffort ?? effort;
      let requestedEffort;
      if (requestedEffortValue !== undefined) {
        if (typeof requestedEffortValue !== 'string') invalid();
        try { requestedEffort = normalizeModelReasoningEffort(requestedEffortValue); } catch { invalid(); }
      }
      const requestedTemperature = optionalTemperature(temperature);
      if (signal?.aborted) throw new Error('mod_capability_cancelled');
      const config = await resolveModelConfig({ modelConnectionId: connectionId, model, fetchImpl, modelSettings: models, abortSignal: signal,
        ...(requestedEffort === undefined ? {} : { model_reasoning_effort: requestedEffort }),
        ...(requestedTemperature === undefined ? {} : { temperature: requestedTemperature }) }, { resolveCredentials: !preflight });
      if (requestedEffort !== undefined && requestedEffort !== 'off' && Array.isArray(config.reasoningEfforts) && config.reasoningEfforts.length && !config.reasoningEfforts.includes(requestedEffort)) throw new Error('model_reasoning_effort_not_supported');
      if (requestedTemperature !== undefined && config.supportsTemperature === false) throw new Error('model_temperature_not_supported');
      if (attachments.length && config.supportsVision !== true) throw new Error('model_vision_not_supported');
      if (signal?.aborted) throw new Error('mod_capability_cancelled');
      let result;
      try {
        const messages = attachments.length ? [{ role: 'user', content: [
          { type: 'text', text: prompt },
          ...attachments.map(attachment => ({ type: 'image_url', image_url: { url: attachment.content } })),
        ] }] : undefined;
        const adapter = preflight ? admissionAdapter(config) : createModelAdapter({ config, fetchImpl });
        const request = { ...(messages ? { messages } : { prompt }), ...(tokens === undefined ? {} : { maxTokens: tokens }), tools: null };
        admitPrompt({ config, adapter, request });
        if (preflight) return;
        result = await adapter.complete({ ...request, signal });
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw new Error('mod_capability_cancelled');
        throw error;
      }
      if (signal?.aborted) throw new Error('mod_capability_cancelled');
      if (result.error || !result.choice || result.choice.toolCalls?.length) throw modelGenerationFailure(result, result.choice?.toolCalls?.length ? 'unexpected_tool_call' : 'model_generation_failed');
      const text = result.choice.text;
      if (typeof text !== 'string' || (result.choice.finishReason === 'max_tokens' && !text)) throw modelGenerationFailure(result, 'model_generation_failed');
      return { text };
  }
  generateText.preflight = input => generateText(input, { preflight: true });
  return generateText;
}
