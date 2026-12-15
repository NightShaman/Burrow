import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../app/types';
import { Chat, ChatModelSelector } from './ChatPage';

const agent: Agent = {
  id: 'smatchet',
  name: 'Smatchet',
  avatar: 'S',
  activity: 'idle',
  context: null,
  provider: 'test',
  model: 'test-model',
  effort: 'off',
  temperature: 0.2,
  workspace: '',
  files: [],
  subagents: [],
};

const googleProvider = {
  id: 'google-connection',
  provider: 'Google',
  apiType: 'google-generative-language',
  url: '',
  apiKey: '',
  models: ['models/a-embed', 'models/b-chat'],
  connectionModels: [
    { id: 'models/a-embed', supportedGenerationMethods: ['embedContent'] },
    { id: 'models/b-chat', supportedGenerationMethods: ['generateContent'] },
  ],
};

describe('Chat provider selection', () => {
  const props: Parameters<typeof ChatModelSelector>[0] = {
    selected: agent,
    savedProviders: [googleProvider],
    updateAgent: vi.fn(),
    sessions: [],
    sessionId: 'default',
    onSessionChange: vi.fn(),
    onNewSession: vi.fn(),
    onNewNamedSession: vi.fn(),
    onCreateGroup: vi.fn(),
  };

  it('pins the first eligible Google model when changing only the provider', () => {
    const updateAgent = vi.fn();
    render(<ChatModelSelector {...props} updateAgent={updateAgent} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Provider' }), {
      target: { value: googleProvider.id },
    });
    expect(updateAgent).toHaveBeenCalledExactlyOnceWith({
      provider: 'Google',
      modelConnectionId: googleProvider.id,
      model: 'models/b-chat',
      effort: 'off',
      thinkingMode: null,
    });
  });

  it.each([
    ['medium', undefined],
    ['high', ['low']],
  ])('shows an unlisted generic effort (%s) without offering or rewriting it', (effort, levels) => {
    const updateAgent = vi.fn();
    render(
      <ChatModelSelector
        {...props}
        selected={{ ...agent, effort }}
        savedProviders={[
          {
            id: 'generic',
            provider: agent.provider,
            apiType: 'openai-chat-completions',
            url: '',
            apiKey: '',
            models: [agent.model],
            modelEfforts: levels ? { [agent.model]: levels } : undefined,
          },
        ]}
        updateAgent={updateAgent}
      />,
    );
    const picker = screen.getByRole('combobox', { name: 'Effort' }) as HTMLSelectElement;
    expect(picker.value).toBe(effort);
    expect(picker.selectedOptions[0].text).toBe(`${effort} (not listed)`);
    expect(
      Array.from(picker.options)
        .filter((option) => !option.disabled)
        .map((option) => option.value),
    ).toEqual(['off', ...(levels ?? [])]);
    expect(updateAgent).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { value: 'off' } });
    expect(updateAgent).toHaveBeenCalledExactlyOnceWith({ effort: 'off' });
  });

  it('keeps a saved unsupported Google model visible and blocked without rewriting it', () => {
    const updateAgent = vi.fn();
    const onSelectionBlockedChange = vi.fn();
    render(
      <ChatModelSelector
        {...props}
        selected={{
          ...agent,
          provider: 'Google',
          modelConnectionId: googleProvider.id,
          model: 'models/a-embed',
        }}
        updateAgent={updateAgent}
        onSelectionBlockedChange={onSelectionBlockedChange}
      />,
    );
    const picker = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
    expect(picker.value).toBe('models/a-embed');
    expect(picker.selectedOptions[0].text).toBe('Unavailable · models/a-embed');
    expect(within(picker).getByRole('option', { name: 'models/b-chat' })).toBeTruthy();
    expect(onSelectionBlockedChange).toHaveBeenLastCalledWith(true);
    expect(updateAgent).not.toHaveBeenCalled();
  });
});

function renderChat(overrides: Partial<Parameters<typeof Chat>[0]> = {}) {
  const setDraft = vi.fn();
  const onSend = vi.fn((_draft?: string, accepted?: () => void) => accepted?.());
  const props: Parameters<typeof Chat>[0] = {
    selected: agent,
    parent: agent,
    operator: { name: 'Rob', avatar: 'R' },
    draft: '',
    setDraft,
    attached: [],
    onAttach: vi.fn(),
    onRemoveAttachment: vi.fn(),
    isNewSession: false,
    turns: [],
    isLoading: false,
    error: '',
    isSending: false,
    activeRunId: '',
    liveProgress: [],
    liveAnswer: '',
    onSend,
    onCancel: vi.fn(),
    selectedAgentId: agent.id,
    resourceAgentId: agent.id,
    sessionId: 'default',
    ...overrides,
  };
  return { ...render(<Chat {...props} />), props, setDraft, onSend };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Minion owning-session banner', () => {
  const child = {
    id: 'child',
    name: 'Discovery check observer',
    avatar: 'C',
    activity: '',
    context: null,
    stream: 'child',
    depth: 1,
  };
  it('keeps the session at the end of the existing attachment line', () => {
    renderChat({
      selected: { ...child, rootSessionId: 'UI review', parentSessionId: 'UI review' },
      sessionId: 'child',
      turns: [{ type: 'message', role: 'assistant', content: 'Result' }],
    });
    expect(screen.getByText('Workspace remains attached to Smatchet · UI review').tagName).toBe(
      'SMALL',
    );
    expect(screen.getByText('Minion stream')).toBeTruthy();
    expect(screen.getByText('Discovery check observer')).toBeTruthy();
  });

  it('loads the parent peer label using the parent resource identity without downloading a transcript', async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL) =>
        new Response(
          JSON.stringify(
            String(input) === '/api/sessions?agentId=parent-resource'
              ? { sessions: [{ id: 'a2a-cipher', label: 'A2A - Cipher' }] }
              : { generation: 1, inputs: [] },
          ),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      renderChat({
        parent: { ...agent, resourceId: 'parent-resource' },
        selected: { ...child, rootSessionId: 'a2a-cipher' },
        sessionId: 'child',
        turns: [{ type: 'message', role: 'assistant', content: 'Result' }],
      });
      expect(
        await screen.findByText('Workspace remains attached to Smatchet · A2A - Cipher'),
      ).toBeTruthy();
      const paths = fetchMock.mock.calls.map(([input]) => String(input));
      expect(paths).toContain('/api/sessions?agentId=parent-resource');
      expect(paths.some((path) => path.startsWith('/api/sessions/a2a-cipher'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the recorded direct parent for a legacy first-level minion', () => {
    renderChat({
      selected: { ...child, parentSessionId: 'default' },
      sessionId: 'child',
      turns: [{ type: 'message', role: 'assistant', content: 'Result' }],
    });
    expect(screen.getByText('Workspace remains attached to Smatchet · default')).toBeTruthy();
  });

  it('does not invent a session name for missing nested ancestry or use the child id', () => {
    renderChat({
      selected: { ...child, depth: 2, parentSessionId: 'another-minion' },
      sessionId: 'child',
      turns: [{ type: 'message', role: 'assistant', content: 'Result' }],
    });
    expect(screen.getByText('Workspace remains attached to Smatchet').textContent).toBe(
      'Workspace remains attached to Smatchet',
    );
    expect(
      screen.queryByText(/Workspace remains attached to.*(?:child|another-minion)/),
    ).toBeNull();
  });

  it('uses the same friendly Switchboard session label as the picker without changing routing ids', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      const body =
        path === '/api/mods'
          ? { mods: [{ id: 'burrow-switchboard', status: 'loaded' }] }
          : path === '/api/mods/burrow-switchboard/bootstrap'
            ? {
                connections: [
                  {
                    id: 'default',
                    mappings: [{ chatId: '-1001', topicId: null, chatTitle: 'Kingdom Trouble' }],
                  },
                ],
              }
            : { generation: 1, inputs: [] };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = renderChat({
        selected: { ...child, rootSessionId: 'telegram:-1001:root' },
        sessionId: 'child',
        turns: [{ type: 'message', role: 'assistant', content: 'Result' }],
      });
      expect(
        await screen.findByText(
          'Workspace remains attached to Smatchet · Telegram · Kingdom Trouble',
        ),
      ).toBeTruthy();
      result.rerender(
        <Chat {...result.props} selected={{ ...child, rootSessionId: 'Different session' }} />,
      );
      expect(
        screen.getByText('Workspace remains attached to Smatchet · Different session'),
      ).toBeTruthy();
      expect(
        screen.queryByText('Workspace remains attached to Smatchet · Telegram · Kingdom Trouble'),
      ).toBeNull();
      expect(child.stream).toBe('child');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Chat session picker', () => {
  it('orders session controls from actions through routing to the picker', () => {
    render(
      <ChatModelSelector
        selected={agent}
        savedProviders={[]}
        updateAgent={vi.fn()}
        sessions={[{ id: 'default' }]}
        sessionId="default"
        onSessionChange={vi.fn()}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
      />,
    );

    const controls = screen.getByRole('combobox', { name: 'Session' }).closest('.session-controls');
    expect(
      Array.from(controls?.children ?? []).map((element) =>
        element instanceof HTMLButtonElement
          ? element.textContent
          : element.querySelector('input, select')?.id,
      ),
    ).toEqual([
      'Group Chat',
      'New session',
      'Reset Session',
      'chat-a2a-in-default',
      'chat-session',
    ]);
    expect(screen.getByRole('combobox', { name: 'Session' }).closest('label')?.className).toBe(
      'session-selector-control',
    );
  });

  it('allows new chats and session switching during an active run while keeping reset locked', () => {
    const onSessionChange = vi.fn();
    const props = {
      selected: agent,
      savedProviders: [],
      updateAgent: vi.fn(),
      sessions: [{ id: 'default' }, { id: 'Issues' }],
      sessionId: 'default',
      onSessionChange,
      onNewSession: vi.fn(),
      onNewNamedSession: vi.fn(),
      onCreateGroup: vi.fn(),
      locked: true,
    };
    const { rerender } = render(<ChatModelSelector {...props} />);
    const picker = screen.getByRole('combobox', { name: 'Session' });
    expect(picker).toHaveProperty('disabled', false);
    fireEvent.change(picker, { target: { value: 'Issues' } });
    expect(onSessionChange).toHaveBeenLastCalledWith('Issues');
    rerender(<ChatModelSelector {...props} sessionId="Issues" />);
    fireEvent.change(picker, { target: { value: 'default' } });
    expect(onSessionChange).toHaveBeenLastCalledWith('default');
    expect(screen.getByRole('button', { name: 'Reset Session' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'New session' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: 'Group Chat' })).toHaveProperty('disabled', false);
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    fireEvent.click(screen.getByRole('button', { name: 'Group Chat' }));
    expect(props.onNewNamedSession).toHaveBeenCalledOnce();
    expect(props.onCreateGroup).toHaveBeenCalledOnce();
  });

  it('excludes group and artifact sessions even when the API omits classification metadata', () => {
    const sessions = [
      { id: 'default' },
      { id: 'Issues' },
      { id: 'group-group-34d69c4b-2848-4b5b-a76a-8b0262a9a9be' },
      { id: 'artifact-smoke-image-1790371247' },
      { id: 'artifact-foundry-tts-1790372961-bf1b91cc' },
    ];
    const provider = {
      id: 'provider',
      provider: 'test',
      apiType: 'openai',
      url: '',
      apiKey: '',
      models: ['test-model'],
    };
    const onSessionChange = vi.fn();

    render(
      <ChatModelSelector
        selected={agent}
        savedProviders={[provider]}
        updateAgent={vi.fn()}
        sessions={sessions}
        sessionId="default"
        onSessionChange={onSessionChange}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
      />,
    );

    const picker = screen.getByRole('combobox', { name: 'Session' });
    expect(Array.from((picker as HTMLSelectElement).options).map((option) => option.value)).toEqual(
      ['default', 'Issues'],
    );
  });

  it('renders resolved Telegram labels while preserving raw routing values and titles', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ mods: [{ id: 'burrow-switchboard', status: 'loaded' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            connections: [
              {
                id: 'default',
                name: 'Telegram',
                mappings: [{ chatId: '-1001', topicId: null, chatTitle: 'Kingdom Trouble' }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const onSessionChange = vi.fn();
    render(
      <ChatModelSelector
        selected={agent}
        savedProviders={[]}
        updateAgent={vi.fn()}
        sessions={[{ id: 'default' }, { id: 'telegram:-1001:root' }]}
        sessionId="telegram:-1001:root"
        onSessionChange={onSessionChange}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
      />,
    );

    const option = await screen.findByRole('option', { name: 'Telegram · Kingdom Trouble' });
    expect(option).toHaveProperty('value', 'telegram:-1001:root');
    expect(option.getAttribute('title')).toBe('telegram:-1001:root');
    fireEvent.change(screen.getByRole('combobox', { name: 'Session' }), {
      target: { value: 'default' },
    });
    expect(onSessionChange).toHaveBeenCalledWith('default');
  });

  it('renders Discord labels and thread titles while keeping raw option values and routing', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ mods: [{ id: 'burrow-switchboard', status: 'loaded' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            connections: [
              {
                id: 'guild',
                transportType: 'discord',
                mappings: [{ channelId: '123', chatTitle: 'Town Hall' }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const onSessionChange = vi.fn();
    render(
      <ChatModelSelector
        selected={agent}
        savedProviders={[]}
        updateAgent={vi.fn()}
        sessions={[{ id: 'discord:guild:123' }, { id: 'discord:guild:unknown' }]}
        sessionId="discord:guild:123"
        onSessionChange={onSessionChange}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
      />,
    );
    const option = await screen.findByRole('option', { name: 'Discord · Town Hall' });
    expect(option).toHaveProperty('value', 'discord:guild:123');
    expect(option.getAttribute('title')).toBe('discord:guild:123');
    expect(screen.getByRole('option', { name: 'discord:guild:unknown' })).toHaveProperty(
      'value',
      'discord:guild:unknown',
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Session' }), {
      target: { value: 'discord:guild:unknown' },
    });
    expect(onSessionChange).toHaveBeenCalledWith('discord:guild:unknown');
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/api/mods',
      '/api/mods/burrow-switchboard/bootstrap',
    ]);
  });

  it('defaults A2A routing to the default session and persists only the routing preference', () => {
    const provider = {
      id: 'provider',
      provider: 'test',
      apiType: 'openai',
      url: '',
      apiKey: '',
      models: ['test-model'],
    };
    const updateAgent = vi.fn();
    const onSessionChange = vi.fn();

    const configuredAgent = {
      ...agent,
      contextConfig: {
        a2aInDefault: true,
        personality: 'stale',
        tools: ['stale-tool'],
        skills: ['stale-skill'],
      },
    };
    render(
      <ChatModelSelector
        selected={configuredAgent}
        savedProviders={[provider]}
        updateAgent={updateAgent}
        sessions={[{ id: 'default' }]}
        sessionId="default"
        onSessionChange={onSessionChange}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
        locked
      />,
    );

    const toggle = screen.getByRole('switch', { name: 'A2A in default' });
    expect(toggle).toHaveProperty('checked', true);
    expect(toggle).toHaveProperty('disabled', false);
    fireEvent.click(toggle);
    expect(updateAgent).toHaveBeenCalledWith({ contextConfig: { a2aInDefault: false } });
    expect(onSessionChange).not.toHaveBeenCalled();
  });

  it('does not invent an inbox when A2A routing is separate', () => {
    const provider = {
      id: 'provider',
      provider: 'test',
      apiType: 'openai',
      url: '',
      apiKey: '',
      models: ['test-model'],
    };
    const separateAgent = { ...agent, contextConfig: { a2aInDefault: false } };

    render(
      <ChatModelSelector
        selected={separateAgent}
        savedProviders={[provider]}
        updateAgent={vi.fn()}
        sessions={[{ id: 'default' }]}
        sessionId="default"
        onSessionChange={vi.fn()}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
      />,
    );

    const picker = screen.getByRole('combobox', { name: 'Session' }) as HTMLSelectElement;
    expect(Array.from(picker.options).map((option) => [option.value, option.text])).toEqual([
      ['default', 'default'],
    ]);
    expect(screen.getByRole('switch', { name: 'A2A in default' })).toHaveProperty('checked', false);
  });

  it('retains the selected legacy inbox when routing is toggled back on before metadata arrives', () => {
    const props: Parameters<typeof ChatModelSelector>[0] = {
      selected: { ...agent, contextConfig: { a2aInDefault: false } },
      savedProviders: [],
      updateAgent: vi.fn(),
      sessions: [{ id: 'default' }],
      sessionId: 'a2a',
      onSessionChange: vi.fn(),
      onNewSession: vi.fn(),
      onNewNamedSession: vi.fn(),
      onCreateGroup: vi.fn(),
    };
    const { rerender } = render(<ChatModelSelector {...props} />);
    const picker = screen.getByRole('combobox', { name: 'Session' }) as HTMLSelectElement;
    expect(picker.value).toBe('a2a');
    fireEvent.click(screen.getByRole('switch', { name: 'A2A in default' }));
    expect(props.updateAgent).toHaveBeenCalledWith({ contextConfig: { a2aInDefault: true } });
    rerender(
      <ChatModelSelector
        {...props}
        selected={{ ...agent, contextConfig: { a2aInDefault: true } }}
      />,
    );
    expect(picker.value).toBe('a2a');
    expect(picker.selectedOptions[0].text).toBe('A2A');
    expect(props.onSessionChange).not.toHaveBeenCalled();
  });

  it('displays stored peer labels while selecting exact canonical addresses', () => {
    const onSessionChange = vi.fn();
    render(
      <ChatModelSelector
        selected={agent}
        savedProviders={[]}
        updateAgent={vi.fn()}
        sessions={[
          { id: 'default' },
          { id: 'a2a-cipher', label: 'A2A - Cipher', a2aPeerAgentId: 'cipher' },
          { id: 'a2a-hatchet', label: 'A2A - Hatchet' },
        ]}
        sessionId="default"
        onSessionChange={onSessionChange}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
      />,
    );
    const picker = screen.getByRole('combobox', { name: 'Session' }) as HTMLSelectElement;
    expect(Array.from(picker.options).map((option) => [option.value, option.text])).toEqual([
      ['default', 'default'],
      ['a2a-cipher', 'A2A - Cipher'],
      ['a2a-hatchet', 'A2A - Hatchet'],
    ]);
    for (const value of ['a2a-cipher', 'a2a-hatchet']) {
      fireEvent.change(picker, { target: { value } });
      expect(onSessionChange).toHaveBeenLastCalledWith(value);
    }
  });

  it('keeps identical peer display names as separate canonical options', () => {
    const onSessionChange = vi.fn();
    render(
      <ChatModelSelector
        selected={agent}
        savedProviders={[]}
        updateAgent={vi.fn()}
        sessions={[
          { id: 'a2a-one', label: 'A2A - Same' },
          { id: 'a2a-two', label: 'A2A - Same' },
        ]}
        sessionId="a2a-one"
        onSessionChange={onSessionChange}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
      />,
    );
    const picker = screen.getByRole('combobox', { name: 'Session' }) as HTMLSelectElement;
    expect(Array.from(picker.options).map((option) => option.value)).toEqual([
      'a2a-one',
      'a2a-two',
    ]);
    fireEvent.change(picker, { target: { value: 'a2a-two' } });
    expect(onSessionChange).toHaveBeenCalledWith('a2a-two');
  });

  it('retains any current session while its metadata is unavailable', () => {
    render(
      <ChatModelSelector
        selected={agent}
        savedProviders={[]}
        updateAgent={vi.fn()}
        sessions={[{ id: 'default' }]}
        sessionId="pending-session"
        onSessionChange={vi.fn()}
        onNewSession={vi.fn()}
        onNewNamedSession={vi.fn()}
        onCreateGroup={vi.fn()}
      />,
    );
    expect(screen.getByRole('combobox', { name: 'Session' })).toHaveProperty(
      'value',
      'pending-session',
    );
  });

  it.each([false, true])(
    'uses only exact lowercase a2a as inbox identity (stored=%s)',
    (stored) => {
      const onSessionChange = vi.fn();
      render(
        <ChatModelSelector
          selected={{ ...agent, contextConfig: { a2aInDefault: false } }}
          savedProviders={[]}
          updateAgent={vi.fn()}
          sessions={[
            { id: 'default' },
            { id: 'A2A' },
            { id: 'A2a' },
            ...(stored ? [{ id: 'a2a' }] : []),
          ]}
          sessionId="default"
          onSessionChange={onSessionChange}
          onNewSession={vi.fn()}
          onNewNamedSession={vi.fn()}
          onCreateGroup={vi.fn()}
        />,
      );
      const picker = screen.getByRole('combobox', { name: 'Session' }) as HTMLSelectElement;
      expect(Array.from(picker.options).map((option) => [option.value, option.text])).toEqual([
        ['default', 'default'],
        ['A2A', 'A2A'],
        ['A2a', 'A2a'],
        ...(stored ? [['a2a', 'A2A']] : []),
      ]);
      for (const value of ['A2A', 'A2a', ...(stored ? ['a2a'] : [])]) {
        fireEvent.change(picker, { target: { value } });
        expect(onSessionChange).toHaveBeenLastCalledWith(value);
      }
    },
  );
});

describe('Chat composer draft ownership', () => {
  it('keeps typing local and debounces durable draft updates', () => {
    vi.useFakeTimers();
    const { setDraft } = renderChat();
    const composer = screen.getByRole('textbox', { name: 'Message' });

    fireEvent.change(composer, { target: { value: 'Typing stays responsive' } });

    expect((composer as HTMLTextAreaElement).value).toBe('Typing stays responsive');
    expect(setDraft).not.toHaveBeenCalled();
    vi.advanceTimersByTime(249);
    expect(setDraft).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(setDraft).toHaveBeenCalledWith('Typing stays responsive');
  });

  it('does not replace active typing with a delayed persistence echo', () => {
    vi.useFakeTimers();
    const { props, rerender, setDraft } = renderChat();
    const composer = screen.getByRole('textbox', { name: 'Message' });

    fireEvent.change(composer, { target: { value: 'super' } });
    vi.advanceTimersByTime(250);
    expect(setDraft).toHaveBeenCalledWith('super');

    fireEvent.change(composer, { target: { value: 'super fast' } });
    rerender(<Chat {...props} draft="super" />);

    expect((composer as HTMLTextAreaElement).value).toBe('super fast');
  });

  it('hydrates the correct draft when the conversation changes', () => {
    const { props, rerender } = renderChat({ draft: 'First conversation' });
    const composer = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(composer, { target: { value: 'Unsaved first conversation edit' } });

    rerender(<Chat {...props} sessionId="another-session" draft="Second conversation" />);

    expect((composer as HTMLTextAreaElement).value).toBe('Second conversation');
  });

  it('flushes the latest draft when leaving the chat', () => {
    vi.useFakeTimers();
    const { setDraft, unmount } = renderChat();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Keep this when I come back' },
    });

    unmount();

    expect(setDraft).toHaveBeenCalledWith('Keep this when I come back');
  });

  it('sends the latest local value before the persistence debounce', () => {
    vi.useFakeTimers();
    const { onSend } = renderChat();
    const composer = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(composer, { target: { value: 'Send this now' } });

    fireEvent.keyDown(composer, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledWith('Send this now', expect.any(Function));
    expect((composer as HTMLTextAreaElement).value).toBe('');
  });
});

describe('FE-014 submission acceptance', () => {
  it('keeps the draft editable but blocks steering until the backend publishes readiness', () => {
    renderChat({
      draft: 'Wait for durable steering',
      isSending: true,
      steeringReady: false,
      activeRunId: 'run',
    });
    const input = screen.getByRole('textbox', { name: 'Message' });
    expect((input as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Queue next' })).toHaveProperty('disabled', true);
    expect((screen.getByRole('option', { name: 'Steer' }) as HTMLOptionElement).disabled).toBe(
      true,
    );
    expect(screen.getByRole('button', { name: 'Stop response' })).toBeTruthy();
    fireEvent.change(input, { target: { value: 'Still editable' } });
    expect(input).toHaveProperty('value', 'Still editable');
  });

  it.each([true, false])('retains blocked draft (running=%s)', (running) => {
    const onCancel = vi.fn();
    const { onSend } = renderChat({
      draft: running ? 'Next message' : '   ',
      isSending: running,
      onCancel,
    });
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect((input as HTMLTextAreaElement).value).toBe(running ? 'Next message' : '   ');
    if (running) {
      fireEvent.click(screen.getByRole('button', { name: 'Stop response' }));
      expect(onCancel).toHaveBeenCalledTimes(1);
    } else
      expect(
        (screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled,
      ).toBe(true);
  });

  it('retains rejected text and persisted draft', () => {
    const onSend = vi.fn();
    const { setDraft } = renderChat({ draft: 'Unavailable selection', onSend });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith('Unavailable selection', expect.any(Function));
    expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe(
      'Unavailable selection',
    );
    expect(setDraft).not.toHaveBeenCalledWith('');
  });

  it('clears accepted draft immediately, not the next draft on completion', async () => {
    let complete!: () => void;
    const completion = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const onSend = vi.fn((_draft?: string, accepted?: () => void) => {
      accepted?.();
      return completion;
    });
    const { setDraft } = renderChat({ draft: 'Accepted message', onSend });
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect((input as HTMLTextAreaElement).value).toBe('');
    expect(setDraft).toHaveBeenCalledWith('');
    fireEvent.change(input, { target: { value: 'Next draft' } });
    complete();
    await completion;
    expect((input as HTMLTextAreaElement).value).toBe('Next draft');
  });

  it('retains Shift+Enter and IME guards', () => {
    const { onSend } = renderChat({ draft: 'Composition' });
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
  });
});

it.each(['Session load failed', 'Attachment rejected', 'Run failed', 'Reset failed'])(
  'FE016 composed Chat exposes empty transcript error: %s',
  (error) => {
    const { onSend } = renderChat({ error, turns: [], draft: '' });
    expect(screen.getByText(error)).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  },
);

import { useChatRun } from './useChatRun';
import { streamChat } from './chatStream';
vi.mock('./chatStream', () => ({ streamChat: vi.fn() }));
it.each(['agent', 'session'])(
  'FE014 composed run/page retains unavailable %s draft and makes zero stream calls',
  (missing) => {
    vi.mocked(streamChat).mockClear();
    const setDraft = vi.fn();
    function Fixture() {
      const session = {
        attached: [],
        clearAttachment: vi.fn(),
        sessionId: missing === 'session' ? '' : 'default',
        draft: 'Keep this draft',
        setDraft,
        clearError: vi.fn(),
        reportError: vi.fn(),
        leaveNewSessionForMessage: vi.fn(),
        appendTurn: vi.fn(),
        appendTransientTurn: vi.fn(),
        storeToolActivity: vi.fn(),
        toolActivityForRun: vi.fn(),
        clearRunState: vi.fn(),
        refreshSessions: vi.fn().mockResolvedValue(undefined),
        refreshConversation: vi.fn().mockResolvedValue(undefined),
      };
      const run = useChatRun({
        selectedAgentId: missing === 'agent' ? '' : agent.id,
        selected: undefined,
        savedProviders: [],
        session,
        setAgentActivity: vi.fn(),
      });
      return (
        <Chat
          selected={agent}
          parent={agent}
          operator={{ name: 'Rob', avatar: 'R' }}
          draft={session.draft}
          setDraft={setDraft}
          attached={[]}
          onAttach={vi.fn()}
          onRemoveAttachment={vi.fn()}
          isNewSession={false}
          turns={[]}
          isLoading={false}
          error=""
          isSending={Boolean(run.activeRunForSelection)}
          activeRunId=""
          liveProgress={[]}
          liveAnswer=""
          onSend={run.sendMessage}
          onCancel={vi.fn()}
          selectedAgentId={agent.id}
          resourceAgentId={agent.id}
          sessionId={session.sessionId}
        />
      );
    }
    render(<Fixture />);
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(streamChat).not.toHaveBeenCalled();
    expect(input).toHaveProperty('value', 'Keep this draft');
    expect(setDraft).not.toHaveBeenCalledWith('');
  },
);

it('audit: clears the mounted composer after successful same-session reset', () => {
  const { props, rerender } = renderChat({ draft: 'Text from before reset' });
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveProperty(
    'value',
    'Text from before reset',
  );
  // App.startNewSession clears parent draft after resetSession, which keeps sessionId.
  rerender(<Chat {...props} draft="" isNewSession={true} composerResetGeneration={1} turns={[]} />);
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveProperty('value', '');
});

it('clears repeated same-session reset generations and never flushes old text afterward', () => {
  vi.useFakeTimers();
  const { props, rerender, setDraft, unmount } = renderChat({
    draft: 'old',
    isNewSession: true,
    composerResetGeneration: 1,
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
    target: { value: 'typed before second reset' },
  });
  rerender(<Chat {...props} draft="" composerResetGeneration={2} />);
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveProperty('value', '');
  vi.advanceTimersByTime(300);
  unmount();
  expect(setDraft).not.toHaveBeenCalledWith('typed before second reset');
});

it('resolves resident provider by connection ID, never the first entry, and retains unavailable model', () => {
  const providers = [
    { id: 'google', provider: 'Google', models: ['gemini'] },
    { id: 'lb', provider: 'OpenAI All', models: ['gpt-6-luna'] },
  ] as import('../../app/types').SavedProvider[];
  const resident = {
    ...agent,
    provider: '',
    modelConnectionId: 'lb',
    model: 'gpt-6-luna',
    modAgent: { ownerModId: 'menagerie' },
  } as Agent;
  const blocked = vi.fn();
  const props = {
    selected: resident,
    savedProviders: providers,
    updateAgent: vi.fn(),
    sessions: [],
    sessionId: 'default',
    onSessionChange: vi.fn(),
    onNewSession: vi.fn(),
    onNewNamedSession: vi.fn(),
    onCreateGroup: vi.fn(),
    onSelectionBlockedChange: blocked,
  };
  const view = render(<ChatModelSelector {...props} />);
  expect((screen.getByLabelText('Provider') as HTMLSelectElement).value).toBe('lb');
  expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('gpt-6-luna');
  view.rerender(<ChatModelSelector {...props} savedProviders={[providers[0]]} />);
  expect((screen.getByLabelText('Provider') as HTMLSelectElement).value).toBe('');
  expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('gpt-6-luna');
  expect(blocked).toHaveBeenLastCalledWith(true);
});

it('shows a dismissible error without replacing theatrical terminal cards', () => {
  const dismiss = vi.fn();
  renderChat({
    error: 'The resident request failed. Your draft is preserved.',
    onDismissError: dismiss,
  });
  expect(screen.getByRole('alert').textContent).toContain('Your draft is preserved');
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss chat error' }));
  expect(dismiss).toHaveBeenCalledOnce();
});

it('passes the current agent registry through to saved A2A sender avatars', () => {
  renderChat({
    agents: [{ ...agent, id: 'hatchet', name: 'Hatchet', avatar: '/portraits/hatchet.png' }],
    turns: [
      {
        type: 'message',
        role: 'agent',
        content: 'A visit',
        metadata: { fromAgentId: 'hatchet', fromAgentName: 'Hatchet', toAgentId: agent.id },
      },
    ],
  });
  expect(
    screen.getByLabelText('Hatchet → smatchet avatar').querySelector('img')?.getAttribute('src'),
  ).toBe('/portraits/hatchet.png');
});

const nativeHarnessNames = {
  codex: 'Codex',
  claude: 'Claude',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
};

describe.each(['codex', 'claude', 'gemini', 'antigravity'] as const)(
  '%s minion text-only follow-ups',
  (harness) => {
    const child = {
      id: 'codex-child',
      name: 'Codex child',
      avatar: 'C',
      activity: '',
      context: null,
      stream: 'codex-child',
      depth: 1,
      harness,
    };
    const image = new File(['image'], 'image.png', { type: 'image/png' });

    it('hides the file picker and blocks image paste/drop while allowing text send', () => {
      const { container, props, onSend } = renderChat({ selected: child, draft: 'Follow up' });
      expect(container.querySelector('input[type="file"]')).toBeNull();
      expect(
        screen.getByPlaceholderText(`Message ${nativeHarnessNames[harness]} minion (text only)…`),
      ).toBeTruthy();
      const textarea = screen.getByRole('textbox', { name: 'Message' });
      fireEvent.paste(textarea, { clipboardData: { files: [image] } });
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(drop, 'dataTransfer', { value: { files: [image] } });
      fireEvent(container.querySelector('.composer-wrap')!, drop);
      expect(drop.defaultPrevented).toBe(true);
      expect(props.onAttach).not.toHaveBeenCalled();
      const pasteText = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(pasteText, 'clipboardData', { value: { files: [] } });
      fireEvent(textarea, pasteText);
      expect(pasteText.defaultPrevented).toBe(false);
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('Follow up', expect.any(Function));
    });

    it('preserves stale attachments for removal and blocks both send paths until removed', () => {
      const attached = [
        {
          name: 'notes.txt',
          type: 'text/plain',
          content: 'data:text/plain;base64,bm90ZXM=',
          size: 5,
          encoding: 'data-url' as const,
        },
      ];
      const { props, onSend, rerender } = renderChat({
        selected: child,
        draft: 'Follow up',
        attached,
      });
      expect(screen.getByRole('alert').textContent).toContain('Remove attachments to send.');
      const send = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement;
      expect(send.disabled).toBe(true);
      fireEvent.click(send);
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
      expect(onSend).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Remove notes.txt' }));
      expect(props.onRemoveAttachment).toHaveBeenCalledWith(0);
      rerender(<Chat {...props} attached={[]} />);
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
      expect(onSend).toHaveBeenCalledWith('Follow up', expect.any(Function));
    });

    it.each(['agent', 'burrow', 'legacy'])(
      'preserves file selection, paste and drop in %s chat',
      (kind) => {
        const selected =
          kind === 'agent'
            ? agent
            : { ...child, harness: kind === 'burrow' ? ('burrow' as const) : undefined };
        const { container, props } = renderChat({ selected });
        const input = container.querySelector('input[type="file"]')!;
        expect(input).toBeTruthy();
        fireEvent.change(input, { target: { files: [image] } });
        fireEvent.paste(screen.getByRole('textbox', { name: 'Message' }), {
          clipboardData: { files: [image] },
        });
        fireEvent.drop(container.querySelector('.composer-wrap')!, {
          dataTransfer: { files: [image] },
        });
        expect(props.onAttach).toHaveBeenCalledTimes(3);
        expect(props.onAttach).toHaveBeenLastCalledWith([image]);
      },
    );
  },
);

it('starts following latest on conversation switches without resetting on same-chat updates', () => {
  const { container, rerender, props } = renderChat({
    turns: [{ type: 'message', role: 'user', content: 'History' }],
  });
  const transcript = () => container.querySelector<HTMLDivElement>('.chat-messages')!;
  const first = transcript();
  Object.defineProperty(first, 'scrollHeight', { value: 1000 });
  first.scrollTop = 100;
  fireEvent.scroll(first);
  rerender(<Chat {...props} liveAnswer="updated" />);
  expect(transcript().scrollTop).toBe(100);
  expect(screen.getByRole('button', { name: 'Jump to latest message' })).toBeTruthy();
  rerender(<Chat {...props} sessionId="next" />);
  expect(screen.queryByRole('button', { name: 'Jump to latest message' })).toBeNull();
  const second = transcript();
  expect(second).not.toBe(first);
  rerender(<Chat {...props} sessionId="next" selected={{ ...agent, id: 'another' }} />);
  expect(transcript()).not.toBe(second);
});

it('keeps the same passive Runtime Actions card expanded as work resumes, without locking chat', () => {
  const activity = {
    id: 'wait-1',
    originRunId: 'initiating-run',
    waiting: true,
    activity: {
      runId: 'wait-1',
      liveLabel: 'Waiting for Auditor',
      items: [{ id: 'registered', label: 'Register audit', status: 'ok' as const }],
    },
  };
  const onOpenBackgroundMinion = vi.fn();
  const { props, container, rerender, onSend } = renderChat({
    onOpenBackgroundMinion,
    draft: 'Ordinary chat still works',
    backgroundActivities: [activity],
  });
  const waiting = screen.getByText('Waiting for Auditor').closest('details')!;
  waiting.open = true;
  expect(screen.getByText('Register audit')).toBeTruthy();
  expect(container.querySelector('.chat-messages')?.getAttribute('aria-busy')).toBe('false');
  expect(container.querySelector('textarea')?.disabled).toBe(false);
  expect(screen.queryByText('Stop')).toBeNull();
  fireEvent.keyDown(container.querySelector('textarea')!, { key: 'Enter' });
  expect(onSend).toHaveBeenCalledTimes(1);
  rerender(
    <Chat
      {...props}
      backgroundActivities={[
        {
          ...activity,
          waiting: false,
          sourceLabel: 'Auditor follow-up',
          activity: { ...activity.activity, liveLabel: 'Repair regression: Running tests' },
          minions: [
            {
              id: 'repair',
              sessionId: 'repair-chat',
              label: 'Repair regression',
              status: 'Running',
              tone: 'pending',
              currentWork: 'Running tests',
            },
            {
              id: 'review',
              label: 'Peer review',
              status: 'Finished',
              tone: 'ok',
              result: 'Reviewed the fixes.',
            },
          ],
        },
      ]}
    />,
  );
  const resumed = screen.getByText('Repair regression: Running tests').closest('details');
  expect(resumed).toBe(waiting);
  expect(resumed?.open).toBe(true);
  expect(resumed?.querySelector('summary small')?.textContent).toBe('Auditor follow-up');
  const minions = within(screen.getByRole('list', { name: 'Follow-up Minions' }));
  expect(minions.getByText('Running tests')).toBeTruthy();
  expect(minions.getByText('Reviewed the fixes.')).toBeTruthy();
  expect(minions.getByText('Finished')).toBeTruthy();
  expect(minions.queryByRole('button', { name: 'Peer review' })).toBeNull();
  fireEvent.click(minions.getByRole('button', { name: 'Repair regression' }));
  expect(onOpenBackgroundMinion).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: 'repair', sessionId: 'repair-chat' }),
  );
  expect(screen.getAllByText('Register audit')).toHaveLength(1);
  expect(container.querySelector('textarea')?.disabled).toBe(false);
  expect(container.querySelectorAll('.chat-messages article')).toHaveLength(0);
  rerender(
    <Chat
      {...props}
      backgroundActivities={[activity]}
      activeRunId="initiating-run"
      activeToolActivity={activity.activity}
      isSending
    />,
  );
  expect(screen.queryByRole('region', { name: 'Background runtime actions' })).toBeNull();
  expect(container.querySelectorAll('.tool-activity')).toHaveLength(1);
  rerender(<Chat {...props} activeRunId="initiating-run" isSending />);
  expect(screen.getByRole('region', { name: 'Background runtime actions' })).toBeTruthy();
  expect(container.querySelectorAll('.tool-activity')).toHaveLength(1);
  rerender(
    <Chat {...props} activeRunId="unrelated" activeToolActivity={activity.activity} isSending />,
  );
  expect(screen.getByRole('region', { name: 'Background runtime actions' })).toBeTruthy();
  expect(container.querySelectorAll('.tool-activity')).toHaveLength(2);
});

it.each([false, true])('cancels only the expanded wait stage (claim race: %s)', async (claimed) => {
  const stageId = 'exact-stage';
  const wait = {
    id: 'chain-root',
    stageId,
    waiting: true,
    cancelTarget: { runId: stageId, agentId: 'receipt-owner' },
    recovery: {
      diagnostic: 'github_api_http_403',
      lastCheckedAt: '2026-11-28T22:00:00Z',
      lastVerifiedAt: '2026-11-28T21:50:00Z',
      unresolvedSince: '2026-11-28T22:00:00Z',
      nextRetryAt: '2026-11-28T22:08:00Z',
      elapsedMinutes: 28,
    },
    activity: { runId: 'chain-root', liveLabel: 'Could not check GitHub workflow' },
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => (finish = resolve));
  const post = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => pending);
  vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === 'POST' ? post(_input, init) : Promise.resolve(json({ inputs: [] })),
  );
  try {
    const { props, rerender, container } = renderChat({ backgroundActivities: [wait] });
    const card = screen.getByText('Could not check GitHub workflow').closest('details')!;
    const details = within(card);
    expect(card.open).toBe(false);
    expect(card.querySelector('.tool-activity-warning')?.textContent).toBe('!');
    card.open = true;
    expect(details.getByText('github_api_http_403')).toBeTruthy();
    expect(
      details.getByText('Last successful check').nextElementSibling?.querySelector('time')
        ?.dateTime,
    ).toBe(wait.recovery.lastVerifiedAt);
    expect(
      details.getByText('Next retry scheduled').nextElementSibling?.querySelector('time')?.dateTime,
    ).toBe(wait.recovery.nextRetryAt);
    const button = details.getByRole<HTMLButtonElement>('button', { name: 'Cancel wait' });
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    fireEvent.click(button);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      `/api/chat/${stageId}/cancel`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ agentId: 'receipt-owner' }),
      }),
    );
    finish(
      claimed
        ? json({ ok: false, error: 'workflow_follow_through_already_running' }, 409)
        : json({ ok: true, runId: stageId }),
    );
    if (claimed) {
      expect((await details.findByRole('status')).textContent).toMatch(/already resumed/);
      expect(details.queryByRole('button', { name: 'Cancel wait' })).toBeNull();
      rerender(
        <Chat
          {...props}
          backgroundActivities={[
            {
              ...wait,
              waiting: false,
              recovery: undefined,
              cancelTarget: undefined,
              activity: { ...wait.activity, liveLabel: 'Following up on GitHub' },
            },
          ]}
        />,
      );
      expect(
        screen.getByText('Following up on GitHub', { selector: 'strong' }).closest('details'),
      ).toBe(card);
      expect(card.open).toBe(true);
    } else {
      await waitFor(() => expect(screen.queryByText('Could not check GitHub workflow')).toBeNull());
      // A stale snapshot cannot resurrect the cancelled stage, but a new stage sharing the root can appear.
      const successor = {
        ...wait,
        stageId: 'successor',
        recovery: undefined,
        cancelTarget: { runId: 'successor', agentId: 'receipt-owner' },
        activity: { ...wait.activity, liveLabel: 'Waiting for GitHub' },
      };
      rerender(<Chat {...props} backgroundActivities={[wait]} />);
      expect(screen.queryByText('Could not check GitHub workflow')).toBeNull();
      rerender(<Chat {...props} backgroundActivities={[successor]} />);
      expect(screen.getByText('Waiting for GitHub')).toBeTruthy();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('agent-bar activity is not a composer lock', () => {
  it.each(['Working', 'Waiting', 'Unknown'])(
    'keeps normal sending available while the agent is %s elsewhere',
    (activity) => {
      const backgroundAgent = { ...agent, activity };
      const { onSend } = renderChat({ selected: backgroundAgent, parent: backgroundAgent });
      const input = screen.getByRole('textbox', { name: 'Message' });
      expect(input).toHaveProperty('disabled', false);
      fireEvent.change(input, { target: { value: 'A normal follow-up' } });
      const send = screen.getByRole('button', { name: 'Send message' });
      expect(send).toHaveProperty('disabled', false);
      expect(screen.queryByRole('button', { name: 'Stop response' })).toBeNull();
      if (activity === 'Working') fireEvent.click(send);
      else fireEvent.keyDown(input, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('A normal follow-up', expect.any(Function));
    },
  );
});

describe('message replies', () => {
  const older = {
    id: 'entry-older',
    type: 'message',
    role: 'assistant',
    replyEligible: true,
    content: 'The release check only verified the source tree.',
  };
  const quote = 'Replying to Smatchet';
  const replyButton = 'Reply to Smatchet message';

  it('stages a visible durable entry, focuses the composer, and only clears once accepted', () => {
    const send = vi.fn<Parameters<typeof Chat>[0]['onSend']>();
    renderChat({ turns: [older], draft: 'What about the image?', onSend: send });
    const composer = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.click(screen.getByRole('button', { name: replyButton }));
    expect(document.activeElement).toBe(composer);
    expect(screen.getByText(quote)).toBeTruthy();
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith('What about the image?', expect.any(Function), {
      entryId: 'entry-older',
      authorLabel: 'Smatchet',
      excerpt: older.content,
    });
    expect(screen.getByText(quote)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove reply' }));
    expect(screen.queryByText(quote)).toBeNull();
    expect((composer as HTMLTextAreaElement).value).toBe('What about the image?');
  });

  it('guards busy delivery and clears the reply on acceptance or a generation change', () => {
    const { props, onSend, rerender } = renderChat({
      turns: [older],
      draft: 'Can you verify the image?',
      isSending: true,
      activeRunId: 'running',
    });
    fireEvent.click(screen.getByRole('button', { name: replyButton }));
    expect(screen.getByText(/send this reply when the conversation is idle/i)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    rerender(<Chat {...props} isSending={false} activeRunId="" />);
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(quote)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: replyButton }));
    rerender(<Chat {...props} isSending={false} activeRunId="" composerResetGeneration={1} />);
    expect(screen.queryByText(quote)).toBeNull();
  });

  it('shows a persisted reply without the source page and does not offer actions on ineligible or optimistic entries', () => {
    renderChat({
      turns: [
        { ...older, id: undefined },
        { ...older, replyEligible: false },
        {
          type: 'message',
          role: 'user',
          id: 'sent',
          content: 'What about the image?',
          metadata: {
            replyTo: {
              entryId: 'unloaded',
              authorLabel: 'Smatchet',
              excerpt: 'An older answer from another page.',
            },
          },
        },
      ],
    });
    expect(screen.getByText(quote)).toBeTruthy();
    expect(screen.getByText('An older answer from another page.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: replyButton })).toBeNull();
  });
});

it('projects only the current pending turn, without duplicating durable history or consuming the draft', () => {
  const pendingTurn = {
    type: 'message',
    role: 'user',
    content: 'Pending bubble',
    runId: 'r1',
  } as const;
  const { props, rerender } = renderChat({
    isSending: true,
    activeRunId: 'r1',
    draft: 'Next edit',
    submittedMessage: { pendingTurn, draft: 'Pending bubble' },
  });
  expect(screen.getAllByText('Pending bubble')).toHaveLength(1);
  rerender(<Chat {...props} turns={[pendingTurn]} />);
  expect(screen.getAllByText('Pending bubble')).toHaveLength(1);
  rerender(<Chat {...props} isSending={false} activeRunId="" submittedMessage={undefined} />);
  expect(screen.queryByText('Pending bubble')).toBeNull();
  expect(screen.getByDisplayValue('Next edit')).toBeTruthy();
});

it('hides the submitted draft while pending and restores it on rejection', () => {
  const pendingTurn = { type: 'message', role: 'user', runId: 'p1', content: 'Try again' } as const;
  const { props, rerender } = renderChat({
    draft: 'Try again',
    isSending: true,
    activeRunId: 'p1',
    submittedMessage: { pendingTurn, draft: 'Try again' },
  });
  expect(screen.queryByDisplayValue('Try again')).toBeNull();
  rerender(<Chat {...props} isSending={false} activeRunId="" submittedMessage={undefined} />);
  expect(screen.getByDisplayValue('Try again')).toBeTruthy();
});
