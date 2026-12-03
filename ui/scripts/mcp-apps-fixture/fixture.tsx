import React from 'react';
import appHtml from './view.html?raw';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/App';
import { ConfirmProvider } from '../../src/app/ConfirmDialog';
import '../../src/app.css';

const sandbox = JSON.parse(document.getElementById('mcp-apps-fixture-sandbox')!.textContent!);
// Real App/hooks/rails/chat; synthetic API only. No operator data or live mutations.
const runtimeAgents = ['Hatchet', 'Smatchet', 'Necromancer', 'Archivist', 'Nexus'].map((name) => ({
  id: name.toLowerCase(),
  name,
  enabled: true,
  avatar: name.slice(0, 1),
}));
const query = new URLSearchParams(location.search);
const activityFixture = query.get('activity') === 'background';
localStorage.clear();
localStorage.setItem('hc.selectedAgentId', 'hatchet');
localStorage.setItem('hc.rightCollapsed', 'true');
if (query.get('compact') === 'true')
  localStorage.setItem(
    'hc.agentRailPreferences',
    JSON.stringify({ version: 1, value: { view: 'compact', order: [] } }),
  );
const failHistory = query.get('history') === 'error';
let released = true;
let parentRequests = 0;
let minionRequests = 0;
let unexpected = 0;
const waiters: Array<() => void> = [];
const calls: Array<{ path: string; body?: unknown }> = [];
function evidence() {
  document.title = `Parent:${parentRequests} Minion:${minionRequests} Held:${waiters.length} Unexpected:${unexpected}`;
}
Object.assign(window, { startupEvidence: { calls } });
window.fetch = async (input, init) => {
  const url = new URL(String(input), location.origin);
  const path = url.pathname;
  const agentId = url.searchParams.get('agentId') || 'hatchet';
  calls.push({ path: url.pathname + url.search, body: init?.body });
  const json = (body: unknown) => Response.json(body);
  if (path.startsWith('/api/mcp/apps/')) {
    const fail = query.get('state');
    if (path.endsWith('/resource')) {
      if (fail === 'error')
        return Response.json({ ok: false, error: 'mcp_app_unavailable' }, { status: 503 });
      if (fail === 'loading') return new Promise(() => {});
      return json({
        ok: true,
        app: {
          mimeType: 'text/html;profile=mcp-app',
          sandboxUrl: sandbox.sandboxUrl,
          bootstrapId: sandbox.bootstrapId,
          html: appHtml,
          tool: { name: 'weather', inputSchema: { type: 'object' } },
          input: { city: 'Chicago' },
          result: {
            content: [{ type: 'text', text: 'Chicago: sunny, 72°F' }],
            structuredContent: { city: 'Chicago', temperature: 72 },
            _meta: { viewOnly: true },
          },
          ui: { csp: {}, prefersBorder: true },
        },
      });
    }
    const { method, params } = JSON.parse(String(init?.body));
    if (params.name === 'denied')
      return Response.json({ ok: false, error: 'tool_access_denied' }, { status: 403 });
    return json({
      ok: true,
      result:
        method === 'resources/read'
          ? {
              contents: [
                {
                  uri: params.uri,
                  mimeType: 'text/plain',
                  text: 'Weather source: synthetic acceptance fixture.',
                },
              ],
            }
          : {
              content: [{ type: 'text', text: 'Updated Chicago: sunny, 73°F' }],
              structuredContent: { city: 'Chicago', temperature: 73 },
            },
    });
  }
  if (path === '/api/agents') return json({ agents: runtimeAgents });
  if (path === '/api/agents/overview') {
    const { sessions, includeSubagents } = JSON.parse(String(init?.body));
    if (includeSubagents === false) parentRequests++;
    else {
      minionRequests++;
      if (failHistory) {
        evidence();
        return Response.json({ error: 'Synthetic Minion history unavailable' }, { status: 503 });
      }
      if (!released)
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          evidence();
        });
    }
    evidence();
    return json({
      agents: runtimeAgents.map((agent) => ({
        agent,
        identity: agent,
        sessionId: sessions[agent.id],
        selection: { connectionId: 'fixture', model: 'fixture-model', reasoningEffort: 'high' },
        status: {
          activity:
            agent.id === 'smatchet' || (activityFixture && agent.id === 'hatchet')
              ? 'working'
              : activityFixture && agent.id === 'necromancer'
                ? 'waiting'
                : 'idle',
          ...(activityFixture && {
            workingSessionIds:
              agent.id === 'hatchet'
                ? ['default', 'a2a-test']
                : agent.id === 'smatchet'
                  ? ['named-root']
                  : [],
          }),
          ...(includeSubagents === false ? { subagentsIncluded: false } : { minionScope: 'agent' }),
          agents: [
            { sessionId: sessions[agent.id], status: 'IDLE' },
            ...(includeSubagents === false || agent.id !== 'hatchet'
              ? []
              : [
                  {
                    sessionId: 'child',
                    label: 'Startup overview regression checks',
                    depth: 1,
                    parentSessionId: 'default',
                    rootSessionId: 'default',
                    status: 'COMPLETE',
                    harness: 'codex',
                  },
                  {
                    sessionId: 'nested',
                    label: 'Nested coverage',
                    depth: 2,
                    parentSessionId: 'child',
                    rootSessionId: 'default',
                    status: 'IDLE',
                    harness: 'burrow',
                  },
                ]),
          ],
        },
        contexts: { [sessions[agent.id]]: { context: { percent: 31 } } },
      })),
    });
  }
  if (path === '/api/settings/browser-tab') return json({ suffix: 'Startup fixture' });
  if (path === '/api/settings/identities')
    return json({ operator: { name: 'Operator', avatar: 'O' }, agents: runtimeAgents });
  if (path === '/api/settings/model-connections')
    return json({
      connections: [
        {
          id: 'fixture',
          provider: 'Fixture provider',
          apiType: 'openai-responses',
          baseUrl: '',
          apiKeyConfigured: true,
          enabled: true,
          models: [
            { id: 'fixture-model', displayName: 'Fixture model', reasoningEfforts: ['high'] },
          ],
        },
      ],
    });
  if (path === '/api/settings/ui-preferences') return json({ preferences: {} });
  if (path === '/api/health') return json({ ok: true, version: 'startup-fixture' });
  if (path === '/api/setup/status') return json({ wizardStep: 'ready', configured: true });
  if (path === '/api/mods') return json({ mods: [] });
  if (path === '/api/sessions')
    return json({ sessions: [{ id: 'default' }, { id: 'named-root' }] });
  if (path.startsWith('/api/sessions/')) {
    const sessionId = decodeURIComponent(path.slice('/api/sessions/'.length));
    return json({
      session: {
        id: sessionId,
        turns: [
          {
            id: 'operator',
            type: 'message',
            role: 'user',
            content: 'Show me Chicago weather with its interactive App.',
          },
          {
            id: 'assistant',
            runId: 'weather-run',
            metadata: {
              toolActivity: {
                runId: 'weather-run',
                status: 'ok',
                items: [
                  {
                    id: 'weather-action',
                    label: 'MCP · Weather provider · weather',
                    detail: 'Weather provider · weather',
                    status: 'ok',
                    mcpApp: {
                      appId: 'weather-invocation',
                      resourceUri: 'ui://weather',
                      title: query.get('long')
                        ? 'Chicago weather and an exceptionally long App title that should wrap without pushing its controls out of the conversation'
                        : 'Chicago weather',
                      provider: 'Weather provider',
                    },
                  },
                ],
              },
            },
            type: 'message',
            role: 'assistant',
            content:
              sessionId === 'child'
                ? 'Minion transcript loaded. Parent navigation still returns to the owning chat.'
                : 'Chicago is sunny and 72°F. You can refresh the forecast in the App without rerunning this conversation.',
          },
        ],
      },
    });
  }
  if (path === '/api/chat/runs/active') return json({ runs: [], subagents: [] });
  if (path === '/api/chat/inputs') return json({ generation: 1, inputs: [] });
  if (path === '/api/task-board/conversation-project') return json({ project: null });
  if (path === '/api/task-board/projects') return json({ projects: [] });
  if (path === '/api/workspace/files') return json({ files: [] });
  if (path === '/api/metrics/provider-pools') return json({ pools: [] });
  if (path === '/api/metrics') return json({ filesystem: {}, process: {}, load: {} });
  unexpected++;
  evidence();
  throw Error(`Unexpected startup fixture API: ${path}`);
};
createRoot(document.getElementById('root')!).render(
  <ConfirmProvider>
    <App />
  </ConfirmProvider>,
);
