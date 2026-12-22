import { ProviderPoolMetrics } from './ProviderPoolMetrics';
import { rovingKeys } from './keyboardWidgets';
import type { Tab } from './types';

type DocumentTabsProps = {
  tabs: Tab[];
  unreadRooms?: string[];
  activeTabId: string;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
};

export function DocumentTabs({
  tabs,
  unreadRooms,
  activeTabId,
  onSelect,
  onClose,
}: DocumentTabsProps) {
  return (
    <div
      className="document-tabs"
      role="tablist"
      aria-label="Open documents"
      onKeyDown={(event) => rovingKeys(event, '[role="tab"]')}
    >
      {tabs.map((tab) => {
        const active = activeTabId === tab.id;
        const closeable = tab.kind === 'group';
        const unread =
          !active && closeable && tab.channelId && unreadRooms?.includes(tab.channelId);
        return (
          <div
            className={`document-tab${active ? ' active' : ''}${closeable ? ' closeable' : ''}${tab.kind === 'group' ? ' document-tab-group' : ''}`}
            key={tab.id}
          >
            <button
              className="document-tab-select"
              type="button"
              role="tab"
              tabIndex={active ? 0 : -1}
              aria-selected={active}
              aria-label={unread ? `${tab.label}, unread` : undefined}
              onClick={() => onSelect(tab.id)}
            >
              {unread && <span className="room-unread" aria-hidden="true" />}
              {tab.label}
            </button>
            {closeable && (
              <button
                className="document-tab-close"
                type="button"
                onClick={() => onClose(tab.id)}
                aria-label={`Close ${tab.label}`}
              >
                ×
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function AppStatusBar({
  runtimeVersion,
  registryStale,
}: {
  runtimeVersion?: string | null;
  registryStale?: boolean;
}) {
  return (
    <footer className="status-bar">
      {registryStale && (
        <span
          className="registry-stale"
          role="status"
          title="Agent registry refresh failed; showing the last known agents."
        >
          Agents stale
        </span>
      )}
      <ProviderPoolMetrics />
      <span className="status-version">v. {runtimeVersion ?? '—'}</span>
    </footer>
  );
}
