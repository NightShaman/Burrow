import { Archive } from '../../src/features/tasks/ArchivePage';
import { OperatorDecisions } from '../../src/features/decisions/OperatorDecisions';
import type { OperatorDecision } from '../../src/features/decisions/operatorDecisionsApi';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useChatSession } from '../../src/features/chat/useChatSession';
import { ChatTranscript } from '../../src/features/chat/ChatTranscript';
import { GroupChannelsPage } from '../../src/features/groups/GroupChannelsPage';
import type { Agent } from '../../src/app/types';
import '../../src/app.css';

// All reads/writes are in-memory. CSP also prohibits backend/provider connections.
const requests: { path: string; method: string }[] = [];
const pending: { id: string; resolve: (value: Response) => void }[] = [];
const errors: string[] = [];
let failRefresh = false;
let sent = false;
let resolveSend: (() => void) | undefined;
const response = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
const turn = (id: string) => ({
  id,
  type: 'message',
  role: 'user',
  content: id,
  ts: '2026-11-06T21:00:00Z',
});
window.addEventListener('error', (e) => errors.push(e.message));
window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
const review = location.search.includes('decisions');
const decisions: OperatorDecision[] = [
  'Which rollout should we use?',
  'When should we announce the release?',
  'Which branch should we test?',
  'Who should review the release notes?',
].map((question, i) => ({
  id: String(i),
  question,
  status: i ? 'answered' : 'pending',
  agentId: 'quill',
  modId: 'burrow-pm',
  sessionId: 'planning',
  runId: `run-${17 - i}`,
  projectId: 'studio',
  projectName: 'Studio',
  taskId: `task-${28 - i}`,
  workRef: `PM-${28 - i}`,
  context: 'The release candidate passed its smoke test.',
  options: i ? [] : ['Canary', 'All users'],
  recommendation: i ? null : 'Start with a small group.',
  createdAt: '2026-11-06T21:00:00Z',
  answer: i
    ? {
        text: [
          '',
          'Monday morning, after QA signs off.',
          'Use the stable branch.',
          'Ask the design team.',
        ][i],
        optionIndex: null,
        answeredBy: 'Alex',
        answeredAt: '2026-11-07T09:15:00Z',
      }
    : null,
}));
window.fetch = async (input, init) => {
  const path = String(input),
    method = init?.method ?? 'GET';
  requests.push({ path, method });
  const url = new URL(path, 'http://fixture.invalid');
  if (review) {
    if (url.pathname.endsWith('/events'))
      return new Response(new ReadableStream(), {
        headers: { 'content-type': 'text/event-stream' },
      });
    if (url.pathname.endsWith('/answer')) {
      const decision = decisions[0];
      const reply = JSON.parse(String(init?.body));
      decision.status = 'answered';
      decision.answer = {
        text: reply.text ?? decision.options[reply.optionIndex],
        optionIndex: reply.optionIndex ?? null,
        answeredBy: 'Alex',
        answeredAt: new Date().toISOString(),
      };
      return response({ ok: true, decision });
    }
    if (url.pathname === '/api/operator-decisions') {
      const rows = decisions.filter((d) => d.status === url.searchParams.get('status'));
      const start = Number(url.searchParams.get('cursor'));
      return response({
        ok: true,
        decisions: rows.slice(start, start + 2),
        pendingCount: decisions.filter((d) => d.status === 'pending').length,
        nextCursor: rows.length > start + 2 ? String(start + 2) : null,
      });
    }
    return response({
      items: [],
      sessions: [],
      tasks: [],
      projects: [],
      cards: [],
      dates: [],
      nextCursor: null,
      hasMore: false,
    });
  }
  if (url.pathname === '/api/settings/identities') return response({});
  if (url.pathname.endsWith('/messages') && method === 'POST')
    return new Promise((resolve) => {
      resolveSend = () => {
        sent = true;
        failRefresh = true;
        resolve(response({ ok: true }));
      };
    });
  if (url.pathname.startsWith('/api/group-channels/')) {
    if (failRefresh)
      return new Response(JSON.stringify({ error: 'refresh unavailable' }), { status: 503 });
    return response({
      channel: {
        id: 'room-1',
        participantAgentIds: [],
        name: 'Release planning',
        turns: location.search.includes('group-long')
          ? Array.from({ length: 45 }, (_, i) => ({
              ...turn(
                `Update ${i + 1}: ${i % 2 ? 'How did the checks go?' : 'The preview is ready for review.'}`,
              ),
              role: i % 2 ? 'user' : 'agent',
              authorId: i % 2 ? 'operator' : 'quill',
            }))
          : sent
            ? [turn('Confirmed group message')]
            : [turn('Existing group conversation')],
      },
    });
  }
  if (url.pathname === '/api/sessions') return response({ sessions: [{ id: 'a' }, { id: 'b' }] });
  const id = url.pathname.split('/').pop()!;
  if (url.searchParams.has('before'))
    return new Promise((resolve) => {
      pending.push({ id, resolve });
    });
  if (url.pathname.startsWith('/api/sessions/'))
    return response({
      session: { id, turns: [turn(`${id} newest`)], hasMore: true, nextCursor: 'older' },
    });
  return response({ runs: [], subagents: [] });
};
Object.assign(window, {
  fixtureEvidence: { requests, pending, errors },
  fixtureReleaseOlder: (index: number, label: string) =>
    pending[index].resolve(
      response({ session: { id: pending[index].id, turns: [turn(label)], hasMore: false } }),
    ),
  fixtureConfirmSend: () => resolveSend?.(),
  fixtureRecover: () => {
    failRefresh = false;
  },
});
const base = {
  avatar: 'M',
  activity: 'Idle',
  context: null,
  provider: '',
  model: '',
  effort: '',
  temperature: 0,
  workspace: '',
  files: [],
  subagents: [],
};
function ChatFixture() {
  const [agentId, setAgentId] = useState('magenta');
  const chat = useChatSession(agentId);
  const agent = { ...base, id: agentId, name: agentId } as Agent;
  return (
    <>
      <header className="app-header" style={{ display: 'flex', gap: 16, padding: 16 }}>
        <strong>Mocked chat pagination</strong>
        <button onClick={() => chat.selectSession('a')}>Session A</button>
        <button onClick={() => chat.selectSession('b')}>Session B</button>
        <button onClick={() => setAgentId(agentId === 'magenta' ? 'teal' : 'magenta')}>
          Switch agent
        </button>
        <output data-testid="owner">
          {agentId}/{chat.sessionId}
        </output>
        <output data-testid="loading">{String(chat.isLoadingOlder)}</output>
      </header>
      <section className="workspace" style={{ gridColumn: '1 / 4', gridRow: 2 }}>
        <ChatTranscript
          selected={agent}
          parent={agent}
          operator={{ name: 'You', avatar: 'Y' }}
          isNewSession={false}
          turns={chat.turns}
          isLoading={chat.isLoadingConversation}
          onLoadOlder={chat.loadOlder}
          hasOlder={chat.hasOlder}
          isLoadingOlder={chat.isLoadingOlder}
          error={chat.chatError}
          isSending={false}
          activeRunId=""
          liveProgress={[]}
          liveAnswer=""
        />
      </section>
    </>
  );
}
createRoot(document.getElementById('root')!).render(
  <main
    className={review ? 'cockpit tasks-mode' : 'cockpit'}
    data-theme="smatchet"
    style={{ height: '100vh' }}
  >
    {review ? (
      <>
        <header className="app-header">
          <OperatorDecisions agents={[{ id: 'quill', name: 'Quill' }]} />
        </header>
        <section className="workspace tasks-workspace">
          <Archive agents={[{ ...base, id: 'quill', name: 'Quill' } as Agent]} />
        </section>
      </>
    ) : location.search.includes('group') ? (
      <>
        <header className="app-header" style={{ padding: 16 }}>
          Mocked Group Channels — no live sends
        </header>
        <section
          className="workspace conversation-workspace"
          style={{ gridColumn: '1 / 4', gridRow: 2 }}
        >
          <div className="document-tabs">Release planning</div>
          <GroupChannelsPage channelId="room-1" agents={[]} />
        </section>
      </>
    ) : (
      <ChatFixture />
    )}
  </main>,
);
