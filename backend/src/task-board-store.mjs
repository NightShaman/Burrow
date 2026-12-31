export const TASK_STATUSES = Object.freeze(['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled', 'parked']);
export const TASK_PRIORITIES = Object.freeze(['critical', 'high', 'normal', 'low']);

export const validBoardId = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,96}$/.test(value);

// Compatibility export only; persistence requires the PostgreSQL store.
export class TaskBoardStore {
  constructor() { throw new Error('postgres_required'); }
}
