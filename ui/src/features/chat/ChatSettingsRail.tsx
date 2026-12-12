import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { rovingKeys } from '../../app/keyboardWidgets';

export type ChatSettingsSide = 'left' | 'right';
const tabs = { agent: 'Agent', room: 'Sessions', group: 'Group Chat' } as const;
export type ChatSettingsTab = keyof typeof tabs;

export function ChatSettingsRail({
  side,
  open,
  tab,
  onTab,
  onClose,
  agent,
  room,
  group,
  error,
  onRetry,
}: {
  side: ChatSettingsSide;
  open: boolean;
  tab: ChatSettingsTab;
  onTab: (tab: ChatSettingsTab) => void;
  onClose: () => void;
  agent: ReactNode;
  room: ReactNode;
  group: ReactNode;
  error?: string;
  onRetry?: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open) close.current?.focus({ preventScroll: true });
  }, [open, side]);
  return (
    <aside
      id="conversation-settings-rail"
      className={`${side}-rail chat-settings-rail`}
      hidden={!open}
      aria-label="Chat Settings"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div className="rail-head">
        <span>Chat Settings</span>
        <button type="button" ref={close} aria-label="Close Chat Settings" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="chat-settings-content">
        <div
          className="chat-settings-tabs"
          role="tablist"
          aria-label="Chat Settings sections"
          onKeyDown={(event) => rovingKeys(event, '[role="tab"]')}
        >
          {(Object.keys(tabs) as ChatSettingsTab[]).map((item) => (
            <button
              type="button"
              key={item}
              id={`chat-settings-tab-${item}`}
              role="tab"
              aria-controls={`chat-settings-${item}`}
              aria-selected={tab === item}
              tabIndex={tab === item ? 0 : -1}
              onClick={() => onTab(item)}
            >
              {tabs[item]}
            </button>
          ))}
        </div>
        {error && tab !== 'group' && (
          <div className="chat-settings-error">
            <p className="error" role="alert">
              {error}
            </p>
            {onRetry && (
              <button type="button" onClick={onRetry}>
                Retry loading
              </button>
            )}
          </div>
        )}
        <div
          role="tabpanel"
          id="chat-settings-agent"
          aria-labelledby="chat-settings-tab-agent"
          hidden={tab !== 'agent'}
        >
          {agent}
        </div>
        <div
          role="tabpanel"
          id="chat-settings-room"
          aria-labelledby="chat-settings-tab-room"
          hidden={tab !== 'room'}
        >
          {room}
        </div>
        <div
          role="tabpanel"
          id="chat-settings-group"
          aria-labelledby="chat-settings-tab-group"
          hidden={tab !== 'group'}
        >
          {group}
        </div>
      </div>
    </aside>
  );
}
