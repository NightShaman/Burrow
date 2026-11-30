import { projectSubagentTree } from './subagent-projection.mjs';

const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;

function sameKnown(left, right) {
  return !left || !right || left === right;
}

function scopeRows(row = {}) {
  const recorded = Array.isArray(row.executionScopes) ? row.executionScopes : [];
  const scopes = recorded.map(scope => ({
    sessionId: text(scope?.sessionId),
    runId: text(scope?.runId),
  })).filter(scope => scope.sessionId);
  if (row.executionSessionId && !scopes.some(scope => scope.sessionId === text(row.executionSessionId) && sameKnown(scope.runId, text(row.executionRunId)))) {
    scopes.unshift({ sessionId: text(row.executionSessionId), runId: text(row.executionRunId) });
  }
  return scopes;
}

/**
 * Projects subagents belonging to a workflow follow-through execution chain.
 * A row scope identifies an isolated execution session/run; only nodes whose
 * saved parent chain reaches that exact scope are returned. Unknown IDs remain
 * permissive for legacy records, but two known IDs never match by accident.
 */
export function projectFollowThroughSubagents({ row = {}, records = [], agentId = null, activeSessions = [] } = {}) {
  const scopes = scopeRows(row);
  if (!scopes.length) return [];

  const projected = projectSubagentTree(records, { agentId, activeSessions });
  const bySession = new Map();
  for (const node of projected) {
    if (!node.sessionId) continue;
    if (!bySession.has(node.sessionId)) bySession.set(node.sessionId, []);
    bySession.get(node.sessionId).push(node);
  }

  const parentOf = node => (bySession.get(node.parentSessionId) || []).find(parent =>
    sameKnown(node.parentRunId, parent.runId)
    && sameKnown(node.rootSessionId, parent.rootSessionId)
    && sameKnown(node.rootRunId, parent.rootRunId));

  const belongsTo = (node, scope) => {
    if (node.rootSessionId && node.rootSessionId !== scope.sessionId) return false;
    if (scope.runId && node.rootRunId && node.rootRunId !== scope.runId) return false;
    let current = node;
    const visited = new Set();
    while (current && !visited.has(current)) {
      visited.add(current);
      if (current.parentSessionId === scope.sessionId
        && sameKnown(current.parentRunId, scope.runId)
        && (!current.rootSessionId || current.rootSessionId === scope.sessionId)
        && (!scope.runId || !current.rootRunId || current.rootRunId === scope.runId)) return true;
      current = parentOf(current);
    }
    // An explicit exact root marker survives retention of an intermediate
    // parent. Do not pretend that missing parent was the root itself.
    return node.rootSessionId === scope.sessionId && Boolean(scope.runId)
      && node.rootRunId === scope.runId && node.parentSessionId !== scope.sessionId;
  };

  const selected = new Set(projected.filter(node => scopes.some(scope => belongsTo(node, scope))));
  return projected.filter(node => selected.has(node));
}

