import path from 'node:path';
import { withCliPostgres } from './cli-postgres.mjs';
import { latestTraceRun, summarizeTrace } from './trace-summary.mjs';
import { resolveRetentionConfig, resolveRuntimeTracePath } from './config.mjs';
import { runRetentionCleanup } from './retention.mjs';

export async function runCliTrace({ rootDir, args = {}, latest = latestTraceRun, summarize = summarizeTrace, ...options } = {}) {
  return withCliPostgres({ rootDir, args, ...options }, async ({ application, runtime, agent }) => {
    const dataRoot = runtime.runtimeState.dataRoot;
    const traceRoot = resolveRuntimeTracePath({ ...runtime.runtimeState, agentId: agent.id, sessionId: args.session_id || 'default' });
    const latestRun = args.latest ? await latest({ rootDir: traceRoot }) : null;
    const runId = args.run_id || latestRun?.runId;
    if (!runId) throw new Error('--run-id is required unless --latest finds a trace');
    const summary = await summarize({ rootDir: traceRoot, agentDataRoot: dataRoot, runId, requestedSessionId: args.session_id || 'default',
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
