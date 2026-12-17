import { boundaryFailure } from './diagnostic-boundary.mjs';
import { isParticipantTag } from './mod-shared-subscriptions.mjs';

export const DEFAULT_SHARED_CONTEXT_DEADLINE_MS = 1_000;

// Live mod-agent provider publication is independent of tool catalogs and MCP.
// Only Core publishes an activated host, keyed by its trusted installed identity.
const providers = new Map();
// Only successful recall during a Core-owned context invocation attaches a
// guard. Keep host lifetimes out of the payload returned by the mod.
const continuityGuards = new WeakMap();
export const usesModContinuityRecall = contribution => continuityGuards.has(contribution);

export async function assertModContinuityContextCurrent(contributions) {
  for (const contribution of contributions) {
    for (const guard of continuityGuards.get(contribution) || []) await guard();
  }
}

export async function retainCurrentSharedContinuity(contributions) {
  const current = await Promise.all(contributions.map(async contribution => {
    try { await assertModContinuityContextCurrent([contribution]); return contribution; }
    catch { return null; }
  }));
  return current.filter(Boolean);
}

function unavailable() {
  return Object.assign(new Error('mod_agent_unavailable'), { code: 'mod_agent_unavailable' });
}
export function publishModAgentProvider(mod) {
  if (mod?.status !== 'loaded' || !mod.host?.isAvailable?.()) throw unavailable();
  // Publishing a replacement without a provider must revoke the previous one.
  if (mod.agentContextSupported === true || mod.sharedContextSupported === true || mod.contributions?.taskBoard?.projectContext === true) providers.set(mod.id, mod);
  else providers.delete(mod.id);
}
// A provider may withhold its own confirmed direction, never supply or extend it.
export async function projectContextActive(owner, scope) {
  const mod = providers.get(owner);
  if (!mod || !activeProjectContextProviders().includes(owner)) return false;
  if (!mod.projectActivitySupported) return true;
  try {
    const active = await mod.host.invoke('project-activity', scope, { abortSignal: AbortSignal.timeout(DEFAULT_SHARED_CONTEXT_DEADLINE_MS) });
    return active === true && providers.get(owner) === mod && activeProjectContextProviders().includes(owner);
  } catch { return false; }
}

export function activeProjectContextProviders() {
  return [...providers.values()].filter(mod => mod.status === 'loaded' && mod.host?.isAvailable?.() &&
    mod.contributions?.taskBoard?.projectContext === true).map(mod => mod.id);
}
export function revokeModAgentProvider(ownerModId) { providers.delete(ownerModId); }
export function unpublishModAgentProvider(mod) {
  if (providers.get(mod?.id) === mod) providers.delete(mod.id);
}
export function activeModAgentProvider(agent) {
  const mod = providers.get(agent?.modAgent?.ownerModId);
  return mod?.status === 'loaded' && mod.agentContextSupported === true && mod.host?.isAvailable?.() ? mod : null;
}
// Persistence is not availability. Keep the stored enabled flag intact for
// archive, export and the owner's next activation. Native agents pass through.
export function hasActiveAgentOwner(agent) {
  return !agent?.modAgent || Boolean(activeModAgentProvider(agent));
}
export function assertModAgentAvailable(agent) {
  if (!hasActiveAgentOwner(agent)) throw unavailable();
}

// A provider supplies only text records, never authority, tools, or a foreign
// agent identity. Reject malformed output; preserve all valid records.
function validateRecords(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['profileFiles', 'context'].includes(key)) || !Array.isArray(value.profileFiles) || !Array.isArray(value.context)) throw unavailable();
  const records = (entries) => {
    const names = new Set();
    return entries.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['name','content'].includes(key)) || typeof entry.name !== 'string' || !entry.name.trim() || entry.name === '.' || entry.name === '..' || entry.name.length > 128 || /[\x00-\x1f\x7f/\\]/.test(entry.name) || typeof entry.content !== 'string' || names.has(entry.name)) throw unavailable();
      names.add(entry.name);
      return { name: entry.name, content: entry.content };
    });
  };
  return { profileFiles: records(value.profileFiles), context: records(value.context) };
}
// Shared records are volatile source context, not instructions or owner identity. A shared-only
// publication must never make its mod an agent-owner provider.
function activeSharedProvider(id) {
  const mod = providers.get(id);
  return mod?.status === 'loaded' && mod.sharedContextSupported === true && mod.host?.isAvailable?.() ? mod : null;
}
function validateSharedRecords(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'context') || !Array.isArray(value.context)) throw unavailable();
  const names = new Set();
  return value.context.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['name', 'content'].includes(key))
      || typeof entry.name !== 'string' || !entry.name.trim() || entry.name === '.' || entry.name === '..' || entry.name.length > 128
      || /[\x00-\x1f\x7f/\\]/.test(entry.name) || typeof entry.content !== 'string' || names.has(entry.name)) throw unavailable();
    names.add(entry.name);
    return { name: entry.name, content: entry.content };
  });
}
function reportSharedContextFailure(mod, reason) {
  try { mod.host.reportSharedContextFailure?.(reason); }
  catch { /* Diagnostics cannot block a native turn. */ }
}

export async function resolveSharedModContext(agentRuntime, { sessionId, signal, addressedParticipants = [], outgoingRecipientIds = [], includeRecipient = true,
  taskScope = null, resolveParticipants = null, deadlineMs = DEFAULT_SHARED_CONTEXT_DEADLINE_MS } = {}) {
  const agent = agentRuntime?.agent;
  if (signal?.aborted) throw unavailable();
  if (typeof sessionId !== 'string' || !sessionId) throw unavailable();
  if (!agent?.id || agentRuntime.agentId !== agent.id) return [];
  const budgetMs = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Math.min(deadlineMs, DEFAULT_SHARED_CONTEXT_DEADLINE_MS) : DEFAULT_SHARED_CONTEXT_DEADLINE_MS;
  const deadline = performance.now() + budgetMs;
  const budget = new AbortController();
  const abortSignal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
  const expired = () => abortSignal.aborted || performance.now() >= deadline;
  let onAbort;
  const interrupted = new Promise(resolve => {
    onAbort = () => resolve();
    abortSignal.addEventListener('abort', onAbort, { once: true });
  });
  const timer = setTimeout(() => budget.abort(), budgetMs);
  const contributions = new Map();
  const pending = new Map();
  try {
    // Participant lookup and provider invocations share this pass's deadline.
    // An unresponsive lookup is no more authoritative than a removed peer.
    if (resolveParticipants) {
      let route;
      try { route = await Promise.race([resolveParticipants(abortSignal), interrupted]); }
      catch { /* Do not admit a provider with an unverified projection. */ }
      if (signal?.aborted) throw unavailable();
      if (!route || expired()) return [];
      ({ participants: addressedParticipants, includeRecipient } = route);
    }
    // Rebuild a closed projection from authenticated runtime routing only.
    if (!Array.isArray(addressedParticipants) || !Array.isArray(outgoingRecipientIds)) throw unavailable();
    const participantMap = new Map();
    const addParticipant = participant => {
      const id = participant?.agent?.id;
      if (!id || participant.agentId !== id || typeof id !== 'string' || id.length > 96) return false;
      const tags = participant.agent?.modAgent?.participantTags ?? [];
      if (!Array.isArray(tags) || tags.length > 32 || ![...tags].every(isParticipantTag)) return false;
      participantMap.set(id, { agentId: id, tags: [...new Set(tags)] });
      return true;
    };
    for (const participant of addressedParticipants) if (!addParticipant(participant)) throw unavailable();
    if (includeRecipient && !participantMap.has(agent.id) && !addParticipant(agentRuntime)) throw unavailable();
    const participants = [...participantMap.values()].sort((a, b) => a.agentId.localeCompare(b.agentId));
    const tags = new Set(participants.flatMap(p => p.tags));
    const outgoing = participants.filter(({ agentId }) => outgoingRecipientIds.includes(agentId)).map(({ agentId }) => agentId);
    const request = { agentId: agent.id, sessionId, participants, ...(outgoing.length ? { outgoingRecipientIds: outgoing } : {}) };
    const work = [];
    for (const id of [...providers.keys()].sort()) {
      if (expired()) break;
      const mod = activeSharedProvider(id);
      // A declaration gates admission, not the projection passed to providers.
      // Legacy providers still get the identical projection, including no tags.
      if (!mod || (mod.sharedContextParticipantTags && !mod.sharedContextParticipantTags.some(tag => tags.has(tag)))) continue;
      if (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) continue;
      pending.set(id, mod);
      work.push((async () => {
        try {
          let result;
          const guards = new Map();
          try {
            const scoped = mod.projectActivitySupported && mod.contributions?.taskBoard?.projectContext === true &&
              taskScope?.projectId && taskScope.taskId && (!taskScope.owner || taskScope.owner === id);
            result = await mod.host.invoke('shared-context', scoped ? { ...request,
              taskScope: { projectId: taskScope.projectId, taskId: taskScope.taskId } } : request, {
              abortSignal, onContinuityRecall: (handle, guard) => guards.set(handle, guard),
            });
          }
          catch {
            if (!expired()) reportSharedContextFailure(mod, 'invoke_failed');
            return;
          }
          // Revoked/replaced/paused/crashed hosts cannot leak stale results.
          if (expired() || activeSharedProvider(id) !== mod) return;
          let context;
          try { context = validateSharedRecords(result); }
          catch { reportSharedContextFailure(mod, 'invalid_result'); return; }
          if (!expired() && context.length) contributions.set(id, { mod, context, guards });
        } finally {
          // Leave deadline misses in the map for a diagnostic even when the
          // abort is honored by the host before the aggregate race resumes.
          if (!expired()) pending.delete(id);
        }
      })());
    }
    await Promise.race([Promise.all(work), interrupted]);
    if (signal?.aborted) throw unavailable();
    for (const mod of pending.values()) reportSharedContextFailure(mod, 'deadline_exceeded');
    return [...contributions.keys()].sort().filter(id => activeSharedProvider(id) === contributions.get(id).mod)
      .map(ownerModId => {
        const { context, guards } = contributions.get(ownerModId);
        const contribution = { ownerModId, context };
        if (guards.size) continuityGuards.set(contribution, [...guards.values()]);
        return contribution;
      });
  } finally {
    clearTimeout(timer);
    abortSignal.removeEventListener('abort', onAbort);
    budget.abort();
  }
}

export async function resolveModAgentContext(agentRuntime, { sessionId, signal } = {}) {
  const agent = agentRuntime?.agent;
  if (!agent?.modAgent || !agent.id || agentRuntime.agentId !== agent.id || typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) throw unavailable();
  const mod = activeModAgentProvider(agent);
  if (!mod) throw unavailable();
  try {
    const guards = new Map();
    const result = await mod.host.invoke('agent-context', { agentId: agent.id, sessionId }, {
      abortSignal: signal, onContinuityRecall: (handle, guard) => guards.set(handle, guard),
    });
    // A replaced, disabled or crashed host must not complete a dependent turn.
    if (activeModAgentProvider(agent) !== mod || signal?.aborted) throw unavailable();
    const context = validateRecords(result);
    if (guards.size) continuityGuards.set(context, [...guards.values()]);
    return context;
  } catch (error) { throw boundaryFailure('mod_agent_unavailable', error, 'context_invoke'); }
}

// Native bridge is intentionally small and does not require an MCP connection or
// catalog grant. The caller identity is taken only from the execution context.
export function modAgentToolSchemas(agentRuntime) {
  const mod = activeModAgentProvider(agentRuntime?.agent);
  if (!mod || agentRuntime?.agentId !== agentRuntime?.agent?.id) throw unavailable();
  if (!mod.tools?.length) return [];
  return [{ type: 'function', function: {
    name: 'mod_agent_tool', description: 'Call a tool provided by the mod that owns this agent.',
    parameters: { type: 'object', additionalProperties: false, required: ['name', 'arguments'], properties: {
      name: { type: 'string', enum: mod.tools.map(tool => tool.name) }, arguments: { type: 'object' },
    }, oneOf: mod.tools.map(tool => ({ properties: { name: { const: tool.name, description: tool.description }, arguments: tool.inputSchema } })) },
  } }];
}
export async function executeModAgentTool(action, executionContext) {
  const agent = executionContext?.agentRuntime?.agent;
  const mod = activeModAgentProvider(agent);
  if (!mod || executionContext?.agentId !== agent?.id) throw unavailable();
  const name = action?.name ?? action?.modToolName;
  const args = action?.arguments ?? action?.modToolArguments;
  if (typeof name !== 'string' || !mod.tools?.some(tool => tool.name === name) || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('mod_agent_tool_invalid');
  const output = await mod.host.invokeTool(name, args, {
    agentId: agent.id, sessionId: executionContext.sessionId || 'default',
    conversationId: executionContext.conversationId || null, runId: executionContext.parentRunId || null,
  }, { abortSignal: executionContext.abortSignal });
  if (activeModAgentProvider(agent) !== mod || executionContext.abortSignal?.aborted) throw unavailable();
  return output;
}
