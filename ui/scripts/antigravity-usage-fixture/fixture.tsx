import React from 'react';
import { createRoot } from 'react-dom/client';
import { antigravityGroups, antigravityWindowLabels } from '../../src/app/antigravityUsage';
import { ConfirmProvider } from '../../src/app/ConfirmDialog';
import type { SavedProvider } from '../../src/app/types';
import { AccountStatus, AccountStatusV2 } from '../../src/features/panels/AccountStatus';
import { AccountRailSettings } from '../../src/features/settings/AccountRailSettings';
import '../../src/app.css';
import '../../src/features/settings/settingsFoundation.css';

const providers: SavedProvider[] = [
  { id: 'personal / +?', provider: 'Antigravity' },
  { id: 'work', provider: 'Google Work' },
].map((account) => ({
  ...account,
  apiType: 'antigravity',
  oauthConfigured: true,
  url: '',
  apiKey: '',
  models: [],
}));

const compactProviders: SavedProvider[] = [
  ...providers,
  {
    ...providers[0],
    id: 'openai',
    apiType: 'openai-responses',
    provider: 'GPT',
  },
];

const requests = new Map<string, number>();
window.fetch = async (input) => {
  const url = new URL(String(input), window.location.origin);
  if (url.pathname === '/api/openai/oauth/usage') {
    const now = Date.now();
    return Response.json(
      {
        usage: {
          windows: [
            {
              key: 'primary',
              label: 'Five Hour',
              usedPercent: 42,
              resetAt: new Date(now + 7_200_000).toISOString(),
            },
            {
              key: 'secondary',
              label: 'Weekly',
              usedPercent: 27,
              resetAt: new Date(now + 86_400_000).toISOString(),
            },
          ],
        },
      },
      { headers: { Date: new Date(now).toUTCString() } },
    );
  }
  if (url.pathname === '/api/openai/oauth/reset-credits') {
    return Response.json({ ok: true, credits: { availableCount: 0, available: [] } });
  }
  const id = url.searchParams.get('connectionId');
  if (
    url.pathname !== '/api/antigravity/oauth/usage' ||
    !id ||
    !providers.some((p) => p.id === id)
  ) {
    return Response.json({ ok: false }, { status: 404 });
  }
  const count = (requests.get(id) ?? 0) + 1;
  requests.set(id, count);
  const personal = id === providers[0].id;
  const now = Date.now();
  const windows = antigravityGroups.flatMap((group, groupIndex) =>
    antigravityWindowLabels.flatMap((label, index) => {
      if (!personal && groupIndex === 1 && index === 0) return [];
      const remainingPercent = personal
        ? [count > 2 ? 27 : 0, 91, 58, 73][groupIndex * 2 + index]
        : [36, 88, 0, 14][groupIndex * 2 + index];
      return [
        {
          key: index ? 'weekly' : 'five_hour',
          group,
          label,
          remainingPercent,
          resetAt:
            personal || index === 0
              ? new Date(now + (index ? 86_400_000 : 7_200_000)).toISOString()
              : null,
        },
      ];
    }),
  );
  return Response.json(
    { ok: true, usage: { windows } },
    { headers: { Date: new Date(now).toUTCString() } },
  );
};

createRoot(document.getElementById('root')!).render(
  <ConfirmProvider>
    <main style={{ padding: 12, maxWidth: 740, margin: 'auto' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        <aside
          className="rail-panel"
          aria-label="Accounts"
          style={{ width: 340, maxWidth: '100%', height: 408 }}
        >
          <header className="rail-head">Accounts</header>
          <AccountStatus providers={providers} />
        </aside>
        <aside
          className="rail-panel"
          aria-label="Accounts V2"
          style={{ width: 340, maxWidth: '100%', height: 408 }}
        >
          <header className="rail-head">Accounts V2</header>
          <AccountStatusV2 providers={compactProviders} />
        </aside>
      </div>
      <div style={{ marginTop: 14 }}>
        <AccountRailSettings providers={providers} />
      </div>
    </main>
  </ConfirmProvider>,
);
