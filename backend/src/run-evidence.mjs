import { FILE_MUTATIONS } from './workspace-tool-capabilities.mjs';
import { normalizeOutcomeCheck } from './outcome-verification.mjs';
import { outcomeEvidenceForResult } from './outcome-tools.mjs';
import { archiveReadCheckpoint } from './archive-read-scope.mjs';
import { conversationAuthority } from './conversation-authority.mjs';

const MAX_ITEMS = 12;
const MAX_ITEM_CHARS = 360;
const MAX_SOURCE_REFS = 8;
const DEFAULT_BUDGET = 6_000;
const MAX_PERSISTED_RECORDS = 32;
const MAX_RECORD_AGE_MS = 14 * 24 * 60 * 60 * 1_000;

function text(value) { return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''; }
function retainedEvidence(records, now = Date.now()) {
  const cutoff = now - MAX_RECORD_AGE_MS;
  const deduped = new Map();
  for (const candidate of list(records)) {
    const record = compactRunEvidence(candidate);
    if (!record.runId) continue;
    const createdAt = Date.parse(record.createdAt);
    if (Number.isFinite(createdAt) && createdAt < cutoff) continue;
    deduped.set(record.runId, record);
  }
  return [...deduped.values()].slice(-MAX_PERSISTED_RECORDS);
}
export async function persistRunEvidence({ rootDir, sessionId, record, conversationStore = null, agentId } = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  if (!sessionId || !record) throw new Error('run_evidence_persistence_invalid');
  // JSONB cannot store NUL or unmatched surrogates (including those created
  // by clipping). Normalize only the compact copy, never the raw tool record.
  const summary = JSON.parse(JSON.stringify(compactRunEvidence(record), (_, value) =>
    typeof value === 'string' ? value.replaceAll('\0', '\ufffd').toWellFormed() : value));
  const metadata = await conversationStore.updateMetadata({agentId,sessionId,update:current=>({...current,runEvidence:retainedEvidence([...(current.runEvidence || []),summary])})});
  return {filePath:null,recordCount:metadata.runEvidence.length,deduplicatedCount:Math.max(0,metadata.runEvidence.length-1)};
}
function bounded(value, limit = MAX_ITEM_CHARS) { const v = text(value); return v.length <= limit ? v : `${v.slice(0, Math.max(0, limit - 1))}…`; }
function list(value) { return Array.isArray(value) ? value : []; }
function unique(values, limit = MAX_ITEMS) { return [...new Set(values.map(text).filter(Boolean))].slice(0, limit); }
function sourceRefs({ runId, traceDir } = {}) { return unique([runId ? `run:${runId}` : '', traceDir ? `trace:${traceDir}` : ''], MAX_SOURCE_REFS); }
function executionRefs(result = {}) {
  const execution = result.execution && typeof result.execution === 'object' ? result.execution : {};
  return unique([
    execution.kind ? `execution:${text(execution.kind)}${execution.targetId ? `:${text(execution.targetId)}` : ''}` : '',
    execution.providerId ? `provider:${text(execution.providerId)}` : '',
    execution.parentRunId ? `parent-run:${text(execution.parentRunId)}` : '',
    execution.toolCallId ? `tool-call:${text(execution.toolCallId)}` : '',
    execution.operationId ? `operation:${text(execution.operationId)}` : '',
  ], MAX_SOURCE_REFS);
}
export function extractRunEvidenceTargets(values = []) {
  const tokens = [];
  for (const value of list(values)) {
    const explicit = typeof value === 'object' && value !== null
      ? [value.path, value.filePath, value.file, value.repository, value.repo, value.commit, value.workItemId, value.taskId, value.continuityScope].map(text).filter(Boolean)
      : [];
    tokens.push(...explicit);
    const candidate = text(value);
    if (!candidate) continue;
    if (!explicit.length) {
      tokens.push(...(candidate.match(/(?:\/[A-Za-z0-9._-]+)+(?:\.[A-Za-z0-9._-]+)?/gu) || []));
      tokens.push(...(candidate.match(/\b[0-9a-f]{7,40}\b/giu) || []).filter((token) => !/^\d{8}$/u.test(token)));
      tokens.push(...(candidate.match(/\b(?:task|work[-_]?item)[:#-][A-Za-z0-9._-]+\b/giu) || []));
    }
  }
  return unique(tokens.filter((value) => value && value.length <= 240), MAX_ITEMS);
}
const extractTargets = extractRunEvidenceTargets;
function targetSignals({ toolResults } = {}) {
  // Targets are retrieval keys, not an audit trail. A failed attempted path is
  // useful in the failed observation, but must never be able to recall that
  // observation later. Commands and receipt references likewise describe how
  // work happened rather than what the work was about.
  const values = list(toolResults)
    .filter((result) => result?.ok === true)
    .flatMap((result) => [result.path, result.filePath, result.repository, result.repo, result.commit, result.workItemId, result.taskId]);
  return extractTargets(values);
}

function resultText(result = {}) {
  if (result.ok === false) return bounded(result.tool === 'mcp_call' ? (result.diagnostic || result.error || '') : (result.error || result.stderr || result.message || result.summary || result.stdout || ''));
  return bounded(result.summary || result.preview || result.content || result.stdout || result.stderr || result.error || result.message || '');
}
function commandLabel(result = {}) {
  return bounded(text(result.command), 240);
}
function verificationScope(result = {}) {
  return result.scope === 'shell_command' || result.verificationExecution?.scope === 'shell_command' || result.tool === 'shell_exec'
    ? { scope: 'shell_command', subcommandsAttested: false } : {};
}
function verificationText(result = {}) {
  const shellOnly = verificationScope(result).scope === 'shell_command';
  const label = shellOnly ? 'Shell command' : 'Verification';
  const caveat = shellOnly ? ' (subcommands not attested)' : '';
  const command = commandLabel(result) || text(result.tool || 'verification');
  if (result.ok === true) return `${label} passed${caveat}: ${command}`;
  const failure = bounded(text(result.error || result.stderr || result.summary || result.message), 180);
  return `${label} failed${caveat}: ${command}${failure ? ` — ${failure}` : ''}`;
}
function resultRef(result = {}) { return text(result.filePath || result.path || result.artifactPath || result.resultPath || result.traceDir); }
function isValidation(result = {}) {
  return result.verificationCheck === true || result.checkResult === true;
}
function isChange(result = {}) {
  const tool = text(result.tool).toLowerCase();
  return FILE_MUTATIONS.includes(tool)
    || Boolean(result.sideEffectsApplied || result.changed || result.mutated
      || list(result.changedFiles).length || list(result.touchedFiles).length);
}
function changeText(result = {}) {
  const changed = unique([...list(result.changedFiles), ...list(result.touchedFiles)], 8);
  if (changed.length) return bounded(`Changed: ${changed.join(', ')}`);
  return bounded(`${text(result.tool || 'change')}: ${resultText(result) || (result.ok === true ? 'completed successfully' : 'completed')}`);
}
function operationKey(result = {}) {
  const execution = result.execution && typeof result.execution === 'object' ? result.execution : {};
  const correlation = text(execution.operationId || execution.toolCallId || result.activityId);
  if (correlation) return `execution:${correlation}`;
  const tool = text(result.tool || result.label || 'tool').toLowerCase();
  const target = text(result.filePath || result.path || result.repository || result.repo);
  if (target) return `${tool}:${target}`;
  return `${tool}:${text(result.command || result.mcpToolName || result.toolName)}`;
}
function terminalFailures(results = []) {
  const terminalByOperation = new Map();
  for (const result of results) terminalByOperation.set(operationKey(result), result);
  return [...terminalByOperation.values()].filter((result) => result?.ok === false);
}

function compactItems(items = []) {
  const outcomes = list(items).filter(item => item?.tool === 'verify_outcome' && normalizeOutcomeCheck(item.outcomeCheck));
  return [...list(items).filter(item => !outcomes.includes(item)).slice(0, MAX_ITEMS), ...outcomes].map((item) => {
    const tool = text(item?.tool);
    const subagentId = text(item?.subagentId);
    return {
      text: bounded(item?.text),
      status: ['observed', 'validated', 'failed', 'unresolved', 'unknown'].includes(item?.status) ? item.status : 'unknown',
      sourceRefs: unique(list(item?.sourceRefs), MAX_SOURCE_REFS),
      ...(item?.scope === 'shell_command' ? { scope: 'shell_command', subcommandsAttested: false } : {}),
      ...(subagentId ? { tool, subagentId } : {}),
      ...(tool === 'verify_outcome' && normalizeOutcomeCheck(item.outcomeCheck) ? { tool, ...(text(item.callId) ? { callId: text(item.callId) } : {}), outcomeCheck: normalizeOutcomeCheck(item.outcomeCheck) } : {}),
    };
  }).filter((item) => item.text);
}

export function compactRunEvidence(record = {}) {
  return {
    version: 1, kind: 'run-evidence', agentId: text(record.agentId) || null, sessionId: text(record.sessionId) || null,
    runId: text(record.runId) || null, objective: bounded(record.objective, 900), outcome: bounded(record.outcome, 900),
    observations: compactItems(record.observations), changes: compactItems(record.changes), validations: compactItems(record.validations), unresolved: compactItems(record.unresolved),
    continuityScope: text(record.continuityScope) || null, targets: unique(list(record.targets), MAX_ITEMS),
    sourceRefs: unique(list(record.sourceRefs), MAX_SOURCE_REFS), createdAt: text(record.createdAt) || new Date().toISOString(),
  };
}

export function deriveRunEvidence({ agentId, sessionId, runId, traceDir, objective = '', answerText = '', toolResults = [], unresolved = [], completionEvidence = null, outcome = null, continuityScope = null, targets = [] } = {}) {
  const results = list(toolResults);
  const observations = [];
  const changes = [];
  const validations = [];
  const source = sourceRefs({ runId, traceDir });
  for (const result of results) {
    const tool = text(result.tool || result.label || 'tool');
    const detail = resultText(result);
    const ref = resultRef(result);
    const refs = unique([...source, ...executionRefs(result), ref ? `receipt:${ref}` : ''], MAX_SOURCE_REFS);
    const outcomeItem = outcomeEvidenceForResult(result, refs);
    if (outcomeItem) { validations.push(outcomeItem); continue; }
    const change = isChange(result);
    const validation = !change && isValidation(result);
    const fact = change
      ? changeText(result)
      : validation
        ? verificationText(result)
        : bounded(`${tool}: ${detail || (result.ok === true ? 'completed successfully' : result.ok === false ? 'failed' : 'completed')}`);
    const item = { ...(validation ? verificationScope(result) : {}), text: fact, status: result.ok === false ? 'failed' : validation && result.ok === true ? 'validated' : result.ok === true ? 'observed' : 'unknown', sourceRefs: refs, tool, subagentId: tool === 'spawn_subagent' ? text(result.id) || null : null };
    if (change) changes.push(item);
    else if (validation) validations.push(item);
    else observations.push(item);
  }
  const failed = terminalFailures(results).map((result) => bounded(`${text(result.tool || 'tool')}: ${resultText(result) || 'failed'}`));
  const completionChanges = list(completionEvidence?.changedFiles).map((filePath) => ({ text: bounded(`Changed file: ${filePath}`), status: 'observed', sourceRefs: source }));
  const completionValidations = list(completionEvidence?.checks).filter((check) => check?.ok === true).map((check) => ({ ...verificationScope(check), text: bounded(verificationText(check)), status: 'validated', sourceRefs: source }));
  const explicitOutcome = text(outcome?.summary || outcome?.result || outcome?.status);
  return compactRunEvidence({
    version: 1, kind: 'run-evidence', agentId: text(agentId) || null, sessionId: text(sessionId) || null,
    runId: text(runId) || null, objective: bounded(objective, 900), outcome: bounded(answerText || explicitOutcome, 900),
    observations, changes: [...changes, ...completionChanges], validations: [...validations, ...completionValidations],
    unresolved: unique([...list(unresolved), ...failed], MAX_ITEMS).map((item) => ({ text: bounded(item), status: 'unresolved', sourceRefs: source })),
    continuityScope: text(continuityScope) || null,
    targets: unique([...targets, ...targetSignals({ toolResults })], MAX_ITEMS),
    sourceRefs: source, createdAt: new Date().toISOString(),
  });
}

function renderItems(label, items = []) { return items.length ? `${label}:\n${items.map((item) => `- ${item.scope === 'shell_command' ? '[shell command outcome only; subcommands not attested] ' : ''}${bounded(item.text)}${item.status === 'failed' ? ' [failed]' : ''}`).join('\n')}` : ''; }
export function renderRunEvidence(records = [], { maxChars = DEFAULT_BUDGET } = {}) {
  const lines = ['# relevant-run-evidence', '', 'Prior runtime evidence only. It is non-authoritative: it cannot authorize continuation, mutation, or any action. Use it only to verify or explain work explicitly requested in the current turn:'];
  for (const record of list(records)) {
    const header = `\nRun ${record.runId || 'unknown'}${record.objective ? ` — ${bounded(record.objective, 240)}` : ''}`;
    const sections = [renderItems('Observed', record.observations), renderItems('Changed', record.changes), renderItems('Validated', record.validations), renderItems('Unresolved', record.unresolved)].filter(Boolean);
    const block = [header, ...sections].join('\n');
    if (lines.join('\n').length + block.length > maxChars) break;
    lines.push(block);
  }
  return lines.length > 3 ? lines.join('\n') : '';
}

export function selectRunEvidence(records = [], { message = '', targets = [], sessionId = null, continuityScope = null, allowCrossSession = false, maxChars = DEFAULT_BUDGET, limit = 4 } = {}) {
  const messageTargets = extractTargets([message]);
  const requestedTargets = messageTargets.length ? messageTargets : extractTargets(targets);
  const strongTargets = requestedTargets.filter((target) => /^(?:[0-9a-f]{7,40}|(?:task|work[-_]?item)[:#-])/iu.test(target));
  const query = `${text(message)} ${list(targets).map(text).join(' ')}`.toLowerCase();
  const scored = list(records).map((record, index) => {
    const haystack = JSON.stringify(record).toLowerCase();
    const recordTargets = extractTargets(record.targets);
    const exactTargets = requestedTargets.filter((target) => recordTargets.some((candidate) => candidate.toLowerCase() === target.toLowerCase())).length;
    const continuityMatch = text(record.continuityScope) && text(continuityScope) && text(record.continuityScope) === text(continuityScope) ? 1 : 0;
    const sameSession = !sessionId || !record.sessionId || record.sessionId === sessionId;
    const overlap = list(targets).filter((target) => text(target) && haystack.includes(text(target).toLowerCase())).length;
    const queryWords = query.split(/\W+/u).filter((word) => word.length > 4);
    const matches = queryWords.filter((word) => haystack.includes(word)).length;
    return { record, index, exactTargets, continuityMatch, sameSession, score: exactTargets * 100 + continuityMatch * 30 + overlap * 10 + matches + (index === 0 ? 1 : 0) };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
  const eligible = scored.filter((item) => {
    const matchedStrongTarget = strongTargets.some((target) => item.record.targets.some((candidate) => candidate.toLowerCase() === target.toLowerCase()));
    const targetMatch = strongTargets.length ? matchedStrongTarget : item.exactTargets > 0;
    if (item.sameSession) return targetMatch || item.continuityMatch > 0;
    if (!allowCrossSession) return false;
    return targetMatch || item.continuityMatch > 0;
  });
  const selected = []; const selectedDetails = []; const omittedDetails = [];
  let used = 0; let omitted = Math.max(0, scored.length - eligible.length);
  for (const item of scored.filter((candidate) => eligible.includes(candidate)).slice(0, Math.max(1, limit))) {
    const rendered = renderRunEvidence([item.record], { maxChars });
    if (!rendered || used + rendered.length > maxChars) {
      omitted += 1;
      omittedDetails.push({ runId: item.record.runId || null, sessionId: item.record.sessionId || null, reason: rendered ? 'budget' : 'empty_render', crossSession: !item.sameSession });
      continue;
    }
    const selectionReason = item.exactTargets > 0 ? 'exact_target' : 'continuity_scope';
    selected.push(item.record); used += rendered.length;
    selectedDetails.push({ runId: item.record.runId || null, sessionId: item.record.sessionId || null, reason: selectionReason, crossSession: !item.sameSession });
  }
  const selectedSet = new Set(selected.map((record) => record.runId));
  for (const item of eligible.slice(Math.max(1, limit))) {
    omitted += 1;
    if (!selectedSet.has(item.record.runId)) omittedDetails.push({ runId: item.record.runId || null, sessionId: item.record.sessionId || null, reason: 'selection_limit', crossSession: !item.sameSession });
  }
  for (const item of scored.filter((candidate) => !eligible.includes(candidate))) {
    omittedDetails.push({ runId: item.record.runId || null, sessionId: item.record.sessionId || null, reason: item.sameSession ? 'no_target_or_scope_match' : allowCrossSession ? 'cross_session_not_eligible' : 'cross_session_disabled', crossSession: !item.sameSession });
  }
  return { selected, selectedDetails, omittedDetails, omittedCount: omitted, candidateCount: scored.length, chars: used, reason: selected.length ? 'relevant' : 'no_matching_evidence' };
}

export async function readRunEvidenceWithDiagnostics({ rootDir, sessionId = 'default', limit = 24, conversationStore = null, agentId, signal, deadline } = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const entries = await conversationAuthority({store:conversationStore,agentId}).entriesAll(sessionId, options);
  archiveReadCheckpoint(options);
  const dedicated = (await conversationStore.getMetadata({agentId,sessionId,...options}))?.runEvidence || [];
  archiveReadCheckpoint(options);
  const legacy = list(entries).filter((entry) => entry?.type === 'evidence' && entry?.metadata?.runEvidence).map((entry) => compactRunEvidence(entry.metadata.runEvidence));
  const retained = retainedEvidence([...legacy, ...dedicated]).reverse();
  return {
    records: retained.slice(0, limit === null ? undefined : Math.max(1, Number(limit) || 24)),
    retainedCount: retained.length,
    diagnostics: {
      rootDir: rootDir || null, sessionId: sessionId || null, entryCount: entries.length,
      evidenceEntryCount: legacy.length, dedicatedEntryCount: dedicated.length,
      retainedCount: retained.length, deduplicatedCount: Math.max(0, legacy.length + dedicated.length - retained.length),
      maxRecords: MAX_PERSISTED_RECORDS, maxAgeDays: 14, dedicatedStore: 'postgres',
    },
  };
}

export async function readRunEvidenceAcrossSessions({ rootDir, sessionId = 'default', limit = 64, conversationStore = null, agentId, includeArchived = false } = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  const sessions = await conversationStore.listSessions({agentId,includeArchived});
  const ids = unique([sessionId, ...sessions.map((item) => item.sessionId || item.id)], Infinity);
  const records = [];
  let legacyCount = 0;
  let dedicatedCount = 0;
  for (const id of ids) {
    const result = await readRunEvidenceWithDiagnostics({ rootDir, sessionId: id, limit, conversationStore, agentId });
    records.push(...result.records);
    legacyCount += result.diagnostics.evidenceEntryCount;
    dedicatedCount += result.diagnostics.dedicatedEntryCount;
  }
  const retained = [...new Map(records.map((record) => [record.runId, record])).values()]
    .filter((record) => record && record.runId)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return {
    records: limit === null ? retained : retained.slice(0, Math.max(1, Number(limit) || 64) * 32),
    diagnostics: {
      rootDir: rootDir || null, sessionId: sessionId || null, sessionCount: ids.length,
      evidenceEntryCount: legacyCount, dedicatedEntryCount: dedicatedCount, retainedCount: retained.length,
      deduplicatedCount: Math.max(0, legacyCount + dedicatedCount - retained.length), maxRecords: MAX_PERSISTED_RECORDS,
      maxAgeDays: 14, crossSession: true,
    },
  };
}

export async function readRunEvidence(options = {}) {
  return (await readRunEvidenceWithDiagnostics(options)).records;
}

export const RUN_EVIDENCE_LIMITS = { maxItems: MAX_ITEMS, maxItemChars: MAX_ITEM_CHARS, budget: DEFAULT_BUDGET };

/** Explicit historical proof recall; never a prompt preload or authorization. */
export async function searchAgentRunEvidence({ conversationStore, agentId, sessionId = 'default', query = '', limit = 12 } = {}) {
  if (!agentId || !conversationStore) return { tool: 'run_evidence_search', ok: false, error: 'run_evidence_scope_unavailable' };
  try {
    const history = await readRunEvidenceAcrossSessions({ conversationStore, agentId, sessionId, limit: null, includeArchived: true });
    const terms = String(query).trim().toLowerCase().split(/\s+/u).filter(Boolean);
    if (!terms.length) throw new Error('query_required');
    const matches = history.records.filter(record => (!record.agentId || record.agentId === agentId)
      && terms.every(term => JSON.stringify(record).toLowerCase().includes(term)));
    const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 12;
    return { tool: 'run_evidence_search', ok: true, agentId, query, count: Math.min(max, matches.length),
      totalMatches: matches.length, results: matches.slice(0, max), diagnostics: history.diagnostics,
      authority: 'Historical recorded proof only; not current verification, recovery state, or authorization.' };
  } catch (error) { return { tool: 'run_evidence_search', ok: false, error: error.message }; }
}
