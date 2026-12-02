import type { Agent } from './types';

type WorkingSession = { agentId: string; sessionId: string };

/** Display only: this must never determine selected-session composer eligibility. */
export function agentRailActivity(
  agent: Pick<Agent, 'id' | 'enabled' | 'activity' | 'workingSessionIds'>,
  viewedSessionId: string,
  localRuns: WorkingSession[] = [],
) {
  if (agent.enabled === false) return agent.activity;
  const localSessions = localRuns
    .filter((run) => run.agentId === agent.id)
    .map((run) => run.sessionId);
  if (agent.activity !== 'Working' && localSessions.length === 0) return agent.activity;
  if (!viewedSessionId || localSessions.includes(viewedSessionId)) return 'Working';
  // Local runs cover this browser only. Do not use that partial list to infer
  // background-only activity when an older runtime omits complete provenance.
  const workingSessions = agent.activity === 'Working' ? agent.workingSessionIds : localSessions;
  return workingSessions?.length && !workingSessions.includes(viewedSessionId)
    ? 'Working · Background'
    : 'Working';
}
