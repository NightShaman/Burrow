import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Tasks } from './TasksPage';
import { ConfirmProvider } from '../../app/ConfirmDialog';
const a = {
  id: 'a',
  projectId: 'p',
  title: 'Task A',
  description: '',
  status: 'todo',
  priority: 'normal',
  assignedAgentId: 'agent',
  metadata: {},
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
};
const b = { ...a, id: 'b', title: 'Task B' };
const response = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each(['save', 'delete', 'execute', 'failure', 'reopen'])(
  'late %s completion preserves the newer task editor',
  async (operation) => {
    let finish!: (v: Response) => void;
    const pending = new Promise<Response>((r) => (finish = r));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/workflow-waits?'))
          return response({ waits: [], hasMore: false, nextCursor: null });
        if (url.endsWith('/projects'))
          return response({ projects: [{ id: 'p', name: 'Project' }] });
        if (
          (url.endsWith('/tasks/a') && ['PATCH', 'DELETE'].includes(init?.method ?? '')) ||
          url.endsWith('/tasks/a/execute')
        )
          return pending;
        if (url.includes('/tasks/a/')) return response({ activities: [], attachments: [] });
        if (url.includes('/tasks/b/')) return response({ activities: [], attachments: [] });
        return response({ tasks: [a, b] });
      }),
    );
    const onDispatch = vi.fn();
    render(
      <ConfirmProvider>
        <Tasks agents={[]} onDispatch={onDispatch} />
      </ConfirmProvider>,
    );
    fireEvent.click(await screen.findByText('Task A'));
    fireEvent.click(
      screen.getByRole('button', {
        name:
          operation === 'delete'
            ? /⌫ Delete/
            : operation === 'execute'
              ? /Execute/
              : 'Save changes',
      }),
    );
    if (operation === 'delete') {
      fireEvent.click(await screen.findByRole('button', { name: 'Delete task' }));
      await act(async () => {});
    }
    fireEvent.click(screen.getByRole('button', { name: 'Close task editor' }));
    fireEvent.click(screen.getByText(operation === 'reopen' ? 'Task A' : 'Task B'));
    fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
      target: { value: 'B unsaved valuable edit' },
    });
    expect((screen.getByRole('textbox', { name: /Title/ }) as HTMLInputElement).value).toBe(
      'B unsaved valuable edit',
    );
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    await act(async () => {
      finish(
        operation === 'failure'
          ? new Response('failure', { status: 500 })
          : response({ task: a, execution: { sessionId: 's', agentId: 'agent' } }),
      );
      await pending;
    });
    expect(screen.getByRole('dialog', { name: 'Edit task' })).toBeTruthy();
    expect(screen.getByDisplayValue('B unsaved valuable edit')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(onDispatch).not.toHaveBeenCalled();
  },
);

it.each(['success', 'failure'])(
  'late project save %s preserves a newly opened project draft',
  async (outcome) => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PATCH') return pending;
        if (String(input).endsWith('/projects'))
          return response({ projects: [{ id: 'p', name: 'Project' }] });
        return response({ tasks: [a, b] });
      }),
    );
    render(
      <ConfirmProvider>
        <Tasks agents={[]} />
      </ConfirmProvider>,
    );
    await screen.findByText('Task A');
    fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save project' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Project name/ }), {
      target: { value: 'New project draft' },
    });
    await act(async () => {
      finish(
        outcome === 'success'
          ? response({ project: { id: 'p', name: 'Saved project' } })
          : new Response('failure', { status: 500 }),
      );
      await pending;
    });
    expect(screen.getByDisplayValue('New project draft')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Save project' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

it.each([false, true])(
  'queues documents and retries upload failures without recreating the task (%s)',
  async (fail) => {
    let creates = 0;
    const uploads: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/projects'))
          return response({ projects: [{ id: 'p', name: 'Project' }] });
        if (url.endsWith('/attachments') && init?.method === 'POST') {
          uploads.push(JSON.parse(String(init.body)).name);
          if (fail && uploads.length === 2) return new Response('Upload failed', { status: 500 });
          return response({});
        }
        if (url.endsWith('/tasks') && init?.method === 'POST') {
          creates++;
          return response({ task: a });
        }
        if (url.endsWith('/tasks/a') && init?.method === 'PATCH') return response({ task: a });
        if (url.includes('/tasks/a/')) return response({ attachments: [], events: [] });
        return response({ tasks: [] });
      }),
    );
    render(
      <ConfirmProvider>
        <Tasks agents={[]} />
      </ConfirmProvider>,
    );
    await vi.waitFor(() =>
      expect((screen.getByRole('button', { name: /New task/ }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: /New task/ }));
    fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
      target: { value: 'Task A' },
    });
    fireEvent.change(screen.getByLabelText('Attach document'), {
      target: { files: [new File(['a'], 'first.txt'), new File(['b'], 'second.txt')] },
    });
    expect(screen.getByRole('button', { name: 'Remove first.txt' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    if (fail) {
      await screen.findByText(/Task saved, but a document/);
      expect(screen.queryByRole('button', { name: 'Remove first.txt' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Remove second.txt' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    }
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(creates).toBe(1);
    expect(uploads).toEqual(
      fail ? ['first.txt', 'second.txt', 'second.txt'] : ['first.txt', 'second.txt'],
    );
  },
);

it('hides disabled assignee choices without losing existing task attribution or assignment on save', async () => {
  const agent = {
    id: 'agent',
    name: 'Disabled colleague',
    enabled: false,
    activity: 'Working',
    avatar: '',
    context: null,
    provider: '',
    model: '',
    effort: '',
    temperature: 0,
    workspace: '',
    files: [],
    subagents: [],
  };
  const writes: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') {
        writes.push(JSON.parse(String(init.body)));
        return response({ task: a });
      }
      if (url.endsWith('/projects')) return response({ projects: [{ id: 'p', name: 'Project' }] });
      if (url.includes('/tasks/a/')) return response({ activities: [], attachments: [] });
      return response({ tasks: [a] });
    }),
  );
  render(
    <ConfirmProvider>
      <Tasks
        agents={[agent, { ...agent, id: 'enabled', name: 'Available colleague', enabled: true }]}
      />
    </ConfirmProvider>,
  );
  fireEvent.click(await screen.findByText('Task A'));
  expect(screen.getAllByText('Owner · Disabled colleague').length).toBeGreaterThan(0);
  expect(screen.queryByRole('option', { name: 'Disabled colleague' })).toBeNull();
  expect(screen.getByRole('option', { name: 'Available colleague' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await vi.waitFor(() =>
    expect(writes).toEqual([expect.objectContaining({ assignedAgentId: 'agent' })]),
  );
});

it.each(['success', 'failure'])(
  'retains newer task text in the same editor after delayed save %s',
  async (outcome) => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => (finish = resolve));
    const writes: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/projects'))
          return response({ projects: [{ id: 'p', name: 'Project' }] });
        if (url.endsWith('/tasks/a') && init?.method === 'PATCH') {
          writes.push(JSON.parse(String(init.body)));
          return pending;
        }
        if (url.includes('/tasks/a/')) return response({ activities: [], attachments: [] });
        return response({ tasks: [a] });
      }),
    );
    render(
      <ConfirmProvider>
        <Tasks agents={[]} />
      </ConfirmProvider>,
    );
    fireEvent.click(await screen.findByText('Task A'));
    fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
      target: { value: 'Submitted' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
      target: { value: 'New unsaved work' },
    });
    await act(async () => {
      finish(
        outcome === 'success'
          ? response({ task: { ...a, title: 'Submitted' } })
          : new Response('failure', { status: 500 }),
      );
      await pending;
    });
    expect(writes).toEqual([expect.objectContaining({ title: 'Submitted' })]);
    expect(screen.getByRole('dialog', { name: 'Edit task' })).toBeTruthy();
    expect(screen.getByDisplayValue('New unsaved work')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  },
);

it.each(['success', 'failure'])(
  'retains newer project text in the same editor after delayed save %s',
  async (outcome) => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => (finish = resolve));
    const writes: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          writes.push(JSON.parse(String(init.body)));
          return pending;
        }
        if (String(input).endsWith('/projects'))
          return response({ projects: [{ id: 'p', name: 'Project' }] });
        return response({ tasks: [a] });
      }),
    );
    render(
      <ConfirmProvider>
        <Tasks agents={[]} />
      </ConfirmProvider>,
    );
    await screen.findByText('Task A');
    fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Project name/ }), {
      target: { value: 'Submitted' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save project' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Project name/ }), {
      target: { value: 'New unsaved work' },
    });
    await act(async () => {
      finish(
        outcome === 'success'
          ? response({ project: { id: 'p', name: 'Submitted' } })
          : new Response('failure', { status: 500 }),
      );
      await pending;
    });
    expect(writes).toEqual([expect.objectContaining({ name: 'Submitted' })]);
    expect(screen.getByDisplayValue('New unsaved work')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Save project' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  },
);

it('keeps newer create-task text when a queued document upload fails after creation', async () => {
  let finish!: (value: Response) => void;
  const pendingUpload = new Promise<Response>((resolve) => (finish = resolve));
  let creates = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/projects')) return response({ projects: [{ id: 'p', name: 'Project' }] });
      if (url.endsWith('/tasks') && init?.method === 'POST') {
        creates++;
        return response({ task: { ...a, title: 'Submitted' } });
      }
      if (url.endsWith('/attachments') && init?.method === 'POST') return pendingUpload;
      if (url.includes('/tasks/a/')) return response({ attachments: [], events: [] });
      return response({ tasks: [] });
    }),
  );
  render(
    <ConfirmProvider>
      <Tasks agents={[]} />
    </ConfirmProvider>,
  );
  // The button exists while the initial project load still disables it.
  await vi.waitFor(() =>
    expect((screen.getByRole('button', { name: /New task/ }) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: /New task/ }));
  fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
    target: { value: 'Submitted' },
  });
  fireEvent.change(screen.getByLabelText('Attach document'), {
    target: { files: [new File(['a'], 'doc.txt')] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
    target: { value: 'New unsaved work' },
  });
  await vi.waitFor(() =>
    expect(
      (fetch as ReturnType<typeof vi.fn>).mock.calls.some(
        ([input, init]) => String(input).endsWith('/attachments') && init?.method === 'POST',
      ),
    ).toBe(true),
  );
  await act(async () => {
    finish(new Response('Upload failed', { status: 500 }));
    await pendingUpload;
  });
  await screen.findByText(/Task saved, but a document/);
  expect(screen.getByDisplayValue('New unsaved work')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove doc.txt' })).toBeTruthy();
  expect(creates).toBe(1);
});

it('creates, edits and clears a project prerequisite without changing workflow status', async () => {
  const c = { ...a, id: 'c', title: 'Foreign task', projectId: 'q' };
  const writes: unknown[] = [];
  const tasks = [a, b, c];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/projects'))
        return response({
          projects: [
            { id: 'p', name: 'Project' },
            { id: 'q', name: 'Other' },
          ],
        });
      if (url.endsWith('/tasks') && init?.method === 'POST') {
        const payload = JSON.parse(String(init.body));
        writes.push(payload);
        const task = { ...a, ...payload, id: 'd' };
        tasks.push(task);
        return response({ task });
      }
      if (init?.method === 'PATCH') {
        const index = tasks.findIndex((task) => url.endsWith(`/tasks/${task.id}`));
        const payload = JSON.parse(String(init.body));
        writes.push(payload);
        tasks[index] = { ...tasks[index], ...payload };
        return response({ task: tasks[index] });
      }
      if (url.endsWith('/tasks')) return response({ tasks });
      return response({ waits: [], activities: [], attachments: [], events: [] });
    }),
  );
  render(
    <ConfirmProvider>
      <Tasks agents={[]} />
    </ConfirmProvider>,
  );
  await screen.findByText('Task A');
  fireEvent.click(screen.getByRole('button', { name: /New task/ }));
  const depends = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Depends on' });
  expect(screen.queryByRole('option', { name: /Foreign task/ })).toBeNull();
  fireEvent.change(depends(), { target: { value: 'b' } });
  const dialog = screen.getByRole('dialog');
  const project = dialog.querySelector('select[name="projectId"]')!;
  fireEvent.change(project, { target: { value: 'q' } });
  expect(depends().value).toBe('');
  expect(screen.getByRole('option', { name: /Foreign task/ })).toBeTruthy();
  fireEvent.change(project, { target: { value: 'p' } });
  fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
    target: { value: 'Dependent task' },
  });
  fireEvent.change(depends(), { target: { value: 'b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  await screen.findByText('Waiting on');
  expect(writes).toEqual([expect.objectContaining({ prerequisiteTaskId: 'b', status: 'todo' })]);
  fireEvent.click(screen.getByText('Dependent task'));
  expect(depends().value).toBe('b');
  expect(screen.queryByRole('option', { name: /Dependent task/ })).toBeNull();
  fireEvent.change(depends(), { target: { value: 'a' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes[1]).toEqual(expect.objectContaining({ prerequisiteTaskId: 'a', status: 'todo' }));
  // The wait is available even if the prerequisite card is filtered out.
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Dependent task' } });
  fireEvent.click(screen.getByRole('button', { name: 'Waiting on: Task A' }));
  expect(screen.getByDisplayValue('Task A')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'done' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await vi.waitFor(() => expect(screen.queryByText('Waiting on')).toBeNull());
  expect(writes[2]).not.toHaveProperty('prerequisiteTaskId');
  fireEvent.click(screen.getByText('Dependent task'));
  expect(depends().value).toBe('a');
  fireEvent.change(depends(), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes[3]).toEqual(expect.objectContaining({ prerequisiteTaskId: null, status: 'todo' }));
});

it('clears the transferred task’s incoming badges immediately without clearing unrelated links', async () => {
  const moving = { ...a, prerequisiteTaskId: 'source' };
  const dependent = { ...b, prerequisiteTaskId: 'a' };
  const second = { ...b, id: 'second', title: 'Second dependent', prerequisiteTaskId: 'a' };
  const indirect = { ...b, id: 'indirect', title: 'Indirect dependent', prerequisiteTaskId: 'b' };
  const source = { ...b, id: 'source', title: 'Source prerequisite' };
  const moved = { ...moving, projectId: 'other', prerequisiteTaskId: null };
  const writes: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/projects'))
        return response({
          projects: [
            { id: 'p', name: 'Project' },
            { id: 'other', name: 'Other' },
          ],
        });
      if (url.endsWith('/tasks/a') && init?.method === 'PATCH') {
        writes.push(JSON.parse(String(init.body)));
        return response({ task: moved });
      }
      if (url.endsWith('/tasks'))
        return response({ tasks: [moving, dependent, second, indirect, source] });
      return response({ activities: [], attachments: [], waits: [] });
    }),
  );
  render(
    <ConfirmProvider>
      <Tasks agents={[]} />
    </ConfirmProvider>,
  );
  const waiting = (title: string) =>
    screen.queryAllByRole('button', { name: `Waiting on: ${title}` });
  const card = await screen.findByRole('button', { name: /Task A.*Project/ });
  expect(waiting('Task A')).toHaveLength(2);
  fireEvent.click(card);
  const project = screen.getByRole('dialog').querySelector('select[name="projectId"]')!;
  fireEvent.change(project, { target: { value: 'other' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes).toEqual([expect.objectContaining({ projectId: 'other' })]);
  expect(writes[0]).not.toHaveProperty('prerequisiteTaskId');
  expect(screen.getByRole('button', { name: /Task A.*Other/ })).toBeTruthy();
  expect(waiting('Task A')).toHaveLength(0);
  expect(waiting('Source prerequisite')).toHaveLength(0);
  expect(waiting('Task B')).toHaveLength(1);
  fireEvent.click(screen.getByText('Second dependent'));
  expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Depends on' }).value).toBe('');
});

it('shows backend prerequisite validation in the editor without discarding the draft', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/projects'))
        return response({ projects: [{ id: 'p', name: 'Project' }] });
      if (init?.method === 'PATCH')
        return Response.json({ error: 'task_prerequisite_cycle' }, { status: 400 });
      if (String(input).endsWith('/tasks'))
        return response({ tasks: [a, { ...b, prerequisiteTaskId: 'a' }] });
      return response({ waits: [], activities: [], attachments: [], events: [] });
    }),
  );
  render(
    <ConfirmProvider>
      <Tasks agents={[]} />
    </ConfirmProvider>,
  );
  fireEvent.click(await screen.findByText('Task A', { selector: 'strong' }));
  const depends = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Depends on' });
  fireEvent.change(depends, { target: { value: 'b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  const alert = await screen.findByRole('alert');
  expect(screen.getByRole('dialog').contains(alert)).toBe(true);
  expect(alert.textContent).toContain('does not depend on this task');
  expect(depends.value).toBe('b');
});
