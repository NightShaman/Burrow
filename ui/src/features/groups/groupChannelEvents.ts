import { fetchApi } from '../../app/api';

/** Use the authenticated, deadline-bounded transport. Reconnects are owned by the page. */
export async function watchGroupChannel(
  channelId: string,
  signal: AbortSignal,
  onChange: () => void,
  onConnected: () => void,
) {
  const response = await fetchApi(`/api/group-channels/${encodeURIComponent(channelId)}/events`, {
    signal,
    headers: { accept: 'text/event-stream' },
  });
  if (
    !response.ok ||
    !response.headers.get('content-type')?.includes('text/event-stream') ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Group event stream unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  onConnected();
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      // SSE fields may be split across transport chunks, including CRLF pairs.
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (frame.length > 65_536) throw new Error('Group event frame exceeds limit');
        const lines = frame.split(/\r?\n/);
        const event = lines
          .find((line) => line.startsWith('event:'))
          ?.slice(6)
          .trim();
        if (event !== 'change') continue;
        const data = lines
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        try {
          if (JSON.parse(data)?.channelId === channelId) onChange();
        } catch {
          /* Ignore malformed notifications; fallback hydration remains available. */
        }
      }
      if (buffer.length > 65_536) throw new Error('Group event frame exceeds limit');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
