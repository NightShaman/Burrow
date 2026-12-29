import { useSyncExternalStore } from 'react';
import { api, type RuntimeHealth, type RuntimeMetrics } from './api';

type DetailedRuntimeHealth = RuntimeHealth & {
  runtime?: string;
  ui?: { authEnabled?: boolean; authMode?: string; authSource?: string };
  memory?: { configured?: boolean; owner?: string };
  model?: {
    configured?: boolean;
    providerName?: string;
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    contextWindow?: number;
    temperature?: number;
  };
  policy?: { packs?: number; enabledHardBlockCount?: number; hardBlockCount?: number };
  traces?: RuntimeHealth['traces'] & {
    rateLastHour?: { runs?: number; allocatedBytes?: number };
    retention?: { retention?: { traceMaxAgeDays?: number; traceMaxBytes?: number } };
  };
};

type Snapshot = {
  health: DetailedRuntimeHealth | null;
  metrics: RuntimeMetrics | null;
  updatedAt: Date | null;
  error: boolean;
};
const empty: Snapshot = { health: null, metrics: null, updatedAt: null, error: false };
let snapshot = empty;
const listeners = new Set<() => void>();
let timer: number | undefined;
let pending: AbortController | undefined;

async function refresh() {
  if (pending) return;
  const request = new AbortController();
  pending = request;
  const { signal } = request;
  try {
    const [health, metrics] = await Promise.all([
      api<DetailedRuntimeHealth>('/api/health', { signal }),
      api<RuntimeMetrics>('/api/metrics', { signal }),
    ]);
    if (signal.aborted) return;
    snapshot = { health, metrics, updatedAt: new Date(), error: false };
  } catch {
    if (signal.aborted) return;
    request.abort(); // Stop the sibling if only one endpoint failed.
    snapshot = { ...snapshot, error: true };
  } finally {
    if (pending === request) pending = undefined;
  }
  listeners.forEach((notify) => notify());
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    void refresh();
    timer = window.setInterval(refresh, 10_000);
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size) return;
    window.clearInterval(timer);
    pending?.abort();
    pending = undefined;
    snapshot = empty;
  };
}

const inactive = () => () => {};
const read = () => snapshot;
const waiting = () => empty;
export function useSystemStats(active: boolean) {
  return useSyncExternalStore(active ? subscribe : inactive, active ? read : waiting);
}
