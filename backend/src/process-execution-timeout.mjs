// Shared local/remote operational budget; Node timers cannot safely exceed this range.
export const DEFAULT_PROCESS_TIMEOUT_MS = 300_000;
export const MAX_PROCESS_TIMEOUT_MS = 2_147_483_647;
export function validProcessTimeout(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_PROCESS_TIMEOUT_MS;
}
export function processTimeout(value = DEFAULT_PROCESS_TIMEOUT_MS) {
  if (!validProcessTimeout(value)) throw new Error('process_timeout_invalid');
  return value;
}
