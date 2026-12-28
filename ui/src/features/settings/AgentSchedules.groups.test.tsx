import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { UnsavedChangesProvider } from '../../app/UnsavedChanges';
import { AgentSchedules } from './AgentSchedules';
import type { ScheduledJob, ScheduleRoom } from './schedules';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const apiMock = vi.mocked(api);
const rooms: ScheduleRoom[] = [
  { id: 'coffee', name: 'Morning coffee', participantAgentIds: ['smatchet', 'fringe'] },
  { id: 'workshop', name: 'Workshop', participantAgentIds: ['hatchet', 'fringe'] },
];
const job = (changes: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id: 'job-coffee',
  agentId: 'smatchet',
  name: 'Coffee invitation',
  prompt: 'Time for coffee.',
  jobKind: 'prompt',
  groupChannelId: 'coffee',
  sessionId: 'group-coffee',
  contextMode: 'continue',
  cron: '0 8 * * *',
  enabled: true,
  ...changes,
});
function view(agentId = 'smatchet', onOpenChat = vi.fn()) {
  return (
    <ConfirmProvider>
      <UnsavedChangesProvider>
        <AgentSchedules agentId={agentId} savedProviders={[]} onOpenChat={onOpenChat} />
      </UnsavedChangesProvider>
    </ConfirmProvider>
  );
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}
function setup(jobs: ScheduledJob[] = [], loadRooms = async () => ({ channels: rooms })) {
  apiMock.mockImplementation(async (path, init) => {
    if (path.startsWith('/api/sessions?')) return { sessions: [] };
    if (path === '/api/group-channels') return loadRooms();
    if (path === '/api/settings/timezone') return { timezone: 'America/Chicago' };
    if (path.startsWith('/api/scheduled-jobs?agentId=')) return { jobs };
    if (path === '/api/task-board/tasks') return { tasks: [] };
    if (path === '/api/task-board/projects') return { projects: [] };
    if (init?.method === 'POST' || init?.method === 'PATCH') return { ok: true };
    throw new Error(`Unexpected fixture path: ${path}`);
  });
}
function mutations(method: string) {
  return apiMock.mock.calls.filter(([, init]) => init?.method === method);
}
function payload(method: string) {
  return JSON.parse(String(mutations(method).at(-1)?.[1]?.body));
}
function fillPrompt() {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Coffee invitation' } });
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Time for coffee.' } });
}

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe('scheduled group conversations', () => {
  it.each(['cron', 'once'])(
    'creates a %s prompt in an eligible room, owned by the selected resource agent',
    async (scheduleKind) => {
      setup();
      render(view('local::smatchet'));
      await screen.findByRole('option', { name: 'Morning coffee' });
      expect(screen.queryByRole('option', { name: 'Workshop' })).toBeNull();
      fillPrompt();
      fireEvent.change(screen.getByLabelText('Conversation'), { target: { value: 'coffee' } });
      if (scheduleKind === 'once') {
        fireEvent.change(screen.getByLabelText('Schedule'), { target: { value: 'once' } });
        fireEvent.change(screen.getByLabelText('Run at'), {
          target: { value: '2027-01-15T08:00' },
        });
      }
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(mutations('POST')).toHaveLength(1));
      expect(payload('POST')).toMatchObject({
        agentId: 'smatchet',
        groupChannelId: 'coffee',
        sessionId: 'group-coffee',
        contextMode: 'continue',
        scheduleKind,
      });
      expect(apiMock.mock.calls.some(([path]) => path.endsWith('/trigger'))).toBe(false);
    },
  );

  it('loads an existing room and explicitly clears it when editing back to individual, without imposing session settings on other individual jobs', async () => {
    setup([job()]);
    render(view());
    fireEvent.click(await screen.findByRole('button', { name: /^Coffee invitation/ }));
    expect((screen.getByLabelText('Conversation') as HTMLSelectElement).value).toBe('coffee');
    expect(screen.getByText('Continues the room’s existing conversation.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Conversation'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mutations('PATCH')).toHaveLength(1));
    expect(payload('PATCH').groupChannelId).toBeNull();
    expect(payload('PATCH')).not.toHaveProperty('sessionId');
    expect(payload('PATCH')).not.toHaveProperty('contextMode');
  });

  it('clears a selected room when switching to task mode, and does not resurrect it when switching back to prompt', async () => {
    setup();
    render(view());
    await screen.findByRole('option', { name: 'Morning coffee' });
    fireEvent.change(screen.getByLabelText('Conversation'), { target: { value: 'coffee' } });
    fireEvent.change(screen.getByLabelText('Run'), { target: { value: 'task' } });
    expect(screen.queryByLabelText('Conversation')).toBeNull();
    fireEvent.change(screen.getByLabelText('Run'), { target: { value: 'prompt' } });
    expect((screen.getByLabelText('Conversation') as HTMLSelectElement).value).toBe('');
    fillPrompt();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mutations('POST')).toHaveLength(1));
    expect(payload('POST').groupChannelId).toBeNull();
  });

  it.each(['missing', 'workshop'])(
    'keeps the saved unavailable room %s visible and requires an explicit new destination',
    async (groupChannelId) => {
      setup([job({ groupChannelId })]);
      render(view());
      fireEvent.click(await screen.findByRole('button', { name: /^Coffee invitation/ }));
      await screen.findByText(/This group chat is unavailable/);
      expect((screen.getByLabelText('Conversation') as HTMLSelectElement).value).toBe(
        groupChannelId,
      );
      expect(
        (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
      ).toBe(true);
      fireEvent.change(screen.getByLabelText('Conversation'), { target: { value: '' } });
      expect(
        (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
      ).toBe(false);
    },
  );

  it('blocks room writes until membership is loaded and preserves the selection on list failure/retry', async () => {
    const pending = deferred<{ channels: ScheduleRoom[] }>();
    let attempt = 0;
    setup([job()], () =>
      ++attempt === 1 ? pending.promise : Promise.resolve({ channels: rooms }),
    );
    render(view());
    fireEvent.click(await screen.findByRole('button', { name: /^Coffee invitation/ }));
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    // A malformed response must not be treated as an empty successful list.
    await act(async () => pending.resolve({ channels: null as unknown as ScheduleRoom[] }));
    await screen.findByRole('button', { name: 'Retry group chats' });
    expect((screen.getByLabelText('Conversation') as HTMLSelectElement).value).toBe('coffee');
    fireEvent.click(screen.getByRole('button', { name: 'Retry group chats' }));
    await screen.findByRole('option', { name: 'Morning coffee' });
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('keeps individual scheduling usable when room reads fail', async () => {
    setup([], async () => {
      throw new Error('Rooms offline');
    });
    render(view());
    await screen.findByText(/Rooms offline/);
    fillPrompt();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mutations('POST')).toHaveLength(1));
    expect(payload('POST').groupChannelId).toBeNull();
  });

  it('retains the selected room after a successful load followed by a failed refresh, and allows explicit clearing', async () => {
    let attempt = 0;
    setup([job()], async () => {
      if (++attempt > 1) throw new Error('Refresh failed');
      return { channels: rooms };
    });
    render(view());
    await screen.findByRole('option', { name: 'Morning coffee' });
    fireEvent.click(screen.getByRole('button', { name: /^Coffee invitation/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh jobs' }));
    await screen.findByText(/Refresh failed/);
    const picker = screen.getByLabelText('Conversation') as HTMLSelectElement;
    expect(picker.value).toBe('coffee');
    expect(picker.selectedOptions[0].textContent).toBe('Morning coffee');
    fireEvent.change(picker, { target: { value: '' } });
    expect(picker.value).toBe('');
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('keeps individual chat available with an empty or nonparticipant-only room list', async () => {
    setup([], async () => ({ channels: [rooms[1]] }));
    render(view());
    await screen.findByRole('option', { name: 'No group chats include this agent' });
    const picker = screen.getByLabelText('Conversation') as HTMLSelectElement;
    expect(picker.value).toBe('');
    expect(picker.disabled).toBe(false);
    expect(screen.queryByRole('option', { name: 'Workshop' })).toBeNull();
  });

  it('routes an editable job’s old receipt to its original room after guarding a changed destination', async () => {
    const open = vi.fn();
    setup([
      job({
        lastRun: {
          sessionId: 'group-coffee',
          agentId: 'smatchet',
          runId: 'old-run',
          status: 'completed',
        },
      }),
    ]);
    render(view('smatchet', open));
    await screen.findByRole('option', { name: 'Morning coffee' });
    fireEvent.click(screen.getByRole('button', { name: /^Coffee invitation/ }));
    fireEvent.change(screen.getByLabelText('Conversation'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /Open chat.*Coffee invitation/ }));
    await screen.findByRole('alertdialog');
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Discard' }).at(-1)!);
    expect(open).toHaveBeenCalledWith('group-coffee', 'smatchet', 'Morning coffee');
  });

  it('ignores late room results after switching the selected agent', async () => {
    const pending = deferred<{ channels: ScheduleRoom[] }>();
    let attempt = 0;
    setup([], () => (++attempt === 1 ? pending.promise : Promise.resolve({ channels: rooms })));
    const mounted = render(view());
    await screen.findByText('No scheduled jobs for this agent.');
    mounted.rerender(view('hatchet'));
    await screen.findByRole('option', { name: 'Workshop' });
    await act(async () =>
      pending.resolve({
        channels: [{ id: 'stale', name: 'Stale room', participantAgentIds: ['hatchet'] }],
      }),
    );
    expect(screen.queryByRole('option', { name: 'Stale room' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Morning coffee' })).toBeNull();
  });

  it('retains a failed group save and guards unsaved room changes on inventory navigation', async () => {
    setup([job({ id: 'individual', name: 'Other job', groupChannelId: null })]);
    const prior = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (path, init) => {
      if (init?.method === 'POST') throw new Error('Write failed');
      return prior(path, init);
    });
    render(view());
    await screen.findByRole('option', { name: 'Morning coffee' });
    fillPrompt();
    fireEvent.change(screen.getByLabelText('Conversation'), { target: { value: 'coffee' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText(/Write failed/);
    expect((screen.getByLabelText('Conversation') as HTMLSelectElement).value).toBe('coffee');
    fireEvent.click(screen.getByRole('button', { name: /^Other job/ }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    expect((screen.getByLabelText('Conversation') as HTMLSelectElement).value).toBe('coffee');
  });

  it('shows a managed destination only in selected read-only details', async () => {
    const open = vi.fn();
    setup([
      job({
        ownerModId: 'fixture-mod',
        lastRun: {
          sessionId: 'group-coffee',
          agentId: 'smatchet',
          runId: 'run-coffee',
          status: 'completed',
        },
      }),
    ]);
    render(view('smatchet', open));
    await screen.findByRole('option', { name: 'Morning coffee' });
    fireEvent.click(screen.getByRole('button', { name: /^Coffee invitation/ }));
    const field = screen.getByLabelText('Conversation') as HTMLInputElement;
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe('Morning coffee');
    expect(screen.queryByRole('combobox', { name: 'Conversation' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Open chat.*Coffee invitation/ }));
    expect(open).toHaveBeenCalledWith('group-coffee', 'smatchet', 'Morning coffee');
  });
});

describe('private Mod prompt destinations', () => {
  const id = 'mod:' + 'a'.repeat(64);
  const session = {
    id,
    agentId: 'smatchet',
    externalModOwnerId: 'fixture',
    displayName: 'Planning',
  };
  const picker = () => screen.getByLabelText('Conversation') as HTMLSelectElement;
  function withMod(jobs: ScheduledJob[] = []) {
    setup(jobs);
    const prior = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (path, init) =>
      path === '/api/sessions?agentId=smatchet'
        ? {
            sessions: [
              session,
              { ...session, id: 'mod:' + 'b'.repeat(64), agentId: 'other', displayName: 'Foreign' },
            ],
          }
        : prior(path, init),
    );
    render(view('local::smatchet'));
  }
  it('creates a continuing private prompt from an exact listed ID, not its display name', async () => {
    withMod();
    await screen.findByRole('option', { name: 'Planning' });
    expect(screen.queryByText('Foreign')).toBeNull();
    fillPrompt();
    fireEvent.change(picker(), { target: { value: id } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(payload('POST')).toMatchObject({
        sessionId: id,
        contextMode: 'continue',
        groupChannelId: null,
        jobKind: 'prompt',
      }),
    );
  });
  it('reopens a saved Mod session and preserves its exact address on edit', async () => {
    withMod([job({ sessionId: id, groupChannelId: null })]);
    fireEvent.click(await screen.findByRole('button', { name: /^Coffee invitation/ }));
    expect(picker().value).toBe(id);
    expect(picker().selectedOptions[0].text).toBe('Planning');
    expect(document.body.textContent).not.toContain(id);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(payload('PATCH')).toMatchObject({
        sessionId: id,
        contextMode: 'continue',
        groupChannelId: null,
      }),
    );
  });
  it('blocks missing targets even when another session has the same name until explicitly changed', async () => {
    const missing = 'mod:' + 'c'.repeat(64);
    withMod([job({ sessionId: missing, groupChannelId: null, name: 'Planning' })]);
    fireEvent.click(await screen.findByRole('button', { name: /^Planning/ }));
    expect(picker().value).toBe(missing);
    const save = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(mutations('PATCH')).toHaveLength(0);
    fireEvent.change(picker(), { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(payload('PATCH')).toMatchObject({ sessionId: 'default', groupChannelId: null }),
    );
  });
});
