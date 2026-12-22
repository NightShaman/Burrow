import { isAbsoluteRemotePath } from './remote-execution-path.mjs';
import { canSpawnMinion, normalizeMinionDepth } from './minion-depth.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { nativeToolSchemas } from './action-proposal.mjs';
import { modAgentToolAllowed } from './action-safety.mjs';
import { modAgentToolSchemas } from './mod-agent-runtime.mjs';

const TARGET_KINDS = new Set(['filesystem', 'repository', 'repo', 'directory', 'dir']);

function freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

function absolute(value, field, remote = false) {
  if (value == null) return null;
  if (typeof value !== 'string' || !value.trim() || !(remote ? isAbsoluteRemotePath(value) : path.isAbsolute(value.trim()))) {
    throw new Error(`${field}_must_be_absolute`);
  }
  return remote ? value : path.resolve(value.trim());
}

function optionalAbsolute(value, field) {
  return value == null ? null : absolute(value, field);
}

/**
 * Validate a structurally supplied target. Prose is deliberately not accepted
 * here; callers must pass a target request from a transport/API boundary.
 */
export async function resolveExecutionTarget(targetRequest = null, { filesystemBoundaries = [] } = {}) {
  if (targetRequest == null) return null;
  if (!targetRequest || typeof targetRequest !== 'object') throw new Error('target_request_must_be_object');
  const requestedKind = String(targetRequest.kind || '').trim();
  if (!TARGET_KINDS.has(requestedKind)) throw new Error(`unsupported_target_kind:${requestedKind || 'missing'}`);
  const kind = ['repository', 'repo', 'directory', 'dir'].includes(requestedKind) ? 'filesystem' : requestedKind;
  const requestedRoot = absolute(targetRequest.root, 'target_root');
  if (!requestedRoot) throw new Error('target_root_required');
  const root = await fs.realpath(requestedRoot).catch(() => null);
  if (!root) throw new Error('target_root_not_found');
  const stat = await fs.stat(root).catch(() => null);
  if (!stat?.isDirectory()) throw new Error('target_root_not_found');
  return freeze({ kind, root, boundaries: [] });
}

/**
 * Immutable facts for one turn. This object contains no authority, routing,
 * workflow, or inferred-intent decisions.
 */
export function createExecutionContext({
  conversationStore = null,
  stores = null,
  sessionId,
  conversationId = null,
  continuityScope = null,
  agentId = null,
  includeBrainMemory = true,
  includeAgentChat = false,
  includeGroupSteering = false,
  includeTaskBoard = false,
  agentRuntime = null,
  resolveAgentRuntime = null,
  runAgentReply = null,
  workspaceRoot,
  target = null,
  dataRoot,
  cacheRoot,
  agentWorkspaceRoot = null,
  agentDataRoot = null,
  skillsRoot = null,
  filesystemBoundaries = [],
  executionBoundaries = null,
  toolSchemas = null,
  minionDepth = null,
  mcpTools = null,
  mcpConnections = null,
  protectedValues = null,
  executionEnvironment = null,
  executionTargets = null,
  defaultExecutionTargetId = 'default',
  processExecutionTarget = null,
  processExecutionController = null,
  executionProviders = null,
  processExecutionRouter = null,
  parentRunId = null,
  traceContext = null,
  telemetry = null,
  abortSignal = null,
} = {}) {
  const resolvedAgentWorkspaceRoot = optionalAbsolute(agentWorkspaceRoot, 'agent_workspace_root');
  const resolvedAgentDataRoot = optionalAbsolute(agentDataRoot, 'agent_data_root');
  const resolvedSkillsRoot = optionalAbsolute(skillsRoot, 'skills_root');
  const configuredTarget = processExecutionTarget || executionEnvironment;
  // Legacy callers may supply only the process target. Preserve its native
  // path semantics when promoting it to the default assignment.
  const assignedTargets = Array.isArray(executionTargets) && executionTargets.length ? executionTargets
    : configuredTarget?.kind === 'unresolved' ? []
      : [{ id: 'default', ...(configuredTarget || { kind: 'local' }), workspaceRoot: configuredTarget?.workspaceRoot || workspaceRoot }];
  const modAgent = agentRuntime?.agent?.modAgent;
  let selectedTools;
  if (modAgent) {
    if (!agentRuntime.agent.id || agentRuntime.agentId !== agentRuntime.agent.id || agentId !== agentRuntime.agent.id) throw new Error('mod_agent_identity_mismatch');
    // Do not inherit the ordinary engineering toolset, even when the caller
    // supplies it explicitly. The live owner supplies only its bridge schema.
    const optional = nativeToolSchemas({ includeSpawnSubagent: false, includeForge: true, includeBrainMemory: true, includeAgentChat: true, includeGroupSteering, includeMcpMenu: true });
    selectedTools = [...modAgentToolSchemas(agentRuntime), ...optional.filter(tool => modAgentToolAllowed(modAgent, tool.function?.name))];
  } else {
    selectedTools = (Array.isArray(toolSchemas) ? toolSchemas : nativeToolSchemas({ includeWorkingMemory: Boolean(agentId), includeBrainMemory: Boolean(includeBrainMemory), includeAgentProfile: Boolean(agentId), includeAgentChat: Boolean(includeAgentChat), includeGroupSteering, includeTaskBoard: Boolean(includeTaskBoard), includeMcpMenu: mcpConnections instanceof Map && mcpConnections.size > 0 })).filter(tool => canSpawnMinion(minionDepth) || tool.function?.name !== 'spawn_subagent');
  }
  // These are selected-context roots, not access-control boundaries. A
  // selected agent automatically loads only its configured profile and skills,
  // but ordinary filesystem inspection remains open to every agent.
  const context = {
    sessionId: sessionId == null ? null : String(sessionId),
    conversationId: conversationId == null ? null : String(conversationId),
    continuityScope: continuityScope == null ? null : String(continuityScope).trim() || null,
    agentId: agentId == null ? null : String(agentId),
    workspaceRoot: absolute(workspaceRoot, 'workspace_root', (processExecutionTarget || executionEnvironment)?.kind === 'remote'),
    target,
    dataRoot: absolute(dataRoot, 'data_root'),
    cacheRoot: absolute(cacheRoot, 'cache_root'),
    agentWorkspaceRoot: resolvedAgentWorkspaceRoot,
    agentDataRoot: resolvedAgentDataRoot,
    skillsRoot: resolvedSkillsRoot,
    scopeSource: resolvedAgentWorkspaceRoot ? 'agent-runtime' : 'legacy',
    // Trusted, non-serialized delivery context for explicit cross-agent chat.
    agentRuntime: agentRuntime || null,
    resolveAgentRuntime: typeof resolveAgentRuntime === 'function' ? resolveAgentRuntime : null,
    runAgentReply: typeof runAgentReply === 'function' ? runAgentReply : null,
    filesystemBoundaries: filesystemBoundaries.map((item) => absolute(item, 'filesystem_boundary')).filter(Boolean),
    executionBoundaries: executionBoundaries && typeof executionBoundaries === 'object' ? executionBoundaries : null,
    minionDepth: minionDepth ? normalizeMinionDepth(minionDepth) : null,
    toolSchemas: selectedTools,
    mcpTools: mcpTools instanceof Map ? mcpTools : new Map(),
    mcpConnections: mcpConnections instanceof Map ? mcpConnections : new Map(),
    protectedValues: protectedValues instanceof Map ? protectedValues : new Map(),
    executionTargets: assignedTargets.map(target => ({ ...target })),
    defaultExecutionTargetId,
    executionEnvironment: executionEnvironment && typeof executionEnvironment === 'object' ? { ...executionEnvironment } : null,
    processExecutionTarget: processExecutionTarget && typeof processExecutionTarget === 'object' ? { ...processExecutionTarget } : null,
    processExecutionController: processExecutionController && typeof processExecutionController.executeProcess === 'function' ? processExecutionController : null,
    processExecutionRouter: typeof processExecutionRouter === 'function' ? processExecutionRouter : null,
    parentRunId: parentRunId == null ? null : String(parentRunId),
    traceContext: traceContext && typeof traceContext === 'object' ? { ...traceContext } : null,
  };
  Object.defineProperties(context, { executionProviders: { value: executionProviders, enumerable: false }, conversationStore: { value: conversationStore, enumerable: false }, stores: { value: stores, enumerable: false }, telemetry: { value: telemetry, enumerable: false }, abortSignal: { value: abortSignal, enumerable: false } });
  return freeze(context);
}

export const __executionContext__ = Object.freeze({ TARGET_KINDS });
