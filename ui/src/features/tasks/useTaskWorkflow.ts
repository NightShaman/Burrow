import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type SetStateAction,
} from 'react';
import { api, jsonMutation } from '../../app/api';
import type { TaskMetadataPatch } from '../mods/TaskEditorFields';
import { useConfirm } from '../../app/ConfirmDialog';
import { uploadTaskDocument } from './TaskActivity';
import {
  taskDraft,
  reconcileEditor,
  reconcileSavedDraft,
  type BoardTask,
  type Project,
  type TaskDraft,
  type TaskEditorState,
} from './taskDomain';

const prerequisiteErrors: Record<string, string> = {
  task_prerequisite_cycle: 'Choose a prerequisite that does not depend on this task.',
  task_prerequisite_not_in_project:
    'Choose an existing prerequisite in the same project, or select None.',
};

/** Owns board IO and task-opening continuations together. Polling updates the board only;
 * editor reconciliation remains exclusive to the owning save/execute continuation. */
export function useTaskWorkflow(
  onDispatch?: (sessionId: string, agentId: string) => void,
  collectModFields?: () => TaskMetadataPatch | undefined,
  onArchived?: (id: string) => void,
) {
  const confirm = useConfirm();
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<BoardTask[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  // Each opening owns its continuations, even when the same record is reopened.
  const [editor, storeEditor] = useState<TaskEditorState | null>(null);
  const editorRef = useRef<TaskEditorState | null>(null);
  const lookup = useRef<AbortController | null>(null);
  const setEditor = useCallback((action: SetStateAction<TaskEditorState | null>) => {
    const next = typeof action === 'function' ? action(editorRef.current) : action;
    if (typeof action !== 'function') {
      lookup.current?.abort();
      setError('');
    }
    editorRef.current = next ? { ...next, owner: next.owner ?? Symbol('task editor') } : null;
    storeEditor(editorRef.current);
  }, []);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<Set<symbol>>(new Set());
  const saving = pending.has(editor?.owner as symbol);
  const setSaving = (owner: symbol, value: boolean) =>
    setPending((current) => {
      const next = new Set(current);
      if (value) next.add(owner);
      else next.delete(owner);
      return next;
    });
  const [error, setError] = useState('');
  const documentInput = useRef<HTMLInputElement>(null);

  const cancelTaskLookup = useCallback(() => lookup.current?.abort(), []);
  useEffect(() => cancelTaskLookup, [cancelTaskLookup]);

  // Task links can originate outside the board's cached list. Read a fresh native record.
  const openTask = useCallback(
    (taskId: string) => {
      if (typeof taskId !== 'string' || !taskId || editorRef.current) return;
      cancelTaskLookup();
      const request = (lookup.current = new AbortController());
      setError('');
      const unavailable =
        'This task is not on the current board. It may have been archived or deleted.';
      if (taskId === '.' || taskId === '..') {
        setError(unavailable);
        return;
      }
      void api<{ task: BoardTask }>(`/api/task-board/tasks/${encodeURIComponent(taskId)}`, {
        signal: request.signal,
      })
        .then(({ task }) => {
          if (request.signal.aborted) return;
          if (task?.id === taskId && !task.archived) setEditor({ mode: 'edit', task });
          else if (task?.id === taskId && task.archived && onArchived) onArchived(task.id);
          else setError(unavailable);
        })
        .catch((error: { status?: number }) => {
          if (!request.signal.aborted)
            setError(
              error?.status === 404
                ? unavailable
                : 'Could not open this task. Try opening it again.',
            );
        });
    },
    [cancelTaskLookup, setEditor, onArchived],
  );

  async function loadBoard() {
    setLoading(true);
    setError('');
    try {
      const [projectResult, taskResult] = await Promise.all([
        api<{ projects: Project[] }>('/api/task-board/projects'),
        api<{ tasks: BoardTask[] }>('/api/task-board/tasks'),
      ]);
      setProjects(projectResult.projects);
      setTasks(taskResult.tasks);
    } catch (loadError) {
      setError(`Could not load the task board: ${(loadError as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadBoard();
  }, []);
  // The archive boundary can pass while the board is open; the server owns it.
  useEffect(() => {
    const abort = new AbortController();
    const timer = window.setInterval(() => {
      void api<{ tasks: BoardTask[] }>('/api/task-board/tasks', { signal: abort.signal })
        .then((result) => {
          if (!abort.signal.aborted) setTasks(result.tasks);
        })
        .catch(() => {});
    }, 60_000);
    return () => {
      abort.abort();
      window.clearInterval(timer);
    };
  }, []);

  const editingTask = editor?.mode === 'edit' ? editor.task : null;

  const draft =
    editor?.draft ??
    taskDraft(editingTask ?? undefined, selectedProjectId || projects[0]?.id || '');
  const changeDraft = (key: keyof TaskDraft, value: string) =>
    setEditor((current) =>
      current
        ? {
            ...current,
            draft: {
              ...(current.draft ??
                taskDraft(
                  current.mode === 'edit' ? current.task : undefined,
                  selectedProjectId || projects[0]?.id || '',
                )),
              [key]:
                key === 'assignedAgentId' || key === 'prerequisiteTaskId' ? value || null : value,
              ...(key === 'projectId' && current.mode === 'create'
                ? { prerequisiteTaskId: null }
                : {}),
            },
          }
        : current,
    );

  async function saveTask(event: FormEvent<HTMLFormElement>) {
    const owner = editorRef.current?.owner;
    if (!owner) return;
    const owns = () => editorRef.current?.owner === owner;
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const projectId = String(form.get('projectId') ?? '');
    if (!projectId) {
      setError('Choose a project before saving the task.');
      return;
    }
    if (pending.has(owner)) return;
    let metadataPatch: TaskMetadataPatch | undefined;
    try {
      metadataPatch = collectModFields?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not read Mod task fields.');
      return;
    }
    const payload = {
      projectId,
      ...(metadataPatch && (editingTask ? { metadataPatch } : { metadata: metadataPatch })),
      title: String(form.get('title') ?? ''),
      description: String(form.get('description') ?? ''),
      status: String(form.get('status') ?? 'todo'),
      priority: String(form.get('priority') ?? 'normal'),
      assignedAgentId: draft.assignedAgentId,
      // An unchanged edit must not overwrite a dependency updated elsewhere.
      ...(editingTask && draft.prerequisiteTaskId === (editingTask.prerequisiteTaskId ?? null)
        ? {}
        : { prerequisiteTaskId: draft.prerequisiteTaskId }),
    };
    const submittedDraft = editorRef.current?.draft;
    const files = [...(editorRef.current?.files ?? [])];
    setSaving(owner, true);
    setError('');
    let savedTask: BoardTask | null = null;
    try {
      if (editingTask) {
        const result = await api<{ task: BoardTask }>(
          `/api/task-board/tasks/${encodeURIComponent(editingTask.id)}`,
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          },
        );
        savedTask = result.task;
        const projectChanged = result.task.projectId !== editingTask.projectId;
        setTasks((current) =>
          current.map((task) => {
            if (task.id === result.task.id) return result.task;
            // A successful transfer atomically clears incoming cross-project links.
            if (
              projectChanged &&
              task.prerequisiteTaskId === result.task.id &&
              task.projectId !== result.task.projectId
            ) {
              return { ...task, prerequisiteTaskId: null };
            }
            return task;
          }),
        );
      } else {
        const result = await api<{ task: BoardTask }>('/api/task-board/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        savedTask = result.task;
        setTasks((current) => [result.task, ...current]);
      }
      while (files.length) {
        await uploadTaskDocument(savedTask!.id, files[0]);
        files.shift();
      }
      if (owns()) {
        if (editorRef.current?.draft === submittedDraft) setEditor(null);
        else
          setEditor((current) =>
            current && savedTask
              ? reconcileSavedDraft(current, savedTask, submittedDraft, files)
              : current,
          );
      }
    } catch (saveError) {
      if (owns() && savedTask) {
        const persistedTask = savedTask;
        setEditor((current) =>
          current ? reconcileSavedDraft(current, persistedTask, submittedDraft, files) : current,
        );
      }
      if (owns()) {
        const { code, message } = saveError as Error & { code?: string };
        const detail =
          !savedTask && code && Object.hasOwn(prerequisiteErrors, code)
            ? prerequisiteErrors[code]
            : message;
        setError(
          `${savedTask ? 'Task saved, but a document could not be attached. Save changes to retry remaining documents' : 'Could not save the task'}: ${detail}`,
        );
      }
    } finally {
      setSaving(owner, false);
    }
  }

  async function deleteTask() {
    const owner = editorRef.current?.owner;
    if (!owner) return;
    const owns = () => editorRef.current?.owner === owner;
    if (
      !editingTask ||
      !(await confirm({
        title: 'Delete task?',
        message: `Delete “${editingTask.title}”?`,
        confirmLabel: 'Delete task',
        tone: 'danger',
      }))
    )
      return;
    if (!owns()) return;
    setSaving(owner, true);
    setError('');
    try {
      await api(`/api/task-board/tasks/${encodeURIComponent(editingTask.id)}`, {
        method: 'DELETE',
      });
      setTasks((current) =>
        current
          .filter((task) => task.id !== editingTask.id)
          .map((task) =>
            task.prerequisiteTaskId === editingTask.id
              ? { ...task, prerequisiteTaskId: null }
              : task,
          ),
      );
      if (owns()) setEditor(null);
    } catch (deleteError) {
      owns() && setError(`Could not delete the task: ${(deleteError as Error).message}`);
    } finally {
      setSaving(owner, false);
    }
  }

  async function executeTask() {
    const owner = editorRef.current?.owner;
    if (!owner) return;
    const owns = () => editorRef.current?.owner === owner;
    if (!editingTask) return;
    let modFieldsChanged = false;
    try {
      modFieldsChanged = Boolean(collectModFields?.());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not read Mod task fields.');
      return;
    }
    if (modFieldsChanged || JSON.stringify(draft) !== JSON.stringify(taskDraft(editingTask))) {
      setError(
        'Save changes before executing. Execute uses the saved task, not the unsaved draft.',
      );
      return;
    }
    setSaving(owner, true);
    setError('');
    try {
      const result = await api<{
        task: BoardTask;
        execution?: { runId?: string; agentId?: string; sessionId?: string };
      }>(
        `/api/task-board/tasks/${encodeURIComponent(editingTask.id)}/execute`,
        jsonMutation('POST'),
      );
      setTasks((current) =>
        current.map((task) => (task.id === result.task.id ? result.task : task)),
      );
      if (owns()) setEditor((current) => reconcileEditor(current, result.task));
      if (owns() && result.execution?.sessionId && result.execution.agentId)
        onDispatch?.(result.execution.sessionId, result.execution.agentId);
    } catch (executeError) {
      owns() && setError(`Could not execute the task: ${(executeError as Error).message}`);
    } finally {
      setSaving(owner, false);
    }
  }

  return {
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
  };
}
