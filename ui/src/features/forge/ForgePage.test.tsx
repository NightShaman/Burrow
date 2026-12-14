import { ConfirmProvider } from '../../app/ConfirmDialog';
import { cleanup, fireEvent, render as renderUI, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../app/types';
import { composeMusicPrompt, Forge } from './ForgePage';

// Existing flow tests deliberately enter Image; Home has separate landing coverage.
const render = (ui: React.ReactNode) => {
  const view = renderUI(ui);
  fireEvent.click(screen.getByRole('tab', { name: /Image/ }));
  return view;
};

const apiMock = vi.hoisted(() => vi.fn());
const fetchApiMock = vi.hoisted(() => vi.fn());
vi.mock('../../app/api', () => ({ api: apiMock, fetchApi: fetchApiMock }));

const agent = { id: 'agent-a', name: 'Smatchet' } as Agent;
const catalog = {
  music: { available: false, reason: 'music_model_not_configured', models: [] },
  models: [
    {
      connectionId: 'c1',
      modelId: 'image-1',
      label: 'Image One',
      kind: 'image',
      available: true,
      controls: [],
    },
    {
      connectionId: 'c2',
      modelId: 'video-1',
      label: 'Video One',
      kind: 'video',
      available: false,
      unavailableReason: 'video_disabled',
      controls: [],
    },
  ],
  video: { available: false, reason: 'video_disabled' },
  sourceAttachments: { available: false, reason: 'unsupported' },
};

function renderForge(initialJobs: unknown[] = []) {
  apiMock.mockImplementation((path: string, init?: RequestInit) => {
    if (path === '/api/forge/catalog') return Promise.resolve(catalog);
    if (init?.method === 'POST')
      return Promise.resolve({
        job: {
          id: 'job-1',
          connectionId: 'c1',
          modelId: 'image-1',
          kind: 'image',
          prompt: 'a castle',
          status: 'queued',
          createdAt: '2026-09-27T00:00:00Z',
          updatedAt: '2026-09-27T00:00:00Z',
          artifacts: [],
        },
      });
    if (path === '/api/forge/jobs') return Promise.resolve({ jobs: initialJobs });
    return Promise.resolve({});
  });
  return render(
    <ConfirmProvider>
      <Forge agents={[agent]} selectedAgentId="agent-a" sessionId="session-1" />
    </ConfirmProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-27T01:00:00Z'));
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  vi.clearAllMocks();
});

describe('Forge workspace', () => {
  it('filters named providers and models by mode and saves explicit provider/model pairs', async () => {
    const base = catalog.models[0];
    const models = [
      base,
      { ...base, modelId: 'image-2', label: 'Image Two' },
      { ...base, connectionId: 'c2', label: 'Other Image' },
      { ...base, connectionId: 'c3', kind: 'audio', modelId: 'voice', label: 'Voice' },
      { ...base, connectionId: 'c4', available: false, label: 'Disabled Image' },
    ];
    let selections = {};
    apiMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path.endsWith('/catalog')) return Promise.resolve({ ...catalog, models });
      if (path.endsWith('/selections')) {
        if (init?.method === 'PUT') {
          const { mode, ...pair } = JSON.parse(init.body as string);
          selections = { ...selections, [mode]: pair };
        }
        return Promise.resolve({ selections });
      }
      return Promise.resolve({ jobs: [] });
    });
    const props = {
      selectedAgentId: 'a',
      sessionId: 's',
      savedProviders: [
        { id: 'c1', provider: 'Google' },
        { id: 'c2', provider: 'OpenAI' },
        { id: 'c3', provider: 'Speech provider' },
        { id: 'c4', provider: 'Disabled provider' },
      ],
    };
    const view = render(
      <ConfirmProvider>
        <Forge {...props} />
      </ConfirmProvider>,
    );
    const provider = (await screen.findByRole('combobox', {
      name: 'Forge provider',
    })) as HTMLSelectElement;
    const model = screen.getByRole('combobox', { name: 'Forge model' }) as HTMLSelectElement;
    await waitFor(() => expect(provider.options.length).toBe(2));
    expect([...provider.options].map((o) => o.text)).toEqual(['Google', 'OpenAI']);
    expect([...model.options].map((o) => o.text)).toEqual(['Image One', 'Image Two']);
    expect(apiMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    fireEvent.change(model, { target: { value: JSON.stringify(['c1', 'image-2']) } });
    await waitFor(() => expect(model.value).toBe(JSON.stringify(['c1', 'image-2'])));
    fireEvent.change(provider, { target: { value: 'c2' } });
    await waitFor(() => expect(provider.value).toBe('c2'));
    expect([...model.options].map((o) => o.text)).toEqual(['Other Image']);
    const writes = apiMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(writes[1][1].body)).toEqual({
      mode: 'image',
      connectionId: 'c2',
      modelId: 'image-1',
    });
    fireEvent.click(screen.getByRole('tab', { name: /Speech/ }));
    expect([...provider.options].map((o) => o.text)).toEqual(['Speech provider']);
    expect(model.value).toBe(JSON.stringify(['c3', 'voice']));
    fireEvent.click(screen.getByRole('tab', { name: /Image/ }));
    expect(provider.value).toBe('c2');
    view.unmount();
    render(
      <ConfirmProvider>
        <Forge {...props} />
      </ConfirmProvider>,
    );
    await waitFor(() =>
      expect(
        (screen.getByRole('combobox', { name: 'Forge provider' }) as HTMLSelectElement).value,
      ).toBe('c2'),
    );
  });

  it('excludes named runner accounts from media and music choices even in a stale catalog', async () => {
    const image = catalog.models[0];
    const audio = { ...image, kind: 'audio', modelId: 'song', label: 'Music One' };
    const runnerImage = { ...image, connectionId: 'ag', label: 'Runner Image' };
    const runnerAudio = { ...audio, connectionId: 'ag', label: 'Runner Music' };
    apiMock.mockImplementation(async (path: string) =>
      path.endsWith('/catalog')
        ? {
            models: [runnerImage, image, runnerAudio, audio],
            music: { models: [runnerAudio, audio] },
          }
        : { jobs: [], selections: {} },
    );
    render(
      <ConfirmProvider>
        <Forge
          selectedAgentId="a"
          sessionId="s"
          savedProviders={[
            { id: 'ag', provider: 'Google Work', apiType: 'antigravity' },
            { id: 'c1', provider: 'Media Provider' },
          ]}
        />
      </ConfirmProvider>,
    );
    await screen.findByRole('option', { name: 'Image One' });
    expect(screen.queryByRole('option', { name: 'Runner Image' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Google Work' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Music/ }));
    await screen.findByRole('option', { name: 'Music One' });
    expect(screen.queryByRole('option', { name: 'Runner Music' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Google Work' })).toBeNull();
  });

  it('keeps both selectors on the saved pair during a provider save and rolls back on failure', async () => {
    let rejectSave: ((error: Error) => void) | undefined;
    apiMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path.endsWith('/catalog'))
        return Promise.resolve({
          ...catalog,
          models: [catalog.models[0], { ...catalog.models[0], connectionId: 'c2', label: 'Other' }],
        });
      if (path.endsWith('/selections'))
        return init?.method === 'PUT'
          ? new Promise((_, reject) => {
              rejectSave = reject;
            })
          : Promise.resolve({ selections: { image: { connectionId: 'c1', modelId: 'image-1' } } });
      return Promise.resolve({ jobs: [] });
    });
    render(
      <ConfirmProvider>
        <Forge selectedAgentId="a" sessionId="s" />
      </ConfirmProvider>,
    );
    const provider = (await screen.findByRole('combobox', {
      name: 'Forge provider',
    })) as HTMLSelectElement;
    const model = screen.getByRole('combobox', { name: 'Forge model' }) as HTMLSelectElement;
    await waitFor(() => expect(provider.value).toBe('c1'));
    fireEvent.change(provider, { target: { value: 'c2' } });
    expect(provider.disabled).toBe(true);
    expect(model.disabled).toBe(true);
    expect(provider.value).toBe('c1');
    rejectSave!(new Error('offline'));
    await screen.findByText(/Could not save model selection: offline/);
    expect(provider.value).toBe('c1');
    expect(provider.disabled).toBe(false);
    expect(model.value).toBe(JSON.stringify(['c1', 'image-1']));
  });

  it('disambiguates identically named connections without merging their models', async () => {
    apiMock.mockImplementation((path: string) =>
      Promise.resolve(
        path.endsWith('/catalog')
          ? {
              ...catalog,
              models: [catalog.models[0], { ...catalog.models[0], connectionId: 'c2' }],
            }
          : path.endsWith('/selections')
            ? { selections: {} }
            : { jobs: [] },
      ),
    );
    render(
      <ConfirmProvider>
        <Forge
          selectedAgentId="a"
          sessionId="s"
          savedProviders={[
            { id: 'c1', provider: 'Google' },
            { id: 'c2', provider: 'Google' },
          ]}
        />
      </ConfirmProvider>,
    );
    await screen.findByRole('option', { name: 'Google · c1' });
    expect(screen.getByRole('option', { name: 'Google · c2' })).toBeTruthy();
    const model = screen.getByRole('combobox', { name: 'Forge model' }) as HTMLSelectElement;
    expect(model.options.length).toBe(1);
  });

  it('uses origin for music and speech and keeps unresolved audio in Recents only', async () => {
    const base = {
      kind: 'audio',
      modelId: 'same-model',
      status: 'succeeded',
      createdAt: '2026-09-27T00:00:00Z',
      artifacts: [],
    };
    renderForge([
      { ...base, id: 'music', mode: 'music', prompt: 'music output' },
      { ...base, id: 'speech', mode: 'speech', prompt: 'speech output' },
      { ...base, id: 'unknown', mode: null, prompt: 'unknown output' },
      { ...base, id: 'legacy', kind: 'music', prompt: 'legacy music' },
    ]);
    await screen.findByRole('option', { name: 'Image One' });
    fireEvent.click(screen.getByRole('tab', { name: /Music/ }));
    expect(screen.getByRole('button', { name: 'Music succeeded: music output' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Music succeeded: legacy music' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /speech output|unknown output/ })).toBeNull();
    expect(
      screen.getByRole('region', { name: 'Creation viewer' }).querySelector('h2')?.textContent,
    ).toBe('Music');
    fireEvent.click(screen.getByRole('tab', { name: /Speech/ }));
    expect(screen.getByRole('button', { name: 'Speech succeeded: speech output' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /music output|unknown output/ })).toBeNull();
    expect(
      screen.getByRole('region', { name: 'Creation viewer' }).querySelector('h2')?.textContent,
    ).toBe('Speech');
    fireEvent.click(screen.getByRole('tab', { name: /Recents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Audio succeeded: unknown output' }));
    expect(
      screen.getByRole('region', { name: 'Creation viewer' }).querySelector('h2')?.textContent,
    ).toBe('Audio');
  });

  it('browses beyond five creations across kinds and selects an older creation without losing the draft', async () => {
    const jobs = Array.from({ length: 9 }, (_, i) => ({
      id: `old-${i}`,
      connectionId: 'c1',
      modelId: `model-${i}`,
      kind: i === 8 ? 'music' : 'image',
      prompt: `creation ${i}`,
      status: 'succeeded',
      createdAt: '2026-09-27T00:00:00Z',
      updatedAt: '2026-09-27T00:00:00Z',
      artifacts: [],
    }));
    renderForge(jobs);
    await screen.findByRole('button', { name: 'Image succeeded: creation 0' });
    expect(screen.queryByRole('button', { name: 'Image succeeded: creation 6' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), {
      target: { value: 'my draft' },
    });
    fireEvent.click(screen.getByRole('tab', { name: /Recents/ }));
    expect(screen.getByRole('tab', { name: /Recents/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('textbox', { name: 'Prompt' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Recent creations list' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Image succeeded: creation 6' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Music succeeded: creation 8' }));
    expect(screen.getByRole('heading', { name: 'Music' })).toBeTruthy();
    expect(screen.getByText('creation 8', { selector: 'p' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Image/ }));
    expect((screen.getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement).value).toBe(
      'my draft',
    );
  });

  it('scopes the viewer to the active type while Recents permits cross-type selection', async () => {
    const jobs = ['image', 'music'].map((kind) => ({
      id: kind,
      kind,
      modelId: kind,
      prompt: `${kind} output`,
      status: 'succeeded',
      createdAt: '2026-09-27T00:00:00Z',
      artifacts: [],
    }));
    renderForge(jobs);
    await screen.findByRole('heading', { name: 'Image' });
    fireEvent.click(screen.getByRole('tab', { name: /Music/ }));
    expect(screen.getByRole('heading', { name: 'Music' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Image' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Recents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Image succeeded: image output' }));
    expect(screen.getByText('image output', { selector: 'p' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Music/ }));
    expect(screen.getByRole('heading', { name: 'Music' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Video/ }));
    expect(screen.queryByRole('heading', { name: 'Image' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Music' })).toBeNull();
  });

  it('shows an empty recents state', async () => {
    renderForge();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false),
    );
    fireEvent.click(screen.getByRole('tab', { name: /Recents/ }));
    expect(screen.getByText('No creations in the last 24 hours.')).toBeTruthy();
  });

  it('restores per-mode selections, saves only explicit changes, and retains work across agents and remounts', async () => {
    const second = { ...catalog.models[0], modelId: 'image-2', label: 'Image Two' };
    const speech = { ...second, modelId: 'voice', kind: 'audio', label: 'Voice' };
    let selections = {
      image: { connectionId: 'c1', modelId: 'image-2' },
      speech: { connectionId: 'c1', modelId: 'voice' },
    };
    let finishSave: (() => void) | undefined;
    apiMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path.endsWith('/catalog'))
        return Promise.resolve({ ...catalog, models: [...catalog.models, second, speech] });
      if (path.endsWith('/selections')) {
        if (init?.method === 'PUT')
          return new Promise((resolve) => {
            finishSave = () => {
              const { mode, ...selection } = JSON.parse(init.body as string);
              selections = { ...selections, [mode]: selection };
              resolve({ selections });
            };
          });
        return Promise.resolve({ selections });
      }
      return Promise.resolve({ jobs: [] });
    });
    const view = render(
      <ConfirmProvider>
        <Forge selectedAgentId="a" sessionId="s" />
      </ConfirmProvider>,
    );
    const select = (await screen.findByRole('combobox', {
      name: 'Forge model',
    })) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe(JSON.stringify(['c1', 'image-2'])));
    expect(apiMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), {
      target: { value: 'keep my draft' },
    });
    fireEvent.change(select, { target: { value: JSON.stringify(['c1', 'image-1']) } });
    expect(select.disabled).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: /Speech/ }));
    expect(select.value).toBe(JSON.stringify(['c1', 'voice']));
    finishSave!();
    await waitFor(() => expect(select.disabled).toBe(false));
    view.rerender(
      <ConfirmProvider>
        <Forge selectedAgentId="b" sessionId="s2" />
      </ConfirmProvider>,
    );
    fireEvent.click(screen.getByRole('tab', { name: /Image/ }));
    expect(select.value).toBe(JSON.stringify(['c1', 'image-1']));
    expect((screen.getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement).value).toBe(
      'keep my draft',
    );
    view.unmount();
    render(
      <ConfirmProvider>
        <Forge selectedAgentId="b" sessionId="s2" />
      </ConfirmProvider>,
    );
    await waitFor(() =>
      expect(
        (screen.getByRole('combobox', { name: 'Forge model' }) as HTMLSelectElement).value,
      ).toBe(JSON.stringify(['c1', 'image-1'])),
    );
  });

  it('does not fall back from an unavailable saved model and reports failed saves', async () => {
    apiMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path.endsWith('/catalog')) return Promise.resolve(catalog);
      if (path.endsWith('/selections'))
        return init?.method === 'PUT'
          ? Promise.reject(new Error('offline'))
          : Promise.resolve({
              selections: { image: { connectionId: 'gone', modelId: 'missing' } },
            });
      return Promise.resolve({ jobs: [] });
    });
    render(
      <ConfirmProvider>
        <Forge selectedAgentId="a" sessionId="s" />
      </ConfirmProvider>,
    );
    await screen.findByText(/Saved model unavailable/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), {
      target: { value: 'castle' },
    });
    expect(
      (screen.getByRole('button', { name: 'Generate Image' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Forge provider' }), {
      target: { value: 'c1' },
    });
    await screen.findByText(/Could not save model selection: offline/);
    expect(
      (screen.getByRole('combobox', { name: 'Forge provider' }) as HTMLSelectElement).value,
    ).toBe('gone');
    expect((screen.getByRole('combobox', { name: 'Forge model' }) as HTMLSelectElement).value).toBe(
      JSON.stringify(['gone', 'missing']),
    );
  });

  it('keeps modes in the header and scopes compact recents to the active media type', async () => {
    const jobs = [
      ...Array.from({ length: 30 }, (_, i) => ({
        id: `image-${i}`,
        kind: 'image',
        modelId: 'image-1',
        prompt: `Long image prompt ${i} `.repeat(20),
        status: 'succeeded',
        createdAt: '2026-09-26T12:00:00Z',
        artifacts: [],
      })),
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `music-${i}`,
        mode: 'music',
        kind: 'audio',
        modelId: 'lyria',
        prompt: `Long music direction ${i} `.repeat(20),
        status: 'succeeded',
        createdAt: '2026-09-26T12:00:00Z',
        artifacts: [],
      })),
    ];
    renderForge(jobs);
    await screen.findByRole('option', { name: 'Image One' });
    expect(screen.getAllByRole('button', { name: /Image succeeded:/ })).toHaveLength(5);
    expect(screen.queryByRole('button', { name: /Music succeeded:/ })).toBeNull();
    expect(screen.getByRole('tablist').closest('header')).toBeTruthy();
    expect(screen.queryByText('FORGE')).toBeNull();
    expect(
      screen.getByRole('heading', { name: 'Recent creations' }).closest('.forge-history')
        ?.parentElement?.className,
    ).toBe('forge-grid');
    fireEvent.click(screen.getByRole('tab', { name: /Music/ }));
    expect(screen.getAllByRole('button', { name: /Music succeeded:/ })).toHaveLength(5);
    expect(screen.queryByRole('button', { name: /Image succeeded:/ })).toBeNull();
    expect(screen.getByText('No music model configured')).toBeTruthy();
  });

  it('switches modes and keeps unavailable video honest', async () => {
    renderForge();
    await screen.findByRole('option', { name: 'Image One' });
    fireEvent.click(screen.getByRole('tab', { name: /Video/ }));
    expect(screen.getByText('Video generation is unavailable')).toBeTruthy();
    expect(screen.getByText('video_disabled')).toBeTruthy();
    expect(screen.queryByText(/Source attachments: unavailable/)).toBeNull();
  });

  it('keeps Music honest and never offers generation', async () => {
    renderForge();
    await screen.findByRole('option', { name: 'Image One' });
    fireEvent.click(screen.getByRole('tab', { name: /Music/ }));
    expect(screen.getByText('No music model configured')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Generate Music' })).toBeNull();
  });

  it('selects Lyria music models separately from Speech and submits music generation', async () => {
    const musicCatalog = {
      ...catalog,
      music: {
        available: true,
        reason: null,
        models: [
          {
            connectionId: 'g1',
            modelId: 'lyria',
            label: 'Lyria',
            kind: 'audio',
            available: true,
            controls: [],
          },
        ],
      },
      models: [
        ...catalog.models,
        {
          connectionId: 's1',
          modelId: 'speech',
          label: 'Speech',
          kind: 'audio',
          available: true,
          controls: [],
        },
      ],
    };
    apiMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/forge/catalog') return Promise.resolve(musicCatalog);
      if (init?.method === 'POST')
        return Promise.resolve({
          job: {
            id: 'music-1',
            connectionId: 'g1',
            modelId: 'lyria',
            mode: 'music',
            kind: 'audio',
            prompt: 'a bright synth line',
            status: 'queued',
            createdAt: '2026-09-27T00:00:00Z',
            updatedAt: '2026-09-27T00:00:00Z',
            artifacts: [],
          },
        });
      if (path === '/api/forge/jobs') return Promise.resolve({ jobs: [] });
      return Promise.resolve({});
    });
    render(
      <ConfirmProvider>
        <Forge selectedAgentId="agent-a" sessionId="session-1" />
      </ConfirmProvider>,
    );
    await screen.findByRole('option', { name: 'Image One' });
    fireEvent.click(screen.getByRole('tab', { name: /Music/ }));
    expect(screen.getByRole('option', { name: 'Lyria' })).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Musical direction' }), {
      target: { value: 'a bright synth line' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate Music' }));
    await waitFor(() => expect(screen.getByText('Forge job accepted.')).toBeTruthy());
    const request = apiMock.mock.calls.find(
      ([path, init]) => path === '/api/forge/jobs' && init?.method === 'POST',
    );
    expect(JSON.parse(request![1].body as string).prompt).toBe('a bright synth line');
    fireEvent.click(screen.getByRole('tab', { name: /Speech/ }));
    expect(screen.queryByRole('option', { name: 'Lyria' })).toBeNull();
    expect(screen.getByRole('option', { name: 'Speech' })).toBeTruthy();
  });

  it('composes optional music lyrics into the submitted prompt and keeps empty lyrics unchanged', async () => {
    expect(composeMusicPrompt(' bright synth line ', '')).toBe('bright synth line');
    expect(composeMusicPrompt(' bright synth line ', '  \n ')).toBe('bright synth line');
    expect(
      composeMusicPrompt(
        'bright synth line',
        '[Verse 1]\nFirst line\n\n[Chorus]\n  Indented refrain',
      ),
    ).toBe(
      'bright synth line\n\nWith the following lyrics:\n[Verse 1]\nFirst line\n\n[Chorus]\n  Indented refrain',
    );
    const musicCatalog = {
      ...catalog,
      music: {
        available: true,
        reason: null,
        models: [
          {
            connectionId: 'g1',
            modelId: 'lyria',
            label: 'Lyria',
            kind: 'audio',
            available: true,
            controls: [],
          },
        ],
      },
    };
    apiMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/forge/catalog') return Promise.resolve(musicCatalog);
      if (init?.method === 'POST')
        return Promise.resolve({
          job: {
            id: 'music-lyrics',
            connectionId: 'g1',
            modelId: 'lyria',
            mode: 'music',
            kind: 'audio',
            prompt: 'dreamy synth pop',
            status: 'queued',
            createdAt: '2026-09-27T00:00:00Z',
            updatedAt: '2026-09-27T00:00:00Z',
            artifacts: [],
          },
        });
      if (path === '/api/forge/jobs') return Promise.resolve({ jobs: [] });
      return Promise.resolve({});
    });
    render(
      <ConfirmProvider>
        <Forge selectedAgentId="agent-a" sessionId="session-1" />
      </ConfirmProvider>,
    );
    await screen.findByRole('option', { name: 'Image One' });
    fireEvent.click(screen.getByRole('tab', { name: /Music/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Musical direction' }), {
      target: { value: 'dreamy synth pop' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Lyrics' }), {
      target: { value: 'Shine through the night' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate Music' }));
    await waitFor(() => expect(screen.getByText('Forge job accepted.')).toBeTruthy());
    const request = apiMock.mock.calls.find(
      ([path, init]) => path === '/api/forge/jobs' && init?.method === 'POST',
    );
    expect(request).toBeTruthy();
    const body = JSON.parse(request![1].body as string);
    expect(body.prompt).toBe(
      'dreamy synth pop\n\nWith the following lyrics:\nShine through the night',
    );
    expect(body.idempotencyKey).toBeTruthy();
  });

  it('shows structured failure diagnostics without serializing raw objects or truncating messages', async () => {
    const longMessage = `Request rejected: Bearer abc123 api_key=secret-value ${'diagnostic '.repeat(80)}`;
    const failed = {
      id: 'failed-diagnostic',
      connectionId: 'c1',
      modelId: 'image-1',
      kind: 'image',
      prompt: 'castle',
      status: 'failed',
      createdAt: '2026-09-27T00:00:00Z',
      updatedAt: '2026-09-27T00:00:00Z',
      error: 'provider_request_failed',
      errorDetails: {
        stage: 'provider',
        message: longMessage,
        code: 'invalid_request',
        httpStatus: 422,
        requestId: 'req-42',
        raw: { token: 'must-not-render' },
      },
      artifacts: [],
    };
    renderForge([failed]);
    await screen.findByText('Generation failed');
    const renderedMessage =
      screen.getByLabelText('Failure details').querySelector('p')?.textContent ?? '';
    expect(renderedMessage).toBe(
      `Request rejected: Bearer [redacted] api_key=[redacted] ${'diagnostic '.repeat(80)}`,
    );
    expect(screen.getByText('Stage').parentElement?.textContent).toContain('provider');
    expect(screen.getByText('Code').parentElement?.textContent).toContain('invalid_request');
    expect(screen.getByText('HTTP').parentElement?.textContent).toContain('422');
    expect(screen.getByText('Request ID').parentElement?.textContent).toContain('req-42');
    expect(screen.queryByText(/must-not-render|raw/)).toBeNull();
  });

  it('explains provider error truncation at ingestion and labels observed bytes as a lower bound', async () => {
    const failed = {
      id: 'truncated-diagnostic',
      connectionId: 'c1',
      modelId: 'image-1',
      kind: 'image',
      prompt: 'castle',
      status: 'failed',
      createdAt: '2026-09-27T00:00:00Z',
      updatedAt: '2026-09-27T00:00:00Z',
      error: 'provider_request_failed',
      errorDetails: {
        stage: 'provider',
        message: 'Provider rejected request.',
        truncated: true,
        observedBytes: 8192,
        maxBytes: 8192,
      },
      artifacts: [],
    };
    renderForge([failed]);
    const notice = await screen.findByText(
      'Provider error response truncated at ingestion (budget: 8192 bytes; at least 8192 bytes read).',
    );
    expect(notice).toBeTruthy();
    expect(screen.getByLabelText('Failure details').querySelector('p')?.textContent).toBe(
      'Provider rejected request.',
    );
  });

  it('keeps older failed jobs useful when structured details are absent', async () => {
    renderForge([
      {
        id: 'legacy-failure',
        connectionId: 'c1',
        modelId: 'image-1',
        kind: 'image',
        prompt: 'castle',
        status: 'failed',
        createdAt: '2026-09-27T00:00:00Z',
        updatedAt: '2026-09-27T00:00:00Z',
        error: 'legacy_provider_error',
        artifacts: [],
      },
    ]);
    expect(await screen.findByText('legacy_provider_error')).toBeTruthy();
  });

  it('submits prompt-only generation and shows accepted job', async () => {
    renderForge();
    const prompt = await screen.findByRole('textbox', { name: 'Prompt' });
    fireEvent.change(prompt, { target: { value: 'a castle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate Image' }));
    await waitFor(() => expect(screen.getByText('Forge job accepted.')).toBeTruthy());
    expect(apiMock).toHaveBeenCalledWith(
      '/api/forge/jobs',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(screen.getAllByText('queued').length).toBeGreaterThan(0);
  });

  it('uses authenticated transport for artifact previews and downloads', async () => {
    const job = {
      id: 'job-2',
      connectionId: 'c1',
      modelId: 'image-1',
      kind: 'image',
      prompt: 'castle',
      status: 'succeeded',
      createdAt: '2026-09-27T00:00:00Z',
      updatedAt: '2026-09-27T00:00:00Z',
      artifacts: [
        {
          id: 'artifact-1',
          kind: 'image',
          name: 'castle.png',
          mimeType: 'image/png',
          sizeBytes: 10,
          previewUrl: '/protected/preview',
          downloadUrl: '/protected/download',
        },
      ],
    };
    fetchApiMock.mockResolvedValue(
      new Response(new Uint8Array([120]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    renderForge([job]);
    await screen.findByText('castle.png');
    await waitFor(() => expect(fetchApiMock).toHaveBeenCalled());
    expect(fetchApiMock.mock.calls.map(([path]) => path)).toEqual(['/protected/preview']);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() =>
      expect(fetchApiMock.mock.calls.map(([path]) => path)).toEqual([
        '/protected/preview',
        '/protected/download',
      ]),
    );
  });
});

it('attaches remote artifacts with verified raw conversation identity', async () => {
  const job = {
    id: 'job-owner',
    kind: 'image',
    modelId: 'image-1',
    prompt: 'owner output',
    status: 'succeeded',
    createdAt: '2026-09-27T00:00:00Z',
    artifacts: [{ id: 'artifact', kind: 'image', name: 'a.png' }],
  };
  apiMock.mockImplementation((path: string) =>
    Promise.resolve(
      path.endsWith('/catalog') ? catalog : path === '/api/forge/jobs' ? { jobs: [job] } : {},
    ),
  );
  const remote = { ...agent, id: 'same', resourceId: 'same' };
  render(
    <ConfirmProvider>
      <Forge agents={[remote]} selectedAgentId={remote.id} sessionId="session" />
    </ConfirmProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /Attach/ }));
  await waitFor(() =>
    expect(apiMock).toHaveBeenCalledWith(
      '/api/forge/jobs/job-owner/attach',
      expect.objectContaining({
        body: JSON.stringify({ agentId: 'same', sessionId: 'session', artifactId: 'artifact' }),
      }),
    ),
  );
});

const terminalJob = {
  id: 'delete-me',
  connectionId: 'c1',
  modelId: 'image-1',
  kind: 'image',
  prompt: 'a castle to delete',
  status: 'succeeded',
  createdAt: '2026-10-25T00:00:00Z',
  updatedAt: '2026-10-25T00:00:00Z',
  artifacts: [],
};
it('confirms deletion, cancels without mutation, removes selected job and refreshes', async () => {
  renderForge([terminalJob]);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete creation' }));
  expect(screen.getByRole('alertdialog').textContent).toContain(
    'Calls, prompts, and outcomes remain in Archive',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(apiMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  await Promise.resolve();
  fireEvent.click(screen.getByRole('button', { name: 'Delete creation' }));
  fireEvent.click(screen.getAllByRole('button', { name: 'Delete creation' }).at(-1)!);
  await waitFor(() =>
    expect(apiMock).toHaveBeenCalledWith(
      '/api/forge/jobs/delete-me',
      expect.objectContaining({ method: 'DELETE' }),
    ),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole('button', { name: /Image succeeded: a castle to delete/ }),
    ).toBeNull(),
  );
  expect(screen.getByText('Creation deleted. Execution evidence remains in Archive.')).toBeTruthy();
  expect(apiMock.mock.calls.filter(([path]) => path === '/api/forge/jobs').length).toBe(2);
});
it.each(['queued', 'running'])('does not offer deletion for %s jobs', async (status) => {
  renderForge([{ ...terminalJob, status }]);
  await screen.findByRole('button', { name: `Image ${status}: a castle to delete` });
  expect(screen.queryByRole('button', { name: 'Delete creation' })).toBeNull();
});
it('keeps job and shows retryable error when deletion fails', async () => {
  renderForge([terminalJob]);
  await screen.findByRole('button', { name: 'Delete creation' });
  const original = apiMock.getMockImplementation()!;
  apiMock.mockImplementation((path: string, init?: RequestInit) =>
    init?.method === 'DELETE' ? Promise.reject(new Error('job is busy')) : original(path, init),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Delete creation' }));
  fireEvent.click(screen.getAllByRole('button', { name: 'Delete creation' }).at(-1)!);
  await screen.findByText('Could not delete creation: job is busy');
  expect(screen.getByRole('button', { name: /Image succeeded: a castle to delete/ })).toBeTruthy();
});

describe('Forge internal references', () => {
  const job = (mimeType = 'image/png', sizeBytes = 1024) => ({
    id: 'job-reference',
    connectionId: 'c1',
    modelId: 'image-1',
    kind: 'image',
    prompt: 'existing image',
    status: 'succeeded',
    createdAt: '2026-09-27T00:00:00Z',
    artifacts: [
      { id: 'artifact-reference', kind: 'image', name: 'Existing image', mimeType, sizeBytes },
    ],
  });
  afterEach(() => vi.unstubAllGlobals());
  it('copies the stable job/artifact token without posting or generating', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('isSecureContext', true);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderForge([job('IMAGE/PNG')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy reference' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('[forge:job-reference:artifact-reference]'),
    );
    expect(await screen.findByText('Reference copied.')).toBeTruthy();
    expect(apiMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
  it('falls back on HTTP and restores focus after copying', async () => {
    vi.stubGlobal('isSecureContext', false);
    const copy = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: copy });
    renderForge([job()]);
    const button = await screen.findByRole('button', { name: 'Copy reference' });
    button.focus();
    fireEvent.click(button);
    await screen.findByText('Reference copied.');
    expect(copy).toHaveBeenCalledWith('copy');
    expect(document.activeElement).toBe(button);
    expect(document.querySelector('textarea[readonly]')).toBeNull();
  });
  it('reports clipboard failure without success feedback', async () => {
    vi.stubGlobal('isSecureContext', false);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
    renderForge([job()]);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy reference' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Could not copy reference. Try again.',
    );
    expect(screen.queryByText('Reference copied.')).toBeNull();
  });
  it.each([
    ['image/svg+xml', 1024],
    ['audio/wav', 1024],
    ['image/png', 20 * 1024 * 1024 + 1],
  ])('omits unsupported references: %s %s', async (mime, size) => {
    renderForge([job(mime, size)]);
    await screen.findByRole('button', { name: 'Attach to conversation' });
    expect(screen.queryByRole('button', { name: 'Copy reference' })).toBeNull();
  });
});

it('limits mode histories to the newest five and Recents to the last 24 hours', async () => {
  const now = Date.parse('2026-09-27T01:00:00Z');
  const jobs = Array.from({ length: 8 }, (_, i) => ({
    id: `age-${i}`,
    kind: 'image',
    modelId: 'model',
    prompt: `aged ${i}`,
    status: 'succeeded',
    createdAt: new Date(now - i * 3600000).toISOString(),
    artifacts: [],
  }));
  jobs.push({
    ...jobs[0],
    id: 'expired',
    prompt: 'expired',
    createdAt: new Date(now - 86400001).toISOString(),
  });
  jobs.push({
    ...jobs[0],
    id: 'boundary',
    prompt: 'boundary',
    createdAt: new Date(now - 86400000).toISOString(),
  });
  renderForge(jobs.reverse());
  await screen.findByRole('button', { name: 'Image succeeded: aged 0' });
  expect(screen.getByRole('button', { name: 'Image succeeded: aged 4' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Image succeeded: aged 5' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: /Recents/ }));
  expect(screen.getByRole('button', { name: 'Image succeeded: aged 7' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Image succeeded: boundary' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Image succeeded: expired' })).toBeNull();
});
it.each([
  [413, 'request_body_too_large', /too large to send/],
  [413, 'prompt_context_over_budget', /context window/],
  [0, 'Failed to fetch', /Submission unconfirmed/],
] as const)('keeps the complete draft after %s %s', async (status, code, notice) => {
  renderForge();
  const prompt = await screen.findByRole('textbox', { name: 'Prompt' });
  const text = '界'.repeat(100001);
  fireEvent.change(prompt, { target: { value: text } });
  apiMock.mockRejectedValueOnce(Object.assign(new Error(code), { status }));
  fireEvent.click(screen.getByRole('button', { name: 'Generate Image' }));
  await screen.findByText(notice);
  expect((prompt as HTMLTextAreaElement).value).toBe(text);
  const posts = apiMock.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0][1].body).prompt).toBe(text);
});

it('does not resolve an uncertain generation on an unknown retry refusal', async () => {
  renderForge();
  const prompt = await screen.findByRole('textbox', { name: 'Prompt' });
  fireEvent.change(prompt, { target: { value: 'draw this' } });
  const generate = screen.getByRole('button', { name: 'Generate Image' });
  apiMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  fireEvent.click(generate);
  await screen.findByText(/Submission unconfirmed/);
  apiMock.mockRejectedValueOnce(Object.assign(new Error('unknown'), { status: 413 }));
  fireEvent.click(generate);
  await screen.findByText('Retry refused. The earlier submission remains unconfirmed. HTTP 413.');
  const posts = apiMock.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts).toHaveLength(2);
  expect(posts[1][1].body).toBe(posts[0][1].body);
});
