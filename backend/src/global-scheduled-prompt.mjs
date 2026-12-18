import { hasActiveAgentOwner } from './mod-agent-runtime.mjs';
import { classifyRuntimeOutcome } from './runtime-outcome.mjs';

export function globalSummary(agents) {
  const counts = { targeted: agents.length, completed: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const { status } of agents) if (Object.hasOwn(counts, status)) counts[status]++;
  return { ...counts, agents };
}

// Snapshot membership once per occurrence, not at schedule creation. A saved ID
// must never fall back to an agent with a matching display name.
export async function runGlobalPrompt({ job, run, signal, registry, store, resolveAgentRuntime, createRunId, send }) {
  const eligible = new Set((await registry.list({ includeDisabled: false }))
    .filter(agent => agent.enabled && hasActiveAgentOwner(agent)).map(agent => agent.id));
  const ids = job.targetMode === 'all' ? [...eligible] : job.targetAgentIds;
  const agents = ids.map(agentId => ({ agentId, status: 'running', runId: null, answerText: null, error: null }));
  await store.beginGlobalRun(run.id, globalSummary(agents));
  async function execute(entry) {
    const { agentId } = entry;
    const skipped = { status: 'skipped', error: 'agent_unavailable' };
    if (!eligible.has(agentId)) return skipped;
    signal.throwIfAborted();
    let runtime;
    try { runtime = await resolveAgentRuntime(agentId); }
    catch (error) {
      signal.throwIfAborted();
      // An agent can disappear between the membership snapshot and dispatch.
      if (['agent_disabled', 'agent_not_found', 'mod_agent_unavailable'].includes(error?.code ?? error?.message)) return skipped;
      throw error;
    }
    if (runtime.agentId !== agentId || !runtime.agent?.enabled || !hasActiveAgentOwner(runtime.agent)) return skipped;
    signal.throwIfAborted();
    entry.runId = createRunId({ sessionId: job.sessionId, prefix: 'scheduled' });
    const result = await send(runtime, entry.runId);
    if (result.runId && result.runId !== entry.runId) throw new Error('scheduled_job_chat_run_mismatch');
    const outcome = classifyRuntimeOutcome(result, { cancelled: signal.aborted });
    return { status: outcome.status, answerText: String(result.answerText || '') || null,
      error: outcome.ok ? null : String(result.error || result.blockedReason || result.decision || outcome.status) };
  }
  // Save completed children independently. Wait for every sibling even if one
  // checkpoint fails: the final scheduler receipt retries the complete summary.
  const writes = await Promise.allSettled(agents.map(async (entry, index) => {
    try { Object.assign(entry, await execute(entry)); }
    catch (error) {
      entry.status = signal.aborted ? 'cancelled' : 'failed';
      entry.error = String(error?.message || error);
    }
    await store.recordGlobalTarget(run.id, index, entry);
  }));
  const result = globalSummary(agents);
  const status = signal.aborted ? 'cancelled' : result.failed ? 'failed' : result.cancelled ? 'cancelled' : result.completed ? 'completed' : 'skipped';
  return { status, ok: status === 'completed', result,
    error: status === 'completed' ? null : `scheduled_job_global_${status}`,
    checkpointError: writes.find(write => write.status === 'rejected')?.reason };
}
