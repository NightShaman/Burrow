// Numeric receipt metadata only. Never forward an arbitrary diagnostic payload.
export function minionOmissions(result) {
  const { omittedBlockers, omittedWarnings, diagnostics } = result ?? {};
  const omittedStderrLines = diagnostics?.omittedStderrLines;
  const positive = count => Number.isSafeInteger(count) && count > 0;
  return {
    ...(positive(omittedBlockers) ? { omittedBlockers } : {}),
    ...(positive(omittedWarnings) ? { omittedWarnings } : {}),
    ...(positive(omittedStderrLines) ? { diagnostics: { omittedStderrLines } } : {}),
  };
}
