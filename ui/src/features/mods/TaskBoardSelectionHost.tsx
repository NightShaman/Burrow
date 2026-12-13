import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ModPanel } from '../../app/modPanels';
import { controlModuleUrl, modPanelApi } from './controlModule';

export type BoardProject = { id: string; name: string };
export type SelectionDecoration = {
  eligible: readonly string[];
  badge?: { ids: readonly string[]; label: string };
};
type SelectionMount = { update: (ids: readonly string[]) => void; unmount: () => void };
type SelectionModule = {
  supportsAllProjectsSelection?: boolean;
  mountTaskBoardSelection?: (context: {
    root: HTMLElement;
    api: ReturnType<typeof modPanelApi>;
    project: BoardProject | null;
    setEligibleTaskIds: (ids: readonly string[]) => void;
    setTaskBadge: (ids: readonly string[], label: string) => void;
    clearSelection: () => void;
  }) => SelectionMount | Promise<SelectionMount>;
};

export function TaskBoardSelectionHost({
  panel,
  project,
  selected,
  publish,
  clear,
}: {
  panel: ModPanel;
  project: BoardProject | null;
  selected: readonly string[];
  publish: (id: string, projectId: string, decoration?: SelectionDecoration) => void;
  clear: () => void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const update = useRef<(ids: readonly string[]) => void>(undefined);
  const latest = useRef(selected);
  useLayoutEffect(() => {
    latest.current = selected;
    update.current?.(selected);
  }, [selected]);
  useEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const node = document.createElement('div');
    surface.current!.append(node);
    let mounted: SelectionMount | undefined;
    let decoration: SelectionDecoration = { eligible: [] };
    const report = (patch: Partial<SelectionDecoration>) => {
      if (signal.aborted) return;
      decoration = { ...decoration, ...patch };
      publish(panel.modId, project?.id ?? '', decoration);
    };
    function release(value?: SelectionMount) {
      try {
        value?.unmount();
      } catch {
        /* Isolate third-party cleanup. */
      }
    }
    function dispose() {
      if (signal.aborted) return;
      lifetime.abort();
      window.clearTimeout(timer);
      update.current = undefined;
      publish(panel.modId, project?.id ?? '');
      node.remove();
      release(mounted);
    }
    const timer = window.setTimeout(dispose, 15000);
    const url = controlModuleUrl(panel);
    void import(/* @vite-ignore */ url)
      .then(async (module: SelectionModule) => {
        if (signal.aborted) return;
        if (project === null && module.supportsAllProjectsSelection !== true) return dispose();
        if (!module.mountTaskBoardSelection) return dispose();
        const result = await module.mountTaskBoardSelection({
          root: node,
          api: modPanelApi(panel.modId, signal),
          project,
          setEligibleTaskIds: (ids) => {
            if (signal.aborted) return;
            const changed = latest.current.some(
              (id) => decoration.eligible.includes(id) !== ids.includes(id),
            );
            report({ eligible: [...ids] });
            if (changed) update.current?.(latest.current);
          },
          setTaskBadge: (ids, label) => report({ badge: { ids: [...ids], label } }),
          clearSelection: () => {
            if (!signal.aborted) clear();
          },
        });
        if (signal.aborted) return release(result);
        mounted = result;
        window.clearTimeout(timer);
        update.current = (ids) => {
          try {
            result.update(ids.filter((id) => decoration.eligible.includes(id)));
          } catch {
            dispose();
          }
        };
        update.current(latest.current);
      })
      .catch(dispose);
    return dispose;
  }, [panel.modId, panel.controlUrl, panel.version, project, publish, clear]);
  return <div className="task-selection-host" ref={surface} />;
}
