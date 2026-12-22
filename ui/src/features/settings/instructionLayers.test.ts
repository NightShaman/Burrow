import { expect, it, vi, afterEach } from 'vitest';
import { cutoffs, readLayers, revisions, recipients } from './instructionLayers';
const signal = new AbortController().signal;
const changes = [
  ['profile', 'SOUL', 'new'],
  ['skill', 'clock', { skillId: 'clock' }],
  ['global_profile', 'RULES', { enabled: true }],
  ['profile', 'RULES', 'shared'],
  ['profile', 'SOUL', 'old'],
].map(([kind, key, after], i) => ({
  kind,
  key,
  after,
  id: String(5 - i),
  agentId: i === 3 ? null : 'kit',
  currentRevision: i === 4 ? '5' : String(5 - i),
}));
function fixture() {
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.redirect).toBe('error');
    const json = (x: unknown) => Response.json(x);
    if (path === '/api/mods')
      return json({
        mods: [
          {
            id: 'review',
            status: 'loaded',
            version: '1',
            ui: { settingsUrl: '/api/mods/review/ui/settings.js' },
          },
        ],
      });
    if (path === '/api/agents')
      return json({ agents: [{ id: 'kit', name: 'Kit', private: 'never' }] });
    if (path.endsWith('/change-history'))
      return json({ changes: changes.slice(0, 2), nextCursor: '4' });
    if (path.endsWith('?before=4')) return json({ changes: changes.slice(2), nextCursor: null });
    if (path.includes('/change-history/'))
      return json({ change: changes.find((r) => r.id === path.split('/').pop()) });
    if (path.endsWith('/profile-documents'))
      return json({
        documents: [
          { kind: 'SOUL', markdown: 'new' },
          { kind: 'TOOLS', markdown: 'password=example' },
          { kind: 'DREAM_MEMORY', markdown: 'never' },
        ],
        globalProfile: { useGlobalRules: true, useGlobalOrientation: false },
      });
    if (path.endsWith('/global-profile-documents'))
      return json({ documents: [{ kind: 'RULES', markdown: 'shared' }] });
    if (path === '/api/settings/skills')
      return json({
        skills: [
          { id: 'clock', content: 'new skill', version: 'v2' },
          { id: 'other', content: 'never' },
        ],
      });
    if (path.endsWith('/skills')) return json({ assignedSkillIds: ['clock'], globalSkillIds: [] });
    throw Error('Unexpected path');
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
afterEach(() => vi.unstubAllGlobals());
it('includes only enabled globals and assigned skill text; excludes unrelated fields and credential-shaped text', async () => {
  fixture();
  const layers = await readLayers('kit', '', await revisions('kit', signal), signal);
  expect(layers.map((l) => l.text).filter(Boolean)).toEqual(['new', 'shared', 'new skill']);
  expect(layers.at(-1)?.revision).toContain('assignment 4');
  expect(layers.at(-1)?.revision).toContain('v2');
  expect(JSON.stringify(layers)).not.toMatch(/password|never|example/);
});
it('pages across history, uses revision order and never consults current text for gaps', async () => {
  const calls = fixture();
  const layers = await readLayers('kit', '4', await revisions('kit', signal), signal);
  expect(layers[0]).toMatchObject({ text: 'old', revision: 'as of 4 · profile 1' });
  expect(layers.at(-1)).toMatchObject({
    text: null,
    missing: 'Historical skill body not recorded',
  });
  expect(calls.mock.calls.every(([url]) => url.includes('/change-history'))).toBe(true);
});
it('requires the specific loaded owner and version', async () => {
  fixture();
  const url = '/api/mods/review/ui/settings.js?v=1';
  expect(await recipients('review', url, signal)).toEqual([{ id: 'kit', name: 'Kit' }]);
  await expect(recipients('review', url + '2', signal)).rejects.toThrow();
  await expect(recipients('other', url, signal)).rejects.toThrow();
});
it('groups baseline rows so a cutoff cannot silently lose later baseline skill assignments', async () => {
  fixture();
  const rows = (await revisions('kit', signal)).map((r) => ({
    ...r,
    actor: r.id === '5' ? { type: 'operator' } : { type: 'system', id: 'baseline' },
  }));
  expect(cutoffs(rows).map((r) => r.id)).toEqual(['5', '4']);
  await expect(readLayers('kit', '3', rows, signal)).rejects.toThrow();
  expect((await readLayers('kit', '4', rows, signal)).at(-1)?.scope).toEqual(
    'agent:kit/skill:clock',
  );
});
