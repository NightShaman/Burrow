import Ajv from 'ajv';
import { resolveProjectId } from './task-board-tool-executor.mjs';

export const PROJECT_TOOLS = Object.freeze(['projects_list', 'projects_read', 'projects_create', 'projects_update', 'projects_delete']);

const projectId = { type: 'string', description: 'Existing project ID or exact project name (case-insensitive). Ambiguous names fail; use an ID to disambiguate.' };
const projectFields = {
  name: { type: 'string' },
  description: { type: 'string' },
  notes: { type: 'string' },
  pathEntries: {
    type: 'array', description: 'Complete replacement for the annotated path list. Omit to preserve existing paths; [] clears them. Paths are references, not execution-host selection.',
    items: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Existing path-entry ID, or omit for a generated ID.' },
        label: { type: 'string' }, path: { type: 'string' }, note: { type: 'string' }, sortOrder: { type: 'integer' },
      },
      required: ['label', 'path'],
    },
  },
};
const schema = (name, description, properties, required = []) => ({
  type: 'function', function: {
    name, description,
    parameters: { type: 'object', additionalProperties: false, properties: { ...properties, reason: { type: 'string' } }, ...(required.length ? { required } : {}) },
  },
});
export const projectToolSchemas = [
  schema('projects_list', 'List Task Board projects, including their descriptions, notes, and annotated paths. Read-only; does not require selecting a project in chat.', {}),
  schema('projects_read', 'Read one Task Board project, including its description, notes, and annotated paths. Accepts an existing ID or exact project name. Read-only.', { projectId }, ['projectId']),
  schema('projects_create', 'Create a Task Board project with an optional description, notes, and annotated paths. Does not create tasks, select a chat project, create directories, or dispatch work.', projectFields, ['name']),
  schema('projects_update', 'Update a Task Board project’s name, description, notes, or annotated paths. Omitted fields remain unchanged; empty description/notes clear them, and pathEntries replaces the entire path list ([] clears it). Accepts an existing ID or exact project name.', { projectId, ...projectFields }, ['projectId']),
  schema('projects_delete', 'Permanently delete a Task Board project and all its tasks, annotated paths, and conversation project bindings. Accepts an existing ID or exact project name. This is cascading deletion, not archival.', { projectId }, ['projectId']),
];

const ajv = new Ajv({ allErrors: true });
const validators = new Map(projectToolSchemas.map(tool => [tool.function.name, ajv.compile(tool.function.parameters)]));

function publicProject(project) {
  if (!project) return null;
  return Object.fromEntries(['id', 'name', 'description', 'notes', 'pathEntries', 'skillIds', 'createdAt', 'updatedAt'].filter(key => project[key] !== undefined).map(key => [key, project[key]]));
}

export async function executeProjectTool({ tool, arguments: args = {}, store } = {}) {
  const empty = tool === 'projects_list' ? { projects: [], resultCount: 0 } : { project: null };
  try {
    const validate = validators.get(tool);
    if (!validate) throw new Error('project_tool_unknown');
    if (!validate(args)) {
      const error = validate.errors[0];
      throw new Error(`project_arguments_invalid: ${error.instancePath || '/'} ${error.message}`);
    }
    if (!store) throw new Error('task_board_store_required');
    if (tool === 'projects_list') {
      const projects = (await store.listProjects()).map(publicProject);
      return { tool, ok: true, projects, resultCount: projects.length, error: null };
    }
    // Keep omitted fields omitted, and retain explicit empty strings/arrays.
    // The shared store owns domain validation, transactions and cascade behavior.
    const input = Object.fromEntries(Object.keys(projectFields).filter(key => args[key] !== undefined).map(key => [key, args[key]]));
    let project;
    if (tool === 'projects_create') project = await store.createProject(input);
    else {
      if (!args.projectId.trim()) throw new Error('projectId_required');
      const id = await resolveProjectId(store, args.projectId, 'project_name_ambiguous');
      const current = /^[A-Za-z0-9._-]{1,96}$/.test(id) ? await store.getProject(id) : null;
      if (!current) throw new Error('project_not_found');
      if (tool === 'projects_read') project = current;
      else if (tool === 'projects_update') project = await store.updateProject(current.id, input);
      else project = await store.deleteProject(current.id);
    }
    if (!project) throw new Error('project_not_found');
    return { tool, ok: true, project: publicProject(project), error: null };
  } catch (error) {
    return { tool, ok: false, ...empty, error: error?.message || 'project_tool_failed' };
  }
}
