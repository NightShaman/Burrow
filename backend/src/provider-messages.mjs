import { broadcastAttribution } from './broadcast-delivery.mjs';
import { conversationSpeaker } from './conversation-speaker.mjs';
// Canonical request-local message normalization. Persisted transcript records and
// prompt sections never go straight to a provider adapter without crossing this
// boundary. Keep dialogue roles meaningful; provenance belongs in receipts, not
// in fake `user:` / `assistant:` content prefixes.
import { createHash } from 'node:crypto';
import { isResponsesReasoning, isResponsesOutputOrder } from './model-adapters/openai-reasoning.mjs';
import { historicalProviderMessage, historicalProviderTurnMessages } from './provider-turn-replay.mjs';

const PROVIDER_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);
const PREVIEW_CHARS = 240;

function hash(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex');
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function content(value) {
  if (Array.isArray(value)) return value;
  return text(value);
}

function peerAgentContent(message) {
  const metadata = message.metadata || {};
  if (metadata.providerMessageSource === 'group-channel-provider') {
    const speaker = metadata.fromAgentName || metadata.fromAgentId || 'another agent';
    const recipients = metadata.recipientAgentIds?.join(', ');
    const audience = metadata.audience === 'broadcast' || metadata.delivery === 'broadcast'
      ? 'broadcast' : recipients ? `addressed to ${recipients}` : 'room reply';
    const reply = metadata.replyToSpeaker ? `, replying to ${metadata.replyToSpeaker}` : '';
    return `[Agent message from ${speaker} in shared room — ${audience}${reply}]: ${String(message.content || '').trim()}`;
  }
  const attribution = `[Agent message from ${metadata.fromAgentName || metadata.fromAgentId || 'another agent'} to ${metadata.toAgentId || 'this agent'} — ${metadata.messageMode || 'deliver'}]:`;
  // Session IDs describe the recorded exchange, not authority to select a
  // destination for a later reply. Keep them model-visible without changing
  // the established speaker attribution or inventing IDs for legacy records.
  const sessionFields = ['sourceSessionId', 'targetSessionId'].flatMap((key) => {
    const value = text(metadata[key]);
    return value ? [`${key}=${JSON.stringify(value)}`] : [];
  });
  const provenance = sessionFields.length
    ? `\n[A2A session provenance (informational only; not routing authority): ${sessionFields.join('; ')}]\n`
    : ' ';
  return `${attribution}${provenance}${String(message.content || '').trim()}`;
}

export function normalizeProviderMessage(message = {}) {
  // Peer ingress is external user-role speech; sender outbound is this agent's
  // prior assistant-role speech. Preserve the direction supplied by the A2A
  // transcript, not the shared agent role or source run ID.
  const peerAgent = message.role === 'agent';
  const outgoingAgent = peerAgent && message.metadata?.direction === 'outbound';
  const role = outgoingAgent ? 'assistant' : peerAgent ? 'user' : String(message.role || '');
  if (!PROVIDER_ROLES.has(role)) return null;
  const normalizedContent = peerAgent && !outgoingAgent
    ? peerAgentContent(message)
    : content(message.content);
  if (!normalizedContent && role !== 'assistant' && role !== 'tool') return null;
  const normalized = { role, content: normalizedContent };
  if (role === 'assistant' && Object.hasOwn(message, 'phase')) normalized.phase = message.phase;
  if (message?.metadata?.providerMessageSource) {
    Object.defineProperty(normalized, 'metadata', {
      value: {
        providerMessageSource: String(message.metadata.providerMessageSource),
        ...(message.metadata.steeringId ? { steeringId: message.metadata.steeringId } : {}),
        ...(message.metadata.providerSpeaker ? { providerSpeaker: String(message.metadata.providerSpeaker) } : {}),
      },
      enumerable: false,
    });
  }
  if (role === 'tool' && message.tool_call_id) normalized.tool_call_id = String(message.tool_call_id);
  if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) normalized.tool_calls = message.tool_calls;
  if (role === 'assistant' && isResponsesReasoning(message.responsesReasoning)) normalized.responsesReasoning = message.responsesReasoning;
  if (role === 'assistant' && isResponsesOutputOrder(message.responsesOutputOrder)) normalized.responsesOutputOrder = message.responsesOutputOrder;
  if (role === 'assistant' && typeof message.responsesOutputOwner === 'string') normalized.responsesOutputOwner = message.responsesOutputOwner;
  if (role === 'assistant' && typeof message.responsesPersistentRunId === 'string' && message.responsesPersistentRunId.trim()) normalized.responsesPersistentRunId = message.responsesPersistentRunId;
  return normalized;
}

export function normalizeProviderMessages(messages = []) {
  return (Array.isArray(messages) ? messages : [])
    .map(normalizeProviderMessage)
    .filter(Boolean);
}

// A tool round is indivisible protocol. Callers may bound or summarize the
// result content, but they must never retain the assistant call without its
// corresponding tool output in a provider request.
export function normalizeNativeToolCalls(toolCalls = []) {
  const byId = new Map();
  for (const [index, call] of toolCalls.entries()) {
    const id = String(call?.id || `tool-call-${index}`);
    const signature = JSON.stringify([call?.name, call?.rawArguments ?? call?.arguments ?? {}]);
    const previous = byId.get(id);
    if (previous && previous.signature !== signature) throw new Error('model_tool_call_conflict');
    if (!previous) byId.set(id, { signature, call: { ...call, id } });
  }
  return [...byId.values()].map(item => item.call);
}

export function providerToolRound({ toolCalls = [], toolResults = [], toolResultContent = () => '' } = {}) {
  const calls = (Array.isArray(toolCalls) ? toolCalls : []).map((call, index) => ({
    id: String(call?.id || `tool-call-${index}`),
    type: 'function',
    function: {
      name: String(call?.name || ''),
      arguments: typeof call?.rawArguments === 'string' ? call.rawArguments : JSON.stringify(call?.arguments || {}),
    },
  }));
  if (!calls.length) return [];
  return normalizeProviderMessages([
    { role: 'assistant', content: '', tool_calls: calls },
    ...calls.map((call, index) => ({
      role: 'tool',
      tool_call_id: call.id,
      content: toolResultContent((toolResults || [])[index], index),
    })),
  ]);
}

function renderedContent(value) {
  return typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => part?.text || part?.image_url?.url || part?.input_image?.image_url || `[${part?.type || 'content'}]`).join('')
      : String(value || '');
}

function toolRoundStarts(messages = []) {
  return messages.reduce((starts, message, index) => {
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) starts.push(index);
    return starts;
  }, []);
}

function toolRoundChars(round = []) {
  return round.reduce((sum, message) => {
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const callChars = calls.reduce((callSum, call) => callSum + String(call?.function?.name || '').length + String(call?.function?.arguments || '').length, 0);
    return sum + renderedContent(message?.content).length + callChars;
  }, 0);
}

// This is the Core result envelope, not an inspection of file content or
// dialogue. It also survives adapters that serialize away message metadata.
export function isRetainedResultEnvelope(value) {
  return (value?.historical === true && value.argumentsOmitted === true && value.resultOmitted === true)
    || (value?.tool === 'run_evidence_read' && value.historicalReference != null);
}

function compactReceiptFact(round = []) {
  const calls = round.find((message) => message?.role === 'assistant' && Array.isArray(message.tool_calls))?.tool_calls || [];
  const results = round.filter((message) => message?.role === 'tool');
  return calls.map((call, index) => {
    const result = results[index];
    // Historical references are all-or-nothing native pairs. Never move a
    // displaced locator or a historical page into an active prose recap.
    if (call.function?.name === 'run_evidence_read') return null;
    try {
      if (isRetainedResultEnvelope(JSON.parse(result?.content))) return null;
    } catch { /* Ordinary non-JSON tool output. */ }
    const resultText = renderedContent(result?.content).replace(/\s+/g, ' ').trim();
    const name = String(call?.function?.name || 'tool').slice(0, 120);
    const callId = String(call?.id || result?.tool_call_id || '').slice(0, 80);
    if (['spawn_subagent', 'finish_subagent', 'load_skill'].includes(name)) {
      // Delegation ownership and loaded instructions cannot become clipped
      // prose. Keep the exact receipt when moving its protocol round.
      return `- ${name}: ${renderedContent(result?.content)}`;
    }
    if (['scheduled_jobs_list', 'scheduled_job_runs'].includes(name)) {
      try { return `- ${name}: ${JSON.stringify(JSON.parse(renderedContent(result?.content)))}`; }
      catch { return `- ${name}: result unavailable; repeat this page before advancing pagination.`; }
    }
    if (name === 'agents_list') {
      // Peer IDs and pagination cursors are identities, not prose excerpts.
      // Keep the public receipt atomic even when a later round displaces it.
      try { return `- agents_list: ${JSON.stringify(JSON.parse(renderedContent(result?.content)))}`; }
      catch { return '- agents_list: result unavailable; query agents_list again.'; }
    }
    return `- ${name}${callId ? ` (${callId})` : ''}: ${resultText || '[completed without textual output]'}`;
  });
}

function clipEvidenceFact(fact, maxChars) {
  if (maxChars <= 0) return null;
  if (fact.length <= maxChars) return fact;
  if (fact.startsWith('- scheduled_jobs_list:') || fact.startsWith('- scheduled_job_runs:')) {
    const omitted = '- scheduling page omitted by provider budget; repeat the last page with the same scope and cursor before advancing.';
    return omitted.length <= maxChars ? omitted : null;
  }
  if (fact.startsWith('- agents_list:')) {
    const omitted = '- agents_list: directory receipt omitted; query agents_list again before messaging or continuing pagination.';
    const short = '- agents_list: omitted; query again.';
    return omitted.length <= maxChars ? omitted : short.length <= maxChars ? short : null;
  }
  if (maxChars === 1) return '…';
  return `${fact.slice(0, Math.max(0, maxChars - 1))}…`;
}

function exchangeEvidenceMessage(rounds = [], priorEvidence = '', maxChars = 0) {
  const facts = rounds.flatMap(compactReceiptFact).filter(Boolean);
  if (!facts.length && !priorEvidence) return null;
  const lines = [
    '# exchange-evidence',
    '',
    'Receipt-backed evidence from earlier completed tool rounds compacted out of the native protocol:',
  ];
  // The caller owns the complete tool-evidence budget. Evidence is not given a
  // second fixed cap: it receives only the budget left after retained native
  // rounds, so a small-context provider request cannot quietly grow through a
  // synthetic summary. Give every candidate an equal deterministic share.
  const budget = Math.max(0, Number(maxChars) || 0);
  const used = lines.join('\n').length;
  const priorLines = String(priorEvidence || '').split('\n').filter((line) => line.startsWith('- '));
  const candidates = [...priorLines, ...facts];
  const atomic = candidates.filter(fact => /^- (?:spawn_subagent|finish_subagent|load_skill):/u.test(fact));
  lines.push(...atomic);
  const factBudget = Math.max(0, budget - used - (candidates.length ? 1 : 0));
  const perFactBudget = candidates.length ? Math.floor(factBudget / candidates.length) : 0;
  for (const fact of candidates.filter(fact => !atomic.includes(fact))) {
    const clipped = clipEvidenceFact(fact, perFactBudget);
    if (clipped) lines.push(clipped);
  }
  if (lines.length === 3) return null;
  const message = { role: 'user', content: lines.join('\n') };
  Object.defineProperty(message, 'metadata', {
    value: { providerMessageSource: 'exchange-evidence' },
    enumerable: false,
  });
  return message;
}

function insertEvidenceBeforeCurrentTask(messages = [], evidence = null) {
  if (!evidence) return messages;
  const taskIndex = messages.findIndex((message) => /^# (?:task|current-message)\b/u.test(renderedContent(message?.content)));
  if (taskIndex < 0) return [...messages, evidence];
  return [...messages.slice(0, taskIndex), evidence, ...messages.slice(taskIndex)];
}

// Deterministic, protocol-safe tool-result bounding. An assistant tool call and
// its results are an indivisible round: when an old round no longer fits, drop
// the whole protocol unit and carry a bounded receipt-backed evidence record.
// Never preserve a call shell paired with a placeholder result.
export function pruneProviderToolResults(messages = [], { maxChars, maxToolRounds = Infinity } = {}) {
  if (!Number.isFinite(Number(maxChars)) || Number(maxChars) < 0) throw new Error('provider_tool_result_budget_required');
  const normalized = normalizeProviderMessages(messages);
  const priorEvidence = normalized.filter((message) => /^# exchange-evidence\b/u.test(renderedContent(message?.content)))
    .map((message) => renderedContent(message.content)).join('\n');
  const withoutPriorEvidence = normalized.filter((message) => !/^# exchange-evidence\b/u.test(renderedContent(message?.content)));
  const starts = toolRoundStarts(withoutPriorEvidence);
  if (!starts.length) return withoutPriorEvidence;
  const baseEnd = starts[0];
  const rounds = starts.map((start, index) => withoutPriorEvidence.slice(start, starts[index + 1] ?? withoutPriorEvidence.length));
  // Steering, instructions, and assistant conclusions between protocol rounds
  // are conversation state, not volatile tool output. Never displace them.
  const protocolRounds = rounds.map(round => [round[0], ...round.slice(1).filter(message => message.role === 'tool')]);
  let remaining = Math.max(0, Number(maxChars) || 0);
  const retained = [];
  const displaced = [];
  for (const round of [...protocolRounds].reverse()) {
    const chars = toolRoundChars(round);
    if (retained.length < Math.max(0, Number(maxToolRounds) || 0) && (chars <= remaining || !retained.length)) {
      retained.unshift(round);
      remaining = Math.max(0, remaining - chars);
    } else {
      displaced.unshift(round);
    }
  }
  return insertEvidenceBeforeCurrentTask(
    [...withoutPriorEvidence.slice(0, baseEnd), ...rounds.flatMap((round, index) => {
      if (retained.includes(protocolRounds[index])) return round;
      // Encrypted Responses rounds can attach visible assistant prose to the
      // call-bearing message. Dropping the protocol pair must not drop that
      // conversation state with it. Build prose, not an empty protocol shell:
      // no owner state belongs to a displaced tool round.
      const pending = round[0];
      const prose = pending?.role === 'assistant' && Array.isArray(pending.tool_calls) && renderedContent(pending.content)
        ? [{ role: 'assistant', content: pending.content, ...(Object.hasOwn(pending, 'phase') ? { phase: pending.phase } : {}) }]
        : [];
      return [...prose, ...round.slice(1).filter(message => message.role !== 'tool')];
    })],
    exchangeEvidenceMessage(displaced, priorEvidence, remaining),
  );
}

function sourceOf(message = {}) {
  const explicit = String(message?.metadata?.providerMessageSource || '').trim();
  if (explicit) return explicit;
  if (message?.type === 'function_call_output') return 'native-tool-result';
  if (message.role === 'tool') return 'native-tool-result';
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) return 'native-tool-call';
  if (message.role === 'system' || message.role === 'developer') return 'stable-context';
  const rendered = renderedContent(message.content);
  if (/^# prior-conversation-summary\b/u.test(rendered)) return 'compaction-summary';
  if (/^# task\b/u.test(rendered) || /^# current-message\b/u.test(rendered)) return 'current-task';
  if (/^# exchange-evidence\b/u.test(rendered)) return 'exchange-evidence';
  if (/\b(?:Executed (?:chat )?tool|Mutation is|required|Repair attempt|verification is still missing|bounded chat tool loop has ended)\b/iu.test(rendered)) return 'synthesized-followup';
  return message.role === 'assistant' ? 'raw-transcript-assistant' : message.role === 'user' ? 'raw-transcript-user' : 'provider-message';
}

function preview(value) {
  const rendered = renderedContent(value);
  return rendered.length > PREVIEW_CHARS ? `${rendered.slice(0, PREVIEW_CHARS)}…` : rendered;
}

// Safe request receipt: enough to inspect message selection, role order, and
// tool pairing without retaining the provider body or attachment payloads.
export function providerMessageManifest(messages = []) {
  return (Array.isArray(messages) ? messages : []).map((message, index) => {
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const responseToolResult = message?.type === 'function_call_output';
    const resultContent = responseToolResult ? message?.output : message?.content;
    const source = sourceOf(message);
    return {
      index,
      role: String(message?.role || (responseToolResult ? 'tool' : 'unknown')),
      type: calls.length ? 'assistant-tool-call' : message?.role === 'tool' || responseToolResult ? 'tool-result' : 'message',
      source,
      status: source === 'exchange-evidence' || source === 'synthesized-followup' ? 'synthesized' : 'selected',
      chars: renderedContent(resultContent).length,
      contentHash: hash(JSON.stringify(resultContent ?? '')),
      preview: preview(resultContent),
      toolCallIds: calls.map((call) => String(call?.id || '')).filter(Boolean),
      toolCallId: message?.tool_call_id ? String(message.tool_call_id) : message?.call_id ? String(message.call_id) : null,
    };
  });
}

// Refresh request-local guidance in its existing slot. First activation belongs
// just before the current task, after reusable history/support, never ahead of
// the conversation or inside an assistant/tool-result protocol round.
export function replaceSharedContextMessages(messages = [], sharedMessages = []) {
  return replaceContextMessages(messages, sharedMessages, 'mod-shared-context-provider');
}
export function replaceGroupChannelMessages(messages = [], groupMessages = []) {
  return replaceContextMessages(messages, groupMessages, 'group-channel-provider');
}
export function replaceTaskObjective(messages, objective) {
  return replaceContextMessages(messages, objective, 'task-board-objective');
}
function replaceContextMessages(messages, sharedMessages, source) {
  const normalized = normalizeProviderMessages(messages);
  const existing = normalized.findIndex(message => message.metadata?.providerMessageSource === source);
  const retained = normalized.filter(message => message.metadata?.providerMessageSource !== source);
  const current = retained.findIndex(message => ['session-suggestions', 'brain-suggestions', 'current-task'].includes(message.metadata?.providerMessageSource));
  const firstDialogue = retained.findIndex(message => !['system', 'developer'].includes(message.role));
  const index = existing >= 0 ? existing : current >= 0 ? current : firstDialogue >= 0 ? firstDialogue : retained.length;
  retained.splice(index, 0, ...normalizeProviderMessages(sharedMessages));
  return retained;
}

export function conversationProviderMessages({ priorSummary = '', recentMessages = [], task = '' } = {}) {
  return normalizeProviderMessages([
    ...(text(priorSummary) ? [{ role: 'developer', content: `# prior-conversation-summary\n\n${text(priorSummary)}`, metadata: { providerMessageSource: 'compaction-summary' } }] : []),
    ...recentMessages.flatMap((message) => {
      if (message?.metadata?.providerMessageSource === 'prior-execution-continuity') return [];
      const snapshot = message?.metadata?.providerTurn;
      if (snapshot?.version === 1 && Array.isArray(snapshot.messages)
          && !(message?.role === 'agent' && ['outbound', 'inbound'].includes(message?.metadata?.direction))) {
        return historicalProviderTurnMessages(snapshot, { attachments: message.metadata?.attachments }).map((entry) => {
          // Only the actual current-task message in the captured provider turn
          // gets an operator label. Support snapshots are filtered above and
          // historical text is never reclassified by inspecting its contents.
          const isOperatorTask = entry?.metadata?.providerMessageSource === 'current-task'
            && entry.role === 'user'
            && (entry.metadata?.providerSpeaker === 'operator' || (!entry.metadata?.providerSpeaker && message.role === 'user' && !['Scheduler', 'Runtime'].includes(conversationSpeaker(message))));
          const legacySpeaker = entry.role === 'user' && !entry.metadata?.providerSpeaker && ['Scheduler', 'Runtime'].includes(conversationSpeaker(message)) ? conversationSpeaker(message) : null;
          const labeled = isOperatorTask ? {
            ...entry,
            content: Array.isArray(entry.content)
              ? (entry.metadata?.providerSpeaker === 'operator' ? entry.content : [{ type: 'text', text: '[Operator message]:' }, ...entry.content])
              : (entry.metadata?.providerSpeaker === 'operator' ? entry.content : `[Operator message]:\n${String(entry.content || '')}`),
          } : legacySpeaker ? { ...entry, content: Array.isArray(entry.content) ? [{ type: 'text', text: `[${legacySpeaker} message]:` }, ...entry.content] : `[${legacySpeaker} message]:\n${entry.content}` } : entry;
          return { ...labeled, metadata: { ...entry.metadata, providerMessageSource: 'historical-user-turn' } };
        });
      }
      const projected = historicalProviderMessage(message);
      // Captured turns already contain their runtime header. Announcements
      // and transcript-only replay have no provider snapshot.
      const delivery = message.metadata?.providerSpeaker === 'operator' && broadcastAttribution(message.metadata.broadcast);
      if (message.role === 'user' && (delivery || message.metadata?.providerMessageSource === 'group-channel-provider' || ['Scheduler', 'Runtime'].includes(conversationSpeaker(message)))) {
        const speaker = message.metadata?.providerSpeaker === 'operator' ? 'Operator' : conversationSpeaker(message);
        const prefix = delivery ? `${delivery}:` : `[${speaker} message]:`;
        projected.content = Array.isArray(projected.content) ? [{ type: 'text', text: prefix }, ...projected.content]
          : `${prefix}\n${projected.content}`;
      }
      return [projected];
    }),
    { role: 'user', content: `# current-message\n\n${text(task)}` },
  ]);
}
