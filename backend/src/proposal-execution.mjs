import { readRetainedEvidence } from './retained-tool-evidence.mjs';
import { redactText } from './redaction.mjs';
import { selectOperationExecutionContext } from './operation-execution-context.mjs';
import { executeOperatorDecisionTool, OPERATOR_DECISION_TOOLS } from './operator-decision-tools.mjs';
import { executeWorkflowFollowThroughTool, WORKFLOW_FOLLOW_THROUGH_TOOLS } from './workflow-follow-through-tools.mjs';
import { executeTaskWorkflowWaitTool } from './task-workflow-wait-tools.mjs';
import { createCompletionEventSettings } from './completion-event-settings.mjs';
import { createNativeToolExecutor } from './native-tool-executor.mjs';
import { SHEET_PREFIX, REFERENCE_IMAGE_ATTACHMENT_PREFIX, OPERATOR_REFERENCE_IMAGE_ATTACHMENT_PREFIX } from './postgres-agent-reference-image-store.mjs';
import { searchAgentRunEvidence } from './run-evidence.mjs';
import { executeOutcomeTool } from './outcome-tools.mjs';
import { PROJECT_TOOLS, executeProjectTool } from './project-tools.mjs';
import { executeBrainTool } from './brain-tool-executor.mjs';
import { executeSpawnSubagentTool } from './subagent-spawn-execution.mjs';
import { listAgentPeers } from './agent-directory-tool.mjs';
import { GROUP_CHAT_TOOLS } from './group-chat-contract.mjs';
import { executeGroupChatTool } from './group-chat-tools.mjs';
import { sendAgentMessage } from './agent-chat-tool.mjs';
import { importantNotesTool, executeImportantNotesEdit } from './important-notes-tool.mjs';
import { executeToolsProfile, toolsProfileTools } from './agent-profile-tool.mjs';
import { createAgentScheduledJob, executeAgentScheduledJobTool } from './agent-scheduled-job-tool.mjs';
import { executeContinuityHandoffWriteTool, executeRollingContinuitySearchTool, executeSessionHandoffReadTool, executeWorkingMemoryRecordTool, executeWorkingMemorySearchTool } from './memory-tool-executor.mjs';
import { searchAgentSessionEvidence } from './session-search.mjs';
import { executeTaskBoardCreateTool, executeTaskBoardDeleteTool, executeTaskBoardListTool, executeTaskBoardReassignTool, executeTaskBoardUpdateTool } from './task-board-tool-executor.mjs';
import { compactToolReceipts } from './runtime-result-shapes.mjs';
import { persistMcpImages } from './mcp-image-content.mjs';
import { readAttachmentArtifact } from './attachment-store.mjs';
import { reviewProposalActions } from './action-safety.mjs';
import { invokeMcpTool } from './mcporter-adapter.mjs';
import { executeMcpTool } from './mcp-tool-executor.mjs';
import { activeModAgentProvider, executeModAgentTool } from './mod-agent-runtime.mjs';
import { executeForgeTool, forgeFailure } from './forge-agent-tools.mjs';
import { readReference, searchOtherDialogue } from './reference-read.mjs';
import { viewForgeArtifactReference } from './forge-artifact-reference.mjs';
import { protectToolOutput } from './protected-values.mjs';
import { inspectRuntimeContext } from './runtime-context-inspect.mjs';
import { executeSkillTool } from './skill-tool-executor.mjs';
import path from 'node:path';

function withExecutionProvenance(result, target, executionContext, toolCallId) {
  if (!result || typeof result !== 'object') return result;
  const parentRunId = executionContext?.parentRunId || null;
  return {
    ...result,
    execution: target?.kind === 'remote'
      ? { kind: 'remote', providerId: target.providerId, targetId: target.targetId, parentRunId, toolCallId: toolCallId || null, operationId: result.operationId || null }
      : { kind: 'local', parentRunId, toolCallId: toolCallId || null },
  };
}

export async function executeReviewedProposalActions({ conversationStore = null, actions = [], reviews = [], workspaceRoot = null, rootDir = null, dataRoot = null, sessionId = null, conversationId = null, agentId = null, agentRuntime = null, resolveAgentRuntime = null, runAgentReply = null, workingMemoryStore = null, executionPolicy = null, modelConfig = null, traceLogger = null, artifactPrefix = null, observedToolResults = [], executionContext = null, abortSignal = null, invokeMcp = invokeMcpTool, childRunner = null, onToolProgress = null, mcpSurface = 'model', onMcpAppResult = null } = {}) {
  abortSignal = abortSignal || executionContext?.abortSignal || null;
  // The execution context is authoritative; model arguments or a separately
  // supplied runtime must never replace a mod identity for the safety recheck.
  const modRuntime = executionContext?.agentRuntime?.agent?.modAgent
    ? executionContext.agentRuntime : agentRuntime?.agent?.modAgent ? agentRuntime : null;
  if (modRuntime) {
    if (!executionContext?.agentRuntime?.agent?.modAgent ||
        (agentRuntime && (agentRuntime.agentId !== modRuntime.agentId || agentRuntime.agent?.modAgent?.ownerModId !== modRuntime.agent.modAgent.ownerModId)) ||
        (agentId && agentId !== executionContext.agentId) ||
        (sessionId && sessionId !== executionContext.sessionId) ||
        (conversationId && conversationId !== executionContext.conversationId)) throw new Error('mod_agent_identity_mismatch');
    agentId = executionContext.agentId;
    sessionId = executionContext.sessionId;
    conversationId = executionContext.conversationId;
  } else if (actions.some(action => action.tool === 'reference_read' || action.tool === 'mcp_call' || action.tool === 'mod_agent_tool' ||
      (action.tool === 'shell_exec' && Object.keys(action.protectedBindings ?? {}).length))) {
    // Establish the same trusted tuple before invoking a potential issuer or consumer.
    for (const [key, value] of Object.entries({ agentId, sessionId, conversationId })) {
      const inherited = executionContext?.[key];
      if (value != null && inherited != null && value !== inherited) throw new Error('tool_caller_identity_mismatch');
    }
    agentId ??= executionContext?.agentId ?? null;
    sessionId ??= executionContext?.sessionId ?? null;
    conversationId ??= executionContext?.conversationId ?? null;
  } else agentId = agentId || executionContext?.agentId || null;
  const resolvedConversationId = conversationId ?? executionContext?.conversationId ?? null;
  // Agent home is the normal-chat default. Explicit internal/delegated
  // structural targets remain valid one-turn execution contexts; a model may
  // otherwise choose an absolute cwd for one shell_exec call.
  const executionRoot = executionContext?.target?.kind === 'filesystem'
    ? executionContext.target.root
    : executionContext?.workspaceRoot || workspaceRoot || rootDir || process.cwd();
  const toolResults = [];
  const skipped = [];
  const batchExecutionContext = executionContext;
  const batchExecutionRoot = executionRoot;

  // Validate the whole batch before dispatch: conflicting immutable IDs must
  // not partially execute, and identical repeats are one provider operation.
  const callsById = new Map();
  actions = actions.filter((action) => {
    if (!action.toolCallId) return true;
    const { index, ...operation } = action;
    const signature = JSON.stringify(Object.fromEntries(Object.entries(operation).sort(([a], [b]) => a.localeCompare(b))));
    if (!callsById.has(action.toolCallId)) { callsById.set(action.toolCallId, signature); return true; }
    if (callsById.get(action.toolCallId) !== signature) throw new Error('model_tool_call_conflict');
    return false;
  });

  for (const action of actions) {
    const resultStart = toolResults.length;
    const skippedStart = skipped.length;
    try {
    if (abortSignal?.aborted) {
      skipped.push({ index: action.index, tool: action.tool, toolCallId: action.toolCallId || null, status: 'cancelled' });
      continue;
    }
    let executionContext;
    try { executionContext = selectOperationExecutionContext(batchExecutionContext, action.executionTarget); }
    catch (error) {
      const reason = redactText(String(error.message)).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300);
      toolResults.push({ tool: action.tool, ok: false, error: reason.split(':')[0], reason, executionTarget: action.executionTarget });
      continue;
    }
    const executionRoot = action.executionTarget === undefined ? batchExecutionRoot : executionContext?.target?.root || executionContext?.workspaceRoot;
    const executeNativeTool = createNativeToolExecutor({ executionContext, executionRoot, rootDir, traceLogger, artifactPrefix, abortSignal, agentId, sessionId, resolvedConversationId });
    const suppliedReview = reviews.find((item) => item.index === action.index) || null;
    if (suppliedReview?.status !== 'allowed') {
      const status = suppliedReview?.status || 'unreviewed';
      skipped.push({ index: action.index, tool: action.tool, status, ...((suppliedReview?.blockers || []).length ? { blockers: suppliedReview.blockers } : {}) });
      continue;
    }
    // Recheck at the concrete executor boundary. Supplied allowed reviews are
    // useful receipts, but they are not trusted authority; a stale/forged
    // allowed review must not bypass operator hard blocks or parser errors.
    const executionReview = (await reviewProposalActions({ actions: [action], workspaceRoot: executionRoot, executionContext, signal: abortSignal, mcpSurface })).reviews[0];
    if (abortSignal?.aborted) {
      skipped.push({ index: action.index, tool: action.tool, toolCallId: action.toolCallId || null, status: 'cancelled' });
      continue;
    }
    if (executionReview?.status !== 'allowed') {
      skipped.push({ index: action.index, tool: action.tool, status: executionReview?.status || 'blocked', ...((executionReview?.blockers || []).length ? { blockers: executionReview.blockers } : {}) });
      continue;
    }
    if (modRuntime) {
      // An owner may disable an identity/capability while this turn is running.
      // Refresh if the trusted runtime supplies a resolver, never upgrading the
      // original turn's privileges. Missing/changed owners fail closed.
      let current = modRuntime;
      const resolveRuntime = executionContext?.resolveAgentRuntime;
      if (resolveRuntime) {
        try { current = await resolveRuntime(modRuntime.agentId); } catch { current = null; }
      }
      if (abortSignal?.aborted) {
        skipped.push({ index: action.index, tool: action.tool, toolCallId: action.toolCallId || null, status: 'cancelled' });
        continue;
      }
      const currentAgent = current?.agent;
      if (!currentAgent?.modAgent || current.agentId !== modRuntime.agentId || currentAgent.id !== modRuntime.agentId ||
          currentAgent.enabled === false || currentAgent.modAgent.ownerModId !== modRuntime.agent.modAgent.ownerModId ||
          !activeModAgentProvider(currentAgent)) {
        skipped.push({ index: action.index, tool: action.tool, status: 'blocked', blockers: ['mod_agent_unavailable'] });
        continue;
      }
      const currentReview = (await reviewProposalActions({ actions: [action], workspaceRoot: executionRoot,
        executionContext: { ...executionContext, agentId: current.agentId, agentRuntime: current }, signal: abortSignal, mcpSurface })).reviews[0];
      if (currentReview?.status !== 'allowed') {
        skipped.push({ index: action.index, tool: action.tool, status: 'blocked', blockers: currentReview?.blockers || ['mod_agent_tool_not_allowed'] });
        continue;
      }
    }
    await onToolProgress?.({ phase: 'start', action });
    if (action.tool === 'mod_agent_tool') {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null, modToolName: action.modToolName });
      let result;
      try {
        // Pass only trusted context and parsed fields: 'name' and 'arguments'
        // must never accidentally override the normalized mod fields.
        const mod = activeModAgentProvider(modRuntime?.agent);
        const output = await executeModAgentTool({ modToolName: action.modToolName, modToolArguments: action.modToolArguments }, {
          agentRuntime: modRuntime, agentId, sessionId, conversationId: resolvedConversationId,
          parentRunId: executionContext?.parentRunId || null, abortSignal,
        });
        const protectedOutput = protectToolOutput(output, { registry: executionContext?.protectedValues,
          managedIssuer: declaration => {
            if (!agentId || !(executionContext?.protectedValues instanceof Map) || !mod || typeof mod.host?.resolveProtectedReference !== 'function') return null;
            return { managed: true, reference: declaration.reference, version: declaration.version,
              providerId: `mod.${mod.id}`, toolName: action.modToolName, mod,
              caller: { agentId, sessionId, conversationId: resolvedConversationId },
              resolve: (reference, caller) => mod.host.resolveProtectedReference(action.modToolName, reference, caller) };
          },
        });
        const withheld = protectedOutput.protection.status === 'withheld';
        const isError = protectedOutput.safeOutput?.isError === true || protectedOutput.safeOutput?.ok === false;
        const imageResult = await persistMcpImages(protectedOutput.safeOutput, {
          agentWorkspaceRoot: executionContext?.agentWorkspaceRoot || workspaceRoot || rootDir,
          retentionDays: executionContext?.stores?.albdruck ? (await executionContext.stores.albdruck.readRetention()).attachmentDays : 30,
        });
        result = { tool: action.tool, modToolName: action.modToolName, ok: !withheld && !isError,
          // The native adapter currently forwards generic 'output' only when it
          // is text (MCP is separately specialized). Serialize the protected
          // object so notebook/inventory results reach the next model turn.
          output: imageResult.output == null ? null : typeof imageResult.output === 'string' ? imageResult.output : JSON.stringify(imageResult.output), protection: protectedOutput.protection,
          ...(imageResult.attachments.length ? { attachments: imageResult.attachments } : {}),
          ...(withheld ? { error: 'mod_sensitive_response_withheld' } : isError ? { error: 'mod_agent_tool_failed' } : {}),
          ...(protectedOutput.protectedValues.length ? { protectedValues: protectedOutput.protectedValues } : {}),
        };
      } catch (error) {
        // Mod error text may contain secrets, including schema validation errors.
        result = { tool: action.tool, modToolName: action.modToolName, ok: false,
          error: error?.code === 'mod_agent_unavailable' ? 'mod_agent_unavailable' : 'mod_agent_tool_failed' };
      }
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, toolCallId: action.toolCallId || null,
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}),
        modToolName: action.modToolName, ok: result.ok, error: result.error || null });
      continue;
    }

    if (['shell_exec', 'files_read', 'files_list', 'files_find', 'files_inspect', 'files_search', 'files_write', 'files_edit', 'files_patch', 'git_status', 'git_diff'].includes(action.tool)) {
      const { result, finishTrace } = await executeNativeTool(action, { observedToolResults: [...observedToolResults, ...toolResults] });
      toolResults.push(result);
      await finishTrace?.();
      continue;
    }

    if (action.tool === 'scheduled_jobs_create') {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null });
      const result = await createAgentScheduledJob({ action, agentId, sessionId, groupChannelContext: executionContext?.groupChannelContext, store: executionContext?.stores?.scheduledJobs });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, jobId: result.job?.id || null, error: result.error || null });
      continue;
    }
    if (['scheduled_jobs_list', 'scheduled_jobs_read', 'scheduled_jobs_update', 'scheduled_jobs_delete', 'scheduled_job_runs', 'scheduled_jobs_run_now'].includes(action.tool)) {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null, jobId: action.jobId || null });
      const result = await executeAgentScheduledJobTool({ action, agentId, sessionId, store: executionContext?.stores?.scheduledJobs, rootDir, stores: executionContext?.stores, resolveAgentRuntime: resolveAgentRuntime || executionContext?.resolveAgentRuntime });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, jobId: result.job?.id || action.jobId || null, error: result.error || null });
      continue;
    }

    if (action.tool === 'attachment_view') {
      const attachmentId = action.attachmentId;
      const agentWorkspaceRoot = executionContext?.agentWorkspaceRoot || workspaceRoot || rootDir;
      const started = await traceLogger?.toolStart?.({ tool: 'attachment_view', attachmentId, toolCallId: action.toolCallId || null });
      let result;
      try {
        const forgeReference = typeof attachmentId === 'string' && /^\[?forge:/i.test(attachmentId)
          ? await viewForgeArtifactReference(attachmentId) : null;
        let loadLegacyMetadata = null;
        const attachmentSessionId = sessionId || executionContext?.sessionId;
        const attachmentConversationStore = executionContext?.conversationStore || executionContext?.stores?.conversations || conversationStore;
        if (!forgeReference && !attachmentId?.startsWith(OPERATOR_REFERENCE_IMAGE_ATTACHMENT_PREFIX) && !(attachmentId?.startsWith(REFERENCE_IMAGE_ATTACHMENT_PREFIX) || attachmentId?.startsWith(SHEET_PREFIX))
          && agentId && attachmentSessionId && attachmentConversationStore?.exportTranscript) {
          // Legacy byte artifacts predate MIME companions. Recover only saved
          // metadata in this admitted agent/session, never tool-supplied MIME.
          loadLegacyMetadata = async () => {
            const transcript = await attachmentConversationStore.exportTranscript({ agentId, sessionId: attachmentSessionId });
            const entries = (transcript?.entries || []).filter(entry => entry?.metadata?.lane !== 'side_question');
            return entries.flatMap(entry => entry?.metadata?.attachments || []).find(item => item?.artifactPath === attachmentId) || {};
          };
        }
        // Legacy metadata need not exist on disk. After an era switch a
        // path alone cannot prove a private upload belongs to the active era.
        if (loadLegacyMetadata && !executionContext?.groupAttachments &&
            await attachmentConversationStore.eraRanges?.(agentId) != null &&
            (await loadLegacyMetadata()).artifactPath !== attachmentId) throw new Error('attachment_not_found');
        const attachment = forgeReference ? forgeReference.attachment
          : attachmentId?.startsWith(OPERATOR_REFERENCE_IMAGE_ATTACHMENT_PREFIX)
          ? await executionContext?.stores?.referenceImages?.viewOperator(attachmentId)
          : (attachmentId?.startsWith(REFERENCE_IMAGE_ATTACHMENT_PREFIX) || attachmentId?.startsWith(SHEET_PREFIX))
          ? await (executionContext?.stores?.referenceImages?.viewShared
            ? executionContext.stores.referenceImages.viewShared(attachmentId)
            : executionContext?.stores?.referenceImages?.view(agentId || executionContext?.agentId, attachmentId))
          : executionContext?.groupAttachments
          ? await executionContext.groupAttachments.read(attachmentId)
          : await readAttachmentArtifact({ agentWorkspaceRoot, artifactPath: attachmentId, loadLegacyMetadata });
        result = forgeReference && !forgeReference.ok
          ? { tool: 'attachment_view', ok: false, attachmentId, error: forgeReference.error }
          : attachment
          ? { tool: 'attachment_view', ok: true, attachmentId, attachment }
          : { tool: 'attachment_view', ok: false, attachmentId, error: 'attachment_not_found' };
      } catch (error) {
        result = { tool: 'attachment_view', ok: false, attachmentId, error: attachmentId?.startsWith(OPERATOR_REFERENCE_IMAGE_ATTACHMENT_PREFIX)
          ? error?.statusCode === 404 ? 'operator_reference_image_not_found' : 'operator_reference_image_unavailable'
          : (attachmentId?.startsWith(REFERENCE_IMAGE_ATTACHMENT_PREFIX) || attachmentId?.startsWith(SHEET_PREFIX))
          ? error?.statusCode === 404 ? 'agent_reference_image_not_found' : 'agent_reference_image_unavailable'
          : String(error?.message || error) };
      }
      toolResults.push(withExecutionProvenance(result, { kind: 'local' }, executionContext, action.toolCallId));
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({
        tool: 'attachment_view',
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}),
        toolCallId: action.toolCallId || null,
        attachmentId,
        ok: result.ok,
        type: result.attachment?.type || null,
        error: result.error || null,
      });
      continue;
    }

    if (action.tool === 'list_skills' || action.tool === 'load_skill') {
      const { result, finishTrace } = await executeSkillTool({
        action,
        skillsWorkspace: executionContext?.agentWorkspaceRoot ? path.dirname(executionContext.agentWorkspaceRoot) : executionRoot,
        agentId: agentId || executionContext?.agentId,
        agentRuntime: agentRuntime || executionContext?.agentRuntime || null,
        overrides: executionContext?.skillOverrides || {},
        skillStore: executionContext?.stores?.skills || null,
        traceLogger,
      });
      toolResults.push(result);
      await finishTrace();
      continue;
    }

    if (action.tool && action.tool.startsWith('forge_')) {
      let result;
      try {
        const args = action.tool === 'forge_create_job'
          ? { mode: action.forgeMode, connectionId: action.forgeConnectionId || action.connectionId, modelId: action.forgeModelId || action.modelId, prompt: action.forgePrompt || action.prompt, idempotencyKey: action.forgeIdempotencyKey || action.idempotencyKey, useAgentReferenceImage: action.useAgentReferenceImage, useOperatorReferenceImage: action.useOperatorReferenceImage, referenceAgentIds: action.referenceAgentIds, referenceAttachmentIds: action.referenceAttachmentIds, referenceArtifacts: action.referenceArtifacts, imageOptions: action.imageOptions, videoOptions: action.videoOptions }
          : action.tool === 'forge_list_gallery_folders' ? { name: action.galleryName }
          : action.tool === 'forge_list_gallery_images' ? { folderId: action.galleryFolderId }
          : action.tool === 'forge_move_gallery_image' ? { jobId: action.jobId, artifactId: action.artifactId, folderId: action.galleryFolderId }
          : action.tool === 'forge_inspect_job' ? { jobId: action.jobId }
          : action.tool === 'forge_attach_artifact' ? { jobId: action.jobId, artifactId: action.artifactId } : {};
        result = await executeForgeTool(action.tool, args, { groupAttachments: executionContext?.groupAttachments, agentId, sessionId: sessionId || executionContext?.sessionId, conversationId: resolvedConversationId, runId: executionContext?.parentRunId || traceLogger?.runId || null, signal: abortSignal });
      } catch (error) { result = forgeFailure(error); }
      toolResults.push({ tool: action.tool, ...result });
      continue;
    }

    if (['mcp_providers', 'mcp_capabilities', 'mcp_call'].includes(action.tool)) {
      const { result, finishTrace, mcpAppResult } = await executeMcpTool({ action, modelConfig, executionContext, agentId, sessionId, conversationId, resolvedConversationId, workspaceRoot, rootDir, abortSignal, traceLogger, invokeMcp, surface: mcpSurface });
      toolResults.push(result);
      await finishTrace?.();
      if (mcpAppResult) onMcpAppResult?.(mcpAppResult);
      continue;
    }

    if (action.tool === 'runtime_context_inspect') {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null, section: action.contextSection });
      const result = await inspectRuntimeContext({ section: action.contextSection, cursor: action.cursor, limit: action.limit ?? 24, executionContext, agentRuntime,
        agentId: executionContext?.agentId || agentId, sessionId: executionContext?.sessionId || sessionId,
        conversationStore: executionContext?.conversationStore || executionContext?.stores?.conversations || conversationStore, signal: abortSignal });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, toolCallId: action.toolCallId || null,
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, error: result.error || null });
      continue;
    }

    if (action.tool === 'verify_outcome') {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null });
      const result = await executeOutcomeTool(action.outcomeArguments, { signal: abortSignal || undefined });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, toolCallId: action.toolCallId || null,
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok,
        outcomeStatus: result.outcomeCheck?.status || null, error: result.error || null });
      continue;
    }

    if (action.tool === 'reference_read') {
      const call = { tool: action.tool, toolCallId: action.toolCallId || null };
      const started = await traceLogger?.toolStart?.(call);
      const result = await readReference(action.reference, executionContext, abortSignal);
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ ...call, activityId: started?.payload?.activityId,
        ok: result.ok, kind: result.kind, error: result.error });
      continue;
    }

    if (action.tool === 'run_evidence_read') {
      const call = { tool: action.tool, toolCallId: action.toolCallId || null };
      const started = await traceLogger?.toolStart?.(call);
      const result = await readRetainedEvidence(action.evidenceArguments, executionContext, abortSignal);
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ ...call, activityId: started?.payload?.activityId,
        ok: result.ok, status: result.status, error: result.error });
      continue;
    }

    if (action.tool === 'run_evidence_search') {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, query: action.query });
      const result = await searchAgentRunEvidence({ conversationStore: conversationStore || executionContext?.conversationStore || executionContext?.stores?.conversations, agentId: agentId || executionContext?.agentId, sessionId: sessionId || executionContext?.sessionId, query: action.query, limit: action.limit });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, toolCallId: action.toolCallId || null, ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, resultCount: result.count, error: result.error || null });
      continue;
    }

    if (action.tool === 'session_search') {
      const started = await traceLogger?.toolStart?.({ tool: 'session_search', toolCallId: action.toolCallId || null, query: action.query, scope: action.sessionScope });
      let result;
      try { result = action.sourceAgentId != null && action.sourceAgentId !== executionContext?.agentId
        ? await searchOtherDialogue(action, executionContext, abortSignal)
        : await searchAgentSessionEvidence({
        toolSchemas: executionContext?.toolSchemas,
        conversationStore: conversationStore || executionContext?.conversationStore || executionContext?.stores?.conversations,
        continuityStore: executionContext?.stores?.continuity,
        rootDir: executionContext?.agentWorkspaceRoot || rootDir,
        additionalRootDirs: [dataRoot || executionContext?.dataRoot].filter(Boolean),
        dataRoot: executionContext?.agentDataRoot || dataRoot,
        agentId: agentId || executionContext?.agentId,
        sessionId: sessionId || executionContext?.sessionId || 'default',
        query: action.query,
        scope: action.sessionScope,
        limit: action.limit,
        since: action.since, until: action.until, sourceId: action.sourceId,
        sourceSessionId: action.sourceSessionId, neighborCount: action.neighborCount,
        signal: abortSignal, deadline: executionContext?.deadline,
      }); } catch(error) {
        abortSignal?.throwIfAborted();
        const preparing = error?.code === 'session_recall_not_ready';
        const timeout = error?.code === 'archive_query_timeout';
        // A failed read is not a negative search result or a provider failure.
        // Never put raw database exceptions into the model continuation.
        result = { ok: false, tool: 'session_search', origin: 'tool',
          error: preparing || timeout ? error.code : 'session_search_failed',
          retryable: preparing || timeout, query: action.query, scope: action.sessionScope,
          ...(preparing ? { readiness: error.readiness, results: [], count: 0 } : {}),
          ...(timeout ? { summary: 'Search timed out. Narrow the query or date range before retrying.' } : {}),
        };
      }
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({
        tool: 'session_search', toolCallId: action.toolCallId || null,
        ...(!result.ok ? { error: result.error, origin: result.origin, retryable: result.retryable } : {}),
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}),
        ok: result.ok,
        query: result.query,
        scope: result.scope,
        resultCount: result.count,
      });
      continue;
    }

    if (action.tool?.startsWith('brain_')) {
      const started = await traceLogger?.toolStart?.({ tool: action.tool });
      const result = await executeBrainTool({tool:action.tool, arguments:{...action,id:action.brainId}, agentId,store:executionContext?.stores?.brains});
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, toolCallId: action.toolCallId || null, ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, error: result.error || null });
      continue;
    }
    if (action.tool === 'memory_working_search') {
      const started = await traceLogger?.toolStart?.({ tool: 'memory_working_search', query: action.query, project: action.project || null });
      const result = await executeWorkingMemorySearchTool({ sessionId, conversationId: resolvedConversationId || executionContext?.sessionId, resetGeneration: executionContext?.resetGeneration, arguments: { query: action.query, project: action.project, limit: action.limit }, agentId, continuityScope: executionContext?.continuityScope, store: workingMemoryStore || executionContext?.stores?.workingMemory });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'memory_working_search', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, query: result.query, project: result.project, resultCount: result.resultCount ?? 0, error: result.error || null });
      continue;
    }

    if (action.tool === 'memory_rolling_search') {
      const started = await traceLogger?.toolStart?.({ tool: 'memory_rolling_search', query: action.query, project: action.project || null });
      const result = await executeRollingContinuitySearchTool({ arguments: { query: action.query, project: action.project, limit: action.limit }, agentId, continuityScope: executionContext?.continuityScope, store: workingMemoryStore || executionContext?.stores?.workingMemory });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'memory_rolling_search', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, query: result.query, project: result.project, resultCount: result.resultCount ?? 0, error: result.error || null });
      continue;
    }

    if (action.tool === 'memory_working_write') {
      const started = await traceLogger?.toolStart?.({ tool: 'memory_working_write', project: action.project, kind: action.memoryKind });
      const result = await executeWorkingMemoryRecordTool({ resetGeneration: executionContext?.resetGeneration, arguments: { recordId: action.recordId, project: action.project, kind: action.memoryKind, state: action.state, title: action.title, content: action.content, sourceRefs: action.sourceRefs }, agentId, sessionId, conversationId: resolvedConversationId || executionContext?.sessionId, continuityScope: executionContext?.continuityScope, store: workingMemoryStore || executionContext?.stores?.workingMemory });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'memory_working_write', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, record: result.record || null, error: result.error || null });
      continue;
    }

    if (action.tool === 'session_read_handoff') {
      const started = await traceLogger?.toolStart?.({ tool: 'session_read_handoff' });
      const result = await executeSessionHandoffReadTool({ agentId, sessionId: sessionId || executionContext?.sessionId || 'default', store: executionContext?.stores?.continuity });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'session_read_handoff', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, found: Boolean(result.handoff), error: result.error || null });
      continue;
    }

    if (action.tool === 'session_write_handoff') {
      const started = await traceLogger?.toolStart?.({ tool: 'session_write_handoff' });
      const result = await executeContinuityHandoffWriteTool({ arguments: { title: action.title, content: action.content, sourceRefs: action.sourceRefs }, agentId, sessionId, runId: traceLogger?.runId || null, store: executionContext?.stores?.continuity });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'session_write_handoff', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, handoff: result.handoff || null, error: result.error || null });
      continue;
    }

    if (OPERATOR_DECISION_TOOLS.includes(action.tool)) {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null });
      const result = await executeOperatorDecisionTool({tool:action.tool,args:action.decisionArguments,agentId,context:executionContext});
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({tool:action.tool,toolCallId:action.toolCallId || null,
        activityId:started?.payload?.activityId,ok:result.ok,decisionId:result.decision?.id,error:result.error || null});
      continue;
    }
    if (WORKFLOW_FOLLOW_THROUGH_TOOLS.includes(action.tool)) {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null });
      const settings = executionContext?.stores?.completionEventSettings;
      const result = await executeWorkflowFollowThroughTool({ tool: action.tool, args: action.workflowWaitArguments,
        agentId, context: executionContext, receiverSettings: settings && createCompletionEventSettings({ store: settings }) });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, toolCallId: action.toolCallId || null,
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, waitId: result.wait?.id || null, error: result.error || null });
      continue;
    }

    if (['tasks_wait_for_workflow', 'tasks_list_workflow_waits'].includes(action.tool)) {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, taskId: action.workflowWaitArguments?.taskId, toolCallId: action.toolCallId || null });
      const result = await executeTaskWorkflowWaitTool({ tool: action.tool, arguments: action.workflowWaitArguments,
        agentId, sessionId: sessionId || executionContext?.sessionId, runId: traceLogger?.runId || executionContext?.parentRunId,
        store: executionContext?.stores?.taskWorkflowWaits, tasks: executionContext?.stores?.tasks,
        receiverSettings: executionContext?.stores?.completionEventSettings ? createCompletionEventSettings({store:executionContext.stores.completionEventSettings}) : null });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({tool:action.tool, toolCallId:action.toolCallId || null, ...(started?.payload?.activityId ? {activityId:started.payload.activityId} : {}),ok:result.ok,waitId:result.wait?.id || null,error:result.error || null});
      continue;
    }

    if (PROJECT_TOOLS.includes(action.tool)) {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null, projectId: action.projectArguments?.projectId || null });
      const result = await executeProjectTool({ tool: action.tool, arguments: action.projectArguments, store: executionContext?.stores?.tasks });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, toolCallId: action.toolCallId || null,
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok,
        ...(result.project ? { project: result.project } : {}), ...(result.resultCount !== undefined ? { resultCount: result.resultCount } : {}), error: result.error || null });
      continue;
    }

    if (action.tool === 'tasks_list') {
      const started = await traceLogger?.toolStart?.({ tool: 'tasks_list', projectId: action.project || null });
      const result = await executeTaskBoardListTool({ arguments: { projectId: action.project, status: action.status, priority: action.priority, assignedAgentId: action.assignedAgentId }, store: executionContext?.stores?.tasks });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'tasks_list', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, resultCount: result.resultCount, error: result.error || null });
      continue;
    }
    if (action.tool === 'tasks_create') {
      const started = await traceLogger?.toolStart?.({ tool: 'tasks_create', projectId: action.project || null });
      const result = await executeTaskBoardCreateTool({ focusScope: executionContext?.taskCheckout?.autoScope, arguments: { projectId: action.project, title: action.title, ...(action.description === null ? {} : { description: action.description }), ...(action.status === null ? {} : { status: action.status }), ...(action.priority === null ? {} : { priority: action.priority }), ...(action.metadata === null ? {} : { metadata: action.metadata }), prerequisiteTaskId: action.prerequisiteTaskId, ...(action.assignedAgentId === null ? {} : { assignedAgentId: action.assignedAgentId }) }, agentId, sessionId, runId: traceLogger?.runId || null, store: executionContext?.stores?.tasks });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'tasks_create', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, task: result.task || null, error: result.error || null });
      continue;
    }
    if (action.tool === 'tasks_update') {
      const started = await traceLogger?.toolStart?.({ tool: 'tasks_update', taskId: action.taskId });
      const result = await executeTaskBoardUpdateTool({ focusScope: executionContext?.taskCheckout?.autoScope, arguments: { checkout: action.checkout, taskId: action.taskId, ...(action.title === null ? {} : { title: action.title }), ...(action.description === null ? {} : { description: action.description }), ...(action.status === null ? {} : { status: action.status }), ...(action.priority === null ? {} : { priority: action.priority }), ...(action.metadata === null ? {} : { metadata: action.metadata }), prerequisiteTaskId: action.prerequisiteTaskId, ...(action.assignedAgentId === null ? {} : { assignedAgentId: action.assignedAgentId }) }, agentId, sessionId, runId: traceLogger?.runId || null, store: executionContext?.stores?.tasks });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'tasks_update', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, task: result.task || null, error: result.error || null });
      continue;
    }

    if (action.tool === 'tasks_assign') {
      const started = await traceLogger?.toolStart?.({ tool: 'tasks_assign', taskId: action.taskId, assignedAgentId: action.assignedAgentId });
      const result = await executeTaskBoardReassignTool({ arguments: { taskId: action.taskId, assignedAgentId: action.assignedAgentId }, agentId, sessionId, runId: traceLogger?.runId || null, store: executionContext?.stores?.tasks });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'tasks_assign', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, task: result.task || null, error: result.error || null });
      continue;
    }
    if (action.tool === 'tasks_delete') {
      const started = await traceLogger?.toolStart?.({ tool: 'tasks_delete', taskId: action.taskId });
      const result = await executeTaskBoardDeleteTool({ arguments: { taskId: action.taskId }, agentId, sessionId, runId: traceLogger?.runId || null, store: executionContext?.stores?.tasks });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'tasks_delete', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, task: result.task || null, error: result.error || null });
      continue;
    }
    if (action.tool === importantNotesTool) {
      const started = await traceLogger?.toolStart?.({ tool: importantNotesTool, toolCallId: action.toolCallId });
      const result = await executeImportantNotesEdit(action, executionContext);
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ ...result, activityId: started?.payload?.activityId });
      continue;
    }
    if (toolsProfileTools.includes(action.tool)) {
      const { tool } = action;
      const started = await traceLogger?.toolStart?.({ tool, agentId, toolCallId: action.toolCallId });
      const result = await executeToolsProfile({ tool, args: action.profileToolsArguments, agentId, store: executionContext?.stores?.profiles });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool, toolCallId: action.toolCallId,
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, agentId: agentId || null,
        status: result.status || null, document: result.document || null, error: result.error || null });
      continue;
    }

    if (GROUP_CHAT_TOOLS.includes(action.tool)) {
      const started = await traceLogger?.toolStart?.({ tool: action.tool, toolCallId: action.toolCallId || null });
      const result = await executeGroupChatTool({ action, agentId, groupChannelContext: executionContext?.groupChannelContext, sessionId: sessionId || executionContext?.sessionId,
        stores: executionContext?.stores, rootDir, resolveAgentRuntime: executionContext?.resolveAgentRuntime || resolveAgentRuntime,
        runId: traceLogger?.runId || executionContext?.parentRunId, abortSignal });
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: action.tool, toolCallId: action.toolCallId || null,
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok,
        channelId: result.channelId || result.channel?.id || null, error: result.error || null });
      continue;
    }

    if (action.tool === 'agents_list') {
      const started = await traceLogger?.toolStart?.({ tool: 'agents_list', toolCallId: action.toolCallId || null });
      let result;
      try {
        result = await listAgentPeers({ store: executionContext?.stores?.agents, query: action.query, includeDisabled: action.includeDisabled, cursor: action.cursor, limit: action.limit ?? undefined });
      } catch (error) {
        result = { tool: 'agents_list', ok: false, error: error?.message || String(error) };
      }
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'agents_list', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, resultCount: result.resultCount, error: result.error || null });
      continue;
    }

    if (action.tool === 'agent_send_message') {
      const started = await traceLogger?.toolStart?.({ tool: 'agent_send_message', toolCallId: action.toolCallId || null, recipientAgentId: action.recipientAgentId, targetSessionId: action.targetSessionId || null, messageMode: action.messageMode || 'request_reply' });
      let result;
      try {
        // Resolve only after toolStart's observer opens the sender's tool span.
        // This is internal transport context, never authority from action/content.
        const parentTraceContext = executionContext?.telemetry?.traceContextForTool?.(traceLogger?.runId || executionContext?.parentRunId, started?.payload?.activityId || action.toolCallId) || executionContext?.traceContext || null;
        result = await sendAgentMessage({ conversationStore: conversationStore || executionContext?.conversationStore || executionContext?.stores?.conversations, senderRuntime: agentRuntime || executionContext?.agentRuntime, resolveRecipientRuntime: resolveAgentRuntime || executionContext?.resolveAgentRuntime, runRecipientReply: runAgentReply || executionContext?.runAgentReply, recipientAgentId: action.recipientAgentId, targetSessionId: action.targetSessionId, replyTo: executionContext?.agentMessageReplyTo, citationEntryIds: action.citationEntryIds, content: action.content, messageMode: action.messageMode || 'request_reply', runId: traceLogger?.runId || null, sourceSessionId: sessionId || executionContext?.sessionId, parentTraceContext, abortSignal, onAddressedParticipant: executionContext?.sharedContextContinuation?.addressed, groupChannelContext: executionContext?.groupChannelContext, groupSessionRoot: executionContext?.stores?.scheduledJobs?.rootDir });
      } catch (error) {
        result = { tool: 'agent_send_message', ok: false, recipientAgentId: action.recipientAgentId || null, targetSessionId: action.targetSessionId || null, error: error?.message || String(error), autoExecuted: false };
      }
      toolResults.push(result);
      await (traceLogger?.toolEnd || traceLogger?.tool)?.({
        tool: 'agent_send_message',
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}),
        ok: result.ok,
        senderAgentId: result.senderAgentId || agentRuntime?.agentId || executionContext?.agentRuntime?.agentId || null,
        recipientAgentId: result.recipientAgentId || action.recipientAgentId || null,
        sourceSessionId: result.sourceSessionId || sessionId || executionContext?.sessionId || null,
        targetSessionId: result.targetSessionId || action.targetSessionId || null,
        sourceEntryId: result.sourceEntryId || null,
        recipientEntryId: result.recipientEntryId || null,
        mirroredReplyEntryId: result.reply?.entryId || null,
        recipientReplyEntryId: result.reply?.recipientReplyEntryId || null,
        messageMode: result.messageMode || action.messageMode || 'request_reply',
        autoExecuted: false,
        error: result.error || result.reply?.error || null,
      });
      continue;
    }

    if (action.tool === 'spawn_subagent') {
      const started = await traceLogger?.toolStart?.({ tool: 'spawn_subagent', harness: action.harness || null, label: action.label || null, task: action.task || action.purpose || action.reason || null, model: action.model || null, modelProfile: action.modelProfile || null, target: action.target || null });
      let result;
      try {
        result = await executeSpawnSubagentTool({
          childRunner,
          arguments: {
            task: action.task || action.purpose || action.reason,
            label: action.label,
            harness: action.harness,
            model: action.model,
            modelProfile: action.modelProfile,
            timeoutMs: action.timeoutMs,
            target: action.target,
            activityId: started?.payload?.activityId || null,
          },
          executionContext,
          abortSignal,
          rootDir,
          dataRoot,
          sessionId,
          conversationId: resolvedConversationId,
          runId: traceLogger?.runId || null,
          traceLogger,
          modelConfig,
          executionPolicy,
        });
      } catch (error) {
        const code = String(error?.code || error?.message || 'subagent_dispatch_failed').split(':')[0];
        result = { tool: 'spawn_subagent', ok: false, spawned: false, status: 'failed', task: action.task || action.purpose || action.reason || null, target: action.target || null, blockers: [`subagent_dispatch_failed:${code}`], warnings: [], evidence: [], summary: `Minion dispatch failed (${code}).`, record: null };
        await (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'spawn_subagent', ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: false, status: 'failed', blockers: result.blockers });
      }
      toolResults.push(result);
      // The subagent executor emits the matching result with this activity ID;
      // it owns the child-process lifecycle and must close the live row.
      continue;
    }

    skipped.push({ index: action.index, tool: action.tool, status: 'unsupported_executor_tool' });
    } finally {
      for (let i = resultStart; i < toolResults.length; i += 1) {
        toolResults[i] = { ...toolResults[i], toolCallId: action.toolCallId || null };
      }
      if (onToolProgress) await onToolProgress({ phase: 'result', action,
        result: toolResults[resultStart], skipped: skipped[skippedStart] });
    }
  }

  // Raw results remain local to this executor while an action is running.
  // The returned execution state is deliberately receipt-only.
  return {
    executed: toolResults.length,
    skipped,
    // Native provider continuations need the original result only long enough
    // to serialize its call-ID-paired tool message. Durable/runtime receipts
    // stay compact and never become a second prompt-evidence clipboard.
    nativeToolResults: toolResults,
    toolResults: compactToolReceipts(toolResults).map((receipt, index) => {
      const original = toolResults[index];
      return { ...receipt,
        ...(original.execution?.executionTargetId ? { execution: { ...receipt.execution, executionTargetId: original.execution.executionTargetId, workspaceRoot: original.execution.workspaceRoot } } : {}),
        ...(original.executionTarget !== undefined ? { executionTarget: original.executionTarget, reason: original.reason } : {}),
      };
    }),
  };
}
