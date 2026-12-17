import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadModDiscovery } from './modPanels';

describe('mod archive destinations', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('treats a non-array catalog as empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ ok: true, mods: { id: 'not-a-list' } })),
    );
    await expect(loadModDiscovery()).resolves.toEqual({
      modPanels: [],
      taskViews: [],
      modArchives: [],
      activeMods: [],
      sessionLabelEndpoints: [],
    });
  });
  it('only exposes active same-mod archive assets', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            mods: [
              null,
              false,
              {},
              {
                id: 'lore-master',
                name: 'LoreMaster',
                status: 'loaded',
                version: '1.0',
                ui: { archiveUrl: '/api/mods/lore-master/ui/archive.js' },
              },
              {
                id: 'disabled',
                status: 'disabled',
                ui: { archiveUrl: '/api/mods/disabled/ui/archive.js' },
              },
              {
                id: 'failed',
                status: 'failed',
                ui: { archiveUrl: '/api/mods/failed/ui/archive.js' },
              },
              {
                id: 'unsafe',
                status: 'loaded',
                ui: { archiveUrl: '/api/mods/other/ui/archive.js' },
              },
              {
                id: 'escape',
                status: 'loaded',
                ui: { archiveUrl: '/api/mods/escape/../other/ui/archive.js' },
              },
              {
                id: 'normalized',
                status: 'loaded',
                ui: { archiveUrl: '/api/mods/normalized/u\ti/archive.js' },
              },
              { id: 'lore-master', ui: { archiveUrl: '/api/mods/lore-master/ui/duplicate.js' } },
              {
                id: 'new-archive',
                status: 'loaded',
                ui: { archiveUrl: '/api/mods/new-archive/ui/gen-a1/sub/entry.js' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    await expect((await loadModDiscovery()).modArchives).toEqual([
      {
        modId: 'lore-master',
        name: 'LoreMaster',
        version: '1.0',
        archiveUrl: '/api/mods/lore-master/ui/archive.js',
      },
      {
        modId: 'new-archive',
        name: 'new-archive',
        archiveUrl: '/api/mods/new-archive/ui/gen-a1/sub/entry.js',
      },
    ]);
  });
});
