import { ProofStudders, studderMarkdown } from './ProofStudders';
import { CopyReference } from '../../app/references';
import { RunRevisions, type Comparison } from './RunRevisions';
import { minionOutcome } from '../../app/minionOutcome';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import { markdownPlugins, MarkdownImage, MarkdownTable } from '../../app/markdownTables';
import { ProofOutcomeCheck, outcomeMarkdown, publicReleaseCheck } from './ProofOutcomeCheck';
import type {
  ArchiveProofSection,
  ArchiveRunDetail,
  ArchiveRunSummary,
  ArchiveVerification,
  ArchiveWorkflowEvent,
} from '../../app/api';
import { archiveRepository, type ArchiveRepository } from './archiveRepository';
import type { EventKey, ProofKey } from './archiveTypes';
import { ProviderRequestHistory } from './ProviderRequestHistory';

function date(value?: string | null) {
  if (!value) return 'No date';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? 'No date'
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
        parsed,
      );
}
function duration(run: ArchiveRunSummary) {
  if (!run.startedAt || !run.completedAt) return '—';
  const ms = new Date(run.completedAt).getTime() - new Date(run.startedAt).getTime();
  return Number.isFinite(ms) && ms >= 0
    ? ms < 1000
      ? `${ms}ms`
      : `${(ms / 1000).toFixed(1)}s`
    : '—';
}

function runListTitle(run: ArchiveRunSummary) {
  const objective = run.objective?.trim().replace(/\s+/g, ' ');
  if (!objective || objective === run.runId) return 'No objective recorded';
  // The button's accessible name should be an excerpt too, not the whole message.
  const excerpt = Array.from(objective).slice(0, 140).join('');
  return excerpt === objective ? objective : `${excerpt.trimEnd()}…`;
}

function executionInfo(run: ArchiveRunSummary) {
  const status = run.execution?.status ?? 'not_recorded';
  const labels = {
    running: 'Running',
    completed: 'Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    interrupted: 'Interrupted',
    superseded: 'Superseded',
    not_recorded: 'Not recorded',
  };
  return {
    label: labels[status],
    status,
    reason: run.execution?.reason || 'This archive does not include a canonical execution record.',
  };
}
function toolHistoryText(run: ArchiveRunSummary) {
  const history = run.toolHistory;
  if (!history) return 'Tool results not summarized';
  if (!history.total) return 'No tool activity recorded';
  return (
    [
      history.failed > 0 &&
        `${history.failed} failed ${history.failed === 1 ? 'attempt' : 'attempts'}`,
      history.completed > 0 && `${history.completed} completed`,
      history.pending > 0 &&
        `${history.pending} ${run.execution?.status === 'running' ? 'awaiting result' : 'result not recorded'}`,
      history.unknown > 0 && `${history.unknown} unknown`,
    ]
      .filter(Boolean)
      .join(' · ') || `${history.total} tool activities`
  );
}
function verificationHint(run: ArchiveRunSummary) {
  const count = run.counts.verifications;
  if (run.childSourceComplete === false)
    return count ? `${count} verification records found` : 'Verification coverage incomplete';
  return count
    ? `${count} verification ${count === 1 ? 'record' : 'records'}`
    : 'No verification recorded';
}
function verificationInfo(run: ArchiveRunDetail) {
  const items = run.evidence.verifications;
  const page = run.pages?.verifications;
  if (run.childSourceComplete === false || (page && page.total > items.length)) {
    return {
      label: verificationHint(run),
      status: 'not_recorded',
      detail:
        run.childSourceComplete === false
          ? 'Some records have not been indexed or could not be read.'
          : 'Not all verification records are shown below.',
    };
  }
  const checks = items.map(publicReleaseCheck).filter((check) => !!check);
  const other = items.filter((item) => !publicReleaseCheck(item));
  const failures = other.filter((item) => item.status === 'failed').length;
  if (!checks.length)
    return {
      label: `${verificationHint(run)}${failures ? ` · ${failures} failed` : ''}`,
      status: failures ? 'failed' : 'not_recorded',
      detail: items.length ? 'See recorded evidence below.' : '',
    };
  const statuses = ['mismatch', 'unverified', 'verified'] as const;
  const label = [
    ...statuses.map((status) => {
      const count = checks.filter((check) => check.status === status).length;
      return count ? `${count} ${status}` : '';
    }),
    other.length &&
      `${other.length} other ${other.length === 1 ? 'record' : 'records'}${failures ? ` · ${failures} failed` : ''}`,
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    label,
    status: checks.some((c) => c.status === 'mismatch')
      ? 'mismatch'
      : failures
        ? 'failed'
        : checks.some((c) => c.status === 'unverified')
          ? 'unverified'
          : other.length
            ? 'not_recorded'
            : 'verified',
    detail: other.length
      ? 'Recorded checks and evidence · details below'
      : 'Public release checks · details below',
  };
}
function RunActivity({ run }: { run: ArchiveRunSummary }) {
  return (
    <p className="proof-run-hints">
      {[
        duration(run) !== '—' && duration(run),
        verificationHint(run),
        run.toolHistory?.total && `Tools: ${toolHistoryText(run)}`,
      ]
        .filter(Boolean)
        .join(' · ')}
    </p>
  );
}
function RunSummary({ run }: { run: ArchiveRunDetail }) {
  const execution = executionInfo(run),
    verification = verificationInfo(run);
  return (
    <dl className="proof-run-summary" aria-label="Run summary">
      <div>
        <dt>Execution</dt>
        <dd>
          <strong className={`proof-status-badge proof-status-${execution.status}`}>
            {execution.label}
          </strong>
          <p>{execution.reason}</p>
        </dd>
      </div>
      <div>
        <dt>Verification</dt>
        <dd>
          <strong className={`proof-summary-verification proof-status-${verification.status}`}>
            {verification.label}
          </strong>
          {verification.detail && <p>{verification.detail}</p>}
        </dd>
      </div>
      <div>
        <dt>Tool history</dt>
        <dd>
          <strong>{toolHistoryText(run)}</strong>
          {!!(run.toolHistory?.failed || run.toolHistory?.pending || run.toolHistory?.unknown) && (
            <p>Recorded attempts, not an open-work list.</p>
          )}
        </dd>
      </div>
    </dl>
  );
}
type ChildVerification = NonNullable<ArchiveRunDetail['subagents'][number]['verification']>;
const childVerificationStatus: Record<
  ChildVerification['status'],
  { label: string; className: string }
> = {
  passed: { label: 'verification passed', className: 'proof-status-completed' },
  failed: { label: 'verification failed', className: 'proof-status-failed' },
  failed_expected: { label: 'verification failed as expected', className: 'proof-status-warning' },
  not_run: { label: 'verification not run', className: '' },
};
async function copyText(text: string) {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the synchronous browser fallback for local HTTP.
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  return copied;
}
function workflowLabel(event: ArchiveWorkflowEvent) {
  if (event.sourceType === 'webhook')
    return ['Webhook', event.sourceName || event.sourceId, event.name].filter(Boolean).join(' · ');
  return [
    `GitHub conclusion: ${event.conclusion || 'Not recorded'}`,
    [
      event.workflow || event.repository,
      event.runId
        ? `#${event.runId}${event.runAttempt ? ` · attempt ${event.runAttempt}` : ''}`
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  ]
    .filter(Boolean)
    .join(' · ');
}
function missingOutcome(run: ArchiveRunDetail) {
  return run.workflowEvent &&
    run.childSourceComplete !== false &&
    (!run.pages?.verifications ||
      run.pages.verifications.total === run.evidence.verifications.length) &&
    !run.evidence.verifications.some((item) => item.outcomeCheck)
    ? 'No outcome check recorded.'
    : undefined;
}
function proofMarkdown(run: ArchiveRunDetail) {
  const evidence = (title: string, items: ArchiveVerification[], note?: string) =>
    [
      `### ${title}`,
      ...items.map((item) => {
        const check = title === 'Verification' ? publicReleaseCheck(item) : undefined;
        return check ? outcomeMarkdown(check) : `- **${item.status}** ${item.text}`;
      }),
      note ? `_${note}_` : !items.length ? `_No ${title.toLowerCase()} recorded._` : '',
    ]
      .filter(Boolean)
      .join('\n');
  const timeline = run.timeline.length
    ? run.timeline
        .map(
          (event) => `- **${event.kind.replace('_', ' ')}** (${date(event.ts)}) — ${event.summary}`,
        )
        .join('\n')
    : '_No timeline evidence recorded._';
  const compression = run.context?.compression;
  return [
    `# ${run.objective || run.runId}`,
    `- Agent: ${run.agentName || run.agentId}`,
    `- ${run.workflowEvent ? 'Burrow handling / execution' : 'Execution'}: ${executionInfo(run).label}`,
    `- Execution reason: ${executionInfo(run).reason}`,
    `- Verification: ${verificationInfo(run).label}`,
    `- Tool history: ${toolHistoryText(run)}`,
    run.workflowEvent ? `- ${workflowLabel(run.workflowEvent)}` : '',
    `- Started: ${date(run.startedAt)}`,
    `- Completed: ${date(run.completedAt)}`,
    `- Duration: ${duration(run)}`,
    `- Decision: ${run.decision || 'No terminal decision'}`,
    '',
    run.request ? `## Request\n\n${run.request}` : '',
    run.finalAnswer ? `## Agent response\n\n${run.finalAnswer}` : '',
    run.childSourceComplete === false
      ? '_Minion coverage incomplete. Dependent counts reflect available records only._'
      : '',
    ...Object.entries(run.pages ?? {})
      .filter(([, page]) => page.hasMore || page.unavailable)
      .map(
        ([section, page]) =>
          `- ${section}: ${page.returned} loaded of ${page.total}${page.unavailable ? `; ${page.unavailable} unavailable` : ''}`,
      ),
    '## Counts',
    `- Observations: ${run.counts.observations}`,
    `- Changes: ${run.counts.changes}`,
    `- Verifications: ${run.counts.verifications}`,
    `- Recorded issues: ${run.counts.unresolved}`,
    `- Tool activity: ${run.counts.toolActivities}`,
    `- Minions: ${run.counts.subagents}`,
    '',
    evidence('Actions / changes', run.evidence.changes),
    '',
    evidence(
      'Verification',
      run.evidence.verifications,
      !run.evidence.verifications.length &&
        (run.childSourceComplete === false || run.pages?.verifications?.total)
        ? 'No verification records loaded.'
        : missingOutcome(run),
    ),
    '',
    evidence(
      'Recorded issues',
      run.evidence.unresolved,
      run.evidence.unresolved.length
        ? 'Recorded during this run; may include earlier failed attempts.'
        : undefined,
    ),
    '',
    studderMarkdown(run.context?.studders),
    '## Timeline',
    timeline,
    run.context
      ? `\n## Context / compression proof\n- Estimated tokens: ${String(run.context.budget?.estimatedTokens ?? '—')}\n- Context window: ${String(run.context.budget?.contextWindow ?? '—')}\n- Pressure: ${String(run.context.budget?.pressure ?? '—')}\n- Attachments: ${run.context.attachments}\n- Compression: ${compression?.label || 'Not recorded'}\n- Turns summarized: ${compression?.summarizedTurnCount == null ? '—' : String(compression.summarizedTurnCount)}\n\n${compression?.detail || 'No compression decision was recorded for this older run.'}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}
function EvidenceList({
  title,
  items,
  note,
  page,
}: {
  title: string;
  items: ArchiveVerification[];
  note?: string;
  page?: SectionControls;
}) {
  return (
    <section className="proof-section">
      <h3>
        {title}
        <span>{page?.count ?? items.length}</span>
      </h3>
      {items.length ? (
        <ul>
          {items.map((item, index) => {
            const check = title === 'Verification' ? publicReleaseCheck(item) : undefined;
            return (
              <li key={`${item.text}-${index}`}>
                {check ? (
                  <ProofOutcomeCheck check={check} />
                ) : (
                  <>
                    <strong className={`proof-status proof-status-${item.status}`}>
                      {item.status}
                    </strong>
                    <span>{item.text}</span>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {note || (!items.length && !page?.coverage) ? (
        <p className="proof-muted">
          {note ??
            (title === 'Recorded issues'
              ? 'No issues recorded.'
              : `No ${title.toLowerCase()} recorded.`)}
        </p>
      ) : null}
      {page?.controls}
    </section>
  );
}
export function FullToolEvidence({
  run,
  repository = archiveRepository,
}: {
  run: ArchiveRunDetail;
  onOpenEvent?: (event: EventKey) => void;
  repository?: ArchiveRepository;
}) {
  const request = useRef<AbortController | null>(null);
  const [trace, setTrace] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => request.current?.abort(), []);
  const page = trace as
    | { workItemsNextCursor?: string; timeline?: { payload?: { cwdTruncated?: boolean } }[] }
    | undefined;
  const [cursor, setCursor] = useState<string>();
  const load = (next?: string) => {
    setCursor(next);
    request.current?.abort();
    const abort = new AbortController();
    request.current = abort;
    setLoading(true);
    setError('');
    repository
      .loadRunTrace(run.runId, run.agentId, run.sessionId, abort.signal, ...(next ? [next] : []))
      .then((value) => {
        if (!abort.signal.aborted) setTrace(value);
      })
      .catch((cause) => {
        if (!abort.signal.aborted)
          setError(cause instanceof Error ? cause.message : 'Could not load tool evidence.');
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
  };
  const toggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    if (event.currentTarget.open && trace === undefined && !loading) load();
  };
  return (
    <details className="proof-full-evidence" onToggle={toggle}>
      <summary>
        <span>
          <strong>Full redacted tool evidence</strong>
          <small>Loaded from the retained run trace on demand</small>
        </span>
        <span className="proof-expand-label">Expand</span>
      </summary>
      <div className="proof-full-evidence-body" aria-live="polite">
        {loading ? (
          <p className="proof-muted">Loading retained trace…</p>
        ) : error ? (
          <div className="proof-evidence-error">
            <p>Could not load full tool evidence: {error}</p>
            <button type="button" onClick={() => load(cursor)}>
              Retry
            </button>
          </div>
        ) : trace === undefined ? null : (
          <>
            <p className="proof-evidence-note">
              Sensitive values are redacted by the trace API. Evidence is shown exactly as returned.
            </p>
            {page?.timeline?.some((item) => item.payload?.cwdTruncated === true) && (
              <p className="proof-evidence-note">
                Working directory paths marked cwdTruncated are previews.
              </p>
            )}
            {cursor && (
              <button type="button" onClick={() => load()}>
                First linked work page
              </button>
            )}
            {page?.workItemsNextCursor && (
              <button type="button" onClick={() => load(page.workItemsNextCursor)}>
                Next linked work page
              </button>
            )}
            <pre>
              <code>{JSON.stringify(trace, null, 2) ?? 'null'}</code>
            </pre>
          </>
        )}
      </div>
    </details>
  );
}
function TriggeringEventButton({
  event,
  onOpenEvent,
}: {
  event: EventKey;
  onOpenEvent: (event: EventKey) => void;
}) {
  return (
    <button type="button" className="archive-copy-button" onClick={() => onOpenEvent(event)}>
      Open triggering event
    </button>
  );
}
type SectionControls = { count: string; coverage: boolean; controls: React.ReactNode };
const sectionLabels: Record<ArchiveProofSection, string> = {
  subagents: 'minions',
  failures: 'failures',
  unresolved: 'recorded issues',
  verifications: 'verification records',
  contextEvents: 'context events',
  timeline: 'timeline events',
};
const newestFirst = (section: ArchiveProofSection) =>
  section === 'timeline' || section === 'contextEvents';
const childDependent = (section: ArchiveProofSection) =>
  section === 'subagents' || section === 'verifications' || section === 'timeline';

function mergeProofPage(
  current: ArchiveRunDetail,
  incoming: ArchiveRunDetail,
  section: ArchiveProofSection,
) {
  const previous = current.pages?.[section];
  const next = incoming.pages?.[section];
  if (
    !previous ||
    !next ||
    next.offset !== previous.offset + previous.returned + (previous.unavailable ?? 0) ||
    next.total !== previous.total ||
    (next.hasMore && (!next.nextCursor || next.nextCursor === previous.nextCursor))
  ) {
    throw new Error('This evidence page did not match the loaded proof.');
  }
  const pages = {
    ...current.pages,
    [section]: {
      ...next,
      offset: 0,
      returned: previous.returned + next.returned,
      omitted: next.total - previous.returned - next.returned,
      unavailable: (previous.unavailable ?? 0) + (next.unavailable ?? 0),
    },
  };
  const run = { ...current, pages };
  switch (section) {
    case 'timeline':
      return { ...run, timeline: [...incoming.timeline, ...current.timeline] };
    case 'contextEvents':
      if (!current.context || !incoming.context) throw new Error('The context page is missing.');
      return {
        ...run,
        context: {
          ...current.context,
          contextEvents: [
            ...(incoming.context.contextEvents ?? []),
            ...(current.context.contextEvents ?? []),
          ],
        },
      };
    case 'subagents':
      return { ...run, subagents: [...current.subagents, ...incoming.subagents] };
    default:
      return {
        ...run,
        evidence: {
          ...current.evidence,
          [section]: [...current.evidence[section], ...incoming.evidence[section]],
        },
      };
  }
}

function ProofDetail({
  comparison,
  onOpenEvent,
  run,
  repository = archiveRepository,
  pending,
  pageError,
  onLoad,
}: {
  comparison: Comparison;
  run: ArchiveRunDetail;
  pending: ArchiveProofSection | 'index' | null;
  pageError: { section: ArchiveProofSection | 'index'; message: string } | null;
  onLoad: (section: ArchiveProofSection | 'index') => void;
  onOpenEvent?: (event: EventKey) => void;
  repository?: ArchiveRepository;
}) {
  const compression = run.context?.compression;
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    const didCopy = await copyText(proofMarkdown(run));
    setCopyState(didCopy ? 'copied' : 'failed');
    window.setTimeout(() => setCopyState('idle'), 1500);
  };
  const sectionControls = (section: ArchiveProofSection): SectionControls | undefined => {
    const page = run.pages?.[section];
    if (!page) return undefined;
    const incomplete = childDependent(section) && run.childSourceComplete === false;
    const label = sectionLabels[section];
    const error = pageError?.section === section ? pageError.message : '';
    return {
      count: incomplete
        ? `${page.returned} loaded`
        : page.returned === page.total
          ? String(page.total)
          : `${page.returned} / ${page.total}`,
      coverage: incomplete || page.total > 0,
      controls: (
        <>
          {Boolean(page.unavailable) && (
            <p className="proof-muted" role="status">
              {page.unavailable} unavailable · exceeded the preview size limit
            </p>
          )}
          {error && (
            <p className="proof-muted" role="alert">
              {error}
            </p>
          )}
          {page.hasMore && page.nextCursor && run.childIndexState !== 'building' && (
            <button
              type="button"
              className="archive-copy-button proof-page-button"
              aria-disabled={Boolean(pending)}
              onClick={() => onLoad(section)}
            >
              {pending === section
                ? `Loading ${label}…`
                : `${error ? 'Retry loading' : newestFirst(section) ? 'Load earlier' : 'Load more'} ${label}`}
            </button>
          )}
        </>
      ),
    };
  };
  const timelinePage = sectionControls('timeline');
  const contextPage = sectionControls('contextEvents');
  const minionPage = sectionControls('subagents');
  return (
    <div className="archive-proof-detail">
      <header className="proof-detail-header">
        <div>
          <span className="eyebrow">{run.agentName || run.agentId}</span>
          <h2>{run.objective || run.runId}</h2>
          {run.workflowEvent && (
            <p className="proof-workflow-result archive-related-record">
              <span>{workflowLabel(run.workflowEvent)}</span>
              {run.workflowEvent.id && onOpenEvent && (
                <TriggeringEventButton
                  event={{ agentId: run.agentId, id: run.workflowEvent.id }}
                  onOpenEvent={onOpenEvent}
                />
              )}
            </p>
          )}
          <p>
            {date(run.startedAt)} → {date(run.completedAt)} · {duration(run)} ·{' '}
            {run.decision || 'No terminal decision'}
          </p>
        </div>
        <div className="proof-detail-actions">
          <CopyReference
            target={{
              kind: 'proof',
              agentId: run.agentId,
              sessionId: run.sessionId,
              runId: run.runId,
            }}
          />
          <button
            type="button"
            className="archive-copy-button"
            onClick={copy}
            aria-label={copyState === 'copied' ? 'Proof copied' : 'Copy proof as Markdown'}
          >
            <span aria-hidden="true">{copyState === 'copied' ? '✓' : '⧉'}</span>
            {copyState === 'copied'
              ? 'Copied'
              : copyState === 'failed'
                ? 'Copy failed'
                : 'Copy proof'}
          </button>
        </div>
      </header>
      {run.childIndexState === 'building' ? (
        <section className="proof-section">
          <h3>Minion index incomplete</h3>
          <p className="proof-muted" role="status">
            Minion records are still being indexed. Dependent counts reflect records found so far.
          </p>
          {pageError?.section === 'index' && (
            <p className="proof-muted" role="alert">
              {pageError.message}
            </p>
          )}
          <button
            type="button"
            className="archive-copy-button"
            aria-disabled={Boolean(pending)}
            onClick={() => onLoad('index')}
          >
            {pending === 'index' ? 'Indexing minion records…' : 'Continue indexing'}
          </button>
        </section>
      ) : run.childSourceComplete === false || run.childIndexState === 'partial' ? (
        <section className="proof-section">
          <h3>Some minion records are unavailable</h3>
          <p className="proof-muted">
            Minion, verification, observation, and timeline counts reflect available records only.
          </p>
        </section>
      ) : null}
      <RunSummary run={run} />
      <ProofStudders results={run.context?.studders} />
      {run.request ? (
        <section className="proof-final">
          <h3>Your request</h3>
          <ReactMarkdown
            remarkPlugins={markdownPlugins}
            components={{ table: MarkdownTable, img: MarkdownImage }}
          >
            {run.request}
          </ReactMarkdown>
        </section>
      ) : null}
      {run.finalAnswer ? (
        <section className="proof-final">
          <h3>Agent response</h3>
          <ReactMarkdown
            remarkPlugins={markdownPlugins}
            components={{ table: MarkdownTable, img: MarkdownImage }}
          >
            {run.finalAnswer}
          </ReactMarkdown>
        </section>
      ) : null}
      <div className="proof-counts">
        {Object.entries({
          Observations: run.counts.observations,
          Changes: run.counts.changes,
          Minions: run.counts.subagents,
        })
          .filter(([, count]) => count > 0)
          .map(([label, count]) => (
            <div key={label}>
              <strong>
                {count}
                {run.childSourceComplete === false && label !== 'Changes' ? ' found' : ''}
              </strong>
              <span>{label}</span>
            </div>
          ))}
      </div>
      <RunRevisions run={run} comparison={comparison} />
      <div className="proof-evidence-grid">
        <EvidenceList title="Actions / changes" items={run.evidence.changes} />
        <EvidenceList
          title="Verification"
          items={run.evidence.verifications}
          note={
            !run.evidence.verifications.length && run.childSourceComplete === false
              ? 'No verification records loaded from the available evidence.'
              : missingOutcome(run)
          }
          page={sectionControls('verifications')}
        />
        <EvidenceList
          title="Recorded issues"
          page={sectionControls('unresolved')}
          items={run.evidence.unresolved}
          note={
            run.evidence.unresolved.length
              ? 'Recorded during this run; may include earlier failed attempts.'
              : undefined
          }
        />
      </div>
      {run.evidence.failures.length || run.pages?.failures?.total ? (
        <EvidenceList
          title="Failures"
          items={run.evidence.failures}
          page={sectionControls('failures')}
        />
      ) : null}
      <FullToolEvidence repository={repository} key={occurrenceKey(run)} run={run} />
      <ProviderRequestHistory
        key={`provider-requests:${occurrenceKey(run)}`}
        run={run}
        repository={repository}
      />
      <section className="proof-section">
        <h3>
          Timeline<span>{timelinePage?.count ?? run.timeline.length}</span>
        </h3>
        {timelinePage?.controls}
        {run.timeline.length ? (
          <ol className="proof-timeline">
            {run.timeline.map((event, index) => (
              <li key={`${event.kind}-${event.ts}-${index - run.timeline.length}`}>
                <span
                  className={`proof-timeline-dot proof-status-${event.status}`}
                  aria-hidden="true"
                />
                <div>
                  <strong>{event.kind.replace('_', ' ')}</strong>
                  <time>{date(event.ts)}</time>
                  <p>{event.summary}</p>
                </div>
              </li>
            ))}
          </ol>
        ) : !timelinePage?.coverage ? (
          <p className="proof-muted">No timeline evidence recorded.</p>
        ) : null}
      </section>
      {run.context ? (
        <section className="proof-section">
          <h3>Context / compression proof</h3>
          <div className="proof-context-grid">
            <div>
              <span>Estimated tokens</span>
              <strong>{String(run.context.budget?.estimatedTokens ?? '—')}</strong>
            </div>
            <div>
              <span>Context window</span>
              <strong>{String(run.context.budget?.contextWindow ?? '—')}</strong>
            </div>
            <div>
              <span>Pressure</span>
              <strong>{String(run.context.budget?.pressure ?? '—')}</strong>
            </div>
            <div>
              <span>Attachments</span>
              <strong>{run.context.attachments}</strong>
            </div>
            <div>
              <span>Compression</span>
              <strong>{compression?.label || 'Not recorded'}</strong>
            </div>
            <div>
              <span>Turns summarized</span>
              <strong>
                {compression?.summarizedTurnCount == null
                  ? '—'
                  : String(compression.summarizedTurnCount)}
              </strong>
            </div>
          </div>
          <p className="proof-muted">
            {compression?.detail || 'No compression decision was recorded for this older run.'}
          </p>
          {contextPage?.coverage || run.context.contextEvents?.length ? (
            <>
              <h3 className="proof-context-events-heading">
                Context events{' '}
                <span>{contextPage?.count ?? run.context.contextEvents?.length}</span>
              </h3>
              {contextPage?.controls}
              <ul>
                {run.context.contextEvents?.map((event, index, all) => (
                  <li key={index - all.length}>
                    <strong>{String(event.phase ?? 'Context check')}</strong>
                    <span>
                      {[
                        typeof event.estimatedTokens === 'number'
                          ? `${event.estimatedTokens} tokens`
                          : '',
                        event.windowPressure,
                        typeof event.compressionState === 'string'
                          ? event.compressionState.replaceAll('_', ' ')
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : null}
      {run.subagents.length || minionPage?.coverage ? (
        <section className="proof-section">
          <h3>
            Linked minions<span>{minionPage?.count ?? run.subagents.length}</span>
          </h3>
          <div className="proof-subagents">
            {run.subagents.map((child) => {
              const verification = child.verification;
              const outcome = minionOutcome(child.status, child.result);
              const execution = outcome.label
                ? `Minion ${outcome.label}`
                : child.status === 'succeeded'
                  ? 'Minion completed'
                  : `Minion ${child.status || 'status unknown'}`;
              return (
                <article key={child.id}>
                  <strong>{child.label || child.purpose}</strong>
                  <span
                    className={
                      verification ? childVerificationStatus[verification.status].className : ''
                    }
                  >
                    {execution}
                    {verification ? ` · ${childVerificationStatus[verification.status].label}` : ''}
                  </span>
                  {verification ? (
                    <div className="proof-child-outcome">
                      <b>
                        {verification.actionRequired ? 'Action required' : 'No action required'}
                      </b>
                      {verification.check ? <span>Check: {verification.check}</span> : null}
                      <span>Observed: {verification.observed}</span>
                    </div>
                  ) : child.result?.summary ? (
                    <div className="proof-child-summary">
                      <ReactMarkdown
                        remarkPlugins={markdownPlugins}
                        components={{ table: MarkdownTable, img: MarkdownImage }}
                      >
                        {child.result.summary}
                      </ReactMarkdown>
                    </div>
                  ) : null}
                  <small>
                    {outcome.reason &&
                    (verification || outcome.reason !== child.result?.summary) ? (
                      <span>{outcome.reason} · </span>
                    ) : null}
                    {child.result
                      ? `${child.result.evidence || 0} findings · ${child.result.changedFiles || 0} changes`
                      : 'No minion result recorded'}{' '}
                    · {child.trace?.runId ? `Trace ${String(child.trace.runId)}` : child.id}
                  </small>
                </article>
              );
            })}
          </div>
          {minionPage?.controls}
        </section>
      ) : null}
    </div>
  );
}

const occurrenceKey = (run: ProofKey) => JSON.stringify([run.agentId, run.sessionId, run.runId]);

function mergeOccurrences(current: ArchiveRunSummary[], incoming: ArchiveRunSummary[]) {
  const seen = new Set(current.map(occurrenceKey));
  return [
    ...current,
    ...incoming.filter((run) => {
      const key = occurrenceKey(run);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  ];
}

type ProofSelection = ProofKey & { eventId?: string };
type ProofShelfProps = {
  selectedAgent: string;
  search: string;
  repository?: ArchiveRepository;
  initialProof?: ProofSelection;
  onOpenEvent?: (event: EventKey) => void;
};
export function ArchiveRunsProof(props: ProofShelfProps) {
  return <ProofShelf key={props.selectedAgent} {...props} />;
}
function ProofShelf({
  selectedAgent,
  search,
  repository = archiveRepository,
  initialProof,
  onOpenEvent,
}: ProofShelfProps) {
  const readerRef = useRef<HTMLElement>(null);
  const [linkedEntry] = useState(Boolean(initialProof));
  useEffect(() => {
    if (linkedEntry) readerRef.current?.focus();
  }, [linkedEntry]);
  const moreRequest = useRef<AbortController | null>(null);
  const [baseline, setBaseline] = useState<ArchiveRunSummary>();
  const [runs, setRuns] = useState<ArchiveRunSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [moreLoading, setMoreLoading] = useState(false);
  const [moreError, setMoreError] = useState('');
  const [selected, setSelected] = useState<ProofSelection | undefined>(initialProof);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const query = search.trim();
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setMoreLoading(false);
    setError('');
    setMoreError('');
    setRuns([]);
    setNextCursor(null);
    setHasMore(false);
    const load = () => {
      void repository
        .listRuns(selectedAgent, abort.signal, null, query)
        .then((page) => {
          if (abort.signal.aborted) return;
          setRuns(mergeOccurrences([], page.items));
          setNextCursor(page.nextCursor);
          setHasMore(page.hasMore);
        })
        .catch((cause) => {
          if (!abort.signal.aborted)
            setError(cause instanceof Error ? cause.message : 'Could not load archive runs.');
        })
        .finally(() => {
          if (!abort.signal.aborted) setLoading(false);
        });
    };
    const timer = query ? window.setTimeout(load, 180) : null;
    if (timer === null) load();
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      abort.abort();
      moreRequest.current?.abort();
    };
  }, [selectedAgent, repository, query]);
  const loadMore = () => {
    if (loading || !hasMore || !nextCursor || moreLoading) return;
    const cursor = nextCursor;
    const abort = new AbortController();
    moreRequest.current = abort;
    setMoreLoading(true);
    setMoreError('');
    repository
      .listRuns(selectedAgent, abort.signal, cursor, query)
      .then((page) => {
        if (abort.signal.aborted) return;
        setRuns((current) => mergeOccurrences(current, page.items));
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
      })
      .catch((cause) => {
        if (!abort.signal.aborted)
          setMoreError(cause instanceof Error ? cause.message : 'Could not load more runs.');
      })
      .finally(() => {
        if (!abort.signal.aborted) setMoreLoading(false);
      });
  };
  return (
    <div className="archive-split-view archive-proof-view">
      <section className="archive-results-pane" aria-label="Archive proof runs">
        <div className="archive-pane-heading">
          <span className="eyebrow">Runs</span>
          <strong>{runs.length} runs</strong>
        </div>
        <div className="archive-session-list">
          {loading ? (
            <section className="archive-empty-state">
              <div className="archive-empty-mark">⌁</div>
              <div>
                <h3>Gathering proof.</h3>
                <p>Loading archived run outcomes.</p>
              </div>
            </section>
          ) : null}
          {error ? (
            <section className="archive-empty-state archive-error">
              <div className="archive-empty-mark">!</div>
              <div>
                <h3>Could not load archive runs.</h3>
                <p>{error}</p>
              </div>
            </section>
          ) : null}
          {!loading && !error && !runs.length ? (
            <section className="archive-empty-state">
              <div className="archive-empty-mark">⌁</div>
              <div>
                <h3>No proof runs found.</h3>
                <p>Try another agent or search.</p>
              </div>
            </section>
          ) : null}
          {!loading && !error
            ? runs.map((run) => (
                <button
                  type="button"
                  className={`archive-session-card proof-run-card${selected && occurrenceKey(selected) === occurrenceKey(run) ? ' selected' : ''}`}
                  key={occurrenceKey(run)}
                  aria-pressed={!!selected && occurrenceKey(selected) === occurrenceKey(run)}
                  onClick={() =>
                    setSelected({
                      runId: run.runId,
                      agentId: run.agentId,
                      sessionId: run.sessionId,
                    })
                  }
                >
                  <div className="archive-session-main">
                    <div className="archive-session-meta">
                      <span>{run.agentName || run.agentId}</span>
                      <span>{date(run.completedAt || run.startedAt)}</span>
                    </div>
                    <h3>{runListTitle(run)}</h3>
                    <RunActivity run={run} />
                  </div>
                  <div className="archive-session-side">
                    <span className={`proof-status-text proof-status-${executionInfo(run).status}`}>
                      {executionInfo(run).label}
                    </span>
                    {run.counts.observations + run.counts.changes + run.counts.verifications >
                      0 && (
                      <span>
                        {run.counts.observations + run.counts.changes + run.counts.verifications}{' '}
                        evidence{run.childSourceComplete === false ? ' found' : ''}
                      </span>
                    )}
                  </div>
                </button>
              ))
            : null}
          {moreError ? <p role="alert">{moreError}</p> : null}
          {hasMore ? (
            <button
              type="button"
              className="archive-load-more"
              disabled={moreLoading}
              onClick={loadMore}
            >
              {moreLoading ? 'Loading more runs…' : 'Load more runs'}
            </button>
          ) : null}
        </div>
      </section>
      <section className="archive-reader-pane" aria-label="Run proof" tabIndex={-1} ref={readerRef}>
        {selected ? (
          <ProofReader
            comparison={{ baseline, setBaseline }}
            key={JSON.stringify([occurrenceKey(selected), selected.eventId])}
            target={selected}
            repository={repository}
            onOpenEvent={onOpenEvent}
          />
        ) : (
          <section className="archive-empty-state archive-reader-placeholder">
            <div className="archive-empty-mark">⌁</div>
            <div>
              <h3>Select a proof run.</h3>
              <p>Choose a run to inspect its outcome, evidence, context, and linked minions.</p>
            </div>
          </section>
        )}
      </section>
    </div>
  );
}

function ProofReader({
  comparison,
  target,
  repository,
  onOpenEvent,
}: {
  comparison: Comparison;
  target: ProofSelection;
  repository: ArchiveRepository;
  onOpenEvent: ProofShelfProps['onOpenEvent'];
}) {
  const [run, setRun] = useState<ArchiveRunDetail | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [pending, setPending] = useState<ArchiveProofSection | 'index' | null>(null);
  const [pageError, setPageError] = useState<{
    section: ArchiveProofSection | 'index';
    message: string;
  } | null>(null);
  const [restarted, setRestarted] = useState(false);
  const request = useRef<AbortController | null>(null);
  const reader = useRef<HTMLDivElement>(null);
  const read = async (signal: AbortSignal, cursor?: string) => {
    const detail = await (cursor
      ? repository.loadRun(target.runId, target.agentId, signal, target.sessionId, cursor)
      : repository.loadRun(target.runId, target.agentId, signal, target.sessionId));
    if (!detail || occurrenceKey(detail) !== occurrenceKey(target))
      throw new Error('Run details did not match the selected session.');
    if (target.eventId && detail.workflowEvent?.id !== target.eventId)
      throw new Error('This run does not match the triggering event.');
    return detail;
  };
  function describe(cause: unknown) {
    return cause instanceof Error && 'status' in cause && cause.status === 404
      ? 'This run is no longer in the archive.'
      : cause instanceof Error
        ? cause.message
        : 'Could not read the run evidence.';
  }
  useEffect(() => {
    const abort = new AbortController();
    setRun(null);
    setError('');
    void read(abort.signal)
      .then((detail) => {
        if (!abort.signal.aborted) setRun(detail);
      })
      .catch((cause: unknown) => {
        if (!abort.signal.aborted) setError(describe(cause));
      });
    return () => {
      abort.abort();
      request.current?.abort();
      request.current = null;
    };
  }, [repository, target, retry]);
  const load = async (section: ArchiveProofSection | 'index') => {
    if (!run || request.current) return;
    const page = section === 'index' ? null : run.pages?.[section];
    const cursor = page?.nextCursor;
    if (
      section === 'index'
        ? run.childIndexState !== 'building'
        : !page?.hasMore || !cursor || run.childIndexState === 'building'
    )
      return;
    const abort = new AbortController();
    request.current = abort;
    setPending(section);
    setPageError(null);
    setRestarted(false);
    try {
      const incoming = await read(abort.signal, cursor ?? undefined);
      if (!abort.signal.aborted)
        setRun(section === 'index' ? incoming : mergeProofPage(run, incoming, section));
    } catch (cause) {
      if (abort.signal.aborted) return;
      if (
        cursor &&
        cause instanceof Error &&
        'status' in cause &&
        cause.status === 400 &&
        (('code' in cause && cause.code === 'archive_cursor_invalid') ||
          cause.message === 'archive_cursor_invalid')
      ) {
        setRun(null);
        setRestarted(true);
        reader.current?.scrollTo?.({ top: 0 });
        try {
          const fresh = await read(abort.signal);
          if (!abort.signal.aborted) setRun(fresh);
        } catch (restartError) {
          if (!abort.signal.aborted) setError(describe(restartError));
        }
      } else {
        setPageError({ section, message: describe(cause) });
      }
    } finally {
      if (request.current === abort) {
        request.current = null;
        setPending(null);
      }
    }
  };
  return (
    <div className="archive-content-body archive-reader-body" ref={reader}>
      {restarted && (
        <p className="proof-refresh-note proof-muted" role="status">
          Run evidence changed.{' '}
          {run ? 'Showing the first pages.' : 'Restarting from the first pages.'}
        </p>
      )}
      {run ? (
        <ProofDetail
          comparison={comparison}
          run={run}
          repository={repository}
          onOpenEvent={onOpenEvent}
          pending={pending}
          pageError={pageError}
          onLoad={load}
        />
      ) : error ? (
        <section className="archive-empty-state archive-error" role="alert">
          <div className="archive-empty-mark">!</div>
          <div>
            <h3>Could not open this run.</h3>
            <p>{error}</p>
            <span className="archive-related-record">
              <button
                type="button"
                className="archive-copy-button"
                onClick={() => setRetry((value) => value + 1)}
              >
                Retry
              </button>
              {target.eventId && onOpenEvent && (
                <TriggeringEventButton
                  event={{ agentId: target.agentId, id: target.eventId }}
                  onOpenEvent={onOpenEvent}
                />
              )}
            </span>
          </div>
        </section>
      ) : (
        <section className="archive-empty-state" role="status">
          <div className="archive-empty-mark">⌁</div>
          <div>
            <h3>Opening proof.</h3>
            <p>Reading the run evidence.</p>
          </div>
        </section>
      )}
    </div>
  );
}
