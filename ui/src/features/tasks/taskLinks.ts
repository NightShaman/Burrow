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
function boardSegment(id: string) {
  return id === '.' || id === '..' ? `%20${id}` : encodeURIComponent(id);
}

export function taskApiPath(taskId: string) {
  return `/api/task-board/tasks/${boardSegment(taskId)}`;
}

export function projectApiPath(projectId: string) {
  return `/api/task-board/projects/${boardSegment(projectId)}`;
}
