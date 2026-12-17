import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadModDiscovery } from './modPanels';

describe('mod control destinations', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('only exposes active same-mod control assets', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            mods: [
              null,
              false,
              [],
              {
                id: 'lore-master',
                name: 'LoreMaster',
                status: 'loaded',
                version: '1.0',
                ui: { controlUrl: '/api/mods/lore-master/ui/control.js' },
              },
              {
                id: 'disabled',
                status: 'disabled',
                ui: { controlUrl: '/api/mods/disabled/ui/control.js' },
              },
              {
                id: 'failed',
                status: 'failed',
                ui: { controlUrl: '/api/mods/failed/ui/control.js' },
              },
              { id: 'unsafe', ui: { controlUrl: '/api/mods/other/ui/control.js' } },
              ...[
                {
                  id: 'planner',
                  title: ' Plan ',
                  status: 'loaded',
                  url: '/api/mods/planner/ui/control.js',
                },
                {
                  id: 'missing',
                  title: ' ',
                  status: 'loaded',
                  url: '/api/mods/missing/ui/control.js',
                },
                {
                  id: 'disabled-board',
                  title: 'Disabled',
                  status: 'disabled',
                  url: '/api/mods/disabled-board/ui/control.js',
                },
                {
                  id: 'unsafe-board',
                  title: 'Unsafe',
                  status: 'loaded',
                  url: '/api/mods/unsafe-board/%2e%2e/other/control.js',
                },
              ].map(({ id, title, status, url }) => ({
                id,
                status,
                ui: { controlUrl: url },
                contributions: { taskBoard: { title, editor: true } },
              })),
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    const { modPanels, taskViews } = await loadModDiscovery();
    expect(modPanels).toEqual([
      {
        modId: 'lore-master',
        name: 'LoreMaster',
        version: '1.0',
        controlUrl: '/api/mods/lore-master/ui/control.js',
      },
    ]);
    expect(taskViews).toEqual([
      {
        modId: 'planner',
        name: 'Plan',
        controlUrl: '/api/mods/planner/ui/control.js',
        taskEditor: true,
      },
    ]);
  });
});

it('discovers owner and label contributions only from active same-owner declarations', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        mods: [
          {
            id: 'arbitrary',
            status: 'loaded',
            name: 'Arbitrary',
            contributions: { sessionLabels: '/api/mods/arbitrary/presentation/sessions' },
          },
          {
            id: 'off',
            status: 'disabled',
            contributions: { sessionLabels: '/api/mods/off/session-labels' },
          },
          {
            id: 'offline',
            status: 'loaded',
            active: false,
            ui: { controlUrl: '/api/mods/offline/control.js' },
            contributions: { sessionLabels: '/api/mods/offline/session-labels' },
          },
          {
            id: 'discovering',
            status: 'discovered',
            contributions: { sessionLabels: '/api/mods/discovering/labels' },
          },
          {
            id: 'invalid',
            status: 'loaded',
            contributions: { sessionLabels: '/api/mods/arbitrary/session-labels' },
          },
          {
            id: 'normalized',
            status: 'loaded',
            contributions: {
              sessionLabels: '/api/mods/normalized/%2e%2e/arbitrary/session-labels',
            },
          },
        ],
      }),
    ),
  );
  try {
    const discovery = await loadModDiscovery();
    expect(discovery.modPanels).toEqual([]);
    expect(discovery.activeMods.map(({ modId }) => modId)).toEqual([
      'arbitrary',
      'invalid',
      'normalized',
    ]);
    expect(discovery.sessionLabelEndpoints).toEqual([
      { modId: 'arbitrary', path: '/api/mods/arbitrary/presentation/sessions' },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
