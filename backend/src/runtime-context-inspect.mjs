import { assignedOperationExecutionTargets } from './operation-execution-context.mjs';
import { pageSessionAttachments } from './attachment-store.mjs';
import { runtimeHostContext } from './runtime-prompt-context.mjs';

// Inspect an admitted operation context; target selection only chooses among
// operator-assigned hosts. Runtime-owned attachment identity stays unchanged.
export async function inspectRuntimeContext({ section, cursor = null, limit = 24, executionContext, agentId, sessionId, conversationStore, agentRuntime, signal } = {}) {
  const tool = 'runtime_context_inspect';
  signal?.throwIfAborted();
  if (section === 'environment') {
    const runtime = executionContext?.agentRuntime || agentRuntime;
    const uiTarget = runtime?.contextConfig?.uiTarget || runtime?.agent?.contextConfig?.uiTarget;
    const host = await runtimeHostContext(executionContext);
    signal?.throwIfAborted();
    return { tool, ok: true, section, environment: { ...host,
      workspaceRoot: executionContext?.workspaceRoot || null,
      executionTargets: assignedOperationExecutionTargets(executionContext),
      defaultExecutionTargetId: executionContext?.defaultExecutionTargetId || null,
      selectedExecutionTargetId: executionContext?.selectedExecutionTargetId || executionContext?.defaultExecutionTargetId || null,
      executionEnvironment: executionContext?.executionEnvironment || null,
      controllerAvailable: executionContext?.executionEnvironment?.kind !== 'remote' || Boolean(executionContext?.processExecutionController),
      uiTarget: uiTarget?.url ? { url: uiTarget.url, label: uiTarget.label || null } : null,
    } };
  }
  if (section === 'attachments') {
    const agentWorkspaceRoot = executionContext?.agentWorkspaceRoot;
    if (!(agentId && sessionId && agentWorkspaceRoot && conversationStore?.exportTranscript)) return { tool, ok: false, section, error: 'attachment_scope_unavailable' };
    if (executionContext.groupAttachments) {
      const page = await executionContext.groupAttachments.page({ agentWorkspaceRoot, sessionId, limit, cursor });
      return { tool, ok: true, section, references: page.attachments.map(({ artifactPath, ...item }) => item), hasMore: page.hasMore, nextCursor: page.nextCursor };
    }
    const transcript = await conversationStore.exportTranscript({ agentId, sessionId });
    signal?.throwIfAborted();
    // Match the existing session attachment listing (including compacted, but
    // not reset, history). No filesystem scan or byte payload in this result.
    const entries = (transcript?.entries || []).filter(entry => entry?.metadata?.lane !== 'side_question');
    const page = await pageSessionAttachments({ agentWorkspaceRoot, sessionTurns: entries, sessionId, limit, cursor });
    signal?.throwIfAborted();
    return { tool, ok: true, section, references: page.attachments.map(({ artifactPath, ...item }) => item), hasMore: page.hasMore, nextCursor: page.nextCursor };
  }
  return { tool, ok: false, error: 'runtime_context_section_invalid' };
}
