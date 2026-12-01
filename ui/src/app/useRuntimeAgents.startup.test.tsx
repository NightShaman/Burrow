import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { useRuntimeAgents } from './useRuntimeAgents';
import type { SavedProvider } from './types';

vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  api: vi.fn(),
}));

const agent = { id: 'smatchet', name: 'Smatchet', enabled: true };
const providers = { current: [] as SavedProvider[] };
const options = {
  selectedAgentId: 'smatchet',
  selectedStreamId: 'smatchet',
  setSelectedAgentId: vi.fn(),
  setSelectedStreamId: vi.fn(),
  parentSessionIdForAgent: () => 'named-root',
  runtimeProviders: providers,
  onNoAgents: vi.fn(),
  reportError: vi.fn(),
};
function overview(includeSubagents: boolean) {
  return {
    agents: [
      {
        agent,
        identity: { id: agent.id, name: 'Smatchet UI', avatar: 'S' },
        sessionId: 'named-root',
        selection: { connectionId: 'saved', model: 'saved-model', reasoningEffort: 'high' },
        status: {
          activity: 'working',
          ...(includeSubagents ? { minionScope: 'agent' } : { subagentsIncluded: false }),
          agents: [
            { sessionId: 'named-root', status: 'IDLE' },
            ...(includeSubagents
              ? [{ sessionId: 'child', label: 'CSS audit', status: 'COMPLETE', depth: 1 }]
              : []),
          ],
        },
        contexts: { 'named-root': { context: { percent: 42 } } },
      },
    ],
  };
}

beforeEach(() => {
  vi.mocked(api).mockReset();
});

it('opens with a parent-only overview, retaining activity/model/context, then hydrates Minions separately', async () => {
  let releaseMinions!: (response: unknown) => void;
  const requests: Record<string, unknown>[] = [];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/agents') return { agents: [agent] };
    if (path !== '/api/agents/overview') throw Error(`Unexpected request: ${path}`);
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.includeSubagents === false) return overview(false);
    return new Promise((resolve) => {
      releaseMinions = resolve;
    });
  });
  const { result } = renderHook(() => useRuntimeAgents(options));
  await waitFor(() => expect(result.current.registryState).toBe('ready'));
  expect(requests).toEqual([
    { sessions: { smatchet: 'named-root' }, minionScope: 'agent', includeSubagents: false },
  ]);
  expect(result.current.agents[0]).toMatchObject({
    name: 'Smatchet UI',
    activity: 'Working',
    modelConnectionId: 'saved',
    model: 'saved-model',
    context: 42,
    minionCoverage: 'deferred',
    minionScope: 'session',
    subagents: [],
  });

  let refresh!: Promise<void>;
  act(() => {
    refresh = result.current.refreshAgents();
  });
  await waitFor(() => expect(releaseMinions).toBeTypeOf('function'));
  expect(requests[1]).toEqual({ sessions: { smatchet: 'named-root' }, minionScope: 'agent' });
  // Even an indefinitely pending history scan cannot put the cockpit back behind the gate.
  expect(result.current.registryState).toBe('ready');
  expect(result.current.agents[0].context).toBe(42);
  await act(async () => {
    releaseMinions(overview(true));
    await refresh;
  });
  expect(result.current.agents[0]).toMatchObject({
    minionCoverage: 'current',
    minionScope: 'agent',
    subagents: [{ resourceId: 'child', name: 'CSS audit' }],
  });
});

it('keeps the cockpit usable and ends the loading notice when deferred Minion hydration fails, then recovers', async () => {
  let failMinions = true;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/agents') return { agents: [agent] };
    if (path !== '/api/agents/overview') throw Error(`Unexpected request: ${path}`);
    if (JSON.parse(String(init?.body)).includeSubagents === false) return overview(false);
    if (failMinions) throw Error('History temporarily unavailable');
    return overview(true);
  });
  const { result } = renderHook(() => useRuntimeAgents(options));
  await waitFor(() => expect(result.current.registryState).toBe('ready'));
  await act(async () => {
    await result.current.refreshAgents();
  });
  expect(result.current.registryState).toBe('ready');
  expect(result.current.registryStale).toBe(true);
  expect(result.current.agents[0]).toMatchObject({
    activity: 'Working',
    context: 42,
    minionCoverage: 'unavailable',
  });
  failMinions = false;
  await act(async () => {
    await result.current.refreshAgents();
  });
  expect(result.current.registryStale).toBe(false);
  expect(result.current.agents[0]).toMatchObject({
    minionCoverage: 'current',
    subagents: [{ resourceId: 'child' }],
  });
});
