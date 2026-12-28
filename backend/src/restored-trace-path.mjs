import path from 'node:path';
import { resolveRuntimeTracePath } from './config.mjs';
import { traceDatabase, traceScopeRoots, traceLocatorSuffix } from './postgres-trace-store.mjs';

// The occurrence comes from the scoped archive query or MCP invocation, not
// from the saved path. Only the installation prefix can change on restore.
export function restoredTracePath(state,{agentId,sessionId,runId,traceDir}) {
  if (!state || !agentId || !sessionId || typeof traceDir!=='string' || !path.isAbsolute(traceDir)
      || path.normalize(traceDir)!==traceDir || path.basename(traceDir)!==runId) return null;
  const current = resolveRuntimeTracePath({...state,agentId,sessionId,runId,testIsolation:false});
  const mounted = traceDatabase(current);
  if (!mounted) return traceDir;
  const session = path.basename(path.dirname(current));
  const agent = path.join(state.workspaceRoot,agentId);
  // Only match configured aliases registered against this pool and agent.
  for (const prefix of ['agent','legacy']) {
    const scope=`${prefix}:${agentId}`;
    for (const root of traceScopeRoots(mounted.pool,scope)) {
      for (const relative of [path.join(session,runId),runId]) {
        if (traceDir.endsWith(traceLocatorSuffix(root,scope,relative))) return path.join(root,relative);
      }
    }
  }
  const candidates = [current,resolveRuntimeTracePath({...state,agentId,sessionId,runId,testIsolation:true})];
  for (const layout of ['traces','cache/traces']) {
    candidates.push(path.join(agent,layout,session,runId),path.join(agent,layout,runId));
  }
  for (const candidate of candidates) {
    const root = candidate.startsWith(agent+path.sep) ? state.workspaceRoot : state.cacheRoot;
    if (traceDir.endsWith(path.sep+path.relative(root,candidate)) && traceDatabase(candidate)?.pool===mounted.pool && (!candidate.startsWith(agent+path.sep) || ['agent:'+agentId,'legacy:'+agentId].includes(traceDatabase(candidate).scope))) return candidate;
  }
  return null;
}

// Only consult locators from the already scoped conversation occurrence.
// Never use a saved absolute path as a filesystem fallback for these readers.
export function occurrenceTraceRoot({traceRoot,state,dataRoot,agentId,sessionId,runId,source}) {
  const db = traceDatabase(traceRoot);
  if (!db || !source || source.sessionId!==sessionId || (source.runId && source.runId!==runId)) return traceRoot;
  const saved = source.entries?.findLast(entry=>entry.runId===runId && entry.traceDir)?.traceDir
    || (source.evidence?.runId===runId && source.evidence.traceDir);
  if (!saved) return traceRoot;
  if (!state && dataRoot && path.basename(dataRoot)===agentId && ['traces','test-traces'].includes(db.scope)) {
    state = {cacheRoot:path.dirname(db.root),workspaceRoot:path.dirname(dataRoot)};
  }
  if (!state || !traceDatabase(resolveRuntimeTracePath({...state,agentId,sessionId}))) return traceRoot;
  const dir = restoredTracePath(state,{agentId,sessionId,runId,traceDir:saved});
  return dir && traceDatabase(dir)?.pool===db.pool ? path.dirname(dir) : traceRoot;
}
