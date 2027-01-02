import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { AgentDreams } from './AgentDreams';
import { AgentMcpTools } from './AgentMcpTools';
import { AgentProfileDocuments } from './AgentProfileDocuments';
import { AgentSchedules } from './AgentSchedules';

vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));

const apiMock = vi.mocked(api);

function pendingRequestSignals() {
  return apiMock.mock.calls
    .filter(([path]) => path !== '/api/settings/tool-reasoning') // Global, not owned by the agent.
    .map(([, init]) => init?.signal)
    .filter((signal): signal is AbortSignal => Boolean(signal));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

const dreamSettings = (overrides = {}) => ({
  enabled: false,
  cron: '0 4 * * *',
  timezone: 'UTC',
  prompt: 'Reflect on the day.',
  modelConnectionId: null,
  model: null,
  ...overrides,
});

afterEach(cleanup);

describe('agent settings sections', () => {
  it('omits legacy cron timezone overrides from edits and shows operator timezone', async () => {
    const job = {
      id: 'zone-job',
      agentId: 'smatchet',
      name: 'Zone job',
      prompt: 'Prepare',
      cron: '0 9 * * *',
      timezone: 'Europe/London',
      effectiveTimezone: 'America/Chicago',
      enabled: true,
    };
    apiMock.mockImplementation((path) =>
      Promise.resolve(
        path === '/api/group-channels'
          ? { channels: [] }
          : path === '/api/settings/timezone'
            ? { timezone: 'America/Chicago' }
            : { jobs: [job] },
      ),
    );
    render(
      <ConfirmProvider>
        <AgentSchedules agentId="smatchet" savedProviders={[]} />
      </ConfirmProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Zone job/ }));
    expect(screen.queryByRole('checkbox', { name: 'Use operator timezone' })).toBeNull();
    expect(screen.queryByLabelText('Timezone')).toBeNull();
    expect(screen.queryByDisplayValue('Europe/London')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(apiMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true),
    );
    expect(
      JSON.parse(
        apiMock.mock.calls.find(([, init]) => init?.method === 'PATCH')![1]!.body as string,
      ),
    ).not.toHaveProperty('timezone');
  });

  it('shows inherited Dream effective zone and omits it from writes', async () => {
    apiMock.mockImplementation((path) =>
      Promise.resolve(
        path.includes('dream-settings')
          ? {
              settings: dreamSettings({
                timezone: 'Europe/London',
                effectiveTimezone: 'America/Chicago',
              }),
            }
          : { receipts: [] },
      ),
    );
    render(<AgentDreams agentId="smatchet" savedProviders={[]} />);
    expect(await screen.findByText('Operator timezone: America/Chicago.')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Use operator timezone' })).toBeNull();
    expect(screen.queryByLabelText('Timezone')).toBeNull();
    fireEvent.change(screen.getByLabelText('Dream prompt'), {
      target: { value: 'Updated Dream prompt' },
    });
    fireEvent.blur(screen.getByLabelText('Dream prompt'));
    fireEvent.click(screen.getByText('Save changes'));
    await waitFor(() =>
      expect(apiMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true),
    );
    const body = JSON.parse(
      apiMock.mock.calls.find(([, init]) => init?.method === 'PUT')![1]!.body as string,
    );
    expect(body).not.toHaveProperty('timezone');
    expect(body).not.toHaveProperty('effectiveTimezone');
  });

  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockImplementation(() => new Promise(() => undefined));
  });

  it('saves an explicit cron model override without changing the agent model', async () => {
    apiMock.mockImplementation((path, init) =>
      path === '/api/group-channels'
        ? Promise.resolve({ channels: [] })
        : path === '/api/settings/timezone'
          ? Promise.resolve({ timezone: 'America/Chicago' })
          : init?.method === 'POST'
            ? Promise.resolve({})
            : Promise.resolve({ jobs: [] }),
    );
    render(
      <ConfirmProvider>
        <AgentSchedules
          agentId="smatchet"
          savedProviders={[
            {
              id: 'connection-1',
              provider: 'Claude',
              apiType: 'anthropic-messages',
              url: '',
              apiKey: '',
              models: ['model-1'],
            },
          ]}
        />
      </ConfirmProvider>,
    );

    await screen.findByText('No scheduled jobs for this agent.');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Briefing' } });
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Prepare it.' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Provider' }), {
      target: { value: 'connection-1' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), {
      target: { value: 'model-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(
        apiMock.mock.calls.some(
          ([path, init]) => path === '/api/scheduled-jobs' && init?.method === 'POST',
        ),
      ).toBe(true),
    );
    const [, init] = apiMock.mock.calls.find(
      ([path, request]) => path === '/api/scheduled-jobs' && request?.method === 'POST',
    )!;
    expect(JSON.parse(init?.body as string)).toMatchObject({
      agentId: 'smatchet',
      modelConnectionId: 'connection-1',
      model: 'model-1',
    });
    expect(JSON.parse(init?.body as string)).not.toHaveProperty('timezone');
    expect(apiMock.mock.calls.some(([path]) => path.includes('/api/agents/'))).toBe(false);
  });

  it('saves null cron model fields when inheriting the agent chat model', async () => {
    apiMock.mockImplementation((path, init) =>
      path === '/api/group-channels'
        ? Promise.resolve({ channels: [] })
        : path === '/api/settings/timezone'
          ? Promise.resolve({ timezone: 'America/Chicago' })
          : init?.method === 'POST'
            ? Promise.resolve({})
            : Promise.resolve({ jobs: [] }),
    );
    render(
      <ConfirmProvider>
        <AgentSchedules agentId="smatchet" savedProviders={[]} />
      </ConfirmProvider>,
    );

    await screen.findByText('No scheduled jobs for this agent.');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Briefing' } });
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Prepare it.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(
        apiMock.mock.calls.some(
          ([path, init]) => path === '/api/scheduled-jobs' && init?.method === 'POST',
        ),
      ).toBe(true),
    );
    const [, init] = apiMock.mock.calls.find(
      ([path, request]) => path === '/api/scheduled-jobs' && request?.method === 'POST',
    )!;
    expect(JSON.parse(init?.body as string)).toMatchObject({
      modelConnectionId: null,
      model: null,
    });
  });

  it('shows a persisted unavailable cron override and blocks silent fallback', async () => {
    apiMock.mockImplementation((path) =>
      Promise.resolve(
        path.startsWith('/api/sessions?')
          ? { sessions: [] }
          : path === '/api/group-channels'
            ? { channels: [] }
            : path === '/api/settings/timezone'
              ? { timezone: 'UTC' }
              : {
                  jobs: [
                    {
                      id: 'job-1',
                      agentId: 'smatchet',
                      name: 'Briefing',
                      prompt: 'Prepare it.',
                      cron: '0 9 * * *',
                      timezone: 'UTC',
                      enabled: true,
                      modelConnectionId: 'removed',
                      model: 'gone',
                    },
                  ],
                },
      ),
    );
    render(
      <ConfirmProvider>
        <AgentSchedules agentId="smatchet" savedProviders={[]} />
      </ConfirmProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Briefing.*0 9/ }));
    expect(screen.getByRole('alert').textContent).toContain('will not silently fall back');
    expect((screen.getByRole('combobox', { name: /Model/ }) as HTMLSelectElement).value).toBe(
      'gone',
    );
    expect(
      screen.getByRole('button', { name: 'Save changes' }).getAttribute('disabled'),
    ).not.toBeNull();
  });

  it('opens a saved cron job from the overflow inventory without printing its prompt', async () => {
    apiMock.mockResolvedValue({
      jobs: [
        {
          id: 'job-1',
          agentId: 'smatchet',
          name: 'Briefing',
          prompt: 'A very private long prompt',
          cron: '0 9 * * *',
          timezone: 'UTC',
          enabled: true,
        },
      ],
    });
    const overflow = document.createElement('div');
    document.body.appendChild(overflow);
    try {
      render(
        <ConfirmProvider>
          <AgentSchedules agentId="smatchet" savedProviders={[]} overflowTarget={overflow} />
        </ConfirmProvider>,
      );
      const selector = await screen.findByRole('button', { name: /Briefing.*0 9/ });
      expect(overflow.contains(selector)).toBe(true);
      expect(overflow.textContent).not.toContain('A very private long prompt');
      expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
      fireEvent.click(selector);
      expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe(
        'A very private long prompt',
      );
      expect(selector.getAttribute('aria-pressed')).toBe('true');
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Briefing');
      expect(document.activeElement).toBe(screen.getByLabelText('Name'));
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeTruthy();
    } finally {
      overflow.remove();
    }
  });

  it('offers Run now for mod-owned jobs without exposing edit or delete and reports scheduler refusal', async () => {
    apiMock.mockImplementation((path, init) =>
      path.endsWith('/trigger') && init?.method === 'POST'
        ? Promise.resolve({ ok: false, error: 'scheduled_job_owner_inactive' })
        : Promise.resolve({
            jobs: [
              {
                id: 'owned-1',
                ownerModId: 'lore-master',
                agentId: 'smatchet',
                name: 'Daily lore',
                prompt: 'Collect',
                cron: '0 9 * * *',
                timezone: 'UTC',
                enabled: true,
              },
            ],
          }),
    );
    render(
      <ConfirmProvider>
        <AgentSchedules agentId="smatchet" savedProviders={[]} />
      </ConfirmProvider>,
    );
    expect(await screen.findByText('Managed by lore-master')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Daily lore.*Managed by/ }));
    expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('Collect');
    expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).readOnly).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back to new job' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete job' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('scheduled_job_owner_inactive'),
    );
    expect(
      apiMock.mock.calls.some(
        ([path, init]) => path === '/api/scheduled-jobs/owned-1/trigger' && init?.method === 'POST',
      ),
    ).toBe(true);
  });

  it('confirms deletion beside Back to new job and clears selected managed details only after success', async () => {
    const job = {
      id: 'managed-1',
      ownerModId: 'lore-master',
      agentId: 'smatchet',
      name: 'Daily lore',
      prompt: 'Collect',
      cron: '0 9 * * *',
      timezone: 'UTC',
      enabled: true,
    };
    const deletion = deferred<object>();
    apiMock.mockImplementation((_path, init) =>
      init?.method === 'DELETE' ? deletion.promise : Promise.resolve({ jobs: [job] }),
    );
    render(
      <ConfirmProvider>
        <AgentSchedules agentId="smatchet" savedProviders={[]} />
      </ConfirmProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Daily lore.*Managed by/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete job' }));
    expect(screen.getByRole('alertdialog').textContent).toContain('the mod may create it again');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(apiMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Daily lore');
    fireEvent.click(screen.getByRole('button', { name: 'Delete job' }));
    fireEvent.click(screen.getByRole('alertdialog').querySelector('.danger') as HTMLButtonElement);
    await waitFor(() =>
      expect(
        apiMock.mock.calls.some(
          ([path, init]) => path === '/api/scheduled-jobs/managed-1' && init?.method === 'DELETE',
        ),
      ).toBe(true),
    );
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Daily lore');
    await act(async () => {
      deletion.resolve({ ok: true });
    });
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeTruthy();
    expect(screen.queryByText('Managed by lore-master')).toBeNull();
  });

  it('keeps selected managed details and reports an error when delete fails', async () => {
    const job = {
      id: 'managed-1',
      ownerModId: 'lore-master',
      agentId: 'smatchet',
      name: 'Daily lore',
      prompt: 'Collect',
      cron: '0 9 * * *',
      timezone: 'UTC',
      enabled: true,
    };
    apiMock.mockImplementation((_path, init) =>
      init?.method === 'DELETE'
        ? Promise.reject(new Error('Access denied'))
        : Promise.resolve({ jobs: [job] }),
    );
    render(
      <ConfirmProvider>
        <AgentSchedules agentId="smatchet" savedProviders={[]} />
      </ConfirmProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Daily lore.*Managed by/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete job' }));
    fireEvent.click(screen.getByRole('alertdialog').querySelector('.danger') as HTMLButtonElement);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Access denied'));
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Daily lore');
  });

  it('reports accepted dispatch without claiming the cron run completed', async () => {
    apiMock.mockImplementation((path, init) =>
      path.endsWith('/trigger') && init?.method === 'POST'
        ? Promise.resolve({ ok: true, run: { id: 'run-1' } })
        : Promise.resolve({
            jobs: [
              {
                id: 'job-1',
                agentId: 'smatchet',
                name: 'Briefing',
                prompt: 'Prepare it.',
                cron: '0 9 * * *',
                timezone: 'UTC',
                enabled: false,
              },
            ],
          }),
    );
    render(
      <ConfirmProvider>
        <AgentSchedules agentId="smatchet" savedProviders={[]} />
      </ConfirmProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Run now' }));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(
        'started. The run continues in the background',
      ),
    );
  });

  function mountDreamsWithOverflow() {
    apiMock.mockResolvedValue({ settings: dreamSettings() });
    const overflow = document.createElement('section');
    document.body.append(overflow);
    const view = render(
      <AgentDreams agentId="smatchet" savedProviders={[]} overflowTarget={overflow} />,
    );
    return { ...view, overflow };
  }

  it('keeps the Dream prompt and memory controls without recent activity in either pane', async () => {
    const view = mountDreamsWithOverflow();
    try {
      await screen.findByDisplayValue('Reflect on the day.');
      expect(view.container.contains(screen.getByLabelText('Dream prompt'))).toBe(true);
      expect(view.container.textContent).not.toContain('Recent activity');
      expect(view.overflow.textContent).not.toContain('Recent activity');
      expect(apiMock.mock.calls.map(([path]) => path)).toEqual([
        '/api/agents/smatchet/dream-settings',
      ]);
      expect(screen.getAllByText('Dream memory')).toHaveLength(1);
      expect(screen.getAllByLabelText('Memory prompt override')).toHaveLength(1);
    } finally {
      view.unmount();
      view.overflow.remove();
    }
  });

  it('places Dream memory controls in the third-column target', async () => {
    const view = mountDreamsWithOverflow();
    try {
      await screen.findByDisplayValue('Reflect on the day.');
      expect(view.container.contains(screen.getByLabelText('Memory prompt override'))).toBe(false);
      expect(view.overflow.contains(screen.getByLabelText('Memory prompt override'))).toBe(true);
      expect(view.container.textContent).not.toContain('Dream memory');
      expect(view.overflow.textContent).toContain('Dream memory');
    } finally {
      view.unmount();
      view.overflow.remove();
    }
  });

  it('blocks Dream edits until its initial settings request resolves', async () => {
    const load = deferred<{ settings: ReturnType<typeof dreamSettings> }>();
    apiMock.mockReturnValue(load.promise);
    render(<AgentDreams agentId="smatchet" savedProviders={[]} />);

    expect(
      screen.getByLabelText('Enable scheduled dreaming').getAttribute('disabled'),
    ).not.toBeNull();
    expect(screen.getByLabelText('Cron').getAttribute('disabled')).not.toBeNull();
    expect(
      screen.getByRole('combobox', { name: 'Provider' }).getAttribute('disabled'),
    ).not.toBeNull();
    expect(screen.getByLabelText('Dream prompt').getAttribute('disabled')).not.toBeNull();

    await act(async () => {
      load.resolve({ settings: dreamSettings() });
    });
    expect(screen.getByLabelText('Enable scheduled dreaming').getAttribute('disabled')).toBeNull();
  });

  it('ignores an old Dream save response after switching agents', async () => {
    const firstLoad = deferred<{ settings: ReturnType<typeof dreamSettings> }>();
    const save = deferred<{ settings: ReturnType<typeof dreamSettings> }>();
    const secondLoad = deferred<{ settings: ReturnType<typeof dreamSettings> }>();
    apiMock.mockImplementation((_path, init) => {
      if (init?.method === 'PUT') return save.promise;
      return apiMock.mock.calls.filter(([requestPath]) => requestPath.includes('/dream-settings'))
        .length === 1
        ? firstLoad.promise
        : secondLoad.promise;
    });
    const view = render(<AgentDreams agentId="smatchet" savedProviders={[]} />);
    await act(async () => {
      firstLoad.resolve({ settings: dreamSettings({ prompt: 'Agent A' }) });
    });
    await screen.findByDisplayValue('Agent A');
    fireEvent.change(screen.getByLabelText('Dream prompt'), {
      target: { value: 'Updated Dream prompt' },
    });
    fireEvent.blur(screen.getByLabelText('Dream prompt'));
    fireEvent.click(screen.getByText('Save changes'));
    expect(screen.getByLabelText('Dream prompt').getAttribute('disabled')).not.toBeNull();
    expect(apiMock.mock.calls.find(([, init]) => init?.method === 'PUT')?.[0]).toBe(
      '/api/agents/smatchet/dream-settings',
    );

    view.rerender(<AgentDreams agentId="node-1::hatchet" savedProviders={[]} />);
    await act(async () => {
      secondLoad.resolve({ settings: dreamSettings({ prompt: 'Agent B' }) });
    });
    await screen.findByDisplayValue('Agent B');
    await act(async () => {
      save.resolve({ settings: dreamSettings({ prompt: 'Old save' }) });
    });

    expect(screen.getByDisplayValue('Agent B')).toBeTruthy();
    expect(screen.getByLabelText('Dream prompt').getAttribute('disabled')).toBeNull();
  });

  it('shows an unavailable persisted Dream model instead of pretending it inherits', async () => {
    apiMock.mockResolvedValue({
      settings: {
        enabled: false,
        cron: '0 4 * * *',
        timezone: 'UTC',
        prompt: '',
        modelConnectionId: 'removed-connection',
        model: 'gone-model',
      },
    });
    render(<AgentDreams agentId="smatchet" savedProviders={[]} />);

    expect(await screen.findByText('Configured connection (unavailable)')).toBeTruthy();
    expect((screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement).value).toBe(
      'gone-model',
    );
  });

  it('shows an unconfigured effective model and its resolution error', async () => {
    apiMock.mockResolvedValue({
      settings: { enabled: false, cron: '0 4 * * *', timezone: 'UTC', prompt: '' },
      effectiveModel: null,
      modelResolutionError: 'No chat model is configured for this agent.',
    });
    render(<AgentDreams agentId="smatchet" savedProviders={[]} />);

    expect(await screen.findByText('Effective model: Unconfigured')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain(
      'Model resolution error: No chat model is configured for this agent.',
    );
  });

  it('shows the resolved effective Dream model', async () => {
    apiMock.mockResolvedValue({
      settings: { enabled: false, cron: '0 4 * * *', timezone: 'UTC', prompt: '' },
      effectiveModel: { modelConnectionId: 'connection-1', model: 'model-1' },
    });
    render(
      <AgentDreams
        agentId="smatchet"
        savedProviders={[
          {
            id: 'connection-1',
            provider: 'Claude',
            apiType: 'anthropic-messages',
            url: '',
            apiKey: '',
            models: ['model-1'],
          },
        ]}
      />,
    );

    expect(await screen.findByText('Effective model: Claude · model-1')).toBeTruthy();
  });

  it('saves an explicit null model selection when inheritance is chosen', async () => {
    apiMock.mockImplementation((_path, init) =>
      Promise.resolve({
        settings:
          init?.method === 'PUT'
            ? dreamSettings(JSON.parse(init.body as string))
            : dreamSettings({ modelConnectionId: 'connection-1', model: 'model-1' }),
      }),
    );
    render(
      <AgentDreams
        agentId="smatchet"
        savedProviders={[
          {
            id: 'connection-1',
            provider: 'Claude',
            apiType: 'anthropic-messages',
            url: '',
            apiKey: '',
            models: ['model-1'],
          },
        ]}
      />,
    );

    await waitFor(() =>
      expect((screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement).value).toBe(
        'model-1',
      ),
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Provider' }), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save changes'));

    await waitFor(() =>
      expect(apiMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true),
    );
    const [, init] = apiMock.mock.calls.find(([, request]) => request?.method === 'PUT')!;
    expect(JSON.parse(init?.body as string)).toMatchObject({
      modelConnectionId: null,
      model: null,
    });
  });

  it('keeps Mod minimums visible without offering grants for mod-authorized tools', async () => {
    apiMock.mockImplementation((path, init) => {
      if (path.endsWith('/tool-reasoning'))
        return Promise.resolve({
          ok: true,
          nativeTools: [],
          efforts: ['off', 'medium'],
          overrides: [],
        });
      if (path.endsWith('/mcp-tools') && init?.method === 'PUT')
        return Promise.resolve({
          ok: true,
          agentId: 'smatchet',
          tools: JSON.parse(init.body as string).tools,
        });
      if (path.endsWith('/mcp-tools'))
        return Promise.resolve({
          tools: [
            { connectionId: 'mod.lore', toolName: 'search', enabled: true },
            { connectionId: 'mod.only', toolName: 'private', enabled: true },
            { connectionId: 'mod.lore', toolName: 'write', enabled: true },
          ],
        });
      return Promise.resolve({
        connections: [
          {
            id: 'mod.lore',
            name: 'Lore',
            transport: 'mod',
            baseUrl: null,
            command: null,
            args: [],
            enabled: true,
            apiKeyConfigured: false,
            tools: [
              { name: 'search', availability: 'mod-authorized' },
              { name: 'write', availability: 'grant-required', description: 'Write lore' },
            ],
          },
          {
            id: 'mod.only',
            name: 'GSS',
            transport: 'mod',
            baseUrl: null,
            command: null,
            args: [],
            enabled: true,
            apiKeyConfigured: false,
            tools: [{ name: 'private', availability: 'mod-authorized' }],
          },
        ],
      });
    });
    render(
      <ConfirmProvider>
        <AgentMcpTools agentId="smatchet" />
      </ConfirmProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Lore / }));
    expect(screen.getByRole('checkbox', { name: /write/ })).toBeTruthy();
    expect(screen.getByLabelText('Minimum effort for search')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Tool source'), {
      target: { value: JSON.stringify('mod.only') },
    });
    expect(screen.queryByText('mod.only')).toBeNull();
    expect(screen.getByLabelText('Minimum effort for private')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /search|private/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Tool source'), {
      target: { value: JSON.stringify('mod.lore') },
    });
    const write = screen.getByRole('checkbox', { name: /write/ });
    fireEvent.click(write);
    fireEvent.click(
      screen.getAllByText('Save changes').find((btn) => !(btn as HTMLButtonElement).disabled)!,
    );
    await waitFor(() =>
      expect(
        apiMock.mock.calls.filter(
          ([path, init]) => path.endsWith('/mcp-tools') && init?.method === 'PUT',
        ),
      ).toHaveLength(1),
    );
    expect(
      JSON.parse(
        apiMock.mock.calls.find(
          ([path, request]) => path.endsWith('/mcp-tools') && request?.method === 'PUT',
        )![1]!.body as string,
      ),
    ).toEqual({
      tools: [
        { connectionId: 'mod.lore', toolName: 'search', enabled: true },
        { connectionId: 'mod.only', toolName: 'private', enabled: true },
      ],
    });
    await waitFor(() => expect((write as HTMLInputElement).disabled).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
    expect((write as HTMLInputElement).checked).toBe(false);
    fireEvent.click(write);
    fireEvent.click(
      screen.getAllByText('Save changes').find((btn) => !(btn as HTMLButtonElement).disabled)!,
    );
    await waitFor(() =>
      expect(
        apiMock.mock.calls.filter(
          ([path, init]) => path.endsWith('/mcp-tools') && init?.method === 'PUT',
        ),
      ).toHaveLength(2),
    );
    const writes = apiMock.mock.calls.filter(
      ([path, request]) => path.endsWith('/mcp-tools') && request?.method === 'PUT',
    );
    expect(JSON.parse(writes[1][1]!.body as string)).toEqual({
      tools: [
        { connectionId: 'mod.lore', toolName: 'search', enabled: true },
        { connectionId: 'mod.only', toolName: 'private', enabled: true },
        { connectionId: 'mod.lore', toolName: 'write', enabled: true },
      ],
    });
    await waitFor(() => expect((write as HTMLInputElement).disabled).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
    expect((write as HTMLInputElement).checked).toBe(true);
  });

  it.each([
    ['profile documents', (agentId: string) => <AgentProfileDocuments agentId={agentId} />],
    ['dream settings', (agentId: string) => <AgentDreams agentId={agentId} savedProviders={[]} />],
    ['MCP grants', (agentId: string) => <AgentMcpTools agentId={agentId} />],
  ])('aborts obsolete %s requests when agent ownership changes', (_label, section) => {
    const view = render(section('smatchet'));
    const firstSignals = pendingRequestSignals();
    expect(firstSignals.length).toBeGreaterThan(0);
    firstSignals.forEach((signal) => expect(signal.aborted).toBe(false));

    act(() => view.rerender(section('node-1::hatchet')));

    firstSignals.forEach((signal) => expect(signal.aborted).toBe(true));
    const currentSignals = pendingRequestSignals().slice(firstSignals.length);
    expect(currentSignals.length).toBeGreaterThan(0);
    currentSignals.forEach((signal) => expect(signal.aborted).toBe(false));
  });
});
