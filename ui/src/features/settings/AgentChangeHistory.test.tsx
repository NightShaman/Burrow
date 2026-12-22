import { cleanup, render, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi, afterEach } from 'vitest';
import { api, type ArchiveRunSummary } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { RunRevisions } from '../tasks/RunRevisions';
import { AgentChangeHistory } from '../tasks/AgentChangeHistory';
vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const request = vi.mocked(api);
const row = {
  id: '12',
  agentId: null,
  kind: 'document',
  key: 'Rules',
  actor: { type: 'operator' },
  at: '2026-12-19T20:40:00Z',
  before: 'Keep\nold',
  after: 'Keep\nnew',
  currentRevision: 'current',
};
const { id, agentId, kind, key, actor, at } = row;
const page = { changes: [{ id, agentId, kind, key, actor, at }], nextCursor: 'a/b' };
const changed = vi.fn(async () => {});
function mount() {
  render(
    <ConfirmProvider>
      <AgentChangeHistory agentId="a/b" onAgentsChanged={changed} />
    </ConfirmProvider>,
  );
}
afterEach(() => {
  cleanup();
  request.mockReset();
  changed.mockClear();
});
for (const side of ['before', 'after'])
  it(`confirms global ${side} with detail revision and refreshes after success`, async () => {
    request
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ change: { ...row, currentRevision: 'fresh' } })
      .mockResolvedValueOnce({ ok: true, changed: true, revision: '13' })
      .mockResolvedValueOnce(page);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /Global · Rules/ }));
    expect((await screen.findByText('old')).tagName).toBe('MARK');
    expect(screen.getByText('new').tagName).toBe('MARK');
    fireEvent.click(screen.getByText(`Restore ${side}`));
    expect((await screen.findByRole('alertdialog')).textContent).toContain('global settings');
    expect(request).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await screen.findByText('Revision restored.');
    expect(request).toHaveBeenNthCalledWith(
      3,
      '/api/agents/a%2Fb/change-history/12/restore',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ side, expectedRevision: 'fresh' }),
      }),
    );
    expect(changed).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledTimes(4);
  });
it('rejects stale writes without retry and keeps paging independent', async () => {
  request
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ change: row })
    .mockRejectedValueOnce({ status: 409, code: 'revision_conflict' })
    .mockResolvedValueOnce({ changes: [{ ...row, id: '11', key: 'Skills' }] });
  mount();
  fireEvent.click(await screen.findByText(/Global · Rules/));
  fireEvent.click(await screen.findByText('Restore after'));
  fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
  expect((await screen.findByRole('alert')).textContent).toContain('current value changed');
  expect(screen.queryByText('Restore after')).toBeNull();
  fireEvent.click(screen.getByText('Older changes'));
  await screen.findByText(/Global · Skills/);
  expect(request.mock.calls[3][0]).toContain('before=a%2Fb');
  expect(changed).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toBeTruthy();
});
const run = { agentId: 'a/b', sessionId: 'new', runId: 'shared' } as ArchiveRunSummary;
function compare() {
  render(
    <RunRevisions
      run={run}
      comparison={{ baseline: { ...run, sessionId: 'old' }, setBaseline: vi.fn() }}
    />,
  );
}
it('compares exact occurrences, retaining globals and missing keys separately', async () => {
  request
    .mockResolvedValueOnce({
      changes: [row, { ...row, id: '14', agentId: 'a/b', after: ['read'] }],
    })
    .mockResolvedValueOnce({ changes: [{ ...row, id: '9', after: 'Keep\npinned' }] });
  compare();
  fireEvent.click(await screen.findByText(/Changed · 9 → 12/));
  expect(screen.getByText(/Changed · Not recorded → 14/)).toBeTruthy();
  expect((await screen.findByText('pinned')).tagName).toBe('MARK');
  expect(request.mock.calls.map(([path]) => path)).toEqual(
    ['new', 'old'].map((s) => `/api/agents/a%2Fb/change-history/runs/shared?sessionId=${s}`),
  );
  expect(screen.queryByText('Restore before')).toBeNull();
});
it('does not compare missing run evidence as empty configuration', async () => {
  request.mockResolvedValueOnce(page).mockRejectedValueOnce({ status: 404 });
  compare();
  expect((await screen.findByRole('alert')).textContent).toContain('pinned run');
  expect(screen.queryByText(/Changed ·/)).toBeNull();
});
it('discards a late selection after switching revisions', async () => {
  let finish!: (v: unknown) => void;
  request
    .mockResolvedValueOnce({ changes: [row, { ...row, id: '10', key: 'Tools' }] })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce({ change: { ...row, id: '10', key: 'Tools', after: 'Tools text' } });
  mount();
  fireEvent.click(await screen.findByText(/Global · Rules/));
  fireEvent.click(screen.getByText(/Global · Tools/));
  await screen.findByText('Tools text');
  finish({ change: row });
  await waitFor(() => expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true));
  expect(screen.queryByText('new')).toBeNull();
});

it('shows a raw baseline profile without inventing a prior value or timestamp', async () => {
  const change = {
    ...row,
    kind: 'profile',
    actor: { type: 'system', id: 'baseline' },
    before: null,
    at: 'invalid',
  };
  request
    .mockResolvedValueOnce({
      changes: [{ id, agentId, kind: change.kind, key, actor: change.actor }],
    })
    .mockResolvedValueOnce({ change });
  mount();
  fireEvent.click(await screen.findByText(/Global · Rules/));
  await screen.findByText('Restore after');
  expect(screen.queryByText('Restore before')).toBeNull();
  expect(screen.getAllByText(/Time unavailable/)).toHaveLength(2);
  expect(Array.from(document.querySelectorAll('pre'), (p) => p.textContent)).toEqual([
    'Not recorded',
    row.after,
  ]);
});
it.each([
  ['identity', 'agent'],
  ['global_profile', 'rules'],
  ['identity', 'chat'],
  ['profile', 'rules'],
])('handles null %s/%s on either side', async (kind, key) => {
  const change = { ...row, kind, key, before: null, after: null, agentId: 'a/b' };
  request.mockResolvedValueOnce({ changes: [change] }).mockResolvedValueOnce({ change });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Changed By:/ }));
  await screen.findByText('After');
  expect(screen.queryAllByRole('button', { name: /Restore/ })).toHaveLength(
    kind === 'profile' || key === 'chat' ? 2 : 0,
  );
});
it.each([true, false])(
  'reports a rejected restore separately from an unchanged value (rejected: %s)',
  async (rejected) => {
    request.mockResolvedValueOnce(page).mockResolvedValueOnce({ change: row });
    if (rejected) request.mockRejectedValueOnce({ status: 409, code: 'revision_not_restorable' });
    else
      request
        .mockResolvedValueOnce({ ok: true, changed: false, revision: '12' })
        .mockResolvedValueOnce(page);
    mount();
    fireEvent.click(await screen.findByText(/Global · Rules/));
    fireEvent.click(await screen.findByText('Restore after'));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    await screen.findByText(rejected ? /cannot be restored/ : /already matches/);
    expect(changed).not.toHaveBeenCalled();
    expect(screen.queryByText('Revision restored.')).toBeNull();
  },
);
it.each([
  ['restored text', 'same', 'same', 'Unchanged'],
  ['reordered keys', { nested: [{ a: 1, b: null }] }, { nested: [{ b: null, a: 1 }] }, 'Unchanged'],
  ['ordered arrays', { items: [1, 2] }, { items: [2, 1] }, 'Changed'],
  ['two tombstones', null, null, 'Unchanged'],
  ['typed values', null, 'null', 'Changed'],
  ['missing pinned row', undefined, null, 'Changed'],
  ['missing selected row', null, undefined, 'Changed'],
] as const)('compares run values independently of revision IDs: %s', async (_, a, b, status) => {
  request
    .mockResolvedValueOnce({ changes: b === undefined ? [] : [{ ...row, id: '14', after: b }] })
    .mockResolvedValueOnce({ changes: a === undefined ? [] : [{ ...row, id: '9', after: a }] });
  compare();
  const summary = await screen.findByText(
    (_, el) =>
      el?.tagName === 'SUMMARY' &&
      !!el.textContent?.endsWith(
        ` · ${status} · ${a === undefined ? 'Not recorded' : '9'} → ${b === undefined ? 'Not recorded' : '14'}`,
      ),
  );
  fireEvent.click(summary);
  await screen.findByText('Pinned run');
  if (status === 'Unchanged') expect(document.querySelector('.revision-pair mark')).toBeNull();
});
it('lists changes for the affected agent with independent actor names', async () => {
  request.mockResolvedValueOnce({
    changes: [
      {
        ...row,
        agentId: 'smatchet',
        kind: 'profile',
        key: 'AGENT_RULES',
        actor: { type: 'agent', id: 'hatchet' },
      },
      { ...row, id: '10', agentId: 'smatchet', kind: 'skill', key: 'example' },
    ],
  });
  render(
    <ConfirmProvider>
      <AgentChangeHistory
        agentId="smatchet"
        agentNames={
          new Map([
            ['hatchet', 'Hatchet'],
            ['smatchet', 'Smatchet'],
          ])
        }
        operatorName="Goblin King"
        onAgentsChanged={changed}
      />
    </ConfirmProvider>,
  );
  await screen.findByRole('button', { name: / - Important Notes Changed By: Hatchet/ });
  expect(
    screen.getByRole('button', { name: / - Agent Skills Changed By: Goblin King/ }),
  ).toBeTruthy();
  expect(request.mock.calls[0][0]).toBe('/api/agents/smatchet/change-history?limit=25');
});
it('pages the combined timeline in server order and restores the affected agent, not the actor', async () => {
  const change = {
    ...row,
    id: '13',
    agentId: 'alpha',
    actor: { type: 'agent', id: 'beta' },
    at: '2026-12-20T01:00:00Z',
  };
  request
    .mockResolvedValueOnce({ changes: [change, row], nextCursor: 'a/b' })
    .mockResolvedValueOnce({
      changes: [{ ...change, id: '10', agentId: 'beta', at: '2026-12-18T10:00:00Z' }],
    })
    .mockResolvedValueOnce({ change })
    .mockResolvedValueOnce({ ok: true, changed: true })
    .mockResolvedValueOnce(page);
  render(
    <ConfirmProvider>
      <AgentChangeHistory agentId="" />
    </ConfirmProvider>,
  );
  fireEvent.click(await screen.findByText('Older changes'));
  await screen.findByText('Agent: beta');
  expect(
    [...document.querySelectorAll('.archive-session-card')].map((el) => el.textContent),
  ).toEqual([
    expect.stringContaining('Agent: alpha'),
    expect.stringContaining('Global · Rules'),
    expect.stringContaining('Agent: beta'),
  ]);
  fireEvent.click(screen.getByRole('button', { name: /Agent: alpha Changed By: beta/ }));
  fireEvent.click(await screen.findByText('Restore after'));
  expect(screen.getByRole('alertdialog').textContent).toContain('Agent: alpha.');
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
  await screen.findByText('Revision restored.');
  expect(request.mock.calls.map(([url]) => url)).toEqual(
    ['?limit=25', '?limit=25&before=a%2Fb', '/13', '/13/restore', '?limit=25'].map(
      (s) => `/api/agent-change-history${s}`,
    ),
  );
});
