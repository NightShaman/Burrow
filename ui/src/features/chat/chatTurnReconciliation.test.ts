import { describe, expect, it } from 'vitest';
import type { ChatSession, SessionTurn } from '../../app/api';
import {
  cachedTurnsForSession,
  mergeSessionActivities,
  reconcileConversationTurns,
  reconcileSessionTurns,
} from './chatTurnReconciliation';

const turn = (
  role: 'user' | 'assistant',
  content: string,
  runId: string,
  ts: string,
  metadata?: SessionTurn['metadata'],
): SessionTurn => ({ role, content, runId, ts, metadata });

describe('chat turn reconciliation', () => {
  it.each([
    {
      name: 'keeps cached turns when no reset boundary exists',
      session: { id: 'default' } satisfies ChatSession,
      cached: [turn('assistant', 'cached', 'run-1', '2026-08-25T12:00:00.000Z')],
      expected: ['cached'],
    },
    {
      name: 'discards cached turns before a valid reset boundary',
      session: {
        id: 'default',
        metadata: { resetAt: '2026-08-26T10:00:00.000Z' },
      } satisfies ChatSession,
      cached: [
        turn('assistant', 'old', 'run-old', '2026-08-25T12:00:00.000Z'),
        turn('user', 'new', 'run-new', '2026-08-26T10:00:01.000Z'),
      ],
      expected: ['new'],
    },
    {
      name: 'discards undated turns after a reset because their generation is unknowable',
      session: {
        id: 'default',
        metadata: { resetAt: '2026-08-26T10:00:00.000Z' },
      } satisfies ChatSession,
      cached: [{ role: 'assistant', content: 'undated', runId: 'run-undated' }],
      expected: [],
    },
    {
      name: 'does not invalidate turns for malformed reset metadata',
      session: { id: 'default', metadata: { resetAt: 'not-a-date' } } satisfies ChatSession,
      cached: [turn('assistant', 'cached', 'run-1', '2026-08-25T12:00:00.000Z')],
      expected: ['cached'],
    },
  ])('$name', ({ session, cached, expected }) => {
    expect(cachedTurnsForSession(session, cached).map((item) => item.content)).toEqual(expected);
  });

  it('keeps the missing optimistic half of a partially persisted run', () => {
    const cached = [
      turn('user', 'Question', 'run-1', '2026-08-26T10:00:00.000Z'),
      turn('assistant', 'Local answer', 'run-1', '2026-08-26T10:00:01.000Z'),
    ];
    const server = [turn('assistant', 'Persisted answer', 'run-1', '2026-08-26T10:00:01.000Z')];

    expect(reconcileConversationTurns(server, cached)).toEqual([cached[0], server[0]]);
  });

  it('retains optimistic attachment metadata until the server snapshot catches up', () => {
    const attachments = [{ name: 'diagram.png', type: 'image/png', size: 42 }];
    const cached = [
      turn('user', 'See attachment', 'run-1', '2026-08-26T10:00:00.000Z', { attachments }),
    ];
    const server = [turn('user', 'See attachment', 'run-1', '2026-08-26T10:00:00.000Z')];

    expect(reconcileConversationTurns(server, cached)[0].metadata?.attachments).toEqual(
      attachments,
    );
  });

  it('prefers attachment metadata already persisted by the server', () => {
    const cachedAttachments = [{ name: 'local.png', type: 'image/png', size: 42 }];
    const serverAttachments = [{ name: 'server.png', type: 'image/png', size: 43 }];
    const cached = [
      turn('user', 'See attachment', 'run-1', '2026-08-26T10:00:00.000Z', {
        attachments: cachedAttachments,
      }),
    ];
    const server = [
      turn('user', 'See attachment', 'run-1', '2026-08-26T10:00:00.000Z', {
        attachments: serverAttachments,
      }),
    ];

    expect(reconcileConversationTurns(server, cached)[0].metadata?.attachments).toEqual(
      serverAttachments,
    );
  });

  it('retains streamed answer and finalized thought progress until the server persists them', () => {
    const progress = {
      status: 'complete' as const,
      items: [
        {
          id: 'thought-1',
          text: 'Reasoning',
          ts: '2026-08-26T10:00:00.000Z',
          status: 'complete' as const,
        },
      ],
    };
    const cached = [
      turn('assistant', 'Answer', 'run-1', '2026-08-26T10:00:00.000Z', {
        streamedAnswer: 'Streamed answer',
        progress,
      }),
    ];
    const server = [turn('assistant', 'Answer', 'run-1', '2026-08-26T10:00:00.000Z')];

    expect(reconcileConversationTurns(server, cached)[0].metadata).toMatchObject({
      streamedAnswer: 'Streamed answer',
      progress,
    });
  });

  it('normalizes content and merges server tool activity', () => {
    const turns = mergeSessionActivities(
      [{ role: 'assistant', content: 'Done', runId: 'run-1' }],
      [
        {
          runId: 'run-1',
          summary: 'Read files',
          items: [
            {
              label: 'Read file',
              detail: 'app.ts',
              errorDetail: 'Permission denied [REDACTED]',
              status: 'error',
            },
          ],
        },
      ],
    );

    expect(turns[0]).toMatchObject({
      content: 'Done',
      metadata: {
        toolActivity: {
          runId: 'run-1',
          summary: 'Read files',
          status: 'warn',
          items: [
            {
              id: 'run-1:0',
              detail: 'app.ts',
              errorDetail: 'Permission denied [REDACTED]',
              status: 'error',
            },
          ],
        },
      },
    });
  });

  it('applies the reset boundary before reconciling a session', () => {
    const session: ChatSession = {
      id: 'default',
      metadata: { resetAt: '2026-08-26T10:00:00.000Z' },
      turns: [],
    };
    const cached = [turn('assistant', 'Yesterday', 'old-run', '2026-08-25T10:00:00.000Z')];

    expect(reconcileSessionTurns(session, cached)).toEqual([]);
  });
});

it('keeps a pending image preview until the persisted artifact loads, without losing its durable path', () => {
  const server = [
    turn('user', 'Look', 'run-image', '2026-08-26T10:00:00.000Z', {
      attachments: [
        {
          index: 0,
          name: 'photo.png',
          type: 'image/png',
          artifactPath: 'artifacts/attachments/photo.png',
        },
      ],
    }),
  ];
  const pending = [
    turn('user', 'Look', 'run-image', '2026-08-26T10:00:00.000Z', {
      attachments: [
        { index: 0, name: 'photo.png', type: 'image/png', preview: 'data:image/png;base64,YQ==' },
      ],
    }),
  ];
  expect(reconcileConversationTurns(server, pending)[0].metadata?.attachments).toEqual([
    {
      index: 0,
      name: 'photo.png',
      type: 'image/png',
      artifactPath: 'artifacts/attachments/photo.png',
      preview: 'data:image/png;base64,YQ==',
    },
  ]);
});

it('preserves attachment-only Forge turns without duplicating them through terminal refresh and reload', () => {
  const attached: SessionTurn = {
    type: 'message',
    role: 'user',
    content: '',
    metadata: {
      attachments: [
        { name: 'forge.png', type: 'image/png', artifactPath: 'artifacts/attachments/forge.png' },
      ],
    },
  };
  const session: ChatSession = {
    id: 'default',
    turns: [attached, turn('assistant', 'Done', 'run-1', '2026-09-27T01:00:00Z')],
  };
  const completed = reconcileSessionTurns(session, [
    turn('assistant', 'Done', 'run-1', '2026-09-27T01:00:00Z'),
  ]);
  expect(completed).toHaveLength(2);
  expect(completed[0].metadata?.attachments).toEqual(attached.metadata?.attachments);
  expect(reconcileSessionTurns(session, completed)).toEqual(completed);
  expect(reconcileSessionTurns(session, [])).toEqual(completed);
});

it('does not resurrect cached runs absent from an authoritative empty snapshot', () => {
  expect(
    reconcileSessionTurns({ id: 'default', turns: [] }, [
      turn('assistant', 'purged', 'old', '2026-08-25T12:00:00Z'),
    ]),
  ).toEqual([]);
});

it('server v2 terminal metadata wins over stale cached failures (including stale progress)', () => {
  const cached = turn('assistant', '', 'r', '2026-08-26T10:00:01.000Z', {
    chatResultVersion: 2,
    terminalStatus: 'failed',
    modelFailure: { origin: 'upstream', code: 'provider_rate_limited', retryable: true },
    progress: { status: 'failed', items: [{ id: 'p', text: 'Old', ts: '2026-08-26' }] },
  });
  const completed = turn('assistant', 'New answer', 'r', cached.ts!, {
    chatResultVersion: 2,
    terminalStatus: 'completed',
  });
  expect(reconcileConversationTurns([completed], [cached])).toEqual([completed]);
  expect(
    reconcileConversationTurns([{ ...completed, metadata: undefined }], [cached])[0].metadata,
  ).toBeUndefined();
});

it('keeps projected server legacy failure metadata and recovery on refresh', () => {
  const projected = turn('assistant', '', 'legacy', '2026-08-26T10:00:01.000Z', {
    chatResultVersion: 2,
    terminalStatus: 'failed',
    modelFailure: { origin: 'unknown', code: 'model_failure_unknown', retryable: false },
    modelRecovery: { version: 1, retryCount: 1, requests: [{ state: 'exhausted' }] },
  });
  expect(
    reconcileConversationTurns([projected], [turn('assistant', 'old', 'legacy', projected.ts!)]),
  ).toEqual([projected]);
});

it('does not copy a Forge video onto the final prose in the same run, on repeated refreshes', () => {
  const video: SessionTurn = {
    id: 'video',
    role: 'assistant',
    runId: 'forge',
    content: '',
    metadata: {
      attachments: [{ name: 'one.mp4', type: 'video/mp4', artifactPath: 'artifacts/one.mp4' }],
    },
  };
  const final: SessionTurn = {
    id: 'final',
    role: 'assistant',
    runId: 'forge',
    content: 'Your outfit showcase',
  };
  const server = [video, final];
  let cached = [video];
  for (let index = 0; index < 3; index++) {
    cached = reconcileConversationTurns(server, cached);
    expect(cached.filter((item) => item.metadata?.attachments?.length)).toHaveLength(1);
    expect(cached[1].metadata?.attachments).toBeUndefined();
  }
});

it('matches each durable delivery independently even when cache ordering differs', () => {
  const first: SessionTurn = {
    id: 'first',
    runId: 'r',
    role: 'assistant',
    content: '',
    metadata: {
      attachments: [{ name: 'first.png', type: 'image/png' }],
    },
  };
  const second: SessionTurn = {
    id: 'second',
    runId: 'r',
    role: 'assistant',
    content: '',
    metadata: {
      attachments: [{ name: 'second.png', type: 'image/png' }],
    },
  };
  const result = reconcileConversationTurns(
    [
      { ...first, metadata: undefined },
      { ...second, metadata: undefined },
    ],
    [second, first],
  );
  expect(result.map((item) => item.metadata?.attachments?.[0].name)).toEqual([
    'first.png',
    'second.png',
  ]);
});

it('does not transfer metadata between distinct persisted IDs or ambiguous legacy deliveries', () => {
  const cached: SessionTurn = {
    id: 'old',
    runId: 'r',
    role: 'assistant',
    content: '',
    metadata: {
      attachments: [{ name: 'old.mp4', type: 'video/mp4' }],
    },
  };
  expect(
    reconcileConversationTurns([{ ...cached, id: 'new', metadata: undefined }], [cached])[0]
      .metadata,
  ).toBeUndefined();
  const legacy = { ...cached, id: undefined };
  expect(
    reconcileConversationTurns(
      [
        { ...legacy, metadata: undefined },
        { ...legacy, metadata: undefined },
      ],
      [legacy],
    ).every((item) => !item.metadata?.attachments),
  ).toBe(true);
});

it('shows run activity only once after an artifact and final prose', () => {
  const result = mergeSessionActivities(
    [
      { id: 'video', role: 'assistant', runId: 'r', content: '' },
      { id: 'final', role: 'assistant', runId: 'r', content: 'Done' },
    ],
    [{ runId: 'r', summary: '3 runtime actions', items: [] }],
  );
  expect(result[0].metadata?.toolActivity).toBeUndefined();
  expect(result[1].metadata?.toolActivity?.summary).toBe('3 runtime actions');
});

it('restores every recorded Minion tool batch on its matching reply, including repeated tools', () => {
  const turns = [
    { id: 'artifact', role: 'assistant', runId: 'minion-run' },
    { id: 'reply', role: 'assistant', runId: 'minion-run' },
    { id: 'followup', role: 'assistant', runId: 'followup-run' },
  ];
  const result = reconcileSessionTurns(
    {
      id: 'minion-session',
      turns,
      activities: [
        {
          runId: 'minion-run',
          summary: 'First',
          items: [{ label: 'Read file', status: 'error', errorDetail: 'Not found' }],
        },
        { runId: 'followup-run', summary: 'Unrelated', items: [{ label: 'Shell', status: 'ok' }] },
        {
          runId: 'minion-run',
          summary: 'Second',
          items: [
            { label: 'Read file', status: 'ok' },
            { label: 'List files', status: 'ok' },
          ],
        },
      ],
    },
    [],
  );
  expect(result[0].metadata?.toolActivity).toBeUndefined();
  expect(result[1].metadata?.toolActivity).toMatchObject({
    status: 'warn',
    items: [
      { id: 'minion-run:0', label: 'Read file', status: 'error', errorDetail: 'Not found' },
      { id: 'minion-run:1', label: 'Read file', status: 'ok' },
      { id: 'minion-run:2', label: 'List files', status: 'ok' },
    ],
  });
  expect(result[2].metadata?.toolActivity?.items?.map(({ label }) => label)).toEqual(['Shell']);
});

it('preserves the safe Core App reference through saved activity batches without duplicating assistant deliveries', () => {
  const app = { appId: 'bound-app', resourceUri: 'ui://weather', title: 'Weather' };
  const turns: SessionTurn[] = [
    { role: 'assistant', content: 'First', runId: 'run-app' },
    { role: 'assistant', content: 'Final', runId: 'run-app' },
  ];
  const merged = mergeSessionActivities(turns, [
    {
      runId: 'run-app',
      summary: 'Weather',
      items: [
        {
          label: 'Weather',
          status: 'ok',
          mcpApp: { ...app, html: '<script>secret</script>' } as typeof app,
        },
      ],
    },
  ]);
  expect(merged[0].metadata?.toolActivity).toBeUndefined();
  expect(merged[1].metadata?.toolActivity?.items?.[0].mcpApp).toEqual(app);
  expect(JSON.stringify(merged)).not.toContain('secret');
});
