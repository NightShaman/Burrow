import { act, renderHook, waitFor } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import type { SavedProvider } from './types';
import { useRuntimeAgents } from './useRuntimeAgents';
import { chatProvider } from './modelSelectionOptions';
import { reconcileModelCatalog } from './useRuntimeDashboard';
import { childStreamId } from './useRuntimeSelection';

vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  api: vi.fn(),
}));

const apiMock = vi.mocked(api);
const runtimeProviders = { current: [] } as MutableRefObject<SavedProvider[]>;
const setSelectedAgentId = vi.fn();
const setSelectedStreamId = vi.fn();
const onNoAgents = vi.fn();
const reportError = vi.fn();

function renderRuntimeAgents(selectedAgentId = '') {
  return renderHook(() =>
    useRuntimeAgents({
      selectedAgentId,
      selectedStreamId: selectedAgentId,
      setSelectedAgentId,
      parentSessionIdForAgent: () => 'default',
      runtimeProviders,
      setSelectedStreamId,
      onNoAgents,
      reportError,
    }),
  );
}

describe('useRuntimeAgents registry state', () => {
  beforeEach(() => {
    apiMock.mockReset();
    setSelectedAgentId.mockReset();
    setSelectedStreamId.mockReset();
    onNoAgents.mockReset();
    reportError.mockReset();
  });

  it('reports a successful empty registry as empty', async () => {
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [] };
      if (path === '/api/agents/overview') return { agents: [] };
      throw new Error(`Unexpected path: ${path}`);
    });

    const { result } = renderRuntimeAgents();

    await waitFor(() => expect(result.current.registryState).toBe('empty'));
    expect(result.current.registryError).toBe('');
    expect(onNoAgents).toHaveBeenCalledOnce();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('reports an unreachable runtime as unavailable instead of empty', async () => {
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [] };
      if (path === '/api/agents/overview') throw new Error('Connection refused');
      throw new Error(`Unexpected path: ${path}`);
    });

    const { result } = renderRuntimeAgents();

    await waitFor(() => expect(result.current.registryState).toBe('unavailable'));
    expect(result.current.registryError).toContain('Connection refused');
    expect(onNoAgents).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(expect.stringContaining('Connection refused'));
  });

  it('keeps the last good registry and marks a failed refresh stale', async () => {
    let overviewCalls = 0;
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents')
        return { agents: [{ id: 'smatchet', name: 'Smatchet', enabled: true }] };
      if (path !== '/api/agents/overview') throw new Error(`Unexpected path: ${path}`);
      overviewCalls += 1;
      if (overviewCalls > 1) throw new Error('Bad Gateway');
      return {
        agents: [
          {
            agent: { id: 'smatchet', name: 'Smatchet', enabled: true },
            sessionId: 'default',
            selection: null,
            status: { agents: [{ sessionId: 'default', status: 'IDLE' }] },
            contexts: {},
          },
        ],
      };
    });

    const { result } = renderRuntimeAgents();
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    const loadedAgents = result.current.agents;

    await act(async () => {
      await result.current.refreshAgents();
    });

    expect(result.current.agents).toEqual(loadedAgents);
    expect(result.current.registryState).toBe('ready');
    expect(result.current.registryStale).toBe(true);
    expect(reportError).not.toHaveBeenCalled();
  });

  it('does not let an older overview overwrite a newer context refresh', async () => {
    const overview = (percent: number) => ({
      agents: [
        {
          agent: { id: 'smatchet', name: 'Smatchet', enabled: true },
          sessionId: 'default',
          selection: null,
          status: { agents: [] },
          contexts: { default: { context: { percent } } },
        },
      ],
    });
    let resolveOld!: (value: unknown) => void;
    let call = 0;
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [{ id: 'smatchet' }] };
      if (path === '/api/agents/overview') {
        call++;
        if (call === 2)
          return new Promise((resolve) => {
            resolveOld = resolve;
          });
        return overview(call === 1 ? 80 : 20);
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result } = renderRuntimeAgents();
    await waitFor(() => expect(result.current.agents[0]?.context).toBe(80));
    let old!: Promise<void>;
    act(() => {
      old = result.current.refreshAgents();
    });
    await waitFor(() => expect(resolveOld).toBeDefined());
    await act(async () => {
      await result.current.refreshAgents();
    });
    expect(result.current.agents[0].context).toBe(20);
    await act(async () => {
      resolveOld(overview(80));
      await old;
    });
    expect(result.current.agents[0].context).toBe(20);
  });

  it('hydrates parent and child state with one local registry overview request', async () => {
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents')
        return { agents: [{ id: 'smatchet', name: 'Smatchet', enabled: true }] };
      if (path !== '/api/agents/overview') throw new Error(`Unexpected path: ${path}`);
      return {
        agents: [
          {
            agent: {
              id: 'smatchet',
              name: 'Smatchet',
              enabled: true,
              contextConfig: { a2aInDefault: false },
            },
            identity: { id: 'smatchet', name: 'Smatchet UI', avatar: 'S' },
            sessionId: 'default',
            selection: null,
            status: {
              agents: [
                { sessionId: 'default', status: 'THINKING' },
                {
                  sessionId: 'child-1',
                  parentSessionId: 'default',
                  label: 'CSS audit',
                  harness: 'codex',
                  status: 'VERIFYING',
                  subagentId: 'sub-1',
                },
                {
                  sessionId: 'child-2',
                  parentSessionId: 'default',
                  label: 'Incomplete audit',
                  status: 'ERROR',
                  result: { summary: 'Audit stopped', blockers: ['subagent_incomplete'] },
                },
                {
                  sessionId: 'child-3',
                  parentSessionId: 'default',
                  label: 'Failed audit',
                  status: 'ERROR',
                  result: { blockers: ['subagent_spawn_failed'] },
                },
              ],
            },
            contexts: {
              default: { context: { percent: 42 } },
              'child-1': { context: { percent: 12 } },
            },
          },
        ],
      };
    });

    const { result } = renderRuntimeAgents();

    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(apiMock).toHaveBeenNthCalledWith(
      1,
      '/api/agents',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(apiMock).toHaveBeenNthCalledWith(
      2,
      '/api/agents/overview',
      expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) }),
    );
    expect(result.current.agents[0]).toMatchObject({
      name: 'Smatchet UI',
      activity: 'Thinking',
      context: 42,
      contextConfig: { a2aInDefault: false },
    });
    expect(result.current.agents[0].subagents[0]).toMatchObject({
      name: 'CSS audit',
      harness: 'codex',
      activity: 'Verifying',
      context: 12,
    });
    expect(result.current.agents[0].subagents[1]).toMatchObject({
      activity: 'Incomplete',
      outcomeReason: 'Audit stopped · subagent_incomplete',
    });
    expect(result.current.agents[0].subagents[2]).toMatchObject({ activity: 'Error' });
  });
});

it.each([true, false])(
  'retains disabled identities for management but selects only enabled agents (%s)',
  async (hasEnabled) => {
    const registry = [
      { id: 'disabled', name: 'Disabled agent', enabled: false },
      ...(hasEnabled ? [{ id: 'enabled', name: 'Enabled agent', enabled: true }] : []),
    ];
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: registry };
      if (path === '/api/agents/overview')
        return {
          agents: registry.map((agent) => ({
            agent,
            sessionId: 'default',
            selection: null,
            status: { agents: [] },
            contexts: {},
          })),
        };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result } = renderRuntimeAgents('disabled');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0]).toMatchObject({
      id: 'disabled',
      enabled: false,
      name: 'Disabled agent',
    });
    expect(setSelectedAgentId).toHaveBeenLastCalledWith(hasEnabled ? 'enabled' : '');
    const reconcileStream = setSelectedStreamId.mock.lastCall?.[0];
    expect(reconcileStream('disabled-child')).toBe(hasEnabled ? 'enabled' : '');
  },
);

describe('nested minion hydration', () => {
  beforeEach(() => {
    apiMock.mockReset();
    setSelectedAgentId.mockReset();
    setSelectedStreamId.mockReset();
    onNoAgents.mockReset();
    reportError.mockReset();
  });

  it.each(['overview', 'legacy'])(
    'keeps all descendants flat with backend ancestry via %s',
    async (mode) => {
      const agent = { id: 'smatchet', name: 'Smatchet', enabled: true };
      const statuses = [
        { sessionId: 'default', status: 'THINKING', depth: 0, maxDepth: 0 },
        {
          sessionId: 'grandchild',
          parentSessionId: 'child',
          parentRunId: 'child-run',
          runId: 'grandchild-run',
          rootSessionId: 'default',
          rootRunId: 'root-run',
          depth: 2,
          maxDepth: 3,
          label: 'Grandchild',
          status: 'VERIFYING',
        },
        {
          sessionId: 'child',
          parentSessionId: 'default',
          parentRunId: 'root-run',
          runId: 'child-run',
          depth: 1,
          maxDepth: 3,
          status: 'THINKING',
        },
        {
          sessionId: 'orphan',
          parentSessionId: 'retained-away',
          parentRunId: 'missing-run',
          depth: 2,
          maxDepth: 3,
          status: 'ERROR',
          result: { outcome: 'incomplete', summary: 'Stopped early' },
        },
      ];
      apiMock.mockImplementation(async (path) => {
        if (path === '/api/agents') return { agents: [agent] };
        if (path === '/api/agents/overview') {
          if (mode === 'legacy') throw Object.assign(new Error('Not found'), { status: 404 });
          return {
            agents: [
              {
                agent,
                sessionId: 'default',
                selection: null,
                status: { agents: statuses },
                contexts: { grandchild: { context: { percent: 27 } } },
              },
            ],
          };
        }
        if (path === '/api/settings/identities') return { agents: [] };
        if (path === '/api/agents/smatchet/model-selection') return { selection: null };
        if (path === '/api/agent-status?sessionId=default&agentId=smatchet')
          return { agents: statuses };
        if (path.startsWith('/api/session/context-status?'))
          return { status: { context: { percent: path.endsWith('grandchild') ? 27 : 10 } } };
        throw new Error(`Unexpected path: ${path}`);
      });
      const { result } = renderRuntimeAgents('smatchet');
      await waitFor(() => expect(result.current.registryState).toBe('ready'));
      const children = result.current.agents[0].subagents;
      expect(result.current.agents[0].minionScope).toBe('session');
      expect(children.map((child) => child.resourceId)).toEqual(['grandchild', 'child', 'orphan']);
      expect(children[0]).toMatchObject({
        agentId: 'smatchet',
        id: childStreamId('smatchet', 'grandchild'),
        resourceId: 'grandchild',
        stream: childStreamId('smatchet', 'grandchild'),
        parentSessionId: 'child',
        parentRunId: 'child-run',
        runId: 'grandchild-run',
        rootSessionId: 'default',
        rootRunId: 'root-run',
        depth: 2,
        maxDepth: 3,
        context: 27,
        activity: 'Verifying',
      });
      expect(children[2]).toMatchObject({
        parentSessionId: 'retained-away',
        depth: 2,
        maxDepth: 3,
      });
      const reconcile = setSelectedStreamId.mock.lastCall?.[0];
      expect(reconcile(childStreamId('smatchet', 'grandchild'))).toBe(
        childStreamId('smatchet', 'grandchild'),
      );
      expect(reconcile(childStreamId('smatchet', 'orphan'))).toBe(
        childStreamId('smatchet', 'orphan'),
      );
      expect(reconcile('removed')).toBe('smatchet');
      if (mode === 'legacy') {
        for (const session of ['default', 'child', 'grandchild', 'orphan']) {
          expect(apiMock).toHaveBeenCalledWith(
            `/api/session/context-status?agentId=smatchet&sessionId=${session}`,
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
          );
        }
      } else {
        expect(apiMock).toHaveBeenCalledTimes(2);
        // A capped overview may omit context without omitting the descendant.
        expect(children[2].context).toBeNull();
      }
    },
  );

  it('uses the requested session as the displayed parent even when it has ancestry', async () => {
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [{ id: 'smatchet' }] };
      if (path === '/api/agents/overview')
        return {
          agents: [
            {
              agent: { id: 'smatchet', name: 'Smatchet', enabled: true },
              sessionId: 'default',
              selection: null,
              status: {
                agents: [
                  {
                    sessionId: 'default',
                    parentSessionId: 'original-root',
                    depth: 1,
                    status: 'STREAMING',
                  },
                  {
                    sessionId: 'nested',
                    parentSessionId: 'default',
                    depth: 2,
                    maxDepth: 2,
                    status: 'THINKING',
                  },
                ],
              },
              contexts: {},
            },
          ],
        };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result } = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0].activity).toBe('Streaming');
    expect(result.current.agents[0].subagents.map((child) => child.resourceId)).toEqual([
      'default',
      'nested',
    ]);
  });
});

it('requests agent-wide coverage, retains minion anchors, and deduplicates session IDs', async () => {
  apiMock.mockImplementation(async (path, options) => {
    if (path === '/api/agents') return { agents: [{ id: 'smatchet' }] };
    if (path === '/api/agents/overview') {
      expect(JSON.parse(String(options?.body))).toMatchObject({ minionScope: 'agent' });
      return {
        agents: [
          {
            agent: { id: 'smatchet', name: 'Smatchet', enabled: true },
            sessionId: 'default',
            selection: null,
            status: {
              minionScope: 'agent',
              agents: [
                { sessionId: 'default', depth: 1, rootSessionId: 'named', status: 'THINKING' },
                { sessionId: 'child', rootSessionId: 'other', status: 'IDLE' },
                { sessionId: 'child', rootSessionId: 'other', status: 'IDLE' },
              ],
            },
            contexts: {},
          },
        ],
      };
    }
    throw new Error(`Unexpected path: ${path}`);
  });
  const { result } = renderRuntimeAgents('smatchet');
  await waitFor(() => expect(result.current.registryState).toBe('ready'));
  expect(result.current.agents[0].minionScope).toBe('agent');
  expect(result.current.agents[0].subagents.map((child) => child.resourceId)).toEqual([
    'default',
    'child',
  ]);
});

it('retains the selected missing child through an overview refresh', async () => {
  let includeChild = true;
  apiMock.mockImplementation(async (path) => {
    if (path === '/api/agents') return { agents: [{ id: 'smatchet' }] };
    if (path === '/api/agents/overview')
      return {
        agents: [
          {
            agent: { id: 'smatchet', name: 'Smatchet', enabled: true },
            sessionId: 'default',
            selection: null,
            status: {
              minionScope: 'agent',
              agents: includeChild
                ? [{ sessionId: 'child', rootSessionId: 'named', depth: 1 }]
                : [],
            },
            contexts: {},
          },
        ],
      };
    throw new Error(`Unexpected path: ${path}`);
  });
  const { result } = renderHook(() =>
    useRuntimeAgents({
      selectedAgentId: 'smatchet',
      selectedStreamId: childStreamId('smatchet', 'child'),
      setSelectedAgentId,
      parentSessionIdForAgent: () => 'default',
      runtimeProviders,
      setSelectedStreamId,
      onNoAgents,
      reportError,
    }),
  );
  await waitFor(() => expect(result.current.agents[0]?.subagents).toHaveLength(1));
  includeChild = false;
  await act(async () => {
    await result.current.refreshAgents();
  });
  expect(result.current.agents[0].subagents[0]).toMatchObject({
    id: childStreamId('smatchet', 'child'),
    resourceId: 'child',
    rootSessionId: 'named',
  });
  expect(setSelectedStreamId.mock.lastCall?.[0](childStreamId('smatchet', 'child'))).toBe(
    childStreamId('smatchet', 'child'),
  );
});

describe('agent-wide overview polling and per-agent errors', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('POSTs agent scope and each agent’s current anchor on initial load and interval polls', async () => {
    vi.useFakeTimers();
    const registry = [
      { id: 'smatchet', name: 'Smatchet', enabled: true },
      { id: 'hatchet', name: 'Hatchet', enabled: true },
    ];
    let sessions: Record<string, string> = { smatchet: 'named / session', hatchet: 'default' };
    const parentSessionIdForAgent = (agentId: string) => sessions[agentId];
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: registry };
      if (path === '/api/agents/overview')
        return {
          agents: registry.map((agent, index) => ({
            agent,
            sessionId: sessions[agent.id],
            selection: null,
            status: {
              minionScope: 'agent',
              agents: [
                { sessionId: sessions[agent.id], status: index === 0 ? 'THINKING' : 'STREAMING' },
                {
                  sessionId: `${agent.id}-child`,
                  parentSessionId: 'another-root',
                  depth: 1,
                  status: 'IDLE',
                },
              ],
            },
            contexts: { [sessions[agent.id]]: { context: { percent: 20 + index } } },
          })),
        };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result, unmount } = renderHook(() =>
      useRuntimeAgents({
        selectedAgentId: 'smatchet',
        selectedStreamId: 'smatchet',
        setSelectedAgentId,
        parentSessionIdForAgent,
        runtimeProviders,
        setSelectedStreamId,
        onNoAgents,
        reportError,
      }),
    );
    const expectOverviewRequest = (call: number, anchors: Record<string, string>) => {
      const requests = apiMock.mock.calls.filter(([path]) => path === '/api/agents/overview');
      expect(requests).toHaveLength(call);
      const [, options] = requests[call - 1];
      expect(options).toMatchObject({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: expect.any(AbortSignal),
      });
      expect(JSON.parse(String(options?.body))).toEqual({
        sessions: anchors,
        minionScope: 'agent',
        ...(call === 1 && { includeSubagents: false }),
      });
    };
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.registryState).toBe('ready');
      expectOverviewRequest(1, { smatchet: 'named / session', hatchet: 'default' });
      expect(
        result.current.agents.map((agent) => ({
          id: agent.id,
          activity: agent.activity,
          context: agent.context,
        })),
      ).toEqual([
        { id: 'smatchet', activity: 'Thinking', context: 20 },
        { id: 'hatchet', activity: 'Streaming', context: 21 },
      ]);

      // Poll with updated per-agent anchors without manually calling refreshAgents.
      sessions = { smatchet: 'selected-minion', hatchet: 'hatchet / named' };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expectOverviewRequest(2, sessions);
      expect(apiMock.mock.calls.filter(([path]) => path === '/api/agents')).toHaveLength(1);
      expect(result.current.agents.map((agent) => agent.minionScope)).toEqual(['agent', 'agent']);
      expect(
        result.current.agents.map((agent) => agent.subagents.map((child) => child.resourceId)),
      ).toEqual([['smatchet-child'], ['hatchet-child']]);
      expect(reportError).not.toHaveBeenCalled();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it.each([undefined, 'agent'] as const)(
    'does not infer coverage from an initial agent error (reported scope: %s)',
    async (minionScope) => {
      const agent = { id: 'smatchet', name: 'Smatchet', enabled: true };
      apiMock.mockImplementation(async (path) => {
        if (path === '/api/agents') return { agents: [agent] };
        if (path === '/api/agents/overview')
          return {
            agents: [
              {
                agent,
                sessionId: 'default',
                selection: null,
                error: 'Agent status unavailable',
                status: { agents: [], minionScope },
                contexts: {},
              },
            ],
          };
        throw new Error(`Unexpected path: ${path}`);
      });
      const { result } = renderRuntimeAgents('smatchet');
      await waitFor(() => expect(result.current.registryState).toBe('ready'));
      expect(result.current.agents[0].minionScope).toBe('session');
      expect(result.current.agents[0].subagents).toEqual([]);
    },
  );

  it.each([undefined, 'agent'] as const)(
    'preserves known children and healthy updates on an agent error, then recovers (reported scope: %s)',
    async (errorScope) => {
      const registry = [
        { id: 'smatchet', name: 'Smatchet', enabled: true },
        { id: 'hatchet', name: 'Hatchet', enabled: true },
      ];
      let phase: 'loaded' | 'error' | 'recovered' = 'loaded';
      apiMock.mockImplementation(async (path) => {
        if (path === '/api/agents') return { agents: registry };
        if (path === '/api/agents/overview')
          return {
            agents: registry.map((agent) => ({
              agent,
              sessionId: 'default',
              selection: null,
              ...(agent.id === 'smatchet' && phase === 'error'
                ? { error: 'Agent status unavailable' }
                : {}),
              // Even a scope marker alongside an error is not proof of coverage.
              status: {
                minionScope: agent.id === 'smatchet' && phase === 'error' ? errorScope : 'agent',
                agents:
                  agent.id === 'smatchet'
                    ? phase === 'loaded'
                      ? [
                          {
                            sessionId: 'child',
                            rootSessionId: 'named',
                            depth: 1,
                            status: 'THINKING',
                          },
                          {
                            sessionId: 'unselected-child',
                            parentSessionId: 'child',
                            depth: 2,
                            status: 'VERIFYING',
                          },
                        ]
                      : []
                    : [
                        {
                          sessionId: 'healthy-child',
                          parentSessionId: 'other-root',
                          depth: 1,
                          status: phase === 'loaded' ? 'THINKING' : 'VERIFYING',
                        },
                      ],
              },
              contexts: {},
            })),
          };
        throw new Error(`Unexpected path: ${path}`);
      });
      const { result } = renderHook(() =>
        useRuntimeAgents({
          selectedAgentId: 'smatchet',
          selectedStreamId: childStreamId('smatchet', 'child'),
          setSelectedAgentId,
          parentSessionIdForAgent: () => 'default',
          runtimeProviders,
          setSelectedStreamId,
          onNoAgents,
          reportError,
        }),
      );
      await waitFor(() => expect(result.current.agents[0]?.subagents).toHaveLength(2));
      const knownChildren = result.current.agents[0].subagents;
      expect(result.current.agents[0].minionScope).toBe('agent');

      phase = 'error';
      await act(async () => {
        await result.current.refreshAgents();
      });
      expect(result.current.agents[0].subagents).toEqual(
        knownChildren.map((child) => ({ ...child, retained: true })),
      );
      expect(result.current.agents[0].minionScope).toBe('session');
      expect(setSelectedStreamId.mock.lastCall?.[0](childStreamId('smatchet', 'child'))).toBe(
        childStreamId('smatchet', 'child'),
      );
      expect(result.current.agents[1].minionScope).toBe('agent');
      expect(result.current.agents[1].subagents[0].activity).toBe('Verifying');
      expect(result.current.registryState).toBe('ready');
      expect(onNoAgents).not.toHaveBeenCalled();

      phase = 'recovered';
      await act(async () => {
        await result.current.refreshAgents();
      });
      expect(result.current.agents[0].minionScope).toBe('agent');
      // A successful empty response may remove unselected children; the active
      // transcript keeps its existing retention behavior.
      expect(result.current.agents[0].subagents).toHaveLength(1);
      expect(result.current.agents[0].subagents[0]).toMatchObject({
        id: childStreamId('smatchet', 'child'),
        resourceId: 'child',
        retained: true,
      });
    },
  );
});

describe('coverage evidence and anchor fencing', () => {
  beforeEach(() => {
    apiMock.mockReset();
    setSelectedAgentId.mockReset();
    setSelectedStreamId.mockReset();
    onNoAgents.mockReset();
    reportError.mockReset();
  });

  it('marks copied children last seen and distinguishes stale from unavailable coverage', async () => {
    const agent = { id: 'smatchet', name: 'Smatchet', enabled: true };
    let failed = false;
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview')
        return {
          agents: [
            {
              agent,
              sessionId: 'default',
              selection: null,
              ...(failed ? { error: 'Agent status unavailable' } : {}),
              status: {
                minionScope: 'agent',
                agents: failed ? [] : [{ sessionId: 'child', status: 'THINKING', depth: 1 }],
              },
              contexts: {},
            },
          ],
        };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result } = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(result.current.agents[0]?.subagents).toHaveLength(1));
    expect(result.current.agents[0].minionCoverage).toBe('current');

    failed = true;
    await act(async () => {
      await result.current.refreshAgents();
    });
    expect(result.current.agents[0]).toMatchObject({
      minionCoverage: 'stale',
      minionScope: 'session',
    });
    expect(result.current.agents[0].subagents[0]).toMatchObject({
      id: childStreamId('smatchet', 'child'),
      resourceId: 'child',
      activity: 'Thinking',
      retained: true,
    });

    apiMock.mockReset();
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview')
        return {
          agents: [
            {
              agent,
              sessionId: 'default',
              selection: null,
              error: 'Agent status unavailable',
              status: { agents: [], minionScope: 'agent' },
              contexts: {},
            },
          ],
        };
      throw new Error(`Unexpected path: ${path}`);
    });
    const initial = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(initial.result.current.registryState).toBe('ready'));
    expect(initial.result.current.agents[0]).toMatchObject({
      minionCoverage: 'unavailable',
      subagents: [],
    });
  });

  it('does not treat a failed legacy status request as successful empty coverage', async () => {
    const agent = { id: 'smatchet', name: 'Smatchet', enabled: true };
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview')
        throw Object.assign(new Error('Not found'), { status: 404 });
      if (path === '/api/settings/identities') return { agents: [] };
      if (path === '/api/agent-status?sessionId=default&agentId=smatchet')
        throw new Error('Legacy status failed');
      if (path === '/api/session/context-status?agentId=smatchet&sessionId=default')
        return { status: { context: { percent: 12 } } };
      if (path === '/api/agents/smatchet/model-selection') return { selection: null };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result } = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0]).toMatchObject({
      activity: 'Unknown',
      minionCoverage: 'unavailable',
      minionScope: 'session',
      subagents: [],
    });
  });

  it('discards parent activity and context whose requested or returned anchor changed in flight', async () => {
    const agent = { id: 'smatchet', name: 'Smatchet', enabled: true };
    let anchor = 'default';
    let resolveOld!: (value: unknown) => void;
    let overviewCalls = 0;
    const overview = (sessionId: string, status: string, percent: number) => ({
      agents: [
        {
          agent,
          sessionId,
          selection: null,
          status: {
            minionScope: 'agent',
            agents: [
              { sessionId, status },
              { sessionId: 'child', status: 'THINKING', depth: 1 },
            ],
          },
          contexts: { [sessionId]: { context: { percent, estimatedTokens: 123 } } },
        },
      ],
    });
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview') {
        overviewCalls += 1;
        if (overviewCalls === 1) return overview('default', 'IDLE', 10);
        if (overviewCalls === 2)
          return new Promise((resolve) => {
            resolveOld = resolve;
          });
        if (overviewCalls === 4) return overview('wrong-anchor', 'STREAMING', 99);
        return overview(anchor, 'THINKING', 75);
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result } = renderHook(() =>
      useRuntimeAgents({
        selectedAgentId: 'smatchet',
        selectedStreamId: 'smatchet',
        setSelectedAgentId,
        parentSessionIdForAgent: () => anchor,
        runtimeProviders,
        setSelectedStreamId,
        onNoAgents,
        reportError,
      }),
    );
    await waitFor(() => expect(result.current.agents[0]?.context).toBe(10));
    let old!: Promise<void>;
    act(() => {
      old = result.current.refreshAgents();
    });
    await waitFor(() => expect(resolveOld).toBeDefined());
    anchor = 'named';
    await act(async () => {
      resolveOld(overview('default', 'STREAMING', 99));
      await old;
    });
    expect(result.current.agents[0]).toMatchObject({
      activity: 'Unknown',
      context: null,
      contextDetails: undefined,
      minionCoverage: 'stale',
      subagents: [{ resourceId: 'child', retained: true }],
    });

    await act(async () => {
      await result.current.refreshAgents();
    });
    expect(result.current.agents[0]).toMatchObject({ activity: 'Thinking', context: 75 });

    anchor = 'other';
    await act(async () => {
      await result.current.refreshAgents();
    });
    // A response claiming a different entry anchor is fenced even if the request
    // anchor itself was current when sent.
    expect(result.current.agents[0]).toMatchObject({
      activity: 'Unknown',
      context: null,
      contextDetails: undefined,
      minionCoverage: 'stale',
      subagents: [{ resourceId: 'child', retained: true }],
    });

    await act(async () => {
      await result.current.refreshAgents();
    });
    expect(result.current.agents[0]).toMatchObject({
      activity: 'Thinking',
      context: 75,
      contextDetails: { estimatedTokens: 123 },
      minionCoverage: 'current',
      subagents: [{ resourceId: 'child' }],
    });
    expect(result.current.agents[0].subagents[0].retained).toBeUndefined();
  });
});

it.each(['adaptive', null])(
  'preserves raw native selection when overview precedes the catalog (mode=%s)',
  async (thinkingMode) => {
    apiMock.mockReset();
    runtimeProviders.current = [];
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents')
        return { agents: [{ id: 'native-agent', name: 'Native agent', enabled: true }] };
      if (path === '/api/agents/overview')
        return {
          agents: [
            {
              agent: { id: 'native-agent', name: 'Native agent', enabled: true },
              sessionId: 'default',
              selection: {
                connectionId: 'native-p',
                model: 'native-model',
                thinkingMode,
                reasoningEffort: 'xhigh',
                temperature: 0.8,
              },
              status: { agents: [] },
              contexts: {},
            },
          ],
        };
      throw new Error('Unexpected ' + path);
    });
    const { result } = renderRuntimeAgents('native-agent');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0]).toMatchObject({
      modelConnectionId: 'native-p',
      model: 'native-model',
      thinkingMode,
      effort: 'xhigh',
      temperature: 0.8,
    });
    const providers = [
      { id: 'other', provider: 'Other', models: ['other'], apiType: 'openai-responses' },
      {
        id: 'native-p',
        provider: 'Native',
        apiType: 'anthropic-messages',
        models: ['native-model'],
        modelEfforts: { 'native-model': ['low', 'high', 'max'] },
      },
    ] as SavedProvider[];
    const [reconciled] = reconcileModelCatalog(result.current.agents, providers);
    expect(reconciled).toMatchObject({
      provider: 'Native',
      modelConnectionId: 'native-p',
      model: 'native-model',
      thinkingMode,
      effort: 'xhigh',
      temperature: 0.8,
    });
    runtimeProviders.current = [];
  },
);

it('retains hidden mod attribution without engineering hydration or provider fallback', async () => {
  const modAgent = {
    ownerModId: 'example',
    visibility: { agents: false, chat: false },
    capabilities: { forge: true },
  };
  const agent = { id: 'resident', name: 'Resident', enabled: true, modAgent };
  apiMock.mockImplementation(async (path) => {
    if (path === '/api/agents') return { agents: [agent] };
    if (path === '/api/agents/overview')
      return {
        agents: [
          { agent, sessionId: 'default', selection: null, status: { agents: [] }, contexts: {} },
        ],
      };
    throw new Error(`Unexpected path: ${path}`);
  });
  const { result } = renderRuntimeAgents('resident');
  await waitFor(() => expect(result.current.registryState).toBe('ready'));
  const hydrated = result.current.agents[0];
  expect(hydrated).toMatchObject({
    modAgent,
    workspace: '',
    provider: '',
    model: '',
    files: [],
    subagents: [],
  });
  expect(hydrated.targetId).toBeUndefined();
  expect(setSelectedAgentId).toHaveBeenLastCalledWith('resident');
  expect(
    reconcileModelCatalog(
      [hydrated],
      [{ id: 'fallback', provider: 'Fallback', models: ['fallback'] } as SavedProvider],
    ),
  ).toEqual([hydrated]);
});

it.each([true, false])(
  'hydrates Menagerie image avatars from identity (present=%s) and registry',
  async (identity) => {
    const avatar = 'data:image/webp;base64,cmVzaWRlbnQ=';
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents')
        return {
          agents: [
            {
              id: 'gerald',
              name: 'Gerald',
              enabled: true,
              modAgent: {
                ownerModId: 'burrow-menagerie',
                capabilities: {},
                visibility: { agents: true },
              },
              avatar,
            },
          ],
        };
      if (path === '/api/agents/overview')
        return {
          agents: [
            {
              agent: {
                id: 'gerald',
                name: 'Gerald',
                enabled: true,
                modAgent: {
                  ownerModId: 'burrow-menagerie',
                  capabilities: {},
                  visibility: { agents: true },
                },
                avatar: identity ? '' : avatar,
              },
              ...(identity ? { identity: { id: 'gerald', name: 'Gerald', avatar } } : {}),
              sessionId: 'default',
              selection: null,
              status: { agents: [] },
              contexts: {},
            },
          ],
        };
      throw Error(`Unexpected path: ${path}`);
    });
    const { result, unmount } = renderRuntimeAgents('gerald');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0].avatar).toBe(avatar);
    expect(result.current.agents[0].modAgent?.ownerModId).toBe('burrow-menagerie');
    unmount();
  },
);

it.each([true, false])(
  'retains resident saved LB identity (catalog first=%s)',
  async (catalogFirst) => {
    const google = { id: 'google', provider: 'Google', models: ['gemini'] } as SavedProvider;
    const lb = { id: 'openai-lb', provider: 'OpenAI All', models: ['gpt-6-luna'] } as SavedProvider;
    const providers = [google, lb];
    runtimeProviders.current = catalogFirst ? providers : [];
    const agent = {
      id: 'gerald',
      name: 'Gerald',
      enabled: true,
      modAgent: { ownerModId: 'burrow-menagerie', visibility: { agents: true, chat: true } },
    };
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview')
        return {
          agents: [
            {
              agent,
              sessionId: 'default',
              selection: {
                connectionId: lb.id,
                model: 'gpt-6-luna',
                reasoningEffort: 'high',
                temperature: 0.7,
              },
              status: { agents: [] },
              contexts: {},
            },
          ],
        };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result } = renderRuntimeAgents('gerald');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    const [resident] = reconcileModelCatalog(result.current.agents, providers);
    expect(resident).toMatchObject({
      provider: lb.provider,
      modelConnectionId: lb.id,
      model: 'gpt-6-luna',
      effort: 'high',
      temperature: 0.7,
      workspace: '',
      subagents: [],
    });
    const [missing] = reconcileModelCatalog([resident], [google]);
    expect(missing).toMatchObject({ provider: '', modelConnectionId: lb.id, model: 'gpt-6-luna' });
    runtimeProviders.current = [];
  },
);

it('hydrates a saved resident LB selection in the legacy overview path without engineering requests', async () => {
  const agent = {
    id: 'gerald',
    name: 'Gerald',
    enabled: true,
    modAgent: { ownerModId: 'menagerie' },
  };
  apiMock.mockImplementation(async (path) => {
    if (path === '/api/agents') return { agents: [agent] };
    if (path === '/api/agents/overview') throw Object.assign(new Error('Legacy'), { status: 404 });
    if (path === '/api/settings/identities') return { agents: [] };
    if (path === '/api/agents/gerald/model-selection')
      return { selection: { connectionId: 'lb', model: 'luna', reasoningEffort: 'high' } };
    throw new Error(`Unexpected engineering request: ${path}`);
  });
  runtimeProviders.current = [
    { id: 'google', provider: 'Google', models: ['gemini'] },
    { id: 'lb', provider: 'OpenAI All', models: ['luna'] },
  ] as SavedProvider[];
  const { result } = renderRuntimeAgents('gerald');
  await waitFor(() => expect(result.current.registryState).toBe('ready'));
  expect(result.current.agents[0]).toMatchObject({
    provider: 'OpenAI All',
    modelConnectionId: 'lb',
    model: 'luna',
    workspace: '',
    subagents: [],
  });
  expect(reportError).not.toHaveBeenCalled();
  runtimeProviders.current = [];
});

describe('resident context hydration', () => {
  beforeEach(() => {
    apiMock.mockReset();
  });

  it.each(['overview', 'legacy'])(
    'hydrates resident context through %s without engineering defaults',
    async (mode) => {
      const resident = { id: 'gerald', name: 'Gerald', enabled: true, modAgent: true };
      const status = {
        context: {
          usageRatio: 0.423,
          estimatedTokens: 42300,
          capacityTokens: 100000,
          pressure: 'normal',
          source: 'estimated',
        },
        compaction: { active: true, summarizedTurnCount: 8, rawRecentTurnCount: 4 },
        recall: { used: true, scope: 'session', sourceCount: 2 },
      };
      apiMock.mockImplementation(async (path) => {
        if (path === '/api/agents') return { agents: [resident] };
        if (path === '/api/agents/overview') {
          if (mode === 'legacy') throw Object.assign(new Error('Not found'), { status: 404 });
          return {
            agents: [
              {
                agent: resident,
                sessionId: 'default',
                selection: null,
                status: { agents: [] },
                contexts: { default: status },
              },
            ],
          };
        }
        if (path === '/api/settings/identities') return { agents: [] };
        if (path === '/api/agents/gerald/model-selection') return { selection: null };
        if (path === '/api/session/context-status?agentId=gerald&sessionId=default')
          return { status };
        throw new Error(`Unexpected path: ${path}`);
      });
      const { result } = renderRuntimeAgents('gerald');
      await waitFor(() => expect(result.current.agents[0]?.context).toBe(42));
      expect(result.current.agents[0]).toMatchObject({
        workspace: '',
        provider: '',
        subagents: [],
        contextDetails: {
          estimatedTokens: 42300,
          capacityTokens: 100000,
          compactionActive: true,
          summarizedTurnCount: 8,
          rawRecentTurnCount: 4,
          recallUsed: true,
          recallScope: 'session',
          recallSourceCount: 2,
        },
      });
      expect(apiMock.mock.calls.some(([path]) => path.startsWith('/api/agent-status'))).toBe(false);
      if (mode === 'legacy')
        expect(apiMock).toHaveBeenCalledWith(
          '/api/session/context-status?agentId=gerald&sessionId=default',
          expect.anything(),
        );
    },
  );
});

it.each(['missing connection', 'missing model', 'catalog delayed'])(
  'retains ordinary agent saved selection with %s instead of substituting a default',
  async (mode) => {
    apiMock.mockReset();
    const available = [
      { id: 'lb', provider: 'Load balancer', models: ['fallback'] },
      { id: 'saved', provider: 'Saved', models: ['other'] },
    ] as SavedProvider[];
    runtimeProviders.current = mode === 'catalog delayed' ? [] : available;
    const selection = {
      connectionId: mode === 'missing connection' ? 'deleted' : 'saved',
      model: 'old-model',
      reasoningEffort: 'high',
      thinkingMode: 'adaptive',
      temperature: 1.4,
    };
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [{ id: 'smatchet' }] };
      if (path === '/api/agents/overview')
        return {
          agents: [
            {
              agent: { id: 'smatchet', name: 'Smatchet', enabled: true },
              sessionId: 'default',
              selection,
              status: { agents: [] },
              contexts: {},
            },
          ],
        };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result, unmount } = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    const [hydrated] = result.current.agents;
    expect(hydrated).toMatchObject({
      modelConnectionId: selection.connectionId,
      model: selection.model,
      effort: 'high',
      temperature: 1.4,
      thinkingMode: 'adaptive',
    });
    const [reconciled] = reconcileModelCatalog([hydrated], available);
    expect(reconciled).toMatchObject({
      modelConnectionId: selection.connectionId,
      model: selection.model,
      temperature: 1.4,
      thinkingMode: 'adaptive',
      effort: hydrated.effort,
    });
    const sendProvider = chatProvider(reconciled, available);
    expect(!sendProvider || !sendProvider.models.includes(reconciled.model)).toBe(true);
    unmount();
    runtimeProviders.current = [];
  },
);

it('keeps an authoritative null selection across hydration and later catalog arrival', async () => {
  apiMock.mockReset();
  runtimeProviders.current = [
    {
      id: 'lb',
      provider: 'Load balancer',
      apiType: 'openai-responses',
      url: '',
      apiKey: '',
      models: ['fallback'],
      defaultEfforts: { fallback: 'low' },
    },
  ] as SavedProvider[];
  apiMock.mockImplementation(async (path) => {
    if (path === '/api/agents') return { agents: [{ id: 'smatchet' }] };
    if (path === '/api/agents/overview')
      return {
        agents: [
          {
            agent: { id: 'smatchet', name: 'Smatchet', enabled: true },
            sessionId: 'default',
            selection: null,
            status: { agents: [] },
            contexts: {},
          },
        ],
      };
    throw new Error(`Unexpected path: ${path}`);
  });
  const { result, unmount } = renderRuntimeAgents('smatchet');
  await waitFor(() => expect(result.current.registryState).toBe('ready'));
  const [hydrated] = result.current.agents;
  expect(hydrated).toMatchObject({ provider: '', model: '' });
  expect(hydrated.modelConnectionId).toBeUndefined();
  const [reconciled] = reconcileModelCatalog([hydrated], runtimeProviders.current);
  expect(reconciled).toEqual(hydrated);
  expect(chatProvider(reconciled, runtimeProviders.current)).toBeUndefined();
  unmount();
  runtimeProviders.current = [];
});

it('keeps acknowledged model, connection and tuning across an older in-flight overview', async () => {
  apiMock.mockReset();
  const providers = [
    { id: 'old', provider: 'Old', models: ['old-model'] },
    { id: 'new', provider: 'New', models: ['new-model'] },
  ] as SavedProvider[];
  runtimeProviders.current = providers;
  let releaseOverview!: (value: unknown) => void;
  let calls = 0;
  const overview = (connectionId: string, model: string, temperature: number, percent: number) => ({
    agents: [
      {
        agent: { id: 'smatchet', name: 'Smatchet', enabled: true },
        sessionId: 'default',
        selection: { connectionId, model, reasoningEffort: 'low', temperature },
        status: { agents: [] },
        contexts: { default: { context: { percent } } },
      },
    ],
  });
  apiMock.mockImplementation(async (path, options) => {
    if (path === '/api/agents') return { agents: [{ id: 'smatchet' }] };
    if (path === '/api/agents/overview') {
      calls++;
      if (calls === 2)
        return new Promise((resolve) => {
          releaseOverview = resolve;
        });
      return overview('old', 'old-model', 0.2, calls === 1 ? 10 : 90);
    }
    if (path === '/api/agents/smatchet/model-selection' && options?.method === 'PUT')
      return { selection: { model: 'new-model', reasoningEffort: 'high', temperature: 1.4 } };
    throw new Error(`Unexpected path: ${path}`);
  });
  const { useModelSelectionWriter } = await import('./useModelSelectionWriter');
  const { result, unmount } = renderHook(() => {
    const registry = useRuntimeAgents({
      selectedAgentId: 'smatchet',
      selectedStreamId: 'smatchet',
      setSelectedAgentId,
      parentSessionIdForAgent: () => 'default',
      runtimeProviders,
      setSelectedStreamId,
      onNoAgents,
      reportError,
    });
    const write = useModelSelectionWriter(
      providers,
      (id, patch) =>
        registry.setAgents((all) =>
          all.map((agent) => (agent.id === id ? { ...agent, ...patch } : agent)),
        ),
      reportError,
    );
    return { ...registry, write };
  });
  await waitFor(() => expect(result.current.agents[0]?.context).toBe(10));
  let old!: Promise<void>;
  act(() => {
    old = result.current.refreshAgents();
  });
  await waitFor(() => expect(releaseOverview).toBeDefined());
  await act(async () => {
    expect(
      await result.current.write(result.current.agents[0], {
        provider: 'New',
        modelConnectionId: 'new',
        model: 'new-model',
        effort: 'high',
        temperature: 1.4,
      }),
    ).toBe(true);
  });
  expect(result.current.agents[0]).toMatchObject({
    provider: 'New',
    modelConnectionId: 'new',
    model: 'new-model',
    effort: 'high',
    temperature: 1.4,
  });
  await act(async () => {
    releaseOverview(overview('old', 'old-model', 0.2, 75));
    await old;
  });
  expect(result.current.agents[0]).toMatchObject({
    provider: 'New',
    modelConnectionId: 'new',
    model: 'new-model',
    effort: 'high',
    temperature: 1.4,
    context: 75,
  });
  await act(async () => {
    await result.current.refreshAgents();
  });
  expect(result.current.agents[0]).toMatchObject({
    provider: 'Old',
    modelConnectionId: 'old',
    model: 'old-model',
    temperature: 0.2,
    context: 90,
  });
  unmount();
  runtimeProviders.current = [];
});

describe('agent-wide display activity', () => {
  beforeEach(() => {
    apiMock.mockReset();
    runtimeProviders.current = [];
  });

  const agent = { id: 'smatchet', name: 'Smatchet', enabled: true };
  const overview = (activity?: string, status = 'IDLE', enabled = true) => ({
    agents: [
      {
        agent: { ...agent, enabled },
        sessionId: 'default',
        selection: null,
        status: { activity, agents: [{ sessionId: 'default', status }] },
        contexts: {},
      },
    ],
  });

  it.each([
    ['working', 'IDLE', 'Working'],
    ['waiting', 'IDLE', 'Waiting'],
    ['working', 'WAITING', 'Working'],
    ['idle', 'THINKING', 'Idle'],
    [undefined, 'THINKING', 'Thinking'],
  ])('uses aggregate %s ahead of session %s', async (activity, sessionStatus, expected) => {
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview') return overview(activity, sessionStatus);
      throw Error(`Unexpected path: ${path}`);
    });
    const { result } = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0].activity).toBe(expected);
  });

  it('reconciles background work, external wait, resume, settlement and reload from the runtime', async () => {
    let activity = 'working';
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview') return overview(activity);
      throw Error(`Unexpected path: ${path}`);
    });
    const view = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(view.result.current.agents[0]?.activity).toBe('Working'));
    // The runtime owns whether a continuation completed, failed or was cancelled.
    for (const next of ['waiting', 'working', 'idle', 'waiting', 'idle']) {
      activity = next;
      await act(async () => {
        await view.result.current.refreshAgents();
      });
      expect(view.result.current.agents[0].activity.toLowerCase()).toBe(next);
    }
    activity = 'waiting';
    view.unmount();
    const reloaded = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(reloaded.result.current.agents[0]?.activity).toBe('Waiting'));
  });

  it.each(['working', 'waiting', 'idle'])(
    'shows Unknown rather than inferring Idle after %s fails, including reload, then recovers',
    async (activity) => {
      let failed = false;
      const healthy = { id: 'hatchet', name: 'Hatchet', enabled: true };
      apiMock.mockImplementation(async (path) => {
        if (path === '/api/agents') return { agents: [agent, healthy] };
        if (path === '/api/agents/overview')
          return {
            agents: [
              failed
                ? {
                    ...overview().agents[0],
                    error: 'Agent status/context unavailable',
                    status: { agents: [] },
                  }
                : overview(activity).agents[0],
              { ...overview(failed ? 'working' : 'idle').agents[0], agent: healthy },
            ],
          };
        throw Error(`Unexpected path: ${path}`);
      });
      const view = renderRuntimeAgents('smatchet');
      await waitFor(() => expect(view.result.current.registryState).toBe('ready'));
      expect(view.result.current.agents.map((item) => item.activity)).toEqual([
        activity[0].toUpperCase() + activity.slice(1),
        'Idle',
      ]);

      failed = true;
      for (let attempt = 0; attempt < 2; attempt++) {
        await act(async () => {
          await view.result.current.refreshAgents();
        });
        expect(view.result.current.agents.map((item) => item.activity)).toEqual([
          'Unknown',
          'Working',
        ]);
      }
      view.unmount();
      const reloaded = renderRuntimeAgents('smatchet');
      await waitFor(() => expect(reloaded.result.current.registryState).toBe('ready'));
      expect(reloaded.result.current.agents[0].activity).toBe('Unknown');

      failed = false;
      await act(async () => {
        await reloaded.result.current.refreshAgents();
      });
      expect(reloaded.result.current.agents[0].activity.toLowerCase()).toBe(activity);
      reloaded.unmount();
    },
  );

  it.each(['ordinary', 'mod', 'changed anchor', 'disabled'])(
    'does not trust activity included alongside an explicit %s entry error',
    async (kind) => {
      apiMock.mockImplementation(async (path) => {
        if (path === '/api/agents') return { agents: [agent] };
        if (path === '/api/agents/overview')
          return {
            agents: [
              {
                ...overview('working', 'THINKING', kind !== 'disabled').agents[0],
                agent: {
                  ...agent,
                  enabled: kind !== 'disabled',
                  ...(kind === 'mod' ? { modAgent: { ownerModId: 'example' } } : {}),
                },
                sessionId: kind === 'changed anchor' ? 'old-session' : 'default',
                error: 'Partial overview failed',
              },
            ],
          };
        throw Error(`Unexpected path: ${path}`);
      });
      const { result } = renderRuntimeAgents('smatchet');
      await waitFor(() => expect(result.current.registryState).toBe('ready'));
      expect(result.current.agents[0].activity).toBe(kind === 'disabled' ? 'Disabled' : 'Unknown');
    },
  );

  it('keeps successful legacy responses without aggregate activity distinct from entry errors', async () => {
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview')
        return { agents: [{ ...overview().agents[0], status: { agents: [] } }] };
      throw Error(`Unexpected path: ${path}`);
    });
    const { result } = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0].activity).toBe('Idle');
  });

  it('keeps a disabled identity disabled even when an activity is present', async () => {
    apiMock.mockImplementation(async (path) =>
      path === '/api/agents' ? { agents: [agent] } : overview('working', 'THINKING', false),
    );
    const { result } = renderRuntimeAgents('smatchet');
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0].activity).toBe('Disabled');
  });

  it('keeps agent-wide activity when a changed session anchor fences context', async () => {
    let anchor = 'default';
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview') {
        anchor = 'another-session';
        return overview('working');
      }
      throw Error(`Unexpected path: ${path}`);
    });
    const { result } = renderHook(() =>
      useRuntimeAgents({
        selectedAgentId: 'smatchet',
        selectedStreamId: 'smatchet',
        setSelectedAgentId,
        parentSessionIdForAgent: () => anchor,
        runtimeProviders,
        setSelectedStreamId,
        onNoAgents,
        reportError,
      }),
    );
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0]).toMatchObject({ activity: 'Working', context: null });
  });
});

describe('working-session provenance hydration', () => {
  const agent = { id: 'smatchet', name: 'Smatchet', enabled: true };
  const status = {
    activity: 'working',
    workingSessionIds: ['a2a-hatchet', 'named-child'],
    agents: [{ sessionId: 'default', status: 'IDLE' }],
  };

  it.each(['overview', 'legacy'])(
    'preserves complete session IDs through the %s path',
    async (pathKind) => {
      apiMock.mockReset();
      apiMock.mockImplementation(async (path) => {
        if (path === '/api/agents') return { agents: [agent] };
        if (path === '/api/agents/overview') {
          if (pathKind === 'legacy')
            throw Object.assign(new Error('Legacy runtime'), { status: 404 });
          return { agents: [{ agent, sessionId: 'default', status, contexts: {} }] };
        }
        if (path === '/api/settings/identities') return { agents: [] };
        if (path.startsWith('/api/agent-status?')) return status;
        if (path.startsWith('/api/session/context-status?')) return { status: {} };
        if (path.endsWith('/model-selection')) return { selection: null };
        throw Error(`Unexpected path: ${path}`);
      });
      const { result, unmount } = renderRuntimeAgents('smatchet');
      await waitFor(() => expect(result.current.registryState).toBe('ready'));
      expect(result.current.agents[0]).toMatchObject({
        activity: 'Working',
        workingSessionIds: ['a2a-hatchet', 'named-child'],
      });
      unmount();
    },
  );

  it('clears failed or omitted provenance rather than retaining an earlier working list', async () => {
    apiMock.mockReset();
    let phase = 'working';
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview')
        return {
          agents: [
            {
              agent,
              sessionId: 'default',
              contexts: {},
              status: phase === 'legacy' ? { ...status, workingSessionIds: undefined } : status,
              ...(phase === 'failed' ? { error: 'Failed entry with partial data' } : {}),
            },
          ],
        };
      throw Error(`Unexpected path: ${path}`);
    });
    const { result, unmount } = renderRuntimeAgents('smatchet');
    await waitFor(() =>
      expect(result.current.agents[0]?.workingSessionIds).toEqual(status.workingSessionIds),
    );
    phase = 'failed';
    await act(async () => {
      await result.current.refreshAgents();
    });
    expect(result.current.agents[0].activity).toBe('Unknown');
    expect(result.current.agents[0].workingSessionIds).toBeUndefined();
    phase = 'working';
    await act(async () => {
      await result.current.refreshAgents();
    });
    expect(result.current.agents[0].workingSessionIds).toEqual(status.workingSessionIds);
    phase = 'legacy';
    await act(async () => {
      await result.current.refreshAgents();
    });
    expect(result.current.agents[0].activity).toBe('Working');
    expect(result.current.agents[0].workingSessionIds).toBeUndefined();
    unmount();
  });

  it('keeps fresh agent-wide session IDs when the context anchor changes in flight', async () => {
    apiMock.mockReset();
    let anchor = 'default';
    apiMock.mockImplementation(async (path) => {
      if (path === '/api/agents') return { agents: [agent] };
      if (path === '/api/agents/overview') {
        anchor = 'named-root';
        return { agents: [{ agent, sessionId: 'default', status, contexts: {} }] };
      }
      throw Error(`Unexpected path: ${path}`);
    });
    const { result, unmount } = renderHook(() =>
      useRuntimeAgents({
        selectedAgentId: agent.id,
        selectedStreamId: agent.id,
        setSelectedAgentId,
        parentSessionIdForAgent: () => anchor,
        runtimeProviders,
        setSelectedStreamId,
        onNoAgents,
        reportError,
      }),
    );
    await waitFor(() => expect(result.current.registryState).toBe('ready'));
    expect(result.current.agents[0]).toMatchObject({
      activity: 'Working',
      workingSessionIds: status.workingSessionIds,
      context: null,
    });
    unmount();
  });
});
