import { createPortal } from 'react-dom';
import { useEffect, useState, useRef } from 'react';
import { api, jsonMutation } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import { SettingSection } from './SettingsPrimitives';
import {
  type Change,
  type ChangeSummary,
  historyPath,
  subject,
  metadata,
  RevisionDiff,
} from './RevisionDiff';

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
export function AgentChangeHistory({
  overflowTarget,
  agentId,
  onAgentsChanged,
}: {
  overflowTarget?: HTMLElement | null;
  agentId: string;
  onAgentsChanged: () => Promise<void>;
}) {
  const base = historyPath(agentId);
  const confirm = useConfirm();
  const [page, setPage] = useState<Page>();
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [selected, setSelected] = useState('');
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
    if (!selected) return;
    const controller = new AbortController();
    const { signal } = controller;
    api<{ change: Change }>(`${base}/${encodeURIComponent(selected)}`, { signal })
      .then(({ change }) => {
        if (
          !change.currentRevision ||
          change.id !== selected ||
          (change.agentId !== null && change.agentId !== agentId)
        )
          throw Error();
        if (!signal.aborted) setDetail(change);
      })
      .catch(() => {
        if (!signal.aborted)
          setError('Could not load this revision. Close and reopen it to retry.');
      });
    return () => controller.abort();
  }, [base, selected, agentId]);
  function refresh() {
    setError('');
    setSelected('');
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
          message: `Replace the current value with the ${side} value of revision ${row.id}. ${row.agentId === null ? 'This changes global settings for all affected agents.' : `Agent: ${agentId}.`}`,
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
        if (result.changed) await onAgentsChanged();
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
  const list = (
    <SettingSection title="Change history">
      <div className="revision-actions">
        <button
          className="secondary"
          disabled={busy || restoring}
          onClick={() => {
            setNotice('');
            refresh();
          }}
        >
          Refresh history
        </button>
        {notice && <span role="status">{notice}</span>}
      </div>
      {listError && <p role="alert">{listError}</p>}
      {page?.changes.length === 0 && <p>No changes recorded.</p>}
      {page?.changes.map((row) => (
        <div className="revision-row" key={row.id}>
          <button
            type="button"
            disabled={restoring}
            aria-pressed={selected === row.id}
            onClick={() => {
              setError('');
              setNotice('');
              setDetail(undefined);
              setSelected(selected === row.id ? '' : row.id);
            }}
          >
            {subject(row)}
            <small>{metadata(row)}</small>
          </button>
        </div>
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
    </SettingSection>
  );
  return (
    <>
      {overflowTarget ? createPortal(list, overflowTarget) : list}
      <SettingSection title={detail ? subject(detail) : 'Revision'}>
        {error && <p role="alert">{error}</p>}
        {detail ? (
          <>
            <p>{metadata(detail)}</p>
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
          <p>Select a change to compare values.</p>
        )}
      </SettingSection>
    </>
  );
}
