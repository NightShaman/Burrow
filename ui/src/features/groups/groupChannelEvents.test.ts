import { expect, it, vi } from 'vitest';
import { fetchApi } from '../../app/api';
import { watchGroupChannel } from './groupChannelEvents';
vi.mock('../../app/api', () => ({ fetchApi: vi.fn() }));

it('uses authenticated transport and parses split CRLF change frames only for the selected channel', async () => {
  const encoder = new TextEncoder();
  const chunks = [
    ': heartbeat\r\n\r\nevent: change\r',
    '\ndata: {"channelId":"other"}\r\n\r\nevent: change\r\ndata: {"channel',
    'Id":"room/one"}\r\n\r\nevent: change\ndata: malformed\n\n',
  ];
  vi.mocked(fetchApi).mockResolvedValue(
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  );
  const change = vi.fn();
  const connected = vi.fn();
  const signal = new AbortController().signal;
  await watchGroupChannel('room/one', signal, change, connected);
  expect(fetchApi).toHaveBeenLastCalledWith('/api/group-channels/room%2Fone/events', {
    signal,
    headers: { accept: 'text/event-stream' },
  });
  expect(connected).toHaveBeenCalledOnce();
  expect(change).toHaveBeenCalledOnce();
});

it.each([401, 429, 503])('rejects HTTP %s so the page can use fallback polling', async (status) => {
  vi.mocked(fetchApi).mockResolvedValue(new Response('', { status }));
  const connected = vi.fn();
  await expect(
    watchGroupChannel('one', new AbortController().signal, vi.fn(), connected),
  ).rejects.toThrow('unavailable');
  expect(connected).not.toHaveBeenCalled();
});

it('bounds unfinished event frames and cancels the reader', async () => {
  const cancel = vi.fn();
  vi.mocked(fetchApi).mockResolvedValue(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: ' + 'x'.repeat(65_536)));
        },
        cancel,
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  );
  await expect(
    watchGroupChannel('one', new AbortController().signal, vi.fn(), vi.fn()),
  ).rejects.toThrow('limit');
  expect(cancel).toHaveBeenCalledOnce();
});
