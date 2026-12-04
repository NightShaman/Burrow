import { resourceBytes } from './request-resource-budgets.mjs';

// Browser allocation/work budgets, independent of server attachment/model policy.
export const CLIENT_BUDGET_DEFAULTS = Object.freeze({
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
});

export function clientBudgets(env = process.env) {
  return Object.fromEntries(Object.entries(CLIENT_BUDGET_DEFAULTS).map(([key, fallback]) => {
    const envKey = `BURROW_CLIENT_${key.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase()}`;
    try {
      const value = resourceBytes(env[envKey], fallback);
      if (key.endsWith('DeadlineMs') && value > 2_147_483_647) throw new Error('invalid_resource_budget');
      return [key, value];
    } catch {
      // Invalid deployment tuning falls back per field; never echo environment values.
      return [key, fallback];
    }
  }));
}
