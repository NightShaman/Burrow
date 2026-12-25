import { ModDirectoryContext } from '../../app/modSpeaker';
import { formatConversationCopy } from './ChatComposer';
import { archiveTurnText } from '../tasks/ArchiveReaders';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Agent, Subagent } from '../../app/types';
import type { SessionTurn } from '../../app/api';
import { ChatTranscript } from './ChatTranscript';
import { A2AActivityCard } from './ChatMessage';
import { projectChatActivity } from './chatActivityProjection';

afterEach(cleanup);
const child: Subagent = {
  id: 'child',
  name: 'Child',
  avatar: 'C',
  activity: '',
  context: null,
  stream: 'child',
};
const parent: Agent = {
  id: 'hatchet',
  name: 'Hatchet',
  avatar: 'H',
  activity: '',
  context: null,
  provider: '',
  model: '',
  effort: '',
  temperature: 1,
  subagents: [child],
};
function show(turns: SessionTurn[], selected: Agent | Subagent = child) {
  return render(
    <ChatTranscript
      selected={selected}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={turns}
      isLoading={false}
      error=""
      isSending={false}
      activeRunId=""
      liveProgress={[]}
      liveAnswer=""
    />,
  );
}
const message = (content: string, metadata?: SessionTurn['metadata']): SessionTurn => ({
  type: 'message',
  role: 'user',
  content,
  metadata,
});
it('labels a child conversation as a Minion stream without changing its internal metadata', () => {
  show([message('Visible conversation')]);
  expect(screen.getByText('Minion stream')).toBeTruthy();
});

it('renders saved tool activity with a missing label instead of crashing the transcript', () => {
  const malformedActivity = {
    runId: 'run-bad-label',
    items: [{ id: 'tool-1', status: 'ok' }],
  } as never;
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: 'Still visible',
        metadata: { toolActivity: malformedActivity },
      },
    ],
    parent,
  );
  expect(screen.getByText('Still visible')).toBeTruthy();
  expect(screen.getByText('Tool activity')).toBeTruthy();
});
it('hides modern and legacy generated context without altering stored turns or hiding operator followups', () => {
  const turns = [
    message('runtime prompt', { kind: 'subagent-runtime-context' }),
    message('legacy prompt', { kind: 'subagent-task' }),
    message('debug prompt', { visibility: 'debug', promptEligible: false }),
    { ...message('debug event'), type: 'debug' },
    message('Actual followup'),
  ];
  const before = JSON.stringify(turns);
  show(turns);
  for (const text of ['runtime prompt', 'legacy prompt', 'debug prompt', 'debug event'])
    expect(screen.queryByText(text)).toBeNull();
  expect(screen.getByLabelText('Rob avatar')).toBeTruthy();
  expect(screen.getByText('Actual followup')).toBeTruthy();
  expect(JSON.stringify(turns)).toBe(before);
});
it.each([
  { kind: 'subagent-delegated-task', parentAgentId: 'hatchet' },
  { workerProfile: 'frontend', subagentId: 'child', parentAgentId: 'hatchet' },
])('attributes delegated tasks to the known parent: %j', (metadata) => {
  show([message('**Delegated task**', metadata), message('Operator followup')]);
  expect(screen.getByLabelText('Hatchet avatar')).toBeTruthy();
  expect(screen.getAllByLabelText('Rob avatar')).toHaveLength(1);
  expect(screen.getByText('Delegated task').tagName).toBe('STRONG');
});
it.each([{ kind: 'subagent-delegated-task' }, { workerProfile: 'frontend', subagentId: 'child' }])(
  'uses Parent agent when attribution is unavailable, never the operator or workspace parent: %j',
  (metadata) => {
    show([message('Task', metadata)]);
    expect(screen.getByLabelText('Parent agent avatar')).toBeTruthy();
    expect(screen.queryByLabelText('Rob avatar')).toBeNull();
    expect(screen.queryByLabelText('Hatchet avatar')).toBeNull();
  },
);
it('honors explicit parent identity rather than the workspace parent', () => {
  show([message('Task', { kind: 'subagent-delegated-task', parentAgentId: 'smatchet' })]);
  expect(screen.getByLabelText('smatchet avatar')).toBeTruthy();
  expect(screen.queryByLabelText('Hatchet avatar')).toBeNull();
});
it('preserves safe Markdown and line breaks in actual child replies', () => {
  const { container } = show([
    {
      type: 'message',
      role: 'assistant',
      content: '## Result\n\n**Done**\nNext line\n\n- Verified\n\n<script>alert(1)</script>',
    },
  ]);
  expect(screen.getByRole('heading', { name: 'Result' })).toBeTruthy();
  expect(screen.getByText('Done').tagName).toBe('STRONG');
  expect(container.querySelector('br')).toBeTruthy();
  expect(container.querySelector('li')?.textContent).toBe('Verified');
  expect(container.querySelector('script')).toBeNull();
});

it('renders a fenced code block alongside a semantic GFM table without changing copy controls', () => {
  const { container } = show([
    {
      type: 'message',
      role: 'assistant',
      content:
        '| Mod owns | Core provides |\n|:---|---:|\n| Encrypted storage | Agent identity |\n\n```text\n| literal | code |\n```',
    },
  ]);
  const table = screen.getByRole('table');
  expect(table.querySelectorAll('th')).toHaveLength(2);
  expect(table.querySelector('tbody tr')?.textContent).toBe('Encrypted storageAgent identity');
  expect(table.parentElement?.getAttribute('role')).toBe('region');
  expect(table.parentElement?.tabIndex).toBe(0);
  expect(container.querySelector('pre code')?.textContent).toContain('| literal | code |');
  expect(screen.getByRole('button', { name: 'Copy code block' })).toBeTruthy();
});

it('renders tables in live assistant text as well as saved messages', () => {
  render(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[]}
      isLoading={false}
      error=""
      isSending
      activeRunId="run-1"
      liveProgress={[]}
      liveAnswer={'| A | B |\n|---|---|\n| one | two |'}
    />,
  );
  expect(screen.getByRole('table').querySelector('td')?.textContent).toBe('one');
});

it('copies only a fenced code block without its Markdown fence or surrounding message', async () => {
  const copied: string[] = [];
  const execCommand = vi.fn(() => {
    copied.push(document.querySelector<HTMLTextAreaElement>('body > textarea')?.value ?? '');
    return true;
  });
  Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });
  show([
    {
      type: 'message',
      role: 'assistant',
      content: 'Run this:\n\n```bash\necho "goblin"\nprintf "done"\n```\n\nThen continue.',
    },
  ]);

  expect(screen.getByText('Run this:')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Copy code block' }));

  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Copy code block' }).textContent).toContain('Copied'),
  );
  expect(copied).toEqual(['echo "goblin"\nprintf "done"']);
});

it('removes leading empty display lines without changing indentation, internal spacing or copied source', async () => {
  const copied: string[] = [];
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: vi.fn(() => {
      copied.push(document.querySelector<HTMLTextAreaElement>('body > textarea')?.value ?? '');
      return true;
    }),
  });
  const source = '\n \t\n  function shrimp() {\n\n    return 1;\n  }';
  const { container } = show([
    { type: 'message', role: 'user', content: '```js\n' + source + '\n```' },
  ]);
  expect(container.querySelector('pre code')?.textContent).toBe(
    '  function shrimp() {\n\n    return 1;\n  }\n',
  );
  expect(container.querySelector('pre code')?.className).toBe('language-js');
  fireEvent.click(screen.getByRole('button', { name: 'Copy code block' }));
  await waitFor(() => expect(copied).toEqual([source]));
});

it('keeps code without leading empty lines and an empty fence intact', () => {
  const { container } = show([
    { type: 'message', role: 'assistant', content: '```text\n  first\n\nlast\n```\n\n```\n```' },
  ]);
  const blocks = container.querySelectorAll('pre code');
  expect(blocks[0].textContent).toBe('  first\n\nlast\n');
  expect(blocks[1].textContent).toBe('');
});

it('places each copy control after its own code in a non-scrolling footer', () => {
  const { container } = show([
    {
      type: 'message',
      role: 'user',
      content: '```text\nFirst block\n```\n\n```js\nconst shrimp = 1;\n```',
    },
  ]);
  const blocks = container.querySelectorAll('.code-block');
  expect(blocks).toHaveLength(2);
  for (const block of blocks) {
    expect(block.firstElementChild?.tagName).toBe('PRE');
    const button = block.querySelector('button');
    expect(block.lastElementChild).toBe(button);
    expect(block.querySelector('pre')?.contains(button)).toBe(false);
  }
});

it('keeps copy failure feedback on the footer control', async () => {
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: vi.fn(() => false),
  });
  show([{ type: 'message', role: 'assistant', content: '```text\nA shrimp\n```' }]);
  const button = screen.getByRole('button', { name: 'Copy code block' });
  fireEvent.click(button);
  await waitFor(() => expect(button.textContent).toContain('Copy failed'));
  expect(button.previousElementSibling?.tagName).toBe('PRE');
});

it('does not add a code copy button for inline code', () => {
  show([{ type: 'message', role: 'assistant', content: 'Use `npm run build` here.' }]);
  expect(screen.queryByRole('button', { name: 'Copy code block' })).toBeNull();
});

it('shows an externally started task run before its first persisted chat turn', () => {
  render(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[]}
      isLoading={false}
      error=""
      isSending
      activeRunId="task-run"
      activeToolActivity={{
        runId: 'task-run',
        items: [{ id: 'tool-1', label: 'Inspect status', status: 'pending' }],
      }}
      liveProgress={[
        {
          id: 'thought-1',
          text: 'Checking the runtime.',
          ts: '2026-09-15T12:00:00.000Z',
          status: 'streaming',
        },
      ]}
      liveAnswer=""
      runtimeUserMessage="Inspect task destination"
      a2aActivities={[
        {
          id: 'a2a-1',
          status: 'running',
          parentAgentId: 'hatchet',
          recipient: { agentId: 'minion' },
          progress: [],
        },
      ]}
    />,
  );
  expect(screen.getByText('Inspect task destination')).toBeTruthy();
  expect(screen.getByText('Checking the runtime.')).toBeTruthy();
  expect(screen.getAllByText('Inspect status')).toHaveLength(2);
  expect(screen.getByLabelText('Agent-to-agent activity')).toBeTruthy();
});

it('renders spawn_subagent as Spawn Minion without mutating stored tool evidence', () => {
  const activity = {
    runId: 'run-1',
    items: [{ id: 'spawn-1', label: 'spawn_subagent', status: 'ok' as const }],
  };
  show([
    {
      type: 'message',
      role: 'assistant',
      content: 'Delegated.',
      metadata: { toolActivity: activity },
    },
  ]);
  expect(screen.getByText('Spawn Minion')).toBeTruthy();
  expect(activity.items[0].label).toBe('spawn_subagent');
});

it('uses the Minion label for live tool activity too', () => {
  render(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[]}
      isLoading={false}
      error=""
      isSending
      activeRunId="run-1"
      activeToolActivity={{
        runId: 'run-1',
        items: [{ id: 'spawn-1', label: 'spawn_subagent', status: 'pending' }],
      }}
      liveProgress={[]}
      liveAnswer=""
    />,
  );
  expect(screen.getAllByText('Spawn Minion')).toHaveLength(2);
});

it('places spawn activity before subsequent progress in live and persisted assistant turns', () => {
  const activity = {
    runId: 'run-1',
    items: [{ id: 'spawn', label: 'spawn_subagent', status: 'ok' as const }],
  };
  const progress = {
    items: [{ id: 'later', text: 'Waiting for model continuation', ts: '2026-09-19T12:00:00Z' }],
    status: 'complete' as const,
  };
  const { container, rerender } = render(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[]}
      isLoading={false}
      error=""
      isSending
      activeRunId="run-1"
      activeToolActivity={activity}
      liveProgress={progress.items}
      liveAnswer=""
    />,
  );
  const order = () =>
    Array.from(
      container.querySelectorAll(
        '.message-content > .tool-activity, .message-content > .run-progress',
      ),
    ).map((node) => (node.classList.contains('tool-activity') ? 'spawn' : 'progress'));
  expect(order()).toEqual(['spawn', 'progress']);
  rerender(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[
        {
          type: 'message',
          role: 'assistant',
          content: 'Done',
          runId: 'run-1',
          metadata: { toolActivity: activity, progress },
        },
      ]}
      isLoading={false}
      error=""
      isSending={false}
      activeRunId=""
      liveProgress={[]}
      liveAnswer=""
    />,
  );
  expect(order()).toEqual(['spawn', 'progress']);
});

it('renders generated artifact metadata and downloads through the encoded runtime route', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new TextEncoder().encode('audio bytes'), {
      status: 200,
      headers: { 'content-type': 'audio/wav' },
    }),
  );
  const objectUrl = vi.fn(() => 'blob:generated-audio');
  const revoke = vi.fn();
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = objectUrl;
  URL.revokeObjectURL = revoke;
  try {
    render(
      <ChatTranscript
        selected={parent}
        parent={parent}
        operator={{ name: 'Rob', avatar: 'R' }}
        isNewSession={false}
        turns={[
          {
            type: 'message',
            role: 'assistant',
            content: 'Created it.',
            metadata: {
              outputArtifacts: [
                {
                  kind: 'audio',
                  mimeType: 'audio/wav',
                  name: 'forest song.wav',
                  sizeBytes: 1536,
                  storageReference: 'generated/audio take #1.wav',
                  provenance: { provider: 'example', model: 'music-1' },
                },
              ],
            },
          },
        ]}
        isLoading={false}
        error=""
        isSending={false}
        activeRunId=""
        liveProgress={[]}
        liveAnswer=""
        attachmentAgentId="hatchet / one"
      />,
    );
    expect(screen.getByText('forest song.wav')).toBeTruthy();
    expect(screen.getByText('audio · audio/wav · 1.5 KB')).toBeTruthy();
    expect(screen.getByText('Created by example · music-1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/generated-artifacts/hatchet%20%2F%20one/generated%2Faudio%20take%20%231.wav',
    );
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(revoke).toHaveBeenCalledWith('blob:generated-audio');
  } finally {
    fetchMock.mockRestore();
    click.mockRestore();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

it('shows artifact metadata without fabricating a download when storage reference is absent', () => {
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: 'Metadata only.',
        metadata: {
          outputArtifacts: [{ kind: 'image', mimeType: 'image/png', name: 'concept.png' }],
        },
      },
    ],
    parent,
  );
  const action = screen.getByRole('button', { name: 'Download unavailable' });
  expect(action.hasAttribute('disabled')).toBe(true);
  expect(document.querySelector('.generated-artifact a')).toBeNull();
});

it('reports failed artifact downloads and allows retry', async () => {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('', { status: 404 }));
  try {
    render(
      <ChatTranscript
        selected={parent}
        parent={parent}
        operator={{ name: 'Rob', avatar: 'R' }}
        isNewSession={false}
        turns={[
          {
            type: 'message',
            role: 'assistant',
            content: 'Created it.',
            metadata: {
              outputArtifacts: [
                { kind: 'file', name: 'report.pdf', storageReference: 'generated/report.pdf' },
              ],
            },
          },
        ]}
        isLoading={false}
        error=""
        isSending={false}
        activeRunId=""
        liveProgress={[]}
        liveAnswer=""
        attachmentAgentId="hatchet"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Retry download' })).toBeTruthy(),
    );
    expect(screen.getByText('Download failed')).toBeTruthy();
  } finally {
    fetchMock.mockRestore();
  }
});

it('keeps an image visible while the send is pending, then loads the durable artifact after refresh', async () => {
  // jsdom's Blob does not implement stream(), which Node's native Response
  // requires when given a Blob body. Use bytes for the response fixture.
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new TextEncoder().encode('image bytes'), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }),
  );
  const objectUrl = vi.fn(() => 'blob:stored-image');
  const revoke = vi.fn();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = objectUrl;
  URL.revokeObjectURL = revoke;
  try {
    const pending = message('What is this?', {
      attachments: [
        { index: 0, name: 'memory.png', type: 'image/png', preview: 'data:image/png;base64,YQ==' },
      ],
    });
    const { rerender } = show([pending], parent);
    expect(screen.getByRole('img', { name: 'memory.png' }).getAttribute('src')).toBe(
      'data:image/png;base64,YQ==',
    );
    const persisted = message('What is this?', {
      attachments: [
        {
          index: 0,
          name: 'memory.png',
          type: 'image/png',
          artifactPath: 'artifacts/attachments/2026-image.png',
        },
      ],
    });
    rerender(
      <ChatTranscript
        selected={parent}
        parent={parent}
        operator={{ name: 'Rob', avatar: 'R' }}
        isNewSession={false}
        turns={[persisted]}
        isLoading={false}
        error=""
        isSending={false}
        activeRunId=""
        liveProgress={[]}
        liveAnswer=""
        attachmentAgentId="hatchet"
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'memory.png' }).getAttribute('src')).toBe(
        'blob:stored-image',
      ),
    );
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/attachments/hatchet/artifacts/attachments/2026-image.png',
    );
    rerender(
      <ChatTranscript
        selected={parent}
        parent={parent}
        operator={{ name: 'Rob', avatar: 'R' }}
        isNewSession={false}
        turns={[]}
        isLoading={false}
        error=""
        isSending={false}
        activeRunId=""
        liveProgress={[]}
        liveAnswer=""
      />,
    );
    expect(revoke).toHaveBeenCalledWith('blob:stored-image');
  } finally {
    fetchMock.mockRestore();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

it('keeps filename fallback for non-images and inaccessible images', async () => {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('', { status: 404 }));
  try {
    show(
      [
        message('Files', {
          attachments: [
            {
              name: 'notes.txt',
              type: 'text/plain',
              artifactPath: 'artifacts/attachments/notes.txt',
            },
            {
              name: 'expired.png',
              type: 'image/png',
              artifactPath: 'artifacts/attachments/expired.png',
            },
          ],
        }),
      ],
      parent,
    );
    await waitFor(() => expect(screen.getByText('expired.png')).toBeTruthy());
    expect(screen.getByText('notes.txt')).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'expired.png' })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    fetchMock.mockRestore();
  }
});

it('renders empty Forge attachment turns after completion and refresh, with authenticated download', async () => {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () =>
        new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } }),
    );
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:forge');
  URL.revokeObjectURL = vi.fn();
  try {
    const attached = message('', {
      attachments: [
        {
          name: 'Forge image.png',
          type: 'image/png',
          artifactPath: 'artifacts/attachments/forge image.png',
        },
      ],
    });
    const props = {
      selected: parent,
      parent,
      operator: { name: 'Rob', avatar: 'R' },
      isNewSession: false,
      isLoading: false,
      error: '',
      activeRunId: '',
      liveProgress: [],
      liveAnswer: '',
      attachmentAgentId: 'hatchet',
    };
    const { rerender } = render(<ChatTranscript {...props} turns={[]} isSending />);
    rerender(
      <ChatTranscript
        {...props}
        turns={[attached, { type: 'message', role: 'assistant', content: 'Done' }]}
        isSending={false}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'Forge image.png' }).getAttribute('src')).toBe(
        'blob:forge',
      ),
    );
    const attachmentCard = screen
      .getByRole('img', { name: 'Forge image.png' })
      .closest('.message-attachment-card');
    expect(attachmentCard?.classList.contains('image')).toBe(true);
    expect(attachmentCard?.closest('.message.operator')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download Forge image.png' }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/attachments/hatchet/artifacts/attachments/forge%20image.png',
    );
    rerender(<ChatTranscript {...props} turns={[{ ...attached }]} isSending={false} />);
    expect(screen.getAllByRole('img', { name: 'Forge image.png' })).toHaveLength(1);
  } finally {
    fetchMock.mockRestore();
    click.mockRestore();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

it('keeps the loaded Forge preview when transcript hydration adds activity and corrects the display name', async () => {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () =>
        new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } }),
    );
  const create = vi.fn().mockReturnValueOnce('blob:forge').mockReturnValue('blob:replacement');
  const revoke = vi.fn();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = create;
  URL.revokeObjectURL = revoke;
  try {
    const name = 'Forge image.png';
    const attachment = { name, type: 'image/png', artifactPath: 'artifacts/attachments/forge.png' };
    const turn: SessionTurn = {
      type: 'message',
      role: 'assistant',
      content: '',
      runId: 'forge-run',
      metadata: { attachments: [attachment] },
    };
    const transcript = (turns: SessionTurn[], isSending = false) => (
      <ChatTranscript
        selected={parent}
        parent={parent}
        operator={{ name: 'Rob', avatar: 'R' }}
        isNewSession={false}
        turns={turns}
        isLoading={false}
        error=""
        isSending={isSending}
        activeRunId={isSending ? 'follow-up' : ''}
        liveProgress={[]}
        liveAnswer={isSending ? 'Streaming follow-up' : ''}
      />
    );
    const { rerender, unmount } = render(transcript([turn]));
    const image = await screen.findByRole('img', { name });
    expect(image.getAttribute('src')).toBe('blob:forge');
    rerender(transcript([turn], true));
    const hydrated: SessionTurn = {
      ...turn,
      metadata: {
        attachments: [{ ...attachment }],
        toolActivity: {
          runId: 'forge-run',
          items: [{ id: 'forge', label: 'Forge', status: 'ok' }],
        },
      },
    };
    const correctedName = 'Corrected Forge image.png';
    hydrated.metadata!.attachments = [{ ...attachment, name: correctedName }];
    const followUp: SessionTurn = { type: 'message', role: 'assistant', content: 'Follow-up done' };
    rerender(transcript([hydrated, followUp]));
    expect(screen.getByText('1 runtime action')).toBeTruthy();
    expect(screen.getByRole('img', { name: correctedName })).toBe(image);
    expect(screen.getByRole('button', { name: `Download ${correctedName}` })).toBeTruthy();
    expect(image.getAttribute('src')).toBe('blob:forge');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalled();

    rerender(
      transcript([
        {
          ...hydrated,
          metadata: {
            ...hydrated.metadata,
            attachments: [{ ...attachment, artifactPath: 'artifacts/attachments/replacement.png' }],
          },
        },
        followUp,
      ]),
    );
    await waitFor(() =>
      expect(screen.getByRole('img', { name }).getAttribute('src')).toBe('blob:replacement'),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(
      '/api/attachments/hatchet/artifacts/attachments/replacement.png',
    );
    expect(revoke.mock.calls).toEqual([['blob:forge']]);
    unmount();
    expect(revoke.mock.calls).toEqual([['blob:forge'], ['blob:replacement']]);
  } finally {
    fetchMock.mockRestore();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

it('keeps the decoded Forge image and distinct message rows mounted when loading older history', async () => {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () =>
        new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } }),
    );
  const create = vi.fn().mockReturnValueOnce('blob:forge').mockReturnValue('blob:replacement');
  const revoke = vi.fn();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = create;
  URL.revokeObjectURL = revoke;
  const name = 'Forge image.png';
  const sameRun = {
    type: 'message',
    role: 'assistant',
    runId: 'shared-run',
    ts: '2026-12-09T10:00:00Z',
  };
  const recent: SessionTurn[] = [
    {
      ...sameRun,
      id: 'image',
      metadata: {
        attachments: [{ name, type: 'image/png', artifactPath: 'artifacts/attachments/forge.png' }],
      },
    },
    { ...sameRun, id: 'caption', content: 'Another delivery in the same run' },
    { ...sameRun, content: 'Legacy reply without an id' },
    { ...sameRun, content: 'Second legacy reply without an id' },
    message('Undated idless message'),
    message('Undated idless message'),
  ];
  const transcript = (turns: SessionTurn[], onLoadOlder?: () => Promise<void>) => (
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={turns}
      isLoading={false}
      error=""
      isSending={false}
      activeRunId=""
      liveProgress={[]}
      liveAnswer=""
      hasOlder={Boolean(onLoadOlder)}
      onLoadOlder={onLoadOlder}
    />
  );
  try {
    const { rerender, unmount } = render(
      transcript(recent, async () => {
        rerender(
          transcript([
            { ...message('Earlier history'), id: 'older' },
            ...recent.map((turn) => ({ ...turn })),
          ]),
        );
      }),
    );
    const image = await screen.findByRole('img', { name });
    const sameRunCaption = screen.getByText('Another delivery in the same run');
    const legacy = screen.getByText('Legacy reply without an id');
    const otherLegacy = screen.getByText('Second legacy reply without an id');
    const undated = screen.getAllByText('Undated idless message');
    expect(undated).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
    await screen.findByText('Earlier history');
    expect(screen.getByRole('img', { name })).toBe(image);
    expect(image.getAttribute('src')).toBe('blob:forge');
    expect(screen.getByText('Another delivery in the same run')).toBe(sameRunCaption);
    expect(screen.getByText('Legacy reply without an id')).toBe(legacy);
    expect(screen.getByText('Second legacy reply without an id')).toBe(otherLegacy);
    const retainedUndated = screen.getAllByText('Undated idless message');
    expect(retainedUndated).toHaveLength(2);
    retainedUndated.forEach((node, index) => expect(node).toBe(undated[index]));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalled();
    unmount();
    expect(revoke.mock.calls).toEqual([['blob:forge']]);
  } finally {
    fetchMock.mockRestore();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

it.each([
  [{ expired: true }, 'Expired'],
  [{ available: false }, 'Unavailable'],
] as const)('suppresses retrieval for %o', (state, label) => {
  const fetchMock = vi.spyOn(globalThis, 'fetch');
  try {
    const attachment = {
      name: 'scene.png',
      type: 'image/png',
      artifactPath: 'scene.png',
      preview: 'blob:old',
      ...state,
    };
    show([message('', { attachments: [attachment] })], parent);
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByLabelText('Download scene.png')).toBeNull();
    expect(screen.queryByAltText('scene.png')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});

it('still hides debug attachment turns and truly empty messages', () => {
  show(
    [
      message(''),
      message('', {
        visibility: 'debug',
        attachments: [{ name: 'secret.png', type: 'image/png' }],
      }),
    ],
    parent,
  );
  expect(screen.queryByText('secret.png')).toBeNull();
  expect(document.querySelector('.message')).toBeNull();
});

it.each([true, false])('shows errors with an empty transcript (new=%s)', (isNewSession) => {
  render(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={isNewSession}
      turns={[]}
      isLoading={false}
      error="Attachment rejected"
      isSending={false}
      activeRunId=""
      liveProgress={[]}
      liveAnswer=""
    />,
  );
  expect(screen.getByRole('alert').textContent).toBe('Attachment rejected');
});
it('attributes reloaded child assistant turns to child name and avatar', () => {
  show([{ type: 'message', role: 'assistant', content: 'Child answer' }]);
  expect(screen.getByLabelText('Child avatar')).toBeTruthy();
  expect(screen.queryByLabelText('Hatchet avatar')).toBeNull();
});
it('live Markdown blocks protocol-relative image requests until consent', () => {
  const view = show([
    { type: 'message', role: 'assistant', content: '![tracking](//external.invalid/pixel.png)' },
  ]);
  expect(view.container.querySelector('img[src="//external.invalid/pixel.png"]')).toBeNull();
  expect(screen.getByRole('button', { name: 'Load external image: tracking' })).toBeTruthy();
});

it.each([
  ['accepted', 'Waiting for runtime…'],
  ['preparing', 'Preparing response…'],
  ['dispatched', 'Model request dispatched…'],
  ['request-intent', 'Model request prepared…'],
  ['model-completed', 'Model response received; continuing…'],
] as const)('shows evidence-based %s only in an otherwise empty live row', (stage, label) => {
  const props = {
    selected: parent,
    parent,
    operator: { name: 'Rob', avatar: 'R' },
    isNewSession: false,
    turns: [],
    isLoading: false,
    error: '',
    isSending: true,
    activeRunId: 'run',
    liveProgress: [],
    liveAnswer: '',
    liveStage: stage,
  };
  const { rerender } = render(<ChatTranscript {...props} />);
  expect(screen.getByRole('status').textContent).toBe(label);
  expect(
    screen.queryByText(
      stage === 'dispatched' ? /accepted|sent to provider/i : /dispatch|sent to provider/i,
    ),
  ).toBeNull();
  rerender(<ChatTranscript {...props} liveAnswer="Visible text" />);
  expect(screen.queryByText(label)).toBeNull();
  expect(screen.getByText('Visible text')).toBeTruthy();
  rerender(
    <ChatTranscript
      {...props}
      liveProgress={[
        { id: 'thought', ts: '2026-10-09T00:00:00Z', text: 'Visible thought', status: 'streaming' },
      ]}
    />,
  );
  expect(screen.queryByText(label)).toBeNull();
  expect(screen.getByText('Visible thought')).toBeTruthy();
  rerender(
    <ChatTranscript
      {...props}
      activeToolActivity={{
        runId: 'run',
        status: 'running',
        items: [{ id: 'tool', label: 'Actual tool', status: 'pending' }],
      }}
    />,
  );
  expect(screen.queryByText(label)).toBeNull();
  expect(screen.getAllByText('Actual tool')).toBeTruthy();
  rerender(
    <ChatTranscript
      {...props}
      turns={[{ type: 'message', role: 'assistant', runId: 'run', content: 'Final only' }]}
    />,
  );
  expect(screen.queryByText(label)).toBeNull();
  expect(screen.getByText('Final only')).toBeTruthy();
});

it('renders accepted chat-visible user events once and hides lifecycle and canonical projections', () => {
  show([
    { type: 'event', role: 'user', content: 'Steer this run', metadata: { visibility: 'chat' } },
    { type: 'message', role: 'user', content: 'Steer this run', metadata: { visibility: 'debug' } },
    {
      type: 'event',
      role: 'system',
      content: 'Delivered lifecycle',
      metadata: { visibility: 'chat' },
    },
  ]);
  expect(screen.getAllByText('Steer this run')).toHaveLength(1);
  expect(screen.queryByText('Delivered lifecycle')).toBeNull();
});

it('keeps steering at submission time exactly once across delivery, later turns and recovery', async () => {
  const { reconcileSteeringTurns } = await import('./chatTurnReconciliation');
  const input = {
    id: 'steer',
    status: 'pending' as const,
    message: 'Wait I believe you',
    createdAt: '2026-10-10T10:27:00Z',
  };
  const later: SessionTurn[] = [
    { type: 'message', role: 'user', content: 'Later question', ts: '2026-10-10T10:28:00Z' },
    { type: 'message', role: 'assistant', content: 'Later answer', ts: '2026-10-10T10:29:00Z' },
  ];
  const original: SessionTurn = {
    type: 'event',
    role: 'user',
    content: input.message,
    ts: input.createdAt,
    metadata: {
      visibility: 'chat',
      steering: { id: input.id, status: 'pending', createdAt: input.createdAt },
    },
  };
  const delivery: SessionTurn = {
    type: 'event',
    role: null,
    content: 'User steering delivered.',
    ts: '2026-10-10T10:30:00Z',
    metadata: { steering: { id: input.id, status: 'delivered' } },
  };
  const view = show(reconcileSteeringTurns(later, [input]), parent);
  const check = () => {
    expect(screen.getAllByText(input.message)).toHaveLength(1);
    const text = view.container.textContent!;
    expect(text.indexOf(input.message)).toBeLessThan(text.indexOf('Later question'));
    expect(text.indexOf('Later question')).toBeLessThan(text.indexOf('Later answer'));
    expect(screen.queryByText(delivery.content!)).toBeNull();
  };
  check();
  const update = (turns: SessionTurn[]) =>
    view.rerender(
      <ChatTranscript
        selected={parent}
        parent={parent}
        operator={{ name: 'Rob', avatar: 'R' }}
        isNewSession={false}
        turns={turns}
        isLoading={false}
        error=""
        isSending={false}
        activeRunId=""
        liveProgress={[]}
        liveAnswer=""
      />,
    );
  update(
    reconcileSteeringTurns([original, ...later, delivery], [{ ...input, status: 'delivered' }]),
  );
  check();
  expect(view.container.textContent).toContain('DELIVERED TO RUN');
  // Reload has no in-memory overlay; lifecycle evidence must still update the
  // one original chat-visible entry, not produce another user message.
  update(reconcileSteeringTurns([original, ...later, delivery], []));
  check();
  expect(view.container.textContent).toContain('DELIVERED TO RUN');
  update(reconcileSteeringTurns([original, original, ...later, delivery], [input, input]));
  check();
  expect(view.container.textContent).toContain('DELIVERED TO RUN');
});

it.each(['Hatchet', 'Smatchet'])(
  'keeps %s name and avatar through pending, live and saved delegation',
  (name) => {
    const owner = {
      ...parent,
      id: name.toLowerCase(),
      name,
      avatar: `https://example.invalid/${name}.png`,
    };
    const metadata = {
      kind: 'subagent-delegated-task',
      parentAgentId: owner.id,
      subagentId: child.id,
    };
    const props = {
      selected: child,
      parent: owner,
      operator: { name: 'Rob', avatar: 'R' },
      isNewSession: true,
      isLoading: false,
      error: '',
      activeRunId: 'child-run',
      liveProgress: [],
      liveAnswer: '',
      runtimeUserMessage: 'Inspect hierarchy',
      runtimeUserMessageMetadata: metadata,
    };
    const view = render(<ChatTranscript {...props} turns={[]} isSending={false} />);
    const check = () => {
      expect(screen.getAllByLabelText(`${name} avatar`)).toHaveLength(1);
      expect(
        screen.getByLabelText(`${name} avatar`).querySelector('img')?.getAttribute('src'),
      ).toBe(owner.avatar);
      expect(screen.getAllByText('Inspect hierarchy')).toHaveLength(1);
      expect(screen.queryByLabelText('Rob avatar')).toBeNull();
    };
    check();
    view.rerender(<ChatTranscript {...props} turns={[]} isSending />);
    check();
    view.rerender(
      <ChatTranscript
        {...props}
        turns={[{ ...message('Inspect hierarchy', metadata), runId: 'child-run' }]}
        isSending={false}
      />,
    );
    check();
    view.rerender(
      <ChatTranscript
        {...props}
        isNewSession={false}
        runtimeUserMessage=""
        turns={[
          { ...message('Inspect hierarchy', metadata), runId: 'child-run' },
          message('Actual operator followup'),
        ]}
        isSending={false}
      />,
    );
    expect(screen.getAllByLabelText('Rob avatar')).toHaveLength(1);
    expect(screen.getByText('Actual operator followup')).toBeTruthy();
  },
);

it('does not hide pending delegation behind identical text from a different run', () => {
  render(
    <ChatTranscript
      selected={child}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[{ ...message('Same request'), runId: 'operator-run' }]}
      isLoading={false}
      error=""
      isSending
      activeRunId="child-run"
      liveProgress={[]}
      liveAnswer=""
      runtimeUserMessage="Same request"
      runtimeUserMessageMetadata={{ kind: 'subagent-delegated-task', parentAgentId: parent.id }}
    />,
  );
  expect(screen.getAllByText('Same request')).toHaveLength(2);
  expect(screen.getByLabelText('Rob avatar')).toBeTruthy();
  expect(screen.getByLabelText('Hatchet avatar')).toBeTruthy();
});

it('keeps runtime operator followups in child sessions attributed to the operator', () => {
  render(
    <ChatTranscript
      selected={child}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[]}
      isLoading={false}
      error=""
      isSending
      activeRunId="operator-run"
      liveProgress={[]}
      liveAnswer=""
      runtimeUserMessage="Actual operator request"
    />,
  );
  expect(screen.getByLabelText('Rob avatar')).toBeTruthy();
  expect(screen.queryByLabelText('Hatchet avatar')).toBeNull();
});

it('renders exact projected MCP and skill names live and after saving', () => {
  const activity = {
    runId: 'r',
    items: [
      {
        id: 'm',
        label: 'MCP · Goblin-DevTools · take_snapshot',
        detail: 'Goblin-DevTools · take_snapshot',
        status: 'ok' as const,
      },
      {
        id: 's',
        label: 'Load skill · react-review',
        detail: 'react-review · v2',
        status: 'pending' as const,
      },
    ],
  };
  const props = {
    selected: parent,
    parent,
    operator: { name: 'Rob', avatar: 'R' },
    isNewSession: false,
    isLoading: false,
    error: '',
    liveProgress: [],
    liveAnswer: '',
  };
  const { container, rerender } = render(
    <ChatTranscript
      {...props}
      turns={[]}
      isSending
      activeRunId="r"
      activeToolActivity={activity}
    />,
  );
  expect(container.querySelector('.tool-activity summary')?.textContent).toContain(
    'Load skill · react-review',
  );
  expect(screen.getByText('MCP · Goblin-DevTools · take_snapshot')).toBeTruthy();
  rerender(
    <ChatTranscript
      {...props}
      turns={[
        {
          role: 'assistant',
          type: 'message',
          content: 'Done',
          runId: 'r',
          metadata: { toolActivity: activity },
        },
      ]}
      isSending={false}
      activeRunId=""
    />,
  );
  expect(screen.getByText('MCP · Goblin-DevTools · take_snapshot')).toBeTruthy();
  expect(screen.getByText('Load skill · react-review')).toBeTruthy();
});

it.each(['CI', '', undefined])(
  'attributes saved workflow input (%s) to GitHub, not the operator or delegated parent',
  (workflow) => {
    show([
      message('Workflow completed', {
        source: 'workflow-event',
        completionEvent: { workflow },
        parentAgentId: 'hatchet',
      }),
      message('Operator followup'),
    ]);
    expect(screen.getByLabelText(`GitHub · ${workflow || 'workflow event'} avatar`)).toBeTruthy();
    expect(screen.queryByLabelText('Hatchet avatar')).toBeNull();
    expect(screen.getAllByLabelText('Rob avatar')).toHaveLength(1);
  },
);

it.each(['Release', undefined])(
  'attributes live workflow input (%s) to GitHub without requiring saved turns',
  (workflow) => {
    render(
      <ChatTranscript
        selected={parent}
        parent={parent}
        operator={{ name: 'Rob', avatar: 'R' }}
        isNewSession={false}
        turns={[]}
        isLoading={false}
        error=""
        isSending
        activeRunId="workflow-run"
        liveProgress={[]}
        liveAnswer=""
        runtimeUserMessage="Workflow completed"
        runtimeUserMessageMetadata={{ source: 'workflow-event', completionEvent: { workflow } }}
      />,
    );
    expect(screen.getByLabelText(`GitHub · ${workflow || 'workflow event'} avatar`)).toBeTruthy();
    expect(screen.queryByLabelText('Rob avatar')).toBeNull();
  },
);

it('shows compaction status even alongside existing activity', () => {
  render(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[]}
      isLoading={false}
      error=""
      isSending
      activeRunId="run"
      activeToolActivity={{
        runId: 'run',
        items: [{ id: 'tool', label: 'Earlier action', status: 'ok' }],
      }}
      liveProgress={[]}
      liveAnswer=""
      liveStage="compacting"
    />,
  );
  expect(screen.getByRole('status').textContent).toBe('Compacting context…');
  expect(screen.getAllByText('Earlier action').length).toBeGreaterThan(0);
});

it('shows compact acknowledgement and receipt while retaining other command filtering', () => {
  show(
    [
      message('/compact'),
      { type: 'message', role: 'assistant', content: 'Context compacted.' },
      message('/help'),
    ],
    parent,
  );
  expect(screen.getByText('/compact')).toBeTruthy();
  expect(screen.getByText('Context compacted.')).toBeTruthy();
  expect(screen.queryByText('/help')).toBeNull();
});

it('keeps a genuine partial alongside a structured upstream card and copy button', () => {
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: 'The true partial answer',
        metadata: {
          chatResultVersion: 2,
          terminalStatus: 'failed',
          modelFailure: {
            origin: 'upstream',
            code: 'provider_http_429',
            retryable: true,
            status: 429,
          },
        },
      },
    ],
    parent,
  );
  expect(screen.getByRole('alert').textContent).toContain('HTTP 429');
  expect(screen.getByRole('alert').textContent).toContain('Model provider error');
  expect(screen.getByText('The true partial answer')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Copy Hatchet message/ })).toBeTruthy();
});

it('shows empty persisted failures, projected legacy errors and distinct cancellation without text parsing', () => {
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: '',
        metadata: {
          chatResultVersion: 2,
          terminalStatus: 'failed',
          modelFailure: { origin: 'burrow', code: 'model_result_invalid', retryable: false },
        },
      },
      {
        type: 'message',
        role: 'assistant',
        content: '',
        metadata: {
          chatResultVersion: 2,
          terminalStatus: 'failed',
          modelFailure: { origin: 'unknown', code: 'model_failure_unknown', retryable: false },
        },
      },
      {
        type: 'message',
        role: 'assistant',
        content: '',
        metadata: { chatResultVersion: 2, terminalStatus: 'cancelled' },
      },
    ],
    parent,
  );
  expect(screen.getAllByRole('alert')).toHaveLength(3);
  expect(screen.getByText('The runtime received an invalid model result.')).toBeTruthy();
  expect(screen.getByText('Run cancelled')).toBeTruthy();
  expect(screen.queryByText('The upstream model is being stupid.')).toBeNull();
});

it('renders a literal marker response as ordinary successful assistant text', () => {
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: '[model_error: literal from model]',
        metadata: { chatResultVersion: 2, terminalStatus: 'completed' },
      },
    ],
    parent,
  );
  expect(screen.getByText('[model_error: literal from model]')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.querySelector('.model-error-card')).toBeNull();
});

it('does not display a second live assistant after an empty persisted terminal', () => {
  render(
    <ChatTranscript
      selected={parent}
      parent={parent}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={[
        {
          type: 'message',
          role: 'assistant',
          runId: 'settled-run',
          content: '',
          metadata: { chatResultVersion: 2, terminalStatus: 'failed' },
        },
      ]}
      isLoading={false}
      error=""
      isSending={true}
      activeRunId="settled-run"
      liveProgress={[]}
      liveAnswer=""
    />,
  );
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(document.querySelector('.live-assistant-turn')).toBeNull();
});

it('does not turn an unknown failure origin into a confident upstream or local diagnosis', () => {
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: '',
        metadata: {
          chatResultVersion: 2,
          terminalStatus: 'failed',
          modelFailure: { origin: 'unknown', code: 'model_failure_unknown', retryable: false },
        },
      },
    ],
    parent,
  );
  expect(screen.getByText('Run failed')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).not.toContain('not an upstream');
  expect(screen.getByRole('alert').textContent).not.toContain('The chat is fine');
});

it('renders a Menagerie resident portrait in native chat turns', () => {
  const avatar = 'data:image/webp;base64,cmVzaWRlbnQ=';
  const resident = {
    ...parent,
    id: 'gerald',
    name: 'Gerald',
    avatar,
    subagents: [],
    modAgent: { ownerModId: 'burrow-menagerie', capabilities: {}, visibility: { agents: true } },
  };
  show([{ type: 'message', role: 'assistant', content: 'Eight arms ready.' }], resident);
  expect(screen.getByLabelText('Gerald avatar').querySelector('img')?.getAttribute('src')).toBe(
    avatar,
  );
});

it('offers older loading inline and disables duplicate requests while loading', () => {
  const load = vi.fn(async () => {});
  const props = {
    selected: parent,
    parent,
    operator: { name: 'Rob', avatar: 'R' },
    isNewSession: false,
    turns: [message('Newest')],
    isLoading: false,
    error: '',
    isSending: false,
    activeRunId: '',
    liveProgress: [],
    liveAnswer: '',
    hasOlder: true,
    onLoadOlder: load,
  };
  const view = render(<ChatTranscript {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
  expect(load).toHaveBeenCalledTimes(1);
  view.rerender(<ChatTranscript {...props} isLoadingOlder />);
  expect(
    (screen.getByRole('button', { name: 'Loading older messages…' }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

it.each(['', 'A genuine partial answer'])(
  'displays actual provider prose and copies error details with content %s',
  async (content) => {
    const copied: string[] = [];
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn(() => {
        copied.push(document.querySelector<HTMLTextAreaElement>('body > textarea')?.value ?? '');
        return true;
      }),
    });
    show(
      [
        {
          type: 'message',
          role: 'assistant',
          content,
          metadata: {
            chatResultVersion: 2,
            terminalStatus: 'failed',
            modelFailure: {
              origin: 'upstream',
              code: 'provider_http_429',
              status: 429,
              retryable: true,
              message: 'The usage limit has been reached',
            },
            modelRecovery: { version: 1, retryCount: 2, requests: [{ state: 'exhausted' }] },
          },
        },
      ],
      parent,
    );
    expect(screen.getByRole('alert').textContent).toContain('The usage limit has been reached');
    expect(screen.getByRole('alert').textContent).not.toContain('requests (HTTP 429)');
    const copy = screen.getByRole('button', { name: /Copy Hatchet message/ });
    expect(copy.className).toBe('copy-message');
    fireEvent.click(copy);
    await waitFor(() => expect(copy.textContent).toContain('Copied'));
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain('The usage limit has been reached');
    expect(copied[0]).toContain('HTTP status: 429');
    expect(copied[0]).toContain('Recovery 1: exhausted');
    if (content) expect(copied[0]).toContain(content);
  },
);

it('renders provider prose literally, never as executable markup', () => {
  const prose = '<script>alert(1)</script> **limit reached**';
  const { container } = show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: '',
        metadata: {
          chatResultVersion: 2,
          terminalStatus: 'failed',
          modelFailure: {
            origin: 'upstream',
            code: 'provider_http_400',
            status: 400,
            retryable: false,
            message: prose,
          },
        },
      },
    ],
    parent,
  );
  expect(screen.getByText(prose)).toBeTruthy();
  expect(container.querySelector('script')).toBeNull();
});

it('renders ordered readable context blocks, closed technical disclosures, and existing code copy without raw HTML', async () => {
  const writeText = vi.fn(async () => {});
  const secureContext = window.isSecureContext;
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const { container } = show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: 'Readable fallback',
        metadata: {
          kind: 'context-command-report',
          contextReport: {
            version: 1,
            blocks: [
              { title: '', markdown: '# Context report\n\n**Source:** saved portrait · 12 KB' },
              { title: '1. system — instructions', markdown: 'System text\n\n- One\n- Two' },
              { title: '2. user — operator', markdown: 'User text <script>alert(1)</script>' },
              { title: 'Tool schemas', markdown: 'Technical schema', collapsed: true },
              {
                title: 'Raw provider request (redacted)',
                markdown: '```json\n{"messages": []}\n```',
                collapsed: true,
              },
            ],
          },
        },
      },
    ],
    parent,
  );
  expect(screen.queryByText('Readable fallback')).toBeNull();
  expect([...container.querySelectorAll('h3')].map((n) => n.textContent)).toEqual([
    '1. system — instructions',
    '2. user — operator',
  ]);
  expect(container.querySelectorAll('li')).toHaveLength(2);
  const details = [...container.querySelectorAll('details')];
  expect(details).toHaveLength(2);
  expect(details.every((node) => !node.open)).toBe(true);
  expect(container.querySelector('script')).toBeNull();
  fireEvent.click(screen.getByText('Raw provider request (redacted)'));
  expect(details[1].open).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Copy code block' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('{"messages": []}'));
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: secureContext });
});

it.each([
  { contextReport: { version: 1, blocks: [{ title: '', markdown: 'Untrusted report' }] } },
  { kind: 'context-command-report', contextReport: { version: 2, blocks: [] } },
])('preserves normal Markdown fallback for unmarked or malformed metadata: %j', (metadata) => {
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: '**Readable fallback**',
        metadata: metadata as never,
      },
    ],
    parent,
  );
  expect(screen.getByText('Readable fallback').tagName).toBe('STRONG');
  expect(screen.queryByText('Untrusted report')).toBeNull();
});

it('allows a context report with an empty fallback but never replaces operator messages', () => {
  const contextReport = {
    version: 1 as const,
    blocks: [{ title: '', markdown: 'Report without fallback' }],
  };
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: '',
        metadata: { kind: 'context-command-report', contextReport },
      },
      {
        type: 'message',
        role: 'user',
        content: 'Operator message',
        metadata: { kind: 'context-command-report', contextReport },
      },
    ],
    parent,
  );
  expect(screen.getAllByText('Report without fallback')).toHaveLength(1);
  expect(screen.getByText('Operator message')).toBeTruthy();
});

it('offers jump to latest only away from the bottom and resumes following after a jump', () => {
  const props = {
    selected: parent,
    parent,
    operator: { name: 'King', avatar: 'K' },
    isNewSession: false,
    turns: [message('History')],
    isLoading: false,
    error: '',
    isSending: true,
    activeRunId: 'run',
    liveProgress: [],
    liveAnswer: '',
  };
  const view = render(<ChatTranscript {...props} />);
  const scroller = view.container.querySelector('.chat-messages') as HTMLDivElement;
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, value: 1200 },
    clientHeight: { configurable: true, value: 400 },
  });
  expect(scroller.dataset.followLatest).toBe('true');
  scroller.scrollTop = 800;
  fireEvent.scroll(scroller);
  expect(screen.queryByRole('button', { name: 'Jump to latest message' })).toBeNull();
  scroller.scrollTop = 200;
  fireEvent.scroll(scroller);
  const jump = screen.getByRole('button', { name: 'Jump to latest message' });
  expect(jump.getAttribute('type')).toBe('button');
  expect(scroller.contains(jump)).toBe(false);
  expect(scroller.dataset.followLatest).toBe('false');
  view.rerender(<ChatTranscript {...props} liveAnswer="New streamed content" />);
  expect(scroller.scrollTop).toBe(200);
  fireEvent.click(jump);
  expect(scroller.scrollTop).toBe(1200);
  expect(scroller.dataset.followLatest).toBe('true');
  expect(screen.queryByRole('button', { name: 'Jump to latest message' })).toBeNull();
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1400 });
  view.rerender(<ChatTranscript {...props} liveAnswer="More streamed content" />);
  expect(scroller.scrollTop).toBe(1400);
});

it('hides jump to latest when manually returning near the bottom and never shows it for a short chat', () => {
  const view = show([message('A short chat')], parent);
  const scroller = view.container.querySelector('.chat-messages') as HTMLDivElement;
  expect(screen.queryByRole('button', { name: 'Jump to latest message' })).toBeNull();
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, value: 1200 },
    clientHeight: { configurable: true, value: 400 },
  });
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);
  expect(screen.getByRole('button', { name: 'Jump to latest message' })).toBeTruthy();
  scroller.scrollTop = 780;
  fireEvent.scroll(scroller);
  expect(screen.queryByRole('button', { name: 'Jump to latest message' })).toBeNull();
});

const a2aSender: Agent = {
  ...parent,
  id: 'smatchet',
  resourceId: 'runtime-smatchet',
  name: 'Smatchet',
  avatar: '/portraits/smatchet.png',
};
function showA2A(senderId: string | undefined, agents: Agent[], selected: Agent = parent) {
  return render(
    <ChatTranscript
      selected={selected}
      parent={parent}
      agents={agents}
      operator={{ name: 'Rob', avatar: '/portraits/operator.png' }}
      isNewSession={false}
      turns={[
        {
          type: 'message',
          role: 'agent',
          content: 'An A2A visit',
          metadata: { fromAgentId: senderId, fromAgentName: 'Smatchet', toAgentId: selected.id },
        },
        { type: 'message', role: 'assistant', content: 'A reply' },
        message('Operator followup'),
      ]}
      isLoading={false}
      error=""
      isSending={false}
      activeRunId=""
      liveProgress={[]}
      liveAnswer=""
    />,
  );
}
it.each(['smatchet', 'runtime-smatchet'])(
  'resolves A2A sender portrait by registry identity %s',
  (id) => {
    const { container } = showA2A(id, [a2aSender]);
    const avatar = screen.getByLabelText('Smatchet → hatchet avatar');
    expect(avatar.querySelector('img')?.getAttribute('src')).toBe(a2aSender.avatar);
    expect(avatar.closest('article')?.classList.contains('operator')).toBe(true);
    expect(screen.getByLabelText('Hatchet avatar').textContent).toBe('H');
    expect(screen.getByLabelText('Rob avatar').querySelector('img')?.getAttribute('src')).toBe(
      '/portraits/operator.png',
    );
    expect(container.querySelectorAll('article.message')).toHaveLength(3);
  },
);
it.each([
  { id: 'unknown', agents: [a2aSender] },
  { id: undefined, agents: [a2aSender] },
  { id: 'smatchet', agents: [{ ...a2aSender, avatar: '' }] },
  { id: 'smatchet', agents: [{ ...a2aSender, avatar: '   ' }] },
])('keeps initials when the A2A sender or portrait is unavailable: %j', ({ id, agents }) => {
  showA2A(id, agents);
  const avatar = screen.getByLabelText('Smatchet → hatchet avatar');
  expect(avatar.querySelector('img')).toBeNull();
  expect(avatar.textContent).toBe('S');
});
it('does not resolve an unknown sender by a matching display name', () => {
  showA2A('other-agent', [a2aSender]);
  expect(screen.getByLabelText('Smatchet → hatchet avatar').querySelector('img')).toBeNull();
});
it.each(['smatchet', 'runtime-smatchet'])(
  'preserves the current sender portrait and message side for %s',
  (id) => {
    showA2A(id, [], a2aSender);
    const avatar = screen.getByLabelText('Smatchet → smatchet avatar');
    expect(avatar.querySelector('img')?.getAttribute('src')).toBe(a2aSender.avatar);
    expect(avatar.closest('article')?.classList.contains('agent')).toBe(true);
  },
);
it('resolves a parent A2A portrait without a registry', () => {
  const selected = { ...a2aSender, id: 'kerning', name: 'Kerning' };
  showA2A('hatchet', [], selected);
  expect(screen.getByLabelText('Smatchet → kerning avatar').textContent).toBe('H');
});

it('renders actual projected mod names live and after saving without changing the activity layout', () => {
  const activity = projectChatActivity(
    {
      ok: true,
      runs: [
        {
          runId: 'mod-run',
          agentId: parent.id,
          sessionId: 'default',
          status: 'running',
          progress: [
            {
              type: 'tool.started',
              data: { tool: 'mod_agent_tool', modToolName: 'notebook', activityId: 'mod-1' },
            },
          ],
        },
      ],
    },
    { agentId: parent.id, sessionId: 'default', isChildSession: false, hadRuns: false, now: 0 },
  ).runtimeRun!.toolActivity!;
  const props = {
    selected: parent,
    parent,
    operator: { name: 'Rob', avatar: 'R' },
    isNewSession: false,
    isLoading: false,
    error: '',
    liveProgress: [],
    liveAnswer: '',
  };
  const { container, rerender } = render(
    <ChatTranscript
      {...props}
      turns={[]}
      isSending
      activeRunId="mod-run"
      activeToolActivity={activity}
    />,
  );
  expect(container.querySelector('.tool-activity summary strong')?.textContent).toBe('notebook');
  expect(container.querySelector('.tool-activity-list strong')?.textContent).toBe('notebook');
  rerender(
    <ChatTranscript
      {...props}
      isSending={false}
      activeRunId=""
      turns={[
        {
          role: 'assistant',
          type: 'message',
          content: 'Done',
          runId: 'mod-run',
          metadata: {
            toolActivity: {
              ...activity,
              status: 'ok',
              items: (activity.items ?? []).map((item) => ({ ...item, status: 'ok' })),
            },
          },
        },
      ]}
    />,
  );
  expect(container.querySelector('.tool-activity summary strong')?.textContent).toBe(
    '1 runtime action',
  );
  expect(container.querySelector('.tool-activity-list strong')?.textContent).toBe('notebook');
  expect(container.textContent).not.toContain('mod_agent_tool');
});

it('uses the same explicit mod identity in A2A activity', () => {
  const { container } = render(
    <A2AActivityCard
      selectedName="Hatchet"
      activity={{
        id: 'a2a-mod',
        status: 'running',
        recipient: { agentId: 'kerning' },
        progress: [
          {
            type: 'tool.completed',
            data: {
              tool: 'mod_agent_tool',
              modToolName: 'notebook',
              ok: false,
              output: 'private-payload',
              detail: 'private-payload',
            },
          },
        ],
      }}
    />,
  );
  expect(container.querySelector('.tool-activity-list strong')?.textContent).toBe('notebook');
  expect(container.querySelector('.tool-dot.error')).toBeTruthy();
  expect(container.textContent).not.toContain('private-payload');
});

it('renders the sanitized tool failure as text beside its target after reload', () => {
  const props = {
    selected: parent,
    parent,
    operator: { name: 'Rob', avatar: 'R' },
    isNewSession: false,
    isLoading: false,
    error: '',
    liveProgress: [],
    liveAnswer: '',
    isSending: false,
    activeRunId: '',
  };
  render(
    <ChatTranscript
      {...props}
      turns={[
        {
          type: 'message',
          role: 'assistant',
          content: 'Done',
          metadata: {
            toolActivity: {
              items: [
                {
                  id: 'failed',
                  label: 'Read file',
                  detail: 'app.ts',
                  errorDetail: 'Permission denied <script> [REDACTED]',
                  status: 'error',
                },
              ],
            },
          },
        },
      ]}
    />,
  );
  expect(screen.getByText('app.ts')).toBeTruthy();
  expect(screen.getByText('Permission denied <script> [REDACTED]')).toBeTruthy();
  expect(document.querySelector('.tool-activity script')).toBeNull();
});

it('keeps Minion tool rows in one expandable card across polls and shows the waiting phase separately', () => {
  const runId = 'minion-run';
  const sessionId = child.stream;
  const toolEvent = (type: string, activityId: string, tool: string, ok?: boolean) => ({
    type,
    runId,
    sessionId,
    data: { activityId, tool, ok },
  });
  const read = toolEvent('tool.started', 'read-1', 'files_read');
  const readDone = toolEvent('tool.completed', 'read-1', 'files_read', true);
  const check = toolEvent('tool.started', 'check-1', 'shell_exec');
  const checkDone = toolEvent('tool.completed', 'check-1', 'shell_exec', false);
  const view = (progress: (typeof read)[], waiting = false) => {
    const projected = projectChatActivity(
      {
        ok: true,
        runs: [],
        subagents: [
          {
            id: child.id,
            agentId: parent.id,
            sessionId,
            runId,
            status: 'running',
            purpose: 'Review the layout',
            progress,
            activity: waiting
              ? { kind: 'model', label: 'Waiting for model continuation' }
              : { kind: 'tool', tool: 'shell_exec' },
          },
        ],
      },
      { agentId: parent.id, sessionId, isChildSession: true, hadRuns: true, now: 0 },
    );
    return (
      <ChatTranscript
        selected={child}
        parent={parent}
        operator={{ name: 'Rob', avatar: 'R' }}
        isNewSession={false}
        turns={[]}
        isLoading={false}
        error=""
        isSending
        activeRunId={runId}
        liveProgress={[]}
        liveAnswer=""
        runtimeUserMessage={projected.runtimeRun?.latestUserMessage}
        activeToolActivity={projected.runtimeRun?.toolActivity}
        runtimeChildActivities={projected.childActivities}
      />
    );
  };
  const { container, rerender } = render(view([read]));
  const card = container.querySelector<HTMLDetailsElement>('details.tool-activity')!;
  card.open = true;
  expect(card.querySelectorAll('.tool-dot.pending')).toHaveLength(1);
  rerender(view([read, readDone, readDone, check]));
  expect(card.querySelectorAll('.tool-dot.ok')).toHaveLength(1);
  expect(card.querySelectorAll('.tool-dot.pending')).toHaveLength(1);
  rerender(
    view(
      [
        read,
        readDone,
        check,
        checkDone,
        { ...read, sessionId: 'other', data: { ...read.data, activityId: 'other' } },
      ],
      true,
    ),
  );
  expect(container.querySelectorAll('details.tool-activity')).toHaveLength(1);
  expect(container.querySelector('details.tool-activity')).toBe(card);
  expect(card.open).toBe(true);
  expect(card.querySelector('summary')?.textContent).toContain('Waiting for model continuation');
  expect(
    Array.from(card.querySelectorAll('.tool-activity-item strong'), (row) => row.textContent),
  ).toEqual(['files read', 'shell exec']);
  expect(card.querySelectorAll('.tool-dot.error')).toHaveLength(1);
});

it('waits for the matching visible local submission before showing the live reply', () => {
  const prompt: SessionTurn = {
    type: 'message',
    role: 'user',
    runId: 'local-run',
    content: 'Where did he go?',
  };
  const prior = { ...prompt, runId: 'prior-run' };
  const props = {
    selected: parent,
    parent,
    operator: { name: 'Rob', avatar: 'R' },
    isNewSession: false,
    isLoading: false,
    error: '',
    isSending: true,
    activeRunId: 'local-run',
    submittedMessage: 'Where did he go?',
    liveProgress: [],
    liveAnswer: '',
    liveStage: 'dispatched' as const,
  };
  const { rerender } = render(<ChatTranscript {...props} turns={[prior]} />);
  expect(screen.queryByRole('status')).toBeNull();
  rerender(<ChatTranscript {...props} turns={[prior]} liveAnswer="Live answer" />);
  expect(screen.queryByText('Live answer')).toBeNull();
  rerender(<ChatTranscript {...props} turns={[prior, prompt]} />);
  const currentPrompt = screen.getAllByText('Where did he go?')[1];
  expect(currentPrompt.compareDocumentPosition(screen.getByRole('status'))).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  rerender(<ChatTranscript {...props} turns={[prior, prompt]} liveAnswer="Live answer" />);
  expect(screen.getByText('Live answer')).toBeTruthy();

  const bubble = screen.getByText('Live answer').closest('.message-bubble');
  const final = { ...prompt, role: 'assistant' as const, content: 'Live answer' };
  for (const row of [final, { ...final, id: 'saved-answer' }]) {
    rerender(<ChatTranscript {...props} isSending={false} turns={[prior, prompt, row]} />);
    expect(screen.getByText('Live answer').closest('.message-bubble')).toBe(bubble);
  }

  // Attachment-only sends still have an operator turn. Hidden commands and
  // background runs don't require one.
  rerender(<ChatTranscript {...props} turns={[]} submittedMessage="" />);
  expect(screen.queryByRole('status')).toBeNull();
  rerender(
    <ChatTranscript
      {...props}
      submittedMessage=""
      turns={[
        {
          ...prompt,
          content: '',
          metadata: { attachments: [{ name: 'map.txt', type: 'text/plain' }] },
        },
      ]}
    />,
  );
  expect(screen.getByRole('status').textContent).toBe('Model request dispatched…');
  rerender(<ChatTranscript {...props} turns={[]} submittedMessage="/context full" />);
  expect(screen.getByRole('status')).toBeTruthy();
  rerender(<ChatTranscript {...props} turns={[]} submittedMessage="/compact" />);
  expect(screen.queryByRole('status')).toBeNull();
  rerender(<ChatTranscript {...props} turns={[]} submittedMessage={undefined} />);
  expect(screen.getByRole('status')).toBeTruthy();
});

it('keeps saved follow-through outcomes visible without an answer or a tool receipt', () => {
  const { container } = show(
    [
      {
        type: 'message',
        role: 'assistant',
        metadata: {
          workflowFollowThrough: {
            subagents: [
              {
                id: 'check',
                agentId: parent.id,
                status: 'incomplete',
                label: 'Check package',
                result: { ok: false, summary: 'Runner unavailable.' },
              },
              {
                id: 'unfinished',
                agentId: parent.id,
                status: 'running',
                label: 'Not a recorded outcome',
              },
              { id: 'foreign', agentId: 'other', status: 'completed', label: 'Other agent' },
            ],
          },
        },
      },
    ],
    parent,
  );
  const details = container.querySelector<HTMLDetailsElement>('details.tool-activity')!;
  expect(details.open).toBe(false);
  expect(details.querySelector('summary')?.textContent).toContain('1 Minion result');
  expect(details.textContent).not.toMatch(/0 runtime actions|Waiting for the first tool call/);
  details.open = true;
  expect(screen.getByRole('list', { name: 'Follow-up Minions' })).toBeTruthy();
  expect(screen.getByText('Check package')).toBeTruthy();
  expect(screen.getByText('Incomplete')).toBeTruthy();
  expect(screen.getByText('Runner unavailable.')).toBeTruthy();
  expect(screen.queryByText('Not a recorded outcome')).toBeNull();
  expect(screen.queryByText('Other agent')).toBeNull();
});

it.each(['finishedByWorkflowWait', 'finishedByGroupReply'])(
  'renders retained progress for %s without inventing an empty final-answer bubble',
  (runId) => {
    const { container } = show(
      [
        {
          type: 'message',
          role: 'assistant',
          content: '',
          runId,
          metadata: {
            chatResultVersion: 2,
            terminalStatus: 'completed',
            progress: {
              status: 'complete',
              items: [
                {
                  id: `${runId}:thought:2`,
                  text: 'Visible completed progress',
                  ts: '2026-12-07T03:00:02Z',
                  modelCall: 2,
                  status: 'complete',
                },
              ],
            },
          },
        },
      ],
      parent,
    );
    expect(screen.getByText('Visible completed progress')).toBeTruthy();
    expect(screen.getByText('Model call 2')).toBeTruthy();
    expect(container.querySelectorAll('.run-progress')).toHaveLength(1);
    expect(container.querySelector('.final-answer')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

it('keeps completed empty assistant rows hidden when there is no renderable progress', () => {
  const { container } = show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: '',
        metadata: {
          chatResultVersion: 2,
          terminalStatus: 'completed',
          progress: { status: 'complete', items: [] },
        },
      },
    ],
    parent,
  );
  expect(container.querySelector('.run-progress')).toBeNull();
  expect(container.querySelector('.final-answer')).toBeNull();
  expect(screen.queryByLabelText('Hatchet avatar')).toBeNull();
});
it('folds tall prompts and older replies without truncating message content', () => {
  class Measure {
    observe(node: Element) {
      if (node.matches('.message-text')) this.callback([{ contentRect: { height: 600 } }]);
    }
    disconnect() {}
    constructor(private callback: (entries: unknown[]) => void) {}
  }
  vi.stubGlobal('ResizeObserver', Measure);
  const styles = vi
    .spyOn(window, 'getComputedStyle')
    .mockReturnValue({ lineHeight: '24px' } as CSSStyleDeclaration);
  try {
    show(
      ['assistant', 'user', 'assistant'].map(
        (role, i) =>
          ({
            type: 'message',
            role,
            content: 'Full message ' + i,
            ts: '2026-12-15',
          }) as SessionTurn,
      ),
      parent,
    );
    const buttons = screen.getAllByText('Show more');
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    expect(buttons[0].getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByText('Show less'));
    expect(buttons[0].getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Full message 2').closest('.message-preview')).toBeNull();
  } finally {
    styles.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('hydrates the live peer by entry ID without impersonating or hiding an operator', () => {
  const content = 'Review the interface';
  const run = {
    agentId: parent.id,
    sessionId: 'default',
    runId: 'nested',
    status: 'running',
    source: 'a2a',
    a2a: { senderAgentId: 'peer', inboundEntryId: 'incoming' },
    latestUserMessage: content,
  };
  const { runtimeRun } = projectChatActivity(
    { ok: true, runs: [run], subagents: [] },
    { agentId: parent.id, sessionId: 'default', isChildSession: false, hadRuns: true, now: 0 },
  );
  const saved = {
    type: 'message',
    role: 'agent',
    id: 'incoming',
    runId: 'sender',
    content,
    metadata: { fromAgentId: 'peer', fromAgentName: 'Peer' },
  };
  const view = (turns: React.ComponentProps<typeof ChatTranscript>['turns']) => (
    <ChatTranscript
      selected={parent}
      parent={parent}
      agents={[{ ...parent, id: 'peer', name: 'Peer' }]}
      operator={{ name: 'Rob', avatar: 'R' }}
      isNewSession={false}
      turns={turns}
      isLoading={!turns.length}
      error=""
      isSending
      activeRunId="nested"
      liveProgress={[]}
      liveAnswer=""
      runtimeUserMessage={runtimeRun?.latestUserMessage}
      runtimeUserMessageMetadata={runtimeRun?.userMessageMetadata}
    />
  );
  const { container, rerender } = render(view([]));
  const check = (count: number) => {
    expect(container.textContent?.split(content)).toHaveLength(count + 1);
    expect(container.textContent).toContain('PEER →');
  };
  check(1);
  expect(container.textContent).not.toContain('ROB');
  rerender(view([{ ...saved, id: 'older' }]));
  check(2);
  rerender(view([saved]));
  check(1);
  expect(container.textContent).not.toContain('ROB');
  rerender(view([saved, { type: 'message', role: 'user', content, runId: 'nested' }]));
  check(2);
  expect(container.textContent).toContain('ROB');
});

it('attributes external turns by exact owner, not session, message text or operator profile', () => {
  const mods = [{ modId: 'example', name: 'Project Manager' }];
  const turns = [
    message('Review this', { source: 'mod/external', externalTurn: { ownerModId: 'example' } }),
    message('Archived request', { externalTurn: { ownerModId: 'removed-mod' } }),
    message('mod/external: example'),
  ];
  const run = {
    agentId: parent.id,
    sessionId: 'default',
    runId: 'live',
    source: 'mod/external',
    status: 'running',
    latestUserMessage: 'Next item',
  };
  const { runtimeRun } = projectChatActivity(
    { ok: true, runs: [run] },
    {
      agentId: parent.id,
      sessionId: 'default',
      isChildSession: false,
      hadRuns: false,
      now: Date.now(),
    },
  );
  render(
    <ModDirectoryContext.Provider value={mods}>
      <ChatTranscript
        selected={parent}
        parent={parent}
        operator={{ name: 'Rob', avatar: '/rob.png' }}
        isNewSession={false}
        turns={turns}
        isLoading={false}
        error=""
        isSending
        activeRunId="live"
        liveProgress={[]}
        liveAnswer=""
        runtimeUserMessage={run.latestUserMessage}
        runtimeUserMessageMetadata={runtimeRun?.userMessageMetadata}
      />
    </ModDirectoryContext.Provider>,
  );
  expect(screen.getByLabelText('Project Manager avatar').textContent).toBe('PM');
  expect(screen.getByLabelText('removed-mod avatar').textContent).toBe('RM');
  expect(screen.getByLabelText('Mod avatar').querySelector('img')).toBeNull();
  expect(screen.getByLabelText('Rob avatar').querySelector('img')?.getAttribute('src')).toBe(
    '/rob.png',
  );
  expect(formatConversationCopy(turns, { mods, operatorName: 'Rob' }).match(/^(.*?) —/gm)).toEqual([
    'Project Manager —',
    'removed-mod —',
    'Rob —',
  ]);
  expect(archiveTurnText(turns[0], 'Agent', new Map(), 'Rob', undefined, false, mods)).toContain(
    'Project Manager',
  );
});
it('shows the provider reason and final account handoff failure without replacing partial text', () => {
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: 'Partial reply',
        metadata: {
          chatResultVersion: 2,
          terminalStatus: 'failed',
          modelFailure: {
            origin: 'upstream',
            code: 'provider_http_429',
            status: 429,
            retryable: true,
            message: 'Usage limit reached.',
          },
          modelRecovery: {
            version: 1,
            retryCount: 0,
            requests: [
              {
                state: 'blocked',
                failover: { code: 'provider_pool_replay_incomplete_history', action: 'blocked' },
              },
            ],
          },
        },
      },
    ],
    parent,
  );
  expect(screen.getByText('Partial reply')).toBeTruthy();
  const card = screen.getByRole('alert').textContent;
  expect(card).toContain('HTTP 429');
  expect(card).toContain('Usage limit reached.');
  expect(card).toContain('could not verify that the tool history was complete');
});
it('does not duplicate an explanation supplied as answer text', () => {
  show(
    [
      {
        type: 'message',
        role: 'assistant',
        content: 'Time budget exhausted.',
        metadata: { chatResultVersion: 2, terminalStatus: 'failed' },
      },
    ],
    parent,
  );
  expect(screen.getByText('Time budget exhausted.')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});
