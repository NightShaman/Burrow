import { withChangeActor } from './change-actor.mjs';
export const agentRulesTool = 'agent_edit_important_notes';
// Symbol keys cannot be supplied by a JSON action proposal.
export const nativeRulesEdit = Symbol('nativeRulesEdit');
export const agentRulesSchema = { type: 'function', function: { name: agentRulesTool,
  description: 'Update your own Important Notes: things you want your future self to remember, such as personal reminders, lessons learned, preferences or self-imposed guidelines. You can edit them without a separate operator request. Preserve unrelated notes. Supply the complete current Markdown as expectedMarkdown (empty string if blank) and the complete replacement as markdown. A conflict changes nothing. This cannot edit operator Rules.',
  parameters: { type: 'object', additionalProperties: false, properties: {
    expectedMarkdown: { type: 'string' }, markdown: { type: 'string' },
  }, required: ['expectedMarkdown', 'markdown'] },
} };

export function canEditOwnRules(context) {
  return Boolean(context?.agentId && context.toolSchemas?.some(schema => schema.function?.name === agentRulesTool));
}

export async function executeRulesEdit(action, context) {
  const tool = agentRulesTool;
  if (!canEditOwnRules(context) || action[nativeRulesEdit] !== true || action.errors?.length) return { tool, ok: false, error: 'agent_rules_edit_not_allowed' };
  try {
    const status = await withChangeActor({ type: 'agent', id: context.agentId }, () =>
      context.stores.profiles.editOwnRules(context.agentId, action.expectedMarkdown, action.rulesMarkdown));
    return { tool, ok: true, status };
  } catch (error) {
    return { tool, ok: false, error: error.message === 'agent_rules_conflict' ? error.message : 'agent_rules_update_failed' };
  }
}
