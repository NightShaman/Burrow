import { runRuntimeTurn } from './runtime-orchestrator.mjs';
import { applyWorkingContextEvents, verifiedEventsFromToolResults } from './working-context.mjs';
import { compactAskChatResult } from './runtime-result-assembly.mjs';
import { retainedReadEvidenceFromToolResults } from './read-evidence.mjs';

async function supersededModelExecutionResult({ continuityAuthority = null, command, json, resolvedRunId, resolvedSessionId, sessionRoot } = {}) {
  const superseded = { ok: false, mode: 'ask', command, decision: 'superseded', runId: resolvedRunId, sessionId: resolvedSessionId, answerText: null, blockers: ['superseded_by_newer_session_run'], continuity: { ...(await continuityAuthority.read({ sessionId: resolvedSessionId })), current: false } };
  return { superseded: true, result: json ? superseded : compactAskChatResult(superseded) };
}

export async function runRuntimeModelExecution({ continuityAuthority = null, runtimeTurn, prompt, message, shouldCallModel, modelConfig, persistentTurn, logger, resolvedWorkingRoot, rootDir, dataRoot, resolvedSessionId, conversationId, runtimeConfig, executionPolicy, executionContext, normalizedArgs, attachments, sessionRoot, resolvedRunId, continuity, initialWorkingContext, onTextDelta, onThoughtDelta, onContextUsage, command = 'chat', json = false, beforeProviderAttempt = null } = {}) {
  if (!continuityAuthority?.current || !continuityAuthority?.read) throw new Error('runtime_continuity_authority_required');
  // Planning and prompt preparation can be substantial. Do not begin model/tool
  // execution if a newer turn already owns this session; this is particularly
  // important for nested A2A replies, which otherwise spend work only to be
  // discarded after the turn completes.
  const currentBeforeExecution = await continuityAuthority.current({ rootDir: sessionRoot, sessionId: resolvedSessionId, runId: resolvedRunId, generation: continuity.generation });
  if (!currentBeforeExecution) return supersededModelExecutionResult({ continuityAuthority, command, json, resolvedRunId, resolvedSessionId, sessionRoot });

  const modelTurn = await runRuntimeTurn({
    runtimeTurn,
    branch: 'plain-model',
    plainModelTurn: {
      prompt,
      message,
      shouldCallModel,
      modelConfig, persistentTurn,
      beforeModelAttempt: async () => {
        const current = await continuityAuthority.current({ rootDir: sessionRoot, sessionId: resolvedSessionId, runId: resolvedRunId, generation: continuity.generation });
        if (!current) throw new Error('superseded_by_newer_session_run');
        await executionContext?.groupChatContinuation?.assertCurrent();
        await beforeProviderAttempt?.();
        persistentTurn?.check();
      },
      contextThreshold: runtimeConfig.contextConfig.contextThreshold,
      traceLogger: logger,
      workspaceRoot: resolvedWorkingRoot,
      rootDir,
      dataRoot,
      sessionId: resolvedSessionId,
      conversationId,
      enableChatToolLoop: Boolean(shouldCallModel),
      stopOnNoProgress: runtimeConfig.chatToolLoopConfig.stopOnNoProgress,
      loopWarningThreshold: runtimeConfig.chatToolLoopConfig.loopWarningThreshold,
      loopBlockThreshold: runtimeConfig.chatToolLoopConfig.loopBlockThreshold,
      executionPolicy,
      executionContext: persistentTurn ? {...executionContext,abortSignal:persistentTurn.signal} : executionContext,
      abortSignal: persistentTurn?.signal || normalizedArgs.abort_signal || normalizedArgs.abortSignal || null,
      liveSteering: normalizedArgs.live_steering || null,
      onTextDelta,
      onThoughtDelta,
      onContextUsage,
      attachments,
    },
  });
  if (persistentTurn && !modelTurn.model?.ok && (persistentTurn.expired() || modelTurn.model?.error === 'model_response_reasoning_deadline_exceeded')) {
    modelTurn.budgetExhausted = true;
    modelTurn.answerText = [modelTurn.answerText, 'Time budget exhausted. Work stopped; check completed tool actions in Proof before continuing.'].filter(Boolean).join('\n\n');
    modelTurn.model = {ok:false,error:'time_budget_exhausted',usage:modelTurn.model?.usage};
  }
  const stillCurrent = await continuityAuthority.current({ rootDir: sessionRoot, sessionId: resolvedSessionId, runId: resolvedRunId, generation: continuity.generation });
  if (!stillCurrent) return supersededModelExecutionResult({ continuityAuthority, command, json, resolvedRunId, resolvedSessionId, sessionRoot });
  const toolResults = modelTurn.chatToolLoop?.toolResults || [];
  const pathContext = {
    workspaceRoot: resolvedWorkingRoot,
    remote: (executionContext?.processExecutionTarget || executionContext?.executionEnvironment)?.kind === 'remote',
  };
  const finalWorkingContext = applyWorkingContextEvents(initialWorkingContext, [
    ...verifiedEventsFromToolResults(toolResults, { ...pathContext, runId: logger.runId, traceDir: logger.traceDir }),
    // Each observation carries its own target; historical remote excerpts require provider verification.
    { readEvidence: retainedReadEvidenceFromToolResults(toolResults) },
  ], pathContext);
  return { superseded: false, modelTurn, finalWorkingContext };
}
