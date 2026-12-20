import { api, jsonMutation } from '../../app/api';
import { secureUuid } from '../../app/secureUuid';

const path = '/api/mod-management/operations';
const storageKey = 'burrow.mods.pendingOperation';
let inMemory: string | null = null;
// Only retain a lookup key. Never replay a mutation after navigation or a lost response.
export function pendingOperation() {
  try {
    return sessionStorage.getItem(storageKey) ?? inMemory;
  } catch {
    return inMemory;
  }
}
function remember(id: string | null) {
  inMemory = id;
  try {
    if (id) sessionStorage.setItem(storageKey, id);
    else sessionStorage.removeItem(storageKey);
  } catch {
    /* Navigation still works when storage is blocked. */
  }
}

type Receipt = {
  operationId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  phase: string;
  completedSources: number;
  totalSources: number | null;
  currentModId: string | null;
  restartRequired: boolean;
  error: string | null;
};
const phases: Record<string, string> = {
  queued: 'Queued',
  checking: 'Checking sources',
  updates: 'Checking automatic updates',
  preparing: 'Preparing',
  downloading: 'Downloading',
  validating: 'Validating',
  installing: 'Installing',
  lifecycle: 'Applying changes',
  inventory: 'Updating catalog',
};
function progress(op: Receipt) {
  const detail =
    op.phase === 'checking' && op.totalSources != null
      ? `${op.completedSources} of ${op.totalSources}`
      : op.currentModId;
  return `${phases[op.phase] ?? 'Working'}${detail ? ` · ${detail}` : ''}…`;
}
function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}
export type ModRequest =
  | { kind: 'refresh' }
  | { kind: 'install'; modId: string }
  | { resume: string };
export async function followModOperation(
  request: ModRequest,
  signal: AbortSignal,
  report: (message: string) => void,
) {
  const operationId = 'resume' in request ? request.resume : secureUuid();
  let submit = !('resume' in request);
  let misses = 0;
  remember(operationId);
  report(submit ? 'Submitting…' : 'Checking operation status…');
  while (!signal.aborted) {
    let op: Receipt;
    try {
      const response = await api<{ operation: Receipt }>(
        submit ? path : `${path}/${encodeURIComponent(operationId)}`,
        submit ? jsonMutation('POST', { ...request, operationId }) : { signal },
      );
      op = response.operation;
      if (signal.aborted) return;
      if (
        op?.operationId !== operationId ||
        !['queued', 'running', 'succeeded', 'failed'].includes(op.status)
      ) {
        remember(null);
        return { unknown: true };
      }
    } catch (cause) {
      if (signal.aborted) return;
      const status = (cause as { status?: number })?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        if (submit) {
          remember(null);
          throw cause;
        }
        if (status !== 404 || misses >= 2) {
          remember(null);
          return { unknown: true };
        }
      }
      // A navigation can race admission. Retry reads only, backing off during outages.
      submit = false;
      report('Connection interrupted. Checking operation status again…');
      await delay(Math.min(1000 * 2 ** misses++, 10000), signal);
      continue;
    }
    submit = false;
    misses = 0;
    if (op.status === 'succeeded' || op.status === 'failed') {
      remember(null);
      return {
        restartRequired: op.restartRequired,
        error: op.status === 'failed' ? op.error || 'mod_management_failed' : null,
      };
    }
    report(progress(op));
    await delay(1000, signal);
  }
}
