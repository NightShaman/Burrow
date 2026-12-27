import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { conversationCacheKey, useChatSession } from './useChatSession';

vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));

// Vitest globals are disabled, so RTL cannot auto-register its afterEach hook.
// Unmount every hook before jsdom teardown to stop the background pollers.
afterEach(cleanup);

const apiMock = vi.mocked(api);
const agentId = 'luna';
const sessionId = 'default';
const sessionListPath = `/api/sessions?agentId=${agentId}&summaryOnly=true&sessionId=default`;
const conversationPath = `/api/sessions/${sessionId}?agentId=${agentId}`;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

beforeEach(() => {
  localStorage.clear();
  apiMock.mockReset();
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
    throw new Error(`Unexpected path: ${path}`);
  });
});

describe('useChatSession', () => {
  it('discards late reset after agent navigation', async () => {
    const { result, rerender } = renderHook(({ selected }) => useChatSession(selected), {
      initialProps: { selected: agentId },
    });
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    const delayed = deferred<unknown>();
    apiMock.mockImplementation((_path, init) =>
      init?.method === 'POST'
        ? delayed.promise
        : Promise.resolve({ sessions: [{ id: sessionId }], session: { id: sessionId, turns: [] } }),
    );
    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current.resetSession();
    });
    rerender({ selected: 'other' });
    await act(async () => {
      delayed.resolve({});
      await pending;
    });
    expect(result.current.isNewSession).toBe(false);
  });

  it('discards a late reset after navigating to a different session and back', async () => {
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    const delayed = deferred<unknown>();
    apiMock.mockImplementation((path, init) => {
      if (init?.method === 'POST') return delayed.promise;
      if (path === sessionListPath) return Promise.resolve({ sessions: [{ id: sessionId }] });
      if (path.startsWith('/api/sessions/'))
        return Promise.resolve({ session: { id: sessionId, turns: [] } });
      return Promise.resolve({ runs: [] });
    });
    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current.resetSession();
    });
    act(() => result.current.selectSession('other'));
    act(() => result.current.selectSession(sessionId));
    act(() => result.current.appendTurn(agentId, sessionId, { role: 'user', content: 'newer' }));
    await act(async () => {
      delayed.resolve({});
      await pending;
    });
    expect(result.current.turns).toContainEqual({ role: 'user', content: 'newer' });
  });

  it.each(['session-1', 'child-session', 'default'])(
    'keeps reset destination %s and leaves unrelated default cache intact',
    async (destination) => {
      apiMock.mockImplementation(async (path) => {
        if (path === sessionListPath) return { sessions: [{ id: destination }] };
        if (path.endsWith('/reset?agentId=luna')) return { ok: true };
        if (path.startsWith('/api/sessions/'))
          return {
            session: { id: destination, turns: [{ role: 'assistant', content: 'Old context' }] },
          };
        throw new Error(`Unexpected path: ${path}`);
      });
      const { result } = renderHook(() => useChatSession(agentId));
      if (destination !== 'default') act(() => result.current.selectSession(destination));
      await waitFor(() => expect(result.current.turns).toHaveLength(1));
      act(() =>
        result.current.appendTurn(agentId, 'default', {
          role: 'assistant',
          content: 'Unrelated default',
        }),
      );
      await act(async () => {
        await result.current.resetSession();
      });
      expect(result.current.sessionId).toBe(destination);
      expect(result.current.turns).toEqual([]);
      expect(apiMock).toHaveBeenCalledWith(
        `/api/sessions/${destination}/reset?agentId=luna`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: expect.any(String),
        },
        { deadlineMs: 120_000 },
      );
      act(() => {
        result.current.leaveNewSessionForMessage();
        result.current.appendTurn(agentId, result.current.sessionId, {
          role: 'user',
          content: 'Next message',
        });
      });
      expect(result.current.turns).toEqual([{ role: 'user', content: 'Next message' }]);
      if (destination !== 'default') {
        expect(localStorage.getItem('hc.chatConversations.v1')).toContain('Unrelated default');
        act(() => result.current.selectSession('default'));
        expect(result.current.turns).toEqual([]);
        expect(result.current.isLoadingConversation).toBe(true);
        await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
        expect(result.current.turns).toEqual([{ role: 'assistant', content: 'Old context' }]);
      }
    },
  );

  it('loads the first session and its conversation for the selected agent', async () => {
    apiMock.mockImplementation(async (path) => {
      if (path === sessionListPath) return { sessions: [{ id: sessionId }, { id: 'older' }] };
      if (path === conversationPath)
        return { session: { id: sessionId, turns: [{ role: 'assistant', content: 'Hello' }] } };
      throw new Error(`Unexpected path: ${path}`);
    });

    const { result } = renderHook(() => useChatSession(agentId));

    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    await waitFor(() =>
      expect(result.current.turns).toEqual([{ role: 'assistant', content: 'Hello' }]),
    );
    expect(result.current.sessions).toHaveLength(2);
  });

  it('loads a selected child session through its parent agent even when it is absent from that agent’s session list', async () => {
    const childSessionId = 'child-session';
    const childConversationPath = `/api/sessions/${childSessionId}?agentId=${agentId}`;
    apiMock.mockImplementation(async (path) => {
      if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
      if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
      if (path === childConversationPath)
        return {
          session: { id: childSessionId, turns: [{ role: 'assistant', content: 'Child answer' }] },
        };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));

    act(() => result.current.selectChildSession(agentId, childSessionId));

    await waitFor(() =>
      expect(result.current.turns).toEqual([{ role: 'assistant', content: 'Child answer' }]),
    );
    expect(apiMock).toHaveBeenCalledWith(childConversationPath);
  });

  it('keeps drafts per agent/session and writes them to local storage', async () => {
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));

    act(() => result.current.setDraft('Finish the tests'));

    await waitFor(() =>
      expect(localStorage.getItem('hc.chatDrafts')).toContain('Finish the tests'),
    );
    expect(result.current.draft).toBe('Finish the tests');
    expect(JSON.parse(localStorage.getItem('hc.chatDrafts') ?? '{}')).toEqual({
      version: 1,
      value: {
        [conversationCacheKey(agentId, sessionId)]: expect.objectContaining({
          value: 'Finish the tests',
        }),
      },
    });
  });

  it('shows transient turns only until the conversation is revisited', async () => {
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));

    act(() =>
      result.current.appendTransientTurn(agentId, sessionId, {
        role: 'assistant',
        content: 'Temporary context report',
      }),
    );
    expect(result.current.turns).toContainEqual({
      role: 'assistant',
      content: 'Temporary context report',
    });
    expect(localStorage.getItem('hc.chatConversations') ?? '').not.toContain(
      'Temporary context report',
    );

    act(() => result.current.selectSession('other'));
    act(() => result.current.selectSession(sessionId));

    expect(result.current.turns).not.toContainEqual({
      role: 'assistant',
      content: 'Temporary context report',
    });
  });

  it('does not let an in-flight refresh erase a direct message appended after it started', async () => {
    const staleRefresh = deferred<{
      session: { id: string; turns: { role: string; content: string }[] };
    }>();
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));

    apiMock.mockReturnValueOnce(staleRefresh.promise);
    let refreshPromise!: Promise<void>;
    act(() => {
      refreshPromise = result.current.refreshConversation();
    });
    const optimisticTurn = { role: 'user' as const, content: 'Direct message after A2A' };
    act(() => result.current.appendTurn(agentId, sessionId, optimisticTurn));
    expect(result.current.turns).toEqual([optimisticTurn]);

    await act(async () => {
      staleRefresh.resolve({
        session: { id: sessionId, turns: [{ role: 'assistant', content: 'Earlier A2A reply' }] },
      });
      await refreshPromise;
    });

    expect(result.current.turns).toEqual([optimisticTurn]);
  });

  it('does not let an older conversation request overwrite a refreshed conversation', async () => {
    const initialConversation = deferred<{
      session: { id: string; turns: [{ role: string; content: string }] };
    }>();
    apiMock.mockImplementation((path) => {
      if (path === sessionListPath) return Promise.resolve({ sessions: [{ id: sessionId }] });
      if (path === conversationPath) return initialConversation.promise;
      return Promise.reject(new Error(`Unexpected path: ${path}`));
    });
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));

    apiMock.mockResolvedValueOnce({
      session: { id: sessionId, turns: [{ role: 'assistant', content: 'Fresh answer' }] },
    });
    await act(async () => {
      await result.current.refreshConversation();
    });
    expect(result.current.turns).toEqual([{ role: 'assistant', content: 'Fresh answer' }]);

    await act(async () => {
      initialConversation.resolve({
        session: { id: sessionId, turns: [{ role: 'assistant', content: 'Stale answer' }] },
      });
    });
    await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
    expect(result.current.turns).toEqual([{ role: 'assistant', content: 'Fresh answer' }]);
  });

  it('restores authored drafts regardless of age and removes only empty drafts', async () => {
    localStorage.setItem(
      'hc.chatDrafts',
      JSON.stringify({
        [conversationCacheKey(agentId, sessionId)]: { value: 'Saved draft', updatedAt: Date.now() },
        stale: { value: 'Old draft', updatedAt: Date.now() - 2 * 24 * 60 * 60 * 1_000 },
        empty: { value: '', updatedAt: Date.now() },
      }),
    );

    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));

    expect(result.current.draft).toBe('Saved draft');
    expect(JSON.parse(localStorage.getItem('hc.chatDrafts') ?? '{}').value).toHaveProperty(
      'stale.value',
      'Old draft',
    );
    expect(JSON.parse(localStorage.getItem('hc.chatDrafts') ?? '{}').value).not.toHaveProperty(
      'empty',
    );
  });

  it('keeps the first optimistic turn when a reset session starts sending', async () => {
    const resetSessionTurn = { role: 'user' as const, content: 'First message' };
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith(conversationPath));

    apiMock.mockResolvedValueOnce({});
    await act(async () => {
      await result.current.resetSession();
      result.current.appendTurn(agentId, sessionId, resetSessionTurn);
      result.current.leaveNewSessionForMessage();
    });

    expect(result.current.isNewSession).toBe(false);
    expect(result.current.turns).toEqual([resetSessionTurn]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result.current.turns).toEqual([resetSessionTurn]);
  });

  it('keeps an optimistic user turn when a terminal refresh contains only its assistant reply', async () => {
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));

    const userTurn = {
      role: 'user' as const,
      content: 'Follow-up after A2A',
      runId: 'run-follow-up',
      ts: '2026-08-23T00:00:00.000Z',
    };
    const localAssistantTurn = {
      role: 'assistant' as const,
      content: 'Local reply',
      runId: 'run-follow-up',
      ts: '2026-08-23T00:00:01.000Z',
    };
    act(() => {
      result.current.appendTurn(agentId, sessionId, userTurn);
      result.current.appendTurn(agentId, sessionId, localAssistantTurn);
    });

    apiMock.mockResolvedValueOnce({
      session: {
        id: sessionId,
        turns: [
          {
            role: 'assistant',
            content: 'Persisted reply',
            runId: 'run-follow-up',
            ts: '2026-08-23T00:00:01.000Z',
          },
        ],
      },
    });
    await act(async () => {
      await result.current.refreshConversation();
    });

    expect(result.current.turns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: 'Follow-up after A2A',
          runId: 'run-follow-up',
        }),
        expect.objectContaining({
          role: 'assistant',
          content: 'Persisted reply',
          runId: 'run-follow-up',
        }),
      ]),
    );
  });

  it('does not resurrect cached turns from before a server-side reset', async () => {
    const resetAt = '2026-08-26T10:00:00.000Z';
    localStorage.setItem(
      'hc.chatConversations.v1',
      JSON.stringify({
        [conversationCacheKey(agentId, sessionId)]: {
          savedAt: Date.now(),
          turns: [
            {
              role: 'assistant',
              content: 'Yesterday afternoon',
              runId: 'old-run',
              ts: '2026-08-25T15:00:00.000Z',
            },
          ],
        },
      }),
    );
    apiMock.mockImplementation(async (path) => {
      if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
      if (path === conversationPath)
        return {
          session: {
            id: sessionId,
            metadata: { resetAt, transcriptGeneration: 'new-generation' },
            turns: [],
          },
        };
      throw new Error(`Unexpected path: ${path}`);
    });

    const { result } = renderHook(() => useChatSession(agentId));

    await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
    expect(result.current.turns).toEqual([]);
    expect(
      JSON.parse(localStorage.getItem('hc.chatConversations.v1') ?? '{}').value[
        conversationCacheKey(agentId, sessionId)
      ].turns,
    ).toEqual([]);
  });

  it('merges stored tool activity into refreshed assistant turns', async () => {
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));

    act(() =>
      result.current.storeToolActivity({
        runId: 'run-1',
        items: [{ id: 'tool-1', label: 'Read file', status: 'ok' }],
      }),
    );
    apiMock.mockResolvedValueOnce({
      session: { id: sessionId, turns: [{ role: 'assistant', runId: 'run-1', content: 'Answer' }] },
    });

    await act(async () => {
      await result.current.refreshConversation();
    });

    expect(result.current.turns[0]).toMatchObject({
      content: 'Answer',
      metadata: {
        toolActivity: {
          runId: 'run-1',
          items: [{ id: 'tool-1', label: 'Read file', status: 'ok' }],
        },
      },
    });
  });

  it('opens the new agent before its summary returns', async () => {
    const nextAgentId = 'smatchet';
    const nextSessionId = 'default';
    const nextSessionListPath = `/api/sessions?agentId=${nextAgentId}&summaryOnly=true&sessionId=default`;
    const nextConversationPath = `/api/sessions/${nextSessionId}?agentId=${nextAgentId}`;
    const nextSessions = deferred<{ sessions: { id: string }[] }>();
    apiMock.mockImplementation((path) => {
      if (path === sessionListPath) return Promise.resolve({ sessions: [{ id: sessionId }] });
      if (path === conversationPath)
        return Promise.resolve({
          session: {
            id: sessionId,
            turns: [{ role: 'assistant', content: 'Previous conversation' }],
          },
        });
      if (path === nextSessionListPath) return nextSessions.promise;
      if (path === nextConversationPath)
        return Promise.resolve({ session: { id: nextSessionId, turns: [] } });
      return Promise.reject(new Error(`Unexpected path: ${path}`));
    });

    const { result, rerender } = renderHook(({ agent }) => useChatSession(agent), {
      initialProps: { agent: agentId },
    });
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));

    rerender({ agent: nextAgentId });

    expect(result.current.sessionId).toBe('default');
    expect(result.current.turns).toEqual([]);
    await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));

    await act(async () => {
      nextSessions.resolve({ sessions: [{ id: nextSessionId }] });
    });
    await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
  });

  it('surfaces summary failures independently of a successful empty conversation', async () => {
    apiMock.mockImplementation((path) => {
      if (path === sessionListPath) return Promise.reject(new Error('offline'));
      if (path === conversationPath)
        return Promise.resolve({ session: { id: 'default', turns: [] } });
      throw new Error(`Unexpected path: ${path}`);
    });

    const { result } = renderHook(() => useChatSession(agentId));

    await waitFor(() => expect(result.current.chatError).toBe('Could not load sessions: offline'));
    expect(result.current.sessionId).toBe('default');
    expect(result.current.turns).toEqual([]);
  });
});

it('polls selected worker child activity and late terminal turns with no active chat runs', async () => {
  let childTurns = [{ role: 'user', content: 'Delegated task' }];
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { turns: [] } };
    if (path.startsWith('/api/chat/runs/active?')) return { runs: [] };
    if (path === `/api/sessions/child?agentId=${agentId}`)
      return { session: { turns: childTurns } };
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  act(() => result.current.selectChildSession(agentId, 'child'));
  await waitFor(() => expect(result.current.turns).toEqual(childTurns));
  childTurns = [...childTurns, { role: 'assistant', content: 'Working' }];
  await waitFor(() => expect(result.current.turns).toEqual(childTurns), { timeout: 2500 });
  childTurns = [...childTurns, { role: 'assistant', content: 'Final response' }];
  await waitFor(() => expect(result.current.turns).toEqual(childTurns), { timeout: 2500 });
  unmount();
});

it('discards an in-flight child poll after selecting the parent, including its cached result', async () => {
  const pending = deferred<{ session: { turns: { role: string; content: string }[] } }>();
  let hold = false;
  let requested = false;
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath)
      return { session: { turns: [{ role: 'assistant', content: 'Parent' }] } };
    if (path.startsWith('/api/chat/runs/active?')) return { runs: [] };
    if (path === `/api/sessions/child?agentId=${agentId}`) {
      if (hold) {
        requested = true;
        return pending.promise;
      }
      return { session: { turns: [{ role: 'assistant', content: 'Child' }] } };
    }
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  act(() => result.current.selectChildSession(agentId, 'child'));
  await waitFor(() => expect(result.current.turns[0]?.content).toBe('Child'));
  hold = true;
  await waitFor(() => expect(requested).toBe(true), { timeout: 2500 });
  act(() => result.current.selectSession(sessionId));
  await waitFor(() => expect(result.current.turns[0]?.content).toBe('Parent'));
  await act(async () =>
    pending.resolve({ session: { turns: [{ role: 'assistant', content: 'Stale child' }] } }),
  );
  expect(result.current.turns[0]?.content).toBe('Parent');
  expect(JSON.stringify(localStorage)).not.toContain('Stale child');
  unmount();
});

it('exposes a destination session task run with live tools, thoughts, and A2A activity', async () => {
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: [
          {
            runId: 'task-run',
            agentId,
            sessionId,
            status: 'running',
            phase: 'streaming',
            source: 'task',
            progress: [
              {
                type: 'assistant.thought',
                ts: '2026-09-15T12:00:00.000Z',
                data: { delta: 'Checking', modelCall: 2 },
              },
              { type: 'assistant.thought', data: { delta: ' the runtime.', modelCall: 2 } },
              { type: 'assistant.thought', data: { delta: '\nSecond call.', modelCall: 3 } },
              {
                type: 'tool.started',
                data: { activityId: 'tool-1', tool: 'shell_exec', label: 'Inspect status' },
              },
            ],
            a2aActivities: [
              {
                id: 'a2a-1',
                status: 'running',
                parentAgentId: agentId,
                recipient: { agentId: 'minion', sessionId: 'child' },
                progress: [],
              },
            ],
          },
        ],
      };
    throw new Error(path);
  });

  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  await waitFor(() =>
    expect(result.current.runtimeRun).toMatchObject({
      runId: 'task-run',
      progress: [
        expect.objectContaining({ text: 'Checking the runtime.', modelCall: 2 }),
        expect.objectContaining({ text: '\nSecond call.', modelCall: 3 }),
      ],
      toolActivity: {
        runId: 'task-run',
        items: [expect.objectContaining({ label: 'Inspect status', status: 'pending' })],
      },
    }),
  );
  expect(result.current.a2aActivities).toEqual([expect.objectContaining({ id: 'a2a-1' })]);
  unmount();
});

it('exposes active subagent activity when no chat run is registered', async () => {
  const now = Date.now();
  const startedAt = new Date(now - 120_000).toISOString();
  const lastActualActivityAt = new Date(now - 420_000).toISOString();
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath || path === `/api/sessions/child-session?agentId=${agentId}`)
      return { session: { id: sessionId, turns: [] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: [],
        subagents: [
          {
            id: 'child-1',
            agentId,
            runId: 'child-run',
            sessionId: 'child-session',
            parentSessionId: sessionId,
            status: 'running',
            phase: 'tool',
            final: false,
            label: 'Repo check',
            purpose: 'Inspect UI activity',
            lastActualActivityAt,
            activity: {
              kind: 'tool',
              status: 'running',
              phase: 'tool',
              label: 'shell_exec',
              tool: 'shell_exec',
              sequence: 3,
              startedAt,
              lastActualActivityAt,
            },
            trace: { runId: 'child-run', childSessionId: 'child-session' },
          },
        ],
      };
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  act(() => result.current.selectChildSession(agentId, 'child-session'));
  await waitFor(() =>
    expect(result.current.runtimeRun).toMatchObject({
      runId: 'child-run',
      latestUserMessage: 'Inspect UI activity',
    }),
  );
  expect(result.current.runtimeRun?.toolActivity?.items?.[0]).toMatchObject({
    label: 'shell_exec',
    status: 'pending',
    detail: expect.stringContaining('last actual event 7m ago'),
  });
  expect(result.current.runtimeRun?.toolActivity?.items?.[0].detail).toContain('elapsed 2m');
  unmount();
});

it('keeps parent runtime identity while surfacing all matching child activity', async () => {
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: [
          {
            runId: 'parent-run',
            agentId,
            sessionId,
            status: 'running',
            latestUserMessage: 'Parent prompt',
            progress: [],
          },
        ],
        subagents: [
          {
            id: 'child-1',
            agentId,
            runId: 'child-run-1',
            parentRunId: 'parent-run',
            sessionId: 'child-a',
            parentSessionId: sessionId,
            final: false,
            activity: { label: 'shell_exec', tool: 'shell_exec', status: 'running' },
          },
          {
            id: 'child-2',
            agentId,
            runId: 'child-run-2',
            parentRunId: 'parent-run',
            sessionId: 'child-b',
            parentSessionId: sessionId,
            final: false,
            activity: { label: 'files_read', tool: 'files_read', status: 'running' },
          },
          {
            id: 'child-other-session',
            agentId,
            runId: 'child-run-3',
            parentRunId: 'parent-run',
            sessionId: 'child-c',
            parentSessionId: 'other-session',
            final: false,
            activity: { label: 'ignored', tool: 'ignored', status: 'running' },
          },
          {
            id: 'child-other-agent',
            agentId: 'smatchet',
            runId: 'child-run-4',
            parentRunId: 'parent-run',
            sessionId: 'child-d',
            parentSessionId: sessionId,
            final: false,
            activity: { label: 'ignored', tool: 'ignored', status: 'running' },
          },
          {
            id: 'child-other-run',
            agentId,
            runId: 'child-run-5',
            parentRunId: 'other-run',
            sessionId: 'child-e',
            parentSessionId: sessionId,
            final: false,
            activity: { label: 'ignored', tool: 'ignored', status: 'running' },
          },
        ],
      };
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.runtimeRun?.runId).toBe('parent-run'));
  expect(result.current.runtimeRun).toMatchObject({
    agentId,
    sessionId,
    latestUserMessage: 'Parent prompt',
  });
  expect(result.current.runtimeChildActivities.map((activity) => activity.runId)).toEqual([
    'child-run-1',
    'child-run-2',
  ]);
  unmount();
});

it('uses child-only runtime activity only for selected child sessions, without assigning child identity to the parent selection', async () => {
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: [],
        subagents: [
          {
            id: 'child-1',
            agentId,
            runId: 'child-run',
            sessionId: 'child-session',
            parentSessionId: sessionId,
            final: false,
            purpose: 'Child work',
            activity: { label: 'shell_exec', tool: 'shell_exec', status: 'running' },
          },
        ],
      };
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() =>
    expect(result.current.runtimeChildActivities.map((activity) => activity.runId)).toEqual([
      'child-run',
    ]),
  );
  expect(result.current.runtimeRun).toBeNull();
  unmount();
});

it('cleans up child activity when children become terminal', async () => {
  let final = false;
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: [{ runId: 'parent-run', agentId, sessionId, status: 'running', progress: [] }],
        subagents: final
          ? []
          : [
              {
                id: 'child-1',
                agentId,
                runId: 'child-run',
                parentRunId: 'parent-run',
                sessionId: 'child-session',
                parentSessionId: sessionId,
                final: false,
                activity: { label: 'shell_exec', tool: 'shell_exec', status: 'running' },
              },
            ],
      };
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.runtimeChildActivities).toHaveLength(1));
  final = true;
  await waitFor(() => expect(result.current.runtimeChildActivities).toHaveLength(0), {
    timeout: 2500,
  });
  unmount();
});

it('reduces task tool completion onto its started activity and exposes the task prompt', async () => {
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: [
          {
            runId: 'task-run',
            agentId,
            sessionId,
            status: 'running',
            phase: 'tool',
            source: 'task',
            latestUserMessage: 'Inspect the destination session.',
            progress: [
              {
                type: 'tool.started',
                data: { activityId: 'tool-1', tool: 'shell_exec', label: 'Inspect status' },
              },
              {
                type: 'tool.completed',
                data: {
                  activityId: 'tool-1',
                  tool: 'shell_exec',
                  label: 'Inspect status',
                  ok: true,
                  status: 'completed',
                },
              },
            ],
          },
        ],
      };
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() =>
    expect(result.current.runtimeRun).toMatchObject({
      runId: 'task-run',
      latestUserMessage: 'Inspect the destination session.',
    }),
  );
  expect(result.current.runtimeRun?.toolActivity?.items).toEqual([
    { id: 'tool-1', label: 'Inspect status', status: 'ok' },
  ]);
  unmount();
});

it('cancels the selected external task run with its resource owner', async () => {
  apiMock.mockImplementation(async (path, init) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: [
          {
            runId: 'task-run',
            agentId,
            sessionId,
            status: 'running',
            latestUserMessage: 'Stop me',
            progress: [],
          },
        ],
      };
    if (path === '/api/chat/task-run/cancel') {
      expect(init).toMatchObject({
        method: 'POST',
        body: JSON.stringify({ agentId, reason: 'Stopped by operator' }),
      });
      return { ok: true };
    }
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.runtimeRun?.runId).toBe('task-run'));
  await act(async () => {
    await result.current.cancelRuntimeRun(result.current.runtimeRun!);
  });
  expect(apiMock).toHaveBeenCalledWith(
    '/api/chat/task-run/cancel',
    expect.objectContaining({ method: 'POST' }),
  );
  unmount();
});

it('clears a task run immediately when selecting another session', async () => {
  const otherSessionId = 'session-2';
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }, { id: otherSessionId }] };
    if (path === conversationPath || path === `/api/sessions/${otherSessionId}?agentId=${agentId}`)
      return { session: { id: sessionId, turns: [] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: [
          {
            runId: 'task-run',
            agentId,
            sessionId,
            status: 'running',
            latestUserMessage: 'Old session task',
            progress: [],
          },
        ],
      };
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.runtimeRun?.runId).toBe('task-run'));
  act(() => result.current.selectSession(otherSessionId));
  expect(result.current.runtimeRun).toBeNull();
  unmount();
});

it('discards pending attachments on agent navigation and rejects delayed completion', async () => {
  const { result, rerender } = renderHook(({ agent }) => useChatSession(agent), {
    initialProps: { agent: agentId },
  });
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  const oldSetter = result.current.setAttachment;
  const file = {
    name: 'secret.txt',
    type: 'text/plain',
    size: 6,
    encoding: 'data-url' as const,
    content: 'secret',
  };
  act(() => result.current.setAttachment([file]));
  expect(result.current.attached).toHaveLength(1);
  rerender({ agent: 'other' });
  expect(result.current.attached).toEqual([]);
  act(() => oldSetter([file]));
  expect(result.current.attached).toEqual([]);
});

it('purge clears mounted memory and fences a delayed refresh from repersisting it', async () => {
  const { clearConversationCache, readConversationCache } = await import('./chatConversationCache');
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
  act(() =>
    result.current.appendTurn(agentId, sessionId, {
      role: 'assistant',
      content: 'secret',
      runId: 'old',
    }),
  );
  const delayed = deferred<unknown>();
  apiMock.mockImplementation((path) =>
    path === conversationPath
      ? delayed.promise
      : Promise.resolve({ runs: [], sessions: [{ id: sessionId }] }),
  );
  let refresh!: Promise<void>;
  act(() => {
    refresh = result.current.refreshConversation();
  });
  act(() => clearConversationCache());
  expect(result.current.turns).toEqual([]);
  await act(async () => {
    delayed.resolve({
      session: { id: sessionId, turns: [{ role: 'assistant', content: 'secret', runId: 'old' }] },
    });
    await refresh;
  });
  expect(result.current.turns).toEqual([]);
  expect(readConversationCache()).toEqual({});
  unmount();
});

it('admits attachment batches cumulatively including concurrent read completions', () => {
  const { result } = renderHook(() => useChatSession(agentId));
  const file = {
    name: 'a.txt',
    type: 'text/plain',
    size: 1,
    content: 'x',
    encoding: 'data-url' as const,
  };
  act(() => result.current.setAttachment(Array(9).fill(file)));
  expect(result.current.attached).toHaveLength(8);
  act(() => result.current.setAttachment([file]));
  expect(result.current.attached).toHaveLength(8);
});

it('keeps submitted user visible through empty polling snapshots without duplicate persisted turns or draft loss', async () => {
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  const submitted = {
    role: 'user' as const,
    content: 'submitted now',
    runId: 'pending-run',
    ts: new Date().toISOString(),
  };
  act(() => {
    result.current.appendTurn(agentId, sessionId, submitted);
    result.current.setDraft('next draft');
  });
  expect(result.current.turns).toContainEqual(submitted);
  await act(async () => {
    await result.current.refreshConversation();
  });
  expect(result.current.turns).toContainEqual(submitted);
  expect(result.current.draft).toBe('next draft');
  apiMock.mockImplementation(async (path) =>
    path === conversationPath
      ? { session: { id: sessionId, turns: [submitted] } }
      : { sessions: [{ id: sessionId }] },
  );
  await act(async () => {
    await result.current.refreshConversation();
  });
  expect(result.current.turns.filter((turn) => turn.runId === 'pending-run')).toHaveLength(1);
});

it('audit: preserves interrupted pending turn before reset but filters it after backend resetAt', async () => {
  let reset = false;
  apiMock.mockImplementation(async (path, init) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (init?.method === 'POST' && path.includes('/reset')) {
      reset = true;
      return { ok: true, metadata: { resetAt: '2026-10-07T12:01:00.000Z' } };
    }
    if (path === conversationPath)
      return {
        session: {
          id: sessionId,
          turns: [],
          ...(reset ? { metadata: { resetAt: '2026-10-07T12:01:00.000Z' } } : {}),
        },
      };
    return { runs: [], subagents: [] };
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  act(() =>
    result.current.appendTurn(agentId, sessionId, {
      role: 'user',
      runId: 'interrupted-run',
      content: 'Interrupted submitted message',
      ts: '2026-10-07T12:00:00.000Z',
    }),
  );
  await act(async () => {
    await result.current.refreshConversation();
  });
  expect(result.current.turns).toEqual([
    expect.objectContaining({ content: 'Interrupted submitted message' }),
  ]);
  await act(async () => {
    await result.current.resetSession();
  });
  await act(async () => {
    await result.current.refreshConversation();
  });
  expect(result.current.turns).toEqual([]);
});

it.each([
  [[], undefined],
  [[{ type: 'run.started' }, { type: 'route.decided' }], 'preparing'],
  [[{ type: 'model.started' }], 'request-intent'],
  [[{ type: 'model.dispatched', data: { modelCall: 1 } }], 'dispatched'],
  [
    [
      { type: 'model.started', data: { modelCall: 2 } },
      { type: 'model.dispatched', data: { modelCall: 1 } },
    ],
    'request-intent',
  ],
  [
    [
      { type: 'model.started' },
      { type: 'model.dispatched', runId: 'wrong', data: { modelCall: 1 } },
    ],
    'request-intent',
  ],
  [[{ type: 'model.started' }, { type: 'model.completed' }], 'model-completed'],
] as const)(
  'recovers live stage from polling events, never the streaming phase: %j',
  async (events, stage) => {
    apiMock.mockImplementation(async (path) => {
      if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
      if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
      if (path.startsWith('/api/chat/runs/active?'))
        return {
          runs: [
            {
              runId: 'recovered',
              agentId,
              sessionId,
              status: 'running',
              phase: 'streaming',
              progress: events,
            },
          ],
        };
      throw new Error(path);
    });
    const { result, unmount } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.runtimeRun?.runId).toBe('recovered'));
    expect(result.current.runtimeRun?.stage).toBe(stage);
    expect(result.current.runtimeRun?.progress).toEqual([]);
    act(() => result.current.selectSession('other-session'));
    expect(result.current.runtimeRun).toBeNull();
    unmount();
  },
);

it.each([
  [
    { blockers: 1, blockerReasons: ['needs_review'], outcome: 'incomplete' },
    undefined,
    'Incomplete',
  ],
  [{ blockers: ['subagent_incomplete'] }, undefined, 'Incomplete'],
  [
    {
      blockerReasons: ['subagent_incomplete', 'subagent_model_failed:offline'],
      outcome: 'incomplete',
    },
    undefined,
    'Error',
  ],
  [{ blockerReasons: ['needs_review'], outcome: 'incomplete' }, 'dispatch failed', 'Error'],
])(
  'shows terminal incomplete as warning and execution failures as Error',
  async (childResult, error, label) => {
    apiMock.mockImplementation(async (path) => {
      if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
      if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
      if (path.startsWith('/api/chat/runs/active?'))
        return {
          runs: [],
          subagents: [
            {
              id: 'child-warning',
              agentId,
              runId: 'child-run',
              sessionId: 'child-session',
              parentSessionId: sessionId,
              status: 'failed',
              final: false,
              result: childResult,
              activity: { status: 'failed', error },
            },
          ],
        };
      throw new Error(path);
    });
    const { result, unmount } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.runtimeChildActivities).toHaveLength(1));
    expect(result.current.runtimeChildActivities[0]).toMatchObject({
      status: 'warn',
      items: [{ label, status: 'error' }],
    });
    unmount();
  },
);

it('recovers externally dispatched work on assigned agent and after navigation away/return', async () => {
  const target = 'assigned';
  const dispatched = 'task-session';
  apiMock.mockImplementation(async (path) => {
    if (path.startsWith('/api/sessions?')) return { sessions: [{ id: 'default' }] };
    if (path.startsWith('/api/sessions/'))
      return { session: { turns: [{ role: 'user', content: 'External task', ts: '2026-01-01' }] } };
    if (path.startsWith('/api/chat/runs/active?')) {
      const query = new URLSearchParams(path.split('?')[1]);
      return {
        runs:
          query.get('agentId') === target && query.get('sessionId') === dispatched
            ? [
                {
                  runId: 'external-run',
                  agentId: target,
                  sessionId: dispatched,
                  status: 'running',
                  answerText: 'Partial answer\nwith whitespace ',
                  progress: [{ type: 'model.dispatched', data: { modelCall: 1 } }],
                },
              ]
            : [],
      };
    }
    throw new Error(path);
  });
  const { result, rerender, unmount } = renderHook(({ selected }) => useChatSession(selected), {
    initialProps: { selected: agentId },
  });
  await waitFor(() => expect(result.current.sessionId).toBe('default'));
  act(() => result.current.selectSession(dispatched, target));
  rerender({ selected: target });
  await waitFor(() => expect(result.current.runtimeRun?.runId).toBe('external-run'));
  expect(result.current.sessionId).toBe(dispatched);
  expect(result.current.runtimeRun?.stage).toBe('dispatched');
  expect(result.current.runtimeRun?.answerText).toBe('Partial answer\nwith whitespace ');
  await waitFor(() => expect(result.current.turns[0]?.content).toBe('External task'));
  rerender({ selected: agentId });
  await waitFor(() => expect(result.current.runtimeRun).toBeNull());
  rerender({ selected: target });
  await waitFor(() => expect(result.current.runtimeRun?.runId).toBe('external-run'));
  expect(result.current.sessionId).toBe(dispatched);
  expect(result.current.runtimeRun?.answerText).toBe('Partial answer\nwith whitespace ');
  unmount();
});

it('clears superseded assistant/action state while retaining its submitted user turn', async () => {
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
  const user = { role: 'user' as const, content: 'Keep this request', runId: 'superseded-run' };
  const assistant = {
    role: 'assistant' as const,
    content: '[model_error: superseded]',
    runId: 'superseded-run',
  };
  act(() => {
    result.current.appendTurn(agentId, sessionId, user);
    result.current.appendTurn(agentId, sessionId, assistant);
    result.current.storeToolActivity({
      runId: 'superseded-run',
      items: [{ id: 'old-action', label: 'Old action', status: 'pending' }],
      status: 'running',
    });
  });

  act(() => result.current.clearRunState(agentId, sessionId, 'superseded-run'));

  expect(result.current.turns).toEqual([user]);
  expect(result.current.toolActivityForRun('superseded-run')).toBeUndefined();
});

it('hydrates the conversation cache only once, not on each draft/tool-activity render', async () => {
  const { conversationCacheStorageKey } = await import('./chatConversationCache');
  const get = vi.spyOn(Storage.prototype, 'getItem');
  const { result, rerender, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
  const reads = () => get.mock.calls.filter(([key]) => key === conversationCacheStorageKey).length;
  const afterLoad = reads();
  act(() => {
    result.current.setDraft('typing one');
  });
  act(() => {
    result.current.setDraft('typing two');
  });
  act(() => {
    result.current.storeToolActivity({ runId: 'r', items: [], status: 'running' });
  });
  rerender();
  expect(reads()).toBe(afterLoad);
  expect(result.current.draft).toBe('typing two');
  unmount();
  get.mockRestore();
});

it.each(['Context compacted.', 'Nothing to compact.', 'Compaction failed.'])(
  'hydrates durable compact receipt on refresh and remount: %s',
  async (answer) => {
    const saved = [
      {
        type: 'message',
        role: 'user',
        content: '/compact',
        runId: 'compact-run',
        metadata: { command: 'compact' },
      },
      {
        type: 'message',
        role: 'assistant',
        content: answer,
        runId: 'compact-run',
        metadata: {
          command: 'compact',
          commandReceipt: { compressed: answer === 'Context compacted.' },
        },
      },
    ];
    apiMock.mockImplementation(async (path) =>
      path === sessionListPath
        ? { sessions: [{ id: sessionId }] }
        : { session: { id: sessionId, turns: saved } },
    );
    const first = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(first.result.current.turns).toHaveLength(2));
    await act(async () => {
      await first.result.current.refreshConversation();
    });
    expect(first.result.current.turns.map((turn) => turn.content)).toEqual(['/compact', answer]);
    first.unmount();
    const second = renderHook(() => useChatSession(agentId));
    await waitFor(() =>
      expect(second.result.current.turns.map((turn) => turn.content)).toEqual(['/compact', answer]),
    );
  },
);

it('remembers explicitly selected parent sessions and returns from nested children to their root', async () => {
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: 'default' }, { id: 'named' }] };
    if (path.startsWith('/api/sessions/')) return { session: { turns: [] } };
    return {};
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe('default'));
  act(() => result.current.selectSession('named'));
  expect(result.current.parentSessionIdForAgent(agentId)).toBe('named');
  act(() => result.current.selectChildSession(agentId, 'nested', 'another-root'));
  expect(result.current.sessionId).toBe('nested');
  act(() => result.current.prepareAgentSelection(agentId));
  expect(result.current.sessionId).toBe('another-root');
  expect(result.current.parentSessionIdForAgent(agentId)).toBe('another-root');
  act(() => result.current.selectChildSession(agentId, 'unknown'));
  act(() => result.current.prepareAgentSelection(agentId));
  expect(result.current.sessionId).toBe('another-root');
});

it('hydrates empty structured terminal and literal marker successes across reload and cache refresh', async () => {
  const failure = {
    type: 'message',
    role: 'assistant',
    content: '',
    runId: 'failed-run',
    metadata: {
      chatResultVersion: 2,
      terminalStatus: 'failed',
      modelFailure: {
        origin: 'upstream',
        code: 'provider_http_429',
        retryable: true,
        status: 429,
        message: 'The usage limit has been reached',
      },
      modelRecovery: { version: 1, retryCount: 1, requests: [{ state: 'exhausted' }] },
    },
  };
  const success = {
    type: 'message',
    role: 'assistant',
    content: '[model_error: literal]',
    runId: 'ok-run',
    metadata: { chatResultVersion: 2, terminalStatus: 'completed' },
  };
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [failure, success] } };
    if (path.startsWith('/api/chat/runs/active?')) return { runs: [] };
    throw new Error(path);
  });
  const first = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(first.result.current.turns).toHaveLength(2));
  expect(first.result.current.turns[0].metadata).toEqual(failure.metadata);
  first.unmount();
  const second = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(second.result.current.turns).toHaveLength(2));
  expect(second.result.current.turns[0]).toMatchObject(failure);
  expect(second.result.current.turns[1]).toMatchObject(success);
  second.unmount();
});

it('finalizes recovered thoughts by explicit status for an empty terminal row, not its content', async () => {
  let active = true;
  const terminal = {
    type: 'message',
    role: 'assistant',
    content: '',
    runId: 'recovering-run',
    metadata: { chatResultVersion: 2, terminalStatus: 'cancelled' },
  };
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath)
      return { session: { id: sessionId, turns: active ? [] : [terminal] } };
    if (path.startsWith('/api/chat/runs/active?'))
      return {
        runs: active
          ? [
              {
                runId: 'recovering-run',
                agentId,
                sessionId,
                status: 'running',
                progress: [
                  {
                    type: 'assistant.thought',
                    ts: new Date().toISOString(),
                    data: { delta: 'One thought', modelCall: 1 },
                  },
                ],
              },
            ]
          : [],
      };
    throw new Error(path);
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.runtimeRun?.runId).toBe('recovering-run'));
  active = false;
  await waitFor(
    () => expect(result.current.turns[0]?.metadata?.progress?.status).toBe('cancelled'),
    { timeout: 3000 },
  );
  expect(result.current.turns[0]?.content).toBe('');
  expect(result.current.turns[0]?.metadata?.terminalStatus).toBe('cancelled');
  unmount();
});

it('retains a reported error across automatic conversation hydration until dismissal', async () => {
  const delayed = deferred<unknown>();
  apiMock.mockImplementation((path) =>
    path === sessionListPath
      ? delayed.promise
      : Promise.resolve({ session: { id: sessionId, turns: [] } }),
  );
  const { result } = renderHook(() => useChatSession(agentId));
  act(() => result.current.reportError('Visible failure'));
  await act(async () => {
    delayed.resolve({ sessions: [{ id: sessionId }] });
  });
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  expect(result.current.chatError).toBe('Visible failure');
  await act(async () => {
    await result.current.refreshConversation();
  });
  expect(result.current.chatError).toBe('Visible failure');
  act(() => result.current.clearError());
  expect(result.current.chatError).toBe('');
});

it('keeps B pagination visible when a delayed A refresh finishes offscreen', async () => {
  const a = `/api/sessions/${sessionId}?agentId=${agentId}`;
  const b = `/api/sessions/session-b?agentId=${agentId}`;
  const delayed = deferred<{ session: { id: string; turns: never[]; hasMore: boolean } }>();
  let delayA = false;
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }, { id: 'session-b' }] };
    if (path === a && delayA) return delayed.promise;
    if (path === a || path === b)
      return {
        session: {
          id: path === b ? 'session-b' : sessionId,
          turns: [],
          hasMore: path === b,
          nextCursor: 'older',
        },
      };
    return { runs: [] };
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
  delayA = true;
  let refresh!: Promise<void>;
  act(() => {
    refresh = result.current.refreshConversation();
  });
  act(() => result.current.selectSession('session-b'));
  await waitFor(() => expect(result.current.hasOlder).toBe(true));
  await act(async () => {
    delayed.resolve({ session: { id: sessionId, turns: [], hasMore: false } });
    await refresh;
  });
  expect(result.current.sessionId).toBe('session-b');
  expect(result.current.hasOlder).toBe(true);
});

it('does not restore removed rows into memory or durable cache after explicit invalidation', async () => {
  const { clearConversationCache, readConversationCache } = await import('./chatConversationCache');
  let removed = false;
  const deleted = {
    id: 'deleted',
    role: 'assistant',
    runId: 'deleted-run',
    content: 'Removed on server',
  };
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath)
      return { session: { id: sessionId, turns: removed ? [] : [deleted], hasMore: false } };
    return { runs: [] };
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.turns).toHaveLength(1));
  removed = true;
  act(() => clearConversationCache());
  expect(result.current.turns).toEqual([]);
  await act(async () => {
    await result.current.refreshConversation();
  });
  expect(result.current.turns).toEqual([]);
  expect(readConversationCache()[conversationCacheKey(agentId, sessionId)]).toEqual([]);
});

it('loads older pages on demand and retains them through a newest-page refresh', async () => {
  const turn = (id: string) => ({ id, type: 'message', role: 'user', content: id });
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (String(path).includes('before='))
      return { session: { id: sessionId, turns: [turn('old')], hasMore: false, nextCursor: null } };
    if (path === conversationPath)
      return {
        session: { id: sessionId, turns: [turn('new')], hasMore: true, nextCursor: 'cursor' },
      };
    throw new Error(`Unexpected path: ${path}`);
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.hasOlder).toBe(true));
  expect(apiMock.mock.calls.some(([path]) => String(path).includes('before='))).toBe(false);
  await act(async () => {
    await result.current.loadOlder();
  });
  expect(result.current.turns.map((turn) => turn.content)).toEqual(['old', 'new']);
  await act(async () => {
    await result.current.refreshConversation();
  });
  expect(result.current.turns.map((turn) => turn.content)).toEqual(['old', 'new']);
});

it.each(['empty', 'user-only', 'assistant-only'] as const)(
  'keeps the completed local pair through %s snapshots until each role is acknowledged',
  async (snapshot) => {
    const user = { role: 'user' as const, runId: 'final-run', content: 'Question' };
    const answer = { role: 'assistant' as const, runId: 'final-run', content: 'Final answer' };
    let persisted = [] as (typeof user | typeof answer)[];
    apiMock.mockImplementation(async (path) => {
      if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
      if (path === conversationPath) return { session: { id: sessionId, turns: persisted } };
      return { runs: [], subagents: [] };
    });
    const { result, unmount } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
    act(() => {
      result.current.appendTurn(agentId, sessionId, user);
      result.current.appendTurn(agentId, sessionId, answer);
      result.current.setDraft('Next question');
    });
    persisted = snapshot === 'user-only' ? [user] : snapshot === 'assistant-only' ? [answer] : [];
    await act(async () => {
      await result.current.refreshConversation();
    });
    expect(result.current.turns).toHaveLength(2);
    expect(result.current.turns).toEqual(expect.arrayContaining([user, answer]));
    // A later empty snapshot must still retain the role not yet acknowledged.
    persisted = [];
    await act(async () => {
      await result.current.refreshConversation();
    });
    if (snapshot !== 'assistant-only') expect(result.current.turns).toContainEqual(answer);
    if (snapshot !== 'user-only') expect(result.current.turns).toContainEqual(user);
    persisted = [user, answer];
    await act(async () => {
      await result.current.refreshConversation();
    });
    expect(result.current.turns).toEqual([user, answer]);
    expect(result.current.draft).toBe('Next question');
    // Confirmed server turns are not immortal pending writes: a purge wins.
    persisted = [];
    await act(async () => {
      await result.current.refreshConversation();
    });
    expect(result.current.turns).toEqual([]);
    unmount();
  },
);

it('clears unacknowledged final turns on local reset, even without dated turns or reset metadata', async () => {
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [] } };
    return { ok: true, runs: [], subagents: [] };
  });
  const { result, unmount } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.isLoadingConversation).toBe(false));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  act(() => {
    result.current.appendTurn(agentId, sessionId, {
      role: 'user',
      runId: 'reset-run',
      content: 'Question',
    });
    result.current.appendTurn(agentId, sessionId, {
      role: 'assistant',
      runId: 'reset-run',
      content: 'Final answer',
    });
  });
  await act(async () => {
    await result.current.resetSession();
  });
  await act(async () => {
    await result.current.refreshConversation();
  });
  expect(result.current.turns).toEqual([]);
  unmount();
});

describe('UI02 conversation-scoped error state', () => {
  it('shows a late A error only when A is selected again, never in B', async () => {
    apiMock.mockImplementation(async (path) => {
      if (
        path === sessionListPath ||
        path === '/api/sessions?agentId=other&summaryOnly=true&sessionId=default'
      )
        return { sessions: [{ id: sessionId }] };
      if (path === conversationPath || path === `/api/sessions/${sessionId}?agentId=other`)
        return { session: { id: sessionId, turns: [] } };
      throw new Error(`Unexpected path: ${path}`);
    });
    const { result, rerender } = renderHook(({ selected }) => useChatSession(selected), {
      initialProps: { selected: agentId },
    });
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    act(() => result.current.reportError('Message failed: lost connection', agentId, sessionId));
    expect(result.current.chatError).toBe('Message failed: lost connection');
    rerender({ selected: 'other' });
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    act(() => result.current.reportError('Message failed: late A failure', agentId, sessionId));
    expect(result.current.chatError).toBe('');
    rerender({ selected: agentId });
    await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
    expect(result.current.chatError).toBe('Message failed: late A failure');
  });
});

it.each(['session', 'agent', 'return'] as const)(
  'owns pending older requests across %s navigation and ignores stale completion',
  async (navigation) => {
    const pending: ReturnType<typeof deferred<unknown>>[] = [];
    apiMock.mockImplementation(async (path) => {
      const url = new URL(String(path), 'http://fixture');
      if (url.pathname === '/api/sessions') return { sessions: [{ id: sessionId }, { id: 'b' }] };
      if (url.searchParams.has('before')) {
        const request = deferred<unknown>();
        pending.push(request);
        return request.promise;
      }
      return {
        session: {
          id: url.pathname.split('/').pop(),
          turns: [],
          hasMore: true,
          nextCursor: 'older',
        },
      };
    });
    const { result, rerender } = renderHook(({ agent }) => useChatSession(agent), {
      initialProps: { agent: agentId },
    });
    await waitFor(() => expect(result.current.hasOlder).toBe(true));
    let first!: Promise<void>;
    act(() => {
      first = result.current.loadOlder();
    });
    expect(result.current.isLoadingOlder).toBe(true);
    if (navigation === 'agent') rerender({ agent: 'other' });
    else act(() => result.current.selectSession('b'));
    await waitFor(() => expect(result.current.hasOlder).toBe(true));
    expect(result.current.isLoadingOlder).toBe(false);
    if (navigation === 'return') {
      act(() => result.current.selectSession(sessionId));
      await waitFor(() => expect(result.current.hasOlder).toBe(true));
    }
    let second!: Promise<void>;
    act(() => {
      second = result.current.loadOlder();
    });
    expect(pending).toHaveLength(2);
    // The old request cannot release the new destination's lock or loading flag.
    await act(async () => {
      pending[0].resolve({
        session: {
          id: sessionId,
          turns: [{ id: 'stale', role: 'user', content: 'stale' }],
          hasMore: false,
        },
      });
      await first;
    });
    expect(result.current.isLoadingOlder).toBe(true);
    expect(result.current.turns.some((turn) => turn.content === 'stale')).toBe(false);
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(pending).toHaveLength(2);
    await act(async () => {
      pending[1].resolve({
        session: {
          id: result.current.sessionId,
          turns: [{ id: 'current', role: 'user', content: 'current' }],
          hasMore: false,
        },
      });
      await second;
    });
    expect(result.current.turns.map((turn) => turn.content)).toEqual(['current']);
    expect(result.current.isLoadingOlder).toBe(false);
    expect(result.current.hasOlder).toBe(false);
  },
);

it.each(['success', 'error', 'cursor-error'] as const)(
  'keeps successful reset authoritative over pending older %s and permits fresh history',
  async (outcome) => {
    const { readConversationCache } = await import('./chatConversationCache');
    let finish!: () => void;
    const old = new Promise<unknown>((resolve, reject) => {
      finish = () =>
        outcome === 'success'
          ? resolve({
              session: {
                id: sessionId,
                turns: [{ id: 'obsolete', role: 'user', content: 'obsolete' }],
                hasMore: false,
              },
            })
          : reject(
              new Error(outcome === 'cursor-error' ? 'archive_cursor_invalid' : 'old offline'),
            );
    });
    let reset = false;
    let fresh = false;
    apiMock.mockImplementation(async (path, init) => {
      if (init?.method === 'POST') {
        reset = true;
        return {};
      }
      if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
      if (String(path).includes('before=')) {
        if (!fresh) return old;
        return {
          session: {
            id: sessionId,
            turns: [{ id: 'fresh-old', role: 'user', content: 'fresh old' }],
            hasMore: false,
            metadata: { resetGeneration: 1 },
          },
        };
      }
      if (path === conversationPath)
        return {
          session: {
            id: sessionId,
            turns: reset
              ? fresh
                ? [{ id: 'fresh', role: 'user', content: 'fresh' }]
                : []
              : [{ id: 'before', role: 'user', content: 'before' }],
            hasMore: !reset || fresh,
            nextCursor: 'cursor',
            metadata: { resetGeneration: reset ? 1 : 0 },
          },
        };
      return { runs: [] };
    });
    const { result } = renderHook(() => useChatSession(agentId));
    await waitFor(() => expect(result.current.hasOlder).toBe(true));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.loadOlder();
    });
    await act(async () => {
      expect(await result.current.resetSession()).toBe(true);
    });
    expect(result.current.isLoadingOlder).toBe(false);
    expect(result.current.hasOlder).toBe(false);
    await act(async () => {
      finish();
      await pending;
    });
    expect(result.current.turns).toEqual([]);
    expect(result.current.chatError).toBe('');
    expect(readConversationCache()[conversationCacheKey(agentId, sessionId)]).toEqual([]);
    fresh = true;
    await act(async () => {
      await result.current.refreshConversation();
    });
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(result.current.turns.map((t) => t.content)).toEqual(['fresh old', 'fresh']);
  },
);

it('recovers paging after a rejected reset while an older read is pending', async () => {
  const old = deferred<unknown>();
  let olderCalls = 0;
  apiMock.mockImplementation(async (path, init) => {
    if (init?.method === 'POST') throw Object.assign(new Error('denied'), { status: 403 });
    if (path === sessionListPath) return { sessions: [{ id: sessionId }] };
    if (String(path).includes('before=')) {
      if (++olderCalls === 1) return old.promise;
      return {
        session: {
          id: sessionId,
          turns: [{ id: 'older', role: 'user', content: 'older retained' }],
          hasMore: false,
        },
      };
    }
    if (path === conversationPath)
      return {
        session: {
          id: sessionId,
          turns: [{ id: 'current', role: 'user', content: 'current retained' }],
          hasMore: true,
          nextCursor: 'cursor',
        },
      };
    return { runs: [] };
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.hasOlder).toBe(true));
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.loadOlder();
  });
  await act(async () => {
    await expect(result.current.resetSession()).rejects.toThrow('denied');
  });
  await act(async () => {
    old.resolve({
      session: { id: sessionId, turns: [{ id: 'obsolete', role: 'user', content: 'obsolete' }] },
    });
    await pending;
  });
  expect(result.current.isLoadingOlder).toBe(false);
  expect(result.current.hasOlder).toBe(true);
  expect(result.current.turns.map((t) => t.content)).toEqual(['current retained']);
  await act(async () => {
    await result.current.loadOlder();
  });
  expect(result.current.turns.map((t) => t.content)).toEqual([
    'older retained',
    'current retained',
  ]);
});

it('keeps the new-session state when an older conversation accepts its send', async () => {
  apiMock.mockImplementation(async (path, init) => {
    if (init?.method === 'POST') return { ok: true };
    if (path === sessionListPath) return { sessions: [{ id: sessionId }, { id: 'new-owner' }] };
    return { session: { turns: [] } };
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.sessionId).toBe(sessionId));
  const acceptOld = result.current.leaveNewSessionForMessage;
  act(() => result.current.selectSession('new-owner'));
  await act(async () => {
    expect(await result.current.resetSession()).toBe(true);
  });
  act(acceptOld);
  expect(result.current.sessionId).toBe('new-owner');
  expect(result.current.isNewSession).toBe(true);
});

it('restores retained stream metadata from server history after navigation and a cache-free remount', async () => {
  const saved = {
    id: 'retained-message',
    type: 'message',
    role: 'assistant',
    content: 'The filament inventory is ready.',
    runId: 'retained-run',
    metadata: {
      chatResultVersion: 2,
      terminalStatus: 'completed',
      streamedAnswer: 'Checking the inventory against the saved spool weights.\n',
      progress: {
        status: 'complete',
        items: [
          {
            id: 'retained-run:thought:1',
            text: 'Inventory check finished.',
            status: 'complete',
            modelCall: 1,
          },
        ],
      },
    },
  };
  apiMock.mockImplementation(async (path) => {
    if (path === sessionListPath) return { sessions: [{ id: sessionId }, { id: 'other' }] };
    if (path === conversationPath) return { session: { id: sessionId, turns: [saved] } };
    if (path === `/api/sessions/other?agentId=${agentId}`)
      return { session: { id: 'other', turns: [] } };
    if (path.startsWith('/api/chat/runs/active?')) return { runs: [] };
    throw new Error(`Unexpected path: ${path}`);
  });
  const first = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(first.result.current.turns).toEqual([saved]));
  act(() => first.result.current.selectSession('other'));
  await waitFor(() => expect(first.result.current.turns).toEqual([]));
  act(() => first.result.current.selectSession(sessionId));
  await waitFor(() => expect(first.result.current.turns).toEqual([saved]));
  first.unmount();
  // Browser cache is not the source of truth. A fresh browser must work too.
  localStorage.clear();
  const second = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(second.result.current.turns).toEqual([saved]));
  await act(async () => {
    await second.result.current.refreshConversation();
  });
  expect(second.result.current.turns).toEqual([saved]);
  second.unmount();
});

it.each(['default', 'notes'])('applies a bulk reset while viewing %s', async (id) => {
  let reset = false;
  apiMock.mockImplementation(async (path) =>
    path === sessionListPath
      ? { sessions: [{ id }] }
      : { session: { id, turns: reset ? [] : [{ role: 'user', content: 'history' }] } },
  );
  const { result } = renderHook(() => useChatSession(agentId));
  if (id !== 'default') act(() => result.current.selectSession(id));
  await waitFor(() => expect(result.current.turns[0]?.content).toBe('history'));
  apiMock.mockClear();
  reset = true;
  await act(async () => result.current.applyDefaultResets([agentId, 'other']));
  expect(result.current.sessionId).toBe(id);
  expect(result.current.turns).toHaveLength(id === 'default' ? 0 : 1);
  if (id === 'notes') expect(apiMock).not.toHaveBeenCalled();
});

it('discovers an alternative only when the default is absent', async () => {
  apiMock.mockImplementation(async (path) => {
    if (path === conversationPath) throw Object.assign(new Error('missing'), { status: 404 });
    if (path === '/api/sessions/notes?agentId=luna')
      return { session: { id: 'notes', turns: [{ role: 'user', content: 'notes' }] } };
    return { sessions: path === sessionListPath ? [] : [{ id: 'notes' }] };
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.turns[0]?.content).toBe('notes'));
  expect(result.current.sessionId).toBe('notes');
  expect(result.current.chatError).toBe('');
});
it('only asks for inventory when opening the picker; late summary cannot replace it', async () => {
  const pending = deferred<unknown>();
  const inventory = '/api/sessions?agentId=luna&summaryOnly=true';
  apiMock.mockImplementation(async (path) => {
    if (path === conversationPath)
      return { session: { id: 'default', turns: [{ role: 'user', content: 'ready' }] } };
    if (path === sessionListPath) return pending.promise;
    if (path === inventory) return { sessions: [{ id: 'default' }, { id: 'notes' }] };
    throw Error(path);
  });
  const { result, rerender } = renderHook((open: boolean) => useChatSession(agentId, open), {
    initialProps: false,
  });
  await waitFor(() => expect(result.current.turns[0]?.content).toBe('ready'));
  expect(apiMock).not.toHaveBeenCalledWith(inventory);
  rerender(true);
  await waitFor(() => expect(result.current.sessions).toHaveLength(2));
  await act(async () => pending.resolve({ sessions: [{ id: 'default' }] }));
  expect(result.current.sessions).toHaveLength(2);
});

it('retries the initial default after discovery provisions it', async () => {
  let provisioned = false;
  apiMock.mockImplementation(async (path) => {
    if (path === conversationPath) {
      if (!provisioned) throw Object.assign(new Error('missing'), { status: 404 });
      return { session: { id: 'default', turns: [{ role: 'assistant', content: 'ready' }] } };
    }
    if (path === '/api/sessions?agentId=luna&summaryOnly=true') provisioned = true;
    return { sessions: provisioned ? [{ id: 'default' }] : [] };
  });
  const { result } = renderHook(() => useChatSession(agentId));
  await waitFor(() => expect(result.current.turns[0]?.content).toBe('ready'));
  expect(result.current.chatError).toBe('');
});
