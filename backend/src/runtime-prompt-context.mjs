import { groupReplySchemas } from './group-reply-control.mjs';
import { groupConversationAuthority } from './group-conversation-context.mjs';
import { appendRuntimeProviderTurn } from './runtime-session-writer.mjs';
import { buildContextForTurn, prepareContextForTurn } from './context-builder.mjs';
import { plainChatKernel } from './plain-chat-kernel.mjs';
import os from 'node:os';
import { assertTrustedGroupChannelContext } from './group-channel-a2a.mjs';
import { resolveProjectDirective } from './project-directives.mjs';
import { projectPromptSkills } from './project-prompt-skills.mjs';
import { isIP } from 'node:net';

// Provider-reported metadata is untrusted descriptive data, not routing authority.
function safeLabel(value, max = 80) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f<>`#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function runtimeHostReference(executionContext = {}) {
  const selected = executionContext?.executionEnvironment && typeof executionContext.executionEnvironment === 'object'
    ? executionContext.executionEnvironment : { kind: 'local' };
  let selectedHost = 'local';
  if (selected.kind === 'remote') selectedHost = safeLabel(selected.targetId) || 'unknown';
  else if (selected.kind === 'unresolved') selectedHost = `${safeLabel(selected.targetId) || 'unknown'} (unresolved)`;
  return { agentHost: safeLabel(os.hostname()), selectedHost };
}

export async function runtimeHostContext(executionContext = {}) {
  const context = runtimeHostReference(executionContext);
  const selected = executionContext.executionEnvironment || {};
  if (selected.kind !== 'remote' || typeof executionContext?.processExecutionController?.describeHost !== 'function') return context;
  let timer;
  try {
    const metadata = await Promise.race([
      Promise.resolve().then(() => executionContext.processExecutionController.describeHost(selected.targetId)),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 1_200); timer.unref?.(); }),
    ]);
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
      || typeof metadata.hostname !== 'string' || typeof metadata.platform !== 'string'
      || !Array.isArray(metadata.addresses)) return context;
    const observed = typeof metadata.observedAt === 'string' ? Date.parse(metadata.observedAt) : NaN;
    const age = Date.now() - observed;
    // Do not promote stale or implausibly future-dated data into the current host context.
    if (!Number.isFinite(age) || age < -60_000 || age > 120_000) return context;
    const addresses = Array.isArray(metadata.addresses) ? metadata.addresses.slice(0, 8).flatMap(entry => {
      if (!entry || typeof entry !== 'object' || typeof entry.address !== 'string') return [];
      const family = isIP(entry.address);
      if (!family || entry.family !== `IPv${family}`) return [];
      return [{ interface: safeLabel(entry.interface, 40) || 'unknown',
        interfaceKind: ['lan-candidate', 'container', 'vpn', 'unknown'].includes(entry.interfaceKind) ? entry.interfaceKind : 'unknown',
        family: entry.family, address: entry.address }];
    }) : [];
    context.hostMetadata = { source: 'execution-provider-report', hostname: safeLabel(metadata.hostname), platform: safeLabel(metadata.platform),
      addresses, observedAt: new Date(observed).toISOString() };
  } catch { /* Older or offline gateways do not block prompt construction. */ }
  finally { clearTimeout(timer); }
  return context;
}

export async function prepareRuntimePromptContext({ evidenceReplay = null, shouldCallModel = true, externalOwner, rootDir, sessionRoot, resolvedSessionId, preparedContext, runtimeState, runtimeConfig, agentRuntime, stores = null, route, ambientWorkingContext, structuredSubagents, extraEyesReview, dreamPreload, childEvidence, sessionRecall, runEvidence, albdruckRecall, groupChannelContext, groupConversation = null, promptAttachments, attachmentManifest, modelTask, logger, modelConfig, executionContext, temporalContext = null, incomingAgentMessage = null, operatorTurn = false, broadcast = null, currentSpeaker = null, chatReply = null, recoveryManifest = null, signal = null, modAgentContext = null, sharedModContext = null } = {}) {
  signal?.throwIfAborted();
  const groupSupport = groupChannelContext?.channelId && Array.isArray(groupChannelContext.turns) ? { groupChannel: groupChannelContext } : {};
  const hostContext = modAgentContext ? null : runtimeHostReference(executionContext);
  signal?.throwIfAborted();
  const binding = groupChannelContext?.projectBinding;
  if (binding) {
    assertTrustedGroupChannelContext(groupChannelContext);
    if (!binding.submissionId) throw Error('project_binding_unverified');
  }
  const directive = await resolveProjectDirective({ board: stores?.tasks, binding,
    project: ambientWorkingContext?.activeProject, agentId: runtimeState.agentId, channelId: groupChannelContext?.channelId,
    externalOwner, sessionId: resolvedSessionId });
  if (binding && !directive) throw Error('project_binding_stale');
  const project = directive?.project ?? ambientWorkingContext?.activeProject;
  // Match the Mod identity’s existing Settings skill capability; project
  // membership does not grant capabilities or expose native working memory.
  const allowSkills = !modAgentContext || agentRuntime?.agent?.modAgent?.capabilities?.skills === true;
  const promptSkills = !allowSkills ? [] : await projectPromptSkills({
    stores, project, existing: route.promptPlan.promptSkills, directiveSkillIds: directive?.directiveSkillIds,
  });
  const working = evidenceReplay ? await evidenceReplay.workingView(ambientWorkingContext, signal) : ambientWorkingContext;
  const workingNotes = !modAgentContext && executionContext.toolSchemas?.some(tool => tool.function?.name === 'memory_working_search')
    ? working?.continuity : null;
  const contextBuild = await buildContextForTurn({
    rootDir,
    dataRoot: sessionRoot,
    sessionId: resolvedSessionId,
    preparedContext,
    evidenceReplay,
    contextOptions: {
      stores, agentId: runtimeState.agentId,
      sessionRecallAllowed: !externalOwner && !modAgentContext && !groupChannelContext?.scheduledJobId &&
        (Boolean(groupSupport.groupChannel) || (!groupChannelContext && operatorTurn && !incomingAgentMessage)),
    },
    shouldCallModel,
    modAgentContext,
    sharedModContext,
    incomingAgentMessage: incomingAgentMessage || groupChannelContext?.peerMessage || null,
    operatorTurn,
    currentSpeaker,
    chatReply,
    recoveryManifest,
    kernel: plainChatKernel({ agentName: agentRuntime?.agent?.name || agentRuntime?.agentId || runtimeState.agentId }),
    selectedSkills: route.promptPlan.selectedSkills,
    promptSkills,
    availableSkills: allowSkills ? route.skills?.catalog : [],
    supportContext: modAgentContext ? { broadcast, temporalContext, ...groupSupport, projectDirection: directive?.direction } : { broadcast, subagents: structuredSubagents, extraEyesReview, workingNotes, workingContext: directive ? { ...working, activeProject: project } : working, projectDirection: directive?.direction, runtimeHost: hostContext, temporalContext, dreamPreload, childEvidence, sessionRecall, runEvidence, albdruckRecall, ...groupSupport },
    modelProfile: null,
    task: modelTask, taskObjective: executionContext.taskCheckout?.initial,
    attachments: promptAttachments,
    attachmentManifest,
    attachmentArtifactRoot: runtimeState.agentWorkspaceRoot,
    outputMode: 'plain',
    traceLogger: logger,
    limits: { rawRecentChars: preparedContext.turnContext?.limits?.rawRecentChars, recentDialogueChars: preparedContext.turnContext?.limits?.rawRecentChars, priorSummaryChars: preparedContext.turnContext?.limits?.priorSummaryChars },
    modelConfig,
    tools: groupReplySchemas(executionContext, executionContext.toolSchemas),
    promptPressure: { signal, evidenceReplay, stores, agentId: runtimeState.agentId, rootDir: sessionRoot, dataRoot: sessionRoot, agentRuntime, contextConfig: runtimeConfig.contextConfig, conversation: groupConversation, support: { selectedSkills: promptSkills.map((skill) => skill.id), sessionRecall, runEvidence }, logger, agentWorkspaceRoot: runtimeState.agentWorkspaceRoot, agentDataRoot: runtimeState.agentDataRoot, cacheRoot: runtimeState.cacheRoot, tools: groupReplySchemas(executionContext, executionContext.toolSchemas) },
  });
  signal?.throwIfAborted();
  executionContext?.groupChatContinuation?.configure(async (fresh) => {
    const conversation = groupConversationAuthority({ context: fresh, store: stores.conversations, agentId: runtimeState.agentId, sessionId: resolvedSessionId });
    const prepared = await prepareContextForTurn({ rootDir: sessionRoot, dataRoot: sessionRoot, sessionId: resolvedSessionId,
      conversation, stores, agentId: runtimeState.agentId, contextConfig: runtimeConfig.contextConfig, modelConfig,
      signal, agentRuntime, agentWorkspaceRoot: runtimeState.agentWorkspaceRoot, agentDataRoot: runtimeState.agentDataRoot, cacheRoot: runtimeState.cacheRoot });
    return prepared.conversationContext;
  });
  const turnContext = contextBuild.turnContext;
  const conversationContext = contextBuild.conversationContext;
  const prompt = contextBuild.prompt;
  // Persist the exact selected provider turn after vision/fallback projection,
  // before dispatch. Separate content storage avoids diagnostic metadata caps.
  prompt.persistProviderTurn = async (messages) => {
    await appendRuntimeProviderTurn({ messages, stores, agentId: runtimeState.agentId,
      sessionId: resolvedSessionId, runId: logger.runId, traceDir: logger.traceDir });
  };
  const finalPromptInspection = contextBuild.budget;
  const contextCompression = { initial: preparedContext.compressionResult, promptPressure: { ...contextBuild.promptPressureCompression, finalPromptInspection }, preCompressionInspection: preparedContext.preCompressionInspection };
  return { ...contextBuild, turnContext, conversationContext, prompt, finalPromptInspection, contextCompression };
}
