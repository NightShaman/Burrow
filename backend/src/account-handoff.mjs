import { normalizeProviderMessages } from './provider-messages.mjs';
import { hasReplayPreparation, isPreparedPoolReplay, replaySnapshot } from './pool-replay-attestation.mjs';
import { chatToolContinuationMessages, nativeToolCall } from './model-adapters/adapter-primitives.mjs';

const incomplete = () => { throw new Error('provider_pool_replay_incomplete_history'); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const populated = values => Array.isArray(values) && values.length > 0;

function canonical(messages) {
  if (!populated(messages)) incomplete();
  const normalized = normalizeProviderMessages(messages);
  if (normalized.length !== messages.length) incomplete();
  return normalized;
}

// The runtime knows which calls ran, not how the provider encodes its native
// assistant blocks. The adapter exposes those calls in neutral choice form.
function roundCalls(message, nativeToolCalls) {
  const native = nativeToolCalls(message);
  const calls = message?.tool_calls ?? [];
  if (!Array.isArray(calls) || !Array.isArray(native) || (calls.length && native.length)) incomplete();
  if ((calls.length || native.length) && message.role !== 'assistant') incomplete();
  return { calls: native.length ? native.map(nativeToolCall) : calls, native: native.length > 0 };
}

// Validate the original history AND the submitted projection. A preparation
// attests the reduction, not the correctness of the source it was given.
function provePairs(messages, nativeToolCalls, current = null) {
  const pending = new Set();
  let lastRound = null, afterReceipt = false;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const { calls, native } = roundCalls(message, nativeToolCalls);
    if (message.role === 'tool') {
      if (!pending.delete(message.tool_call_id) || message.content == null) incomplete();
      afterReceipt = true;
      continue;
    }
    // The runtime inserts one or more images immediately after their receipt,
    // potentially between two results in a parallel batch.
    if (afterReceipt && message.role === 'user' && message.metadata?.providerMessageSource === 'attachment-view-image') continue;
    afterReceipt = false;
    if (pending.size) incomplete();
    if (!calls.length) continue;
    lastRound = calls;
    for (const call of calls) {
      if (typeof call?.id !== 'string' || !call.id || pending.has(call.id)) incomplete();
      pending.add(call.id);
    }
    // The canonical projector appends a neutral shell after a pending native
    // assistant. The adapter merges precisely this pair into one request item.
    const shell = messages[index + 1];
    if (native && current && equal(calls, current) && shell?.role === 'assistant' &&
        shell.content === '' && equal(shell.tool_calls, current)) index++;
  }
  if (pending.size || (current && !equal(lastRound, current))) incomplete();
}

// Prove the execution boundary without consulting account state or re-running
// tools. Only a request-local attestation may replace the exact continuation.
export function proveHandoffTranscript(method, args, { nativeToolCalls = () => [] } = {}) {
  if (method === 'complete') {
    const messages = args.messages ?? (typeof args.prompt === 'string' ? [{ role: 'user', content: args.prompt }] : null);
    if (!populated(messages)) incomplete();
    provePairs(messages, nativeToolCalls);
    return messages;
  }
  const { previousModel, baseMessages, preparedMessages, toolCalls, toolResults } = args;
  if (method !== 'continueWithToolResults' || previousModel?.nativeTranscriptComplete !== true) incomplete();
  const priorCalls = previousModel.choice?.toolCalls;
  if (!populated(priorCalls) || !populated(toolCalls) || !populated(toolResults) || !populated(preparedMessages) ||
      priorCalls.length !== toolCalls.length || toolResults.length !== toolCalls.length) incomplete();
  for (const [index, call] of toolCalls.entries()) {
    const prior = priorCalls[index], result = toolResults[index];
    if (!call?.id || prior?.id !== call.id || prior.name !== call.name || !result ||
        !equal(prior.arguments, call.arguments) || prior.rawArguments !== call.rawArguments ||
        (result.toolCallId ?? result.callId) !== call.id) incomplete();
  }
  const prior = canonical(previousModel.nativeTranscript), base = canonical(baseMessages);
  if (replaySnapshot(prior) !== replaySnapshot(base)) incomplete();
  const current = toolCalls.map(nativeToolCall);
  const pending = roundCalls(prior.at(-1), nativeToolCalls).calls;
  if (pending.length && !equal(pending, current)) incomplete();
  provePairs(pending.length ? prior.slice(0, -1) : prior, nativeToolCalls);

  if (hasReplayPreparation(preparedMessages)) {
    // Never downgrade an invalidated attestation to an exact reconstruction:
    // removing steering can leave an otherwise exact call/result sequence.
    if (!isPreparedPoolReplay(preparedMessages, args)) incomplete();
  } else {
    const expected = chatToolContinuationMessages({ baseMessages: base, toolCalls, toolResults });
    // Normalization trims strings. A change to even the surrounding whitespace
    // of submitted text is a change to the request, not a portable reduction.
    if (replaySnapshot(canonical(preparedMessages)) !== replaySnapshot(expected) ||
        preparedMessages.some((message, i) => !equal(message.content, expected[i].content))) incomplete();
  }
  provePairs(preparedMessages, nativeToolCalls, current);
  return preparedMessages;
}
