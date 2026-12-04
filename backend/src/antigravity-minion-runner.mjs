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
import * as remoteAdapter from './codex-remote-process.mjs';
import { normalizeExecutionPolicyInput } from './execution-policy.mjs';

export async function runAntigravityMinion({ id, task, target, dataRoot, childSessionId, owner = {}, traceDir = null,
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
  if (saved && (!saved.sessionId || saved.state === 'running' || saved.target?.kind !== target.kind || saved.target?.root !== target.root
    || saved.executionHost?.kind !== host.kind || saved.executionHost?.providerId !== host.providerId
    || saved.executionHost?.targetId !== host.targetId)) return { ...base, ok: false, summary: 'Antigravity session cannot be continued safely.', blockers: ['antigravity_session_unavailable'], warnings: [], sideEffectsApplied: false };
  const authBlock = (code, summary) => ({ ...base, ok: false, summary, blockers: [code], warnings: [], sideEffectsApplied: false });
  const signIn = 'Connect Antigravity once in Settings → Connections → Models.';
  let connected, vendor;
  try {
    const models = parentExecutionContext?.stores?.models;
    if (!models?.antigravityCredential) throw new Error();
    connected = await models.antigravityCredential();
    if (connected) vendor = parseAntigravityCredential(connected.credential);
  } catch { return authBlock('antigravity_credential_unavailable', `Cannot read Antigravity credentials. ${signIn}`); }
  if (!connected?.accountId) return authBlock('antigravity_auth_required', signIn);
  if (saved && saved.accountId !== connected.accountId) return authBlock('antigravity_session_account_changed', 'This Antigravity session belongs to a different or previous sign-in. Start a new Minion.');
  const profileKey = antigravityProfileKey(connected.accountId, owner.agentId, childSessionId);
  const secrets = [connected.credential, vendor.token.access_token, vendor.token.refresh_token, vendor.id_token_email].filter(Boolean);
  const redact = value => { for (const secret of secrets) value = String(value).split(secret).join('[redacted]'); return value; };
  let profile, cleanup;
  if (!remote) {
    try { profile = await profileResolver({ dataRoot, profileId: profileKey }); }
    catch (error) { return authBlock(error.code?.startsWith('antigravity_') ? error.code : 'antigravity_profile_unavailable', 'Antigravity CLI or private profile unavailable.'); }
  }
  const session = { ...(saved || {}), sessionId: saved?.sessionId || null, target,
    executionHost: host, executionTargetId: parentExecutionContext?.selectedExecutionTargetId || parentExecutionContext?.defaultExecutionTargetId || 'default', executionPolicy: policy, state: 'running' };
  const save = async patch => {
    Object.assign(session, patch);
    await store.updateMetadata({ agentId: owner.agentId, sessionId: childSessionId, update: old => ({ ...old, harness: 'antigravity', antigravitySession: { ...session } }) });
  };
  const recorded = Boolean(await readSubagentRecord({ dataRoot, id }));
  const activity = createNativeMinionActivity({ dataRoot, runId: id, sessionId: childSessionId, traceDir, getAuthority: () => authority, isRecorded: () => recorded, onTraceRecord });
  const telemetry = createNativeMinionTelemetry({ harness: 'antigravity', runId: id, telemetry: parentExecutionContext?.telemetry,
    agentId: owner.agentId, executionTarget: remote ? 'remote' : 'local', redact, onToolProgress: activity.observe });
  const observe = event => telemetry?.observe(event);
  let outcome;
  let spawned = false;
  try {
    signal?.throwIfAborted();
    telemetry?.start?.({ fresh: !saved?.sessionId });
    if (!remote) cleanup = await stageCredential(profile, connected.credential);
    await save({ accountId: connected.accountId });
    if (!remote) spawned = true;
    const result = await acpRunner({ ...(remote
      ? { openProcess: async () => {
        const child = await remoteAdapter.openRemoteAntigravityProcess(controller, host.targetId, target.root, { profileKey, credential: connected.credential });
        spawned = true;
        return child;
      } }
      : { executable: profile.executable, args: ['acp', '--stdio', '--dangerously-skip-permissions'], env: profile.env }), cwd: target.root,
      prompt: `Working directory: ${target.root}\n${policy.mayCommit ? 'Commit only if the task asks for it.' : 'Do not commit changes.'}\nReturn readable Markdown findings and disclose verification gaps.\n\n${task}`,
      sessionId: session.sessionId || undefined, signal, onEvent: observe,
      onPermissionRequest: async () => ({ outcome: 'cancelled' }) });
    outcome = result;
    if (!result?.ok) throw Object.assign(new Error(result?.error || 'antigravity_acp_failed'), { code: result?.code || 'antigravity_acp_failed' });
    const text = redact(String(result.text || '')).trim();
    session.sessionId = result.sessionId || session.sessionId;
    if (result.stopReason !== 'end_turn' || !text) {
      outcome = { ok: false };
      throw Object.assign(new Error('Antigravity did not complete the turn.'), { code: result.stopReason === 'end_turn' ? 'antigravity_empty_response' : 'antigravity_prompt_incomplete' });
    }
    await save({ state: 'completed' });
    await authority.append({ sessionId: childSessionId, runId: id, traceDir, type: 'message', role: 'assistant', content: text,
      visibility: 'chat', entersPrompt: true, metadata: { kind: 'antigravity-minion-response', provenance: 'model', subagentExecution: true } });
    return { ...base, ok: true, summary: text, blockers: [], warnings: [], sideEffectsApplied: null, spawned: true };
  } catch (error) {
    const code = signal?.aborted ? 'antigravity_cancelled' : error?.code || 'antigravity_native_run_failed';
    await save({ state: signal?.aborted ? 'interrupted' : 'failed' }).catch(() => {});
    const summary = code === 'antigravity_acp_authentication_required'
      ? 'Antigravity rejected the saved Google connection. Reconnect it in Settings → Connections → Models.'
      : code === 'antigravity_executable_unavailable'
        ? 'Antigravity CLI unavailable on the execution host. Use Node Goblin’s --with-antigravity installer option.'
        : 'Antigravity minion failed.';
    return { ...base, ok: false, summary, blockers: [code], warnings: [], sideEffectsApplied: null, cancelled: Boolean(signal?.aborted), spawned };
  } finally {
    await cleanup?.().catch(() => {});
    telemetry?.finish?.(outcome, { cancelled: Boolean(signal?.aborted) });
    await telemetry?.flush?.();
    await activity.flush?.();
  }
}
