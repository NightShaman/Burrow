import { useLocalDraft } from './GeneralDraft';
import { useMemo } from 'react';
import type { Agent } from '../../app/types';
import {
  completeAgentOrder,
  mergeVisibleOrder,
  orderAgents,
  type AgentRailPreferences,
  type AgentRailView,
} from '../../app/useAgentRailPreferences';
import { RailOrderList } from './RailOrderList';
import { Field, SettingSection } from './SettingsPrimitives';

type AgentPanelGroup = { id: string; label: string; agents: Agent[] };
type SetPreferences = (
  next: AgentRailPreferences | ((current: AgentRailPreferences) => AgentRailPreferences),
) => void;

export function AgentSidebarSettings({
  groups,
  preferences: accepted,
  setPreferences: commit,
}: {
  groups: AgentPanelGroup[];
  preferences: AgentRailPreferences;
  setPreferences: SetPreferences;
}) {
  const [preferences, setPreferences, actions, dirty] = useLocalDraft<AgentRailPreferences>(
    {
      ...accepted,
      order: completeAgentOrder(
        groups.flatMap((group) => group.agents),
        accepted.order,
      ),
    },
    commit,
  );
  // Saving the separate layout can hide the last active agent panel. Keep any
  // staged view/order available to save or discard instead of unmounting it.
  if (!groups.length && !dirty) return null;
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
      {actions}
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
  const orderedAgents = useMemo(() => orderAgents(agents, order), [agents, order]);

  return (
    <RailOrderList
      label={label}
      items={orderedAgents}
      emptyMessage="No members in this panel."
      onReorder={(next) =>
        setPreferences((current) => ({ ...current, order: mergeVisibleOrder(current.order, next) }))
      }
      renderItem={(agent) => (
        <>
          <span className="avatar">
            {agent.avatar.startsWith('data:image/') ? (
              <img src={agent.avatar} alt="" />
            ) : (
              agent.avatar
            )}
          </span>
          <b>{agent.name}</b>
        </>
      )}
    />
  );
}
