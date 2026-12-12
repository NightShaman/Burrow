import { createRoot } from 'react-dom/client';
import { App } from '../../src/App';
import { ConfirmProvider } from '../../src/app/ConfirmDialog';
import '../../src/app.css';

const config = new URLSearchParams(location.search);
const store = (key: string, value: unknown) =>
  localStorage.setItem(`hc.${key}`, JSON.stringify({ version: 1, value }));
store('chatSettingsSide', config.get('side') === 'left' ? 'left' : 'right');
store('leftCollapsed', config.get('left') === 'collapsed');
store('rightCollapsed', config.get('right') === 'collapsed');
store('rightRailLayout', 'single');
store('rightSinglePanel', 'system');
store('selectedAgentId', 'smatchet');
store('groupChatTabs', [
  { id: 'room-a', kind: 'group', channelId: 'room-a', label: 'Release planning' },
  { id: 'room-b', kind: 'group', channelId: 'room-b', label: 'Design studio' },
]);
const longNames = config.has('longNames');
const agents = [
  { id: 'smatchet', name: 'Smatchet', avatar: 'S', enabled: true },
  { id: 'hatchet', name: 'Hatchet', avatar: 'H', enabled: true },
  {
    id: 'quill',
    name: longNames ? 'Quill of the International Release and Design Council' : 'Quill',
    avatar: 'Q',
    enabled: true,
  },
];
const roomNames: Record<string, string> = {
  'room-a': 'Release planning',
  'room-b': longNames
    ? 'Design studio — international release readiness and accessibility review'
    : 'Design studio',
};
const members: Record<string, string[]> = {
  'room-a': ['smatchet', 'hatchet'],
  'room-b': ['hatchet'],
};
const connections = [
  {
    id: 'primary',
    label: 'Primary',
    provider: 'openai',
    enabled: true,
    baseUrl: 'https://fixture.invalid/v1',
    apiType: 'openai-responses',
    models: [{ id: 'gpt-5.2' }, { id: 'gpt-5.2-mini' }],
  },
];
const project = { id: 'burrow', name: 'Burrow', description: 'Runtime and interface development' };
const settings = new Map<
  string,
  { ok: true; projectId: string | null; models: Record<string, unknown> }
>();
const lines = [
  'Can we check spacing before this goes to review?',
  'Yes. I’ll check the busy and empty states as well.',
  'The project has the decisions; let’s keep the conversation readable.',
  'The browser check caught an overflow at a narrower window.',
];
const makeTurns = (count: number, start: number) =>
  Array.from({ length: count }, (_, index) => {
    const number = start + index;
    return {
      id: `fixture-turn-${number}`,
      role: number % 3 === 0 ? 'user' : 'assistant',
      authorId: number % 2 ? 'hatchet' : 'smatchet',
      content: `${lines[number % lines.length]} (Note ${number + 1})`,
      ts: new Date(Date.now() - (42 - number) * 3_600_000).toISOString(),
    };
  });
const group = (id: string, before = false) => ({
  id,
  name: roomNames[id],
  participantAgentIds: members[id],
  turns: config.has('empty') ? [] : before ? makeTurns(16, 0) : makeTurns(20, 16),
  olderCursor: before ? null : 'older-fixture',
  runs: [],
});
const evidence: Array<{ path: string; method: string; body: any }> = [];
Object.assign(window, { conversationFixtureEvidence: evidence });
window.fetch = async (input, init) => {
  const url = new URL(String(input), location.origin);
  const path = url.pathname;
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  evidence.push({ path: `${path}${url.search}`, method, body });
  const json = Response.json.bind(Response);
  if (path === '/api/health') return json({ ok: true, version: 'fixture' });
  if (path === '/api/setup/status') return json({ wizardStep: 'ready', configured: true });
  if (path === '/api/agents') return json({ agents });
  if (path === '/api/agents/overview')
    return json({
      agents: agents.map((agent) => ({
        agent,
        identity: agent,
        sessionId: body?.sessions?.[agent.id] ?? 'default',
        selection: {
          connectionId: 'primary',
          model: 'gpt-5.2',
          reasoningEffort: 'medium',
          temperature: 0.2,
        },
        status: { agents: [] },
        contexts: {},
      })),
    });
  if (path === '/api/settings/identities')
    return json({ operator: { name: 'Operator', avatar: 'O' }, agents });
  if (path === '/api/settings/model-connections') return json({ connections });
  if (path === '/api/sessions')
    return json({ sessions: [{ id: 'default' }, { id: 'notes', label: 'Planning notes' }] });
  if (path.startsWith('/api/sessions/'))
    return json({
      session: {
        id: path.split('/')[3],
        turns: config.has('empty')
          ? []
          : makeTurns(24, 6).map((turn) => ({ ...turn, type: 'message' })),
      },
    });
  if (path === '/api/chat/runs/active') return json({ runs: [], subagents: [], a2aActivities: [] });
  if (path === '/api/chat/inputs') return json({ generation: 1, inputs: [] });
  if (path === '/api/task-board/projects') return json({ projects: [project] });
  if (path === '/api/conversation-settings') {
    const id = url.search;
    const value = settings.get(id) ?? { ok: true, projectId: null, models: {} };
    if (method === 'PATCH') {
      if ('projectId' in body) value.projectId = body.projectId;
      for (const [agentId, model] of Object.entries(body.models ?? {})) {
        if (model === null) delete value.models[agentId];
        else value.models[agentId] = model;
      }
      settings.set(id, value);
    }
    return json(value);
  }
  if (path === '/api/group-channels') {
    if (method === 'POST') {
      roomNames['room-created'] = body.name;
      members['room-created'] = body.participantAgentIds;
      return json({ ok: true, channel: group('room-created') });
    }
    return json({ ok: true, channels: Object.keys(roomNames).map((id) => group(id)) });
  }
  const room = /^\/api\/group-channels\/(room-(?:[ab]|created))(?:\/(participants|events))?$/.exec(
    path,
  );
  if (room) {
    const [, id, operation] = room;
    if (method === 'DELETE') {
      delete roomNames[id];
      delete members[id];
      return json({ ok: true, id });
    }
    if (operation === 'events')
      return new Response(new ReadableStream(), {
        headers: { 'content-type': 'text/event-stream' },
      });
    if (operation === 'participants')
      members[id] = [...new Set([...members[id], ...body.participantAgentIds])];
    return json({ ok: true, channel: group(id, url.searchParams.has('before')) });
  }
  if (path === '/api/workspace/files') return json({ files: [], complete: true, nextCursor: null });
  if (path === '/api/mods' || path === '/api/mod-panels') return json({ mods: [], panels: [] });
  if (path === '/api/settings/ui-preferences') return json({ preferences: {} });
  return json({});
};

createRoot(document.getElementById('root')!).render(
  <ConfirmProvider>
    <App />
  </ConfirmProvider>,
);
