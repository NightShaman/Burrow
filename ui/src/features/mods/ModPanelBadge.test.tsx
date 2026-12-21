import { afterEach, it, expect, vi } from 'vitest';
import { loadModDiscovery } from '../../app/modPanels';

const path = '/api/mods/example/count';
const mod = {
  id: 'example',
  status: 'loaded',
  ui: { controlUrl: '/api/mods/example/~ui/1/control.js' },
  contributions: { panelBadge: path },
};
afterEach(() => {
  vi.unstubAllGlobals();
});

it('ignores legacy badge metadata without losing the control tab', async () => {
  const fetch = vi.fn(async () => Response.json({ mods: [mod] }));
  vi.stubGlobal('fetch', fetch);
  const { modPanels } = await loadModDiscovery();
  expect(modPanels).toHaveLength(1);
  expect(modPanels[0].controlUrl).toBe(mod.ui.controlUrl);
  expect(modPanels[0]).not.toHaveProperty('panelBadge');
  expect(fetch).toHaveBeenCalledTimes(1);
});
