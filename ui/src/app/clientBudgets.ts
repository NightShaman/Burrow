/**
 * Browser-side defensive limits, not server policy. Values are defaults so an
 * runtime supplies normal deployment tuning via /api/client-budgets at startup.
 * Legacy custom pages may still inject window.__BURROW_CLIENT_BUDGETS__.
 * Invalid/non-positive overrides are ignored; deadlines also respect the signed
 * 32-bit timer maximum. Older backends retain defaults.
 *
 * Attachment caps bound a single read and aggregate preview memory. Conversation
 * limits bound localStorage parse/stringify work and avoid one session monopolizing
 * storage. Archive caps bound restored session-list payload work. The 30s request
 * deadline is a recovery bound for ordinary JSON/body parsing; chat streams are
 * exempt because their duration is user-driven. Session resets have a separate
 * 120s deadline to allow long transcripts to be archived atomically.
 * Defaults account for base64 expansion (~4/3) plus UTF-16 preview strings:
 * a 16 MiB batch can occupy ~43 MiB before decoded image surfaces. Eight files
 * bound simultaneous FileReader work. The 8 MiB serialized cache budget counts
 * metadata too; it is best-effort (browser quotas vary), with newest-first eviction.
 * 24 entries / 500 turns bound retained object counts independently of text size.
 * 256 KiB per turn prevents one restored message monopolizing parsing/render work.
 * These are operator-overridable browser resource budgets, not content policy.
 */
export type BudgetName =
  | 'attachmentFileBytes'
  | 'attachmentBatchBytes'
  | 'attachmentCount'
  | 'conversationCacheEntries'
  | 'conversationCacheTurnsPerEntry'
  | 'conversationCacheTextBytesPerTurn'
  | 'conversationCacheTotalTextBytes'
  | 'archiveSessionCacheEntries'
  | 'archiveSessionRowsPerQuery'
  | 'requestDeadlineMs'
  | 'sessionResetDeadlineMs';
type BudgetOverrides = Partial<Record<BudgetName, number>>;
declare global {
  interface Window {
    __BURROW_CLIENT_BUDGETS__?: unknown;
  }
}
const defaults: Record<BudgetName, number> = {
  attachmentFileBytes: 8 * 1024 * 1024,
  attachmentBatchBytes: 16 * 1024 * 1024,
  attachmentCount: 8,
  conversationCacheEntries: 24,
  conversationCacheTurnsPerEntry: 500,
  conversationCacheTextBytesPerTurn: 256 * 1024,
  conversationCacheTotalTextBytes: 8 * 1024 * 1024,
  archiveSessionCacheEntries: 12,
  archiveSessionRowsPerQuery: 500,
  requestDeadlineMs: 30_000,
  sessionResetDeadlineMs: 120_000,
};
// Browser timers overflow above this inclusive signed 32-bit delay.
const maxTimerDelayMs = 2_147_483_647;
function configuredBudgets(candidate: unknown): BudgetOverrides {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return {};
  return Object.fromEntries(
    Object.entries(candidate as Record<string, unknown>).filter(
      ([key, value]) =>
        Object.prototype.hasOwnProperty.call(defaults, key) &&
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        (!(key === 'requestDeadlineMs' || key === 'sessionResetDeadlineMs') ||
          value <= maxTimerDelayMs),
    ),
  ) as BudgetOverrides;
}
export let clientBudgets: Readonly<Record<BudgetName, number>> = Object.freeze({
  ...defaults,
  ...configuredBudgets(typeof window === 'undefined' ? null : window.__BURROW_CLIENT_BUDGETS__),
});
/** Apply the normal runtime-supplied browser contract before mounting consumers.
 * Server values win over legacy custom-page overrides; unknown/invalid values
 * never weaken the defensive defaults. Imports observe the new frozen snapshot.
 */
export function applyClientBudgets(candidate: unknown) {
  clientBudgets = Object.freeze({ ...clientBudgets, ...configuredBudgets(candidate) });
}
export function isWithinAttachmentBudget(fileSizes: number[], candidateBytes: number) {
  return (
    Number.isFinite(candidateBytes) &&
    candidateBytes >= 0 &&
    candidateBytes <= clientBudgets.attachmentFileBytes &&
    fileSizes.length < clientBudgets.attachmentCount &&
    fileSizes.reduce((sum, value) => sum + value, 0) + candidateBytes <=
      clientBudgets.attachmentBatchBytes
  );
}
