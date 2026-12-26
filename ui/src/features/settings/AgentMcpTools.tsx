import { useToolReasoning } from './ToolReasoning';
import { useUnsavedChanges, useUnsavedNavigation } from '../../app/UnsavedChanges';
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../app/api';
import { SettingSection } from './SettingsPrimitives';

type McpGrant = { connectionId: string; toolName: string; enabled: boolean };

const isMcpGrant = (value: unknown): value is McpGrant => {
  if (!value || typeof value !== 'object') return false;
  const grant = value as Partial<McpGrant>;
  return (
    typeof grant.connectionId === 'string' &&
    grant.connectionId.length > 0 &&
    typeof grant.toolName === 'string' &&
    grant.toolName.length > 0 &&
    typeof grant.enabled === 'boolean'
  );
};
const grantKey = (grant: McpGrant) => `${grant.connectionId}:${grant.toolName}`;
const grantSignature = (grants: McpGrant[]) =>
  JSON.stringify(
    grants
      .map(({ connectionId, toolName, enabled }) =>
        JSON.stringify([connectionId, toolName, enabled]),
      )
      .sort(),
  );
const validateAcknowledgement = (value: unknown, agentId: string, expected: McpGrant[]) => {
  const response = value as { ok?: unknown; agentId?: unknown; tools?: unknown } | null;
  if (
    !response ||
    response.ok !== true ||
    response.agentId !== agentId ||
    !Array.isArray(response.tools) ||
    !response.tools.every(isMcpGrant) ||
    grantSignature(response.tools) !== grantSignature(expected)
  ) {
    throw new Error('Invalid MCP tool save acknowledgement. Retry the change.');
  }
};

type McpTool = {
  name: string;
  description?: string | null;
  inputSchema?: Record<string, unknown>;
  availability?: 'grant-required' | 'mod-authorized' | string;
};
type McpConnection = {
  id: string;
  name: string;
  transport: 'http' | 'stdio' | 'mod';
  baseUrl: string | null;
  command: string | null;
  args: string[];
  enabled: boolean;
  apiKeyConfigured: boolean;
  tools: McpTool[];
};

export const isModAuthorizedTool = (
  connection: Pick<McpConnection, 'transport'>,
  tool: Pick<McpTool, 'availability'>,
) => connection.transport === 'mod' && tool.availability === 'mod-authorized';
export const grantableTools = (connection: McpConnection) =>
  connection.tools.filter((tool) => !isModAuthorizedTool(connection, tool));

export function AgentMcpTools({
  agentId,
  overflowTarget,
}: {
  agentId: string;
  overflowTarget?: HTMLElement | null;
}) {
  const resourceId = agentId.includes('::') ? agentId.slice(agentId.indexOf('::') + 2) : agentId;
  const request = <T,>(path: string, init?: RequestInit) => api<T>(path, init);
  const navigate = useUnsavedNavigation();
  const [baseline, setBaseline] = useState<string[]>([]);
  const [connections, setConnections] = useState<McpConnection[]>([]);
  const reasoning = useToolReasoning();
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>('');
  const [enabled, setEnabled] = useState<Set<string>>(new Set());
  const [preservedGrants, setPreservedGrants] = useState<McpGrant[]>([]);
  const [state, setState] = useState<'loading' | 'idle' | 'saving' | 'error'>('loading');
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [failedGrants, setFailedGrants] = useState<Record<string, boolean>>({});
  const requestVersion = useRef(0);
  const accepted = useRef<Set<string>>(new Set());
  const failed = useRef<Record<string, boolean>>({});
  const saving = useRef(false);
  useEffect(() => {
    const version = ++requestVersion.current;
    const controller = new AbortController();
    saving.current = false;
    accepted.current = new Set();
    failed.current = {};
    setState('loading');
    setError('');
    setConnections([]);
    setEnabled(new Set());
    setBaseline([]);
    setPreservedGrants([]);
    setFailedGrants({});
    setSelectedConnectionId('');
    Promise.all([
      request<{ connections: McpConnection[] }>('/api/settings/mcp-connections', {
        signal: controller.signal,
      }),
      request<{ tools: McpGrant[] }>(`/api/agents/${encodeURIComponent(resourceId)}/mcp-tools`, {
        signal: controller.signal,
      }),
    ])
      .then(([catalog, grants]) => {
        if (controller.signal.aborted || requestVersion.current !== version) return;
        const nextConnections = catalog.connections ?? [];
        setConnections(nextConnections);
        setSelectedConnectionId((current) =>
          nextConnections.some((connection) => connection.id === current)
            ? current
            : (nextConnections[0]?.id ?? ''),
        );
        if (!Array.isArray(grants.tools) || !grants.tools.every(isMcpGrant))
          throw new Error('Invalid MCP tool grants response.');
        const editableKeys = new Set(
          nextConnections.flatMap((connection) =>
            grantableTools(connection).map((tool) => `${connection.id}:${tool.name}`),
          ),
        );
        // PUT replaces every grant, including tools absent from discovery and historical mod grants.
        // Keep their original enabled values rather than reconstructing them from the visible catalog.
        setPreservedGrants(
          grants.tools
            .filter((tool) => !editableKeys.has(grantKey(tool)))
            .map(({ connectionId, toolName, enabled }) => ({ connectionId, toolName, enabled })),
        );
        const loaded = grants.tools
          .filter((tool) => tool.enabled && editableKeys.has(grantKey(tool)))
          .map(grantKey)
          .sort();
        accepted.current = new Set(loaded);
        setEnabled(new Set(loaded));
        setBaseline(loaded);
        setState('idle');
      })
      .catch((cause) => {
        if (controller.signal.aborted || requestVersion.current !== version) return;
        setError(
          cause instanceof Error
            ? `Could not load MCP tools: ${cause.message}`
            : 'Could not load MCP tools.',
        );
        setState('error');
      });
    return () => controller.abort();
  }, [agentId, retry]);
  const updateFailed = (next: Record<string, boolean>) => {
    failed.current = next;
    setFailedGrants(next);
  };
  const grantRows = (selection: Set<string>) => [
    ...preservedGrants,
    ...connections.flatMap((connection) =>
      grantableTools(connection)
        .filter((tool) => selection.has(`${connection.id}:${tool.name}`))
        .map((tool) => ({ connectionId: connection.id, toolName: tool.name, enabled: true })),
    ),
  ];
  const saveChanges = async (changes: Record<string, boolean>) => {
    if (state !== 'idle' || saving.current) return false;
    const effectiveChanges = Object.fromEntries(
      Object.entries(changes).filter(([key, value]) => accepted.current.has(key) !== value),
    );
    if (Object.keys(effectiveChanges).length === 0) {
      const nextFailed = { ...failed.current };
      Object.keys(changes).forEach((key) => delete nextFailed[key]);
      updateFailed(nextFailed);
      setBaseline([...accepted.current].sort());
      if (Object.keys(nextFailed).length === 0) setError('');
      return true;
    }
    const version = requestVersion.current;
    const nextAccepted = new Set(accepted.current);
    Object.entries(effectiveChanges).forEach(([key, value]) =>
      value ? nextAccepted.add(key) : nextAccepted.delete(key),
    );
    saving.current = true;
    setState('saving');
    setError('');
    try {
      const tools = grantRows(nextAccepted);
      const response = await request<unknown>(
        `/api/agents/${encodeURIComponent(resourceId)}/mcp-tools`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tools }),
        },
      );
      if (requestVersion.current !== version) return false;
      validateAcknowledgement(response, resourceId, tools);
      accepted.current = nextAccepted;
      setBaseline([...nextAccepted].sort());
      const nextFailed = { ...failed.current };
      Object.keys(changes).forEach((key) => delete nextFailed[key]);
      updateFailed(nextFailed);
      if (Object.keys(nextFailed).length > 0)
        setError('Could not save some MCP tool changes. Retry them before leaving settings.');
      return true;
    } catch (cause) {
      if (requestVersion.current === version) {
        updateFailed({ ...failed.current, ...effectiveChanges });
        setError(
          cause instanceof Error
            ? `Could not save MCP tools: ${cause.message}`
            : 'Could not save MCP tools.',
        );
      }
      return false;
    } finally {
      if (requestVersion.current === version) {
        saving.current = false;
        setState('idle');
      }
    }
  };
  const toggleConnection = (connection: McpConnection) => {
    const keys = grantableTools(connection).map((tool) => `${connection.id}:${tool.name}`);
    const selectAll = !keys.every((key) => enabled.has(key));
    const changes = Object.fromEntries(keys.map((key) => [key, selectAll]));
    setEnabled((current) => {
      const next = new Set(current);
      keys.forEach((key) => (selectAll ? next.add(key) : next.delete(key)));
      return next;
    });
    void saveChanges(changes);
  };
  const toggleTool = (connection: McpConnection, tool: McpTool) => {
    if (isModAuthorizedTool(connection, tool)) return;
    const key = `${connection.id}:${tool.name}`;
    const nextEnabled = !enabled.has(key);
    setEnabled((current) => {
      const next = new Set(current);
      nextEnabled ? next.add(key) : next.delete(key);
      return next;
    });
    void saveChanges({ [key]: nextEnabled });
  };
  const save = async () => {
    const keys = new Set([...accepted.current, ...enabled]);
    return saveChanges(Object.fromEntries([...keys].map((key) => [key, enabled.has(key)])));
  };
  const retryFailed = () => void saveChanges({ ...failed.current });
  useUnsavedChanges({
    dirty:
      state !== 'loading' &&
      state !== 'error' &&
      JSON.stringify([...enabled].sort()) !== JSON.stringify(baseline),
    busy: state === 'saving',
    resumeAfterAutosave: true,
    save,
    discard: () => {
      setEnabled(new Set(baseline));
      updateFailed({});
      setError('');
    },
  });
  // Null is Core's native identity. No synthetic connection enters the grant catalog.
  const groups: {
    id: string | null;
    name: string;
    connection: McpConnection | null;
    tools: McpTool[];
    summary: string;
  }[] = connections
    .filter((c) => c.tools.length)
    .map((connection) => {
      const tools = grantableTools(connection);
      const count = tools.filter((t) => enabled.has(`${connection.id}:${t.name}`)).length;
      return {
        id: connection.id,
        name: connection.name,
        connection,
        tools: connection.tools,
        summary: tools.length ? `${count}/${tools.length} grants` : 'Mod-authorized',
      };
    });
  if (reasoning.nativeTools.length)
    groups.push({
      id: null,
      name: 'Native',
      connection: null,
      tools: reasoning.nativeTools.map((name) => ({ name })),
      summary: `${reasoning.nativeTools.length} tools`,
    });
  const selectedConnection = groups.find((c) => c.id === selectedConnectionId) ?? groups[0];
  const minimumHelp = (
    <p className="settings-description">
      Minimum effort applies to all agents using Auto. Grants apply only to this agent.
    </p>
  );
  const toolOptions = ({ connection, tools, id }: (typeof groups)[number]) => {
    const grants = connection ? grantableTools(connection) : [];
    const allSelected =
      grants.length > 0 && grants.every((tool) => enabled.has(`${id}:${tool.name}`));
    return (
      <div className="mcp-tool-options">
        {connection && grants.length > 0 && (
          <label className="mcp-tool-select-all">
            <input
              type="checkbox"
              disabled={state !== 'idle'}
              checked={allSelected}
              onChange={() => toggleConnection(connection)}
            />
            <span>
              <b>{allSelected ? 'Clear all' : 'Select all'}</b>
              <small>
                {grants.length} grantable {grants.length === 1 ? 'tool' : 'tools'}
              </small>
            </span>
          </label>
        )}
        {tools.map((tool) => {
          const key = `${id}:${tool.name}`;
          const info = (
            <span>
              <b>{tool.name}</b>
              {tool.description && <small>{tool.description}</small>}
            </span>
          );
          return (
            <div key={key} className="mcp-tool-row">
              {connection && !isModAuthorizedTool(connection, tool) ? (
                <label>
                  <input
                    type="checkbox"
                    disabled={state !== 'idle'}
                    checked={enabled.has(key)}
                    onChange={() => toggleTool(connection, tool)}
                  />
                  {info}
                </label>
              ) : (
                <div className="mcp-tool-info">
                  {info}
                  {connection && <small>Mod-authorized</small>}
                </div>
              )}
              {reasoning.control(id, tool.name)}
            </div>
          );
        })}
      </div>
    );
  };

  if (overflowTarget) {
    const serverList = (
      <SettingSection title="Tool sources">
        {state === 'error' && (
          <button
            type="button"
            className="secondary"
            onClick={() => setRetry((value) => value + 1)}
          >
            Retry loading
          </button>
        )}
        <p className="settings-description">Choose a source to configure its tools.</p>
        {reasoning.status}
        {state === 'loading' ? (
          <p className="settings-empty">Loading MCP tools…</p>
        ) : groups.length === 0 ? (
          <p className="settings-empty">
            No tools available. Add and discover one under Connections.
          </p>
        ) : (
          <div className="mcp-server-selector">
            {groups.map((connection) => {
              return (
                <button
                  type="button"
                  className={selectedConnection?.id === connection.id ? 'active' : ''}
                  aria-pressed={selectedConnection?.id === connection.id}
                  onClick={() => {
                    if (selectedConnection?.id !== connection.id)
                      navigate(() => setSelectedConnectionId(connection.id));
                  }}
                  key={JSON.stringify(connection.id)}
                >
                  <strong>{connection.name}</strong>
                  <small>{connection.summary}</small>
                </button>
              );
            })}
          </div>
        )}
        {error && (
          <p className="settings-request-error" role="alert">
            {error}
          </p>
        )}
      </SettingSection>
    );
    const overflow = (
      <div className="settings-overflow-content mcp-tools-overflow">
        {selectedConnection ? (
          <SettingSection title={`${selectedConnection.name} tools`}>
            {minimumHelp}
            {toolOptions(selectedConnection)}
            {error && (
              <p className="settings-request-error" role="alert">
                {error}
              </p>
            )}
            {state === 'saving' && <p role="status">Saving MCP tool grants…</p>}
            {Object.keys(failedGrants).length > 0 && (
              <div className="card-actions">
                <button
                  className="secondary"
                  type="button"
                  onClick={retryFailed}
                  disabled={state !== 'idle'}
                >
                  Retry failed MCP tool changes
                </button>
              </div>
            )}
          </SettingSection>
        ) : (
          <>
            <strong>Selectable tools</strong>
            <p className="settings-empty">Select a tool source.</p>
          </>
        )}
      </div>
    );
    return (
      <>
        {serverList}
        {createPortal(overflow, overflowTarget)}
      </>
    );
  }

  return (
    <SettingSection title="MCP tools">
      {state === 'error' && (
        <button type="button" className="secondary" onClick={() => setRetry((value) => value + 1)}>
          Retry loading
        </button>
      )}
      {minimumHelp}
      {reasoning.status}
      {state === 'loading' ? (
        <p className="settings-empty">Loading MCP tools…</p>
      ) : groups.length === 0 ? (
        <p className="settings-empty">
          No tools available. Add and discover one under Connections.
        </p>
      ) : (
        <div className="mcp-tool-list">
          {groups.map((connection) => {
            return (
              <details className="mcp-tool-group" key={JSON.stringify(connection.id)}>
                <summary>
                  <strong>{connection.name}</strong>
                  <small>{connection.summary}</small>
                </summary>
                {toolOptions(connection)}
              </details>
            );
          })}
        </div>
      )}
      {error && (
        <p className="settings-request-error" role="alert">
          {error}
        </p>
      )}
      {state === 'saving' && <p role="status">Saving MCP tool grants…</p>}
      {Object.keys(failedGrants).length > 0 && (
        <div className="card-actions">
          <button
            className="secondary"
            type="button"
            onClick={retryFailed}
            disabled={state !== 'idle'}
          >
            Retry failed MCP tool changes
          </button>
        </div>
      )}
    </SettingSection>
  );
}
