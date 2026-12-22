import { type Reference } from '../../app/references';
import { AgentChangeHistory } from './AgentChangeHistory';
import { DecisionHistory } from '../decisions/OperatorDecisions';
import { enabledAgents } from '../../app/agentCatalog';
import { ForgeArchiveShelf } from '../forge/ForgeArchiveShelf';
import { api, type RuntimeAgent } from '../../app/api';
import type { BoardTask, Project } from './taskDomain';
import type { ModArchive } from '../../app/modPanels';
import { ModArchiveHost } from '../mods/ModArchiveHost';
import { useEffect, useMemo, useState } from 'react';
import type { Agent } from '../../app/types';
import { ArchiveRunsProof } from './ArchiveRunsProof';
import { archiveQueryCacheKey } from './archiveCache';
import {
  createArchiveRepository,
  type ArchiveRepository,
  type ArchiveCalendarKind,
} from './archiveRepository';
import { buildCalendarDays, dateFromMonthKey, monthKey } from './archiveDerivations';
import {
  GROUP_CHANNEL_AGENT_ID,
  type ArchiveKind,
  type EventKey,
  type ProofKey,
} from './archiveTypes';
import { ChatArchiveShelf } from './ChatArchiveShelf';
import { DreamArchiveShelf } from './DreamArchiveShelf';
import { TaskArchiveShelf, taskArchiveDate } from './TaskArchiveShelf';
import { WorkflowEventsArchiveShelf } from './WorkflowEventsArchiveShelf';
import { TiddleArchiveShelf } from './TiddleArchiveShelf';
const archiveKinds: { id: ArchiveKind; label: string; detail: string }[] = [
  { id: 'chat', label: 'Chat', detail: 'Searchable conversations and session history.' },
  { id: 'dreams', label: 'Dreams', detail: 'Small remembered things from your agents.' },
  { id: 'tiddle', label: 'Tiddle', detail: 'Warm continuity cards and their history.' },
  { id: 'tasks', label: 'Tasks', detail: 'Completed tasks.' },
  { id: 'decisions', label: 'Decisions', detail: 'Answered operator decisions.' },
  { id: 'forge', label: 'Forge', detail: 'Retained generation execution evidence.' },
  {
    id: 'workflow-events',
    label: 'Workflow Events',
    detail: 'Retained workflow and webhook deliveries and agent handling.',
  },
  { id: 'change-history', label: 'Change History', detail: 'Agent configuration revisions.' },
  { id: 'proof', label: 'Proof', detail: 'Operator-readable run outcomes and evidence.' },
];

export function Archive({
  agents,
  operatorName = 'Operator',
  onAgentsChanged,
  repository,
  decisionsEnabled = true,
  modArchives = [],
  initialReference,
}: {
  agents: Agent[];
  operatorName?: string;
  onAgentsChanged?: () => Promise<void>;
  repository?: ArchiveRepository;
  decisionsEnabled?: boolean;
  modArchives?: ModArchive[];
  initialReference?: Reference;
}) {
  const archiveRepository = useMemo(() => {
    const base = repository ?? createArchiveRepository();
    return base;
  }, [repository]);
  const cacheOwner = 'local';
  const [historicalAgents, setHistoricalAgents] = useState<Pick<RuntimeAgent, 'id' | 'name'>[]>([]);
  useEffect(() => {
    if (repository) return;
    const controller = new AbortController();
    void api<{ agents: Pick<RuntimeAgent, 'id' | 'name'>[] }>(
      '/api/agents?includeUnavailable=true',
      { signal: controller.signal },
    )
      .then((result) => {
        if (!controller.signal.aborted && Array.isArray(result?.agents))
          setHistoricalAgents(result.agents);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [repository]);
  // Historical attribution only. These records do not feed operational pickers.
  const agentNameKey = JSON.stringify(
    [...historicalAgents, ...agents].map((agent) => [agent.id, agent.name]),
  );
  const agentNames = useMemo(
    () => new Map<string, string>(JSON.parse(agentNameKey)),
    [agentNameKey],
  );
  const [linked, setLinked] = useState(initialReference);
  const [modId, setModId] = useState(linked?.kind === 'mod' ? linked.modId : '');
  const [modHeaderRoot, setModHeaderRoot] = useState<HTMLDivElement | null>(null);
  const activeMod = modArchives.find((mod) => mod.modId === modId);
  // Removing or disabling a target retires that click. Enabling it later must not
  // replay an old locator against a newly installed contribution.
  const unsupported =
    linked?.kind === 'mod' &&
    (!activeMod ||
      activeMod.modId !== linked.modId ||
      !activeMod.references?.includes(linked.type));
  useEffect(() => {
    if (unsupported) setModId('');
  }, [unsupported]);
  const [kind, setKind] = useState<ArchiveKind>(
    linked?.kind === 'task' ? 'tasks' : linked?.kind === 'proof' ? 'proof' : 'chat',
  );
  const decisionsOpen = !activeMod && kind === 'decisions';
  // One-shot shelf entry. The destination owns subsequent row selection; a filter
  // remount or a later visit from Browse must never replay an old backlink.
  const [entry, setEntry] = useState<
    { run: ProofKey; event: EventKey } | { event: EventKey } | null
  >(null);
  useEffect(() => {
    if (entry) setEntry(null);
    if (linked?.kind === 'proof') setLinked(undefined);
  }, [entry, linked]);
  const openEvent = (event: EventKey) => {
    setEntry({ event });
    setKind('workflow-events');
  };
  const [selectedAgent, setSelectedAgent] = useState('');
  useEffect(() => {
    if (selectedAgent && !enabledAgents(agents).some((agent) => agent.id === selectedAgent))
      setSelectedAgent('');
  }, [agents, selectedAgent]);
  const historyOpen = !activeMod && kind === 'change-history';
  // History, like agent settings, also covers disabled agents. Keep those out of operational filters.
  const [historySelection, setHistorySelection] = useState('');
  const historyAgent = agents.find((agent) => agent.id === historySelection);
  const [groupOnly, setGroupOnly] = useState(false);
  const chatAgent = groupOnly ? GROUP_CHANNEL_AGENT_ID : selectedAgent;
  const [selectedDate, setSelectedDate] = useState('');
  const [search, setSearch] = useState('');
  const queryKey = archiveQueryCacheKey({
    target: cacheOwner,
    agent: kind === 'chat' ? chatAgent : selectedAgent,
    query: search,
    date: selectedDate,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    kind,
  });
  const [taskCount, setTaskCount] = useState<number | null>(null);
  const [forgeDates, setForgeDates] = useState<string[]>([]);
  const [taskDates, setTaskDates] = useState<string[]>([]);
  const [chatCount, setChatCount] = useState<number | null>(null);
  const [dreamCount, setDreamCount] = useState<number | null>(null);
  const [tiddleCount, setTiddleCount] = useState<number | null>(null);
  // Fetch only when the underlying remote scope changes. Local badge filters
  // must not refetch unrelated shelves on every keystroke or agent poll.
  const [badgeCards, setBadgeCards] = useState<
    Awaited<ReturnType<ArchiveRepository['listContinuityCards']>>['items']
  >([]);
  const [cardsReady, setCardsReady] = useState(false);
  const [tasksReady, setTasksReady] = useState(false);
  const [badgeTasks, setBadgeTasks] = useState<BoardTask[]>([]);
  const [badgeProjects, setBadgeProjects] = useState<Project[]>([]);
  const dreamsOpen = kind === 'dreams' && !activeMod;
  useEffect(() => {
    setDreamCount(null);
    // The open shelf reports its own loaded count; do not race it with a badge request.
    if (dreamsOpen) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      void archiveRepository
        .listDreams(
          abort.signal,
          null,
          selectedDate || undefined,
          selectedAgent || undefined,
          search,
        )
        .then((page) => {
          if (!abort.signal.aborted) setDreamCount(page.items.length);
        })
        .catch(() => {});
    }, 180);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [archiveRepository, dreamsOpen, selectedAgent, selectedDate, search]);
  useEffect(() => {
    const abort = new AbortController();
    setTiddleCount(null);
    setCardsReady(false);
    setBadgeCards([]);
    void archiveRepository
      .listContinuityCards(selectedAgent, abort.signal)
      .then((page) => {
        if (!abort.signal.aborted) {
          setBadgeCards(page.items);
          setCardsReady(true);
        }
      })
      .catch(() => {});
    return () => abort.abort();
  }, [archiveRepository, selectedAgent]);
  useEffect(() => {
    const query = search.trim().toLowerCase();
    setTiddleCount(
      cardsReady
        ? badgeCards.filter(
            (card) => !query || `${card.title} ${card.summary}`.toLowerCase().includes(query),
          ).length
        : null,
    );
  }, [badgeCards, search, cardsReady]);
  useEffect(() => {
    const abort = new AbortController();
    setTaskCount(null);
    setTasksReady(false);
    void Promise.all([
      api<{ tasks: BoardTask[] }>('/api/task-board/tasks', { signal: abort.signal }),
      api<{ projects: Project[] }>('/api/task-board/projects', { signal: abort.signal }),
    ])
      .then(([{ tasks }, { projects }]) => {
        if (!abort.signal.aborted) {
          setBadgeTasks(tasks);
          setBadgeProjects(projects);
          setTasksReady(true);
        }
      })
      .catch(() => {});
    return () => abort.abort();
  }, [archiveRepository]);
  useEffect(() => {
    const agentId = agents.find((agent) => agent.id === selectedAgent)?.resourceId ?? selectedAgent;
    const query = search.trim().toLowerCase();
    const projects = new Map(badgeProjects.map((project) => [project.id, project.name]));
    const names = new Map(agents.map((agent) => [agent.resourceId ?? agent.id, agent.name]));
    setTaskCount(
      tasksReady
        ? badgeTasks.filter(
            (task) =>
              task.archived &&
              (!agentId || task.assignedAgentId === agentId) &&
              (!selectedDate || taskArchiveDate(task.archivedAt) === selectedDate) &&
              (!query ||
                [
                  task.title,
                  task.description,
                  projects.get(task.projectId) ?? 'Unknown project',
                  names.get(task.assignedAgentId ?? '') ?? task.assignedAgentId ?? 'Unassigned',
                  task.priority,
                ]
                  .join(' ')
                  .toLowerCase()
                  .includes(query)),
          ).length
        : null,
    );
  }, [badgeTasks, badgeProjects, agents, selectedAgent, selectedDate, search, tasksReady]);
  const [calendarMonth, setCalendarMonth] = useState(() => monthKey(new Date()));
  const [calendarDates, setCalendarDates] = useState<string[]>([]);
  const [calendarAvailabilityState, setCalendarAvailabilityState] = useState<
    'loading' | 'ready' | 'error'
  >('loading');
  const calendarKind: ArchiveCalendarKind | null = activeMod
    ? null
    : kind === 'chat'
      ? 'sessions'
      : kind === 'dreams'
        ? 'dreams'
        : kind === 'workflow-events'
          ? 'workflow-events'
          : null;
  const calendarAgent = calendarKind === 'sessions' ? chatAgent : selectedAgent;
  useEffect(() => {
    if (!calendarKind) {
      setCalendarDates([]);
      setCalendarAvailabilityState('ready');
      return;
    }
    const abort = new AbortController();
    setCalendarDates([]);
    setCalendarAvailabilityState('loading');
    archiveRepository
      .listCalendarAvailability(
        calendarKind,
        calendarMonth,
        calendarAgent || undefined,
        abort.signal,
      )
      .then((response) => {
        if (
          !abort.signal.aborted &&
          response.kind === calendarKind &&
          response.month === calendarMonth
        ) {
          setCalendarDates(response.dates);
          setCalendarAvailabilityState('ready');
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setCalendarDates([]);
          setCalendarAvailabilityState('error');
        }
      });
    return () => abort.abort();
  }, [calendarKind, calendarMonth, calendarAgent, archiveRepository]);
  const shownDates =
    kind === 'tasks' && !activeMod
      ? taskDates.filter((date) => date.startsWith(calendarMonth))
      : kind === 'forge' && !activeMod
        ? forgeDates.filter((date) => date.startsWith(calendarMonth))
        : calendarDates;
  const dateBuckets = useMemo(
    () => shownDates.map((key) => ({ key, count: 1, year: '', month: '', day: '', label: '' })),
    [shownDates],
  );
  const calendarDays = useMemo(
    () => buildCalendarDays(calendarMonth, dateBuckets),
    [calendarMonth, dateBuckets],
  );
  const availableDates = useMemo(() => new Set(shownDates), [shownDates]);
  const calendarLabel = new Intl.DateTimeFormat(undefined, {
    month: 'long',
    year: 'numeric',
  }).format(dateFromMonthKey(calendarMonth));
  return (
    <div className="page-view archive-page">
      <header className="archive-heading">
        <div>
          <h1>Archive</h1>
          <p>Conversations and small remembered things, organized for later.</p>
        </div>
        <div className="archive-heading-tools" hidden={Boolean(activeMod) || decisionsOpen}>
          {!historyOpen && (
            <label className="archive-search">
              <span className="sr-only">Search archive</span>
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={
                  kind === 'chat'
                    ? 'Search conversations'
                    : kind === 'tasks'
                      ? 'Search tasks'
                      : kind === 'forge'
                        ? 'Search Forge runs'
                        : kind === 'proof'
                          ? 'Search proof runs'
                          : kind === 'workflow-events'
                            ? 'Search workflow events'
                            : 'Search dreams'
                }
              />
            </label>
          )}
          <label className="archive-agent-filter">
            <span className="sr-only">Filter by agent</span>
            <select
              value={
                historyOpen ? (historyAgent?.id ?? '') : kind === 'chat' ? chatAgent : selectedAgent
              }
              onChange={(event) => {
                const filter = event.target.value;
                if (historyOpen) return setHistorySelection(filter);
                setHistorySelection(filter === GROUP_CHANNEL_AGENT_ID ? selectedAgent : filter);
                setGroupOnly(filter === GROUP_CHANNEL_AGENT_ID);
                if (filter !== GROUP_CHANNEL_AGENT_ID) setSelectedAgent(filter);
                setSelectedDate('');
              }}
            >
              <option value="">All agents</option>
              {kind === 'chat' && <option value={GROUP_CHANNEL_AGENT_ID}>Group chats</option>}
              {(historyOpen ? agents : enabledAgents(agents)).map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div
          ref={setModHeaderRoot}
          className="archive-heading-tools archive-mod-header"
          hidden={!activeMod}
        />
      </header>
      <div className="archive-layout">
        <aside className="archive-sidebar" aria-label="Archive navigation">
          <section>
            <span className="archive-sidebar-label">Browse</span>
            {archiveKinds
              .filter((item) => item.id !== 'decisions' || decisionsEnabled)
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={!activeMod && kind === item.id ? 'active' : ''}
                  onClick={() => {
                    setLinked(undefined);
                    setModId('');
                    setKind(item.id);
                  }}
                >
                  <span>{item.label}</span>
                  <span className="archive-count">
                    {item.id === 'change-history'
                      ? 'Agents'
                      : item.id === 'decisions'
                        ? 'Answered'
                        : item.id === 'tasks'
                          ? (taskCount ?? '—')
                          : item.id === 'dreams'
                            ? (dreamCount ?? '—')
                            : item.id === 'tiddle'
                              ? (tiddleCount ?? '—')
                              : item.id === 'proof' || item.id === 'forge'
                                ? 'Runs'
                                : item.id === 'workflow-events'
                                  ? 'Events'
                                  : (chatCount ?? '—')}
                  </span>
                </button>
              ))}
          </section>
          <section>
            <span className="archive-sidebar-label">MODS</span>
            {modArchives.map((mod) => (
              <button
                key={mod.modId}
                type="button"
                className={activeMod?.modId === mod.modId ? 'active' : ''}
                onClick={() => {
                  setLinked(undefined);
                  setModId(mod.modId);
                }}
              >
                {mod.name}
              </button>
            ))}
          </section>
          {!decisionsOpen && !historyOpen && (
            <section className="archive-calendar" aria-label="Archive calendar">
              <div className="archive-calendar-heading">
                <span className="archive-sidebar-label">
                  When <small>Local time</small>
                </span>
                <button
                  type="button"
                  className="archive-all-dates"
                  onClick={() => setSelectedDate('')}
                >
                  All dates
                </button>
              </div>
              <div className="sr-only" role="status" aria-live="polite">
                {activeMod
                  ? 'Date availability is not provided by this mod; all dates remain selectable.'
                  : calendarAvailabilityState === 'loading'
                    ? 'Loading dates with archived records.'
                    : calendarAvailabilityState === 'error'
                      ? 'Could not load archive date availability; all dates remain selectable.'
                      : `${shownDates.length} dates with archived records in ${calendarMonth}.`}
              </div>
              <div className="archive-calendar-nav">
                <button
                  type="button"
                  aria-label="Previous month"
                  onClick={() => {
                    const month = dateFromMonthKey(calendarMonth);
                    setCalendarMonth(
                      monthKey(new Date(month.getFullYear(), month.getMonth() - 1, 1)),
                    );
                  }}
                >
                  ‹
                </button>
                <strong>{calendarLabel}</strong>
                <button
                  type="button"
                  aria-label="Next month"
                  onClick={() => {
                    const month = dateFromMonthKey(calendarMonth);
                    setCalendarMonth(
                      monthKey(new Date(month.getFullYear(), month.getMonth() + 1, 1)),
                    );
                  }}
                >
                  ›
                </button>
              </div>
              <div className="archive-calendar-weekdays" aria-hidden="true">
                {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((day, index) => (
                  <span key={`${day}-${index}`}>{day}</span>
                ))}
              </div>
              <div className="archive-calendar-grid">
                {calendarDays.map((day, index) =>
                  day ? (
                    <button
                      key={day.key}
                      type="button"
                      className={`${availableDates.has(day.key) ? 'has-data ' : ''}${selectedDate === day.key ? 'active ' : ''}date-selectable`}
                      onClick={() => setSelectedDate(day.key)}
                      aria-label={`Select ${day.key}${availableDates.has(day.key) ? ', has archived records' : ''}`}
                      aria-pressed={selectedDate === day.key}
                      aria-busy={!activeMod && calendarAvailabilityState === 'loading'}
                    >
                      {day.day}
                    </button>
                  ) : (
                    <span key={`blank-${index}`} aria-hidden="true" />
                  ),
                )}
              </div>
            </section>
          )}
        </aside>
        <main className="archive-content">
          {unsupported ? (
            <p role="alert">This Mod reference is unavailable.</p>
          ) : activeMod ? (
            <ModArchiveHost
              reference={linked?.kind === 'mod' ? linked : undefined}
              key={`${activeMod.modId}:${activeMod.version || ''}`}
              panel={activeMod}
              date={selectedDate}
              headerRoot={modHeaderRoot}
            />
          ) : kind === 'change-history' ? (
            <AgentChangeHistory
              key={historyAgent?.id ?? ''}
              agentId={historyAgent?.id ?? ''}
              agentNames={agentNames}
              operatorName={operatorName}
              onAgentsChanged={onAgentsChanged}
            />
          ) : kind === 'decisions' ? (
            decisionsEnabled && <DecisionHistory agents={agents} />
          ) : kind === 'chat' ? (
            <ChatArchiveShelf
              key={queryKey}
              archiveRepository={archiveRepository}
              selectedAgent={chatAgent}
              selectedDate={selectedDate}
              search={search}
              queryKey={queryKey}
              onCount={setChatCount}
              agentNames={agentNames}
              operatorName={operatorName}
            />
          ) : kind === 'dreams' ? (
            <DreamArchiveShelf
              key={queryKey}
              archiveRepository={archiveRepository}
              selectedAgent={selectedAgent}
              selectedDate={selectedDate}
              search={search}
              queryKey={queryKey}
              onCount={setDreamCount}
            />
          ) : kind === 'tiddle' ? (
            <TiddleArchiveShelf
              key={queryKey}
              archiveRepository={archiveRepository}
              selectedAgent={selectedAgent}
              search={search}
              queryKey={queryKey}
              onCount={setTiddleCount}
            />
          ) : kind === 'workflow-events' ? (
            <WorkflowEventsArchiveShelf
              initialEvent={entry?.event}
              onOpenProof={(run, event) => {
                setEntry({ run, event });
                setKind('proof');
              }}
              archiveRepository={archiveRepository}
              selectedAgent={selectedAgent}
              selectedDate={selectedDate}
              search={search}
              queryKey={queryKey}
              agentNames={agentNames}
            />
          ) : kind === 'forge' ? (
            <ForgeArchiveShelf
              agents={agents}
              selectedAgent={selectedAgent}
              selectedDate={selectedDate}
              search={search}
              onDates={setForgeDates}
            />
          ) : kind === 'tasks' ? (
            <TaskArchiveShelf
              initialId={linked?.kind === 'task' ? linked.id : undefined}
              agents={agents}
              selectedAgent={selectedAgent}
              selectedDate={selectedDate}
              search={search}
              onCount={setTaskCount}
              onDates={setTaskDates}
            />
          ) : (
            <ArchiveRunsProof
              initialProof={
                entry && 'run' in entry
                  ? { ...entry.run, eventId: entry.event.id }
                  : linked?.kind === 'proof'
                    ? linked
                    : undefined
              }
              onOpenEvent={openEvent}
              repository={archiveRepository}
              selectedAgent={selectedAgent}
              search={search}
            />
          )}
        </main>
      </div>
    </div>
  );
}
