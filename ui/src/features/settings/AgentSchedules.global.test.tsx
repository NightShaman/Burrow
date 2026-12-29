import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { UnsavedChangesProvider } from '../../app/UnsavedChanges';
import { AgentSchedules } from './AgentSchedules';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const apiMock = vi.mocked(api);
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('keeps private global targeting isolated and preserves unavailable selections', async () => {
  const writes: unknown[] = [];
  apiMock.mockImplementation(async (path, init) => {
    if (path === '/api/settings/timezone') return { timezone: 'UTC' };
    if (init?.method) {
      writes.push(JSON.parse(String(init.body)));
      return { ok: true };
    }
    if (path === '/api/scheduled-jobs?scope=global')
      return {
        jobs: [
          {
            id: 's',
            name: 'Weekly review',
            jobKind: 'global_prompt',
            targetMode: 'selected',
            targetAgentIds: ['offline'],
            prompt: 'Review',
            cron: '0 9 * * 1',
          },
        ],
      };
    throw Error(String(path));
  });
  render(
    <ConfirmProvider>
      <UnsavedChangesProvider>
        <AgentSchedules
          agentId={null}
          targets={[{ id: 'a', name: 'Aurora' }]}
          savedProviders={[]}
        />
      </UnsavedChangesProvider>
    </ConfirmProvider>,
  );
  fireEvent.click(await screen.findByText('Weekly review'));
  expect(screen.queryByText('Board task')).toBeNull();
  fireEvent.click(screen.getByLabelText('Aurora'));
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() =>
    expect(writes[0]).toMatchObject({
      agentId: null,
      jobKind: 'global_prompt',
      targetMode: 'selected',
      targetAgentIds: ['offline', 'a'],
      groupChannelId: null,
      taskId: null,
      prompt: 'Review',
    }),
  );
  await screen.findByText('Save changes');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Review' } });
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Check' } });
  fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'selected' } });
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText('Select at least one agent or choose All Enabled Agents.');
  expect(writes).toHaveLength(1);
  fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'all' } });
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() =>
    expect(writes[1]).toMatchObject({
      targetMode: 'all',
      targetAgentIds: [],
      jobKind: 'global_prompt',
      agentId: null,
    }),
  );
  expect(apiMock.mock.calls.some(([p]) => String(p).includes('group-channels'))).toBe(false);
});

for (const global of [false, true]) {
  it.each([
    ['scheduler_restart_missed_schedule', false, 'Missed · Never claimed'],
    ['scheduler_restart_before_completion', false, 'Interrupted · No dispatch recorded'],
    ['scheduler_restart_before_completion', true, 'Dispatched · Outcome unknown'],
    [null, true, 'Completed'],
  ] as const)(
    `reports ${global ? 'global' : 'agent'} restart outcomes: %s, dispatched %s`,
    async (error, dispatched, label) => {
      const run = {
        id: 'r',
        status: error ? 'missed' : 'completed',
        error,
        scheduledFor: '2026-12-29T12:00:00Z',
        completedAt: '2026-12-29T12:10:00Z',
        dispatchedAt: dispatched ? '2026-12-29T12:05:00Z' : null,
      };
      const trigger = vi.fn();
      apiMock.mockImplementation(async (path, init) => {
        if (path === '/api/scheduled-jobs/s/trigger') {
          trigger(init?.method);
          return { ok: true };
        }
        if (path.endsWith('/runs')) return { runs: [run] };
        return {
          timezone: 'UTC',
          sessions: [],
          channels: [],
          projects: [],
          tasks: [],
          jobs: [
            {
              id: 's',
              name: 'Probe',
              enabled: true,
              agentId: global ? null : 'a',
              jobKind: global ? 'global_prompt' : 'prompt',
              targetMode: 'all',
              targetAgentIds: [],
              cron: '0 12 * * *',
              prompt: 'Test',
              lastRun: run,
            },
          ],
        };
      });
      render(
        <ConfirmProvider>
          <UnsavedChangesProvider>
            <AgentSchedules
              agentId={global ? null : 'a'}
              targets={[{ id: 'a', name: 'Demo' }]}
              savedProviders={[]}
            />
          </UnsavedChangesProvider>
        </ConfirmProvider>,
      );
      const button = await screen.findByRole('button', { name: 'Run now' });
      expect(
        screen.getByText(`Last · ${label} · ${error ? 'Recorded at' : 'Ended at'}`, {
          exact: false,
        }),
      ).toBeTruthy();
      const warning = screen.queryByText(/could repeat work/);
      expect(Boolean(warning)).toBe(Boolean(dispatched && error));
      expect(button.getAttribute('aria-describedby')).toBe(warning?.id ?? null);
      if (global) {
        fireEvent.click(screen.getByText('Run history'));
        expect(
          await screen.findByText(`${label} · ${dispatched ? 'Dispatched at' : 'Scheduled for'}`, {
            exact: false,
          }),
        ).toBeTruthy();
      }
      fireEvent.click(button);
      expect(trigger.mock.calls).toEqual([['POST']]);
      await screen.findByText('Run now');
    },
  );
}
