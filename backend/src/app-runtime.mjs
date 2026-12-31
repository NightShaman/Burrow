import { createEvidenceReplay } from './retained-tool-evidence.mjs';
import { groupSessionId } from './group-session-id.mjs';
import { checkoutRoute, openTaskCheckout } from './task-checkout.mjs';
import { startPersistent } from './persistent-turn.mjs';
import { conversationRuntimeSelection } from './conversation-settings.mjs';
import { groupConversationAuthority } from './group-conversation-context.mjs';
import { restoreSubagentExecutionDestination } from './subagent-session.mjs';
import { createWorkflowFollowThroughProgress } from './workflow-follow-through-progress.mjs';
import { runCodexSessionFollowup } from './codex-session-followup.mjs';
import { classifyRuntimeOutcome } from './runtime-outcome.mjs';
import { resolveTurnMinionDepth } from './minion-depth.mjs';
import { conversationAuthority } from './conversation-authority.mjs';
import { contextSessionId, withContextHistory } from './model-context-boundary.mjs';
import { createHash } from 'node:crypto';
import { visibleUserMessage } from './runtime-turn-input.mjs';
import { performance } from 'node:perf_hooks';
import { beginSessionAdmissionSupersession, finishSessionAdmissionSupersession, serializeSessionAdmission } from './session-admission.mjs';
import { resolveChatMessageReply } from './chat-message-reply.mjs';
import { operatorTimezone } from './timezone.mjs';
import { postgresContinuity } from './postgres-continuity.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { routeRequest } from './request-router.mjs';
import { activeModAgentProvider, resolveModAgentContext, resolveSharedModContext } from './mod-agent-runtime.mjs';
import { addressedParticipantsForSharedContext, sharedContextContinuation } from './runtime-shared-participants.mjs';
import { isOperatorRuntimeTurn } from './runtime-provenance.mjs';
import { prepareContextForTurn } from './context-builder.mjs';
import { createTraceLogger } from './trace-logger.mjs';
import { requireAgentId, resolveRuntimeTracePath, resolveRuntimeStateConfig } from './config.mjs';
import { prepareRuntimeSupportContext } from './runtime-support-context.mjs';
import './workbench-workflow.mjs';
import { buildContinuationPlan, explicitContinueRequested } from './work-item-service.mjs';
import { prepareRuntimeWorkItemContext } from './runtime-work-item-context.mjs';
import { prepareRuntimeSessionContext } from './runtime-session-context.mjs';
import { createTerminalCommitter } from './runtime-terminal-commit.mjs';
import { createCompatibilityObserver } from './compatibility-observability.mjs';
import { runContinuationBranch } from './runtime-continuation-branch.mjs';
import { runRuntimeModelExecution } from './runtime-model-execution.mjs';
import { createRouteDecision, enrichTurnPlan, planTurnWithModel } from './turn-planner.mjs';
import { loadEffectiveSkillCatalog } from './skill-catalog.mjs';
import { buildRuntimeTurnEnvelope } from './runtime-turn-envelope.mjs';
import { createExecutionPolicy } from './execution-policy.mjs';
import { loadRuntimeConfig } from './runtime-config-loader.mjs';
import { finalizeBlockedRuntimeResult } from './runtime-blocked-result.mjs';
import { compactPlannerObservability, compactAskChatResult } from './runtime-result-assembly.mjs';
import { persistPlainChatResult } from './runtime-plain-chat-persistence.mjs';
import { appendRuntimeSessionTurn } from './runtime-session-writer.mjs';
import { prepareRuntimePromptContext } from './runtime-prompt-context.mjs';
import { subagentVisibilitySummary, listSubagentRecords } from './subagent-store.mjs';
import './working-context.mjs';
import { captureModContinuityTurn } from './mod-continuity.mjs';
import { appendTiddleResidueAsync } from './tiddle-continuity.mjs';
import { projectModelFailure, projectModelRecoveryMetadata } from './model-recovery-projection.mjs';
import { classifyModelFailure } from './model-failure.mjs';
import { persistChatAttachments } from './attachment-store.mjs';

import { assertPrivateGroupSession } from './group-chat-session.mjs';
import { assertTrustedGroupChannelContext, refreshGroupChannelContext } from './group-channel-a2a.mjs';
import './execution-context.mjs';
import { resolveRuntimeTurnTarget } from './runtime-turn-target.mjs';
import { runtimeHeapStage } from './runtime-heap-diagnostics.mjs';
import { sharedLinks } from './conversation-privacy.mjs';
import { loadRuntimeMcpCapabilities, createRuntimeExecutionContext } from './runtime-capability-context.mjs';


import { attachmentSummary, createFallbackRunId, extraEyesRequested, normalizeRuntimeTurnInput, promptTextAttachments, userTurnMetadata } from './runtime-turn-input.mjs';

export { loadRuntimeConfig };

// A continuity head makes stale completion safe, but it does not make two live
// turns in one process cooperative: a later claimant can still invalidate an
// earlier turn. Queue the complete runtime turn per session so operator turns
// and nested A2A replies cannot race each other. Cross-process protection
// remains the PostgreSQL continuity head and transactional ownership guard.
const sessionExecutionQueues = new Map();
function sessionExecutionKey({ rootDir, sessionId, args = {}, agentRuntime = null } = {}) {
  const sessionRoot = agentRuntime?.agentWorkspaceRoot
    || args?.agent_workspace_root || args?.agentWorkspaceRoot
    || args?.data_root || args?.dataRoot
    || rootDir;
  return `${path.resolve(String(sessionRoot))}:${String(sessionId || args?.session_id || args?.sessionId || args?.run_id || args?.runId || 'default')}`;
}
export async function serializeSessionExecution(options, operation) {
  const key = sessionExecutionKey(options);
  return serializeSessionAdmission(
    sessionExecutionQueues,
    key,
    operation,
    options.args?.abort_signal || options.args?.abortSignal,
    // Continuity retirement fences terminal commits, not every preparation or
    // command write. Retain the runtime lane until the operation actually drains.
    // Reset remains an explicit generation supersession, not a timeout shortcut.
  );
}

export function beginRuntimeSessionExecutionSupersession({ rootDir, sessionId, args = {}, agentRuntime = null, idleOnly = false } = {}) {
  return beginSessionAdmissionSupersession(sessionExecutionQueues, sessionExecutionKey({ rootDir, sessionId, args, agentRuntime }), { idleOnly });
}

export function finishRuntimeSessionExecutionSupersession(token) {
  return finishSessionAdmissionSupersession(token);
}

async function admitGroupRuntimeTurn(options) {
  if (!options.groupChannelContext) {
    if (options.stores?.conversations && options.agentRuntime?.agentId) await assertPrivateGroupSession({
      conversationStore: options.stores.conversations, agentId: options.agentRuntime.agentId,
      sessionId: options.sessionId || 'default', groupRoot: options.stores.scheduledJobs?.rootDir,
    });
    return options;
  }
  assertTrustedGroupChannelContext(options.groupChannelContext);
  const actor = options.agentRuntime?.agentId;
  const sender = options.incomingAgentMessage?.senderAgentId || options.groupChannelContext.peerMessage?.senderAgentId || actor;
  const groupChannelContext = await refreshGroupChannelContext(options.groupChannelContext, {
    conversationStore: options.stores?.conversations, sender, recipient: actor,
  });
  if (options.resolveAgentRuntime) {
    for (const id of new Set([actor, sender])) {
      const current = await options.resolveAgentRuntime(id);
      if (!current || current.agent?.enabled === false) throw new Error('group_chat_agent_unavailable');
    }
  }
  if (!options.incomingAgentMessage) {
    if (options.sessionId !== groupSessionId(groupChannelContext)) throw new Error('group_chat_session_mismatch');
    await options.stores.conversations.updateMetadata({ agentId: actor, sessionId: options.sessionId, update: metadata => {
      if (metadata.groupChannelCreatedAt && groupChannelContext.channelCreatedAt && metadata.groupChannelCreatedAt !== groupChannelContext.channelCreatedAt) throw new Error('group_chat_session_incarnation_mismatch');
      return { ...metadata, sessionKind: 'group-channel', groupChannelId: groupChannelContext.channelId,
        ...(groupChannelContext.channelCreatedAt ? { groupChannelCreatedAt: groupChannelContext.channelCreatedAt } : {}) };
    } });
    await groupChannelContext.onAdmitted?.();
  }
  return { ...options, groupChannelContext };
}

export async function runAskChat(input = {}) {
  const eras = input.stores?.memoryEras;
  const run = () => runAskChatInEra(input);
  return eras ? eras.during(input.agentRuntime?.agentId || resolveRuntimeStateConfig(input).agentId, run) : run();
}

async function runAskChatInEra(options = {}) {
  if (options.groupChannelContext) assertTrustedGroupChannelContext(options.groupChannelContext);
  if (options.agentRuntime) requireAgentId(options.agentRuntime.agentId);
  const feed = options.stores?.agentRuns;
  let startedAt;
  const completionState = {};
  const source = options.incomingAgentMessage ? 'a2a' : options.externalTurnMetadata ? 'mod/external'
    : options.completionEvent ? 'workflow-event' : options.chatInput ? 'queue_next'
      : options.runSource || options.turnSource || options.command || 'chat';
  const origin = source === 'a2a' || (source === 'group-chat' && options.groupChannelContext?.peerMessage) ? 'agent' : source === 'mod/external' ? 'mod'
    : isOperatorRuntimeTurn({ source, incomingAgentMessage: options.incomingAgentMessage, externalTurnMetadata: options.externalTurnMetadata, completionEvent: options.completionEvent, groupChannelContext: options.groupChannelContext }) ? 'operator' : 'background';
  let result, failure, admitted = false;
  try {
    // Internal regression seam: stale-commit tests exercise the cross-process
    // continuity guard directly. Production callers always serialize here.
    if (options.testHooks?.bypassSessionExecutionQueue) { admitted = true; startedAt = new Date().toISOString(); result = await runAskChatUnserialized({ ...await admitGroupRuntimeTurn(options), completionState, completionMetadata: { source, origin, startedAt } }); }
    else {
      const latencyTiming = { ...(options.latencyTiming || {}), runtimeQueuedMs: performance.now() };
      result = await serializeSessionExecution(options, async () => {
        // The destination can retire while a scheduled prompt waits behind a live turn.
        if (options.validateSessionAdmission) await options.validateSessionAdmission();
        admitted = true;
        startedAt = new Date().toISOString();
        try {
          return await runAskChatUnserialized({ ...await admitGroupRuntimeTurn(options), completionState, completionMetadata: { source, origin, startedAt }, latencyTiming: { ...latencyTiming, runtimeAdmittedMs: performance.now() } });
        } catch (error) {
          // Preserve interrupted-run evidence after execution unwinds but before a
          // successor can claim continuity. Retirement never detaches live work.
          if ((options.args?.abort_signal || options.args?.abortSignal)?.aborted) await options.onCancellationDeadline?.();
          throw error;
        }
      });
    }
    return result;
  } catch (error) {
    failure = error;
    // The physical execution has unwound. A runtime-lifetime owner lock does
    // not make its old running head live, and the fallback feed write below
    // can fail independently. Retire only this generation; never replay it or
    // disturb a successor that has already acquired the session lane.
    try { await completionState.retireFailedExecution?.(); }
    catch (retirementError) { console.warn('runtime_failed_head_retirement_failed', retirementError?.code || retirementError?.name || 'Error'); }
    throw error;
  }
  finally {
    // Only a Core-supplied store can publish; no serialized input controls
    // source/origin or peer metadata. Never include objectives or transcript.
    if (admitted && feed && options.agentRuntime?.agentId && options.runId && options.sessionId) {
      const completedAt = new Date().toISOString();
      const cancelled = Boolean((options.args?.abort_signal || options.args?.abortSignal)?.aborted);
      const outcome = failure ? cancelled ? 'cancelled' : 'failed' : classifyRuntimeOutcome(result, { cancelled }).status;
      try {
        const receipt = completionState.event
          ? { event: completionState.event, added: true }
          : await feed.record({ agentId: options.agentRuntime.agentId, sessionId: options.sessionId,
              runId: options.runId, source, origin, peerAgentId: options.incomingAgentMessage?.senderAgentId || options.groupChannelContext?.peerMessage?.senderAgentId || null,
              startedAt, completedAt, durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)), outcome }, { notify: false });
        // Notification is intentionally after the shared runtime has unwound;
        // transport and activity gates in the server additionally delay delivery.
        if (receipt?.added) feed.publish?.(receipt.event);
      } catch (error) { console.warn('agent_run_feed_persistence_failed', error); }
    }
  }
}

async function subagentDebugSnapshot({ dataRoot, legacyDataRoot = null, sessionId, compatibilityObserver = null, limit = 20 } = {}) {
  if (!dataRoot) return { snapshot: { items: [], activeCount: 0, finalCount: 0 }, records: [] };
  const records = await listSubagentRecords({ dataRoot, legacyDataRoot, compatibilityObserver, sessionId, limit });
  const summaries = records.map(subagentVisibilitySummary);
  const owned = sessionId ? summaries.filter((item) => item.owner?.sessionId === sessionId) : summaries;
  const active = owned.filter((item) => item.final !== true);
  // Completed child records remain durable for receipts, archive proof, and
  // explicit inspection. They are historical runs, not ambient context for a
  // later operator turn. Only live children belong in the current snapshot.
  return { snapshot: { items: active, activeCount: active.length, finalCount: 0 }, records };
}

async function logRuntimeHeapStage(logger, stage, objects) {
  // Bounded graph telemetry for the narrow OOM window. It records object
  // counts/sizes without serializing the inspected payloads themselves.
  await logger?.event?.('runtime-heap-stage', runtimeHeapStage(stage, objects));
}

async function runAskChatUnserialized({
  rootDir,
  command = 'chat',
  message,
  sessionId,
  runId,
  workspaceRoot = null,
  target = null,
  action = null,
  json = false,
  noCallModel = false,
  callModel = false,
  args = {},
  // Trusted server-side authority. This is intentionally separate from args:
  // transport/request fields must never be able to redefine agent roots.
  agentRuntime = null,
  resolveAgentRuntime = null,
  // Trusted internal provenance for one bounded recipient response. It is never
  // accepted from serialized request args.
  incomingAgentMessage = null,
  contextBoundary = null,
  // Internal ingress provenance; never taken from request body.
  turnSource = null,
  recoveryPolicy = null,
  // Core-attested external ingress metadata; never taken from request body.
  externalTurnMetadata = null,
  replyToEntryId = null,
  onChatReplyValidated = null,
  completionEvent = null,
  decisionTask = null,
  taskWorkflowWait = null,
  followThrough = null, // Internal return; never derived from request fields.
  workflowFollowThrough = null, // Trusted isolated continuation, never request data.
  chatInput = null,
  // Trusted server-side context for a participant in an operator group room.
  // The room transcript is prompt context, not the participant's private session.
  groupChannelContext = null,
  // Required composed PostgreSQL stores.
  stores = null,
  // Internal test seam; never supplied by the chat transport.
  testHooks = null,
  // Internal transport observer. It receives persisted trace records and is
  // intentionally not accepted through serialized request arguments.
  onTraceRecord = null,
  // Optional process-owned OTel projection; never accepted from serialized args.
  telemetry = null,
  parentTraceContext = null,
  allowOperatorLinks = true,
  runSource = null,
  latencyTiming = null,
  // Visible provider text only; never carried in serialized turn arguments.
  onModelTextDelta = null,
  // Transient provider work/reasoning stream; never persisted as a chat turn.
  onModelThoughtDelta = null,
  // Current serialized provider-request budget; transient transport observer.
  onModelContextUsage = null,
  // Signals that this run's durable steering identity exists. Active-run
  // projections must not advertise steering before this boundary completes.
  onSteeringReady = null,
  completionState = null,
  completionMetadata = null,
  // Trusted server-side lifecycle hook for nested A2A recipient runs. This lets
  // transports publish real recipient work without coupling core to a UI registry.
  registerNestedAgentRun = null,
} = {}) {
  if (!rootDir) throw new Error('rootDir is required');
  if (!stores?.metadata || !stores?.conversations) throw new Error('runtime_stores_required');

  const { normalizedArgs, attachments } = normalizeRuntimeTurnInput({ args, workspaceRoot, target, action, noCallModel, callModel, agentRuntime });
  if (!message && !attachments.length) throw new Error('message is required');
  normalizedArgs.abort_signal?.throwIfAborted();
  delete normalizedArgs.conversationPersistent;
  const agentId = requireAgentId(agentRuntime ? agentRuntime.agentId : resolveRuntimeStateConfig({ rootDir, args: normalizedArgs }).agentId);
  const { args: scopedModelArgs, agentChat } = await conversationRuntimeSelection({ stores, args: { ...normalizedArgs, agent_id: agentId }, agentId,
    sessionId: sessionId || normalizedArgs.session_id || normalizedArgs.run_id || 'default', groupChannelContext });
  const runtimeConfig = await loadRuntimeConfig({ rootDir, args: scopedModelArgs, stores, agentChat });
  const { defaults, modelConfig, executionBoundaries, runtimeState: loadedRuntimeState, skillsConfig } = runtimeConfig
  const agentContextConfig = agentRuntime?.contextConfig || agentRuntime?.agent?.contextConfig || {};
  const runtimeState = agentRuntime ? {
    ...loadedRuntimeState,
    agentId,
    agentWorkspaceRoot: path.resolve(agentRuntime.agentWorkspaceRoot),
    agentDataRoot: path.resolve(agentRuntime.agentDataRoot),
    skillsRoot: path.resolve(agentRuntime.skillsRoot),
    filesystemBoundaries: agentRuntime.filesystemBoundaries.map((item) => path.resolve(item)),
  } : loadedRuntimeState;
  normalizedArgs.abort_signal?.throwIfAborted();
  // Planner/router observability and execution must use the same agent's skill catalog.
  const scopedSkillsConfig = {
    ...skillsConfig,
    root: runtimeState.skillsRoot,
    workspaceRoot: runtimeState.workspaceRoot,
    agentId: runtimeState.agentId,
  };
  const compatibilityObserver = createCompatibilityObserver();
  const legacyDataRoot = runtimeState.agentDataRoot && runtimeState.dataRoot !== runtimeState.agentDataRoot ? runtimeState.dataRoot : null;
  const explicitLegacyRoot = normalizedArgs.data_root || null;
  const sessionRoot = normalizedArgs.agent_workspace_root || explicitLegacyRoot || runtimeState.agentWorkspaceRoot || path.join(runtimeState.workspaceRoot, runtimeState.agentId);
  const dataRoot = explicitLegacyRoot || normalizedArgs.agent_data_root || runtimeState.agentDataRoot || runtimeState.dataRoot || rootDir;
  const requestedWorkspaceRoot = workspaceRoot ?? normalizedArgs.workspace_root ?? null;
  // A trace run id identifies one turn. A fixed fallback silently merges
  // unrelated CLI/test turns into one apparent runaway trace.
  const resolvedRunId = runId || normalizedArgs.run_id || defaults.runId || createFallbackRunId();
  const historyStores = stores;
  const historySessionId = sessionId || normalizedArgs.session_id || normalizedArgs.run_id || 'default';
  const resolvedSessionId = contextBoundary
    ? contextSessionId({ agentId: runtimeState.agentId, historySessionId, key: contextBoundary.key })
    : historySessionId;
  // Providers receive the logical conversation, not an internal fresh-execution
  // session ID: scheduled/transport context selection must survive isolation.
  // Resolve owner identity once at the native-turn boundary, before any planner/model
  // request, reset or continuity claim. Missing owners never fall back to Core.
  const chatReply = replyToEntryId === null ? null : await resolveChatMessageReply({
    conversations: historyStores.conversations, agentId: runtimeState.agentId, sessionId: historySessionId,
    entryId: replyToEntryId, agentName: agentRuntime?.agent?.name, signal: normalizedArgs.abort_signal,
  });
  if (chatReply) onChatReplyValidated?.();
  const modAgent = agentRuntime?.agent?.modAgent || null;
  const ownerProvider = modAgent ? activeModAgentProvider(agentRuntime.agent) : null;
  const assertOwnerStillCurrent = () => {
    if (!ownerProvider || activeModAgentProvider(agentRuntime.agent) !== ownerProvider) {
      throw Object.assign(new Error('mod_agent_unavailable'), { code: 'mod_agent_unavailable' });
    }
  };
  const ownerContext = modAgent ? await resolveModAgentContext(agentRuntime, { sessionId: historySessionId, signal: normalizedArgs.abort_signal }) : null;
  const modAgentContext = ownerContext ? { ownerModId: modAgent.ownerModId, ...ownerContext } : null;
  if (modAgent) assertOwnerStillCurrent();
  // Only a native task run or authenticated room dispatch, never ambient checkout.
  if (groupChannelContext?.projectBinding) assertTrustedGroupChannelContext(groupChannelContext);
  const taskScope = groupChannelContext?.projectBinding ?? (decisionTask && !groupChannelContext
    ? { projectId: decisionTask.projectId, taskId: decisionTask.id } : null);
  let sharedRoute = { participants: [], includeRecipient: false };
  const sharedModContext = await resolveSharedModContext(agentRuntime || { agentId: runtimeState.agentId, agent: { id: runtimeState.agentId } }, {
    sessionId: historySessionId, signal: normalizedArgs.abort_signal,
    taskScope, resolveParticipants: async signal => {
      const route = await addressedParticipantsForSharedContext({ agentRuntime, incomingAgentMessage, groupChannelContext,
        runSource, turnSource, command, resolveAgentRuntime, signal });
      if (!signal.aborted) sharedRoute = route;
      return route;
    },
  });
  const attachmentRetention = stores.albdruck ? (await stores.albdruck.readRetention()).attachmentDays : 30;
  // The trusted room producer has persisted these bytes once. Do not mint
  // participant-specific IDs that disagree with the shared transcript.
  const uploads = groupChannelContext?.operatorUploads;
  const persistedAttachments = uploads?.length && attachments.length === uploads.length
    ? attachments.map((item, index) => ({ ...item, ...uploads[index] }))
    : await persistChatAttachments({ retentionDays: attachmentRetention, agentWorkspaceRoot: runtimeState.agentWorkspaceRoot || runtimeState.workspaceRoot, attachments });
  const turnAttachments = persistedAttachments.length ? persistedAttachments : attachments;
  const promptAttachments = promptTextAttachments(turnAttachments);
  const attachmentManifest = attachmentSummary(turnAttachments);
  if (contextBoundary) {
    stores = { ...stores, conversations: withContextHistory(stores.conversations, { agentId: runtimeState.agentId, sessionId: resolvedSessionId, historySessionId }) };
    await stores.conversations.updateMetadata({ agentId: runtimeState.agentId, sessionId: resolvedSessionId, update: metadata => ({ ...metadata, contextIsolation: { ...metadata.contextIsolation, historySessionId } }) });
    // Only the scheduler opts into visible-history rotation. Run after named
    // session admission, before continuity claim, projection, or model work.
    if (contextBoundary.resetHistory === true) {
      if (turnSource !== 'scheduled' || incomingAgentMessage) throw new Error('context_history_reset_scheduler_required');
      await historyStores.conversations.reset({ agentId: runtimeState.agentId, sessionId: historySessionId,
        freshExecutionSessionId: resolvedSessionId });
    }
    if (incomingAgentMessage?.inboundEntryId) {
      const entries = await conversationAuthority({ store: historyStores.conversations, agentId: runtimeState.agentId }).entriesAll(historySessionId);
      const inbound = entries.find(entry => entry.id === incomingAgentMessage.inboundEntryId);
      if (!inbound) throw new Error('context_boundary_inbound_missing');
      await historyStores.conversations.appendIfAbsent({ agentId: runtimeState.agentId, sessionId: resolvedSessionId, entry: { ...inbound, sessionId: resolvedSessionId }, idempotencyKey: `context-inbound:${inbound.id}` });
    }
  }
  if (!contextBoundary) {
    const isolation = (await stores.conversations.getMetadata({ agentId: runtimeState.agentId, sessionId: resolvedSessionId, signal: normalizedArgs.abort_signal }))?.contextIsolation;
    if (isolation?.historySessionId) stores = { ...stores, conversations: withContextHistory(stores.conversations, { agentId: runtimeState.agentId, sessionId: resolvedSessionId, historySessionId: isolation.historySessionId }) };
  }
  // Restore before session/path/prompt preparation and before claiming a run.
  // Missing or changed destinations never fall through to the current default.
  const childMetadata = await stores.conversations.getMetadata({ agentId: runtimeState.agentId, sessionId: resolvedSessionId, signal: normalizedArgs.abort_signal });
  if (childMetadata?.sessionKind === 'subagent' && childMetadata.harness === 'burrow') {
    try {
      agentRuntime = restoreSubagentExecutionDestination(agentRuntime, childMetadata.executionDestination);
      if (childMetadata.subagentStatus === 'running') throw new Error('burrow_session_reconciliation_required');
      workspaceRoot = childMetadata.executionDestination.target.root;
      normalizedArgs.workspace_root = workspaceRoot;
      normalizedArgs.target = childMetadata.executionDestination.target;
    } catch (error) {
      const failure = { ok: false, mode: 'ask', command, decision: 'failed', runId: resolvedRunId, sessionId: resolvedSessionId,
        answerText: `Burrow minion follow-up cannot run: ${error.message}`, blockers: [error.message] };
      return json ? failure : compactAskChatResult(failure);
    }
  }
  const steeredLinks = new Set();
  const steeringIdentity = { agentId: runtimeState.agentId, sessionId: resolvedSessionId, runId: resolvedRunId };
  if (stores.steering) {
    await stores.steering.open(steeringIdentity);
    onSteeringReady?.(steeringIdentity);
    normalizedArgs.live_steering = { boundary: async options => {
      const inputs = await stores.steering.boundary(steeringIdentity, options);
      for (const input of inputs) if (input.operatorLinks) for (const link of sharedLinks(input.message)) steeredLinks.add(link);
      return inputs;
    } };
  }
  let telemetryRun = null;
  let telemetryTerminalResult = null;
  let telemetryEnded = false;
  const rememberTelemetryTerminal = (result) => {
    // The orchestrator retains cancellation evidence on the model without
    // changing the persisted/product model_failed decision contract.
    telemetryTerminalResult ||= result?.decision === 'model_failed' && result?.model?.cancelled === true ? { ...result, cancelled: true } : result;
  };
  const endTelemetryRun = () => {
    if (!telemetryRun || telemetryEnded) return;
    telemetryEnded = true;
    try { telemetry.endRun?.(resolvedRunId, telemetryTerminalResult || { ok: false, status: 'failed' }); } catch {}
  };
  let modContinuityAuthority = null;
  let modContinuity = null;
  let committedTerminalResult = null;
  let persistentTurn;
  try {
  const groupPeerMessage = groupChannelContext?.peerMessage || null;
  const turnSourceName = incomingAgentMessage ? 'a2a' : externalTurnMetadata ? 'mod/external'
    : completionEvent ? 'workflow-event' : chatInput ? 'queue_next'
      : runSource || turnSource || command || 'chat';
  const recoveryTurn = turnSourceName === 'recovery';
  const { broadcast, ...inputMetadata } = chatInput ?? {};
  const operatorTurn = isOperatorRuntimeTurn({ source: turnSourceName, incomingAgentMessage, externalTurnMetadata, completionEvent, groupChannelContext });
  const continuityAuthority = postgresContinuity({ store: stores.conversations, agentId: runtimeState.agentId });
  const continuity = await continuityAuthority.claim({
    rootDir: sessionRoot,
    sessionId: resolvedSessionId,
    runId: resolvedRunId,
    objective: message,
    recoveryPolicy: groupChannelContext ? 'group-chat' : recoveryPolicy,
    requireRecoveryClaim: recoveryTurn,
    persistentHours: scopedModelArgs.conversationPersistent?.enabled && (operatorTurn || Boolean(groupChannelContext && !groupChannelContext.scheduledJobId)) && !noCallModel && !modAgent
      ? scopedModelArgs.conversationPersistent.hours : null,
    expectedResetGeneration: chatInput?.generation,
    expectedFollowThroughOrigin: followThrough,
    chatInputId: chatInput?.id,
    foregroundChat: !chatInput && ['operator-chat', 'mod-core-api'].includes(turnSourceName),
    signal: normalizedArgs.abort_signal,
    // An internally delivered agent message is persisted first so it enters
    // the recipient prompt. Its source run is trusted, bounded provenance—not
    // an ambiguous interrupted foreign turn.
    acceptedLatestRunIds: incomingAgentMessage?.sourceRunId ? [incomingAgentMessage.sourceRunId] : [],
  });
  if (completionState && continuity.current) completionState.retireFailedExecution = () => continuityAuthority.retire({
    sessionId: resolvedSessionId, runId: resolvedRunId, generation: continuity.generation,
    reason: normalizedArgs.abort_signal?.aborted ? 'runtime_execution_cancelled' : 'runtime_execution_failed',
    objective: message, recovery: recoveryTurn,
  });
  if (modAgent && continuity.current) { modContinuityAuthority = continuityAuthority; modContinuity = continuity; }
  if (!continuity.current) {
    const result = { ok: false, mode: 'ask', command, decision: 'continuity_uncertain', runId: resolvedRunId, sessionId: resolvedSessionId, answerText: 'I found session state that is newer than the last completed continuity head. I will not guess which history is current.', blockers: ['continuity_uncertain'], continuity };
    return json ? result : compactAskChatResult(result);
  }
  const explicitWorkspaceFiles = normalizedArgs.file ? [normalizedArgs.file] : [];
  const targetRequest = normalizedArgs.target && typeof normalizedArgs.target === 'object' ? normalizedArgs.target : null;
  let resolvedTarget = null;
  let targetResolutionError = null;
  if (targetRequest && !modAgent) {
    try {
      resolvedTarget = await resolveRuntimeTurnTarget(targetRequest, { agentRuntime, filesystemBoundaries: runtimeState.filesystemBoundaries, runId: resolvedRunId });
    } catch (error) {
      targetResolutionError = error?.message || String(error);
    }
  }
  const sessionContext = await prepareRuntimeSessionContext({
    settingsSessionId: historySessionId,
    taskProjectId: decisionTask?.projectId,
    groupChannelContext,
    sessionRoot,
    resolvedSessionId,
    runtimeState,
    normalizedArgs,
    workspaceRoot,
    resolvedTarget,
    agentRuntime,
    message,
    explicitWorkspaceFiles,
    interruptedRun: continuity.recoveryManifest || null,
    stores,
  });
  const { turnStartedAt, lastOperatorMessageAt, priorSession, sessionSnapshot, conversationId, resolvedWorkingRoot, compatibilityScope, continuityScope, generatedContinuityScope, verifiedSubjectScope, deicticFiles, workspaceFiles, initialWorkingContext, ambientWorkingContext, dreamPreload } = sessionContext;
  const effectiveAction = action ?? normalizedArgs.action ?? null;
  const turnMemoryContext = {};
  // An explicit data root owns its trace cache too. This keeps isolated callers
  // (tests, one-shot tools, and alternate runtimes) from falling back to the
  // deployed cache, while every tool on this turn still receives this logger.
  const traceRoot = resolveRuntimeTracePath({
    cacheRoot: explicitLegacyRoot ? path.join(dataRoot, 'cache') : runtimeState.cacheRoot,
    workspaceRoot: runtimeState.workspaceRoot,
    agentId: runtimeState.agentId,
    sessionId: resolvedSessionId,
  });
  // A still-owned A2A delegation belongs to its sender's generation, even if
  // settings were disabled after the sender started. Neither an arbitrary W3C
  // carrier nor serialized args may enroll an unrelated run while disabled.
  const telemetryParentRunId = incomingAgentMessage?.sourceRunId || null;
  const ownedTelemetryParent = telemetryParentRunId && telemetry?.traceContextForRun?.(telemetryParentRunId);
  telemetryRun = runtimeConfig.opentelemetry?.effective?.enabled || ownedTelemetryParent
    ? telemetry?.startRun?.({ runId: resolvedRunId, sessionId: resolvedSessionId, agentId: runtimeState.agentId, source: runSource || turnSource || command, parentRunId: telemetryParentRunId, parentTraceContext })
    : null;
  const followThroughProgress = createWorkflowFollowThroughProgress(resolvedRunId, workflowFollowThrough?.activityProgress);
  const observeTrace = (record) => {
    if (telemetryRun) telemetry.observe?.(record);
    followThroughProgress.observe(record);
    return onTraceRecord?.(record);
  };
  const logger = createTraceLogger({ rootDir: traceRoot, runId: resolvedRunId, sessionId: resolvedSessionId, conversationId, onRecord: observeTrace });
  if (latencyTiming) await logger.event('chat-admission-timing', { ...latencyTiming, clockDomain: 'server-process' });
  let messageEntryId = incomingAgentMessage?.inboundEntryId ?? null;
  if (continuity.persistent) {
    const activation = modelConfig?.providerPool ? 'member' : modelConfig?.persistentProfile?.hosted ? 'hosted' : 'client';
    persistentTurn = startPersistent(steeringIdentity, continuity.persistent, {
      signal: normalizedArgs.abort_signal ?? normalizedArgs.abortSignal,
      persist: budget => continuityAuthority.saveBudget({...steeringIdentity,generation:continuity.generation},budget),
      event: (kind,snapshot) => logger.event(kind,snapshot),
    });
    await logger.event('persistent-started',{activation,...persistentTurn.snapshot()});
  }
  const commitTerminalResult = createTerminalCommitter({ stores, agentId:runtimeState.agentId, continuityAuthority, rootDir, sessionRoot, sessionId: resolvedSessionId, runId: resolvedRunId, generation: continuity.generation, command, json, initialWorkingContext, pathContext: { workspaceRoot: resolvedWorkingRoot, remote: agentRuntime?.executionEnvironment?.kind === 'remote' }, objective: message, traceRef: logger.traceDir, logger,
    onCompletionTransaction: completionState && stores.agentRuns?.recordInTransaction && completionMetadata
      ? async (client, value, completedAt) => {
          const outcome = classifyRuntimeOutcome(value).status;
          const receipt = await stores.agentRuns.recordInTransaction(client, {
            agentId: runtimeState.agentId, sessionId: resolvedSessionId, runId: resolvedRunId,
            source: completionMetadata.source, origin: completionMetadata.origin,
            peerAgentId: incomingAgentMessage?.senderAgentId || groupPeerMessage?.senderAgentId || null,
            startedAt: completionMetadata.startedAt, completedAt,
            durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(completionMetadata.startedAt)), outcome,
          });
          return receipt.added ? receipt.event : null;
        } : null,
    onCompletionCommitted: event => { completionState.event = event; },
    onCommittedConversation: async (result) => {
      if (!result.ok || result.decision !== 'answered' || !result.assistantTurn?.id ||
          !messageEntryId || (!operatorTurn && !incomingAgentMessage)) return;
      try {
        await captureModContinuityTurn(stores, {
          agentId: runtimeState.agentId, sessionId: resolvedSessionId,
          conversationId: conversationId || resolvedSessionId, runId: resolvedRunId,
          entryId: result.assistantTurn.id, messageEntryId, source: incomingAgentMessage ? 'a2a' : 'operator',
          peerAgentId: incomingAgentMessage?.senderAgentId ?? null, message, answerText: result.answerText,
        });
      } catch {
        await logger.event('mod-continuity-capture-failed', { errorCode: 'mod_continuity_capture_failed' });
      }
    },
    onTerminal: (result) => { committedTerminalResult = result; rememberTelemetryTerminal(result); }, testHooks });
  const runAgentReply = async ({ recipientRuntime, recipientSessionId, content, citations = null, senderAgentId, sourceSessionId, sourceRunId, messageMode = 'request_reply', inboundEntryId, contextBoundary = null, parentTraceContext = null, parentSignal = null, groupChannelContext = null }) => {
    // Ingress is already durable/idempotent before this callback. Each distinct
    // exchange needs a distinct run, while replays retain the same identity.
    if (!inboundEntryId) throw new Error('agent_message_inbound_identity_required');
    const nestedRunId = `a2a-${createHash('sha256').update(JSON.stringify([
      runtimeState.agentId, resolvedRunId, recipientRuntime.agentId,
      recipientSessionId, inboundEntryId,
    ])).digest('hex')}`;
    const lifecycle = typeof registerNestedAgentRun === 'function'
      ? registerNestedAgentRun({ agentRuntime: recipientRuntime, sessionId: recipientSessionId, runId: nestedRunId, message: content, source: 'a2a', parentSignal, parentAgentId: runtimeState.agentId, parentRunId: resolvedRunId, parentSessionId: resolvedSessionId, messageMode, senderAgentId, sourceSessionId, sourceRunId, inboundEntryId })
      : null;
    try {
      const reply = await runAskChat({
        rootDir,
        command: 'agent-message-reply',
        message: content,
        sessionId: recipientSessionId,
        runId: nestedRunId,
        // No explicit target: session preparation uses the recipient's own
        // execution assignment without recording it as a workspace request.
        json: true,
        agentRuntime: recipientRuntime,
        resolveAgentRuntime,
        contextBoundary,
        incomingAgentMessage: { citations, senderAgentId, sourceSessionId, sourceRunId, messageMode, inboundEntryId },
        groupChannelContext,
        registerNestedAgentRun,
        stores: historyStores,
        onTraceRecord: lifecycle?.onTraceRecord || null,
        telemetry,
        // The sender tool, not its root run, is the immediate A2A parent.
        parentTraceContext,
        runSource: 'a2a',
        onModelTextDelta: lifecycle?.onModelTextDelta || null,
        onModelThoughtDelta: lifecycle?.onModelThoughtDelta || null,
        onModelContextUsage: lifecycle?.onModelContextUsage || null,
        onSteeringReady: lifecycle?.onSteeringReady || null,
        cancellationGraceMs: lifecycle?.cancellationGraceMs ?? null,
        onCancellationDeadline: lifecycle?.onCancellationDeadline || null,
        args: { abort_signal: lifecycle?.signal || parentSignal || normalizedArgs.abort_signal || null },
      });
      return { ok: reply.ok === true, decision: reply.decision || null, answerText: reply.answerText || null, runId: reply.runId || null, recipientReplyEntryId: reply.assistantTurn?.id || null, error: reply.error || null, ...projectModelRecoveryMetadata(reply) };
    } catch (error) {
      // Configuration can fail after nested execution has been registered but
      // before runAskChat returns. This boundary owns that exact identity.
      const modelFailure = projectModelFailure(classifyModelFailure(error, { signal: lifecycle?.signal || parentSignal }));
      return { ok: false, decision: modelFailure.origin === 'cancelled' ? 'cancelled' : 'model_failed',
        answerText: null, runId: nestedRunId, recipientReplyEntryId: null,
        error: modelFailure.message || modelFailure.code, modelFailure };
    } finally {
      lifecycle?.finish?.();
    }
  };
  const { mcpTools, mcpConnections } = await loadRuntimeMcpCapabilities({ agentId: runtimeState.agentId, stores, agentRuntime });
  const agentMessageReplyTo = incomingAgentMessage?.senderAgentId && incomingAgentMessage?.sourceSessionId
    ? { recipientAgentId: incomingAgentMessage.senderAgentId, sessionId: incomingAgentMessage.sourceSessionId }
    : null;
  const minionDepth = await resolveTurnMinionDepth({ metadata: stores?.metadata, conversations: stores?.conversations, agentId: runtimeState.agentId, sessionId: resolvedSessionId, runId: resolvedRunId });
  const minionProfiles = []; // Legacy profiles are not part of normal discovery.
  const sharedContinuation = sharedContextContinuation({
    agentRuntime: agentRuntime || { agentId: runtimeState.agentId, agent: { id: runtimeState.agentId } },
    taskScope, sessionId: historySessionId, route: sharedRoute, resolveAgentRuntime, signal: normalizedArgs.abort_signal, ownerContext,
  });
  const taskCheckout = await openTaskCheckout(stores.tasks, checkoutRoute({
    agentId: runtimeState.agentId, sessionId: resolvedSessionId, conversationId, generation: Number(priorSession.metadata?.resetGeneration || 0),
    room: groupChannelContext, operatorTurn, decisionTask, runId: resolvedRunId, message,
    modAgent, source: turnSourceName,
    excluded: minionDepth.depth !== 0 || contextBoundary || followThrough || workflowFollowThrough || recoveryTurn || externalTurnMetadata ||
      (!decisionTask && (completionEvent || turnSourceName === 'scheduled' || (incomingAgentMessage && !groupChannelContext))),
  }));
  const executionContext = createRuntimeExecutionContext({ taskCheckout, resetGeneration: Number(priorSession.metadata?.resetGeneration || 0),
    steeredLinks, operatorLinkText: allowOperatorLinks && operatorTurn && !decisionTask && !recoveryTurn && !followThrough && !workflowFollowThrough &&
      !contextBoundary && minionDepth.depth === 0 && (['chat','operator','operator-chat','group-channel'].includes(turnSourceName) || chatInput?.operatorLinks === true)
      ? message : null,
    decisionSource: !modAgent && minionDepth.depth === 0 ? {resetGeneration:Number(priorSession.metadata?.resetGeneration || 0),
      taskId:decisionTask?.id, projectId:decisionTask?.projectId ?? ambientWorkingContext?.activeProject?.id,
      projectName:decisionTask?.projectName ?? ambientWorkingContext?.activeProject?.name} : null,
    callingThreadEvidenceOrigin: groupChannelContext && !contextBoundary && !modAgent && !workflowFollowThrough && !recoveryTurn && !completionEvent
      ? { resetGeneration: Number(priorSession.metadata?.resetGeneration || 0) } : null,
    workflowFollowThrough, followThroughProgress, followThroughOrigin: !groupChannelContext && !contextBoundary && !modAgent &&
    ['operator-chat', 'chat', 'queue_next'].includes(turnSourceName) &&
    operatorTurn ?
    { resetGeneration: Number(priorSession.metadata?.resetGeneration || 0) }
    : workflowFollowThrough && workflowFollowThrough.executionSessionId === resolvedSessionId && workflowFollowThrough.executionRunId === resolvedRunId
      ? { resetGeneration: Number(priorSession.metadata?.resetGeneration || 0), waitOnly: true } : null, groupChannelContext, sharedContextContinuation: sharedContinuation, minionDepth, minionProfiles, agentMessageReplyTo, stores, runtimeState, resolvedSessionId, conversationId, continuityScope, agentRuntime, resolveAgentRuntime, runAgentReply, resolvedWorkingRoot, resolvedTarget, dataRoot, executionBoundaries, mcpTools, mcpConnections, parentRunId: resolvedRunId, traceContext: telemetryRun ? telemetry.traceContextForRun?.(resolvedRunId) : null, telemetry: telemetryRun ? telemetry : null, abortSignal: persistentTurn?.signal || normalizedArgs.abort_signal || null, skillOverrides: scopedSkillsConfig });
  // Native child sessions never fall through to Burrow planning or tools.
  const codexFollowup = await runCodexSessionFollowup({ stores, executionContext,
    agentId: runtimeState.agentId, sessionId: resolvedSessionId, runId: resolvedRunId,
    message, recoveryManifest: recoveryTurn ? continuity.recoveryManifest : null,
    dataRoot, traceDir: logger.traceDir, signal: normalizedArgs.abort_signal, onTraceRecord, attachments: turnAttachments, noCallModel: noCallModel || normalizedArgs.no_call_model });
  if (codexFollowup) return commitTerminalResult({ branch: 'codex-followup',
    finalize: async () => ({ ...codexFollowup, mode: 'ask', command,
      runId: resolvedRunId, sessionId: resolvedSessionId, traceDir: logger.traceDir }) });
  const effectiveSkillCatalog = modAgent && modAgent.capabilities?.skills !== true ? { skills: [] } : await loadEffectiveSkillCatalog({
    workspaceRoot: runtimeState.workspaceRoot,
    agentId: runtimeState.agentId,
    agentRuntime,
    overrides: scopedSkillsConfig,
    skillStore: stores?.skills || null,
  });
  const preliminaryTurnPlan = await planTurnWithModel({
    message, recoveryTurn,
    action: effectiveAction,
    explicitControls: { action: normalizedArgs.action ?? action ?? null, extraEyes: extraEyesRequested(normalizedArgs) },
    memoryContext: turnMemoryContext,
    agentRuntime,
    conversationContext: priorSession,
    workspaceContext: { workspaceRoot: resolvedWorkingRoot, files: workspaceFiles },
    skillConfig: scopedSkillsConfig,
    skillIndex: { skills: effectiveSkillCatalog.skills },
    // Keep provider metadata available for no-call control paths; model remains null when no PostgreSQL selection was made.
    modelConfig: modAgent ? null : modelConfig,
    traceLogger: logger,
  });
  const route = await routeRequest({
    rootDir,
    message,
    attachments,
    memoryContext: turnMemoryContext,
    skillConfig: scopedSkillsConfig,
    availableSkills: effectiveSkillCatalog.skills,
    workspaceContext: { workspaceRoot: resolvedWorkingRoot, files: workspaceFiles },
    turnPlan: preliminaryTurnPlan,
  });
  const turnPlan = enrichTurnPlan(preliminaryTurnPlan, {
    message,
    action: effectiveAction,
    explicitControls: { action: normalizedArgs.action ?? action ?? null, extraEyes: extraEyesRequested(normalizedArgs) },
    memoryContext: turnMemoryContext,
    agentRuntime,
    conversationContext: priorSession,
    workspaceContext: { workspaceRoot: resolvedWorkingRoot, files: workspaceFiles },
    skillConfig: scopedSkillsConfig,
    skillIndex: { skills: effectiveSkillCatalog.skills },
  });
  // Chat is one model-owned tool loop. Runtime does not classify prose into
  // inspect/mutate/stop routes; it only carries explicit transport controls and
  // structural targets to the tools the model is offered.
  const session = { kind: 'answer', reason: 'model_owned_chat', workspaceRoot: resolvedWorkingRoot, cues: { factory: [], mutation: [], plan: [], inspect: [] } };
  const routeDecision = createRouteDecision({
    session,
    turnPlan,
    route,
    explicitControls: {
      action: normalizedArgs.action ?? action ?? null,
      extraEyes: extraEyesRequested(normalizedArgs),
      continueWork: explicitContinueRequested(normalizedArgs),
    },
  });
  const plannerObservability = compactPlannerObservability(turnPlan);
  const workItemContext = modAgent
    ? { shouldAutoTrack: false, requestedItemId: null, explicitContinue: false, activeWorkItem: null, trackedWorkItem: null, trackedWorkCreated: false, trackedBackgroundWork: null, intent: { intent: 'chat', confidence: 1, reason: 'model_owned_chat' } }
    : await prepareRuntimeWorkItemContext({ dataRoot, legacyDataRoot, compatibilityObserver, resolvedSessionId, resolvedRunId, normalizedArgs: { ...normalizedArgs, message }, resolvedWorkingRoot, route, session });
  const { shouldAutoTrack, requestedItemId, explicitContinue, activeWorkItem, trackedWorkItem, trackedWorkCreated, trackedBackgroundWork, intent } = workItemContext;
  const explicitContinuityRequested = Boolean(compatibilityScope || normalizedArgs.continuity_scope || normalizedArgs.continuityScope || normalizedArgs.working_project || normalizedArgs.workingProject);
  const supportContext = await prepareRuntimeSupportContext({ stores, rootDir, sessionRoot, dataRoot, runtimeState, agentRuntime, resolvedSessionId, message, priorSession, continuityScope, explicitContinuityRequested, route, runtimeConfig, logger });
  const { sessionRecall, runEvidence, contextSupport } = supportContext;
  const albdruckRecall = null; // Saved knowledge requires an explicit agent tool call.
  const groupConversation = groupChannelContext ? groupConversationAuthority({ context: groupChannelContext, store: stores.conversations, agentId: runtimeState.agentId, sessionId: resolvedSessionId }) : null;
  // Never reclaim active or deferred work on the strength of a transport boundary.
  const evidenceReplay = groupConversation || priorSession.metadata?.forkedFrom || contextBoundary || recoveryTurn || followThrough || workflowFollowThrough || completionEvent || modAgent
    ? null : createEvidenceReplay(executionContext, { ownedSnapshot: true });
  // Finish pending orientation before the first normal model turn, even
  // for a headless runtime with no background scheduler. Inspection is read-only.
  if (!modAgent && minionDepth.depth === 0 && agentRuntime?.agentId === agentId && modelConfig?.model && !normalizedArgs.no_call_model) {
    normalizedArgs.abort_signal?.throwIfAborted();
    await stores.innerSelf?.ensure(agentId);
  }
  const preparedContext = await prepareContextForTurn({
    evidenceReplay,
    // Initial room preparation only; continuation refreshes share the cached prefix.
    workingHistoryCheckpoint: Boolean(groupConversation),
    conversation: groupConversation,
    rootDir: sessionRoot,
    dataRoot: sessionRoot,
    agentRuntime,
    sessionId: resolvedSessionId,
    contextConfig: runtimeConfig.contextConfig,
    modelConfig,
    selectedSkills: contextSupport.selectedSkills,
    logger,
    agentWorkspaceRoot: runtimeState.agentWorkspaceRoot,
    agentDataRoot: runtimeState.agentDataRoot,
    cacheRoot: runtimeState.cacheRoot,
    stores,
    agentId: runtimeState.agentId,
    transcript: groupConversation ? null : sessionSnapshot?.entries || [],
    transcriptSnapshotSupplied: !groupConversation,
    signal: normalizedArgs.abort_signal,
  });
  const { compressionResult, preCompressionInspection } = preparedContext;
  const executionPolicy = createExecutionPolicy({
    explicitControls: { action: normalizedArgs.action ?? action ?? null },
    policyBlockers: session?.blockers || [],
    policyWarnings: session?.warnings || [],
  });
  await logRuntimeHeapStage(logger, 'after-policy-envelope', { executionPolicy, turnContext: preparedContext.turnContext, conversationContext: preparedContext.conversationContext });
  // Planner support signals are observability only. They must not spawn delegated
  // workers or synthesize execution targets. Child work must come from a selected
  // runtime/tool action with explicit structural input.
  const structuredSubagents = null;
  const extraEyesReview = null;
  const subagentState = modAgent ? { snapshot: { items: [], activeCount: 0, finalCount: 0 }, records: [] } : await subagentDebugSnapshot({ dataRoot, legacyDataRoot, sessionId: resolvedSessionId, compatibilityObserver });
  // Completed child records remain available through receipts, traces, and
  // explicit inspection. They do not become ambient evidence on later turns.
  const childEvidence = [];
  const subagents = subagentState.snapshot;
  await logRuntimeHeapStage(logger, 'after-delegated-evidence-selection', { childEvidence, rawSubagentRecordCount: subagentState.records.length });
  const { canonicalTurnEnvelope, runtimeTurn } = await buildRuntimeTurnEnvelope({ logger, resolvedSessionId, conversationId, message, command, resolvedWorkingRoot, resolvedTarget, attachments: attachmentSummary(turnAttachments), session, intent, routeDecision, turnPlan, turnContext: preparedContext.turnContext, ambientWorkingContext, agentContextConfig, route, executionPolicy, subagents, structuredSubagents, extraEyesReview, resolvedRunId, childEvidence, plannerObservability, priorSession, deicticFiles, trackedBackgroundWork, runtimeHeapStage: logRuntimeHeapStage });

  // The originating user message is canonical evidence, not terminal output.
  // Persist it before any continuation/workbench/model path can act, so an
  // in-process restart or crash leaves Archive with the instruction that led
  // to the recorded activity. Agent-delivery ingress already persisted its
  // attributed source message before invoking this recipient run.
  // Startup recovery has a durable manifest, not a new operator turn.
  if (!incomingAgentMessage && !recoveryTurn && !followThrough && !workflowFollowThrough) {
    const earlyContinuationPlan = explicitContinue
      ? buildContinuationPlan({ item: activeWorkItem, requestedItemId, sessionId: resolvedSessionId, args: normalizedArgs, workspaceFiles })
      : null;
    const userTurn = await appendRuntimeSessionTurn({
      sessionRoot, stores, agentId: runtimeState.agentId,
      sessionId: resolvedSessionId,
      role: groupPeerMessage ? 'agent' : 'user',
      content: visibleUserMessage(message, externalTurnMetadata),
      runId: resolvedRunId,
      traceDir: logger.traceDir,
      metadata: {
        ...userTurnMetadata({ command, session, intent, attachments: turnAttachments, turnPlan, subjectScope: verifiedSubjectScope }),
        ...(groupPeerMessage ? { fromAgentId: groupPeerMessage.senderAgentId,
          fromAgentName: groupPeerMessage.senderAgentName, kind: 'group-chat' } : {}),
        ...(groupChannelContext ? { groupChannelId: groupChannelContext.channelId, groupEntryId: groupChannelContext.triggerEntryId } : {}),
        ...(chatReply ? { replyTo: chatReply.reference } : {}),
        providerSpeaker: groupPeerMessage || incomingAgentMessage ? 'peer' : turnSourceName === 'scheduled' ? 'scheduler' : decisionTask ? 'runtime' : operatorTurn ? 'operator' : 'runtime',
        ...(turnSource ? { source: turnSource } : {}),
        ...(completionEvent ? { completionEvent } : {}),
        ...(taskWorkflowWait ? { taskWorkflowWait } : {}),
        ...(chatInput ? { chatInput: inputMetadata } : {}),
        ...(operatorTurn && broadcast ? { broadcast } : {}),
        ...(externalTurnMetadata ? { externalTurn: { ownerModId: externalTurnMetadata.ownerModId, externalTurnId: externalTurnMetadata.externalTurnId } } : {}),
        ...(earlyContinuationPlan ? { continuationPlan: earlyContinuationPlan } : {}),
      },
    });
    messageEntryId = userTurn?.id ?? null;
    await testHooks?.afterUserTurnPersisted?.({ sessionId: resolvedSessionId, runId: resolvedRunId });
  }

  const continuationResult = modAgent ? null : await runContinuationBranch({ rootDir, stores, agentId: runtimeState.agentId, sessionRoot, dataRoot, logger, command, message, sessionId: resolvedSessionId, conversationId, priorSession, route, selectedSkills: route.skills.selected.map((skill) => skill.id), intent, session, activeWorkItem, requestedItemId, explicitContinue, normalizedArgs, workspaceFiles, resolvedWorkingRoot, turnPlan, plannerObservability, routeDecision, canonicalTurnEnvelope, runtimeTurn, executionContext, subagents, verifiedSubjectScope, commitTerminalResult, compatibilityObserver, runWorkbenchStepOverride: testHooks?.runWorkbenchStep });
  if (continuationResult) return continuationResult;

  const shouldCallModel = normalizedArgs.call_model || !normalizedArgs.no_call_model;
  const modelTask = message;
  let promptContext;
  try {
    promptContext = await prepareRuntimePromptContext({ evidenceReplay, shouldCallModel, externalOwner: externalTurnMetadata?.ownerModId, rootDir, sessionRoot, resolvedSessionId, preparedContext, runtimeState, runtimeConfig, agentRuntime, stores, route, ambientWorkingContext, structuredSubagents, extraEyesReview, dreamPreload, childEvidence, sessionRecall, runEvidence, albdruckRecall, groupChannelContext, groupConversation, promptAttachments, attachmentManifest, modelTask, logger, modelConfig, executionContext, modAgentContext, sharedModContext: await sharedContinuation.admit(sharedModContext), incomingAgentMessage, operatorTurn: operatorTurn && !decisionTask, broadcast, currentSpeaker: turnSourceName === 'scheduled' ? 'scheduler' : null, chatReply, recoveryManifest: recoveryTurn ? continuity.recoveryManifest : null, signal: normalizedArgs.abort_signal, temporalContext: { turnStartedAt, lastOperatorMessageAt, timezone: await operatorTimezone(stores.metadata) } });
  } catch (error) {
    // Context preparation can reject before returning its final inspection.
    // Route that exact budget failure through the same durable blocked owner,
    // rather than bypassing terminal assembly with an uncaught exception.
    if (error?.message !== 'context_preparation_prompt_over_budget') throw error;
    promptContext = {
      finalPromptInspection: { ...error.details, pressure: 'blocked' },
      contextCompression: { blocked: true, ...error.details },
    };
  }
  const { turnContext, conversationContext, prompt, finalPromptInspection, contextCompression } = promptContext;
  if (finalPromptInspection.pressure === 'blocked') {
    return await commitTerminalResult({
      branch: 'prompt_context_over_budget',
      finalize: () => finalizeBlockedRuntimeResult({
        sessionRoot, stores, agentId: runtimeState.agentId,
        dataRoot,
        logger,
        command,
        sessionId: resolvedSessionId,
        priorSession,
        route,
        selectedSkills: route.skills.selected.map((skill) => skill.id),
        intent,
        session,
        workbenchStatus: null,
        debug: { contextCompression, turnPlan, plannerObservability, routeDecision, canonicalTurnEnvelope, runtimeTurn, executionPolicy, subagents, structuredSubagents, extraEyesReview, compatibilityReads: compatibilityObserver.reads },
        backgroundWork: trackedBackgroundWork,
        blockedReason: 'prompt_context_over_budget',
        blockers: ['prompt_context_over_budget'],
        promptBudget: finalPromptInspection,
        content: '',
        userTurn: null,
        assistantTurn: { role: 'assistant', content: '', metadata: { decision: 'blocked', blockedReason: 'prompt_context_over_budget', contextCompression } },
        subjectScope: verifiedSubjectScope,
      }),
    });
  }

  if (modAgent) assertOwnerStillCurrent();
  // Only runtime-owned continuation records can link effort across turns.
  const reasoningParentRunId = workflowFollowThrough?.source?.executionRunId ?? workflowFollowThrough?.source?.runId
    ?? taskWorkflowWait?.source?.runId ?? followThrough?.originRunId ?? (recoveryTurn ? continuity.recoveryManifest?.runId : null);
  const modelExecution = await runRuntimeModelExecution({ reasoningParentRunId, continuityAuthority, runtimeTurn, prompt, message, shouldCallModel, modelConfig, persistentTurn, logger, resolvedWorkingRoot, rootDir, dataRoot, resolvedSessionId, conversationId, runtimeConfig, executionPolicy, executionContext, normalizedArgs, attachments: turnAttachments, sessionRoot, resolvedRunId, continuity, initialWorkingContext, onTextDelta: onModelTextDelta, onThoughtDelta: onModelThoughtDelta, onContextUsage: onModelContextUsage, command, json, beforeProviderAttempt: modAgent ? assertOwnerStillCurrent : null });
  if (persistentTurn) {
    persistentTurn.close();
    await logger.event('persistent-finished',{...persistentTurn.snapshot(),reason:modelExecution.superseded?'superseded':modelExecution.modelTurn?.budgetExhausted?'time_budget_exhausted':persistentTurn.signal.aborted?'cancelled':modelExecution.modelTurn?.model?.ok?'completed':'failed'});
  }
  if (modelExecution.superseded) {
    rememberTelemetryTerminal(modelExecution.result);
    await continuityAuthority.interrupt({
      rootDir: sessionRoot, sessionId: resolvedSessionId, runId: resolvedRunId, generation: continuity.generation,
      reason: 'superseded_by_newer_session_run', objective: message, traceRef: logger.traceDir,
      lastCompletedStep: 'Model execution completed after session ownership changed; terminal result was not persisted.',
      pendingVerification: ['Reconcile durable workspace and tool state before continuing.'], workingContext: initialWorkingContext,
    });
    await logger.terminal();
    return modelExecution.result;
  }
  if (modAgent) assertOwnerStillCurrent();
  const { modelTurn, finalWorkingContext } = modelExecution;
  const result = await persistPlainChatResult({
    stores, agentId: runtimeState.agentId, sessionRoot, dataRoot, logger, command, message, sessionId: resolvedSessionId, priorSession, route, selectedSkills: route.skills.selected.map((skill) => skill.id), prompt, contextEngine: turnContext, contextCompression, intent, session, workspaceRoot: resolvedWorkingRoot, artifactWorkspaceRoot: runtimeState.agentWorkspaceRoot, subjectScope: verifiedSubjectScope, backgroundWork: trackedBackgroundWork, modelTurn, turnPlan, plannerObservability, routeDecision, canonicalTurnEnvelope, runtimeTurn, subagents, structuredSubagents, extraEyesReview, fileDeicticResolution: deicticFiles, finalWorkingContext, commitTerminalResult,
    afterCommitBeforeTraceTerminal: async (committedResult) => {
      if (modAgent || recoveryTurn || workflowFollowThrough || !committedResult?.ok || committedResult.decision !== 'answered' || !committedResult.answerText) return;
      // Tiddle residue is advisory and must never turn a completed chat response
      // into a failure. Record it before terminal.json so the marker remains the
      // final trace write and completed traces stay retention-eligible.
      try {
        const residue = await appendTiddleResidueAsync({ metadataStore: stores.metadata, agentId: runtimeState.agentId, scope: continuityScope, sessionId: resolvedSessionId, conversationId: conversationId || resolvedSessionId, runId: logger.runId, message, answerText: committedResult.answerText, toolResults: committedResult?.proposalExecution?.tools || [] });
        await logger.event('tiddle-residue-recorded', { rollingContinuity: true, residue: residue ? { ref: residue.ref, scope: residue.scope } : null });
      } catch (error) {
        await logger.event('tiddle-residue-recorded', { rollingContinuity: true, error: String(error?.message || error) });
      }
    },
  });
  return result;
  } catch (error) {
    // If the owning host vanishes after admission, fence this generation and
    // require an explicit retry; do not strand a live continuity head or infer
    // that already completed owner-tool mutations should be replayed.
    if (error?.code === 'mod_agent_unavailable' && modContinuityAuthority && modContinuity) {
      try { await modContinuityAuthority.retire({ sessionId: resolvedSessionId, runId: resolvedRunId, generation: modContinuity.generation, reason: 'mod_agent_unavailable', objective: message }); } catch { /* preserve the original provider error */ }
    }
    rememberTelemetryTerminal({ ok: false, status: normalizedArgs.abort_signal?.aborted || error?.name === 'AbortError' ? 'cancelled' : 'failed' });
    throw error;
  } finally {
    persistentTurn?.close();
    try {
      if (stores.steering) await stores.steering.boundary(steeringIdentity, { finish: true });
    } catch (error) {
      // A steering cleanup failure cannot turn a durable terminal answer into
      // a failed transport or trigger a queue retry of completed work.
      if (!committedTerminalResult) throw error;
      try { console.warn('postcommit steering cleanup failed', error); } catch {}
    } finally {
      // Finish only after the terminal owner (including its trace writes) has
      // settled. Exceptions and supersession cannot strand a started OTel run.
      endTelemetryRun();
    }
  }
}

export async function readTextFileIfExists(filePath) {
  try { return await fs.readFile(filePath, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}
