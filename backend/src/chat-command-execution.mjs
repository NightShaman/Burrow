import { chatCommandHelpText, chatCommandResponse } from './chat-commands.mjs';
import { conversationAuthority } from './conversation-authority.mjs';
import { buildSessionEntry } from './session-entry.mjs';
import { runSessionCompression } from './session-compression.mjs';
import { createTraceLogger } from './trace-logger.mjs';
import { createChatTurnRunId } from './chat-turn-run-id.mjs';
import { activeChatRunSummary } from './active-chat-runs.mjs';

export async function executeChatCommand(dependencies, { parsed, sessionId, agentRuntime, runId = null, onProgress = null, signal = null } = {}) {
  const { beginSessionAdmissionsReset, supersedeSessionRuns, sessionWriteHandoff, postgresApplication, archiveSummaryForReset, finishSessionAdmissionsReset, chatInputRunner, activeChatRuns, cancelChatRun, runtimeConfig, resolveRuntimeTracePath, projectRoot, activeConversationLimits, inspectSessionContextStatus, latestProviderRequest, contextReport, commandText, contextMeterLines } = dependencies;
  const { conversationAuthority: authorityImpl = conversationAuthority, buildSessionEntry: entryImpl = buildSessionEntry, runSessionCompression: compressionImpl = runSessionCompression, createTraceLogger: loggerImpl = createTraceLogger } = dependencies;
  if (parsed?.error) return { status: 400, response: chatCommandResponse({ command: null, sessionId, text: `Invalid command.\n\n${chatCommandHelpText()}`, receipt: { error: parsed.error }, ok: false }) };
  if (!parsed?.definition) return { status: 400, response: chatCommandResponse({ command: parsed?.command || null, sessionId, text: `Unknown command: /${parsed?.command || ''}\n\n${chatCommandHelpText()}`, receipt: { error: 'command_unknown' }, ok: false }) };
  if (parsed.args && !(parsed.command === 'context' && parsed.args === 'full')) return { status: 400, response: chatCommandResponse({ command: parsed.command, sessionId, text: `${parsed.definition.usage} does not accept arguments.`, receipt: { error: 'command_arguments_not_supported' }, ok: false }) };
  if (parsed.command === 'help') return { status: 200, response: chatCommandResponse({ command: 'help', sessionId, text: chatCommandHelpText(), receipt: { available: ['help', 'context', 'compact', 'status', 'new', 'stop'] } }) };
  if (dependencies.commandBoundary && ['new', 'stop'].includes(parsed.command)) return dependencies.commandBoundary(parsed.command);
  if (parsed.command === 'new') {
    const resetBarrier = await beginSessionAdmissionsReset({ agentId: agentRuntime.agentId, sessionId });
    try {
      const supersededRuns = await supersedeSessionRuns({ agentId: agentRuntime.agentId, sessionId, reason: 'superseded by /new' });
      const active = supersededRuns[0] || null;
      await sessionWriteHandoff({ agentId: agentRuntime.agentId, sessionId, title: `Boundary checkpoint before new conversation: ${sessionId}`, runId: `session-reset-${Date.now()}`, message: `Preserve the useful state from session ${sessionId} before starting a new conversation.` });
      const reset = await postgresApplication.stores.conversations.reset({ agentId: agentRuntime.agentId, sessionId });
      void archiveSummaryForReset({ agentId: agentRuntime.agentId, rootDir: agentRuntime.agentWorkspaceRoot, sessionId, archiveId: reset.archiveId, archivedPath: reset.archivedPath }).catch(() => {});
      return { status: 200, response: chatCommandResponse({ command: 'new', sessionId, text: 'Started a fresh conversation. Prior history was archived; it was not deleted.', receipt: { conversationId: reset.conversationId, archivedPath: reset.archivedPath || null, resetAt: reset.resetAt || reset.metadata?.resetAt || null, ...(reset.archiveId ? { archiveId: reset.archiveId } : {}), ...(active ? { cancelledRunId: active.runId } : {}) } }) };
    } finally { finishSessionAdmissionsReset(resetBarrier); }
  }
  if (parsed.command === 'stop') {
    // Signal first. Compaction/feedback may own the very row lock (or last
    // pool connection) needed by the durable queue hold below.
    chatInputRunner.cancelSession({ agentId:agentRuntime.agentId, sessionId, mainOnly:true });
    const matchingRuns = [...activeChatRuns.values()].filter((run) => run.agentId === agentRuntime.agentId && run.sessionId === sessionId && run.lane !== 'side_question');
    const active = matchingRuns.find((run) => !run.controller.signal.aborted) || matchingRuns.at(-1) || null;
    if (active && !active.controller.signal.aborted) {
      const cancelled = await cancelChatRun(active.runId, { reason: 'stopped by /stop' }, agentRuntime);
      return { status: 200, response: chatCommandResponse({ command: 'stop', sessionId, text: `Stopped active run ${active.runId}.`, receipt: cancelled }) };
    }
    await postgresApplication.stores.chatInputs.holdSession({ agentId:agentRuntime.agentId, sessionId });
    if (!active) return { status: 200, response: chatCommandResponse({ command: 'stop', sessionId, text: 'No active run in this session.', receipt: { status: 'idle' } }) };
    return { status: 200, response: chatCommandResponse({ command: 'stop', sessionId, text: `Run ${active.runId} is already cancelling.`, receipt: { status: 'cancelling', runId: active.runId, agentId: active.agentId, sessionId: active.sessionId, reason: active.reason || null } }) };
  }
  if (parsed.command === 'compact') {
    runId ||= createChatTurnRunId({ sessionId, prefix: 'compact' });
    const lifecycle = { reason: 'manual', compressed: false };
    signal?.throwIfAborted();
    await onProgress?.({ type: 'context.compaction.started', data: lifecycle });
    signal?.throwIfAborted();
    const authority = authorityImpl({ store: postgresApplication.stores.conversations, agentId: agentRuntime.agentId });
    const metadata = await authority.metadata(sessionId, { signal });
    signal?.throwIfAborted();
    const expectedGeneration = Number(metadata?.generation || 0);
    let logger;
    let receipt;
    let text;
    let ok = true;
    try {
      const runtime = await runtimeConfig(agentRuntime.agentId);
      const traceRoot = resolveRuntimeTracePath({ ...runtime.runtimeState, agentId: agentRuntime.agentId, sessionId });
      logger = loggerImpl({ rootDir: traceRoot, runId, sessionId });
      const result = await compressionImpl({ rootDir: agentRuntime.agentWorkspaceRoot, sessionId, config: runtime.contextConfig, force: true, stores: postgresApplication.stores, agentId: agentRuntime.agentId, logger, expectedGeneration, signal });
      signal?.throwIfAborted();
      receipt = { reason: result.reason, compressed: Boolean(result.compressed) };
      text = result.compressed ? 'Conversation context compacted. Original history remains archived.' : `No compaction performed: ${result.reason}.`;
    } catch (error) {
      signal?.throwIfAborted();
      receipt = { ...lifecycle, error: error?.message || String(error) };
      text = `Compaction failed: ${receipt.error}`;
      ok = false;
    } finally {
      await logger?.terminal?.();
    }
    // Append to the successor transcript after compaction, not the generation
    // it may archive. Command feedback is visible history, never model input.
    // Keep persistence outside the compression catch: a storage failure must
    // not publish a terminal receipt claiming feedback was saved.
    signal?.throwIfAborted();
    // Both feedback turns share a single locked generation check and commit.
    // Reading metadata after rotation would accidentally adopt a concurrent /new.
    await postgresApplication.stores.conversations.appendBatchIfGeneration({
      agentId: agentRuntime.agentId, sessionId,
      expectedGeneration: expectedGeneration + (receipt.compressed ? 1 : 0), signal,
      entries: [['user', '/compact'], ['assistant', text]].map(([role, content]) => ({
        entry: entryImpl({ sessionId, runId, role, content, type: 'message', visibility: 'chat', entersPrompt: false,
          metadata: { command: 'compact', commandReceipt: receipt, ok } }),
        idempotencyKey: `command:compact:${runId}:${role}`,
      })),
    });
    signal?.throwIfAborted();
    const response = chatCommandResponse({ command: 'compact', sessionId, text, receipt, ok });
    response.result.runId = runId;
    await onProgress?.({ type: ok ? 'context.compaction.completed' : 'context.compaction.failed', data: receipt });
    return { status: ok ? 200 : 500, response };
  }
  const runtime = await runtimeConfig(agentRuntime.agentId);
  const limits = activeConversationLimits({ modelConfig: runtime.modelConfig, contextConfig: runtime.contextConfig });
  const matchingRuns = [...activeChatRuns.values()].filter((run) => run.agentId === agentRuntime.agentId && run.sessionId === sessionId && run.lane !== 'side_question');
  const active = matchingRuns.find((run) => !run.controller.signal.aborted) || matchingRuns.at(-1) || null;
  const status = await inspectSessionContextStatus({ stores: postgresApplication.stores, agentId: agentRuntime.agentId, rootDir: projectRoot, dataRoot: agentRuntime.agentWorkspaceRoot, sessionId, limits, contextConfig: runtime.contextConfig, contextWindow: runtime.modelConfig?.contextWindow, contextTokens: runtime.modelConfig?.contextTokens, liveContext: active?.contextUsage || null });
  const context = status.context || {};
  if (parsed.command === 'context') {
    const traceSessionRoot = resolveRuntimeTracePath({ cacheRoot: runtime.runtimeState.cacheRoot, workspaceRoot: runtime.runtimeState.workspaceRoot, agentId: agentRuntime.agentId, sessionId });
    const request = await latestProviderRequest({ traceSessionRoot, sessionId, runId: context.runId || null, requestId: context.requestId || null });
    if (!request) return { status: 404, response: chatCommandResponse({ command: 'context', sessionId, text: 'No captured provider request is available for this session meter. Send a message first; older captures may have expired or may predate request capture. Current settings have not been substituted for missing captured context.', receipt: { error: 'provider_request_unavailable', runId: context.runId || null, requestId: context.requestId || null }, ok: false }) };
    const full = parsed.args === 'full';
    const presentation = contextReport({ request, agentRuntime, sessionId, status, full });
    const response = chatCommandResponse({ command: 'context', sessionId, text: presentation.text, receipt: { mode: full ? 'full' : 'overview', runId: request.runId, sentAt: request.ts, requestId: request.payload?.requestId || null, messageCount: request.payload?.messageCount ?? null, promptChars: request.payload?.promptChars ?? null, estimatedTokens: context.requestId === request.payload?.requestId ? context.estimatedTokens ?? null : null, capacityTokens: context.capacityTokens ?? null } });
    response.result.contextReport = presentation.report;
    return { status: 200, response };
  }
  return { status: 200, response: chatCommandResponse({ command: 'status', sessionId, text: commandText('Status', [['Agent', agentRuntime.agentId], ['Session', sessionId], ['Model', runtime.modelConfig?.model || 'unconfigured'], ['Model configured', Boolean(runtime.modelConfig?.model)], ['Run', active ? `${active.runId} (${active.phase})` : 'idle'], ...contextMeterLines(context, status.compaction, { source: status.recall?.used ? 'session recall' : 'none' })]), receipt: { agentId: agentRuntime.agentId, model: runtime.modelConfig?.model || null, modelConfigured: Boolean(runtime.modelConfig?.model), activeRun: active ? activeChatRunSummary(active) : null, context, compaction: { active: Boolean(status.compaction?.active), next: status.compaction?.next || null }, memory: { source: status.recall?.used ? 'session recall' : 'none' } } }) };
}
