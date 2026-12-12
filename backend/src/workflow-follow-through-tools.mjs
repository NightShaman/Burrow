import { taskWorkflowWaitToolSchemas } from './task-workflow-wait-tools.mjs';
import { normalizeWaitTarget, waitId, waitText } from './task-workflow-wait.mjs';
import { continuityStateStore } from './postgres-continuity-state-store.mjs';

export const FOLLOW_THROUGH_WAIT_TOOLS = ['workflow_wait', 'mod_wait', 'operator_decision_wait'];
export const WORKFLOW_FOLLOW_THROUGH_TOOLS = [...FOLLOW_THROUGH_WAIT_TOOLS, 'operator_decision_register', 'workflow_wait_status', 'workflow_wait_cancel'];
const properties = Object.fromEntries(Object.entries(taskWorkflowWaitToolSchemas[0].function.parameters.properties).filter(([key]) => key !== 'taskId'));
properties.checkpoint = { ...properties.checkpoint, description: 'Saved progress and next action for the authorized work. Do not include credentials.' };
const decisionReceipt = {type:'object',additionalProperties:false,required:['id','checkpoint'],properties:{id:{type:'string',description:'Your decision ID in this conversation.'},checkpoint:properties.checkpoint,reason:properties.reason}};
export const workflowFollowThroughToolSchemas = [
  { type:'function', function:{name:'operator_decision_register',
    description:'Register a single durable continuation for one decision without yielding. Continue independent work now; leave the dependent work for the continuation after this conversation is idle and the operator has answered. Not for Mod-managed work.',
    parameters:decisionReceipt} },
  { type:'function', function:{name:'operator_decision_wait',
    description:'Only when genuinely blocked and independent work is done: call alone to save a checkpoint and yield. One continuation for this conversation resumes after the operator answers. Do not wait for Mod-owned work; the Mod owns its scheduling.',
    parameters:decisionReceipt} },
  { type: 'function', function: { name: 'workflow_wait_cancel',
    description: 'Cancel your pending workflow, decision or mod wait by receipt ID. Does not cancel the external operation. Already running continuations use the generic run cancellation lifecycle.',
    parameters: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id'] } } },
  { type: 'function', function: { name: 'workflow_wait',
    description: 'Optionally defer authorized work until one exact GitHub workflow run, attempt and commit completes. Not a default step for CI or off-board work. Registration requires usable exact API access or a verified signed completion. No task or standing repository-wide watch. Save a credential-free checkpoint including intended outcome, scope, proof to check, and next action. A signed completion or an exact GitHub API completion resumes work off-chat. Finish this turn after registration. A workflow conclusion is not outcome verification.',
    parameters: { type: 'object', additionalProperties: false, properties, required: Object.keys(properties).filter(key => key !== 'reason') } } },
  { type: 'function', function: { name: 'mod_wait',
    description: 'Optionally defer authorized work until an exact passive receipt returned by a mod tool in this turn is complete; not a mandatory step whenever a receipt is available. Call this by itself, with a credential-free checkpoint stating the original scope, progress, remaining steps and how to use the result. Work resumes in the background; no standalone report, status polling, or taskboard card. A terminal result is evidence, not acceptance or publication proof.',
    parameters: { type: 'object', additionalProperties: false, required: ['id', 'checkpoint'], properties: { id: { type: 'string', description: 'Exact waitReceiptId returned by the mod tool, not the mod record ID.' }, checkpoint: properties.checkpoint, reason: properties.reason } } } },
  { type: 'function', function: { name: 'workflow_wait_status',
    description: 'Read one of your board-free workflow waits by its saved receipt ID, including the exact completion and terminal outcome when available. This is diagnostics, not a polling mechanism.',
    parameters: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id'] } } },
];

export function workflowOrigin(session, sessionId) {
  if (!session?.createdAt || session.archived || session.deleted) return null;
  return { conversationId: String(session.conversationId || sessionId), resetIdentity: `${Number(session.resetGeneration || 0)}:${new Date(session.createdAt).toISOString()}` };
}

export async function executeWorkflowFollowThroughTool({ tool, args = {}, agentId, context }) {
  try {
    const workflows = context?.stores?.workflowFollowThrough;
    const conversations = context?.stores?.conversations;
    if (!agentId || !workflows) throw new Error('workflow_follow_through_unavailable');
    if (tool === 'workflow_wait_status' || tool === 'workflow_wait_cancel') {
      const id = waitId(args.id);
      let wait = await workflows.getOwned({id,agentId});
      if (wait?.decisionId) {
        const sessionId = context.workflowFollowThrough?.sessionId || context.sessionId;
        const origin = workflowOrigin(await conversations.getMetadata({agentId,sessionId}),sessionId);
        if (sessionId !== wait.sessionId || origin?.resetIdentity !== wait.resetIdentity || origin.conversationId !== wait.conversationId) throw new Error('workflow_follow_through_not_found');
      }
      if (wait && tool === 'workflow_wait_cancel') wait = await workflows.cancelOwned({id,agentId});
      if (!wait) throw new Error('workflow_follow_through_not_found');
      return { tool, ok: true, wait, error: null };
    }
    const decisionTool = tool === 'operator_decision_wait' || tool === 'operator_decision_register';
    if (tool === 'operator_decision_register' && context.workflowFollowThrough) throw new Error('operator_decision_register_foreground_required');
    if (decisionTool && !context.decisionSource) throw new Error('operator_decisions_unavailable');
    if (!decisionTool && !FOLLOW_THROUGH_WAIT_TOOLS.includes(tool)) throw new Error('workflow_follow_through_invalid_tool');
    if (tool === 'workflow_wait') normalizeWaitTarget(args);
    if (tool === 'mod_wait' || decisionTool) waitId(args.id);
    waitText(args.checkpoint, 'checkpoint', 20000);
    const sessionId = context?.sessionId, runId = context?.parentRunId;
    const handoff = context?.workflowFollowThrough;
    if (!conversations || !sessionId || !runId || (!handoff && !Number.isSafeInteger(context?.followThroughOrigin?.resetGeneration))) throw new Error('workflow_follow_through_source_required');
    context.abortSignal?.throwIfAborted();
    const { continuityHead } = await continuityStateStore(conversations, agentId).read(sessionId);
    if (continuityHead?.runId !== runId || continuityHead.state !== 'running') throw new Error('workflow_follow_through_source_inactive');
    const session = await conversations.getMetadata({ agentId, sessionId: handoff?.sessionId || sessionId });
    const origin = workflowOrigin(session, handoff?.sessionId || sessionId);
    if (!origin || (handoff ? handoff.agentId !== agentId || handoff.executionRunId !== runId || handoff.executionSessionId !== sessionId || origin.resetIdentity !== handoff.resetIdentity || origin.conversationId !== handoff.conversationId
      : Number(session.resetGeneration || 0) !== context.followThroughOrigin.resetGeneration)) throw new Error('workflow_follow_through_origin_changed');
    context.abortSignal?.throwIfAborted();
    const owner = { activityProgress: context.followThroughProgress?.snapshot(tool), agentId, sessionId: handoff?.sessionId || sessionId, ...origin,
      runId: handoff?.source.runId || runId, ...(handoff ? { handoffId: handoff.id, executionRunId: runId, executionSessionId: sessionId } : {}) };
    const { diagnostic, ...wait } = decisionTool ? await workflows.registerDecisionWait(args,owner) : tool === 'mod_wait' ? await workflows.registerModWait(args, owner) : await workflows.register(args, owner, { signal: context.abortSignal });
    return { tool, ok: true, wait, error: null,
      ...(wait.status === 'waiting' && diagnostic ? { diagnostic } : {}) };
  } catch (error) {
    return { tool, ok: false, error: error?.message || 'workflow_follow_through_failed' };
  }
}
