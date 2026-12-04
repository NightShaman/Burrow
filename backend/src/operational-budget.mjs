// Optional deployment overrides. Defaults remain sufficient for ordinary use;
// invalid explicit configuration fails visibly rather than reverting silently.
export function operationalBudget(name, fallback, { env = process.env, max = Number.MAX_SAFE_INTEGER } = {}) {
  const supplied = env[name];
  if (supplied === undefined || supplied === '') return fallback;
  const value = Number(supplied);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name.toLowerCase()}_invalid`);
  return value;
}
