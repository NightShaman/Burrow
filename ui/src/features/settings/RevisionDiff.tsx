import { diffLines } from 'diff';
import { useMemo } from 'react';
import './revisionDiff.css';
export type ChangeSummary = {
  id: string;
  agentId: string | null;
  kind: string;
  key: string;
  actor: { type: string; id?: string };
  at: string;
};
export type Change = ChangeSummary & {
  before: unknown;
  after: unknown;
  currentRevision: string;
};
export const historyPath = (agentId: string) =>
  `/api/agents/${encodeURIComponent(agentId)}/change-history`;
export const subject = (row: ChangeSummary) =>
  `${row.agentId === null ? 'Global · ' : ''}${row.key} · ${row.kind}`;
export const metadata = (row: ChangeSummary) => {
  const date = row.at ? new Date(row.at) : null;
  const time = date && Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Time unavailable';
  return `${time} · ${row.actor.type}${row.actor.id ? ' ' + row.actor.id : ''} · Rev ${row.id}`;
};
export function RevisionDiff({
  before,
  after,
  labels = ['Before', 'After'],
}: {
  before: unknown;
  after: unknown;
  labels?: [string, string];
}) {
  const values = useMemo(() => {
    const format = (v: unknown) =>
      v === undefined ? 'Not recorded' : typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    const a = format(before),
      b = format(after);
    // Fall back to the full pair when line alignment would block the reader.
    const chunks = diffLines(a, b, { timeout: 60 });
    return [a, b].map((value, i) =>
      chunks
        ? chunks
            .filter((c) => (i ? !c.removed : !c.added))
            .map((c, k) => (c.added || c.removed ? <mark key={k}>{c.value}</mark> : c.value))
        : value,
    );
  }, [before, after]);
  return (
    <div className="revision-pair">
      {values.map((value, i) => (
        <div key={i}>
          <strong>{labels[i]}</strong>
          <pre>{value}</pre>
        </div>
      ))}
    </div>
  );
}
