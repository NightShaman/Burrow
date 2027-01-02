import { FILE_MUTATIONS } from './workspace-tool-capabilities.mjs';
import { assistantHistorySuffix } from './provider-turn-replay.mjs';
import { requireAgentId } from './config.mjs';
import { mcpAppActivity, mcpAppDescriptor } from './mcp-app-protocol.mjs';
import { sanitizeProviderMessage } from './model-failure.mjs';
import { chatResultMetadata, TIME_BUDGET_MESSAGE } from './chat-result-metadata.mjs';
import { toolActivityPresentation } from './tool-activity-labels.mjs';
import { appendRuntimeActivity, appendRuntimeSessionEntry, appendRuntimeSessionTurn } from './runtime-session-writer.mjs';
import { appendValidatedRuntimeReceipt, validateRuntimeInvariantsBeforeSideEffects } from './runtime-receipt-finalizer.mjs';
import { buildOutcome, skippedActionsFromChatToolLoop, summarizeToolResults } from './runtime-result-shapes.mjs';
import { boundedRedactedValue, redactStructuredJsonText } from './redaction.mjs';
import { completionEvidence } from './completion-addendum.mjs';
import { deriveRunEvidence, persistRunEvidence } from './run-evidence.mjs';
import { buildExecutionDigest } from './execution-digest.mjs';
import { persistGeneratedArtifact } from './generated-artifact-store.mjs';
import { projectModelFailure, projectModelRecoveryMetadata } from './model-recovery-projection.mjs';
import { retainedStreamMetadata } from './streamed-answer-retention.mjs';

const PERSISTED_CHAT_LOOP_ITERATIONS = 96;

function compactPersistedToolCalls(toolCalls = []) {
  return (Array.isArray(toolCalls) ? toolCalls : []).slice(0, 32).map((call, index) => ({
    id: String(call?.id || `tool-call-${index}`).slice(0, 256),
    name: call?.name ? String(call.name).slice(0, 256) : null,
    arguments: boundedRedactedValue(call?.arguments || {}, {
      maxChars: 8_000,
      maxStringChars: 2_000,
      maxDepth: 6,
      maxItems: 24,
      maxKeys: 40,
    }),
  }));
}

export function compactChatToolLoop(loop = null) {
  if (!loop) return { enabled: false, iterations: [], tools: [] };
  return {
    enabled: Boolean(loop.enabled),
    iterations: (loop.iterations || []).slice(-PERSISTED_CHAT_LOOP_ITERATIONS).map((iteration) => ({
      iteration: iteration.iteration,
      toolCalls: compactPersistedToolCalls(iteration.toolCalls),
      executed: iteration.proposalExecution?.executed ?? 0,
      skipped: boundedRedactedValue(iteration.proposalExecution?.skipped || [], { maxChars: 8_000, maxStringChars: 1_000, maxDepth: 5, maxItems: 40, maxKeys: 30 }),
      tools: summarizeToolResults(iteration.proposalExecution?.toolResults || []),
    })),
    tools: summarizeToolResults(loop.toolResults || []),
    consequences: loop.consequences || null,
    omittedToolResults: loop.omittedToolResults || 0,
    truncated: Boolean(loop.truncated),
    omittedIterations: Number(loop.omittedIterations || 0) + Math.max(0, (loop.iterations || []).length - PERSISTED_CHAT_LOOP_ITERATIONS),
  };
}

function activityLabel(result = {}) {
  const tool = String(result.tool || '').trim();
  if (tool === 'mcp_call' || tool === 'mod_agent_tool' || tool === 'load_skill') return toolActivityPresentation(result).label;
  const filePath = String(result.filePath || result.path || '').trim();
  const command = String(result.command || '').trim();
  if (tool === 'files_read' && filePath) return `Reading ${filePath.split('/').pop()}`;
  if (FILE_MUTATIONS.includes(tool) && filePath) return `Updating ${filePath.split('/').pop()}`;
  if (tool === 'files_list') return 'Listing files';
  if (tool === 'files_find') return 'Finding files';
  if (tool === 'files_inspect') return 'Checking path';
  if (tool === 'files_search') return 'Searching files';
  if (tool === 'git_status') return 'Checking repository';
  if (tool === 'git_diff') return 'Reviewing changes';
  if (tool === 'shell_exec' && /\bgit\s+diff\b/i.test(command)) return 'Reviewing changes';
  if (tool === 'shell_exec' && /\bgit\s+(?:status|log|branch)\b/i.test(command)) return 'Checking repository';
  if (tool === 'shell_exec' && /(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:check|test|lint|build)|\b(?:check|test|lint|build)\b/i.test(command)) return 'Running checks';
  if (tool === 'shell_exec' && /\b(?:ls|find|rg|grep)\b/i.test(command)) return 'Inspecting files';
  if (tool === 'shell_exec') return 'Running a task';
  if (tool === 'mcp_call') return result.mcpToolName ? `MCP ${result.mcpToolName}` : 'MCP call';
  if (tool === 'spawn_subagent') return result.label || result.summary || 'Running minion';
  return tool.split(/[-_]/).filter(Boolean).map((part) => part[0]?.toUpperCase() + part.slice(1)).join(' ') || 'Working';
}

function activityDetail(result = {}) {
  if (result.tool === 'mcp_call' || result.tool === 'mod_agent_tool' || result.tool === 'load_skill') return toolActivityPresentation(result).detail || '';
  return String(result.filePath || result.path || result.dirPath || result.command || result.error || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function activityGroupKey(result = {}) {
  const tool = String(result.tool || '').trim();
  const target = String(result.filePath || result.path || result.dirPath || result.cwd || result.command || result.mcpToolName || '').replace(/\s+/g, ' ').trim();
  if (tool === 'mcp_call') return `${tool}|${result.provider || ''}|${result.mcpToolName || ''}`;
  if (tool === 'mod_agent_tool') return `${tool}|${result.modToolName || ''}`;
  if (tool === 'load_skill') return `${tool}|${result.skill?.id || result.skillId || ''}`;
  return `${tool}|${target || activityDetail(result)}`;
}

function groupedActivityDetail(detail, count) {
  const compact = String(detail || '').slice(0, 160);
  if (count <= 1) return compact;
  const prefix = `${count} calls`;
  return compact ? `${prefix} · ${compact}` : prefix;
}

export function chatToolActivity(loop = null, runId = null) {
  const tools = summarizeToolResults(loop?.toolResults || []);
  const groups = new Map();
  for (const result of tools) {
    const label = activityLabel(result);
    const detail = activityDetail(result);
    // MCP diagnostic is a dedicated, already-sanitized adapter field. Never
    // inspect output/content or free-form MCP/mod/skill error payloads here.
    const errorDetail = result.ok !== false ? undefined
      : result.tool === 'mcp_call' ? sanitizeProviderMessage(result.diagnostic)
        : ['mod_agent_tool', 'load_skill'].includes(result.tool) ? undefined
          : sanitizeProviderMessage(result.error);
    const status = result.ok === false ? 'error' : result.ok === true ? 'ok' : 'pending';
    const mcpApp = mcpAppDescriptor(result[mcpAppActivity]);
    const key = mcpApp ? `mcp-app:${mcpApp.appId}` : activityGroupKey(result) || `${label}|${detail}`;
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      if (status === 'error') { existing.status = 'error'; if(errorDetail)existing.errorDetail=errorDetail; }
      else if (status === 'pending' && existing.status !== 'error') existing.status = 'pending';
      if (!existing.detail && detail) existing.detail = detail;
      continue;
    }
    groups.set(key, { label, detail, status, count: 1, errorDetail, mcpApp });
  }
  const items = [...groups.values()].map((group, index) => ({
    id: `activity-${index + 1}`,
    label: group.label,
    ...(group.mcpApp ? { mcpApp: group.mcpApp } : {}),
    ...(group.errorDetail ? {errorDetail:group.errorDetail} : {}),
    ...(groupedActivityDetail(group.detail, group.count) ? { detail: groupedActivityDetail(group.detail, group.count) } : {}),
    status: group.status,
    count: group.count,
  }));
  if (!items.length) return null;
  const failures = items.filter((item) => item.status === 'error').length;
  const totalCalls = items.reduce((sum, item) => sum + (item.count || 1), 0);
  const activityWord = items.length === 1 ? 'activity' : 'activities';
  const failureWord = failures === 1 ? 'activity' : 'activities';
  return {
    runId,
    status: failures ? 'warn' : 'ok',
    title: failures ? 'Finished with an issue' : 'Tool activity',
    summary: failures
      ? `${failures} ${failureWord} with issues across ${totalCalls} tool call${totalCalls === 1 ? '' : 's'}.`
      : `Used ${totalCalls} tool call${totalCalls === 1 ? '' : 's'} across ${items.length} ${activityWord}.`,
    totalCalls,
    items,
  };
}

export function assistantTurnMetadata({ subjectScope = null, decision, proposal = null, outputArtifacts = [], compactLoop, acceptanceChecklist, integrityViolation = null, modelFailure = null, modelRecovery = null } = {}) {
  return {
    ...(subjectScope ? { subjectScope } : {}),
    decision,
    ...chatResultMetadata({ ok: !['model_failed', 'failed', 'incomplete', 'cancelled', 'superseded'].includes(decision), decision, modelFailure, modelRecovery }),
    proposedActions: proposal?.actions?.length ?? 0,
    ...(outputArtifacts.length ? { outputArtifacts } : {}),
    chatToolLoop: compactLoop,
    acceptanceChecklist,
    ...(integrityViolation ? { terminalIntegrity: integrityViolation } : {}),
  };
}

export function enforcePlainChatTerminalIntegrity({ modelOk = false, answerText = '', chatToolLoop = null } = {}) {
  const rawAnswer = typeof answerText === 'string' ? answerText : String(answerText || '');
  if (!modelOk) return { decision: 'model_failed', answerText: rawAnswer, integrityViolation: null };
  const toolResultCount = Array.isArray(chatToolLoop?.toolResults) ? chatToolLoop.toolResults.length : 0;
  const iterationCount = Array.isArray(chatToolLoop?.iterations) ? chatToolLoop.iterations.length : 0;
  const usedTools = toolResultCount > 0 || iterationCount > 0;
  if (!usedTools || rawAnswer.trim()) return { decision: 'answered', answerText: rawAnswer, integrityViolation: null };
  const integrityViolation = {
    code: 'empty_answer_after_tool_use',
    severity: 'invalid',
    message: 'The model used tools but produced no final answer.',
    details: { toolResultCount, iterationCount },
  };
  return {
    decision: 'incomplete',
    answerText: rawAnswer,
    integrityViolation,
  };
}

export async function appendChatToolLoopEntries({ stores = null, agentId, sessionRoot, dataRoot = null, sessionId, logger, loop = null } = {}) {
  if (!loop?.iterations?.length && !loop?.toolResults?.length) return;
  const iterations = loop.iterations?.length ? loop.iterations : [{ iteration: null, toolCalls: [], proposalExecution: { toolResults: loop.toolResults || [] } }];
  for (const iteration of iterations.slice(-PERSISTED_CHAT_LOOP_ITERATIONS)) {
    const toolCalls = compactPersistedToolCalls(iteration.toolCalls);
    if (toolCalls.length) await appendRuntimeSessionEntry({
      stores, agentId, sessionRoot,
      dataRoot,
      sessionId,
      type: 'tool_call',
      role: null,
      content: JSON.stringify({ type: 'toolCall', iteration: iteration.iteration, toolCalls }),
      runId: logger.runId,
      traceDir: logger.traceDir,
      visibility: 'debug',
      entersPrompt: false,
      metadata: { decision: 'chat_tool_call', canonicalExecution: true, iteration: iteration.iteration, toolCalls },
    });
    for (const result of iteration.proposalExecution?.toolResults || []) {
      const normalizedResult = summarizeToolResults([JSON.parse(redactStructuredJsonText(JSON.stringify(result)))])[0];
      // Manifest readers use metadata.attachments. Copy the byte-free records:
      // metadata redaction intentionally truncates repeated object identities.
      const attachments = normalizedResult.attachments?.map(item => ({ ...item })) || [];
      await appendRuntimeSessionEntry({
        stores, agentId, sessionRoot,
        dataRoot,
        sessionId,
        type: 'tool_result',
        role: null,
        content: redactStructuredJsonText(JSON.stringify(normalizedResult)),
        runId: logger.runId,
        traceDir: logger.traceDir,
        visibility: 'debug',
        entersPrompt: false,
        metadata: { decision: 'chat_tool_result', canonicalExecution: true, iteration: iteration.iteration, tool: result.tool || null, callId: result.activityId || null, ok: result.ok ?? null, normalizedResult, ...(attachments.length ? { attachments } : {}) },
      });
    }
  }
  const digest = buildExecutionDigest({ toolResults: loop.toolResults || [] });
  if (digest) {
    await appendRuntimeSessionEntry({
      stores, agentId, sessionRoot,
      dataRoot,
      sessionId,
      type: 'execution_digest',
      role: null,
      content: digest,
      runId: logger.runId,
      traceDir: logger.traceDir,
      visibility: 'debug',
      entersPrompt: false,
      metadata: { decision: 'chat_execution_digest', executionDigest: true, canonicalExecution: true, toolResultCount: loop.toolResults.length },
    });
  }
  const toolActivity = chatToolActivity(loop, logger.runId);
  if (toolActivity) {
    await appendRuntimeActivity({
      stores, agentId, sessionRoot,
      dataRoot,
      sessionId,
      logger,
      content: toolActivity.summary,
      metadata: { decision: 'chat_tool_activity', toolActivity },
    });
  }
}

export async function finalizePlainChatRuntimeResult({
  stores = null, agentId,
  sessionRoot,
  dataRoot,
  logger,
  command,
  message,
  sessionId,
  priorSession = null,
  route = null,
  selectedSkills = [],
  prompt = null,
  contextEngine = null,
  intent = null,
  session = null,
  workspaceRoot = null,
  artifactWorkspaceRoot = null,
  backgroundWork = null,
  modelTurn = null,
  turnPlan = null,
  plannerObservability = null,
  routeDecision = null,
  canonicalTurnEnvelope = null,
  runtimeTurn = null,
  delegatedWork = null,
  structuredDelegatedWork = null,
  extraEyesReview = null,
  fileDeicticResolution = null,
  contextCompression = null,
  executionContext = null,
  subjectScope = null,
} = {}) {
  const { model, proposal, answerText, streamedAnswer, streamedThoughts = [], generatedArtifactSources = [], chatToolLoop, contextUsage } = modelTurn || {};
  const recoveryMetadata = modelTurn?.budgetExhausted
    ? { modelFailure: { origin: 'burrow', code: 'time_budget_exhausted', message: TIME_BUDGET_MESSAGE, retryable: false } }
    : projectModelRecoveryMetadata(modelTurn);
  // Unknown/legacy failures get a fixed safe code, not provider/error prose.
  if (model && !model.ok && !recoveryMetadata.modelFailure) recoveryMetadata.modelFailure = projectModelFailure({});
  validateRuntimeInvariantsBeforeSideEffects({ runtimeTurn, canonicalTurnEnvelope, chatToolLoop });
  requireAgentId(agentId);

  // Persistence is all-or-error and precedes assistant-turn storage. Never
  // serialize adapter sources: only returned normalized metadata with a runtime
  // storageReference is allowed into conversation metadata.
  const outputArtifacts = [];
  for (const artifact of generatedArtifactSources) {
    try {
      outputArtifacts.push(await persistGeneratedArtifact({
        agentWorkspaceRoot: artifactWorkspaceRoot,
        metadata: artifact.metadata,
        ...(artifact.bytes ? { bytes: artifact.bytes } : { localSource: artifact.localSource }),
      }));
    } catch (error) {
      throw new Error(`generated_artifact_persistence_failed: ${error?.message || error}`, { cause: error });
    }
  }
  if (modelTurn) modelTurn.outputArtifacts = outputArtifacts;


  const acceptanceChecklist = { required: false, status: 'not_required', complete: false, requirements: [], evidence: { mutationCount: 0, diffMutationEvidenceCount: 0, validationReceiptCount: 0 } };
  const terminalIntegrity = model
    ? model.ok && (modelTurn.finishedByGroupReply || modelTurn.finishedByWorkflowWait)
      ? { decision: 'answered', answerText: null, integrityViolation: null }
      : enforcePlainChatTerminalIntegrity({ modelOk: Boolean(model.ok), answerText, chatToolLoop })
    : { decision: 'routed', answerText: null, integrityViolation: null };
  const decision = modelTurn?.budgetExhausted ? 'incomplete' : terminalIntegrity.decision;
  if (terminalIntegrity.integrityViolation) {
    const { code, message } = terminalIntegrity.integrityViolation;
    recoveryMetadata.modelFailure = { origin: 'burrow', code, message, retryable: false };
  }
  const completion = completionEvidence({ toolResults: chatToolLoop?.toolResults || [], consequences: chatToolLoop?.consequences, decision });
  // Completion evidence is structured runtime metadata. It must not become
  // assistant transcript content; the transcript is the user-visible answer.
  const finalAnswerText = terminalIntegrity.answerText;
  const retainedProgress = retainedStreamMetadata({ streamedAnswer, finalAnswer: finalAnswerText, thoughts: streamedThoughts, runId: logger.runId, status: recoveryMetadata.modelFailure?.origin === 'cancelled' ? 'cancelled' : decision === 'answered' ? 'complete' : 'failed' });
  const compactLoop = compactChatToolLoop(chatToolLoop);
  await appendChatToolLoopEntries({ stores, agentId, sessionRoot, dataRoot, sessionId, logger, loop: chatToolLoop });
  const thoughtStatus = modelTurn?.thoughtPartial === true ? { thoughtPartial: true } : {};
  let assistantTurn = null;
  if (model?.ok && (finalAnswerText !== null || retainedProgress.progress)) {
    const originalTranscript = finalAnswerText !== null && model.api === 'openai-responses' && model.nativeTranscript;
    const originalRound = Array.isArray(originalTranscript)
      ? assistantHistorySuffix(originalTranscript.slice(originalTranscript.findLastIndex(item => item.role === 'user') + 1)) : [];
    if (originalRound.at(-1)?.role === 'assistant' && originalRound.every(item => ['assistant', 'tool'].includes(item.role))) {
      await appendRuntimeSessionEntry({ stores, agentId, sessionRoot, sessionId,
        type: 'provider_history', content: JSON.stringify({ version: 1, messages: originalRound }),
        runId: logger.runId, traceDir: logger.traceDir, visibility: 'debug', entersPrompt: false, maxContentChars: Infinity });
    }
    assistantTurn = await appendRuntimeSessionTurn({
      stores, agentId, sessionRoot,
      sessionId,
      role: 'assistant',
      content: finalAnswerText ?? '',
      ...(finalAnswerText === null || decision === 'incomplete' ? { entersPrompt: false } : {}),
      runId: logger.runId,
      traceDir: logger.traceDir,
      metadata: { ...retainedProgress, ...thoughtStatus, ...assistantTurnMetadata({ subjectScope, decision, proposal, outputArtifacts, compactLoop, acceptanceChecklist, integrityViolation: terminalIntegrity.integrityViolation, ...recoveryMetadata }), ...(model?.providerPool ? { providerPool: model.providerPool } : {}) },
    });
  }
  if (model && !model.ok) {
    const failure = recoveryMetadata.modelFailure;
    if (decision === 'model_failed' && !model.cancelled && failure?.origin !== 'cancelled' && !executionContext?.groupChatContinuation) {
      const count = chatToolLoop?.consequences?.executed ?? chatToolLoop?.toolResults?.length ?? 0;
      const segments = modelTurn.interruptedSegments || [];
      // One-turn handles are unusable next turn, including in nested tool JSON.
      const content = JSON.stringify({ version: 1, interruption: { code: failure.code, count, segments } })
        .replace(/protected:\/\/[A-Za-z0-9_-]+/g, '[expired reference]');
      await appendRuntimeSessionEntry({ stores, agentId, sessionRoot, sessionId,
        type: 'provider_history', content,
        runId: logger.runId, traceDir: logger.traceDir, visibility: 'debug', entersPrompt: false, maxContentChars: Infinity });
    }
    assistantTurn = await appendRuntimeSessionTurn({
      stores, agentId, sessionRoot,
      sessionId,
      role: 'assistant',
      content: finalAnswerText || '',
      entersPrompt: false,
      runId: logger.runId,
      traceDir: logger.traceDir,
      metadata: { ...retainedProgress, ...thoughtStatus, ...(subjectScope ? { subjectScope } : {}), decision, ...(modelTurn?.budgetExhausted ? {reason:'time_budget_exhausted'} : {}), ...chatResultMetadata({ ok: false, decision, ...recoveryMetadata }) },
    });
  }
  const outcome = buildOutcome({
    decision,
    sessionId,
    session,
    backgroundWork,
    proposal,

    model,
    chatToolLoop,
  });
  let evidenceWriteFailed = false;
  try {
    const runEvidence = deriveRunEvidence({
      agentId,
      sessionId,
      runId: logger.runId,
      traceDir: logger.traceDir,
      objective: message,
      answerText: finalAnswerText,
      toolResults: chatToolLoop?.toolResults || [],
      completionEvidence: completion,
      outcome,
      continuityScope: session?.continuityScope || executionContext?.continuityScope || null,
      targets: session?.targets || executionContext?.targets || [],
    });
    await persistRunEvidence({ rootDir: sessionRoot, sessionId, record: runEvidence, conversationStore:stores?.conversations,agentId });
  } catch {
    // The summary is supplementary. The answer, tool entries and validated
    // runtime receipt remain mandatory; never copy database error text here.
    evidenceWriteFailed = true;
    console.warn('run_evidence_write_failed', { agentId, sessionId, runId: logger.runId });
  }

  const actionRoute = session.actionRoute ?? { kind: session.kind, route: session.kind, reason: session.reason ?? null };
  const observedResultKind = decision === 'answered' ? 'answer' : null;
  const workbenchStatus = null;

  const result = {
    ok: model ? Boolean(model.ok) && decision === 'answered' : true,
    ...(modelTurn?.budgetExhausted ? {blockedReason:'time_budget_exhausted'} : {}),
    ...chatResultMetadata({ ok: model ? Boolean(model.ok) && decision === 'answered' : true, decision, ...recoveryMetadata }),
    transportOk: model ? Boolean(model.ok) : null,
    mode: 'ask',
    command,
    decision,
    runId: logger.runId,
    dataRoot,
    traceDir: logger.traceDir,
    selectedSkills,
    intent,
    route,
    prompt,
    contextEngine,
    sessionId,
    sessionContext: { sessionId: priorSession?.sessionId, priorTurns: priorSession?.turnCount },
    session,
    observedResultKind,
    workbenchStatus,
    chatSupport: null,
    debug: {
      actionRoute,
      observedResultKind,
      fileDeicticResolution,

      outcome,
      turnPlan,
      plannerObservability,
      routeDecision,
      runtimeTurn,
      canonicalTurnEnvelope,
      delegatedWork,
      structuredDelegatedWork,
      extraEyesReview,
      chatToolLoop: compactLoop,
      contextCompression,
      acceptanceChecklist,
    },
    backgroundWork,
    answerText: finalAnswerText,
    assistantTurn,
    proposedActions: proposal?.actions ?? [],
    proposal,
    chatToolLoop: compactLoop,
    acceptanceChecklist,
    proposalExecution: { executed: chatToolLoop?.consequences?.executed ?? chatToolLoop?.toolResults?.length ?? 0, skipped: skippedActionsFromChatToolLoop(chatToolLoop), tools: summarizeToolResults(chatToolLoop?.toolResults || []) },
    modelUsage: model?.usage ?? null,
    ...recoveryMetadata,
    completionEvidence: completion,
    model,
    outcome,
  };

  await appendValidatedRuntimeReceipt({
    stores, agentId,
    sessionRoot,
    dataRoot,
    sessionId,
    logger,
    receiptInput: { evidenceWriteFailed, decision: result.decision, ...recoveryMetadata, backgroundWork, prompt, contextUsage, outcome, turnPlan, plannerObservability, routeDecision, canonicalTurnEnvelope, runtimeTurn, executionContext, acceptanceChecklist, terminalIntegrity: terminalIntegrity.integrityViolation, delegatedWork: structuredDelegatedWork || (extraEyesReview ? { ...delegatedWork, extraEyesReview } : delegatedWork), completionEvidence: completion },
    invariantInput: { runtimeTurn, canonicalTurnEnvelope, chatToolLoop },
    subjectScope,
  });

  await logger.router({ stage: 'ask-result', ok: result.ok, decision: result.decision, session, backgroundWork, turnPlan, plannerObservability, routeDecision, canonicalTurnEnvelope, runtimeTurn, acceptanceChecklist, delegatedWork, structuredDelegatedWork, answerChars: finalAnswerText?.length ?? 0, proposedActions: result.proposedActions.length });
  return result;
}
