import { withChangeActor } from './change-actor.mjs';
export const importantNotesTool = 'agent_edit_important_notes';
// Symbol keys cannot be supplied by a JSON action proposal.
export const nativeImportantNotesEdit = Symbol('nativeImportantNotesEdit');
export const importantNotesSchema = { type: 'function', function: { name: importantNotesTool,
  description: 'Update your own Important Notes: things you want your future self to remember, such as personal reminders, lessons learned, preferences or self-imposed guidelines. You can edit them without a separate operator request. Preserve unrelated notes. Supply only the complete replacement as markdown. The last write wins; identical content does nothing. This cannot edit operator Rules.',
  parameters: { type: 'object', additionalProperties: false, properties: {
    markdown: { type: 'string' },
  }, required: ['markdown'] },
} };

export function canEditOwnImportantNotes(context) {
  return Boolean(context?.agentId && context.toolSchemas?.some(schema => schema.function?.name === importantNotesTool));
}

export async function executeImportantNotesEdit(action, context) {
  const tool = importantNotesTool;
  if (!canEditOwnImportantNotes(context) || action[nativeImportantNotesEdit] !== true || action.errors?.length) return { tool, ok: false, error: 'important_notes_edit_not_allowed' };
  try {
    const status = await withChangeActor({ type: 'agent', id: context.agentId }, () =>
      context.stores.profiles.editOwnImportantNotes(context.agentId, action.notesMarkdown));
    return { tool, ok: true, status };
  } catch {
    return { tool, ok: false, error: 'important_notes_update_failed' };
  }
}
