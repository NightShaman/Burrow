import { FILE_MUTATIONS } from './workspace-tool-capabilities.mjs';
import { MAX_REMOTE_TARGET_ID } from './execution-host-identity.mjs';
import { minionOmissions } from './minion-omissions.mjs';
import { projectModelRecoveryMetadata } from './model-recovery-projection.mjs';
import { sanitizeProviderMessage } from './model-failure.mjs';
import { mcpAppActivity, mcpAppDescriptor } from './mcp-app-protocol.mjs';
import { normalizeOutcomeCheck } from './outcome-verification.mjs';
import { compactSearchMatch } from './search-match-receipt.mjs';
import { scheduledResultReceipt } from './scheduled-result-receipt.mjs';
import { compactSubagentEvidence, evidenceDeliveryCounts } from './subagent-evidence.mjs';
import path from 'node:path';
import { redactText } from './redaction.mjs';

// Runtime ownership rule:
// Tool implementations own raw results and any full artifact. Everything that
// crosses into loop state, a receipt, a session, or a child handoff is a
// CompactReceipt. This is a runaway-memory boundary, not presentation polish.
const RECEIPT_TEXT_LIMITS = Object.freeze({
  content: 16_000,
  stdout: 8_000,
  stderr: 2_000,
  summary: 4_000,
  preview: 4_000,
  error: 1_000,
  command: 1_000,
  evidence: 8,
  list: 20,
});

function compactText(value, maxChars) {
  const text = redactText(typeof value === 'string' ? value : String(value || ''));
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[${text.length - maxChars} chars omitted]` : text;
}

function compactList(values, limit = RECEIPT_TEXT_LIMITS.list) {
  return Array.isArray(values) ? values.slice(0, limit).map((value) => compactText(value, 500)) : undefined;
}

function coverageFromToolResult(toolResult = {}) {
  if (toolResult.tool !== 'files_read') return undefined;
  const returnedBytes = toolResult.returnedBytes ?? (typeof toolResult.content === 'string' ? Buffer.byteLength(toolResult.content, toolResult.encoding || 'utf8') : undefined);
  const totalBytes = toolResult.bytes ?? returnedBytes;
  return {
    truncated: Boolean(toolResult.truncated),
    bytes: totalBytes ?? null,
    returnedBytes: returnedBytes ?? null,
    range: returnedBytes == null ? null : { start: Number(toolResult.offsetBytes || 0), end: Number(toolResult.offsetBytes || 0) + returnedBytes },
    nextRange: toolResult.truncated && returnedBytes != null && totalBytes != null
      ? { start: Number(toolResult.offsetBytes || 0) + returnedBytes, end: totalBytes }
      : null,
  };
}

function compactSkillCard(skill) {
  if (!skill || typeof skill !== 'object') return null;
  return {
    id: typeof skill.id === 'string' ? compactText(skill.id, 160) : null,
    name: typeof skill.name === 'string' ? compactText(skill.name, 240) : null,
    description: typeof skill.description === 'string' ? compactText(skill.description, 1_000) : null,
    version: typeof skill.version === 'string' ? compactText(skill.version, 120) : null,
    lifecycle: typeof skill.lifecycle === 'string' ? compactText(skill.lifecycle, 80) : null,
    available: skill.available === true,
    ownership: skill.ownership && typeof skill.ownership === 'object'
      ? { scope: skill.ownership.scope || null, agentId: skill.ownership.agentId || null }
      : undefined,
  };
}

function compactSkillCards(skills) {
  return Array.isArray(skills)
    ? skills.slice(0, RECEIPT_TEXT_LIMITS.list).map(compactSkillCard).filter(Boolean)
    : undefined;
}

function compactToolRecord(record) {
  if (!record || typeof record !== 'object') return undefined;
  return {
    id: record.id || null,
    status: record.status || null,
    phase: record.phase || null,
    owner: record.owner ? { sessionId: record.owner.sessionId || null, conversationId: record.owner.conversationId || null } : undefined,
    trace: record.trace ? { runId: record.trace.runId || null, childSessionId: record.trace.childSessionId || null } : undefined,
  };
}

function deliveryFromToolResult(toolResult = {}) {
  if (toolResult.tool !== 'files_read' || typeof toolResult.content !== 'string') return undefined;
  const rawContent = toolResult.content;
  const deliveredPrefix = rawContent.slice(0, RECEIPT_TEXT_LIMITS.content);
  const deliveredBytes = Buffer.byteLength(deliveredPrefix, toolResult.encoding || 'utf8');
  const rawReturnedBytes = toolResult.returnedBytes ?? Buffer.byteLength(rawContent, toolResult.encoding || 'utf8');
  const offsetBytes = Number(toolResult.offsetBytes || 0);
  const sourceDelivery = toolResult.delivery || {};
  return {
    returnedBytes: sourceDelivery.returnedBytes ?? deliveredBytes,
    truncated: sourceDelivery.truncated ?? (deliveredBytes < rawReturnedBytes || Boolean(toolResult.truncated)),
    nextOffsetBytes: sourceDelivery.nextOffsetBytes ?? (offsetBytes + deliveredBytes),
  };
}

function compactChildEvidence(toolResult) {
  return toolResult.evidence.slice(0, RECEIPT_TEXT_LIMITS.evidence).map(item => item.omitted ? { ...item } : compactSubagentEvidence(item, { listLimit: RECEIPT_TEXT_LIMITS.list, textLimit: RECEIPT_TEXT_LIMITS.content, stdoutLimit: RECEIPT_TEXT_LIMITS.stdout }));
}

export function summarizeToolResults(toolResults = []) {
  return (toolResults || []).map((toolResult, index) => toolResult.tool === 'verify_outcome' ? {
    // Keep this typed receipt compact enough to survive canonical metadata's
    // key/depth budgets; filesystem-shaped placeholders are not outcome data.
    activityId: toolResult.activityId || `tool-${index + 1}`,
    tool: 'verify_outcome', toolCallId: toolResult.toolCallId || null,
    ok: toolResult.ok ?? null, error: toolResult.error || null,
    ...(toolResult.message ? { message: compactText(toolResult.message, RECEIPT_TEXT_LIMITS.error) } : {}),
    ...(toolResult.ok === true && normalizeOutcomeCheck(toolResult.outcomeCheck) ? { outcomeCheck: normalizeOutcomeCheck(toolResult.outcomeCheck) } : {}),
  } : ['tasks_wait_for_workflow','tasks_list_workflow_waits','workflow_wait','mod_wait','operator_decision_wait','operator_decision_register','workflow_wait_status','workflow_wait_cancel'].includes(toolResult.tool) ? {
    activityId: toolResult.activityId || `tool-${index + 1}`, tool: toolResult.tool, toolCallId: toolResult.toolCallId || null, ok: toolResult.ok ?? null, error: toolResult.error || null,
    ...(toolResult.wait ? {wait:toolResult.wait} : {}),
    ...(toolResult.tool === 'workflow_wait' && toolResult.diagnostic ? { diagnostic: toolResult.diagnostic } : {}),
    ...(Array.isArray(toolResult.waits) ? {waits:toolResult.waits,hasMore:toolResult.hasMore,nextCursor:toolResult.nextCursor ?? null} : {}),
  } : toolResult.tool === 'agents_list' ? {
    // Keep the small public page compact in shape as well as size. A generic
    // filesystem receipt's many irrelevant keys can exhaust metadata key limits.
    activityId: toolResult.activityId || `tool-${index + 1}`,
    tool: 'agents_list', toolCallId: toolResult.toolCallId || null,
    ok: toolResult.ok ?? null, error: toolResult.error || null,
    query: toolResult.query ?? null, includeDisabled: toolResult.includeDisabled,
    agents: Array.isArray(toolResult.agents) ? toolResult.agents.slice(0, RECEIPT_TEXT_LIMITS.list).map(({ id, name, enabled }) => ({ id: compactText(id, 160), name: compactText(name, 240), enabled })) : undefined,
    resultCount: toolResult.resultCount, totalCount: toolResult.totalCount,
    nextCursor: toolResult.nextCursor ?? null,
  } : ({
    activityId: toolResult.activityId || `tool-${index + 1}`,
    tool: toolResult.tool || null,
    toolCallId: toolResult.toolCallId || null,
    ok: toolResult.ok ?? null,
    ...(toolResult.tool === 'mcp_call' ? {
      ...(mcpAppDescriptor(toolResult[mcpAppActivity]) ? { [mcpAppActivity]: mcpAppDescriptor(toolResult[mcpAppActivity]) } : {}),
      attachments: Array.isArray(toolResult.attachments) ? toolResult.attachments.slice(0, RECEIPT_TEXT_LIMITS.list).map(({ id, artifactPath, name, type, size, storedAt }) => ({ id, artifactPath, name, type, size, storedAt })) : undefined,
      mcpToolName: toolResult.mcpToolName ? compactText(toolResult.mcpToolName, 240) : null,
      provider: toolResult.provider ? compactText(toolResult.provider, 120) : null,
      // Connection IDs and raw MCP output remain in trace-owned results. Keep
      // only the bounded, already-sanitized causal detail produced by the MCP
      // adapter; otherwise an mcp_call receipt turns every provider failure
      // back into an unhelpful generic mcp_tool_failed.
      connectionId: undefined,
      ...(toolResult.mcpToolName === 'burrow_api_request' && toolResult.protection?.status === 'clear'
        && typeof toolResult.operationOk === 'boolean' ? {
        operationOk: toolResult.operationOk,
        operationTarget: typeof toolResult.operationTarget === 'string' ? compactText(toolResult.operationTarget, RECEIPT_TEXT_LIMITS.command) : undefined,
      } : {}),
      toolErrorCode: typeof toolResult.toolErrorCode === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(toolResult.toolErrorCode) ? toolResult.toolErrorCode : undefined,
      httpStatus: Number.isInteger(toolResult.httpStatus) && toolResult.httpStatus >= 100 && toolResult.httpStatus <= 599 ? toolResult.httpStatus : undefined,
      diagnostic: typeof toolResult.diagnostic === 'string' ? compactText(toolResult.diagnostic, RECEIPT_TEXT_LIMITS.error) : undefined,
    } : {}),
    protection: toolResult.protection && typeof toolResult.protection === 'object' ? {
      status: ['clear', 'protected', 'withheld'].includes(toolResult.protection.status) ? toolResult.protection.status : 'withheld',
      count: Number.isFinite(Number(toolResult.protection.count)) ? Number(toolResult.protection.count) : 0,
      types: Array.isArray(toolResult.protection.types) ? toolResult.protection.types.filter((item) => typeof item === 'string').slice(0, 8) : undefined,
      reason: typeof toolResult.protection.reason === 'string' ? compactText(toolResult.protection.reason, 120) : undefined,
      producer: typeof toolResult.protection.producer === 'string' ? compactText(toolResult.protection.producer, 120) : undefined,
    } : undefined,
    command: toolResult.command ? compactText(toolResult.command, RECEIPT_TEXT_LIMITS.command) : null,
    attachmentId: typeof toolResult.attachmentId === 'string' ? compactText(toolResult.attachmentId, 500) : undefined,
    ...(toolResult.tool?.startsWith('forge_') ? {
      jobId: toolResult.job?.id || toolResult.jobId || undefined,
      artifactId: toolResult.artifactId,
      folderId: toolResult.folderId,
      folders: Array.isArray(toolResult.folders) ? toolResult.folders.slice(0, RECEIPT_TEXT_LIMITS.list).map(f => ({ id: f.id, name: f.name, parentId: f.parentId })) : undefined,
      foldersReturned: Array.isArray(toolResult.folders) ? toolResult.folders.length : undefined,
      foldersOmitted: Array.isArray(toolResult.folders) ? Math.max(0, toolResult.folders.length - RECEIPT_TEXT_LIMITS.list) : undefined,
      images: Array.isArray(toolResult.images) ? toolResult.images.slice(0, RECEIPT_TEXT_LIMITS.list).map(i => ({ jobId: i.jobId, artifactId: i.artifactId, folderId: i.folderId, artifact: { id: i.artifact.id, name: i.artifact.name, kind: i.artifact.kind, mimeType: i.artifact.mimeType, sizeBytes: i.artifact.sizeBytes } })) : undefined,
      imagesReturned: Array.isArray(toolResult.images) ? toolResult.images.length : undefined,
      imagesOmitted: Array.isArray(toolResult.images) ? Math.max(0, toolResult.images.length - RECEIPT_TEXT_LIMITS.list) : undefined,
      jobStatus: toolResult.job?.status || undefined,
      replayed: typeof toolResult.replayed === 'boolean' ? toolResult.replayed : undefined,
      attachedArtifactId: toolResult.attachment?.id || undefined,
      models: Array.isArray(toolResult.models) ? toolResult.models.slice(0, RECEIPT_TEXT_LIMITS.list).map((m) => ({ connectionId: m?.connectionId || null, modelId: m?.modelId || null, label: compactText(m?.label, 240), kind: m?.kind || null, available: m?.available === true, unavailableReason: m?.unavailableReason || null })) : undefined,
      music: toolResult.music && typeof toolResult.music === 'object' ? { available: toolResult.music.available === true, reason: toolResult.music.reason || null, models: Array.isArray(toolResult.music.models) ? toolResult.music.models.slice(0, RECEIPT_TEXT_LIMITS.list).map((m) => ({ connectionId: m?.connectionId || null, modelId: m?.modelId || null, label: compactText(m?.label, 240), kind: m?.kind || null, available: m?.available === true, unavailableReason: m?.unavailableReason || null })) : undefined } : undefined,
      video: toolResult.video || undefined,
      sourceAttachments: toolResult.sourceAttachments || undefined,
      jobs: Array.isArray(toolResult.jobs) ? toolResult.jobs.slice(0, RECEIPT_TEXT_LIMITS.list).map((j) => ({ id: j?.id || null, mode: j?.mode || null, status: j?.status || null, error: j?.error || null })) : undefined,
      job: toolResult.job && typeof toolResult.job === 'object' ? { id: toolResult.job.id || null, mode: toolResult.job.mode || null, status: toolResult.job.status || null, error: toolResult.job.error || null, artifacts: Array.isArray(toolResult.job.artifacts) ? toolResult.job.artifacts.slice(0, RECEIPT_TEXT_LIMITS.evidence).map((a) => ({ id: a?.id || null, kind: a?.kind || null, name: a?.name || null, mimeType: a?.mimeType || null, previewUrl: a?.previewUrl || null, downloadUrl: a?.downloadUrl || null })) : [] } : undefined,
    } : {}),
    reason: toolResult.reason ? compactText(toolResult.reason, 500) : null,
    filePath: toolResult.filePath || null,
    ...(toolResult.execution?.kind === 'remote' && toolResult.tool === 'files_write' && typeof toolResult.created === 'boolean'
      ? { created: toolResult.created } : {}),
    path: toolResult.path || undefined,
    dirPath: toolResult.dirPath || undefined,
    pattern: toolResult.pattern || undefined,
    contentHash: toolResult.contentHash || undefined,
    resultFingerprint: toolResult.resultFingerprint || undefined,
    exists: typeof toolResult.exists === 'boolean' ? toolResult.exists : undefined,
    type: toolResult.type || undefined,
    size: Number.isFinite(Number(toolResult.size)) ? Number(toolResult.size) : undefined,
    modifiedAt: toolResult.modifiedAt || undefined,
    workspaceRoot: toolResult.workspaceRoot || undefined,
    cwd: toolResult.cwd || undefined,
    target: toolResult.target?.root ? { kind: toolResult.target.kind || null, root: toolResult.target.root } : undefined,
    execution: toolResult.execution && typeof toolResult.execution === 'object' ? {
      kind: toolResult.execution.kind === 'remote' ? 'remote' : 'local',
      providerId: toolResult.execution.kind === 'remote' ? compactText(typeof toolResult.execution.providerId === 'string' ? toolResult.execution.providerId : '', 120) || null : undefined,
      targetId: toolResult.execution.kind === 'remote' ? compactText(typeof toolResult.execution.targetId === 'string' ? toolResult.execution.targetId : '', MAX_REMOTE_TARGET_ID) || null : undefined,
      executionTargetId: typeof toolResult.execution.executionTargetId === 'string' ? compactText(toolResult.execution.executionTargetId, 240) : undefined,
      workspaceRoot: typeof toolResult.execution.workspaceRoot === 'string' ? compactText(toolResult.execution.workspaceRoot, 2_000) : undefined,
      parentRunId: compactText(typeof toolResult.execution.parentRunId === 'string' ? toolResult.execution.parentRunId : '', 240) || null,
      toolCallId: compactText(typeof toolResult.execution.toolCallId === 'string' ? toolResult.execution.toolCallId : '', 240) || null,
      operationId: compactText(typeof toolResult.execution.operationId === 'string' ? toolResult.execution.operationId : '', 240) || null,
    } : undefined,
    touchedFiles: compactList(toolResult.touchedFiles),
    changedFiles: compactList(toolResult.changedFiles),
    offsetBytes: Number.isFinite(Number(toolResult.offsetBytes)) ? Number(toolResult.offsetBytes) : undefined,
    nextOffsetBytes: Number.isFinite(Number(toolResult.nextOffsetBytes)) ? Number(toolResult.nextOffsetBytes) : undefined,
    returnedBytes: Number.isFinite(Number(toolResult.returnedBytes)) ? Number(toolResult.returnedBytes) : undefined,
    bytes: Number.isFinite(Number(toolResult.bytes)) ? Number(toolResult.bytes) : undefined,
    exitCode: Number.isSafeInteger(toolResult.exitCode) ? toolResult.exitCode : undefined,
    error: toolResult.error ? compactText(toolResult.tool === 'agent_send_message' ? sanitizeProviderMessage(toolResult.error) || '' : toolResult.error, RECEIPT_TEXT_LIMITS.error) : null,
    failureClass: toolResult.failureClass || null,
    profile: toolResult.profile || undefined,
    requestedProfile: toolResult.requestedProfile || undefined,
    id: toolResult.id || undefined,
    childSessionId: toolResult.childSessionId || undefined,
    spawnRequestKey: toolResult.spawnRequestKey || undefined,
    reused: toolResult.reused === true || undefined,
    status: toolResult.status || undefined,
    ...(toolResult.launchStatus === 'unknown' && toolResult.spawned === null
      ? { spawned: null, launchStatus: 'unknown', launchWarning: toolResult.launchWarning }
      : { spawned: toolResult.spawned === true || undefined }),
    sideEffectsApplied: toolResult.launchStatus === 'unknown' ? null : toolResult.sideEffectsApplied === true || undefined,
    senderAgentId: toolResult.senderAgentId || undefined,
    recipientAgentId: toolResult.recipientAgentId || undefined,
    sourceSessionId: toolResult.sourceSessionId || undefined,
    targetSessionId: toolResult.targetSessionId || undefined,
    sourceEntryId: toolResult.sourceEntryId || undefined,
    recipientEntryId: toolResult.recipientEntryId || undefined,
    deliveredAt: toolResult.deliveredAt || undefined,
    messageMode: toolResult.messageMode || undefined,
    reply: toolResult.reply && typeof toolResult.reply === 'object'
      ? {
          ok: toolResult.reply.ok ?? null,
          decision: toolResult.reply.decision || null,
          ...projectModelRecoveryMetadata(toolResult.reply),
          ...(typeof toolResult.reply.retryable === 'boolean' ? { retryable: toolResult.reply.retryable } : {}),
          runId: toolResult.reply.runId || null,
          entryId: toolResult.reply.entryId || null,
          recipientReplyEntryId: toolResult.reply.recipientReplyEntryId || null,
          content: toolResult.reply.content ? compactText(toolResult.reply.content, RECEIPT_TEXT_LIMITS.content) : null,
          error: toolResult.reply.error ? compactText(sanitizeProviderMessage(toolResult.reply.error) || '', RECEIPT_TEXT_LIMITS.error) : null,
        }
      : undefined,
    blockers: compactList(toolResult.blockers),
    warnings: compactList(toolResult.warnings),
    // Bounded excerpts are evidence, not ownership of a raw tool result. Full
    // output remains with the producing tool's artifact/result file.
    content: typeof toolResult.content === 'string' ? compactText(toolResult.content, RECEIPT_TEXT_LIMITS.content) : undefined,
    query: typeof toolResult.query === 'string' ? compactText(toolResult.query, 1_000) : undefined,
    project: typeof toolResult.project === 'string' ? compactText(toolResult.project, 500)
      : toolResult.project && typeof toolResult.project === 'object'
        ? { id: toolResult.project.id || null, name: compactText(toolResult.project.name, 500), updatedAt: toolResult.project.updatedAt || null } : undefined,
    projects: Array.isArray(toolResult.projects) ? toolResult.projects.slice(0, RECEIPT_TEXT_LIMITS.list).map(project => ({ id: project.id, name: compactText(project.name, 500), updatedAt: project.updatedAt || null })) : undefined,
    requestedProject: typeof toolResult.requestedProject === 'string' ? compactText(toolResult.requestedProject, 500) : undefined,
    entersPrompt: toolResult.entersPrompt === false ? false : undefined,
    resultCount: Number.isSafeInteger(toolResult.resultCount) ? toolResult.resultCount : undefined,
    provider: toolResult.tool === 'mcp_capabilities' && typeof toolResult.provider?.name === 'string'
      ? compactText(toolResult.provider.name, 120)
      : typeof toolResult.provider === 'string' ? compactText(toolResult.provider, 120) : undefined,
    connectionId: toolResult.tool === 'mcp_call' ? undefined : (typeof toolResult.connectionId === 'string' ? compactText(toolResult.connectionId, 120) : undefined),
    mcpToolName: typeof toolResult.mcpToolName === 'string' ? compactText(toolResult.mcpToolName, 240) : undefined,
    modToolName: toolResult.tool === 'mod_agent_tool' && typeof toolResult.modToolName === 'string' ? compactText(toolResult.modToolName, 240) : undefined,
    nextCursor: typeof toolResult.nextCursor === 'string' ? toolResult.nextCursor : undefined,
    totalCount: Number.isSafeInteger(toolResult.totalCount) ? toolResult.totalCount : undefined,
    providers: Array.isArray(toolResult.providers)
      ? toolResult.providers.slice(0, RECEIPT_TEXT_LIMITS.list).map((provider) => ({ id: provider?.id || null, name: typeof provider?.name === 'string' ? compactText(provider.name, 120) : null, transport: provider?.transport || null, catalogToolCount: Number(provider?.catalogToolCount) || 0, grantedToolCount: Number(provider?.grantedToolCount) || 0, available: provider?.available === true }))
      : undefined,
    mcpCapabilities: Array.isArray(toolResult.tools ?? toolResult.mcpCapabilities)
      ? (toolResult.tools ?? toolResult.mcpCapabilities).slice(0, 20).map((tool) => ({ name: typeof tool?.name === 'string' ? compactText(tool.name, 240) : null, description: typeof tool?.description === 'string' ? compactText(tool.description, 2_000) : null, inputSchema: tool?.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} }, granted: tool?.granted === true }))
      : undefined,
    // Skill discovery must preserve the bounded capability cards that informed
    // the agent. Full loaded instructions remain native-result-only.
    skillId: toolResult.tool === 'load_skill' && typeof toolResult.skillId === 'string' ? compactText(toolResult.skillId, 160) : undefined,
    skills: compactSkillCards(toolResult.skills),
    skill: toolResult.skill ? compactSkillCard(toolResult.skill) : undefined,
    entries: Array.isArray(toolResult.entries) ? toolResult.entries.slice(0, RECEIPT_TEXT_LIMITS.list).map((item) => ({ path: item?.path || null, type: item?.type || null })) : undefined,
    paths: compactList(toolResult.paths),
    matches: Array.isArray(toolResult.matches) ? toolResult.matches.slice(0, RECEIPT_TEXT_LIMITS.list).map((item) => compactSearchMatch(item)) : undefined,
    results: Array.isArray(toolResult.results)
      ? toolResult.results.slice(0, RECEIPT_TEXT_LIMITS.evidence).map((item) => ({
        kind: item?.kind || null,
        id: item?.id || null,
        project: item?.project || null,
        title: typeof item?.title === 'string' ? compactText(item.title, 500) : null,
        content: typeof item?.content === 'string' ? compactText(item.content, RECEIPT_TEXT_LIMITS.preview) : null,
        summary: typeof item?.summary === 'string' ? compactText(item.summary, RECEIPT_TEXT_LIMITS.preview) : undefined,
        sourceRef: item?.sourceRef || null,
        sourceRefs: compactList(item?.sourceRefs),
        recentRefs: compactList(item?.recentRefs),
        firstSeen: item?.firstSeen || undefined,
        lastSeen: item?.lastSeen || undefined,
        recurrence: Number.isFinite(Number(item?.recurrence)) ? Number(item.recurrence) : undefined,
        evidence: typeof item?.evidence === 'string' ? compactText(item.evidence, 120) : undefined,
        score: Number.isFinite(Number(item?.score)) ? Number(item.score) : null,
      }))
      : undefined,
    tasks: Array.isArray(toolResult.tasks)
      ? toolResult.tasks.slice(0, RECEIPT_TEXT_LIMITS.evidence).map((task) => ({
        id: task?.id || null, projectId: task?.projectId || null,
        title: typeof task?.title === 'string' ? compactText(task.title, 500) : null,
        description: typeof task?.description === 'string' ? compactText(task.description, RECEIPT_TEXT_LIMITS.preview) : null,
        status: task?.status || null, priority: task?.priority || null,
        prerequisiteTaskId: task?.prerequisiteTaskId ?? null, assignedAgentId: task?.assignedAgentId || null, updatedAt: task?.updatedAt || null,
      }))
      : undefined,
    task: toolResult.task && typeof toolResult.task === 'object'
      ? { id: toolResult.task.id || null, projectId: toolResult.task.projectId || null, title: typeof toolResult.task.title === 'string' ? compactText(toolResult.task.title, 500) : null, status: toolResult.task.status || null, priority: toolResult.task.priority || null, prerequisiteTaskId: toolResult.task.prerequisiteTaskId ?? null, assignedAgentId: toolResult.task.assignedAgentId || null, updatedAt: toolResult.task.updatedAt || null }
      : undefined,
    ...(toolResult.tool === 'shell_exec' && toolResult.outputReceipt ? { outputReceipt: toolResult.outputReceipt } : {}),
    stdout: typeof toolResult.stdout === 'string' ? compactText(toolResult.stdout, RECEIPT_TEXT_LIMITS.stdout) : undefined,
    artifactOutputComplete: typeof toolResult.artifactOutputComplete === 'boolean' ? toolResult.artifactOutputComplete : undefined,
    stdoutArtifactBytes: Number.isFinite(toolResult.stdoutArtifactBytes) ? toolResult.stdoutArtifactBytes : undefined,
    stderrArtifactBytes: Number.isFinite(toolResult.stderrArtifactBytes) ? toolResult.stderrArtifactBytes : undefined,
    stdoutOriginalBytes: Number.isFinite(toolResult.stdoutOriginalBytes) ? toolResult.stdoutOriginalBytes : undefined,
    stderrOriginalBytes: Number.isFinite(toolResult.stderrOriginalBytes) ? toolResult.stderrOriginalBytes : undefined,
    stdoutCapturedBytes: Number.isFinite(toolResult.stdoutCapturedBytes) ? toolResult.stdoutCapturedBytes : undefined,
    stderrCapturedBytes: Number.isFinite(toolResult.stderrCapturedBytes) ? toolResult.stderrCapturedBytes : undefined,
    stdoutOriginalChars: Number.isFinite(Number(toolResult.stdoutOriginalChars)) ? Number(toolResult.stdoutOriginalChars) : undefined,
    stderr: typeof toolResult.stderr === 'string' ? compactText(toolResult.stderr, RECEIPT_TEXT_LIMITS.stderr) : undefined,
    summary: typeof toolResult.summary === 'string' ? compactText(toolResult.summary, RECEIPT_TEXT_LIMITS.summary) : undefined,
    preview: typeof toolResult.preview === 'string' ? compactText(toolResult.preview, RECEIPT_TEXT_LIMITS.preview) : undefined,
    profiles: Array.isArray(toolResult.profiles)
      ? toolResult.profiles.slice(0, RECEIPT_TEXT_LIMITS.list).map((profile) => ({ name: profile?.name || null, description: compactText(profile?.description, 500), mutates: profile?.mutates === true || undefined, capabilities: compactList(profile?.capabilities) }))
      : undefined,
    items: Array.isArray(toolResult.items)
      ? toolResult.items.slice(0, RECEIPT_TEXT_LIMITS.list).map((item) => ({ id: item?.id || null, status: item?.status || null, purpose: compactText(item?.purpose, 500) }))
      : undefined,
    gate: toolResult.gate && typeof toolResult.gate === 'object'
      ? { ok: toolResult.gate.ok ?? null, blockers: compactList(toolResult.gate.blockers), workerProfile: toolResult.gate.workerProfile || null, mergePolicy: toolResult.gate.mergePolicy || null }
      : undefined,
    truncated: toolResult.truncated === true || undefined,
    entryBudgetExhausted: toolResult.entryBudgetExhausted === true || undefined,
    depthTruncated: toolResult.depthTruncated === true || undefined,
    incomplete: toolResult.incomplete === true || undefined,
    stdoutTruncated: toolResult.stdoutTruncated === true || undefined,
    stderrTruncated: toolResult.stderrTruncated === true || undefined,
    verificationCheck: toolResult.verificationCheck === true || undefined,
    verificationExecution: toolResult.verificationExecution,
    evidenceTraceDir: toolResult.evidenceTraceDir,
    ...(toolResult.tool === 'spawn_subagent' ? minionOmissions(toolResult) : {}),
    omittedToolResults: toolResult.omittedToolResults,
    evidenceDelivery: Array.isArray(toolResult.evidence) ? evidenceDeliveryCounts(compactChildEvidence(toolResult), toolResult.evidenceDelivery?.originalCount ?? toolResult.evidence.length) : toolResult.evidenceDelivery,
    // Artifact paths are references to tool-owned raw output, not copies.
    artifacts: Array.isArray(toolResult.artifacts)
      ? toolResult.artifacts.slice(0, RECEIPT_TEXT_LIMITS.evidence).map((artifact) => ({ type: artifact?.type || null, path: typeof artifact?.path === 'string' ? compactText(artifact.path, RECEIPT_TEXT_LIMITS.command) : null }))
      : (toolResult.artifacts && typeof toolResult.artifacts === 'object'
        ? Object.fromEntries(Object.entries(toolResult.artifacts)
          .filter(([, value]) => typeof value === 'string')
          .slice(0, RECEIPT_TEXT_LIMITS.evidence))
        : undefined),
    record: compactToolRecord(toolResult.record),
    handoff: toolResult.handoff && typeof toolResult.handoff === 'object'
      ? {
        id: toolResult.handoff.id || null,
        agentId: toolResult.handoff.agentId || null,
        sessionId: toolResult.handoff.sessionId || null,
        runId: toolResult.handoff.runId || null,
        title: typeof toolResult.handoff.title === 'string' ? compactText(toolResult.handoff.title, 500) : null,
        sourceRefs: compactList(toolResult.handoff.sourceRefs),
        expiresAt: toolResult.handoff.expiresAt || null,
        // Explicit reads retain the store-bounded body; writes remain metadata-only.
        ...(toolResult.tool === 'session_read_handoff' && typeof toolResult.handoff.content === 'string' ? {
          content: toolResult.handoff.content,
          contentChars: toolResult.handoff.content.length,
          contentComplete: toolResult.handoff.contentComplete !== false,
          evidenceSummary: toolResult.handoff.evidenceSummary || null,
        } : {}),
      }
      : undefined,
    ...scheduledResultReceipt(toolResult),
    coverage: coverageFromToolResult(toolResult),
    delivery: deliveryFromToolResult(toolResult),
    // Child evidence is itself converted to receipts. Never retain an opaque
    // provider/child envelope or recursively copy its original evidence graph.
    evidence: Array.isArray(toolResult.evidence)
      ? compactChildEvidence(toolResult)
      : undefined,
  })).map((receipt, index) => {
    const source = toolResults[index];
    const omissions = {};
    for (const field of ['agents', 'tasks', 'matches', 'results', 'entries', 'paths', 'blockers', 'warnings', 'providers', 'skills', 'profiles', 'items', 'jobs', 'runs', 'models', 'artifacts', 'evidence']) {
      if (Number.isSafeInteger(source.collectionOmissions?.[field]) && source.collectionOmissions[field] > 0) omissions[field] = source.collectionOmissions[field];
      if (Array.isArray(source[field]) && Array.isArray(receipt[field]) && source[field].length > receipt[field].length) {
        omissions[field] = (omissions[field] || 0) + source[field].length - receipt[field].length;
      }
    }
    if (Object.keys(omissions).length) receipt.collectionOmissions = omissions;
    return receipt;
  });
}

export const compactToolReceipts = summarizeToolResults;

export function compactSkippedActions(skipped = []) {
  return (skipped || []).map((item) => ({
    index: item.index ?? null,
    tool: item.tool || item.name || null,
    status: item.status || 'not_executed',
  }));
}

export function skippedActionsFromChatToolLoop(chatToolLoop = null) {
  return compactSkippedActions((chatToolLoop?.iterations || []).flatMap((iteration) => iteration.proposalExecution?.skipped || []));
}

function compactMutationRepairHistory(history = []) {
  return (history || []).map((item) => ({
    attempt: item.attempt ?? null,
    status: item.status || null,
    tool: item.tool || null,
    failureClass: item.failureClass || null,
    error: item.error || null,
  }));
}

export function compactExecution(execution) {
  if (!execution) return { executed: 0, skipped: [], tools: [] };
  return {
    executed: execution.executed ?? 0,
    skipped: compactSkippedActions(execution.skipped ?? []),
    defaultInspection: Boolean(execution.defaultInspection),
    mutationRepair: execution.mutationRepair ? {
      attempts: compactMutationRepairHistory(execution.mutationRepairHistory || []),
      providerFailed: Boolean(execution.mutationRepairProviderFailed),
      finalFailureClass: (execution.mutationRepairHistory || []).at(-1)?.failureClass || null,
    } : undefined,
    tools: summarizeToolResults(execution.toolResults || []),
  };
}

export function displayPathForToolResult(filePath, toolResult = {}) {
  if (!filePath) return null;
  const workspaceRoot = toolResult.workspaceRoot;
  if (workspaceRoot && path.isAbsolute(filePath)) {
    const relative = path.relative(workspaceRoot, filePath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative;
  }
  return filePath;
}

export function changedPathsFromToolResults(toolResults = []) {
  const changed = [];
  for (const toolResult of toolResults || []) {
    if (toolResult?.tool === 'spawn_subagent') {
      for (const filePath of toolResult.changedFiles || []) if (!changed.includes(filePath)) changed.push(filePath);
      continue;
    }
    if (!toolResult || (!toolResult.ok && toolResult.sideEffectsApplied !== true) || !FILE_MUTATIONS.includes(toolResult.tool)) continue;
    const paths = toolResult.tool === 'files_patch'
      ? (toolResult.changedFiles || toolResult.touchedFiles || [])
      : [toolResult.filePath].filter(Boolean);
    for (const filePath of paths) {
      const displayPath = displayPathForToolResult(filePath, toolResult);
      if (displayPath && !changed.includes(displayPath)) changed.push(displayPath);
    }
  }
  return changed;
}

// All-run consequence indexes contain no prompt text or raw tool output. History
// remains bounded independently; unique consequences must not expire with it.
export function accumulateToolConsequences(aggregate, results = []) {
  aggregate ||= { executed: 0, successful: 0, failed: 0, changedFiles: [], artifacts: [], successfulTools: [] };
  for (const result of results) {
    aggregate.executed++;
    if (result?.ok === true) {
      aggregate.successful++;
      if (!aggregate.successfulTools.includes(result.tool)) aggregate.successfulTools.push(result.tool);
    }
    if (result?.ok === false) aggregate.failed++;
    for (const value of changedPathsFromToolResults([result])) if (!aggregate.changedFiles.includes(value)) aggregate.changedFiles.push(value);
    for (const value of [result?.attachmentId, result?.attachedArtifactId, ...(result?.job?.artifacts || []).map(item => item?.id)].filter(Boolean)) {
      if (!aggregate.artifacts.includes(value)) aggregate.artifacts.push(value);
    }
  }
  return aggregate;
}

function discoveryOnlyFromToolResults(toolResults = []) {
  const successful = (toolResults || []).filter((result) => result?.ok);
  if (!successful.some((result) => result.tool === 'shell_exec')) return false;
  return !successful.some((result) => ['files_read', 'spawn_subagent', ...FILE_MUTATIONS].includes(result.tool));
}

export function buildOutcome({ decision = null, sessionId = null, session = null, backgroundWork = null, workResult = null, proposal = null, memoryIntent = null, model = null, recentFiles = [], chatToolLoop = null } = {}) {
  const toolResults = workResult?.proposalExecution?.toolResults || chatToolLoop?.toolResults || [];
  const execution = workResult?.proposalExecution
    ? compactExecution(workResult.proposalExecution)
    : { executed: chatToolLoop?.consequences?.executed ?? chatToolLoop?.toolResults?.length ?? 0, skipped: skippedActionsFromChatToolLoop(chatToolLoop), tools: summarizeToolResults(chatToolLoop?.toolResults || []) };
  const changedFiles = [...recentFiles.map((file) => file.path), ...(workResult?.proposalExecution ? changedPathsFromToolResults(toolResults) : chatToolLoop?.consequences?.changedFiles || changedPathsFromToolResults(toolResults))];
  return {
    decision,
    sessionId: sessionId || null,
    sessionKind: session?.kind || null,
    workItemId: backgroundWork?.itemId || null,
    backgroundWork: backgroundWork ? {
      itemId: backgroundWork.itemId || null,
      status: backgroundWork.status || null,
      step: backgroundWork.step || null,
      blockers: backgroundWork.blockers || [],
      delegatedWork: backgroundWork.delegatedWork || null,
    } : null,
    execution: {
      proposedActions: workResult?.proposedActions?.length ?? proposal?.actions?.length ?? 0,
      executedActions: execution.executed || 0,
      skippedActions: execution.skipped || [],
      changedFiles: [...new Set(changedFiles.filter(Boolean))],
      discoveryOnly: chatToolLoop?.consequences && !workResult?.proposalExecution ? discoveryOnlyFromToolResults(chatToolLoop.consequences.successfulTools.map(tool => ({ tool, ok: true }))) : discoveryOnlyFromToolResults(toolResults),
      ...(chatToolLoop?.consequences && !workResult?.proposalExecution ? { failedActions: chatToolLoop.consequences.failed, artifacts: chatToolLoop.consequences.artifacts, omittedToolResults: chatToolLoop.omittedToolResults || 0 } : {}),
      mutationRepair: execution.mutationRepair,
    },
    verification: workResult?.verification || null,
    commit: workResult?.commit || null,
    memory: memoryIntent ? {
      recall: memoryIntent.recall,
      handoff: memoryIntent.handoff,
      writeback: memoryIntent.writeback,
    } : null,
    model: model ? { ok: model.ok ?? null, usage: model.usage || null, ...(model.providerPool ? { providerPool: model.providerPool } : {}) } : null,
  };
}
