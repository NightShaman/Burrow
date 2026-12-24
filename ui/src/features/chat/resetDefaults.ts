import { api } from '../../app/api';
import { secureUuid } from '../../app/secureUuid';
import { clientBudgets } from '../../app/clientBudgets';

export async function resetDefaults(apply: (ids: string[]) => Promise<void>) {
  const groups = {
    reset: [] as string[],
    busy: [] as string[],
    empty: [] as string[],
    failed: [] as string[],
  };
  type Result = { agentId: string; status: keyof typeof groups };
  const unknown =
    'Reset results could not be confirmed. Check default sessions before trying again.';
  try {
    const response = await api<{ ok: boolean; results: Result[] }>(
      '/api/sessions/reset-defaults',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operationId: secureUuid() }),
      },
      { deadlineMs: clientBudgets.sessionResetDeadlineMs },
    );
    if (response.ok !== true || !Array.isArray(response.results)) return unknown;
    for (const { agentId, status } of response.results) {
      if (typeof agentId !== 'string' || !agentId || !Object.hasOwn(groups, status)) return unknown;
      groups[status].push(agentId);
    }
  } catch {
    return unknown;
  }
  const { reset, failed } = groups;
  const errors: string[] = [];
  if (failed.length) errors.push(`Default session reset failed for: ${failed.join(', ')}.`);
  try {
    if (reset.length) await apply(reset);
  } catch {
    errors.push('Could not refresh the chat. Reload to see current history.');
  }
  return errors.join(' ');
}
