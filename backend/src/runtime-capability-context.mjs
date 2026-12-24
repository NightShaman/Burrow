import { groupAttachments } from './group-attachments.mjs';
import { groupChatContinuation } from './group-chat-continuation.mjs';
import { modToolConnections } from './mod-agent-tools.mjs';
import { nativeToolSchemas } from './action-proposal.mjs';
import { createExecutionContext } from './execution-context.mjs';

export async function loadRuntimeMcpCapabilities({ agentId, stores, agentRuntime = null } = {}) {
  const mcpTools = new Map();
  const mcpConnections = new Map();
  // Avoid even reading MCP connection secrets or catalogs without opt-in.
  if (agentRuntime?.agent?.modAgent && agentRuntime.agent.modAgent.capabilities?.mcp !== true) return { mcpTools, mcpConnections };
  const mcpStore = stores?.mcp;
  if (!mcpStore) throw new Error('runtime_mcp_store_required');
  try {
    const connections = await mcpStore.list();
    for (const connection of connections) {
      if (!connection.enabled) continue;
      const isMod = String(connection.id).startsWith('mod.') || String(connection.baseUrl || '').startsWith('mod://');
      if (isMod) continue; // Only the live host registry can authorize mod invocation.
      const enriched = { ...connection, apiKey: await mcpStore.apiKey(connection.id), environmentVariables: await mcpStore.secretEnvironment(connection.id), headers: await mcpStore.secretHeaders?.(connection.id) || {} };
      mcpConnections.set(connection.id, enriched);
    }
    // The live host registry supplies invocation for mod tools. Its catalog is
    // layered over the persisted catalog, never used to replace it wholesale.
    for (const connection of modToolConnections()) {
      const persisted = await mcpStore.get(connection.id);
      if (persisted?.enabled) mcpConnections.set(connection.id, { ...persisted, ...connection });
    }
    for (const grant of (await mcpStore.agentTools(agentId, {availableOnly:true})).filter((item) => item.enabled)) {
      const connection = mcpConnections.get(grant.connectionId);
      if (connection) mcpTools.set(`${grant.connectionId}:${grant.toolName}`, { ...grant, connection, apiKey: connection.apiKey });
    }
  } finally { /* composed store remains open */ }
  return { mcpTools, mcpConnections };
}

import { sharedLinks } from './conversation-privacy.mjs';

export function createRuntimeExecutionContext({ resetGeneration = 0, steeredLinks = null, operatorLinkText = null, taskCheckout = null, stores = null, runtimeState, resolvedSessionId, conversationId, continuityScope, agentRuntime, resolveAgentRuntime, runAgentReply, agentMessageReplyTo = null, groupChannelContext = null, resolvedWorkingRoot, resolvedTarget, dataRoot, executionBoundaries, mcpTools, mcpConnections, parentRunId = null, traceContext = null, telemetry = null, abortSignal = null, skillOverrides = {}, minionDepth = null, minionProfiles = [], sharedContextContinuation = null, callingThreadEvidenceOrigin = null, decisionSource = null, followThroughOrigin = null, workflowFollowThrough = null, followThroughProgress = null } = {}) {
  const includeAgentChat = Boolean(agentRuntime && typeof resolveAgentRuntime === 'function');
  const includeTaskBoard = Boolean(runtimeState.agentId);
  const context = createExecutionContext({
    stores,
    minionDepth,
    conversationStore: stores?.conversations,
    sessionId: resolvedSessionId,
    conversationId,
    continuityScope,
    agentId: runtimeState.agentId,
    includeAgentChat,
    includeGroupSteering: Boolean(groupChannelContext?.steering),
    includeTaskBoard,
    agentRuntime,
    resolveAgentRuntime,
    runAgentReply,
    workspaceRoot: resolvedWorkingRoot,
    target: resolvedTarget,
    dataRoot,
    cacheRoot: runtimeState.cacheRoot,
    agentWorkspaceRoot: agentRuntime?.agentWorkspaceRoot,
    agentDataRoot: agentRuntime?.agentDataRoot,
    skillsRoot: agentRuntime?.skillsRoot,
    filesystemBoundaries: agentRuntime?.filesystemBoundaries || runtimeState.filesystemBoundaries,
    executionBoundaries,
    // The enabled profile catalog travels in the live spawn tool schema, so the
    // model can actually see which reusable minions it may select.
    toolSchemas: nativeToolSchemas({ includeWorkingMemory: Boolean(runtimeState.agentId), includeBrainMemory: Boolean(runtimeState.agentId), includeAgentProfile: Boolean(runtimeState.agentId), includeAgentChat, includeGroupSteering: Boolean(groupChannelContext?.steering), includeTaskBoard, includeDecisionRegister: !workflowFollowThrough, includeOperatorDecisions: Boolean(stores?.operatorDecisions && decisionSource), includeWorkflowFollowThrough: Boolean(stores?.workflowFollowThrough && (followThroughOrigin || workflowFollowThrough)), includeMcpMenu: mcpConnections.size > 0, minionProfiles }),
    mcpTools,
    mcpConnections,
    protectedValues: new Map(),
    executionEnvironment: agentRuntime?.executionEnvironment || { kind: 'local', workspaceRoot: resolvedWorkingRoot },
    executionTargets: agentRuntime?.executionTargets,
    defaultExecutionTargetId: agentRuntime?.defaultExecutionTargetId,
    executionProviders: agentRuntime?.executionProviders || null,
    processExecutionController: agentRuntime?.processExecutionController || null,
    parentRunId,
    traceContext,
    telemetry,
    abortSignal,
  });
  // Preserve non-enumerable live dependencies; object spread silently drops them.
  return Object.freeze(Object.defineProperties({}, {
    ...Object.getOwnPropertyDescriptors(context),
    resetGeneration: { value: resetGeneration, enumerable: false },
    steeredLinks: { value: steeredLinks, enumerable: false },
    operatorSharedLinks: { value: sharedLinks(operatorLinkText), enumerable: false },
    skillOverrides: { value: skillOverrides, enumerable: true },
    sharedContextContinuation: { value: sharedContextContinuation, enumerable: false },
    // Run-local trusted return address, never serialized into model tool args.
    agentMessageReplyTo: { value: agentMessageReplyTo ? Object.freeze({
      recipientAgentId: agentMessageReplyTo.recipientAgentId,
      sessionId: agentMessageReplyTo.sessionId,
    }) : null, enumerable: false },
    groupAttachments: { value: groupAttachments({ context: groupChannelContext, agentId: runtimeState.agentId,
      conversationStore: stores?.conversations, resolveAgentRuntime, signal: abortSignal }), enumerable: false },
    groupChannelContext: { value: groupChannelContext, enumerable: false },
    callingThreadEvidenceOrigin: { value: callingThreadEvidenceOrigin && Object.freeze({ ...callingThreadEvidenceOrigin }), enumerable: false },
    taskCheckout: { value: taskCheckout, enumerable: false },
    groupChatContinuation: { value: groupChatContinuation({ context: groupChannelContext, agentId: runtimeState.agentId,
      conversationStore: stores?.conversations, resolveAgentRuntime, signal: abortSignal }), enumerable: false },
    followThroughProgress: { value: followThroughProgress, enumerable: false },
    workflowFollowThrough: { value: workflowFollowThrough, enumerable: false },
    decisionSource: { value: decisionSource && Object.freeze({...decisionSource, answeredIds: new Set()}), enumerable:false },
    followThroughOrigin: { value: followThroughOrigin && Object.freeze({ ...followThroughOrigin }), enumerable: false },
  }));
}
