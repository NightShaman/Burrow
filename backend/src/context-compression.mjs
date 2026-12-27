import { conversationSpeaker } from './conversation-speaker.mjs';
import { historicalProviderMessage } from './provider-turn-replay.mjs';
import { providerTurnsFromTranscript, providerTurnForEntry, providerTurnChars } from './conversation-message-budget.mjs';

function isPromptChatMessage(entry) {
  return (entry?.type ?? 'message') === 'message'
    && ['user', 'assistant', 'agent'].includes(String(entry?.role || ''))
    && ((entry?.visibility ?? 'chat') === 'chat' || (entry?.metadata?.steering?.status === 'delivered' && entry?.metadata?.providerTurn))
    && (entry?.entersPrompt ?? true) === true
    && (String(entry?.content || '').trim() || entry?.metadata?.attachments?.length > 0);
}

function isCanonicalExecutionEntry(entry) {
  return ['tool_call', 'tool_result'].includes(String(entry?.type || ''))
    && entry?.metadata?.canonicalExecution === true
    && String(entry?.content || '').trim();
}

function isCompressionEntry(entry) {
  return isPromptChatMessage(entry);
}

function compressionEntryText(entry) {
  if (isCanonicalExecutionEntry(entry)) {
    return `${entry.type === 'tool_call' ? 'tool call' : 'tool result'}: ${String(entry.content || '').trim()}`;
  }
  const speaker = entry.metadata?.speakerId ? ` [Fictional speaker ${JSON.stringify(entry.metadata.speakerId)}]` : '';
  return `${conversationSpeaker(entry)}${speaker}: ${String(entry.content || '').trim()}`;
}

function messageText(message) {
  const projected = historicalProviderMessage(message, { attachments: message.attachments });
  return `${message.role}: ${String(projected.content || '').trim()}`;
}

function messageChars(message) {
  return message.providerTurn ? providerTurnChars(message.providerTurn, { attachments: message.attachments }) : messageText(message).length;
}

function estimateTokensFromChars(chars = 0) {
  return Math.ceil(Number(chars || 0) / 4);
}

function normalizePositiveInteger(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function normalizeThreshold(value, fallback = 0.75) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number < 1 ? number : fallback;
}

export const DEFAULT_CONTEXT_COMPRESSION_CONFIG = Object.freeze({
  contextThreshold: 0.75,
  freshTailCount: 48,
  freshTailMaxTokens: 24000,
  leafChunkTokens: 20000,
  summaryTargetTokens: 6000,
  summaryModel: null,
  maxSweepIterations: 4,
  sweepDeadlineMs: 120000,
});

export function normalizeContextCompressionConfig(config = {}) {
  for (const key of ['summaryModel', 'maxSweepIterations', 'sweepDeadlineMs']) {
    const value = config[key];
    if (value === undefined || value === null || value === '') continue;
    const normalized = key === 'summaryModel' ? (String(value).trim() || null) : Number(value);
    if (normalized !== DEFAULT_CONTEXT_COMPRESSION_CONFIG[key]) {
      throw new Error(`unsupported_context_compression_setting:${key}`);
    }
  }
  return {
    contextThreshold: normalizeThreshold(config.contextThreshold, DEFAULT_CONTEXT_COMPRESSION_CONFIG.contextThreshold),
    freshTailCount: normalizePositiveInteger(config.freshTailCount, DEFAULT_CONTEXT_COMPRESSION_CONFIG.freshTailCount),
    freshTailMaxTokens: normalizePositiveInteger(config.freshTailMaxTokens, DEFAULT_CONTEXT_COMPRESSION_CONFIG.freshTailMaxTokens),
    leafChunkTokens: normalizePositiveInteger(config.leafChunkTokens, DEFAULT_CONTEXT_COMPRESSION_CONFIG.leafChunkTokens),
    summaryTargetTokens: normalizePositiveInteger(config.summaryTargetTokens, DEFAULT_CONTEXT_COMPRESSION_CONFIG.summaryTargetTokens),
    summaryModel: typeof config.summaryModel === 'string' && config.summaryModel.trim() ? config.summaryModel.trim() : null,
    maxSweepIterations: normalizePositiveInteger(config.maxSweepIterations, DEFAULT_CONTEXT_COMPRESSION_CONFIG.maxSweepIterations),
    sweepDeadlineMs: normalizePositiveInteger(config.sweepDeadlineMs, DEFAULT_CONTEXT_COMPRESSION_CONFIG.sweepDeadlineMs),
  };
}

export function planContextCompression({ transcript = [], evidenceReplay = null, config = {}, contextBudget = null } = {}) {
  const compression = normalizeContextCompressionConfig(config);
  const providerTurns = providerTurnsFromTranscript(transcript, evidenceReplay);
  const chatMessages = (Array.isArray(transcript) ? transcript : []).filter(isCompressionEntry).map((entry) => ({
    id: entry.id || null,
    ts: entry.ts || null,
    sessionId: entry.sessionId || null,
    role: entry.role ? String(entry.role) : null,
    type: entry.type || 'message',
    content: compressionEntryText(entry),
    providerTurn: providerTurnForEntry(entry, providerTurns),
    attachments: entry.metadata?.attachments,
  }));

  const keptMessages = [];
  let keptChars = 0;
  const freshTailMaxChars = compression.freshTailMaxTokens > 0 ? compression.freshTailMaxTokens * 4 : Infinity;
  for (let index = chatMessages.length - 1; index >= 0; index -= 1) {
    const message = chatMessages[index];
    const chars = messageChars(message);
    const separatorChars = keptMessages.length ? 2 : 0;
    const latestMessage = keptMessages.length === 0;
    const underCount = keptMessages.length < compression.freshTailCount;
    const underTokenCap = keptChars + separatorChars + chars <= freshTailMaxChars;
    if (!latestMessage && (!underCount || !underTokenCap)) break;
    keptMessages.unshift(message);
    keptChars += separatorChars + chars;
  }

  const effectiveTokens = contextBudget?.capacityTokens ?? contextBudget?.contextTokens ?? contextBudget?.effectiveTokens ?? null;
  const estimatedPromptTokens = contextBudget?.estimatedTokens ?? null;
  const usageRatio = Number.isFinite(Number(effectiveTokens)) && Number(effectiveTokens) > 0 && Number.isFinite(Number(estimatedPromptTokens))
    ? Number(estimatedPromptTokens) / Number(effectiveTokens)
    : contextBudget?.usageRatio ?? null;
  const pressure = contextBudget?.pressure || (usageRatio === null ? 'unknown' : usageRatio >= 1 ? 'blocked' : usageRatio >= 0.9 ? 'compress' : usageRatio >= compression.contextThreshold ? 'watch' : 'ok');
  const pressureTriggers = pressure === 'compress' || pressure === 'blocked' || (Number.isFinite(Number(usageRatio)) && Number(usageRatio) >= compression.contextThreshold);

  const preferredEligibleCount = Math.max(0, chatMessages.length - keptMessages.length);
  // freshTailCount/freshTailMaxTokens describe the preferred raw survivor, not
  // an absolute floor. The final assembled request can be under pressure from
  // profiles, tools, skills, or support context while every transcript entry
  // still fits inside that preferred tail. Only then move enough of the oldest
  // raw tail into the summary candidate to make compaction actionable; when a
  // normal older candidate already exists, preserve the configured tail.
  // Always retain the newest entry as an unreducible continuity anchor.
  if (pressureTriggers && preferredEligibleCount === 0 && keptMessages.length > 1) {
    const targetTokens = Number.isFinite(Number(effectiveTokens)) && Number(effectiveTokens) > 0
      ? Math.floor(Number(effectiveTokens) * compression.contextThreshold)
      : null;
    const estimatedOverage = targetTokens !== null && Number.isFinite(Number(estimatedPromptTokens))
      ? Math.max(0, Number(estimatedPromptTokens) - targetTokens)
      : 0;
    // A newly written summary consumes prompt budget too. Include its target
    // allowance so one pressure sweep has a reasonable chance of reducing the
    // assembled request rather than replacing raw history with an equally large
    // summary.
    const requiredSourceTokens = Math.max(1, estimatedOverage + compression.summaryTargetTokens);
    let movedChars = 0;
    while (keptMessages.length > 1 && estimateTokensFromChars(movedChars) < requiredSourceTokens) {
      const moved = keptMessages.shift();
      movedChars += messageChars(moved) + (movedChars ? 2 : 0);
    }
  }

  // Preparation's actual displaced-history boundary takes precedence over a
  // stale request meter or a preferred survivor size. Cover every displaced
  // entry, but never consume the newest continuity anchor.
  const uncoveredIds = new Set(contextBudget?.uncoveredEntryIds || []);
  const lastUncoveredIndex = chatMessages.findLastIndex(message => uncoveredIds.has(message.id));
  const coverageBoundary = Math.min(lastUncoveredIndex + 1, Math.max(0, chatMessages.length - 1));
  const preferredBoundary = chatMessages.length - keptMessages.length;
  if (coverageBoundary > preferredBoundary) keptMessages.splice(0, coverageBoundary - preferredBoundary);
  const coverageTriggers = coverageBoundary > 0;

  const eligibleMessages = chatMessages.slice(0, Math.max(0, chatMessages.length - keptMessages.length));
  const eligibleChars = eligibleMessages.reduce((total, message, index) => total + messageChars(message) + (index ? 2 : 0), 0);
  const estimatedEligibleTokens = estimateTokensFromChars(eligibleChars);
  // Batch older room speech until it can pay for a full recap. The fresh
  // tail was already reserved above (both turn and token limits); this is
  // not provider pressure and must never shrink that tail to force a sweep.
  const workingHistoryDue = contextBudget?.workingHistoryCheckpoint === true
    && estimatedEligibleTokens > compression.summaryTargetTokens;
  const retentionBoundary = eligibleMessages.length > 0;
  const unknownCapacitySafety = usageRatio === null
    && estimatedEligibleTokens >= Math.min(compression.leafChunkTokens, Math.max(1, compression.summaryTargetTokens));
  const shouldCompress = eligibleMessages.length > 0 && (pressureTriggers || unknownCapacitySafety || coverageTriggers || workingHistoryDue);

  return {
    shouldCompress,
    reason: !eligibleMessages.length ? 'no_eligible_messages'
      : coverageTriggers ? 'uncovered_history'
      : pressureTriggers ? 'context_pressure'
        : workingHistoryDue ? 'working_history'
          : unknownCapacitySafety ? 'unknown_capacity_safety'
            : 'below_threshold',
    config: compression,
    pressure,
    usageRatio,
    totalChatTurnCount: chatMessages.length,
    rawTailTurnCount: keptMessages.length,
    eligibleTurnCount: eligibleMessages.length,
    retentionBoundary,
    estimatedEligibleTokens,
    firstEligibleEntryId: eligibleMessages.at(0)?.id || null,
    lastEligibleEntryId: eligibleMessages.at(-1)?.id || null,
    firstKeptEntryId: keptMessages.at(0)?.id || null,
    latestEntryId: keptMessages.at(-1)?.id || null,
    sourceEntryIds: eligibleMessages.map((message) => message.id).filter(Boolean),
  };
}

export const __test__ = { estimateTokensFromChars, isPromptChatMessage };
