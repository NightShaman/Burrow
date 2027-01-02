import { NewAgentDialog } from './NewAgentDialog';
import './book.css';
import { useUnsavedNavigation } from '../../app/UnsavedChanges';
import { useLocalDraft } from './GeneralDraft';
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
  isAgentEnabled,
  agentRailMembers,
  enabledAgents,
  operationalAgents,
  settingsAgents,
} from '../../app/agentCatalog';
import { SettingsWorkspace, useSettingsDrafts } from './SettingsDrafts';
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
import { FirstRunSetup } from './FirstRunSetup';
import { ModelConnections } from './ModelConnections';
import { OperatorTimezone } from './OperatorTimezone';
import { OperatorProfile } from './OperatorProfile';
import { AgentSchedules } from './AgentSchedules';
import { AgentSettings } from './AgentSettings';

import { ExportSettings } from './ExportSettings';
import { SettingSection } from './SettingsPrimitives';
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
  const [utilityPanelOpen, setUtilityPanelOpen] = useState(() =>
    readStoredValue({
      key: settingsUtilityPanelStorageKey,
      version: 1,
      fallback: false,
      validate: isBoolean,
      decodeLegacy: (raw) => (raw === 'true' ? true : raw === 'false' ? false : undefined),
    }),
  );
  const toggling = useRef(false);
  function toggleStats(next: boolean) {
    toggling.current = true;
    setUtilityPanelOpen(next);
  }
  useEffect(() => {
    writeStoredValue(settingsUtilityPanelStorageKey, 1, utilityPanelOpen);
    if (toggling.current)
      document
        .querySelector<HTMLButtonElement>(
          utilityPanelOpen
            ? '#book .settings-utility-panel header button'
            : '#book .settings-utility-panel-toggle',
        )
        ?.focus({ preventScroll: true });
    toggling.current = false;
  }, [utilityPanelOpen]);
  const selectableProviders = selectableConversationProviders(savedProviders);

  const leaveSettings = useUnsavedNavigation();
  const drafts = useSettingsDrafts();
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
  const [discoveredContributions, setTargetContributions] = useState<ModContribution[]>([]);
  const targetContributions = activeModOwners
    ? discoveredContributions.filter(({ modId }) => activeModOwners.has(modId))
    : discoveredContributions;
  const [modCatalogError, setModCatalogError] = useState('');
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
  const [expanded, expand] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const targets = enabledAgents(operationalAgents(catalog, activeModOwners ?? new Set()));

  const agents = settingsAgents(catalog);
  const [aid, pick] = useState(selected.id);
  const agent = agents.find((a) => a.id === aid) ?? agents[0];
  const setupFinished = useRef(false);
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);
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
  const completeFirstRun = async () => {
    const status = await api<SetupStatus>('/api/setup/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    setupFinished.current = true;
    setSetupStatus(status);
  };
  const [wizard, showWizard] = useState(previewFirstRun);
  useEffect(() => {
    if (
      previewFirstRun ||
      setupStatus?.wizardStep === 'fresh' ||
      setupStatus?.wizardStep === 'incomplete'
    )
      showWizard(true);
  }, [previewFirstRun, setupStatus]);
  const initialSections = useRef(new Map<string, string>());
  const mod = tab.match(/^mod-settings:([^:]+):(.+)$/);
  const [location, setLocation] = useState<{ tab: SettingsTab; id: string }>();
  const current =
    location?.tab === tab
      ? location.id
      : mod
        ? 'mod-' + mod[1]
        : tab === 'agents'
          ? 'details'
          : tab === 'skills'
            ? 'skills-installed'
            : tab === 'connections'
              ? 'models'
              : tab === 'mods'
                ? 'mods'
                : 'profile';
  function open(id: string, section?: string) {
    if (drafts.saving) return;
    const group = pages[id]?.group;
    const next: SettingsTab =
      group === 'Agents' || group === 'Global'
        ? 'agents'
        : group === 'Mod settings'
          ? `mod-settings:${id.slice(4)}:${section ?? '__default__'}`
          : group === 'Connections'
            ? 'connections'
            : group === 'Mods'
              ? 'mods'
              : group === 'Skills'
                ? 'skills'
                : 'general';
    setLocation({ tab: next, id });
    setTab(next);
  }
  const source = {
    savedProviders,
    onModelConnectionsChanged,
    mcpConnections: null,
  };
  type Target = HTMLElement | null;
  function agentPage(
    section: ComponentProps<typeof AgentSettings>['section'] | 'skills',
    title: string,
  ) {
    return {
      group: 'Agents',
      title,
      list: 'Agents',
      body: () =>
        agent ? (
          <>
            {section === 'profile-documents' ? (
              <Supporting>
                {(t) => (
                  <AgentSettings
                    selected={agent}
                    section={section}
                    onAgentsChanged={onAgentsChanged}
                    savedProviders={selectableProviders}
                    overflowTarget={t}
                  />
                )}
              </Supporting>
            ) : section === 'skills' ? (
              <SkillsSettings agentView agents={agents} agentId={agent.id} />
            ) : (
              <AgentSettings
                onOpenChat={
                  onOpenChat ? (...args) => leaveSettings(() => onOpenChat(...args)) : undefined
                }
                selected={agent}
                savedProviders={section === 'details' ? savedProviders : selectableProviders}
                onAgentsChanged={onAgentsChanged}
                section={section}
                overflowTarget={null}
              />
            )}
          </>
        ) : (
          <p>No agents configured.</p>
        ),
    };
  }
  function skillPage(section: 'installed' | 'repo' | 'text', title: string) {
    return {
      group: 'Skills',
      title,
      list: section === 'installed' ? 'Skills' : undefined,
      body: (t: Target) => (
        <SkillsSettings
          agents={enabledAgents(agents)}
          agentId={agent?.id ?? ''}
          section={section}
          onSectionChange={(id) => open('skills-' + id)}
          overflowTarget={t}
        />
      ),
    };
  }
  const pages: {
    [key: string]: {
      group: string;
      title: string;
      list?: string;
      body: (target: Target) => React.ReactNode;
    };
  } = {
    profile: {
      group: 'General',
      title: 'Operator profile',
      body: () => (
        <>
          <OperatorProfile onSaved={onOperatorProfileChanged} />
          <OperatorTimezone />
        </>
      ),
    },
    display: {
      group: 'General',
      title: 'Appearance',
      body: () => (
        <>
          <AppearanceSettings {...{ theme, setTheme, previewTheme }} />
          <BrowserTabSettings />
        </>
      ),
    },
    rails: {
      group: 'General',
      title: 'Rail panels',
      body: () => (
        <>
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
              if (next.leftRailLayout !== leftRailLayout) setLeftRailLayout(next.leftRailLayout);
              if (next.leftSinglePanel !== leftSinglePanel)
                setLeftSinglePanel(next.leftSinglePanel);
              if (next.leftTopPanel !== leftTopPanel) setLeftTopPanel(next.leftTopPanel);
              if (next.leftBottomPanel !== leftBottomPanel)
                setLeftBottomPanel(next.leftBottomPanel);
              if (next.rightRailLayout !== rightRailLayout)
                setRightRailLayout(next.rightRailLayout);
              if (next.rightSinglePanel !== rightSinglePanel)
                setRightSinglePanel(next.rightSinglePanel);
              if (next.rightTopPanel !== rightTopPanel) setRightTopPanel(next.rightTopPanel);
              if (next.rightBottomPanel !== rightBottomPanel)
                setRightBottomPanel(next.rightBottomPanel);
            }}
            showChat={!!setChatSettingsSide}
          />

          <AgentSidebarSettings
            groups={agentPanelGroups}
            preferences={agentRailPreferences ?? { view: 'regular', order: [] }}
            setPreferences={setAgentRailPreferences}
          />
          <AccountRailSettings providers={savedProviders} />
        </>
      ),
    },
    retention: {
      group: 'General',
      title: 'Trace retention',
      body: () => <RetentionSettings />,
    },
    continuity: {
      group: 'General',
      title: 'Continuity',
      body: () => (
        <>
          <BrainEmbeddingSettings savedProviders={selectableProviders} />
          <CuratorSettings savedProviders={selectableProviders} />
        </>
      ),
    },
    export: {
      group: 'General',
      title: 'Export & import',
      body: () => <ExportSettings />,
    },
    details: agentPage('details', 'Agent details'),
    grants: agentPage('mcp-tools', 'MCP grants'),
    documents: agentPage('profile-documents', 'Profile documents'),
    minions: agentPage('minions', 'Minions'),
    jobs: agentPage('cron-jobs', 'Cron jobs'),
    events: agentPage('workflow-events', 'Workflow events'),
    dreams: agentPage('dreams', 'Dreams'),
    skills: agentPage('skills', 'Agent skills'),
    global: {
      group: 'Global',
      title: 'Global documents',
      body: () => <Supporting>{(t) => <GlobalProfileDocuments overflowTarget={t} />}</Supporting>,
    },
    privacy: {
      group: 'Global',
      title: 'Conversation privacy',
      body: () => <AgentConversationPrivacy />,
    },
    crons: {
      group: 'Global',
      title: 'Global crons',
      list: 'Schedules',
      body: (t) => (
        <AgentSchedules
          agentId={null}
          targets={targets}
          savedProviders={selectableProviders}
          overflowTarget={t}
        />
      ),
    },
    boundaries: {
      group: 'Global',
      title: 'Execution boundaries',
      list: 'Boundaries',
      body: (t) => <ExecutionBoundaries overflowTarget={t} />,
    },
    defaults: {
      group: 'Global',
      title: 'Global minions',
      body: () => <MinionSettings />,
    },
    'skills-installed': skillPage('installed', 'Installed skills'),
    'skills-repo': skillPage('repo', 'Import from repository'),
    'skills-text': skillPage('text', 'New text skill'),
    models: {
      group: 'Connections',
      title: 'Models',
      list: 'Providers',
      body: (t) => <ModelConnections {...source} overflowTarget={t} />,
    },
    pools: {
      group: 'Connections',
      title: 'Load balancing',
      list: 'Pools',
      body: (t) => <ModelConnections {...source} loadBalancing overflowTarget={t} />,
    },
    servers: {
      group: 'Connections',
      title: 'MCP servers',
      list: 'Servers',
      body: (t) => <McpConnections overflowTarget={t} />,
    },
    apps: {
      group: 'Connections',
      title: 'MCP Apps',
      body: () => <McpAppsSettings />,
    },
    tokens: {
      group: 'Connections',
      title: 'API tokens',
      list: 'Tokens',
      body: (t) => <ApiTokensSettings overflowTarget={t} />,
    },
    auth: {
      group: 'Connections',
      title: 'Authentication',
      body: () => <AuthenticationSettings />,
    },
    telemetry: {
      group: 'Connections',
      title: 'OpenTelemetry',
      list: 'Destinations',
      body: (t) => <OpenTelemetrySettings overflowTarget={t} />,
    },
    reporting: {
      group: 'Connections',
      title: 'SQL Reporting',
      body: () => <ReportingSettings />,
    },
    mods: {
      group: 'Mods',
      title: 'Installed mods',
      list: 'Installed',
      body: (t) => <ModsSettings section="installed" overflowTarget={t} />,
    },
    sources: {
      group: 'Mods',
      title: 'Mod sources',
      list: 'Sources',
      body: (t) => <ModsSettings section="sources" overflowTarget={t} />,
    },
    checks: {
      group: 'Mods',
      title: 'Automatic source checks',
      body: () => <ModsSettings section="automatic-checks" overflowTarget={null} />,
    },
  };
  for (const item of targetContributions) {
    if (!item.settingsUrl) {
      const settings = item.settings;
      if (!settings?.length) continue;
      const selected = settings.find((x) => x.id === mod?.[2]) ?? settings[0];
      pages['mod-' + item.modId] = {
        group: 'Mod settings',
        title: item.name,
        list: 'Sections',
        body: (t) => (
          <>
            {t &&
              createPortal(
                <nav
                  className="settings-prototype-section-items"
                  aria-label={`${item.name} settings sections`}
                >
                  {settings.map((x) => (
                    <button
                      type="button"
                      key={x.id}
                      aria-current={selected === x ? 'page' : undefined}
                      onClick={() => open('mod-' + item.modId, x.id)}
                    >
                      {x.navigation.title}
                    </button>
                  ))}
                </nav>,
                t,
              )}
            <h2>{selected.primary.title}</h2>
          </>
        ),
      };
      continue;
    }
    const url = item.settingsUrl + (item.version ? '?v=' + encodeURIComponent(item.version) : '');
    pages['mod-' + item.modId] = {
      group: 'Mod settings',
      title: item.name,
      list: 'Sections',
      body: (t) => (
        <Supporting>
          {(extra) => (
            <ModSettingsHost
              key={url}
              modId={item.modId}
              settingsUrl={url}
              agents={enabledAgents(agents)}
              selectedAgentId={selectedAgentId}
              selectedSectionId={mod?.[2]}
              onResolveDefault={(first) => initialSections.current.set(item.modId, first)}
              onSectionChange={(id) => open('mod-' + item.modId, id)}
              onAgentsChanged={onAgentsChanged}
              navigationTarget={t}
              overflowTarget={extra}
            />
          )}
        </Supporting>
      ),
    };
  }
  useLayoutEffect(() => {
    document.querySelector('.bookNav [aria-current]')?.scrollIntoView?.({ block: 'nearest' });
    document
      .querySelector('.bookBody:not([hidden]) .bookList [aria-pressed="true"]')
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [current, discoveredContributions, agent?.id]);
  const page: (typeof pages)[string] = Object.hasOwn(pages, current)
    ? pages[current]
    : {
        group: 'Settings',
        title: 'Unavailable',
        body: () => <p>{modCatalogError || 'Waiting for an available Settings page…'}</p>,
      };
  const firstSection =
    mod &&
    (initialSections.current.get(mod[1]) ??
      targetContributions.find((x) => x.modId === mod[1])?.settings?.[0]?.id);
  const route =
    mod && mod[2] !== firstSection && mod[2] !== '__default__'
      ? tab
      : page.list === 'Agents'
        ? current + ':' + agent?.id
        : current;
  const isGlobal = page.group === 'Global';
  const scoped = isGlobal || page.group === 'Agents';
  const pairs: Record<string, string> = { documents: 'global', jobs: 'crons', minions: 'defaults' };
  const individual = Object.keys(pairs).find((k) => pairs[k] === current);
  const lastAgentView = useRef('details');
  useLayoutEffect(() => {
    if (scoped) lastAgentView.current = current;
  }, [scoped, current]);
  const sections = Object.entries(pages).filter(([, p]) => p.group === page.group);
  const entries = Object.entries(pages).filter(
    ([id, p]) => p.group !== 'Global' && (p.group !== 'Agents' || id === 'details'),
  );
  const selectedPage = scoped ? 'details' : current;
  const visit = (id: string) => open(id === 'details' ? lastAgentView.current : id);
  const shortName = (title: string) =>
    title
      .replace(/^(Global|Agent|Profile) (.)/, (_, _prefix, letter) => letter.toUpperCase())
      .replace('Crons', 'Cron jobs');
  const groups = [...new Set(entries.map(([, p]) => p.group))];
  const list = scoped ? 'Agents' : page.list;
  const header = (
    <div className="bookBar">
      <h1>
        <span>Settings / {isGlobal ? 'Agents / Global' : page.group} / </span>
        {page.title}
      </h1>
      {drafts.actions}
    </div>
  );
  return (
    <>
      {navigationTarget && createPortal(header, navigationTarget)}
      <main
        id="book"
        aria-label="Settings workspace"
        className={`settings-blank-slate settings-fidgit has-top-navigation${utilityPanelOpen ? ' has-utility-panel' : ''}`}
        inert={drafts.saving}
      >
        {!navigationTarget && header}
        <nav className="bookNav" aria-label="Settings pages">
          {modCatalogError && <p role="alert">{modCatalogError}</p>}
          {groups.map((g) => (
            <div key={g}>
              {g !== 'Agents' && (
                <button
                  type="button"
                  className="sectionToggle"
                  aria-expanded={expanded === g}
                  data-active={page.group === g}
                  onClick={() => expand(expanded === g ? null : g)}
                >
                  {g}
                  <span aria-hidden="true">›</span>
                </button>
              )}
              {(g === 'Agents' || expanded === g) &&
                entries
                  .filter(([, p]) => p.group === g)
                  .map(([id, p]) => (
                    <button
                      key={id}
                      aria-current={selectedPage === id ? 'page' : undefined}
                      onClick={() => {
                        if (g === 'Agents') expand(null);
                        visit(id);
                      }}
                    >
                      {g === 'Agents' ? 'Agents' : p.title}
                    </button>
                  ))}
            </div>
          ))}
        </nav>
        <select
          className="bookMobile"
          aria-label="Settings page"
          value={selectedPage}
          onChange={(e) => visit(e.target.value)}
        >
          {groups.map((g) => (
            <optgroup key={g} label={g === 'Global' ? 'Agents / Global' : g}>
              {entries
                .filter(([, p]) => p.group === g)
                .map(([id, p]) => (
                  <option value={id} key={id}>
                    {g === 'Agents' ? 'Agents' : p.title}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        {wizard && (
          <FirstRunSetup
            agents={agents}
            selectedId={agent?.id ?? ''}
            onSelect={pick}
            onAgentsChanged={onAgentsChanged}
            onModelConnectionsChanged={onModelConnectionsChanged}
            onOperatorProfileChanged={onOperatorProfileChanged}
            onSetupComplete={completeFirstRun}
            onFirstRunComplete={() => {
              showWizard(false);
              leaveSettings(onFirstRunComplete);
            }}
          />
        )}
        {adding && (
          <NewAgentDialog
            onClose={() => setAdding(false)}
            onSelect={(id) => {
              pick(id);
              open('details');
            }}
            onAgentsChanged={onAgentsChanged}
          />
        )}
        <SettingsWorkspace drafts={drafts} id={route}>
          {({ hidden, overflowColumn, setOverflowColumn }) => (
            <div className="bookBody" data-view={current} hidden={hidden}>
              {list && (
                <aside className="bookList" aria-label={list}>
                  <h2>{list}</h2>
                  {scoped && (
                    <button className="secondary" onClick={() => setAdding(true)}>
                      Add agent
                    </button>
                  )}
                  {scoped ? (
                    <div
                      role="group"
                      aria-label="Configured agents"
                      onKeyDown={(e) => {
                        const items = Array.from(e.currentTarget.querySelectorAll('button'));
                        const index = items.indexOf(e.target as HTMLButtonElement);
                        const next: Record<string, number> = {
                          Home: 0,
                          End: items.length - 1,
                          ArrowDown: index + 1,
                          ArrowUp: index - 1,
                          ArrowLeft: index - 1,
                          ArrowRight: index + 1,
                        };
                        if (Object.hasOwn(next, e.key)) {
                          e.preventDefault();
                          items[next[e.key]]?.focus();
                        }
                      }}
                    >
                      <button
                        type="button"
                        aria-pressed={isGlobal}
                        onClick={() => !isGlobal && open(pairs[current] ?? 'global')}
                      >
                        Global
                      </button>
                      {agents.map((a) => (
                        <button
                          type="button"
                          key={a.id}
                          className={isAgentEnabled(a) ? undefined : 'agent-disabled'}
                          title={isAgentEnabled(a) ? a.name : `${a.name} (disabled)`}
                          aria-pressed={!isGlobal && agent?.id === a.id}
                          onClick={() => {
                            pick(a.id);
                            if (isGlobal) open(individual ?? 'details');
                          }}
                        >
                          {a.name}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div ref={setOverflowColumn} />
                  )}
                </aside>
              )}
              <div className="bookEditor">
                {scoped && (
                  <nav
                    className="scopeNav"
                    aria-label={isGlobal ? 'Global settings' : 'Agent settings'}
                  >
                    {sections.map(([id, p]) => (
                      <button
                        type="button"
                        key={id}
                        aria-current={current === id ? 'page' : undefined}
                        onClick={() => open(id)}
                      >
                        {shortName(p.title)}
                      </button>
                    ))}
                    <select
                      aria-label="Settings section"
                      value={current}
                      onChange={(e) => open(e.target.value)}
                    >
                      {sections.map(([id, p]) => (
                        <option key={id} value={id}>
                          {shortName(p.title)}
                        </option>
                      ))}
                    </select>
                  </nav>
                )}
                <div className="bookScroll" role="region" aria-label={page.title} tabIndex={0}>
                  <div className="bookForm">
                    {isGlobal && page.list && <div className="bookExtra" ref={setOverflowColumn} />}
                    {page.body(overflowColumn)}
                  </div>
                </div>
              </div>
            </div>
          )}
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
              onClick={() => toggleStats(false)}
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
            onClick={() => toggleStats(true)}
            title="Open system statistics"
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

function Supporting({ children }: { children: (t: HTMLElement | null) => React.ReactNode }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  return (
    <>
      {children(target)}
      <div className="bookExtra" ref={setTarget} />
    </>
  );
}
