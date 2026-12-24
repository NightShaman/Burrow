import { readToolsProfile, toolsProfileWrites } from './agent-profile-tool.mjs';
import { importantNotesTool, canEditOwnImportantNotes, nativeImportantNotesEdit } from './important-notes-tool.mjs';
import { selectOperationExecutionContext } from './operation-execution-context.mjs';
import { isAbsoluteRemotePath, resolveRemotePath } from './remote-execution-path.mjs';
import path from 'node:path';
import { touchedFilesFromPatch, resolvePatchBaseRoot } from './harness/apply-patch.mjs';
import { grantedMcpTool } from './mcp-menu.mjs';
import { evaluateExecutionBoundaries } from './execution-boundaries.mjs';

// Closed mod-agent tool contract. Explicit names are shared by advertised
// schemas and the executor's independent, mandatory safety recheck. Unknown or
// future tools are denied until a capability group deliberately adds them.
const MOD_TOOL_CAPABILITIES = new Map([
  ['mod_agent_tool', null],
  ...['agents_list', 'agent_send_message', 'group_chats_list', 'group_chats_create', 'group_chats_add_participants', 'group_chats_read', 'group_chats_send', 'group_chats_ack'].map(name => [name, 'a2a']),
  ...['forge_catalog', 'forge_create_job', 'forge_list_jobs', 'forge_inspect_job', 'forge_attach_artifact', 'forge_list_gallery_folders', 'forge_list_gallery_images', 'forge_move_gallery_image', 'attachment_view'].map(name => [name, 'forge']),
  ...['brain_search', 'brain_read', 'brain_save', 'brain_update', 'brain_remove'].map(name => [name, 'brains']),
  ...['list_skills', 'load_skill'].map(name => [name, 'skills']),
  ...['mcp_providers', 'mcp_capabilities', 'mcp_call'].map(name => [name, 'mcp']),
]);

export function modAgentToolAllowed(modAgent, tool) {
  if (!modAgent || !MOD_TOOL_CAPABILITIES.has(tool)) return false;
  const capability = MOD_TOOL_CAPABILITIES.get(tool);
  return capability === null || modAgent.capabilities?.[capability] === true;
}

function validationReview({ action = 'plan', tool = null, targets = [], workspaceRoot = null, errors = [] } = {}) {
  const blockers = [...new Set((errors || []).filter(Boolean))];
  return {
    ok: blockers.length === 0,
    state: blockers.length ? 'invalid' : 'allowed',
    action: String(action || tool || 'plan').toLowerCase(),
    tool,
    targets: Array.isArray(targets) ? targets.filter(Boolean) : [],
    workspaceRoot: workspaceRoot || null,
    blockers,
    warnings: [],
    message: blockers.length ? 'invalid input' : 'allowed',
  };
}

async function addBoundaryBlockers({ blockers, review, boundaries, operation, command = '', paths = [], readScope = 'direct', remote = false, workspaceRoot = null, signal = null, deadline = null, timeoutMs = undefined } = {}) {
  const boundary = await evaluateExecutionBoundaries({ boundaries, operation, command, paths, readScope, baseRoot: workspaceRoot, remote, signal, deadline, timeoutMs });
  if (!boundary.ok) blockers.push(...boundary.blockers);
  if (review && typeof review === 'object') {
    review.boundary = boundary.matches.length || !boundary.ok ? boundary : null;
    review.blockers = [...new Set([...(review.blockers || []), ...boundary.blockers])];
    review.ok = review.blockers.length === 0;
    review.state = review.ok ? review.state : 'hard_policy_block';
    review.message = review.ok ? review.message : 'hard policy boundary';
  }
  return boundary;
}

// Review and execution must interpret exactly the same patch dialects/paths.
const patchPaths = touchedFilesFromPatch;

async function reviewAction(action = {}, { workspaceRoot = null, executionContext = null, signal = executionContext?.abortSignal, deadline = executionContext?.deadline, timeoutMs = executionContext?.boundaryEvaluationTimeoutMs, mcpSurface = 'model' } = {}) {
  try {
    executionContext = selectOperationExecutionContext(executionContext, action.executionTarget);
    if (action.executionTarget !== undefined) workspaceRoot = executionContext?.target?.root || executionContext?.workspaceRoot;
  } catch (error) {
    return { index: action.index, tool: action.tool, status: 'blocked', blockers: [String(error.message).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300)], executionTarget: action.executionTarget, warnings: [], risk: [] };
  }
  const blockers = [];
  const warnings = [];
  const risk = [];
  const boundaries = executionContext?.executionBoundaries || null;

  if (action.tool === importantNotesTool && (!canEditOwnImportantNotes(executionContext) || !action[nativeImportantNotesEdit])) blockers.push('important_notes_edit_not_allowed');
  if (action.errors?.length) blockers.push(...action.errors);
  const remote = (executionContext?.processExecutionTarget || executionContext?.executionEnvironment)?.kind === 'remote';
  const executionRoot = workspaceRoot || (executionContext?.target?.kind === 'filesystem' ? executionContext.target.root : executionContext?.workspaceRoot || (executionContext?.processExecutionTarget || executionContext?.executionEnvironment)?.workspaceRoot);
  if (remote) {
    workspaceRoot = executionRoot;
    if (action.cwd && !isAbsoluteRemotePath(action.cwd, executionRoot)) blockers.push('cwd_must_be_absolute');
    if (action.dirPath && !isAbsoluteRemotePath(action.dirPath, executionRoot)) blockers.push('dirPath_must_be_absolute');
    const file = action.filePath || (action.tool === 'files_inspect' ? action.path : null);
    if (file) {
      try { resolveRemotePath(file, executionRoot); }
      catch { blockers.push('remote_path_invalid'); }
    }
  }

  const runtime = executionContext?.agentRuntime;
  const agent = runtime?.agent;
  if (agent?.modAgent) {
    // Never trust an advertised schema or a supplied 'allowed' review as
    // authority. No engineering, process, task, scheduler, history, continuity,
    // or minion tool is part of this contract, even if a model hallucinates it.
    if (!agent.id || runtime.agentId !== agent.id || executionContext?.agentId !== agent.id) blockers.push('mod_agent_identity_mismatch');
    if (!modAgentToolAllowed(agent.modAgent, action.tool)) blockers.push('mod_agent_tool_not_allowed');
    if (blockers.length) return { index: action.index, tool: action.tool, status: 'blocked', risk: ['mod-agent-policy'], blockers: [...new Set(blockers)], warnings };
  } else if (action.tool === 'mod_agent_tool') {
    return { index: action.index, tool: action.tool, status: 'blocked', risk: ['mod-agent-policy'], blockers: [...new Set([...blockers, 'mod_agent_required'])], warnings };
  }

  if (action.tool === 'mod_agent_tool') {
    // A mod owns the operation: it is not a filesystem mutation and must not
    // trigger workspace-verification/approval machinery.
    risk.push('mutation', 'mod-tool');
    return { index: action.index, tool: action.tool, status: 'allowed', risk, blockers, warnings };
  }

  if (['files_read', 'files_list', 'files_find', 'files_inspect', 'files_search', 'git_status', 'git_diff'].includes(action.tool)) {
    risk.push('read-only');
    const target = action.filePath || action.path || action.dirPath || executionRoot || process.cwd();
    const review = validationReview({
      message: action.intent || '',
      action: 'inspect',
      tool: action.tool,
      targets: target ? [target] : [],
      workspaceRoot,
      errors: action.errors
    });
    blockers.push(...review.blockers);
    const readScope = ['git_status', 'git_diff'].includes(action.tool) ? 'repository'
      : ['files_list', 'files_find', 'files_search'].includes(action.tool) ? 'recursive' : 'direct';
    await addBoundaryBlockers({ blockers, review, boundaries, remote, operation: 'read', paths: [target], readScope, workspaceRoot: executionRoot, signal, deadline, timeoutMs });
    return {
      index: action.index,
      tool: action.tool,
      status: blockers.length ? 'blocked' : 'allowed',
      risk,
      blockers: [...new Set(blockers)],
      warnings,
      review,
    };
  }

  if (['brain_search','brain_read','brain_save','brain_update','brain_remove'].includes(action.tool)) {
    risk.push(['brain_search','brain_read'].includes(action.tool) ? 'read-only' : 'deliberate-memory-write');
    return { index:action.index, tool:action.tool, status:blockers.length?'blocked':'allowed', risk, blockers, warnings };
  }

  if (action.tool === 'mcp_providers' || action.tool === 'mcp_capabilities' || action.tool === 'list_skills' || action.tool === 'load_skill') {
    risk.push('read-only');
    return { index: action.index, tool: action.tool, status: blockers.length ? 'blocked' : 'allowed', risk, blockers: [...new Set(blockers)], warnings };
  }

  if (['forge_catalog', 'forge_list_jobs', 'forge_inspect_job', 'forge_create_job', 'forge_attach_artifact', 'forge_list_gallery_folders', 'forge_list_gallery_images', 'forge_move_gallery_image'].includes(action.tool)) {
    risk.push(action.tool === 'forge_create_job' ? 'paid-generation' : action.tool === 'forge_attach_artifact' ? 'conversation-attachment' : action.tool === 'forge_move_gallery_image' ? 'gallery-placement' : 'read-only');
    return { index: action.index, tool: action.tool, status: blockers.length ? 'blocked' : 'allowed', risk, blockers: [...new Set(blockers)], warnings };
  }

  if (action.tool === 'mcp_call') {
    const grant = grantedMcpTool({ connections: executionContext?.mcpConnections, grants: executionContext?.mcpTools, provider: action.mcpProvider, toolName: action.mcpToolName, surface: mcpSurface });
    risk.push('external-mcp');
    if (grant.error) blockers.push(grant.error);
    return { index: action.index, tool: action.tool, status: blockers.length ? 'blocked' : 'allowed', risk, blockers: [...new Set(blockers)], warnings };
  }

  if (['operator_decision_read','operator_decisions_list'].includes(action.tool) || action.tool === readToolsProfile || action.tool === 'verify_outcome' || action.tool === 'runtime_context_inspect' || action.tool === 'reference_read' || action.tool === 'run_evidence_search' || action.tool === 'run_evidence_read' || action.tool === 'session_search' || action.tool === 'session_read_handoff' || action.tool === 'attachment_view' || action.tool === 'memory_working_search' || action.tool === 'memory_rolling_search' || ['projects_list', 'projects_read'].includes(action.tool) || action.tool === 'tasks_list' || action.tool === 'tasks_list_workflow_waits' || action.tool === 'workflow_wait_status' || ['agents_list', 'group_chats_list', 'group_chats_read'].includes(action.tool) || ['scheduled_jobs_list', 'scheduled_jobs_read', 'scheduled_job_runs'].includes(action.tool)) {
    risk.push('read-only');
    return {
      index: action.index,
      tool: action.tool,
      status: blockers.length ? 'blocked' : 'allowed',
      risk,
      blockers: [...new Set(blockers)],
      warnings,
    };
  }

  if (['operator_decision_request','operator_decision_register','operator_decision_wait'].includes(action.tool) || action.tool === 'memory_working_write' || action.tool === 'session_write_handoff' || action.tool === 'tasks_wait_for_workflow' || action.tool === 'workflow_wait' || action.tool === 'mod_wait' || action.tool === 'workflow_wait_cancel' || ['projects_create', 'projects_update', 'projects_delete'].includes(action.tool) || action.tool === 'tasks_create' || action.tool === 'tasks_update' || action.tool === 'tasks_assign' || action.tool === 'tasks_delete' || [...toolsProfileWrites, importantNotesTool].includes(action.tool) || ['scheduled_jobs_create', 'scheduled_jobs_update', 'scheduled_jobs_delete', 'scheduled_jobs_run_now'].includes(action.tool)) {
    risk.push(action.tool.startsWith('operator_decision_') ? 'operator-decision' : [...toolsProfileWrites, importantNotesTool].includes(action.tool) ? 'agent-profile-write' : ['projects_create', 'projects_update', 'projects_delete'].includes(action.tool) ? 'task-board-write' : 'working-memory-write');
    return {
      index: action.index,
      tool: action.tool,
      status: blockers.length ? 'blocked' : 'allowed',
      verificationRequired: true,
      risk,
      blockers: [...new Set(blockers)],
      warnings,
    };
  }

  if (action.tool === 'files_edit') {
    risk.push('mutation');
    const review = validationReview({ message: action.intent || '', action: 'edit', tool: action.tool, targets: action.filePath ? [action.filePath] : [], workspaceRoot, errors: action.errors });
    blockers.push(...review.blockers);
    await addBoundaryBlockers({ blockers, review, boundaries, remote, operation: 'write', paths: action.filePath ? [action.filePath] : [], workspaceRoot, signal, deadline, timeoutMs });
    return { index: action.index, tool: action.tool, status: blockers.length ? 'blocked' : 'allowed', verificationRequired: true, risk, blockers: [...new Set(blockers)], warnings, review };
  }

  if (action.tool === 'files_write') {
    risk.push('mutation');
    const review = validationReview({
      message: action.intent || '',
      action: 'write',
      tool: action.tool,
      targets: action.filePath ? [action.filePath] : [],
      workspaceRoot,
      errors: action.errors
    });
    blockers.push(...review.blockers);
    await addBoundaryBlockers({ blockers, review, boundaries, remote, operation: 'write', paths: action.filePath ? [action.filePath] : [], workspaceRoot, signal, deadline, timeoutMs });
    warnings.push(...review.warnings);
    return {
      index: action.index,
      tool: action.tool,
      status: blockers.length ? 'blocked' : 'allowed',
      verificationRequired: true,
      risk,
      blockers: [...new Set(blockers)],
      warnings,
      review,
    };
  }

  if (action.tool === 'files_patch') {
    risk.push('mutation');
    const paths = patchPaths(action.patch, { remote });
    const fallbackRoot = executionContext?.target?.kind === 'filesystem'
      ? executionContext.target.root
      : executionContext?.workspaceRoot || workspaceRoot || process.cwd();
    const patchBaseRoot = remote ? fallbackRoot : await resolvePatchBaseRoot({ patch: action.patch, fallbackRoot: path.resolve(fallbackRoot) });
    if (remote) {
      for (const file of paths) {
        try { resolveRemotePath(file, patchBaseRoot); }
        catch { blockers.push('remote_path_invalid'); }
      }
    }
    const review = validationReview({
      message: action.intent || '',
      action: 'patch',
      tool: action.tool,
      targets: paths,
      workspaceRoot,
      errors: action.errors
    });
    blockers.push(...review.blockers);
    await addBoundaryBlockers({ blockers, review, boundaries, remote, operation: 'write', paths, workspaceRoot: patchBaseRoot, signal, deadline, timeoutMs });
    warnings.push(...review.warnings);
    return {
      index: action.index,
      tool: action.tool,
      status: blockers.length ? 'blocked' : 'allowed',
      verificationRequired: true,
      risk,
      blockers: [...new Set(blockers)],
      warnings,
      review,
    };
  }

  if (['agent_send_message', 'group_chats_create', 'group_chats_add_participants', 'group_chats_send', 'group_chats_ack'].includes(action.tool)) {
    risk.push('cross-agent-chat');
    return {
      index: action.index,
      tool: action.tool,
      status: blockers.length ? 'blocked' : 'allowed',
      risk,
      blockers: [...new Set(blockers)],
      warnings,
    };
  }

  if (action.tool === 'spawn_subagent') {
    risk.push('subagent');
    const targetRoot = action.target?.kind === 'filesystem' ? action.target.root : null;
    const review = validationReview({
      message: action.task || action.intent || '',
      action: 'spawn_subagent',
      tool: action.tool,
      targets: targetRoot ? [targetRoot] : [],
      workspaceRoot,
      errors: action.errors
    });
    blockers.push(...review.blockers);
    await addBoundaryBlockers({ blockers, review, boundaries, remote, operation: 'delegate', paths: targetRoot ? [targetRoot] : [], workspaceRoot, signal, deadline, timeoutMs });
    warnings.push(...review.warnings);
    return {
      index: action.index,
      tool: action.tool,
      status: blockers.length ? 'blocked' : 'allowed',
      risk,
      blockers: [...new Set(blockers)],
      warnings,
      review,
    };
  }

  if (action.tool === 'shell_exec') {
    const command = action.command || '';
    const review = validationReview({
      message: action.intent || '',
      action: 'shell_exec',
      tool: action.tool,
      command,
      targets: action.cwd ? [action.cwd] : [],
      workspaceRoot,
      errors: action.errors
    });
    blockers.push(...review.blockers);
    await addBoundaryBlockers({ blockers, review, boundaries, remote, operation: 'execute', command, paths: action.cwd ? [action.cwd] : [], workspaceRoot, signal, deadline, timeoutMs });
    warnings.push(...review.warnings);
    if (/^(npm\s+(run\s+)?(test|check|lint|build)|node\s+--test|node\s+--check|git\s+status\b|git\s+diff\b|grep\b|cat\b|ls\b|pwd\b|test\b)/i.test(command)) risk.push('safe-check');
    if (!risk.length) risk.push('unknown-shell_exec');

    const hardBlocked = blockers.length > 0;
    return {
      index: action.index,
      tool: action.tool,
      status: hardBlocked ? 'blocked' : 'allowed',
      risk: [...new Set(risk)],
      blockers: [...new Set(blockers)],
      warnings,
      review,
    };
  }

  return {
    index: action.index ?? null,
    tool: action.tool ?? null,
    status: blockers.length ? 'blocked' : 'blocked',
    risk: risk.length ? risk : ['unknown-tool'],
    blockers: blockers.length ? blockers : ['unsupported_tool'],
    warnings,
  };
}

export async function reviewProposalActions({ actions = [], workspaceRoot = null, executionContext = null, signal = executionContext?.abortSignal, deadline = executionContext?.deadline, timeoutMs = executionContext?.boundaryEvaluationTimeoutMs, mcpSurface = 'model' } = {}) {
  const reviews = [];
  // Sequential review avoids spawning one CPU worker per action in a large batch.
  for (const action of actions) reviews.push(await reviewAction(action, { workspaceRoot, executionContext, signal, deadline, timeoutMs, mcpSurface }));
  return {
    ok: reviews.every((review) => review.status === 'allowed'),
    reviews,
    counts: reviews.reduce((counts, review) => {
      counts[review.status] = (counts[review.status] || 0) + 1;
      return counts;
    }, {}),
  };
}

export const __test__ = { reviewAction, patchPaths };
