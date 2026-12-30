// Membership only. Enablement, credentials, grants and session pins are checked by callers.
const catalog = {
  burrow: { defaultEligible: true, legacyProfile: true },
  codex: { native: true, defaultEligible: true, legacyProfile: true },
  claude: { native: true, defaultEligible: true, legacyProfile: true },
  gemini: { native: true },
  antigravity: { native: true },
};
export const MINION_HARNESSES = Object.freeze(Object.keys(catalog));
const withFlag = flag => Object.freeze(MINION_HARNESSES.filter(id => catalog[id][flag] === true));
export const NATIVE_HARNESSES = withFlag('native');
export const DEFAULT_ELIGIBLE_HARNESSES = withFlag('defaultEligible');
export const MINION_PROFILE_HARNESSES = withFlag('legacyProfile');
