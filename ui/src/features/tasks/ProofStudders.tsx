import type { ArchiveStudderProof, ArchiveRunDetail } from '../../app/api';

type Results = NonNullable<ArchiveRunDetail['context']>['studders'];
const names = { brain: 'Brain Studder', session: 'Session Studder' };
const statuses = {
  surfaced: 'Surfaced',
  no_matches: 'No matches',
  timed_out: 'Timed out',
  failed: 'Failed',
  skipped: 'Skipped',
  omitted: 'Omitted',
  unavailable: 'Telemetry unavailable',
};
function cards(results: Results) {
  return (['brain', 'session'] as const).map((kind) => {
    const result = results?.[kind];
    const status = result?.status ?? 'unavailable';
    const label = [
      statuses[status],
      result?.timedOut && status !== 'timed_out' && 'Partial timeout',
      result?.failed && status !== 'failed' && 'Partial failure',
    ]
      .filter(Boolean)
      .join(' · ');
    const metrics =
      result && status !== 'unavailable'
        ? [
            result.elapsedMs == null ? 'Time —' : `${result.elapsedMs} ms`,
            `Candidates ${result.candidates ?? '—'}`,
            `Selected ${result.selected ?? '—'}`,
            `Context ${result.bytes == null ? '—' : `${result.bytes} B`}`,
          ].join(' · ')
        : '';
    return {
      name: names[kind],
      label,
      metrics,
      reason: result?.reason,
      suggestions: status === 'surfaced' ? result?.suggestions : [],
      tone:
        result?.failed || status === 'failed'
          ? 'failed'
          : result?.timedOut || status === 'timed_out'
            ? 'warning'
            : status === 'surfaced'
              ? 'ok'
              : '',
    };
  });
}

// A copied report can leave this conversation. Keep historical excerpts and
// source identifiers in the operator's detail view, not the clipboard export.
export function studderMarkdown(results: Results) {
  return [
    '## Automatic recall',
    ...cards(results).map(
      ({ name, label, metrics, reason }) =>
        `- ${name}: ${[label, metrics, reason].filter(Boolean).join(' · ')}`,
    ),
  ].join('\n');
}

function Hint({ item }: { item: ArchiveStudderProof['suggestions'][number] }) {
  if ('id' in item)
    return (
      <li>
        <span>{item.title}</span>
        <code>Brain ID: {item.id}</code>
      </li>
    );
  return (
    <li>
      <span className="proof-muted">{[item.speaker, item.at].filter(Boolean).join(' · ')}</span>
      <span>{item.excerpt}</span>
      <code>{item.ref}</code>
    </li>
  );
}

export function ProofStudders({ results }: { results: Results }) {
  const rows = cards(results);
  return (
    <section className="proof-section">
      <h3>Automatic recall</h3>
      <div className="proof-studders">
        {rows.map(({ name, label, tone, metrics, reason, suggestions }) => (
          <article key={name}>
            <h4>
              {name} <span className={tone ? `proof-status-${tone}` : 'proof-muted'}>{label}</span>
            </h4>
            {metrics && <p className="proof-muted">{metrics}</p>}
            {reason && <p className="proof-muted">{reason}</p>}
            {suggestions?.length ? (
              <ul>
                {suggestions.map((item, index) => (
                  <Hint key={index} item={item} />
                ))}
              </ul>
            ) : null}
          </article>
        ))}
      </div>
      {rows.some((row) => row.suggestions?.length) && (
        <p className="proof-muted">
          Surfaced means included in the dispatched request, not proof the model used it.
        </p>
      )}
    </section>
  );
}
