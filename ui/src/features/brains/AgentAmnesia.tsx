import { useEffect, useRef, useState } from 'react';
import { AccessibleModal } from '../../app/AccessibleModal';
import { api, jsonMutation } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import { clearConversationCache } from '../chat/chatConversationCache';
import { clearArchiveCaches } from '../tasks/archiveCache';

const path = '/api/memory/eras';
const sections = {
  brains: 'Brains',
  sessions: 'Sessions',
  dreams: 'Dreams',
  tiddle: 'Tiddle',
  working: 'Working memory',
  handoffs: 'Handoffs',
  evidence: 'Evidence',
};
type Era = { id: string; name: string; createdAt: string };
type Catalog = { activeId: string; eras: Era[] };
type Item = {
  revision?: number;
  id: string;
  title: string;
  content: string;
  sourceRefs?: string[];
  at?: string;
};
type Page = { items: Item[]; nextOffset: number | null };
type Change =
  | { action: 'create'; name: string }
  | { action: 'switch'; eraId: string }
  | { action: 'restore'; eraId: string; memoryId: string; expectedRevision?: number };
const errorText = (cause: unknown) => {
  const message = cause instanceof Error ? cause.message : 'Request failed.';
  if (message.includes('memory_era_busy'))
    return 'This agent has work in progress. Retry when it finishes.';
  if (message.includes('memory_era_changed'))
    return 'This history changed. Reopen Agent Amnesia to review it.';
  if (message.includes('memory_era_legacy_constraint'))
    return 'Legacy records cannot be safely restored. No changes made.';
  return message;
};

// Mounted only for the selected owner. Archive bodies never enter the active Brains list.
export function AgentAmnesia({
  agentId,
  agentName,
  onClose,
  onSuccess,
}: {
  agentId: string;
  agentName: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const confirm = useConfirm();
  const [catalog, setCatalog] = useState<Catalog>();
  const [name, setName] = useState('');
  const [eraId, setEraId] = useState('');
  const [section, setSection] = useState('brains');
  const [page, setPage] = useState<Page>();
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const { signal } = controller;
    void api<Catalog>(`${path}?${new URLSearchParams({ agentId })}`, { signal, cache: 'no-store' })
      .then((data) => {
        if (!data?.eras?.some((era) => era.id === data.activeId))
          throw Error('Active era unavailable.');
        if (!signal.aborted) setCatalog(data);
      })
      .catch((cause) => {
        if (!signal.aborted) setError(errorText(cause));
      });
    return () => controller.abort();
  }, [agentId]);

  const active = catalog?.eras.find((era) => era.id === catalog.activeId);
  const dormant = catalog?.eras.filter((era) => era.id !== catalog.activeId) ?? [];
  const target = dormant.find((era) => era.id === eraId);
  const busy = saving || reading;

  // Only explicit page requests read dormant data, never selection changes or effects.
  async function inspect(offset: number) {
    const signal = lifetime.current?.signal;
    if (!target || busy || !signal || signal.aborted) return;
    setReading(true);
    setError('');
    const params = new URLSearchParams({ agentId, eraId, section, offset: String(offset) });
    try {
      const result = await api<Page>(`${path}/archive?${params}`, { signal, cache: 'no-store' });
      if (!Array.isArray(result?.items)) throw Error('Archive unavailable.');
      if (!signal.aborted) setPage(result);
    } catch (cause) {
      if (!signal.aborted) setError(errorText(cause));
    } finally {
      if (!signal.aborted) setReading(false);
    }
  }

  async function applyChange(change: Change, title: string, message: string) {
    const signal = lifetime.current?.signal;
    if (!active || busy || !signal || signal.aborted) return;
    const approved = await confirm({
      title,
      message: `${agentName} (${agentId}): ${message} This page will reload and discard unsaved edits.`,
      confirmLabel: 'Confirm and reload',
    });
    if (!approved || signal.aborted) return;
    setSaving(true);
    setError('');
    try {
      const result = await api<{ ok: true }>(
        path,
        jsonMutation('POST', {
          agentId,
          expectedActiveId: active.id,
          ...change,
        }),
      );
      if (!result?.ok) throw Error('The change was not confirmed.');
    } catch (cause) {
      if (!signal.aborted) {
        setError(errorText(cause));
        setSaving(false);
      }
      return;
    }
    // Reload alone would rehydrate the prior era from browser storage.
    if (change.action !== 'restore') {
      clearConversationCache();
      clearArchiveCaches();
    }
    onSuccess();
  }

  return (
    <AccessibleModal
      className="brains-page brain-eras"
      role="dialog"
      aria-labelledby="brain-eras-title"
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <header className="brains-section-heading">
        <h2 id="brain-eras-title">Agent Amnesia · {agentName}</h2>
        <button type="button" disabled={saving} onClick={onClose}>
          Close
        </button>
      </header>
      <p>
        A new era starts without past memories, Important Notes or conversation history, including
        earlier room messages. The agent keeps its identity and configuration. Only the active era
        is used for recall. Switching makes the previous era dormant without deleting it, so you can
        switch back.
      </p>
      {!catalog && !error && <p role="status">Loading eras…</p>}
      {active && (
        <>
          <h2>Active era: {active.name}</h2>
          <form
            className="brain-era-row"
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim())
                void applyChange(
                  { action: 'create', name: name.trim() },
                  'Create and activate a new era?',
                  `Start fresh in “${name.trim()}”. “${active.name}” will become dormant.`,
                );
            }}
          >
            <label>
              New era name
              <input
                required
                disabled={busy}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <button className="brains-primary" disabled={busy || !name.trim()}>
              Create and activate
            </button>
          </form>
          {!dormant.length ? (
            <p>No dormant eras yet.</p>
          ) : (
            <>
              <div className="brain-era-row">
                <label>
                  Dormant era
                  <select
                    value={eraId}
                    disabled={busy}
                    onChange={(event) => {
                      setPage(undefined);
                      setError('');
                      setEraId(event.target.value);
                    }}
                  >
                    <option value="">Choose an era…</option>
                    {dormant.map((era) => (
                      <option key={era.id} value={era.id}>
                        {era.name} · {new Date(era.createdAt).toLocaleString()}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  disabled={!target || busy}
                  onClick={() =>
                    target &&
                    void applyChange(
                      { action: 'switch', eraId },
                      'Switch eras?',
                      `Resume “${target.name}”. “${active.name}” will become dormant. You can switch back.`,
                    )
                  }
                >
                  Switch to this era
                </button>
              </div>
              <p>
                Inspecting an archive does not switch eras. You can copy one Brain at a time into
                the active era, with its source references.
              </p>
              <div className="brain-era-row">
                <label>
                  Archive section
                  <select
                    disabled={!target || busy}
                    value={section}
                    onChange={(event) => {
                      setPage(undefined);
                      setError('');
                      setSection(event.target.value);
                    }}
                  >
                    {Object.entries(sections).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="button" disabled={!target || busy} onClick={() => void inspect(0)}>
                  Inspect archive
                </button>
              </div>
              {reading && <p role="status">Loading archive…</p>}
              {target && page && (
                <section aria-label={`Archive of ${target.name}`}>
                  <h2>Archive · {target.name}</h2>
                  {!page.items.length && <p>No archived items in this section.</p>}
                  {page.items.map((item) => (
                    <article className="brain-era-item" key={item.id}>
                      <strong>{item.title}</strong>
                      {item.at && <small> · {new Date(item.at).toLocaleString()}</small>}
                      <pre>{item.content}</pre>
                      {!!item.sourceRefs?.length && <p>Sources: {item.sourceRefs.join(' · ')}</p>}
                      {section === 'brains' && (
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Restore this Brain: ${item.title}`}
                          onClick={() =>
                            void applyChange(
                              {
                                action: 'restore',
                                eraId,
                                memoryId: item.id,
                                expectedRevision: item.revision,
                              },
                              'Restore this Brain?',
                              `Copy only “${item.title}” from “${target.name}” into “${active.name}” with its source references. The archive stays unchanged.`,
                            )
                          }
                        >
                          Restore this Brain
                        </button>
                      )}
                    </article>
                  ))}
                  {page.nextOffset !== null && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void inspect(page.nextOffset!)}
                    >
                      Next archive page
                    </button>
                  )}
                </section>
              )}
            </>
          )}
        </>
      )}
      {saving && <p role="status">Applying change…</p>}
      {error && <p role="alert">{error} Close and reopen Agent Amnesia to refresh eras.</p>}
    </AccessibleModal>
  );
}
