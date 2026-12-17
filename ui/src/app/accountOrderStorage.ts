import { antigravityGroups, type AntigravityGroup } from './antigravityUsage';
import { readStoredValue, writeStoredValue } from './browserStorage';

export const accountStatusOrderKey = 'hc.accountStatusOrder';

const accountOrderVersion = 1;
const accountOrderLimit = 100;
const accountPreferencesVersion = 2;

type HiddenAntigravityGroup = { connectionId: string; group: AntigravityGroup };
type AccountRailPreferences = {
  order: string[];
  hiddenIds: string[];
  hiddenAntigravityGroups?: HiddenAntigravityGroup[];
};

function isHiddenAntigravityGroup(value: unknown): value is HiddenAntigravityGroup {
  return (
    !!value &&
    typeof value === 'object' &&
    'connectionId' in value &&
    typeof value.connectionId === 'string' &&
    'group' in value &&
    antigravityGroups.some((group) => group === value.group)
  );
}

export function isAntigravityGroupHidden(
  hiddenGroups: AccountRailPreferences['hiddenAntigravityGroups'],
  connectionId: string,
  group: AntigravityGroup,
) {
  return (
    hiddenGroups?.some((entry) => entry.connectionId === connectionId && entry.group === group) ??
    false
  );
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function normalizeAccountIds(value: unknown, limit = Infinity): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((id) => {
    if (typeof id !== 'string' || !id || seen.has(id) || seen.size >= limit) return [];
    seen.add(id);
    return [id];
  });
}

export function readAccountOrder(key: string, storage?: Storage | null): string[] {
  const stored = readStoredValue({
    key,
    version: accountOrderVersion,
    fallback: [],
    validate: isStringList,
    decodeLegacy: (_raw, parsed) => normalizeAccountIds(parsed, accountOrderLimit),
    storage,
  });
  return normalizeAccountIds(stored, accountOrderLimit);
}

export function writeAccountOrder(key: string, order: string[], storage?: Storage | null) {
  writeStoredValue(
    key,
    accountOrderVersion,
    normalizeAccountIds(order, accountOrderLimit),
    storage,
  );
}

function isAccountRailPreferences(value: unknown): value is AccountRailPreferences {
  return (
    !!value &&
    typeof value === 'object' &&
    'order' in value &&
    isStringList(value.order) &&
    'hiddenIds' in value &&
    isStringList(value.hiddenIds)
  );
}

export function readAccountRailPreferences(): AccountRailPreferences {
  const stored = readStoredValue<AccountRailPreferences | null>({
    key: accountStatusOrderKey,
    version: accountPreferencesVersion,
    fallback: null,
    validate: isAccountRailPreferences,
  });
  if (!stored) return { order: readAccountOrder(accountStatusOrderKey), hiddenIds: [] };
  return {
    order: normalizeAccountIds(stored.order),
    hiddenIds: normalizeAccountIds(stored.hiddenIds),
    ...(Array.isArray(stored.hiddenAntigravityGroups) && {
      hiddenAntigravityGroups: stored.hiddenAntigravityGroups.filter(isHiddenAntigravityGroup),
    }),
  };
}

export function writeAccountRailPreferences(preferences: AccountRailPreferences) {
  writeStoredValue(accountStatusOrderKey, accountPreferencesVersion, preferences);
}
