import { useEffect, useState } from 'react';
import {
  listDecisions,
  watchDecisions,
  type DecisionPage,
  type DecisionStatus,
  type OperatorDecision,
} from './operatorDecisionsApi';

export function useDecisionEvents(refresh: () => void) {
  useEffect(() => {
    const controller = new AbortController();
    let retry: number | undefined;
    let delay = 1_000;
    const connect = async () => {
      try {
        await watchDecisions(controller.signal, () => {
          delay = 1_000;
          refresh();
        });
      } catch {
        // The list remains usable; a reconnect's initial message reconciles missed changes.
      }
      if (!controller.signal.aborted) {
        retry = window.setTimeout(() => void connect(), delay);
        delay = Math.min(delay * 2, 30_000);
      }
    };
    void connect();
    window.addEventListener('focus', refresh);
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);
}

export function useDecisionPages(status: DecisionStatus, enabled: boolean, revision: number) {
  const [page, setPage] = useState<DecisionPage | null>(null);
  const [depth, setDepth] = useState(1);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    void (async () => {
      const rows = new Map<string, OperatorDecision>();
      let result = await listDecisions(status, null, controller.signal);
      const pendingCount = result.pendingCount;
      for (let i = 1; ; i++) {
        if (controller.signal.aborted) return;
        result.decisions.forEach((item) => rows.set(item.id, item));
        if (i >= depth || result.nextCursor === null) break;
        result = await listDecisions(status, result.nextCursor, controller.signal);
      }
      setPage({ ...result, pendingCount, decisions: [...rows.values()] });
    })()
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [status, enabled, revision, depth]);

  return { page, loading, failed, loadMore: () => setDepth((value) => value + 1) };
}
