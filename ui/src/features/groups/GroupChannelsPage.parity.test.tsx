import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import type { Agent } from '../../app/types';
import { GroupChannelsPage } from './GroupChannelsPage';
import { groupDrafts } from './groupDrafts';
import { watchGroupChannel } from './groupChannelEvents';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
vi.mock('./groupChannelEvents', () => ({
  watchGroupChannel: vi.fn(async () => {
    throw new Error('offline');
  }),
}));
afterEach(() => {
  cleanup();
  groupDrafts.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
});
const agent = (id: string): Agent => ({
  id,
  name: id,
  enabled: true,
  avatar: '',
  activity: 'Idle',
  context: null,
  provider: '',
  model: '',
  effort: '',
  temperature: 0,
  subagents: [],
});
const room = (id = 'one', extra = {}) => ({
  channel: { id, name: `Room ${id}`, participantAgentIds: ['alpha'], turns: [], ...extra },
});
const textbox = () => screen.getByRole('textbox', { name: 'Message' });

it('shows the shared watermark only in an empty room', async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : path.includes('/two')
        ? room('two', { turns: [{ id: 'first', role: 'agent', content: 'Welcome' }] })
        : room(),
  );
  const view = render(<GroupChannelsPage channelId="one" agents={[agent('alpha')]} />);
  expect((await screen.findByAltText('Burrow')).closest('.new-session-empty')).toBeTruthy();
  view.rerender(<GroupChannelsPage channelId="two" agents={[agent('alpha')]} />);
  await screen.findByText('Welcome');
  expect(screen.queryByAltText('Burrow')).toBeNull();
});

it('restores room drafts, staged files and replies without leaking mention suggestions', async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : room(path.includes('/two') ? 'two' : 'one', {
          turns: [{ id: 'target', role: 'agent', content: 'Quoted message' }],
        }),
  );
  const view = render(<GroupChannelsPage channelId="one" agents={[agent('alpha')]} />);
  await screen.findByText('Quoted message');
  fireEvent.click(screen.getByRole('button', { name: /Reply to .* message/ }));
  fireEvent.change(textbox(), { target: { value: '@alpha room one' } });
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: { files: [new File(['draft'], 'draft.txt', { type: 'text/plain' })] },
  });
  await screen.findByRole('button', { name: 'Remove draft.txt' });
  view.rerender(<GroupChannelsPage channelId="two" agents={[agent('alpha')]} />);
  await screen.findByText('Room two');
  expect((textbox() as HTMLTextAreaElement).value).toBe('');
  expect(screen.queryByRole('button', { name: 'Remove draft.txt' })).toBeNull();
  expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.change(textbox(), { target: { value: 'room two' } });
  view.rerender(<GroupChannelsPage channelId="one" agents={[agent('alpha')]} />);
  await screen.findByText('Room one');
  expect((textbox() as HTMLTextAreaElement).value).toBe('@alpha room one');
  expect(screen.getByRole('button', { name: 'Remove draft.txt' })).toBeTruthy();
  expect(document.querySelector('.group-transcript .chat-reply-quote')).toBeTruthy();
});

it('sends quoted reply IDs and preserves failed-send errors through background refresh', async () => {
  let change!: () => void;
  vi.mocked(watchGroupChannel).mockImplementation(async (_, __, onChange) => {
    change = onChange;
    return new Promise(() => {});
  });
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/settings/identities') return {};
    if (init?.method === 'POST') {
      expect(JSON.parse(String(init.body))).toMatchObject({
        message: 'my reply',
        replyToEntryId: 'target',
      });
      throw new Error('send refused');
    }
    return room('one', { turns: [{ id: 'target', role: 'agent', content: 'Source quote' }] });
  });
  render(<GroupChannelsPage channelId="one" agents={[]} />);
  await screen.findByText('Source quote');
  fireEvent.click(screen.getByRole('button', { name: /Reply to .* message/ }));
  fireEvent.change(textbox(), { target: { value: 'my reply' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await screen.findByText(/Could not send message: send refused/);
  await act(async () => change());
  expect(screen.getByText(/Could not send message: send refused/)).toBeTruthy();
  expect((textbox() as HTMLTextAreaElement).value).toBe('my reply');
});

it('merges cursor pages once, retains them on SSE refresh and offers Jump to latest', async () => {
  let change!: () => void;
  vi.mocked(watchGroupChannel).mockImplementation(async (_, __, onChange) => {
    change = onChange;
    return new Promise(() => {});
  });
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/settings/identities') return {};
    if (path.includes('?before=')) {
      expect(path).toContain('before=cursor%2Fone');
      return {
        ...room(),
        turns: [
          { id: 'old', content: 'Older message' },
          { id: 'new', content: 'Latest message' },
        ],
        olderCursor: null,
      };
    }
    return {
      ...room('one', { turns: [{ id: 'new', content: 'Latest message' }] }),
      olderCursor: 'cursor/one',
    };
  });
  render(<GroupChannelsPage channelId="one" agents={[]} />);
  await screen.findByText('Latest message');
  const messages = document.querySelector('.chat-messages')!;
  Object.defineProperties(messages, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 200 },
  });
  messages.scrollTop = 100;
  fireEvent.scroll(messages);
  const jump = screen.getByRole('button', { name: 'Jump to latest message' });
  expect(jump.querySelector('svg[aria-hidden=true]')).toBeTruthy();
  expect(jump.textContent).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
  await screen.findByText('Older message');
  await act(async () => change());
  expect(screen.getAllByText('Latest message')).toHaveLength(1);
  expect(screen.getByText('Older message')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Load older messages' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Jump to latest message' }));
  expect(messages.scrollTop).toBe(1000);
});

it('projects live answers, private activity metadata, terminal diagnostics, decisions and participant Stop', async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : room('one', {
          runs: [
            {
              runId: 'live',
              agentId: 'alpha',
              status: 'running',
              answerText: 'Live answer',
              activity: [
                {
                  content: 'PRIVATE ROW',
                  metadata: {
                    toolActivity: {
                      items: [{ id: 'read', label: 'Read file', status: 'pending' }],
                    },
                  },
                },
              ],
            },
            {
              runId: 'failed',
              agentId: 'beta',
              status: 'failed',
              terminalStatus: 'failed',
              decision: 'blocked',
              modelFailure: {
                origin: 'upstream',
                code: 'rate_limit',
                retryable: true,
                status: 429,
              },
              answerText: '',
            },
          ],
        }),
  );
  render(<GroupChannelsPage channelId="one" agents={[agent('alpha'), agent('beta')]} />);
  await screen.findByText('Live answer');
  expect(screen.getAllByText('Read file').length).toBeGreaterThan(0);
  expect(screen.queryByText('PRIVATE ROW')).toBeNull();
  expect(screen.getByText('Decision: blocked')).toBeTruthy();
  expect(screen.queryByLabelText('Delivery intent')).toBeNull();
  expect(screen.getByRole('button', { name: 'Send message' })).toBeTruthy();
  expect(document.querySelector('.chat-view .chat-transcript .chat-messages')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Stop alpha' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Stop beta' })).toBeNull();
  expect(document.querySelector('.model-error-card')).toBeTruthy();
});

it('adds enabled participants and invokes parent settings and membership callbacks', async () => {
  const participants = vi.fn();
  const settings = vi.fn();
  let updated = room('one');
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/settings/identities') return {};
    if (init?.method === 'POST') {
      expect(path).toBe('/api/group-channels/one/participants');
      expect(JSON.parse(String(init.body))).toEqual({ participantAgentIds: ['beta'] });
      updated = room('one', { participantAgentIds: ['alpha', 'beta'] });
      return { ok: true, ...updated };
    }
    return updated;
  });
  render(
    <GroupChannelsPage
      channelId="one"
      agents={[agent('alpha'), agent('beta'), { ...agent('off'), enabled: false }]}
      onParticipantsChange={participants}
      onParticipantSettings={settings}
    />,
  );
  await screen.findByText('Room one');
  fireEvent.click(screen.getByRole('button', { name: 'Settings for alpha' }));
  expect(settings).toHaveBeenCalledWith('alpha');
  expect(
    within(screen.getByLabelText('Add participant')).queryByRole('option', { name: 'off' }),
  ).toBeNull();
  fireEvent.change(screen.getByLabelText('Add participant'), { target: { value: 'beta' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(participants).toHaveBeenCalledWith(['alpha', 'beta']));
});

it.each(['older', 'cancel', 'member'] as const)(
  'fences late %s failures and old SSE callbacks after navigation',
  async (operation) => {
    let rejectOld!: (reason: Error) => void;
    let oldChange!: () => void;
    let oldSignal!: AbortSignal;
    vi.mocked(watchGroupChannel).mockImplementation(async (id, signal, onChange) => {
      if (id === 'one') {
        oldChange = onChange;
        oldSignal = signal;
      }
      return new Promise(() => {});
    });
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path === '/api/settings/identities') return {};
      if (init?.method === 'POST' || path.includes('?before='))
        return new Promise((_, reject) => {
          rejectOld = reject;
        });
      return room(path.includes('/two') ? 'two' : 'one', {
        olderCursor: 'cursor',
        runs: [{ runId: 'working', agentId: 'alpha', status: 'running' }],
      });
    });
    const view = render(
      <GroupChannelsPage channelId="one" agents={[agent('alpha'), agent('beta')]} />,
    );
    await screen.findByText('Room one');
    if (operation === 'older')
      fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
    if (operation === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'Stop alpha' }));
    if (operation === 'member') {
      fireEvent.change(screen.getByLabelText('Add participant'), { target: { value: 'beta' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    }
    await waitFor(() => expect(rejectOld).toBeTypeOf('function'));
    view.rerender(<GroupChannelsPage channelId="two" agents={[agent('alpha'), agent('beta')]} />);
    await screen.findByText('Room two');
    const calls = vi.mocked(api).mock.calls.length;
    await act(async () => {
      rejectOld(new Error('OLD ERROR'));
      oldChange();
    });
    expect(oldSignal.aborted).toBe(true);
    expect(screen.queryByText(/OLD ERROR/)).toBeNull();
    expect(vi.mocked(api).mock.calls).toHaveLength(calls);
  },
);

it('keeps older, membership and stop errors independent through successful hydration', async () => {
  let change!: () => void;
  vi.mocked(watchGroupChannel).mockImplementation(async (_, __, onChange) => {
    change = onChange;
    return new Promise(() => {});
  });
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/settings/identities') return {};
    if (path.includes('?before=')) throw new Error('cursor unavailable');
    if (init?.method === 'POST')
      throw new Error(path.endsWith('/cancel') ? 'stop unavailable' : 'membership unavailable');
    return room('one', {
      olderCursor: 'cursor',
      runs: [{ runId: 'working', agentId: 'alpha', status: 'running' }],
    });
  });
  render(<GroupChannelsPage channelId="one" agents={[agent('alpha'), agent('beta')]} />);
  await screen.findByText('Room one');
  fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
  await screen.findByText(/cursor unavailable/);
  fireEvent.click(screen.getByRole('button', { name: 'Stop alpha' }));
  await screen.findByText(/stop unavailable/);
  fireEvent.change(screen.getByLabelText('Add participant'), { target: { value: 'beta' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await screen.findByText(/membership unavailable/);
  await act(async () => change());
  expect(screen.getByText(/cursor unavailable/)).toBeTruthy();
  expect(screen.getByText(/stop unavailable/)).toBeTruthy();
  expect(screen.getByText(/membership unavailable/)).toBeTruthy();
});

it('coalesces change bursts and reads again when a notification arrives during hydration', async () => {
  let change!: () => void;
  let resolve!: (value: unknown) => void;
  let reads = 0;
  vi.mocked(watchGroupChannel).mockImplementation(async (_, __, onChange) => {
    change = onChange;
    return new Promise(() => {});
  });
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/settings/identities') return {};
    if (++reads === 2)
      return new Promise((done) => {
        resolve = done;
      });
    return room('one', {
      turns: reads > 2 ? [{ id: 'changed', content: 'Changed externally' }] : [],
    });
  });
  render(<GroupChannelsPage channelId="one" agents={[]} />);
  await screen.findByText('Room one');
  await act(async () => {
    change();
    change();
    change();
  });
  expect(reads).toBe(2);
  await act(async () => resolve(room()));
  expect(reads).toBe(3);
  expect(screen.getByText('Changed externally')).toBeTruthy();
});

it('preserves newer staged files while removing files confirmed by an in-flight send', async () => {
  let accept!: (value: unknown) => void;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/api/settings/identities') return {};
    if (init?.method === 'POST')
      return new Promise((resolve) => {
        accept = resolve;
      });
    return room();
  });
  render(<GroupChannelsPage channelId="one" agents={[]} />);
  await screen.findByText('Room one');
  const input = document.querySelector('input[type="file"]')!;
  fireEvent.change(input, {
    target: { files: [new File(['first'], 'first.txt', { type: 'text/plain' })] },
  });
  await screen.findByRole('button', { name: 'Remove first.txt' });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  fireEvent.change(input, {
    target: { files: [new File(['next'], 'next.txt', { type: 'text/plain' })] },
  });
  await screen.findByRole('button', { name: 'Remove next.txt' });
  await act(async () =>
    accept({
      ok: true,
      operatorTurn: {
        metadata: { attachments: [{ name: 'first.txt', artifactPath: 'attachments/first.txt' }] },
      },
    }),
  );
  expect(screen.queryByRole('button', { name: 'Remove first.txt' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Remove next.txt' })).toBeTruthy();
});

it('combines recorded answers with run activity and projects evidenced minion details once', async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : room('one', {
          turns: [
            {
              id: 'answer',
              runId: 'run',
              role: 'agent',
              content: 'Recorded answer',
              metadata: { fromAgentId: 'alpha' },
            },
          ],
          runs: [
            {
              runId: 'run',
              agentId: 'alpha',
              status: 'completed',
              answerText: 'Recorded answer',
              activity: [
                {
                  metadata: {
                    toolActivity: {
                      items: [{ id: 'tool', label: 'Inspect result', status: 'ok' }],
                    },
                    workflowFollowThrough: {
                      subagents: [
                        {
                          id: 'child',
                          agentId: 'alpha',
                          label: 'Reviewer child',
                          status: 'completed',
                          result: { ok: true, answerText: 'Review complete' },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          ],
        }),
  );
  render(<GroupChannelsPage channelId="one" agents={[agent('alpha')]} />);
  await screen.findByText('Recorded answer');
  expect(screen.getAllByText('Recorded answer')).toHaveLength(1);
  expect(screen.getAllByText('Inspect result').length).toBeGreaterThan(0);
  expect(screen.getByRole('list', { name: 'Follow-up Minions' }).textContent).toContain(
    'Reviewer child',
  );
});

it('restores drafts and staged files when App remounts a room tab', async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities' ? {} : room(),
  );
  const view = render(<GroupChannelsPage channelId="one" agents={[]} />);
  await screen.findByText('Room one');
  fireEvent.change(textbox(), { target: { value: 'Keep across tab mounts' } });
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: { files: [new File(['keep'], 'keep.txt', { type: 'text/plain' })] },
  });
  await screen.findByRole('button', { name: 'Remove keep.txt' });
  view.unmount();
  render(<GroupChannelsPage channelId="one" agents={[]} />);
  await screen.findByText('Room one');
  expect((textbox() as HTMLTextAreaElement).value).toBe('Keep across tab mounts');
  expect(screen.getByRole('button', { name: 'Remove keep.txt' })).toBeTruthy();
});

it('keeps queued and empty active runs out of messages, updating a single room-local status', async () => {
  let change!: () => void;
  vi.mocked(watchGroupChannel).mockImplementation(async (_, __, onChange) => {
    change = onChange;
    return new Promise(() => {});
  });
  const queued = { agentId: 'beta', phase: 'queued', answerText: '', activity: [], progress: [] };
  const working = {
    agentId: 'alpha',
    phase: 'thinking',
    answerText: '  ',
    progress: [{ type: 'model.started' }],
  };
  let response = room('one', {
    participantAgentIds: ['alpha', 'beta'],
    runs: [
      { ...working, runId: 'a' },
      { ...working, runId: 'b', activity: { items: [] } },
      { ...queued, runId: 'c' },
      { ...queued, runId: 'd' },
      { ...queued, runId: 'e', cancelled: true },
      { ...queued, runId: 'f', status: 'completed' },
    ],
  });
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities' ? {} : response,
  );
  render(<GroupChannelsPage channelId="one" agents={[agent('alpha'), agent('beta')]} />);
  const status = await screen.findByText('Working: alpha');
  expect(status.closest('[role=status]')?.contains(screen.getByText('2 queued'))).toBe(true);
  expect(document.querySelectorAll('.group-work-status')).toHaveLength(1);
  expect(document.querySelector('.chat-messages .message')).toBeNull();
  expect(screen.getByRole('button', { name: 'Stop alpha' })).toBeTruthy();
  response = room('one', { runs: [{ ...queued, runId: 'c' }] });
  await act(async () => change());
  await screen.findByText('1 queued');
  expect(screen.queryByText(/Working:/)).toBeNull();
  response = room('one', { turns: [{ id: 'answer', content: 'Final answer' }] });
  await act(async () => change());
  await screen.findByText('Final answer');
  expect(document.querySelector('.group-work-status')).toBeNull();
  expect(document.querySelectorAll('.chat-messages .message')).toHaveLength(1);
});

it('retains attachment-only messages, activity details, progress and errors before answer text', async () => {
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : room('one', {
          turns: [
            {
              id: 'upload',
              role: 'user',
              content: '',
              metadata: { attachments: [{ name: 'notes.txt', type: 'text/plain' }] },
            },
          ],
          runs: [
            {
              runId: 'action',
              agentId: 'alpha',
              phase: 'thinking',
              activity: [
                { runId: 'action', items: [{ id: 'one', label: 'Read file', status: 'pending' }] },
              ],
            },
            {
              runId: 'progress',
              agentId: 'beta',
              phase: 'thinking',
              progress: { items: [{ id: 'step', text: 'Inspecting the draft' }] },
            },
            { runId: 'failed', agentId: 'gamma', status: 'failed', terminalStatus: 'failed' },
          ],
        }),
  );
  render(<GroupChannelsPage channelId="one" agents={[agent('alpha')]} />);
  await screen.findByLabelText('1 attachment');
  expect(screen.getAllByText('Read file').length).toBeGreaterThan(0);
  expect(screen.getByText('Inspecting the draft')).toBeTruthy();
  expect(document.querySelector('.model-error-card')).toBeTruthy();
  expect(document.querySelectorAll('.chat-messages .message')).toHaveLength(4);
});

it('replaces only the marked legacy room failure, not literal dialogue', async () => {
  const content = 'Request failed.';
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : room('one', {
          turns: [
            { id: 'legacy', role: 'agent', content, metadata: { failed: true } },
            { id: 'literal', role: 'agent', content },
            { id: 'operator', role: 'operator', content, metadata: { failed: true } },
          ],
        }),
  );
  render(<GroupChannelsPage channelId="one" agents={[agent('alpha')]} />);
  expect((await screen.findByRole('alert')).textContent).toContain(
    'No failure reason was recorded',
  );
  expect(screen.getAllByText(content)).toHaveLength(2);
});

it.each(['', 'Request failed.'])('renders v2 room diagnostics with answer %j', async (content) => {
  const metadata = {
    chatResultVersion: 2,
    failed: true,
    terminalStatus: 'failed',
    modelFailure: {
      origin: 'upstream',
      code: 'provider_http_429',
      status: 429,
      retryable: true,
      message: 'Usage limit reached.',
    },
    modelRecovery: {
      version: 1,
      retryCount: 0,
      requests: [
        {
          state: 'blocked',
          failover: { code: 'provider_pool_replay_incomplete_history', action: 'blocked' },
        },
      ],
    },
  };
  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities'
      ? {}
      : room('one', { turns: [{ id: 'v2', role: 'agent', content, metadata }] }),
  );
  render(<GroupChannelsPage channelId="one" agents={[agent('alpha')]} />);
  const card = (await screen.findByRole('alert')).textContent;
  expect(card).toContain('Usage limit reached.');
  expect(card).toContain('HTTP 429');
  if (content) expect(screen.getByText(content)).toBeTruthy();
  expect(card).toContain('could not verify that the tool history was complete');
});
