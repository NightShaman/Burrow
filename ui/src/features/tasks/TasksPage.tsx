import { CopyReference } from '../../app/references';
import type { ModPanel } from '../../app/modPanels';
import { TaskBoardSelectionHost, type SelectionDecoration } from '../mods/TaskBoardSelectionHost';
import { ModPanelHost } from '../mods/ModPanelHost';
import { collectTaskMetadata, TaskEditorFields } from '../mods/TaskEditorFields';
import { clearTaskLink, taskHref, taskIdFromLocation } from './taskLinks';
import { ProjectManager } from './ProjectManager';
import { enabledAgents } from '../../app/agentCatalog';
import { TaskActivity } from './TaskActivity';
import { AccessibleModal } from '../../app/AccessibleModal';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Agent } from '../../app/types';
import { useTaskWorkflow } from './useTaskWorkflow';

export type { BoardTask, Project, ProjectPathEntry } from './taskDomain';

const columns = [
  { id: 'backlog', title: 'Backlog' },
  { id: 'todo', title: 'To Do' },
  { id: 'in_progress', title: 'In Progress' },
  { id: 'review', title: 'Review' },
  { id: 'done', title: 'Done' },
  { id: 'parked', title: 'Parked' },
];

const statusLabel = (status: string) =>
  columns.find((column) => column.id === status)?.title ??
  status.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
const priorityLabel = (priority: string) =>
  priority.replace(/\b\w/g, (letter) => letter.toUpperCase());

export function Tasks({
  agents,
  onDispatch,
  taskViews = [],
  initialId,
  onArchived,
}: {
  agents: Agent[];
  initialId?: string;
  onArchived?: (id: string) => void;
  taskViews?: ModPanel[];
  onDispatch?: (sessionId: string, agentId: string) => void;
}) {
  const collectors = useRef(new Map<string, () => unknown>()).current;
  const collectModFields = () => collectTaskMetadata(collectors);
  const {
    projects,
    setProjects,
    tasks,
    setTasks,
    selectedProjectId,
    setSelectedProjectId,
    editor,
    setEditor,
    openTask,
    cancelTaskLookup,
    loading,
    pending,
    saving,
    setSaving,
    error,
    setError,
    documentInput,
    editingTask,
    draft,
    changeDraft,
    saveTask,
    deleteTask,
    executeTask,
  } = useTaskWorkflow(onDispatch, collectModFields, onArchived);
  const [viewId, setViewId] = useState<string | null>(null);
  const activeView = taskViews.find((view) => view.modId === viewId);
  const selectionViews = taskViews.filter((view) => view.taskSelection);
  const projectName = projects.find((project) => project.id === selectedProjectId)?.name;
  const scopedProject = useMemo(
    () => (projectName ? { id: selectedProjectId, name: projectName } : null),
    [projectName, selectedProjectId],
  );
  const showBoard = useCallback(() => {
    cancelTaskLookup();
    setError('');
    setViewId(null);
  }, [cancelTaskLookup, setError]);
  const taskBoard = useMemo(
    () => ({ taskHref, openTask, project: scopedProject, showBoard }),
    [openTask, scopedProject, showBoard],
  );
  const [selection, setSelection] = useState<string[]>([]);
  const clearSelection = useCallback(() => setSelection([]), []);
  const [decorations, setDecorations] = useState<
    Record<string, { projectId: string; value: SelectionDecoration }>
  >({});
  const publishDecoration = useCallback(
    (id: string, projectId: string, value?: SelectionDecoration) => {
      setDecorations((current) => {
        if (value) return { ...current, [id]: { projectId, value } };
        if (current[id]?.projectId !== projectId) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    },
    [],
  );
  const projectDecorations = selectionViews.flatMap(({ modId }) => {
    const entry = decorations[modId];
    return entry?.projectId === selectedProjectId ? [{ modId, ...entry.value }] : [];
  });
  const eligible = new Set(projectDecorations.flatMap(({ eligible }) => eligible));
  useEffect(clearSelection, [clearSelection, selectedProjectId, viewId]);
  const [linkedTaskId] = useState(() => initialId ?? taskIdFromLocation());

  useEffect(() => {
    if (!linkedTaskId) return;
    clearTaskLink(linkedTaskId);
    openTask(linkedTaskId);
  }, [linkedTaskId, openTask]);

  useEffect(() => {
    if (viewId && !activeView) {
      cancelTaskLookup();
      setViewId(null);
    }
  }, [viewId, activeView, cancelTaskLookup]);

  function changeView(id: string | null) {
    if (id === viewId) return;
    cancelTaskLookup();
    setError('');
    setViewId(id);
  }

  const [search, setSearch] = useState('');
  const [showParked, setShowParked] = useState(false);
  const [showProjects, setShowProjects] = useState(false);
  const [newProjectOnOpen, setNewProjectOnOpen] = useState(false);

  const visibleTasks = useMemo(() => {
    const query = search.trim().toLowerCase();
    return tasks.filter((task) => {
      if (task.archived) return false;
      if (selectedProjectId && task.projectId !== selectedProjectId) return false;
      return (
        !query ||
        [task.title, task.description, task.priority, statusLabel(task.status)].some((value) =>
          value.toLowerCase().includes(query),
        )
      );
    });
  }, [tasks, selectedProjectId, search]);

  const selectedTaskIds = useMemo(() => {
    const visible = new Set(
      visibleTasks.filter((task) => task.status !== 'parked' || showParked).map((task) => task.id),
    );
    return selection.filter((id) => visible.has(id));
  }, [selection, visibleTasks, showParked]);

  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const prerequisiteOptions = editor
    ? tasks.filter((task) => task.projectId === draft.projectId && task.id !== editingTask?.id)
    : [];
  const unavailableSelection =
    draft.prerequisiteTaskId &&
    !prerequisiteOptions.some((task) => task.id === draft.prerequisiteTaskId)
      ? draft.prerequisiteTaskId
      : null;
  const selectedPrerequisite = draft.prerequisiteTaskId
    ? taskById.get(draft.prerequisiteTaskId)
    : undefined;

  const projectFor = (projectId: string) => projects.find((project) => project.id === projectId);
  // Remote agent IDs are target-qualified for UI identity, but the selected
  // runtime task board owns and validates its unqualified resource ID.
  const agentFor = (agentId: string | null) =>
    agents.find((agent) => (agent.resourceId ?? agent.id) === agentId);

  const projectPicker = (
    <label className="task-project-select">
      <span>Project</span>
      <select
        value={selectedProjectId}
        onChange={(event) => {
          cancelTaskLookup();
          if (activeView) setError('');
          clearSelection();
          setSelectedProjectId(event.target.value);
        }}
      >
        <option value="">All projects</option>
        {projects.map((project) => (
          <option value={project.id} key={project.id}>
            {project.name}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="tasks-page-shell">
      {taskViews.length > 0 && (
        <nav className="task-page-nav" aria-label="Task views">
          <button
            type="button"
            aria-current={activeView ? undefined : 'page'}
            onClick={() => changeView(null)}
          >
            Board
          </button>
          {taskViews.map((view) => (
            <button
              key={view.modId}
              type="button"
              aria-current={activeView?.modId === view.modId ? 'page' : undefined}
              onClick={() => changeView(view.modId)}
            >
              {view.name}
            </button>
          ))}
          {selectionViews.length > 0 && (!activeView || activeView.taskSelection) && projectPicker}
        </nav>
      )}
      {activeView && (
        <ModPanelHost key={activeView.modId} panel={activeView} taskBoard={taskBoard} />
      )}
      {activeView && error && !editor && (
        <p className="task-board-error" role="alert">
          {error}
        </p>
      )}
      {!activeView && (
        <div className="page-view tasks-page">
          <div className="task-toolbar">
            <label className="task-search">
              <span className="sr-only">Search tasks</span>
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search tasks"
              />
            </label>
            <div className="task-project-controls">
              {!selectionViews.length && projectPicker}
              <div className="task-heading-actions">
                <button
                  className="secondary"
                  type="button"
                  aria-expanded={showParked}
                  aria-controls="parked-task-column"
                  onClick={() => setShowParked((open) => !open)}
                >
                  Parked
                </button>
                <button
                  className="secondary"
                  type="button"
                  onClick={() => {
                    setShowProjects(true);
                    setNewProjectOnOpen(false);
                  }}
                >
                  Manage projects
                </button>
                <button
                  className="primary"
                  type="button"
                  disabled={!projects.length}
                  onClick={() => setEditor({ mode: 'create' })}
                >
                  ＋ New task
                </button>
              </div>
            </div>
          </div>
          {(scopedProject || selectedProjectId === '') &&
            selectionViews.map((panel) => (
              <TaskBoardSelectionHost
                key={`${panel.modId}:${selectedProjectId}`}
                panel={panel}
                project={scopedProject}
                selected={selectedTaskIds}
                publish={publishDecoration}
                clear={clearSelection}
              />
            ))}
          {error && !editor && (
            <p className="task-board-error" role="alert">
              {error}
            </p>
          )}
          {!loading && !projects.length && (
            <section className="task-empty-state">
              <h2>No projects yet</h2>
              <p>Create a project before adding work to the board.</p>
              <button
                className="primary"
                type="button"
                onClick={() => {
                  setShowProjects(true);
                  setNewProjectOnOpen(true);
                }}
              >
                Add project
              </button>
            </section>
          )}
          {loading ? (
            <p className="task-loading">Loading task board…</p>
          ) : (
            projects.length > 0 && (
              <div
                className={`kanban-board${showParked ? ' kanban-board-with-parked' : ''}`}
                aria-label="Task board"
              >
                {columns
                  .filter((column) => column.id !== 'parked' || showParked)
                  .map((column) => {
                    const columnTasks = visibleTasks.filter((task) => task.status === column.id);
                    return (
                      <section
                        className="kanban-column"
                        key={column.id}
                        id={column.id === 'parked' ? 'parked-task-column' : undefined}
                      >
                        <header>
                          <span>{column.title}</span>
                          {column.id !== 'parked' && <strong>{columnTasks.length}</strong>}
                        </header>
                        <div className="kanban-cards">
                          {columnTasks.map((task) => {
                            const prerequisite = task.prerequisiteTaskId
                              ? taskById.get(task.prerequisiteTaskId)
                              : undefined;
                            return (
                              <div className="task-card" key={task.id}>
                                <button
                                  className="task-card-open"
                                  type="button"
                                  onClick={() => setEditor({ mode: 'edit', task })}
                                >
                                  <span className={`task-priority ${task.priority}`}>
                                    {priorityLabel(task.priority)}
                                  </span>
                                  <strong>{task.title}</strong>
                                  <small>
                                    {projectFor(task.projectId)?.name ?? 'Unknown project'}
                                  </small>
                                  <small>
                                    Owner · {agentFor(task.assignedAgentId)?.name ?? 'Unassigned'}
                                  </small>
                                </button>
                                <CopyReference compact target={{ kind: 'task', id: task.id }} />
                                {projectDecorations.map(
                                  ({ modId, badge }) =>
                                    badge?.ids.includes(task.id) && (
                                      <small className="task-card-badge" key={modId}>
                                        {badge.label}
                                      </small>
                                    ),
                                )}
                                {eligible.has(task.id) && (
                                  <label className="task-card-selection">
                                    <input
                                      type="checkbox"
                                      aria-label={`Select ${task.title}`}
                                      checked={selection.includes(task.id)}
                                      onChange={(event) => {
                                        const checked = event.target.checked;
                                        setSelection((ids) =>
                                          checked
                                            ? [...ids, task.id]
                                            : ids.filter((id) => id !== task.id),
                                        );
                                      }}
                                    />
                                    Select
                                  </label>
                                )}
                                {task.prerequisiteTaskId && prerequisite?.status !== 'done' && (
                                  <small className="task-card-wait">
                                    Waiting on{' '}
                                    {prerequisite ? (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setEditor({ mode: 'edit', task: prerequisite })
                                        }
                                        aria-label={`Waiting on: ${prerequisite.title}`}
                                      >
                                        {prerequisite.title}
                                      </button>
                                    ) : (
                                      'unavailable task'
                                    )}
                                  </small>
                                )}
                              </div>
                            );
                          })}
                          {columnTasks.length === 0 && <p className="kanban-empty">No tasks</p>}
                        </div>
                      </section>
                    );
                  })}
              </div>
            )
          )}
          {showProjects && (
            <ProjectManager
              open
              initiallyNew={newProjectOnOpen}
              onClose={() => setShowProjects(false)}
              projects={projects}
              setProjects={setProjects}
              pending={pending}
              setSaving={setSaving}
              setError={setError}
              taskSaving={saving}
              onProjectCreated={setSelectedProjectId}
              onProjectDeleted={(id) => {
                setTasks((current) => current.filter((task) => task.projectId !== id));
                setSelectedProjectId((current) => (current === id ? '' : current));
              }}
            />
          )}
        </div>
      )}
      {editor && (
        <div
          className="task-detail-backdrop"
          role="presentation"
          onMouseDown={() => setEditor(null)}
        >
          <AccessibleModal
            className="task-detail-panel"
            role="dialog"
            aria-labelledby="task-editor-title"
            onMouseDown={(event) => event.stopPropagation()}
            onClose={() => setEditor(null)}
          >
            <header className="task-detail-header">
              <div>
                <span className="eyebrow">{editingTask ? 'TASK DETAILS' : 'NEW TASK'}</span>
                <h2 id="task-editor-title">{editingTask ? 'Edit task' : 'New task'}</h2>
              </div>
              {editingTask && (
                <CopyReference compact target={{ kind: 'task', id: editingTask.id }} />
              )}
              <button
                className="task-modal-close"
                type="button"
                aria-label="Close task editor"
                onClick={() => setEditor(null)}
              >
                ×
              </button>
            </header>
            <form className="task-detail-form" onSubmit={saveTask}>
              <label className="task-form-field">
                <span>
                  Title <b aria-hidden="true">*</b>
                </span>
                <input
                  required
                  name="title"
                  value={draft.title}
                  onChange={(event) => changeDraft('title', event.target.value)}
                />
              </label>
              <label className="task-form-field">
                <span>Description</span>
                <textarea
                  name="description"
                  rows={3}
                  value={draft.description}
                  onChange={(event) => changeDraft('description', event.target.value)}
                />
              </label>
              <div className="task-form-grid">
                <label className="task-form-field">
                  <span>Status</span>
                  <select
                    name="status"
                    value={draft.status}
                    onChange={(event) => changeDraft('status', event.target.value)}
                  >
                    {!columns.some((column) => column.id === draft.status) && (
                      <option hidden value={draft.status}>
                        {statusLabel(draft.status)}
                      </option>
                    )}
                    {columns.map((column) => (
                      <option key={column.id} value={column.id}>
                        {column.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="task-form-field">
                  <span>Priority</span>
                  <select
                    name="priority"
                    value={draft.priority}
                    onChange={(event) => changeDraft('priority', event.target.value)}
                  >
                    {['critical', 'high', 'normal', 'low'].map((priority) => (
                      <option key={priority} value={priority}>
                        {priorityLabel(priority)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="task-form-field">
                  <span>Assignee</span>
                  <select
                    name="assignedAgentId"
                    value={draft.assignedAgentId ?? ''}
                    onChange={(event) => changeDraft('assignedAgentId', event.target.value)}
                  >
                    <option value="">Unassigned</option>
                    {draft.assignedAgentId &&
                      !enabledAgents(agents).some(
                        (agent) => (agent.resourceId ?? agent.id) === draft.assignedAgentId,
                      ) && (
                        <option hidden value={draft.assignedAgentId}>
                          Keep current assignment
                        </option>
                      )}
                    {enabledAgents(agents).map((agent) => (
                      <option value={agent.resourceId ?? agent.id} key={agent.id}>
                        {agent.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="task-form-field">
                  <span>
                    Project <b aria-hidden="true">*</b>
                  </span>
                  <select
                    required
                    name="projectId"
                    value={draft.projectId}
                    onChange={(event) => changeDraft('projectId', event.target.value)}
                  >
                    {projects.map((project) => (
                      <option value={project.id} key={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="task-form-field">
                <span>Depends on</span>
                <select
                  name="prerequisiteTaskId"
                  value={draft.prerequisiteTaskId ?? ''}
                  onChange={(event) => changeDraft('prerequisiteTaskId', event.target.value)}
                >
                  <option value="">None</option>
                  {unavailableSelection && (
                    <option value={unavailableSelection} disabled>
                      {selectedPrerequisite
                        ? `${selectedPrerequisite.title} (different project)`
                        : 'Current prerequisite (unavailable)'}
                    </option>
                  )}
                  {prerequisiteOptions.map((task) => (
                    <option key={task.id} value={task.id}>
                      {task.title} ({statusLabel(task.status)})
                    </option>
                  ))}
                </select>
              </label>
              {draft.projectId && taskViews.some((view) => view.taskEditor) && (
                <fieldset className="task-editor-mod-fields" disabled={saving}>
                  {taskViews
                    .filter((view) => view.taskEditor)
                    .map((view) => (
                      <TaskEditorFields
                        key={view.modId}
                        panel={view}
                        projectId={draft.projectId}
                        task={editingTask}
                        collectors={collectors}
                      />
                    ))}
                </fieldset>
              )}
              {error && (
                <p className="task-board-error" role="alert">
                  {error}
                </p>
              )}
              {editingTask && (
                <p>Execute uses the saved task. Save any changes before executing.</p>
              )}
              <footer className="task-detail-actions">
                {editingTask && (
                  <button
                    className="task-execute"
                    disabled={
                      saving ||
                      !editingTask.assignedAgentId ||
                      ['done', 'cancelled', 'parked'].includes(editingTask.status)
                    }
                    type="button"
                    onClick={() => void executeTask()}
                  >
                    ▷ Execute
                  </button>
                )}
                <div className="task-editor-primary-actions">
                  {editingTask && (
                    <button
                      className="task-delete"
                      disabled={saving}
                      type="button"
                      onClick={() => void deleteTask()}
                    >
                      ⌫ Delete
                    </button>
                  )}
                  <button className="primary" disabled={saving} type="submit">
                    {saving ? 'Saving…' : editingTask ? 'Save changes' : 'Create task'}
                  </button>
                </div>
              </footer>
            </form>
            {editingTask ? (
              <TaskActivity
                key={editingTask.id}
                taskId={editingTask.id}
                revision={editingTask.updatedAt}
              />
            ) : (
              <div className="task-activity">
                <section aria-labelledby="new-task-documents">
                  <header className="task-activity-heading">
                    <h3 id="new-task-documents">Documents</h3>
                    <button
                      className="task-attach-button"
                      type="button"
                      disabled={saving}
                      onClick={() => documentInput.current?.click()}
                    >
                      ＋ Attach document
                    </button>
                  </header>
                  <input
                    ref={documentInput}
                    hidden
                    type="file"
                    multiple
                    aria-label="Attach document"
                    disabled={saving}
                    onChange={(event) => {
                      const files = Array.from(event.target.files ?? []);
                      event.target.value = '';
                      setEditor((current) =>
                        current
                          ? { ...current, files: [...(current.files ?? []), ...files] }
                          : current,
                      );
                    }}
                  />
                </section>
              </div>
            )}
            {Boolean(editor.files?.length) && (
              <ul className="task-document-list task-activity">
                {editor.files!.map((file, index) => (
                  <li key={index}>
                    <div>
                      <strong>{file.name}</strong>
                      <small>{new Intl.NumberFormat().format(file.size)} bytes</small>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove ${file.name}`}
                      disabled={saving}
                      onClick={() =>
                        setEditor((current) =>
                          current
                            ? { ...current, files: current.files?.filter((_, i) => i !== index) }
                            : current,
                        )
                      }
                    >
                      Remove<span className="sr-only"> {file.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </AccessibleModal>
        </div>
      )}
    </div>
  );
}
