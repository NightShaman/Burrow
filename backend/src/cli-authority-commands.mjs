import { occurrenceTraceRoot } from './restored-trace-path.mjs';
import { traceDatabase } from './postgres-trace-store.mjs';
import path from 'node:path';
import { withCliPostgres } from './cli-postgres.mjs';
import { latestTraceRun, summarizeTrace } from './trace-summary.mjs';
import { resolveRetentionConfig, resolveRuntimeTracePath } from './config.mjs';
import { runRetentionCleanup } from './retention.mjs';

export async function runCliTrace({ rootDir, args = {}, latest = latestTraceRun, summarize = summarizeTrace, ...options } = {}) {
  return withCliPostgres({ rootDir, args, ...options }, async ({ application, runtime, agent }) => {
    const dataRoot = runtime.runtimeState.dataRoot;
    const state = runtime.runtimeState;
    const sessionId = args.session_id || 'default';
    const agentId = agent.id;
    const current = resolveRuntimeTracePath({ ...state, agentId, sessionId });
    const conversations = application.stores.conversations;
    const rootFor = (runId,source) => occurrenceTraceRoot({traceRoot:current,state,agentId,sessionId,runId,source});
    let runId = args.run_id;
    let traceRoot;
    if (!runId && args.latest) {
      const newest = await latest({rootDir:current});
      runId = newest?.runId;
      // Flat legacy directories can contain several sessions. A directory
      // hit alone never authorizes selecting a retained run for this session.
      if (traceDatabase(current) && conversations.readArchiveRunSources) {
        const candidates = [];
        for (const layout of ['traces','cache/traces']) {
          const base = path.join(state.workspaceRoot,agentId,layout);
          for (const dir of [base,path.join(base,path.basename(current))]) {
            const db = traceDatabase(dir);
            if (!db) continue;
            for (const row of await db.directory(dir)) {
              if (!newest || row.mtimeMs>=newest.mtimeMs) candidates.push(row);
            }
          }
        }
        candidates.sort((a,b)=>b.mtimeMs-a.mtimeMs || b.name.localeCompare(a.name));
        for (let i=0; i<candidates.length; i+=16) {
          const page = candidates.slice(i,i+16);
          const runs = page.map(({name})=>({sessionId,runId:name}));
          const sources = await conversations.readArchiveRunSources({agentId,runs});
          const hit = page.find((row,index)=>rootFor(row.name,sources[index])===path.dirname(row.runDir));
          if (hit) {
            runId = hit.name;
            traceRoot = path.dirname(hit.runDir);
            break;
          }
        }
      }
    }
    if (!runId) throw new Error('--run-id is required unless --latest finds a trace');
    traceRoot ??= rootFor(runId,await conversations.readArchiveRunSource?.({agentId,sessionId,runId}));
    const summary = await summarize({ rootDir: traceRoot, agentDataRoot: dataRoot, runId, requestedSessionId: sessionId,
      taskStore: application.stores.tasks, conversationStore: application.stores.conversations, agentId: agent.id,
      includeToolOutput: Boolean(args.tool_output) });
    return { ...summary, latest: Boolean(args.latest), dataRoot, traceRoot };
  });
}

export async function runCliRetention({ rootDir, args = {}, cleanup = runRetentionCleanup, ...options } = {}) {
  // Operational audit requests counts only. Without an owner, inspect shared
  // trace usage only; never enumerate sessions or permit deletion in this mode.
  const optionalAgent = args.summary === true && !args.confirm;
  return withCliPostgres({ rootDir, args, ...options, optionalAgent }, async ({ application, runtime, agent }) => {
    const state = runtime.runtimeState;
    const retention = resolveRetentionConfig(runtime.loaded.config);
    if (!agent) {
      const { traceMaxAgeDays, traceMaxBytes } = retention;
      const { ok, dryRun, counts } = await cleanup({ dataRoot: state.sharedRoot, traceRoot: path.join(state.cacheRoot, 'traces'),
        retention: { traceMaxAgeDays, traceMaxBytes }, confirm: false });
      return { ok, dryRun, counts };
    }
    return cleanup({
      dataRoot: state.dataRoot,
      traceRoot: path.dirname(resolveRuntimeTracePath({ ...state, agentId: agent.id })),
      taskStore: application.stores.tasks, conversationStore: application.stores.conversations, agentId: agent.id,
      mcpAppStore: application.stores.mcpApps, retention, confirm: Boolean(args.confirm),
    });
  });
}
