import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Archive } from './ArchivePage';
import { archiveTurnText } from './ArchiveReaders';
import { archiveDayBounds } from './archiveRepository';
import type { SessionTurn } from '../../app/api';

const day = '2026-12-06';
const ts = `${day}T12:00:00Z`;
const room = {
  agentId: '@group-channel',
  agentName: 'Group chat',
  kind: 'group-channel',
  channelId: 'default',
  id: 'default',
  sessionId: 'default',
  title: 'default',
  participantAgentIds: ['alpha', 'beta'],
  participants: [
    { id: 'alpha', name: 'Alpha' },
    { id: 'beta', name: 'Beta' },
  ],
  matchedDate: day,
  updatedAt: '2026-12-07T14:00:00Z',
  turnCount: 3,
  archived: false,
};
const upload: SessionTurn = {
  id: 'upload',
  role: 'user',
  content: '',
  ts,
  metadata: {
    attachmentAgentId: 'alpha',
    attachments: [
      { name: 'résumé.txt', type: 'text/plain', artifactPath: 'attachments/résumé.txt' },
    ],
  },
};
const audio: SessionTurn = {
  id: 'audio',
  role: 'user',
  content: '',
  ts,
  metadata: {
    fromAgentId: 'beta',
    fromAgentName: 'Recorded Béta',
    attachmentAgentId: 'alpha',
    outputArtifacts: [
      {
        kind: 'audio',
        name: 'result.wav',
        storageReference: 'generated/result.wav',
        mimeType: 'audio/wav',
      },
    ],
  },
};
const scheduled: SessionTurn = {
  id: 'scheduled',
  role: 'system',
  content: 'Room trigger',
  ts,
  metadata: { sender: 'scheduler' },
};

function mockCore(unavailable = false, rejectCursor = false, includeRealAgent = false) {
  let latestRequests = 0;
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const requests: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input, 'http://localhost');
      requests.push(url);
      const q = url.searchParams;
      if (url.pathname === '/api/archive/calendar')
        return json({ ok: true, kind: q.get('kind'), month: q.get('month'), dates: [day] });
      if (url.pathname === '/api/archive/sessions')
        return json({
          sessions: includeRealAgent
            ? [
                room,
                {
                  ...room,
                  agentId: 'group-channel',
                  agentName: 'Real agent',
                  kind: undefined,
                  title: 'Private conversation',
                },
              ]
            : [room],
          hasMore: false,
          nextCursor: null,
        });
      if (url.pathname === '/api/archive/sessions/%40group-channel/default') {
        if (unavailable)
          return json({ ok: false, error: 'archive_group_history_unavailable' }, 409);
        const earlier = q.has('before');
        if (rejectCursor && q.get('before') === 'room-cursor')
          return json({ error: { code: 'archive_cursor_invalid', message: 'Stale cursor' } }, 409);
        if (!earlier) latestRequests += 1;
        return json({
          ok: true,
          session: { ...room, turns: earlier ? [upload] : [audio, scheduled] },
          hasMore: !earlier,
          nextCursor: earlier ? null : latestRequests === 1 ? 'room-cursor' : 'fresh-cursor',
        });
      }
      return json({}, 404);
    }),
  );
  return requests;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('filters and pages a room transcript in retained order, fetching media from its recorded owner', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 6, 12));
  const requests = mockCore();
  const { container } = render(<Archive agents={[]} operatorName="Rob" />);
  fireEvent.change(screen.getByRole('combobox', { name: 'Filter by agent' }), {
    target: { value: '@group-channel' },
  });
  fireEvent.click(
    await screen.findByRole('button', { name: `Select ${day}, has archived records` }),
  );
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Alpha' } });
  const card = await screen.findByRole('button', { name: /Group chat.*default.*Alpha, Beta/ });
  expect(card.textContent).not.toContain('From Default');
  fireEvent.click(card);
  await screen.findByText('result.wav');
  expect(screen.queryByText(/From Default/)).toBeNull();
  expect(screen.getByText('Recorded Béta')).toBeTruthy();
  expect(screen.getByText('Recorded Béta').closest('article')?.classList.contains('agent')).toBe(
    true,
  );
  expect(archiveTurnText(audio, 'Group chat', new Map(), 'Rob', undefined, true)).toContain(
    'Recorded Béta',
  );
  expect(archiveTurnText(audio, 'Alpha', new Map(), 'Rob')).toContain('Rob');
  expect(screen.getByText('Scheduler')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Load earlier messages' }));
  await screen.findByText('résumé.txt');
  const ordered = Array.from(container.querySelectorAll('.archive-turn'));
  expect(
    ordered.map((node) => within(node as HTMLElement).getAllByRole('strong')[0].textContent),
  ).toEqual(['Rob', 'Recorded Béta', 'Scheduler']);
  fireEvent.click(screen.getByRole('button', { name: 'Download résumé.txt' }));
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  await waitFor(() =>
    expect(requests.map(({ pathname }) => pathname)).toEqual(
      expect.arrayContaining([
        '/api/attachments/alpha/attachments/r%C3%A9sum%C3%A9.txt',
        '/api/generated-artifacts/alpha/generated%2Fresult.wav',
      ]),
    ),
  );
  expect(
    requests.some(
      ({ pathname, searchParams }) =>
        pathname === '/api/archive/calendar' && searchParams.get('agentId') === '@group-channel',
    ),
  ).toBe(true);
  expect(
    requests.some(
      ({ pathname, searchParams }) =>
        pathname === '/api/archive/sessions' &&
        searchParams.get('agentId') === '@group-channel' &&
        searchParams.get('date') === day &&
        searchParams.get('q') === 'Alpha',
    ),
  ).toBe(true);
  const detail = requests.filter(
    ({ pathname }) => pathname === '/api/archive/sessions/%40group-channel/default',
  );
  expect(detail.map(({ searchParams }) => Object.fromEntries(searchParams))).toEqual([
    { limit: '100', ...archiveDayBounds(day) },
    { limit: '100', ...archiveDayBounds(day), before: 'room-cursor' },
  ]);
  expect(archiveTurnText(audio, 'Group chat')).toContain(
    '/api/generated-artifacts/alpha/generated%2Fresult.wav',
  );
});

it('shows unavailable retained room history as an error, not an empty transcript', async () => {
  mockCore(true);
  render(<Archive agents={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Group chat.*default/ }));
  expect(await screen.findByText('Retained group chat history is unavailable.')).toBeTruthy();
  expect(screen.queryByText('This conversation has no readable chat turns.')).toBeNull();
});

it('offers only restart after a stale cursor and pages with the fresh cursor', async () => {
  const requests = mockCore(false, true);
  render(<Archive agents={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Group chat.*default/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Load earlier messages' }));

  const restart = await screen.findByRole('button', { name: 'Restart from latest' });
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Load earlier messages' })).toBeNull();
  expect(screen.getByText('Room trigger')).toBeTruthy();

  fireEvent.click(restart);
  fireEvent.click(await screen.findByRole('button', { name: 'Load earlier messages' }));
  await screen.findByText('résumé.txt');
  expect(
    requests
      .filter(({ pathname }) => pathname === '/api/archive/sessions/%40group-channel/default')
      .map(({ searchParams }) => searchParams.get('before')),
  ).toEqual([null, 'room-cursor', null, 'fresh-cursor']);
});

it('keeps the real group-channel agent distinct from the group source and as a valid attachment owner', async () => {
  const requests = mockCore(false, false, true);
  render(<Archive agents={[{ id: 'group-channel', name: 'Real agent' } as any]} />);
  expect(await screen.findByRole('button', { name: /Group chat.*default/ })).toBeTruthy();
  expect(
    await screen.findByRole('button', { name: /Real agent.*Private conversation/ }),
  ).toBeTruthy();
  const filter = screen.getByRole('combobox', { name: 'Filter by agent' });
  expect(within(filter).getByRole('option', { name: 'Group chats' }).getAttribute('value')).toBe(
    '@group-channel',
  );
  expect(within(filter).getByRole('option', { name: 'Real agent' }).getAttribute('value')).toBe(
    'group-channel',
  );
  fireEvent.change(filter, { target: { value: 'group-channel' } });
  await waitFor(() =>
    expect(
      requests.some(
        ({ pathname, searchParams }) =>
          pathname === '/api/archive/sessions' && searchParams.get('agentId') === 'group-channel',
      ),
    ).toBe(true),
  );
  fireEvent.change(filter, { target: { value: '@group-channel' } });
  await waitFor(() =>
    expect(
      requests.some(
        ({ pathname, searchParams }) =>
          pathname === '/api/archive/sessions' && searchParams.get('agentId') === '@group-channel',
      ),
    ).toBe(true),
  );
  const memberTurn = {
    ...audio,
    metadata: { ...audio.metadata, attachmentAgentId: 'group-channel' },
  };
  expect(
    archiveTurnText(memberTurn, 'Group chat', new Map(), 'Rob', '@group-channel', true),
  ).toContain('/api/generated-artifacts/group-channel/generated%2Fresult.wav');
  const sentinelTurn = {
    ...audio,
    metadata: { ...audio.metadata, attachmentAgentId: '@group-channel', fromAgentId: undefined },
  };
  expect(
    archiveTurnText(sentinelTurn, 'Group chat', new Map(), 'Rob', '@group-channel', true),
  ).not.toContain('/api/generated-artifacts/');
});
