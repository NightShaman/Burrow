import { traceDatabase } from './postgres-trace-store.mjs';
import { observeMod, recordMod } from './mod-observability.mjs';
import { assertRequestBytes } from './request-resource-budgets.mjs';
import { imageReference } from './mod-conversation-images.mjs';
import { executeChatCommand } from './chat-command-execution.mjs';
import { parseChatCommand, chatCommandResponse } from './chat-commands.mjs';
import { commandText, contextMeterLines } from './chat-command-presentation.mjs';
import { activeConversationLimits } from './context-preparation.mjs';
import { inspectSessionContextStatus } from './context-engine.mjs';
import { latestProviderRequest } from './provider-request-inspection.mjs';
import { contextReport } from './context-report.mjs';
import { createTraceLogger } from './trace-logger.mjs';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { searchSessionEvidence } from './session-search.mjs';
import { rm } from 'node:fs/promises';
import { validateArtifactRoot } from './artifact-root-validation.mjs';
import { resolveAttachmentArtifact, persistChatAttachments, readAttachmentArtifact, ATTACHMENT_RETENTION_DAYS } from './attachment-store.mjs';
import { prepareSessionTurnContext, compressContextForPromptPressure } from './context-preparation.mjs';
import { normalizeModelReasoningEffort } from './config.mjs';
import { createBackgroundLifecycle } from './background-lifecycle.mjs';
import { createModelAdapter } from './model-adapter.mjs';
import { resolveModelConfig } from './config.mjs';
import { runPlainModelTurn, modelInputForPlainTurn } from './runtime-orchestrator.mjs';
import { buildConversationContext } from './conversation-context.mjs';
import { normalizeProviderMessage } from './provider-messages.mjs';
import { historicalProviderMessage, historicalProviderTurnMessages } from './provider-turn-replay.mjs';
import { inspectAssembledPromptBudget } from './prompt-budget.mjs';
import { normalizeExternalTurnAttachments } from './mod-external-turn-attachments.mjs';
import { fictionalTranscriptIdentity } from './postgres-mod-conversation-store.mjs';

const invalid = () => { throw new Error('mod_capability_input_invalid'); };
// OpenAPI maxLength counts Unicode code points. Bound allocation before counting.
const identity = (value, max = 128, schemaLength = true) => { if (typeof value !== 'string' || value.length > max * 2 || !value.trim() || (schemaLength ? [...value].length : value.length) > max || !value.isWellFormed() || value.includes('\0')) invalid(); return value; };
const text = value => { if (typeof value !== 'string') invalid(); return value; };
function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  if (typeof input.operation !== 'string' || !['create', 'read', 'turns', 'submit', 'status', 'deltas', 'cancel', 'retry', 'admit', 'attempt', 'snapshot', 'history', 'list', 'update', 'delete', 'attachment', 'recall', 'inputs', 'import', 'importedHistory', 'feedback', 'command'].includes(input.operation)) invalid();
  const fields = {
    command:['conversationId','command','idempotencyKey','expectedGeneration'],
    create: ['idempotencyKey', 'connectionId', 'model', 'instructions', 'reasoningEffort', 'temperature'],
    import:['conversationId','idempotencyKey','entries'],
    feedback:['conversationId','cursor','limit'],
    inputs:['conversationId','cursor','limit','direction'], importedHistory:['conversationId','cursor','limit','direction'],
    admit: ['conversationId','idempotencyKey','message','attachments'],
    attempt: ['conversationId','idempotencyKey','inputId','speakerId','instructions'],
    recall:['conversationId','query','limit'], snapshot: ['conversationId'], history:['conversationId','cursor','limit'], list:['cursor','limit'],
    update:['conversationId','connectionId','model','instructions','reasoningEffort','temperature'], delete:['conversationId'],
    attachment:['conversationId','inputId','attachmentId'],
    read: ['conversationId'], turns: ['conversationId', 'cursor', 'limit'],
    submit: ['conversationId', 'idempotencyKey', 'speakerId', 'message', 'attachments'],
    status: ['conversationId', 'turnId'], deltas: ['conversationId', 'turnId', 'cursor', 'limit'],
    cancel: ['conversationId', 'turnId'], retry: ['conversationId', 'turnId', 'idempotencyKey'],
  }[input.operation];
  if (!fields || Object.keys(input).some(key => key !== 'operation' && !fields.includes(key))) invalid();
  for (const key of fields.filter(key => !(input.operation==='command' && key==='idempotencyKey' && input[key]===undefined) && !['cursor', 'limit', 'attachments', 'message', 'instructions','reasoningEffort','temperature','query','entries','direction','expectedGeneration'].includes(key) && !(input.operation==='update' && key!=='conversationId' && input[key]===undefined))) identity(input[key], key === 'model' ? 256 : 128);
  if (input.operation==='command' && (typeof input.command!=='string' || !input.command.startsWith('/'))) invalid();
  if (input.expectedGeneration!==undefined && (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration<0)) invalid();
  if (['create','attempt'].includes(input.operation) || input.instructions!==undefined) text(input.instructions);
  if (input.reasoningEffort!==undefined) { try { if (normalizeModelReasoningEffort(input.reasoningEffort)!==input.reasoningEffort) invalid(); } catch { invalid(); } }
  if (input.temperature!==undefined && (typeof input.temperature!=='number' || !Number.isFinite(input.temperature) || input.temperature<0 || input.temperature>2)) invalid();
  if (input.direction!==undefined && !['forward','reverse'].includes(input.direction)) invalid();
  if (input.operation==='import') {
    if (!Array.isArray(input.entries)) invalid();
    const seen=new Set();
    for (const entry of input.entries) {
      if (!entry || typeof entry!=='object' || Array.isArray(entry) || Object.keys(entry).some(key=>!['sourceId','role','speakerId','content','createdAt','attachments'].includes(key))) invalid();
      identity(entry.sourceId); if (seen.has(entry.sourceId)) invalid(); seen.add(entry.sourceId);
      if (!['user','assistant'].includes(entry.role)) invalid();
      if (entry.speakerId!==undefined) identity(entry.speakerId);
      text(entry.content);
      if (typeof entry.createdAt!=='string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(entry.createdAt) || !Number.isFinite(Date.parse(entry.createdAt))) invalid();
      normalizeExternalTurnAttachments(entry.attachments);
    }
  }
  if (input.operation==='recall') text(input.query);
  if (['submit','admit'].includes(input.operation)) text(input.message);
  if (input.operation==='list' && input.cursor!==undefined) identity(input.cursor);
  if (input.operation!=='list' && input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 19 || !/^(0|[1-9][0-9]*)$/.test(input.cursor) || BigInt(input.cursor) > 9223372036854775807n)) invalid();
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) invalid();
  return input;
}

// Capacity is measured with the actual regular-chat provider request estimator,
// including current media and configured output reservation. Never slice speech.
export function fictionalConversationPrompt({ conversation, turn, transcript, modelConfig, modelAdapter, context = null }) {
  const conversationContext = context || buildConversationContext({ transcript, limits: { rawRecentChars: Infinity, priorSummaryChars: Infinity, minRawRecentTurns: 1 } });
  const history = conversationContext.recentMessages;
  const currentId = turn.inputId || turn.retryOf || turn.id;
  const currentIndex = history.findIndex(entry => entry.id === currentId);
  const content = [turn.message, ...turn.attachments.filter(item => !item.type.startsWith('image/')).map(item => `Attachment: ${item.name}\n${item.content}`)].filter(Boolean).join('\n\n');
  const prior = history.flatMap(entry => entry.id === currentId
    ? [{role:'user',content}]
    : entry.metadata?.providerTurn
    ? historicalProviderTurnMessages(entry.metadata.providerTurn, { attachments: entry.metadata.attachments })
    : [historicalProviderMessage(entry.role === 'assistant' && entry.metadata?.speakerId ? { ...entry, content: `[Fictional speaker ${JSON.stringify(entry.metadata.speakerId)}]\n${entry.content}` } : entry)]).map(normalizeProviderMessage).filter(Boolean);
  const system = { role: 'system', content: [
    'This is a fictional conversation. Respond only as the requested fictional speaker. No tools or operational actions are available.',
    `Fictional speaker identity: ${JSON.stringify(turn.speakerId)}`, conversation.instructions, turn.instructions || '',
  ].join('\n\n') };
  const messages = [system, ...(conversationContext.priorSummary ? [{role:'system',content:conversationContext.priorSummary}] : []), ...prior];
  if (currentIndex < 0) messages.push({role:'user',content});
  // Replace the current entry in place with complete upload text. If compression
  // covered it, restore one current user message; prior uploads stay references.
  const prepared = modelInputForPlainTurn({promptMessages:messages,attachments:turn.attachments,modelConfig,modelAdapter});
  const budget = inspectAssembledPromptBudget({prompt:{modelMessages:prepared.messages || messages},modelConfig,tools:[]});
  return {text:content || ' ',modelMessages:messages,budget};
}

export function createModConversationService({ store, conversations, models, fetchImpl = fetch, resolveModel = null, modelAdapter = null, runtimeRoot = process.env.BURROW_RUNTIME_ROOT || null, contextConfig = {}, getContextConfig = null, getAttachmentRetentionDays = async () => ATTACHMENT_RETENTION_DAYS, logger = console } = {}) {
  if (!store || !conversations || !models) throw new Error('mod_conversation_dependencies_required');
  const ids = value => ({ conversationId: value.conversationId, turnId: value.id, inputId: value.inputId });
  const observe = (owner, phase, value, fn) => observeMod(owner, phase, fn, ids(value));
  const lifecycle = createBackgroundLifecycle({ name: 'mod_conversations', logger });
  const commandBarriers = new Map();
  const dispatches = new Map();
  const controllers = new Map(), receipts = new Map(), deletedConversations = new Set();
  const attachmentWorkspace = (owner,id) => runtimeRoot ? path.join(runtimeRoot,'mod-conversation-artifacts',createHash('sha256').update(owner).digest('hex'),id) : null;
  const traceRoot = (owner,id) => attachmentWorkspace(owner,id) ? path.join(attachmentWorkspace(owner,id),'traces') : null;
  async function flush(id) {
    const receipt = receipts.get(id);
    if (!receipt) return;
    receipt.writing ||= observe(receipt.args[0], 'conversation.persistence', { conversationId: receipt.args[1], id: receipt.args[2], inputId: receipt.inputId }, () => store.complete(...receipt.args)).then(async value => { receipts.delete(id); if (!controllers.has(id)) await pump(receipt.args[0],receipt.args[1]); return value; }).finally(() => { receipt.writing = null; });
    return receipt.writing;
  }
  async function terminal(owner, value, patch) {
    if (deletedConversations.has(value.conversationId)) return;
    receipts.set(value.id, { inputId: value.inputId, args: [owner, value.conversationId, value.id, patch] });
    return flush(value.id);
  }
  async function execute(owner, admitted, controller) {
    const signal = AbortSignal.any([controller.signal, lifecycle.signal]);
    let value = admitted;
    let traceLogger;
    try {
      signal.throwIfAborted();
      value = await observe(owner, 'conversation.claim', admitted, () => store.claim(owner, admitted.conversationId, admitted.id));
      if (!value) return;
      const conversation = await store.owned(owner, value.conversationId);
      const config = await (resolveModel ? resolveModel(conversation, signal) : resolveModelConfig({ modelConnectionId: conversation.connectionId, model: conversation.model, modelSettings: models, reasoningEffort: conversation.reasoningEffort, temperature: conversation.temperature, fetchImpl, abortSignal: signal }));
      const adapter = modelAdapter || createModelAdapter({ config, fetchImpl });
      if (['image', 'audio'].includes(adapter.outputKind)) throw new Error('mod_conversation_text_model_required');
      signal.throwIfAborted();
      const scope = fictionalTranscriptIdentity(owner,value.conversationId);
      const boundedConversations = await store.contextStore(owner, value.conversationId, value, conversations);
      const preparationOptions = {sessionId:value.conversationId,agentId:scope.agentId,stores:{conversations:boundedConversations},modelConfig:config,contextConfig:getContextConfig ? await getContextConfig() : contextConfig,signal};
      let prepared = await observe(owner, 'conversation.context', value, () => prepareSessionTurnContext(preparationOptions));
      let prompt = fictionalConversationPrompt({conversation,turn:value,transcript:[],context:prepared.conversationContext,modelConfig:config,modelAdapter:adapter});
      const pressurePrompt = {...prompt,modelMessages:modelInputForPlainTurn({promptMessages:prompt.modelMessages,attachments:value.attachments,modelConfig:config,modelAdapter:adapter}).messages};
      const pressure = await observe(owner, 'conversation.context', value, () => compressContextForPromptPressure({...preparationOptions,prompt:pressurePrompt,tools:[],includeProfileFiles:false}));
      if (pressure.compressed) {
        prepared = await observe(owner, 'conversation.context', value, () => prepareSessionTurnContext(preparationOptions));
        prompt = fictionalConversationPrompt({conversation,turn:value,transcript:[],context:prepared.conversationContext,modelConfig:config,modelAdapter:adapter});
      }
      if (prompt.budget.capacityKnown && prompt.budget.estimatedTokens > prompt.budget.contextTokens) throw new Error('mod_conversation_context_over_budget');
      const finalInput = modelInputForPlainTurn({promptMessages:prompt.modelMessages,attachments:value.attachments,modelConfig:config,modelAdapter:adapter});
      try { assertRequestBytes({ messages: finalInput.messages }); }
      catch (error) {
        if (error.message === 'request_body_too_large') throw new Error('mod_conversation_request_body_too_large');
        throw error;
      }
      prompt.persistProviderTurn = messages => observe(owner, 'conversation.persistence', value, () => store.providerTurn(owner, value.conversationId, value.id, messages));
      const delta = type => async event => { signal.throwIfAborted(); await observe(owner, 'conversation.streaming', value, () => store.delta(owner, value.conversationId, value.id, { ...event, type })); };
      await observe(owner, 'conversation.streaming', value, () => store.delta(owner, value.conversationId, value.id, { type: 'context', budget: prompt.budget }));
      if (traceRoot(owner,value.conversationId)) traceLogger=createTraceLogger({rootDir:traceRoot(owner,value.conversationId),runId:value.runId,sessionId:value.conversationId});
      const result = await observe(owner, 'conversation.provider', value, async () => {
        const result = await runPlainModelTurn({ traceLogger, prompt, message: value.message, modelConfig: config, modelAdapter: adapter,
        sessionId: value.conversationId, conversationId: value.conversationId,
        enableChatToolLoop: false, executionContext: { toolSchemas: [] }, attachments: value.attachments,
        abortSignal: signal, onTextDelta: delta('text'), onThoughtDelta: delta('thought'), onContextUsage: delta('context') });
      signal.throwIfAborted();
      if (result.model?.choice?.toolCalls?.length || result.model?.choice?.tool_calls?.length || result.model?.toolCalls?.length || result.model?.tool_calls?.length) throw new Error('mod_conversation_tool_call_rejected');
      if (!result.model?.ok || typeof result.model?.choice?.text !== 'string') throw new Error('mod_conversation_model_failed');
      return result;
      });
      // Raw provider speech, not action-proposal parsing, is fictional output.
      await terminal(owner, value, { status: 'succeeded', answerText: result.model.choice.text });
      recordMod(owner, 'conversation.execution', 'ok', ids(value));
    } catch (error) {
      recordMod(owner, 'conversation.execution', 'error', ids(value));
      if (receipts.has(admitted.id)) throw error; // Keep failed terminal writes for status/replay repair.
      await terminal(owner, admitted, { status: signal.aborted ? 'interrupted' : 'failed', error: signal.aborted ? lifecycle.stopped ? 'service_shutdown' : 'cancelled_by_mod' : /^(mod_conversation_|context_)[a-z_]+$/.test(error?.message || '') ? error.message : 'mod_conversation_model_failed' });
    } finally {
      await traceLogger?.terminal?.();
      controllers.delete(admitted.id);
      if (!receipts.has(admitted.id)) await pump(owner,admitted.conversationId);
    }
  }
  async function pump(owner,id) {
    if (lifecycle.stopped || deletedConversations.has(id) || commandBarriers.has(id)) return;
    try { const snapshot=await store.snapshot(owner,id); if (!snapshot.activeAttempt && snapshot.queue.length) launch(owner,snapshot.queue[0], true); } catch { /* Deletion or temporary database loss: admission/status can retry the pump. */ }
  }
  function launch(owner, value, pumped = false) {
    if (controllers.has(value.id) || deletedConversations.has(value.conversationId)) return;
    const controller = new AbortController(); controllers.set(value.id, controller);
    const done = lifecycle.track(() => observeMod(owner, 'conversation.dispatch', () => execute(owner, value, controller), ids(value), pumped ? null : undefined), 'dispatch')
      .catch(() => {}).finally(() => dispatches.delete(value.id));
    dispatches.set(value.id, {conversationId:value.conversationId, controller, done});
  }
  // Match regular cleanup's file mtime cutoff, including unlimited retention.
  async function availability(root, attachment, days) {
    const file = root && await validateArtifactRoot(runtimeRoot,root)
      ? await resolveAttachmentArtifact({agentWorkspaceRoot:root,artifactPath:attachment.artifactPath}) : null;
    const timestamp = file?.stat.mtimeMs ?? Date.parse(attachment.storedAt);
    const cutoff = Number.isFinite(timestamp) && days !== null ? timestamp + days * 86400000 : null;
    const expired = cutoff !== null && cutoff <= Date.now();
    return { available: Boolean(file) && !expired, expired, expiresAt: cutoff === null ? null : new Date(cutoff).toISOString() };
  }
  // Project copies only: execution and replay comparison still need originals.
  async function projectImages(owner, id, result) {
    if (!result) return;
    let days;
    async function row(item) {
      if (!item?.attachments?.length) return item;
      const attachments=[];
      for (const attachment of item.attachments) {
        const metadata = imageReference(attachment);
        if (metadata === attachment) { attachments.push(attachment); continue; }
        if (days === undefined) days = await getAttachmentRetentionDays();
        attachments.push({...metadata, ...await availability(attachmentWorkspace(owner,id),attachment,days)});
      }
      return {...item, attachments};
    }
    for (const key of ['turn','input','activeAttempt']) if (result[key]) result[key]=await row(result[key]);
    for (const key of ['items','queue']) if (Array.isArray(result[key])) {
      for (const [index,item] of result[key].entries()) result[key][index]=await row(item);
    }
  }
  async function submit(owner, input) {
    let payload;
    if (input.operation === 'retry') {
      const prior = await store.status(owner, input.conversationId, input.turnId);
      payload = { speakerId: prior.speakerId, message: prior.message, attachments: prior.attachments,
        // Root user turn remains stable through chains of attempts.
        retryOf: prior.retryOf || prior.id, ...(prior.inputId ? {inputId:prior.inputId,instructions:prior.instructions} : {}) };
      if (!['failed', 'interrupted'].includes(prior.status)) throw new Error('mod_conversation_retry_invalid');
    } else if (input.operation==='attempt') {
      const operator = await store.operatorInput(owner,input.conversationId,input.inputId);
      payload={inputId:operator.id,speakerId:input.speakerId,instructions:input.instructions,message:operator.message,attachments:operator.attachments,retryOf:null};
    } else {
      const attachments = normalizeExternalTurnAttachments(input.attachments).map(item => ({ ...item, id: randomUUID() }));
      if (!input.message.trim() && !attachments.length) invalid();
      payload = { speakerId: input.speakerId, message: input.message, attachments, retryOf: null };
    }
    const result = await store.submit(owner, input.conversationId, input.idempotencyKey, payload, async value => value.retryOf || value.inputId ? value : {...value,attachments:await persistChatAttachments({agentWorkspaceRoot:attachmentWorkspace(owner,input.conversationId),attachments:value.attachments,retentionDays:await getAttachmentRetentionDays()})});
    if (result.replayed) result.turn = await flush(result.turn.id) || result.turn;
    else if (lifecycle.stopped) result.turn = await terminal(owner, result.turn, { status: 'interrupted', error: 'service_shutdown' });
    else launch(owner, result.turn);
    return result;
  }
  async function command(owner,input) {
    const id=input.conversationId;
    const parsed=parseChatCommand(input.command);
    // Use the regular executor for validation, discovery, compression, context
    // inspection/presentation and status. Only ownership/cancellation adapters
    // differ: fictional cast members are never operational agent runtimes.
    commandBarriers.set(id,(commandBarriers.get(id) || 0)+1);
    try {
      const snapshot=await store.snapshot(owner,id);
      const conversation=snapshot.conversation;
      const resolveConfig=() => resolveModel ? resolveModel(conversation,lifecycle.signal) : resolveModelConfig({modelConnectionId:conversation.connectionId,model:conversation.model,modelSettings:models,reasoningEffort:conversation.reasoningEffort,temperature:conversation.temperature,fetchImpl,abortSignal:lifecycle.signal});
      const scope=fictionalTranscriptIdentity(owner,id);
      const root=attachmentWorkspace(owner,id) || runtimeRoot || process.cwd();
      const active=snapshot.activeAttempt;
      const runs=new Map(active?[[active.id,{agentId:scope.agentId,sessionId:id,runId:active.runId,phase:active.status,controller:controllers.get(active.id) || new AbortController()}]]:[]);
      const result=await store.command(owner,id,input.command,input.idempotencyKey,async ({sessions,boundary,currentRun}) => executeChatCommand({
        postgresApplication:{stores:{conversations:sessions}}, projectRoot:root,
        runtimeConfig:async () => ({modelConfig:await resolveConfig(),contextConfig:getContextConfig?await getContextConfig():contextConfig,runtimeState:{}}),
        activeChatRuns:runs, activeConversationLimits, commandText, contextMeterLines,
        resolveRuntimeTracePath:() => traceRoot(owner,id) || path.join(root,'traces'),
        latestProviderRequest:async options => {
          // Never substitute captures from the archived generation after /new.
          const runIds=await currentRun();
          for (const runId of runIds) {
            const request=await latestProviderRequest({...options,runId,requestId:options.runId===runId?options.requestId:null});
            if (request) return request;
          }
          return null;
        }, contextReport,
        inspectSessionContextStatus,
        commandBoundary:async name => {
          const receipt=await boundary(name);
          return {status:200,response:chatCommandResponse({command:name,sessionId:id,text:name==='new'?'Started a fresh conversation. Prior history was archived; it was not deleted.':receipt.interruptedAttemptIds.length?'Stopped all admitted character attempts.':'No active run in this session.',receipt})};
        },
      },{parsed,sessionId:id,agentRuntime:{agentId:scope.agentId,agentWorkspaceRoot:root},signal:lifecycle.signal}),{expectedGeneration:input.expectedGeneration});
      for (const turnId of result.response?.result?.commandReceipt?.interruptedAttemptIds || []) {
        controllers.get(turnId)?.abort(new Error('stopped_by_command'));
        receipts.delete(turnId);
      }
      return result;
    } finally {
      const count=commandBarriers.get(id)-1;
      if (count) commandBarriers.set(id,count); else commandBarriers.delete(id);
      await pump(owner,id);
    }
  }
  return Object.freeze({
    async request(owner, raw) {
      identity(owner, 128, false); const input = validate(raw);
      const { operation, conversationId, turnId } = input;
      if (['create', 'submit', 'retry','admit','attempt','update','delete','import','command'].includes(operation) && lifecycle.stopped) throw new Error('mod_conversation_service_stopped');
      // Admission belongs to lifecycle drain. Request errors are normal outcomes.
      const outcome = await lifecycle.track(async () => {
        try {
          let value;
          if (operation === 'command') value=await command(owner,input);
          else if (operation === 'create') value = await store.create(owner, input.idempotencyKey, { connectionId: input.connectionId, model: input.model, instructions: input.instructions, ...(input.reasoningEffort!==undefined?{reasoningEffort:input.reasoningEffort}:{}),...(input.temperature!==undefined?{temperature:input.temperature}:{}) });
          else if (operation==='import') {
            const entries=input.entries.map(entry=>({...entry,attachments:normalizeExternalTurnAttachments(entry.attachments)}));
            value=await store.importTranscript(owner,conversationId,input.idempotencyKey,entries,async attachments=>persistChatAttachments({agentWorkspaceRoot:attachmentWorkspace(owner,conversationId),attachments:attachments.map(item=>({...item,id:randomUUID()})),retentionDays:await getAttachmentRetentionDays()}));
          }
          else if (operation==='feedback') value=await store.feedbackPage(owner,conversationId,input);
          else if (operation==='inputs' || operation==='importedHistory') value=await store.projectionPage(owner,conversationId,input);
          else if (operation==='admit') {
            const attachments=normalizeExternalTurnAttachments(input.attachments).map(item=>({...item,id:randomUUID()}));
            if (!input.message.trim() && !attachments.length) invalid();
            // Persistence is owner-scoped; clients never supply artifact paths.
            value=await observe(owner, 'conversation.admission', input, () => store.admit(owner,conversationId,input.idempotencyKey,{message:input.message,attachments},async payload => ({...payload,attachments:await persistChatAttachments({agentWorkspaceRoot:attachmentWorkspace(owner,conversationId),attachments:payload.attachments,retentionDays:await getAttachmentRetentionDays()})})));
          }
          else if (operation==='attachment') {
            const operator=await store.operatorInput(owner,conversationId,input.inputId,undefined,true);
            const attachment=operator.attachments.find(item=>item.id===input.attachmentId);
            if (!attachment) throw new Error('mod_conversation_not_found');
            if (imageReference(attachment) !== attachment) {
              const state = await availability(attachmentWorkspace(owner,conversationId),attachment,await getAttachmentRetentionDays());
              if (!state.available) throw new Error('mod_conversation_not_found');
            }
            const artifact=await readAttachmentArtifact({agentWorkspaceRoot:attachmentWorkspace(owner,conversationId),artifactPath:attachment.artifactPath,attachment});
            if (!artifact) throw new Error('mod_conversation_not_found');
            value={attachment:artifact};
          }
          else if (operation==='recall') {
            await store.owned(owner,conversationId);
            value=await searchSessionEvidence({conversationStore:conversations,...fictionalTranscriptIdentity(owner,conversationId),query:input.query,limit:input.limit,includeSummaries:false});
          }
          else if (operation==='snapshot') { await pump(owner,conversationId); value=await store.snapshot(owner,conversationId); }
          else if (operation==='list') value=await store.inventory(owner,input);
          else if (operation==='update') { const {operation:op,conversationId:id,...patch}=input; value=await store.update(owner,conversationId,patch); }
          else if (operation==='delete') {
            // Only the store can authorize an original delete or a retry. Never
            // derive a removal target from an unrecognized caller-supplied ID.
            await store.delete(owner,conversationId);
            deletedConversations.add(conversationId);
            const draining=[];
            for (const dispatch of dispatches.values()) {
              if (dispatch.conversationId!==conversationId) continue;
              dispatch.controller.abort(new Error('conversation_deleted'));
              draining.push(dispatch.done);
            }
            for (const [id,receipt] of receipts) if (receipt.args[1]===conversationId) receipts.delete(id);
            await Promise.all(draining); // Trace finalizers can recreate the workspace.
            const workspace=attachmentWorkspace(owner,conversationId);
            if (!workspace || !await validateArtifactRoot(runtimeRoot,workspace,{missing:true})) throw new Error('mod_conversation_cleanup_unavailable');
            await traceDatabase(workspace)?.erase(workspace);
            await rm(workspace,{recursive:true,force:true});
            await store.finishCleanup(owner,conversationId);
            value={deleted:true};
          }
          else if (operation === 'read') value = { conversation: await store.owned(owner, conversationId) };
          else if (operation === 'turns' || operation === 'deltas' || operation==='history') value = await store.page(owner, conversationId, { ...input, turnId });
          else if (operation === 'submit' || operation === 'retry' || operation==='attempt') value = await observe(owner, 'conversation.admission', { ...input, id: input.turnId }, () => submit(owner, input));
          else {
            const current = await store.status(owner, conversationId, turnId);
            if (operation === 'cancel') {
              value = { turn: await observe(owner, 'conversation.persistence', current, () => store.complete(owner, conversationId, turnId, { status: 'interrupted', error: 'cancelled_by_mod' })) };
              controllers.get(turnId)?.abort(new Error('cancelled_by_mod'));
              receipts.delete(turnId);
            } else value = { turn: await flush(turnId) || current };
          }
          if (conversationId && operation !== 'attachment') await projectImages(owner,conversationId,value);
          return { value };
        } catch (error) { return { error }; }
      }, 'request');
      if (outcome.error) throw outcome.error;
      return outcome.value;
    },
    stop: reason => lifecycle.stop(reason),
    async close(reason) { await lifecycle.close(reason); for (const id of receipts.keys()) await flush(id); },
    pendingCount: () => lifecycle.health().pending,
    health: () => ({ ...lifecycle.health(), active: controllers.size, terminalReceipts: receipts.size }),
  });
}
