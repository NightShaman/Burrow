import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/App';
import { ConfirmProvider } from '../../src/app/ConfirmDialog';
import '../../src/app.css';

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
let released = activityFixture;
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
            content: sessionId === 'child' ? 'Check the startup path.' : 'Open the workspace.',
          },
          {
            id: 'assistant',
            type: 'message',
            role: 'assistant',
            content:
              sessionId === 'child'
                ? 'Minion transcript loaded. Parent navigation still returns to the owning chat.'
                : 'The chat is usable without waiting for Minion history. The agent rail, model controls and conversation stay available while that history is pending.',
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
function Fixture() {
  const [done, setDone] = useState(false);
  return (
    <ConfirmProvider>
      <App />
      {!activityFixture && (
        <button
          type="button"
          style={{ position: 'fixed', right: 24, bottom: 32, zIndex: 9999 }}
          disabled={done}
          onClick={() => {
            released = true;
            waiters.splice(0).forEach((release) => release());
            setDone(true);
            evidence();
          }}
        >
          {done ? 'Synthetic Minion history released' : 'Release synthetic Minion history'}
        </button>
      )}
    </ConfirmProvider>
  );
}
createRoot(document.getElementById('root')!).render(<Fixture />);
