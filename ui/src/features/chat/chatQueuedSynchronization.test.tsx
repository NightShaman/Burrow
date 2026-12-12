import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, type SessionTurn } from '../../app/api';
import type { ChatInput } from './chatInputs';
import { useChatInputs } from './useChatInputs';
import { useChatSession } from './useChatSession';
import { useEffect } from 'react';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));

const apiMock = vi.mocked(api);
const receipt = (runId: string, status: ChatInput['status'] = 'succeeded'): ChatInput => ({
  id: `id-${runId}`,
  runId,
  agentId: 'quill',
  sessionId: 'default',
  generation: 0,
  intent: 'queue_next',
  status,
  targetRunId: null,
  createdAt: '2026-12-12T14:30:22Z',
  startedAt: '2026-12-12T14:30:23Z',
  completedAt: '2026-12-12T14:30:24Z',
  message: `Question for ${runId}`,
  attachments: [],
  result: null,
  error: null,
  snapshot: null,
  promotedFrom: null,
  position: null,
});
const reply = (runId: string): SessionTurn => ({
  id: `reply-${runId}`,
  runId,
  type: 'message',
  role: 'assistant',
  content: `Durable reply from ${runId}`,
});
const page = (turns: SessionTurn[]) => ({ session: { id: 'default', turns } });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function workspace(agent = 'quill') {
  const chat = useChatSession(agent);
  const { inputs } = useChatInputs(agent, chat.sessionId, chat.composerResetGeneration);
  useEffect(() => chat.observeChatInputs(inputs), [chat.observeChatInputs, inputs]);
  return chat;
}
const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  localStorage.clear();
  apiMock.mockReset();
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('polls live runs through a slow transcript, reconciles two fast receipts and masks only their exact run', async () => {
  const slow = deferred<ReturnType<typeof page>>();
  const lastRead = deferred<ReturnType<typeof page>>();
  let active = '';
  let inputs: ChatInput[] = [];
  let reads = 0;
  let polls = 0;
  apiMock.mockImplementation(async (path) => {
    if (path.includes('updatedSince=') && !active) return { sessions: [] };
    if (path.startsWith('/api/sessions?')) return { sessions: [{ id: 'default' }] };
    if (path.startsWith('/api/chat/inputs?')) return { generation: 0, inputs };
    if (path.startsWith('/api/chat/runs/active')) {
      polls++;
      return {
        ok: true,
        runs: active
          ? [{ agentId: 'quill', sessionId: 'default', runId: active, status: 'running' }]
          : [],
      };
    }
    switch (++reads) {
      case 1:
        return page([]);
      case 2:
        return slow.promise;
      case 3:
        return lastRead.promise;
      default:
        return page([reply('missed'), reply('seen')]);
    }
  });
  const { result } = renderHook(() => workspace());
  await tick(0);
  expect(reads).toBe(1);
  active = 'seen';
  await tick(1000);
  expect(result.current.runtimeRun?.runId).toBe('seen');
  expect(reads).toBe(2);

  inputs = [receipt('missed')]; // This run never appeared in any active response.
  await tick(500);
  expect(result.current.runtimeRun?.runId).toBe('seen');
  inputs = [...inputs, receipt('seen')];
  await tick(1500);
  expect(result.current.runtimeRun).toBeNull();
  expect(polls).toBe(4);
  expect(reads).toBe(2);

  active = 'newer';
  await tick(1000);
  expect(result.current.runtimeRun?.runId).toBe('newer');
  await act(async () => slow.resolve(page([])));
  expect(reads).toBe(3); // Both receipts coalesce into one trailing fresh read.
  expect(result.current.runtimeRun?.runId).toBe('newer');
  active = '';
  await act(async () => lastRead.resolve(page([reply('missed'), reply('seen')])));
  expect(result.current.turns.map(({ runId }) => runId)).toEqual(['missed', 'seen']);
  await tick(2000);
  const settledReads = reads;
  await tick(6000);
  expect(reads).toBe(settledReads);
});

it.each([true, false])(
  'ignores a superseded receipt read and recovers after a newer explicit read (success=%s)',
  async (newerSucceeds) => {
    const stale = deferred<ReturnType<typeof page>>();
    const newer = deferred<ReturnType<typeof page>>();
    let inputs: ChatInput[] = [];
    let reads = 0;
    apiMock.mockImplementation(async (path) => {
      if (path.includes('updatedSince=')) return { sessions: [] };
      if (path.startsWith('/api/sessions?')) return { sessions: [{ id: 'default' }] };
      if (path.startsWith('/api/chat/inputs?')) return { generation: 0, inputs };
      if (path.startsWith('/api/chat/runs/active')) return { ok: true, runs: [] };
      switch (++reads) {
        case 1:
          return page([]);
        case 2:
          return stale.promise;
        case 3:
          return newer.promise;
        default:
          return page(newerSucceeds ? [reply('queue'), reply('newer')] : [reply('queue')]);
      }
    });
    const { result } = renderHook(() => workspace());
    await tick(0);
    inputs = [receipt('queue')];
    await tick(1500);
    expect(reads).toBe(2);
    let explicit!: Promise<void>;
    act(() => {
      explicit = result.current.refreshConversation().catch(() => {});
    });
    expect(reads).toBe(3);
    if (newerSucceeds) {
      await act(async () => {
        newer.resolve(page([reply('queue'), reply('newer')]));
        await explicit;
      });
      await act(async () => stale.resolve(page([reply('obsolete')])));
      expect(result.current.turns.map(({ runId }) => runId)).toEqual(['queue', 'newer']);
    } else {
      await act(async () => stale.resolve(page([reply('obsolete')])));
      await act(async () => {
        newer.reject(new Error('temporarily offline'));
        await explicit;
      });
      expect(result.current.turns).toEqual([]);
    }
    await tick(2500);
    expect(result.current.turns.map(({ runId }) => runId)).toEqual(
      newerSucceeds ? ['queue', 'newer'] : ['queue'],
    );
    expect(reads).toBe(4);
  },
);

it('aborts a queued completion read on navigation and never paints it into the destination', async () => {
  const old = deferred<ReturnType<typeof page>>();
  let inputs: ChatInput[] = [];
  let abortSignal: AbortSignal | null | undefined;
  apiMock.mockImplementation(async (path, init) => {
    if (path.startsWith('/api/sessions?')) return { sessions: [{ id: 'default' }] };
    if (path.startsWith('/api/chat/inputs?')) return { generation: 0, inputs };
    if (path.startsWith('/api/chat/runs/active')) return { ok: true, runs: [] };
    if (path.endsWith('agentId=other')) return page([reply('destination')]);
    if (!init?.signal) return page([]);
    abortSignal = init.signal;
    return old.promise;
  });
  const { result, rerender } = renderHook(({ agent }) => workspace(agent), {
    initialProps: { agent: 'quill' },
  });
  await tick(0);
  inputs = [receipt('queue')];
  await tick(1500);
  expect(abortSignal?.aborted).toBe(false);
  rerender({ agent: 'other' });
  await tick(0);
  expect(abortSignal?.aborted).toBe(true);
  await act(async () => old.resolve(page([reply('queue')])));
  expect(result.current.turns.map(({ runId }) => runId)).toEqual(['destination']);
});
