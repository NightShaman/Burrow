import { contextUsageLabel } from './contextUsageLabel';
import { agentRailMembers } from '../../app/agentCatalog';
import { useEffect, useId, useState, type PointerEvent, type ReactNode } from 'react';
import type { Agent, FileNode, PanelId } from '../../app/types';
import type { RailLayout } from '../../app/usePersistedLayout';
import { api, type RuntimeHealth, type RuntimeMetrics } from '../../app/api';
import type { ProviderConnectionStatus } from '../../app/useRuntimeDashboard';
import { getPanelTitle, type PanelDefinition } from '../../app/panelRegistry';
import { orderAgents, type AgentRailView } from '../../app/useAgentRailPreferences';
import { minionTree, type MinionNode } from './minionTree';
import { childStreamId } from '../../app/useRuntimeSelection';
import './workspace-rail.css';

export function Chevron({ direction }: { direction: 'left' | 'right' | 'down' }) {
  return (
    <svg className={`chevron chevron-${direction}`} viewBox="0 0 16 16" aria-hidden="true">
      <path d="m5.5 2.75 5.25 5.25-5.25 5.25" />
    </svg>
  );
}

export function RailExpander({
  label,
  onClick,
  side,
}: {
  label: string;
  onClick: () => void;
  side: 'left' | 'right';
}) {
  return (
    <button className={`rail-expander ${side}`} onClick={onClick} aria-label={label}>
      <Chevron direction={side === 'left' ? 'right' : 'left'} />
    </button>
  );
}

export type WorkspacePanelContext = {
  agents: Agent[];
  selected: Agent;
  selectedStreamId: string;
  expandedAgents: Set<string>;
  onToggleAgent: (id: string) => void;
  onSelectAgent: (agent: Agent) => void;
  onSelectSubagent: (agentId: string, subagentId: string) => void;
  onOpenFile: (node: FileNode) => void;
};

export function WorkspaceRail({
  collapsed,
  panels,
  topPanel,
  bottomPanel,
  singlePanel,
  layout,
  renderPanel,
  onExpand,
  onCollapse,
  onResizeSplit,
  split = 50,
  onSplitChange,
}: {
  collapsed: boolean;
  panels?: readonly PanelDefinition[];
  topPanel: PanelId;
  bottomPanel: PanelId;
  singlePanel?: PanelId;
  layout: RailLayout;
  renderPanel: (panel: PanelId) => ReactNode;
  onExpand: () => void;
  onCollapse: () => void;
  onResizeSplit: (event: PointerEvent) => void;
  split?: number;
  onSplitChange?: (value: number) => void;
}) {
  const fullPanel =
    layout === 'divided'
      ? topPanel
      : (singlePanel ?? (layout === 'bottom' ? bottomPanel : topPanel));
  const isDivided = layout === 'divided';
  return (
    <aside className={`left-rail ${collapsed ? 'collapsed' : ''}`}>
      {collapsed ? (
        <RailExpander label="Open left rail" onClick={onExpand} side="left" />
      ) : (
        <>
          <div className="rail-head">
            <span>{getPanelTitle(fullPanel, panels)}</span>
            <button onClick={onCollapse} aria-label="Collapse left rail">
              <Chevron direction="left" />
            </button>
          </div>
          <div className={`left-panes ${isDivided ? 'divided' : 'full'}`}>
            <section className="rail-panel top">
              {renderPanel(isDivided ? topPanel : fullPanel)}
            </section>
            {isDivided && (
              <>
                <button
                  className="resize-divider vertical"
                  role="separator"
                  aria-orientation="horizontal"
                  aria-valuemin={25}
                  aria-valuemax={75}
                  aria-valuenow={split}
                  onKeyDown={(event) => {
                    const next =
                      event.key === 'Home'
                        ? 25
                        : event.key === 'End'
                          ? 75
                          : event.key === 'ArrowUp'
                            ? split - 5
                            : event.key === 'ArrowDown'
                              ? split + 5
                              : null;
                    if (next !== null) {
                      event.preventDefault();
                      onSplitChange?.(Math.max(25, Math.min(75, next)));
                    }
                  }}
                  onPointerDown={onResizeSplit}
                  aria-label="Resize left rail panels"
                />
                <section className="rail-panel bottom">
                  <div className="rail-head">
                    <span>{getPanelTitle(bottomPanel, panels)}</span>
                  </div>
                  {renderPanel(bottomPanel)}
                </section>
              </>
            )}
          </div>
        </>
      )}
    </aside>
  );
}

export function AgentsPanel({
  ownerModId,
  agents,
  view = 'regular',
  order = [],
  selectedStreamId,
  expandedAgents,
  onToggleAgent,
  onSelectAgent,
  onSelectSubagent,
}: Pick<
  WorkspacePanelContext,
  | 'agents'
  | 'selectedStreamId'
  | 'expandedAgents'
  | 'onToggleAgent'
  | 'onSelectAgent'
  | 'onSelectSubagent'
> & { ownerModId?: string; view?: AgentRailView; order?: string[] }) {
  const members = orderAgents(agentRailMembers(agents, ownerModId), order);
  return (
    <section className={`agent-pane ${view === 'compact' ? 'compact' : ''}`}>
      {members.map((agent) => (
        <AgentCard
          key={agent.id}
          agent={agent}
          selectedStreamId={selectedStreamId}
          expanded={expandedAgents.has(agent.id)}
          compact={view === 'compact'}
          onToggle={() => onToggleAgent(agent.id)}
          onSelect={() => onSelectAgent(agent)}
          onSelectSubagent={(subagentId) => onSelectSubagent(agent.id, subagentId)}
        />
      ))}
    </section>
  );
}

export function WorkspacePanel({
  selected,
  onOpenFile,
  listingError,
  listingStale = false,
}: { listingError?: string | null; listingStale?: boolean } & Pick<
  WorkspacePanelContext,
  'selected' | 'onOpenFile'
>) {
  return (
    <section className="workspace-pane">
      {listingError && (
        <p className="workspace-listing-notice" role="status">
          {listingError}
          {listingStale && ' Showing last complete listing (stale).'}
        </p>
      )}
      <FileTree nodes={selected.files} openFile={onOpenFile} />
    </section>
  );
}

function formatBytes(bytes?: number | null) {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes)) return 'Unavailable';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUptime(seconds?: number | null) {
  if (seconds === undefined || seconds === null || !Number.isFinite(seconds)) return 'Unavailable';
  const totalMinutes = Math.floor(seconds / 60);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function SystemPanel({
  provider,
  providerConnectionStatus,
}: {
  provider: string;
  providerConnectionStatus: ProviderConnectionStatus;
}) {
  const [now, setNow] = useState(() => new Date());
  const [runtimeStatus, setRuntimeStatus] = useState<ProviderConnectionStatus>('checking');
  const [health, setHealth] = useState<RuntimeHealth | null>(null);
  const [metrics, setMetrics] = useState<RuntimeMetrics | null>(null);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    let active = true;
    setRuntimeStatus('checking');
    setHealth(null);
    setMetrics(null);
    const load = () => {
      void Promise.all([api<RuntimeHealth>('/api/health'), api<RuntimeMetrics>('/api/metrics')])
        .then(([nextHealth, nextMetrics]) => {
          if (active) {
            setHealth(nextHealth);
            setMetrics(nextMetrics);
            setRuntimeStatus(nextHealth.ok ? 'connected' : 'disconnected');
          }
        })
        .catch(() => {
          if (active) {
            setHealth(null);
            setMetrics(null);
            setRuntimeStatus('disconnected');
          }
        });
    };
    load();
    const timer = window.setInterval(load, 10000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);
  const traces = health?.traces;
  const process = metrics?.process;
  const heap =
    process?.heapUsedBytes == null || process?.heapTotalBytes == null
      ? 'Unavailable'
      : `${formatBytes(process.heapUsedBytes)} / ${formatBytes(process.heapTotalBytes)}`;
  const stats = [
    ['CPU', process?.cpu.percent == null ? 'Unavailable' : `${process.cpu.percent.toFixed(1)}%`],
    ['RSS', formatBytes(process?.rssBytes)],
    ['Heap', heap],
    ['Uptime', formatUptime(process?.uptimeSeconds)],
    [
      'Trace storage',
      traces
        ? `${formatBytes(traces.logicalBytes)} · ${traces.count ?? '—'} runs`
        : runtimeStatus === 'checking'
          ? 'Loading…'
          : 'Unavailable',
    ],
  ];
  const providerLabel = provider.trim() || 'Provider';
  const providerStatusLabel =
    providerConnectionStatus === 'unknown'
      ? `${providerLabel} connection unverified`
      : providerConnectionStatus === 'checking'
        ? 'Checking provider connection'
        : providerConnectionStatus === 'connected'
          ? `${providerLabel} provider`
          : `${providerLabel} unavailable`;
  return (
    <section className="system-pane">
      <div className="system-clock">
        {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
      </div>
      <div className="system-date">
        {now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}
      </div>
      <div className={`system-status ${runtimeStatus}`}>
        <i /> <span>Local runtime</span> ·{' '}
        {runtimeStatus === 'checking'
          ? 'Checking'
          : runtimeStatus === 'connected'
            ? 'Available'
            : 'Unavailable'}
      </div>
      <div
        className={`system-provider-status ${providerConnectionStatus}`}
        title={providerStatusLabel}
      >
        <i /> <span>{providerLabel}</span>
      </div>
      <div className="system-stats">
        {stats.map(([label, value]) => (
          <div className="system-stat" key={label}>
            <span>{label}</span>
            <b>{value}</b>
          </div>
        ))}
      </div>
    </section>
  );
}

function AgentCard({
  agent,
  selectedStreamId,
  expanded,
  compact,
  onToggle,
  onSelect,
  onSelectSubagent,
}: {
  agent: Agent;
  selectedStreamId: string;
  expanded: boolean;
  compact: boolean;
  onToggle: () => void;
  onSelect: () => void;
  onSelectSubagent: (id: string) => void;
}) {
  const statusId = useId();
  const selected = selectedStreamId === agent.id;
  const showMinions = agent.modAgent?.ownerModId !== 'burrow-menagerie';
  return (
    <div className="agent-group">
      <div className={`agent-card ${selected ? 'active' : ''}`}>
        <button
          type="button"
          className="agent-select"
          onClick={onSelect}
          aria-label={`Select ${agent.name}`}
          aria-describedby={statusId}
          aria-pressed={selected}
        >
          <span className="avatar">
            {agent.avatar.startsWith('data:image/') ? (
              <img src={agent.avatar} alt="" />
            ) : (
              agent.avatar
            )}
          </span>
          <span className="agent-details">
            <span className="agent-summary">
              <span className="agent-identity">
                <span className="agent-name">
                  <b>{agent.name}</b>
                </span>
              </span>
              <span id={statusId} className={`agent-status ${statusClass(agent.activity)}`}>
                <i />
                {agent.activity}
              </span>
            </span>
          </span>
        </button>
        {showMinions && (
          <button
            type="button"
            className="agent-toggle"
            onClick={onToggle}
            aria-label={`${expanded ? 'Collapse' : 'Expand'} ${agent.name}`}
            aria-expanded={expanded}
          >
            <Chevron direction="right" />
          </button>
        )}
        {!compact && <ContextUsage value={agent.context} details={agent.contextDetails} />}
      </div>
      {showMinions && expanded && (
        <AgentMinions
          agent={agent}
          selectedStreamId={selectedStreamId}
          onSelect={onSelectSubagent}
        />
      )}
    </div>
  );
}

function AgentMinions({
  agent,
  selectedStreamId,
  onSelect,
}: {
  agent: Agent;
  selectedStreamId: string;
  onSelect: (id: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) =>
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const coverageNotice =
    agent.minionCoverage === 'deferred'
      ? 'Loading minions…'
      : agent.minionCoverage === 'stale'
        ? 'Minion status unavailable · showing last seen'
        : agent.minionCoverage === 'unavailable'
          ? 'Minion status unavailable'
          : agent.minionScope === 'session'
            ? 'Minions for the requested session only'
            : '';
  return (
    <>
      {coverageNotice && <div className="minion-scope-notice">{coverageNotice}</div>}
      <MinionList
        collapsed={collapsed}
        onToggle={toggle}
        nodes={minionTree(agent.subagents)}
        agentId={agent.id}
        selectedStreamId={selectedStreamId}
        onSelect={onSelect}
      />
    </>
  );
}

function MinionList({
  collapsed,
  onToggle,
  nodes,
  agentId,
  selectedStreamId,
  onSelect,
  level = 1,
}: {
  collapsed: Set<string>;
  onToggle: (id: string) => void;
  nodes: MinionNode[];
  agentId: string;
  selectedStreamId: string;
  onSelect: (id: string) => void;
  level?: number;
}) {
  if (!nodes.length) return null;
  return (
    <ul className="subagent-list" aria-label={level === 1 ? 'Minions' : 'Nested minions'}>
      {nodes.map(({ minion, children }) => {
        const selectionId = childStreamId(agentId, minion.resourceId ?? minion.id);
        const selected = selectedStreamId === selectionId;
        return (
          <li key={minion.id}>
            <div className="subagent-line">
              <button
                type="button"
                className={`subagent-row ${selected ? 'active' : ''}`}
                onClick={() => onSelect(minion.id)}
                aria-label={`Select ${minion.name}`}
                aria-pressed={selected}
              >
                <span className="subagent-copy">
                  <b title={minion.name}>{minion.name}</b>
                  <small>
                    {minion.harness === 'codex'
                      ? 'Codex Minion'
                      : minion.harness === 'claude'
                        ? 'Claude Minion'
                        : minion.harness === 'gemini'
                          ? 'Gemini Minion'
                          : 'Burrow Minion'}{' '}
                    · {minion.retained ? 'Last seen · ' : ''}
                    {minion.activity}
                  </small>
                </span>
              </button>
              {children.length > 0 && (
                <button
                  type="button"
                  className="agent-toggle"
                  onClick={() => onToggle(minion.id)}
                  aria-label={`${collapsed.has(minion.id) ? 'Expand' : 'Collapse'} ${minion.name}`}
                  aria-expanded={!collapsed.has(minion.id)}
                >
                  <Chevron direction="right" />
                </button>
              )}
            </div>
            {!collapsed.has(minion.id) && (
              <MinionList
                collapsed={collapsed}
                onToggle={onToggle}
                nodes={children}
                agentId={agentId}
                selectedStreamId={selectedStreamId}
                onSelect={onSelect}
                level={level + 1}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function ContextUsage({
  value,
  details,
  compact = false,
}: {
  value: number | null;
  details?: Agent['contextDetails'];
  compact?: boolean;
}) {
  const label = contextUsageLabel(value, details);
  return (
    <span
      className={`context-usage ${compact ? 'compact' : ''} ${details?.pressure ? `pressure-${details.pressure}` : ''}`}
      title={label}
      aria-label={label}
    >
      <i>
        <b style={{ width: `${value ?? 0}%` }} />
      </i>
      <em>{value === null ? '—' : `${value}%`}</em>
    </span>
  );
}

function FileTree({ nodes, openFile }: { nodes: FileNode[]; openFile: (node: FileNode) => void }) {
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const toggleDirectory = (path: string) =>
    setExpandedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const renderNodes = (items: FileNode[], depth = 0) =>
    items.map((node) => {
      const isDirectory = node.type === 'directory';
      const isExpanded = expandedPaths.has(node.path);
      return (
        <div key={node.path}>
          <button
            className="file-row"
            style={{ paddingLeft: `${12 + depth * 16}px` }}
            onClick={() => (isDirectory ? toggleDirectory(node.path) : openFile(node))}
            {...(isDirectory ? { 'aria-expanded': isExpanded } : {})}
          >
            <span className="file-toggle" aria-hidden="true">
              {isDirectory ? <Chevron direction={isExpanded ? 'down' : 'right'} /> : '·'}
            </span>
            {node.name}
          </button>
          {isDirectory && isExpanded && node.children && renderNodes(node.children, depth + 1)}
        </div>
      );
    });
  return <>{renderNodes(nodes)}</>;
}

function statusClass(activity: string) {
  return activity.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}
