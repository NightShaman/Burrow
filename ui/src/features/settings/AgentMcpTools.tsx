import { useGridPages } from './useGridPages';
import './grantWorkspace.css';
import { useGeneralActions } from './GeneralDraft';
import { useToolReasoning } from './ToolReasoning';

import { useEffect, useRef, useState } from 'react';
import { api } from '../../app/api';
import { RequestFeedback, SettingSection } from './SettingsPrimitives';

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
}: {
  agentId: string;
  overflowTarget?: HTMLElement | null;
}) {
  const resourceId = agentId.includes('::') ? agentId.slice(agentId.indexOf('::') + 2) : agentId;
  const request = <T,>(path: string, init?: RequestInit) => api<T>(path, init);

  const [baseline, setBaseline] = useState<string[]>([]);
  const [connections, setConnections] = useState<McpConnection[]>([]);
  const reasoning = useToolReasoning();

  const [enabled, setEnabled] = useState<Set<string>>(new Set());
  const [preservedGrants, setPreservedGrants] = useState<McpGrant[]>([]);
  const [state, setState] = useState<'loading' | 'idle' | 'saving' | 'error'>('loading');
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');

  const requestVersion = useRef(0);

  const saving = useRef(false);
  useEffect(() => {
    const version = ++requestVersion.current;
    const controller = new AbortController();
    saving.current = false;

    setState('loading');
    setError('');
    setConnections([]);
    setEnabled(new Set());
    setBaseline([]);
    setPreservedGrants([]);

    reset('');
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

  const grantRows = (selection: Set<string>) => [
    ...preservedGrants,
    ...connections.flatMap((connection) =>
      grantableTools(connection)
        .filter((tool) => selection.has(`${connection.id}:${tool.name}`))
        .map((tool) => ({ connectionId: connection.id, toolName: tool.name, enabled: true })),
    ),
  ];
  const save = async () => {
    if (state !== 'idle' || saving.current) return false;
    const nextAccepted = enabled;
    const version = requestVersion.current;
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

      setBaseline([...nextAccepted].sort());

      return true;
    } catch (cause) {
      if (requestVersion.current === version) {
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
  const toggleTool = (connection: McpConnection, tool: McpTool) => {
    if (isModAuthorizedTool(connection, tool)) return;
    const key = `${connection.id}:${tool.name}`;
    const nextEnabled = !enabled.has(key);
    setEnabled((current) => {
      const next = new Set(current);
      nextEnabled ? next.add(key) : next.delete(key);
      return next;
    });
  };

  const actions = useGeneralActions({
    dirty:
      state !== 'loading' &&
      state !== 'error' &&
      JSON.stringify([...enabled].sort()) !== JSON.stringify(baseline),
    busy: state === 'saving',

    save,
    discard: () => {
      setEnabled(new Set(baseline));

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
  const [source, setSource] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const active = groups.find((g) => JSON.stringify(g.id) === source);
  const reset = (value: string) => {
    setSource(value);
    setQuery('');
    setFilter('all');
    setPage(0);
    search.current?.focus();
  };
  const overview = !active && !query.trim() && filter === 'all';
  const matches = (active ? [active] : groups)
    .flatMap((g) =>
      g.tools.map((tool) => {
        const key = `${g.id}:${tool.name}`;
        const editable = !!g.connection && !isModAuthorizedTool(g.connection, tool);
        return { g, tool, key, editable, on: enabled.has(key) };
      }),
    )
    .filter(
      ({ g, tool, on, editable }) =>
        (filter === 'all' || (editable && (filter === 'granted' ? on : !on))) &&
        query
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .every((q) =>
            `${g.name} ${tool.name} ${tool.description || ''}`.toLowerCase().includes(q),
          ),
    );
  const { probe, starts, current, last, start, end } = useGridPages(
    matches.length,
    page,
    !overview && state !== 'loading' && state !== 'error' && !!groups.length,
  );
  const keys = matches.filter((r) => r.editable).map((r) => r.key);
  const bulk = (grant: boolean) =>
    setEnabled((prev) => {
      const next = new Set(prev);
      for (const k of keys) grant ? next.add(k) : next.delete(k);
      return next;
    });
  const changePage = (n: number) => {
    setPage(starts[n]);
    search.current?.closest('.bookScroll')?.scrollTo(0, 0);
  };
  return (
    <SettingSection title="Tool access">
      <p className="settings-description">
        Grants apply to this agent. Minimum effort applies to all agents using Auto.
      </p>
      {reasoning.status}
      {error && <RequestFeedback error>{error}</RequestFeedback>}
      {state === 'error' ? (
        <button type="button" onClick={() => setRetry((r) => r + 1)}>
          Retry loading
        </button>
      ) : state === 'loading' ? (
        <p>Loading MCP tools…</p>
      ) : !groups.length ? (
        <p>No tools available. Add and discover one under Connections.</p>
      ) : (
        <div className="grantDesk">
          <div className="grantBar">
            <select aria-label="Tool source" value={source} onChange={(e) => reset(e.target.value)}>
              <option value="">All sources</option>
              {groups.map((g) => (
                <option key={JSON.stringify(g.id)} value={JSON.stringify(g.id)}>
                  {g.name}
                </option>
              ))}
            </select>
            <input
              type="search"
              ref={search}
              aria-label="Search tools"
              placeholder={active ? 'Search tools…' : 'Search across all sources…'}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
              }}
            />
            <select
              aria-label="Grant status"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setPage(0);
              }}
            >
              <option value="all">All tools</option>
              <option value="granted">Granted</option>
              <option value="missing">Not granted</option>
            </select>
          </div>
          {overview ? (
            <div className="grantIndex">
              {groups.map((g) => (
                <button
                  type="button"
                  className="secondary"
                  key={JSON.stringify(g.id)}
                  aria-label={`${g.name} ${g.summary}`}
                  onClick={() => reset(JSON.stringify(g.id))}
                >
                  <strong>{g.name}</strong>
                  <span>
                    {g.summary} {g.summary === 'Mod-authorized' && `· ${g.tools.length}`}
                  </span>
                  <b aria-hidden>›</b>
                </button>
              ))}
            </div>
          ) : (
            <>
              <div className="grantLine">
                <button type="button" className="secondary" onClick={() => reset('')}>
                  ‹ Sources
                </button>
                <strong>{active?.name ?? 'All sources'}</strong>
                <span>{active?.summary}</span>
                {active && keys.length > 0 && (
                  <>
                    {[true, false].map((grant) => (
                      <button
                        type="button"
                        key={String(grant)}
                        className="secondary"
                        disabled={state !== 'idle' || keys.every((k) => enabled.has(k) === grant)}
                        onClick={() => bulk(grant)}
                      >
                        {grant ? 'Grant' : 'Revoke'}{' '}
                        {query.trim() || filter !== 'all' ? 'matching' : 'all'} ({keys.length})
                      </button>
                    ))}
                  </>
                )}
              </div>
              <div className="grantLine grantPages">
                <span role="status">
                  {matches.length
                    ? `${start + 1}–${Math.min(end, matches.length)} of ${matches.length} tools`
                    : 'No matching tools'}
                </span>
                {last > 0 && (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      disabled={!current}
                      onClick={() => changePage(current - 1)}
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={current === last}
                      onClick={() => changePage(current + 1)}
                    >
                      Next
                    </button>
                  </>
                )}
              </div>
              <div className="grantArea">
                <div className="grantResults">
                  {matches.slice(start, end).map(({ g, tool, key, editable, on }) => {
                    const info = (
                      <span>
                        {!active && <small>{g.name}</small>}
                        <strong>{tool.name}</strong>
                        {!editable && g.connection && <small>Mod-authorized</small>}
                        {tool.description && <small>{tool.description}</small>}
                      </span>
                    );
                    return (
                      <div className="grantRow" key={key}>
                        {editable ? (
                          <label>
                            <input
                              type="checkbox"
                              checked={on}
                              disabled={state !== 'idle'}
                              onChange={() => toggleTool(g.connection!, tool)}
                            />
                            {info}
                          </label>
                        ) : (
                          info
                        )}
                        {reasoning.control(g.id, tool.name)}
                      </div>
                    );
                  })}
                </div>
                <div aria-hidden="true" className="grantMeasure">
                  <div className="grantResults" ref={probe}>
                    {matches.map(({ g, tool, key, editable }) => {
                      const info = (
                        <span>
                          {!active && <small>{g.name}</small>}
                          <strong>{tool.name}</strong>
                          {!editable && g.connection && <small>Mod-authorized</small>}
                          {tool.description && <small>{tool.description}</small>}
                        </span>
                      );
                      return (
                        <div className="grantRow" key={key}>
                          {editable ? (
                            <label>
                              <input type="checkbox" disabled />
                              {info}
                            </label>
                          ) : (
                            info
                          )}
                          <span style={{ height: 'var(--effort-height)' }} />
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      )}
      {actions}
    </SettingSection>
  );
}
