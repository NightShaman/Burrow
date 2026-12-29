import { useUnsavedNavigation } from '../../app/UnsavedChanges';
import { useLocalDraft } from './GeneralDraft';
import { InnerSelf } from './InnerSelf';
import { AgentConversationPrivacy } from './AgentConversationPrivacy';
import { selectableConversationProviders } from '../../app/modelSelectionOptions';
import { apiErrorMessage } from '../../app/apiError';
import { usePersistedForgeEffects } from '../../app/usePersistedLayout';
import { MinionSettings } from './MinionSettings';
import './settingsWorkspace.css';
import './normalizedWorkspace.css';
import './personalizationWorkspace.css';
import './settingsSizing.css';
import {
  agentRailMembers,
  enabledAgents,
  operationalAgents,
  settingsAgents,
} from '../../app/agentCatalog';
import { SettingsEditors, SettingsWorkspace, useSettingsDrafts } from './SettingsDrafts';
import { OpenTelemetrySettings } from './OpenTelemetrySettings';
import { BrowserTabSettings } from './BrowserTabSettings';
import { GlobalProfileDocuments } from './GlobalProfileDocuments';
import { createPortal } from 'react-dom';
import { useLayoutEffect, type ComponentProps, useEffect, useRef, useState } from 'react';
import type { Agent, PanelId, SavedProvider, SettingsTab } from '../../app/types';
import { api, type SetupStatus } from '../../app/api';
import { railLayouts, themes, themeDetails } from '../../app/usePersistedLayout';
import { ownerPanelModId, type PanelDefinition } from '../../app/panelRegistry';
import { RailPanelSettings } from './RailPanelSettings';
import type { Theme } from '../../app/usePersistedLayout';
import type { AgentRailPreferences } from '../../app/useAgentRailPreferences';
import { AgentToolbar } from './AgentToolbar';
import { ModelConnections } from './ModelConnections';
import { OperatorTimezone } from './OperatorTimezone';
import { OperatorProfile } from './OperatorProfile';
import { AgentSchedules } from './AgentSchedules';
import { AgentSettings } from './AgentSettings';
import { AgentMcpTools } from './AgentMcpTools';
import { ExportSettings } from './ExportSettings';
import { Field, SettingSection } from './SettingsPrimitives';
import { McpConnections } from './McpConnections';
import { McpAppsSettings } from './McpAppsSettings';
import { ReportingSettings } from './ReportingSettings';
import { ApiTokensSettings } from './ApiTokensSettings';
import { AuthenticationSettings } from './AuthenticationSettings';
import { BrainEmbeddingSettings } from './BrainEmbeddingSettings';
import { CuratorSettings } from './CuratorSettings';
import { RetentionSettings } from './RetentionSettings';
import {
  loadModSettingsContributions,
  modContributionsChangedEvent,
  type ModContribution,
  type ModSettingsContribution,
} from '../../app/apiTargets';
import { ExecutionBoundaries } from './ExecutionBoundaries';
import { Chevron } from '../workspace/WorkspaceRail';
import { readStoredValue, writeStoredValue } from '../../app/browserStorage';
import { SystemStatsRail } from './SystemStatsRail';
import { ModSettingsHost } from './ModSettingsHost';
import { ModsSettings } from './ModsSettings';
import { AgentSidebarSettings } from './AgentSidebarSettings';
import { AccountRailSettings } from './AccountRailSettings';
import { SkillsSettings } from './SkillsSettings';

const settingsUtilityPanelStorageKey = 'hc.settingsUtilityPanelOpen';
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

export function Settings({
  navigationTarget,
  selectedAgentId,
  tab,
  setTab,
  agents: catalog,
  selected,
  savedProviders,
  onModelConnectionsChanged,
  onAgentsChanged,
  onOperatorProfileChanged,
  onFirstRunComplete,
  onOpenChat,
  availablePanels,
  activeModOwners,
  leftTopPanel,
  setLeftTopPanel,
  leftBottomPanel,
  setLeftBottomPanel,
  rightTopPanel,
  setRightTopPanel,
  rightBottomPanel,
  setRightBottomPanel,
  leftSinglePanel,
  setLeftSinglePanel,
  rightSinglePanel,
  setRightSinglePanel,
  leftRailLayout,
  setLeftRailLayout,
  rightRailLayout,
  setRightRailLayout,
  chatSettingsSide = 'right',
  setChatSettingsSide,
  theme,
  setTheme,
  previewTheme,
  agentRailPreferences,
  setAgentRailPreferences,
  previewFirstRun = false,
}: {
  selectedAgentId?: string;
  navigationTarget?: HTMLElement | null;
  tab: SettingsTab;
  setTab: (t: SettingsTab) => void;
  agents: Agent[];
  selected: Agent;
  savedProviders: SavedProvider[];
  onModelConnectionsChanged: () => Promise<void>;
  onAgentsChanged: () => Promise<void>;
  onOperatorProfileChanged: (profile: { name: string; avatar: string }) => void;
  onFirstRunComplete: () => void;
  onOpenChat?: (sessionId: string, agentId: string, groupName?: string) => void;
  availablePanels?: readonly PanelDefinition[];
  activeModOwners?: ReadonlySet<string>;
  leftTopPanel: PanelId;
  setLeftTopPanel: (id: PanelId) => void;
  leftBottomPanel: PanelId;
  setLeftBottomPanel: (id: PanelId) => void;
  rightTopPanel: PanelId;
  setRightTopPanel: (id: PanelId) => void;
  rightBottomPanel: PanelId;
  setRightBottomPanel: (id: PanelId) => void;
  leftSinglePanel: PanelId;
  setLeftSinglePanel: (id: PanelId) => void;
  rightSinglePanel: PanelId;
  setRightSinglePanel: (id: PanelId) => void;
  leftRailLayout: (typeof railLayouts)[number];
  setLeftRailLayout: (layout: (typeof railLayouts)[number]) => void;
  rightRailLayout: (typeof railLayouts)[number];
  setRightRailLayout: (layout: (typeof railLayouts)[number]) => void;
  chatSettingsSide?: 'left' | 'right';
  setChatSettingsSide?: (side: 'left' | 'right') => void;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  previewTheme?: (theme: Theme | undefined) => void;
  agentRailPreferences: AgentRailPreferences;
  setAgentRailPreferences: (
    next: AgentRailPreferences | ((current: AgentRailPreferences) => AgentRailPreferences),
  ) => void;
  previewFirstRun?: boolean;
}) {
  const selectableProviders = selectableConversationProviders(savedProviders);

  const leaveSettings = useUnsavedNavigation();
  const drafts = useSettingsDrafts();
  const initialSections = useRef(new Map<string, string>());
  const navigate = (proceed: () => void) => {
    if (!drafts.saving) proceed();
  };
  const [settingsAgentId, setSettingsAgentId] = useState(selected.id);
  const [agentGlobal, setAgentGlobal] = useState(false);
  const [globalSection, setGlobalSection] = useState<
    'inner-self' | 'privacy' | 'crons' | 'global-documents' | 'execution-boundaries' | 'minions'
  >('global-documents');
  const [agentSection, setAgentSection] = useState<
    | 'minions'
    | 'details'
    | 'profile-documents'
    | 'mcp-tools'
    | 'cron-jobs'
    | 'workflow-events'
    | 'dreams'
    | 'skills'
  >('details');
  const [generalSection, setGeneralSection] = useState<
    'personalization' | 'trace-retention' | 'brain-memory' | 'export' | 'rail-panels'
  >('personalization');
  const [railOptions, setRailOptions] = useState<'agents' | 'accounts'>('agents');
  const [connectionSection, setConnectionSection] = useState<
    | 'sql-reporting'
    | 'opentelemetry'
    | 'authentication'
    | 'model-providers'
    | 'load-balancing'
    | 'mcp-servers'
    | 'mcp-apps'
    | 'api-tokens'
  >('authentication');
  const [skillsSection, setSkillsSection] = useState<'installed' | 'repo' | 'text'>('installed');
  const [modsSection, setModsSection] = useState<'installed' | 'sources' | 'automatic-checks'>(
    'installed',
  );
  const activePanels = new Set([
    ...(leftRailLayout === 'divided' ? [leftTopPanel, leftBottomPanel] : [leftSinglePanel]),
    ...(rightRailLayout === 'divided' ? [rightTopPanel, rightBottomPanel] : [rightSinglePanel]),
  ]);
  const agentPanelGroups = [...activePanels].flatMap((id) => {
    const ownerModId = typeof id === 'string' ? ownerPanelModId(id) : null;
    if (id !== 'agents' && (!ownerModId || !availablePanels?.some((panel) => panel.id === id)))
      return [];
    return [
      {
        id,
        label: ownerModId
          ? (availablePanels?.find((panel) => panel.id === id)?.label ?? ownerModId)
          : 'Agents',
        agents: agentRailMembers(catalog, ownerModId ?? undefined),
      },
    ];
  });
  const [modNavigationColumn, setModNavigationColumn] = useState<HTMLElement | null>(null);
  const [modSelectorColumn, setModSelectorColumn] = useState<HTMLElement | null>(null);
  const [hasModSelector, setHasModSelector] = useState(false);
  const [discoveredContributions, setTargetContributions] = useState<ModContribution[]>([]);
  const targetContributions = activeModOwners
    ? discoveredContributions.filter(({ modId }) => activeModOwners.has(modId))
    : discoveredContributions;
  const setupFinished = useRef(false);
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);

  const [utilityPanelOpen, setUtilityPanelOpen] = useState(() =>
    readStoredValue({
      key: settingsUtilityPanelStorageKey,
      version: 1,
      fallback: false,
      validate: isBoolean,
      decodeLegacy: (raw) => (raw === 'true' ? true : raw === 'false' ? false : undefined),
    }),
  );
  const [modCatalogError, setModCatalogError] = useState('');
  const agents = settingsAgents(catalog);
  const settingsSelected = agents.find((agent) => agent.id === settingsAgentId) ?? agents[0];

  useEffect(() => {
    if (!agents.some((agent) => agent.id === settingsAgentId))
      setSettingsAgentId(agents[0]?.id ?? '');
  }, [agents, selected.id, settingsAgentId]);
  useEffect(() => {
    let cancelled = false;
    let sequence = 0;
    const refresh = () => {
      const current = ++sequence;
      void loadModSettingsContributions()
        .then((items) => {
          if (!cancelled && current === sequence) {
            setTargetContributions(items);
            setModCatalogError('');
          }
        })
        .catch((cause) => {
          if (!cancelled && current === sequence)
            setModCatalogError(apiErrorMessage(cause, 'Could not load mod settings.'));
        });
    };
    refresh();
    window.addEventListener(modContributionsChangedEvent, refresh);
    return () => {
      cancelled = true;
      window.removeEventListener(modContributionsChangedEvent, refresh);
    };
  }, []);
  useEffect(() => {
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
  }, []);
  useEffect(() => {
    writeStoredValue(settingsUtilityPanelStorageKey, 1, utilityPanelOpen);
  }, [utilityPanelOpen]);
  const completeFirstRun = async () => {
    const status = await api<SetupStatus>('/api/setup/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    setupFinished.current = true;
    setSetupStatus(status);
  };
  const nativeSettingMatch = tab.match(/^mod-settings:([^:]+):(.+)$/);
  const selectedModId = nativeSettingMatch?.[1];
  const selectedContribution = selectedModId
    ? targetContributions.find((item) => item.modId === selectedModId)
    : undefined;
  const selectedModSettings: ModSettingsContribution | undefined =
    selectedContribution?.settings?.find((item) => item.id === nativeSettingMatch?.[2]) ??
    selectedContribution?.settings?.[0];
  const builtInTabs = ['general', 'agents', 'skills', 'connections', 'mods'] as SettingsTab[];
  const modSettingsTab = (modId: string, settingId: string) =>
    `mod-settings:${modId}:${settingId}` as SettingsTab;
  // One shared working surface; selection precedes editing without moving its left edge.
  // Portals retain their existing API contract without reserving an empty pane.
  const workspaceLayout = (() => {
    if (tab === 'general') {
      if (generalSection === 'trace-retention') return 'single';
    }
    if (tab === 'connections') {
      if (
        ['sql-reporting', 'authentication', 'model-providers', 'mcp-apps'].includes(
          connectionSection,
        )
      )
        return 'single';
      if (
        ['mcp-servers', 'api-tokens', 'load-balancing', 'opentelemetry'].includes(connectionSection)
      )
        return 'inventory';
    }
    if (tab === 'skills') return skillsSection === 'installed' ? 'inventory' : 'single';
    if (tab === 'mods') return modsSection === 'automatic-checks' ? 'single' : 'inventory';
    if (tab === 'agents') {
      if (agentGlobal && globalSection === 'privacy') return 'single';
      if (agentGlobal && (globalSection === 'execution-boundaries' || globalSection === 'crons'))
        return 'inventory';
      if (!agentGlobal && (agents.length === 0 || agentSection === 'skills')) return 'single';
      if (
        (agentGlobal && globalSection === 'global-documents') ||
        (!agentGlobal && ['profile-documents', 'mcp-tools'].includes(agentSection))
      )
        return 'document';
      if (!agentGlobal && ['cron-jobs', 'workflow-events'].includes(agentSection))
        return 'inventory';
    }
    return 'split';
  })();
  const boundedFamily =
    workspaceLayout === 'document'
      ? tab === 'agents' && !agentGlobal && agentSection === 'mcp-tools'
        ? 'tools'
        : 'documents'
      : tab === 'general' && generalSection === 'rail-panels'
        ? 'rails'
        : null;
  const schedulingFamily =
    tab === 'agents' && agentGlobal && globalSection === 'crons'
      ? 'cron'
      : tab === 'agents' && !agentGlobal && agents.length > 0
        ? (
            {
              'cron-jobs': 'cron',
              'workflow-events': 'workflow',
              dreams: 'dreams',
            } as Partial<Record<typeof agentSection, string>>
          )[agentSection]
        : undefined;
  const composition = selectedContribution
    ? 'extension'
    : workspaceLayout === 'split'
      ? 'paired'
      : workspaceLayout;
  const isModelsWorkspace = tab === 'connections' && connectionSection === 'model-providers';
  const hasSupporting = workspaceLayout !== 'single';
  const editorId = JSON.stringify([
    tab,
    tab === 'general'
      ? generalSection
      : tab === 'connections'
        ? connectionSection
        : tab === 'agents'
          ? agentGlobal
            ? ['global', globalSection]
            : [settingsSelected?.id, agentSection]
          : tab === 'skills'
            ? skillsSection
            : tab === 'mods'
              ? modsSection
              : selectedContribution?.version,
  ]);
  const settingsNavigation = (
    <nav className="settings-blank-column settings-prototype-menu" aria-label="Settings sections">
      <div className="settings-prototype-menu-items">
        {builtInTabs.map((item) => (
          <button
            type="button"
            className={tab === item ? 'active' : ''}
            aria-current={tab === item ? 'page' : undefined}
            onClick={() => {
              if (tab !== item) navigate(() => setTab(item));
            }}
            key={item}
          >
            {item === 'connections' ? 'Connections' : item[0].toUpperCase() + item.slice(1)}
          </button>
        ))}
        {targetContributions.length > 0 && (
          <div
            className="settings-prototype-menu-divider"
            role="separator"
            aria-label="Installed mods"
          />
        )}
        {targetContributions.map((item) => {
          const active = selectedModId === item.modId;
          const settingId = active
            ? (nativeSettingMatch?.[2] ?? item.settings?.[0]?.id ?? '__default__')
            : (item.settings?.[0]?.id ?? '__default__');
          return (
            <button
              type="button"
              className={active ? 'active' : ''}
              aria-current={active ? 'page' : undefined}
              onClick={() => navigate(() => setTab(modSettingsTab(item.modId, settingId)))}
              key={item.modId}
            >
              {item.name}
            </button>
          );
        })}
      </div>
      {drafts.actions}
    </nav>
  );
  return (
    <>
      {navigationTarget && createPortal(settingsNavigation, navigationTarget)}
      <main
        className={`settings-blank-slate settings-fidgit${navigationTarget ? ' has-top-navigation' : ''}${tab === 'agents' || (selectedContribution?.settingsUrl && hasModSelector) ? ' has-agent-selector' : ''}${utilityPanelOpen ? ' has-utility-panel' : ''}`}
        inert={drafts.saving}
        aria-label="Settings workspace"
      >
        {!navigationTarget && settingsNavigation}
        {modCatalogError && <p role="alert">{modCatalogError}</p>}
        {tab === 'agents' && (
          <div className="settings-prototype-agent-selector">
            <AgentToolbar
              retainDrafts
              agents={agents}
              selectedId={settingsSelected?.id ?? ''}
              onSelect={(id) => {
                setAgentGlobal(false);
                setSettingsAgentId(id);
              }}
              globalSelected={agentGlobal}
              onSelectGlobal={() => setAgentGlobal(true)}
              onAgentsChanged={onAgentsChanged}
              onModelConnectionsChanged={onModelConnectionsChanged}
              onOperatorProfileChanged={onOperatorProfileChanged}
              onFirstRunComplete={() => leaveSettings(onFirstRunComplete)}
              onSetupComplete={completeFirstRun}
              firstRun={
                previewFirstRun ||
                setupStatus?.wizardStep === 'fresh' ||
                setupStatus?.wizardStep === 'incomplete'
              }
            />
          </div>
        )}

        {selectedContribution?.settingsUrl && (
          <div
            className="settings-prototype-agent-selector"
            ref={setModSelectorColumn}
            hidden={!hasModSelector}
          />
        )}

        <section className="settings-blank-column settings-prototype-sections">
          {tab === 'skills' && (
            <nav className="settings-prototype-section-items" aria-label="Skills settings sections">
              {(
                [
                  ['installed', 'Installed skills'],
                  ['repo', 'Import from repository'],
                  ['text', 'New text skill'],
                ] as const
              ).map(([id, label]) => (
                <button
                  type="button"
                  key={id}
                  className={skillsSection === id ? 'active' : ''}
                  aria-current={skillsSection === id ? 'page' : undefined}
                  onClick={() => {
                    if (skillsSection !== id) navigate(() => setSkillsSection(id));
                  }}
                >
                  {label}
                </button>
              ))}
            </nav>
          )}
          {tab === 'general' && (
            <nav
              className="settings-prototype-section-items"
              aria-label="General settings sections"
            >
              {(
                [
                  ['personalization', 'Personalization'],
                  ['trace-retention', 'Trace retention'],
                  ['brain-memory', 'Continuity'],
                  ['export', 'Export'],
                  ['rail-panels', 'Rail panels'],
                ] as const
              ).map(([id, label]) => (
                <button
                  type="button"
                  className={generalSection === id ? 'active' : ''}
                  aria-current={generalSection === id ? 'page' : undefined}
                  onClick={() => {
                    if (generalSection !== id) navigate(() => setGeneralSection(id));
                  }}
                  key={id}
                >
                  {label}
                </button>
              ))}
            </nav>
          )}
          {tab === 'agents' && agentGlobal && (
            <nav className="settings-prototype-section-items" aria-label="Global settings sections">
              {(
                [
                  ['global-documents', 'Global documents'],
                  ['inner-self', 'Inner Self'],
                  ['privacy', 'Conversation privacy'],
                  ['crons', 'Crons'],
                  ['execution-boundaries', 'Execution boundaries'],
                  ['minions', 'Minions'],
                ] as const
              ).map(([id, label]) => (
                <button
                  type="button"
                  key={id}
                  className={globalSection === id ? 'active' : ''}
                  aria-current={globalSection === id ? 'page' : undefined}
                  onClick={() => {
                    if (globalSection !== id) navigate(() => setGlobalSection(id));
                  }}
                >
                  {label}
                </button>
              ))}
            </nav>
          )}
          {tab === 'agents' && !agentGlobal && (
            <nav
              className="settings-prototype-section-items"
              aria-label={`${settingsSelected?.name ?? 'Agent'} settings sections`}
            >
              {(
                [
                  ['details', 'Agent details'],
                  ['minions', 'Minions'],
                  ['profile-documents', 'Profile documents'],
                  ['mcp-tools', 'MCP tools'],
                  ['cron-jobs', 'Cron jobs'],
                  ['workflow-events', 'Workflow events'],
                  ['dreams', 'Dreams'],
                  ['skills', 'Skills'],
                ] as const
              ).map(([id, label]) => (
                <button
                  type="button"
                  className={agentSection === id ? 'active' : ''}
                  aria-current={agentSection === id ? 'page' : undefined}
                  onClick={() => {
                    if (agentSection !== id) navigate(() => setAgentSection(id));
                  }}
                  key={id}
                >
                  {label}
                </button>
              ))}
            </nav>
          )}
          {tab === 'connections' && (
            <nav
              className="settings-prototype-section-items"
              aria-label="Connection settings sections"
            >
              {(
                [
                  ['authentication', 'Authentication'],
                  ['opentelemetry', 'OpenTelemetry'],
                  ['sql-reporting', 'SQL Reporting'],
                  ['model-providers', 'Models'],
                  ['load-balancing', 'Load Balancing'],
                  ['mcp-servers', 'MCP servers'],
                  ['mcp-apps', 'MCP Apps'],
                  ['api-tokens', 'API tokens'],
                ] as const
              ).map(([id, label]) => (
                <button
                  type="button"
                  className={connectionSection === id ? 'active' : ''}
                  aria-current={connectionSection === id ? 'page' : undefined}
                  onClick={() => {
                    if (connectionSection !== id) navigate(() => setConnectionSection(id));
                  }}
                  key={id}
                >
                  {label}
                </button>
              ))}
            </nav>
          )}
          {tab === 'mods' && (
            <nav className="settings-prototype-section-items" aria-label="Mod management sections">
              {(
                [
                  ['installed', 'Installed mods'],
                  ['sources', 'Mod sources'],
                  ['automatic-checks', 'Automatic source checks'],
                ] as const
              ).map(([id, label]) => (
                <button
                  type="button"
                  className={modsSection === id ? 'active' : ''}
                  aria-current={modsSection === id ? 'page' : undefined}
                  onClick={() => {
                    if (modsSection !== id) navigate(() => setModsSection(id));
                  }}
                  key={id}
                >
                  {label}
                </button>
              ))}
            </nav>
          )}
          {selectedContribution?.settingsUrl ? (
            <div ref={setModNavigationColumn} />
          ) : selectedContribution?.settings?.length ? (
            <nav
              className="settings-prototype-section-items"
              aria-label={`${selectedContribution.name} settings sections`}
            >
              {selectedContribution.settings.map((setting) => {
                const active = setting.id === selectedModSettings?.id;
                return (
                  <button
                    type="button"
                    className={active ? 'active' : ''}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setTab(modSettingsTab(selectedContribution.modId, setting.id))}
                    key={setting.id}
                  >
                    {setting.navigation.title}
                  </button>
                );
              })}
            </nav>
          ) : (
            selectedContribution && <span>Extension settings</span>
          )}
        </section>
        <SettingsWorkspace drafts={drafts} id={editorId}>
          {({ overflowColumn, setOverflowColumn, hidden }) => {
            const supporting = hasSupporting ? (
              <section
                key="supporting"
                className="settings-blank-column settings-prototype-overflow"
                ref={setOverflowColumn}
                aria-label="Additional settings"
              >
                {tab === 'general' && generalSection === 'brain-memory' && (
                  <div className="settings-overflow-content">
                    <CuratorSettings savedProviders={selectableProviders} />
                  </div>
                )}
                {tab === 'general' && generalSection === 'rail-panels' && (
                  <div className="settings-overflow-content">
                    <Field label="Panel options">
                      <select
                        value={railOptions}
                        onChange={(event) => {
                          const next = event.target.value === 'accounts' ? 'accounts' : 'agents';
                          navigate(() => setRailOptions(next));
                        }}
                      >
                        <option value="agents">Agents</option>
                        <option value="accounts">Accounts</option>
                      </select>
                    </Field>
                    <SettingsEditors selected={railOptions}>
                      {railOptions === 'accounts' ? (
                        <AccountRailSettings providers={savedProviders} />
                      ) : (
                        <AgentSidebarSettings
                          groups={agentPanelGroups}
                          preferences={agentRailPreferences ?? { view: 'regular', order: [] }}
                          setPreferences={setAgentRailPreferences}
                        />
                      )}
                    </SettingsEditors>
                  </div>
                )}
                {tab === 'general' && generalSection === 'personalization' && (
                  <div className="settings-personalization-appearance">
                    <AppearanceSettings
                      theme={theme}
                      setTheme={setTheme}
                      previewTheme={previewTheme}
                    />
                    <BrowserTabSettings />
                  </div>
                )}
              </section>
            ) : null;
            return (
              <div
                hidden={hidden}
                className={`settings-content-workspace settings-content-${workspaceLayout}${tab === 'connections' && connectionSection === 'model-providers' ? ' settings-content-models' : selectedContribution ? ' settings-content-extension' : ' settings-content-standard'}${boundedFamily ? ` settings-content-bounded settings-family-${boundedFamily}` : ''}${schedulingFamily ? ` settings-content-scheduling settings-family-${schedulingFamily}` : ''}${!isModelsWorkspace ? ' settings-content-normalized' : ''}`}
                data-layout={workspaceLayout}
                data-family={boundedFamily ?? schedulingFamily}
                data-composition={isModelsWorkspace ? undefined : composition}
              >
                {workspaceLayout === 'inventory' && supporting}
                <section
                  key="configuration"
                  className="settings-blank-column settings-prototype-configuration"
                >
                  {tab === 'connections' && connectionSection === 'sql-reporting' && (
                    <ReportingSettings />
                  )}
                  {tab === 'connections' && connectionSection === 'opentelemetry' && (
                    <OpenTelemetrySettings overflowTarget={overflowColumn} />
                  )}
                  {tab === 'general' && generalSection === 'personalization' && (
                    <div className="settings-personalization-profile">
                      <OperatorProfile onSaved={onOperatorProfileChanged} />
                      <OperatorTimezone />
                    </div>
                  )}
                  {tab === 'general' && generalSection === 'trace-retention' && (
                    <RetentionSettings />
                  )}
                  {tab === 'general' && generalSection === 'brain-memory' && (
                    <BrainEmbeddingSettings savedProviders={selectableProviders} />
                  )}
                  {tab === 'general' && generalSection === 'export' && (
                    <ExportSettings overflowTarget={overflowColumn} />
                  )}
                  {tab === 'general' && generalSection === 'rail-panels' && (
                    <RailLayoutSettings
                      availablePanels={availablePanels}
                      accepted={{
                        chatSettingsSide,
                        leftRailLayout,
                        leftSinglePanel,
                        leftTopPanel,
                        leftBottomPanel,
                        rightRailLayout,
                        rightSinglePanel,
                        rightTopPanel,
                        rightBottomPanel,
                      }}
                      commit={(next) => {
                        if (next.chatSettingsSide !== chatSettingsSide)
                          setChatSettingsSide?.(next.chatSettingsSide);
                        if (next.leftRailLayout !== leftRailLayout)
                          setLeftRailLayout(next.leftRailLayout);
                        if (next.leftSinglePanel !== leftSinglePanel)
                          setLeftSinglePanel(next.leftSinglePanel);
                        if (next.leftTopPanel !== leftTopPanel) setLeftTopPanel(next.leftTopPanel);
                        if (next.leftBottomPanel !== leftBottomPanel)
                          setLeftBottomPanel(next.leftBottomPanel);
                        if (next.rightRailLayout !== rightRailLayout)
                          setRightRailLayout(next.rightRailLayout);
                        if (next.rightSinglePanel !== rightSinglePanel)
                          setRightSinglePanel(next.rightSinglePanel);
                        if (next.rightTopPanel !== rightTopPanel)
                          setRightTopPanel(next.rightTopPanel);
                        if (next.rightBottomPanel !== rightBottomPanel)
                          setRightBottomPanel(next.rightBottomPanel);
                      }}
                      showChat={!!setChatSettingsSide}
                    />
                  )}

                  {tab === 'agents' &&
                    (agentGlobal ? (
                      globalSection === 'inner-self' ? (
                        <InnerSelf overflowTarget={overflowColumn} />
                      ) : globalSection === 'privacy' ? (
                        <AgentConversationPrivacy />
                      ) : globalSection === 'crons' ? (
                        <AgentSchedules
                          agentId={null}
                          targets={enabledAgents(
                            operationalAgents(catalog, activeModOwners ?? new Set()),
                          )}
                          savedProviders={selectableProviders}
                          overflowTarget={overflowColumn}
                        />
                      ) : globalSection === 'minions' ? (
                        <MinionSettings key="global-minions" overflowTarget={overflowColumn} />
                      ) : globalSection === 'global-documents' ? (
                        <GlobalProfileDocuments overflowTarget={overflowColumn} />
                      ) : (
                        <ExecutionBoundaries overflowTarget={overflowColumn} />
                      )
                    ) : !settingsSelected ? (
                      <SettingSection title="Agent setup">
                        <p className="hint">
                          No agents configured yet. Create your first agent to unlock the rest of
                          the agent settings.
                        </p>
                      </SettingSection>
                    ) : agentSection === 'skills' ? (
                      <SkillsSettings
                        agentView
                        agents={agents}
                        agentId={settingsSelected?.id ?? ''}
                        overflowTarget={overflowColumn}
                      />
                    ) : agentSection === 'mcp-tools' ? (
                      <AgentMcpTools
                        agentId={settingsSelected?.id ?? ''}
                        overflowTarget={overflowColumn}
                      />
                    ) : (
                      <AgentSettings
                        onOpenChat={
                          onOpenChat
                            ? (...args) => leaveSettings(() => onOpenChat(...args))
                            : undefined
                        }
                        selected={settingsSelected}
                        savedProviders={
                          agentSection === 'details' ? savedProviders : selectableProviders
                        }
                        onAgentsChanged={onAgentsChanged}
                        section={agentSection}
                        overflowTarget={overflowColumn}
                      />
                    ))}
                  {tab === 'skills' && (
                    <SkillsSettings
                      agents={enabledAgents(agents)}
                      agentId={settingsSelected?.id ?? ''}
                      section={skillsSection}
                      onSectionChange={setSkillsSection}
                      overflowTarget={overflowColumn}
                    />
                  )}
                  {tab === 'connections' && connectionSection === 'authentication' && (
                    <AuthenticationSettings />
                  )}
                  {tab === 'connections' && connectionSection === 'model-providers' && (
                    <ModelConnections
                      key="models"
                      savedProviders={savedProviders}
                      onModelConnectionsChanged={onModelConnectionsChanged}
                      mcpConnections={null}
                      overflowTarget={overflowColumn}
                    />
                  )}
                  {tab === 'connections' && connectionSection === 'load-balancing' && (
                    <ModelConnections
                      key="load-balancing"
                      loadBalancing
                      savedProviders={savedProviders}
                      onModelConnectionsChanged={onModelConnectionsChanged}
                      mcpConnections={null}
                      overflowTarget={overflowColumn}
                    />
                  )}
                  {tab === 'connections' && connectionSection === 'mcp-servers' && (
                    <McpConnections overflowTarget={overflowColumn} />
                  )}
                  {tab === 'connections' && connectionSection === 'mcp-apps' && <McpAppsSettings />}
                  {tab === 'connections' && connectionSection === 'api-tokens' && (
                    <ApiTokensSettings overflowTarget={overflowColumn} />
                  )}
                  {tab === 'mods' && (
                    <ModsSettings section={modsSection} overflowTarget={overflowColumn} />
                  )}
                  {selectedContribution?.settingsUrl && (
                    <ModSettingsHost
                      key={`${selectedContribution.modId}:${selectedContribution.version ?? ''}`}
                      modId={selectedContribution.modId}
                      settingsUrl={`${selectedContribution.settingsUrl}${selectedContribution.version ? `?v=${encodeURIComponent(selectedContribution.version)}` : ''}`}
                      agents={enabledAgents(agents)}
                      onAgentsChanged={onAgentsChanged}
                      navigationTarget={hidden ? null : modNavigationColumn}
                      overflowTarget={overflowColumn}
                      selectorTarget={hidden ? null : modSelectorColumn}
                      onSelectorVisibilityChange={hidden ? undefined : setHasModSelector}
                      selectedAgentId={selectedAgentId}
                      selectedSectionId={nativeSettingMatch?.[2]}
                      onResolveDefault={(first) =>
                        initialSections.current.set(selectedContribution.modId, first)
                      }
                      onSectionChange={(sectionId) => {
                        const owner = selectedContribution.modId;
                        // A dynamic extension can expose only a placeholder manifest ID.
                        // Route its first section back to the same retained editor.
                        const id =
                          sectionId === initialSections.current.get(owner)
                            ? (selectedContribution.settings?.[0]?.id ?? '__default__')
                            : sectionId;
                        setTab(modSettingsTab(owner, id));
                      }}
                    />
                  )}
                </section>
                {workspaceLayout !== 'inventory' && supporting}
              </div>
            );
          }}
        </SettingsWorkspace>
        <aside
          className="settings-utility-panel"
          aria-label="System statistics"
          aria-hidden={!utilityPanelOpen}
        >
          <header>
            <span>System statistics</span>
            <button
              type="button"
              onClick={() => setUtilityPanelOpen(false)}
              aria-label="Collapse system statistics"
            >
              <Chevron direction="right" />
            </button>
          </header>
          <SystemStatsRail active={utilityPanelOpen} />
        </aside>
        {!utilityPanelOpen && (
          <button
            className="settings-utility-panel-toggle"
            type="button"
            onClick={() => setUtilityPanelOpen(true)}
            aria-label="Open system statistics"
            aria-expanded="false"
          >
            <Chevron direction="left" />
          </button>
        )}
      </main>
    </>
  );
}

function AppearanceSettings({
  theme: accepted,
  setTheme: commit,
  previewTheme,
}: Pick<ComponentProps<typeof Settings>, 'theme' | 'setTheme' | 'previewTheme'>) {
  const [theme, setTheme, themeActions] = useLocalDraft(accepted, commit);
  const [effects, commitEffects] = usePersistedForgeEffects();
  const [forgeEffects, setForgeEffects, effectsActions] = useLocalDraft(effects, commitEffects);
  useLayoutEffect(() => {
    if (theme === accepted || !previewTheme) return;
    previewTheme(theme);
    return () => previewTheme(undefined);
  }, [theme, accepted, previewTheme]);
  return (
    <>
      <SettingSection title="Appearance">
        <fieldset className="theme-picker">
          <legend>Theme</legend>
          <div>
            {themes.map((option) => (
              <button
                type="button"
                className={theme === option ? 'active' : ''}
                onClick={() => setTheme(option)}
                aria-pressed={theme === option}
                key={option}
              >
                <i className={`theme-swatch ${option}`} aria-hidden="true" />
                <span>
                  <b>{themeDetails[option].label}</b>
                  <small>{themeDetails[option].description}</small>
                </span>
              </button>
            ))}
          </div>
        </fieldset>
        {themeActions}
      </SettingSection>
      <SettingSection title="Effects">
        <label className="settings-checkbox-row">
          <input
            type="checkbox"
            checked={forgeEffects}
            onChange={(event) => setForgeEffects(event.target.checked)}
          />
          Forge effects
        </label>
        {effectsActions}
      </SettingSection>
    </>
  );
}
type RailDraft = Required<
  Pick<
    ComponentProps<typeof Settings>,
    | 'chatSettingsSide'
    | 'leftRailLayout'
    | 'leftSinglePanel'
    | 'leftTopPanel'
    | 'leftBottomPanel'
    | 'rightRailLayout'
    | 'rightSinglePanel'
    | 'rightTopPanel'
    | 'rightBottomPanel'
  >
>;
function RailLayoutSettings({
  accepted,
  commit,
  availablePanels,
  showChat,
}: {
  accepted: RailDraft;
  commit: (next: RailDraft) => void;
  availablePanels?: readonly PanelDefinition[];
  showChat: boolean;
}) {
  const [draft, update, actions] = useLocalDraft(accepted, commit);
  return (
    <SettingSection title="Rail Panels">
      {showChat && (
        <label className="field">
          Chat Settings rail
          <select
            value={draft.chatSettingsSide}
            onChange={(event) =>
              update({
                ...draft,
                chatSettingsSide: event.target.value === 'left' ? 'left' : 'right',
              })
            }
          >
            <option value="left">Left</option>
            <option value="right">Right</option>
          </select>
        </label>
      )}
      <div className="field-pair compact-fields">
        <RailPanelSettings
          availablePanels={availablePanels}
          side="Left"
          layout={draft.leftRailLayout}
          setLayout={(value) => update({ ...draft, leftRailLayout: value })}
          singlePanel={draft.leftSinglePanel}
          setSinglePanel={(value) => update({ ...draft, leftSinglePanel: value })}
          topPanel={draft.leftTopPanel}
          setTopPanel={(value) => update({ ...draft, leftTopPanel: value })}
          bottomPanel={draft.leftBottomPanel}
          setBottomPanel={(value) => update({ ...draft, leftBottomPanel: value })}
        />
        <RailPanelSettings
          availablePanels={availablePanels}
          side="Right"
          layout={draft.rightRailLayout}
          setLayout={(value) => update({ ...draft, rightRailLayout: value })}
          singlePanel={draft.rightSinglePanel}
          setSinglePanel={(value) => update({ ...draft, rightSinglePanel: value })}
          topPanel={draft.rightTopPanel}
          setTopPanel={(value) => update({ ...draft, rightTopPanel: value })}
          bottomPanel={draft.rightBottomPanel}
          setBottomPanel={(value) => update({ ...draft, rightBottomPanel: value })}
        />
      </div>
      {actions}
    </SettingSection>
  );
}
