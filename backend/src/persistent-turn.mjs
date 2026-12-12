// Authority is one admitted turn, not a connection, session, or model attempt.
const active = new Map();
const key = ({ agentId, sessionId, runId }) => JSON.stringify([agentId, sessionId, runId]);
const hour = 3600000;
const iso = (ms) => new Date(ms).toISOString();
const valid = (n) => Number.isInteger(n) && n >= 1 && n <= 24;
export function initialBudget(hours, startedAt) {
  if (!valid(hours)) throw new Error('persistent_hours_invalid');
  return { startedAt, hours, deadline: iso(Date.parse(startedAt) + hours * hour), extensions: [] };
}
export function readPersistent(identity) {
  return active.get(key(identity))?.snapshot() ?? null;
}
export function extendPersistent(identity) {
  return active.get(key(identity))?.extend(identity.hours) ?? null;
}
export function startPersistent(identity, initial, { signal, now = Date.now, persist, event } = {}) {
  const id = key(identity);
  if (active.has(id)) throw new Error('persistent_run_duplicate');
  let state = structuredClone(initial),
    timer,
    closed = false,
    pending = false;
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const remaining = () => Date.parse(state.deadline) - now();
  const expire = () =>
    controller.abort(Object.assign(new Error('Time budget exhausted.'), { code: 'persistent_budget_exhausted' }));
  function schedule() {
    clearTimeout(timer);
    if (closed || combined.aborted) return;
    const ms = remaining();
    if (!(ms > 0)) return expire();
    timer = setTimeout(schedule, Math.min(ms, 2147483647));
    timer.unref();
  }
  const turn = {
    providerDeadlines: new Map(),
    runId: identity.runId,
    signal: combined,
    now,
    snapshot: () => structuredClone(state),
    check() {
      if (!(remaining() > 0)) expire();
      combined.throwIfAborted();
    },
    expired: () => combined.aborted && combined.reason === controller.signal.reason,
    async extend(hours) {
      if (!valid(hours) || closed || combined.aborted || pending || remaining() <= 0) return null;
      pending = true;
      try {
        const next = {
          ...state,
          hours: state.hours + hours,
          deadline: iso(Date.parse(state.deadline) + hours * hour),
          extensions: [...state.extensions, { at: iso(now()), hours }],
        };
        await persist?.(next);
        if (closed || combined.aborted || remaining() <= 0) return null;
        state = next;
        schedule();
        await event?.('persistent-extended', turn.snapshot());
        return turn.snapshot();
      } finally {
        pending = false;
      }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      if (active.get(id) === turn) active.delete(id);
    },
  };
  active.set(id, turn);
  schedule();
  return turn;
}
