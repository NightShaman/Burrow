const parameter = 'task';

export function taskHref(taskId: string) {
  return `/?${parameter}=${encodeURIComponent(taskId)}`;
}

export function taskIdFromLocation() {
  return new URLSearchParams(window.location.search).get(parameter);
}

export function clearTaskLink(taskId: string) {
  const url = new URL(window.location.href);
  if (url.searchParams.get(parameter) !== taskId) return;
  url.searchParams.delete(parameter);
  window.history.replaceState(window.history.state, '', url);
}

// Browsers collapse even percent-encoded dot segments. Core removes the space on decode.
export function taskApiPath(taskId: string) {
  const segment = taskId === '.' || taskId === '..' ? `%20${taskId}` : encodeURIComponent(taskId);
  return `/api/task-board/tasks/${segment}`;
}
