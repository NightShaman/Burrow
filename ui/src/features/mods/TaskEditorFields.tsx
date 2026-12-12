import { useLayoutEffect, useRef, useState } from 'react';
import type { ModPanel } from '../../app/modPanels';
import type { BoardTask } from '../tasks/taskDomain';
import { controlModuleUrl, modPanelApi } from './controlModule';

export type TaskMetadataPatch = Record<string, Record<string, unknown>>;
type Collectors = Map<string, () => unknown>;
type FieldsMount = { collect: () => unknown; unmount: () => void; ready?: Promise<void> };
type EditorModule = {
  mountTaskEditor?: (context: {
    root: HTMLElement;
    api: ReturnType<typeof modPanelApi>;
    projectId: string;
    task: BoardTask | null;
  }) => FieldsMount | Promise<FieldsMount>;
};

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const unsafeKey = (key: string) => ['__proto__', 'constructor', 'prototype'].includes(key);

export function collectTaskMetadata(collectors: Collectors): TaskMetadataPatch | undefined {
  const merged: TaskMetadataPatch = Object.create(null);
  for (const collect of collectors.values()) {
    const result = collect();
    if (result === null) continue;
    if (!record(result)) throw new Error('A Mod returned invalid task fields.');
    for (const [namespace, fields] of Object.entries(result)) {
      if (!namespace || unsafeKey(namespace) || !record(fields))
        throw new Error('A Mod returned invalid task fields.');
      for (const [key, value] of Object.entries(fields)) {
        if (!key || unsafeKey(key) || value === undefined)
          throw new Error('A Mod returned invalid task fields.');
        const target = (merged[namespace] ??= Object.create(null));
        if (Object.hasOwn(target, key)) throw new Error('Mod task fields overlap.');
        target[key] = value;
      }
    }
  }
  if (Object.keys(merged).length) return merged;
}

export function TaskEditorFields({
  panel,
  projectId,
  task,
  collectors,
}: {
  panel: ModPanel;
  projectId: string;
  task: BoardTask | null;
  collectors: Collectors;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'skipped'>('loading');
  const url = controlModuleUrl(panel);
  const { modId, name } = panel;

  useLayoutEffect(() => {
    const root = document.createElement('div');
    host.current?.replaceChildren(root);
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let release: FieldsMount | undefined;
    const clean = (mount?: FieldsMount) => {
      try {
        mount?.unmount?.();
      } catch {
        // One Mod's cleanup cannot affect the native editor.
      }
      root.replaceChildren();
    };
    const reject = (message: string) => () => {
      throw new Error(message);
    };
    const fail = () => {
      if (signal.aborted) return;
      lifetime.abort();
      root.remove();
      clean(release);
      release = undefined;
      collectors.set(
        modId,
        reject(`${name} task fields are unavailable. Reopen the task to retry.`),
      );
      setStatus('failed');
    };
    const timer = window.setTimeout(fail, 15000);
    setStatus('loading');
    collectors.set(modId, reject(`Wait for ${name} task fields to load before continuing.`));
    void import(/* @vite-ignore */ url)
      .then(async (module: EditorModule) => {
        if (signal.aborted) return;
        if (typeof module.mountTaskEditor !== 'function') throw new Error('Missing Task editor');
        const mount = await module.mountTaskEditor({
          root,
          api: modPanelApi(modId, signal),
          projectId,
          task: task && structuredClone(task),
        });
        if (signal.aborted) return clean(mount);
        release = mount;
        if (typeof mount?.collect !== 'function' || typeof mount?.unmount !== 'function')
          throw new Error('Invalid Task editor');
        await mount.ready;
        if (signal.aborted) return;
        window.clearTimeout(timer);
        collectors.set(modId, () => mount.collect());
        setStatus('ready');
      })
      .catch(() => {
        window.clearTimeout(timer);
        fail();
      });
    return () => {
      window.clearTimeout(timer);
      lifetime.abort();
      collectors.delete(modId);
      root.remove();
      clean(release);
    };
  }, [collectors, modId, name, projectId, task, url]);

  return (
    <>
      {status === 'loading' && <p role="status">Loading {name} task fields…</p>}
      {status === 'failed' && (
        <div className="task-editor-mod-recovery">
          <p role="alert">{name} task fields are unavailable. Reopen the task to retry.</p>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              collectors.delete(modId);
              setStatus('skipped');
            }}
          >
            Continue without {name} fields
          </button>
        </div>
      )}
      {status === 'skipped' && <p role="status">Saving will leave {name} fields unchanged.</p>}
      <div ref={host} data-task-editor-mod={modId} />
    </>
  );
}
