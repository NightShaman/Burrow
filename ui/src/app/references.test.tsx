import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { parseReference, referenceText, ReferenceNavigation } from './references';
import { ChatMessage } from '../features/chat/ChatMessage';
import ReferenceReader from '../features/tasks/ReferenceReader';
import { ChatArchiveReader } from '../features/tasks/ArchiveReaders';
import type { ArchiveSession } from '../features/tasks/archiveTypes';

const forge = '[forge:11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222]';
const tokens = [
  '[task:one]',
  '[message:a:mod%3Asession:x]',
  '[group:room:g:x]',
  '[proof:a:s:run%3A2]',
  forge,
  '[mod:demo:report:7]',
];
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('round trips and opens explicit clicks only, leaving code, Markdown links and clipboard content alone', async () => {
  const open = vi.fn(),
    request = vi.fn(),
    writeText = vi.fn();
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const text =
    tokens.join(' ') +
    ' /?task=two [PM](/?task=three) `[task:code]` [external [task:inside]](https://example.org)';
  render(
    <ReferenceNavigation.Provider value={open}>
      <ChatMessage avatar="A" side="operator" name="Alice" time="now" text={text} />
    </ReferenceNavigation.Provider>,
  );
  expect(open).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  for (const token of tokens) {
    const target = parseReference(token)!;
    expect(referenceText(target)).toBe(token);
    fireEvent.click(screen.getByTitle(token));
    expect(open).toHaveBeenLastCalledWith(target);
  }
  fireEvent.click(screen.getByTitle('[task:two]'));
  fireEvent.click(screen.getByText('PM'));
  expect(open).toHaveBeenCalledTimes(8);
  expect(open).toHaveBeenLastCalledWith({ kind: 'task', id: 'three' });
  expect(screen.getAllByRole('link')).toHaveLength(9);
  fireEvent.click(screen.getByRole('button', { name: /as Markdown/ }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
  expect(request).not.toHaveBeenCalled();
});
it.each(['.', '..'])('accepts dot IDs only for task references: %s', (id) => {
  expect(parseReference(`[task:${id}]`)).toEqual({ kind: 'task', id });
  expect(parseReference(`[message:a:b:${id}]`)).toBeUndefined();
});
it.each([
  '[task:bad%]',
  '[message:owner::id]',
  '[group:r:g]',
  '[mod:m:a:b:c]',
  '[proof:a:s:%00]',
  '[forge:no:no]',
  '[other:noop]',
])('rejects %s', (bad) => expect(parseReference(bad)).toBeUndefined());
it.each([false, true])(
  'Archive uses source session or generation, not title or temporary archive id (group=%s)',
  async (group) => {
    const writeText = vi.fn();
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const session: ArchiveSession = {
      id: 'derived',
      sessionId: 'temporary',
      sourceSessionId: 'mod:session',
      agentId: 'a',
      kind: group ? 'group-channel' : 'chat',
      channelId: 'room',
      generation: 'g',
      title: 'Same title',
      agentName: 'Alice',
      archived: true,
      createdAt: null,
      updatedAt: null,
      archivedAt: null,
      lastRole: null,
      lastRunId: null,
      turnCount: 1,
      chatTurnCount: 1,
      summary: '',
    };
    render(
      <ChatArchiveReader
        session={session}
        detail={{ turns: [{ id: 'x', type: 'message', role: 'user', content: 'Hello' }] }}
        loading={false}
        earlierLoading={false}
        error=""
        earlierError=""
        historyUnavailable={false}
        onLoadEarlier={vi.fn()}
        onRestart={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Copy reference' }));
    expect(writeText).toHaveBeenCalledWith(group ? tokens[2] : tokens[1]);
  },
);
it.each([403, 404, 200])(
  'fails closed on denied, missing or mismatched messages (%s)',
  async (status) => {
    const request = vi.fn(async () =>
      Response.json({ ok: true, turn: { id: 'not-it', content: 'restricted' } }, { status }),
    );
    vi.stubGlobal('fetch', request);
    render(
      <ReferenceReader
        target={{ kind: 'message', agentId: 'a', sessionId: 'mod:session', id: 'x' }}
        agents={[]}
        operatorName="You"
        close={() => {}}
      />,
    );
    expect((await screen.findByRole('alert')).textContent).toMatch(/unavailable/);
    expect(screen.queryByText('restricted')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      '/api/references?reference=' + encodeURIComponent(tokens[1]),
      expect.anything(),
    );
  },
);
it('never follows a supplied Forge URL outside the selected job and artifact', async () => {
  const request = vi.fn(async () =>
    Response.json({
      ok: true,
      artifact: {
        id: '22222222-2222-2222-2222-222222222222',
        downloadUrl: '/api/mods/other/record',
        mimeType: 'image/png',
      },
    }),
  );
  vi.stubGlobal('fetch', request);
  const target = parseReference(forge);
  if (target?.kind !== 'forge') throw Error();
  render(<ReferenceReader target={target} agents={[]} operatorName="You" close={() => {}} />);
  await screen.findByRole('alert');
  expect(request).toHaveBeenCalledTimes(1);
});
