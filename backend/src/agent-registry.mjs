import { isAbsoluteRemotePath } from './remote-execution-path.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { normalizeAgentContextConfig } from './agent-context-config.mjs';

const ID = /^[a-zA-Z0-9._-]{1,96}$/;
const DEFAULT_CAPABILITIES = Object.freeze(['chat', 'files', 'skills']);

function text(value) { return String(value ?? '').trim(); }
function parseJson(value, fallback = []) { try { return JSON.parse(value); } catch { return fallback; } }
function executionEnvironment(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('agent_execution_environment_invalid');
  const kind = text(value.kind);
  const workspaceRoot = kind === 'local' ? text(value.workspaceRoot)
    : (typeof value.workspaceRoot === 'string' ? value.workspaceRoot : '');
  if (!(kind === 'local' ? path.isAbsolute(workspaceRoot) : isAbsoluteRemotePath(workspaceRoot))) throw new Error('agent_execution_environment_invalid');
  if (kind === 'local') return { kind, workspaceRoot: path.resolve(workspaceRoot) };
  // Preserve legacy provider-less assignments as unresolved data. Core cannot
  // truthfully decide which independently installed mod owns them.
  if (kind === 'gateway') {
    const targetId = text(value.hostId || value.targetId);
    if (!targetId) throw new Error('agent_execution_environment_target_required');
    return { kind: 'unresolved', legacyKind: 'gateway', targetId, workspaceRoot };
  }
  if (kind === 'unresolved') {
    const legacyKind = text(value.legacyKind);
    const targetId = text(value.targetId);
    if (!legacyKind || !targetId) throw new Error('agent_execution_environment_invalid');
    return { kind, legacyKind, targetId, workspaceRoot };
  }
  if (kind !== 'remote') throw new Error('agent_execution_environment_invalid');
  const providerId = text(value.providerId);
  const targetId = value.targetId;
  if (!providerId) throw new Error('agent_execution_environment_provider_required');
  if (typeof targetId !== 'string' || !targetId || targetId !== targetId.trim()) throw new Error('agent_execution_environment_target_required');
  return { kind, providerId, targetId, workspaceRoot };
}
// Version 1 lives atomically in the existing execution_environment_json column.
// An empty list represents the historical null assignment (local agent home).
export function normalizeAgentExecutionConfig(input = {}, current = null) {
  if (input.executionTargets !== undefined) {
    const targets = input.executionTargets;
    if (!Array.isArray(targets)) throw new Error('agent_execution_targets_invalid');
    const ids = new Set(), hosts = new Set();
    const executionTargets = targets.map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.id !== 'string' || !ID.test(value.id) || ['.', '..'].includes(value.id)) throw new Error('agent_execution_target_id_invalid');
      if (ids.has(value.id)) throw new Error('agent_execution_target_id_duplicate');
      ids.add(value.id);
      if (!['local', 'remote'].includes(value.kind)) throw new Error('agent_execution_targets_invalid');
      if (Object.keys(value).some(key => !['id', 'kind', 'providerId', 'targetId', 'workspaceRoot'].includes(key))) throw new Error('agent_execution_targets_invalid');
      if (value.kind === 'remote' && (typeof value.providerId !== 'string' || typeof value.targetId !== 'string')) throw new Error('agent_execution_targets_invalid');
      const target = executionEnvironment(value);
      if (target.kind === 'local' && (value.providerId !== undefined || value.targetId !== undefined)) throw new Error('agent_execution_targets_invalid');
      const host = target.kind === 'remote' ? JSON.stringify([target.providerId, target.targetId]) : 'local';
      if (hosts.has(host)) throw new Error('agent_execution_target_host_duplicate');
      hosts.add(host);
      return { id: value.id, ...target };
    });
    const defaultExecutionTargetId = input.defaultExecutionTargetId !== undefined ? input.defaultExecutionTargetId : (targets.length ? current?.defaultExecutionTargetId ?? (targets.length === 1 ? targets[0].id : 'default') : 'default');
    if (typeof defaultExecutionTargetId !== 'string' || (targets.length ? !ids.has(defaultExecutionTargetId) : defaultExecutionTargetId !== 'default')) throw new Error('agent_default_execution_target_invalid');
    const selected = executionTargets.find(target => target.id === defaultExecutionTargetId);
    const { id, ...environment } = selected || {};
    const legacy = input.executionEnvironment === undefined ? null : executionEnvironment(input.executionEnvironment);
    const derivedEnvironment = selected ? environment : (legacy?.kind === 'unresolved' ? legacy : null);
    if (input.executionEnvironment !== undefined && JSON.stringify(derivedEnvironment) !== JSON.stringify(legacy)) throw new Error('agent_execution_configuration_conflict');
    return { executionTargets, defaultExecutionTargetId, executionEnvironment: derivedEnvironment };
  }
  if (input.executionEnvironment !== undefined) {
    const environment = executionEnvironment(input.executionEnvironment);
    const targets = current?.executionTargets || [];
    if ((!environment || environment.kind === 'unresolved') && targets.length > 1) throw new Error('agent_execution_environment_multi_target_patch_requires_targets');
    const defaultId = current?.defaultExecutionTargetId || 'default';
    if (input.defaultExecutionTargetId !== undefined && input.defaultExecutionTargetId !== defaultId) throw new Error('agent_execution_configuration_conflict');
    const executionTargets = environment && environment.kind !== 'unresolved'
      ? (targets.length ? targets.map(target => target.id === defaultId ? { id: defaultId, ...environment } : target) : [{ id: defaultId, ...environment }])
      : [];
    // Revalidate legacy writes as well, so replacing the default cannot alias a host.
    if (executionTargets.length) return normalizeAgentExecutionConfig({ executionTargets, defaultExecutionTargetId: input.defaultExecutionTargetId !== undefined ? input.defaultExecutionTargetId : defaultId });
    if (input.defaultExecutionTargetId !== undefined && input.defaultExecutionTargetId !== 'default') throw new Error('agent_default_execution_target_invalid');
    return { executionTargets: [], defaultExecutionTargetId: 'default', executionEnvironment: environment };
  }
  if (input.defaultExecutionTargetId !== undefined) return normalizeAgentExecutionConfig({ executionTargets: current?.executionTargets || [], defaultExecutionTargetId: input.defaultExecutionTargetId });
  return current || { executionTargets: [], defaultExecutionTargetId: 'default', executionEnvironment: null };
}

export function readAgentExecutionConfig(value) {
  if (value?.version === 1) return normalizeAgentExecutionConfig(value);
  if (value?.version !== undefined) throw new Error('agent_execution_config_version_unsupported');
  return normalizeAgentExecutionConfig({ executionEnvironment: value ?? null });
}

export function serializeAgentExecutionConfig(input = {}, current = null) {
  const config = normalizeAgentExecutionConfig(input, current);
  // Unresolved historical assignments must survive backups without provider inference.
  if (config.executionEnvironment?.kind === 'unresolved') return config.executionEnvironment;
  return { version: 1, executionTargets: config.executionTargets, defaultExecutionTargetId: config.defaultExecutionTargetId };
}

function bootstrapSampleIdentitiesEnabled(value = process.env.BURROW_BOOTSTRAP_SAMPLE_IDENTITIES) { return ['1', 'true', 'yes', 'on'].includes(String(value ?? '0').trim().toLowerCase()); }

// Mod-owned identities are a separate, deliberately closed capability contract.
// Unknown groups (notably native engineering tools) must never be inferred.
const MOD_AGENT_CAPABILITIES = Object.freeze(['a2a', 'forge', 'brains', 'mcp', 'skills']);
const MOD_AGENT_VISIBILITY = Object.freeze(['agents', 'chat']);
function normalizeModAgent(value, { ownerModId = null, partial = false, current = null } = {}) {
  const invalid = () => { throw new Error('mod_agent_metadata_invalid'); };
  const object = input => input && typeof input === 'object' && !Array.isArray(input);
  if (!object(value) || Object.keys(value).some(key => !['ownerModId', 'capabilities', 'visibility', 'participantTags'].includes(key))) invalid();
  const owner = ownerModId ?? value.ownerModId;
  if (typeof owner !== 'string' || owner.length > 120 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(owner)) invalid();
  if (value.ownerModId !== undefined && value.ownerModId !== owner) invalid();
  if (current && current.ownerModId !== owner) invalid();
  const flags = (name, allowed) => {
    const input = value[name];
    if (input !== undefined && (!object(input) || Object.keys(input).some(key => !allowed.includes(key)) || Object.values(input).some(flag => typeof flag !== 'boolean'))) invalid();
    return Object.fromEntries(allowed.map(key => [key, input?.[key] ?? (partial ? current?.[name]?.[key] : false) ?? false]));
  };
  const tags = value.participantTags ?? (partial ? current?.participantTags : []) ?? [];
  if (!Array.isArray(tags) || tags.length > 32 || tags.some(tag => typeof tag !== 'string' || !/^[a-z0-9][a-z0-9._:-]{0,63}$/.test(tag)) || new Set(tags).size !== tags.length) invalid();
  return { ownerModId: owner, capabilities: flags('capabilities', MOD_AGENT_CAPABILITIES), visibility: flags('visibility', MOD_AGENT_VISIBILITY),
    ...((value.participantTags !== undefined || current?.participantTags !== undefined) ? { participantTags: [...tags] } : {}) };
}

function assertAgent(input = {}, { requireName = true, allowReserved = false } = {}) {
  const id = text(input.id);
  const name = input.name === undefined ? undefined : text(input.name);
  const enabled = input.enabled === undefined ? undefined : input.enabled === true;
  const availableCapabilities = input.availableCapabilities === undefined ? undefined : [...new Set((Array.isArray(input.availableCapabilities) ? input.availableCapabilities : []).map(text).filter(Boolean))];
  const contextConfig = input.contextConfig === undefined ? undefined : normalizeAgentContextConfig(input.contextConfig, { partial: true });
  const assignedExecutionEnvironment = input.executionEnvironment === undefined ? undefined : executionEnvironment(input.executionEnvironment);
  if (!id || id === '.' || id === '..' || !ID.test(id)) throw new Error('agent_id_invalid');
  // The shared skill catalog owns workspace/global; never create a new agent there.
  if (id === 'global' && !allowReserved) throw new Error('agent_id_reserved');
  if (requireName && (!name || name.length > 64)) throw new Error('agent_name_invalid');
  if (name !== undefined && name.length > 64) throw new Error('agent_name_invalid');
  if (availableCapabilities !== undefined && (!availableCapabilities.length || availableCapabilities.some((item) => item.length > 64))) throw new Error('agent_available_capabilities_invalid');
  if (input.executionTargets !== undefined || input.defaultExecutionTargetId !== undefined) {
    // Default-only PATCH needs the locked current list and is validated by the store.
    if (input.executionTargets !== undefined && requireName) normalizeAgentExecutionConfig(input);
    else if (input.defaultExecutionTargetId !== undefined && (typeof input.defaultExecutionTargetId !== 'string' || !ID.test(input.defaultExecutionTargetId))) throw new Error('agent_default_execution_target_invalid');
  }
  return { id, name, enabled, availableCapabilities, contextConfig, executionEnvironment: assignedExecutionEnvironment,
    ...(input.executionTargets !== undefined ? { executionTargets: input.executionTargets } : {}),
    ...(input.defaultExecutionTargetId !== undefined ? { defaultExecutionTargetId: input.defaultExecutionTargetId } : {}) };
}

function row(row) {
  return row && {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    availableCapabilities: parseJson(row.available_capabilities, DEFAULT_CAPABILITIES),
    contextConfig: normalizeAgentContextConfig(parseJson(row.context_config_json, {})),
    ...readAgentExecutionConfig(parseJson(row.execution_environment_json, null)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// A restored historical "global" agent shares its workspace directory with
// the global catalog, but must never claim the shared skills as agent-owned.
function agentSkillsRoot(workspaceRoot, agentId) {
  return path.join(workspaceRoot, agentId === 'global' ? 'agent-skills' : 'skills');
}

export async function ensureAgentRoots({ runtimeState, agent } = {}) {
  if (!runtimeState?.workspaceRoot || !agent?.id) throw new Error('agent_runtime_context_required');
  const workspaceRoot = path.resolve(runtimeState.workspaceRoot, agent.id);
  const globalRoot = path.resolve(runtimeState.workspaceRoot, 'global');
  await fs.mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  await fs.mkdir(globalRoot, { recursive: true, mode: 0o755 });
  await fs.mkdir(agentSkillsRoot(workspaceRoot, agent.id), { recursive: true, mode: 0o700 });
  for (const dir of ['sessions', 'artifacts', 'tools']) await fs.mkdir(path.join(workspaceRoot, dir), { recursive: true, mode: 0o700 });
  return agentRuntimeContext({ runtimeState, agent });
}

export function agentRuntimeContext({ runtimeState, agent, executionProviders = null } = {}) {
  if (!runtimeState?.workspaceRoot || !agent?.id) throw new Error('agent_runtime_context_required');
  const workspaceRoot = path.resolve(runtimeState.workspaceRoot, agent.id);
  const dataRoot = workspaceRoot;
  const config = normalizeAgentExecutionConfig(agent);
  const environment = config.executionEnvironment || { kind: 'local', workspaceRoot };
  return {
    agentId: agent.id,
    agent,
    contextConfig: normalizeAgentContextConfig(agent.contextConfig || {}),
    agentWorkspaceRoot: workspaceRoot,
    agentDataRoot: dataRoot,
    skillsRoot: agentSkillsRoot(workspaceRoot, agent.id),
    // Controller-owned persisted assignment. Null preserves local execution.
    ...config,
    executionTargets: config.executionTargets.length ? config.executionTargets : (environment.kind === 'local' ? [{ id: 'default', ...environment }] : []),
    executionEnvironment: environment,
    executionProviders,
    processExecutionController: environment.kind === 'remote' ? executionProviders?.get?.(environment.providerId) || null : null,
    // No agent-specific filesystem boundary. Workspaces are context, not cages.
    filesystemBoundaries: [],
  };
}

export { assertAgent, executionEnvironment, normalizeModAgent, MOD_AGENT_CAPABILITIES, MOD_AGENT_VISIBILITY };
export const __agentRegistry = Object.freeze({ DEFAULT_CAPABILITIES, assertAgent, bootstrapSampleIdentitiesEnabled });
