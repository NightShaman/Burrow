export const finishGroupReplyTool = {
  type: 'function',
  function: {
    name: 'finish_group_reply',
    description: 'Finish this turn without another room message. Call alone with {} only immediately after a successful batch consisting entirely of same-room sends or delivered same-room agent answers. Availability is not permission. Use this when you have nothing substantive to add; do not duplicate the delivered message. A group send confirms admission, not that recipients have answered.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
};

// This is a runtime control, not an executable action. Include it in both
// initial budget inspection and dispatch; eligibility is checked per batch.
export function groupReplySchemas(context, tools) {
  return context?.groupChannelContext && !context.groupChannelContext.scheduledJobId && !context.agentMessageReplyTo
    ? [...tools, finishGroupReplyTool] : tools;
}
