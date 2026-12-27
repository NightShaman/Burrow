import { ConfirmProvider } from '../../app/ConfirmDialog';
import { act, render, screen, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AccountStatus,
  AccountStatusV2,
  accountUsageStatus,
  type AccountUsageCard,
} from './AccountStatus';
import { api } from '../../app/api';
import type { SavedProvider } from '../../app/types';
vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it.each([false, true])('FE010 rendered Anthropic API-key vs OAuth configured=%s', async (oauth) => {
  vi.mocked(api).mockResolvedValue({ usage: { windows: [] } });
  const provider: SavedProvider = {
    id: 'anthropic',
    provider: 'Anthropic',
    apiType: 'anthropic-messages',
    url: 'https://example.invalid',
    apiKey: '',
    models: [],
    apiKeyConfigured: true,
    oauthConfigured: oauth,
  };
  render(
    <ConfirmProvider>
      <AccountStatus providers={[provider]} />
    </ConfirmProvider>,
  );
  if (oauth) {
    await waitFor(() => expect(screen.getByText('Unknown')).toBeTruthy());
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual([
      '/api/anthropic/oauth/usage?connectionId=anthropic',
    ]);
  } else {
    expect(screen.getByText('No Anthropic or OpenAI OAuth connections yet.')).toBeTruthy();
    expect(api).not.toHaveBeenCalled();
  }
});

it('renders cards without drag handles or reorder controls', async () => {
  vi.mocked(api).mockResolvedValue({ usage: { windows: [] } });
  const providers: SavedProvider[] = ['First', 'Second'].map((name) => ({
    id: name,
    provider: 'Anthropic',
    name,
    apiType: 'anthropic-messages',
    url: 'https://example.invalid',
    apiKey: '',
    models: [],
    oauthConfigured: true,
  }));
  const { container } = render(
    <ConfirmProvider>
      <AccountStatus providers={providers} />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(screen.getAllByText('Unknown')).toHaveLength(2));
  expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
  expect(container.querySelectorAll('article.account-card:not([draggable])')).toHaveLength(2);
});

it('shows a completed account without waiting for a slow peer and retains usage on remount', async () => {
  const providers: SavedProvider[] = ['fast-independent', 'slow-independent'].map((id) => ({
    id,
    provider: 'OpenAI',
    apiType: 'openai-responses',
    url: 'https://openai.com',
    apiKey: '',
    models: [],
    oauthConfigured: true,
  }));
  let finishSlow!: (value: unknown) => void;
  vi.mocked(api).mockImplementation((path) =>
    path.includes('/reset-credits')
      ? (Promise.resolve({ ok: false }) as ReturnType<typeof api>)
      : path.includes('slow-independent')
        ? (new Promise((resolve) => {
            finishSlow = resolve;
          }) as ReturnType<typeof api>)
        : (Promise.resolve({
            usage: {
              windows: [{ key: 'primary', label: 'Primary', usedPercent: 20, resetAt: null }],
            },
          }) as ReturnType<typeof api>),
  );
  const first = render(
    <ConfirmProvider>
      <AccountStatus providers={providers} />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(screen.getByText('80%')).toBeTruthy());
  expect(screen.getByText('Checking')).toBeTruthy();
  finishSlow({ usage: { windows: [] } });
  await waitFor(() => expect(screen.getAllByText('Unknown')).toHaveLength(2));
  first.unmount();
  vi.mocked(api).mockImplementation(() => new Promise(() => {}));
  render(
    <ConfirmProvider>
      <AccountStatus providers={providers} />
    </ConfirmProvider>,
  );
  expect(screen.getByText('80%')).toBeTruthy();
  expect(screen.queryByText('Loading usage')).toBeNull();
});

it('uses the same successful status label for both vendors and preserves unknown/limited Anthropic usage', () => {
  const base: AccountUsageCard = {
    sample: { ageMs: 0, receivedAt: performance.now() },
    id: 'status',
    name: 'Anthropic',
    vendor: 'Anthropic',
    plan: null,
    state: 'ready',
    bars: [{ key: 'five_hour', label: 'Five Hour', remainingPercent: 50, resetAt: null }],
  };
  expect(accountUsageStatus(base)).toEqual({ label: 'Available', tone: 'active' });
  expect(
    accountUsageStatus({
      ...base,
      vendor: 'OpenAI',
      clock: { serverMs: Date.now(), receivedAt: performance.now() },
      accountStatus: {
        status: 'available',
        label: 'Active',
        reason: 'usage',
        scope: 'account',
        resetAt: null,
        checkedAt: new Date().toISOString(),
      },
    }),
  ).toMatchObject({ label: 'Available', tone: 'active' });
  expect(accountUsageStatus({ ...base, bars: [] })).toEqual({ label: 'Unknown', tone: 'paused' });
  expect(accountUsageStatus({ ...base, bars: [{ ...base.bars[0], remainingPercent: 0 }] })).toEqual(
    { label: 'Limit Exceeded', tone: 'quota-exceeded' },
  );
});

it('keeps only the Anthropic subtitle and hides unknown reset balances', async () => {
  vi.mocked(api).mockResolvedValue({ usage: { windows: [] } });
  const providers: SavedProvider[] = [
    {
      id: 'subtitle-anthropic',
      provider: 'Ant-Goblin',
      apiType: 'anthropic-messages',
      url: '',
      apiKey: '',
      models: [],
      oauthConfigured: true,
    },
    {
      id: 'subtitle-openai',
      provider: 'Rob Pro',
      apiType: 'openai-responses',
      url: 'https://openai.com',
      apiKey: '',
      models: [],
      oauthConfigured: true,
    },
  ];
  const { container } = render(
    <ConfirmProvider>
      <AccountStatus providers={providers} />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(screen.getAllByText('Unknown')).toHaveLength(2));
  expect(container.querySelectorAll('.account-top small')).toHaveLength(1);
  expect(container.querySelector('.account-top small')?.textContent).toBe('Anthropic');
  expect(container.querySelector('.account-resets')).toBeNull();
  expect(container.querySelectorAll('.account-stack > .account-card')).toHaveLength(2);
});

it('groups V2 accounts without cards and keeps reset controls with their accounts', async () => {
  vi.mocked(api).mockImplementation(async (_path, _init, options) => {
    const fetchedAt = new Date().toISOString();
    options?.onResponse?.(new Response(null, { headers: { date: new Date().toUTCString() } }));
    const fullResets = { availableCount: 1, nearestExpiresAt: null };
    return {
      ok: true,
      fetchedAt,
      credits: { ...fullResets, available: [{ id: 'credit', expiresAt: null }] },
      usage: { windows: [], fullResets },
    };
  });
  const providers: SavedProvider[] = [
    'anthropic-messages',
    'openai-responses',
    'anthropic-messages',
    'antigravity',
  ].map((apiType, i) => ({
    id: `v2-${i}`,
    provider: `Test ${i}`,
    apiType: apiType as SavedProvider['apiType'],
    url: 'https://example.invalid',
    apiKey: '',
    models: [],
    oauthConfigured: true,
  }));
  const { container } = render(
    <ConfirmProvider>
      <AccountStatusV2 providers={providers} />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(screen.getAllByText('No usage windows reported.')).toHaveLength(5));
  expect(container.querySelector('.account-card')).toBeNull();
  expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([
    'OpenAI',
    'Anthropic',
    'Antigravity',
  ]);
  expect(screen.getByRole('region', { name: 'Anthropic' }).querySelectorAll('button')).toHaveLength(
    2,
  );
  expect(screen.getByRole('region', { name: 'OpenAI' }).querySelectorAll('button')).toHaveLength(1);
});

it.each([AccountStatus, AccountStatusV2])(
  '%s collapses and restores both reset rows as balances change',
  async (Panel) => {
    vi.useFakeTimers();
    try {
      const providers: SavedProvider[] = ['openai-responses', 'anthropic-messages'].map(
        (apiType) => ({
          id: `reset-${Panel.name}-${apiType}`,
          provider: apiType,
          apiType: apiType as SavedProvider['apiType'],
          url: 'https://example.invalid',
          apiKey: '',
          models: [],
          oauthConfigured: true,
        }),
      );
      let availableCount = 0;
      vi.mocked(api).mockImplementation(async (_path, _init, options) => {
        const fetchedAt = new Date().toISOString();
        options?.onResponse?.(new Response(null, { headers: { date: new Date().toUTCString() } }));
        const resets = { availableCount, nearestExpiresAt: null };
        return {
          ok: true,
          fetchedAt,
          credits: {
            ...resets,
            available: availableCount ? [{ id: 'credit', expiresAt: null }] : [],
          },
          usage: {
            windows: [],
            fullResets: resets,
            fullResetsFreshness: { fetchedAt, sampleAgeMs: 0, stale: false },
          },
        };
      });
      const { container } = render(
        <ConfirmProvider>
          <Panel providers={providers} />
        </ConfirmProvider>,
      );
      expect(container.querySelector('.account-resets')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(screen.getAllByText('No usage windows reported.')).toHaveLength(2);
      expect(container.querySelector('.account-resets')).toBeNull();
      availableCount = 1;
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      for (const label of ['1 Full', '1 banked']) {
        const row = screen.getByText(label).closest('.account-resets-row');
        expect(row?.querySelector('button:enabled')?.textContent).toBe('Use reset');
      }
      availableCount = 0;
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(container.querySelector('.account-resets')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);
