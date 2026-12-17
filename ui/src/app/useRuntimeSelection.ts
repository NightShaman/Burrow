import { useCallback, useState } from 'react';
import { usePersistedAgentSelection } from './usePersistedLayout';

// Child sessions are only unique within their owning agent. Keep this UI-only
// identity separate from the raw session resource used by runtime APIs.
export const childStreamId = (agentId: string, sessionId: string) =>
  JSON.stringify(['child', agentId, sessionId]);

export function useRuntimeSelection() {
  const [savedAgentId, setSavedAgentId] = usePersistedAgentSelection();
  // A runtime fallback keeps Core chat usable without overwriting the operator's choice.
  const [selectedAgentId, setSelectedAgentId] = useState(savedAgentId);
  const [selectedStreamId, setSelectedStreamId] = useState('');
  const [expandedAgents, setExpandedAgents] = useState<Set<string>>(() => new Set());

  const selectParentStream = useCallback(
    (agentId: string) => {
      setSavedAgentId(agentId);
      setSelectedAgentId(agentId);
      setSelectedStreamId(agentId);
    },
    [setSavedAgentId],
  );

  const selectChildStream = useCallback(
    (agentId: string, sessionId: string) => {
      setSavedAgentId(agentId);
      setSelectedAgentId(agentId);
      setSelectedStreamId(childStreamId(agentId, sessionId));
    },
    [setSavedAgentId],
  );

  const showParentStream = useCallback(() => {
    setSelectedStreamId(selectedAgentId);
  }, [selectedAgentId]);

  const toggleAgentExpanded = useCallback((agentId: string) => {
    setExpandedAgents((current) => {
      const next = new Set(current);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }, []);

  return {
    expandedAgents,
    selectedAgentId,
    selectedStreamId,
    selectChildStream,
    selectParentStream,
    setSelectedAgentId,
    setSelectedStreamId,
    showParentStream,
    toggleAgentExpanded,
  };
}
