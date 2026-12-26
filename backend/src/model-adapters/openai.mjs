import { prepareAccountHandoff } from './pool-replay.mjs';
import { requestWindow } from '../request-window.mjs';
import { applyPersistent } from './persistent-responses.mjs';
import { createHash } from 'node:crypto';
import { providerIdentity, providerUsageValues } from './provider-responsiveness.mjs';
import { invokeProviderFetch, providerTiming, settleProviderDiagnostics, providerDiagnostic, providerCallback } from './provider-fetch.mjs';
import { emptyGenerationFailure, classifyModelFailure, providerErrorSecrets, markProviderEnvelopeFailure, providerFailureResult } from '../model-failure.mjs';
import { observedEffort, wireAccountKey } from '../openai-usage-evidence.mjs';
import { apiMode, isChatGptBackendBaseUrl, isCodexBackendConfig, responsesUrl, completionUrl } from './openai-transport.mjs';
import { toolNames, responseApiTool, messagesToResponsesInput, readResponseSseBounded, normalizeResponseChoice, normalizeChoice, validateOpenAIEnvelope, portableResponsesOutputOrder } from './openai-transport.mjs';
import { responseReasoningMessage, isResponsesReasoning } from './openai-reasoning.mjs';
import { redactStructuredJsonText, redactProtectedText } from '../redaction.mjs';
import { googleCompatibleWireModel } from './google-wire.mjs';
import { readResponseTextBounded, chatToolContinuationMessages, buildProviderMessageManifest, serializedMessageHash, providerInputAccounting, contextUsageFromRequest, contextUsageFromResponse, contextUsageCallback, providerResponseModel, providerResponseIdentifier, redactHeaders, boundedText, randomUUID, nativeToolCall } from './adapter-primitives.mjs';

// Direct OAuth caches through the last eligible user item. Current-only
// records disappear on replay, so putting them between history and the task
// breaks the previous user boundary on every turn. Reinsert fresh records as
// a prefix instead: changes invalidate reuse, never replay stale authority.
const contextRecords = new Set(['mod-shared-context-provider', 'mod-agent-context-provider',
  'support-context-provider', 'task-board-objective']);
function orderChatGptRuntimeSupport(input) {
  const task = input.findLastIndex(item => item.role === 'user' && item.metadata?.providerMessageSource === 'current-task');
  if (task < 0) return input;
  const records = [];
  const dialogue = [];
  const support = [];
  for (const item of input.slice(0, task)) {
    const source = item.metadata?.providerMessageSource;
    if (item.role === 'user' && contextRecords.has(source)) records.push(item);
    else if (item.role === 'developer' && source === 'support-context-provider') support.push(item);
    else dialogue.push(item);
  }
  // Preserve roles and ordering within each group, including all native tool
  // pairs. Only the fresh wire array changes, never the archived transcript.
  const start = dialogue.findIndex(item => item.role !== 'developer' && item.role !== 'system');
  dialogue.splice(start < 0 ? dialogue.length : start, 0, ...records);
  dialogue.push(input[task], ...support);
  return dialogue.concat(input.slice(task + 1));
}

export function createOpenAICompatibleModelAdapter({ config = {}, fetchImpl = globalThis.fetch, clock = () => new Date().toISOString(), idFactory = randomUUID } = {}) {
  if (!fetchImpl) throw new Error('fetch implementation is required');
  const mode = apiMode(config);
  const turn = config.persistentTurn;
  const chatGptBackend = isChatGptBackendBaseUrl(config.baseUrl || config.apiBaseUrl || config.url);
  const codexBackend = isCodexBackendConfig(config);
  const url = mode === 'openai-responses' ? responsesUrl(config) : completionUrl(config);
  const model = config.model;
  const wireModel = googleCompatibleWireModel(config);
  // Core carries selected effort in the shared reasoning envelope. Chat
  // Completions takes it as a top-level field, unlike the Responses API.
  let wireExtra = config.extra || {};
  if (mode === 'openai-chat-completions' && wireExtra.reasoning?.effort !== undefined) {
    const { reasoning, ...extra } = wireExtra;
    wireExtra = { ...extra, reasoning_effort: extra.reasoning_effort ?? reasoning.effort };
  }
  const ENCRYPTED_INCLUDE = 'reasoning.encrypted_content';
  const configuredIncludes = Array.isArray(config.extra?.include) ? config.extra.include : [];
  let publicOpenAI = false;
  try { publicOpenAI = new URL(url).hostname === 'api.openai.com'; } catch {}
  const nativeResponses = mode === 'openai-responses' && (chatGptBackend || publicOpenAI);
  const reasoningEnabled = nativeResponses || (mode === 'openai-responses' && configuredIncludes.includes(ENCRYPTED_INCLUDE));
  // Use the resolved connection identity (not a display label or rotating
  // credential), the endpoint, and the model requested on the wire. A direct
  // adapter without a configured account may only reuse its own state.
  const reasoningOwner = reasoningEnabled ? createHash('sha256').update(JSON.stringify([config.connectionId || randomUUID(), url, config.extra?.model ?? wireModel])).digest('hex') : null;
  const compatibleTranscript = (transcript, estimate = false) => transcript?.map(message => {
    if (!message) return message;
    if (Array.isArray(message?.responsesOutputOrder) && message.responsesOutputOwner !== reasoningOwner && !estimate) {
      const { responsesOutputOwner: _orderOwner, responsesReasoning: _opaque, ...plain } = message;
      plain.responsesOutputOrder = portableResponsesOutputOrder(message.responsesOutputOrder);
      return plain;
    }
    if (!message || !Object.hasOwn(message, 'responsesReasoning') || (isResponsesReasoning(message.responsesReasoning) &&
        (estimate || message.responsesReasoning.owner === reasoningOwner))) return message;
    const { responsesReasoning: _opaque, ...plain } = message;
    return plain;
  });
  // GPT-6.1 deployments reject temperature, including values inherited from
  // connection extras. Enforce the model contract at the final wire boundary.
  const rejectsTemperature = /(?:^|\/)gpt-6[.-]1(?:-|$)/i.test(String(model || ''));

  // ChatGPT/Codex cache affinity is tied to the native session/thread headers,
  // not only to prompt_cache_key. Keep the turn token private to this adapter
  // instance; the provider may return it for subsequent calls in the same run.
  let codexTurnState = null;
  const codexAffinityId = (value) => {
    const normalized = String(value || '').trim();
    return normalized || null;
  };
  if (!model) throw new Error('model is required');

  const imageCountFor = (messages = []) => (Array.isArray(messages) ? messages : []).reduce((count, message) => count + (Array.isArray(message?.content) ? message.content.filter((part) => part?.type === 'image_url' || part?.type === 'input_image' || part?.image_url || part?.input_image).length : 0), 0);
  const textPromptCharsFor = (messages = []) => (Array.isArray(messages) ? messages : []).reduce((total, message) => {
    const contentChars = typeof message?.content === 'string' ? message.content.length
      : Array.isArray(message?.content) ? message.content.reduce((chars, part) => chars + String(part?.text || '').length, 0) : 0;
    // Responses protocol items have no content field. Their arguments/output
    // are prompt text too; ignoring them bypasses the shared continuation budget.
    const nativeChars = message?.type === 'function_call_output' ? String(message.output || '').length
      : message?.type === 'function_call' ? String(message.name || '').length + String(message.arguments || '').length : 0;
    const callChars = Array.isArray(message?.tool_calls)
      ? message.tool_calls.reduce((chars, call) => chars + String(call?.function?.name || '').length + String(call?.function?.arguments || '').length, 0) : 0;
    return total + contentChars + nativeChars + callChars;
  }, 0);

  const buildRequest = ({ prompt, messages, temperature = config.temperature ?? 0.2, maxTokens = config.maxTokens, tools = null, toolChoice = 'auto', toolContinuation = null, streaming = false, effortOverride, estimate = false } = {}) => {
    const resolvedMessages = messages || [{ role: 'user', content: String(prompt || '') }];
    const isToolContinuation = Boolean(toolContinuation?.toolCalls?.length && toolContinuation?.toolResults?.length);
    if (!isToolContinuation && (!resolvedMessages.length || !resolvedMessages.some((message) => message.content))) throw new Error('prompt or messages are required');
    const resolvedTools = Array.isArray(tools) && tools.length ? tools : null;
    const resolvedToolNames = toolNames(resolvedTools);
    // The runtime prepares native continuation messages against the real
    // provider budget. Preserve that protocol-valid sequence here; direct
    // adapter callers retain the unprepared compatibility construction.
    if (isToolContinuation && mode !== 'openai-responses' && !(Array.isArray(toolContinuation.preparedMessages) && toolContinuation.preparedMessages.length)) {
      throw new Error('native_continuation_preparation_required');
    }
    const providerContinuationMessages = isToolContinuation
      ? (Array.isArray(toolContinuation.preparedMessages) && toolContinuation.preparedMessages.length
        ? toolContinuation.preparedMessages
        : chatToolContinuationMessages({ baseMessages: toolContinuation.baseMessages || resolvedMessages, toolCalls: toolContinuation.toolCalls, toolResults: toolContinuation.toolResults }))
      : null;
    // Replay the budget-prepared transcript on every Responses continuation.
    // Codex upstream rejects previous_response_id, and proxies can hoist system
    // messages into non-inherited instructions. Replay preserves both rules and calls.
    const transcript = compatibleTranscript(providerContinuationMessages || resolvedMessages, estimate);
    let responseInput = mode === 'openai-responses'
      ? ((!isToolContinuation && !messages?.length) ? String(prompt || '') : messagesToResponsesInput(transcript, prompt, reasoningOwner, estimate, turn?.runId))
      : null;
    if (chatGptBackend && Array.isArray(responseInput)) responseInput = orderChatGptRuntimeSupport(responseInput);
    const continuationMessages = isToolContinuation && mode !== 'openai-responses' ? transcript : null;
    const body = mode === 'openai-responses'
      ? {
          model: wireModel,
          input: responseInput,
          ...(chatGptBackend || config.supportsTemperature === false ? {} : { temperature }),
          ...(resolvedTools ? { tools: resolvedTools.map(responseApiTool), tool_choice: toolChoice } : {}),
          ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
          ...(config.extra || {}),
          ...(reasoningEnabled ? { store: false } : {}),
          ...(streaming ? { stream: true } : {}),
        }
      : {
          model: wireModel,
          messages: transcript,
          ...(config.supportsTemperature === false ? {} : { temperature }),
          ...(resolvedTools ? { tools: resolvedTools, tool_choice: toolChoice } : {}),
          ...(maxTokens ? { [publicOpenAI ? 'max_completion_tokens' : 'max_tokens']: maxTokens } : {}),
          ...wireExtra,
          ...(streaming ? { stream: true } : {}),
        };
    if (effortOverride) {
      if (mode === 'openai-responses') body.reasoning = { ...body.reasoning, effort: effortOverride };
      else body.reasoning_effort = effortOverride;
    }
    if (mode === 'openai-responses') {
      // Connection extras must not replace the authoritative replay or re-enable chaining.
      body.input = responseInput;
      if (nativeResponses && !configuredIncludes.includes(ENCRYPTED_INCLUDE)) body.include = [...configuredIncludes, ENCRYPTED_INCLUDE];
      delete body.previous_response_id;
      applyPersistent(body, turn, config.persistentProfile, {hosted:publicOpenAI,chat:chatGptBackend,owner:reasoningOwner,estimate});
    }
    // ChatGPT's account/Codex backend is not the public Responses API.
    // It rejects output limits, including explicit caller or extra values.
    if (chatGptBackend) {
      delete body.max_output_tokens;
      delete body.max_tokens;
      delete body.max_completion_tokens;
    }
    if (rejectsTemperature || config.supportsTemperature === false || chatGptBackend) delete body.temperature;
    const providerMessages = mode === 'openai-responses' ? body.input : body.messages;
    const stablePrefixMessage = Array.isArray(providerMessages)
      ? providerMessages.find((message) => message?.role === 'system') || providerMessages[0]
      : null;
    const providerMessageCount = Array.isArray(providerMessages) ? providerMessages.length : 1;
    const providerMessageManifest = Array.isArray(providerMessages) ? buildProviderMessageManifest(providerMessages) : [];
    const providerPromptChars = (Array.isArray(providerMessages)
      ? textPromptCharsFor(providerMessages)
      : String(providerMessages || '').length)
      + providerInputAccounting([body.tools, body.instructions, body.response_format, body.text]).promptChars;
    delete body.allowEmptyResponse;
    const serializedBody = JSON.stringify(body);
    return { body, providerMessages, providerMessageCount, providerMessageManifest, providerPromptChars, serializedBody, resolvedTools, resolvedToolNames, stablePrefixHash: serializedMessageHash(stablePrefixMessage), continuation: isToolContinuation, nativeTranscript: mode === 'openai-responses' ? transcript : continuationMessages };
  };

  const estimateRequest = (options = {}) => {
    const request = buildRequest({ ...options, streaming: chatGptBackend || Boolean(options.streaming), estimate: true });
    return { ...contextUsageFromRequest({ promptChars: request.providerPromptChars, bodyChars: request.serializedBody.length, imageCount: imageCountFor(request.providerMessages), model, api: mode, continuation: request.continuation, modelCall: options.modelCall, clock }), requestedOutputTokens: Number(request.body.max_output_tokens || request.body.max_completion_tokens || request.body.max_tokens) || 0 };
  };

  const complete = async ({ prompt, messages, temperature = config.temperature ?? 0.2, maxTokens = config.maxTokens, tools = null, toolChoice = 'auto', traceLogger, signal = null, toolContinuation = null, onTextDelta = null, onThoughtDelta = null, onContextUsage = null, modelCall = null, recoveryContext = null, allowEmptyResponse = false } = {}) => {
    if (recoveryContext?.nextModelCall) modelCall = await recoveryContext.nextModelCall();
    const requestId = idFactory();
    const identity = providerIdentity(config);
    const evidence = {};
    const timing = providerTiming({ evidence, identity, traceLogger, requestId, provider: 'openai-compatible', api: mode, model, modelCall, contextBudgetTokens: config.contextTokens ?? config.contextWindow, clock });
    const protectedReasoning = (toolContinuation?.preparedMessages || toolContinuation?.baseMessages || messages || [])
      .flatMap(message => isResponsesReasoning(message?.responsesReasoning) ? message.responsesReasoning.items.map(item => item.encrypted_content) : [])
      .filter(value => typeof value === 'string' && value.length > 0);
    return settleProviderDiagnostics(traceLogger, async (recordResult) => {
      const headers = {
        'content-type': 'application/json',
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
        ...(config.headers || {}),
      };
      if (codexBackend) {
        const sessionId = codexAffinityId(config.codexSessionId || traceLogger?.sessionId);
        const threadId = codexAffinityId(config.codexThreadId || traceLogger?.conversationId || traceLogger?.sessionId);
        if (sessionId && !headers['session-id'] && !headers['Session-Id']) headers['session-id'] = sessionId;
        if (threadId && !headers['thread-id'] && !headers['Thread-Id']) headers['thread-id'] = threadId;
        if (codexTurnState && !headers['x-codex-turn-state'] && !headers['X-Codex-Turn-State']) headers['x-codex-turn-state'] = codexTurnState;
      }
      const streaming = chatGptBackend || typeof onTextDelta === 'function' || typeof onThoughtDelta === 'function';
      const { body, providerMessages, providerMessageCount, providerMessageManifest, providerPromptChars, serializedBody, resolvedTools, resolvedToolNames, stablePrefixHash, continuation: isToolContinuation, nativeTranscript } = buildRequest({ prompt, messages, temperature, maxTokens, tools, toolChoice, toolContinuation, streaming, effortOverride: recoveryContext?.effortOverride });
      // Keep a bounded, exact copy of the transmitted provider body for the
      // user-facing context debugger. It lives with the trace rather than in
      // the session transcript, so it cannot become model context itself.
      // Provider bodies contain the complete prompt, including the current operator
      // turn. Persist only a redacted debugger projection; the raw body is sent to
      // the provider but must not become a durable trace artifact.
      const providerRequestArtifact = await providerDiagnostic(() => traceLogger?.artifact?.(`provider-request-${requestId}.json`, redactStructuredJsonText(serializedBody, { protectedValues: protectedReasoning }))) || null;
      const callbackIdentity = { requestId, modelCall, ...requestWindow(config, body.max_output_tokens || body.max_completion_tokens || body.max_tokens), provider: 'openai-compatible', providerName: identity.accountName, connectionId: identity.accountId };
      const requestContextUsage = contextUsageFromRequest({
        promptChars: providerPromptChars,
        bodyChars: serializedBody.length,
        imageCount: imageCountFor(providerMessages),
        model,
        api: mode,
        continuation: isToolContinuation,
        modelCall,
        clock,
      });
      await providerCallback(() => onContextUsage?.(contextUsageCallback(requestContextUsage, requestContextUsage, { stage: 'request-estimate', ...callbackIdentity })));

      await providerDiagnostic(() => traceLogger?.model?.({
        stage: 'model-request', providerTiming: timing.projected, ...timing.ownership,
        requestId,
        modelCall,
        provider: 'openai-compatible',
        api: mode,
        model,
        url,
        headers: redactHeaders(headers),
        messageCount: providerMessageCount,
        promptChars: providerPromptChars,
        bodyChars: serializedBody.length,
        continuation: isToolContinuation,
        toolCount: resolvedToolNames.length,
        toolNames: resolvedToolNames,
        toolChoice: resolvedTools ? toolChoice : null,
        stablePrefixHash,
        providerMessageManifest: providerMessageManifest.map(entry => ({ ...entry, preview: redactProtectedText(entry.preview, protectedReasoning) })),
        providerRequestArtifact,
        ts: clock(),
      }));

      // Keep these fields off traces. Only the headers and final request
      // body of this physical member can identify its account and effort.
      if (chatGptBackend) evidence.accountKey = wireAccountKey(config.auth,headers);
      if (chatGptBackend || publicOpenAI) evidence.reasoningEffort = observedEffort(
        mode === 'openai-responses' ? body.reasoning?.effort : body.reasoning_effort);
      const response = await invokeProviderFetch(fetchImpl, url, { method: 'POST', headers, body: serializedBody, ...(signal ? { signal } : {}) }, { traceLogger, requestId, provider: 'openai-compatible', api: mode, model, modelCall, recoveryContext, clock, timing });
      if (codexBackend) {
        const returnedTurnState = response?.headers?.get?.('x-codex-turn-state') || response?.headers?.get?.('x-codex-turn-state-token');
        if (returnedTurnState) codexTurnState = String(returnedTurnState);
      }
      // Some OpenAI-compatible proxies silently ignore `stream: true`. Fall
      // back to their normal JSON response rather than converting a complete
      // answer into an empty streamed one.
      const providerReturnedJson = streaming && /application\/json/i.test(String(response?.headers?.get?.('content-type') || ''));
      const responseBody = streaming && response.ok && !providerReturnedJson
        ? await readResponseSseBounded(response, { mode, allowEmptyResponse, maxBytes: config.maxResponseBytes, onTextDelta: timing.wrap(onTextDelta, 'text'), onThoughtDelta: timing.wrap(onThoughtDelta, 'thought'), onToolDelta: () => { try { timing.stream('tool'); } catch {} } })
        : await readResponseTextBounded(response, config.maxResponseBytes);
      const text = responseBody.text || '';
      let data = streaming && response.ok && !providerReturnedJson ? responseBody.data : null;
      if (!streaming || !response.ok || providerReturnedJson) {
        try {
          data = responseBody.ok ? (text ? JSON.parse(text) : {}) : { error: { message: responseBody.error } };
        } catch {
          data = { raw: text };
        }
      }

      // HTTP success alone is not a completed provider generation. Apply the
      // nonstream schema gate also when a proxy ignores the streaming request.
      const providerErrorEnvelope = responseBody.ok ? data?.error : null;
      const validation = (!streaming || providerReturnedJson) && responseBody.ok ? validateOpenAIEnvelope(data, mode, allowEmptyResponse) : responseBody;
      const envelopeError = (!streaming || providerReturnedJson) ? validation.error : null;
      if (envelopeError) data = { ...data, error: { message: envelopeError } };
      const ok = Boolean(response.ok) && responseBody.ok && !envelopeError;
      const choice = ok ? (mode === 'openai-responses' ? normalizeResponseChoice(data) : normalizeChoice(data)) : null;
      const opaqueAssistant = ok && reasoningEnabled ? responseReasoningMessage(data.output, reasoningOwner, {
        role: 'assistant',
        content: choice.text,
        ...(choice.toolCalls.length ? { tool_calls: choice.toolCalls.map(nativeToolCall) } : {}),
      }) : null;
      // Keep each Responses output round together even without encrypted state;
      // separating prose from calls would lose their original item order.
      const replayAssistant = opaqueAssistant || (ok && mode === 'openai-responses'
        ? { role: 'assistant', content: choice.text, tool_calls: choice.toolCalls.map(nativeToolCall) } : null);
      if (replayAssistant && mode === 'openai-responses' && choice.outputOrder?.length) {
        replayAssistant.responsesOutputOrder = choice.outputOrder.filter(item => item.kind !== 'reasoning' || reasoningEnabled);
        replayAssistant.responsesOutputOwner = reasoningOwner;
        if (turn) {
          replayAssistant.responsesPersistentRunId = turn.runId;
          const deadline=data.output?.findLast(item=>item.type==='reasoning_deadline');
          if (deadline) turn.providerDeadlines.set(reasoningOwner,structuredClone(deadline));
        }
      }
      const result = {
        ok,
        ...(ok && validation.emptyResponse ? { emptyResponse: true } : {}),
        requestId,
        modelCall,
        provider: 'openai-compatible',
        api: mode,
        model,
        status: response.status,
        choice,
        responseId: ok ? providerResponseIdentifier(data?.id) : null,
        responseModel: providerResponseModel(data?.model),
        usage: data?.usage || null,
        normalizedUsage: providerUsageValues(data?.usage, { provider:'openai-compatible', api:mode }),
        contextUsage: contextUsageFromResponse(requestContextUsage, data?.usage || null, clock),
        error: ok ? null : (responseBody.error || data?.error?.message || `HTTP ${response.status}`),
        // Provider envelopes can include unbounded vendor-specific fields
        // (reasoning, annotations, debug payloads). Nothing outside this
        // adapter needs them; retaining one turns a compact tool call into a
        // process-lifetime heap resident object. Preserve only a bounded
        // transport receipt, or the explicit error shape expected by callers.
        raw: ok
          ? { responseBytes: responseBody.bytes, ...(streaming ? { streamedTextChars: responseBody.streamedTextChars || 0, streamFallback: providerReturnedJson } : {}) }
          : { error: { message: responseBody.error || data?.error?.message || `HTTP ${response.status}`, ...((responseBody.errorDetails || data?.error) ? { details: responseBody.errorDetails || { ...(data?.error?.type ? { type: boundedText(data.error.type, 128) } : {}), ...(data?.error?.code ? { code: boundedText(data.error.code, 128) } : {}), ...(data?.error?.param ? { param: boundedText(data.error.param, 128) } : {}), status: response.status } } : {}) } },
        // Replay the submitted transcript plus this round's assistant evidence;
        // preparation will pair its calls with the next tool outputs.
        nativeTranscript: replayAssistant ? [...nativeTranscript, replayAssistant] : nativeTranscript,
      };

      // Capture parser/HTTP provenance before response diagnostics can throw.
      if (!ok && !responseBody.ok) result.modelFailure = classifyModelFailure(responseBody, { signal });
      if (!ok && providerErrorEnvelope && (!streaming || !response.ok || providerReturnedJson)) result.modelFailure = classifyModelFailure(markProviderEnvelopeFailure({}, providerErrorEnvelope));
      if (!ok && response.ok && validation.validEmpty) result.modelFailure = emptyGenerationFailure();
      if (!ok && signal?.aborted) result.cancelled = true;
      const settledResult = recordResult(providerFailureResult(result));
      if (result.choice?.text || result.choice?.toolCalls?.length) timing.useful(result.choice?.toolCalls?.length ? 'tool' : 'final-text');
      await providerCallback(() => onContextUsage?.(contextUsageCallback(requestContextUsage, result.contextUsage, {
        stage: 'response', ...callbackIdentity, responseModel: result.responseModel, responseId: result.responseId,
        responseStatus: response.status, responseOk: ok,
      })));
      await providerDiagnostic(() => traceLogger?.model?.({
        stage: 'model-response',
        requestId,
        modelCall,
        provider: 'openai-compatible',
        api: mode,
        model,
        status: response.status,
        ok,
        usage: result.usage,
        normalizedUsage: result.normalizedUsage,
        contextUsage: result.contextUsage, contextBudgetTokens: config.contextTokens ?? config.contextWindow ?? null,
        cachedTokens: result.usage?.prompt_tokens_details?.cached_tokens ?? result.usage?.input_tokens_details?.cached_tokens ?? null,
        stablePrefixHash,
        finishReason: result.choice?.finishReason || null,
        responseChars: result.choice?.text?.length || 0,
        responseBytes: responseBody.bytes,
        streamed: streaming && !providerReturnedJson,
        streamFallback: providerReturnedJson,
        streamedTextChars: responseBody.streamedTextChars || 0,
        error: settledResult.error,
        ...(responseBody.errorDetails ? { errorDetails: settledResult.raw?.error?.details || {} } : {}),
        ts: clock(),
      }));

      return settledResult;
    }, { timing, signal, protectedValues: [...providerErrorSecrets(config), ...protectedReasoning] });
  };

  return {
    provider: 'openai-compatible',
    api: mode,
    model,
    url,
    supportsVision: Boolean(config.supportsVision || config.vision || config.multimodal || config.capabilities?.vision || config.capabilities?.images),
    prepareAccountHandoff: (method, args) => prepareAccountHandoff(method, args, 'openai'),
    estimateRequest,
    complete,
    async continueWithToolResults({ previousModel: _previousModel, baseMessages = [], toolCalls = [], toolResults = [], preparedMessages = null, ...options } = {}) {
      return complete({
        ...options,
        toolContinuation: {
          baseMessages,
          toolCalls,
          toolResults,
          preparedMessages,
        },
      });
    },
  };
}
