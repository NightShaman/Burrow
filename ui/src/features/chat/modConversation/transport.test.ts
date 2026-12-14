import { describe, expect, it } from 'vitest';
import { FictionConversation, type FictionAttempt } from './transport';
const turn = (patch: Partial<FictionAttempt> = {}): FictionAttempt => ({
  id: 'a',
  inputId: 'input',
  speakerId: 'role',
  runId: 'run',
  status: 'running',
  message: '/stop is dialogue',
  attachments: [],
  answerText: '',
  createdAt: '2026-12-08T06:00:00Z',
  ...patch,
});
function transport(respond: (input: Record<string, unknown>) => unknown) {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    request: async <T>(input: Record<string, unknown>) => {
      calls.push(input);
      if (input.operation === 'inputs' || input.operation === 'importedHistory') {
        return ((await respond(input)) ?? { items: [], nextCursor: '0', hasMore: false }) as T;
      }
      const result = respond(input);
      if (input.operation === 'feedback' && result === undefined)
        throw Object.assign(new Error('mod_capability_input_invalid'), {
          status: 400,
          code: 'mod_capability_input_invalid',
        });
      return result as T;
    },
  };
}
describe('Core fiction transport', () => {
  it('recovers authoritative pending work without scanning lifetime history, and separates paging cursors', async () => {
    const { request, calls } = transport((input) => {
      if (input.operation === 'snapshot')
        return {
          activeAttempt: turn(),
          queue: [turn({ id: 'b', status: 'queued' })],
          turnCursor: 'forward-opaque',
          inputCursor: 'input-tail',
          importCursor: 'import-tail',
        };
      if (input.operation === 'history')
        return {
          items: [],
          nextCursor: input.cursor ? null : 'older-opaque',
          hasMore: !input.cursor,
        };
      if (input.operation === 'turns') return { items: [], nextCursor: 'next-forward' };
      if (input.operation === 'deltas') return { items: [], nextCursor: '0' };
      if (input.operation === 'status')
        return {
          turn: turn({
            id: String(input.turnId),
            status: 'interrupted',
            error: 'core_restart_before_completion',
          }),
        };
    });
    const conversation = new FictionConversation('fiction', request);
    await conversation.load();
    await conversation.older();
    await conversation.sync();
    expect(calls[0].operation).toBe('snapshot');
    expect(calls.filter((c) => c.operation === 'history').map((c) => c.cursor)).toEqual([
      undefined,
      'older-opaque',
    ]);
    expect(calls.find((c) => c.operation === 'turns')?.cursor).toBe('forward-opaque');
    expect(conversation.attempts.get('b')?.status).toBe('interrupted');
    expect(conversation.projected().filter((t) => t.role === 'user')).toHaveLength(1);
    expect(conversation.projected()[0].content).toBe('/stop is dialogue');
  });
  it('replaces physical provider attempt text and accepts terminal answer as authority', async () => {
    let cycle = 0;
    const { request } = transport((input) => {
      if (input.operation === 'turns') return { items: [turn()], nextCursor: '1' };
      if (input.operation === 'deltas')
        return {
          items: cycle
            ? []
            : [
                { sequence: '1', event: { type: 'text', modelCall: 1, delta: 'discard' } },
                { sequence: '2', event: { type: 'text', modelCall: 2, delta: 'new' } },
                { sequence: '3', event: { type: 'text', modelCall: 2, delta: ' answer' } },
              ],
          nextCursor: '3',
        };
      if (input.operation === 'status')
        return { turn: turn(cycle ? { status: 'succeeded', answerText: 'authoritative' } : {}) };
    });
    const conversation = new FictionConversation('fiction', request);
    await conversation.sync();
    expect(conversation.live.get('a')?.text).toBe('new answer');
    cycle++;
    await conversation.sync();
    expect(conversation.live.has('a')).toBe(false);
    expect(conversation.projected().at(-1)?.content).toBe('authoritative');
  });
  it('never implicitly retries after transport failure; explicit retry preserves supplied identity', async () => {
    const { request, calls } = transport((input) => {
      if (input.operation === 'turns') throw Error('offline');
      if (input.operation === 'retry') return { turn: turn({ id: 'retry' }) };
    });
    const conversation = new FictionConversation('fiction', request);
    await expect(conversation.sync()).rejects.toThrow('offline');
    expect(calls).toHaveLength(1);
    await conversation.retry('a', 'stable-key');
    expect(calls.at(-1)).toEqual({
      operation: 'retry',
      conversationId: 'fiction',
      turnId: 'a',
      idempotencyKey: 'stable-key',
    });
  });
});

it('coalesces simultaneous catch-up so streamed chunks are never appended twice', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { request, calls } = transport(async (input) => {
    if (input.operation === 'turns') {
      await gate;
      return { items: [turn()], nextCursor: '1' };
    }
    if (input.operation === 'deltas')
      return {
        items: [{ sequence: '1', event: { type: 'text', delta: 'once' } }],
        nextCursor: '1',
      };
    if (input.operation === 'status') return { turn: turn() };
  });
  const conversation = new FictionConversation('fiction', request);
  const first = conversation.sync();
  const second = conversation.sync();
  release();
  await Promise.all([first, second]);
  expect(calls.filter((input) => input.operation === 'turns')).toHaveLength(1);
  expect(conversation.live.get('a')?.text).toBe('once');
});

it('does not resurrect cancelled work from a delayed admission response', async () => {
  const { request } = transport((input) => {
    if (input.operation === 'cancel') return { turn: turn({ status: 'interrupted' }) };
    if (input.operation === 'turns') return { items: [turn()], nextCursor: '1' };
    if (input.operation === 'inputs' || input.operation === 'importedHistory') return;
    throw new Error('Terminal attempt must not be polled again');
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.cancel('a');
  await conversation.sync();
  expect(conversation.attempts.get('a')?.status).toBe('interrupted');
});

it('recovers operator-only admissions and merges imported users exactly once in original import order', async () => {
  const attachment = { id: 'media', name: 'old.png', type: 'image/png' };
  const imported = [
    {
      id: 'old-user',
      role: 'user',
      content: '  unchanged\n',
      createdAt: '2026-12-08T05:00:02Z',
      attachments: [],
    },
    {
      id: 'old-answer',
      role: 'assistant',
      speakerId: 'mara',
      content: 'Original answer',
      createdAt: '2026-12-08T05:00:01Z',
      attachments: [attachment],
    },
  ];
  const { request, calls } = transport((input) => {
    if (input.operation === 'snapshot')
      return {
        activeAttempt: null,
        queue: [],
        turnCursor: 'attempt-tail',
        inputCursor: 'input-tail',
        importCursor: 'import-tail',
      };
    if (input.operation === 'history') return { items: [], nextCursor: null, hasMore: false };
    if (input.operation === 'inputs')
      return {
        items:
          input.direction === 'reverse'
            ? [
                {
                  id: 'orphan',
                  message: '/stop is only dialogue',
                  createdAt: '2026-12-08T06:00:00Z',
                  attachments: [],
                },
                {
                  id: 'old-user',
                  message: '  unchanged\n',
                  createdAt: imported[0].createdAt,
                  attachments: [],
                },
              ]
            : [],
        nextCursor: 'input-tail',
        hasMore: false,
      };
    if (input.operation === 'importedHistory')
      return {
        items: input.direction === 'reverse' ? [...imported].reverse() : [],
        nextCursor: 'import-tail',
        hasMore: false,
      };
    if (input.operation === 'turns') return { items: [], nextCursor: 'attempt-tail' };
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.load();
  await conversation.sync();
  expect(conversation.projected().map((t) => t.id)).toEqual(['old-user', 'old-answer', 'orphan']);
  expect(conversation.projected()[0].content).toBe('  unchanged\n');
  expect(conversation.projected()[1].metadata?.fromAgentId).toBe('mara');
  expect(conversation.attachmentOwner(attachment)).toEqual({
    inputId: 'old-answer',
    attachmentId: 'media',
  });
  expect(calls.filter((c) => c.operation === 'inputs').map((c) => c.cursor)).toEqual([
    undefined,
    'input-tail',
  ]);
  expect(calls.filter((c) => c.operation === 'importedHistory').map((c) => c.cursor)).toEqual([
    undefined,
    'import-tail',
  ]);
});

it('places presentation cards after their originating speech without creating transcript admissions', async () => {
  const { illustrationTurns, withIllustrations } = await import('./transport');
  const cards = [
    {
      id: 'p',
      afterTurnId: 'answer',
      speakerId: 'mara',
      status: 'pending' as const,
      createdAt: '2026-12-08T09:00:00Z',
      previewUrl: '/must-not-render',
    },
    {
      id: 'older',
      afterTurnId: 'not-loaded',
      speakerId: 'mara',
      status: 'completed' as const,
      createdAt: '2026-12-08T08:00:00Z',
      previewUrl: '/older.png',
    },
    {
      id: 'done',
      speakerId: 'mara',
      status: 'completed' as const,
      createdAt: '2026-12-08T10:00:00Z',
      previewUrl: '/saved.png',
    },
  ];
  const projected = illustrationTurns(cards);
  expect(projected[0].metadata?.attachments).toEqual([]);
  expect(projected[2].metadata?.attachments?.[0].preview).toBe('/saved.png');
  const merged = withIllustrations(
    [
      { id: 'answer', ts: '2026-12-08T07:00:00Z', role: 'assistant', content: 'Welcome' },
      { id: 'next', ts: '2026-12-08T08:00:00Z', role: 'user', content: 'Continue' },
    ],
    cards,
    projected,
  );
  expect(merged.map((t) => t.id)).toEqual([
    'answer',
    'illustration:p',
    'next',
    'illustration:done',
  ]);
});

it('bounds reload to newest pages, uses independent snapshot tails, and pages older imports in admission order', async () => {
  const imported = (id: string) => ({
    id,
    role: 'assistant',
    content: id,
    createdAt: '2026-12-08T05:00:00Z',
    attachments: [],
  });
  const { request, calls } = transport((input) => {
    if (input.operation === 'snapshot')
      return {
        activeAttempt: null,
        queue: [],
        turnCursor: 'turn-tail',
        inputCursor: 'input-tail',
        importCursor: 'import-tail',
      };
    if (input.operation === 'history') return { items: [], nextCursor: null, hasMore: false };
    if (input.operation === 'turns') return { items: [], nextCursor: 'turn-tail' };
    if (input.operation === 'inputs')
      return {
        items: [],
        nextCursor: input.direction === 'reverse' ? null : 'input-tail',
        hasMore: false,
      };
    if (input.operation === 'importedHistory') {
      if (input.direction === 'forward')
        return { items: [imported('new')], nextCursor: 'new-tail', hasMore: false };
      return input.cursor
        ? { items: [imported('b'), imported('a')], nextCursor: null, hasMore: false }
        : { items: [imported('d'), imported('c')], nextCursor: 'import-older', hasMore: true };
    }
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.load();
  expect(
    calls.filter((c) => c.operation === 'inputs' || c.operation === 'importedHistory'),
  ).toHaveLength(2);
  expect(conversation.projected().map((t) => t.id)).toEqual(['c', 'd']);
  expect(conversation.hasOlder).toBe(true);
  await conversation.sync();
  expect(calls.find((c) => c.operation === 'inputs' && c.direction === 'forward')?.cursor).toBe(
    'input-tail',
  );
  expect(
    calls.find((c) => c.operation === 'importedHistory' && c.direction === 'forward')?.cursor,
  ).toBe('import-tail');
  await conversation.older();
  expect(conversation.projected().map((t) => t.id)).toEqual(['a', 'b', 'c', 'd', 'new']);
  expect(conversation.hasOlder).toBe(false);
});

it('projects durable thought text and call identity onto terminal turns in a fresh transport', async () => {
  const { request } = transport((input) => {
    if (input.operation === 'snapshot')
      return {
        activeAttempt: null,
        queue: [],
        turnCursor: 'turn-tail',
        inputCursor: 'input-tail',
        importCursor: 'import-tail',
      };
    if (input.operation === 'history') return { items: [], nextCursor: null, hasMore: false };
    if (input.operation === 'turns')
      return {
        items: [
          ...[false, true].map((thoughtPartial) =>
            turn({
              id: `duplicate-${thoughtPartial}`,
              runId: `run-${thoughtPartial}`,
              status: 'succeeded',
              answerText: 'Only once',
              thoughtSegments: [{ text: 'Only once', modelCall: 1, thoughtPartial }],
            }),
          ),
          turn({
            id: 'done',
            runId: 'run-done',
            status: 'succeeded',
            answerText: 'Fixture response: streaming works.',
            thoughtText: 'Fixture reasoning: consider the copper lantern.',
            thoughtModelCall: 2,
          }),
          turn({
            id: 'broken',
            runId: 'run-broken',
            status: 'failed',
            answerText: '',
            thoughtText: 'Fixture reasoning: provider unreachable.',
            thoughtModelCall: null,
            error: 'provider_error',
          }),
          turn({
            id: 'empty',
            runId: 'run-empty',
            status: 'succeeded',
            answerText: 'No reasoning recorded.',
            thoughtText: '',
          }),
        ],
        nextCursor: 'turn-tail',
      };
    if (input.operation === 'inputs' || input.operation === 'importedHistory')
      return { items: [], nextCursor: null, hasMore: false };
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.load();
  await conversation.sync();
  const projected = new Map(conversation.projected().map((item) => [item.id, item]));
  expect(projected.get('duplicate-false')?.metadata?.progress).toBeUndefined();
  expect(projected.get('duplicate-true')?.metadata?.progress?.items).toMatchObject([
    { text: '', thoughtPartial: true },
  ]);
  for (const partial of [false, true])
    expect(JSON.stringify(projected.get(`duplicate-${partial}`)).match(/Only once/g)).toHaveLength(
      1,
    );
  expect(projected.get('done')?.metadata?.progress).toEqual({
    status: 'complete',
    items: [
      expect.objectContaining({
        text: 'Fixture reasoning: consider the copper lantern.',
        modelCall: 2,
        status: 'complete',
      }),
    ],
  });
  expect(projected.get('broken')?.metadata?.progress).toEqual({
    status: 'failed',
    items: [expect.objectContaining({ text: 'Fixture reasoning: provider unreachable.' })],
  });
  expect(projected.get('broken')?.metadata?.progress?.items[0]?.modelCall).toBeUndefined();
  expect(projected.get('empty')?.metadata?.progress).toBeUndefined();
  expect(projected.get('empty')?.metadata?.terminalStatus).toBe('completed');
});

it('hydrates only post-reset turns and inputs from explicit generation cursors, not the tails', async () => {
  const { request, calls } = transport((input) => {
    if (input.operation === 'snapshot')
      return {
        activeAttempt: null,
        queue: [],
        turnCursor: '59',
        inputCursor: '42',
        importCursor: '50',
        boundary: {
          generation: 3,
          resetAt: '2026-12-08T06:00:00Z',
          archiveId: 'archived',
          turnCursor: '53',
          inputCursor: '40',
        },
      };
    if (input.operation === 'inputs')
      return {
        items: [
          {
            id: 'new-input',
            message: 'New speech',
            attachments: [],
            createdAt: '2026-12-08T07:00:00Z',
          },
        ],
        nextCursor: '42',
        hasMore: false,
      };
    if (input.operation === 'turns')
      return {
        items: [
          turn({
            inputId: 'new-input',
            status: 'succeeded',
            answerText: 'New answer',
            createdAt: '2026-12-08T07:00:01Z',
          }),
        ],
        nextCursor: '59',
      };
    if (input.operation === 'feedback') return undefined;
    throw new Error('Unexpected archive read');
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.load();
  await conversation.sync();
  await conversation.older();
  expect(conversation.commandsSupported).toBe(true);
  expect(conversation.hasOlder).toBe(false);
  expect(conversation.boundary?.archiveId).toBe('archived');
  expect(
    calls
      .filter(({ operation }) => operation !== 'snapshot' && operation !== 'feedback')
      .map(({ operation, cursor }) => [operation, cursor]),
  ).toEqual([
    ['turns', '53'],
    ['inputs', '40'],
  ]);
  expect(conversation.projected().map((item) => item.content)).toEqual([
    'New speech',
    'New answer',
  ]);
});

it('keeps live public calls through a context-only call transition and trusts the interrupted DTO', async () => {
  let cycle = 0;
  const thoughtSegments = [
    { modelCall: 1, text: 'First call' },
    { modelCall: 2, text: 'Second call' },
  ];
  const { request } = transport((input) => {
    if (input.operation === 'turns') return { items: [turn()], nextCursor: '1' };
    if (input.operation === 'deltas')
      return {
        items: [
          { event: { type: 'thought', modelCall: 1, delta: 'First call' } },
          { event: { type: 'text', modelCall: 1, delta: 'Superseded answer' } },
          { event: { type: 'context', modelCall: 2 } },
          { event: { type: 'thought', delta: 'Second call' } },
        ],
        nextCursor: '4',
      };
    if (input.operation === 'status')
      return {
        turn: cycle
          ? turn({
              status: 'interrupted',
              answerText: null,
              thoughtSegments,
              thoughtText: 'legacy must not win',
            })
          : turn(),
      };
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.sync();
  expect(conversation.live.get('a')).toMatchObject({ text: '', segments: thoughtSegments });
  cycle++;
  await conversation.sync();
  expect(conversation.live.has('a')).toBe(false);
  const reply = conversation.projected().at(-1);
  expect(reply?.content).toBe('');
  expect(reply?.metadata?.progress?.status).toBe('cancelled');
  expect(reply?.metadata?.progress?.items).toMatchObject(thoughtSegments);
});

it('fences a reset during a delayed page, never publishing mixed or delayed rows', async () => {
  const boundary = {
    generation: 1,
    resetAt: null,
    archiveId: 'archive',
    turnCursor: '10',
    inputCursor: '20',
  };
  let reset = false;
  let release!: (page: unknown) => void;
  let started!: () => void;
  const delaying = new Promise<void>((resolve) => {
    started = resolve;
  });
  const delayed = new Promise((resolve) => {
    release = resolve;
  });
  let delay = false;
  const { request, calls } = transport((input) => {
    if (input.operation === 'snapshot')
      return {
        boundary: reset ? boundary : null,
        activeAttempt: null,
        queue: [],
        turnCursor: reset ? '11' : '1',
        inputCursor: reset ? '21' : '1',
        importCursor: '0',
      };
    if (input.operation === 'history')
      return {
        items: [turn({ status: 'succeeded', answerText: 'Archived answer' })],
        nextCursor: null,
        hasMore: false,
      };
    if (input.operation === 'turns') {
      if (delay) {
        started();
        return delayed;
      }
      return { items: [], nextCursor: input.cursor };
    }
    if (input.operation === 'inputs' && reset)
      return {
        items: [
          {
            id: 'fresh',
            message: 'Fresh draft accepted elsewhere',
            createdAt: '2026-12-08T08:00:00Z',
            attachments: [],
          },
        ],
        nextCursor: '21',
        hasMore: false,
      };
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.load();
  expect(conversation.projected().map((item) => item.content)).toContain('Archived answer');
  delay = true;
  const sync = conversation.sync();
  await delaying;
  reset = true;
  release({
    items: [turn({ status: 'succeeded', answerText: 'Late archive page' })],
    nextCursor: '11',
  });
  await sync;
  expect(conversation.projected()).toEqual([]);
  expect(conversation.generation).toBe(1);
  delay = false;
  await conversation.sync();
  expect(conversation.projected().map((item) => item.content)).toEqual([
    'Fresh draft accepted elsewhere',
  ]);
  expect(calls).toContainEqual(expect.objectContaining({ operation: 'inputs', cursor: '20' }));
});

it('uses the compatibility retry root even without the original page, and never deduplicates equal text', async () => {
  const attachment = { id: 'attachment', name: 'receipt.txt', type: 'text/plain' };
  const { request } = transport((input) => {
    if (input.operation === 'turns')
      return {
        items: [
          turn({
            id: 'retry-one',
            inputId: undefined,
            retryOf: 'legacy-root',
            status: 'failed',
            attachments: [attachment],
          }),
          turn({
            id: 'retry-two',
            inputId: undefined,
            retryOf: 'legacy-root',
            status: 'succeeded',
            attachments: [attachment],
          }),
          turn({ id: 'separate-root', inputId: undefined, status: 'succeeded' }),
        ],
        nextCursor: '3',
      };
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.sync();
  const users = conversation.projected().filter((item) => item.role === 'user');
  expect(users.map((item) => item.id)).toEqual(['legacy-root', 'separate-root']);
  expect(users.map((item) => item.content)).toEqual(['/stop is dialogue', '/stop is dialogue']);
  expect(conversation.attachmentOwner(users[0].metadata!.attachments![0])).toEqual({
    inputId: 'legacy-root',
    attachmentId: 'attachment',
  });
});

it('paginates durable compact feedback independently, dedupes by ID, and resets that cursor', async () => {
  let reset = false;
  const item = {
    id: 'compact-result',
    createdAt: '2026-12-08T06:00:00Z',
    displayText: 'Recorded compaction',
  };
  const { request, calls } = transport((input) => {
    if (input.operation === 'snapshot')
      return {
        boundary: reset
          ? {
              generation: 1,
              resetAt: null,
              archiveId: 'archive',
              turnCursor: '0',
              inputCursor: '0',
            }
          : null,
        feedbackSupported: true,
        activeAttempt: null,
        queue: [],
        turnCursor: '0',
        inputCursor: '0',
        importCursor: '0',
      };
    if (input.operation === 'history' || input.operation === 'turns')
      return { items: [], nextCursor: '0', hasMore: false };
    if (input.operation === 'feedback') {
      if (reset) return { items: [], nextCursor: '0', hasMore: false };
      if (input.cursor === '0') return { items: [item], nextCursor: 'feedback-1', hasMore: true };
      return { items: [item], nextCursor: 'feedback-2', hasMore: false };
    }
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.load();
  await conversation.sync();
  await conversation.sync();
  expect(conversation.projected()).toMatchObject([
    { id: 'command:compact:compact-result', role: 'assistant', content: 'Recorded compaction' },
  ]);
  reset = true;
  await conversation.sync();
  expect(conversation.projected()).toEqual([]);
  expect(
    calls.filter(({ operation }) => operation === 'feedback').map(({ cursor }) => cursor),
  ).toEqual(['0', 'feedback-1', 'feedback-2', '0']);
});

it('never rolls back a known reset or publishes projections bracketed by an older snapshot', async () => {
  const boundary = (generation: number) => ({
    generation,
    resetAt: null,
    archiveId: `archive-${generation}`,
    turnCursor: `${generation}`,
    inputCursor: `${generation}`,
  });
  const snapshots = [boundary(2), boundary(1), boundary(2), null];
  const { request, calls } = transport((input) => {
    if (input.operation === 'snapshot')
      return {
        boundary: snapshots.shift(),
        activeAttempt: null,
        queue: [],
        turnCursor: '0',
        inputCursor: '0',
        importCursor: '0',
      };
    if (input.operation === 'turns')
      return {
        items: [turn({ status: 'succeeded', answerText: 'Do not publish' })],
        nextCursor: '3',
      };
  });
  const conversation = new FictionConversation('fiction', request);
  await conversation.load();
  await conversation.sync();
  expect(calls.filter(({ operation }) => operation === 'turns')).toHaveLength(0);
  expect(conversation.generation).toBe(2);
  await conversation.sync();
  expect(calls.filter(({ operation }) => operation === 'turns')).toHaveLength(1);
  expect(conversation.generation).toBe(2);
  expect(conversation.projected()).toEqual([]);
});

it('projects only an exact linked assistant suffix once without changing history', async () => {
  const { illustrationTurns, withIllustrations } = await import('./transport');
  const card = { id: 'image', speakerId: 'role', status: 'pending' as const, createdAt: 'now' };
  const speech = {
    id: 'a',
    type: 'message' as const,
    role: 'assistant' as const,
    content: 'door!door!',
  };
  const history = [speech, { ...speech, id: 'b' }, { ...speech, id: 'u', role: 'user' as const }];
  function display(afterTurnId?: string, displaySuffixToHide?: string) {
    const cards = ['one', 'two'].map((id) => ({ ...card, id, afterTurnId, displaySuffixToHide }));
    return withIllustrations(history, cards, illustrationTurns(cards))
      .filter((item) => !item.id?.startsWith('illustration:'))
      .map((item) => item.content);
  }
  expect(display('a', 'door!')).toEqual(['door!', 'door!door!', 'door!door!']);
  const raw = Array(3).fill('door!door!');
  expect(display('u', 'door!')).toEqual(raw);
  expect(display(undefined, 'door!')).toEqual(raw);
  expect(display('missing', 'door!')).toEqual(raw);
  for (const suffix of [undefined, '', 'Door!', 'door', 'door! '])
    expect(display('a', suffix)).toEqual(raw);
  expect(history.map((item) => item.content)).toEqual(raw);
});
