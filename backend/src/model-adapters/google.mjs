import { requestWindow } from '../request-window.mjs';
import { googleUsageMetadata } from './provider-responsiveness.mjs';
import { providerIdentity, providerUsageValues } from './provider-responsiveness.mjs';
import { redactStructuredJsonText } from '../redaction.mjs';
import { buildProviderMessageManifest } from './adapter-primitives.mjs';
import { randomUUID, normalizeProviderMessages, normalizeToolCall, toolOutputText, providerInputAccounting, contextUsageFromRequest, contextUsageFromResponse, contextUsageCallback, providerResponseModel, providerResponseIdentifier, readResponseTextBounded, DEFAULT_MAX_RESPONSE_BYTES } from './adapter-primitives.mjs';
import { googleNativeBase, googleNativeHeaders, googleModelId, googleSupportsChat } from './google-native-catalog.mjs';
import { invokeProviderFetch, providerTiming, settleProviderDiagnostics, providerDiagnostic, providerCallback, readProviderChunk, readProviderText } from './provider-fetch.mjs';
import { providerErrorSecrets, classifyModelFailure, providerFailureResult, markProviderEnvelopeFailure, markProviderStreamTruncated } from '../model-failure.mjs';

function partsFor(content) {
  if (!Array.isArray(content)) return content ? [{ text: String(content) }] : [];
  return content.map(p => {
    if (p.type === 'google_part') return p.part;
    if (p.type === 'text') return { text: p.text || '' };
    if (p.type === 'image_url') {
      const m = /^data:([^;]+);base64,(.+)$/s.exec(p.image_url?.url || '');
      if (m) return { inlineData: { mimeType: m[1], data: m[2] } };
    }
    throw new Error('google_content_part_unsupported');
  });
}
export function googleContents(messages) {
  const system = [], contents = [], calls = new Map();
  for (const m of messages) {
    if (['system','developer'].includes(m.role)) { system.push(...partsFor(m.content)); continue; }
    let parts;
    if (m.role === 'tool') {
      const call = calls.get(m.tool_call_id);
      if (!call) throw new Error('google_tool_result_unpaired');
      let output; try { output = JSON.parse(m.content); } catch { output = { result: m.content }; }
      parts = [{ functionResponse: { name: call.name, ...(call.nativeId ? { id: call.nativeId } : {}), response: output && typeof output === 'object' && !Array.isArray(output) ? output : { result: output } } }];
    } else {
      parts = partsFor(m.content);
      const matchedParts = new Set();
      for (const c of m.tool_calls || []) {
        const fn = c.function || c;
        // Match explicit IDs before positional ID-less calls, consuming each
        // native part once even when parallel calls share a function name.
        const native = parts.find(p => !matchedParts.has(p) && p.functionCall?.name === fn.name && p.functionCall.id === c.id)
          || parts.find(p => !matchedParts.has(p) && p.functionCall?.name === fn.name && !p.functionCall.id);
        if (native) matchedParts.add(native);
        let args; try { args = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : fn.arguments || {}; } catch { throw new Error('google_tool_arguments_invalid'); }
        calls.set(c.id, { name: fn.name, nativeId: native?.functionCall?.id });
        if (!native) parts.push({ functionCall: { name: fn.name, args } });
      }
    }
    if (parts.length) {
      const role = m.role === 'assistant' ? 'model' : 'user';
      // Parallel function responses belong in one user turn.
      if (m.role === 'tool' && contents.at(-1)?.role === 'user' && contents.at(-1).parts.every(p => p.functionResponse)) contents.at(-1).parts.push(...parts);
      else contents.push({ role, parts });
    }
  }
  return { contents, ...(system.length ? { systemInstruction: { parts: system } } : {}) };
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function googleSafetyAllowsEmpty(value) {
  return isRecord(value) && !Object.hasOwn(value, 'error') &&
    (!Object.hasOwn(value, 'blocked') || value.blocked === false) &&
    (!Object.hasOwn(value, 'blockReason') || value.blockReason === 'BLOCK_REASON_UNSPECIFIED') &&
    (!Object.hasOwn(value, 'safetyRatings') || (Array.isArray(value.safetyRatings) &&
      value.safetyRatings.every(rating => isRecord(rating) && (!Object.hasOwn(rating, 'blocked') || rating.blocked === false))));
}

function isEmptyGooglePart(part) {
  return isRecord(part) && Object.keys(part).every(key => ['text', 'thought', 'thoughtSignature'].includes(key)) &&
    (!Object.hasOwn(part, 'thought') || typeof part.thought === 'boolean') &&
    (!Object.hasOwn(part, 'thoughtSignature') || (typeof part.thoughtSignature === 'string' && !!part.thoughtSignature)) &&
    (Object.hasOwn(part, 'text')
      ? typeof part.text === 'string' && (part.thought === true || !part.text.trim())
      : Object.hasOwn(part, 'thoughtSignature'));
}

function isEmptyGoogleCandidate(candidate, partial) {
  if (!googleSafetyAllowsEmpty(candidate)) return false;
  if (candidate.finishReason !== 'STOP' && !(partial && !Object.hasOwn(candidate, 'finishReason'))) return false;
  if (!Object.hasOwn(candidate, 'content')) return true;
  const { content } = candidate;
  return isRecord(content) && Object.keys(content).every(key => key === 'role' || key === 'parts') &&
    (!Object.hasOwn(content, 'role') || content.role === 'model') &&
    (!Object.hasOwn(content, 'parts') || (Array.isArray(content.parts) && content.parts.every(isEmptyGooglePart)));
}

function isEmptyGoogleEnvelope(data, { partial = false, metadataOnly = false } = {}) {
  if (!isRecord(data) || Object.hasOwn(data, 'error')) return false;
  if (Object.hasOwn(data, 'promptFeedback') && !googleSafetyAllowsEmpty(data.promptFeedback)) return false;
  if (!Object.hasOwn(data, 'candidates')) {
    return partial && ['usageMetadata', 'promptFeedback', 'modelVersion', 'responseId'].some(key => Object.hasOwn(data, key));
  }
  const { candidates } = data;
  if (!Array.isArray(candidates) || (metadataOnly && candidates.length) || (!partial && !candidates.length)) return false;
  const indexes = new Set();
  return candidates.every((candidate, position) => {
    if (!isEmptyGoogleCandidate(candidate, partial)) return false;
    const index = Object.hasOwn(candidate, 'index') ? candidate.index : position;
    if (!Number.isInteger(index) || index < 0 || indexes.has(index)) return false;
    if (!partial && position === 0 && index !== 0) return false;
    indexes.add(index);
    return true;
  });
}

// Native SSE is GenerateContentResponse per data event, not OpenAI deltas.
// Completion owns the answer. Allow a short, absolute metadata-only grace
// period for usage in a following chunk, never a new response-sized wait.
const TRAILING_METADATA_DRAIN_MS = 50;
export async function readGoogleSse(response, { maxBytes = DEFAULT_MAX_RESPONSE_BYTES, onTextDelta, onThoughtDelta, onToolDelta, signal, allowEmptyResponse = false } = {}) {
  const parts = []; let carry = '', bytes = 0, finishReason = null, usageMetadata = null, responseModel = null, responseId = null, saw = false;
  // Keep evidence from every event because the normalized result keeps only
  // the selected output and terminal reason.
  let validEmptyStream = allowEmptyResponse === true;
  const finishes = new Map();
  const terminal = () => finishes.size > 0 && [...finishes.values()].every(Boolean);
  const consume = async (chunk, final = false, metadataOnly = false) => {
    carry += chunk;
    carry = carry.replace(/\r\n/g, '\n');
    let index;
    while ((index = carry.indexOf('\n\n')) >= 0 || (final && carry)) {
      // Switch only between events: the terminal event still owns its parts,
      // callbacks and errors, but later events can only contribute metadata.
      metadataOnly ||= terminal();
      const event = index >= 0 ? carry.slice(0,index) : carry;
      carry = index >= 0 ? carry.slice(index+2) : '';
      const payload = event.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      if (!payload) continue;
      let data;
      try { data = JSON.parse(payload); }
      catch (error) {
        validEmptyStream = false;
        if (metadataOnly) continue;
        throw error;
      }
      validEmptyStream &&= index >= 0 && isEmptyGoogleEnvelope(data, { partial: true, metadataOnly });
      saw = true;
      if (providerResponseModel(data.modelVersion)) responseModel = providerResponseModel(data.modelVersion);
      if (providerResponseIdentifier(data.responseId)) responseId = providerResponseIdentifier(data.responseId);
      if (metadataOnly) {
        if (data.usageMetadata) usageMetadata = { ...usageMetadata, ...data.usageMetadata };
        continue;
      }
      for (const [position, candidate] of (data.candidates || []).entries()) {
        const index = candidate.index ?? position;
        finishes.set(index, candidate.finishReason || finishes.get(index) || null);
      }
      if (data.error) throw markProviderEnvelopeFailure(new Error('google_stream_provider_error'), data.error);
      const c = data.candidates?.[0];
      for (const part of c?.content?.parts || []) {
        parts.push(part);
        // Native Google SSE supplies a complete functionCall part rather than
        // argument fragments. A named call with an args object is useful tool
        // content (including {}); names/IDs alone are not. Never export args.
        if (typeof part.functionCall?.name === 'string' && part.functionCall.name.length && part.functionCall.args && typeof part.functionCall.args === 'object') await onToolDelta?.();
        if (part.text) await (part.thought ? onThoughtDelta : onTextDelta)?.({ delta: part.text });
      }
      finishReason = c?.finishReason || finishReason;
      if (data.usageMetadata) usageMetadata = { ...usageMetadata, ...data.usageMetadata };
    }
  };
  if (response.body?.getReader) {
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let ended = false, timer, onAbort;
    const aborted = signal && new Promise((_, reject) => {
      onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const read = () => aborted ? Promise.race([readProviderChunk(reader), aborted]) : readProviderChunk(reader);
    try {
      while (!terminal()) {
        const { value, done } = await read();
        if (done) { ended = true; break; }
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new Error('provider_response_too_large');
        await consume(decoder.decode(value, { stream: true }));
      }
      if (ended) await consume(decoder.decode(), true);
      else {
        const expired = new Promise(resolve => { timer = setTimeout(() => resolve(null), TRAILING_METADATA_DRAIN_MS); });
        while (bytes < maxBytes) {
          // Only a subsequent transport read is best effort. Abort and local
          // parsing/callback failures are not reclassified as transport loss.
          let chunk;
          try { chunk = await Promise.race([read(), expired]); }
          catch (error) { signal?.throwIfAborted(); break; }
          signal?.throwIfAborted();
          if (!chunk) break;
          if (chunk.done) { ended = true; await consume(decoder.decode(), true, true); break; }
          bytes += chunk.value.byteLength;
          if (bytes > maxBytes) break;
          await consume(decoder.decode(chunk.value, { stream: true }), false, true);
        }
      }
      signal?.throwIfAborted();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!ended) { try { Promise.resolve(reader.cancel?.()).catch(() => {}); } catch {} }
      try { reader.releaseLock(); } catch {}
    }
  } else {
    const text = await readProviderText(response); bytes = Buffer.byteLength(text);
    if (bytes > maxBytes) throw new Error('provider_response_too_large');
    await consume(text, true);
  }
  if (!saw || !finishReason || !terminal()) throw markProviderStreamTruncated(new Error('google_stream_truncated'));
  return { candidates: [{ content: { role: 'model', parts }, finishReason }], usageMetadata,
    ...(validEmptyStream && finishes.get(0) === 'STOP' ? { validEmptyStream: true } : {}),
    ...(responseModel ? { modelVersion: responseModel } : {}), ...(responseId ? { responseId } : {}) };
}
export function createGoogleNativeModelAdapter({ config = {}, fetchImpl = fetch, clock = () => new Date().toISOString(), idFactory = randomUUID } = {}) {
  const base = googleNativeBase(config), headers = googleNativeHeaders(config), model = googleModelId(config.model), api = 'google-generative-language';
  if (!model) throw new Error('model is required');
  if (!googleSupportsChat(config)) throw new Error('google_chat_method_unsupported');
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
  const build = ({ prompt, messages, tools, maxTokens = config.maxTokens, temperature = config.temperature } = {}) => {
    const source = normalizeProviderMessages(messages?.length ? messages : [{ role: 'user', content: prompt || '' }]);
    const body = { ...googleContents(source), generationConfig: { ...(maxTokens ? { maxOutputTokens: maxTokens } : {}), ...(temperature !== undefined ? { temperature } : {}) } };
    if (tools?.length) body.tools = [{ functionDeclarations: tools.map(t => { const f=t.function || t; return { name: f.name, description: f.description || '', parametersJsonSchema: f.parameters || t.inputSchema || { type: 'object', properties: {} } }; }) }];
    return { body, source };
  };
  const estimateRequest = options => { const {body}=build(options); const {promptChars,imageCount}=providerInputAccounting([body.systemInstruction,body.contents,body.tools]); return { ...contextUsageFromRequest({ promptChars, bodyChars:JSON.stringify(body).length, imageCount, model, api, modelCall:options.modelCall, clock }), requestedOutputTokens: body.generationConfig.maxOutputTokens || 0 }; };
  const complete = async (options = {}) => {
    const requestId = idFactory(), { traceLogger, signal, onTextDelta, onThoughtDelta, onContextUsage, recoveryContext, allowEmptyResponse = false } = options;
    const modelCall = recoveryContext?.nextModelCall ? await recoveryContext.nextModelCall() : options.modelCall;
    const identity = providerIdentity(config);
    const callbackIdentity = { requestId, modelCall, ...requestWindow(config), provider:'google', providerName:identity.accountName, connectionId:identity.accountId };
    const timing = providerTiming({ identity, traceLogger, requestId, provider:'google', api, model, modelCall, contextBudgetTokens:config.contextTokens ?? config.contextWindow, clock });
    return settleProviderDiagnostics(traceLogger, async (recordResult) => {
      const {body,source} = build(options), requestContext = estimateRequest({ ...options, modelCall });
      await providerCallback(() => onContextUsage?.(contextUsageCallback(requestContext, requestContext, { stage:'request-estimate', ...callbackIdentity })));
      const streaming = typeof onTextDelta === 'function' || typeof onThoughtDelta === 'function';
      const diagnosticBody = JSON.parse(JSON.stringify(body, (key,value) => key==='thoughtSignature' ? '[redacted]' : value));
      for (const content of diagnosticBody.contents) for (const part of content.parts) if (part.thought && part.text) part.text='[redacted]';
      const providerRequestArtifact = await providerDiagnostic(() => traceLogger?.artifact?.(`provider-request-${requestId}.json`, redactStructuredJsonText(JSON.stringify(diagnosticBody)))) || null;
      await providerDiagnostic(() => traceLogger?.model?.({ stage:'model-request', providerTiming:timing.projected, ...timing.ownership, requestId, provider:'google', api, model, modelCall, url, providerRequestArtifact, providerMessageManifest:buildProviderMessageManifest(source), messageCount:body.contents.length, bodyChars:JSON.stringify(body).length, ts:clock() }));
      const response = await invokeProviderFetch(fetchImpl, streaming ? url.replace(':generateContent', ':streamGenerateContent?alt=sse') : url, { method:'POST', headers, body:JSON.stringify(body), ...(signal ? { signal } : {}) }, { traceLogger, requestId, provider:'google', api, model, modelCall, recoveryContext, clock, timing });
      let data;
      if (response.ok && streaming) data = await readGoogleSse(response, { signal, allowEmptyResponse, maxBytes: config.maxResponseBytes, onTextDelta:timing.wrap(onTextDelta,'text'), onThoughtDelta:timing.wrap(onThoughtDelta,'thought'), onToolDelta:() => { try { timing.stream('tool'); } catch {} } });
      else {
        const bounded = await readResponseTextBounded(response, config.maxResponseBytes);
        if (!bounded.ok && response.ok) throw new Error(bounded.error);
        try { data = bounded.ok ? JSON.parse(bounded.text) : {}; }
        catch { if (response.ok) throw new Error('google_response_invalid_json'); data = {}; }
      }
      const candidate = data.candidates?.[0], parts = candidate?.content?.parts || [], calls = parts.filter(p => p.functionCall).map((p,i) => normalizeToolCall({ id:p.functionCall.id || `google-call-${requestId}-${i}`, name:p.functionCall.name, arguments:p.functionCall.args },i));
      const text = parts.filter(p => !p.thought).map(p => p.text || '').join('');
      const stopped = response.ok && !data.error && candidate?.finishReason === 'STOP';
      const hasOutput = parts.some(part =>
        (!part.thought && typeof part.text === 'string' && part.text.trim()) ||
        (typeof part.functionCall?.name === 'string' && part.functionCall.name.trim()));
      const emptyResponse = stopped && !hasOutput && allowEmptyResponse === true && !signal?.aborted &&
        (streaming ? data.validEmptyStream === true : isEmptyGoogleEnvelope(data));
      // Keep ordinary provider output handling unchanged. Only the internal
      // no-op request applies the stricter empty-vs-malformed distinction.
      const ok = stopped && (emptyResponse || (allowEmptyResponse === true ? hasOutput : text.length > 0 || calls.length > 0));
      const assistant = { role:'assistant', content:parts.map(part => ({ type:'google_part', part })), ...(calls.length ? { tool_calls:calls.map(c => ({ id:c.id, type:'function', function:{ name:c.name, arguments:c.rawArguments } })) } : {}) };
      const cachedTokens = data.usageMetadata?.cachedContentTokenCount ?? null;
      const usage = googleUsageMetadata(data.usageMetadata);
      const normalizedUsage = { ...providerUsageValues(usage, { provider:'google', api }), ...(data.usageMetadata?.thoughtsTokenCount != null ? {reasoning:usage.completion_tokens_details.reasoning_tokens} : {}) };
      const contextUsage = contextUsageFromResponse(requestContext, usage, clock);
      const result = recordResult(providerFailureResult({ ok, ...(emptyResponse ? { emptyResponse: true } : {}), requestId, modelCall, provider:'google', api, model, responseModel:providerResponseModel(data.modelVersion), responseId:providerResponseIdentifier(data.responseId), status:response.status, choice:{ index:0, finishReason:candidate?.finishReason, text, message:{ role:'assistant', content:text }, toolCalls:calls }, usage, normalizedUsage, contextUsage, error:ok ? null : `google_generation_failed:${response.status}:${candidate?.finishReason || 'no_candidate'}`, raw:{ usageMetadata:data.usageMetadata }, nativeTranscript:[...source,...(parts.length ? [assistant] : [])], ...(!ok && data.error ? { modelFailure: classifyModelFailure(markProviderEnvelopeFailure({}, data.error)) } : {}), ...(!ok && signal?.aborted ? { cancelled: true } : {}) }));
      await providerCallback(() => onContextUsage?.(contextUsageCallback(requestContext, contextUsage, {
        stage:'response', ...callbackIdentity, responseModel:result.responseModel, responseId:result.responseId,
        responseStatus:response.status, responseOk:ok,
      })));
      await providerDiagnostic(() => traceLogger?.model?.({ stage:'model-response', requestId, provider:'google', api, model, modelCall, status:response.status, ok, usage, normalizedUsage, contextUsage, contextBudgetTokens:config.contextTokens ?? config.contextWindow ?? null, cachedTokens, finishReason:candidate?.finishReason || null, responseChars:text.length, streamed:streaming, ts:clock() }));
      return result;
    }, { timing, signal, protectedValues: providerErrorSecrets(config, headers) });
  };
  return { provider:'google', api, model, url, supportsVision:config.supportsVision === true || config.capabilities?.images === true, estimateRequest, complete,
    async continueWithToolResults({ previousModel, baseMessages=[], preparedMessages, toolCalls=[], toolResults=[], ...options } = {}) {
      let transcript = [...(preparedMessages?.length ? preparedMessages : baseMessages)];
      const pending = previousModel?.nativeTranscript?.at(-1);
      // Generic preparation can synthesize an unsigned call shell. Replace it
      // with the provider-native persisted sequence; signatures are opaque.
      const ids = new Set(toolCalls.map(c => c.id));
      const index = transcript.findIndex(m => m.role==='assistant' && m.tool_calls?.some(c => ids.has(c.id)));
      if (pending?.role==='assistant' && pending.tool_calls?.some(c => ids.has(c.id))) {
        if (index >= 0) transcript[index]=pending; else transcript.push(pending);
        transcript = transcript.filter((m,i) => i===index || m===pending || !(m.role==='assistant' && m.tool_calls?.some(c => ids.has(c.id))));
      }
      for (const [i,call] of toolCalls.entries()) if (!transcript.some(m => m.role==='tool' && m.tool_call_id===call.id)) transcript.push({ role:'tool', tool_call_id:call.id, content:toolOutputText(toolResults[i]) });
      if (config.contextTokens || config.contextWindow) {
        const estimate = estimateRequest({ ...options, messages:transcript });
        if (estimate.estimatedTokens > (config.contextTokens || config.contextWindow)) throw new Error('context_preparation_prompt_over_budget');
      }
      return complete({ ...options, messages:transcript });
    } };
}
