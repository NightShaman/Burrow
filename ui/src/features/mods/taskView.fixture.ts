export function mountControl({
  root,
  taskBoard,
}: {
  root: HTMLElement;
  taskBoard: {
    taskHref: (taskId: string) => string;
    openTask: (taskId: string) => void;
    project?: { name: string } | null;
  };
}) {
  const link = document.createElement('a');
  link.href = taskBoard.taskHref('task / details');
  link.textContent = 'Open contributed card';
  link.onclick = (event) => {
    event.preventDefault();
    taskBoard.openTask('task / details');
  };
  root.append(link);
  if (taskBoard.project) root.append(`Inherited: ${taskBoard.project.name}`);
}

export function mountTaskEditor({
  root,
  api,
  task,
  projectId,
}: {
  root: HTMLElement;
  api: (path: string) => Promise<unknown>;
  task: { metadata: Record<string, unknown> } | null;
  projectId: string;
}) {
  const label = document.createElement('label');
  label.textContent = `Plan answer (${projectId})`;
  const input = document.createElement('input');
  const baseline = (task?.metadata.plan as { answer?: string } | undefined)?.answer ?? '';
  input.value = baseline;
  label.append(input);
  root.append(label);
  const ready = api('/editor-state').then(() => {});
  return {
    ready,
    collect() {
      if (!input.value.trim()) throw Error('Enter a plan answer.');
      if (input.value === baseline) return null;
      return { plan: { answer: input.value === 'clear' ? null : input.value } };
    },
    unmount: () => label.remove(),
  };
}

export function mountTaskBoardSelection({
  root,
  project,
  setEligibleTaskIds,
  setTaskBadge,
  clearSelection,
}: {
  root: HTMLElement;
  project: { id: string } | null;
  setEligibleTaskIds: (ids: string[]) => void;
  setTaskBadge: (ids: string[], label: string) => void;
  clearSelection: () => void;
}) {
  const action = document.createElement('button');
  action.textContent = 'Queue selection';
  root.append(action);
  const id = project?.id === 'project' ? 'task / details' : 'other-task';
  setEligibleTaskIds(project === null ? ['task / details', 'other-task'] : [id]);
  if (project === null) {
    const restrict = document.createElement('button');
    restrict.textContent = 'Restrict selection';
    restrict.onclick = () => setEligibleTaskIds(['other-task']);
    root.append(restrict);
  }
  let ids: readonly string[] = [];
  action.onclick = () => {
    setTaskBadge([...ids], 'Queued fixture');
    clearSelection();
  };
  return {
    update(selected: readonly string[]) {
      ids = selected;
      action.disabled = !ids.length;
    },
    unmount() {
      action.remove();
    },
  };
}
