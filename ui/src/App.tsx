import { ReferenceNavigation, type Reference, referenceText } from './app/references';
import { ModDirectoryContext } from './app/modSpeaker';
import { resetDefaults } from './features/chat/resetDefaults';
import { useConfirm } from './app/ConfirmDialog';
import { taskIdFromLocation } from './features/tasks/taskLinks';
import {
  loadModSettingsContributions,
  modContributionsChangedEvent,
  type ModContribution,
} from './app/apiTargets';
import { chatAgents, capabilityAgents, isAgentEnabled } from './app/agentCatalog';
import { UnsavedChangesProvider, useUnsavedNavigation } from './app/UnsavedChanges';
import { useBrowserTabTitle } from './app/browserTab';
import { useAppMutations } from './app/useAppMutations';
import { isAntigravity, selectableConversationProviders } from './app/modelSelectionOptions';
import { useModelSelectionWriter } from './app/useModelSelectionWriter';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import type { Agent, Page, PanelId, SettingsTab } from './app/types';
import { api, type RuntimeHealth, type SetupStatus } from './app/api';

import { useModDiscovery } from './app/useModDiscovery';
import { useModSessionLabels } from './features/chat/modSessionLabels';
import { ModPanelHost } from './features/mods/ModPanelHost';
import {
  clampRailSplit,
  listenResize,
  usePersistedTheme,
  usePersistedLayout,
} from './app/usePersistedLayout';
import { ownerPanelModId, ownerPanelsForAgents } from './app/panelRegistry';
import { useAgentRailPreferences } from './app/useAgentRailPreferences';
import { useAppTabs } from './app/useAppTabs';
import { useRuntimeDashboard } from './app/useRuntimeDashboard';
import { useRuntimeAgents } from './app/useRuntimeAgents';
import { agentRailActivity } from './app/agentRailActivity';
import { childStreamId, useRuntimeSelection } from './app/useRuntimeSelection';
import { AgentsPanel, SystemPanel, WorkspaceRail } from './features/workspace/WorkspaceRail';
import { RightRail } from './features/panels/RightRail';
import { AccountStatus, AccountStatusV2 } from './features/panels/AccountStatus';
import { Chat } from './features/chat/ChatPage';
import type { BackgroundMinion } from './features/chat/chatActivityProjection';
import { ChatModelSelector } from './features/chat/ChatModelSelector';
import { ChatSettingsRail, type ChatSettingsTab } from './features/chat/ChatSettingsRail';
import {
  conversationAgent,
  useConversationSettings,
} from './features/chat/useConversationSettings';
import { useChatRun } from './features/chat/useChatRun';
import { useChatComposers } from './features/chat/useChatComposers';
import { ChatComposerDialogs } from './features/chat/ChatComposerDialogs';
import { AppStatusBar, DocumentTabs } from './app/AppChrome';
import { OperatorDecisions } from './features/decisions/OperatorDecisions';
import { OperatorBroadcast } from './features/broadcast/OperatorBroadcast';

import { useChatSession } from './features/chat/useChatSession';
import { observeConversationOperator } from './features/chat/chatConversationCache';
const Settings = lazy(() =>
  import('./features/settings/SettingsPage').then(({ Settings }) => ({ default: Settings })),
);
const Tasks = lazy(() =>
  import('./features/tasks/TasksPage').then(({ Tasks }) => ({ default: Tasks })),
);
const Brains = lazy(() =>
  import('./features/brains/BrainsPage').then(({ Brains }) => ({ default: Brains })),
);
const ReferenceReader = lazy(() => import('./features/tasks/ReferenceReader'));
const Archive = lazy(() =>
  import('./features/tasks/ArchivePage').then(({ Archive }) => ({ default: Archive })),
);
import { useGroupActivity } from './features/groups/useGroupActivity';
import { GroupChatPanel } from './features/groups/GroupChatPanel';
import { GroupChannelsPage } from './features/groups/GroupChannelsPage';
import { Forge } from './features/forge/ForgePage';

function AppContent({ discovery }: { discovery: ReturnType<typeof useModDiscovery> }) {
  useBrowserTabTitle();
  const navigate = useUnsavedNavigation();
  const [ownerContributions, setOwnerContributions] = useState<ModContribution[]>([]);
  useEffect(() => {
    let live = true;
    const refresh = () => {
      void loadModSettingsContributions()
        .then((items) => {
          if (live) setOwnerContributions(items);
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener(modContributionsChangedEvent, refresh);
    return () => {
      live = false;
      window.removeEventListener(modContributionsChangedEvent, refresh);
    };
  }, []);
  const [runtimeVersion, setRuntimeVersion] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void api<RuntimeHealth>('/api/health')
      .then((health) => {
        if (live) setRuntimeVersion(health.version ?? null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const previewFirstRun =
    new URLSearchParams(window.location.search).get('previewFirstRun') === '1';
  const setupFinished = useRef(false);
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);
  const firstRun =
    previewFirstRun ||
    setupStatus?.wizardStep === 'fresh' ||
    setupStatus?.wizardStep === 'incomplete';
  const [page, setPage] = useState<Page>(() =>
    previewFirstRun ? 'settings' : taskIdFromLocation() ? 'tasks' : 'chat',
  );
  const [destination, setDestination] = useState<Reference>();
  // Remount one-shot Archive/board destinations even on a repeated click after browsing.
  const [visit, setVisit] = useState(0);
  const [reader, setReader] =
    useState<Extract<Reference, { kind: 'message' | 'group' | 'forge' }>>();
  const openArchivedTask = useCallback((id: string) => {
    setDestination({ kind: 'task', id });
    setPage('archive');
  }, []);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(() =>
    previewFirstRun ? 'agents' : 'general',
  );
  useEffect(() => {
    if (previewFirstRun) return;
    let cancelled = false;
    void api<SetupStatus>('/api/setup/status')
      .then((status) => {
        if (!cancelled && !setupFinished.current) setSetupStatus(status);
      })
      .catch(() => {
        if (!cancelled && !setupFinished.current) setSetupStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [previewFirstRun]);
  useEffect(() => {
    if (firstRun) {
      setPage('settings');
      setSettingsTab('agents');
    }
  }, [firstRun]);
  const completeFirstRun = () => {
    setupFinished.current = true;
    setSetupStatus((status) =>
      status ? { ...status, wizardStep: 'ready', configured: true } : status,
    );
    setPage('chat');
  };
  const { modPanels, taskViews, modArchives, activeMods, sessionLabelEndpoints, modsLoaded } =
    discovery;
  const activeOwners = new Set((activeMods ?? []).map(({ modId }) => modId));
  const sessionLabels = useModSessionLabels(sessionLabelEndpoints);
  const [activeModId, setActiveModId] = useState<string | null>(null);
  const activeMod = modPanels.find((mod) => mod.modId === activeModId);
  useEffect(() => {
    if (modsLoaded && activeModId && !activeMod) {
      setActiveModId(null);
      setPage('chat');
    }
  }, [activeModId, activeMod, modsLoaded]);
  const {
    expandedAgents,
    selectedAgentId,
    selectedStreamId,
    selectChildStream,
    selectParentStream,
    setSelectedAgentId,
    setSelectedStreamId,
    showParentStream,
    toggleAgentExpanded,
  } = useRuntimeSelection();
  const { tabs, setTabs, activeTabId, setActiveTabId, autoOpen, setAutoOpen } = useAppTabs();
  const {
    chatSettingsSide,
    setChatSettingsSide,
    leftCollapsed,
    setLeftCollapsed,
    rightCollapsed,
    setRightCollapsed,
    leftSplit,
    setLeftSplit,
    rightSplit,
    setRightSplit,
    leftTopPanel,
    setLeftTopPanel,
    leftBottomPanel,
    setLeftBottomPanel,
    rightTopPanel,
    setRightTopPanel,
    rightBottomPanel,
    setRightBottomPanel,
    leftRailLayout,
    setLeftRailLayout,
    rightRailLayout,
    setRightRailLayout,
    leftSinglePanel,
    setLeftSinglePanel,
    rightSinglePanel,
    setRightSinglePanel,
  } = usePersistedLayout();
  const [railTab, setRailTab] = useState<ChatSettingsTab>('agent');
  const [openedSettings, setOpenedSettings] = useState(false);
  const {
    composerResetGeneration,
    isAttachmentScopeCurrent,
    attached,
    setAttachment,
    clearAttachment,
    removeAttachment,
    isNewSession,
    leaveNewSessionForMessage,
    sessions,
    sessionId,
    isChildSession,
    turns,
    chatError,
    reportError,
    clearError,
    isLoadingConversation,
    loadOlder,
    hasOlder,
    isLoadingOlder,
    draft,
    setDraft,
    refreshSessions,
    refreshConversation,
    selectSession: selectChatSession,
    prepareAgentSelection,
    selectChildSession,
    parentSessionIdForAgent,
    captureSessionIdentity,
    resetSession,
    applyDefaultResets,
    appendTurn,
    appendTransientTurn,
    storeToolActivity,
    toolActivityForRun,
    clearRunState,
    a2aActivities,
    runtimeRun,
    runtimeChildActivities,
    backgroundActivities,
    cancelRuntimeRun,
    retireRuntimeRun,
    observeChatInputs,
  } = useChatSession(selectedAgentId, openedSettings && railTab === 'room');
  const confirmDelete = useConfirm();
  const [deleting, setDeleting] = useState(false);
  const [isResettingSession, setIsResettingSession] = useState(false);
  const resettingSessionRef = useRef(false);
  const runtimeProviders = useRef([]);
  const { agents, setAgents, refreshAgents, registryState, registryError, registryStale } =
    useRuntimeAgents({
      activeOwners,
      selectedAgentId,
      setSelectedAgentId,
      selectedStreamId,
      parentSessionIdForAgent,
      runtimeProviders,
      setSelectedStreamId,
      // A configured Burrow may intentionally have no agents. Do not hijack
      // navigation to Settings when the registry is empty or briefly unavailable.
      onNoAgents: () => {},
      reportError,
    });
  const [savedTheme, setTheme] = usePersistedTheme();
  const [themePreview, setThemePreview] = useState<typeof savedTheme>();
  const theme = themePreview ?? savedTheme;
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    return () => {
      delete document.documentElement.dataset.theme;
    };
  }, [theme]);
  const [agentRailPreferences, setAgentRailPreferences] = useAgentRailPreferences();
  const availableAgents = chatAgents(agents);
  const loadedSelected =
    availableAgents.find((agent) => agent.id === selectedAgentId) ?? availableAgents[0];
  // Settings must remain reachable when the first agent has not been created yet.
  // The placeholder is only used for the settings form; chat still waits for a real agent.
  const selected = loadedSelected ?? {
    id: '',
    name: '',
    avatar: '',
    activity: 'Disabled',
    context: null,
    provider: '',
    model: '',
    effort: '',
    temperature: 0.7,
    subagents: [],
  };
  const {
    operatorProfile,
    providerConnectionStatus,
    refreshModelConnections,
    savedProviders,
    setOperatorProfile,
  } = useRuntimeDashboard({ setAgents, runtimeProviders, reportError });
  const conversationOperatorId = 'id' in operatorProfile ? operatorProfile.id : undefined;
  useLayoutEffect(
    () => observeConversationOperator(conversationOperatorId),
    [conversationOperatorId],
  );
  const visibleTabs = tabs.map((tab) =>
    tab.kind === 'chat' && selected.name
      ? { ...tab, label: `${tab.label} · ${selected.name}` }
      : tab,
  );
  const activeTab = visibleTabs.find((tab) => tab.id === activeTabId) ?? visibleTabs[0];
  // The NDJSON stream is the authority for a live run. Polling traces here used
  // to race the stream and replace its tool card with stale snapshots.
  const selectAgent = (agent: Agent) => {
    // A parent row must never fall back to the currently displayed child. If
    // the session list has not hydrated yet, let useChatSession resolve the
    // parent's session instead of binding the chat to a stale/child session.
    prepareAgentSelection(agent.id);
    selectParentStream(agent.id);
    setActiveTabId('chat');
  };
  const selectSession = (targetSessionId: string) => {
    if (!selectedAgentId || !targetSessionId || targetSessionId === sessionId) return;
    showParentStream();
    selectChatSession(targetSessionId);
    setActiveTabId('chat');
  };
  const selectSubagent = (agentId: string, subagentId: string) => {
    const subagent = agents
      .find((agent) => agent.id === agentId)
      ?.subagents.find((item) => item.id === subagentId);
    if (!subagent) return;

    const childSessionId = subagent.resourceId ?? subagent.id;
    selectChildStream(agentId, childSessionId);
    // Preserve the child’s root as the agent-row return anchor when known. The
    // rail identity is namespaced by agent, but runtime conversation APIs own
    // the raw session resource ID.
    selectChildSession(agentId, childSessionId, subagent.rootSessionId);
    setActiveTabId('chat');
  };
  const openBackgroundMinion = (child: BackgroundMinion) => {
    const agentId = selected.id;
    const childSessionId = child.sessionId;
    if (!agentId || !childSessionId || childSessionId === sessionId) return;
    const stream = childStreamId(agentId, childSessionId);
    // Scoped chat polling can discover the child before the bulk rail poll.
    // Seed the same stream identity; the rail's next authoritative load hydrates it.
    if (!selected.subagents.some((item) => item.id === stream)) {
      setAgents((all) =>
        all.map((agent) =>
          agent.id !== agentId || agent.subagents.some((item) => item.id === stream)
            ? agent
            : {
                ...agent,
                subagents: [
                  ...agent.subagents,
                  {
                    id: stream,
                    stream,
                    resourceId: childSessionId,
                    agentId,
                    subagentId: child.id,
                    name: child.label,
                    avatar: '↳',
                    harness: child.harness,
                    activity: child.status,
                    context: null,
                  },
                ],
              },
        ),
      );
    }
    selectChildStream(agentId, childSessionId);
    selectChildSession(agentId, childSessionId, sessionId);
    setActiveTabId('chat');
  };
  const roomId = activeTab.kind === 'group' ? activeTab.channelId : undefined;
  const resourceAgentId = selected.resourceId ?? selectedAgentId;
  const nativePrivate = Boolean(loadedSelected && !loadedSelected.modAgent);
  const inChat = page === 'chat' && !activeMod;
  const groupActivity = useGroupActivity(
    autoOpen,
    setAutoOpen,
    inChat ? roomId : undefined,
    setTabs,
  );
  const settings = useConversationSettings(
    !inChat
      ? null
      : roomId
        ? { channelId: roomId }
        : nativePrivate && resourceAgentId && sessionId
          ? { agentId: resourceAgentId, sessionId }
          : null,
  );
  const privateModel = !roomId ? settings.data?.models?.[resourceAgentId] : undefined;
  const effectivePrivate = conversationAgent(selected, privateModel, savedProviders);
  const [roomMembers, setRoomMembers] = useState<{ roomId: string; ids: string[] }>();
  const [roomSelection, setRoomSelection] = useState<{ roomId: string; agentId: string }>();
  const reportRoomMembers = useCallback(
    (ids: string[]) => {
      if (!roomId) return;
      setRoomMembers((previous) =>
        previous && previous.roomId === roomId && previous.ids.join('\n') === ids.join('\n')
          ? previous
          : { roomId, ids },
      );
    },
    [roomId],
  );
  const roomParticipants =
    roomMembers?.roomId === roomId
      ? (roomMembers?.ids ?? []).filter((id) =>
          agents.some(
            (agent) =>
              (agent.resourceId ?? agent.id) === id &&
              isAgentEnabled(agent) &&
              (!agent.modAgent || agent.modAgent.capabilities?.a2a === true),
          ),
        )
      : [];
  const requestedRoomAgentId =
    roomSelection && roomSelection.roomId === roomId ? roomSelection.agentId : undefined;
  // An explicit selection must never silently route a write to another member.
  const roomAgentId = requestedRoomAgentId
    ? roomParticipants.find((id) => id === requestedRoomAgentId)
    : roomParticipants[0];
  const settingsAgentId = roomId ? roomAgentId : resourceAgentId;
  const baseSettingsAgent = roomId
    ? agents.find(({ id, resourceId }) => (resourceId ?? id) === settingsAgentId)
    : loadedSelected;
  const modelOverride = settingsAgentId ? settings.data?.models?.[settingsAgentId] : undefined;
  const settingsAgent =
    baseSettingsAgent && conversationAgent(baseSettingsAgent, modelOverride, savedProviders);
  const allowPrivatePersistent = nativePrivate && !isChildSession;
  const allowSettingsPersistent = roomId
    ? Boolean(baseSettingsAgent && !baseSettingsAgent.modAgent)
    : allowPrivatePersistent;
  const settingsOpen = inChat && openedSettings;
  const [participantControlsHost, setParticipantControlsHost] = useState<HTMLDivElement | null>(
    null,
  );
  const [groupSessionControlsHost, setGroupSessionControlsHost] = useState<HTMLDivElement | null>(
    null,
  );
  const settingsOpener = useRef<HTMLElement | null>(null);
  const closeChatSettings = () => {
    setOpenedSettings(false);
    settingsOpener.current?.focus({ preventScroll: true });
  };
  const openChatSettings = (participant?: string) => {
    if (!inChat) return;
    if (settingsOpen && !participant) return closeChatSettings();
    if (!settingsOpen)
      settingsOpener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (participant && roomId) {
      setRoomSelection({ roomId, agentId: participant });
      setRailTab('agent');
    }
    setOpenedSettings(true);
  };
  useEffect(() => {
    if (!inChat) setOpenedSettings(false);
  }, [inChat]);
  const writeProject = async (projectId: string | null) => {
    await settings.write({ projectId });
  };
  const writeScopedModel = async (patch: Partial<Agent>) => {
    if (!settingsAgentId || !settingsAgent || !settings.data) return false;
    const next = { ...settingsAgent, ...patch };
    if (!next.modelConnectionId || !next.model) return false;
    const modelChanged = Boolean(patch.modelConnectionId || patch.model);
    const provider = savedProviders.find(({ id }) => id === next.modelConnectionId);
    const catalogModel = provider?.connectionModels?.find(({ id }) => id === next.model);
    const supportsTemperature = catalogModel?.supportsTemperature !== false;
    const persistent =
      allowSettingsPersistent && !modelChanged && catalogModel?.persistentSupported === true
        ? next.persistent
        : undefined;
    const temperature =
      supportsTemperature && !modelChanged
        ? (patch.temperature ?? modelOverride?.temperature)
        : undefined;
    try {
      await settings.write({
        models: {
          [settingsAgentId]: {
            modelConnectionId: next.modelConnectionId,
            model: next.model,
            ...(isAntigravity(provider)
              ? { effort: 'off' }
              : {
                  effort: next.effort,
                  ...(next.thinkingMode !== undefined ? { thinkingMode: next.thinkingMode } : {}),
                  ...(temperature !== undefined ? { temperature } : {}),
                  ...(persistent ? { persistent } : {}),
                }),
          },
        },
      });
      return true;
    } catch {
      return false;
    }
  };

  const [modelSelectionBlocked, setModelSelectionBlocked] = useState(false);
  const writeModelSelection = useModelSelectionWriter(
    savedProviders,
    (id, patch) =>
      setAgents((all) => all.map((agent) => (agent.id === id ? { ...agent, ...patch } : agent))),
    reportError,
  );
  const { updateAgent, attachImage } = useAppMutations({
    selected,
    setAgents,
    refreshSessions,
    reportError,
    writeModelSelection,
    attached,
    isAttachmentScopeCurrent,
    setAttachment,
  });

  const closeTab = (id: string) => {
    if (id === 'chat') return;
    const closingRoom = tabs.find((tab) => tab.id === id)?.channelId;
    if (closingRoom) groupActivity.dismiss(closingRoom);
    setTabs((all) => all.filter((tab) => tab.id !== id));
    if (activeTabId === id) setActiveTabId('chat');
  };
  const [resettingDefaults, setResettingDefaults] = useState(false);
  const [resetError, setResetError] = useState('');
  const resetAllDefaults = async () => {
    if (resettingSessionRef.current) return;
    resettingSessionRef.current = true;
    try {
      if (
        !(await confirmDelete({
          title: 'Reset all default sessions?',
          message:
            'Archive and reset the default conversation for every agent. Busy and empty sessions will be skipped. Named sessions and group chats will not change.',
          confirmLabel: 'Reset All',
          tone: 'danger',
        }))
      )
        return;
      setResettingDefaults(true);
      setResetError('');
      setResetError(await resetDefaults(applyDefaultResets));
    } finally {
      resettingSessionRef.current = false;
      setResettingDefaults(false);
    }
  };
  const startNewSession = async (permanent = false) => {
    if (permanent && !allowPrivatePersistent) return;
    if (!selectedAgentId || resettingSessionRef.current || activeRunId) return;
    resettingSessionRef.current = true;
    const setPending = permanent ? setDeleting : setIsResettingSession;
    let deleted = false;
    setPending(true);
    try {
      if (permanent) {
        const expectedSessionUuid = await captureSessionIdentity();
        if (
          !isAttachmentScopeCurrent() ||
          !(await confirmDelete({
            title: `Delete session “${sessionId || 'default'}” for ${selected.name}?`,
            message:
              'Permanently delete this session’s transcript and archived conversation history, then start fresh under the same name. This cannot be undone. Separately saved memories, backups, and exports are not deleted.',
            confirmLabel: 'Delete Session',
            tone: 'danger',
          })) ||
          !isAttachmentScopeCurrent()
        )
          return;
        if (!(await resetSession({ expectedSessionUuid }))) return;
        deleted = true;
      } else if (!(await resetSession())) return;
      if (!isAttachmentScopeCurrent()) return;
      setDraft('');
      clearAttachment();
      settings.refresh();
      setActiveTabId('chat');
      await refreshSessions();
    } catch (error) {
      if (!isAttachmentScopeCurrent()) return;
      if (deleted) return reportError('Session deleted. Refresh to reload the session list.');
      if (permanent) {
        const { code, status } = (error ?? {}) as { code?: string; status?: number };
        reportError(
          code === 'session_delete_busy'
            ? 'Session is busy. Try again when activity stops.'
            : code === 'session_delete_unsupported'
              ? 'This type of session cannot be deleted.'
              : code === 'session_identity_changed' || status === 404
                ? 'Session changed or no longer exists. Refresh before deleting.'
                : 'Deletion could not be confirmed. Refresh the session before trying again.',
        );
        return;
      }
      reportError(
        error instanceof Error
          ? `Could not start a new session: ${error.message}`
          : 'Could not start a new session.',
      );
    } finally {
      resettingSessionRef.current = false;
      setPending(false);
    }
  };
  const reconcileParentActivity = (_agentId: string, status: string) => {
    // A finished foreground run can leave background work or a durable wait.
    // Re-read runtime truth instead of optimistically replacing it with Idle.
    if (status.toLowerCase() === 'idle') void refreshAgents();
  };
  const {
    activeRunForSelection,
    activeRunSessions = [],
    activeRunId,
    recoveryNotice,
    dismissRecoveryNotice,
    sendMessage,
    cancelRun,
    liveProgress,
    liveAnswer,
    liveStage,
  } = useChatRun({
    selectedAgentId,
    selected: effectivePrivate,
    resolveModelInCore: nativePrivate,
    savedProviders,
    session: {
      attached,
      clearAttachment,
      sessionId,
      draft,
      setDraft,
      clearError,
      reportError,
      leaveNewSessionForMessage,
      appendTurn,
      appendTransientTurn,
      storeToolActivity,
      toolActivityForRun,
      clearRunState,
      refreshSessions,
      refreshConversation,
    },
    setAgentActivity: reconcileParentActivity,
    onRunStopped: (run) => {
      retireRuntimeRun(run);
      void refreshAgents();
    },
    onCompactionFinished: () => {
      void refreshAgents();
    },
  });
  // A poll started before submission must not hide local execution behind
  // Waiting/Idle. Include runs in other sessions; this is only a rail label.
  const railAgents = availableAgents.map((agent) => ({
    ...agent,
    activity: agentRailActivity(
      agent,
      agent.id === selectedAgentId ? sessionId : parentSessionIdForAgent(agent.id),
      activeRunSessions,
    ),
  }));
  const displayedRun = activeRunForSelection ?? runtimeRun;
  const cancelDisplayedRun = activeRunForSelection
    ? cancelRun
    : runtimeRun
      ? async () => {
          await cancelRuntimeRun(runtimeRun);
          void refreshAgents();
        }
      : () => {};
  const composers = useChatComposers({
    agents: availableAgents,
    groupVisible: settingsOpen && railTab === 'group',
    activeTabId: activeTab.id,
    sessionId,
    selectedAgentId,
    activeRunId,
    sessions,
    refreshSessions,
    selectSession,
    reportError,
    clearError,
    tabs,
    setTabs,
    onRoomDeleted: (id) => groupActivity.toggle(id, false),
    setActiveTabId,
  });
  const resizeVertical = (kind: 'left' | 'right', event: PointerEvent) => {
    const start = event.clientY;
    const initial = kind === 'left' ? leftSplit : rightSplit;
    const host = (event.currentTarget as HTMLElement).parentElement?.getBoundingClientRect();
    if (!host) return;
    const move = (e: globalThis.PointerEvent) => {
      const next = initial + ((e.clientY - start) / host.height) * 100;
      if (kind === 'left') setLeftSplit(clampRailSplit(next));
      else setRightSplit(clampRailSplit(next));
    };
    listenResize(move);
  };
  const [settingsNavigationTarget, setSettingsNavigationTarget] = useState<HTMLDivElement | null>(
    null,
  );
  const settingsNavigationVisible = page === 'settings' && !activeMod;
  const style = {
    '--left': leftCollapsed && !(settingsOpen && chatSettingsSide === 'left') ? '38px' : '320px',
    '--right': rightCollapsed && !(settingsOpen && chatSettingsSide === 'right') ? '38px' : '320px',
    '--left-split': `${leftSplit}%`,
    '--right-split': `${rightSplit}%`,
  } as React.CSSProperties;
  const openReference = useCallback(
    (ref: Reference) => {
      if (ref.kind === 'message' || ref.kind === 'group' || ref.kind === 'forge') {
        setReader(ref);
        return;
      }
      navigate(() => {
        setReader(undefined);
        setVisit((value) => value + 1);
        setDestination(ref);
        setActiveModId(null);
        setPage(ref.kind === 'task' ? 'tasks' : 'archive');
      });
    },
    [navigate],
  );
  // An empty registry is a valid configured state: keep the cockpit visible so
  // operators can inspect the chat and open Settings instead of hitting a
  // full-page dead end. Only block while the registry is still loading or
  // genuinely unavailable.
  if (
    !loadedSelected &&
    (registryState === 'loading' || registryState === 'unavailable') &&
    page !== 'settings' &&
    page !== 'archive' &&
    page !== 'brains' &&
    !activeMod
  ) {
    const registryMessage =
      registryState === 'unavailable'
        ? `Local runtime is unavailable${registryError ? `: ${registryError}` : '.'}`
        : 'Loading Burrow agents…';
    return (
      <main className="cockpit loading-app" data-theme={theme}>
        <p role={registryState === 'unavailable' ? 'alert' : 'status'}>{registryMessage}</p>
        {registryState !== 'loading' && (
          <button type="button" onClick={() => setPage('settings')}>
            Open settings
          </button>
        )}
      </main>
    );
  }
  const ownerPanels = ownerPanelsForAgents(railAgents, activeMods ?? []);
  const renderRailPanel = (panel: PanelId) => {
    const ownerModId = ownerPanelModId(panel);
    if (ownerModId && !ownerPanels.some(({ id }) => id === panel)) return null;
    if (panel === 'agents' || ownerModId)
      return (
        <AgentsPanel
          agents={railAgents}
          ownerModId={ownerModId ?? undefined}
          view={agentRailPreferences.view}
          order={agentRailPreferences.order}
          selectedStreamId={selectedStreamId}
          expandedAgents={expandedAgents}
          onToggleAgent={(agentId) => {
            toggleAgentExpanded(agentId);
            // The first overview deliberately skips Minion history. Hydrate it
            // on demand instead of making the rail wait for the next poll.
            if (!expandedAgents.has(agentId)) void refreshAgents();
          }}
          onSelectAgent={selectAgent}
          onSelectSubagent={selectSubagent}
        />
      );
    if (panel === 'system')
      return (
        <SystemPanel
          provider={selected.provider}
          providerConnectionStatus={providerConnectionStatus}
        />
      );
    if (panel === 'accounts-v2') return <AccountStatusV2 providers={savedProviders} />;
    if (panel === 'accounts') return <AccountStatus providers={savedProviders} />;
    return (
      <div className="panel-body">
        <p className="hint">No panel selected.</p>
      </div>
    );
  };
  const changePage = (nextPage: Page) => {
    if (!activeMod && nextPage === page) return;
    navigate(() => {
      setDestination(undefined);
      if (nextPage === 'settings' && !previewFirstRun) setSettingsTab('general');
      setActiveModId(null);
      setPage(nextPage);
      if (nextPage === 'chat' && page !== 'chat') {
        void Promise.all([refreshSessions(), refreshConversation()]).catch((error: Error) =>
          reportError(`Could not refresh chat: ${error.message}`),
        );
      }
    });
  };
  // AgentSchedules calls this inside the existing unsaved-navigation guard.
  // Reopen shared rooms as group tabs; individual receipts use the exact parent-agent session.
  const openScheduledChat = (targetSessionId: string, agentId: string, groupName?: string) => {
    if (targetSessionId.startsWith('group-') && targetSessionId.length > 6) {
      const channelId = targetSessionId.slice(6);
      const existing = tabs.find((tab) => tab.kind === 'group' && tab.channelId === channelId);
      const tabId = existing?.id ?? `group:${channelId}`;
      setTabs((current) =>
        current.some((tab) => tab.kind === 'group' && tab.channelId === channelId)
          ? current
          : [...current, { id: tabId, kind: 'group', channelId, label: groupName || 'Group chat' }],
      );
      setActiveTabId(tabId);
      setActiveModId(null);
      setPage('chat');
      return;
    }
    const agent = agents.find((item) => (item.resourceId ?? item.id) === agentId);
    if (!agent) {
      reportError('Could not open scheduled run: agent is unavailable.');
      return;
    }
    selectParentStream(agent.id);
    selectChatSession(targetSessionId, agent.id);
    setActiveTabId('chat');
    setActiveModId(null);
    setPage('chat');
    void Promise.all([
      refreshSessions(agent.id),
      refreshConversation(agent.id, targetSessionId),
    ]).catch((error: Error) => reportError(`Could not refresh scheduled chat: ${error.message}`));
  };
  const chatSettingsRail = inChat && (
    <ChatSettingsRail
      side={chatSettingsSide}
      open={settingsOpen}
      tab={railTab}
      onTab={setRailTab}
      onClose={closeChatSettings}
      error={settings.error}
      onRetry={!settings.data ? settings.refresh : undefined}
      agent={
        <>
          {roomId && roomParticipants.length > 0 && (
            <label className="chat-settings-field">
              Participant
              <select
                className="chat-compact-select"
                value={roomAgentId ?? ''}
                onChange={(event) => setRoomSelection({ roomId, agentId: event.target.value })}
              >
                {!roomAgentId && (
                  <option value="" disabled>
                    Choose a participant…
                  </option>
                )}
                {roomParticipants.map((id) => (
                  <option key={id} value={id}>
                    {agents.find((agent) => (agent.resourceId ?? agent.id) === id)?.name ?? id}
                  </option>
                ))}
              </select>
            </label>
          )}
          {settingsAgent ? (
            <>
              <ChatModelSelector
                key={JSON.stringify([roomId, sessionId, settingsAgentId])}
                section="agent"
                allowPersistent={allowSettingsPersistent}
                selected={settingsAgent}
                savedProviders={
                  !roomId && isChildSession
                    ? selectableConversationProviders(savedProviders)
                    : savedProviders
                }
                updateAgent={roomId || nativePrivate ? writeScopedModel : updateAgent}
                locked={
                  ((roomId || nativePrivate) && !settings.data) ||
                  (!roomId && Boolean(displayedRun))
                }
                savingSelection={Boolean(settings.pending)}
                onSelectionBlockedChange={roomId ? undefined : setModelSelectionBlocked}
                ownerEditor={
                  roomId
                    ? undefined
                    : (() => {
                        if (!selected.modAgent) {
                          return loadedSelected
                            ? {
                                label: 'Edit Agent',
                                onOpen: () =>
                                  navigate(() => {
                                    setActiveModId(null);
                                    setSettingsTab('agents');
                                    setPage('settings');
                                  }),
                              }
                            : undefined;
                        }
                        const owner = ownerContributions.find(
                          (item) => item.modId === selected.modAgent?.ownerModId,
                        );
                        const setting = owner?.settings?.[0];
                        return owner?.settingsUrl && setting
                          ? {
                              label: `Edit in ${owner.name}`,
                              onOpen: () =>
                                navigate(() => {
                                  setActiveModId(null);
                                  setSettingsTab(`mod-settings:${owner.modId}:${setting.id}`);
                                  setPage('settings');
                                }),
                            }
                          : undefined;
                      })()
                }
                sessions={[]}
                sessionId=""
                onSessionChange={() => {}}
                onNewSession={() => {}}
                onNewNamedSession={() => {}}
              />
              {settings.data && (
                <div className="chat-model-inheritance">
                  <span>{modelOverride ? 'Conversation override' : 'Using default model'}</span>
                  {modelOverride && settingsAgentId && (
                    <button
                      type="button"
                      disabled={Boolean(settings.pending) || (!roomId && Boolean(displayedRun))}
                      onClick={() =>
                        void settings.write({ models: { [settingsAgentId]: null } }).catch(() => {})
                      }
                    >
                      Use default model
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <p>
              {roomId && requestedRoomAgentId
                ? 'Participant settings are unavailable.'
                : roomId
                  ? 'No participant selected.'
                  : 'No agent selected.'}
            </p>
          )}
        </>
      }
      group={
        settingsOpen &&
        railTab === 'group' && (
          <GroupChatPanel
            agents={availableAgents}
            group={composers.group}
            activity={groupActivity}
            activeRoomId={roomId}
            activeMemberCount={
              roomId && roomMembers?.roomId === roomId ? roomMembers.ids.length : undefined
            }
            participantControls={
              <div className="group-participant-slot" ref={setParticipantControlsHost} />
            }
          />
        )
      }
      room={
        roomId ? (
          <>
            <p className="chat-settings-room-name">{activeTab.label}</p>
            <div className="workspace-toolbar">
              <div className="session-controls" ref={setGroupSessionControlsHost} />
            </div>
          </>
        ) : (
          <ChatModelSelector
            section="room"
            selected={selected}
            sessionLabels={sessionLabels.get(selected.resourceId ?? selected.id)}
            savedProviders={savedProviders}
            updateAgent={updateAgent}
            sessions={sessions}
            sessionId={sessionId}
            onSessionChange={selectSession}
            onNewSession={() => startNewSession()}
            onResetDefaults={resetAllDefaults}
            resettingDefaults={resettingDefaults}
            deleting={deleting}
            onDeleteSession={allowPrivatePersistent ? () => startNewSession(true) : undefined}
            onNewNamedSession={composers.session.open}
            locked={Boolean(displayedRun)}
            isResettingSession={isResettingSession}
          />
        )
      }
    />
  );
  const cockpit = (
    <main
      className={`cockpit ${page === 'tasks' || page === 'archive' || page === 'brains' ? 'tasks-mode' : page === 'forge' ? 'forge-mode' : page === 'settings' ? `settings-mode${settingsNavigationVisible ? ' settings-top-navigation' : ''}` : activeMod ? 'mod-mode' : ''}`}
      data-theme={theme}
      style={style}
    >
      <div className="app-navigation-stack">
        <header className="app-header">
          <img className="app-header-mark" src="/favicon.png" alt="" />
          <nav className="page-tabs" aria-label="Primary navigation">
            {(['chat', 'tasks', 'archive', 'brains', 'forge'] as Page[]).map((item) => (
              <button
                className={!activeMod && page === item ? 'active' : ''}
                onClick={() => changePage(item)}
                key={item}
                aria-current={!activeMod && page === item ? 'page' : undefined}
              >
                {item === 'brains' ? 'Brains' : item === 'forge' ? 'Forge' : item}
              </button>
            ))}
            {modPanels.map((mod) => (
              <button
                type="button"
                key={mod.modId}
                className={activeModId === mod.modId ? 'active' : ''}
                aria-current={activeModId === mod.modId ? 'page' : undefined}
                onClick={() => navigate(() => setActiveModId(mod.modId))}
              >
                {mod.name}
              </button>
            ))}
            <button
              className={!activeMod && page === 'settings' ? 'active' : ''}
              onClick={() => changePage('settings')}
              aria-current={!activeMod && page === 'settings' ? 'page' : undefined}
            >
              settings
            </button>
          </nav>
          {!firstRun && (
            <div className="operator-actions">
              <OperatorBroadcast />
              <OperatorDecisions agents={agents} />
            </div>
          )}
        </header>
        {settingsNavigationVisible && (
          <div className="settings-navigation-card" ref={setSettingsNavigationTarget} />
        )}
      </div>
      {page === 'chat' && !activeMod && (
        <div className="chat-rail-slot" hidden={settingsOpen && chatSettingsSide === 'left'}>
          <WorkspaceRail
            panels={ownerPanels}
            collapsed={leftCollapsed}
            topPanel={leftTopPanel}
            bottomPanel={leftBottomPanel}
            layout={leftRailLayout}
            singlePanel={leftSinglePanel}
            renderPanel={renderRailPanel}
            onExpand={() => setLeftCollapsed(false)}
            onCollapse={() => setLeftCollapsed(true)}
            split={leftSplit}
            onSplitChange={setLeftSplit}
            onResizeSplit={(event) => resizeVertical('left', event)}
          />
        </div>
      )}
      {chatSettingsSide === 'left' && chatSettingsRail}
      <section
        className={`workspace ${page === 'tasks' || page === 'archive' || page === 'brains' ? 'tasks-workspace' : page === 'forge' ? 'forge-workspace' : page === 'settings' ? 'settings-workspace' : activeMod ? 'mod-workspace' : page === 'chat' ? 'conversation-workspace' : ''}`}
      >
        <div className="workspace-watermark" aria-hidden="true">
          <img src="/burrow-logo.png" alt="" />
        </div>
        <Suspense
          fallback={
            <div className="page-loading" role="status">
              Loading page…
            </div>
          }
        >
          {activeMod ? (
            <ModPanelHost
              key={activeMod.modId + activeMod.controlUrl + (activeMod.version ?? '')}
              panel={activeMod}
            />
          ) : page === 'tasks' ? (
            <Tasks
              key={visit}
              initialId={destination?.kind === 'task' ? destination.id : undefined}
              onArchived={openArchivedTask}
              agents={agents}
              taskViews={taskViews}
              onDispatch={(targetSessionId, agentId) => {
                const agent = agents.find((item) => (item.resourceId ?? item.id) === agentId);
                if (!agent) {
                  reportError('Could not open dispatched task: assigned agent is unavailable.');
                  return;
                }
                selectParentStream(agent.id);
                selectChatSession(targetSessionId, agent.id);
                setActiveTabId('chat');
                changePage('chat');
              }}
            />
          ) : page === 'brains' ? (
            <Brains agents={agents} />
          ) : page === 'archive' ? (
            <Archive
              key={visit}
              initialReference={destination}
              onAgentsChanged={async () => {
                settings.refresh();
                await refreshAgents();
              }}
              decisionsEnabled={!firstRun}
              agents={agents}
              operatorName={operatorProfile.name}
              modArchives={modArchives}
            />
          ) : page === 'forge' ? (
            <Forge
              savedProviders={savedProviders}
              agents={capabilityAgents(agents, 'forge')}
              selectedAgentId={
                capabilityAgents(agents, 'forge').find((agent) => agent.id === selectedAgentId)
                  ?.id ??
                capabilityAgents(agents, 'forge')[0]?.id ??
                ''
              }
              sessionId={sessionId}
            />
          ) : page === 'settings' ? (
            <Settings
              key="local"
              selectedAgentId={selected.resourceId ?? selected.id}
              onOpenChat={openScheduledChat}
              navigationTarget={settingsNavigationVisible ? settingsNavigationTarget : null}
              tab={settingsTab}
              setTab={setSettingsTab}
              agents={agents}
              selected={selected}
              onOperatorProfileChanged={setOperatorProfile}
              onFirstRunComplete={completeFirstRun}
              savedProviders={savedProviders}
              onModelConnectionsChanged={async () => {
                await refreshModelConnections();
                await refreshAgents();
              }}
              onAgentsChanged={async () => {
                settings.refresh();
                await refreshAgents();
              }}
              availablePanels={ownerPanels}
              activeModOwners={activeOwners}
              leftTopPanel={leftTopPanel}
              setLeftTopPanel={setLeftTopPanel}
              leftBottomPanel={leftBottomPanel}
              setLeftBottomPanel={setLeftBottomPanel}
              rightTopPanel={rightTopPanel}
              setRightTopPanel={setRightTopPanel}
              rightBottomPanel={rightBottomPanel}
              setRightBottomPanel={setRightBottomPanel}
              leftSinglePanel={leftSinglePanel}
              setLeftSinglePanel={setLeftSinglePanel}
              rightSinglePanel={rightSinglePanel}
              setRightSinglePanel={setRightSinglePanel}
              leftRailLayout={leftRailLayout}
              setLeftRailLayout={setLeftRailLayout}
              rightRailLayout={rightRailLayout}
              setRightRailLayout={setRightRailLayout}
              chatSettingsSide={chatSettingsSide}
              setChatSettingsSide={setChatSettingsSide}
              theme={savedTheme}
              setTheme={setTheme}
              previewTheme={setThemePreview}
              agentRailPreferences={agentRailPreferences}
              setAgentRailPreferences={setAgentRailPreferences}
              previewFirstRun={previewFirstRun}
            />
          ) : (
            <>
              <DocumentTabs
                tabs={visibleTabs}
                unreadRooms={groupActivity.unread}
                activeTabId={activeTab.id}
                onSelect={setActiveTabId}
                onClose={closeTab}
              />
              {activeTab.kind === 'group' && activeTab.channelId ? (
                <GroupChannelsPage
                  key={activeTab.channelId}
                  channelId={activeTab.channelId}
                  agents={agents}
                  operator={operatorProfile}
                  projectId={settings.data?.projectId}
                  onProjectChange={writeProject}
                  onChatSettings={() => openChatSettings()}
                  chatSettingsOpen={settingsOpen}
                  selectionBlocked={Boolean(settings.pending)}
                  onParticipantSettings={openChatSettings}
                  onParticipantsChange={reportRoomMembers}
                  onRoomName={composers.group.syncRoomName}
                  onRead={groupActivity.markRead}
                  roomLabel={activeTab.label}
                  participantControlsHost={participantControlsHost}
                  sessionControlsHost={groupSessionControlsHost}
                />
              ) : (
                <Chat
                  selectionBlocked={modelSelectionBlocked || Boolean(settings.pending)}
                  onChatSettings={() => openChatSettings()}
                  chatSettingsOpen={settingsOpen}
                  activeProjectId={settings.data?.projectId}
                  onProjectChange={nativePrivate ? writeProject : undefined}
                  composerResetGeneration={composerResetGeneration}
                  onChatInputs={observeChatInputs}
                  key={`${selectedAgentId}:${sessionId}`}
                  selected={
                    selected.subagents.find(
                      (child) =>
                        child.id === selectedStreamId ||
                        child.stream === selectedStreamId ||
                        (child.resourceId ?? child.id) === sessionId,
                    ) ?? selected
                  }
                  parent={selected}
                  sessionLabels={sessionLabels.get(selected.resourceId ?? selected.id)}
                  sessionSummary={sessions.find((row) => row.id === sessionId)}
                  agents={agents}
                  operator={operatorProfile}
                  draft={draft}
                  setDraft={setDraft}
                  attached={attached}
                  onAttach={attachImage}
                  onRemoveAttachment={removeAttachment}
                  isNewSession={isNewSession}
                  turns={turns}
                  isLoading={isLoadingConversation}
                  onLoadOlder={loadOlder}
                  hasOlder={hasOlder}
                  isLoadingOlder={isLoadingOlder}
                  error={[chatError, recoveryNotice].filter(Boolean).join(' ')}
                  onDismissError={() => {
                    clearError();
                    dismissRecoveryNotice();
                  }}
                  isSending={Boolean(displayedRun)}
                  steeringReady={Boolean(
                    displayedRun &&
                      runtimeRun?.runId === displayedRun.runId &&
                      runtimeRun.steeringReady,
                  )}
                  activeRunId={displayedRun?.runId ?? ''}
                  persistentActivity={
                    allowPrivatePersistent && runtimeRun?.runId === displayedRun?.runId
                      ? runtimeRun?.persistentActivity
                      : undefined
                  }
                  submittedMessage={activeRunForSelection?.submittedMessage}
                  activeToolActivity={
                    activeRunForSelection
                      ? toolActivityForRun(activeRunForSelection.runId)
                      : runtimeRun?.toolActivity
                  }
                  runtimeChildActivities={runtimeChildActivities}
                  backgroundActivities={backgroundActivities}
                  onOpenBackgroundMinion={openBackgroundMinion}
                  liveProgress={activeRunForSelection ? liveProgress : (runtimeRun?.progress ?? [])}
                  liveStage={activeRunForSelection ? liveStage : runtimeRun?.stage}
                  liveAnswer={activeRunForSelection ? liveAnswer : (runtimeRun?.answerText ?? '')}
                  a2aActivities={a2aActivities}
                  runtimeUserMessageMetadata={
                    runtimeRun && !activeRunForSelection
                      ? runtimeRun.userMessageMetadata
                      : undefined
                  }
                  runtimeUserMessage={
                    runtimeRun && !activeRunForSelection ? runtimeRun.latestUserMessage : ''
                  }
                  onSend={sendMessage}
                  onCancel={cancelDisplayedRun}
                  selectedAgentId={selectedAgentId}
                  resourceAgentId={selected?.resourceId ?? selectedAgentId}
                  sessionId={sessionId}
                />
              )}
            </>
          )}
        </Suspense>
      </section>
      {page === 'chat' && !activeMod && (
        <div className="chat-rail-slot" hidden={settingsOpen && chatSettingsSide === 'right'}>
          <RightRail
            panels={ownerPanels}
            collapsed={rightCollapsed}
            topPanel={rightTopPanel}
            bottomPanel={rightBottomPanel}
            layout={rightRailLayout}
            singlePanel={rightSinglePanel}
            renderPanel={renderRailPanel}
            onExpand={() => setRightCollapsed(false)}
            onCollapse={() => setRightCollapsed(true)}
            split={rightSplit}
            onSplitChange={setRightSplit}
            onResizeSplit={(event) => resizeVertical('right', event)}
          />
        </div>
      )}
      {chatSettingsSide === 'right' && chatSettingsRail}
      <ChatComposerDialogs session={composers.session} />
      <AppStatusBar runtimeVersion={runtimeVersion} registryStale={registryStale} />
    </main>
  );
  return (
    <ReferenceNavigation.Provider value={openReference}>
      {cockpit}
      {resetError && (
        <div className="chat-error default-reset-error" role="alert">
          <span>{resetError}</span>
          <button className="secondary" type="button" onClick={() => setResetError('')}>
            Dismiss
          </button>
        </div>
      )}
      {reader && (
        <Suspense fallback={null}>
          <ReferenceReader
            key={referenceText(reader)}
            target={reader}
            agents={agents}
            operatorName={operatorProfile.name}
            close={() => setReader(undefined)}
          />
        </Suspense>
      )}
    </ReferenceNavigation.Provider>
  );
}

export function App() {
  const discovery = useModDiscovery();
  return (
    <UnsavedChangesProvider>
      <ModDirectoryContext.Provider value={discovery.activeMods ?? []}>
        <AppContent discovery={discovery} />
      </ModDirectoryContext.Provider>
    </UnsavedChangesProvider>
  );
}
