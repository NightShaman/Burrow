import { finishGroupReplyTool, groupReplySchemas } from './group-reply-control.mjs';
import { createAntigravityChat } from './antigravity-chat.mjs';
import { recordStudderDispatch } from './studder-proof.mjs';
import { withAutoReasoning } from './auto-reasoning.mjs';
import { interruptedSegments } from './provider-turn-replay.mjs';
import { toolsProfileWrites } from './agent-profile-tool.mjs';
import { finalAnswerAfterToolLoopPrompt } from './runtime-final-synthesis-prompt.mjs';
import { accumulateCompletionEvidence } from './completion-addendum.mjs';
import { compactSkippedToolActions, executedToolResultPrompt } from './tool-continuation-prompt.mjs';
import { nativeToolSchemas, parseActionProposal } from './action-proposal.mjs';
import { reviewProposalActions } from './action-safety.mjs';
import { createModelAdapter } from './model-adapter.mjs';
import { createModelRequestRecovery } from './model-request-recovery.mjs';
import { modelFailureResult, providerErrorSecrets } from './model-failure.mjs';
import { executeReviewedProposalActions } from './proposal-executor.mjs';
import { createRuntimeTurnResult, assertRuntimeTurnContract } from './chat-runtime-contracts.mjs';
import { normalizeExecutionPolicyInput } from './execution-policy.mjs';
import { accumulateToolConsequences, summarizeToolResults } from './runtime-result-shapes.mjs';
import { inspectRuntimeObject } from './runtime-heap-diagnostics.mjs';
import { normalizeNativeToolCalls, normalizeProviderMessage, normalizeProviderMessages, replaceSharedContextMessages, replaceGroupChannelMessages, replaceTaskObjective } from './provider-messages.mjs';
import './continuation-evidence.mjs';
import { inspectionResultSummary, shouldFollowReadOnlyInspection, hasExecutedInspectionEvidence, hasExecutedReadFileEvidence, missingInspectionTargets, shouldForceInspectionEvidence, defaultInspectionFileList, runDefaultReadOnlyInspection, pendingInspectionFallback } from './inspection-evidence.mjs';
import { CHAT_TOOL_HISTORY_LIMIT, CHAT_TOOL_RESULT_HISTORY_LIMIT, CHAT_TOOL_CALL_HISTORY_LIMIT, compactToolCalls, boundedToolArgumentValue, stableJson, fingerprint, toolPlanFingerprint, exactRepeatVerdict, loopReceiptText, appendBoundedChatHistory, appendBoundedMapEntry, compactPromptEvidenceResult, runtimeObservationFacts, materialEvidenceKeys, recordMaterialProgress, repeatedToolCallObservations, semanticInspectionObservations, logChatToolLoopHeapStage, normalizedToolOutcome } from './tool-loop-detection.mjs';
import { runProposalLoop, runVerificationGate, runCommitGate, completeMutationAfterInspection, completeMutationRepairAfterNoAction, completeMutationRepairAfterToolFailure, completeVerificationAfterMutation, proposalFromNativeToolCalls } from './mutation-gates.mjs';
import { prepareNativeToolContinuationAsync } from './native-continuation-preparation.mjs';
import { adapterOutputArtifactsFromResult } from './model-output-artifacts.mjs';

// facts for the agent and operator; they are not instructions or tool gates.
export async function runRuntimeTurn({
  runtimeTurn,
  branch = 'plain-model',
  plainModelTurn = {},
  workLoopTurn = {},
} = {}) {
  assertRuntimeTurnContract(runtimeTurn);
  if (branch === 'work-loop') {
    const result = await runWorkLoopTurn(workLoopTurn);
    return { ...result, branch, runtimeTurn };
  }
  if (branch !== 'plain-model') throw new Error(`unsupported runtime turn branch: ${branch}`);
  const result = await runPlainModelTurn(plainModelTurn);
  return { ...result, branch, runtimeTurn };
}


function hasNativeToolCalls(model = null) {
  return Boolean(model?.ok && Array.isArray(model.choice?.toolCalls) && model.choice.toolCalls.length);
}

function compactLoopProposal(proposal = null) {
  if (!proposal) return null;
  return {
    ok: Boolean(proposal.ok),
    format: proposal.format || null,
    answerText: typeof proposal.answerText === 'string' ? proposal.answerText.slice(0, 4_000) : '',
    actions: (proposal.actions || []).slice(0, 32).map((action) => boundedToolArgumentValue(action)),
    errors: (proposal.errors || []).slice(0, 32).map((error) => String(error).slice(0, 1_000)),
  };
}

function compactLoopProposalReview(proposalReview = null) {
  if (!proposalReview) return null;
  return {
    ok: Boolean(proposalReview.ok),
    counts: boundedToolArgumentValue(proposalReview.counts || {}),
    reviews: (proposalReview.reviews || []).slice(0, 32).map((review) => ({
      index: review?.index ?? null,
      tool: review?.tool || null,
      status: review?.status || null,
      risk: (review?.risk || []).slice(0, 16).map((item) => String(item).slice(0, 256)),
      blockers: (review?.blockers || []).slice(0, 16).map((item) => String(item).slice(0, 1_000)),
      warnings: (review?.warnings || []).slice(0, 16).map((item) => String(item).slice(0, 1_000)),
    })),
  };
}

function ownershipMetrics(value) {
  return inspectRuntimeObject(value, { nodeBudget: 5_000, estimatedCharBudget: 2_000_000, stringSampleChars: 8_000 });
}

async function executeChatToolCalls({ model, workspaceRoot = null, rootDir = null, dataRoot = null, sessionId = null, conversationId = null, iteration = 0, traceLogger = null, executionPolicy = null, modelConfig = null, executionContext = null, abortSignal = null } = {}) {
  const toolCalls = normalizeNativeToolCalls(model?.choice?.toolCalls || []);
  const proposal = proposalFromNativeToolCalls(toolCalls, model?.choice?.text ?? '', executionContext);
  // A valid finish is consumed by the loop. Reject every other use before
  // action execution, including sibling actions in a mixed control batch.
  if (toolCalls.some(call => call.name === finishGroupReplyTool.function.name)) {
    return { proposal, proposalReview: { ok: false, reviews: [] },
      proposalExecution: { executed: 0, skipped: [], toolResults: [] }, toolCalls,
      callResults: toolCalls.map(call => ({ tool: call.name, callId: call.id, ok: false, error: 'finish_group_reply_not_eligible_or_not_alone' })) };
  }
  // A wait is a suspension boundary. Do not execute side-by-side actions
  // before yielding; return paired errors so the model can retry the wait alone.
  const suspension = toolCalls.find(call => ['operator_decision_wait','mod_wait'].includes(call.name));
  if (toolCalls.length > 1 && suspension) {
    return { proposal, proposalReview: { ok: false, reviews: [] },
      proposalExecution: { executed: 0, skipped: [], toolResults: [] }, toolCalls,
      callResults: toolCalls.map(call => ({ tool: call.name, callId: call.id, ok: false, error: `${suspension.name}_must_be_called_alone` })) };
  }
  const proposalReview = (await reviewProposalActions({ actions: proposal?.actions ?? [], workspaceRoot, executionContext, signal: abortSignal || executionContext?.abortSignal }));
  const proposalExecution = proposal
    ? await executeReviewedProposalActions({
        actions: proposal.actions,
        reviews: proposalReview.reviews,
        workspaceRoot,
        rootDir,
        dataRoot,
        sessionId,
        conversationId,
        executionPolicy,
        modelConfig,
        executionContext,
        traceLogger,
        artifactPrefix: `chat-${iteration}`,
        allowReviewRequired: false,
        observedToolResults: [],
          abortSignal,
      })
    : { executed: 0, skipped: [], toolResults: [] };
  const resultsByCallId = new Map((proposalExecution.nativeToolResults || proposalExecution.toolResults).map(result => [result.toolCallId, result]));
  // Provider-native transcripts require one output for every input call. A
  // malformed or policy-denied call is a failed tool result, not a missing
  // result or a terminal human-facing pseudo-blocker. That lets the model
  // correct its arguments on the next turn.
  const callResults = toolCalls.map((call, index) => {
    const action = proposal?.actions?.find((item) => item.index === index) || null;
    const review = proposalReview.reviews.find((item) => item.index === index) || null;
    const executedResult = resultsByCallId.get(call.id);
    if (executedResult) return executedResult;
    const reasons = review?.blockers?.length ? review.blockers : (action?.errors?.length ? action.errors : ['tool_call_not_executed']);
    return {
      tool: call?.name || action?.tool || null,
      ok: false,
      status: review?.status || 'not_executed',
      failureClass: action?.errors?.length ? 'invalid_tool_arguments' : 'tool_not_executed',
      error: reasons.join(', '),
      validationErrors: reasons,
      ...(toolsProfileWrites.includes(call?.name) && action?.errors?.length
        ? { warnings: ['No profile change was made. If a profile edit is needed, read TOOLS.md and supply the revision and required edit arguments.'] } : {}),
      callId: call?.id || null,
    };
  });
  return { proposal, proposalReview, proposalExecution, toolCalls, callResults };
}

function isImageAttachment(attachment = {}) {
  const type = String(attachment.type || attachment.mimeType || '').toLowerCase();
  const content = String(attachment.content || '').toLowerCase();
  return type.startsWith('image/') || content.startsWith('data:image/');
}

function modelSupportsVision({ modelConfig = null, modelAdapter = null } = {}) {
  if (modelAdapter?.supportsVision !== undefined) return Boolean(modelAdapter.supportsVision);
  const capabilities = modelConfig?.capabilities || {};
  return Boolean(modelConfig?.supportsVision || modelConfig?.vision || modelConfig?.multimodal || capabilities.vision || capabilities.images);
}

function compactImageAttachment(attachment = {}, index = 0) {
  return {
    index,
    name: String(attachment.name || `image-${index + 1}`),
    type: String(attachment.type || attachment.mimeType || 'image/*'),
    size: attachment.size ?? null,
    dataUrl: String(attachment.content || ''),
  };
}

function imageAttachments(attachments = []) {
  return attachments.filter(isImageAttachment).map(compactImageAttachment).filter((attachment) => attachment.dataUrl.startsWith('data:image/'));
}

function messageTextContent(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(messageTextContent).filter(Boolean).join('\n');
  if (typeof value !== 'object') return '';
  const type = String(value.type || '').toLowerCase();
  if (type === 'image_url' || type === 'input_image' || value.image_url || value.input_image) return '';
  return messageTextContent(value.text ?? value.content ?? value.message ?? value.output);
}

function imageFallbackPrompt(promptText, images = []) {
  if (!images.length) return promptText;
  const lines = images.map((image, index) => `- ${image.name || `image-${index + 1}`} (${image.type || 'image/*'}, ${image.size ?? 'unknown'} bytes)`);
  return `${promptText}\n\n# Image attachments\n\n${images.length} image attachment${images.length === 1 ? ' was' : 's were'} provided, but the selected model profile does not advertise vision support. Ask the user to switch to a vision-capable profile if image contents matter.\n${lines.join('\n')}`;
}

function multimodalUserMessages(promptText, images = [], baseMessages = []) {
  return [...baseMessages, {
    role: 'user',
    content: [
      { type: 'text', text: promptText },
      ...images.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } })),
    ],
  }];
}

export function modelInputForPlainTurn({ promptText, promptMessages = null, attachments = [], modelConfig = null, modelAdapter = null } = {}) {
  const images = imageAttachments(attachments);
  const messages = Array.isArray(promptMessages) && promptMessages.length ? promptMessages : null;
  if (!images.length) return { prompt: messages ? null : promptText, messages, imageCount: 0, images, vision: false, fallback: false };
  if (modelSupportsVision({ modelConfig, modelAdapter })) {
    // Images belong to the current request, not every historical user turn.
    // Keep prior user/assistant roles intact and make only the final user
    // message multimodal. Collapsing every user message into one image prompt
    // destroys the dialogue shape that the provider uses for continuity.
    if (messages) {
      const lastUserIndex = messages.reduce((latest, entry, index) => entry?.role === 'user' ? index : latest, -1);
      if (lastUserIndex >= 0) {
        const multimodalMessages = messages.map((entry, index) => index === lastUserIndex ? normalizeProviderMessage({
          ...entry,
          ...(entry.metadata ? { metadata: entry.metadata } : {}),
          content: [
            { type: 'text', text: messageTextContent(entry.content) },
            ...images.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } })),
          ],
        }) : entry);
        return { prompt: null, messages: multimodalMessages, stableMessages: messages.slice(0, lastUserIndex), imageCount: images.length, images, vision: true, fallback: false };
      }
    }
    return { prompt: null, messages: multimodalUserMessages(promptText, images), stableMessages: [], imageCount: images.length, images, vision: true, fallback: false };
  }
  if (messages) {
    const last = messages.length - 1;
    return { prompt: null, messages: messages.map((entry, index) => index === last && entry.role === 'user' ? normalizeProviderMessage({ ...entry, ...(entry.metadata ? { metadata: entry.metadata } : {}), content: imageFallbackPrompt(String(entry.content || ''), images) }) : entry), imageCount: images.length, images, vision: false, fallback: true };
  }
  return { prompt: imageFallbackPrompt(promptText, images), messages: null, imageCount: images.length, images, vision: false, fallback: true };
}

function currentUserGenerationInstruction(message = '', promptMessages = null) {
  if (String(message || '').trim()) return String(message).trim();
  const messages = Array.isArray(promptMessages) ? promptMessages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role !== 'user') continue;
    const content = messageTextContent(messages[index].content).trim();
    if (content) return content;
  }
  throw new Error('current user generation instruction is required');
}

function modelInputForFollowupPrompt(promptText, baseModelInput = null) {
  // Compatibility follow-ups still describe a bounded evidence window in prose,
  // but they must not discard the canonical role-structured request that led to
  // it. Keep the stable prefix and dialogue as messages, then append one
  // synthesized current user instruction. This gives fallback/final-synthesis
  // calls the same normalizer and manifest path as normal and vision requests.
  if (Array.isArray(baseModelInput?.messages) && baseModelInput.messages.length) {
    return {
      prompt: null,
      messages: normalizeProviderMessages([
        ...baseModelInput.messages,
        { role: 'user', content: promptText },
      ]),
    };
  }
  return { prompt: promptText, messages: null };
}

export async function runPlainModelTurn({
  prompt,
  message = '',
  shouldCallModel = true,
  modelConfig = null,
  contextThreshold = null,
  modelAdapter = null,
  persistentTurn = null,
  traceLogger = null,
  workspaceRoot = null,
  rootDir = null,
  dataRoot = null,
  sessionId = null,
  conversationId = null,
  enableChatToolLoop = false,
  stopOnNoProgress = false,
  loopWarningThreshold = 2,
  loopBlockThreshold = null,
  authorityDecision = null,
  executionPolicy: executionPolicyInput = null,
  abortSignal = null,
  attachments = [],
  executionContext = null,
  onTextDelta = null,
  onThoughtDelta = null,
  onContextUsage = null,
  liveSteering = null,
  beforeModelAttempt = null,
  reasoningParentRunId = null,
  modelRecoveryOptions = {},
} = {}) {
  if (!prompt?.text) throw new Error('prompt.text is required');
  if (!shouldCallModel) {
    return {
      model: null,
      proposal: null,
      answerText: null,
      chatToolLoop: { enabled: false, iterations: [], toolResults: [] },
      runtime: createRuntimeTurnResult({ blocker: 'model_not_called', metadata: { calledModel: false } }),
    };
  }

  let model = null;
  let recoveryAdapter = null;
  let modelCall = 0;
  let thoughtPartial = false;
  let partialAnswerText = '';
  let visibleAnswerText = '';
  let partialAnswerModelCall = null;
  let streamedThoughts = [];
  // Defined outside the provider-call setup so failed/no-callback turns still
  // return a harmless null meter value.
  let latestContextUsage = null;
  let modelInput = modelInputForPlainTurn({ promptText: prompt.text, promptMessages: prompt.modelMessages, attachments, modelConfig, modelAdapter });
  const followupBudgetPrompt = (content) => {
    const input = modelInputForFollowupPrompt(content, modelInput);
    return input.messages ? { modelMessages: input.messages } : { text: input.prompt };
  };
  // Responses chains server-side by response ID. Chat Completions needs this
  // local, provider-native transcript so prior call/result pairs survive.
  let nativeTranscript = null;
  let interruptedInput = null;
  const executionPolicy = normalizeExecutionPolicyInput(executionPolicyInput || authorityDecision);
  const executionToolSchemas = executionContext?.toolSchemas || nativeToolSchemas();
  let canFinishGroupReply = false;
  let finishedByGroupReply = false;
  let groupReplyContinuationTranscript = null;
  let groupReplyFinishMethod = null;
  let finishedByWorkflowWait = false;
  const continuationTools = groupReplySchemas(executionContext, executionToolSchemas);
  // Execution is not capped by history. These are bounded receipts only; raw
  // tool output lives in artifacts and the current evidence window, so a model
  // that keeps selecting tools cannot retain an ever-growing heap.
  const chatToolLoop = {
    enabled: Boolean(enableChatToolLoop),
    stopOnNoProgress: Boolean(stopOnNoProgress),
    loopWarningThreshold,
    loopBlockThreshold,
    iterations: [],
    toolResults: [],
    skipped: [],
    loopWarnings: [],
    terminal: null,
    omittedIterations: 0,
    omittedToolResults: 0,
    semanticInspectionStalls: [],
  };
  const promptEvidenceResults = [];
  const completedToolCallHistory = [];
  let chatHarness;
  let outputOnlyArtifact = false;
  try {
    // Fail at the conversational admission boundary, before constructing an
    // empty provider adapter. No-call/modelAdapter test paths remain valid.
    if (!modelAdapter && !modelConfig) throw Object.assign(new Error('No conversational model is available. Select a model connection and model for this agent.'), { code: 'model_selection_required' });
    if (!modelAdapter && modelConfig?.api === 'antigravity' && modelConfig.runtimeId === 'antigravity-acp') {
      chatHarness = createAntigravityChat({ config: modelConfig, executionContext, dataRoot });
    }
    recoveryAdapter = createModelRequestRecovery(modelAdapter || chatHarness || createModelAdapter({ config: persistentTurn ? {...modelConfig,persistentTurn} : modelConfig }), {
      ...modelRecoveryOptions,
      ...(chatHarness ? { maxAttempts: 1 } : {}),
      protectedValues: providerErrorSecrets(modelConfig || {}),
      beforeAttempt: beforeModelAttempt,
      prepareAttempt: executionContext?.taskCheckout ? args => executionContext.taskCheckout.prepare(args, modelConfig) : null,
      onDispatch: messages => recordStudderDispatch(prompt, messages),
      beforeDispatchAttempt: () => !outputOnlyArtifact && executionContext?.sharedContextContinuation?.assertContinuityCurrent?.(),
      onAttempt: () => { visibleAnswerText = ''; partialAnswerText = ''; partialAnswerModelCall = null; return ++modelCall; },
    });
    outputOnlyArtifact = ['image', 'audio'].includes(recoveryAdapter.outputKind);
    const adapter = outputOnlyArtifact || !enableChatToolLoop ? recoveryAdapter : await withAutoReasoning(recoveryAdapter,
      { modelConfig, executionContext, traceLogger, contextThreshold, persistentTurn, reasoningParentRunId });
    // Output-only generators are not conversational agents. Their paid request
    // receives only the current user instruction plus adapter-owned generation
    // options: never the assembled SOUL/profile/skill/memory/history prompt,
    // tools, planner context, attachments, or a follow-up model turn.
    if (outputOnlyArtifact) {
      modelInput = { prompt: currentUserGenerationInstruction(message, prompt.modelMessages), messages: null, imageCount: 0, images: [], vision: false, fallback: false };
      chatToolLoop.enabled = false;
    } else {
      modelInput = modelInputForPlainTurn({ promptText: prompt.text, promptMessages: prompt.modelMessages, attachments, modelConfig, modelAdapter: adapter });
    }
    if (!outputOnlyArtifact && modelInput.messages && prompt.persistProviderTurn) {
      await prompt.persistProviderTurn(modelInput.messages);
    }
    const steeringMessages = async (terminal = false) => {
      if (!liveSteering || outputOnlyArtifact) return [];
      if (abortSignal?.aborted) throw abortSignal.reason || new Error('agent_stopped');
      const project = input => {
        const textAttachments = (input.attachments || []).filter(a => !String(a.type).startsWith('image/'));
        const content = [input.message, ...textAttachments.map(a => `Attachment: ${a.name}\n${a.content}`)].join('\n\n');
        const prepared = modelInputForPlainTurn({ promptText: content, promptMessages: [{ role: 'user', content }], attachments: input.attachments || [], modelConfig, modelAdapter: adapter });
        return prepared.messages || [{ role: 'user', content: prepared.prompt }];
      };
      const inputs = await liveSteering.boundary({ terminal, project, precedingAssistant: terminal && !finishedByGroupReply ? model?.choice?.text : null });
      return inputs.flatMap(input => {
        const messages = input.providerMessages || project(input);
        // Non-wire attribution survives native preparation. Interrupted pairs
        // belong after the input that prompted them, not ahead of steering.
        return !input.id ? messages : messages.map(message => normalizeProviderMessage({ ...message,
          metadata: { providerMessageSource: 'live-steering', steeringId: input.id } }));
      });
    };
    const initialSteering = await steeringMessages();
    if (initialSteering.length) modelInput = { ...modelInput, prompt: null, messages: [...(modelInput.messages || [{ role: 'user', content: modelInput.prompt || prompt.text }]), ...initialSteering] };
    const toolArgs = enableChatToolLoop && !outputOnlyArtifact ? { tools: continuationTools, toolChoice: 'auto' } : {};
    if (abortSignal?.aborted) throw abortSignal.reason || new Error('agent_stopped');
    await logChatToolLoopHeapStage(traceLogger, 'chat-tool-loop-before-model-call', {
      iteration: 0,
      modelInput,
      chatToolLoop,
      promptEvidenceResults,
    });
    const withModelCall = (callback) => typeof callback === 'function'
      ? async (event) => callback({ ...event, modelCall: event.modelCall ?? modelCall })
      : null;
    const captureTextDelta = async (event) => {
      if (partialAnswerModelCall !== event.modelCall) { visibleAnswerText = ''; partialAnswerText = ''; partialAnswerModelCall = event.modelCall; }
      partialAnswerText += String(event.delta || '');
      const delivered = await onTextDelta?.(event);
      if (delivered?.chatVisible === true) visibleAnswerText += String(event.delta || '');
    };
    const captureThoughtDelta = async (event) => {
      const delivered = await onThoughtDelta?.(event);
      if (delivered?.chatVisible === true && typeof event?.delta === 'string' && event.delta) {
        const previous = streamedThoughts.at(-1);
        if (previous?.modelCall === event.modelCall) previous.text += event.delta;
        else streamedThoughts.push({ modelCall: event.modelCall, text: event.delta, ts: typeof event.ts === 'string' ? event.ts : new Date().toISOString() });
      }
    };
    // Do not enable provider streaming for a previously nonstreaming request.
    const emitTextDelta = typeof onTextDelta === 'function' ? withModelCall(captureTextDelta) : null;
    const emitThoughtDelta = typeof onThoughtDelta === 'function' ? withModelCall(event => {
      if (event.thoughtPartial === true) thoughtPartial = true;
      return captureThoughtDelta(event);
    }) : null;
    // Capture even without an external callback so the terminal receipt and
    // the active meter refer to the same latest physical request.
    const emitContextUsage = async (event) => {
      const usage = { ...event, modelCall: event.modelCall ?? modelCall };
      latestContextUsage = usage;
      await onContextUsage?.(usage);
    };
    model = await adapter.complete({ sessionId, conversationId, previousModel: model, prompt: modelInput.prompt || (modelInput.vision ? undefined : prompt.text), messages: modelInput.messages || undefined, traceLogger, signal: abortSignal || undefined, ...(!outputOnlyArtifact && emitTextDelta ? { onTextDelta: emitTextDelta } : {}), ...(!outputOnlyArtifact && emitThoughtDelta ? { onThoughtDelta: emitThoughtDelta } : {}), ...(!outputOnlyArtifact && emitContextUsage ? { onContextUsage: emitContextUsage, modelCall } : {}), ...toolArgs });
    // The adapter transcript includes provider-generated pending tool evidence
    // (notably Claude's assistant blocks). Input-only history is not that source.
    nativeTranscript = Array.isArray(model?.nativeTranscript) ? model.nativeTranscript
      : modelInput.messages || [{ role: 'user', content: modelInput.prompt || prompt.text }];
    await logChatToolLoopHeapStage(traceLogger, 'chat-tool-loop-after-model-response', {
      iteration: 0,
      model,
      chatToolLoop,
      promptEvidenceResults,
    });

    let iteration = 0;
    let toolLoopNoProgress = false;
    let terminalLoopVerdict = null;
    let pendingLoopWarning = null;
    const observedEvidence = new Set();
    const semanticInspectionHistory = new Map();
    while (true) {
    while (!finishedByGroupReply && enableChatToolLoop && !outputOnlyArtifact && hasNativeToolCalls(model) && (!stopOnNoProgress || !toolLoopNoProgress)) {
      // This control call is accepted only after a durable room reply. Consume it
      // here so it cannot become an ordinary action or require another model call.
      const [finishCall] = model.choice.toolCalls;
      if (canFinishGroupReply && model.choice.toolCalls.length === 1
        && finishCall.name === finishGroupReplyTool.function.name
        && finishCall.arguments && typeof finishCall.arguments === 'object'
        && !Array.isArray(finishCall.arguments) && Object.keys(finishCall.arguments).length === 0
        && !finishCall.argumentsError) {
        await executionContext?.groupChatContinuation?.assertCurrent?.();
        abortSignal?.throwIfAborted();
        finishedByGroupReply = true;
        groupReplyFinishMethod = 'explicit';
        break;
      }
      const loopVerdict = exactRepeatVerdict(model.choice.toolCalls, completedToolCallHistory, { loopWarningThreshold, loopBlockThreshold });
      if (loopVerdict?.action === 'block') {
        terminalLoopVerdict = loopVerdict;
        chatToolLoop.terminal = {
          outcome: 'loop_blocked',
          actor: 'runtime',
          detector: 'identical_tool_call_and_result',
          tool: loopVerdict.tool,
          attemptedCount: loopVerdict.attemptedCount,
          repeatedCompletedCalls: loopVerdict.repeatedCompletedCalls,
          callFingerprint: loopVerdict.callFingerprint,
        };
        await traceLogger?.event?.('chat-tool-loop-blocked', chatToolLoop.terminal);
        break;
      }
      pendingLoopWarning = loopVerdict?.action === 'warn' ? loopVerdict : null;
      iteration += 1;
      const toolObservations = repeatedToolCallObservations(model.choice.toolCalls, chatToolLoop.iterations);
      await traceLogger?.event?.('chat-tool-loop-observation', {
        iteration,
        planFingerprint: toolPlanFingerprint(model.choice.toolCalls),
        calls: toolObservations,
        repeatedCalls: toolObservations.filter((item) => item.repeatCount > 1).length,
      });
      // Full tool results have one short-lived owner: this iteration. Build all
      // retained state from compact receipts before the native continuation, then
      // release both the executor envelope and raw result graph immediately after
      // the adapter has serialized the paired provider continuation.
      await beforeModelAttempt?.();
      abortSignal?.throwIfAborted();
      // This is complete user-facing assistant text, not provider reasoning or
      // streamed answer fragments. The trusted continuation owns its return route.
      await executionContext?.workflowFollowThrough?.onAssistantCommentary?.({ text: model.choice.text, iteration });
      let executed = await executeChatToolCalls({ model, workspaceRoot, rootDir, dataRoot, sessionId, conversationId, iteration, traceLogger, executionPolicy, modelConfig, executionContext, abortSignal });
      let rawToolResults = executed.callResults || [];
      const nativeToolCalls = executed.toolCalls;
      const compactCalls = compactToolCalls(nativeToolCalls);
      const compactResults = rawToolResults.map((result) => compactPromptEvidenceResult(result));
      const resultSummaries = summarizeToolResults(rawToolResults);
      const proposal = executed.proposal;
      const proposalReview = executed.proposalReview;
      const skipped = compactSkippedToolActions(executed.proposalExecution.skipped || []);
      const compactExecution = {
        executed: executed.proposalExecution?.executed ?? resultSummaries.length,
        skipped,
        toolResults: resultSummaries,
        defaultInspection: Boolean(executed.proposalExecution?.defaultInspection),
      };
      const compactProposal = compactLoopProposal(proposal);
      const compactProposalReview = compactLoopProposalReview(proposalReview);
      const semanticObservations = semanticInspectionObservations(compactCalls, semanticInspectionHistory);
      compactCalls.forEach((call, index) => {
        const result = rawToolResults[index];
        if (!result) return;
        appendBoundedChatHistory(completedToolCallHistory, {
          callFingerprint: call.callFingerprint,
          outcomeFingerprint: fingerprint(normalizedToolOutcome(result)),
        }, CHAT_TOOL_CALL_HISTORY_LIMIT, 'omittedCompletedToolCalls');
      });
      await traceLogger?.event?.('chat-tool-loop-ownership', {
        iteration,
        rawToolResults: {
          count: rawToolResults.length,
          directTextChars: rawToolResults.reduce((sum, result) => sum + ['content', 'stdout', 'stderr', 'summary', 'preview', 'error'].reduce((inner, key) => inner + (typeof result?.[key] === 'string' ? result[key].length : 0), 0), 0),
        },
        compactResults: ownershipMetrics(compactResults),
        resultSummaries: ownershipMetrics(resultSummaries),
        compactProposal: ownershipMetrics(compactProposal),
        compactProposalReview: ownershipMetrics(compactProposalReview),
        compactExecution: ownershipMetrics(compactExecution),
      });
      await logChatToolLoopHeapStage(traceLogger, 'chat-tool-loop-after-tool-subagent-result', {
        iteration,
        model,
        toolResults: resultSummaries,
        chatToolLoop,
        promptEvidenceResults,
      });
      appendBoundedChatHistory(chatToolLoop.iterations, {
        iteration,
        toolCalls: compactCalls,
        proposal: compactProposal,
        proposalReview: compactProposalReview,
        proposalExecution: compactExecution,
      }, CHAT_TOOL_HISTORY_LIMIT, 'omittedIterations');
      chatToolLoop.omittedIterations = chatToolLoop.iterations.omittedIterations || 0;
      for (const item of skipped) appendBoundedChatHistory(chatToolLoop.skipped, item, CHAT_TOOL_HISTORY_LIMIT, 'omittedSkipped');
      chatToolLoop.consequences = accumulateCompletionEvidence(accumulateToolConsequences(chatToolLoop.consequences, rawToolResults), rawToolResults);
      for (const result of resultSummaries) appendBoundedChatHistory(chatToolLoop.toolResults, result, CHAT_TOOL_RESULT_HISTORY_LIMIT, 'omittedToolResults');
      chatToolLoop.omittedToolResults = chatToolLoop.toolResults.omittedToolResults || 0;
      for (const result of compactResults) appendBoundedChatHistory(promptEvidenceResults, result, CHAT_TOOL_HISTORY_LIMIT, 'omittedPromptEvidenceResults');
      chatToolLoop.omittedPromptEvidenceResults = promptEvidenceResults.omittedPromptEvidenceResults || 0;
      const noMaterialProgress = recordMaterialProgress(observedEvidence, rawToolResults) === 0;
      const semanticStalls = semanticObservations.filter((item) => item.count >= 3);
      for (const stall of semanticStalls) {
        const diagnostic = { iteration, ...stall, materialProgress: !noMaterialProgress };
        appendBoundedChatHistory(chatToolLoop.semanticInspectionStalls, diagnostic, 32, 'omittedSemanticInspectionStalls');
        await traceLogger?.event?.('chat-tool-loop-semantic-inspection-stall', diagnostic);
      }
      toolLoopNoProgress = Boolean((stopOnNoProgress && noMaterialProgress) || terminalLoopVerdict?.action === 'block');
      await traceLogger?.event?.('chat-tool-loop-evidence-window', {
        iteration,
        planFingerprint: toolPlanFingerprint(model.choice.toolCalls),
        materialProgress: !noMaterialProgress,
        toolResultCount: promptEvidenceResults.length,
        projectionAuthority: 'continuation_evidence_provider_budget',
      });
      await logChatToolLoopHeapStage(traceLogger, 'chat-tool-loop-after-iteration-state-commit', {
        iteration,
        model,
        chatToolLoop,
        promptEvidenceResults,
      });

      const warningNotice = pendingLoopWarning ? loopReceiptText(pendingLoopWarning) : null;
      if (pendingLoopWarning) {
        const warning = {
          outcome: 'loop_warning',
          actor: 'runtime',
          detector: 'identical_tool_call_and_result',
          tool: pendingLoopWarning.tool,
          attemptedCount: pendingLoopWarning.attemptedCount,
          repeatedCompletedCalls: pendingLoopWarning.repeatedCompletedCalls,
          callFingerprint: pendingLoopWarning.callFingerprint,
        };
        chatToolLoop.loopWarnings.push(warning);
        await traceLogger?.event?.('chat-tool-loop-warning', warning);
      }
      // A successful wait is a yield, not an intermediate operator update.
      // A newly admitted steer still receives the real tool results and answer.
      const waitBatch = !skipped.length && rawToolResults.length > 0 && rawToolResults.every(result => ['workflow_wait', 'mod_wait', 'operator_decision_wait'].includes(result.tool) && result.ok);
      const waitingSteering = waitBatch ? await steeringMessages(true) : null;
      if (waitBatch && !waitingSteering.length) {
        finishedByWorkflowWait = true;
        break;
      }
      // All calls in this batch have completed (including provider-native parallel
      // calls). Refresh the sender's volatile guidance before either native
      // or compatibility continuation is budgeted/serialized.
      const groupMessages = await executionContext?.groupChatContinuation?.refresh({ modelConfig, contextConfig: { contextThreshold } });
      if (groupMessages) {
        modelInput = { ...modelInput, prompt: null, messages: replaceGroupChannelMessages(modelInput.messages || [], groupMessages) };
      }
      const taskObjective = await executionContext?.taskCheckout?.refresh();
      if (taskObjective?.length) modelInput = { ...modelInput, prompt: null,
        messages: replaceTaskObjective(modelInput.messages || [{ role: 'user', content: modelInput.prompt || prompt.text }], taskObjective) };
      const sharedMessages = await executionContext?.sharedContextContinuation?.refresh();
      if (sharedMessages !== null && sharedMessages !== undefined) {
        modelInput = { ...modelInput, prompt: null, messages: replaceSharedContextMessages(modelInput.messages || [{ role: 'user', content: modelInput.prompt || prompt.text }], sharedMessages) };
      }
      // Select the provider path before constructing/budgeting compatibility
      // prose. An unused fallback must never veto a native continuation.
      const useNativeContinuation = !toolLoopNoProgress && typeof adapter.continueWithToolResults === 'function';
      const continuationBase = modelInput?.vision || modelInput?.messages?.length ? '' : prompt.text;
      const followupPrompt = useNativeContinuation ? null : toolLoopNoProgress
        ? finalAnswerAfterToolLoopPrompt({ basePrompt: continuationBase, message: '', toolResults: promptEvidenceResults, skipped: chatToolLoop.skipped, modelConfig, contextThreshold, preparePrompt: followupBudgetPrompt })
        : executedToolResultPrompt({ basePrompt: continuationBase, message: '', toolResults: promptEvidenceResults, skipped: chatToolLoop.skipped, toolCalls: model.choice.toolCalls, iteration, runtimeNotice: warningNotice, modelConfig, contextThreshold, preparePrompt: followupBudgetPrompt });
      const followupInput = useNativeContinuation ? null : modelInputForFollowupPrompt(followupPrompt, modelInput);
      await logChatToolLoopHeapStage(traceLogger, 'chat-tool-loop-after-continuation-prompt-build', { iteration, followupPrompt: useNativeContinuation ? '[provider-native tool continuation]' : followupPrompt, followupInput, chatToolLoop, promptEvidenceResults });
      if (abortSignal?.aborted) throw abortSignal.reason || new Error('agent_stopped');
      await logChatToolLoopHeapStage(traceLogger, 'chat-tool-loop-before-model-call', { iteration, followupInput, chatToolLoop, promptEvidenceResults });
      const pendingSteering = waitingSteering ?? await steeringMessages(false);
      // An async peer wake is an independent room turn, not a private caller
      // awaiting a final answer. Its own same-room post can conclude it. Keep
      // synchronous recipient and scheduled final-answer contracts unchanged.
      // Eligibility is from this clean batch, not stale success in run history.
      canFinishGroupReply = Boolean(executionContext?.groupChannelContext
        && !executionContext.groupChannelContext.scheduledJobId
        && !executionContext.agentMessageReplyTo && !pendingSteering.length
        && !toolLoopNoProgress && !skipped.length && rawToolResults.length
        && rawToolResults.every(result => result.ok
          && result.channelId === executionContext.groupChannelContext.channelId
          && (result.tool === 'group_chats_send' && result.entryId && result.deliveryId
            && ['accepted', 'delivered'].includes(result.status)
            || result.tool === 'agent_send_message' && !executionContext.groupChannelContext.peerMessage
              && result.reply?.ok && result.reply.roomEntryId)));
      // The compatibility prompt carries the repeat warning as a runtime notice.
      // Native continuations need it in the matching call output, before the
      // provider budget is applied, without changing the recorded tool outcome.
      if (useNativeContinuation && warningNotice) {
        const index = compactCalls.findIndex(call => call.callFingerprint === pendingLoopWarning.callFingerprint);
        if (index >= 0) rawToolResults = rawToolResults.map((result, i) => i === index
          ? { ...result, warnings: [...(result.warnings || []), warningNotice] } : result);
      }
      const nativeContinuation = useNativeContinuation
        ? await prepareNativeToolContinuationAsync({
            baseMessages: normalizeProviderMessages(nativeTranscript),
            toolCalls: nativeToolCalls,
            toolResults: rawToolResults,
            modelConfig,
            tools: continuationTools,
            contextThreshold,
            pendingSteering,
            groupMessages, sharedContextMessages: sharedMessages, taskObjective,
          }, { adapter, signal: abortSignal, traceLogger })
        : null;
      if (!nativeContinuation) {
        if (pendingSteering.length) {
          followupInput.messages = [...(followupInput.messages || [{ role: 'user', content: followupInput.prompt }]), ...pendingSteering];
          followupInput.prompt = null;
        }
        if (followupInput.messages) {
          const prepared = await prepareNativeToolContinuationAsync({ baseMessages: followupInput.messages, modelConfig, tools: toolLoopNoProgress ? [] : continuationTools, contextThreshold }, { adapter, signal: abortSignal, traceLogger });
          followupInput.messages = prepared.messages;
        }
      }
      if (nativeContinuation?.compacted) await traceLogger?.event?.('native-continuation-prepared', {
        compacted: true,
        estimatedTokens: nativeContinuation.inspection?.estimatedTokens ?? null,
        contextTokens: nativeContinuation.inspection?.contextTokens ?? null,
      });
      // Preserve the paired send receipts without the transient finish control.
      // If an operator steers at terminal settlement, resume from this input
      // rather than replaying an unpaired intercepted finish tool call.
      groupReplyContinuationTranscript = canFinishGroupReply
        ? nativeContinuation?.messages || followupInput.messages || [{ role: 'user', content: followupInput.prompt }]
        : null;
      model = useNativeContinuation
        ? await adapter.continueWithToolResults({
            previousModel: model,
            baseMessages: normalizeProviderMessages(nativeTranscript),
            toolCalls: nativeToolCalls,
            toolResults: rawToolResults,
            preparedMessages: nativeContinuation.messages,
            tools: continuationTools,
            toolChoice: 'auto',
            ...(canFinishGroupReply ? { allowEmptyResponse: true } : {}),
            traceLogger,
            signal: abortSignal || undefined,
            ...(emitTextDelta ? { onTextDelta: emitTextDelta } : {}),
            ...(emitThoughtDelta ? { onThoughtDelta: emitThoughtDelta } : {}),
            ...(emitContextUsage ? { onContextUsage: emitContextUsage, modelCall } : {}),
          })
        : await adapter.complete({ sessionId, conversationId, previousModel: model,
            prompt: followupInput.prompt || undefined,
            messages: followupInput.messages || undefined,
            ...(toolLoopNoProgress ? {} : { tools: continuationTools, toolChoice: 'auto' }),
            ...(canFinishGroupReply ? { allowEmptyResponse: true } : {}),
            traceLogger,
            signal: abortSignal || undefined,
            ...(emitTextDelta ? { onTextDelta: emitTextDelta } : {}),
            ...(emitThoughtDelta ? { onThoughtDelta: emitThoughtDelta } : {}),
            ...(emitContextUsage ? { onContextUsage: emitContextUsage, modelCall } : {}),
          });
      // Only the already-budgeted request, never partial provider output or
      // an executor graph, can supply an interrupted turn's historical pairs.
      if (!model?.ok) interruptedInput = nativeContinuation?.messages;
      if (!useNativeContinuation && followupInput.messages) {
        nativeTranscript = followupInput.messages;
        if (liveSteering) modelInput = { ...modelInput, messages: nativeTranscript, prompt: null };
      }
      // The adapter has now transformed raw results into bounded native receipts.
      // Do not let the executor envelope or original tool graph survive into the
      // next iteration through loop state, diagnostics, or closures.
      rawToolResults = null;
      executed = null;
      if (useNativeContinuation) {
        nativeTranscript = normalizeProviderMessages(Array.isArray(model?.nativeTranscript) ? model.nativeTranscript : nativeContinuation.messages);
      }
      // Providers reconcile opaque/signed assistant calls after generic
      // preparation. Retain that actual input, not an unsigned duplicate shell,
      // for terminal steering. The optional last assistant is this response
      // (including an intercepted finish control), not part of the paired input.
      if (canFinishGroupReply && Array.isArray(model?.nativeTranscript) && model.nativeTranscript.length) {
        groupReplyContinuationTranscript = model.nativeTranscript.at(-1)?.role === 'assistant'
          ? model.nativeTranscript.slice(0, -1) : model.nativeTranscript;
      }
      // Only adapters may recognize a well-formed, normally completed empty
      // response. The opt-in belongs to this exact post-delivery continuation;
      // never convert a failed envelope by matching its error text.
      if (canFinishGroupReply && model?.ok && model.emptyResponse === true) {
        await executionContext?.groupChatContinuation?.assertCurrent?.();
        abortSignal?.throwIfAborted();
        finishedByGroupReply = true;
        groupReplyFinishMethod = 'empty-after-delivery';
      }
      await logChatToolLoopHeapStage(traceLogger, 'chat-tool-loop-after-model-response', {
        iteration,
        model,
        chatToolLoop,
        promptEvidenceResults,
      });
    }

    if (toolLoopNoProgress) chatToolLoop.noProgress = true;
    if (terminalLoopVerdict && !chatToolLoop.terminal) {
      chatToolLoop.terminal = {
        outcome: 'loop_blocked',
        actor: 'runtime',
        detector: 'identical_tool_call_and_result',
        tool: terminalLoopVerdict.tool,
        attemptedCount: terminalLoopVerdict.attemptedCount,
        repeatedCompletedCalls: terminalLoopVerdict.repeatedCompletedCalls,
        callFingerprint: terminalLoopVerdict.callFingerprint,
      };
    }
    if (terminalLoopVerdict) {
      const finalPrompt = finalAnswerAfterToolLoopPrompt({
        preparePrompt: followupBudgetPrompt,
        basePrompt: modelInput?.vision || modelInput?.messages?.length ? '' : prompt.text,
        message: '',
        toolResults: promptEvidenceResults,
        skipped: chatToolLoop.skipped,
        runtimeNotice: loopReceiptText(terminalLoopVerdict, { terminal: true }),
        modelConfig,
        contextThreshold,
      });
      const finalInput = modelInputForFollowupPrompt(finalPrompt, modelInput);
      if (abortSignal?.aborted) throw abortSignal.reason || new Error('agent_stopped');
      model = await adapter.complete({ sessionId, conversationId, previousModel: model,
        prompt: finalInput.prompt || undefined,
        messages: finalInput.messages || undefined,
        traceLogger,
        signal: abortSignal || undefined,
        ...(emitTextDelta ? { onTextDelta: emitTextDelta } : {}),
        ...(emitThoughtDelta ? { onThoughtDelta: emitThoughtDelta } : {}),
        ...(emitContextUsage ? { onContextUsage: emitContextUsage, modelCall } : {}),
      });
    }

    // Atomically check pending input and seal only if none exists. A final
    // response arriving concurrently with Send cannot silently drop the Send.
    if (finishedByWorkflowWait || !model?.ok || outputOnlyArtifact || !liveSteering) break;
    const finalSteering = await steeringMessages(true);
    if (!finalSteering.length) break;
    canFinishGroupReply = false;
    const preceding = finishedByGroupReply ? groupReplyContinuationTranscript
      : Array.isArray(model.nativeTranscript) ? model.nativeTranscript : nativeTranscript;
    const assistantPresent = preceding?.at(-1)?.role === 'assistant' && messageTextContent(preceding.at(-1).content) === (model.choice?.text || '');
    nativeTranscript = [...(preceding || []), ...(!assistantPresent && !finishedByGroupReply ? [{ role: 'assistant', content: model.choice?.text || '' }] : []), ...finalSteering];
    finishedByGroupReply = false;
    modelInput = { ...modelInput, messages: nativeTranscript, prompt: null };
    model = await adapter.complete({ sessionId, conversationId, previousModel: model, messages: nativeTranscript, ...toolArgs, traceLogger, signal: abortSignal || undefined,
      ...(emitTextDelta ? { onTextDelta: emitTextDelta } : {}), ...(emitThoughtDelta ? { onThoughtDelta: emitThoughtDelta } : {}),
      ...(emitContextUsage ? { onContextUsage: emitContextUsage, modelCall } : {}) });
    if (!model?.ok) interruptedInput = nativeTranscript;
    toolLoopNoProgress = false;
    terminalLoopVerdict = null;
    }

  } catch (error) {
    model = modelFailureResult(error, { signal: abortSignal });
    const modelRecovery = recoveryAdapter?.recoverySummary();
    if (modelRecovery) model.modelRecovery = modelRecovery;
  } finally {
    await chatHarness?.close();
  }

  // Some adapters return a failed envelope instead of throwing on abort. Do
  // not relabel a successful model merely because cancellation arrived later.
  if (model?.ok === false && abortSignal?.aborted) model = { ...model, cancelled: true };
  if (finishedByGroupReply && model?.ok) {
    await traceLogger?.event?.('group-reply-finished', { method: groupReplyFinishMethod });
  }
  if (finishedByWorkflowWait && model?.ok) await traceLogger?.event?.('workflow-wait-yielded', {});
  const proposal = (finishedByGroupReply || finishedByWorkflowWait) && model?.ok ? null : model ? parseActionProposal(model.choice?.text ?? '', executionContext) : null;
  // Keep source bytes/file handles on this ephemeral internal field only. They
  // are persisted by the plain-chat finalizer before any session serialization.
  const generatedArtifactSources = adapterOutputArtifactsFromResult(model);
  if (model && typeof model === 'object') {
    delete model.outputArtifacts;
    delete model.output_artifacts;
  }
  const outputArtifacts = [];
  const answerText = model?.ok === false ? (partialAnswerText || (proposal?.answerText ?? null)) : proposal?.answerText ?? null;
  const runtime = createRuntimeTurnResult({
    finalText: answerText || '',
    blocker: model?.ok ? null : (model?.error || 'model_failed'),
    evidence: chatToolLoop.toolResults,
    sideChannels: [{ type: 'receipt', content: { modelOk: model?.ok ?? null, proposedActions: proposal?.actions?.length ?? 0, chatToolCalls: chatToolLoop.iterations.reduce((sum, item) => sum + item.toolCalls.length, 0), executedChatTools: chatToolLoop.consequences?.executed || 0, terminal: chatToolLoop.terminal } }],
    metadata: { calledModel: true, modelUsage: model?.usage ?? null, ...(outputArtifacts.length ? { outputArtifacts } : {}), attachments: { images: modelInput.imageCount || 0, visionUsed: Boolean(modelInput.vision), visionFallback: Boolean(modelInput.fallback) }, chatToolLoop: { enabled: chatToolLoop.enabled, iterations: chatToolLoop.iterations.length, toolResults: chatToolLoop.toolResults.length, noProgress: Boolean(chatToolLoop.noProgress), loopWarnings: chatToolLoop.loopWarnings.length, terminal: chatToolLoop.terminal, semanticInspectionStalls: chatToolLoop.semanticInspectionStalls.length, omittedPromptEvidenceResults: chatToolLoop.omittedPromptEvidenceResults || 0 } },
  });

  return { model, proposal, answerText, ...(interruptedInput ? { interruptedSegments: interruptedSegments(interruptedInput) } : {}), streamedAnswer: visibleAnswerText, streamedThoughts, ...(thoughtPartial ? { thoughtPartial: true } : {}), finishedByGroupReply: finishedByGroupReply && Boolean(model?.ok), finishedByWorkflowWait: finishedByWorkflowWait && Boolean(model?.ok), outputArtifacts, generatedArtifactSources, chatToolLoop, contextUsage: latestContextUsage || model?.contextUsage || null, runtime };
}

export const __test__ = Object.freeze({
  boundedToolArgumentValue,
  stableJson,
  fingerprint,
  toolPlanFingerprint,
  compactToolCalls,
  executedToolResultPrompt,
});

export async function runWorkLoopTurn(args = {}) {
  const { runBurrow } = await import('./runner.mjs');
  const workResult = await runBurrow(args);
  return {
    workResult,
    runtime: createRuntimeTurnResult({
      finalText: workResult.answerText || '',
      blocker: workResult.decision === 'blocked' ? (workResult.blockers || []).join(', ') || 'blocked' : null,
      evidence: workResult.proposalExecution?.toolResults || [],
      sideChannels: [
        { type: 'receipt', content: { decision: workResult.decision, runId: workResult.runId } },
        ...(workResult.verification ? [{ type: 'debug', content: { verification: workResult.verification } }] : []),
      ],
      metadata: {
        decision: workResult.decision,
        proposedActions: workResult.proposedActions?.length ?? 0,
        executedActions: workResult.proposalExecution?.executed ?? 0,
        defaultInspection: Boolean(workResult.proposalExecution?.defaultInspection),
        commit: workResult.commit ? { ok: workResult.commit.ok, skipped: workResult.commit.skipped, reason: workResult.commit.reason } : null,
      },
    }),
  };
}

// Compatibility surface: callers historically imported orchestration helpers here.
export {
  inspectionResultSummary, shouldFollowReadOnlyInspection, hasExecutedInspectionEvidence,
  hasExecutedReadFileEvidence, missingInspectionTargets, shouldForceInspectionEvidence, defaultInspectionFileList,
  runDefaultReadOnlyInspection, pendingInspectionFallback,
  compactToolCalls, boundedToolArgumentValue, stableJson, fingerprint, toolPlanFingerprint, exactRepeatVerdict,
  loopReceiptText, appendBoundedChatHistory, appendBoundedMapEntry, compactPromptEvidenceResult,
  runtimeObservationFacts, materialEvidenceKeys, recordMaterialProgress,
  repeatedToolCallObservations, semanticInspectionObservations, logChatToolLoopHeapStage,
  runProposalLoop, runVerificationGate, runCommitGate, completeMutationAfterInspection,
  completeMutationRepairAfterNoAction, completeMutationRepairAfterToolFailure,
  completeVerificationAfterMutation,
};
