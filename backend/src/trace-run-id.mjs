export function validTraceRunId(runId) {
  return typeof runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(runId);
}
