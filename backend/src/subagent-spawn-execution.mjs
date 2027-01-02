import { MINION_HARNESSES, NATIVE_HARNESSES } from './minion-harnesses.mjs';
import { uncertainLaunch } from './subagent-contracts.mjs';
import { traceDatabase } from './postgres-trace-store.mjs';
import { subagentDatabase, childTraceKey } from './postgres-subagent-store.mjs';
import { antigravityApi, ANTIGRAVITY_RUNNER_ONLY } from './antigravity-api.mjs';
import { minionOmissions } from './minion-omissions.mjs';
import { selectOperationExecutionContext } from './operation-execution-context.mjs';
import { isAbsoluteRemotePath } from './remote-execution-path.mjs';
import { resolveModelConfig } from './config.mjs';
import { CLAUDE_SELECTION_ACTIONS, validateClaudeModelSelection } from './claude-model-selection.mjs';
import { compactSubagentEvidence, evidenceDeliveryCounts } from './subagent-evidence.mjs';
import { CODEX_SELECTION_ACTIONS, validateCodexModelSelection } from './codex-model-selection.mjs';
import { ANTIGRAVITY_SELECTION_ACTIONS, validateAntigravityModelSelection } from './antigravity-model-selection.mjs';
import { GEMINI_SELECTION_ACTIONS, validateGeminiModelSelection } from './gemini-model-selection.mjs';
import { projectModelRecoveryMetadata } from './model-recovery-projection.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { canSpawnMinion, nextMinionDepth, resolveTurnMinionDepth, readMinionSettings } from './minion-depth.mjs';
import { withTraceGuard } from './trace-guard.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createSubagentRecord, findSubagentBySpawnRequestKey, updateSubagentStatus, subagentVisibilitySummary } from './subagent-store.mjs';
import { finishSubagentChildSession, startSubagentChildSession, subagentChildSessionId, subagentExecutionDestination, restoreSubagentExecutionDestination } from './subagent-session.mjs';
import { resolveExecutionTarget } from './execution-context.mjs';
import { executionPolicyAllowsCommit, executionPolicyAllowsMutation, normalizeExecutionPolicyInput } from './execution-policy.mjs';
import { runSubagentProcess } from './subagent-process-runner.mjs';
import { createNativeFilesystemExecutionRouter, resolveNativeFilesystemExecutionTarget } from './native-filesystem-execution-router.mjs';
import { statPathEnvelope } from './harness/developer-tools.mjs';
import { listMinionProfiles, minionProfileAction, minionProfileSnapshot, resolveMinionProfileExecutionTarget, selectMinionProfile, validateBurrowProfileModel } from './minion-profiles.mjs';

function compactString(value) {
  return String(value || '').trim();
}

function compactText(value, maxChars) {
  const text = String(value || '');
  return text.length > maxChars ? `${text.slice(0, maxChars)}
[${text.length - maxChars} chars omitted]` : text;
}

const NATIVE_SELECTION_ACTIONS = Object.freeze({ ...CODEX_SELECTION_ACTIONS, ...CLAUDE_SELECTION_ACTIONS, ...GEMINI_SELECTION_ACTIONS, ...ANTIGRAVITY_SELECTION_ACTIONS });

const SALVAGED_EVIDENCE_BUDGET = 36_000;
const SALVAGED_EVIDENCE_SINGLE_TEXT = 4_000;

function compactSalvagedEvidence(result = {}) {
  return { ...compactSubagentEvidence(result, { textLimit: SALVAGED_EVIDENCE_SINGLE_TEXT, listLimit: 120, findLimit: 160 }), salvagedFromTrace: true };
}

async function salvageEvidenceFromTrace(traceDir,db,id) {
  if (!traceDir) return [];
  const artifactsDir = path.join(traceDir, 'artifacts');
  let entries;
  if (db) entries = (await db.results(id)).map(name=>({name,isFile:()=>true}));
  else try { entries = await fs.readdir(artifactsDir, { withFileTypes: true }); } catch { return []; }
  const evidence = [];
  let used = 0;
  let originalCount = 0;
  let omittedCount = 0;
  let firstOmitted = null;
  for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith('-result.json')).sort((a, b) => a.name.localeCompare(b.name))) {
    let parsed;
    const traceArtifact = path.join(artifactsDir, entry.name);
    if (db) parsed = await db.get(id,`artifact:${entry.name}`);
    else try { parsed = JSON.parse(await fs.readFile(traceArtifact, 'utf8')); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || !parsed.tool) continue;
    originalCount++;
    // Continue counting after the budget is exhausted, without retaining more
    // raw outputs. The trace remains the recoverable source of omitted items.
    if (firstOmitted) { omittedCount++; continue; }
    const compact = compactSalvagedEvidence({ ...parsed, traceArtifact });
    const chars = JSON.stringify(compact).length;
    if (used + chars > SALVAGED_EVIDENCE_BUDGET) {
      firstOmitted = { tool: parsed.tool, ok: Boolean(parsed.ok), salvagedFromTrace: true, omitted: true,
        traceArtifact, reason: 'subagent_timeout_salvage_budget' };
      omittedCount++;
      continue;
    }
    evidence.push(compact);
    used += chars;
  }
  if (firstOmitted) evidence.push({ ...firstOmitted, omittedCount });
  evidence.evidenceDelivery = evidenceDeliveryCounts(evidence, originalCount);
  return evidence;
}

function safeId(value) {
  return compactString(value).replace(/[^a-zA-Z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
}

function normalizeTaskForSpawnRequest(value) {
  return compactString(value).replace(/\s+/g, ' ');
}

function spawnRequestIdentity({ parentSessionId, parentConversationId, parentRunId, targetRoot, capability, model, resolvedModel, resolvedConnectionId, modelProfile, harness = 'burrow', minionProfileId = null, executionHostId = null, executionHost = null, task } = {}) {
  // Transparent deterministic identity from explicit request fields. This is
  // deliberately mechanical: it must not infer semantic task equivalence.
  return JSON.stringify({
    parentSessionId: compactString(parentSessionId) || 'default',
    parentConversationId: compactString(parentConversationId) || null,
    parentRunId: compactString(parentRunId) || null,
    targetRoot: targetRoot || null,
    harness,
    capability: compactString(capability) || 'spawn_subagent',
    model: compactString(model) || null,
    resolvedModel: compactString(resolvedModel) || null,
    resolvedConnectionId: compactString(resolvedConnectionId) || null,
    modelProfile: compactString(modelProfile) || null,
    // Preserve legacy identities; new explicit selections also bind the physical host.
    ...(compactString(minionProfileId) ? { minionProfileId: compactString(minionProfileId) } : {}),
    ...(compactString(executionHostId) ? { executionHostId: compactString(executionHostId) } : {}),
    ...(executionHost ? { executionHost } : {}),
    task: normalizeTaskForSpawnRequest(task),
  });
}

function reusedSubagentResult({ record, task, target, request } = {}) {
  const result = record?.result || {};
  const child = result.child || {};
  return {
    tool: 'spawn_subagent',
    harness: record.harness || 'burrow',
    ok: Boolean(result.ok),
    spawned: false,
    ...uncertainLaunch(result),
    reused: true,
    id: record.id,
    task,
    label: record.label || null,
    requestedModelProfile: record.model?.requestedProfile || null,
    resolvedModelProfile: record.model?.resolvedProfile || null,
    resolvedModel: record.model?.resolvedModel || null,
    target,
    status: record.status,
    parentSessionId: record.owner?.sessionId || null,
    parentConversationId: record.owner?.conversationId || null,
    parentRunId: record.owner?.parentRunId || record.owner?.turnId || null,
    childSessionId: record.trace?.childSessionId || child.childSessionId || null,
    transcriptRef: child.transcriptRef || null,
    receiptRefs: child.receiptRefs || [],
    retention: child.retention || null,
    evidence: result.evidence || [],
    evidenceTraceDir: result.evidenceTraceDir || record.trace?.traceDir || null,
    evidenceDelivery: result.evidenceDelivery || null,
    ...minionOmissions(result),
    omittedToolResults: result.omittedToolResults ?? null,
    ...(result.verification ? { verification: result.verification } : {}),
    verificationTarget: result.verificationTarget || target.root,
    blockers: result.blockers || [],
    warnings: [...(result.warnings || []), 'subagent_exact_request_reused', ...(record.status === 'running' ? ['subagent_running_dispatch_state_uncertain'] : [])],
    summary: result.summary || (record.status === 'running' ? 'Existing minion run may be active or interrupted; reconcile its exact child receipt before retrying work.' : 'Reused existing minion receipt.'),
    spawnRequestKey: request.key,
    record: subagentVisibilitySummary(record),
    queued: null,
    running: null,
    childRun: null,
  };
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function refineRepositoryTarget(target) {
  if (target?.kind !== 'filesystem' || !target.root) return { target, warnings: [] };
  const nestedRepo = path.join(target.root, 'repo');
  const parentHasRepoSignals = await pathExists(path.join(target.root, '.git')) || await pathExists(path.join(target.root, 'package.json'));
  const nestedHasRepoSignals = await pathExists(path.join(nestedRepo, '.git')) || await pathExists(path.join(nestedRepo, 'package.json'));
  if (!parentHasRepoSignals && nestedHasRepoSignals) {
    return { target: Object.freeze({ ...target, root: nestedRepo }), warnings: [`subagent_target_refined_to_nested_repo:${nestedRepo}`] };
  }
  return { target, warnings: [] };
}

function childFrom({ parentSessionId, parentConversationId, parentRunId, childSessionId, receiptRefs = [], dataRoot } = {}) {
  return {
    parentSessionId,
    parentConversationId,
    parentRunId,
    childSessionId,
    transcriptRef: { dataRoot, sessionId: childSessionId },
    receiptRefs,
    retention: { policy: 'runtime-retention', dataRoot },
  };
}

export async function resolveRemoteTarget(targetRequest, executionContext, runId, abortSignal) {
  if (!targetRequest || typeof targetRequest !== 'object') throw new Error('target_required');
  if (targetRequest.kind !== 'filesystem') throw new Error(`unsupported_target_kind:${targetRequest.kind || 'missing'}`);
  const root = typeof targetRequest.root === 'string' ? targetRequest.root : '';
  const workspaceRoot = (executionContext?.processExecutionTarget || executionContext?.executionEnvironment)?.workspaceRoot;
  if (!isAbsoluteRemotePath(root, workspaceRoot)) throw new Error('target_root_must_be_absolute');
  const route = createNativeFilesystemExecutionRouter({
    localExecute: async ({ arguments: args }) => statPathEnvelope(args),
    remoteController: executionContext?.processExecutionController || null,
  });
  const result = await route({ target: resolveNativeFilesystemExecutionTarget(executionContext || {}), operation: { tool: 'files_inspect', arguments: { path: root, workspaceRoot } } }, {
    parentRunId: executionContext?.parentRunId || runId || 'subagent-target-validation',
    toolCallId: `spawn-target-${Date.now()}`,
    abortSignal,
    telemetry: executionContext?.telemetry || null,
    traceContext: executionContext?.traceContext || null,
  });
  if (!result?.ok || result.type !== 'directory') throw new Error(result?.error || 'target_root_not_found');
  const resolvedRoot = result.path || root;
  if (!isAbsoluteRemotePath(resolvedRoot, workspaceRoot)) throw new Error('target_root_must_be_absolute');
  return Object.freeze({ kind: 'filesystem', root: resolvedRoot, boundaries: [] });
}

export async function executeSpawnSubagentTool({
  arguments: args = {},
  executionContext = null,
  rootDir = null,
  dataRoot = null,
  sessionId = null,
  conversationId = null,
  runId = null,
  traceLogger = null,
  modelConfig = null,
  executionPolicy: executionPolicyInput = null,
  childRunner = null,
  abortSignal = executionContext?.abortSignal || null,
} = {}) {
  const activityId = compactString(args.activityId) || null;
  // An abort during toolStart must close the reviewed action without throwing
  // caller-controlled AbortSignal.reason into the proposal's failure trace.
  const cancelledBeforeLaunch = async harness => {
    const result = { tool: 'spawn_subagent', ok: false, spawned: false, status: 'cancelled',
      blockers: [`${harness}_cancelled`], warnings: [], evidence: [], record: null,
      summary: `${harness} Minion cancelled before launch.` };
    await (traceLogger?.toolEnd || traceLogger?.tool)?.({ ...result, ...(activityId ? { activityId } : {}) });
    return result;
  };
  if (abortSignal?.aborted && (!args.harness || NATIVE_HARNESSES.includes(args.harness))) {
    const selected = args.executionTarget || executionContext?.selectedExecutionTargetId || executionContext?.defaultExecutionTargetId;
    const target = executionContext?.executionTargets?.find(row => row.id === selected);
    if (args.harness === 'antigravity' || (target || executionContext?.processExecutionTarget)?.kind === 'remote') {
      return cancelledBeforeLaunch(NATIVE_HARNESSES.includes(args.harness) ? args.harness : 'subagent');
    }
  }
  abortSignal?.throwIfAborted();
  const parentDepth = executionContext?.minionDepth || await resolveTurnMinionDepth({
    metadata: executionContext?.stores?.metadata,
    conversations: executionContext?.conversationStore || executionContext?.stores?.conversations,
    agentId: executionContext?.agentId,
    sessionId: sessionId || executionContext?.sessionId || 'default',
    runId,
  });
  if (!canSpawnMinion(parentDepth)) {
    const result = { tool: 'spawn_subagent', ok: false, spawned: false, status: 'failed',
      blockers: ['minion_depth_limit_reached'], warnings: [], evidence: [], record: null,
      summary: 'Minion depth limit reached.', depth: parentDepth.depth, maxDepth: parentDepth.maxDepth };
    await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'spawn_subagent', ...(activityId ? { activityId } : {}), ok: false, status: result.status, blockers: result.blockers });
    return result;
  }
  const task = compactString(args.task || args.purpose || args.reason);
  const blockers = [];
  // Compatibility profiles are read only for an explicit legacy request.
  const profileSet = args.minionProfileId
    ? await listMinionProfiles(executionContext?.stores?.metadata, executionContext?.agentId)
    : { profiles: [] };
  const settings = await readMinionSettings(executionContext?.stores?.metadata, executionContext?.agentId);
  // Only an explicit legacy profile request selects a profile. Stored profile
  // defaults must not override the simple effective settings.
  const selection = selectMinionProfile({
    profiles: profileSet.profiles,
    settings: {},
    requestedProfileId: args.minionProfileId,
    requestedHarness: args.harness,
  });
  const profile = selection.profile;
  blockers.push(...selection.blockers);
  const harness = profile?.harness ?? args.harness ?? settings.defaultHarness;
  if (NATIVE_HARNESSES.includes(harness) && !settings[`${harness}Enabled`]) blockers.push(`${harness}_minions_disabled`);
  const defaultModel = settings[`${harness}Model`];
  const modelLocked = settings[`${harness}ModelLocked`] === true;
  const configuredModel = modelLocked ? defaultModel : profile?.model ?? defaultModel;
  if (!MINION_HARNESSES.includes(harness)) blockers.push('subagent_harness_invalid');
  if (!task) blockers.push('subagent_task_required');
  if (!dataRoot) blockers.push('subagent_data_root_required');
  if (!NATIVE_HARNESSES.includes(harness) && !modelConfig && !configuredModel) blockers.push('subagent_model_config_required');

  // Explicit operation selection wins over a compatibility profile host.
  let hostExecutionContext = executionContext;
  let hostResolution = { blockers: [] };
  try {
    hostExecutionContext = selectOperationExecutionContext(executionContext, args.executionTarget);
    if (hostExecutionContext?.selectedExecutionTargetId === undefined) {
      hostResolution = await resolveMinionProfileExecutionTarget({ executionContext: hostExecutionContext, profile });
      if (hostResolution.context) hostExecutionContext = hostResolution.context;
    }
  } catch (error) {
    hostResolution = { blockers: [error.message] };
  }
  blockers.push(...hostResolution.blockers);
  const antigravityTransportUnavailable = !hostResolution.blockers.length && harness === 'antigravity'
    && resolveNativeFilesystemExecutionTarget(hostExecutionContext || {}).kind === 'remote'
    && typeof hostExecutionContext?.processExecutionController?.codexRpc !== 'function';
  if (antigravityTransportUnavailable) blockers.push('antigravity_remote_transport_unavailable');

  const requestedModel = compactString(args.model || args.modelId || args.model_id) || null;
  const native = NATIVE_HARNESSES.includes(harness);
  let childModelConfig = native ? null : modelConfig;
  if (!selection.blockers.length && (harness !== 'antigravity' || settings.antigravityEnabled) && (native || harness === 'burrow')) {
    if (modelLocked && ((requestedModel && requestedModel !== configuredModel.model)
      || (profile?.model && (profile.model.model !== configuredModel.model || profile.model.connectionId !== configuredModel.connectionId)))) {
      childModelConfig = null;
      blockers.push(`${harness}_model_locked`);
    } else if (profile?.model && requestedModel && requestedModel !== profile.model.model) {
      childModelConfig = null;
      blockers.push(`${harness}_model_override_unsupported`);
    } else if (native || configuredModel) {
      // Per-spawn model IDs select within the configured connection. Never
      // silently switch accounts or fall back after an ineligible request.
      const pair = configuredModel && requestedModel ? { ...configuredModel, model: requestedModel } : configuredModel;
      // Effort is a default for this Burrow model, not an override for another model.
      if (harness === 'burrow' && pair?.model !== configuredModel?.model) delete pair.reasoningEffort;
      try {
        if (native) {
          const validate = harness === 'antigravity' ? validateAntigravityModelSelection
            : harness === 'claude' ? validateClaudeModelSelection : harness === 'gemini' ? validateGeminiModelSelection : validateCodexModelSelection;
          childModelConfig = await validate(executionContext?.stores?.models, pair);
        } else {
          await validateBurrowProfileModel(executionContext?.stores?.models, pair);
          childModelConfig = await resolveModelConfig({ stores: executionContext?.stores,
            modelConnectionId: pair.connectionId, model: pair.model, model_reasoning_effort: pair.reasoningEffort, abortSignal });
        }
      } catch (error) {
        childModelConfig = null;
        blockers.push(native ? (error?.statusCode === 400 ? error.message : `${harness}_model_selection_unavailable`)
          : error?.message || 'burrow_model_selection_unavailable');
      }
    } else if (antigravityApi(modelConfig || {})) {
      // The parent is an ACP chat, not an inheritable direct API connection.
      childModelConfig = null;
      blockers.push(ANTIGRAVITY_RUNNER_ONLY);
    } else if (requestedModel) {
      try {
        if (!modelConfig?.resolveChildModel) throw new Error('child_model_resolver_unavailable');
        childModelConfig = await modelConfig.resolveChildModel(requestedModel);
      } catch {
        childModelConfig = null;
        blockers.push(`subagent_model_unavailable:${requestedModel}`);
      }
    }
  }
  const requestedModelProfile = compactString(args.modelProfile || args.model_profile || args.profile) || null;
  const modelSelection = {
    requestedModel,
    requestedProfile: requestedModelProfile,
    resolvedProfile: requestedModelProfile,
    resolvedModel: childModelConfig?.model || null,
    resolvedConnectionId: childModelConfig?.connectionId || null,
  };

  let target = null;
  let targetWarnings = [];
  if (hostResolution.blockers.length || antigravityTransportUnavailable) {
    // Host selection or transport failed. Do not probe a workspace for a
    // native child that cannot dispatch there.
  } else if (!args.target || typeof args.target !== 'object') {
    blockers.push('invalid_target:target_required');
  } else {
    try {
      const remote = resolveNativeFilesystemExecutionTarget(hostExecutionContext || {}).kind === 'remote';
      target = remote
        ? await resolveRemoteTarget(args.target, hostExecutionContext, runId, abortSignal)
        : await resolveExecutionTarget(args.target, { filesystemBoundaries: executionContext?.filesystemBoundaries || [] });
      if (!remote) {
        const refined = await refineRepositoryTarget(target);
        target = refined.target;
        targetWarnings = refined.warnings;
      }
    } catch (error) {
      blockers.push(`invalid_target:${error?.message || String(error)}`);
    }
  }

  if (abortSignal?.aborted && native && (harness === 'antigravity'
    || resolveNativeFilesystemExecutionTarget(hostExecutionContext || {}).kind === 'remote')) return cancelledBeforeLaunch(harness);
  if (blockers.length) {
    const failed = {
      tool: 'spawn_subagent',
      ok: false,
      spawned: false,
      status: 'failed',
      task: task || null,
      target: target || null,
      requestedModel,
      requestedModelProfile: modelSelection.requestedProfile,
      availableModels: Array.isArray(modelConfig?.availableModels) ? modelConfig.availableModels.map((item) => item.id) : [],
      resolvedModelProfile: modelSelection.resolvedProfile,
      resolvedModel: modelSelection.resolvedModel,
      ...(() => {
        const actions = blockers.map(code => code === `${harness}_model_locked`
          ? `The ${harness === 'burrow' ? 'Burrow' : harness === 'codex' ? 'Codex' : harness === 'claude' ? 'Claude' : harness === 'antigravity' ? 'Antigravity' : 'Gemini'} model is locked to ${configuredModel.model} in Minion settings.`
          : minionProfileAction(code) || (native ? NATIVE_SELECTION_ACTIONS[code] : null)).filter(Boolean);
        return actions.length ? { summary: actions.join(' ') } : {};
      })(),
      ...(selection.selectedProfileId ? { minionProfileId: selection.selectedProfileId } : {}),
      blockers,
      warnings: [],
      evidence: [],
      record: null,
    };
    if (activityId) await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'spawn_subagent', activityId, ok: false, status: failed.status, blockers });
    return failed;
  }

  const parentSessionId = sessionId || executionContext?.sessionId || 'default';
  const parentConversationId = conversationId || executionContext?.conversationId || null;
  const parentRunId = runId || traceLogger?.runId || null;
  const minionDepth = nextMinionDepth(parentDepth, { sessionId: parentSessionId, runId: parentRunId });
  const capability = compactString(args.capability || args.profile || 'spawn_subagent') || 'spawn_subagent';
  const label = compactString(args.label).slice(0, 80) || null;
  const spawnRequest = {
    parentSessionId,
    parentConversationId,
    parentRunId,
    targetRoot: target.root,
    harness,
    capability,
    model: requestedModel,
    resolvedModel: modelSelection.resolvedModel,
    resolvedConnectionId: modelSelection.resolvedConnectionId,
    modelProfile: modelSelection.requestedProfile,
    minionProfileId: profile?.id || null,
    executionHostId: args.executionTarget ?? executionContext?.selectedExecutionTargetId ?? profile?.executionHostId ?? null,
    ...((args.executionTarget !== undefined || executionContext?.selectedExecutionTargetId !== undefined)
      ? { executionHost: hostExecutionContext?.processExecutionTarget || hostExecutionContext?.executionEnvironment || { kind: 'local' } } : {}),
    executionDestination: subagentExecutionDestination(hostExecutionContext, target),
    task: normalizeTaskForSpawnRequest(task),
  };
  spawnRequest.key = spawnRequestIdentity(spawnRequest);
  const conversationStore = executionContext?.conversationStore || executionContext?.stores?.conversations;
  if (!conversationStore) throw new Error('conversation_store_required');
  if (typeof executionContext?.agentId !== 'string' || !executionContext.agentId.trim()) throw new Error('agent_id_required');
  const id = safeId(args.id || `subagent-${Date.now()}-${randomUUID().slice(0, 8)}`);
  const childSessionId = subagentChildSessionId(id);
  const owner = { agentId: executionContext.agentId, sessionId: parentSessionId, conversationId: parentConversationId, turnId: parentRunId, parentRunId, requestedBy: 'model-tool' };
  const scope = { workspaceRoot: target.root, baseRoot: target.root, target };
  const executionPolicy = normalizeExecutionPolicyInput(executionPolicyInput);
  const mayMutate = executionPolicyAllowsMutation(executionPolicy);
  const permissions = {
    // Observability only: the child receives the normal runtime tool surface.
    // Structural target context does not narrow that surface.
    mayRead: true,
    mayWrite: mayMutate,
    mayExecute: true,
    mayNetwork: true,
    mayCommit: executionPolicyAllowsCommit(executionPolicy),
    // Explicit allowlist: classifying a new workspace tool must not grant it here.
    allowedTools: ['shell_exec', 'files_list', 'files_find', 'files_inspect', 'files_search', 'git_status', 'git_diff', 'files_read', 'files_write', 'files_edit', 'files_patch', ...(canSpawnMinion(minionDepth) ? ['spawn_subagent'] : [])],
    toolSurface: 'normal-runtime-tools',
  };
  const traceDir = traceLogger?.traceDir ? path.join(traceLogger.traceDir, 'subagents', id) : path.join(dataRoot, 'subagents', id, 'trace');

  // Claim admission and durable queued receipt, never the paid child run.
  const claimRoot = path.join(dataRoot, 'subagents');
  await fs.mkdir(claimRoot, { recursive: true });
  // Keep admission under the request lock. A queued claim is proof that this
  // executor has not dispatched: running is written only after idempotent child
  // initialization succeeds. Retrying a queued claim (including after restart)
  // therefore resumes setup without creating a second paid child run.
  const claim = await withTraceGuard(path.join(claimRoot, `request-${createHash('sha256').update(spawnRequest.key).digest('hex')}`), async () => {
    const existing = await findSubagentBySpawnRequestKey({ dataRoot, key: spawnRequest.key });
    if (existing && existing.status !== 'queued') return { existing };
    const queued = existing || await createSubagentRecord({
      dataRoot, id, owner, minionDepth, purpose: task, label, harness, scope, permissions,
      status: 'queued', trace: { runId: id, childSessionId, traceDir },
      spawnRequest, model: modelSelection, minionProfile: minionProfileSnapshot(profile),
      provenance: ['spawn-subagent-tool', 'context:isolated',
        ...(profile ? [`minion-profile:${profile.id}`] : [])],
    });
    const admittedId = queued.id;
    const admittedSessionId = queued.trace.childSessionId || subagentChildSessionId(admittedId);
    const admittedTraceDir = queued.trace.traceDir || null;
    const destination = queued.spawnRequest?.executionDestination || spawnRequest.executionDestination;
    if (existing?.spawnRequest?.executionDestination) {
      hostExecutionContext = restoreSubagentExecutionDestination(hostExecutionContext, destination, harness);
    }
    await startSubagentChildSession({ dataRoot, id: admittedId, harness: queued.harness, workerProfile: 'spawn_subagent', purpose: task,
      owner: queued.owner, minionDepth: queued.minionDepth,
      trace: { runId: admittedId, childSessionId: admittedSessionId, traceDir: admittedTraceDir },
      model: queued.model, minionProfile: queued.minionProfile, executionDestination: destination, conversationStore });
    const spawnedAt = new Date().toISOString();
    const running = await updateSubagentStatus({ dataRoot, id: admittedId, status: 'running', phase: 'spawned',
      trace: { runId: admittedId, childSessionId: admittedSessionId, traceDir: admittedTraceDir },
      activity: { kind: 'run', status: 'running', phase: 'spawned', label: 'Subagent spawned', sequence: 0, startedAt: spawnedAt, lastActualActivityAt: spawnedAt },
      provenance: { source: 'spawn-subagent-tool', reason: 'spawned' } });
    // Cancellation can win during child transcript initialization. A rejected
    // transition is not admission: never dispatch against a cancelled record.
    if (!running.ok) return { existing: running.record };
    return { queued, running, admittedId, admittedSessionId, admittedTraceDir };
  });
  if (claim.existing) {
    const reused = reusedSubagentResult({ record: claim.existing, task, target, request: spawnRequest });
    await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'spawn_subagent', ...(activityId ? { activityId } : {}), ok: reused.ok, id: reused.id, childSessionId: reused.childSessionId, status: reused.status, ...uncertainLaunch(reused), reused: true, spawnRequestKey: spawnRequest.key, record: reused.record });
    return reused;
  }
  const { queued, running, admittedId, admittedSessionId, admittedTraceDir } = claim;
  // Downstream receipt/dispatch must use the original queued identity on retry.
  const childId = admittedId;
  const childSession = admittedSessionId;
  const childTrace = admittedTraceDir;
  const traceKey = childTraceKey(childId, childTrace);
  const mount = traceDatabase(childTrace);
  const traceMount = mount ? {root:mount.root,scope:mount.scope} : null;
  const persistence = subagentDatabase(dataRoot);
  let childModelSelection = queued.model || modelSelection;
  const childTarget = queued.scope?.target || target;
  // Prefer the durable snapshot taken at admission: a retry (including after a
  // restart, or after the profile was edited) must send the same instructions.
  const childInstructions = compactString(queued.minionProfile?.instructions ?? profile?.instructions);
  const childTask = childInstructions ? `${childInstructions}\n\n${queued.purpose || task}` : (queued.purpose || task);
  const childOwner = queued.owner;
  const childDepth = queued.minionDepth;

  const remoteExecution = resolveNativeFilesystemExecutionTarget(hostExecutionContext || {}).kind === 'remote';
  // Capture the live spawn-tool carrier before dispatch. In-process children
  // must receive the same immediate parent as OS children, not the parent run.
  const parentTraceContext = executionContext?.telemetry?.traceContextForTool?.(parentRunId, activityId) || executionContext?.traceContext || null;
  // Dispatch against the profile-resolved host, which is the caller's own host
  // unless the profile pinned a different execution target.
  const childParentExecutionContext = hostExecutionContext ? {
    ...hostExecutionContext,
    defaultExecutionTargetId: hostExecutionContext.selectedExecutionTargetId || hostExecutionContext.defaultExecutionTargetId,
    executionProviders: executionContext.executionProviders,
    // Keep server-only dependencies that createExecutionContext hides from JSON.
    conversationStore: executionContext.conversationStore,
    stores: executionContext.stores,
    telemetry: executionContext.telemetry,
    abortSignal: executionContext.abortSignal,
    traceContext: parentTraceContext,
  } : null;
  // Live provider controllers cannot cross the subprocess JSON boundary.
  // Keep assigned catalogs in-process so nested selections retain their authority.
  if (!childRunner && (args.executionTarget !== undefined || executionContext?.selectedExecutionTargetId !== undefined || hostExecutionContext?.executionTargets?.length > 1)) {
    childRunner = (await import('./subagent-worker-runner.mjs')).runSpawnSubagentChild;
  }
  let childRun;
  try {
    abortSignal?.throwIfAborted();
    if (!NATIVE_HARNESSES.includes(harness) && remoteExecution && typeof childRunner !== 'function') throw new Error('subagent_child_runner_required');
    // Load the composed worker only at dispatch: it depends on proposal-execution.
    const nativeHarness = NATIVE_HARNESSES.includes(harness);
    const runCodexChild = nativeHarness
      ? (await import('./subagent-worker-runner.mjs')).runSpawnSubagentChild : null;
    childRun = nativeHarness
      ? { ok: true, spawned: true, exitCode: 0, durationMs: null, result: await runCodexChild({ harness, id: childId, task: childTask, target: childTarget, dataRoot, childSessionId: childSession, owner: childOwner, minionDepth: childDepth, modelConfig: childModelConfig, traceDir: childTrace, executionPolicy, parentExecutionContext: childParentExecutionContext, signal: abortSignal }) }
      : remoteExecution || childRunner
      ? { ok: true, spawned: true, exitCode: 0, durationMs: null, result: await childRunner({ id: childId, task: childTask, target: childTarget, dataRoot, childSessionId: childSession, owner: childOwner, minionDepth: childDepth, modelConfig: childModelConfig, traceDir: childTrace, executionPolicy, parentExecutionContext: childParentExecutionContext, signal: abortSignal }) }
      : await runSubagentProcess({ args: { traceMount, subagentScope:persistence?.scope, id: childId, task: childTask, target: childTarget, dataRoot, childSessionId: childSession, owner: childOwner, minionDepth: childDepth, modelConfig: childModelConfig, traceDir: childTrace, executionPolicy, executionBoundaries: executionContext?.executionBoundaries || null, traceContext: parentTraceContext, otelConfiguration: executionContext?.telemetry?.remoteConfiguration?.(parentRunId) || null }, signal: abortSignal });
  } catch (error) {
    // AbortSignal.reason is caller-supplied, not a safe diagnostic code.
    const cancelledOpen = remoteExecution && native && abortSignal?.aborted;
    const blocker = cancelledOpen ? `${harness}_cancelled`
      : `subagent_child_dispatch_failed:${compactString(error?.code || error?.message || 'subagent_child_dispatch_failed').split(':')[0]}`;
    childRun = {
      ok: false,
      spawned: remoteExecution,
      exitCode: null,
      durationMs: null,
      result: { ok: false, ...(cancelledOpen ? { cancelled: true, spawned: false } : {}), summary: 'Minion child failed to start or dispatch.', blockers: [blocker], warnings: [], evidence: [], artifacts: [], changedFiles: [], memoryWrites: [], sideEffectsApplied: false },
    };
  }
  if (NATIVE_HARNESSES.includes(harness)) {
    childRun.spawned = childRun.result?.spawned;
    childRun.cancelled = Boolean(childRun.result?.cancelled);
  }
  let childResult = childRun.result || { ok: false, summary: 'Minion returned no result.', blockers: ['subagent_result_missing'], warnings: [], evidence: [], artifacts: [], changedFiles: [], memoryWrites: [], sideEffectsApplied: false };
  if (native && (childResult.model || harness === 'antigravity')) {
    childModelSelection = { ...childModelSelection, requestedModel: childModelConfig.model,
      resolvedModel: childResult.model?.actual || null, resolvedConnectionId: childResult.model?.resolvedConnectionId || childResult.model?.connectionId || null,
      logicalConnectionId: childModelConfig.connectionId };
  }
  // Dispatch/process cancellation can lose the IPC terminal payload. Recover
  // only persisted tool outcomes, and disclose every delivery budget omission.
  if (!childResult.evidence?.length && (!childRun.ok || !childResult.ok || abortSignal?.aborted)) {
    const evidence = await salvageEvidenceFromTrace(childTrace, persistence, traceKey);
    childResult = { ...childResult, evidence, evidenceDelivery: evidence.evidenceDelivery,
      evidenceTraceDir: childTrace, warnings: [...(childResult.warnings || []), ...(evidence.length ? ['subagent_evidence_salvaged_from_trace'] : [])] };
  }
  const status = abortSignal?.aborted || childRun.cancelled ? 'cancelled' : childRun.ok && childResult.ok ? 'succeeded' : 'failed';
  const launch = uncertainLaunch(childResult);
  const spawnFields = launch.launchStatus ? { ...launch, blockers: childResult.blockers } : { spawned: Boolean(childRun.spawned) };
  const receiptRef = childTrace ? path.join(childTrace, 'receipt.json') : null;
  if (receiptRef) {
    const receipt = { id: childId, harness, parentSessionId, parentConversationId, parentRunId, childSessionId: childSession, status, target: childTarget, model: childModelSelection, ...spawnFields, exitCode: childRun.exitCode ?? null, ...minionOmissions(childResult), evidenceCount: childResult.evidence?.length || 0 };
    if (persistence) await persistence.put(traceKey, 'receipt', receipt);
    else {
      await fs.mkdir(path.dirname(receiptRef), { recursive: true });
      await fs.writeFile(receiptRef, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    }
  }
  const child = childFrom({ parentSessionId, parentConversationId, parentRunId, childSessionId: childSession, receiptRefs: receiptRef ? [receiptRef] : [], dataRoot });
  const result = {
    ok: status === 'succeeded',
    ...projectModelRecoveryMetadata(childResult),
    ...launch,
    summary: childResult.summary || (status === 'succeeded' ? 'Minion completed.' : 'Minion failed.'),
    blockers: childResult.blockers || [],
    warnings: [...targetWarnings, ...(childResult.warnings || [])],
    evidence: childResult.evidence || [],
    evidenceTraceDir: childResult.evidenceTraceDir || childTrace || null,
    evidenceDelivery: childResult.evidenceDelivery || evidenceDeliveryCounts(childResult.evidence || []),
    ...minionOmissions(childResult),
    omittedToolResults: childResult.omittedToolResults ?? null,
    artifacts: [...(childResult.artifacts || []), ...(receiptRef ? [{ type: 'subagent-receipt', path: receiptRef }] : [])],
    changedFiles: childResult.changedFiles || [],
    memoryWrites: childResult.memoryWrites || [],
    sideEffectsApplied: childResult.sideEffectsApplied === true ? true : (childResult.sideEffectsApplied === false ? false : null),
    ...(childResult.verification ? { verification: childResult.verification } : {}),
    verificationTarget: childResult.verificationTarget || childTarget.root,
    child,
  };
  const finished = await updateSubagentStatus({ dataRoot, id: childId, status, phase: 'idle', trace: { runId: childId, childSessionId: childSession, traceDir: childTrace }, model: childModelSelection, result, provenance: { source: 'spawn-subagent-tool', reason: status } });
  // Native runners only return success after awaiting the final chat append.
  // Keep the fallback for failures and for Burrow's structured terminal report.
  await finishSubagentChildSession({ dataRoot, sessionId: childSession, id: childId, workerProfile: 'spawn_subagent',
    owner: childOwner, trace: { runId: childId, childSessionId: childSession, traceDir: childTrace }, status, result,
    model: childModelSelection, finalReplyPersisted: native && childResult.ok === true, conversationStore });
  await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'spawn_subagent', ...(activityId ? { activityId } : {}), ok: result.ok, harness, id: childId, childSessionId: childSession, status, ...spawnFields, exitCode: childRun.exitCode ?? null, spawnRequestKey: spawnRequest.key, record: subagentVisibilitySummary(finished.record) });

  return {
    tool: 'spawn_subagent',
    harness,
    ok: result.ok,
    ...spawnFields,
    reused: false,
    id: childId,
    task: childTask,
    label: queued.label || label,
    ...(queued.minionProfile ? { minionProfile: { id: queued.minionProfile.id, name: queued.minionProfile.name,
      harness: queued.minionProfile.harness, executionHostId: queued.minionProfile.executionHostId } } : {}),
    requestedModelProfile: childModelSelection.requestedProfile,
    resolvedModelProfile: childModelSelection.resolvedProfile,
    resolvedModel: childModelSelection.resolvedModel,
    target: childTarget,
    status,
    parentSessionId,
    parentConversationId,
    parentRunId,
    childSessionId: childSession,
    transcriptRef: child.transcriptRef,
    receiptRefs: child.receiptRefs,
    retention: child.retention,
    evidence: result.evidence,
    evidenceTraceDir: result.evidenceTraceDir,
    evidenceDelivery: result.evidenceDelivery,
    ...minionOmissions(result),
    omittedToolResults: result.omittedToolResults,
    changedFiles: result.changedFiles,
    sideEffectsApplied: result.sideEffectsApplied,
    ...(result.verification ? { verification: result.verification } : {}),
    verificationTarget: result.verificationTarget,
    blockers: result.blockers,
    warnings: result.warnings,
    summary: result.summary,
    record: subagentVisibilitySummary(finished.record),
    queued,
    running: running.record,
    childRun: { exitCode: childRun.exitCode ?? null, durationMs: childRun.durationMs || null },
    spawnRequestKey: spawnRequest.key,
  };
}

export const __subagentToolExecutor__ = Object.freeze({ childProcess: true, refineRepositoryTarget, normalizeTaskForSpawnRequest, spawnRequestIdentity, compactSalvagedEvidence, salvageEvidenceFromTrace });
