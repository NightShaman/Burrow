import { chatAgents } from '../../app/agentCatalog';
import { secureUuid } from '../../app/secureUuid';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { api, type SessionSummary } from '../../app/api';
import { retainedOperation, completeOperation } from '../../app/durableOperation';
import type { Agent, Tab } from '../../app/types';

type ChatComposerOptions = {
  agents?: Agent[];
  groupVisible?: boolean;
  onRoomDeleted?: (id: string) => void;
  activeTabId?: string;
  selectedAgentId: string;
  sessionId?: string;
  activeRunId: string | null;
  sessions: SessionSummary[];
  refreshSessions: (agentId?: string) => Promise<unknown>;
  selectSession: (sessionId: string) => void;
  reportError: (message: string) => void;
  clearError: () => void;
  tabs: Tab[];
  setTabs: Dispatch<SetStateAction<Tab[]>>;
  setActiveTabId: Dispatch<SetStateAction<string>>;
};

export function useChatComposers({
  agents,
  groupVisible = false,
  onRoomDeleted,
  activeTabId,
  sessionId = '',
  selectedAgentId,
  sessions,
  refreshSessions,
  selectSession,
  reportError,
  clearError,
  tabs,
  setTabs,
  setActiveTabId,
}: ChatComposerOptions) {
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const scopeKey = JSON.stringify([selectedAgentId, sessionId]);
  const scopeRef = useRef({ key: scopeKey });
  if (scopeRef.current.key !== scopeKey) scopeRef.current = { key: scopeKey };
  const scope = scopeRef.current;
  const mutationRef = useRef<object | null>(null);
  useEffect(
    () => () => {
      scopeRef.current = { key: 'unmounted' };
    },
    [],
  );
  useEffect(() => {
    mutationRef.current = null;
    setIsCreatingSession(false);
    setSessionError('');
    setIsSessionOpen(false);
  }, [scope]);
  const [isSessionOpen, setIsSessionOpen] = useState(false);
  const [isCreatingSession, setIsCreatingSession] = useState(false);
  const [sessionName, setSessionName] = useState('');
  const [sessionError, setSessionError] = useState('');
  const [isGroupOpen, setIsGroupOpen] = useState(false);
  const [isCreatingGroup, setIsCreatingGroup] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [groupAgentIds, setGroupAgentIds] = useState<string[]>([]);
  const [groupError, setGroupError] = useState('');
  const [rooms, setRooms] = useState<
    Array<{ id: string; name: string; participantAgentIds: string[] }>
  >([]);
  const deletedRooms = useRef(new Set<string>());
  const deletingRef = useRef(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [roomsLoading, setRoomsLoading] = useState(false);
  const [roomsError, setRoomsError] = useState('');
  const [roomListRevision, setRoomListRevision] = useState(0);
  const reloadRooms = () => setRoomListRevision((current) => current + 1);
  const syncTabNames = useCallback(
    (names: Map<string, string>) => {
      const labelFor = (tab: Tab) =>
        tab.kind === 'group' && tab.channelId ? names.get(tab.channelId) : undefined;
      if (!tabsRef.current.some((tab) => (labelFor(tab) ?? tab.label) !== tab.label)) return;
      setTabs((current) =>
        current.map((tab) => {
          const label = labelFor(tab);
          return label && label !== tab.label ? { ...tab, label } : tab;
        }),
      );
    },
    [setTabs],
  );
  const syncRoomName = useCallback(
    (id: string, name: string) => {
      syncTabNames(new Map([[id, name]]));
      setRooms((current) =>
        current.some((room) => room.id === id && room.name !== name)
          ? current.map((room) => (room.id === id ? { ...room, name } : room))
          : current,
      );
    },
    [syncTabNames],
  );
  const renameRoom = async (id: string, value: string) => {
    const name = value.trim();
    if (!name) throw new Error('Give the group chat a name.');
    const response = await api<{ ok: boolean; channel?: { id: string; name: string } }>(
      `/api/group-channels/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      },
    );
    if (!response.ok || response.channel?.id !== id || response.channel.name !== name)
      throw new Error('Invalid rename response.');
    syncRoomName(id, response.channel.name);
    reloadRooms();
  };
  const creatingGroup = useRef(false);
  const groupNavigation = useRef({ groupVisible, activeTabId });
  if (
    groupNavigation.current.groupVisible !== groupVisible ||
    groupNavigation.current.activeTabId !== activeTabId
  )
    groupNavigation.current = { groupVisible, activeTabId };
  useEffect(() => {
    if (!groupVisible) return;
    const controller = new AbortController();
    const isLive = () => !controller.signal.aborted;
    setRoomsLoading(true);
    setRoomsError('');
    void api<{ ok: boolean; channels: unknown }>('/api/group-channels', {
      signal: controller.signal,
    })
      .then((response) => {
        if (!isLive()) return;
        if (!response.ok || !Array.isArray(response.channels))
          throw new Error('Invalid room list from server.');
        const listed = response.channels.flatMap((value: unknown) => {
          if (!value || typeof value !== 'object') return [];
          const room = value as Record<string, unknown>;
          return typeof room.id === 'string' &&
            room.id &&
            !deletedRooms.current.has(room.id) &&
            typeof room.name === 'string'
            ? [
                {
                  id: room.id,
                  name: room.name,
                  participantAgentIds: Array.isArray(room.participantAgentIds)
                    ? room.participantAgentIds.filter((id): id is string => typeof id === 'string')
                    : [],
                },
              ]
            : [];
        });
        setRooms(listed);
        syncTabNames(new Map(listed.map((room) => [room.id, room.name])));
      })
      .catch((error: Error) => {
        if (isLive()) setRoomsError(`Could not load group chats: ${error.message}`);
      })
      .finally(() => {
        if (isLive()) setRoomsLoading(false);
      });
    return () => controller.abort();
  }, [groupVisible, roomListRevision, syncTabNames]);
  const openExistingGroup = useCallback(
    (room: { id: string; name: string }) => {
      if (
        deletingRef.current ||
        deletedRooms.current.has(room.id) ||
        !rooms.some((item) => item.id === room.id)
      )
        return;
      const existing = tabs.find((tab) => tab.kind === 'group' && tab.channelId === room.id);
      const tabId = existing?.id ?? `group:${room.id}`;
      if (!existing)
        setTabs((current) =>
          current.some((tab) => tab.kind === 'group' && tab.channelId === room.id)
            ? current
            : [...current, { id: tabId, label: room.name, kind: 'group', channelId: room.id }],
        );
      setActiveTabId(tabId);
      setDeleteTarget(null);
      setDeleteError('');
    },
    [rooms, setActiveTabId, setTabs, tabs],
  );

  const requestDelete = (room: { id: string; name: string }) => {
    if (deletingRef.current) return;
    setDeleteError('');
    setDeleteTarget(room);
  };
  const cancelDelete = () => {
    if (deletingRef.current) return;
    setDeleteTarget(null);
    setDeleteError('');
  };
  const deleteGroup = async () => {
    if (!deleteTarget || deletingRef.current) return;
    const target = deleteTarget;
    deletingRef.current = true;
    setIsDeleting(true);
    setDeleteError('');
    try {
      const response = await api<{ ok: boolean; id: string }>(
        `/api/group-channels/${encodeURIComponent(target.id)}`,
        { method: 'DELETE' },
      );
      if (!response.ok || response.id !== target.id) throw new Error('Invalid deletion response.');
      deletedRooms.current.add(target.id);
      onRoomDeleted?.(target.id);
      setRooms((current) => current.filter((room) => room.id !== target.id));
      setTabs((current) =>
        current.filter((tab) => tab.kind !== 'group' || tab.channelId !== target.id),
      );
      const removedIds = tabsRef.current
        .filter((tab) => tab.kind === 'group' && tab.channelId === target.id)
        .map((tab) => tab.id);
      setActiveTabId((current) => (removedIds.includes(current) ? 'chat' : current));
      setDeleteTarget(null);
    } catch (error) {
      setDeleteError(`Could not delete group chat: ${(error as Error).message}`);
    } finally {
      deletingRef.current = false;
      setIsDeleting(false);
    }
  };

  const openSession = useCallback(() => {
    setSessionError('');
    setIsSessionOpen(true);
  }, []);
  const closeSession = useCallback(() => {
    if (isCreatingSession) return;
    setIsSessionOpen(false);
    setSessionError('');
  }, [isCreatingSession]);
  const changeSessionName = useCallback((name: string) => {
    setSessionName(name);
    setSessionError('');
  }, []);
  const createSession = useCallback(async () => {
    if (mutationRef.current || isCreatingSession) return;
    if (!selectedAgentId) {
      setSessionError('Select an agent before creating a session.');
      return;
    }
    const targetSessionId = sessionName.trim();
    if (!targetSessionId) return setSessionError('Give the session a name.');
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(targetSessionId))
      return setSessionError(
        'Use letters, numbers, hyphens, or underscores; start with a letter or number.',
      );
    const storageKey = `hc.sessionOperation:${selectedAgentId}:${targetSessionId}`;
    if (
      !localStorage.getItem(storageKey) &&
      sessions.some((session) => session.id === targetSessionId)
    )
      return setSessionError(`A session named “${targetSessionId}” already exists.`);
    const payload = retainedOperation(storageKey, () => ({
      agentId: selectedAgentId,
      sessionId: targetSessionId,
      operationId: secureUuid(),
    }));
    const operation = {};
    mutationRef.current = operation;
    const current = () => scopeRef.current === scope && mutationRef.current === operation;
    setIsCreatingSession(true);
    setSessionError('');
    clearError();
    try {
      await api('/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      completeOperation(storageKey, payload.operationId);
      if (!current()) return;
      await refreshSessions(selectedAgentId);
      if (!current()) return;
      selectSession(targetSessionId);
      setIsSessionOpen(false);
      setSessionName('');
      setSessionError('');
    } catch (error) {
      if (!current()) return;
      const message = `Could not create session: ${(error as Error).message}. Retry the same name to recover the submitted operation.`;
      setSessionError(message);
      reportError(message);
    } finally {
      if (current()) {
        mutationRef.current = null;
        setIsCreatingSession(false);
      }
    }
  }, [
    scope,
    clearError,
    isCreatingSession,
    refreshSessions,
    reportError,
    selectedAgentId,
    selectSession,
    sessionName,
    sessions,
  ]);

  const openGroup = useCallback(() => {
    setGroupError('');
    setIsGroupOpen(true);
  }, []);
  const closeGroup = useCallback(() => {
    if (!isCreatingGroup && !deletingRef.current) {
      setIsGroupOpen(false);
      setDeleteTarget(null);
      setDeleteError('');
    }
  }, [isCreatingGroup]);
  const toggleGroupAgent = useCallback((agentId: string) => {
    setGroupAgentIds((current) =>
      current.includes(agentId) ? current.filter((id) => id !== agentId) : [...current, agentId],
    );
  }, []);
  const createGroup = useCallback(async () => {
    if (creatingGroup.current || deletingRef.current) return;
    const name = groupName.trim();
    if (!name) return setGroupError('Give the group chat a name.');
    const participantAgentIds = agents
      ? groupAgentIds.flatMap((id) => {
          const agent = chatAgents(agents).find((candidate) => candidate.id === id);
          return agent ? [agent.resourceId ?? agent.id] : [];
        })
      : groupAgentIds;
    if (participantAgentIds.length < 2) return setGroupError('Select at least two agents.');
    creatingGroup.current = true;
    const navigation = groupNavigation.current;
    setIsCreatingGroup(true);
    setGroupError('');
    try {
      const response = await api<
        { channel?: { id?: string; name?: string } } | { id?: string; name?: string }
      >('/api/group-channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, participantAgentIds }),
      });
      const channel = ('channel' in response ? response.channel : response) as
        | { id?: string; name?: string }
        | undefined;
      if (!channel?.id) throw new Error('The server did not return a group chat id.');
      const id = channel.id;
      const tabId = `group:${id}`;

      setTabs((current) =>
        current.some((tab) => tab.kind === 'group' && tab.channelId === channel.id)
          ? current
          : [
              ...current,
              { id: tabId, label: channel.name || name, kind: 'group', channelId: channel.id },
            ],
      );
      if (groupNavigation.current === navigation && navigation.groupVisible)
        setActiveTabId(
          tabsRef.current.find((tab) => tab.kind === 'group' && tab.channelId === channel.id)?.id ??
            tabId,
        );
      setRooms((current) => [
        { id, name: channel.name || name, participantAgentIds },
        ...current.filter((room) => room.id !== channel.id),
      ]);
      setRoomListRevision((current) => current + 1);
      setIsGroupOpen(false);
      setGroupName('');
      setGroupAgentIds([]);
    } catch (error) {
      setGroupError(`Could not create group chat: ${(error as Error).message}`);
    } finally {
      creatingGroup.current = false;
      setIsCreatingGroup(false);
    }
  }, [agents, groupAgentIds, groupName, setActiveTabId, setTabs]);

  return {
    session: {
      isOpen: isSessionOpen,
      isCreating: isCreatingSession,
      name: sessionName,
      error: sessionError,
      open: openSession,
      close: closeSession,
      setName: changeSessionName,
      create: createSession,
    },
    group: {
      isOpen: isGroupOpen,
      isCreating: isCreatingGroup,
      name: groupName,
      setName: setGroupName,
      agentIds: groupAgentIds,
      error: groupError,
      rooms,
      deleteTarget,
      isDeleting,
      deleteError,
      requestDelete,
      cancelDelete,
      deleteGroup,
      renameRoom,
      syncRoomName,
      roomsLoading,
      reload: reloadRooms,
      roomsError,
      openExisting: openExistingGroup,
      open: openGroup,
      close: closeGroup,
      toggleAgent: toggleGroupAgent,
      create: createGroup,
    },
  };
}
