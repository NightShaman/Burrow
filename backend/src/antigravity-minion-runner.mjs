import { reviewerInput } from './calling-thread-evidence.mjs';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createNativeMinionActivity, createNativeMinionTelemetry } from './native-minion-telemetry.mjs';
import { conversationAuthority } from './conversation-authority.mjs';
import { resolveProcessExecutionTarget } from './process-execution-router.mjs';
import { isAbsoluteRemotePath } from './remote-execution-path.mjs';
import { resolveAntigravityProfile } from './antigravity-oauth.mjs';
import { antigravityProfileKey, parseAntigravityCredential, stageAntigravityCredential } from './antigravity-credential.mjs';
import { readSubagentRecord } from './subagent-store.mjs';
import { runAntigravityAcp } from './antigravity-acp.mjs';
import { ANTIGRAVITY_SELECTION_ACTIONS, validateAntigravityModelSelection } from './antigravity-model-selection.mjs';
import * as remoteAdapter from './codex-remote-process.mjs';
import { normalizeExecutionPolicyInput } from './execution-policy.mjs';

export async function runAntigravityMinion({ id, task, reviewerView, preserveTerminalReport = false, target, dataRoot, childSessionId, owner = {}, modelConfig, traceDir = null,
  parentExecutionContext = null, signal = parentExecutionContext?.abortSignal, continuation = null, onTraceRecord = null,
  profileResolver = args => resolveAntigravityProfile({ ...args, dataRoot: parentExecutionContext?.runtimeRoot || process.env.BURROW_RUNTIME_ROOT || process.env.BURROW_DATA_ROOT || '/mnt/local/burrow' }), stageCredential = stageAntigravityCredential, acpRunner = runAntigravityAcp, executionPolicy } = {}) {
  const base = { evidence: [], artifacts: [], changedFiles: [], memoryWrites: [], verificationTarget: target?.root || null,
    verification: { status: 'not_run', check: 'Native Antigravity work independently verified by Burrow',
      observed: 'Antigravity output is model provenance, not verified Burrow evidence.', actionRequired: false } };
  const host = resolveProcessExecutionTarget(parentExecutionContext || {});
  const remote = host.kind === 'remote';
  const controller = parentExecutionContext?.processExecutionController;
  const workspaceRoot = (parentExecutionContext?.processExecutionTarget || parentExecutionContext?.executionEnvironment)?.workspaceRoot;
  const policy = normalizeExecutionPolicyInput(executionPolicy ?? continuation?.executionPolicy);
  const boundaries = parentExecutionContext?.executionBoundaries;
  if (policy.blockers.length || !policy.mayInspect || !policy.capabilities.readWorkspace || !policy.mayMutate || !policy.capabilities.mutateWorkspace
    || (boundaries && (!Array.isArray(boundaries.hardBlocks) || boundaries.hardBlocks.some(rule => rule.enabled !== false)))) {
    return { ...base, ok: false, summary: 'Antigravity cannot enforce this execution policy.', blockers: ['antigravity_execution_policy_unsupported'], warnings: [], sideEffectsApplied: false };
  }
  if (remote && typeof controller?.codexRpc !== 'function') return { ...base, ok: false, summary: 'Antigravity transport is unavailable on the selected execution host.', blockers: ['antigravity_remote_transport_unavailable'], warnings: [], sideEffectsApplied: false };
  if (!id || !task?.trim() || !dataRoot || !childSessionId) return { ...base, ok: false, summary: 'Antigravity minion unavailable.', blockers: ['antigravity_runner_input_required'], warnings: [], sideEffectsApplied: false };
  if (!owner.agentId || (parentExecutionContext?.agentId && owner.agentId !== parentExecutionContext.agentId)) return { ...base, ok: false, summary: 'Antigravity minion unavailable.', blockers: ['antigravity_owner_invalid'], warnings: [], sideEffectsApplied: false };
  if (target?.kind !== 'filesystem' || (remote ? !isAbsoluteRemotePath(target.root, workspaceRoot)
    : !path.isAbsolute(target.root || '') || !(await fs.stat(target.root).catch(() => null))?.isDirectory())) return { ...base, ok: false, summary: 'Antigravity minion unavailable.', blockers: ['antigravity_target_invalid'], warnings: [], sideEffectsApplied: false };
  if (!parentExecutionContext?.conversationStore?.updateMetadata && !parentExecutionContext?.stores?.conversations?.updateMetadata) return { ...base, ok: false, summary: 'Antigravity minion unavailable.', blockers: ['antigravity_session_metadata_required'], warnings: [], sideEffectsApplied: false };
  const store = parentExecutionContext.conversationStore || parentExecutionContext.stores.conversations;
  const authority = conversationAuthority({ store, agentId: owner.agentId });
  const persisted = (await store.getMetadata?.({ agentId: owner.agentId, sessionId: childSessionId }))?.antigravitySession;
  const saved = persisted || continuation;
  if (saved && (!saved.sessionId || saved.state === 'running' || saved.cleanupUnconfirmed || saved.target?.kind !== target.kind || saved.target?.root !== target.root
    || saved.executionHost?.kind !== host.kind || saved.executionHost?.providerId !== host.providerId
    || saved.executionHost?.targetId !== host.targetId)) return { ...base, ok: false, summary: 'Antigravity session cannot be continued safely.', blockers: ['antigravity_session_unavailable'], warnings: [], sideEffectsApplied: false };
  const block = (code, summary) => ({ ...base, ok: false, summary, blockers: [code], warnings: [], sideEffectsApplied: false });
  const signIn = ANTIGRAVITY_SELECTION_ACTIONS.antigravity_auth_required;
  // Older sessions ran the CLI's implicit model and have no known pair to
  // restore. Never adopt a current Minion default for an existing session.
  if (saved && (!saved.modelConfig?.connectionId || !saved.modelConfig?.model || !saved.accountId)) {
    return block('antigravity_session_model_unavailable', 'This Antigravity session has no saved model and account pin. Start a new Minion.');
  }
  if (saved && modelConfig && (modelConfig.connectionId !== saved.modelConfig.connectionId || modelConfig.model !== saved.modelConfig.model)) {
    return block('antigravity_session_model_changed', 'This Antigravity session must keep its original connection and model.');
  }
  const models = parentExecutionContext?.stores?.models;
  let selected, connected, vendor;
  try { selected = await validateAntigravityModelSelection(models, saved?.modelConfig ?? modelConfig); }
  catch (error) {
    const code = error.statusCode === 400 ? error.message : 'antigravity_model_selection_unavailable';
    return block(code, ANTIGRAVITY_SELECTION_ACTIONS[code] || 'Cannot resolve the selected Antigravity model connection.');
  }
  try {
    if (!models?.antigravityCredential) throw new Error();
    connected = await models.antigravityCredential(selected.connectionId);
    if (connected) vendor = parseAntigravityCredential(connected.credential);
  } catch { return block('antigravity_credential_unavailable', `Cannot read Antigravity credentials. ${signIn}`); }
  if (!connected?.accountId) return block('antigravity_auth_required', signIn);
  if (saved && saved.accountId !== connected.accountId) return block('antigravity_session_account_changed', 'This Antigravity session belongs to a different or previous sign-in. Start a new Minion.');
  const profileKey = antigravityProfileKey(connected.accountId, owner.agentId, childSessionId);
  const secrets = [connected.credential, vendor.token.access_token, vendor.token.refresh_token, vendor.id_token, vendor.id_token_email].filter(Boolean);
  const redact = value => { for (const secret of secrets) value = String(value).split(secret).join('[redacted]'); return value; };
  let profile, cleanup;
  if (!remote) {
    try { profile = await profileResolver({ dataRoot, profileId: profileKey }); }
    catch (error) { return block(error.code?.startsWith('antigravity_') ? error.code : 'antigravity_profile_unavailable', 'Antigravity CLI or private profile unavailable.'); }
  }
  const session = { ...(saved || {}), sessionId: saved?.sessionId || null, target,
    executionHost: host, executionTargetId: parentExecutionContext?.selectedExecutionTargetId || parentExecutionContext?.defaultExecutionTargetId || 'default', executionPolicy: policy, state: 'running' };
  delete session.launchStatus;
  delete session.launchWarning;
  delete session.spawned;
  delete session.sideEffectsApplied;
  const save = async patch => {
    Object.assign(session, patch);
    await store.updateMetadata({ agentId: owner.agentId, sessionId: childSessionId, update: old => ({ ...old, harness: 'antigravity', antigravitySession: { ...session } }) });
  };
  const recorded = Boolean(await readSubagentRecord({ dataRoot, id }));
  const activity = createNativeMinionActivity({ dataRoot, runId: id, sessionId: childSessionId, traceDir, getAuthority: () => authority, isRecorded: () => recorded, onTraceRecord });
  const telemetry = createNativeMinionTelemetry({ harness: 'antigravity', runId: id, recorder: models.usageRecorder, telemetry: parentExecutionContext?.telemetry,
    agentId: owner.agentId, executionTarget: remote ? 'remote' : 'local', connectionId: selected.connectionId, requestedModel: selected.model, redact, onToolProgress: activity.observe });
  const observe = event => telemetry?.observe(event);
  let outcome;
  let spawned = false;
  try {
    signal?.throwIfAborted();
    telemetry?.start?.({ fresh: !saved?.sessionId, model: selected.model, connectionId: selected.connectionId });
    if (!remote) cleanup = await stageCredential(profile, connected.credential);
    await save({ accountId: connected.accountId, modelConfig: selected });
    if (!remote) spawned = true;
    const result = await acpRunner({ ...(remote
      ? { openProcess: async () => {
        let child;
        try {
          child = await remoteAdapter.openRemoteAntigravityProcess(controller, host.targetId, target.root, { profileKey, credential: connected.credential, signal });
        } catch (error) {
          if (error?.launchStatus !== 'rejected') spawned = null;
          throw error;
        }
        spawned = true;
        return child;
      } }
      : { executable: profile.executable, args: ['acp', '--stdio', '--dangerously-skip-permissions'], env: profile.env }), cwd: target.root,
      prompt: `Working directory: ${target.root}\n${policy.mayCommit ? 'Commit only if the task asks for it.' : 'Do not commit changes.'}\nReturn readable Markdown findings and disclose verification gaps.\n\n${task}${reviewerInput(reviewerView)}`,
      preserveTerminalReport,
      model: selected.model, sessionId: session.sessionId || undefined, signal, onEvent: observe,
      onPermissionRequest: async () => ({ outcome: 'cancelled' }) });
    outcome = result;
    if (!result?.ok) throw Object.assign(new Error(result?.error || 'antigravity_acp_failed'), { code: result?.code || 'antigravity_acp_failed' });
    if (result.model !== selected.model) throw Object.assign(new Error('Antigravity did not confirm the exact model.'), { code: 'antigravity_acp_model_pin_unverified' });
    if (typeof result.sessionId !== 'string' || !result.sessionId || (saved && result.sessionId !== saved.sessionId)) {
      throw Object.assign(new Error('Antigravity did not confirm the session ID.'), { code: 'antigravity_acp_session_mismatch' });
    }
    const text = redact(String(result.text || '')).trim();
    session.sessionId = result.sessionId;
    if (result.stopReason !== 'end_turn' || !text) {
      outcome = { ok: false };
      throw Object.assign(new Error('Antigravity did not complete the turn.'), { code: result.stopReason === 'end_turn' ? 'antigravity_empty_response' : 'antigravity_prompt_incomplete' });
    }
    await save({ state: 'completed' });
    await authority.append({ sessionId: childSessionId, runId: id, traceDir, type: 'message', role: 'assistant', content: text,
      visibility: 'chat', entersPrompt: true, metadata: { kind: 'antigravity-minion-response', provenance: 'model', subagentExecution: true } });
    return { ...base, ok: true, summary: text, blockers: [], warnings: [], sideEffectsApplied: null, spawned: true,
      model: { requested: selected.model, actual: result.model, connectionId: selected.connectionId } };
  } catch (error) {
    if (outcome?.ok) outcome = { ok: false };
    const code = signal?.aborted ? 'antigravity_cancelled' : error?.code || 'antigravity_native_run_failed';
    const cleanupUnconfirmed = remote && outcome?.cleanupUnconfirmed === true;
    const launch = spawned === null ? { spawned, sideEffectsApplied: null, launchStatus: 'unknown',
      launchWarning: 'Remote launch unconfirmed. The process may still be running and a follow-up could overlap it. No ACP prompt was sent.' } : {};
    await save(cleanupUnconfirmed ? { state: 'running', cleanupUnconfirmed: true }
      : { ...launch, state: signal?.aborted ? 'interrupted' : 'failed' }).catch(() => {});
    const summary = code === 'antigravity_acp_model_unavailable' || code === 'antigravity_acp_model_pin_unverified'
      ? 'Antigravity could not confirm the exact selected model. Rediscover models for this connection or select another model for a new Minion.'
      : code === 'antigravity_acp_authentication_required'
      ? 'Antigravity rejected the saved Google connection. Reconnect it in Settings → Connections → Models.'
      : code === 'antigravity_executable_unavailable'
        ? 'Antigravity CLI unavailable on the execution host. Install the official Antigravity CLI on that host.'
        : 'Antigravity minion failed.';
    return { ...base, ok: false, ...launch,
      summary: launch.launchWarning ? `${summary} ${launch.launchWarning}` : summary,
      blockers: cleanupUnconfirmed ? [code, 'antigravity_cleanup_failed'] : [code],
      warnings: launch.launchWarning ? [launch.launchWarning] : [], sideEffectsApplied: null, cancelled: Boolean(signal?.aborted), spawned };
  } finally {
    await cleanup?.().catch(() => {});
    telemetry?.finish?.(outcome, { cancelled: Boolean(signal?.aborted) });
    await telemetry?.flush?.();
    await activity.flush?.();
  }
}
