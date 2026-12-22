import { useEffect, useState } from 'react';
import { readStoredValue, writeStoredValue } from './browserStorage';
import type { Tab } from './types';

export const groupTabsStorageKey = 'hc.groupChatTabs';
const groupTabsStorageVersion = 2;

function isGroupTab(value: unknown): value is Tab {
  if (!value || typeof value !== 'object') return false;
  const tab = value as Partial<Tab>;
  return (
    tab.kind === 'group' &&
    typeof tab.id === 'string' &&
    typeof tab.channelId === 'string' &&
    typeof tab.label === 'string' &&
    (tab.targetId === undefined || typeof tab.targetId === 'string')
  );
}

function readGroups(storage?: Storage | null) {
  const saved = readStoredValue<{ tabs: unknown[]; autoOpen: string[] } | null>({
    key: groupTabsStorageKey,
    version: groupTabsStorageVersion,
    fallback: null,
    storage,
    validate: (v): v is { tabs: unknown[]; autoOpen: string[] } =>
      !!v &&
      typeof v === 'object' &&
      'tabs' in v &&
      Array.isArray(v.tabs) &&
      'autoOpen' in v &&
      Array.isArray(v.autoOpen),
  });
  const tabs =
    saved?.tabs ??
    readStoredValue<unknown[]>({
      key: groupTabsStorageKey,
      version: 1,
      fallback: [],
      validate: Array.isArray,
      decodeLegacy: (_raw, parsed) => (Array.isArray(parsed) ? parsed : undefined),
      storage,
    });
  return {
    tabs: tabs.filter(isGroupTab),
    autoOpen: [...new Set((saved?.autoOpen ?? []).filter((id) => typeof id === 'string' && id))],
  };
}

export function readPersistedGroupTabs(storage?: Storage | null): Tab[] {
  return readGroups(storage).tabs;
}

export function useAppTabs() {
  const [saved] = useState(() => readGroups());
  const [autoOpen, setAutoOpen] = useState(saved.autoOpen);
  const [tabs, setTabs] = useState<Tab[]>(() => [
    { id: 'chat', label: 'Chat', kind: 'chat' },
    ...saved.tabs,
  ]);
  const [activeTabId, setActiveTabId] = useState('chat');
  useEffect(() => {
    writeStoredValue(groupTabsStorageKey, groupTabsStorageVersion, {
      tabs: tabs.filter((tab) => tab.kind === 'group'),
      autoOpen,
    });
  }, [tabs, autoOpen]);
  return { tabs, setTabs, activeTabId, setActiveTabId, autoOpen, setAutoOpen };
}
