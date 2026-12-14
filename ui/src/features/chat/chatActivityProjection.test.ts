import { expect, it } from 'vitest';
import type { ActiveBackgroundFollowThrough, ActiveChatRunsResponse } from '../../app/api';
import { projectChatActivity } from './chatActivityProjection';
const selection = {
  agentId: 'a',
  sessionId: 'parent',
  isChildSession: false,
  hadRuns: false,
  now: Date.parse('2026-10-15T00:02:00Z'),
};
it('is deterministic without mutating the response and keeps parent/child identity separate', () => {
  const response = {
    ok: true,
    runs: [
      {
        status: 'running',
        runId: 'r',
        agentId: 'a',
        sessionId: 'parent',
        steeringReady: true,
        answerText: ' partial ',
        progress: [],
      },
    ],
    subagents: [
      {
        id: 'c',
        agentId: 'a',
        runId: 'cr',
        parentRunId: 'r',
        parentSessionId: 'parent',
        sessionId: 'child',
        final: false,
        activity: { startedAt: '2026-10-15T00:00:00Z', tool: 'shell_exec' },
      },
      { id: 'foreign', agentId: 'b', parentSessionId: 'parent', final: false },
    ],
  } as ActiveChatRunsResponse;
  const before = JSON.stringify(response);
  const first = projectChatActivity(response, selection);
  expect(projectChatActivity(response, selection)).toEqual(first);
  expect(JSON.stringify(response)).toBe(before);
  expect(first.runtimeRun).toMatchObject({
    runId: 'r',
    agentId: 'a',
    sessionId: 'parent',
    steeringReady: true,
    answerText: ' partial ',
  });
  expect(first.childActivities).toHaveLength(1);
  expect(first.childActivities[0].summary).toContain('elapsed 2m');
  expect(projectChatActivity({ ...response, runs: [] }, selection).runtimeRun).toBeNull();
  expect(
    projectChatActivity(
      { ...response, runs: [] },
      { ...selection, sessionId: 'child', isChildSession: true },
    ).runtimeRun?.runId,
  ).toBe('cr');
});
it('rejects foreign run/session progress for stage, thought and tool projection and never exposes MCP payloads', () => {
  const response = {
    ok: true,
    runs: [
      {
        status: 'running',
        runId: 'r',
        agentId: 'a',
        sessionId: 'parent',
        progress: [
          { type: 'assistant.thought', runId: 'foreign', data: { delta: 'intruder' } },
          {
            type: 'tool.started',
            sessionId: 'foreign',
            data: { tool: 'bad', activityId: 'foreign' },
          },
          { type: 'model.dispatched', runId: 'r', data: { modelCall: 1 } },
          {
            type: 'tool.completed',
            runId: 'r',
            data: {
              tool: 'mcp_call',
              mcpToolName: 'safe_name',
              activityId: 'good',
              output: 'secret',
              command: 'secret',
            },
          },
        ],
      },
    ],
  } as ActiveChatRunsResponse;
  const { runtimeRun } = projectChatActivity(response, selection);
  expect(runtimeRun?.progress).toEqual([]);
  expect(runtimeRun?.toolActivity?.items).toEqual([
    { id: 'good', label: 'MCP · safe_name', status: 'ok', detail: 'safe_name' },
  ]);
  expect(JSON.stringify(runtimeRun)).not.toContain('secret');
});
it('requests one terminal refresh after activity disappears, and keeps child terminal writes refreshable', () => {
  expect(projectChatActivity({ ok: true, runs: [] }, selection).shouldRefresh).toBe(false);
  expect(
    projectChatActivity({ ok: true, runs: [] }, { ...selection, hadRuns: true }),
  ).toMatchObject({ shouldRefresh: true, hadRuns: false });
  expect(
    projectChatActivity({ ok: true, runs: [] }, { ...selection, isChildSession: true })
      .shouldRefresh,
  ).toBe(true);
});

it.each(['cancelled', 'completed', 'failed', 'superseded'])(
  'never projects a %s summary as live, including child fallback and A2A',
  (status) => {
    const terminal = {
      runId: 'old',
      agentId: 'a',
      sessionId: 'parent',
      status,
      source: 'a2a',
      a2a: { parentAgentId: 'b' },
    };
    const response = {
      ok: true,
      runs: [terminal],
      subagents: [{ id: 'child', runId: 'old', agentId: 'a', sessionId: 'parent', final: false }],
    };
    expect(projectChatActivity(response, { ...selection, isChildSession: true })).toMatchObject({
      runtimeRun: null,
      a2aActivities: [],
      shouldRefresh: true,
    });
    for (const liveStatus of ['running', 'cancelling']) {
      expect(
        projectChatActivity(
          { ...response, runs: [terminal, { ...terminal, runId: 'new', status: liveStatus }] },
          selection,
        ).runtimeRun?.runId,
      ).toBe('new');
    }
  },
);

it.each(['hatchet', 'smatchet'])(
  'carries %s delegation provenance from the active child, not provider role',
  (agentId) => {
    const { runtimeRun } = projectChatActivity(
      {
        ok: true,
        runs: [],
        subagents: [
          {
            id: 'child',
            runId: 'child-run',
            agentId,
            sessionId: 'child-session',
            parentSessionId: 'default',
            purpose: 'Review the interface',
            status: 'running',
          },
        ],
      },
      { ...selection, agentId, sessionId: 'child-session', isChildSession: true },
    );
    expect(runtimeRun).toMatchObject({
      latestUserMessage: 'Review the interface',
      userMessageMetadata: {
        kind: 'subagent-delegated-task',
        parentAgentId: agentId,
        subagentId: 'child',
      },
    });
    const operatorRun = projectChatActivity(
      {
        ok: true,
        runs: [
          {
            agentId,
            sessionId: 'child-session',
            runId: 'operator-run',
            status: 'running',
            latestUserMessage: 'Actual operator followup',
          },
        ],
      },
      { ...selection, agentId, sessionId: 'child-session', isChildSession: true },
    ).runtimeRun;
    expect(operatorRun?.userMessageMetadata).toBeUndefined();
  },
);

it('preserves exact MCP and skill identity across start/completion without copying payloads', () => {
  const response = {
    ok: true,
    runs: [
      {
        status: 'running',
        runId: 'r',
        agentId: 'a',
        sessionId: 'parent',
        progress: [
          {
            type: 'tool.started',
            data: {
              tool: 'mcp_call',
              activityId: 'm',
              provider: 'Goblin-DevTools',
              mcpToolName: 'take_snapshot',
              detail: 'secret',
              output: 'secret',
            },
          },
          {
            type: 'tool.completed',
            data: {
              tool: 'mcp_call',
              activityId: 'm',
              provider: 'Goblin-DevTools',
              mcpToolName: 'take_snapshot',
              ok: false,
            },
          },
          {
            type: 'tool.started',
            data: {
              tool: 'load_skill',
              activityId: 's',
              skillId: 'react-review',
              skillName: 'React review',
              version: 'v2',
              detail: 'secret',
              result: 'secret',
            },
          },
        ],
      },
    ],
  } as ActiveChatRunsResponse;
  const activity = projectChatActivity(response, selection).runtimeRun?.toolActivity;
  expect(activity?.items).toEqual([
    {
      id: 'm',
      label: 'MCP · Goblin-DevTools · take_snapshot',
      detail: 'Goblin-DevTools · take_snapshot',
      status: 'error',
    },
    {
      id: 's',
      label: 'Load skill · React review · react-review',
      detail: 'React review · react-review · v2',
      status: 'pending',
    },
  ]);
  expect(JSON.stringify(activity)).not.toContain('secret');
});

it('projects workflow-event provenance intact for live input without attributing ordinary runs to GitHub', () => {
  const completionEvent = {
    id: 'event-1',
    repository: 'owner/repo',
    workflow: 'CI',
    runId: 123,
    runAttempt: 2,
    headSha: 'abc',
    conclusion: 'success',
    url: 'https://github.com/owner/repo/actions/runs/123',
  };
  const run = {
    agentId: 'a',
    sessionId: 'parent',
    runId: 'workflow-run',
    status: 'running',
    latestUserMessage: 'Workflow completed',
    source: 'workflow-event',
    completionEvent,
  };
  const response = { ok: true, runs: [run] };
  const before = JSON.stringify(response);
  expect(projectChatActivity(response, selection).runtimeRun).toMatchObject({
    latestUserMessage: 'Workflow completed',
    userMessageMetadata: { source: 'workflow-event', completionEvent },
  });
  expect(JSON.stringify(response)).toBe(before);
  expect(
    projectChatActivity({ ok: true, runs: [{ ...run, source: 'operator' }] }, selection).runtimeRun
      ?.userMessageMetadata,
  ).toBeUndefined();
  expect(
    projectChatActivity({ ok: true, runs: [{ ...run, completionEvent: undefined }] }, selection)
      .runtimeRun?.userMessageMetadata?.source,
  ).toBe('workflow-event');
});

it('side-question runs never own the main composer, readiness or Stop target', () => {
  const side = {
    runId: 'side',
    lane: 'side_question' as const,
    agentId: 'agent',
    sessionId: 'default',
    status: 'running',
    steeringReady: true,
  };
  const options = {
    agentId: 'agent',
    sessionId: 'default',
    isChildSession: false,
    hadRuns: false,
    now: 0,
  };
  expect(projectChatActivity({ ok: true, runs: [side] }, options).runtimeRun).toBeNull();
  const main = { ...side, runId: 'main', lane: 'main' as const };
  expect(projectChatActivity({ ok: true, runs: [side, main] }, options).runtimeRun?.runId).toBe(
    'main',
  );
});

it('recovers compaction status from the owning run progress', () => {
  const run = {
    status: 'running',
    runId: 'r',
    agentId: 'a',
    sessionId: 'parent',
    progress: [
      { type: 'context.compaction.started', runId: 'r', sessionId: 'parent' },
      { type: 'context.compaction.failed', runId: 'other' },
    ],
  };
  expect(projectChatActivity({ ok: true, runs: [run] }, selection).runtimeRun?.stage).toBe(
    'compacting',
  );
  run.progress.push({ type: 'context.compaction.completed', runId: 'r', sessionId: 'parent' });
  expect(projectChatActivity({ ok: true, runs: [run] }, selection).runtimeRun?.stage).toBe(
    'compaction-completed',
  );
});

it('keeps pending Forge delivery refreshable without inventing a live run, then reconciles once on settlement', () => {
  const response = { ok: true, runs: [], pendingForgeDeliveries: 1 };
  const pending = projectChatActivity(response, selection);
  expect(pending).toEqual({
    runtimeRun: null,
    childActivities: [],
    a2aActivities: [],
    backgroundActivities: [],
    shouldRefresh: true,
    hadRuns: true,
  });
  const settled = projectChatActivity(
    { ...response, pendingForgeDeliveries: 0 },
    { ...selection, hadRuns: pending.hadRuns },
  );
  expect(settled).toMatchObject({ shouldRefresh: true, hadRuns: false, runtimeRun: null });
  expect(
    projectChatActivity(
      { ...response, pendingForgeDeliveries: 0 },
      { ...selection, hadRuns: settled.hadRuns },
    ).shouldRefresh,
  ).toBe(false);
});

it.each([undefined, 0, -1])(
  'does not refresh an idle chat for pendingForgeDeliveries=%s',
  (count) => {
    expect(
      projectChatActivity({ ok: true, runs: [], pendingForgeDeliveries: count }, selection),
    ).toMatchObject({ shouldRefresh: false, hadRuns: false, runtimeRun: null });
  },
);

it.each([
  { type: 'tool.started', ok: undefined, status: 'pending', overall: 'running' },
  { type: 'tool.completed', ok: true, status: 'ok', overall: 'ok' },
  { type: 'tool.completed', ok: false, status: 'error', overall: 'warn' },
])(
  'recovers explicit mod identity for $type/$status without payloads',
  ({ type, ok, status, overall }) => {
    const { runtimeRun } = projectChatActivity(
      {
        ok: true,
        runs: [
          {
            status: 'running',
            runId: 'r',
            agentId: 'a',
            sessionId: 'parent',
            progress: [
              {
                type,
                data: {
                  tool: 'mod_agent_tool',
                  modToolName: 'notebook',
                  activityId: 'mod-1',
                  ok,
                  detail: 'private-payload',
                  output: 'private-payload',
                  arguments: { name: 'private-payload' },
                },
              },
            ],
          },
        ],
      },
      selection,
    );
    expect(runtimeRun?.toolActivity).toEqual({
      runId: 'r',
      status: overall,
      items: [{ id: 'mod-1', label: 'notebook', status }],
    });
    expect(JSON.stringify(runtimeRun)).not.toContain('private-payload');
  },
);

it('projects passive follow-through only for its originating chat, outside the foreground run', () => {
  const row = {
    id: 'durable-wait',
    originRunId: 'origin',
    agentId: 'a',
    sessionId: 'parent',
    kind: 'github',
    status: 'waiting',
    progress: [
      { type: 'tool.started', data: { tool: 'tasks_wait_for_workflow', activityId: 'accepted' } },
      { type: 'tool.completed', data: { tool: 'tasks_wait_for_workflow', activityId: 'accepted' } },
      { type: 'tool.completed', sessionId: 'other', data: { tool: 'foreign' } },
    ],
  } as const;
  const activity = { ...row, progress: [...row.progress] };
  const projected = projectChatActivity(
    {
      ok: true,
      runs: [],
      backgroundFollowThrough: [
        activity,
        { ...activity, id: 'foreign-agent', agentId: 'b' },
        { ...activity, id: 'foreign-session', sessionId: 'elsewhere' },
      ],
    },
    selection,
  );
  expect(projected.runtimeRun).toBeNull();
  expect(projected.hadRuns).toBe(false);
  expect(projected.shouldRefresh).toBe(false);
  expect(projected.backgroundActivities).toMatchObject([
    {
      id: 'durable-wait',
      waiting: true,
      activity: { liveLabel: 'Waiting for GitHub', items: [{ id: 'accepted', status: 'ok' }] },
    },
  ]);
  const resumed = projectChatActivity(
    {
      ok: true,
      runs: [{ runId: 'foreground', status: 'running', agentId: 'a', sessionId: 'parent' }],
      backgroundFollowThrough: [
        {
          ...activity,
          status: 'running',
          progress: [
            ...activity.progress,
            { type: 'tool.started', data: { tool: 'verify_outcome', activityId: 'verify' } },
          ],
        },
      ],
    },
    selection,
  );
  expect(resumed.runtimeRun?.runId).toBe('foreground');
  expect(resumed.backgroundActivities).toMatchObject([
    {
      id: 'durable-wait',
      waiting: false,
      activity: {
        liveLabel: 'verify outcome',
        items: [
          { id: 'accepted', status: 'ok' },
          { id: 'verify', status: 'pending' },
        ],
      },
    },
  ]);
});

it.each([
  ['burrow-auditor', 'mod result'],
  ['another-active-mod', 'mod result'],
  [undefined, 'mod result'],
])('labels passive mod receipt %s as %s without affecting the foreground', (modId, subject) => {
  for (const status of ['waiting', 'running'] as const) {
    const projected = projectChatActivity(
      {
        ok: true,
        runs: [],
        backgroundFollowThrough: [
          { id: 'receipt', agentId: 'a', sessionId: 'parent', kind: 'mod', modId, status },
        ],
      },
      selection,
    );
    expect(projected.runtimeRun).toBeNull();
    expect(projected.backgroundActivities).toMatchObject([
      {
        id: 'receipt',
        waiting: status === 'waiting',
        activity: {
          liveLabel: status === 'waiting' ? `Waiting for ${subject}` : 'Resuming background work…',
        },
      },
    ]);
  }
});

it('distinguishes recovery trouble from ordinary waits and does not infer cancellability', () => {
  const recovery = {
    diagnostic: null,
    lastCheckedAt: '2026-11-28T22:00:00Z',
    lastVerifiedAt: '2026-11-28T22:00:00Z',
    nextRetryAt: '2026-11-28T22:00:15Z',
    unresolvedSince: null,
    elapsedMs: 86_000,
  };
  const row = {
    id: 'root',
    stageId: 'stage',
    agentId: 'a',
    sessionId: 'parent',
    kind: 'github',
    status: 'waiting',
    recovery,
  } as const;
  const backgroundFollowThrough = [
    row,
    {
      ...row,
      id: 'error',
      cancelRunId: 'exact',
      recovery: { ...recovery, diagnostic: 'github_api_http_429' },
    },
    {
      ...row,
      id: 'still-unresolved',
      recovery: { ...recovery, unresolvedSince: recovery.lastCheckedAt },
    },
    {
      ...row,
      id: 'resumed',
      status: 'running' as const,
      cancelRunId: 'stale',
      recovery: { ...recovery, diagnostic: 'old-error' },
    },
    { ...row, id: 'mod', kind: 'mod' as const, cancelRunId: 'mod-stage', recovery: null },
  ];
  const rows = projectChatActivity(
    { ok: true, runs: [], backgroundFollowThrough },
    selection,
  ).backgroundActivities;
  expect(rows.map(({ activity }) => activity.liveLabel)).toEqual([
    'Waiting for GitHub',
    'Could not check GitHub workflow',
    'Could not check GitHub workflow',
    'Resuming background work…',
    'Waiting for mod result',
  ]);
  expect(rows.map(({ cancelTarget }) => cancelTarget)).toEqual([
    undefined,
    { runId: 'exact', agentId: 'a' },
    undefined,
    undefined,
    { runId: 'mod-stage', agentId: 'a' },
  ]);
  expect(rows[0].recovery?.elapsedMinutes).toBe(1);
  expect(rows[3].recovery).toBeUndefined();
  expect(rows[4].recovery).toBeUndefined();
});

it('shows scoped live and settled Minions, prefers meaningful work, and keeps source as context', () => {
  const executionRunId = 'isolated-run';
  const executionSessionId = 'isolated-session';
  const row: ActiveBackgroundFollowThrough & {
    progress: NonNullable<ActiveBackgroundFollowThrough['progress']>;
    subagents: NonNullable<ActiveBackgroundFollowThrough['subagents']>;
  } = {
    id: 'durable-root',
    stageId: 'stage',
    agentId: 'a',
    sessionId: 'parent',
    kind: 'mod' as const,
    modId: 'burrow-auditor',
    status: 'running' as const,
    executionRunId,
    executionSessionId,
    progress: [
      { type: 'model.completed', runId: executionRunId, sessionId: executionSessionId },
      {
        type: 'tool.started',
        runId: executionRunId,
        sessionId: executionSessionId,
        data: { tool: 'spawn_subagent', activityId: 'spawn' },
      },
      {
        type: 'tool.started',
        runId: executionRunId,
        sessionId: 'parent',
        data: { tool: 'wrong_session' },
      },
      {
        type: 'tool.started',
        runId: 'wrong-run',
        sessionId: executionSessionId,
        data: { tool: 'wrong_run' },
      },
      { type: 'assistant.thought', data: { delta: 'private provider thought' } },
      { type: 'assistant.delta', data: { delta: 'not a commentary event' } },
    ],
    subagents: [
      {
        id: 'fix',
        sessionId: 'fix-chat',
        agentId: 'a',
        label: 'Repair regression',
        status: 'running',
        activity: { label: 'Running targeted tests' },
      },
      {
        id: 'review',
        sessionId: 'review-chat',
        agentId: 'a',
        label: 'Independent review',
        status: 'succeeded',
        final: true,
        result: { ok: true, summary: 'Reviewed the change.' },
      },
      {
        id: 'build',
        agentId: 'a',
        label: 'Build check',
        status: 'incomplete',
        final: true,
        result: { ok: false, summary: 'Build was not available.' },
      },
      { id: 'foreign', agentId: 'b', label: 'wrong agent', status: 'running' },
    ],
  };
  const project = (activity = row) =>
    projectChatActivity({ ok: true, runs: [], backgroundFollowThrough: [activity] }, selection);
  const projected = project();
  expect(projected.runtimeRun).toBeNull();
  expect(projected.childActivities).toEqual([]);
  expect(projected.backgroundActivities).toMatchObject([
    {
      id: 'durable-root',
      sourceLabel: 'Mod follow-up',
      activity: {
        runId: 'durable-root',
        liveLabel: 'Repair regression: Running targeted tests',
        items: [{ id: 'spawn', status: 'pending' }],
      },
      minions: [
        {
          id: 'fix',
          sessionId: 'fix-chat',
          status: 'Running',
          tone: 'pending',
          currentWork: 'Running targeted tests',
        },
        { id: 'review', status: 'Finished', tone: 'ok', result: 'Reviewed the change.' },
        { id: 'build', status: 'Incomplete', tone: 'error', result: 'Build was not available.' },
      ],
    },
  ]);
  expect(JSON.stringify(projected)).not.toMatch(/private provider thought|not a commentary event/);
  expect(
    project({ ...row, subagents: row.subagents.slice(1), progress: [row.progress[0]] })
      .backgroundActivities[0].activity.liveLabel,
  ).toBe('Model response received; continuing…');
  expect(
    project({
      ...row,
      progress: [
        ...row.progress,
        {
          type: 'tool.started',
          runId: executionRunId,
          sessionId: executionSessionId,
          data: { tool: 'verify_outcome', activityId: 'verify', label: 'Verifying release' },
        },
      ],
    }).backgroundActivities[0].activity.liveLabel,
  ).toBe('Verifying release');
});

it.each([
  { kind: 'mod', modId: 'burrow-auditor', headline: 'Waiting for mod result' },
  { kind: 'github', headline: 'Waiting for GitHub' },
  { kind: 'decision', headline: 'Waiting for operator decision' },
] as const)(
  'keeps settled Minions under $headline without refreshing an idle transcript',
  ({ headline, ...source }) => {
    const row = {
      ...source,
      id: 'chain',
      status: 'waiting',
      agentId: 'a',
      sessionId: 'parent',
      subagents: [
        {
          id: 'review',
          label: 'Independent review',
          status: 'completed',
          result: { ok: true, summary: 'Reviewed.' },
        },
        { id: 'unrelated', agentId: 'other', status: 'completed' },
      ],
    } as const;
    const projected = projectChatActivity(
      { ok: true, runs: [], backgroundFollowThrough: [{ ...row, subagents: [...row.subagents] }] },
      selection,
    );
    expect(projected).toMatchObject({ runtimeRun: null, shouldRefresh: false, hadRuns: false });
    expect(projected.backgroundActivities).toMatchObject([
      {
        waiting: true,
        activity: { liveLabel: headline },
        minions: [{ id: 'review', status: 'Finished', result: 'Reviewed.' }],
      },
    ]);
  },
);

it('retains completed App references in polled activity and never treats a started tool as a ready App', () => {
  const app = { appId: 'bound-app', resourceUri: 'ui://weather' };
  const response: ActiveChatRunsResponse = {
    ok: true,
    runs: [
      {
        runId: 'r',
        agentId: 'a',
        sessionId: 'parent',
        status: 'running',
        progress: [
          { type: 'tool.started', data: { tool: 'mcp_call', activityId: 'started', mcpApp: app } },
          {
            type: 'tool.completed',
            data: { tool: 'mcp_call', activityId: 'complete', mcpApp: { ...app, html: 'secret' } },
          },
          {
            type: 'tool.completed',
            sessionId: 'foreign',
            data: { tool: 'mcp_call', activityId: 'foreign', mcpApp: app },
          },
        ],
      },
    ],
  };
  const items = projectChatActivity(response, selection).runtimeRun?.toolActivity?.items;
  expect(items).toHaveLength(2);
  expect(items?.[0].mcpApp).toBeUndefined();
  expect(items?.[1].mcpApp).toEqual(app);
  expect(JSON.stringify(items)).not.toContain('secret');
});
