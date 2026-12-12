import { api, fetchApi, jsonMutation } from '../../app/api';

const endpoint = '/api/operator-decisions';
export type DecisionStatus = 'pending' | 'answered';
export type DecisionReply = { optionIndex: number } | { text: string };
export type OperatorDecision = {
  id: string;
  status: DecisionStatus;
  agentId: string | null;
  modId: string | null;
  sessionId: string | null;
  runId: string | null;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  workRef: string | null;
  question: string;
  context: string | null;
  options: string[];
  recommendation: string | null;
  createdAt: string;
  answer: {
    text: string;
    optionIndex: number | null;
    answeredAt: string;
    answeredBy: string;
  } | null;
};

export type DecisionPage = {
  ok: true;
  pendingCount: number;
  decisions: OperatorDecision[];
  nextCursor: string | null;
};

export function listDecisions(status: DecisionStatus, cursor: string | null, signal: AbortSignal) {
  const query = new URLSearchParams({ status });
  if (cursor !== null) query.set('cursor', cursor);
  return api<DecisionPage>(`${endpoint}?${query}`, { signal });
}

export function answerDecision(id: string, reply: DecisionReply) {
  return api<{ ok: true; decision: OperatorDecision }>(
    `${endpoint}/${encodeURIComponent(id)}/answer`,
    jsonMutation('POST', reply),
  );
}

/** Consume anonymous SSE messages as invalidations only; data always comes from the list API. */
export async function watchDecisions(signal: AbortSignal, onChange: () => void) {
  const response = await fetchApi(`${endpoint}/events`, {
    signal,
    headers: { accept: 'text/event-stream' },
  });
  if (
    !response.ok ||
    !response.headers.get('content-type')?.includes('text/event-stream') ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Decision event stream unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      buffer += decoder.decode(value, { stream: true });
      let changed = false;
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (frame.length > 65_536) throw new Error('Decision event frame exceeds limit');
        const lines = frame.split(/\r?\n/);
        const event = lines
          .find((line) => /^event(?::|$)/.test(line))
          ?.slice(6)
          .trim();
        changed ||=
          (!event || event === 'message') && lines.some((line) => /^data(?::|$)/.test(line));
      }
      if (buffer.length > 65_536) throw new Error('Decision event frame exceeds limit');
      if (changed) onChange();
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
