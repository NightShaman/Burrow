import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientBudgets, isWithinAttachmentBudget } from './clientBudgets';

describe('client budgets', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  it('keeps attachment admission within file, count, and aggregate bounds', () => {
    expect(isWithinAttachmentBudget([8 * 1024 * 1024], 8 * 1024 * 1024)).toBe(true);
    expect(isWithinAttachmentBudget([8 * 1024 * 1024, 8 * 1024 * 1024], 1)).toBe(false);
    expect(isWithinAttachmentBudget(Array(8).fill(1), 1)).toBe(false);
  });
  it('accepts only positive safe-integer deployment overrides', async () => {
    vi.stubGlobal('window', {
      __BURROW_CLIENT_BUDGETS__: {
        requestDeadlineMs: 1234,
        sessionResetDeadlineMs: 4567,
        attachmentCount: 0,
        unexpected: 4,
      },
    });
    const module = await import('./clientBudgets');
    expect(module.clientBudgets.requestDeadlineMs).toBe(1234);
    expect(module.clientBudgets.sessionResetDeadlineMs).toBe(4567);
    expect(module.clientBudgets.attachmentCount).toBe(clientBudgets.attachmentCount);
    expect(Object.isFrozen(module.clientBudgets)).toBe(true);
  });
});

// Both configuration paths share validation, including before the startup gate's timer.
describe.each(['legacy', 'runtime'] as const)('%s timer budget boundaries', (path) => {
  it.each([1, 2_147_483_647])('accepts timer-safe delay %s for both keys', async (value) => {
    const overrides = { requestDeadlineMs: value, sessionResetDeadlineMs: value };
    vi.resetModules();
    vi.stubGlobal('window', path === 'legacy' ? { __BURROW_CLIENT_BUDGETS__: overrides } : {});
    const module = await import('./clientBudgets');
    if (path === 'runtime') module.applyClientBudgets(overrides);
    expect(module.clientBudgets.requestDeadlineMs).toBe(value);
    expect(module.clientBudgets.sessionResetDeadlineMs).toBe(value);
    expect(Object.isFrozen(module.clientBudgets)).toBe(true);
  });
  it.each([2_147_483_648, Number.MAX_SAFE_INTEGER, 0, -1, 1.5, Infinity, NaN, '1000'])(
    'rejects invalid timer delay %s without restricting non-timer safe integers',
    async (value) => {
      vi.resetModules();
      const overrides = {
        requestDeadlineMs: value,
        sessionResetDeadlineMs: value,
        attachmentFileBytes: Number.MAX_SAFE_INTEGER,
        conversationCacheEntries: Number.MAX_SAFE_INTEGER,
      };
      vi.stubGlobal('window', path === 'legacy' ? { __BURROW_CLIENT_BUDGETS__: overrides } : {});
      const module = await import('./clientBudgets');
      if (path === 'runtime') module.applyClientBudgets(overrides);
      expect(module.clientBudgets.requestDeadlineMs).toBe(30_000);
      expect(module.clientBudgets.sessionResetDeadlineMs).toBe(120_000);
      expect(module.clientBudgets.attachmentFileBytes).toBe(Number.MAX_SAFE_INTEGER);
      expect(module.clientBudgets.conversationCacheEntries).toBe(Number.MAX_SAFE_INTEGER);
    },
  );
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
});
