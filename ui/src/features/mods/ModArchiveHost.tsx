import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiLocal as api } from '../../app/api';
import { ErrorBoundary } from '../../app/ErrorBoundary';
import type { ModArchive } from '../../app/modPanels';
import { normalizeArchiveHeader, type ArchiveHeader } from './archiveHeader';

export type { ArchiveHeader } from './archiveHeader';

type ArchiveFilters = { search: string; participantId: string; category: string };
const emptyFilters = (): ArchiveFilters => ({ search: '', participantId: '', category: '' });
type ArchiveContext = {
  reference?: { type: string; id: string };
  filters: ArchiveFilters;
  configureHeader?: (header: ArchiveHeader) => void;
  date: string;
  timeZone: string;
  modId: string;
  runtimeScope: 'local';
  root: HTMLElement;
  api: <T = unknown>(path: string, init?: RequestInit) => Promise<T>;
};
type Cleanup =
  | void
  | (() => void)
  | { unmount?: () => void; update?: (context: ArchiveContext) => void | Promise<void> };
type ArchiveModule = { mountArchive?: (context: ArchiveContext) => Cleanup | Promise<Cleanup> };

type Props = {
  reference?: ArchiveContext['reference'];
  headerRoot?: HTMLElement | null;
  panel: ModArchive;
  date: string;
  timeZone?: string;
};

function ArchiveSlotError({ name, message }: { name: string; message: string }) {
  return (
    <section className="setting-section">
      <h2>{name} unavailable</h2>
      <p role="alert">{message}</p>
    </section>
  );
}

export function ModArchiveHost(props: Props) {
  const { modId, archiveUrl, version, name } = props.panel;
  return (
    <ErrorBoundary
      key={JSON.stringify([modId, archiveUrl, version])}
      fallback={<ArchiveSlotError name={name} message="Could not render mod panel." />}
    >
      <ArchiveSlot {...props} />
    </ErrorBoundary>
  );
}

function ArchiveSlot({
  panel,
  reference,
  date,
  headerRoot,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
}: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [header, setHeader] = useState<ArchiveHeader | null>(null);
  const [filters, setFilters] = useState<ArchiveFilters>(emptyFilters);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const dateRef = useRef(date);
  dateRef.current = date;
  const timeZoneRef = useRef(timeZone);
  timeZoneRef.current = timeZone;
  const updateRef = useRef<(() => void) | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let disposed = false;
    setHeader(null);
    let cleanup: (() => void) | undefined;
    const host = root.current;
    if (!host) return;
    // A late async mount must never clear a newer mount's DOM.
    const node = document.createElement('div');
    host.replaceChildren(node);
    const release = (candidate?: () => void) => {
      try {
        void Promise.resolve(candidate?.()).catch(() => {
          /* Isolate rejected mod cleanup too. */
        });
      } catch {
        /* A mod cleanup must not break Archive navigation. */
      } finally {
        node.replaceChildren();
      }
    };
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      updateRef.current = undefined;
      window.clearTimeout(timer);
      node.remove();
      release(cleanup);
    };
    const fail = (message: string) => {
      if (disposed) return;
      dispose();
      setLoading(false);
      setHeader(null);
      setError(message);
    };
    const timer = window.setTimeout(() => fail('The mod panel took too long to load.'), 15000);
    setError('');
    setLoading(true);
    const url = panel.archiveUrl + (panel.version ? `?v=${encodeURIComponent(panel.version)}` : '');
    void import(/* @vite-ignore */ url)
      .then(async (module: ArchiveModule) => {
        if (disposed) return;
        if (typeof module.mountArchive !== 'function')
          throw new Error('The mod does not export mountArchive.');
        const context: ArchiveContext = {
          ...(reference ? { reference: { type: reference.type, id: reference.id } } : {}),
          filters: { ...filtersRef.current },
          ...(headerRoot
            ? {
                configureHeader: (value: ArchiveHeader) => {
                  if (disposed) return;
                  let next: ArchiveHeader;
                  try {
                    next = normalizeArchiveHeader(value);
                  } catch {
                    fail('Invalid archive header configuration.');
                    return;
                  }
                  setHeader(next);
                  setFilters((current) => ({
                    ...current,
                    category: next.categories.some((option) => option.id === current.category)
                      ? current.category
                      : next.categories[0]?.id || '',
                    participantId:
                      next.participantsDisabled ||
                      next.participants.some((option) => option.id === current.participantId)
                        ? current.participantId
                        : '',
                  }));
                },
              }
            : {}),
          date: dateRef.current,
          timeZone: timeZoneRef.current,
          modId: panel.modId,
          runtimeScope: 'local',
          root: node,
          api: <T,>(path: string, init?: RequestInit) => {
            const normalized = path.startsWith('/') ? path : `/${path}`;
            const pathname = normalized.split('?')[0];
            if (
              pathname.includes('..') ||
              normalized.includes('#') ||
              pathname.includes('\\') ||
              /%2e|%2f|%5c/i.test(pathname)
            )
              return Promise.reject(new Error('Invalid mod API path.'));
            return api<T>(`/api/mods/${panel.modId}${normalized}`, init);
          },
        };
        const result = await module.mountArchive(context);
        if (
          result != null &&
          typeof result !== 'function' &&
          (typeof result !== 'object' || Array.isArray(result))
        )
          throw new Error('Invalid archive mount lifecycle.');
        const unmount = typeof result === 'function' ? result : result?.unmount?.bind(result);
        if (disposed) {
          release(unmount);
        } else {
          cleanup = unmount;
          const update =
            result && typeof result !== 'function' ? result.update?.bind(result) : undefined;
          updateRef.current = () => {
            if (
              disposed ||
              (context.date === dateRef.current &&
                context.timeZone === timeZoneRef.current &&
                context.filters.search === filtersRef.current.search &&
                context.filters.participantId === filtersRef.current.participantId &&
                context.filters.category === filtersRef.current.category)
            )
              return;
            context.filters = { ...filtersRef.current };
            context.date = dateRef.current;
            context.timeZone = timeZoneRef.current;
            if (update) {
              const failUpdate = (cause: unknown) => {
                if (!disposed)
                  fail((cause instanceof Error && cause.message) || 'Could not update mod panel.');
              };
              try {
                void Promise.resolve(update({ ...context, filters: { ...context.filters } })).catch(
                  failUpdate,
                );
              } catch (cause) {
                failUpdate(cause);
              }
            } else setRevision((value) => value + 1); // Legacy mounts still receive fresh date context.
          };
          window.clearTimeout(timer);
          setLoading(false);
          updateRef.current(); // Catch date changes while import/mount was pending.
        }
      })
      .catch((cause) => {
        node.replaceChildren();
        if (!disposed)
          fail((cause instanceof Error && cause.message) || 'Could not load mod panel.');
      });
    return dispose;
  }, [
    panel.modId,
    panel.archiveUrl,
    panel.version,
    revision,
    headerRoot,
    reference?.type,
    reference?.id,
  ]);
  useEffect(() => {
    updateRef.current?.();
  }, [date, timeZone, filters]);
  return (
    <div
      className={`page-view mod-panel-page${header ? ' archive-mod-integrated' : ''}`}
      data-mod-id={panel.modId}
    >
      {header &&
        headerRoot &&
        createPortal(
          <>
            <div className="archive-mod-categories" role="group" aria-label="Archive category">
              {header.categories.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={filters.category === option.id}
                  onClick={() => setFilters((current) => ({ ...current, category: option.id }))}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <label className="archive-search">
              <span className="sr-only">Search archive</span>
              <input
                type="search"
                maxLength={header.searchMaxLength}
                value={filters.search}
                placeholder={header.searchPlaceholder || 'Search archive'}
                onChange={(event) =>
                  setFilters((current) => ({ ...current, search: event.target.value }))
                }
              />
            </label>
            <label className="archive-agent-filter">
              <span className="sr-only">{header.participantLabel || 'Participant'}</span>
              <select
                value={filters.participantId}
                disabled={header.participantsDisabled}
                onChange={(event) =>
                  setFilters((current) => ({ ...current, participantId: event.target.value }))
                }
              >
                <option value="">All participants</option>
                {header.participants.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            {header.participantsStatus && (
              <span className="archive-mod-header-status" role="status">
                {header.participantsStatus}
              </span>
            )}
          </>,
          headerRoot,
        )}
      {loading && !error && <p role="status">Loading {panel.name}…</p>}
      {error && <ArchiveSlotError name={panel.name} message={error} />}
      <div ref={root} className={header ? 'archive-mod-mount' : undefined} />
    </div>
  );
}
