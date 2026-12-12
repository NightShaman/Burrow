import { publicFollowThroughSubagent } from './workflow-follow-through-progress.mjs';
import { createChatStreamDelta } from './chat-stream-delta.mjs';

// Shared room observers accept only public lifecycle fields. Never forward
// trace payloads, thoughts, tool arguments/results, paths, queries or errors.
export function createGroupRunObservers(record, notify = () => {}) {
  return {
    onModelTextDelta: createChatStreamDelta({ record, type: 'assistant.delta', runId: record.runId,
      sessionId: record.sessionId, write: notify }),
    onTraceRecord(trace = {}) {
      if (record.controller.signal.aborted) return;
      const payload = trace.payload || {};
      const stage = trace.type === 'model-recovery' ? 'model.recovery'
        : trace.type === 'native-minion' && payload.phase === 'start' ? 'minion.started'
        : trace.type === 'native-minion' && payload.phase === 'result' ? 'minion.completed'
        : trace.type === 'model' && payload.stage === 'model-request' ? 'model.started'
        : trace.type === 'model' && payload.stage === 'model-response' ? 'model.completed'
        : trace.type === 'provider-dispatched' ? 'model.dispatched'
        : ['context-compaction-started', 'context-compaction-completed', 'context-compaction-failed'].includes(trace.type)
          ? trace.type.replace('context-compaction-', 'context.compaction.') : null;
      if (stage) {
        record.progress ||= [];
        record.progress.push({ type: stage, ts: trace.ts, data: {} });
        notify();
      }
      if (trace.type !== 'tool') return;
      const tool = typeof payload.tool === 'string' ? payload.tool.slice(0, 96) : 'tool';
      const id = String(payload.activityId || payload.callId || `${tool}-${record.activity.length}`).slice(0, 160);
      const pending = payload.phase === 'start';
      const status = pending ? 'pending' : payload.ok === false ? 'error' : 'ok';
      const row = { runId: record.runId, status: status === 'error' ? 'warn' : status,
        title: 'Tool activity', summary: pending ? 'Using a tool.' : 'Used a tool.', totalCalls: 1,
        items: [{ id, label: tool, status, count: 1 }] };
      const previous = record.activity.findIndex(item => item.items?.[0]?.id === id);
      if (previous >= 0) record.activity[previous] = row;
      else record.activity.push(row);
      // Use the established explicit public child projection, never raw output.
      const child = payload.tool === 'spawn_subagent' ? publicFollowThroughSubagent(payload.record) : null;
      if (child) {
        record.progress ||= [];
        const event = { type: 'subagent.completed', data: { subagent: child } };
        const index = record.progress.findIndex(item => item.data?.subagent?.id === child.id);
        if (index >= 0) record.progress[index] = event;
        else record.progress.push(event);
      }
      notify();
    },
  };
}
