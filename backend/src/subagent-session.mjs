import { uncertainLaunch } from './subagent-contracts.mjs';
import { minionOmissions } from './minion-omissions.mjs';
import { conversationAuthority } from './conversation-authority.mjs';
import { selectOperationExecutionContext } from './operation-execution-context.mjs';

function compact(value, fallback = '') {
  return String(value ?? fallback).trim();
}

export function subagentChildSessionId(id) {
  return `subagent-${compact(id, 'worker')}`.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 140);
}

export async function startSubagentChildSession({ dataRoot, id, workerProfile, harness = 'burrow', purpose, owner = {}, minionDepth = null, trace = {}, model = null, minionProfile = null, executionDestination = null, conversationStore = null } = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  if (!dataRoot || !id) return null;
  const sessionId = subagentChildSessionId(id);
  const agentId = owner?.agentId;
  if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('agent_id_required');
  const authority = conversationAuthority({ store: conversationStore, agentId });
  const parentSessionId = compact(owner.sessionId, 'default');
  const parentConversationId = compact(owner.conversationId) || null;
  const parentRunId = compact(owner.parentRunId || owner.turnId || trace.runId);
  await conversationStore.updateMetadata({ agentId, sessionId, update: old => ({ ...old,
      sessionKind: 'subagent',
      subagentStatus: 'running',
      harness,
      ...(minionDepth ? { minionDepth } : {}),
      workerProfile: compact(workerProfile),
      subagentId: compact(id),
      parentSessionId,
      parentConversationId,
      parentRunId: parentRunId || null,
      parentChild: true,
      model: model || null,
      ...(executionDestination ? { executionDestination } : {}),
      ...(minionProfile ? { minionProfile } : {}),
    }) });
  await authority.appendTurnIfAbsent({
    sessionId,
    type: 'message',
    role: 'user',
    content: purpose || `Run ${workerProfile || 'minion'}`,
    runId: trace.runId || null,
    parentId: parentRunId || null,
    metadata: { kind: 'subagent-delegated-task', parentAgentId: owner.agentId || null, workerProfile, subagentId: id, parentSessionId, parentConversationId, parentRunId: parentRunId || null },
  }, { idempotencyKey: `subagent:${id}:delegated-task` });
  await authority.append({
    sessionId,
    type: 'event',
    content: `${workerProfile || 'Minion'} started.`,
    runId: trace.runId || null,
    parentId: parentRunId || null,
    metadata: { kind: 'subagent-start', workerProfile, subagentId: id, parentSessionId, parentConversationId },
  }, { idempotencyKey: `subagent:${id}:start` });
  await conversationStore.updateMetadata({ agentId, sessionId, update: old => ({ ...old, sessionKind: 'subagent', parentSessionId, parentConversationId, parentRunId: parentRunId || null, parentChild: true, subagentId: id, workerProfile }) });
  return sessionId;
}

export async function finishSubagentChildSession({ dataRoot, sessionId, id, workerProfile, owner = {}, result = {}, trace = {}, status = null, model = null,
  finalReplyPersisted = false, preserveSummary = false, conversationStore = null } = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  if (!dataRoot || !sessionId) return null;
  const agentId = owner?.agentId;
  if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('agent_id_required');
  const authority = conversationAuthority({ store: conversationStore, agentId });
  if (!finalReplyPersisted) {
    await authority.append({
      sessionId,
      type: 'message',
      role: 'assistant',
      content: preserveSummary && typeof result.summary === 'string' && result.summary.trim()
        ? result.summary : compact(result.summary, `${workerProfile || 'Minion'} finished.`),
      runId: trace.runId || null,
      metadata: { kind: 'subagent-result', workerProfile, subagentId: id, status, ok: Boolean(result.ok) },
    });
  }
  const details = {
    ...uncertainLaunch(result),
    status,
    ok: Boolean(result.ok),
    evidence: Array.isArray(result.evidence) ? result.evidence.length : 0,
    changedFiles: Array.isArray(result.changedFiles) ? result.changedFiles : [],
    blockers: Array.isArray(result.blockers) ? result.blockers : [],
    ...minionOmissions(result),
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
  };
  await authority.append({
    sessionId,
    type: 'event',
    content: JSON.stringify(details),
    runId: trace.runId || null,
    metadata: { kind: 'subagent-receipt', workerProfile, subagentId: id },
  });
  const existing = await authority.metadata(sessionId) || {};
  await conversationStore.updateMetadata({ agentId, sessionId, update: old => ({ ...old,
    sessionKind: existing.sessionKind || 'subagent',
    parentSessionId: existing.parentSessionId || compact(owner.sessionId, 'default'),
    parentConversationId: existing.parentConversationId || compact(owner.conversationId) || null,
    parentRunId: existing.parentRunId || compact(owner.parentRunId || owner.turnId || trace.runId) || null,
    parentChild: true,
    subagentStatus: status,
    subagentOk: Boolean(result.ok),
    subagentId: id,
    workerProfile: existing.workerProfile || workerProfile,
    model: model || existing.model || null,
  }) });
  return sessionId;
}

/** Server-owned admission snapshot, never accepted from model/HTTP arguments. */
export function subagentExecutionDestination(context, target) {
  const host = context?.processExecutionTarget || context?.executionEnvironment || { kind: 'local' };
  return {
    version: 1,
    executionTargetId: context?.selectedExecutionTargetId || context?.defaultExecutionTargetId || 'default',
    executionHost: { kind: host.kind, ...(host.kind === 'remote' ? { providerId: host.providerId, targetId: host.targetId } : {}) },
    target: { kind: 'filesystem', root: target.root },
  };
}

/** Restore a child's default, not the agent's configured default. Fail closed. */
export function restoreSubagentExecutionDestination(context, saved, harness = 'burrow') {
  if (saved?.version !== 1 || !saved.executionTargetId || !saved.executionHost || !saved.target?.root) {
    throw new Error(`${harness}_session_host_unavailable`);
  }
  const selected = selectOperationExecutionContext(context, saved.executionTargetId);
  const actual = selected.processExecutionTarget;
  const host = saved.executionHost;
  if (actual.kind !== host.kind || actual.providerId !== host.providerId || actual.targetId !== host.targetId) {
    throw new Error(`${harness}_session_host_changed`);
  }
  const environment = Object.freeze({ ...host, workspaceRoot: saved.target.root });
  const descriptors = Object.getOwnPropertyDescriptors(selected);
  for (const [key, value] of Object.entries({
    executionEnvironment: environment, processExecutionTarget: environment,
    defaultExecutionTargetId: saved.executionTargetId, workspaceRoot: saved.target.root,
    target: Object.freeze({ ...saved.target, boundaries: Object.freeze([]) }),
  })) descriptors[key] = { value, enumerable: true, writable: false, configurable: false };
  return Object.freeze(Object.defineProperties({}, descriptors));
}
