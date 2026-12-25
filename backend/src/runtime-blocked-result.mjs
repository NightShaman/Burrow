import { chatResultMetadata, promptBudgetMessage } from './chat-result-metadata.mjs';
import { appendRuntimeSessionTurn } from './runtime-session-writer.mjs';

export async function finalizeBlockedRuntimeResult({
  stores = null, agentId,
  sessionRoot,
  dataRoot,
  logger,
  command,
  sessionId,
  priorSession = null,
  route = null,
  selectedSkills = [],
  intent = null,
  session = null,
  workbenchStatus = null,
  debug = {},
  backgroundWork = null,
  blockedReason,
  blockers = [],
  promptBudget = null,
  content,
  question = null,
  userTurn = null,
  assistantTurn = null,
  memoryStage = null,
  subjectScope = null,
} = {}) {
  if (userTurn?.role && userTurn?.content) {
    await appendRuntimeSessionTurn({
      stores, agentId, sessionRoot,
      sessionId,
      role: userTurn.role,
      content: userTurn.content,
      runId: logger?.runId,
      traceDir: logger?.traceDir,
      metadata: { ...(subjectScope ? { subjectScope } : {}), ...(userTurn.metadata || {}) },
    });
  }
  const diagnostics = promptBudget ? chatResultMetadata({ ok: false, decision: 'blocked', modelFailure: {
    origin: 'burrow', code: 'context_preparation_prompt_over_budget', retryable: false,
    message: promptBudgetMessage(promptBudget.estimatedTokens, promptBudget.contextTokens),
  } }) : {};
  if (assistantTurn?.role && (assistantTurn.content || promptBudget)) {
    await appendRuntimeSessionTurn({
      stores, agentId, sessionRoot,
      sessionId,
      role: assistantTurn.role,
      content: assistantTurn.content,
      ...(promptBudget ? { entersPrompt: false } : {}),
      runId: logger?.runId,
      traceDir: logger?.traceDir,
      metadata: { ...(subjectScope ? { subjectScope } : {}), ...(assistantTurn.metadata || {}), ...diagnostics },
    });
  }
  return {
    ok: false,
    mode: 'ask',
    command,
    decision: 'blocked',
    ...diagnostics,
    runId: logger?.runId,
    dataRoot,
    traceDir: logger?.traceDir,
    selectedSkills,
    intent,
    route,
    sessionId,
    sessionContext: { sessionId: priorSession?.sessionId, priorTurns: priorSession?.turnCount },
    session,
    workbenchStatus,
    chatSupport: null,
    debug,
    backgroundWork,
    blockers,
    blockedReason,
    answerText: content,
    question,
    proposedActions: [],
    proposedActionCount: 0,
    modelUsage: null,
    memoryStage,
    memory: null,
    handoffCandidate: null,
    memoryWrite: { written: false, reason: 'not_applicable' },
  };
}
