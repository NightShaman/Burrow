import { chatAgents } from '../../app/agentCatalog';
import type { Agent } from '../../app/types';
import type { useChatComposers } from '../chat/useChatComposers';
import { rovingKeys } from '../../app/keyboardWidgets';
import type { useGroupActivity } from './useGroupActivity';
import { useState, useRef, type ReactNode } from 'react';

export function GroupChatPanel({
  agents,
  group,
  activity,
  activeRoomId,
  activeMemberCount,
  participantControls,
}: {
  agents: Agent[];
  activity: Pick<ReturnType<typeof useGroupActivity>, 'enabled' | 'toggle' | 'unavailable'>;
  group: ReturnType<typeof useChatComposers>['group'];
  activeRoomId?: string;
  activeMemberCount?: number;
  participantControls?: ReactNode;
}) {
  const [menu, setMenu] = useState<string>();
  const [editing, setEditing] = useState<string>();
  const [saving, setSaving] = useState(false);
  const actionTrigger = useRef<HTMLButtonElement | null>(null);
  const finishRename = () => {
    setEditing(undefined);
    if (
      document.activeElement === document.body ||
      document.activeElement?.closest('.group-room-rename')
    )
      actionTrigger.current?.focus();
  };
  const toggleCreate = useRef<HTMLButtonElement>(null);
  const closeCreate = () => {
    group.close();
    toggleCreate.current?.focus();
  };
  return (
    <div className="group-chat-panel">
      <div className="group-room-picker" aria-label="Existing group chats">
        <header className="group-panel-heading">
          <h3>Rooms</h3>
          <button
            className="secondary"
            type="button"
            aria-expanded={group.isOpen}
            aria-controls="create-group-room"
            ref={toggleCreate}
            onClick={group.isOpen ? closeCreate : group.open}
            disabled={group.isCreating || group.isDeleting}
          >
            New room
          </button>
        </header>
        {activity.unavailable && <p role="status">Room activity unavailable. Retrying…</p>}
        {group.roomsLoading && !group.rooms.length && <p role="status">Loading rooms…</p>}
        {group.roomsError && (
          <div>
            <p role="alert">{group.roomsError}</p>
            <button className="secondary" type="button" onClick={group.reload}>
              Retry
            </button>
          </div>
        )}
        {group.rooms.length > 0 ? (
          <ul>
            {group.rooms.map((room) => {
              const count =
                (activeRoomId === room.id ? activeMemberCount : undefined) ??
                room.participantAgentIds.length;
              return (
                <li key={room.id}>
                  <div className="group-room-actions">
                    <button
                      type="button"
                      disabled={group.isDeleting}
                      aria-current={activeRoomId === room.id || undefined}
                      onClick={() => group.openExisting(room)}
                    >
                      <strong>{room.name}</strong>
                      <small>
                        {count} {count === 1 ? 'member' : 'members'}
                      </small>
                    </button>
                    <label className="room-auto-open">
                      Auto-open
                      <input
                        type="checkbox"
                        role="switch"
                        className="a2a-default-switch"
                        aria-label={`Auto-open ${room.name}`}
                        checked={activity.enabled.includes(room.id)}
                        disabled={group.isDeleting}
                        onChange={(event) => activity.toggle(room.id, event.target.checked)}
                      />
                    </label>
                    <div
                      className="room-options"
                      onBlur={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget)) setMenu(undefined);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape' && menu === room.id) {
                          event.preventDefault();
                          setMenu(undefined);
                          actionTrigger.current?.focus();
                        }
                      }}
                    >
                      <button
                        type="button"
                        className="room-more"
                        aria-label={`Room options for ${room.name}`}
                        aria-haspopup="menu"
                        aria-expanded={menu === room.id}
                        disabled={group.isDeleting || saving}
                        onClick={(event) => {
                          actionTrigger.current = event.currentTarget;
                          setMenu(menu === room.id ? undefined : room.id);
                        }}
                      >
                        <span aria-hidden="true">⋮</span>
                      </button>
                      {menu === room.id && (
                        <div
                          className="room-menu"
                          role="menu"
                          aria-label={`Options for ${room.name}`}
                          onKeyDown={(event) => rovingKeys(event, '[role="menuitem"]', false)}
                        >
                          <button
                            autoFocus
                            role="menuitem"
                            tabIndex={-1}
                            type="button"
                            aria-label={`Rename ${room.name}`}
                            onClick={() => {
                              setMenu(undefined);
                              group.cancelDelete();
                              setEditing(room.id);
                            }}
                          >
                            Rename
                          </button>
                          <button
                            role="menuitem"
                            tabIndex={-1}
                            type="button"
                            aria-label={`Delete ${room.name}`}
                            onClick={() => {
                              setMenu(undefined);
                              setEditing(undefined);
                              group.requestDelete(room);
                            }}
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                  {editing === room.id && (
                    <RenameRoom
                      room={room}
                      saving={saving}
                      setSaving={setSaving}
                      onClose={finishRename}
                      rename={group.renameRoom}
                    />
                  )}
                  {group.deleteTarget?.id === room.id && (
                    <div
                      className="group-room-confirm"
                      role="group"
                      aria-label={`Confirm deletion of ${room.name}`}
                    >
                      <p>
                        Delete “{room.name}” and its transcript? Active group activity will stop.
                        Individual chats are kept.
                      </p>
                      {group.deleteError && (
                        <p role="alert" className="session-dialog-error">
                          {group.deleteError}
                        </p>
                      )}
                      <button
                        type="button"
                        className="secondary"
                        disabled={group.isDeleting}
                        autoFocus
                        onClick={() => {
                          group.cancelDelete();
                          actionTrigger.current?.focus();
                        }}
                      >
                        Keep group
                      </button>
                      <button
                        type="button"
                        className="danger"
                        disabled={group.isDeleting}
                        onClick={() => void group.deleteGroup()}
                      >
                        {group.isDeleting ? 'Deleting…' : 'Delete group'}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          !group.roomsLoading && !group.roomsError && <p>No group chats yet.</p>
        )}
      </div>
      {participantControls}
      <form
        id="create-group-room"
        hidden={!group.isOpen}
        onSubmit={(event) => {
          event.preventDefault();
          void group.create();
        }}
      >
        {group.isOpen && (
          <>
            <label htmlFor="new-group-name">Group name</label>
            <input
              className="chat-compact-select"
              id="new-group-name"
              autoFocus
              value={group.name}
              onChange={(event) => group.setName(event.target.value)}
              placeholder="Design review"
              maxLength={240}
              disabled={group.isCreating}
            />
            <fieldset className="group-participants">
              <legend>Participants</legend>
              <div className="group-participant-grid">
                {chatAgents(agents).map((agent) => (
                  <label className="group-participant" key={agent.id}>
                    <input
                      type="checkbox"
                      checked={group.agentIds.includes(agent.id)}
                      onChange={() => group.toggleAgent(agent.id)}
                      disabled={group.isCreating}
                    />
                    <span className="group-participant-avatar" aria-hidden="true">
                      {agent.avatar.startsWith('data:image/') ? (
                        <img src={agent.avatar} alt="" />
                      ) : (
                        agent.name.slice(0, 1).toUpperCase() || '?'
                      )}
                    </span>
                    <span className="group-participant-name">{agent.name}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            {group.error && (
              <p className="session-dialog-error" role="alert">
                {group.error}
              </p>
            )}
            <footer>
              <button
                className="secondary"
                type="button"
                onClick={closeCreate}
                disabled={group.isCreating}
              >
                Cancel
              </button>
              <button className="primary" type="submit" disabled={group.isCreating}>
                {group.isCreating ? 'Creating…' : 'Create group chat'}
              </button>
            </footer>
          </>
        )}
      </form>
    </div>
  );
}

function RenameRoom({
  room,
  saving,
  setSaving,
  onClose,
  rename,
}: {
  room: { id: string; name: string };
  saving: boolean;
  setSaving: (value: boolean) => void;
  onClose: () => void;
  rename: (id: string, name: string) => Promise<void>;
}) {
  const [name, setName] = useState(room.name);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const valid = name.trim() && name.trim() !== room.name;
  async function save() {
    if (!valid || saving) return;
    setSaving(true);
    setError('');
    try {
      await rename(room.id, name);
      onClose();
    } catch (reason) {
      setError(`Could not rename room: ${(reason as Error).message}`);
      input.current?.focus();
    } finally {
      setSaving(false);
    }
  }
  return (
    <form
      className="group-room-confirm group-room-rename"
      aria-label={`Rename ${room.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (!saving) onClose();
        }
      }}
    >
      <input
        ref={input}
        className="chat-compact-select"
        aria-label="New room name"
        value={name}
        autoFocus
        onFocus={(event) => event.currentTarget.select()}
        readOnly={saving}
        onChange={(event) => {
          setName(event.target.value);
          setError('');
        }}
      />
      {error && (
        <p role="alert" className="session-dialog-error">
          {error}
        </p>
      )}
      <button type="button" className="secondary" disabled={saving} onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="primary" disabled={!valid || saving}>
        {saving ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
