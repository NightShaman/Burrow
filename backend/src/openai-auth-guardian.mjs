import { isProviderPool } from './provider-pool-settings.mjs';
import { operationalEvent } from './operational-log.mjs';

const HOUR = 3_600_000;
const RETRY = 300_000;

// An idle account must not depend on a conversation to rotate credentials.
// The store checks age under the same lock as forced 401 recovery.
export function startOpenAiAuthGuardian(store, { logger = console, clock = Date.now, random = Math.random,
  schedule = setTimeout, cancel = clearTimeout } = {}) {
  let stopped = false, running, timer, nextScan = 0, scanDelay = 0;
  const retries = new Map();
  async function sweep() {
    const now = clock();
    const scan = now >= nextScan;
    let ids;
    if (scan) {
      const accounts = await store.list({ migrateLegacy: false });
      ids = accounts.filter(c => !isProviderPool(c) && !c.pool && c.auth?.type === 'oauth'
        && /^openai$/i.test(c.auth.provider)).map(c => c.id);
      for (const id of retries.keys()) if (!ids.includes(id)) retries.delete(id);
      nextScan = now + 6 * HOUR + Math.floor(random() * RETRY);
      scanDelay = 0;
    } else ids = [...retries.keys()];
    const queue = ids.filter(id => (retries.get(id)?.at ?? 0) <= now).values();
    async function worker() {
      for (const id of queue) {
        if (stopped) return;
        try {
          await store.maintainOpenAiAuth(id, { nowMs: clock() });
          retries.delete(id);
        } catch (error) {
          // The store logs sanitized failures. Leave permanent errors for the
          // next regular scan; never hammer a rejected refresh credential.
          if (error.reauthRequired || error.message === 'model_connection_not_found') { retries.delete(id); continue; }
          const delay = Math.min(HOUR, 2 * (retries.get(id)?.delay || RETRY / 2));
          retries.set(id, { delay, at: Math.max(clock() + delay, error.retryAt || 0) });
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);
  }
  function tick() {
    if (stopped || running) return;
    running = sweep().catch(() => {
      scanDelay = Math.min(HOUR, 2 * (scanDelay || RETRY / 2));
      nextScan = clock() + scanDelay;
      operationalEvent(logger, 'model_auth_refresh_failed', { stage: 'guardian_scan' }, { component: 'models' });
    }).finally(() => {
      running = null;
      if (stopped) return;
      let due = nextScan;
      if (!scanDelay) for (const retry of retries.values()) due = Math.min(due, retry.at);
      timer = schedule(tick, Math.max(1, due - clock()));
      timer.unref?.();
    });
    return running;
  }
  function stop() { stopped = true; cancel(timer); }
  tick();
  return { stop, async close() { stop(); await running; } };
}
