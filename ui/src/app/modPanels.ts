import { apiLocal } from './api';

export type ModPanel = {
  modId: string;
  name: string;
  controlUrl: string;
  version?: string;
  taskEditor?: true;
  taskSelection?: true;
};
export const modsChangedEvent = 'burrow:mods-changed';

type ModCatalog = {
  mods?: Array<{
    id?: unknown;
    name?: unknown;
    status?: unknown;
    version?: unknown;
    contributions?: { taskBoard?: { title?: unknown; editor?: unknown; selection?: unknown } };
    ui?: { controlUrl?: unknown; archiveUrl?: unknown };
  }>;
};

export async function loadModDiscovery(signal?: AbortSignal) {
  const catalog = await apiLocal<ModCatalog>('/api/mods', { signal });
  const destinations = controlDestinations(catalog);
  return {
    modPanels: destinations.filter(({ inTasks }) => !inTasks).map(({ panel }) => panel),
    taskViews: destinations.filter(({ inTasks }) => inTasks).map(({ panel }) => panel),
    modArchives: modArchivesFromCatalog(catalog),
  };
}

function controlDestinations(catalog: ModCatalog): Array<{ panel: ModPanel; inTasks: boolean }> {
  return (catalog.mods ?? []).flatMap((mod) => {
    if (
      typeof mod.id !== 'string' ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(mod.id) ||
      mod.status === 'disabled' ||
      mod.status === 'failed'
    )
      return [];
    const url = mod.ui?.controlUrl;
    if (
      typeof url !== 'string' ||
      !url.startsWith(`/api/mods/${mod.id}/`) ||
      url.includes('?') ||
      url.includes('#') ||
      url.split('/').includes('..') ||
      /[\s\\]|%2e|%2f|%5c/i.test(url)
    )
      return [];
    const contribution = mod.contributions?.taskBoard;
    const title = typeof contribution?.title === 'string' ? contribution.title.trim() : '';
    if (contribution != null && !title) return [];
    return [
      {
        inTasks: Boolean(title),
        panel: {
          modId: mod.id,
          name:
            title || (typeof mod.name === 'string' && mod.name.trim() ? mod.name.trim() : mod.id),
          controlUrl: url,
          ...(contribution?.selection === true ? { taskSelection: true as const } : {}),
          ...(contribution?.editor === true ? { taskEditor: true as const } : {}),
          ...(typeof mod.version === 'string' ? { version: mod.version } : {}),
        },
      },
    ];
  });
}

function modArchivesFromCatalog(catalog: ModCatalog): ModArchive[] {
  return (catalog.mods ?? []).flatMap((mod) => {
    if (
      typeof mod.id !== 'string' ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(mod.id) ||
      mod.status === 'disabled' ||
      mod.status === 'failed'
    )
      return [];
    const url = mod.ui?.archiveUrl;
    if (
      typeof url !== 'string' ||
      !url.startsWith(`/api/mods/${mod.id}/`) ||
      url.includes('?') ||
      url.includes('#') ||
      url.split('/').includes('..') ||
      /%2e|%2f|%5c/i.test(url) ||
      url.includes('\\')
    )
      return [];
    return [
      {
        modId: mod.id,
        name: typeof mod.name === 'string' && mod.name.trim() ? mod.name.trim() : mod.id,
        archiveUrl: url,
        ...(typeof mod.version === 'string' ? { version: mod.version } : {}),
      },
    ];
  });
}

export type ModArchive = { modId: string; name: string; archiveUrl: string; version?: string };
