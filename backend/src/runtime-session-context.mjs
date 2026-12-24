import { groupSessionId } from './group-session-id.mjs';
import { conversationRuntimeProject } from './conversation-settings.mjs';
import { assertTrustedGroupChannelContext } from './group-channel-a2a.mjs';
import { conversationAuthority } from './conversation-authority.mjs';
import { turnWorkspaceFacts } from './turn-workspace-facts.mjs';
import { applyWorkingContextEvents, verifiedEventsFromTurnInput, workingContextFromSession } from './working-context.mjs';
import { notePrefix, loadWorkingContinuityAsync, normalizeContinuityScope, projectHandoffsIntoWorkingContinuity } from './working-memory-continuity.mjs';
import { validateReadEvidence } from './read-evidence.mjs';
import { recentFileReferentSummaryFromTurns, resolveFileReferent } from './file-referents.mjs';

export function agentExecutionWorkspaceRoot(agentRuntime) {
  return agentRuntime?.executionEnvironment?.workspaceRoot || agentRuntime?.agentWorkspaceRoot || null;
}

export async function prepareRuntimeSessionContext({ sessionRoot, resolvedSessionId, settingsSessionId = resolvedSessionId, taskProjectId = null, runtimeState, normalizedArgs, workspaceRoot, resolvedTarget, agentRuntime = null, message, explicitWorkspaceFiles = [], interruptedRun = null, stores = null, groupChannelContext = null } = {}) {
  if (!stores?.conversations || !stores?.continuity || !stores?.workingMemory || !stores?.tasks) throw new Error('runtime_stores_required');
  const agentId = runtimeState?.agentId;
  if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('agent_id_required');
  if (groupChannelContext) assertTrustedGroupChannelContext(groupChannelContext);
  const authority = conversationAuthority({ store: stores.conversations, agentId });
  // Planning consumes no transcript prose. It receives only durable session
  // identity/metadata, while pending actions are resolved from their explicit
  // work-item and turn contracts rather than an arbitrary transcript tail.
  const turnStartedAt = new Date().toISOString();
  const lastOperatorMessageAt = groupChannelContext
    ? groupChannelContext.turns?.findLast(entry => entry.role === 'user' && entry.metadata?.sender !== 'scheduler' && entry.id !== groupChannelContext.triggerEntryId)?.ts || null
    : await stores.conversations.lastOperatorMessageAt({ agentId, signal: normalizedArgs.abort_signal });
  // Capture once before admission append. The same immutable snapshot is passed
  // into context preparation; compression paths deliberately re-read later.
  const sessionSnapshot = await authority.sessionSnapshot(resolvedSessionId, { signal: normalizedArgs.abort_signal });
  normalizedArgs.abort_signal?.throwIfAborted();
  const { entries, metadata, pendingActions } = sessionSnapshot;
  const priorSession = {
    sessionId: resolvedSessionId,
    turnCount: entries.length,
    turns: pendingActions.map((action) => ({ id: action.turnId, role: action.role, metadata: { pendingAction: action } })),
    summary: '',
    metadata: metadata || {},
  };
  // Room execution sessions have no private-chat conversation UUID. Keep the
  // same identity as the room continuity scope, including the first peer wake.
  const conversationId = groupChannelContext ? groupSessionId(groupChannelContext) : priorSession.metadata?.conversationId || null;
  const isFreshConversation = entries.length === 0;
  if (agentRuntime?.agent?.modAgent) {
    // Native mod agents own their continuity (e.g. notebooks). Do not load
    // engineering handoffs, working memory, read evidence or task projects.
    const configuredWorkingRoot = agentExecutionWorkspaceRoot(agentRuntime) || runtimeState.agentWorkspaceRoot || runtimeState.workspaceRoot;
    const resolvedWorkingRoot = resolvedTarget?.root || workspaceRoot || normalizedArgs.workspace_root || configuredWorkingRoot || null;
    const continuityScope = `conversation:${conversationId || resolvedSessionId}`;
    const initialWorkingContext = applyWorkingContextEvents({ continuityScope }, []);
    return { turnStartedAt, lastOperatorMessageAt, priorSession, sessionSnapshot, conversationId,
      resolvedWorkingRoot, continuityHandoffs: [], compatibilityScope: null, continuityScope,
      generatedContinuityScope: true, verifiedSubjectScope: null,
      deicticFiles: { files: [], summary: null, applied: false, ambiguous: false, question: null },
      workspaceFiles: [], initialWorkingContext, ambientWorkingContext: null, dreamPreload: null };
  }
  const continuityHandoffs = isFreshConversation && !groupChannelContext && !metadata?.contextIsolation
    ? await stores.continuity.list({ agentId: agentId, limit: 1 })
    : [];
  // Execution assignments select the host's working directory, not the
  // controller-owned agent data/attachment root. Keep those namespaces separate.
  const configuredWorkingRoot = agentExecutionWorkspaceRoot(agentRuntime) || runtimeState.agentWorkspaceRoot || runtimeState.workspaceRoot;
  const remote = agentRuntime?.executionEnvironment?.kind === 'remote';
  const workspaceResolution = turnWorkspaceFacts({
    remote,
    configuredWorkspaceRoot: configuredWorkingRoot,
    requestedWorkspaceRoot: workspaceRoot ?? normalizedArgs.workspace_root ?? null,
  });
  const resolvedWorkingRoot = resolvedTarget?.root || workspaceRoot || normalizedArgs.workspace_root || configuredWorkingRoot || null;
  const pathContext = { workspaceRoot: resolvedWorkingRoot, remote };
  const priorWorkingContext = workingContextFromSession(priorSession, pathContext);
  // Working-context file lists are only a compatibility cache. Rebuild their
  // active references from the same bounded persisted turn/receipt window used
  // by conversation context, so stale metadata cannot keep naming files when
  // no recent file-bearing turns exist. The durable receipts remain untouched.
  const recentFileSummary = recentFileReferentSummaryFromTurns(sessionSnapshot.entries, pathContext);
  const recentFileTargets = recentFileSummary.recentFiles
    .filter((file) => !file.execution && ['changed', 'created', 'read'].includes(file.role))
    .map((file) => resolveFileReferent(file.path, pathContext));
  const activeWorkingContext = {
    ...priorWorkingContext,
    targets: recentFileTargets,
    referents: recentFileSummary.recentFiles.filter(file => !file.execution).map((file) => resolveFileReferent(file.path, pathContext)),
    fileFacts: recentFileSummary.recentFiles.filter(file => file.execution).map(({ path, role, execution }) => ({ path, role, execution })),
  };
  // ReadEvidence is an active-session aid, not ambient new-session memory. A
  // fresh session without an interrupted run must begin from its actual
  // conversation/handoff state, never arbitrary prior file excerpts.
  const validReadEvidence = (!isFreshConversation || interruptedRun)
    ? await validateReadEvidence(metadata?.readEvidence)
    : [];
  const compatibilityScope = normalizeContinuityScope(normalizedArgs.continuity_scope ?? normalizedArgs.continuityScope ?? normalizedArgs.working_project ?? normalizedArgs.workingProject);
  const continuityScope = groupChannelContext ? `conversation:${conversationId || resolvedSessionId}`
    : normalizeContinuityScope(priorWorkingContext.continuityScope) || compatibilityScope || `conversation:${conversationId || resolvedSessionId}`;
  const generatedContinuityScope = Boolean(groupChannelContext) || !normalizeContinuityScope(priorWorkingContext.continuityScope) && !compatibilityScope;
  const verifiedSubjectScope = null;
  const initialWorkingContext = applyWorkingContextEvents({ ...activeWorkingContext, readEvidence: validReadEvidence, continuityScope }, await verifiedEventsFromTurnInput({
    message,
    workspaceResolution: resolvedTarget ? { workspaceRoot: resolvedTarget.root, resolved: true, reason: 'explicit_turn_target' } : workspaceResolution,
  }), pathContext);
  const deicticFiles = { files: explicitWorkspaceFiles, summary: null, applied: false, ambiguous: false, question: null };
  const workspaceFiles = deicticFiles.files.length ? deicticFiles.files : explicitWorkspaceFiles;
  const workingContinuity = projectHandoffsIntoWorkingContinuity({
    continuity: await loadWorkingContinuityAsync({ store: stores.workingMemory, agentId, continuityScope,
      note: { sessionId: resolvedSessionId, conversationId: conversationId || resolvedSessionId, prefix: notePrefix(Number(metadata?.resetGeneration || 0)) } }),
    handoffs: continuityHandoffs,
    agentId: runtimeState.agentId || null,
    continuityScope,
  });
  let activeProject = null;
  try {
    // Execute and scheduled card turns may borrow a conversation associated
    // with another project. Use the trusted executor, never card text or args.
    activeProject = taskProjectId ? await stores.tasks.getProject(taskProjectId) : await conversationRuntimeProject({ stores, agentId: runtimeState.agentId, sessionId: settingsSessionId, groupChannelContext });
  } catch { activeProject = null; }
  const ambientWorkingContext = { ...initialWorkingContext, ...(interruptedRun ? { interruptedRun } : {}), activeProject, continuity: workingContinuity, continuityScopeSource: generatedContinuityScope ? 'runtime_generated' : 'session_persisted' };
  // Legacy Dream preloads remain persisted for compatibility but are no longer
  // injected into every turn. Dreaming publishes durable, searchable Brains.
  const dreamPreload = null;
  return { turnStartedAt, lastOperatorMessageAt, priorSession, sessionSnapshot, conversationId, resolvedWorkingRoot, continuityHandoffs, compatibilityScope, continuityScope, generatedContinuityScope, verifiedSubjectScope, deicticFiles, workspaceFiles, initialWorkingContext, ambientWorkingContext, dreamPreload };
}
