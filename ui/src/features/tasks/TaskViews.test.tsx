import { projectSkillsBridge } from './projectSkills';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import type { ModPanel } from '../../app/modPanels';
import { Tasks } from './TasksPage';

const id = 'task / details';
const task = {
  id,
  projectId: 'project',
  title: 'Verify source receipts',
  description: 'Open the Core task, not a second copy.',
  status: 'review',
  priority: 'normal',
  assignedAgentId: null,
  metadata: {},
  createdAt: '2026-12-01',
  updatedAt: '2026-12-01',
};
const plan = { modId: 'plan', name: 'Plan', controlUrl: './taskView.fixture' };
const response = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const renderTasks = (taskViews: ModPanel[]) => (
  <ConfirmProvider>
    <Tasks agents={[]} taskViews={taskViews} />
  </ConfirmProvider>
);
function setup(loadTasks = async () => response({ task })) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST' || init?.method === 'PATCH') return response({ task });
    if (url.endsWith('/projects'))
      return response({
        projects: [
          { id: 'project', name: 'Release' },
          { id: 'other', name: 'Other' },
        ],
      });
    if (url.endsWith('/tasks'))
      return response({
        tasks: [
          task,
          { ...task, id: 'other-task', projectId: 'other', title: 'Check other project' },
        ],
      });
    if (url.endsWith(`/tasks/${encodeURIComponent(id)}`)) return loadTasks();
    return response({ events: [], attachments: [], waits: [] });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('keeps the native Board default, opens a current native card over the Mod and falls back when removed', async () => {
  const loadTasks = vi.fn(async () => response({ task }));
  setup(loadTasks);
  const { rerender } = render(renderTasks([plan]));
  const nav = within(screen.getByRole('navigation', { name: 'Task views' }));
  expect(nav.getByRole('button', { name: 'Board' }).getAttribute('aria-current')).toBe('page');
  expect(await screen.findByText(task.title)).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'receipt' } });
  fireEvent.click(nav.getByRole('button', { name: 'Plan' }));
  const link = await screen.findByRole('link', { name: 'Open contributed card' });
  expect(link.getAttribute('href')).toBe('/?task=task%20%2F%20details');
  expect(screen.queryByRole('searchbox')).toBeNull();
  loadTasks.mockResolvedValueOnce(response({ task: { ...task, title: 'Current title' } }));
  fireEvent.click(link);
  expect(await screen.findByRole('dialog', { name: 'Edit task' })).toBeTruthy();
  expect(screen.getByDisplayValue('Current title')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close task editor' }));
  expect(screen.getByRole('link', { name: 'Open contributed card' })).toBe(link);
  rerender(renderTasks([]));
  expect(screen.queryByRole('navigation', { name: 'Task views' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Open contributed card' })).toBeNull();
  expect(screen.getByDisplayValue('receipt')).toBeTruthy();
});

it('opens a direct card link without a Mod and preserves other URL parameters', async () => {
  setup();
  window.history.replaceState(null, '', '/?keep=1&task=task%20%2F%20details#test');
  render(renderTasks([]));
  expect(await screen.findByRole('dialog', { name: 'Edit task' })).toBeTruthy();
  expect(screen.getByDisplayValue(task.title)).toBeTruthy();
  expect(location.search + location.hash).toBe('?keep=1#test');
});

it('does not open a late Mod lookup after switching to Board', async () => {
  const loadTasks = vi.fn(async () => response({ task }));
  setup(loadTasks);
  render(renderTasks([plan]));
  await screen.findByText(task.title);
  fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
  let resolve!: (value: Response) => void;
  loadTasks.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  fireEvent.click(await screen.findByRole('link', { name: 'Open contributed card' }));
  fireEvent.click(screen.getByRole('button', { name: 'Board' }));
  await act(async () => resolve(response({ task })));
  expect(screen.queryByRole('dialog')).toBeNull();
});

const planEditor = { ...plan, taskEditor: true } as const;
const editTask = {
  ...task,
  assignedAgentId: 'worker',
  metadata: { plan: { answer: 'before', proof: 'keep' }, other: true },
};

it.each(['before', 'clear'])(
  'native edit collects only changed Mod fields (%s)',
  async (answer) => {
    const fetch = setup(async () => response({ task: editTask }));
    window.history.replaceState(null, '', '/?task=task%20%2F%20details');
    render(renderTasks([planEditor]));
    const input = await screen.findByLabelText('Plan answer (project)');
    await act(async () => {});
    expect(input).toHaveProperty('value', 'before');
    expect(fetch.mock.calls.some(([url]) => url === '/api/mods/plan/editor-state')).toBe(true);
    fireEvent.change(input, { target: { value: answer } });
    if (answer === 'clear') {
      fireEvent.click(screen.getByRole('button', { name: /Execute/ }));
      expect(screen.getByText(/Save changes before executing/)).toBeTruthy();
      expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/execute'))).toBe(false);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const call = fetch.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(call).toBeTruthy();
    const body = JSON.parse(String(call?.[1]?.body));
    expect(body).not.toHaveProperty('metadata');
    if (answer === 'before') expect(body).not.toHaveProperty('metadataPatch');
    else expect(body.metadataPatch).toEqual({ plan: { answer: null } });
  },
);

it('blocks invalid Mod input, remounts for the selected project, and creates with metadata', async () => {
  const fetch = setup();
  render(renderTasks([planEditor]));
  await screen.findByText(task.title);
  fireEvent.click(screen.getByRole('button', { name: /New task/ }));
  const dialog = within(screen.getByRole('dialog'));
  await dialog.findByLabelText('Plan answer (project)');
  await act(async () => {});
  fireEvent.change(dialog.getByLabelText(/Title/), { target: { value: 'New card' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Create task' }));
  expect(dialog.getByRole('alert').textContent).toBe('Enter a plan answer.');
  expect(dialog.queryByRole('button', { name: /Continue without/ })).toBeNull();
  fireEvent.change(dialog.getByLabelText(/Project/), { target: { value: 'other' } });
  const input = await dialog.findByLabelText('Plan answer (other)');
  await act(async () => {});
  expect(dialog.queryByLabelText('Plan answer (project)')).toBeNull();
  fireEvent.change(input, { target: { value: 'for this project' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Create task' }));
  const posts = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts).toHaveLength(1);
  const body = JSON.parse(String(posts[0][1]?.body));
  expect(body).not.toHaveProperty('metadataPatch');
  expect(body.metadata).toEqual({ plan: { answer: 'for this project' } });
  expect(body.projectId).toBe('other');
});

it('keeps a failed contribution from silently bypassing validation and removes it on uninstall', async () => {
  setup();
  const { rerender } = render(renderTasks([{ ...planEditor, controlUrl: './missing-module' }]));
  window.history.replaceState(null, '', '/');
  fireEvent.click(await screen.findByText(task.title));
  expect(await screen.findByText(/Plan task fields are unavailable/)).toBeTruthy();
  rerender(renderTasks([]));
  expect(screen.queryByText(/Plan task fields are unavailable/)).toBeNull();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('requires explicit recovery after a Mod load failure, and preserves other fields on save', async () => {
  const fetch = setup(async () => response({ task: editTask }));
  window.history.replaceState(null, '', '/?task=task%20%2F%20details');
  render(
    renderTasks([
      { modId: 'broken', name: 'Broken Mod', controlUrl: './missing-module', taskEditor: true },
      planEditor,
    ]),
  );
  expect(await screen.findByText(/Broken Mod task fields are unavailable/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Continue without Broken Mod fields' }));
  expect(screen.getByText('Saving will leave Broken Mod fields unchanged.')).toBeTruthy();
  fireEvent.change(await screen.findByLabelText('Plan answer (project)'), {
    target: { value: 'new' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  const patches = fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH');
  expect(patches).toHaveLength(1);
  expect(JSON.parse(String(patches[0][1]?.body)).metadataPatch).toEqual({
    plan: { answer: 'new' },
  });
});

it('scopes contribution controls, selection, and badges to the Board project and cleans up on tab changes', async () => {
  setup();
  const { rerender } = render(renderTasks([{ ...plan, taskSelection: true }]));
  const project = await screen.findByRole('combobox', { name: 'Project' });
  await screen.findByText(task.title);
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.change(project, { target: { value: 'project' } });
  fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${task.title}` }));
  fireEvent.click(screen.getByRole('button', { name: 'Queue selection' }));
  expect(await screen.findByText('Queued fixture')).toBeTruthy();
  expect(screen.getByRole('checkbox')).toHaveProperty('checked', false);
  fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
  expect(await screen.findByText('Inherited: Release')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Queue selection' })).toBeNull();
  expect(screen.getByRole('combobox', { name: 'Project' })).toBe(project);
  fireEvent.change(project, { target: { value: 'other' } });
  expect(await screen.findByText('Inherited: Other')).toBeTruthy();
  expect(screen.queryByText('Inherited: Release')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Board' }));
  expect(project).toHaveProperty('value', 'other');
  expect(screen.queryByText(task.title)).toBeNull();
  expect(
    await screen.findByRole('checkbox', { name: 'Select Check other project' }),
  ).toHaveProperty('checked', false);
  expect(screen.queryByText('Queued fixture')).toBeNull();
  rerender(renderTasks([plan]));
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('can select a project from All projects in a Mod and cancels stale card lookups on switch', async () => {
  let resolve!: (value: Response) => void;
  setup(
    () =>
      new Promise<Response>((r) => {
        resolve = r;
      }),
  );
  render(renderTasks([{ ...plan, taskSelection: true }]));
  await screen.findByText(task.title);
  fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
  const picker = screen.getByRole('combobox', { name: 'Project' });
  expect(picker).toHaveProperty('value', '');
  fireEvent.change(picker, { target: { value: 'project' } });
  await screen.findByText('Inherited: Release');
  fireEvent.click(screen.getByRole('link', { name: 'Open contributed card' }));
  fireEvent.change(picker, { target: { value: '' } });
  await act(async () => resolve(response({ task })));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('Inherited: Release')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Board' }));
  expect(screen.getByText(task.title)).toBeTruthy();
  expect(screen.getByText('Check other project')).toBeTruthy();
});

it('mounts only opted-in controls across projects and resets mixed selection on narrowing', async () => {
  setup();
  render(
    renderTasks([
      { ...plan, taskSelection: true },
      {
        modId: 'mixed',
        name: 'Mixed',
        controlUrl: './mixedSelection.fixture',
        taskSelection: true,
      },
    ]),
  );
  fireEvent.click(await screen.findByLabelText(`Select ${task.title}`));
  fireEvent.click(screen.getByLabelText('Select Check other project'));
  fireEvent.click(screen.getByText('Queue selection'));
  expect(screen.getAllByText('Queued fixture')).toHaveLength(2);
  fireEvent.click(screen.getByLabelText(`Select ${task.title}`));
  fireEvent.click(screen.getByText('Restrict selection'));
  expect(screen.getByText('Queue selection')).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByLabelText('Select Check other project'));
  const picker = screen.getByRole('combobox', { name: 'Project' });
  fireEvent.change(picker, { target: { value: 'project' } });
  await waitFor(() => expect(screen.getAllByText('Queue selection')).toHaveLength(2));
  expect(screen.getByRole('checkbox')).toHaveProperty('checked', false);
  expect(screen.queryByText('Queued fixture')).toBeNull();
  fireEvent.change(picker, { target: { value: '' } });
  await screen.findByLabelText('Select Check other project');
  expect(screen.getAllByText('Queue selection')).toHaveLength(1);
});

it.each(['.', '..'])('opens a linked task and updates project skills for %s', async (dot) => {
  const segment = `%20${dot}`;
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    response({
      task: { ...task, id: dot },
      tasks: [],
      projects: [{ id: 'project', name: 'Release' }],
      events: [],
      attachments: [],
      waits: [],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  window.history.replaceState(null, '', `/?task=${dot}`);
  render(renderTasks([]));
  expect(await screen.findByRole('dialog', { name: 'Edit task' })).toBeTruthy();
  await projectSkillsBridge(new AbortController().signal).updateProjectSkills(dot, ['skill']);
  const paths = fetch.mock.calls.map(
    ([url]) => new URL(String(url), window.location.href).pathname,
  );
  expect(paths).toContain(`/api/task-board/tasks/${segment}`);
  expect(paths).toContain(`/api/task-board/projects/${segment}`);
});
