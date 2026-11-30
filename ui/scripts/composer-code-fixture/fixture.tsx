import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Chat } from '../../src/features/chat/ChatPage';
import { ChatComposer } from '../../src/features/chat/ChatComposer';
import type { Agent } from '../../src/app/types';
import type { ChatAttachment, SessionTurn } from '../../src/app/api';
import '../../src/app.css';
import './fixture.css';

// Fail closed: this fixture never reads or writes a runtime or invokes a model.
window.fetch = async (url) => {
  const path = String(url);
  let body: object;
  if (path.includes('/api/chat/inputs?')) body = { generation: 0, holdMain: false, inputs: [] };
  else if (path.includes('/steering?')) body = { steering: [] };
  else if (path.includes('/conversation-project?')) body = { project: null };
  else throw new Error(`Unexpected fixture fetch: ${path}`);
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
};
const agent: Agent = {
  id: 'fixture',
  name: 'Smatchet',
  avatar: 'S',
  activity: '',
  context: null,
  provider: '',
  model: '',
  effort: '',
  temperature: 1,
  workspace: '',
  files: [],
  subagents: [],
};
const initialTurns: SessionTurn[] = [
  {
    id: 'request',
    type: 'message',
    role: 'user',
    content:
      'Can you check this configuration? I want to keep the code and its indentation intact.',
    ts: '2026-11-30T12:00:00Z',
  },
  {
    id: 'answer',
    type: 'message',
    role: 'assistant',
    content: 'Of course. Paste the snippet here and I’ll take a look.',
    ts: '2026-11-30T12:00:01Z',
  },
];
const example =
  'Please check this configuration:\n```yaml\nservices:\n  burrow:\n    image: ghcr.io/example/burrow:development\n\n    environment:\n      LOG_LEVEL: info\n      FEATURE_ENABLED: "true"\n```\nKeep the existing behavior.';
function Fixture() {
  const [draft, setDraft] = useState('');
  const [reset, setReset] = useState(0);
  const [session, setSession] = useState('first');
  const [turns, setTurns] = useState(initialTurns);
  const [attached, setAttached] = useState<ChatAttachment[]>([]);
  const [wire, setWire] = useState('');
  const [reject, setReject] = useState(false);
  const [theme, setTheme] = useState(
    new URLSearchParams(location.search).get('theme') || 'midnight',
  );
  const [mention, setMention] = useState(false);
  const group = new URLSearchParams(location.search).has('group');
  const load = (value: string) => {
    setDraft(value);
    setReset((n) => n + 1);
  };
  const send = (value = '', accepted?: () => void) => {
    if (reject) return;
    setWire(value);
    setTurns((old) => [
      ...old,
      {
        id: `sent-${old.length}`,
        type: 'message',
        role: 'user',
        content: value,
        ts: new Date().toISOString(),
      },
    ]);
    accepted?.();
    setDraft('');
    setAttached([]);
    setReset((n) => n + 1);
  };
  return (
    <div className="fixture-shell" data-theme={theme}>
      <header className="fixture-header">
        <strong>Burrow · composer fixture</strong>
        <span>No runtime or model calls</span>
        <button onClick={() => load('')}>Clear draft</button>
        <button onClick={() => load(example)}>Load example</button>
        <button onClick={() => load('```This is the first sentence.\n\n  second line\n```')}>
          Restore same-line draft
        </button>
        <button
          onClick={() => {
            setSession((s) => (s === 'first' ? 'second' : 'first'));
            load('Other conversation');
          }}
        >
          Switch conversation
        </button>
        <label>
          <input type="checkbox" checked={reject} onChange={(e) => setReject(e.target.checked)} />
          Reject send
        </label>
        <label>
          Theme{' '}
          <select value={theme} onChange={(e) => setTheme(e.target.value)}>
            <option value="midnight">Midnight</option>
            <option value="blue-hour">Blue Hour</option>
            <option value="halloween">Halloween</option>
          </select>
        </label>
      </header>
      <main className="fixture-chat">
        {group ? (
          <>
            {mention && (
              <div role="listbox" aria-label="Group mentions">
                <button
                  role="option"
                  aria-selected="true"
                  onClick={() => {
                    setDraft((d) => d.replace(/@Sma$/, '@Smatchet '));
                    setMention(false);
                  }}
                >
                  @Smatchet
                </button>
              </div>
            )}
            <ChatComposer
              draft={draft}
              setDraft={(v) => {
                setDraft(v);
                setMention(v.endsWith('@Sma'));
              }}
              attached={attached}
              onAttach={() => {}}
              onRemoveAttachment={() => {}}
              onSend={() => send(draft)}
              onKeyDown={(e) => {
                if (mention && ['Tab', 'Enter'].includes(e.key)) {
                  e.preventDefault();
                  setDraft((d) => d.replace(/@Sma$/, '@Smatchet '));
                  setMention(false);
                }
              }}
              placeholder="Message the group…"
            />
          </>
        ) : (
          <Chat
            selected={agent}
            parent={agent}
            operator={{ name: 'Goblin King', avatar: 'G' }}
            draft={draft}
            setDraft={setDraft}
            attached={attached}
            onAttach={(files) =>
              setAttached(
                files.map((file) => ({
                  name: file.name,
                  type: file.type,
                  encoding: 'utf8',
                  content: '',
                  size: file.size,
                })),
              )
            }
            onRemoveAttachment={(index) => setAttached((old) => old.filter((_, i) => i !== index))}
            isNewSession={false}
            turns={turns}
            isLoading={false}
            error=""
            isSending={false}
            activeRunId=""
            liveProgress={[]}
            liveAnswer=""
            onSend={send}
            onCancel={() => {}}
            selectedAgentId="fixture"
            resourceAgentId="fixture"
            sessionId={session}
            composerResetGeneration={reset}
          />
        )}
      </main>
      <details className="fixture-wire">
        <summary>Last sent Markdown</summary>
        <pre id="last-wire">{wire}</pre>
      </details>
      <footer className="fixture-status">Local acceptance fixture · {session} conversation</footer>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<Fixture />);
