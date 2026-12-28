import { initializeTraceRuntime } from './postgres-trace-store.mjs';
import { initializeSubagentRuntime } from './postgres-subagent-store.mjs';

// Only the runtime owner imports. Archive and CLI processes attach without DDL.
export async function mountEvidence(options) {
  const traces = await initializeTraceRuntime(options);
  let children;
  try {
    children = await initializeSubagentRuntime(options);
    // CLI mutations (including retention) must not race child verification.
    if (!options.bindOnly && !options.roots) await options.pool.query(`INSERT INTO trace_imports(locator,counts)
      VALUES('@workspace-traces','{"version":164,"labels":true,"children":true}')
      ON CONFLICT(locator) DO UPDATE SET counts=excluded.counts`);
    return () => { children(); traces(); };
  } catch (error) {
    children?.();
    traces();
    throw error;
  }
}
