import { assertTrustedGroupChannelContext } from './group-channel-a2a.mjs';
// Shared interpretation of ingress labels. Unknown/background labels remain
// non-operator; explicit peer and scheduled ingress always take precedence.
const OPERATOR_SOURCES = new Set(['operator-chat', 'queue_next', 'chat', 'operator', 'task-board']);
const NON_OPERATOR_SOURCES = new Set(['scheduled', 'a2a', 'group-channel', 'group-chat', 'workflow-event', 'mod/external', 'mod/follow-through', 'recovery']);

export function isOperatorRuntimeSource(source) {
  if (source == null || source === '') return true; // app-runtime's native chat default
  if (NON_OPERATOR_SOURCES.has(source)) return false;
  return OPERATOR_SOURCES.has(source);
}

export function isOperatorRuntimeTurn({ source = null, incomingAgentMessage = null, externalTurnMetadata = null, completionEvent = null, groupChannelContext = null } = {}) {
  if (groupChannelContext) assertTrustedGroupChannelContext(groupChannelContext);
  if (groupChannelContext && ['group-channel', 'group-chat'].includes(source)) {
    return !incomingAgentMessage && !groupChannelContext.peerMessage && !groupChannelContext.scheduledJobId && !externalTurnMetadata && !completionEvent;
  }
  return !incomingAgentMessage && !groupChannelContext?.peerMessage && !groupChannelContext?.scheduledJobId && !externalTurnMetadata && !completionEvent && isOperatorRuntimeSource(source);
}
