import { ConfirmProvider } from '../../app/ConfirmDialog';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatAttachment, SessionTurn } from '../../app/api';
import { GroupChannelsPage } from '../groups/GroupChannelsPage';
import { groupDrafts } from '../groups/groupDrafts';
import { useChatRun } from './useChatRun';

afterEach(() => {
  cleanup();
  groupDrafts.clear();
});

const message = 'Submitted text';
const nextDraft = 'Typed while sending';
const file: ChatAttachment = {
  name: 'note.txt',
  type: 'text/plain',
  size: 4,
  encoding: 'data-url',
  content: 'data:text/plain;base64,bm90ZQ==',
};
const operatorTurn = {
  id: 'confirmed',
  role: 'user',
  content: message,
  metadata: { attachments: [{ name: file.name, artifactPath: 'attachments/note.txt' }] },
};
const concurrentReply = { id: 'reply', role: 'agent', content: 'Concurrent reply' };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const response = new Promise<Response>((done) => {
    resolve = done;
  });
  return { response, resolve };
}

it.each([
  ['direct', 'accept'],
  ['direct', 'reject'],
  ['group', 'accept'],
  ['group', 'reject'],
  ['group', 'retire'],
] as const)('%s composer settles one optimistic submission on %s', async (mode, outcome) => {
  const post = deferredResponse();
  const posts = vi.fn(() => post.response);
  const accepted = outcome === 'accept';
  let changes!: ReadableStreamDefaultController<Uint8Array>;
  let turns: unknown[] = [];
  let generation = 'original';
  const roomRead = vi.fn(() => json({ channel: { id: 'room', generation, turns } }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return posts();
      if (path === '/api/settings/identities') return json({});
      if (path.endsWith('/events'))
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              changes = controller;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      return roomRead();
    }),
  );

  if (mode === 'direct') {
    const session = {
      attached: [file],
      sessionId: 'thread',
      draft: message,
      setDraft: vi.fn((value: string, expected?: string) => {
        if (session.draft === expected) session.draft = value;
      }),
      clearAttachment: vi.fn(),
      clearError: vi.fn(),
      reportError: vi.fn(),
      leaveNewSessionForMessage: vi.fn(),
      appendTurn: vi.fn(),
      appendTransientTurn: vi.fn(),
      storeToolActivity: vi.fn(),
      toolActivityForRun: vi.fn(),
      clearRunState: vi.fn(),
      refreshSessions: vi.fn(async () => {}),
      refreshConversation: vi.fn(async () => {}),
    };
    const { result } = renderHook(() =>
      useChatRun({
        selectedAgentId: 'agent',
        selected: undefined,
        savedProviders: [],
        session,
        setAgentActivity: vi.fn(),
      }),
    );
    let settled!: Promise<void>;
    act(() => {
      settled = result.current.sendMessage();
    });
    expect(result.current.activeRunForSelection?.submittedMessage).toMatchObject({
      pendingTurn: { content: message, metadata: { attachments: [{ name: file.name }] } },
    });
    expect(session.appendTurn).not.toHaveBeenCalled();
    session.draft = nextDraft;
    await act(async () => {
      post.resolve(
        accepted
          ? json({ ok: true, answerText: 'Answer' })
          : json({ ok: false, error: 'Submission refused' }, 202),
      );
      await settled;
    });
    expect(result.current.activeRunForSelection).toBeNull();
    expect(session.draft).toBe(nextDraft);
    expect(session.clearAttachment.mock.calls).toEqual(accepted ? [[[file]]] : []);
    const echoes = session.appendTurn.mock.calls.filter(
      ([, , turn]) => (turn as SessionTurn).role === 'user',
    );
    expect(echoes).toHaveLength(accepted ? 1 : 0);
    if (!accepted)
      expect(session.reportError).toHaveBeenCalledWith(
        'Message failed: Submission refused',
        'agent',
        'thread',
      );
  } else {
    render(
      <ConfirmProvider>
        <GroupChannelsPage channelId="room" agents={[]} />
      </ConfirmProvider>,
    );
    const composer = (await screen.findByRole('textbox', {
      name: 'Message',
    })) as HTMLTextAreaElement;
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(['note'], file.name, { type: file.type })] },
    });
    await screen.findByRole('button', { name: 'Remove note.txt' });
    fireEvent.change(composer, { target: { value: message } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(screen.getAllByText(message, { selector: 'article p' })).toHaveLength(1);
    fireEvent.change(composer, { target: { value: nextDraft } });
    turns = [concurrentReply];
    if (outcome === 'retire') generation = 'replacement';
    expect(roomRead).toHaveBeenCalledOnce();
    await act(async () => {
      changes.enqueue(new TextEncoder().encode('event: change\ndata: {"channelId":"room"}\n\n'));
    });
    await screen.findByText(concurrentReply.content);
    expect(roomRead).toHaveBeenCalledTimes(2);
    expect(screen.queryAllByText(message, { selector: 'article p' })).toHaveLength(
      outcome === 'retire' ? 0 : 1,
    );
    await act(async () => {
      post.resolve(
        outcome !== 'reject'
          ? json({ ok: true, channelId: 'room', operatorTurn })
          : json({ ok: false, error: 'Submission refused' }, 202),
      );
    });
    expect(composer.value).toBe(nextDraft);
    expect(screen.getByText(concurrentReply.content)).toBeTruthy();
    expect(screen.queryAllByText(message, { selector: 'article p' })).toHaveLength(
      accepted ? 1 : 0,
    );
    expect(Boolean(screen.queryByRole('button', { name: 'Remove note.txt' }))).toBe(!accepted);
    if (accepted) {
      turns = [operatorTurn, concurrentReply];
      await act(async () => {
        changes.enqueue(new TextEncoder().encode('event: change\ndata: {"channelId":"room"}\n\n'));
      });
      expect(screen.getAllByText(message, { selector: 'article p' })).toHaveLength(1);
    } else if (outcome === 'reject') {
      expect(screen.getByText('Could not send message: Submission refused')).toBeTruthy();
    } else {
      expect(screen.queryByText(/Could not send message/)).toBeNull();
    }
    await act(async () => changes.close());
  }
  expect(posts).toHaveBeenCalledOnce();
});
