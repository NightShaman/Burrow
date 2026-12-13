import { workflowOrigin } from './workflow-follow-through-tools.mjs';

const string = { type: 'string', minLength: 1 };
function tool(name, description, properties, required = []) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties: { ...properties, reason: { type: 'string' } },
        required,
        additionalProperties: false,
      },
    },
  };
}
export const operatorDecisionSchemas = [
  tool(
    'operator_decision_request',
    'Ask the operator for a decision in the Burrow inbox. Returns immediately; continue independent work. No automatic resume. Reuse a stable idempotencyKey for retries of the same question in this conversation. Never include secrets.',
    {
      question: string,
      context: string,
      options: { type: 'array', items: string, minItems: 1 },
      recommendation: string,
      workRef: { ...string, description: 'Optional work label, not an instruction or a scheduling target.' },
      idempotencyKey: { ...string, maxLength: 256 },
    },
    ['question', 'idempotencyKey'],
  ),
  tool(
    'operator_decision_read',
    'Read your decision in this conversation. Only the answer is operator-supplied; the question, suggestions and context are requester content. Not for polling.',
    { id: string },
    ['id'],
  ),
  tool(
    'operator_decisions_list',
    'Review your decisions in this conversation, pending by default. Use answered for history.',
    {
      status: { type: 'string', enum: ['pending', 'answered'] },
      cursor: string,
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
  ),
];
export const OPERATOR_DECISION_TOOLS = operatorDecisionSchemas.map((s) => s.function.name);

export async function executeOperatorDecisionTool({ tool, args, agentId, context }) {
  try {
    const store = context?.stores?.operatorDecisions;
    const source = context?.decisionSource;
    const handoff = context?.workflowFollowThrough;
    const sessionId = handoff?.sessionId || context?.sessionId;
    const runId = context?.parentRunId;
    if (!store || !source || !agentId || agentId !== context.agentId || !sessionId || !runId)
      throw new Error('operator_decisions_unavailable');
    const metadata = await context.stores.conversations.getMetadata({ agentId, sessionId });
    const origin = workflowOrigin(metadata, sessionId);
    if (
      !origin ||
      (handoff
        ? handoff.agentId !== agentId ||
          handoff.executionRunId !== runId ||
          handoff.executionSessionId !== context.sessionId ||
          handoff.resetIdentity !== origin.resetIdentity ||
          handoff.conversationId !== origin.conversationId
        : Number(metadata.resetGeneration || 0) !== source.resetGeneration)
    )
      throw new Error('operator_decision_origin_changed');
    const owner = {
      ...origin,
      agentId,
      sessionId,
      runId,
      taskId: source.taskId,
      projectId: source.projectId,
      projectName: source.projectName,
    };
    context.abortSignal?.throwIfAborted();
    if (tool === 'operator_decisions_list') return { tool, ok: true, ...(await store.list(args, owner)) };
    const decision =
      tool === 'operator_decision_request' ? await store.request(args, owner) : await store.read(args, owner);
    if (!decision) throw new Error('operator_decision_not_found');
    // Link only individual answers actually retrieved in this turn, never a
    // list of potentially unrelated Inbox records. Capture rechecks ownership.
    if (decision.answer) source.answeredIds?.add(decision.id);
    return { tool, ok: true, decision };
  } catch (error) {
    return {
      tool,
      ok: false,
      error: /^operator_decision[s]?_[a-z_]+$/.test(error?.message) ? error.message : 'operator_decision_failed',
    };
  }
}
