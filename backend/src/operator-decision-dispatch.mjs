// Advisory only: the durable event feed read through
// context.operator.decisions.events({ cursor }) is the source of truth. This
// dispatch delivers at most one best-effort nudge per store event, exclusively
// to the installed mod that owns the decision. A lost nudge is recovered by the
// owner's own cursor catch-up; nothing here wakes an agent.
const EVENT_TYPE = /^[a-z][a-z_]{0,31}$/;

export function createOperatorDecisionDispatch({ decisions, getMods = () => [] } = {}) {
  if (typeof decisions?.subscribe !== 'function') throw new Error('mod_operator_decisions_unavailable');
  let closed = false;
  // Core's store supplies the owner; a mod never names the recipient.
  const notify = (value) => {
    if (closed) return;
    const modId = typeof value?.modId === 'string' ? value.modId : '';
    const id = typeof value?.id === 'string' ? value.id : '';
    const cursor = typeof value?.cursor === 'string' ? value.cursor : '';
    const type = typeof value?.type === 'string' && EVENT_TYPE.test(value.type) ? value.type : '';
    if (!modId || !id || !cursor || !type) return;
    for (const mod of getMods()) {
      if (mod?.id !== modId || mod.status !== 'loaded') continue;
      const host = mod.host;
      if (!host?.hasOperatorDecisionHandler || !host.isAvailable()) continue;
      // Never await or retry: an unavailable or slow owner must not hold the
      // store's notification path, and this is not a delivery receipt.
      void host.invoke('operator-decision-changed', { modId, id, type, cursor }).catch(() => {});
    }
  };
  const unsubscribe = decisions.subscribe(notify);
  return {
    close() {
      if (closed) return;
      closed = true;
      unsubscribe?.();
    },
  };
}
