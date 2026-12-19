import { useEffect, useMemo, useState } from 'react';
import { api, type ArchiveRunSummary } from '../../app/api';
import {
  historyPath,
  type Change,
  RevisionDiff,
  subject,
  metadata,
} from '../settings/RevisionDiff';
import type { ProofKey } from './archiveTypes';
export type Comparison = {
  baseline?: ArchiveRunSummary;
  setBaseline: (run?: ArchiveRunSummary) => void;
};
const path = ({ agentId, runId, sessionId }: ProofKey) =>
  `${historyPath(agentId)}/runs/${encodeURIComponent(runId)}?${new URLSearchParams({ sessionId })}`;
const identity = (c: Change) => JSON.stringify([c.agentId, c.kind, c.key]);
function Snapshot({ current, previous }: { current: string; previous?: string }) {
  const [result, setResult] = useState<{ rows: Change[]; prior?: Change[] }>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = async (url: string, label: string) => {
      try {
        const { changes } = await api<{ changes: Change[] }>(url, { signal });
        if (!Array.isArray(changes) || new Set(changes.map(identity)).size !== changes.length)
          throw Error();
        return changes;
      } catch (e) {
        throw Error(
          (e as { status?: number })?.status === 404
            ? `No revisions recorded for the ${label} run.`
            : `Could not load revisions for the ${label} run.`,
        );
      }
    };
    Promise.all([read(current, 'selected'), previous ? read(previous, 'pinned') : undefined])
      .then(([rows, prior]) => {
        if (!signal.aborted) setResult({ rows, prior });
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [current, previous, retry]);
  if (error)
    return (
      <div role="alert">
        {error}{' '}
        <button
          onClick={() => {
            setError('');
            setRetry((n) => n + 1);
          }}
        >
          Retry
        </button>
      </div>
    );
  if (!result) return <p role="status">Loading revisions…</p>;
  const now = new Map(result.rows.map((c) => [identity(c), c]));
  const then = new Map(result.prior?.map((c) => [identity(c), c]));
  const keys = [...new Set([...now.keys(), ...then.keys()])];
  if (!keys.length) return <p>No revisions recorded.</p>;
  return (
    <>
      {keys.map((key) => {
        const a = then.get(key),
          b = now.get(key);
        return <RunRevision key={key} a={a} b={b} previous={previous} />;
      })}
    </>
  );
}
// Object key order is not configuration. Keep array order and JSON types intact.
function orderedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderedValue);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, orderedValue(record[key])]),
  );
}
function RunRevision({ a, b, previous }: { a?: Change; b?: Change; previous?: string }) {
  const [expanded, setExpanded] = useState(false);
  const change = b ?? a!;
  const comparison = useMemo(() => {
    if (!previous) return null;
    const pinned = orderedValue(a?.after),
      selected = orderedValue(b?.after);
    const unchanged =
      a && b && (pinned === selected || JSON.stringify(pinned) === JSON.stringify(selected));
    return { pinned, selected, unchanged };
  }, [a, b, previous]);
  return (
    <details onToggle={(e) => setExpanded(e.currentTarget.open)} className="revision-row">
      <summary>
        {subject(change)} ·{' '}
        {comparison
          ? `${comparison.unchanged ? 'Unchanged' : 'Changed'} · ${a?.id ?? 'Not recorded'} → ${b?.id ?? 'Not recorded'}`
          : `Rev ${change.id}`}
      </summary>
      {a && <small>Pinned · {metadata(a)}</small>}
      {b && <small>Selected · {metadata(b)}</small>}
      {expanded &&
        (comparison ? (
          <RevisionDiff
            labels={['Pinned run', 'Selected run']}
            before={comparison.pinned}
            after={comparison.selected}
          />
        ) : (
          <pre className="revision-value">
            {typeof change.after === 'string'
              ? change.after
              : JSON.stringify(change.after, null, 2)}
          </pre>
        ))}
    </details>
  );
}
export function RunRevisions({
  run,
  comparison: { baseline, setBaseline },
}: {
  run: ArchiveRunSummary;
  comparison: Comparison;
}) {
  const [open, setOpen] = useState(Boolean(baseline));
  const sameAgent = baseline?.agentId === run.agentId;
  const previous =
    baseline && sameAgent && path(baseline) !== path(run) ? path(baseline) : undefined;
  return (
    <details
      className="proof-full-evidence"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <span>
          <strong>Agent revisions</strong>
          <small>Configuration at run start</small>
        </span>
        <span className="proof-expand-label">Expand</span>
      </summary>
      {open && (
        <div className="proof-full-evidence-body">
          <div className="revision-actions">
            {baseline ? (
              <>
                <span>
                  Pinned: {baseline.objective || baseline.runId} · {baseline.sessionId} ·{' '}
                  {baseline.runId}
                </span>
                <button className="archive-copy-button" onClick={() => setBaseline()}>
                  Clear comparison
                </button>
                {!previous && (
                  <span>
                    Choose another run by {baseline.agentName || baseline.agentId} to compare.
                  </span>
                )}
              </>
            ) : (
              <button className="archive-copy-button" onClick={() => setBaseline(run)}>
                Pin run to compare
              </button>
            )}
          </div>
          <Snapshot
            key={JSON.stringify([path(run), previous])}
            current={path(run)}
            previous={previous}
          />
        </div>
      )}
    </details>
  );
}
