import type { PersistentRun } from '../../app/api';

type RunAddress = { runId: string; agentId: string; sessionId: string };
export type PersistentActivity = RunAddress & { persistent: PersistentRun; cancelling?: boolean };

export function isPersistentRun(value: unknown): value is PersistentRun {
  const run = value as Partial<PersistentRun> | null | undefined;
  return Boolean(
    run &&
      typeof run.startedAt === 'string' &&
      Number.isFinite(Date.parse(run.startedAt)) &&
      typeof run.deadline === 'string' &&
      Date.parse(run.deadline) > Date.parse(run.startedAt) &&
      typeof run.hours === 'number' &&
      Number.isInteger(run.hours) &&
      run.hours > 0 &&
      Array.isArray(run.extensions),
  );
}
