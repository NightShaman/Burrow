import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import {
  api,
  type AgentStatus,
  type ActiveSubagent,
  type RuntimeAgent,
  type SessionTurn,
} from './app/api';
import { ConfirmProvider } from './app/ConfirmDialog';

// Keep App, both selection/session hooks, runtime hydration, the rail, session
// selector and transcript real. Only unrelated dashboard/workspace I/O is stubbed;
// the API fixture below is the boundary for navigation and polling evidence.
vi.mock('./app/api', async (original) => ({
  ...(await original<typeof import('./app/api')>()),
  api: vi.fn(),
}));
vi.mock('./app/modPanels', async (original) => ({
  ...(await original<typeof import('./app/modPanels')>()),
  loadModDiscovery: vi.fn(async () => ({ modPanels: [], modArchives: [] })),
}));
vi.mock('./app/useRuntimeDashboard', () => ({
  useRuntimeDashboard: () => ({
    savedProviders: chatCatalog,
    operatorProfile: { name: 'Operator', avatar: 'O' },
  }),
}));

const runtimeAgents = [
  { id: 'hatchet', name: 'Hatchet', enabled: true },
  { id: 'other', name: 'Other agent', enabled: true },
] satisfies RuntimeAgent[];
const descendants: Record<string, AgentStatus[]> = {
  hatchet: [
    {
      sessionId: 'default-child',
      subagentId: 'default-worker',
      label: 'Default child',
      status: 'complete',
      depth: 1,
      parentSessionId: 'default',
      rootSessionId: 'default',
    },
    {
      sessionId: 'named-child',
      subagentId: 'worker',
      label: 'Named child',
      status: 'complete',
      depth: 1,
      parentSessionId: 'named-root',
      rootSessionId: 'named-root',
    },
    {
      sessionId: 'nested-child',
      subagentId: 'nested-worker',
      label: 'Nested child',
      status: 'complete',
      depth: 2,
      parentSessionId: 'named-child',
      rootSessionId: 'named-root',
    },
    {
      sessionId: 'shared-child',
      subagentId: 'hatchet-shared-worker',
      label: 'Hatchet shared child',
      status: 'complete',
      depth: 1,
      parentSessionId: 'named-root',
      rootSessionId: 'named-root',
    },
  ],
  other: [
    {
      sessionId: 'other-child',
      subagentId: 'other-worker',
      label: 'Other child',
      status: 'complete',
      depth: 1,
      parentSessionId: 'other-root',
      rootSessionId: 'other-root',
    },
    {
      sessionId: 'shared-child',
      subagentId: 'other-shared-worker',
      label: 'Other shared child',
      status: 'complete',
      depth: 1,
      parentSessionId: 'other-root',
      rootSessionId: 'other-root',
    },
  ],
};
let minionOverviewGate: Promise<void> | undefined;
let missingSelectedChild = false;
let workingSessions: Record<string, string[] | undefined>;
let backgroundStage: 'none' | 'auditor-wait' | 'running' | 'commentary' | 'waiting' | 'settled';
const repair: ActiveSubagent = {
  id: 'repair',
  sessionId: 'isolated-repair',
  agentId: 'hatchet',
  label: 'Repair chat',
};
const repairResult: ActiveSubagent = {
  ...repair,
  final: true,
  status: 'completed',
  result: { ok: true, summary: 'Isolated repair checks passed.' },
};
let unexpectedPaths: string[];

let chatCatalog: import('./app/types').SavedProvider[] = [];
let overrideChat = false;
beforeEach(() => {
  overrideChat = false;
  chatCatalog = [];
  localStorage.clear();
  localStorage.setItem('hc.selectedAgentId', 'hatchet');
  vi.useFakeTimers();
  minionOverviewGate = undefined;
  missingSelectedChild = false;
  backgroundStage = 'none';
  workingSessions = {};
  unexpectedPaths = [];
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(async (path, options) => {
    const url = new URL(path, 'http://fixture.invalid');
    const agentId = url.searchParams.get('agentId') ?? '';
    if (path === '/api/settings/browser-tab') return { suffix: '' };
    if (path === '/api/metrics/provider-pools') return { pools: [] };
    if (path === '/api/health') return { version: 'test' };
    if (path === '/api/operator-decisions?status=pending')
      return { ok: true, pendingCount: 0, decisions: [], nextCursor: null };
    if (path === '/api/setup/status') return { wizardStep: 'ready', configured: true };
    if (path === '/api/agents') return { agents: runtimeAgents };
    if (path === '/api/agents/overview') {
      const { sessions, includeSubagents } = JSON.parse(String(options?.body)) as {
        sessions: Record<string, string>;
        includeSubagents?: boolean;
      };
      if (includeSubagents !== false) await minionOverviewGate;
      return {
        agents: runtimeAgents.map((agent) => ({
          agent,
          sessionId: sessions[agent.id],
          selection: overrideChat
            ? { connectionId: 'c', model: 'second', reasoningEffort: 'high', temperature: 0 }
            : null,
          contexts: {},
          status: {
            ...(workingSessions[agent.id] && {
              activity: 'working',
              workingSessionIds: workingSessions[agent.id],
            }),
            ...(includeSubagents === false
              ? { subagentsIncluded: false }
              : { minionScope: 'agent' }),
            agents: [
              { sessionId: sessions[agent.id], status: 'idle' },
              ...(includeSubagents === false
                ? []
                : descendants[agent.id].filter(
                    (child) => !missingSelectedChild || child.sessionId !== 'nested-child',
                  )),
            ],
          },
        })),
      };
    }
    if (url.pathname === '/api/sessions') {
      // Children deliberately do not appear here. Navigation must use the
      // owning agent and remember the child's root, not the first list entry.
      return {
        sessions: [
          { id: 'default' },
          { id: agentId === 'other' ? 'other-root' : 'named-root' },
          { id: 'another-chat' },
        ],
      };
    }
    if (url.pathname.startsWith('/api/sessions/')) {
      const sessionId = decodeURIComponent(url.pathname.slice('/api/sessions/'.length));
      const turns: SessionTurn[] = [
        { type: 'message', role: 'assistant', content: `${agentId}/${sessionId} transcript` },
      ];
      if (agentId === 'hatchet' && sessionId === 'another-chat') {
        if (['commentary', 'waiting', 'settled'].includes(backgroundStage))
          turns.push({
            id: 'commentary',
            type: 'message',
            role: 'assistant',
            runId: 'isolated-run',
            content: 'I’m checking the reported regression.',
          });
        if (backgroundStage === 'settled')
          turns.push({
            id: 'final',
            type: 'message',
            role: 'assistant',
            runId: 'isolated-run',
            content: 'Follow-through finished.',
            metadata: {
              toolActivity: { items: [{ id: 'verify', label: 'Verify repair', status: 'ok' }] },
              workflowFollowThrough: { subagents: [repairResult] },
            },
          });
      }
      return { session: { id: sessionId, turns } };
    }
    if (url.pathname === '/api/chat/runs/active') {
      const sessionId = url.searchParams.get('sessionId');
      const waitingForAuditor = backgroundStage === 'auditor-wait';
      const waitingForGitHub = backgroundStage === 'waiting';
      return {
        runs: [],
        subagents: [],
        backgroundFollowThrough:
          ['auditor-wait', 'running', 'commentary', 'waiting'].includes(backgroundStage) &&
          agentId === 'hatchet' &&
          sessionId === 'another-chat'
            ? [
                {
                  id: 'audit-follow-through',
                  agentId,
                  sessionId,
                  stageId: waitingForGitHub ? 'github-wait' : 'auditor-stage',
                  kind: waitingForGitHub ? 'github' : 'mod',
                  modId: 'burrow-auditor',
                  status: waitingForAuditor || waitingForGitHub ? 'waiting' : 'running',
                  ...(!waitingForAuditor &&
                    !waitingForGitHub && {
                      executionSessionId: 'isolated-follow-up',
                      executionRunId: 'isolated-run',
                    }),
                  subagents: waitingForAuditor
                    ? []
                    : [
                        waitingForGitHub
                          ? repairResult
                          : { ...repair, status: 'running', activity: { label: 'Running checks' } },
                      ],
                },
              ]
            : [],
      };
    }
    if (url.pathname === '/api/chat/inputs') return { generation: 1, inputs: [] };
    if (url.pathname === '/api/conversation-settings')
      return {
        ok: true,
        models:
          !overrideChat || options?.method === 'PATCH'
            ? {}
            : {
                hatchet: {
                  modelConnectionId: 'c',
                  model: 'second',
                  effort: 'low',
                  temperature: 1.4,
                },
              },
        projectId: null,
      };
    if (url.pathname === '/api/task-board/conversation-project') return { ok: true, project: null };
    if (url.pathname === '/api/task-board/projects') return { projects: [] };
    unexpectedPaths.push(path);
    throw new Error(`Unexpected fixture API path: ${path}`);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  expect(unexpectedPaths).toEqual([]);
});

async function renderApp() {
  await act(async () => {
    render(
      <ConfirmProvider>
        <App />
      </ConfirmProvider>,
    );
  });
  await click('Chat Settings');
  fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }));
  expectTranscript('hatchet', 'default');
}
async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}
function sessionSelector() {
  return screen.getByRole('combobox', { name: 'Session' }) as HTMLSelectElement;
}
function expectTranscript(agentId: string, sessionId: string) {
  expect(sessionSelector().value).toBe(sessionId);
  expect(screen.getByText(`${agentId}/${sessionId} transcript`)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
}
function expectSelected(name: string, selected: boolean) {
  expect(screen.getByRole('button', { name: `Select ${name}` }).getAttribute('aria-pressed')).toBe(
    String(selected),
  );
}
async function pollOverview() {
  const count = vi
    .mocked(api)
    .mock.calls.filter(([path]) => path === '/api/agents/overview').length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(
    vi.mocked(api).mock.calls.filter(([path]) => path === '/api/agents/overview'),
  ).toHaveLength(count + 1);
}
function latestOverviewSessions() {
  const calls = vi.mocked(api).mock.calls.filter(([path]) => path === '/api/agents/overview');
  return JSON.parse(String(calls.at(-1)![1]?.body)).sessions;
}

describe('App minion navigation integration', () => {
  const statusFor = (name: string) =>
    screen.getByRole('button', { name: `Select ${name}` }).querySelector('.agent-status')!;

  it('compares working sessions with the actual viewed child, not its parent anchor', async () => {
    workingSessions.hatchet = ['named-child'];
    await renderApp();
    expect(statusFor('Hatchet').textContent).toBe('Working · Background');
    await click('Expand Hatchet');
    await click('Select Named child');
    expectTranscript('hatchet', 'named-child');
    expect(statusFor('Hatchet').textContent).toBe('Working');
    await pollOverview();
    expect(latestOverviewSessions().hatchet).toBe('named-root');
    expect(statusFor('Hatchet').textContent).toBe('Working');
    await click('Select Hatchet');
    expect(statusFor('Hatchet').textContent).toBe('Working · Background');
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('uses remembered parent sessions for other rows and gives mixed current work precedence', async () => {
    workingSessions.hatchet = ['default', 'a2a-hatchet'];
    workingSessions.other = ['other-root'];
    await renderApp();
    expect(statusFor('Hatchet').textContent).toBe('Working');
    expect(statusFor('Other agent').textContent).toBe('Working · Background');
    await click('Expand Other agent');
    await click('Select Other child');
    expect(statusFor('Other agent').textContent).toBe('Working · Background');
    await click('Select Other agent');
    expectTranscript('other', 'other-root');
    expect(statusFor('Other agent').textContent).toBe('Working');
    await click('Select Hatchet');
    expect(statusFor('Other agent').textContent).toBe('Working');
    await act(async () => {
      fireEvent.change(sessionSelector(), { target: { value: 'another-chat' } });
    });
    expectTranscript('hatchet', 'another-chat');
    expect(statusFor('Hatchet').textContent).toBe('Working · Background');
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });
  it('opens the chat without Minions and loads their tree on expansion without blocking the cockpit', async () => {
    let release!: () => void;
    minionOverviewGate = new Promise((resolve) => {
      release = resolve;
    });
    await renderApp();
    const overviews = () =>
      vi.mocked(api).mock.calls.filter(([path]) => path === '/api/agents/overview');
    expect(overviews()).toHaveLength(1);
    expect(JSON.parse(String(overviews()[0][1]?.body))).toMatchObject({
      includeSubagents: false,
    });
    expect(screen.queryByText('Loading Burrow agents…')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Select Named child' })).toBeNull();

    await click('Expand Hatchet');
    expect(overviews()).toHaveLength(2);
    expect(JSON.parse(String(overviews()[1][1]?.body)).includeSubagents).not.toBe(false);
    expect(screen.getByText('Loading minions…')).toBeTruthy();
    expect(screen.queryByText('Minion status unavailable')).toBeNull();
    expectTranscript('hatchet', 'default');
    expect(screen.queryByText('Loading Burrow agents…')).toBeNull();

    await act(async () => release());
    expect(screen.queryByText('Loading minions…')).toBeNull();
    await click('Select Named child');
    expectTranscript('hatchet', 'named-child');
    await click('Select Hatchet');
    expectTranscript('hatchet', 'named-root');
    const count = overviews().length;
    await click('Collapse Hatchet');
    expect(overviews()).toHaveLength(count);
  });

  it.each([
    ['Named child', 'named-child'],
    ['Nested child', 'nested-child'],
  ])('returns from %s to its named root via the parent row', async (name, childSessionId) => {
    await renderApp();
    await click('Expand Hatchet');
    const minions = screen.getAllByRole('list', { name: 'Minions' });
    expect(minions).toHaveLength(1);
    expect(within(minions[0]).getByRole('button', { name: 'Select Default child' })).toBeTruthy();
    expect(within(minions[0]).getByRole('button', { name: 'Select Named child' })).toBeTruthy();
    expect(screen.queryByText(/^Session:/)).toBeNull();
    if (name === 'Nested child') {
      const parent = screen.getByRole('button', { name: 'Select Named child' }).closest('li')!;
      expect(within(parent).getByRole('button', { name: 'Select Nested child' })).toBeTruthy();
    }
    await click(`Select ${name}`);
    expectTranscript('hatchet', childSessionId);
    expect(screen.getByText('Workspace remains attached to Hatchet · named-root')).toBeTruthy();
    expectSelected(name, true);
    expectSelected('Hatchet', false);
    expect(vi.mocked(api)).toHaveBeenCalledWith(`/api/sessions/${childSessionId}?agentId=hatchet`);
    await pollOverview();
    expect(latestOverviewSessions().hatchet).toBe('named-root');
    expectTranscript('hatchet', childSessionId);

    await click('Select Hatchet');
    expectTranscript('hatchet', 'named-root');
    expectSelected('Hatchet', true);
    expect(screen.queryByText(/Workspace remains attached to/)).toBeNull();
    expectSelected(name, false);
    expect(screen.queryByText(`hatchet/${childSessionId} transcript`)).toBeNull();
  });

  it('shows the default owning session at the end of its minion banner', async () => {
    await renderApp();
    await click('Expand Hatchet');
    await click('Select Default child');
    expectTranscript('hatchet', 'default-child');
    expect(screen.getByText('Workspace remains attached to Hatchet · default')).toBeTruthy();
    expect(screen.queryByText(/^Session:/)).toBeNull();
  });

  it('opens a child under another agent and returns to that agent’s root without inheriting the previous session', async () => {
    await renderApp();
    await click('Expand Other agent');
    await click('Select Other child');
    expectTranscript('other', 'other-child');
    expect(screen.getByText('Workspace remains attached to Other agent · other-root')).toBeTruthy();
    expectSelected('Other child', true);
    expectSelected('Hatchet', false);
    expect(vi.mocked(api)).toHaveBeenCalledWith('/api/sessions/other-child?agentId=other');
    expect(
      vi
        .mocked(api)
        .mock.calls.some(([path]) => path === '/api/sessions/other-child?agentId=hatchet'),
    ).toBe(false);
    await pollOverview();
    expect(latestOverviewSessions().other).toBe('other-root');
    expectTranscript('other', 'other-child');

    await click('Select Other agent');
    expectTranscript('other', 'other-root');
    expectSelected('Other agent', true);
    expectSelected('Other child', false);
    await click('Select Hatchet');
    expectTranscript('hatchet', 'default');
  });

  it('selects equal child session resources independently by owning agent while APIs stay raw', async () => {
    await renderApp();
    await click('Expand Hatchet');
    await click('Expand Other agent');
    await click('Select Hatchet shared child');
    expectTranscript('hatchet', 'shared-child');
    expectSelected('Hatchet shared child', true);
    expectSelected('Other shared child', false);
    expect(vi.mocked(api)).toHaveBeenCalledWith('/api/sessions/shared-child?agentId=hatchet');

    await click('Select Other shared child');
    expectTranscript('other', 'shared-child');
    expectSelected('Hatchet shared child', false);
    expectSelected('Other shared child', true);
    expect(vi.mocked(api)).toHaveBeenCalledWith('/api/sessions/shared-child?agentId=other');
    expect(
      vi.mocked(api).mock.calls.some(([path]) => path.includes(encodeURIComponent('["child"'))),
    ).toBe(false);
  });

  it('keeps an explicitly selected named chat when its parent row is clicked, including after a child visit', async () => {
    await renderApp();
    await click('Expand Hatchet');
    await click('Select Named child');
    expectTranscript('hatchet', 'named-child');
    await act(async () => {
      fireEvent.change(sessionSelector(), { target: { value: 'another-chat' } });
    });
    expectTranscript('hatchet', 'another-chat');
    expectSelected('Hatchet', true);
    expectSelected('Named child', false);
    await click('Select Hatchet');
    expectTranscript('hatchet', 'another-chat');
    await pollOverview();
    expect(latestOverviewSessions().hatchet).toBe('another-chat');
    expectTranscript('hatchet', 'another-chat');
  });

  it('opens the scoped background Minion before the rail knows it and returns to the originating chat', async () => {
    backgroundStage = 'running';
    await renderApp();
    await act(async () => {
      fireEvent.change(sessionSelector(), { target: { value: 'another-chat' } });
    });
    expectTranscript('hatchet', 'another-chat');
    const details = screen.getByText('Repair chat: Running checks').closest('details')!;
    details.open = true;
    await click('Repair chat');
    expectTranscript('hatchet', 'isolated-repair');
    expect(screen.getByText('Minion stream')).toBeTruthy();
    expect(vi.mocked(api)).toHaveBeenCalledWith('/api/sessions/isolated-repair?agentId=hatchet');
    await pollOverview();
    expectTranscript('hatchet', 'isolated-repair');
    expect(latestOverviewSessions().hatchet).toBe('another-chat');
    await click('Select Hatchet');
    expectTranscript('hatchet', 'another-chat');
  });

  it('shows commentary from a continuation that moves from Auditor to GitHub between activity polls', async () => {
    backgroundStage = 'auditor-wait';
    await renderApp();
    await act(async () => {
      fireEvent.change(sessionSelector(), { target: { value: 'another-chat' } });
    });
    const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
    const commentary = 'I’m checking the reported regression.';
    expect(screen.getByText('Waiting for mod result')).toBeTruthy();
    expect(screen.queryByText(commentary)).toBeNull();

    // The continuation has already posted commentary and parked on GitHub;
    // the client never sees a running snapshot.
    backgroundStage = 'waiting';
    await advance(1000);
    expect(screen.queryByText('Waiting for mod result')).toBeNull();
    expect(screen.getByText('Waiting for GitHub')).toBeTruthy();
    expect(screen.getByText(commentary)).toBeTruthy();
    expect(screen.queryByText('Follow-through finished.')).toBeNull();
  });

  it('shows persisted commentary before the background row retires and links Minion results after it does', async () => {
    backgroundStage = 'running';
    await renderApp();
    await act(async () => {
      fireEvent.change(sessionSelector(), { target: { value: 'another-chat' } });
    });
    const tick = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    const commentary = 'I’m checking the reported regression.';
    expect(screen.getByText('Repair chat: Running checks')).toBeTruthy();
    expect(screen.queryByText(commentary)).toBeNull();

    backgroundStage = 'commentary'; // Transcript changes while the active payload remains identical.
    await tick();
    expect(screen.getByText(commentary)).toBeTruthy();
    expect(screen.getByText('Repair chat: Running checks')).toBeTruthy();
    expect(screen.queryByText('Follow-through finished.')).toBeNull();

    backgroundStage = 'waiting';
    await tick();
    const wait = screen.getByText('Waiting for GitHub').closest('details')!;
    wait.open = true;
    expect(within(wait).getByText('Isolated repair checks passed.')).toBeTruthy();
    expect(within(wait).getByRole('button', { name: 'Repair chat' })).toBeTruthy();

    backgroundStage = 'settled';
    await tick();
    expect(screen.queryByLabelText('Background runtime actions')).toBeNull();
    expect(screen.getAllByText(commentary)).toHaveLength(1);
    expect(screen.getByText('Follow-through finished.')).toBeTruthy();
    const receipt = screen.getByText('1 runtime action · 1 Minion result').closest('details')!;
    receipt.open = true;
    expect(within(receipt).getByText('Verify repair')).toBeTruthy();
    expect(within(receipt).getByText('Isolated repair checks passed.')).toBeTruthy();
    await click('Repair chat');
    expectTranscript('hatchet', 'isolated-repair');
    await click('Select Hatchet');
    expectTranscript('hatchet', 'another-chat');
    expect(screen.getByText('1 runtime action · 1 Minion result')).toBeTruthy();
  });

  it('preserves a missing selected child’s transcript and selection, shows Last seen, and clears it when the child reappears', async () => {
    await renderApp();
    await click('Expand Hatchet');
    await click('Select Nested child');
    expectTranscript('hatchet', 'nested-child');
    missingSelectedChild = true;
    await pollOverview();
    expectTranscript('hatchet', 'nested-child');
    expectSelected('Nested child', true);
    expectSelected('Hatchet', false);
    expect(
      within(screen.getByRole('button', { name: 'Select Nested child' })).getByText(/Last seen/),
    ).toBeTruthy();
    expect(latestOverviewSessions().hatchet).toBe('named-root');
    // Repeated missing snapshots must retain, not progressively lose, the row.
    await pollOverview();
    expectTranscript('hatchet', 'nested-child');
    expectSelected('Nested child', true);
    expect(screen.getByText(/Last seen/)).toBeTruthy();

    missingSelectedChild = false;
    await pollOverview();
    expectTranscript('hatchet', 'nested-child');
    expectSelected('Nested child', true);
    expect(screen.queryByText(/Last seen/)).toBeNull();
    await click('Select Hatchet');
    expectTranscript('hatchet', 'named-root');
  });
});

it('selects Use default model for the current private chat', async () => {
  overrideChat = true;
  await act(async () => {
    render(
      <ConfirmProvider>
        <App />
      </ConfirmProvider>,
    );
  });
  await click('Chat Settings');
  const effort = screen.getByLabelText('Effort') as HTMLSelectElement;
  const temp = screen.getByRole('slider') as HTMLInputElement;
  expect([effort.value, temp.value]).toEqual(['low', '1.4']);
  await click('Use default model');
  expect([effort.value, temp.value]).toEqual(['high', '0']);
  expect(screen.getByText('Using default model')).toBeTruthy();
  expect(
    vi
      .mocked(api)
      .mock.calls.some(
        ([path, options]) =>
          path.startsWith('/api/conversation-settings?') &&
          options?.method === 'PATCH' &&
          JSON.parse(String(options.body)).models.hatchet === null,
      ),
  ).toBe(true);
});

it('writes an exact Antigravity chat override without tuning and keeps it out of child selectors', async () => {
  overrideChat = true;
  chatCatalog = [
    {
      id: 'ag',
      provider: 'Google Personal',
      apiType: 'antigravity',
      authConfigured: true,
      auth: { provider: 'google-antigravity', type: 'oauth' },
      models: ['exact-Slug'],
      connectionModels: [
        {
          id: 'exact-Slug',
          selected: true,
          manual: false,
          discoveredInput: ['text'],
          discoveredOutput: ['text'],
        },
      ],
      apiKey: '',
      url: '',
    },
  ];
  await renderApp();
  fireEvent.click(screen.getByRole('tab', { name: 'Agent' }));
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ag' } });
  });
  const writes = vi.mocked(api).mock.calls.filter(([, opts]) => opts?.method === 'PATCH');
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe('/api/conversation-settings?agentId=hatchet&sessionId=default');
  expect(JSON.parse(String(writes[0][1]?.body))).toEqual({
    models: { hatchet: { modelConnectionId: 'ag', model: 'exact-Slug', effort: 'off' } },
  });
  await click('Expand Hatchet');
  await click('Select Nested child');
  expect(screen.queryByRole('option', { name: 'Google Personal' })).toBeNull();
});
