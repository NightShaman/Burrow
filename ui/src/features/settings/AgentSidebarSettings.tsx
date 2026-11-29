import { useEffect, useMemo, useState, type DragEvent } from 'react';
import type { Agent } from '../../app/types';
import {
  completeAgentOrder,
  mergeVisibleOrder,
  orderAgents,
  type AgentRailPreferences,
  type AgentRailView,
} from '../../app/useAgentRailPreferences';
import { Field, SettingSection } from './SettingsPrimitives';

type AgentPanelGroup = { id: string; label: string; agents: Agent[] };
type SetPreferences = (
  next: AgentRailPreferences | ((current: AgentRailPreferences) => AgentRailPreferences),
) => void;

export function AgentSidebarSettings({
  groups,
  preferences,
  setPreferences,
}: {
  groups: AgentPanelGroup[];
  preferences: AgentRailPreferences;
  setPreferences: SetPreferences;
}) {
  useEffect(() => {
    const agents = groups.flatMap((group) => group.agents);
    const next = completeAgentOrder(agents, preferences.order);
    if (next.length !== preferences.order.length) {
      setPreferences((current) => ({
        ...current,
        order: completeAgentOrder(agents, current.order),
      }));
    }
  }, [groups, preferences.order, setPreferences]);

  const title =
    groups.length === 1
      ? groups[0].id === 'agents'
        ? 'Agent panel options'
        : `${groups[0].label} panel options`
      : 'Rail panel options';

  return (
    <SettingSection title={title}>
      <Field label={groups.length > 1 ? 'View (shared)' : 'View'}>
        <select
          value={preferences.view}
          onChange={(event) =>
            setPreferences((current) => ({ ...current, view: event.target.value as AgentRailView }))
          }
        >
          <option value="regular">Regular</option>
          <option value="compact">Compact</option>
        </select>
      </Field>
      {groups.some(({ agents }) => agents.length > 1) && (
        <p className="hint">Drag to reorder, or focus a row and press Alt+Up or Alt+Down.</p>
      )}
      <div className="agent-sidebar-orders">
        {groups.map((group) => (
          <AgentPanelOrder
            key={group.id}
            group={group}
            order={preferences.order}
            setPreferences={setPreferences}
          />
        ))}
      </div>
    </SettingSection>
  );
}

function AgentPanelOrder({
  group: { label, agents },
  order,
  setPreferences,
}: {
  group: AgentPanelGroup;
  order: string[];
  setPreferences: SetPreferences;
}) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const orderedAgents = useMemo(() => orderAgents(agents, order), [agents, order]);

  const clearDrag = () => {
    setDraggedId(null);
    setDropTargetId(null);
  };
  const reorder = (sourceId: string, targetId: string) => {
    const next = orderedAgents.map((agent) => agent.id);
    const sourceIndex = next.indexOf(sourceId);
    const targetIndex = next.indexOf(targetId);
    if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return;
    next.splice(sourceIndex, 1);
    next.splice(targetIndex, 0, sourceId);
    setPreferences((current) => ({ ...current, order: mergeVisibleOrder(current.order, next) }));
  };
  const drop = (event: DragEvent<HTMLElement>, targetId: string) => {
    event.preventDefault();
    const sourceId = event.dataTransfer.getData('text/plain') || draggedId;
    if (sourceId) reorder(sourceId, targetId);
    clearDrag();
  };

  return (
    <div className="agent-sidebar-order">
      <h3 className="field-label">{label} order</h3>
      <span
        role="status"
        aria-label={`${label} order update`}
        aria-live="polite"
        className="agent-sidebar-order-announcement"
      >
        {announcement}
      </span>
      {orderedAgents.length === 0 && <p className="hint">No members in this panel.</p>}
      <div className="agent-sidebar-order-list" role="list" aria-label={`Reorder ${label}`}>
        {orderedAgents.map((agent, index) => (
          <div
            key={agent.id}
            draggable
            role="listitem"
            tabIndex={0}
            aria-label={`${agent.name}, move with Alt+Up or Alt+Down, position ${index + 1} of ${orderedAgents.length}`}
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            onKeyDown={(event) => {
              if (
                !event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
              )
                return;
              event.preventDefault();
              const targetIndex = index + (event.key === 'ArrowUp' ? -1 : 1);
              if (targetIndex < 0 || targetIndex >= orderedAgents.length) return;
              reorder(agent.id, orderedAgents[targetIndex].id);
              setAnnouncement(
                `${agent.name} moved to position ${targetIndex + 1} of ${orderedAgents.length}.`,
              );
            }}
            className={`${draggedId === agent.id ? 'dragging' : ''} ${dropTargetId === agent.id && draggedId !== agent.id ? 'drop-target' : ''}`}
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', agent.id);
              setDraggedId(agent.id);
            }}
            onDragOver={(event) => {
              if (!draggedId) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setDropTargetId(agent.id);
            }}
            onDragLeave={() =>
              setDropTargetId((current) => (current === agent.id ? null : current))
            }
            onDrop={(event) => drop(event, agent.id)}
            onDragEnd={clearDrag}
          >
            <span className="agent-sidebar-order-handle" aria-hidden="true">
              ⠿
            </span>
            <span className="avatar">
              {agent.avatar.startsWith('data:image/') ? (
                <img src={agent.avatar} alt="" />
              ) : (
                agent.avatar
              )}
            </span>
            <b>{agent.name}</b>
          </div>
        ))}
      </div>
    </div>
  );
}
