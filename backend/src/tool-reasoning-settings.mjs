import { ALLOWED_TOOLS } from './action-proposal.mjs';
import { MODEL_REASONING_EFFORTS } from './model-settings-normalization.mjs';

// External operations are identified by their exact connection/tool pair,
// never by the native dispatch wrapper or a provider's display name.
export const NATIVE_REASONING_TOOLS = Object.freeze([...ALLOWED_TOOLS]
  .filter(name => name !== 'mcp_call' && name !== 'mod_agent_tool').sort());

const exactName = value => typeof value === 'string' && value.length > 0
  && value.trim() === value && !value.includes('\0');

export function validateToolReasoningOverride(input) {
  const { connectionId, toolName, effort } = input ?? {};
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 3
    || !(connectionId === null || exactName(connectionId)) || !exactName(toolName)
    || (connectionId === null && !NATIVE_REASONING_TOOLS.includes(toolName))
    || !(effort === null || MODEL_REASONING_EFFORTS.includes(effort))) {
    throw Object.assign(new Error('tool_reasoning_override_invalid'), { statusCode: 400 });
  }
  return { connectionId, toolName, effort };
}
