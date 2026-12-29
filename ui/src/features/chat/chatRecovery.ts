import { api, type ArchiveRunResponse, type SessionTurn } from '../../app/api';

// A broken response is not a rejection. Only read evidence; never replay the POST.
export async function reconcileLostChat({
  agentId,
  sessionId,
  runId,
  signal,
  accepted,
  accept,
  refresh,
  notice,
}: {
  agentId: string;
  sessionId: string;
  runId: string;
  signal: AbortSignal;
  accepted: boolean;
  accept: () => void;
  refresh: (observe: (turns: SessionTurn[]) => void) => Promise<void>;
  notice: (message: string) => void;
}) {
  const query = new URLSearchParams({ agentId, sessionId });
  const path = `/api/archive/runs/${encodeURIComponent(runId)}?${query}`;
  const confirm = () => {
    if (!accepted && !signal.aborted) {
      accepted = true;
      accept();
    }
  };
  // One delayed read covers a terminal receipt racing the disconnect. Longer
  // runs remain under normal conversation polling, not a second live stream.
  let recorded: string | undefined;
  for (const delay of [0, 2000]) {
    if (delay)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    if (signal.aborted) return;
    const proof = recorded
      ? null
      : await api<ArchiveRunResponse>(path, { signal }).catch(() => null);
    if (signal.aborted) return;
    const run = proof?.run;
    const status =
      recorded ??
      (run && run.agentId === agentId && run.sessionId === sessionId && run.runId === runId
        ? run.execution?.status
        : undefined);
    const terminal =
      status === 'completed' ||
      status === 'failed' ||
      status === 'cancelled' ||
      status === 'interrupted' ||
      status === 'superseded';
    if (terminal) recorded = status;
    if (terminal || status === 'running') confirm();
    let loaded = false;
    await refresh((turns) => {
      loaded =
        status !== 'completed' ||
        turns.some((turn) => turn.role === 'assistant' && turn.runId === runId);
      if (turns.some((turn) => turn.role === 'user' && turn.runId === runId)) confirm();
    }).catch(() => {});
    if (signal.aborted) return;
    if (terminal) {
      notice(
        status === 'completed'
          ? loaded
            ? ''
            : 'Run completed, but the answer is not available in chat history.'
          : `Run ${status}. Check Proof for details.`,
      );
      if (loaded) return;
    } else
      notice(
        `${accepted ? 'Message accepted. ' : ''}Outcome unknown. Resending could repeat work.`,
      );
  }
}
