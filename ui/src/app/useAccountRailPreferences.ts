import { useMemo, useSyncExternalStore } from 'react';
import { accountStatusOrderKey, readAccountRailPreferences } from './accountOrderStorage';
import { readStorage, subscribeStorageWrites } from './browserStorage';

function subscribe(listener: () => void) {
  return subscribeStorageWrites((key) => {
    if (key === accountStatusOrderKey) listener();
  });
}

const readRawPreferences = () => readStorage(accountStatusOrderKey);
const readServerSnapshot = () => null;

export function useAccountRailPreferences() {
  const rawPreferences = useSyncExternalStore(subscribe, readRawPreferences, readServerSnapshot);
  return useMemo(readAccountRailPreferences, [rawPreferences]);
}
