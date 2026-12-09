import {
  loadModSettingsContributions,
  modContributionsChangedEvent,
  type ModContribution,
} from './app/apiTargets';
import { chatAgents, capabilityAgents } from './app/agentCatalog';
import { UnsavedChangesProvider, useUnsavedNavigation } from './app/UnsavedChanges';
import { useBrowserTabTitle } from './app/browserTab';
import { useAppMutations } from './app/useAppMutations';
import { useModelSelectionWriter } from './app/useModelSelectionWriter';
import { useConfirm } from './app/ConfirmDialog';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import type { Agent, Page, PanelId, SettingsTab } from './app/types';
import { api, type RuntimeHealth, type SetupStatus } from './app/api';

import { useModDiscovery } from './app/useModDiscovery';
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
import {
  AgentsPanel,
  SystemPanel,
  WorkspacePanel,
  WorkspaceRail,
} from './features/workspace/WorkspaceRail';
import { RightRail } from './features/panels/RightRail';
import { AccountStatus } from './features/panels/AccountStatus';
import { Chat } from './features/chat/ChatPage';
import type { BackgroundMinion } from './features/chat/chatActivityProjection';
import { ChatModelSelector } from './features/chat/ChatModelSelector';
import { Editor } from './features/chat/WorkspaceEditor';
import { useChatRun } from './features/chat/useChatRun';
import { useChatComposers } from './features/chat/useChatComposers';
import { ChatComposerDialogs } from './features/chat/ChatComposerDialogs';
import { AppStatusBar, DocumentTabs } from './app/AppChrome';

import { useWorkspaceFiles } from './features/workspace/useWorkspaceFiles';
import { useChatSession } from './features/chat/useChatSession';
const Settings = lazy(() =>
  import('./features/settings/SettingsPage').then(({ Settings }) => ({ default: Settings })),
);
const Tasks = lazy(() =>
  import('./features/tasks/TasksPage').then(({ Tasks }) => ({ default: Tasks })),
);
const Brains = lazy(() =>
  import('./features/brains/BrainsPage').then(({ Brains }) => ({ default: Brains })),
);
const Archive = lazy(() =>
  import('./features/tasks/ArchivePage').then(({ Archive }) => ({ default: Archive })),
);
import { GroupChannelsPage } from './features/groups/GroupChannelsPage';
import { Forge } from './features/forge/ForgePage';

function AppContent() {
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
  const [page, setPage] = useState<Page>(() => (previewFirstRun ? 'settings' : 'chat'));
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
  // Burrow is a single local runtime. Node Goblin integrations are explicit mod-owned APIs.
  const { modPanels, modArchives, modsLoaded } = useModDiscovery();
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
  const { tabs, setTabs, activeTabId, setActiveTabId } = useAppTabs();
  const {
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
  const workspacePanelVisible =
    page === 'chat' &&
    !activeMod &&
    ((!leftCollapsed &&
      (leftRailLayout === 'divided'
        ? leftTopPanel === 'workspace' || leftBottomPanel === 'workspace'
        : leftSinglePanel === 'workspace')) ||
      (!rightCollapsed &&
        (rightRailLayout === 'divided'
          ? rightTopPanel === 'workspace' || rightBottomPanel === 'workspace'
          : rightSinglePanel === 'workspace')));
  const { workspaceFiles, workspaceListingError, workspaceListingStale, openFile, saveFile } =
    useWorkspaceFiles({
      tabs,
      selectedAgentId,
      setTabs,
      setActiveTabId,
      pollingEnabled: workspacePanelVisible,
    });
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
    resetSession,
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
  } = useChatSession(selectedAgentId);
  const [isResettingSession, setIsResettingSession] = useState(false);
  const resettingSessionRef = useRef(false);
  const runtimeProviders = useRef([]);
  const { agents, setAgents, refreshAgents, registryState, registryError, registryStale } =
    useRuntimeAgents({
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
  const [theme, setTheme] = usePersistedTheme();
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
    workspace: '',
    files: [],
    subagents: [],
  };
  const {
    operatorProfile,
    providerConnectionStatus,
    refreshModelConnections,
    savedProviders,
    setOperatorProfile,
  } = useRuntimeDashboard({ setAgents, runtimeProviders, reportError });
  const visibleTabs = tabs;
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
  const [pendingModelOwners, setPendingModelOwners] = useState<Set<string>>(new Set());
  const [modelSelectionBlocked, setModelSelectionBlocked] = useState(false);
  const writeModelSelection = useModelSelectionWriter(
    savedProviders,
    (id, patch) =>
      setAgents((all) => all.map((agent) => (agent.id === id ? { ...agent, ...patch } : agent))),
    reportError,
    (id, pending) =>
      setPendingModelOwners((current) => {
        const next = new Set(current);
        if (pending) next.add(id);
        else next.delete(id);
        return next;
      }),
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

  const confirmDiscard = useConfirm();
  const closeTab = async (id: string) => {
    if (id === 'chat') return;
    const tab = tabs.find((item) => item.id === id);
    if (
      tab?.kind === 'file' &&
      tab.savedContent !== undefined &&
      tab.content !== tab.savedContent &&
      !(await confirmDiscard({
        title: 'Discard unsaved edits?',
        message: `Close ${tab.label} without saving?`,
        confirmLabel: 'Discard edits',
        tone: 'danger',
      }))
    )
      return;
    setTabs((all) => all.filter((tab) => tab.id !== id));
    if (activeTabId === id) setActiveTabId('chat');
  };
  const startNewSession = async () => {
    if (!selectedAgentId || resettingSessionRef.current || activeRunId) return;
    resettingSessionRef.current = true;
    setIsResettingSession(true);
    try {
      if (!(await resetSession()) || !isAttachmentScopeCurrent()) return;
      setDraft('');
      clearAttachment();
      setActiveTabId('chat');
      await refreshSessions();
    } catch (error) {
      if (!isAttachmentScopeCurrent()) return;
      reportError(
        error instanceof Error
          ? `Could not start a new session: ${error.message}`
          : 'Could not start a new session.',
      );
    } finally {
      resettingSessionRef.current = false;
      setIsResettingSession(false);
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
    sendMessage,
    cancelRun,
    liveProgress,
    liveAnswer,
    liveStage,
  } = useChatRun({
    selectedAgentId,
    selected,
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
    '--left': leftCollapsed ? '38px' : '320px',
    '--right': rightCollapsed ? '38px' : '320px',
    '--left-split': `${leftSplit}%`,
    '--right-split': `${rightSplit}%`,
  } as React.CSSProperties;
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
  const ownerPanels = ownerPanelsForAgents(railAgents, ownerContributions);
  const renderRailPanel = (panel: PanelId) => {
    const ownerModId = ownerPanelModId(panel);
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
    if (panel === 'workspace')
      return (
        <WorkspacePanel
          selected={{ ...selected, files: workspaceFiles }}
          onOpenFile={openFile}
          listingError={workspaceListingError}
          listingStale={workspaceListingStale}
        />
      );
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
  return (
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
        </header>
        {settingsNavigationVisible && (
          <div className="settings-navigation-card" ref={setSettingsNavigationTarget} />
        )}
      </div>
      {page === 'chat' && !activeMod && (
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
      )}
      <section
        className={`workspace ${page === 'tasks' || page === 'archive' || page === 'brains' ? 'tasks-workspace' : page === 'forge' ? 'forge-workspace' : page === 'settings' ? 'settings-workspace' : activeMod ? 'mod-workspace' : ''}`}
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
              agents={agents}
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
              onAgentsChanged={refreshAgents}
              availablePanels={ownerPanels}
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
              theme={theme}
              setTheme={setTheme}
              agentRailPreferences={agentRailPreferences}
              setAgentRailPreferences={setAgentRailPreferences}
              previewFirstRun={previewFirstRun}
            />
          ) : (
            <>
              <DocumentTabs
                tabs={visibleTabs}
                activeTabId={activeTab.id}
                onSelect={setActiveTabId}
                onClose={closeTab}
              />
              <ChatModelSelector
                ownerEditor={(() => {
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
                })()}
                savingSelection={pendingModelOwners.has(selected.id)}
                onSelectionBlockedChange={setModelSelectionBlocked}
                selected={selected}
                savedProviders={savedProviders}
                updateAgent={updateAgent}
                sessions={sessions}
                sessionId={sessionId}
                onSessionChange={selectSession}
                onNewSession={startNewSession}
                isResettingSession={isResettingSession}
                onNewNamedSession={composers.session.open}
                onCreateGroup={composers.group.open}
                locked={Boolean(displayedRun)}
              />
              {activeTab.kind === 'file' ? (
                <Editor tab={activeTab} setTabs={setTabs} onSave={saveFile} />
              ) : activeTab.kind === 'group' && activeTab.channelId ? (
                <GroupChannelsPage
                  key={activeTab.channelId}
                  channelId={activeTab.channelId}
                  agents={agents}
                  operator={operatorProfile}
                />
              ) : (
                <Chat
                  selectionBlocked={modelSelectionBlocked || pendingModelOwners.has(selected.id)}
                  composerResetGeneration={composerResetGeneration}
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
                  error={chatError}
                  onDismissError={clearError}
                  isSending={Boolean(displayedRun)}
                  steeringReady={Boolean(
                    displayedRun &&
                      runtimeRun?.runId === displayedRun.runId &&
                      runtimeRun.steeringReady,
                  )}
                  activeRunId={displayedRun?.runId ?? ''}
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
      )}
      <ChatComposerDialogs
        agents={availableAgents}
        session={composers.session}
        group={composers.group}
      />
      <AppStatusBar runtimeVersion={runtimeVersion} registryStale={registryStale} />
    </main>
  );
}

export function App() {
  return (
    <UnsavedChangesProvider>
      <AppContent />
    </UnsavedChangesProvider>
  );
}
