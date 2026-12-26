import { ledgerUsageValues } from './model-adapters/provider-responsiveness.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { actionFromNativeToolCall, ALLOWED_TOOLS } from './action-proposal.mjs';
import { anthropicThinkingCapabilities, anthropicLegacyThinkingMode } from './anthropic-model-capabilities.mjs';
import { grantedMcpTool } from './mcp-menu.mjs';
import { activeModAgentProvider } from './mod-agent-runtime.mjs';
import { modToolConnectionId } from './mod-agent-tools.mjs';
import { MODEL_USAGE_AGENT, MODEL_USAGE_RECORDER, persistModelUsage } from './model-usage-recording.mjs';
import { normalizeNativeToolCalls, normalizeProviderMessages } from './provider-messages.mjs';
import { prepareNativeToolContinuationAsync } from './native-continuation-preparation.mjs';

import { MODEL_REASONING_EFFORTS as levels } from './model-settings-normalization.mjs';
const rank = effort => levels.indexOf(effort);
const key = (connectionId, name) => JSON.stringify([connectionId, name]);
const plan = calls => calls.map(({name, arguments: args, argumentsError}) => [name, args, argumentsError]);

// Resolve through the dispatch parser and the same catalog as the executor.
// These identities never confer authority. The final proposal must still pass
// the ordinary review, live grant checks and cancellation fences.
export function reasoningTriggers(calls, context, overrides, current) {
  const triggers = new Map();
  for (const [i, call] of calls.entries()) {
    const action = actionFromNativeToolCall(call, i, context);
    let connectionId = null, toolName = action.tool;
    if (toolName === 'mcp_call') {
      const resolved = grantedMcpTool({ connections: context?.mcpConnections, grants: context?.mcpTools,
        provider: action.mcpProvider, toolName: action.mcpToolName });
      if (!resolved.tool || resolved.error) continue;
      connectionId = resolved.connection.id;
      toolName = resolved.tool.name;
    } else if (toolName === 'mod_agent_tool') {
      const mod = activeModAgentProvider(context?.agentRuntime?.agent);
      if (!mod?.tools?.some(t => t.name === action.modToolName)) continue;
      connectionId = modToolConnectionId(mod.id);
      toolName = action.modToolName;
    } else if (!ALLOWED_TOOLS.has(toolName)) continue;
    const id = key(connectionId, toolName);
    const effort = overrides.get(id) ?? (connectionId === null ? 'off' : 'medium');
    if (rank(effort) > rank(current)) triggers.set(id, { connectionId, toolName, effort });
  }
  return [...triggers.values()];
}

function supported(config, adapter, persistentTurn) {
  if (persistentTurn) return [];
  const api = adapter.api ?? config.api;
  if (['anthropic-lb', 'anthropic-messages'].includes(api)) {
    const mode = config.thinkingMode ?? anthropicLegacyThinkingMode({ ...config, reasoningEffort: 'medium' });
    if (!config.thinkingMode && mode === 'enabled') return []; // legacy token budget, not output effort
    return anthropicThinkingCapabilities(config).thinkingEfforts[mode] ?? [];
  }
  if (['openai-lb', 'openai-responses', 'openai-chat-completions'].includes(api)) return config.reasoningEfforts ?? [];
  return [];
}

// The outer adapter is run-local. Never rotate the underlying adapter when
// effort changes: pool ownership, signed history and recovery limits survive.
export async function withAutoReasoning(adapter, { modelConfig = {}, executionContext, traceLogger, contextThreshold, persistentTurn, reasoningParentRunId } = {}) {
  const config = modelConfig ?? {};
  const runId = traceLogger?.runId ?? executionContext?.parentRunId;
  const auto = config.autoReasoning === true;
  const store = config[MODEL_USAGE_RECORDER];
  const configuredEffort = config.reasoningEffort ?? config.extra?.reasoning?.effort ?? 'off';
  const overrides = new Map((auto ? config.toolReasoningEfforts ?? [] : []).map(r => [key(r.connectionId, r.toolName), r.effort]));
  const available = supported(config, adapter, persistentTurn);
  const parent = reasoningParentRunId && await persistModelUsage(() => store?.reasoningParent?.(config[MODEL_USAGE_AGENT], reasoningParentRunId, auto), 'parent');
  const workId = parent?.workId || reasoningParentRunId || runId;
  // An unsupported configured value is not evidence of sufficient effort.
  // Keep the manual value on the wire but don't use it to release a batch.
  let effort = available.includes(configuredEffort) ? configuredEffort : 'off';
  let override = null;
  const effective = () => persistentTurn || (!override && effort !== configuredEffort) ? null : effort;
  const observe = data => persistModelUsage(() => traceLogger?.event?.('reasoning-request', data), 'reasoning-proof');
  const requireMinimum = async (minimum, evidence) => {
    const target = levels.find(level => rank(level) >= rank(minimum) && available.includes(level));
    if (!target) {
      await observe({ ...evidence, runId, workId, auto, configuredEffort, effectiveEffort: effective(),
        minimum, outcome: 'unsupported' });
      throw Object.assign(new Error(`Reasoning effort ${minimum} is unavailable for the selected model and mode. No held tools executed.`), { code: 'model_reasoning_effort_not_supported' });
    }
    override = effort = target;
  };
  if (auto && rank(parent?.effectiveEffort) > rank(effort)) await requireMinimum(parent.effectiveEffort, { reasoningParentRunId });

  const wrapped = { ...adapter };
  async function request(method, args, studder, held) {
    const id = randomUUID();
    const reasoning = { runId, workId, auto, configuredEffort,
      effectiveEffort: effective(),
      ...studder };
    const started = performance.now();
    let result, outcome = 'failed';
    try {
      result = await adapter[method]({ ...args, reasoningRequest: { id, reasoning,
        override } });
      args.signal?.throwIfAborted();
      if (result?.ok) {
        const next = result.choice?.toolCalls;
        outcome = !held ? 'success' : !next?.length ? 'abandoned'
          : isDeepStrictEqual(plan(held), plan(normalizeNativeToolCalls(next))) ? 'confirmed' : 'revised';
      }
      return { result, id };
    } finally {
      if (args.signal?.aborted || result?.cancelled) outcome = 'cancelled';
      const durationMs = performance.now() - started;
      if (studder) await persistModelUsage(() => store?.studderOutcome?.(id, outcome), 'studder-outcome');
      if (auto && !args.internalSummary) {
        const { input, output, total, cached } = result?.normalizedUsage ?? ledgerUsageValues(result?.usage, result);
        await observe({ ...reasoning, requestId: id, outcome, durationMs, input, output, total, cached });
      }
    }
  }
  async function invoke(method, args) {
    let { result, id } = await request(method, args);
    if (!auto || args.internalSummary) return result;
    let input = args.preparedMessages ?? args.messages ?? [{ role: 'user', content: args.prompt }];
    while (result?.ok && result.choice?.toolCalls?.length) {
      const calls = normalizeNativeToolCalls(result.choice.toolCalls);
      const triggers = reasoningTriggers(calls, executionContext, overrides, effort);
      if (!triggers.length) break;
      const studder = { studderId: randomUUID(), proposalRequestId: id, fromEffort: effective(), triggers };
      const minimum = triggers.reduce((max, t) => rank(max) > rank(t.effort) ? max : t.effort, effort);
      // Strictly increasing: a revision can require another level, never the same one.
      await requireMinimum(minimum, studder);
      args.signal?.throwIfAborted();
      const baseMessages = normalizeProviderMessages(result.nativeTranscript ?? input);
      // Protocol replies are holds, not execution receipts. Keep them out of
      // the executor, iteration history, loop detector and tool telemetry.
      const toolResults = calls.map(call => ({ tool: call.name, callId: call.id, ok: false, executed: false,
        error: 'reasoning_studder', message: `No call in this batch ran. Reconsider at ${effort} effort. Reissue the complete intended batch to confirm or revise it, or abandon it. No new authority.` }));
      const prepared = await prepareNativeToolContinuationAsync({ baseMessages, toolCalls: calls, toolResults,
        tools: args.tools, modelConfig: config, contextThreshold }, { adapter: wrapped, signal: args.signal, traceLogger });
      input = prepared.messages;
      const native = typeof adapter.continueWithToolResults === 'function';
      const { sessionId, conversationId, signal, tools, toolChoice, onTextDelta, onThoughtDelta, onContextUsage, allowEmptyResponse } = args;
      ({ result, id } = await request(native ? 'continueWithToolResults' : 'complete', {
        sessionId, conversationId, signal, tools, toolChoice, onTextDelta, onThoughtDelta, onContextUsage, allowEmptyResponse, traceLogger,
        previousModel: result, ...(native ? { baseMessages, toolCalls: calls, toolResults, preparedMessages: input } : { messages: input }),
      }, studder, calls));
    }
    return result;
  }
  for (const method of ['complete', 'continueWithToolResults']) {
    if (typeof adapter[method] === 'function') wrapped[method] = args => invoke(method, args);
  }
  return wrapped;
}
