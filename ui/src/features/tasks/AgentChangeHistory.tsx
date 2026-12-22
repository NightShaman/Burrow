import { useEffect, useState, useRef } from 'react';
import { api, jsonMutation } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import {
  type Change,
  type ChangeSummary,
  historyPath,
  subject,
  metadata,
  RevisionDiff,
} from '../settings/RevisionDiff';

type Page = { changes: ChangeSummary[]; nextCursor: string | null };
function baseline(row: Change) {
  return row.actor.type === 'system' && row.actor.id === 'baseline';
}
function canRestore(row: Change, side: 'before' | 'after') {
  if (side === 'before' && baseline(row)) return false;
  if (row[side] === undefined) return false;
  return (
    row[side] !== null ||
    !(row.kind === 'global_profile' || (row.kind === 'identity' && row.key === 'agent'))
  );
}
function objectName({ kind, key, agentId }: ChangeSummary) {
  const global = agentId === null;
  if (kind === 'skill') return global ? 'Global Skills' : 'Agent Skills';
  if (kind === 'mcp_tool') return 'MCP Tools';
  if (kind === 'identity') return key === 'chat' ? 'Chat Identity' : 'Agent Details';
  if (kind === 'global_profile') return `Use Global ${key}`;
  return (global ? 'Global · ' : '') + (key === 'AGENT_RULES' ? 'Important Notes' : key);
}
function timestamp(at: string) {
  const date = new Date(at || NaN);
  return Number.isFinite(date.getTime())
    ? `${date.toLocaleDateString()} ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
    : 'Time unavailable';
}
export function AgentChangeHistory({
  operatorName = 'Operator',
  agentNames,
  agentId,
  onAgentsChanged,
}: {
  operatorName?: string;
  agentNames?: ReadonlyMap<string, string>;
  agentId: string;
  onAgentsChanged?: () => Promise<void>;
}) {
  const base = agentId ? historyPath(agentId) : '/api/agent-change-history';
  const confirm = useConfirm();
  const [page, setPage] = useState<Page>();
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [selection, setSelection] = useState<ChangeSummary>();
  const selected = selection?.id;
  const [detail, setDetail] = useState<Change>();
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [listError, setListError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const params = new URLSearchParams({ limit: '25' });
    if (request.cursor) params.set('before', request.cursor);
    setBusy(true);
    setListError('');
    api<Page>(`${base}?${params}`, { signal })
      .then((data) => {
        if (!signal.aborted)
          setPage((old) =>
            request.cursor && old ? { ...data, changes: [...old.changes, ...data.changes] } : data,
          );
      })
      .catch(() => {
        if (!signal.aborted) setListError('Could not load change history.');
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [base, request]);
  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    const { signal } = controller;
    api<{ change: Change }>(`${base}/${encodeURIComponent(selection.id)}`, { signal })
      .then(({ change }) => {
        if (
          !change.currentRevision ||
          change.id !== selection.id ||
          change.agentId !== selection.agentId ||
          (agentId && change.agentId !== null && change.agentId !== agentId)
        )
          throw Error();
        if (!signal.aborted) setDetail(change);
      })
      .catch(() => {
        if (!signal.aborted)
          setError('Could not load this revision. Close and reopen it to retry.');
      });
    return () => controller.abort();
  }, [base, selection, agentId]);
  function refresh() {
    setError('');
    setSelection(undefined);
    setDetail(undefined);
    setPage(undefined);
    setRequest({});
  }
  async function restore(row: Change, side: 'before' | 'after') {
    if (!canRestore(row, side)) return;
    setRestoring(true);
    setNotice('');
    setError('');
    try {
      if (
        !(await confirm({
          title: `Restore ${row.key}?`,
          message: `Replace the current value with the ${side} value of revision ${row.id}. ${row.agentId === null ? 'This changes global settings for all affected agents.' : `Agent: ${row.agentId}.`}`,
          tone: 'danger',
          confirmLabel: 'Restore',
        })) ||
        !live.current
      )
        return;
      const result = await api<{ ok: boolean; changed: boolean; revision: string }>(
        `${base}/${encodeURIComponent(row.id)}/restore`,
        jsonMutation('POST', { side, expectedRevision: row.currentRevision }),
      );
      if (!result.ok) throw Error();
      if (live.current) {
        refresh();
        setNotice(result.changed ? 'Revision restored.' : 'The current value already matches.');
      }
      try {
        if (result.changed) await onAgentsChanged?.();
      } catch {
        if (live.current) setNotice('Restored. Reload to refresh agent details.');
      }
    } catch (e) {
      if (live.current) {
        const conflict = e as { status?: number; code?: string } | null;
        setError(
          conflict?.status === 409
            ? conflict.code === 'revision_conflict'
              ? 'The current value changed. Refresh history before restoring.'
              : 'This value cannot be restored. Refresh history to check the current revision.'
            : 'Restore could not be confirmed. Refresh history to check.',
        );
        setDetail(undefined);
      }
    } finally {
      if (live.current) setRestoring(false);
    }
  }
  function target(id: string) {
    return `Agent: ${agentNames?.get(id) || id}`;
  }
  function actorName({ type, id }: ChangeSummary['actor']) {
    if (type === 'operator') return operatorName || 'Operator';
    if (type === 'agent') return id ? agentNames?.get(id) || id : 'Agent';
    return [type === 'api' ? 'API' : 'System', id].filter(Boolean).join(' · ');
  }
  return (
    <div className="archive-split-view history-shelf">
      <section className="archive-results-pane" aria-label="Change history">
        <div className="archive-pane-heading">
          <span className="eyebrow">Change History</span>
          <button
            className="secondary"
            disabled={busy || restoring}
            onClick={() => {
              setNotice('');
              refresh();
            }}
          >
            Refresh
          </button>
        </div>
        <div className="archive-session-list">
          {listError && <p role="alert">{listError}</p>}
          {page?.changes.length === 0 && <p>No changes recorded.</p>}
          {page?.changes.map((row) => (
            <button
              key={row.id}
              className={`archive-session-card${selected === row.id ? ' selected' : ''}`}
              title={subject(row)}
              type="button"
              disabled={restoring}
              aria-pressed={selected === row.id}
              onClick={() => {
                setError('');
                setNotice('');
                setDetail(undefined);
                setSelection(selected === row.id ? undefined : row);
              }}
            >
              <div className="archive-session-main">
                <h3>
                  {timestamp(row.at)} - {objectName(row)}
                </h3>
                {!agentId && row.agentId !== null && <p>{target(row.agentId)}</p>}
                <p>Changed By: {actorName(row.actor)}</p>
              </div>
            </button>
          ))}
          {busy ? (
            <p role="status">Loading changes…</p>
          ) : (
            page?.nextCursor && (
              <button
                className="secondary"
                disabled={restoring}
                onClick={() => setRequest({ cursor: page.nextCursor! })}
              >
                Older changes
              </button>
            )
          )}
        </div>
      </section>
      <section className="archive-reader-pane" aria-label="Revision">
        <div key={selected} className="archive-content-body">
          {notice && <span role="status">{notice}</span>}
          {error && <p role="alert">{error}</p>}
          {detail ? (
            <>
              <header className="archive-reader-toolbar">
                <div>
                  <h2>{objectName(detail)}</h2>
                  <p>
                    {!agentId && detail.agentId !== null && `${target(detail.agentId)} · `}
                    {subject(detail)}
                  </p>
                  <p>
                    Changed By: {actorName(detail.actor)} · {metadata(detail)}
                  </p>
                </div>
              </header>
              <RevisionDiff
                before={baseline(detail) ? undefined : detail.before}
                after={detail.after}
              />
              <div className="revision-actions">
                {(['before', 'after'] as const)
                  .filter((side) => canRestore(detail, side))
                  .map((side) => (
                    <button
                      className="secondary"
                      key={side}
                      disabled={restoring || busy}
                      onClick={() => restore(detail, side)}
                    >
                      Restore {side}
                    </button>
                  ))}
                {detail.agentId === null && (
                  <strong>Global · affects all agents using this setting</strong>
                )}
              </div>
            </>
          ) : selected ? (
            !error && <p role="status">Loading revision…</p>
          ) : (
            !notice && (
              <div className="archive-reader-empty">Select a change to compare values.</div>
            )
          )}
        </div>
      </section>
    </div>
  );
}
