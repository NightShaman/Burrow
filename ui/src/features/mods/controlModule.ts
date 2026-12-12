import { api } from '../../app/api';
import type { ModPanel } from '../../app/modPanels';

export const controlModuleUrl = (panel: ModPanel) =>
  panel.controlUrl + (panel.version ? `?v=${encodeURIComponent(panel.version)}` : '');

export function modPanelApi(modId: string, lifetime?: AbortSignal) {
  return <T = unknown>(path: string, init?: RequestInit): Promise<T> => {
    const normalized = path.startsWith('/') ? path : `/${path}`;
    const pathname = normalized.split('?')[0];
    if (
      pathname.includes('..') ||
      normalized.includes('#') ||
      /[\\\x00-\x20\x7f]|%2e|%2f|%5c/i.test(pathname)
    )
      return Promise.reject(new Error('Invalid mod API path.'));
    const signal = lifetime && init?.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime;
    return api<T>(`/api/mods/${modId}${normalized}`, { ...init, ...(signal && { signal }) });
  };
}
