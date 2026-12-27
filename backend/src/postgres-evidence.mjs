import { initializeTraceRuntime } from './postgres-trace-store.mjs';
import { initializeSubagentRuntime } from './postgres-subagent-store.mjs';

// Only the runtime owner imports. Archive and CLI processes attach without DDL.
export async function mountEvidence(options) {
  const traces = await initializeTraceRuntime(options);
  try {
    const children = await initializeSubagentRuntime(options);
    return () => { children(); traces(); };
  } catch (error) {
    traces();
    throw error;
  }
}
