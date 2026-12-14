import { it, expect } from 'vitest';
import { minionOutcome } from './minionOutcome';
it('discloses reported omissions without changing status or inferring completeness', () => {
  expect(
    minionOutcome('done', {
      omittedWarnings: 2,
      omittedBlockers: 1,
      diagnostics: { omittedStderrLines: 3 },
    }),
  ).toEqual({
    label: undefined,
    reason: 'Omitted blockers: 1, warnings: 2, oversized stderr lines: 3',
  });
  expect(minionOutcome('done', { omittedWarnings: -1 }).reason).toBeUndefined();
});
