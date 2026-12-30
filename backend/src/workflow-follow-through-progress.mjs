import { NATIVE_HARNESSES } from './minion-harnesses.mjs';
import { toolActivityPresentation, toolActivityStatus } from './tool-activity-labels.mjs';
import { boundedRedactedValue, redactText } from './redaction.mjs';

const limit = 60;
const toolProgressTypes = ['tool.started', 'tool.completed'];
const displayText = value => typeof value === 'string' ? redactText(value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 160) || null : null;
const identity = value => typeof value === 'string' && /^[\p{L}\p{N}_.: /@-]{1,160}$/u.test(value) ? value : null;

function publicToolIdentity(data, previous = {}) {
  return {
    tool: identity(data.tool),
    provider: identity(data.provider) || identity(previous.provider),
    mcpToolName: identity(data.mcpToolName) || identity(previous.mcpToolName),
    modToolName: identity(data.modToolName) || identity(previous.modToolName),
    skillId: identity(data.skillId) || identity(previous.skillId),
    skillName: identity(data.skillName) || identity(previous.skillName),
  };
}

// Public child outcome only; no task, paths, arguments, evidence bodies or trace directories.
export function publicFollowThroughSubagent(record) {
  if (!identity(record?.id) || !identity(record.sessionId || record.trace?.childSessionId)) return null;
  const value = {
    id: record.id, ...(record.agentId ? { agentId: record.agentId } : {}),
    sessionId: record.sessionId || record.trace.childSessionId,
    harness: NATIVE_HARNESSES.includes(record.harness) ? record.harness : 'burrow',
    label: displayText(record.label), status: identity(record.status), final: record.final === true,
    parentSessionId: identity(record.parentSessionId || record.owner?.sessionId),
    parentRunId: identity(record.parentRunId || record.owner?.parentRunId || record.owner?.turnId),
    rootSessionId: identity(record.rootSessionId), rootRunId: identity(record.rootRunId),
    ...(record.result ? { result: { ok: record.result.ok, summary: record.result.summary,
      outcome: record.result.outcome, blockerReasons: record.result.blockerReasons } } : {}),
  };
  return boundedRedactedValue(value);
}

export function followThroughSubagentsFromProgress(progress = []) {
  const children = new Map();
  for (const event of progress || []) {
    const child = publicFollowThroughSubagent(event?.data?.subagent);
    if (child) children.set(child.id, child);
  }
  return [...children.values()];
}

// This is an activity projection, not trace replay. Never retain arguments,
// checkpoint text, paths, queries, command lines, raw errors, thoughts, or model text here.
// Explicit public Minion labels/outcomes are separate from raw tool output.
export function createWorkflowFollowThroughProgress(runId, initial = []) {
  const events = new Map(initial.filter(event => event?.data?.activityId).map(event => [event.data.activityId, event]));
  return {
    observe(record) {
      const native = record.source === 'native-minion-tool' ? record.publicProgress : null;
      if (!native && record.type !== 'tool') {
        const stage = record.type === 'model' && record.payload?.stage === 'model-request' ? 'model.started'
          : record.type === 'model' && record.payload?.stage === 'model-response' ? 'model.completed'
          : record.type === 'provider-dispatched' ? 'model.dispatched'
          : ['context-compaction-started', 'context-compaction-completed', 'context-compaction-failed'].includes(record.type)
            ? record.type.replace('context-compaction-', 'context.compaction.') : null;
        if (stage) {
          const key = `${runId}:stage`, previous = events.get(key);
          const call = typeof record.payload?.modelCall === 'number' ? record.payload.modelCall : null;
          const oldCall = previous?.data?.modelCall;
          if (call !== null && typeof oldCall === 'number' && call < oldCall) return;
          if (stage === 'model.dispatched' && previous?.type === 'model.completed'
            && (call === null || oldCall == null || call <= oldCall)) return;
          events.delete(key);
          events.set(key, { type: stage, ts: record.ts, data: {
            activityId: key, ...(call !== null ? { modelCall: call } : {}),
            ...(typeof record.payload?.compressed === 'boolean' ? { compressed: record.payload.compressed } : {}) } });
        }
        return;
      }
      if (native ? !toolProgressTypes.includes(native.type) : record.type !== 'tool') return;
      const payload = native?.data || record.payload || {};
      const activityId = identity(payload.activityId);
      if (!activityId) return;
      const key = `${runId}:${activityId}`;
      const previous = events.get(key);
      const type = native?.type || (payload.phase === 'start' ? 'tool.started' : 'tool.completed');
      if (previous?.type === 'tool.completed') return;
      const data = { ...publicToolIdentity(payload, previous?.data), activityId: key,
        ok: typeof payload.ok === 'boolean' ? payload.ok : null,
        status: identity(payload.status),
      };
      if (!data.tool) return;
      const child = data.tool === 'spawn_subagent' ? publicFollowThroughSubagent(payload.record) : null;
      if (child) { data.subagent = child; data.childSessionId = child.sessionId; }
      const label = data.tool === 'spawn_subagent'
        ? displayText(payload.label || child?.label || previous?.data?.label) || 'Spawn Minion'
        : toolActivityPresentation(data)?.label || data.tool;
      events.set(key, { type, ts: record.ts, data: { ...data, label } });
      if (child) events.set(`minion:${child.id}`, { type: 'subagent.completed', ts: record.ts, data: { activityId: `minion:${child.id}`, subagent: child } });
      const tools = [...events].filter(([, event]) => toolProgressTypes.includes(event.type));
      if (tools.length > limit) events.delete(tools[0][0]);
    },
    retainSubagents(children) {
      for (const record of children) {
        const child = publicFollowThroughSubagent(record);
        if (child) events.set(`minion:${child.id}`, { type: 'subagent.completed', data: { activityId: `minion:${child.id}`, subagent: child } });
      }
    },
    snapshot(registeredTool) {
      const progress = [...events.values()];
      if (registeredTool) {
        const i = progress.findLastIndex(event => event.type === 'tool.started' && event.data.tool === registeredTool);
        if (i !== -1) progress[i] = { ...progress[i], type: 'tool.completed', data: { ...progress[i].data, ok: true } };
      }
      return progress;
    },
  };
}

export function workflowFollowThroughToolActivity(progress, runId) {
  if (!Array.isArray(progress)) return null;
  const items = [];
  for (const event of progress.filter(event => toolProgressTypes.includes(event?.type)).slice(-limit)) {
    if (!toolProgressTypes.includes(event?.type) || !event.data) continue;
    const data = publicToolIdentity(event.data);
    const id = event.data.activityId;
    if (typeof id !== 'string' || !id || !data.tool) continue;
    const status = event.type === 'tool.completed'
      ? toolActivityStatus({ card: event.data, payload: event.data }) : 'pending';
    const label = data.tool === 'spawn_subagent' ? displayText(event.data.label) || 'Spawn Minion' : toolActivityPresentation(data)?.label || data.tool;
    items.push({ id, tool: data.tool, label, status, count: 1 });
  }
  const totalCalls = items.length;
  if (!totalCalls) return null;
  const failures = items.filter(item => item.status === 'error').length;
  const calls = `${totalCalls} tool call${totalCalls === 1 ? '' : 's'}`;
  return {
    runId,
    status: failures ? 'warn' : 'ok',
    title: failures ? 'Finished with an issue' : 'Tool activity',
    summary: failures ? `${failures} of ${calls} reported issues.` : `Used ${calls}.`,
    totalCalls,
    items,
  };
}
