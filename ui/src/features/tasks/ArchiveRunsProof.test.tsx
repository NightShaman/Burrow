import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ArchiveRunDetail, ArchiveOutcomeCheck } from '../../app/api';
import { ArchiveRunsProof } from './ArchiveRunsProof';
import { archiveRepository, type ArchivePage } from './archiveRepository';

const runsPage = (runs: ArchiveRunDetail[]): ArchivePage<ArchiveRunDetail> => ({
  items: runs,
  nextCursor: null,
  hasMore: false,
});

function run(agentId = 'smatchet'): ArchiveRunDetail {
  return {
    id: 'shared',
    runId: 'shared',
    agentId,
    sessionId: 'default',
    status: 'completed',
    execution: {
      status: 'completed',
      reasonCode: 'run_completed',
      reason: 'Runtime completion recorded.',
      source: 'runtime_receipt',
    },
    toolHistory: { total: 0, completed: 0, failed: 0, pending: 0, unknown: 0 },
    objective: `${agentId} objective`,
    counts: {
      observations: 0,
      changes: 0,
      verifications: 0,
      unresolved: 0,
      failures: 0,
      toolActivities: 0,
      subagents: 0,
    },
    evidence: { observations: [], changes: [], verifications: [], unresolved: [], failures: [] },
    timeline: [],
    references: { trace: null, sourceRefs: [] },
    subagents: [],
  };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const statuses = [
  ['passed', 'verification passed'],
  ['failed', 'verification failed'],
  ['failed_expected', 'verification failed as expected'],
  ['not_run', 'verification not run'],
] as const;
for (const [status, label] of statuses)
  for (const expected of [false, true])
    for (const actionRequired of [false, true]) {
      it(`${status}: expected=${expected}, actionRequired=${actionRequired}`, async () => {
        const value = run();
        value.subagents = [
          {
            id: 'child',
            status: 'succeeded',
            phase: null,
            purpose: 'Child check',
            createdAt: null,
            completedAt: null,
            model: null,
            result: null,
            trace: {},
            verification: {
              status,
              expected,
              actionRequired,
              check: 'test',
              observed: 'receipt outcome',
            },
          },
        ];
        vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([value]));
        vi.spyOn(archiveRepository, 'loadRun').mockResolvedValue(value);
        render(<ArchiveRunsProof selectedAgent="" search="" />);
        fireEvent.click(await screen.findByRole('button', { name: /smatchet objective/ }));
        const outcome = await screen.findByText(`Minion completed · ${label}`);
        expect(outcome.classList.contains('proof-status-failed')).toBe(status === 'failed');
        expect(
          screen.getByText(actionRequired ? 'Action required' : 'No action required'),
        ).toBeTruthy();
        expect(
          screen.queryByText(actionRequired ? 'No action required' : 'Action required'),
        ).toBeNull();
      });
    }

it('keeps aggregate selection agent-qualified and ignores stale detail responses', async () => {
  const first = run('hatchet'),
    second = run('smatchet');
  let finishFirst!: (value: ArchiveRunDetail) => void;
  const pending = new Promise<ArchiveRunDetail>((resolve) => {
    finishFirst = resolve;
  });
  vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([first, second]));
  const load = vi
    .spyOn(archiveRepository, 'loadRun')
    .mockImplementation((_id, agent) => (agent === 'hatchet' ? pending : Promise.resolve(second)));
  const view = render(<ArchiveRunsProof selectedAgent="" search="" />);
  const firstButton = await screen.findByRole('button', { name: /hatchet objective/ });
  const secondButton = screen.getByRole('button', { name: /smatchet objective/ });
  fireEvent.click(firstButton);
  fireEvent.click(secondButton);
  await screen.findByRole('heading', { level: 2, name: 'smatchet objective' });
  await act(async () => finishFirst(first));
  expect(firstButton.classList.contains('selected')).toBe(false);
  expect(secondButton.classList.contains('selected')).toBe(true);
  expect(screen.queryByRole('heading', { level: 2, name: 'hatchet objective' })).toBeNull();
  expect(load).toHaveBeenLastCalledWith('shared', 'smatchet', expect.any(AbortSignal), 'default');
  view.rerender(<ArchiveRunsProof selectedAgent="hatchet" search="" />);
  expect(screen.queryByRole('heading', { level: 2, name: 'smatchet objective' })).toBeNull();
});

it('does not restore pending detail after changing the agent filter', async () => {
  const value = run();
  let finish!: (value: ArchiveRunDetail) => void;
  vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([value]));
  vi.spyOn(archiveRepository, 'loadRun').mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const view = render(<ArchiveRunsProof selectedAgent="" search="" />);
  fireEvent.click(await screen.findByRole('button', { name: /smatchet objective/ }));
  view.rerender(<ArchiveRunsProof selectedAgent="hatchet" search="" />);
  await act(async () => finish(value));
  expect(screen.queryByRole('heading', { level: 2, name: 'smatchet objective' })).toBeNull();
});

it('renders linked child summaries as safe Markdown with chat line breaks', async () => {
  const value = run();
  value.subagents = [
    {
      id: 'child',
      status: 'succeeded',
      phase: null,
      purpose: 'Markdown child',
      createdAt: null,
      completedAt: null,
      model: null,
      trace: {},
      result: {
        summary:
          '## Child reply\n\n**Completed** with `code`\nNext line\n\n- First finding\n- Second finding\n\n```js\nconst done = true;\n```\n\n[Reference](https://example.com)\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[Unsafe](javascript:alert(1))',
        evidence: 2,
        changedFiles: 0,
      },
    },
  ];
  vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([value]));
  vi.spyOn(archiveRepository, 'loadRun').mockResolvedValue(value);
  render(<ArchiveRunsProof selectedAgent="" search="" />);
  fireEvent.click(await screen.findByRole('button', { name: /smatchet objective/ }));
  const heading = await screen.findByRole('heading', { name: 'Child reply', level: 2 });
  const summary = heading.closest('.proof-child-summary')!;
  expect(summary.querySelector('strong')?.textContent).toBe('Completed');
  expect(summary.querySelector('code')?.textContent).toBe('code');
  expect(summary.querySelector('br')).not.toBeNull();
  expect(summary.querySelectorAll('ul > li')).toHaveLength(2);
  expect(summary.querySelector('pre > code')?.textContent).toBe('const done = true;\n');
  expect(screen.getByRole('link', { name: 'Reference' }).getAttribute('href')).toBe(
    'https://example.com',
  );
  expect(summary.querySelector('script, img, [onerror]')).toBeNull();
  expect(screen.getByText('Unsafe').getAttribute('href')).not.toContain('javascript:');
});

it('lazy-loads and expands full redacted tool evidence from the trace API', async () => {
  const value = run();
  value.sessionId = 'proof-session';
  vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([value]));
  vi.spyOn(archiveRepository, 'loadRun').mockResolvedValue(value);
  const trace = vi
    .spyOn(archiveRepository, 'loadRunTrace')
    .mockResolvedValue({ tools: [{ name: 'shell', output: '[REDACTED]' }] });
  render(<ArchiveRunsProof selectedAgent="" search="" />);
  fireEvent.click(await screen.findByRole('button', { name: /smatchet objective/ }));
  const summary = await screen.findByText('Full redacted tool evidence');
  expect(trace).not.toHaveBeenCalled();
  fireEvent.click(summary);
  expect(await screen.findByText(/"output": "\[REDACTED\]"/)).toBeTruthy();
  expect(trace).toHaveBeenCalledWith(
    'shared',
    'smatchet',
    'proof-session',
    expect.any(AbortSignal),
  );
});

it('copies archived proof with real Markdown newlines while preserving literal request text', async () => {
  const value = run();
  value.request = 'Keep literal \\n in user text';
  value.finalAnswer = 'Finished';
  value.evidence.changes = [
    { status: 'validated', text: 'First', sourceRefs: [] },
    { status: 'validated', text: 'Second', sourceRefs: [] },
  ] as ArchiveRunDetail['evidence']['changes'];
  vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([value]));
  vi.spyOn(archiveRepository, 'loadRun').mockResolvedValue(value);
  const copy = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('isSecureContext', true);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  render(<ArchiveRunsProof selectedAgent="" search="" />);
  fireEvent.click(await screen.findByRole('button', { name: /smatchet objective/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Copy proof as Markdown' }));
  expect(copy).toHaveBeenCalledOnce();
  const text = copy.mock.calls[0][0] as string;
  expect(text).toContain('# smatchet objective\n- Agent: smatchet\n- Execution: Completed');
  expect(text).toContain('## Request\n\nKeep literal \\n in user text');
  expect(text).toContain('## Agent response\n\nFinished');
  expect(text).toContain('### Actions / changes\n- **validated** First\n- **validated** Second');
  expect(text).toContain('## Timeline\n_No timeline evidence recorded._');
  expect(text.replace(value.request, '')).not.toContain('\\n');
  vi.unstubAllGlobals();
});

it('searches for unloaded runs and paginates the same query, then restores browsing when cleared', async () => {
  const latest = run('smatchet');
  const older = { ...run('ratchet'), runId: 'default-1794944873459' };
  const another = { ...run('ratchet'), runId: 'next-result', objective: 'Another match' };
  const list = vi
    .spyOn(archiveRepository, 'listRuns')
    .mockImplementation(async (_agent, _signal, cursor, query) => {
      if (query !== older.runId)
        return { ...runsPage([latest]), hasMore: true, nextCursor: 'unfiltered' };
      return cursor
        ? runsPage([another])
        : { ...runsPage([older]), hasMore: true, nextCursor: 'filtered' };
    });
  const view = render(<ArchiveRunsProof selectedAgent="" search="" />);
  await screen.findByRole('button', { name: /smatchet objective/ });
  view.rerender(<ArchiveRunsProof selectedAgent="" search={` ${older.runId} `} />);
  expect(screen.queryByRole('button', { name: 'Load more runs' })).toBeNull();
  await screen.findByRole('button', { name: /ratchet objective/ });
  expect(list).toHaveBeenLastCalledWith('', expect.any(AbortSignal), null, older.runId);
  fireEvent.click(screen.getByRole('button', { name: 'Load more runs' }));
  await screen.findByRole('button', { name: /Another match/ });
  expect(list).toHaveBeenLastCalledWith('', expect.any(AbortSignal), 'filtered', older.runId);
  view.rerender(<ArchiveRunsProof selectedAgent="" search=" " />);
  await screen.findByRole('button', { name: /smatchet objective/ });
  expect(screen.queryByRole('button', { name: /ratchet objective/ })).toBeNull();
  expect(list).toHaveBeenLastCalledWith('', expect.any(AbortSignal), null, '');
});

it('debounces typing and ignores a stale search page after the query changes', async () => {
  const stale = run('hatchet');
  const current = run('ratchet');
  const list = vi.spyOn(archiveRepository, 'listRuns');
  list.mockResolvedValueOnce(runsPage([stale]));
  let finishOldPage!: (page: ArchivePage<ArchiveRunDetail>) => void;
  list.mockReturnValueOnce(
    new Promise((resolve) => {
      finishOldPage = resolve;
    }),
  );
  list.mockResolvedValueOnce(runsPage([current]));
  const view = render(<ArchiveRunsProof selectedAgent="ratchet" search="" />);
  await screen.findByRole('button', { name: /hatchet objective/ });
  view.rerender(<ArchiveRunsProof selectedAgent="ratchet" search="de" />);
  view.rerender(<ArchiveRunsProof selectedAgent="ratchet" search="default" />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenLastCalledWith('ratchet', expect.any(AbortSignal), null, 'default');
  const oldSignal = list.mock.lastCall?.[1];
  view.rerender(<ArchiveRunsProof selectedAgent="ratchet" search="default-1794944873459" />);
  await screen.findByRole('button', { name: /ratchet objective/ });
  expect(oldSignal?.aborted).toBe(true);
  await act(async () => finishOldPage(runsPage([stale])));
  expect(screen.queryByRole('button', { name: /hatchet objective/ })).toBeNull();
});

it('merges overlapping pages and opens same-run occurrences by session', async () => {
  const first = run();
  const second = { ...first, sessionId: 'second', objective: 'Second occurrence' };
  const third = { ...first, runId: 'third', objective: 'Third occurrence' };
  vi.spyOn(archiveRepository, 'listRuns')
    .mockResolvedValueOnce({ items: [first], nextCursor: 'next', hasMore: true })
    .mockResolvedValueOnce(runsPage([first, second, first, third]));
  const load = vi.spyOn(archiveRepository, 'loadRun').mockResolvedValue(second);
  render(<ArchiveRunsProof selectedAgent="" search="" />);
  fireEvent.click(await screen.findByRole('button', { name: /load more/i }));
  const row = await screen.findByRole('button', { name: /Second occurrence/ });
  expect(screen.getByRole('button', { name: /Third occurrence/ })).toBeTruthy();
  const original = screen.getByRole('button', { name: /smatchet objective/ });
  fireEvent.click(row);
  expect(load).toHaveBeenCalledWith('shared', 'smatchet', expect.any(AbortSignal), 'second');
  expect(row.classList.contains('selected')).toBe(true);
  expect(original.classList.contains('selected')).toBe(false);
  expect(await screen.findByRole('heading', { level: 2, name: 'Second occurrence' })).toBeTruthy();
});

const checkedAt = '2026-11-24T20:45:21.000Z';
function checkReceipt(status: ArchiveOutcomeCheck['status']): ArchiveOutcomeCheck {
  const absent = status === 'unverified';
  const repository = 'GoblinKing-Burrow/Burrow',
    version = '2026.11.24';
  const artifact = {
    sourceTreeSha: 'a'.repeat(40),
    imageRepository: 'ghcr.io/example/burrow',
    imageId: `sha256:${'b'.repeat(64)}`,
  };
  return {
    schemaVersion: 1,
    kind: 'outcome-check',
    verifier: 'github_public_release',
    status,
    checkedAt,
    expected: { repository, version, artifact },
    observed: {
      repository,
      version: absent ? null : status === 'mismatch' ? '2026.11.23' : version,
      artifact: absent
        ? { sourceTreeSha: null }
        : {
            ...artifact,
            imageId: status === 'mismatch' ? `sha256:${'c'.repeat(64)}` : artifact.imageId,
            manifestDigest: `sha256:${'d'.repeat(64)}`,
          },
    },
    reasonCode: absent ? 'tag_missing' : status,
    reason: absent
      ? 'No public tag found for 2026.11.24.'
      : status === 'mismatch'
        ? 'Public version and image do not match the intended release.'
        : 'The public tree and image match.',
    evidenceSources: [
      {
        kind: 'github_ref',
        url: `https://api.github.com/repos/${repository}/git/ref/tags/${version}`,
        checkedAt,
        statusCode: absent ? 404 : 200,
      },
    ],
    intentSource: { kind: 'caller_supplied', sourceRefs: [] },
  };
}
async function openProof(value: ArchiveRunDetail) {
  vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([value]));
  vi.spyOn(archiveRepository, 'loadRun').mockResolvedValue(value);
  render(<ArchiveRunsProof selectedAgent="" search="" />);
  fireEvent.click(await screen.findByRole('button', { name: /smatchet objective/ }));
  await screen.findByRole('heading', { name: 'smatchet objective', level: 2 });
}
for (const status of ['verified', 'mismatch', 'unverified'] as const) {
  it(`keeps green workflow, completed handling and ${status} publication independent in Proof and Markdown`, async () => {
    const value = run(),
      check = checkReceipt(status);
    value.workflowEvent = {
      workflow: 'Public promotion',
      conclusion: 'success',
      runId: 421,
      runAttempt: 2,
    };
    value.evidence.verifications.push({
      status: 'observed',
      text: 'Native receipt',
      sourceRefs: [],
      outcomeCheck: check,
    });
    value.timeline.push({
      kind: 'verification',
      ts: checkedAt,
      status: 'observed',
      evidence: 'outcome_check',
      summary: `Release check: ${status}`,
    });
    value.counts.verifications = 1;
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('isSecureContext', true);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: copy },
    });
    try {
      await openProof(value);
      expect(
        screen.getByText('GitHub conclusion: success · Public promotion #421 · attempt 2'),
      ).toBeTruthy();
      expect(screen.getByText('Completed', { selector: '.proof-status-badge' })).toBeTruthy();
      expect(screen.getByText(check.reason)).toBeTruthy();
      const expected = within(screen.getByText('Expected (caller supplied)').parentElement!);
      const observed = within(screen.getByText('Observed', { exact: true }).parentElement!);
      expect(expected.getByText(check.expected.version)).toBeTruthy();
      expect(expected.getByText(check.expected.artifact.imageId!)).toBeTruthy();
      expect(
        observed.getAllByText(check.observed.version ?? 'Not observed').length,
      ).toBeGreaterThan(0);
      expect(
        observed.getAllByText(check.observed.artifact.sourceTreeSha ?? 'Not observed').length,
      ).toBeGreaterThan(0);
      expect(
        observed.getAllByText(check.observed.artifact.imageId ?? 'Not observed').length,
      ).toBeGreaterThan(0);
      const verdict = screen.getByText(status, {
        exact: false,
        selector: '.proof-outcome-heading strong',
      });
      expect(verdict.textContent?.toLowerCase()).toBe(status);
      expect(screen.getByText(`Release check: ${status}`)).toBeTruthy();
      expect(screen.getByText(/^Checked /).getAttribute('datetime')).toBe(check.checkedAt);
      fireEvent.click(screen.getByText(/Evidence sources: api.github.com/));
      expect(screen.getByText(check.evidenceSources[0].url, { exact: false })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Copy proof as Markdown' }));
      const text = copy.mock.calls[0][0] as string;
      for (const part of [
        check.checkedAt,
        check.expected.version,
        check.expected.artifact.sourceTreeSha,
        check.observed.version ?? 'Not observed',
        check.reason,
        check.evidenceSources[0].url,
        `HTTP ${check.evidenceSources[0].statusCode}`,
        'Burrow handling / execution: Completed',
        'GitHub conclusion: success',
        `Public release: ${verdict.textContent}`,
        'Expected (caller supplied)',
        'Observed:',
      ])
        expect(text).toContain(part);
      if (check.observed.artifact.manifestDigest)
        expect(text).toContain(check.observed.artifact.manifestDigest);
    } finally {
      vi.unstubAllGlobals();
    }
  });
}
it('does not infer a publication check from plain evidence or the agent’s final answer', async () => {
  const value = run();
  value.workflowEvent = { conclusion: 'success' };
  value.finalAnswer = 'Publication verified.';
  value.evidence.verifications.push({
    text: 'Build tests passed',
    status: 'validated',
    sourceRefs: [],
  });
  await openProof(value);
  expect(screen.getByText('No outcome check recorded.')).toBeTruthy();
  expect(screen.getByText('Build tests passed')).toBeTruthy();
  expect(screen.queryByText('Public release')).toBeNull();
  expect(screen.getByText('No timeline evidence recorded.')).toBeTruthy();
});
it('keeps historical Proof empty states without inventing workflow handling or a missing check', async () => {
  await openProof(run());
  expect(screen.getAllByText('No verification recorded.').length).toBeGreaterThan(0);
  expect(
    screen.queryByText(/GitHub conclusion|Burrow handling|No outcome check recorded/),
  ).toBeNull();
});

it.each(['missing', 'wrong delivery'] as const)(
  'never shows another Proof after a %s detail read and keeps the event return',
  async (failure) => {
    const value = run();
    value.workflowEvent = { id: 'other-delivery' };
    vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([]));
    const read = vi.spyOn(archiveRepository, 'loadRun');
    if (failure === 'missing')
      read.mockRejectedValue(Object.assign(new Error('run_not_found'), { status: 404 }));
    else read.mockResolvedValue(value);
    const back = vi.fn();
    render(
      <ArchiveRunsProof
        selectedAgent=""
        search=""
        initialProof={{ ...value, eventId: 'delivery-b' }}
        onOpenEvent={back}
      />,
    );
    expect((await screen.findByRole('alert')).textContent).toContain(
      failure === 'missing' ? 'no longer in the archive' : 'does not match the triggering event',
    );
    expect(screen.queryByRole('heading', { level: 2, name: value.objective! })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open triggering event' }));
    expect(back).toHaveBeenCalledWith({ id: 'delivery-b', agentId: value.agentId });
  },
);

it('keeps verbose objectives out of list names while opening the full scoped proof', async () => {
  const first = { ...run('sender'), objective: null };
  const objective = `A quiet afternoon.\n\n${'Another paragraph about the afternoon. '.repeat(16)}Final sentence.`;
  const second = { ...run('recipient'), objective };
  vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([first, second]));
  const load = vi.spyOn(archiveRepository, 'loadRun').mockResolvedValue(second);
  render(<ArchiveRunsProof selectedAgent="" search="" />);
  const list = within(await screen.findByRole('region', { name: 'Archive proof runs' }));
  const missing = await list.findByRole('button', { name: /sender.*No objective recorded/ });
  expect(missing.textContent).not.toContain(first.runId);
  expect(missing.textContent).not.toMatch(/0 tool|0 unresolved|0 evidence|—/);
  expect(within(missing).getAllByText('Completed')).toHaveLength(1);
  const card = list.getByRole('button', { name: /A quiet afternoon\. Another paragraph/ });
  expect(within(card).getByRole('heading').textContent).toMatch(/^.{1,140}…$/u);
  expect(card.textContent).not.toContain('Final sentence.');
  fireEvent.click(card);
  await screen.findByRole('heading', { level: 2, name: /A quiet afternoon\..*Final sentence\./ });
  expect(load).toHaveBeenCalledWith(first.runId, 'recipient', expect.any(AbortSignal), 'default');
});

it('preserves meaningful counts and does not headline an ID-only objective', async () => {
  const value = run();
  value.objective = `  ${value.runId} `;
  value.status = 'warning';
  value.toolHistory = { total: 1, completed: 0, failed: 1, pending: 0, unknown: 0 };
  Object.assign(value.counts, {
    toolActivities: 1,
    unresolved: 2,
    observations: 1,
    changes: 3,
    verifications: 2,
  });
  vi.spyOn(archiveRepository, 'listRuns').mockResolvedValue(runsPage([value]));
  render(<ArchiveRunsProof selectedAgent="" search="" />);
  const card = within(await screen.findByRole('button', { name: /No objective recorded/ }));
  expect(card.getByText('Completed')).toBeTruthy();
  expect(card.getByText('2 verification records · Tools: 1 failed attempt')).toBeTruthy();
  expect(card.getByText('6 evidence')).toBeTruthy();
});

it('separates completed execution, failed attempts, and missing verification without active todo claims', async () => {
  const value = run();
  value.status = 'warning';
  value.toolHistory = { total: 3, completed: 1, failed: 2, pending: 0, unknown: 0 };
  value.counts.unresolved = 2;
  value.finalAnswer = 'Done, and verified!';
  value.evidence.unresolved = [
    { text: 'An earlier tool attempt failed.', status: 'unresolved', sourceRefs: [] },
  ];
  value.timeline = [
    {
      kind: 'tool_result',
      status: 'failed',
      summary: 'Command failed · exit: 2 · Invalid argument',
      evidence: 'session_execution',
    },
  ];
  await openProof(value);
  const summary = within(document.querySelector('.proof-run-summary')! as HTMLElement);
  expect(summary.getByText('Completed')).toBeTruthy();
  expect(summary.getByText('No verification recorded')).toBeTruthy();
  expect(summary.getByText('2 failed attempts · 1 completed')).toBeTruthy();
  expect(summary.getByText('Recorded attempts, not an open-work list.')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Agent response' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Final outcome' })).toBeNull();
  expect(screen.queryByText('Warning')).toBeNull();
  expect(screen.getByText('Command failed · exit: 2 · Invalid argument')).toBeTruthy();
  expect(
    screen.getByText('Recorded during this run; may include earlier failed attempts.'),
  ).toBeTruthy();
});

for (const status of [
  'running',
  'failed',
  'cancelled',
  'interrupted',
  'superseded',
  'not_recorded',
] as const) {
  it(`uses canonical ${status} in both list and detail despite legacy completed`, async () => {
    const value = run();
    value.execution = {
      status,
      reason: `Reason for ${status}`,
      reasonCode: status,
      source:
        status === 'running'
          ? 'continuity_state'
          : status === 'not_recorded'
            ? 'not_recorded'
            : 'runtime_receipt',
    };
    value.finalAnswer = 'A response does not establish completion.';
    await openProof(value);
    const row = screen.getByRole('button', { name: /smatchet objective/ });
    const expected =
      status === 'not_recorded' ? 'Not recorded' : status[0].toUpperCase() + status.slice(1);
    expect(within(row).getByText(expected)).toBeTruthy();
    const summary = within(screen.getByRole('region', { name: 'Run proof' })).getByText(expected, {
      selector: '.proof-status-badge',
    });
    expect(summary).toBeTruthy();
    expect(screen.getByText(`Reason for ${status}`)).toBeTruthy();
    expect(screen.queryByText('Completed', { selector: '.proof-status-badge' })).toBeNull();
  });
}

it('is honest with older Core: no canonical execution or tool summary is not inferred from legacy success', async () => {
  const value = run();
  delete value.execution;
  delete value.toolHistory;
  value.finalAnswer = 'Successfully completed and verified.';
  await openProof(value);
  expect(screen.getByText('Not recorded', { selector: '.proof-status-badge' })).toBeTruthy();
  expect(screen.getByText('Tool results not summarized')).toBeTruthy();
  expect(
    screen.getByText('This archive does not include a canonical execution record.'),
  ).toBeTruthy();
  expect(screen.queryByText('Verified', { exact: true })).toBeNull();
});

it('shows pending results as history for terminal runs, and awaiting only for canonical running', async () => {
  const value = run();
  value.toolHistory = { total: 2, completed: 0, failed: 0, pending: 1, unknown: 1 };
  await openProof(value);
  expect(screen.getByText('1 result not recorded · 1 unknown')).toBeTruthy();
  expect(screen.queryByText(/awaiting result/)).toBeNull();
});

it('does not let a verified release check mask another failed verification record', async () => {
  const value = run();
  value.evidence.verifications = [
    {
      text: 'Release receipt',
      status: 'observed',
      sourceRefs: [],
      outcomeCheck: checkReceipt('verified'),
    },
    { text: 'Browser check failed', status: 'failed', sourceRefs: [] },
  ];
  value.counts.verifications = 2;
  await openProof(value);
  const label = within(document.querySelector('.proof-run-summary')! as HTMLElement).getByText(
    '1 verified · 1 other record · 1 failed',
  );
  expect(label.classList.contains('proof-status-failed')).toBe(true);
  expect(label.classList.contains('proof-status-verified')).toBe(false);
});

it('headlines failed plain verification evidence without calling other records verified', async () => {
  const value = run();
  value.evidence.verifications = [{ text: 'A failed test', status: 'failed', sourceRefs: [] }];
  value.counts.verifications = 1;
  await openProof(value);
  const label = within(document.querySelector('.proof-run-summary')! as HTMLElement).getByText(
    '1 verification record · 1 failed',
  );
  expect(label.classList.contains('proof-status-failed')).toBe(true);
});

it('uses explicit cursorless index continuation and replaces the preview', async () => {
  const first = { ...run(), childIndexState: 'building' as const, childSourceComplete: false };
  const partial = { ...first, childIndexState: 'partial' as const };
  const extra = (summary: string) => ({
    kind: 'test',
    status: 'observed',
    summary,
    evidence: 'fixture',
  });
  first.timeline = [extra('Temporary index preview')];
  partial.timeline = [extra('Available record')];
  const repository = {
    ...archiveRepository,
    listRuns: vi.fn().mockResolvedValue(runsPage([first])),
    loadRun: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(partial),
  };
  render(
    <ArchiveRunsProof selectedAgent="" search="" repository={repository} initialProof={first} />,
  );
  const next = await screen.findByRole('button', { name: 'Continue indexing' });
  expect(screen.queryByText('No verification recorded', { exact: true })).toBeNull();
  expect(repository.loadRun).toHaveBeenCalledTimes(1);
  fireEvent.click(next);
  await screen.findByText('Some minion records are unavailable');
  expect(screen.queryByText('Temporary index preview')).toBeNull();
  expect(screen.getByText('Available record')).toBeTruthy();
  expect(repository.loadRun).toHaveBeenLastCalledWith(
    'shared',
    'smatchet',
    expect.any(AbortSignal),
    'default',
  );
  expect(screen.queryByRole('button', { name: 'Continue indexing' })).toBeNull();
});

it('advances past an unavailable-only page, prepends timeline, retries the exact cursor and resets all pages on a 400', async () => {
  const event = (summary: string) => ({
    kind: 'test',
    status: 'observed',
    summary,
    evidence: 'fixture',
  });
  const issue = (text: string) => ({ text, status: 'unresolved' as const, sourceRefs: [] });
  const page = (
    total: number,
    returned: number,
    offset: number,
    nextCursor: string | null,
    unavailable = 0,
  ) => ({
    total,
    returned,
    omitted: total - returned,
    offset,
    hasMore: !!nextCursor,
    nextCursor,
    unavailable,
  });
  const first = {
    ...run(),
    timeline: [event('Newer event')],
    pages: { timeline: page(2, 1, 0, 't1'), unresolved: page(3, 0, 0, 'u1', 1) },
  };
  const fresh = { ...run(), timeline: [event('Fresh evidence')] };
  const loadRun = vi.fn(
    async (
      _run: string,
      _agent: string,
      _signal: AbortSignal,
      _session: string,
      cursor?: string,
    ) => {
      if (!cursor) return loadRun.mock.calls.length === 1 ? first : fresh;
      if (cursor === 't1')
        return {
          ...run(),
          timeline: [event('Earlier event')],
          pages: { timeline: page(2, 1, 1, null) },
        };
      if (cursor === 'u1') {
        if (loadRun.mock.calls.filter((call) => call[4] === 'u1').length === 1)
          throw new Error('Temporary error');
        return {
          ...run(),
          evidence: { ...run().evidence, unresolved: [issue('Loaded issue')] },
          pages: { unresolved: page(3, 1, 1, 'u2') },
        };
      }
      throw Object.assign(new Error('Stale page'), { status: 400, code: 'archive_cursor_invalid' });
    },
  );
  const repository = {
    ...archiveRepository,
    listRuns: vi.fn().mockResolvedValue(runsPage([first])),
    loadRun,
  };
  render(
    <ArchiveRunsProof selectedAgent="" search="" repository={repository} initialProof={first} />,
  );
  expect(await screen.findByText(/1 unavailable/)).toBeTruthy();
  expect(screen.queryByText('No issues recorded.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Load earlier timeline events' }));
  await screen.findByText('Earlier event');
  expect([...document.querySelectorAll('.proof-timeline p')].map((e) => e.textContent)).toEqual([
    'Earlier event',
    'Newer event',
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Load more recorded issues' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry loading recorded issues' }));
  await screen.findByText('Loaded issue');
  expect(screen.getByText('Earlier event')).toBeTruthy();
  expect(screen.getByText(/1 unavailable/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Load more recorded issues' }));
  await screen.findByText('Fresh evidence');
  expect(screen.queryByText('Loaded issue')).toBeNull();
  expect(screen.queryByText('Earlier event')).toBeNull();
  expect(loadRun.mock.calls.map((call) => call[4])).toEqual([
    undefined,
    't1',
    'u1',
    'u1',
    'u2',
    undefined,
  ]);
});
it('attributes webhook proof and Markdown without inventing a GitHub conclusion', async () => {
  const value = run();
  value.workflowEvent = {
    sourceType: 'webhook',
    sourceId: 'graf',
    sourceName: 'Grafana',
    id: 'evt',
    name: 'ABS cooled',
  };
  const copy = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('isSecureContext', true);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  try {
    await openProof(value);
    const label = 'Webhook · Grafana · ABS cooled';
    expect(screen.getByText(label)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy proof as Markdown' }));
    expect(copy.mock.calls[0][0]).toContain(label);
    expect(copy.mock.calls[0][0]).not.toContain('GitHub');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('distinguishes missing historical telemetry from zero matches', async () => {
  await openProof(run());
  expect(screen.getAllByText('Telemetry unavailable')).toHaveLength(2);
  expect(screen.queryByText(/Candidates 0/)).toBeNull();
});

it('shows dispatched hints as inert text and keeps historical data out of Copy proof', async () => {
  const value = run();
  const common = {
    status: 'surfaced',
    elapsedMs: 0,
    candidates: 2,
    selected: 1,
    bytes: 270,
    timedOut: false,
    failed: false,
    reason: null,
  } as const;
  value.context = {
    budget: null,
    compression: null,
    attachments: 0,
    studders: {
      brain: { ...common, suggestions: [{ id: 'one', title: 'Workbench notes' }] },
      session: {
        ...common,
        timedOut: true,
        suggestions: [
          {
            ref: '[message:a:old:two]',
            speaker: 'operator',
            excerpt: '![10mm](https://invalid.test/track)',
          },
        ],
      },
    },
  };
  const copy = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('isSecureContext', true);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  try {
    await openProof(value);
    expect(screen.getByText('Brain ID: one')).toBeTruthy();
    expect(screen.getByText('Workbench notes')).toBeTruthy();
    expect(screen.getByText('Surfaced · Partial timeout')).toBeTruthy();
    expect(screen.getAllByText('0 ms · Candidates 2 · Selected 1 · Context 270 B')).toHaveLength(2);
    expect(screen.getByText('[message:a:old:two]')).toBeTruthy();
    expect(screen.getByText('![10mm](https://invalid.test/track)')).toBeTruthy();
    expect(document.querySelector('.proof-studders img, .proof-studders a')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Copy proof as Markdown' }));
    expect(copy.mock.calls[0][0]).toContain('Session Studder: Surfaced · Partial timeout');
    expect(copy.mock.calls[0][0]).not.toMatch(/Workbench notes|message:a:old|invalid.test/);
  } finally {
    vi.unstubAllGlobals();
  }
});
