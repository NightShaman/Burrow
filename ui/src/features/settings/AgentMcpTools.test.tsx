import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { UnsavedChangesProvider, useUnsavedNavigation } from '../../app/UnsavedChanges';
import { AgentMcpTools } from './AgentMcpTools';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
async function showServer() {
  fireEvent.click(await screen.findByRole('button', { name: /^Server .*grants/ }));
}
const apiMock = vi.mocked(api);

const emptyPolicy = { ok: true, nativeTools: [], efforts: ['off', 'medium'], overrides: [] };
const connection = {
  id: 'server',
  name: 'Server',
  transport: 'http' as const,
  baseUrl: 'http://server',
  command: null,
  args: [],
  enabled: true,
  apiKeyConfigured: false,
  tools: [{ name: 'alpha' }, { name: 'beta' }],
};

function Destination() {
  const navigate = useUnsavedNavigation();
  return (
    <button onClick={() => navigate(() => document.body.setAttribute('data-left', 'yes'))}>
      Leave settings
    </button>
  );
}

function putBodies() {
  return apiMock.mock.calls
    .filter(([path, init]) => path.endsWith('/mcp-tools') && init?.method === 'PUT')
    .map(([, init]) => JSON.parse(init!.body as string));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  document.body.removeAttribute('data-left');
});

it('explicitly saves a tool toggle as the complete accepted grant set after Save changes', async () => {
  apiMock.mockImplementation((path, init) => {
    if (path.endsWith('/tool-reasoning')) return Promise.resolve(emptyPolicy);
    if (init?.method === 'PUT')
      return Promise.resolve({ ok: true, agentId: 'smatchet', ...JSON.parse(init.body as string) });
    if (path === '/api/settings/mcp-connections')
      return Promise.resolve({ connections: [connection] });
    return Promise.resolve({
      tools: [{ connectionId: 'server', toolName: 'alpha', enabled: true }],
    });
  });
  render(<AgentMcpTools agentId="smatchet" />);

  await showServer();
  const beta = await screen.findByRole('checkbox', { name: 'beta' });
  expect(screen.queryByRole('button', { name: 'Save MCP tools' })).toBeNull();
  fireEvent.click(beta);
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );

  await waitFor(() =>
    expect(putBodies()).toEqual([
      {
        tools: [
          { connectionId: 'server', toolName: 'alpha', enabled: true },
          { connectionId: 'server', toolName: 'beta', enabled: true },
        ],
      },
    ]),
  );
  await waitFor(() => expect((beta as HTMLInputElement).disabled).toBe(false));
});

it('keeps a failed grant draft guarded, saves the combined grant draft on retry', async () => {
  let writes = 0;
  apiMock.mockImplementation((path, init) => {
    if (path.endsWith('/tool-reasoning')) return Promise.resolve(emptyPolicy);
    if (init?.method === 'PUT')
      return ++writes === 1
        ? Promise.reject(new Error('offline'))
        : Promise.resolve({ ok: true, agentId: 'smatchet', ...JSON.parse(init.body as string) });
    if (path === '/api/settings/mcp-connections')
      return Promise.resolve({ connections: [connection] });
    return Promise.resolve({
      tools: [{ connectionId: 'server', toolName: 'alpha', enabled: true }],
    });
  });
  render(
    <UnsavedChangesProvider>
      <AgentMcpTools agentId="smatchet" />
      <Destination />
    </UnsavedChangesProvider>,
  );

  await showServer();
  const alpha = await screen.findByRole('checkbox', { name: 'alpha' });
  const beta = screen.getByRole('checkbox', { name: 'beta' });
  fireEvent.click(alpha);
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await screen.findByText('Could not save MCP tools: offline');
  expect((alpha as HTMLInputElement).checked).toBe(false);

  fireEvent.click(screen.getByText('Leave settings'));
  expect(screen.getAllByText('Unsaved changes')[0]).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
  expect(document.body.getAttribute('data-left')).toBeNull();
  expect((alpha as HTMLInputElement).checked).toBe(false);

  fireEvent.click(beta);
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await waitFor(() => expect(putBodies()).toHaveLength(2));
  expect(putBodies()[1]).toEqual({
    tools: [{ connectionId: 'server', toolName: 'beta', enabled: true }],
  });
  await waitFor(() => expect(screen.queryByText('Unsaved changes')).toBeNull());
});

it('resumes navigation queued behind an acknowledged grant save', async () => {
  const write = deferred<{
    ok: true;
    agentId: string;
    tools: { connectionId: string; toolName: string; enabled: boolean }[];
  }>();
  apiMock.mockImplementation((path, init) => {
    if (path.endsWith('/tool-reasoning')) return Promise.resolve(emptyPolicy);
    if (init?.method === 'PUT') return write.promise;
    if (path === '/api/settings/mcp-connections')
      return Promise.resolve({ connections: [connection] });
    return Promise.resolve({ tools: [] });
  });
  render(
    <UnsavedChangesProvider>
      <AgentMcpTools agentId="smatchet" />
      <Destination />
    </UnsavedChangesProvider>,
  );
  await showServer();
  fireEvent.click(await screen.findByRole('checkbox', { name: 'beta' }));
  fireEvent.click(screen.getByText('Leave settings'));
  expect(document.body.getAttribute('data-left')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await act(async () =>
    write.resolve({
      ok: true,
      agentId: 'smatchet',
      tools: [{ connectionId: 'server', toolName: 'beta', enabled: true }],
    }),
  );
  await waitFor(() => expect(document.body.getAttribute('data-left')).toBe('yes'));
  expect(putBodies()).toHaveLength(1);
});

it('does not let an old agent save completion take ownership of the current agent draft', async () => {
  const oldSave = deferred<object>();
  apiMock.mockImplementation((path, init) => {
    if (path.endsWith('/tool-reasoning')) return Promise.resolve(emptyPolicy);
    if (init?.method === 'PUT') return oldSave.promise;
    if (path === '/api/settings/mcp-connections')
      return Promise.resolve({ connections: [connection] });
    return Promise.resolve({ tools: [] });
  });
  const view = render(<AgentMcpTools agentId="a" />);
  await showServer();
  const beta = await screen.findByRole('checkbox', { name: 'beta' });
  fireEvent.click(beta);
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await waitFor(() => expect(putBodies()).toHaveLength(1));

  view.rerender(<AgentMcpTools agentId="node-1::b" />);
  await showServer();
  await waitFor(() =>
    expect((screen.getByRole('checkbox', { name: 'beta' }) as HTMLInputElement).disabled).toBe(
      false,
    ),
  );
  expect((screen.getByRole('checkbox', { name: 'beta' }) as HTMLInputElement).checked).toBe(false);
  await act(async () => {
    oldSave.resolve({
      ok: true,
      agentId: 'a',
      tools: [{ connectionId: 'server', toolName: 'beta', enabled: true }],
    });
  });
  expect((screen.getByRole('checkbox', { name: 'beta' }) as HTMLInputElement).checked).toBe(false);
});

it('preserves enabled and disabled undiscovered grants and historical mod grants across toggles and retry', async () => {
  const preserved = [
    { connectionId: 'server', toolName: 'undiscovered', enabled: true },
    { connectionId: 'server', toolName: 'disabled-undiscovered', enabled: false },
    { connectionId: 'missing-server', toolName: 'hidden', enabled: true },
    { connectionId: 'missing-server', toolName: 'disabled-hidden', enabled: false },
    { connectionId: 'mod', toolName: 'managed', enabled: false },
  ];
  let writes = 0;
  apiMock.mockImplementation((path, init) => {
    if (path.endsWith('/tool-reasoning')) return Promise.resolve(emptyPolicy);
    if (init?.method === 'PUT') {
      if (++writes === 1) return Promise.reject(new Error('offline'));
      return Promise.resolve({
        ok: true,
        agentId: 'smatchet',
        tools: JSON.parse(init.body as string)
          .tools.toReversed()
          .map((tool: object) => ({ ...tool, connectionName: 'Backend name' })),
      });
    }
    if (path === '/api/settings/mcp-connections')
      return Promise.resolve({
        connections: [
          connection,
          {
            ...connection,
            id: 'mod',
            transport: 'mod',
            tools: [{ name: 'managed', availability: 'mod-authorized' }],
          },
        ],
      });
    return Promise.resolve({
      tools: [...preserved, { connectionId: 'server', toolName: 'alpha', enabled: true }],
    });
  });
  render(
    <UnsavedChangesProvider>
      <AgentMcpTools agentId="smatchet" />
      <Destination />
    </UnsavedChangesProvider>,
  );
  await showServer();
  const beta = await screen.findByRole('checkbox', { name: 'beta' });
  fireEvent.click(beta);
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await screen.findByText('Could not save MCP tools: offline');
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Retry failed MCP tool changes' })).toBeNull(),
  );
  fireEvent.click(screen.getByRole('button', { name: /Revoke all/ }));
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await waitFor(() => expect(putBodies()).toHaveLength(3));
  expect(putBodies()[0]).toEqual({
    tools: [
      ...preserved,
      { connectionId: 'server', toolName: 'alpha', enabled: true },
      { connectionId: 'server', toolName: 'beta', enabled: true },
    ],
  });
  expect(putBodies()[1]).toEqual(putBodies()[0]);
  expect(putBodies()[2]).toEqual({ tools: preserved });
  await waitFor(() => expect((beta as HTMLInputElement).disabled).toBe(false));
  fireEvent.click(screen.getByText('Leave settings'));
  expect(document.body.getAttribute('data-left')).toBe('yes');
});

it.each([
  ['empty object', {}],
  ['null', null],
  ['ok-only', { ok: true }],
  [
    'wrong agent',
    {
      ok: true,
      agentId: 'other',
      tools: [{ connectionId: 'server', toolName: 'beta', enabled: true }],
    },
  ],
  [
    'negative acknowledgement',
    {
      ok: false,
      agentId: 'smatchet',
      tools: [{ connectionId: 'server', toolName: 'beta', enabled: true }],
    },
  ],
  ['missing tools', { ok: true, agentId: 'smatchet' }],
  [
    'malformed row',
    {
      ok: true,
      agentId: 'smatchet',
      tools: [{ connectionId: 'server', toolName: 'beta', enabled: 'true' }],
    },
  ],
  ['mismatched grant set', { ok: true, agentId: 'smatchet', tools: [] }],
  [
    'wrong tool',
    {
      ok: true,
      agentId: 'smatchet',
      tools: [{ connectionId: 'server', toolName: 'alpha', enabled: true }],
    },
  ],
  [
    'wrong enabled value',
    {
      ok: true,
      agentId: 'smatchet',
      tools: [{ connectionId: 'server', toolName: 'beta', enabled: false }],
    },
  ],
])(
  'treats a malformed 200 (%s) as failure, retaining the draft, error, navigation guard and retry',
  async (_name, response) => {
    let writes = 0;
    apiMock.mockImplementation((path, init) => {
      if (path.endsWith('/tool-reasoning')) return Promise.resolve(emptyPolicy);
      if (init?.method === 'PUT')
        return Promise.resolve(
          ++writes === 1
            ? response
            : { ok: true, agentId: 'smatchet', ...JSON.parse(init.body as string) },
        );
      if (path === '/api/settings/mcp-connections')
        return Promise.resolve({ connections: [connection] });
      return Promise.resolve({ tools: [] });
    });
    render(
      <UnsavedChangesProvider>
        <AgentMcpTools agentId="smatchet" />
        <Destination />
      </UnsavedChangesProvider>,
    );
    await showServer();
    const beta = await screen.findByRole('checkbox', { name: 'beta' });
    fireEvent.click(beta);
    fireEvent.click(
      screen
        .getAllByText('Save changes')
        .find((button) => !(button as HTMLButtonElement).disabled)!,
    );
    await screen.findByText(
      'Could not save MCP tools: Invalid MCP tool save acknowledgement. Retry the change.',
    );
    expect((beta as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByText('Leave settings'));
    expect(screen.getAllByText('Unsaved changes')[0]).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    expect(document.body.getAttribute('data-left')).toBeNull();
    fireEvent.click(
      screen
        .getAllByText('Save changes')
        .find((button) => !(button as HTMLButtonElement).disabled)!,
    );
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(putBodies()).toEqual([
      { tools: [{ connectionId: 'server', toolName: 'beta', enabled: true }] },
      { tools: [{ connectionId: 'server', toolName: 'beta', enabled: true }] },
    ]);
    fireEvent.click(screen.getByText('Leave settings'));
    expect(document.body.getAttribute('data-left')).toBe('yes');
  },
);

it('does not advance the accepted set after a malformed acknowledgement before another toggle', async () => {
  let writes = 0;
  apiMock.mockImplementation((path, init) => {
    if (path.endsWith('/tool-reasoning')) return Promise.resolve(emptyPolicy);
    if (init?.method === 'PUT')
      return Promise.resolve(
        ++writes === 1 ? {} : { ok: true, agentId: 'smatchet', ...JSON.parse(init.body as string) },
      );
    if (path === '/api/settings/mcp-connections')
      return Promise.resolve({ connections: [connection] });
    return Promise.resolve({
      tools: [{ connectionId: 'server', toolName: 'alpha', enabled: true }],
    });
  });
  render(<AgentMcpTools agentId="smatchet" />);
  await showServer();
  fireEvent.click(await screen.findByRole('checkbox', { name: 'alpha' }));
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('checkbox', { name: 'beta' }));
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await waitFor(() => expect(putBodies()).toHaveLength(2));
  expect(putBodies()[1]).toEqual({
    tools: [{ connectionId: 'server', toolName: 'beta', enabled: true }],
  });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('accepts the backend resource agent ID for a qualified agent and rejects acknowledgements dropping preserved rows', async () => {
  const hidden = { connectionId: 'server', toolName: 'undiscovered', enabled: false };
  let writes = 0;
  apiMock.mockImplementation((path, init) => {
    if (path.endsWith('/tool-reasoning')) return Promise.resolve(emptyPolicy);
    if (init?.method === 'PUT') {
      const tools = JSON.parse(init.body as string).tools;
      return Promise.resolve({
        ok: true,
        agentId: 'smatchet',
        tools:
          ++writes === 1
            ? tools.filter((tool: { toolName: string }) => tool.toolName !== 'undiscovered')
            : tools,
      });
    }
    if (path === '/api/settings/mcp-connections')
      return Promise.resolve({ connections: [connection] });
    return Promise.resolve({ tools: [hidden] });
  });
  render(<AgentMcpTools agentId="node-1::smatchet" />);
  await showServer();
  fireEvent.click(await screen.findByRole('checkbox', { name: 'beta' }));
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await screen.findByRole('alert');
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(putBodies()).toEqual(
    Array(2).fill({ tools: [hidden, { connectionId: 'server', toolName: 'beta', enabled: true }] }),
  );
  expect(
    apiMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([path]) => path),
  ).toEqual(Array(2).fill('/api/agents/smatchet/mcp-tools'));
});

it('persists exact global minimums independently of agent grants, including Mod and native names and new discoveries', async () => {
  const connections = [
    connection,
    { ...connection, id: 'second', name: 'Second' },
    {
      ...connection,
      id: 'mod.example',
      name: 'Mod: Example',
      transport: 'mod',
      tools: [{ name: 'alpha', availability: 'mod-authorized' }],
    },
  ];
  const writes: unknown[] = [];
  let overrides: { connectionId: string | null; toolName: string; effort: string }[] = [];
  apiMock.mockImplementation(async (path, init) => {
    if (path.endsWith('/mcp-tools')) return { tools: [] };
    if (path.endsWith('/mcp-connections')) return { connections };
    if (path !== '/api/settings/tool-reasoning') throw Error(path);
    if (init?.method === 'POST') {
      const row = JSON.parse(String(init.body));
      writes.push(row);
      overrides = overrides.filter(
        (o) => o.connectionId !== row.connectionId || o.toolName !== row.toolName,
      );
      if (row.effort !== null) overrides.push(row);
    }
    return { ok: true, nativeTools: ['alpha'], efforts: ['off', 'medium', 'high'], overrides };
  });
  const host = document.createElement('div');
  document.body.append(host);
  const element = <AgentMcpTools agentId="agent" overflowTarget={host} />;
  const view = render(element);
  const select = () => screen.getByLabelText('Minimum effort for alpha') as HTMLSelectElement;
  const set = async (effort: string) => {
    fireEvent.change(select(), { target: { value: effort } });
    fireEvent.click(
      screen
        .getAllByText('Save changes')
        .find((button) => !(button as HTMLButtonElement).disabled)!,
    );
    await waitFor(() => expect(select().disabled).toBe(false));
    expect(select().value).toBe(effort);
  };
  await showServer();
  await screen.findByLabelText('Minimum effort for alpha');
  expect(select().selectedOptions[0].text).toBe('Inherit · Medium');
  await set('high');
  fireEvent.change(screen.getByLabelText('Tool source'), {
    target: { value: (screen.getByRole('option', { name: 'Second' }) as HTMLOptionElement).value },
  });
  expect(select().value).toBe('');
  await set('medium');
  fireEvent.change(screen.getByLabelText('Tool source'), {
    target: {
      value: (screen.getByRole('option', { name: 'Mod: Example' }) as HTMLOptionElement).value,
    },
  });
  expect(screen.queryByRole('checkbox')).toBeNull();
  await set('off');
  fireEvent.change(screen.getByLabelText('Tool source'), {
    target: { value: (screen.getByRole('option', { name: 'Native' }) as HTMLOptionElement).value },
  });
  expect(select().selectedOptions[0].text).toBe('Inherit · None');
  await set('high');
  view.unmount();
  connection.tools.push({ name: 'fresh' });
  const second = render(element);
  try {
    await showServer();
    await screen.findByLabelText('Minimum effort for fresh');
    expect((screen.getByLabelText('Minimum effort for fresh') as HTMLSelectElement).value).toBe('');
    expect(select().value).toBe('high');
    await set('');
    fireEvent.change(screen.getByLabelText('Tool source'), {
      target: {
        value: (screen.getByRole('option', { name: 'Second' }) as HTMLOptionElement).value,
      },
    });
    expect(select().value).toBe('medium');
    fireEvent.change(screen.getByLabelText('Tool source'), {
      target: {
        value: (screen.getByRole('option', { name: 'Mod: Example' }) as HTMLOptionElement).value,
      },
    });
    expect(select().value).toBe('off');
    fireEvent.change(screen.getByLabelText('Tool source'), {
      target: {
        value: (screen.getByRole('option', { name: 'Native' }) as HTMLOptionElement).value,
      },
    });
    expect(select().value).toBe('high');
    expect(writes).toEqual(
      [
        ['server', 'high'],
        ['second', 'medium'],
        ['mod.example', 'off'],
        [null, 'high'],
        ['server', null],
      ].map(([connectionId, effort]) => ({ connectionId, toolName: 'alpha', effort })),
    );
    expect(putBodies()).toEqual([]);
  } finally {
    connection.tools.pop();
    second.unmount();
    host.remove();
  }
});

it('never presents an unacknowledged policy write as saved or breaks grants on policy failure', async () => {
  apiMock.mockImplementation(async (path) => {
    if (path.endsWith('/mcp-connections')) return { connections: [connection] };
    if (path.endsWith('/mcp-tools')) return { tools: [] };
    return { ok: true, nativeTools: [], efforts: ['high'], overrides: [] };
  });
  render(<AgentMcpTools agentId="agent" />);
  await showServer();
  fireEvent.change(await screen.findByLabelText('Minimum effort for alpha'), {
    target: { value: 'high' },
  });
  fireEvent.click(
    screen.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await screen.findByText(/Could not verify/);
  expect((screen.getByLabelText('Minimum effort for alpha') as HTMLSelectElement).value).toBe(
    'high',
  );
  expect((screen.getByRole('checkbox', { name: 'alpha' }) as HTMLInputElement).disabled).toBe(
    false,
  );
  fireEvent.click(
    screen.getAllByText('Discard').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  expect(
    ((await screen.findByLabelText('Minimum effort for alpha')) as HTMLSelectElement).value,
  ).toBe('');
});
