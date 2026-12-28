import { occurrenceTraceRoot } from './restored-trace-path.mjs';
import { studderProof } from './studder-proof.mjs';
import { correlateArchiveTools, archiveToolHistory, archiveToolResultForEntry as resultForEntry } from './archive-tool-history.mjs';
import { archiveRunExecution, archiveRunStatus } from './archive-run-state.mjs';
import { outcomeEvidenceForResult } from './outcome-tools.mjs';
import { normalizeOutcomeCheck } from './outcome-verification.mjs';
import { archiveReadCheckpoint, archiveReadTasks } from './archive-read-scope.mjs';
import { isInternalContextSession } from './model-context-boundary.mjs';
import { evidenceTranscript } from './session-search.mjs';
import { readRunEvidence } from './run-evidence.mjs';
import { createHash } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { proofIndex } from './archive-proof-index.mjs';
import { subagentVisibilitySummary } from './subagent-store.mjs';
import { summarizeProofTrace } from './trace-summary.mjs';
import { redactAndTruncateText } from './redaction.mjs';

const MAX_RUNS = 200;
const MAX_TIMELINE = 80;
const MAX_FAILURES = 12;

function text(value) { return typeof value === 'string' ? value.trim() : ''; }
function boundedInteger(value, fallback = 100, max = MAX_RUNS) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(1, Math.min(max, Math.floor(number))) : fallback;
}
function statusFor(input = {}) { return archiveRunStatus(archiveRunExecution(input), input.answer); }

function receiptFor(entries) {
  return entries.filter((entry) => entry.type === 'receipt').at(-1)?.metadata?.receiptRef || null;
}
function answerFor(entries) {
  return entries.filter((entry) => entry.type === 'message' && entry.role === 'assistant').at(-1) || null;
}
function requestFor(entries) {
  return entries.filter((entry) => entry.type === 'message' && entry.role === 'user').at(-1) || null;
}
function activitiesFor(entries) {
  return entries.filter((entry) => entry.visibility === 'activity')
    .map((entry) => ({ ts: entry.ts || null, summary: text(entry.content), toolActivity: entry.metadata?.toolActivity || null }));
}
function executionEntriesFor(entries) {
  return entries.filter((entry) => entry.metadata?.canonicalExecution === true
    && ['tool_call', 'tool_result'].includes(String(entry.type || '')));
}
function groupByRun(entries) {
  const groups = new Map();
  for (const entry of entries) {
    if (!entry.runId) continue;
    if (!groups.has(entry.runId)) groups.set(entry.runId, []);
    groups.get(entry.runId).push(entry);
  }
  return groups;
}

const TOOL_DETAIL_LIMIT = 320;
function safeDetail(value) {
  const source = typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value);
  const compact = redactAndTruncateText(source.replace(/\s+/gu, ' '), { maxChars: TOOL_DETAIL_LIMIT });
  return compact.text ? `${compact.text}${compact.truncated ? '…' : ''}` : '';
}

function toolSummary(item = {}) {
  const result = item.result || {};
  const payload = item.payload || {};
  const args = item.arguments || {};
  const tool = text(result.tool) || text(item.tool) || text(payload.tool) || 'Tool';
  const failed = item.status === 'failed';
  const running = item.status === 'running';
  const state = failed ? 'failed' : running ? 'started' : 'completed';
  const command = safeDetail(result.command || args.command || payload.command);
  const cwd = safeDetail(result.cwd || args.cwd || payload.cwd);
  const exitCode = result.exitCode ?? payload.exitCode;
  const execution = result.execution && typeof result.execution === 'object' ? result.execution : {};
  const provider = safeDetail(result.provider || execution.providerId || payload.provider || payload.providerId);
  const target = safeDetail(execution.targetId || result.target?.root || args.target?.root || payload.targetId || payload.target?.root);
  const mcpName = safeDetail(result.mcpToolName || args.mcpToolName || args.toolName || payload.mcpToolName);
  if (tool === 'shell_exec' || command) {
    const lead = failed ? 'Command failed' : running ? 'Running command' : 'Ran command';
    return `${lead}${command ? `: ${command}` : ''}${cwd ? ` · cwd: ${cwd}` : ''}${exitCode !== undefined && exitCode !== null ? ` · exit: ${safeDetail(exitCode)}` : ''}${provider ? ` · provider: ${provider}` : ''}${target ? ` · target: ${target}` : ''}`;
  }
  if (tool === 'mcp_call') {
    const identity = [provider, mcpName].filter(Boolean).join('/');
    return `MCP${identity ? ` ${identity}` : ' call'} ${state}${target ? ` · target: ${target}` : ''}.`;
  }
  const filePath = safeDetail(result.filePath || result.path || args.filePath || args.path || payload.filePath);
  if (filePath) {
    const verb = tool === 'files_read' ? 'Read' : tool === 'files_edit' ? 'Edited' : tool === 'files_write' ? 'Wrote' : tool === 'files_patch' ? 'Patched' : tool === 'files_search' ? 'Searched' : tool === 'files_find' ? 'Found files in' : tool;
    return `${verb} ${filePath}${state === 'completed' ? '.' : ` (${state}).`}`;
  }
  return `${tool}${provider ? ` via ${provider}` : ''}${target ? ` on ${target}` : ''} ${state}.`;
}

function correlatedToolTimeline(executionEntries = [], trace = null, execution = null) {
  return correlateArchiveTools(executionEntries, trace, { terminal: execution?.status !== 'running' }).map(call => ({
    kind: call.source === 'trace' ? 'tool_trace' : ['pending','unknown'].includes(call.status) && !call.result ? 'tool_call' : 'tool_result',
    status: call.status === 'failed' ? 'failed' : call.status === 'pending' ? 'pending' : call.status === 'unknown' ? 'unknown' : 'ok',
    ts: call.finishedAt || call.traceAt || call.ts || null,
    summary: call.status === 'unknown' ? `${call.tool} — result not recorded.` : `${toolSummary({ ...call, status: call.status === 'pending' ? 'running' : call.status })}${call.detail ? ` · ${call.detail}` : ''}`,
    evidence: call.source === 'trace' ? 'trace_receipt' : call.traceStatus ? 'session_execution+trace_receipt' : 'session_execution',
    ...(call.callId ? { callId: call.callId } : {}),
  }));
}

function runBounds(entries, trace = null) {
  const timestamps = [
    ...entries.map((entry) => text(entry.ts)),
    ...(Array.isArray(trace?.timeline) ? trace.timeline.map((entry) => text(entry.ts)) : []),
  ].filter(Boolean).sort();
  return { startedAt: timestamps[0] || null, lastActivityAt: timestamps.at(-1) || null };
}

function operatorToolSummary(item = {}) {
  const label = text(item.label) || 'Tool activity';
  const detail = text(item.detail);
  return detail ? `${label}: ${detail}` : label;
}

function receiptCommand(item = {}) {
  return (Array.isArray(item.sourceRefs) ? item.sourceRefs : [])
    .find((reference) => text(reference).startsWith('receipt:'))?.slice('receipt:'.length) || '';
}

function operatorFailureText(item = {}) {
  const value = text(item.text);
  const match = value.match(/^shell_exec:\s*(.*)$/iu);
  const command = receiptCommand(item);
  const detail = match ? text(match[1]) : value;
  const excerpt = detail.replace(/^(?:command )?failed[:.]?\s*/iu, '');
  return `Tool failed${command ? `: ${command}` : ''}${excerpt ? ` — ${excerpt}` : ''}`;
}

function operatorEvidenceText(item = {}, category = 'observation') {
  const value = text(item.text);
  const match = value.match(/^([a-z][a-z0-9_-]*):\s*(.*)$/iu);
  if (!match) return value;
  const tool = match[1].toLowerCase();
  const detail = text(match[2]);
  if (tool === 'shell_exec') {
    const command = receiptCommand(item);
    if (category === 'verification') {
      if (/^verification (?:passed|failed):/iu.test(detail)) return detail;
      if (item.status === 'failed') return `Verification failed${command ? `: ${command}` : ''}.`;
      return `Verification passed${command ? `: ${command}` : ''}.`;
    }
    if (item.status === 'failed' || category === 'unresolved') return `${category === 'unresolved' ? 'Recorded tool issue' : 'Command failed'}${command ? `: ${command}` : ''}${detail ? ` — ${safeDetail(detail)}` : '.'}`;
    return `Command completed${command ? `: ${command}` : '.'}`;
  }
  const labels = {
    files_read: 'Read file', files_write: 'Wrote file', files_edit: 'Edited file', files_patch: 'Patched files',
    files_list: 'Listed files', files_find: 'Found files', files_search: 'Searched files', files_inspect: 'Inspected path',
    git_status: 'Checked repository status', git_diff: 'Reviewed changes',
    spawn_subagent: 'Subagent', mcp_call: 'MCP call',
  };
  const label = labels[tool] || tool.replace(/[-_]+/gu, ' ').replace(/\b\w/g, (part) => part.toUpperCase());
  if (!detail || /^(?:completed successfully|completed)$/iu.test(detail)) return `${label} completed.`;
  if (/^failed$/iu.test(detail)) return `${label} failed.`;
  return `${label}: ${detail}`;
}

function genericCompletionText(value) {
  return /^(?:command|run|tool)?\s*completed\.?$/iu.test(text(value));
}
function evidenceItems(evidence = {}) {
  return ['observations', 'changes', 'validations', 'unresolved'].flatMap((key) => Array.isArray(evidence?.[key]) ? evidence[key] : []);
}
function failureEvidence(evidence = {}) {
  return evidenceItems(evidence).filter((item) => !normalizeOutcomeCheck(item?.outcomeCheck) && (item?.status === 'failed' || /^shell_exec:\s*(?:command )?failed/iu.test(text(item?.text))));
}
function unresolvedEvidence(evidence = {}) {
  return (Array.isArray(evidence?.unresolved) ? evidence.unresolved : []).filter((item) => item?.status === 'unresolved' && !genericCompletionText(item?.text) && !/^shell_exec:\s*(?:command )?failed/iu.test(text(item?.text)));
}
function nonFailure(items = []) { return (Array.isArray(items) ? items : []).filter((item) => item?.status !== 'failed'); }

function terminalSummary(receipt = null, status = 'completed') {
  if (status === 'running') return 'Run is in progress.';
  if (status === 'superseded') return 'Run superseded.';
  if (status === 'cancelled') return 'Run cancelled.';
  if (status === 'interrupted') return 'Run interrupted.';
  if (status === 'unverified') return 'Agent response retained; terminal execution state was not recorded.';
  if (status === 'incomplete') return 'No completion or active execution state is recorded for this run.';
  const decision = text(receipt?.decision);
  if (decision === 'cancelled') return 'Run cancelled.';
  if (decision === 'interrupted') return 'Run interrupted.';
  if (status === 'failed') return decision === 'model_failed' ? 'Run failed: the model did not complete.' : 'Run failed.';
  if (status === 'warning') return 'Run completed with unresolved issues.';
  if (decision === 'answered') return 'Run completed.';
  if (decision === 'routed') return 'Run completed without a model response.';
  return decision ? `Run completed: ${decision.replace(/[_-]+/gu, ' ')}.` : 'Run completed.';
}

function compressionOutcome(context) {
  const events = Array.isArray(context?.contextEvents) ? context.contextEvents : [];
  const candidate = context?.compression && typeof context.compression === 'object' ? context.compression : null;
  // A projected outcome is already derived data; do not mistake it for a raw
  // runtime receipt on a second projection pass.
  const legacy = candidate && ('compressed' in candidate || 'considered' in candidate || 'attempted' in candidate) ? candidate : null;
  const decisive = [...events].reverse().find((event) => event?.compression?.compressed || event?.compression?.attempted) || null;
  const source = legacy || decisive?.compression || null;
  const reason = text(source?.reason) || null;
  const attempted = Boolean(source?.considered || source?.attempted || source?.compressed);
  const compressed = Boolean(source?.compressed);
  const threshold = Number(context?.budget?.compressionThreshold);
  const thresholdPercent = Number.isFinite(threshold) && threshold > 0 ? Math.round(threshold * 100) : null;
  const before = events.find((event) => event?.compression?.compressed)?.estimatedTokens ?? null;
  const after = [...events].reverse().find((event) => event?.phase === 'final_model_request' || event?.phase === 'post_compression_rebuild')?.estimatedTokens ?? null;
  const beforeTokens = Number(before);
  const afterTokens = Number(after);
  const counts = legacy ? {
    summarizedTurnCount: Number.isFinite(Number(legacy.summarizedTurnCount)) ? Number(legacy.summarizedTurnCount) : null,
    retainedTurnCount: Number.isFinite(Number(legacy.retainedTurnCount)) ? Number(legacy.retainedTurnCount) : null,
  } : { summarizedTurnCount: null, retainedTurnCount: null };
  if (compressed) {
    const size = Number.isFinite(beforeTokens) && beforeTokens > 0 && Number.isFinite(afterTokens) && afterTokens > 0 ? ` ${beforeTokens.toLocaleString()} → ${afterTokens.toLocaleString()} tokens.` : '';
    const turns = counts.summarizedTurnCount === null ? '' : ` ${counts.summarizedTurnCount} earlier turn${counts.summarizedTurnCount === 1 ? '' : 's'} summarized.`;
    const thresholdText = thresholdPercent === null ? '' : ` Threshold: ${thresholdPercent}%.`;
    return { status: 'applied', label: 'Applied', detail: `Context was compressed.${size}${turns}${thresholdText}`, reason, source: legacy ? 'receipt' : 'context_event', ...counts };
  }
  if (reason === 'compression_failed') return { status: 'failed', label: 'Failed', detail: 'Compression was needed but failed.', reason, source: legacy ? 'receipt' : 'context_event', ...counts };
  if (attempted) {
    const thresholdText = thresholdPercent === null ? '' : ` Context was below the ${thresholdPercent}% threshold.`;
    return { status: 'not_needed', label: 'Not needed', detail: `Compression was not needed.${thresholdText}`, reason, source: legacy ? 'receipt' : 'context_event', ...counts };
  }
  return { status: 'not_recorded', label: 'Not recorded', detail: 'No compression decision was recorded for this older run.', reason: null, source: null, ...counts };
}
function contextSummary(context) {
  if (!context) return null;
  return compressionOutcome(context).detail;
}
async function contextProof(receipt, scope) {
  const source = receipt?.contextBuildReceipt;
  if (!source) return null;
  const compression = source.compression || null;
  const contextEvents = (Array.isArray(source.contextEvents) ? source.contextEvents : []).map((event) => ({
    phase: text(event?.phase) || 'unknown',
    estimatedTokens: Number.isFinite(Number(event?.estimatedTokens)) ? Number(event.estimatedTokens) : null,
    contextTokens: Number.isFinite(Number(event?.contextTokens)) ? Number(event.contextTokens) : null,
    usageRatio: Number.isFinite(Number(event?.usageRatio)) ? Number(event.usageRatio) : null,
    windowPressure: text(event?.windowPressure) || 'unknown',
    compressionThreshold: Number.isFinite(Number(event?.compressionThreshold)) ? Number(event.compressionThreshold) : null,
    compressionState: text(event?.compressionState) || 'unknown',
    compression: event?.compression && typeof event.compression === 'object' ? {
      attempted: Boolean(event.compression.attempted), compressed: Boolean(event.compression.compressed), reason: text(event.compression.reason) || null,
    } : null,
  }));
  const result = {
    studders: await studderProof(receipt, scope),
    budget: source.budget ? {
      estimatedTokens: Number(source.budget.estimatedTokens) || 0,
      contextWindow: Number(source.budget.contextWindow) || null,
      availableTokens: Number(source.budget.availableTokens) || null,
      pressure: text(source.budget.pressure) || null,
      compressionThreshold: Number(source.budget.compressionThreshold) || null,
      compressionState: text(source.budget.compressionState) || null,
    } : null,
    compression,
    contextEvents,
    // New uploads and prior reopenable references are different facts.
    // Preserve the aggregate for old clients, but make the distinction explicit.
    attachments: Array.isArray(source?.sources?.currentAttachmentManifest)
      ? source.sources.currentAttachmentManifest.length
      : (Array.isArray(source?.sources?.attachmentManifest) ? source.sources.attachmentManifest.length : (Number(source.attachments?.count) || 0)),
    attachmentManifest: Array.isArray(source?.sources?.attachmentManifest) ? source.sources.attachmentManifest : [],
    currentAttachmentManifest: Array.isArray(source?.sources?.currentAttachmentManifest) ? source.sources.currentAttachmentManifest : [],
    retainedAttachmentManifest: Array.isArray(source?.sources?.retainedAttachmentManifest) ? source.sources.retainedAttachmentManifest : [],
    summary: null,
  };
  result.compression = compressionOutcome({ ...result, compression });
  return result;
}
function childVerification(record = {}) {
  // Verification is a first-class child completion field. Archive deliberately
  // does not infer outcome from a prose summary; older records simply have no
  // structured verification outcome to render.
  const verification = record.result?.verification;
  if (!verification || typeof verification !== 'object') return null;
  if (!['passed', 'failed', 'failed_expected', 'not_run'].includes(verification.status)) return null;
  return {
    status: verification.status,
    expected: verification.status === 'failed_expected',
    check: text(verification.check) || null,
    observed: text(verification.observed) || null,
    actionRequired: Boolean(verification.actionRequired),
  };
}


function proofChildren(dataRoot, agentId, options, { budget } = {}) {
  return proofIndex(dataRoot, agentId, options, childVerification, budget);
}

function childView(record) {
  const visible = subagentVisibilitySummary(record);
  return { id:record.id, verification:childVerification(record),
    harness:visible.harness, status:visible.status, phase:visible.phase, purpose:visible.purpose,
    label:visible.label, createdAt:visible.createdAt, completedAt:visible.final ? visible.updatedAt : null,
    model:visible.model || null, result:visible.result, trace:visible.trace };
}

// Give two chronologically sorted sequences random access to their stable
// merge. Partition the prefix by rank instead of walking all prior pages.
function mergeEvents(left, right) {
  const compare = (a,b) => String(a.ts || '').localeCompare(String(b.ts || ''));
  return { length:left.length + right.length, at(rank) {
    let low = Math.max(0, rank - right.length), high = Math.min(rank, left.length);
    while (low < high) {
      const i = (low + high) >>> 1, j = rank - i;
      if (compare(left.at(i), right.at(j-1)) <= 0) low = i+1;
      else high = i;
    }
    const i = low, j = rank - i;
    return i === left.length || (j < right.length && compare(left.at(i), right.at(j)) > 0) ? right.at(j) : left.at(i);
  } };
}

function childEvent(child) {
  return { kind:'subagent', status:child.verification?.status === 'failed' ? 'failed' : child.status === 'succeeded' ? 'ok' : ['failed','timed_out'].includes(child.status) ? 'failed' : 'warning',
    ts:child.completedAt || child.createdAt || null, summary:childTimelineSummary(child), evidence:'subagent_record' };
}

const PAGE_SIZES = { subagents:24, failures:MAX_FAILURES, unresolved:MAX_FAILURES, verifications:24, contextEvents:8, timeline:MAX_TIMELINE };
async function pageProof(run, cursor, options, index, checkTime) {
  const group = index.get(run.sessionId,run.runId);
  const checks = { length:group.checks.length, at:i => ({ ts:checkTime, check:group.checks[i] }) };
  const events = { length:group.events.length, at:i => ({ ts:group.events[i].ts, child:group.events[i] }) };
  const timeline = mergeEvents(mergeEvents(run.timeline,checks),events);
  const pages = {};
  const selected = cursor?.split('.')[1];
  if (cursor != null && (!Object.hasOwn(PAGE_SIZES, selected) || index.state === 'building')) throw new Error('archive_cursor_invalid');
  const cache = new Map();
  let cacheBytes = 0;
  async function child(item) {
    if (cache.has(item)) return cache.get(item);
    const view = childView(await index.read(item));
    const bytes = Buffer.byteLength(JSON.stringify(view));
    if (cacheBytes + bytes <= 512 * 1024) {
      cacheBytes += bytes;
      cache.set(item,view);
    }
    return view;
  }
  for (const [section,size] of Object.entries(PAGE_SIZES)) {
    const target = section === 'contextEvents' ? run.context : Object.hasOwn(run.evidence, section) ? run.evidence : run;
    if (!target) continue;
    const rows = target[section];
    const total = section === 'timeline' ? timeline.length : section === 'subagents' ? group.children.length
      : section === 'verifications' ? rows.length + checks.length : rows.length;
    const reverse = section === 'timeline' || section === 'contextEvents';
    if (selected && selected !== section) {
      target[section] = [];
      pages[section] = { total, returned:0, omitted:total, unavailable:0, offset:0, hasMore:false, nextCursor:null };
      continue;
    }
    const hash = createHash('sha256').update(JSON.stringify([run.agentId,run.sessionId,run.runId,section,index.revision,index.state,total,checkTime]));
    for (let i=0; i<rows.length; i++) {
      if (i && i%64 === 0) await yieldTurn();
      archiveReadCheckpoint(options);
      hash.update('\n').update(JSON.stringify(rows[i]));
    }
    const prefix = `p2.${section}.${hash.digest('base64url')}.`;
    let offset = 0;
    if (selected === section) {
      offset = Number(cursor.slice(prefix.length));
      if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= total || cursor !== prefix + offset) throw new Error('archive_cursor_invalid');
    }
    const page = [];
    let consumed = 0, unavailable = 0, bytes = 0;
    while (consumed < size && offset + consumed < total) {
      archiveReadCheckpoint(options);
      const position = offset + consumed;
      const i = reverse ? total - position - 1 : position;
      let row;
      if (section === 'subagents') row = await child(group.children[i]);
      else if (section === 'verifications' && i >= rows.length) row = childVerificationEvidence([await child(group.checks[i-rows.length])])[0];
      else if (section === 'timeline') {
        row = timeline.at(i);
        if (row.child) row = childEvent(await child(row.child));
        else if (row.check) {
          const item = childVerificationEvidence([await child(row.check)])[0];
          row = { kind:'verification', status:item.status, ts:checkTime, summary:item.text, evidence:'subagent_record' };
        }
      } else row = rows[i];
      const length = Buffer.byteLength(JSON.stringify(row,null,2));
      if (length > 256*1024) unavailable++;
      else if (bytes + length > 256*1024) break;
      else { page.push(row); bytes += length; }
      consumed++;
    }
    target[section] = reverse ? page.reverse() : page;
    const end = offset + consumed;
    const hasMore = end < total && index.state !== 'building';
    pages[section] = { total, returned:page.length, omitted:total-page.length, unavailable, offset, hasMore, nextCursor:hasMore ? prefix+end : null };
  }
  if (selected && !pages[selected]) throw new Error('archive_cursor_invalid');
  await index.validate();
  const result = { ...run, pages };
  if (Buffer.byteLength(JSON.stringify({ok:true,run:result},null,2)) > 4*1024*1024) throw new Error('archive_proof_response_too_large');
  return result;
}

function childTimelineSummary(child) {
  const name = child.label || child.id;
  const details = child.result ? ` — ${child.result.evidence} finding${child.result.evidence === 1 ? '' : 's'} · ${child.result.changedFiles} change${child.result.changedFiles === 1 ? '' : 's'}` : '';
  if (child.verification?.status === 'failed_expected') return `Minion ${name} completed — verification failed as expected${details}`;
  if (child.verification?.status === 'failed') return `Minion ${name} completed — verification failed${details}`;
  return `Minion ${name}: ${child.status}${details}`;
}
function childVerificationEvidence(subagents = []) {
  return subagents.filter((child) => child.verification).map((child) => {
    const verification = child.verification;
    const outcome = verification.status === 'failed_expected' ? 'Verification failed as expected' : verification.status === 'failed' ? 'Verification failed' : verification.status === 'passed' ? 'Verification passed' : 'Verification not run';
    const parts = [outcome];
    if (verification.check) parts.push(`Check: ${verification.check}`);
    if (verification.observed) parts.push(`Observed: ${verification.observed}`);
    parts.push(verification.actionRequired ? 'Action required.' : 'No action required.');
    return {
      text: parts.join(' · '),
      status: verification.status === 'failed' ? 'failed' : verification.status === 'failed_expected' ? 'validated' : verification.status === 'passed' ? 'validated' : 'unknown',
      sourceRefs: [`subagent:${child.id}`],
    };
  });
}
function verificationEvidence(evidence = {}) {
  const recorded = (Array.isArray(evidence?.validations) ? evidence.validations : []).filter(item => item?.status !== 'failed' || normalizeOutcomeCheck(item?.outcomeCheck));
  return recorded.map((item) => ({ ...item, text: operatorEvidenceText(item, 'verification') }));
}
function observationEvidence(evidence = {}, subagents = []) {
  const ids = subagents.ids;
  return nonFailure(evidence?.observations).filter(item => !(text(item.tool) === 'spawn_subagent' && ids.has(text(item.subagentId))));
}
function contextEventSummary(event = {}) {
  const usage = Number.isFinite(Number(event.usageRatio)) ? `${Math.round(Number(event.usageRatio) * 100)}%` : 'unknown usage';
  const tokens = Number.isFinite(Number(event.estimatedTokens)) && Number.isFinite(Number(event.contextTokens))
    ? `${event.estimatedTokens} / ${event.contextTokens}` : null;
  const threshold = Number.isFinite(Number(event.compressionThreshold)) ? `threshold ${Math.round(Number(event.compressionThreshold) * 100)}%` : null;
  const outcome = event.compression?.compressed ? 'compression applied' : event.compression?.attempted ? `compression not applied${event.compression?.reason ? ` (${event.compression.reason.replace(/[_-]+/gu, ' ')})` : ''}` : 'compression not evaluated';
  return [event.phase.replace(/[_-]+/gu, ' '), tokens, usage, threshold, outcome].filter(Boolean).join(' · ');
}
function timelineFor({ execution, receipt, answer, request, workflowEvent, taskWorkflowWait, activities, executionEntries, trace, evidence, recorded, context, subagents, lastActivityAt = null }) {
  const timeline = [];
  if (taskWorkflowWait) timeline.push({kind:'observation',status:'observed',ts:taskWorkflowWait.resumedAt || request?.ts || null,evidence:'runtime_receipt',summary:`Task ${taskWorkflowWait.taskId} resumed workflow wait ${taskWorkflowWait.id} from its durable checkpoint: ${safeDetail(taskWorkflowWait.checkpoint)}. Triggering event: ${taskWorkflowWait.trigger.id}. Workflow conclusion is not publication verification.`});
  if (workflowEvent) {
    const origin = workflowEvent.sourceType === 'webhook'
      ? `Webhook ${workflowEvent.sourceName} · ${workflowEvent.name}`
      : `${workflowEvent.repository} · ${workflowEvent.workflow} · GitHub run ${workflowEvent.runId}, attempt ${workflowEvent.runAttempt}, conclusion ${workflowEvent.conclusion}`;
    timeline.push({ kind: 'observation', status: 'observed', ts: request?.ts || null,
      summary: `Workflow event ${workflowEvent.id}: ${origin}. Handling request: ${safeDetail(request?.content)}`,
      evidence: 'runtime_receipt' });
  }
  for (const { ts, reasoning: r } of trace?.timeline ?? []) {
    if (!r?.auto) continue;
    const tools = Array.isArray(r.triggers) ? r.triggers.map(t => typeof t === 'string' ? t : `${t?.connectionId ?? 'native'}/${t?.toolName} (${t?.effort})`).join(', ') : '';
    const label = r.studderId ? `Studder ${r.studderId} · proposal ${r.proposalRequestId} · ${r.fromEffort ?? 'unknown'} → ` : 'Auto · ';
    const usage = r.requestId ? ` · request ${r.requestId} · ${Math.round(r.durationMs)} ms · ${r.total ?? 'unknown'} tokens (${r.input ?? '?'} in, ${r.output ?? '?'} out)` : '';
    timeline.push({ kind: 'observation', ts, evidence: 'trace_receipt', status: ['failed','cancelled','unsupported'].includes(r.outcome) ? 'warning' : 'observed',
      summary: redactAndTruncateText(`${label}${r.minimum ? `${r.minimum} required, unchanged at ` : ''}${r.effectiveEffort ?? 'unavailable'} (configured ${r.configuredEffort}) · ${r.outcome}${usage}${tools ? ` · ${tools}` : ''}`, { maxChars: 4096 }).text });
  }
  timeline.push(...correlatedToolTimeline(executionEntries, trace, execution));
  // Activity cards are a legacy aggregate. Canonical calls/results or trace
  // activities are more precise and must not be rendered a second time.
  if (!executionEntries.length && !(Array.isArray(trace?.toolActivity) && trace.toolActivity.length)) for (const activity of activities) {
    const items = Array.isArray(activity.toolActivity?.items) ? activity.toolActivity.items : [];
    if (items.length) {
      for (const item of items) timeline.push({ kind: 'tool_activity', status: item.status === 'error' ? 'failed' : item.status === 'pending' ? 'warning' : 'ok', ts: activity.ts, summary: operatorToolSummary(item), evidence: 'session_activity' });
    } else if (activity.summary) {
      timeline.push({ kind: 'tool_activity', status: activity.toolActivity?.status === 'warn' ? 'warning' : 'ok', ts: activity.ts, summary: activity.summary, evidence: 'session_activity' });
    }
  }
  for (const item of observationEvidence(evidence, subagents)) timeline.push({ kind: 'observation', status: item.status, ts: evidence.createdAt || null, summary: operatorEvidenceText(item, 'observation'), evidence: 'run_evidence' });
  for (const item of nonFailure(evidence?.changes)) timeline.push({ kind: 'change', status: item.status, ts: evidence.createdAt || null, summary: operatorEvidenceText(item, 'change'), evidence: 'run_evidence' });
  for (const item of recorded) timeline.push({ kind: 'verification', status: item.status, ts: item.outcomeCheck?.checkedAt || evidence?.createdAt || null, summary: item.text, evidence: item.outcomeCheck ? 'outcome_check' : item.sourceRefs?.[0]?.startsWith('subagent:') ? 'subagent_record' : 'run_evidence' });
  for (const item of failureEvidence(evidence)) timeline.push({ kind: 'failure', status: 'failed', ts: evidence.createdAt || null, summary: operatorFailureText(item), evidence: 'run_evidence' });
  for (const item of unresolvedEvidence(evidence)) timeline.push({ kind: 'unresolved', status: item.status, ts: evidence.createdAt || null, summary: operatorEvidenceText(item, 'unresolved'), evidence: 'run_evidence' });
  if (context) {
    const contextTs = answer?.ts || evidence?.createdAt || null;
    for (const event of context.contextEvents || []) timeline.push({
      kind: 'context', status: event.compression?.compressed ? 'ok' : event.compressionState === 'threshold_exceeded' ? 'warning' : 'ok',
      ts: contextTs, summary: contextEventSummary(event), evidence: 'runtime_receipt',
    });
    timeline.push({ kind: 'context', status: context.compression?.compressed ? 'ok' : context.budget?.pressure === 'blocked' ? 'warning' : 'ok', ts: contextTs, summary: context.summary || contextSummary(context), evidence: 'runtime_receipt' });
  }
  const status = execution ? archiveRunStatus(execution, answer) : statusFor({ receipt, evidence, answer });
  if (receipt?.decision || ['unverified', 'incomplete'].includes(status)) timeline.push({ kind: 'terminal', status: ['unverified', 'incomplete'].includes(status) ? 'unknown' : status, ts: answer?.ts || evidence?.createdAt || lastActivityAt, summary: terminalSummary(receipt, status), evidence: receipt ? 'runtime_receipt' : 'archive_inference' });
  return timeline.sort((left, right) => String(left.ts || '').localeCompare(String(right.ts || '')));
}

export function workflowEventFor(entries) {
  const entry = entries.find(item => item.type === 'message' && item.role === 'user' && item.metadata?.source === 'workflow-event' && item.metadata?.completionEvent);
  const value = entry?.metadata?.completionEvent;
  if (value?.sourceType === 'webhook') {
    const fields = ['id', 'sourceId', 'sourceName', 'name'];
    return fields.every(key => typeof value[key] === 'string' && value[key])
      ? { sourceType: 'webhook', ...Object.fromEntries(fields.map(key => [key, value[key]])) } : null;
  }
  if (!value || !['id', 'repository', 'workflow', 'runId', 'headSha', 'conclusion', 'url'].every(key => typeof value[key] === 'string' && value[key]) || !Number.isInteger(value.runAttempt)) return null;
  return { ...Object.fromEntries(['id', 'repository', 'workflow', 'runId', 'runAttempt', 'headSha', 'conclusion', 'url'].map(key => [key, value[key]])), ...(typeof value.taskWaitId === 'string' && typeof value.taskId === 'string' ? { taskWaitId: value.taskWaitId, taskId: value.taskId } : {}) };
}

// Canonical tool results survive an interrupted terminal commit or metadata
// eviction. Merge by physical call identity, never by an assistant's claim.
function evidenceWithOutcomeChecks(evidence, entries, runId) {
  const recorded = Array.isArray(evidence?.validations) ? evidence.validations : [];
  // Fail closed before copying a pathological legacy validation vector. Never
  // count a truncated prefix as the run's entire set of checks.
  const validations = [];
  let remaining = 4 * 1024 * 1024;
  function append(item) {
    if (validations.length >= 4096 || (remaining -= Buffer.byteLength(JSON.stringify(item) ?? 'null')) < 0) {
      throw new Error('archive_proof_response_too_large');
    }
    validations.push(item);
  }
  for (const item of recorded) append(item);
  const keys = new Set(validations.filter(item => normalizeOutcomeCheck(item?.outcomeCheck)).map(item => item.callId || JSON.stringify(item.outcomeCheck)));
  for (const entry of executionEntriesFor(entries).filter(item => item.type === 'tool_result' && item.metadata?.tool === 'verify_outcome')) {
    const result = resultForEntry(entry);
    const item = outcomeEvidenceForResult({ ...result, toolCallId: result.toolCallId || entry.metadata?.callId }, [`run:${runId}`]);
    if (!item) continue;
    const key = item.callId || JSON.stringify(item.outcomeCheck);
    if (!keys.has(key)) { append(item); keys.add(key); }
  }
  return validations.length ? { ...(evidence || {}), validations } : evidence;
}

async function proofDetail({ conversationStore, agentId, agentName, sessionId, runId, entries, evidence, continuityHead = null, subagentRecords, cursor = null, traceRoot = null, signal, deadline }) {
  evidence = evidenceWithOutcomeChecks(evidence, entries, runId);
  const receipt = receiptFor(entries);
  const answer = answerFor(entries);
  const request = requestFor(entries);
  const workflowEvent = workflowEventFor(entries);
  const waitMetadata = entries.find(item => item.type === 'message' && item.role === 'user' && item.metadata?.source === 'workflow-event' && item.metadata?.taskWorkflowWait)?.metadata.taskWorkflowWait;
  const taskWorkflowWait = workflowEvent && waitMetadata?.id === workflowEvent.taskWaitId && waitMetadata?.trigger?.id === workflowEvent.id && waitMetadata?.continuation?.runId === runId && waitMetadata?.taskId === workflowEvent.taskId ? waitMetadata : null;
  const activities = activitiesFor(entries);
  const executionEntries = executionEntriesFor(entries);
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  // The exact run's entries above already carry receipt truth. Proof consumes
  // only trace times and tool activity, so do not export session/reset history
  // a second time or enumerate unrelated work items to build a public report.
  const trace = traceRoot ? await summarizeProofTrace({ rootDir: traceRoot, runId, ...options }) : null;
  archiveReadCheckpoint(options);
  const bounds = runBounds(entries, trace?.exists ? trace : null);
  const execution = archiveRunExecution({ receipt, answer, continuityHead, runId });
  const status = archiveRunStatus(execution, answer);
  const toolHistory = archiveToolHistory(correlateArchiveTools(executionEntries, null, { terminal: execution.status !== 'running' }));
  delete toolHistory.traceOnly;
  const context = await contextProof(receipt, { conversationStore, agentId, sessionId, signal, deadline });
  if (context) context.summary = contextSummary(context);
  const subagents = subagentRecords.get(sessionId, runId);
  const recorded = verificationEvidence(evidence);
  const traceDir = receipt?.traceDir || answer?.traceDir || entries.find((entry) => entry.traceDir)?.traceDir || evidence?.traceDir || null;
  return pageProof({
    id: runId,
    runId,
    agentId,
    agentName,
    sessionId,
    status, execution, toolHistory,
    startedAt: bounds.startedAt || evidence?.createdAt || answer?.ts || null,
    completedAt: ['running','not_recorded'].includes(execution.status) ? null : entries.filter(entry => entry.type === 'receipt').at(-1)?.ts || answer?.ts || null,
    lastActivityAt: bounds.lastActivityAt,
    childSourceComplete: subagentRecords.complete, childIndexState: subagentRecords.state,
    objectiveTruncated: !evidence?.objective && (request?.content?.length || 0) > 900,
    objective: evidence?.objective || request?.content?.slice(0, 900) || null,
    request: request?.content || null,
    finalAnswer: answer?.content || null,
    decision: receipt?.decision || null,
    route: receipt?.route || null,
    counts: {
      observations: observationEvidence(evidence, subagents).length,
      changes: nonFailure(evidence?.changes).length,
      verifications: recorded.length + subagents.checks.length,
      failures: failureEvidence(evidence).length,
      unresolved: unresolvedEvidence(evidence).length,
      toolActivities: activities.reduce((total, item) => total + Number(item.toolActivity?.totalCalls || 0), 0),
      subagents: subagents.children.length,
    },
    evidence: {
      observations: observationEvidence(evidence, subagents).map((item) => ({ ...item, text: operatorEvidenceText(item, 'observation') })),
      changes: nonFailure(evidence?.changes).map((item) => ({ ...item, text: operatorEvidenceText(item, 'change') })),
      verifications: recorded,
      failures: failureEvidence(evidence).map((item) => ({ ...item, text: operatorFailureText(item) })),
      unresolved: unresolvedEvidence(evidence).map((item) => ({ ...item, text: operatorEvidenceText(item, 'unresolved') })),
    },
    context,
    ...(workflowEvent ? { workflowEvent } : {}),
    ...(taskWorkflowWait ? { taskWorkflowWait } : {}),
    subagents: [],
    timeline: timelineFor({ execution, receipt, answer, request, workflowEvent, taskWorkflowWait, activities, executionEntries, trace: trace?.exists ? trace : null, evidence, recorded, context, subagents, lastActivityAt: bounds.lastActivityAt }),
    references: {
      trace: traceDir ? { runId, url: `/api/traces/${encodeURIComponent(runId)}?sessionId=${encodeURIComponent(sessionId)}` } : null,
      sourceRefs: evidence?.sourceRefs || [],
    },
  }, cursor, options, subagentRecords, evidence?.createdAt || null);
}

// List projection deliberately never builds detail or consults trace storage.
function proofSummary({ agentId, agentName, sessionId, runId, entries, evidence, continuityHead = null, subagentRecords }) {
  evidence = evidenceWithOutcomeChecks(evidence, entries, runId);
  const receipt = receiptFor(entries);
  const answer = answerFor(entries);
  const request = requestFor(entries);
  const execution = archiveRunExecution({ receipt, answer, continuityHead, runId });
  const toolHistory = archiveToolHistory(correlateArchiveTools(executionEntriesFor(entries), null, { terminal: execution.status !== 'running' }));
  delete toolHistory.traceOnly;
  const bounds = runBounds(entries);
  const children = subagentRecords.get(sessionId, runId);
  return {
    id: runId, runId, agentId, agentName, sessionId,
    status: archiveRunStatus(execution, answer), execution, toolHistory,
    startedAt: bounds.startedAt || evidence?.createdAt || answer?.ts || null,
    completedAt: ['running','not_recorded'].includes(execution.status) ? null : entries.filter(entry => entry.type === 'receipt').at(-1)?.ts || answer?.ts || null,
    lastActivityAt: bounds.lastActivityAt,
    childSourceComplete: subagentRecords.complete, childIndexState: subagentRecords.state,
    objectiveTruncated: !evidence?.objective && (request?.content?.length || 0) > 900,
    objective: evidence?.objective || request?.content?.slice(0, 900) || null,
    decision: receipt?.decision || null,
    route: receipt?.route || null,
    counts: {
      observations: observationEvidence(evidence, children).length,
      changes: nonFailure(evidence?.changes).length,
      verifications: verificationEvidence(evidence).length + children.checks.length,
      failures: failureEvidence(evidence).length,
      unresolved: unresolvedEvidence(evidence).length,
      toolActivities: entries.reduce((total, entry) => total + (entry.visibility === 'activity' ? Number(entry.metadata?.toolActivity?.totalCalls || 0) : 0), 0),
      subagents: children.children.length,
    },
  };
}

async function recordsFor(conversationStore, agentId, sessionId = null, options = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  archiveReadCheckpoint(options);
  if (sessionId) return [{ id: sessionId }];
  const sessions = await conversationStore.listSessions({agentId,includeArchived:true,...options});
  archiveReadCheckpoint(options);
  return sessions.filter(record => !isInternalContextSession(record)).map(record=>({...record,id:record.sessionId}));
}

function traceRootFor({ traceRoot, resolveTraceRoot, runtimeState, dataRoot, agentId, source }) {
  const {sessionId,runId} = source;
  const root = typeof resolveTraceRoot === 'function' ? resolveTraceRoot(sessionId) : traceRoot;
  return occurrenceTraceRoot({traceRoot:root,state:runtimeState,dataRoot,agentId,sessionId,runId,source});
}

export function mergeArchiveRuns(runLists = [], limit = 100) {
  return runLists.flat()
    .sort((left, right) => String(right.completedAt || right.startedAt || '').localeCompare(String(left.completedAt || left.startedAt || '')))
    .slice(0, boundedInteger(limit));
}

export async function listArchiveRuns({ rootDir, conversationStore, dataRoot = null, traceRoot = null, resolveTraceRoot = null, runtimeState = null, agentId, agentName = null, sessionId = null, limit = 100, summaryOnly = false, signal, deadline } = {}) {
  if (!rootDir || !agentId) throw new Error('archive_run_scope_required');
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const results = [];
  const details = new Map();
  const subagentRecords = await proofChildren(dataRoot, agentId, options, { sessionId, summaryOnly });
  for (const session of await recordsFor(conversationStore, agentId, sessionId, options)) {
    const id = session.id;
    const [entries, evidence] = await archiveReadTasks([
      readOptions => evidenceTranscript({ conversationStore, agentId, sessionId: id, includeResetHistory: true, ...readOptions }),
      readOptions => readRunEvidence({ conversationStore, agentId, rootDir, sessionId: id, limit: null, ...readOptions }),
    ], options);
    const byRun = new Map(evidence.map((item) => [item.runId, item]));
    // Tool calls, results, and activity events are already persisted before a
    // terminal receipt. A runtime restart must not hide that existing evidence.
    for (const entry of entries) if (entry.runId) if (!byRun.has(entry.runId)) byRun.set(entry.runId, null);
    const grouped = groupByRun(entries);
    for (const [runId, item] of byRun) {
      archiveReadCheckpoint(options);
      const runEntries = grouped.get(runId) || [];
      results.push(await (summaryOnly ? proofSummary : proofDetail)({ conversationStore, agentId, agentName, sessionId: id, runId, entries: runEntries, evidence: item, subagentRecords, ...options }));
      details.set(results.at(-1), { runId, entries: runEntries, evidence: item, sessionId: id });
    }
  }
  archiveReadCheckpoint(options);
  const selected = results.sort((left, right) => String(right.completedAt || right.startedAt || '').localeCompare(String(left.completedAt || left.startedAt || ''))).slice(0, limit === null ? undefined : boundedInteger(limit));
  if (summaryOnly || (!traceRoot && !resolveTraceRoot)) return selected;
  return archiveReadTasks(selected.map((run) => readOptions => {
    const item = details.get(run);
    return proofDetail({ conversationStore, agentId, agentName, ...item, subagentRecords, traceRoot: traceRootFor({ traceRoot, resolveTraceRoot, runtimeState, dataRoot, agentId, source:item }), ...readOptions });
  }), options);
}

export async function listArchiveRunSummariesPage({ rootDir, conversationStore, dataRoot = null, agentId, agentName = null, sessionId = null, query = '', limit = 100, boundary = null, signal, deadline } = {}) {
  if (!rootDir || !agentId) throw new Error('archive_run_scope_required');
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  if (typeof conversationStore?.listArchiveRunDirectory !== 'function' || typeof conversationStore?.readArchiveRunSource !== 'function') return null;
  const directory = await conversationStore.listArchiveRunDirectory({ agentId, agentName, sessionId, query, limit, boundary, ...options });
  archiveReadCheckpoint(options);
  const subagentRecords = await proofChildren(dataRoot, agentId, options, { rows: directory.rows, summaryOnly: true });
  archiveReadCheckpoint(options);
  const runs = directory.rows.map(row => ({
    ...proofSummary({ agentId, agentName, sessionId: row.sessionId, runId: row.runId, entries: row.entries || [], evidence: row.evidence, continuityHead: row.continuityHead, subagentRecords }),
    _sortTimestamp: row.sortTimestamp,
  }));
  return { runs, hasMore: directory.hasMore };
}

// Use the shared native directory to choose a global page before touching any
// run evidence. Compatibility stores keep their existing per-scope path.
export async function listArchiveRunSummariesForScopes({ scopes = [], sessionId = null, query = '', limit = 100, boundary = null, signal, deadline } = {}) {
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  if (!scopes.length) return { runs: [], hasMore: false };
  const store = scopes[0].conversationStore;
  if (typeof store?.listArchiveRunDirectoryForAgents !== 'function'
    || scopes.some(scope => scope.conversationStore !== store)) return null;
  const byAgent = new Map(scopes.map(scope => [scope.agentId, scope]));
  const directory = await store.listArchiveRunDirectoryForAgents({ agentIds: [...byAgent.keys()],
    agentNames: Object.fromEntries(scopes.map(scope => [scope.agentId, scope.agentName])),
    sessionId, query, limit, boundary, ...options });
  archiveReadCheckpoint(options);
  const selectedAgents = [...new Set(directory.rows.map(row => row.agentId))];
  const children = new Map();
  const budget = { left:64 };
  for (const agentId of selectedAgents) {
    const { dataRoot } = byAgent.get(agentId);
    children.set(agentId, await proofChildren(dataRoot, agentId, options, { budget }));
  }
  const runs = directory.rows.map(row => {
    const scope = byAgent.get(row.agentId);
    return {
      ...proofSummary({ agentId: row.agentId, agentName: scope.agentName, sessionId: row.sessionId,
        runId: row.runId, entries: row.entries || [], evidence: row.evidence,
        continuityHead: row.continuityHead, subagentRecords: children.get(row.agentId) }),
      _sortTimestamp: row.sortTimestamp,
    };
  });
  return { runs, hasMore: directory.hasMore };
}

export async function readArchiveRun({ rootDir, conversationStore, dataRoot = null, traceRoot = null, resolveTraceRoot = null, runtimeState = null, agentId, agentName = null, sessionId = null, runId, cursor = null, signal, deadline } = {}) {
  if (!rootDir || !agentId || !runId) throw new Error('archive_run_target_required');
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const detail = async (id, entries, evidence, continuityHead) => {
    const subagentRecords = await proofChildren(dataRoot, agentId, options, { sessionId: id, runId });
    return proofDetail({ conversationStore, agentId, agentName, sessionId: id, runId, entries, evidence, continuityHead,
      subagentRecords, cursor, traceRoot: traceRootFor({ traceRoot, resolveTraceRoot, runtimeState, dataRoot, agentId, source:{sessionId:id,runId,entries,evidence} }), ...options });
  };
  if (typeof conversationStore?.readArchiveRunSource === 'function') {
    const source = await conversationStore.readArchiveRunSource({ agentId, sessionId, runId, ...options });
    archiveReadCheckpoint(options);
    if (!source) return null;
    return detail(source.sessionId, source.entries, source.evidence, source.continuityHead);
  }
  for (const session of await recordsFor(conversationStore, agentId, sessionId, options)) {
    const [entries, evidence] = await archiveReadTasks([
      readOptions => evidenceTranscript({ conversationStore, agentId, sessionId: session.id, includeResetHistory: true, ...readOptions }),
      readOptions => readRunEvidence({ conversationStore, agentId, rootDir, sessionId: session.id, limit: null, ...readOptions }),
    ], options);
    const item = evidence.find((candidate) => candidate.runId === runId) || null;
    const runEntries = entries.filter((entry) => entry.runId === runId);
    if (item || runEntries.length) return detail(session.id, runEntries, item);
  }
  return null;
}
