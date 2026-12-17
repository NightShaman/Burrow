import { ConfirmProvider } from '../../app/ConfirmDialog';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, fetchApi } from '../../app/api';
import { GroupChannelsPage } from './GroupChannelsPage';
import { groupDrafts } from './groupDrafts';

vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
  fetchApi: vi.fn(async () => {
    throw new Error('test download unavailable');
  }),
}));

afterEach(() => {
  cleanup();
  groupDrafts.clear();
  vi.clearAllMocks();
});

it('shows the persisted session-store time for historical group turns, not Now', async () => {
  const ts = '2026-09-22T14:23:00.000Z';
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/settings/identities') return {};
    return {
      ok: true,
      channel: { id: 'room-1', name: 'Group room', participantAgentIds: [] },
      turns: [
        {
          id: 'old',
          type: 'message',
          role: 'user',
          content: 'Last night',
          ts,
          createdAt: '2026-09-23T10:00:00.000Z',
          metadata: { kind: 'group-channel', sender: 'operator' },
        },
        {
          id: 'missing',
          type: 'message',
          role: 'agent',
          content: 'Missing date',
          metadata: { kind: 'group-channel', fromAgentName: 'Smatchet' },
        },
        {
          id: 'invalid',
          type: 'message',
          role: 'agent',
          content: 'Invalid date',
          ts: 'not-a-date',
          metadata: { kind: 'group-channel', fromAgentName: 'Smatchet' },
        },
      ],
      runs: [],
    };
  });

  render(<GroupChannelsPage channelId="room-1" agents={[]} />);
  await waitFor(() => expect(screen.getByText('Last night')).toBeTruthy());

  const expectedTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
    .format(new Date(ts))
    .toUpperCase();
  expect(
    within(screen.getByText('Last night').closest('article')!).getByText(
      (_, element) =>
        element?.tagName === 'SMALL' && element.textContent?.includes(expectedTime) === true,
    ),
  ).toBeTruthy();
  for (const content of ['Missing date', 'Invalid date']) {
    expect(
      within(screen.getByText(content).closest('article')!).getByText(/TIME UNAVAILABLE/),
    ).toBeTruthy();
  }
  expect(screen.queryByText(/· NOW/)).toBeNull();
});

it('FE017 accepts slow responses without overlapping polls', async () => {
  let tick!: () => void;
  const timer = vi.spyOn(window, 'setInterval').mockImplementation((callback, delay) => {
    if (delay === 2_000) tick = callback as () => void;
    return 123;
  });
  let finishOld!: (value: unknown) => void;
  let reads = 0;
  const payload = (content: string) => ({
    channel: { id: 'room-1', name: 'Group room', participantAgentIds: [] },
    turns: [{ type: 'message', role: 'user', content }],
    runs: [],
  });
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/settings/identities') return {};
    reads++;
    if (reads === 2)
      return new Promise((resolve) => {
        finishOld = resolve;
      });
    return payload(reads === 1 ? 'Initial idle' : 'External new message');
  });
  try {
    render(<GroupChannelsPage channelId="room-1" agents={[]} />);
    await screen.findByText('Initial idle');
    await act(async () => {
      tick();
    });
    await act(async () => {
      tick();
    });
    expect(reads).toBe(2);
    await act(async () => {
      finishOld(payload('Slow successful message'));
    });
    await screen.findByText('Slow successful message');
    await act(async () => {
      tick();
    });
    expect(screen.getByText('External new message')).toBeTruthy();
    expect(reads).toBe(3);
  } finally {
    timer.mockRestore();
  }
});

it('clears only the submitted group draft when a delayed send succeeds', async () => {
  let resolveSend!: (value: unknown) => void;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/settings/identities') return {};
    if (init?.method === 'POST')
      return new Promise((resolve) => {
        resolveSend = resolve;
      });
    return {
      channel: { id: 'room-1', name: 'Group room', participantAgentIds: [] },
      turns: [],
      runs: [],
    };
  });
  render(<GroupChannelsPage channelId="room-1" agents={[]} />);
  const composer = await screen.findByPlaceholderText('Message the group…');
  await act(async () => {
    composer.focus();
  });
  const { fireEvent } = await import('@testing-library/react');
  fireEvent.change(composer, { target: { value: 'submitted draft' } });
  fireEvent.click(screen.getByRole('button', { name: /send/i }));
  fireEvent.change(composer, { target: { value: 'next unsent draft' } });
  await act(async () => {
    resolveSend({ ok: true });
  });
  expect((composer as HTMLTextAreaElement).value).toBe('next unsent draft');
});

it('fences a delayed send completion from a newly navigated group', async () => {
  let resolveSend!: (value: unknown) => void;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/settings/identities') return {};
    if (init?.method === 'POST')
      return new Promise((resolve) => {
        resolveSend = resolve;
      });
    const id = String(path).includes('room-2') ? 'room-2' : 'room-1';
    return { channel: { id, name: id, participantAgentIds: [] }, turns: [], runs: [] };
  });
  const view = render(<GroupChannelsPage channelId="room-1" agents={[]} />);
  const composer = await screen.findByPlaceholderText('Message the group…');
  const { fireEvent } = await import('@testing-library/react');
  fireEvent.change(composer, { target: { value: 'room one' } });
  fireEvent.click(screen.getByRole('button', { name: /send/i }));
  view.rerender(<GroupChannelsPage channelId="room-2" agents={[]} />);
  const roomTwoComposer = await screen.findByPlaceholderText('Message the group…');
  fireEvent.change(roomTwoComposer, { target: { value: 'room two draft' } });
  await act(async () => {
    resolveSend({ ok: true });
  });
  expect((roomTwoComposer as HTMLTextAreaElement).value).toBe('room two draft');
});

it('aborts hanging polling at its deadline and recovers on the next interval', async () => {
  vi.useFakeTimers();
  let reads = 0;
  let signal: AbortSignal | undefined;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/settings/identities') return {};
    if (++reads === 1)
      return new Promise((_, reject) => {
        signal = init?.signal as AbortSignal;
        signal.addEventListener('abort', () => reject(new Error('deadline')), { once: true });
      });
    return { channel: { id: 'room-1', turns: [{ role: 'user', content: 'Recovered' }] } };
  });
  try {
    render(<GroupChannelsPage channelId="room-1" agents={[]} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_000);
    });
    expect(reads).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText('Recovered')).toBeTruthy();
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it('reload renders persisted original and generated files with their storage owner', async () => {
  vi.mocked(api).mockResolvedValue({
    channel: {
      id: 'room-1',
      turns: [
        {
          role: 'user',
          metadata: {
            attachmentAgentId: 'storage-owner',
            attachments: [
              {
                name: 'original.txt',
                type: 'text/plain',
                artifactPath: 'attachments/original.txt',
              },
            ],
          },
        },
        {
          role: 'agent',
          metadata: {
            fromAgentId: 'participant',
            outputArtifacts: [
              { kind: 'file', name: 'result.txt', storageReference: 'artifacts/result.txt' },
            ],
          },
        },
      ],
    },
  });
  for (let reload = 0; reload < 2; reload++) {
    const view = render(<GroupChannelsPage channelId="room-1" agents={[]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download original.txt' }));
    fireEvent.click(
      within(screen.getByRole('region', { name: '1 generated artifact' })).getByRole('button', {
        name: 'Download',
      }),
    );
    const downloads = () =>
      vi.mocked(fetchApi).mock.calls.filter(([path]) => !path.endsWith('/events'));
    await waitFor(() => expect(downloads().length).toBe((reload + 1) * 2));
    expect(downloads()[reload * 2][0]).toContain('/storage-owner/');
    expect(downloads()[reload * 2 + 1][0]).toContain('/participant/');
    view.unmount();
  }
});

it.each([false, true])(
  'submits attachment-only files and clears only with persistence receipt (%s)',
  async (confirmed) => {
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path === '/api/settings/identities') return {};
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        expect(body.message).toBe('');
        expect(body.attachments[0]).toMatchObject({
          name: 'input.txt',
          type: 'text/plain',
          encoding: 'data-url',
        });
        return {
          ok: true,
          operatorTurn: {
            metadata: {
              attachments: confirmed
                ? [{ name: 'input.txt', artifactPath: 'attachments/input.txt' }]
                : [],
            },
          },
        };
      }
      return { channel: { id: 'room-1', turns: [] } };
    });
    render(<GroupChannelsPage channelId="room-1" agents={[]} />);
    await screen.findByPlaceholderText('Message the group…');
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(['hello'], 'input.txt', { type: 'text/plain' })] },
    });
    await screen.findByRole('button', { name: 'Remove input.txt' });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => {
      if (confirmed) expect(screen.queryByRole('button', { name: 'Remove input.txt' })).toBeNull();
      else expect(screen.getByText(/server did not confirm attachment persistence/)).toBeTruthy();
    });
    if (!confirmed) expect(screen.getByRole('button', { name: 'Remove input.txt' })).toBeTruthy();
  },
);

it('excludes disabled group members and mentions without removing their historical messages', async () => {
  const base = {
    avatar: '',
    activity: 'Idle',
    context: null,
    provider: '',
    model: '',
    effort: '',
    temperature: 0,
    workspace: '',
    files: [],
    subagents: [],
  };
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : {
          channel: { id: 'room-1', name: 'Group room', participantAgentIds: ['off', 'on'] },
          turns: [
            {
              id: 'old',
              type: 'message',
              role: 'agent',
              content: 'Historical disabled message',
              metadata: { fromAgentId: 'off', fromAgentName: 'Disabled colleague' },
            },
          ],
          runs: [],
        },
  );
  render(
    <GroupChannelsPage
      channelId="room-1"
      agents={[
        { ...base, id: 'off', name: 'Disabled colleague', enabled: false },
        { ...base, id: 'on', name: 'Available colleague', enabled: true },
      ]}
    />,
  );
  await screen.findByText('Historical disabled message');
  const members = screen.getByLabelText('Group members');
  expect(members.querySelectorAll('.group-agent')).toHaveLength(1);
  expect(members.querySelector('[title="Available colleague"]')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: '@' } });
  const mentions = screen.getByRole('listbox', { name: 'Mention an agent' });
  expect(within(mentions).queryByText('@Disabled colleague')).toBeNull();
  expect(within(mentions).getByText('@Available colleague')).toBeTruthy();
  expect(screen.getByText('Historical disabled message')).toBeTruthy();
});

it.each([false, true])(
  'keeps confirmed send separate from refresh failure and retries only GET (newer draft %s)',
  async (newerDraft) => {
    let resolveSend!: (value: unknown) => void;
    let failRefresh = false;
    let posts = 0;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path === '/api/settings/identities') return {};
      if (init?.method === 'POST') {
        posts++;
        return new Promise((resolve) => {
          resolveSend = resolve;
        });
      }
      if (failRefresh) throw new Error('refresh unavailable');
      return {
        channel: {
          id: 'room-1',
          turns: posts ? [{ id: 'sent', role: 'user', content: 'sent draft' }] : [],
        },
      };
    });
    render(<GroupChannelsPage channelId="room-1" agents={[]} />);
    const composer = await screen.findByRole('textbox', { name: 'Message' });
    fireEvent.change(composer, { target: { value: 'sent draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    if (newerDraft) fireEvent.change(composer, { target: { value: 'new unsent draft' } });
    failRefresh = true;
    await act(async () => {
      resolveSend({ ok: true });
    });
    expect(screen.queryByText(/Could not send message/)).toBeNull();
    expect(screen.getByText(/Message sent, but could not refresh group chat/)).toBeTruthy();
    expect((composer as HTMLTextAreaElement).value).toBe(newerDraft ? 'new unsent draft' : '');
    expect(posts).toBe(1);
    // Failed retry and later successful retry both only read the transcript.
    fireEvent.click(screen.getByRole('button', { name: 'Retry refresh' }));
    await screen.findByText(/Message sent, but could not refresh group chat/);
    failRefresh = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry refresh' }));
    await screen.findByText('sent draft');
    expect(screen.queryByRole('button', { name: 'Retry refresh' })).toBeNull();
    expect(posts).toBe(1);
    expect((composer as HTMLTextAreaElement).value).toBe(newerDraft ? 'new unsent draft' : '');
  },
);

it.each(['resolve', 'reject'] as const)(
  'ignores old post-send refresh %s after navigating away and back',
  async (outcome) => {
    let settle!: (value?: unknown) => void;
    let holdRefresh = false;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path === '/api/settings/identities') return {};
      if (init?.method === 'POST') {
        holdRefresh = true;
        return { ok: true };
      }
      if (holdRefresh) {
        holdRefresh = false;
        return new Promise((resolve, reject) => {
          settle = outcome === 'reject' ? () => reject(new Error('stale failure')) : resolve;
        });
      }
      return {
        channel: {
          id: path.includes('room-2') ? 'room-2' : 'room-1',
          turns: [{ id: 'fresh', role: 'user', content: 'Fresh transcript' }],
        },
      };
    });
    const view = render(<GroupChannelsPage channelId="room-1" agents={[]} />);
    const composer = await screen.findByRole('textbox', { name: 'Message' });
    fireEvent.change(composer, { target: { value: 'sent draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(settle).toBeTypeOf('function'));
    view.rerender(<GroupChannelsPage channelId="room-2" agents={[]} />);
    await screen.findByRole('textbox', { name: 'Message' });
    view.rerender(<GroupChannelsPage channelId="room-1" agents={[]} />);
    const returned = await screen.findByRole('textbox', { name: 'Message' });
    fireEvent.change(returned, { target: { value: 'new destination draft' } });
    await act(async () => {
      settle({
        channel: {
          id: 'room-1',
          turns: [{ id: 'stale', role: 'user', content: 'Stale transcript' }],
        },
      });
    });
    expect((returned as HTMLTextAreaElement).value).toBe('new destination draft');
    expect(screen.queryByText(/stale failure|Stale transcript/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry refresh' })).toBeNull();
    expect(screen.getByText('Fresh transcript')).toBeTruthy();
    expect(vi.mocked(api).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  },
);

it('uses shared byte validation for JSONL, JavaScript, generic text and binary errors', async () => {
  const bodies: Array<{ attachments: Array<Record<string, unknown>> }> = [];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (init?.method === 'POST') {
      bodies.push(JSON.parse(String(init.body)));
      return { ok: true };
    }
    if (path === '/api/settings/identities') return {};
    return { channel: { id: 'room-1', turns: [] } };
  });
  render(<GroupChannelsPage channelId="room-1" agents={[]} />);
  await screen.findByPlaceholderText('Message the group…');
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: {
      files: [
        new File(['{"ok":true}\n'], 'data.jsonl', { type: 'application/x-ndjson' }),
        new File(['export default true;'], 'module.mjs', { type: 'application/javascript' }),
        new File(['[project]\nname="José"'], 'config.toml'),
        new File(['{\\rtf1 José}\r\n'], 'rich.rtf', { type: 'application/rtf' }),
        new File([new Uint8Array([0, 1, 2])], 'disguised.txt', {
          type: 'application/octet-stream',
        }),
      ],
    },
  });
  for (const name of ['data.jsonl', 'module.mjs', 'config.toml', 'rich.rtf'])
    expect(await screen.findByRole('button', { name: `Remove ${name}` })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Remove disguised.txt' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('binary control');
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => expect(bodies).toHaveLength(1));
  expect(bodies[0].attachments).toEqual([
    {
      name: 'data.jsonl',
      type: 'application/x-ndjson',
      size: 12,
      encoding: 'data-url',
      content: 'data:application/x-ndjson;base64,eyJvayI6dHJ1ZX0K',
    },
    {
      name: 'module.mjs',
      type: 'application/javascript',
      size: 20,
      encoding: 'data-url',
      content: 'data:application/javascript;base64,ZXhwb3J0IGRlZmF1bHQgdHJ1ZTs=',
    },
    {
      name: 'config.toml',
      type: 'text/plain',
      size: 22,
      encoding: 'data-url',
      content: 'data:application/octet-stream;base64,W3Byb2plY3RdCm5hbWU9Ikpvc8OpIg==',
    },
    {
      name: 'rich.rtf',
      type: 'text/plain',
      size: 15,
      encoding: 'data-url',
      content: 'data:application/rtf;base64,e1xydGYxIEpvc8OpfQ0K',
    },
  ]);
});

it('sends Unicode mention recipient IDs only while the nonliteral token remains', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/settings/identities') return {};
    if (init?.method === 'POST') {
      bodies.push(JSON.parse(String(init.body)));
      return { ok: true };
    }
    return { channel: { id: 'room-1', participantAgentIds: ['jose', 'yamada'], turns: [] } };
  });
  render(
    <GroupChannelsPage
      channelId="room-1"
      agents={
        [
          { id: 'jose', name: 'José', enabled: true },
          { id: 'yamada', name: '山田', enabled: true },
        ] as any
      }
    />,
  );
  const input = await screen.findByPlaceholderText('Message the group…');
  fireEvent.change(input, { target: { value: '@José' } });
  expect(screen.getByRole('option', { name: /@José/ })).toBeTruthy();
  fireEvent.keyDown(input, { key: 'Tab' });
  fireEvent.change(input, {
    target: { value: '@José help; ops@hatchet and `@山田` are literals' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => expect(bodies[0]?.agentIds).toEqual(['jose']));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  fireEvent.change(input, { target: { value: '`@José` literal only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => expect(bodies.length).toBe(2));
  expect(bodies[1]).not.toHaveProperty('agentIds');
});

it.each(['reset', 'conflict'])('isolates room generations on %s', async (mode) => {
  let generation = '0';
  const posts: unknown[] = [];
  const detail = () => ({
    channel: { id: 'room', name: 'Design', generation, participantAgentIds: [] },
    turns: [
      {
        id: generation,
        type: 'message',
        role: 'user',
        content: generation === '0' ? 'Archived prose' : 'Fresh prose',
      },
    ],
    olderCursor: generation === '0' ? 'old' : null,
  });
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === '/api/settings/identities') return {};
    if (options?.method === 'POST') {
      posts.push(JSON.parse(String(options.body)));
      generation = 'opaque-next';
      if (mode === 'conflict')
        throw Object.assign(new Error('group_session_changed'), {
          status: 409,
          code: 'group_session_changed',
        });
    }
    return detail();
  });
  const sessionControlsHost = document.createElement('div');
  render(
    <ConfirmProvider>
      <GroupChannelsPage channelId="room" agents={[]} sessionControlsHost={sessionControlsHost} />
    </ConfirmProvider>,
  );
  await screen.findByText('Archived prose');
  const input = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(input, { target: { value: 'draft' } });
  if (mode === 'reset') {
    const reset = within(sessionControlsHost).getByRole('button', { name: 'Reset Session' });
    fireEvent.click(reset);
    fireEvent.click(screen.getByText('Cancel'));
    expect(posts).toEqual([]);
    fireEvent.click(reset);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Reset Session'));
  } else fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await screen.findByText('Fresh prose');
  expect(screen.queryByText('Archived prose')).toBeNull();
  expect(posts).toEqual([
    mode === 'reset' ? { expectedGeneration: '0' } : { expectedGeneration: '0', message: 'draft' },
  ]);
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveProperty('value', 'draft');
});

it.each(['accept', 'conflict', 'POST denial', 'GET denial'])(
  'handles a warm Enter send on %s',
  async (outcome) => {
    const operator = { id: 'warm-operator', name: 'Operator', avatar: '' };
    const channelId = `warm-room-${outcome.replace(' ', '-').toLowerCase()}`;
    const roomPath = `/api/group-channels/${channelId}`;
    const cachedTurn = { id: 'cached', content: 'Warm transcript' };
    const receipt = { id: 'accepted', role: 'user', content: 'Draft from warm visit' };
    const detail = (generation: string, turns: Array<typeof cachedTurn>) => ({
      channel: { id: channelId, name: 'Warm room', generation, participantAgentIds: [], turns },
    });
    const cached = detail('opaque-cached', [cachedTurn]);
    const fresh = detail('opaque-fresh', [{ id: 'fresh', content: 'Fresh transcript' }]);
    const page = () => (
      <ConfirmProvider>
        <GroupChannelsPage channelId={channelId} agents={[]} operator={operator} />
      </ConfirmProvider>
    );
    vi.mocked(api).mockImplementation(async (path) =>
      path === '/api/settings/identities' ? {} : cached,
    );
    const first = render(page());
    await screen.findByText(cachedTurn.content);
    first.unmount();

    let finishInitialRead!: (response: unknown) => void;
    let rejectInitialRead!: (error: Error) => void;
    const initialRead = new Promise((resolve, reject) => {
      finishInitialRead = resolve;
      rejectInitialRead = reject;
    });
    let finishPost!: (response: unknown) => void;
    let rejectPost!: (error: Error) => void;
    const pendingPost = new Promise((resolve, reject) => {
      finishPost = resolve;
      rejectPost = reject;
    });
    const posts: unknown[] = [];
    let reads = 0;
    const forbidden = Object.assign(new Error('Room access denied'), { status: 403 });
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path === '/api/settings/identities') return {};
      if (path === `${roomPath}/messages` && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return pendingPost;
      }
      expect(path).toBe(roomPath);
      if (++reads === 1) return initialRead;
      if (outcome === 'conflict') return fresh;
      if (outcome.endsWith('denial')) throw forbidden;
      return detail('opaque-cached', [
        cachedTurn,
        receipt,
        receipt,
        { id: 'reply', content: 'Post-send detail' },
      ]);
    });
    const next = render(page());
    expect(screen.getByText(cachedTurn.content)).toBeTruthy();
    await waitFor(() => expect(reads).toBe(1));
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(input, { target: { value: receipt.content } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(posts).toEqual([{ expectedGeneration: 'opaque-cached', message: receipt.content }]);
    expect(screen.getAllByText(receipt.content)).toHaveLength(1);
    expect(input).toHaveProperty('value', '');

    if (outcome === 'accept') {
      await act(async () => finishPost({ ok: true, channelId, operatorTurn: receipt }));
      await screen.findByText('Post-send detail');
      await act(async () => finishInitialRead(cached));
      expect(screen.getAllByText(receipt.content)).toHaveLength(1);
      expect(screen.getByText('Post-send detail')).toBeTruthy();
      expect(input).toHaveProperty('value', '');
    } else {
      if (outcome === 'GET denial') {
        await act(async () => rejectInitialRead(forbidden));
        await act(async () => finishPost({ ok: true, channelId, operatorTurn: receipt }));
      } else {
        const error =
          outcome === 'POST denial'
            ? forbidden
            : Object.assign(new Error('group_session_changed'), {
                status: 409,
                code: 'group_session_changed',
              });
        await act(async () => rejectPost(error));
        await act(async () => finishInitialRead(cached));
      }
      expect(screen.queryByText(cachedTurn.content)).toBeNull();
      expect(screen.queryByText(receipt.content, { selector: 'p' })).toBeNull();
      if (outcome === 'conflict') {
        await screen.findByText('Fresh transcript');
        expect(screen.getByText(/Review your draft/)).toBeTruthy();
        expect(screen.getByRole('textbox', { name: 'Message' })).toHaveProperty(
          'value',
          receipt.content,
        );
      } else {
        await screen.findByText(/Room access denied/);
        expect(groupDrafts.get(JSON.stringify([operator.id, channelId]))?.message).toBe(
          receipt.content,
        );
        next.unmount();
        render(page());
        expect(screen.queryByText(cachedTurn.content)).toBeNull();
        await screen.findByText(/Room access denied/);
      }
    }
    expect(posts).toHaveLength(1);
  },
);

it('discards a pending older page when reset rotates the room generation', async () => {
  let finishOlder!: (value: unknown) => void;
  let generation = '0';
  const detail = () => ({
    channel: {
      id: 'paging-reset',
      name: 'Paging reset',
      generation,
      participantAgentIds: [],
      turns: [{ id: generation, content: generation === '0' ? 'Before reset' : 'After reset' }],
      olderCursor: generation === '0' ? 'older' : null,
    },
  });
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === '/api/settings/identities') return {};
    if (path.includes('?before='))
      return new Promise((resolve) => {
        finishOlder = resolve;
      });
    if (options?.method === 'POST') generation = 'opaque-next';
    return detail();
  });
  const sessionControlsHost = document.createElement('div');
  render(
    <ConfirmProvider>
      <GroupChannelsPage
        channelId="paging-reset"
        agents={[]}
        sessionControlsHost={sessionControlsHost}
      />
    </ConfirmProvider>,
  );
  await screen.findByText('Before reset');
  fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
  fireEvent.click(within(sessionControlsHost).getByRole('button', { name: 'Reset Session' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Reset Session'));
  await screen.findByText('After reset');
  await act(async () =>
    finishOlder({
      channel: { id: 'paging-reset', generation: '0' },
      turns: [{ id: 'page', content: 'Archived older page' }],
      olderCursor: 'stale-cursor',
    }),
  );
  expect(screen.queryByText(/Before reset|Archived older page/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Load older messages' })).toBeNull();
});

it('keeps cached transcripts and drafts scoped to the operator on a room switch', async () => {
  const alice = { id: 'warm-alice', name: 'Alice', avatar: '' };
  const bob = { id: 'warm-bob', name: 'Bob', avatar: '' };
  const detail = (content: string) => ({
    channel: {
      id: 'operator-room',
      name: 'Operator room',
      generation: '0',
      participantAgentIds: [],
      turns: [{ id: 'turn', content }],
    },
  });
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities' ? {} : detail('Alice transcript'),
  );
  const view = render(
    <ConfirmProvider>
      <GroupChannelsPage channelId="operator-room" agents={[]} operator={alice} />
    </ConfirmProvider>,
  );
  await screen.findByText('Alice transcript');
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
    target: { value: 'Alice draft' },
  });

  let finishBob!: (value: unknown) => void;
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : new Promise((resolve) => {
          finishBob = resolve;
        }),
  );
  view.rerender(
    <ConfirmProvider>
      <GroupChannelsPage channelId="operator-room" agents={[]} operator={bob} />
    </ConfirmProvider>,
  );
  expect(screen.queryByText('Alice transcript')).toBeNull();
  await waitFor(() => expect(finishBob).toBeTypeOf('function'));
  await act(async () => finishBob(detail('Bob transcript')));
  await screen.findByText('Bob transcript');
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveProperty('value', '');
});
