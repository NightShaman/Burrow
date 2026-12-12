export function mountControl({
  root,
  taskBoard,
}: {
  root: HTMLElement;
  taskBoard: { taskHref: (taskId: string) => string; openTask: (taskId: string) => void };
}) {
  const link = document.createElement('a');
  link.href = taskBoard.taskHref('task / details');
  link.textContent = 'Open contributed card';
  link.onclick = (event) => {
    event.preventDefault();
    taskBoard.openTask('task / details');
  };
  root.append(link);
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
