import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isModBusyError,
  loadModManagement,
  loadSecretReferencePage,
  loadSourceRefreshConfig,
  saveSourceRefreshConfig,
  modLifecyclePath,
  normalizeModManagement,
} from './modManagementApi';

const emptyRefresh = { enabled: false, refreshing: false, failures: 0 };

describe('normalizeModManagement', () => {
  it('keeps valid mods, sources, and source refresh state while ignoring malformed entries', () => {
    expect(
      normalizeModManagement({
        sourceRefresh: {
          enabled: true,
          intervalMs: 21_600_000,
          staleMs: 900_000,
          refreshing: true,
          failures: 2,
        },
        mods: [{ id: 'chat', name: 'Chat', status: 'installed' }, { name: 'bad' }],
        sources: [
          { id: 'one', url: 'https://example.test', credential: { configured: true } },
          { id: 'bad' },
        ],
      }),
    ).toEqual({
      ok: undefined,
      restartRequired: false,
      sourceRefresh: {
        enabled: true,
        intervalMs: 21_600_000,
        staleMs: 900_000,
        refreshing: true,
        failures: 2,
      },
      mods: [{ id: 'chat', name: 'Chat', status: 'installed' }],
      sources: [{ id: 'one', url: 'https://example.test', credential: { configured: true } }],
    });
  });
  it('normalizes missing or invalid payloads to empty collections', () => {
    expect(normalizeModManagement(null)).toEqual({
      ok: undefined,
      restartRequired: false,
      sourceRefresh: emptyRefresh,
      mods: [],
      sources: [],
    });
    expect(normalizeModManagement({ mods: {}, sources: 'bad' })).toEqual({
      ok: undefined,
      restartRequired: false,
      sourceRefresh: emptyRefresh,
      mods: [],
      sources: [],
    });
  });
  it('preserves enabled state and builds encoded lifecycle paths', () => {
    expect(
      normalizeModManagement({
        mods: [{ id: 'core/mod', name: 'Core', status: 'installed', system: true, enabled: false }],
      }).mods[0],
    ).toMatchObject({ system: true, enabled: false });
    expect(modLifecyclePath('core/mod', 'enable')).toBe('/api/mod-management/core%2Fmod/enable');
    expect(modLifecyclePath('core/mod', 'disable')).toBe('/api/mod-management/core%2Fmod/disable');
    expect(modLifecyclePath('core/mod', 'uninstall')).toBe(
      '/api/mod-management/core%2Fmod/uninstall',
    );
  });
  it('recognizes only lifecycle conflict errors as active mod work', () => {
    expect(isModBusyError(Object.assign(new Error('mod_busy'), { status: 409 }))).toBe(true);
    expect(
      isModBusyError(Object.assign(new Error('mod_install_in_progress'), { status: 409 })),
    ).toBe(true);
    expect(isModBusyError(Object.assign(new Error('mod_busy'), { status: 500 }))).toBe(false);
  });
});

describe('mod running versions', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does not mistake installed disabled or failed catalog versions for running code', async () => {
    const mods = [
      {
        id: 'node-goblin',
        name: 'Node Goblin',
        status: 'installed',
        enabled: false,
        version: '2.0.0',
      },
      { id: 'failed', name: 'Failed', status: 'installed', enabled: true, version: '2.0.0' },
      { id: 'active', name: 'Active', status: 'installed', enabled: true, version: '2.0.0' },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        async (path: string) =>
          new Response(
            JSON.stringify(
              path === '/api/mod-management'
                ? { mods }
                : {
                    mods: [
                      { id: 'node-goblin', status: 'disabled', version: '2.0.0' },
                      { id: 'failed', status: 'failed', version: '2.0.0' },
                      { id: 'active', status: 'loaded', version: '1.0.0' },
                    ],
                  },
            ),
            { headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const state = await loadModManagement();
    expect(state.mods[0]).not.toHaveProperty('runningVersion');
    expect(state.mods[1]).not.toHaveProperty('runningVersion');
    expect(state.mods[2]).toMatchObject({
      enabled: true,
      version: '2.0.0',
      runningVersion: '1.0.0',
    });
  });
});

describe('automatic source-check response validation', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    {},
    { sourceRefresh: { enabled: true, intervalMs: 0, staleMs: 1000 } },
    { sourceRefresh: { enabled: true, intervalMs: 1000, staleMs: 0.1 } },
    { sourceRefresh: { enabled: 'true', intervalMs: 1000, staleMs: 1000 } },
  ])('rejects malformed reads and write acknowledgements: %j', async (response) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        async () =>
          new Response(JSON.stringify(response), {
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    await expect(loadSourceRefreshConfig()).rejects.toThrow('invalid mod source refresh settings');
    await expect(
      saveSourceRefreshConfig({ enabled: false, intervalMs: 1234, staleMs: 5678 }),
    ).rejects.toThrow('invalid saved mod source refresh settings');
  });

  it('sends exact millisecond values and returns only confirmed settings', async () => {
    const config = { enabled: false, intervalMs: 1234, staleMs: 5678 };
    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ sourceRefresh: config }), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(saveSourceRefreshConfig(config)).resolves.toEqual(config);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/mod-management/source-refresh',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify(config) }),
    );
  });
});

describe('protected reference pages', () => {
  afterEach(() => vi.unstubAllGlobals());
  const row = { reference: '{{gss:fixture/token}}', label: 'Fixture repository', type: 'token' };
  const signal = new AbortController().signal;

  it('recognizes only the advertised v1 contract', () => {
    expect(normalizeModManagement({}).secretReferencePages).toBeUndefined();
    expect(
      normalizeModManagement({ secretReferencePages: { version: 2 } }).secretReferencePages,
    ).toBeUndefined();
    expect(
      normalizeModManagement({
        secretReferencePages: { version: 1, maxRows: 100, maxBytes: 524288 },
      }).secretReferencePages,
    ).toBe(1);
  });

  it('encodes an opaque cursor using only the v1 route and projects allowlisted metadata', async () => {
    const cursor = 'opaque:/+?=';
    const fetchMock = vi.fn(async () =>
      Response.json({
        references: [{ ...row, ignoredField: 'fixture sentinel' }],
        hasMore: false,
        nextCursor: null,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadSecretReferencePage(cursor, signal)).resolves.toEqual({
      references: [row],
      nextCursor: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/mod-management/secret-reference-pages?scheme=gss&cursor=opaque%3A%2F%2B%3F%3D',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('projects only supported omissions, never a marked preview, and keeps explicit empty metadata', async () => {
    const second = {
      ...row,
      reference: '{{gss:second/token}}',
      username: '',
      service: '',
      url: '',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          references: [
            {
              ...row,
              username: 'preview',
              service: 'Example',
              unavailableMetadata: {
                username: 'over_budget',
                url: 'over_budget',
                service: 'unknown',
                other: 'over_budget',
              },
            },
            second,
          ],
          nextCursor: null,
          hasMore: false,
        }),
      ),
    );
    await expect(loadSecretReferencePage(null, signal)).resolves.toEqual({
      references: [
        {
          ...row,
          service: 'Example',
          unavailableMetadata: { username: 'over_budget', url: 'over_budget' },
        },
        second,
      ],
      nextCursor: null,
    });
  });

  it.each([
    [{ references: [], hasMore: true, nextCursor: 'next' }, null],
    [{ references: [], hasMore: false, nextCursor: null }, 'cursor'],
    [{ references: [], hasMore: false }, null],
    [{ references: [row], hasMore: true, nextCursor: 'cursor' }, 'cursor'],
    [{ references: [row, row], hasMore: false, nextCursor: null }, null],
  ])(
    'rejects malformed responses rather than treating them as empty (%j)',
    async (body, cursor) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body)),
      );
      await expect(loadSecretReferencePage(cursor, signal)).rejects.toThrow(
        'Invalid credential page',
      );
    },
  );

  it.each([404, 403, 503])('does not downgrade after HTTP %s', async (status) => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: false, error: 'synthetic_failure' }, { status }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadSecretReferencePage(null, signal)).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/mod-management/secret-reference-pages?scheme=gss',
      expect.any(Object),
    );
  });
});
