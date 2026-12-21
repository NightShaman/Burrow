import { useEffect, useState } from 'react';
import { fetchApi } from '../../app/api';
import { modsChangedEvent, type ModPanel } from '../../app/modPanels';

type Badge = { text: string; title?: string };

async function readBadge(path: string, signal: AbortSignal): Promise<Badge | undefined> {
  // A Mod's HTTP error (including 401) is not a Core session transition.
  const response = await fetchApi(path, {
    signal,
    redirect: 'error',
    mode: 'same-origin',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel();
    return;
  }
  const value = await response.json();
  if (value?.ok === false || typeof value?.text !== 'string' || !value.text.trim()) return;
  return {
    text: value.text.trim(),
    title: typeof value.title === 'string' ? value.title.trim() : undefined,
  };
}

export function ModPanelBadge({ panel }: { panel: ModPanel }) {
  const [badge, setBadge] = useState<Badge>();
  // One independent read per fresh active catalog entry, never on unrelated App renders.
  useEffect(() => {
    if (!panel.panelBadge) return;
    const controller = new AbortController();
    const invalidate = () => {
      controller.abort();
      setBadge(undefined);
    };
    window.addEventListener(modsChangedEvent, invalidate);
    void readBadge(panel.panelBadge, controller.signal)
      .catch(() => undefined)
      .then((value) => {
        if (!controller.signal.aborted) setBadge(value);
      });
    return () => {
      window.removeEventListener(modsChangedEvent, invalidate);
      controller.abort();
    };
  }, [panel]);
  return badge ? (
    <bdi className="mod-panel-badge" title={badge.title || badge.text}>
      {badge.text}
    </bdi>
  ) : null;
}
