import { apiLocal } from './api';

export type ModPanel = {
  modId: string;
  name: string;
  controlUrl: string;
  version?: string;
  panelBadge?: string;
  taskEditor?: true;
  taskSelection?: true;
};
export const modsChangedEvent = 'burrow:mods-changed';

type ModCatalog = {
  mods?: unknown;
};

type CatalogMod = {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  active?: unknown;
  version?: unknown;
  contributions?: {
    taskBoard?: { title?: unknown; editor?: unknown; selection?: unknown };
    panelBadge?: unknown;
    sessionLabels?: unknown;
  };
  ui?: { controlUrl?: unknown; archiveUrl?: unknown };
};

function catalogMods(catalog: ModCatalog): CatalogMod[] {
  return Array.isArray(catalog?.mods)
    ? catalog.mods.filter(
        (mod): mod is CatalogMod => !!mod && typeof mod === 'object' && !Array.isArray(mod),
      )
    : [];
}

type ActiveMod = CatalogMod & { id: string };

export function isActiveMod<T extends Pick<CatalogMod, 'id' | 'status' | 'active'>>(
  mod: T,
): mod is T & { id: string } {
  return (
    typeof mod.id === 'string' &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(mod.id) &&
    mod.status === 'loaded' &&
    mod.active !== false
  );
}

export function isModOwnedPath(modId: string, url: unknown): url is string {
  const prefix = `/api/mods/${modId}/`;
  return (
    typeof url === 'string' &&
    url.startsWith(prefix) &&
    url.length > prefix.length &&
    !/[?#\\\s\x00-\x1f\x7f]|%2e|%2f|%5c/i.test(url) &&
    !url.split('/').some((segment) => segment === '.' || segment === '..')
  );
}

const modName = (mod: ActiveMod) =>
  typeof mod.name === 'string' && mod.name.trim() ? mod.name.trim() : mod.id;

export type SessionLabelEndpoint = { modId: string; path: string };

export const emptyModDiscovery = {
  modPanels: [] as ModPanel[],
  taskViews: [] as ModPanel[],
  modArchives: [] as ModArchive[],
  activeMods: [] as { modId: string; name: string }[],
  sessionLabelEndpoints: [] as SessionLabelEndpoint[],
};

export async function loadModDiscovery(signal?: AbortSignal) {
  const catalog = await apiLocal<ModCatalog>('/api/mods', { signal });
  const mods = catalogMods(catalog).filter(isActiveMod);
  const destinations = controlDestinations(mods);
  return {
    modPanels: destinations.filter(({ inTasks }) => !inTasks).map(({ panel }) => panel),
    taskViews: destinations.filter(({ inTasks }) => inTasks).map(({ panel }) => panel),
    modArchives: modArchivesFromCatalog(mods),
    activeMods: mods.map((mod) => ({ modId: mod.id, name: modName(mod) })),
    sessionLabelEndpoints: mods.flatMap((mod) => {
      const path = mod.contributions?.sessionLabels;
      return isModOwnedPath(mod.id, path) ? [{ modId: mod.id, path }] : [];
    }),
  };
}

function controlDestinations(mods: ActiveMod[]): Array<{ panel: ModPanel; inTasks: boolean }> {
  return mods.flatMap((mod) => {
    const url = mod.ui?.controlUrl;
    if (!isModOwnedPath(mod.id, url)) return [];
    const contribution = mod.contributions?.taskBoard;
    const badge = mod.contributions?.panelBadge;
    const panelBadge =
      !contribution &&
      isModOwnedPath(mod.id, badge) &&
      /^\/api\/mods\/[a-z0-9-]+\/(?!_core(?:\/|$))[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(badge)
        ? badge
        : undefined;
    const title = typeof contribution?.title === 'string' ? contribution.title.trim() : '';
    if (contribution != null && !title) return [];
    return [
      {
        inTasks: Boolean(title),
        panel: {
          modId: mod.id,
          name: title || modName(mod),
          controlUrl: url,
          ...(panelBadge && { panelBadge }),
          ...(contribution?.selection === true ? { taskSelection: true as const } : {}),
          ...(contribution?.editor === true ? { taskEditor: true as const } : {}),
          ...(typeof mod.version === 'string' ? { version: mod.version } : {}),
        },
      },
    ];
  });
}

function modArchivesFromCatalog(mods: ActiveMod[]): ModArchive[] {
  const seen = new Set<string>();
  return mods.flatMap((mod) => {
    const url = mod.ui?.archiveUrl;
    if (seen.has(mod.id) || !isModOwnedPath(mod.id, url)) return [];
    seen.add(mod.id);
    return [
      {
        modId: mod.id,
        name: modName(mod),
        archiveUrl: url,
        ...(typeof mod.version === 'string' ? { version: mod.version } : {}),
      },
    ];
  });
}

export type ModArchive = { modId: string; name: string; archiveUrl: string; version?: string };
