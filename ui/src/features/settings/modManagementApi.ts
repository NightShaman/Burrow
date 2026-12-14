import { api, apiLocal, jsonMutation, type JsonMutationMethod } from '../../app/api';

export type ModRecord = {
  id: string;
  name: string;
  version?: string;
  runningVersion?: string;
  managedSkillVersion?: string;
  status?: string;
  system?: boolean;
  enabled?: boolean;
  source?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  autoUpdateEnabled?: boolean;
  autoUpdateAvailable?: boolean;
  autoUpdateReason?: string;
  canInstall?: boolean;
  reason?: string;
};

export type ModSource = {
  id: string;
  url: string;
  status?: string;
  error?: string;
  lastCheckedAt?: string;
  credential?: { configured: boolean };
};
export type SecretReference = {
  reference: string;
  label: string;
  type: string;
  username?: string;
  url?: string;
  service?: string;
  unavailableMetadata?: Partial<Record<'username' | 'url' | 'service', 'over_budget'>>;
};
export type SourceRefreshState = {
  enabled: boolean;
  intervalMs?: number;
  staleMs?: number;
  refreshing: boolean;
  failures: number;
};
export type SourceRefreshConfig = { enabled: boolean; intervalMs: number; staleMs: number };
export type ModManagementState = {
  ok?: boolean;
  restartRequired?: boolean;
  secretReferencePages?: { version?: number };
  sourceRefresh?: Partial<SourceRefreshState>;
  mods?: ModRecord[];
  sources?: ModSource[];
};
export type NormalizedModManagement = {
  ok?: boolean;
  restartRequired: boolean;
  secretReferencePages?: 1;
  sourceRefresh?: SourceRefreshState;
  mods: ModRecord[];
  sources: ModSource[];
};

const defaultSourceRefresh: SourceRefreshState = { enabled: false, refreshing: false, failures: 0 };

export function normalizeModManagement(value: unknown): NormalizedModManagement {
  const body = value && typeof value === 'object' ? (value as ModManagementState) : {};
  const refresh =
    body.sourceRefresh && typeof body.sourceRefresh === 'object' ? body.sourceRefresh : {};
  return {
    ok: body.ok,
    ...(body.secretReferencePages?.version === 1 ? { secretReferencePages: 1 as const } : {}),
    restartRequired: body.restartRequired === true,
    sourceRefresh: {
      enabled: refresh.enabled === true,
      ...(typeof refresh.intervalMs === 'number' && Number.isFinite(refresh.intervalMs)
        ? { intervalMs: refresh.intervalMs }
        : {}),
      ...(typeof refresh.staleMs === 'number' && Number.isFinite(refresh.staleMs)
        ? { staleMs: refresh.staleMs }
        : {}),
      refreshing: refresh.refreshing === true,
      failures:
        typeof refresh.failures === 'number' && Number.isFinite(refresh.failures)
          ? refresh.failures
          : 0,
    },
    mods: Array.isArray(body.mods)
      ? body.mods.filter((mod): mod is ModRecord =>
          Boolean(
            mod &&
              typeof mod === 'object' &&
              typeof mod.id === 'string' &&
              typeof mod.name === 'string',
          ),
        )
      : [],
    sources: Array.isArray(body.sources)
      ? body.sources.filter((source): source is ModSource =>
          Boolean(
            source &&
              typeof source === 'object' &&
              typeof source.id === 'string' &&
              typeof source.url === 'string',
          ),
        )
      : [],
  };
}

export async function loadModManagement(): Promise<NormalizedModManagement> {
  const state = normalizeModManagement(await api<ModManagementState>('/api/mod-management'));
  const catalog = await apiLocal<{
    mods?: Array<{ id?: unknown; version?: unknown; status?: unknown }>;
  }>('/api/mods').catch(() => ({ mods: [] }));
  const runningVersions = new Map(
    (catalog.mods ?? []).flatMap((mod) =>
      mod.status !== 'disabled' &&
      mod.status !== 'failed' &&
      typeof mod.id === 'string' &&
      typeof mod.version === 'string'
        ? [[mod.id, mod.version] as const]
        : [],
    ),
  );
  return {
    ...state,
    mods: state.mods.map((mod) => ({
      ...mod,
      ...(runningVersions.has(mod.id) ? { runningVersion: runningVersions.get(mod.id) } : {}),
    })),
  };
}

export async function modManagementAction(path: string, init: RequestInit = {}) {
  const method = init.method?.toUpperCase();
  if (method && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    return api<ModManagementState>(path, jsonMutation(method as JsonMutationMethod, body, init));
  }
  return api<ModManagementState>(path, init);
}

export async function saveModAutoUpdate(modId: string, enabled: boolean): Promise<boolean> {
  const saved = await api<{ ok?: boolean; autoUpdateEnabled?: boolean }>(
    `/api/mod-management/${encodeURIComponent(modId)}/auto-update`,
    jsonMutation('PUT', { enabled }),
  );
  if (saved?.ok !== true || saved.autoUpdateEnabled !== enabled) {
    throw new Error(
      'Core did not confirm the requested setting. Refresh the catalog and try again.',
    );
  }
  return saved.autoUpdateEnabled;
}

export async function loadSecretReferencePage(cursor: string | null, signal: AbortSignal) {
  const params = new URLSearchParams({ scheme: 'gss' });
  if (cursor !== null) params.set('cursor', cursor);
  const page = await api<{
    references?: SecretReference[];
    hasMore?: boolean;
    nextCursor?: unknown;
  }>(`/api/mod-management/secret-reference-pages?${params}`, { signal });
  if (
    !Array.isArray(page?.references) ||
    page.references.length > 100 ||
    typeof page.hasMore !== 'boolean' ||
    (page.hasMore
      ? typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor === cursor
      : page.nextCursor !== null) ||
    ((cursor !== null || page.hasMore) && page.references.length === 0)
  )
    throw new Error('Invalid credential page');

  const references = page.references.map((item, index, rows): SecretReference => {
    if (
      !item ||
      typeof item.reference !== 'string' ||
      !item.reference ||
      typeof item.label !== 'string' ||
      typeof item.type !== 'string' ||
      (index > 0 && item.reference <= rows[index - 1].reference)
    ) {
      throw new Error('Invalid credential page');
    }
    const { reference, label, type } = item;
    const result: SecretReference = { reference, label, type };
    for (const key of ['username', 'url', 'service'] as const) {
      if (item.unavailableMetadata?.[key] === 'over_budget') {
        (result.unavailableMetadata ??= {})[key] = 'over_budget';
      } else if (typeof item[key] === 'string') {
        result[key] = item[key];
      }
    }
    return result;
  });
  return { references, nextCursor: page.nextCursor as string | null };
}

export async function loadSourceRefreshConfig(): Promise<SourceRefreshConfig> {
  const response = await api<{ sourceRefresh?: Partial<SourceRefreshConfig> }>(
    '/api/mod-management/source-refresh',
  );
  const config = response.sourceRefresh;
  if (
    !config ||
    typeof config.enabled !== 'boolean' ||
    !Number.isSafeInteger(config.intervalMs) ||
    (config.intervalMs ?? 0) <= 0 ||
    !Number.isSafeInteger(config.staleMs) ||
    (config.staleMs ?? 0) <= 0
  ) {
    throw new Error('Core returned invalid mod source refresh settings.');
  }
  return { enabled: config.enabled, intervalMs: config.intervalMs!, staleMs: config.staleMs! };
}

export async function saveSourceRefreshConfig(
  config: SourceRefreshConfig,
): Promise<SourceRefreshConfig> {
  const response = await api<{ sourceRefresh?: Partial<SourceRefreshConfig> }>(
    '/api/mod-management/source-refresh',
    jsonMutation('PUT', config),
  );
  const saved = response.sourceRefresh;
  if (
    !saved ||
    typeof saved.enabled !== 'boolean' ||
    !Number.isSafeInteger(saved.intervalMs) ||
    (saved.intervalMs ?? 0) <= 0 ||
    !Number.isSafeInteger(saved.staleMs) ||
    (saved.staleMs ?? 0) <= 0
  ) {
    throw new Error('Core returned invalid saved mod source refresh settings.');
  }
  return { enabled: saved.enabled, intervalMs: saved.intervalMs!, staleMs: saved.staleMs! };
}

export function modLifecyclePath(
  modId: string,
  action: 'install' | 'uninstall' | 'enable' | 'disable',
) {
  return `/api/mod-management/${encodeURIComponent(modId)}/${action}`;
}

export function isModBusyError(value: unknown) {
  const error = value as { status?: unknown; message?: unknown } | null;
  return (
    error?.status === 409 &&
    (error?.message === 'mod_busy' || error?.message === 'mod_install_in_progress')
  );
}

export { defaultSourceRefresh };
