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
