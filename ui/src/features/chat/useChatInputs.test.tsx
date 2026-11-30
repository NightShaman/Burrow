import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { useChatInputs } from './useChatInputs';
import type { ChatInput } from './chatInputs';
vi.mock('../../app/api', () => ({ api: vi.fn() }));
const input = { id: 'one', intent: 'queue_next', status: 'queued', generation: 4 } as ChatInput;
beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(api).mockResolvedValue({ generation: 4, inputs: [] });
});
afterEach(cleanup);
it('uses current server generation and retains retry identity, attachments, exact target and promotion', async () => {
  const { result } = renderHook(() => useChatInputs('agent', 'default', 0));
  await waitFor(() => expect(result.current.generation).toBe(4));
  const attachment = {
    name: 'note.txt',
    size: 2,
    type: 'text/plain',
    content: 'data:text/plain;base64,aGk=',
    encoding: 'data-url' as const,
  };
  vi.mocked(api).mockRejectedValueOnce(new Error('response lost'));
  await act(async () => {
    await expect(
      result.current.submit('queue_next', 'edited', [attachment], 'main', 'side'),
    ).rejects.toThrow('lost');
  });
  const first = JSON.parse(
    vi
      .mocked(api)
      .mock.calls.filter(([, r]) => r?.method === 'POST')
      .at(-1)![1]!.body as string,
  );
  vi.mocked(api).mockResolvedValueOnce({ input });
  await act(async () => {
    await result.current.submit('queue_next', 'edited', [attachment], 'main', 'side');
  });
  const next = JSON.parse(
    vi
      .mocked(api)
      .mock.calls.filter(([, r]) => r?.method === 'POST')
      .at(-1)![1]!.body as string,
  );
  expect(next).toEqual(first);
  expect(next).toMatchObject({
    generation: 4,
    attachments: [attachment],
    targetRunId: 'main',
    promotedFrom: 'side',
  });
});
it('resume merges all held inputs and running cancel stays running until signal settles', async () => {
  vi.mocked(api).mockResolvedValue({
    generation: 4,
    inputs: [
      { ...input, status: 'held' },
      { ...input, id: 'two', status: 'held' },
    ],
  });
  const { result } = renderHook(() => useChatInputs('agent', 'default', 0));
  await waitFor(() => expect(result.current.inputs).toHaveLength(2));
  vi.mocked(api)
    .mockResolvedValue({ generation: 4, inputs: [input, { ...input, id: 'two' }] })
    .mockResolvedValueOnce({ input, inputs: [input, { ...input, id: 'two' }] });
  await act(async () => {
    await result.current.action('one', 'resume');
  });
  expect(result.current.inputs.every((i) => i.status === 'queued')).toBe(true);
  vi.mocked(api)
    .mockResolvedValue({
      generation: 4,
      inputs: [
        { ...input, status: 'running' },
        { ...input, id: 'two' },
      ],
    })
    .mockResolvedValueOnce({ input: { ...input, status: 'running' } });
  await act(async () => {
    await result.current.action('one', 'cancel');
  });
  expect(result.current.inputs[0].status).toBe('running');
});
it('rejects stale acceptance across session switch and same-session reset', async () => {
  const { result, rerender } = renderHook(
    ({ session, reset }) => useChatInputs('agent', session, reset),
    { initialProps: { session: 'one', reset: 0 } },
  );
  await waitFor(() => expect(result.current.generation).toBe(4));
  let resolve!: (v: unknown) => void;
  vi.mocked(api).mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }) as ReturnType<typeof api>,
  );
  let pending!: ReturnType<typeof result.current.submit>;
  act(() => {
    pending = result.current.submit('queue_next', 'text', [], 'main', null);
  });
  rerender({ session: 'one', reset: 1 });
  await act(async () => {
    resolve({ input });
    expect(await pending).toBeNull();
  });
  expect(result.current.inputs).toEqual([]);
  rerender({ session: 'two', reset: 1 });
  expect(result.current.inputs).toEqual([]);
});
it('does not accept an old visit after A→B→A or unlock a newer request', async () => {
  const { result, rerender } = renderHook(({ session }) => useChatInputs('agent', session, 0), {
    initialProps: { session: 'A' },
  });
  await waitFor(() => expect(result.current.generation).toBe(4));
  const resolvers: Array<(v: unknown) => void> = [];
  vi.mocked(api).mockImplementation(async (_path, request) =>
    request?.method === 'POST'
      ? await new Promise((resolve) => resolvers.push(resolve))
      : ({ generation: 4, inputs: [] } as never),
  );
  let old!: ReturnType<typeof result.current.submit>,
    fresh!: ReturnType<typeof result.current.submit>;
  act(() => {
    old = result.current.submit('queue_next', 'old', [], 'main', null);
  });
  rerender({ session: 'B' });
  rerender({ session: 'A' });
  await waitFor(() => expect(result.current.generation).toBe(4));
  act(() => {
    fresh = result.current.submit('queue_next', 'fresh', [], 'main', null);
  });
  await act(async () => {
    resolvers[0]({ input });
    expect(await old).toBeNull();
  });
  expect(result.current.pending).toBe('submit');
  expect(result.current.inputs).toEqual([]);
  await act(async () => {
    resolvers[1]({ input: { ...input, id: 'fresh' } });
    await fresh;
  });
});

it.each(['queue_next', 'side_question'] as const)(
  'preserves ambiguous %s identity across navigation and remount, but not after acceptance',
  async (intent) => {
    const { result, rerender, unmount } = renderHook(
      ({ agent, session, reset }) => useChatInputs(agent, session, reset),
      { initialProps: { agent: 'agent', session: 'A', reset: 0 } },
    );
    await waitFor(() => expect(result.current.generation).toBe(4));
    const posts: Array<Record<string, unknown>> = [];
    vi.mocked(api).mockImplementation(async (_path, request) => {
      if (request?.method !== 'POST') return { generation: 4, inputs: [] } as never;
      posts.push(JSON.parse(request.body as string));
      if (posts.length < 4) throw new Error('response lost');
      return { input } as never;
    });
    const send = () => result.current.submit(intent, `retry-${intent}`, [], 'main', 'source');
    await act(async () => {
      await expect(send()).rejects.toThrow('response lost');
    });
    rerender({ agent: 'other', session: 'B', reset: 0 });
    rerender({ agent: 'agent', session: 'A', reset: 0 });
    await waitFor(() => expect(result.current.generation).toBe(4));
    await act(async () => {
      await expect(send()).rejects.toThrow('response lost');
    });
    unmount();
    const remount = renderHook(() => useChatInputs('agent', 'A', 0));
    await waitFor(() => expect(remount.result.current.generation).toBe(4));
    await act(async () => {
      await expect(
        remount.result.current.submit(intent, `retry-${intent}`, [], 'main', 'source'),
      ).rejects.toThrow('response lost');
    });
    expect(posts[1].idempotencyKey).toBe(posts[0].idempotencyKey);
    expect(posts[2].idempotencyKey).toBe(posts[0].idempotencyKey);
    await act(async () => {
      await remount.result.current.submit(intent, `retry-${intent}`, [], 'main', 'source');
    });
    await act(async () => {
      await remount.result.current.submit(intent, `retry-${intent}`, [], 'main', 'source');
    });
    expect(posts[3].idempotencyKey).toBe(posts[0].idempotencyKey);
    expect(posts[4].idempotencyKey).not.toBe(posts[0].idempotencyKey);
    remount.unmount();
  },
);

it('separates changed payloads and server generations from ambiguous attempts', async () => {
  const { result } = renderHook(() => useChatInputs('agent', 'generation-fence', 0));
  await waitFor(() => expect(result.current.generation).toBe(4));
  const posts: Array<Record<string, unknown>> = [];
  vi.mocked(api).mockImplementation(async (_path, request) => {
    if (!request?.method) return { generation: posts.length >= 2 ? 5 : 4, inputs: [] } as never;
    posts.push(JSON.parse(request.body as string));
    throw new Error('lost');
  });
  await act(async () => {
    await expect(result.current.submit('queue_next', 'payload', [], 'run', null)).rejects.toThrow();
  });
  await act(async () => {
    await expect(
      result.current.submit('queue_next', 'payload', [], 'other-run', null),
    ).rejects.toThrow();
  });
  await waitFor(() => expect(result.current.generation).toBe(5), { timeout: 4000 });
  await act(async () => {
    await expect(result.current.submit('queue_next', 'payload', [], 'run', null)).rejects.toThrow();
  });
  expect(new Set(posts.map((post) => post.idempotencyKey)).size).toBe(3);
});

it('does not inherit a paused state or a late Resume when moving to another session', async () => {
  const { result, rerender } = renderHook(({ session }) => useChatInputs('agent', session, 0), {
    initialProps: { session: 'A' },
  });
  vi.mocked(api).mockImplementation(async (path) => ({
    generation: 5,
    holdMain: path.includes('sessionId=B'),
    inputs: [],
  }));
  rerender({ session: 'B' });
  await waitFor(() => expect(result.current.holdMain).toBe(true));
  let resolve!: (response: unknown) => void;
  vi.mocked(api).mockImplementationOnce(() => new Promise((r) => (resolve = r)));
  let pending!: ReturnType<typeof result.current.action>;
  act(() => {
    pending = result.current.action(null, 'resume');
  });
  rerender({ session: 'A' });
  expect(result.current.holdMain).toBeUndefined();
  await waitFor(() => expect(result.current.holdMain).toBe(false));
  await act(async () => {
    resolve({ generation: 5, holdMain: false, inputs: [{ ...input, id: 'B-only' }] });
    await pending;
  });
  expect(result.current.inputs).toEqual([]);
});

it('refreshes rather than merging a session Resume response from a newer server generation', async () => {
  vi.mocked(api).mockResolvedValue({ generation: 4, holdMain: true, inputs: [input] });
  const { result } = renderHook(() => useChatInputs('agent', 'default', 0));
  await waitFor(() => expect(result.current.holdMain).toBe(true));
  const newer = {
    generation: 5,
    holdMain: true,
    inputs: [{ ...input, id: 'new-generation', generation: 5 }],
  };
  let refresh!: (v: unknown) => void;
  vi.mocked(api)
    .mockResolvedValueOnce(newer)
    .mockImplementationOnce(() => new Promise((resolve) => (refresh = resolve)));
  await act(async () => {
    await result.current.action(null, 'resume');
  });
  expect(result.current.generation).toBe(4);
  expect(result.current.inputs).toEqual([input]);
  await act(async () => refresh(newer));
  expect(result.current.generation).toBe(5);
  expect(result.current.inputs).toEqual(newer.inputs);
  expect(result.current.holdMain).toBe(true);
});

it('preserves unchanged input rows across polls, exposes generation/status/error changes, and clears poll errors', async () => {
  vi.useFakeTimers();
  try {
    let payload = { generation: 4, holdMain: false, inputs: [input, { ...input, id: 'two' }] };
    vi.mocked(api).mockImplementation(async () => structuredClone(payload));
    const { result } = renderHook(() => useChatInputs('agent', 'default', 0));
    await act(async () => {});
    const previous = result.current.inputs;
    await act(async () => vi.advanceTimersByTimeAsync(4500));
    expect(api).toHaveBeenCalledTimes(4);
    expect(result.current.inputs).toBe(previous);
    payload = { ...payload, holdMain: true };
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(result.current.holdMain).toBe(true);
    expect(result.current.inputs).toBe(previous);
    payload = { ...payload, generation: 5, holdMain: false };
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(result.current.generation).toBe(5);
    expect(result.current.holdMain).toBe(false);
    expect(result.current.inputs).toBe(previous);
    payload.inputs[0] = { ...input, status: 'failed', error: 'Synthetic failure' };
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(result.current.inputs[0]).toMatchObject({
      status: 'failed',
      error: 'Synthetic failure',
    });
    expect(result.current.inputs[1]).toBe(previous[1]);
    const changed = result.current.inputs;
    vi.mocked(api).mockRejectedValueOnce(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(result.current.error).toContain('offline');
    expect(result.current.inputs).toBe(changed);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(result.current.error).toBe('');
    expect(result.current.inputs).toBe(changed);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});
