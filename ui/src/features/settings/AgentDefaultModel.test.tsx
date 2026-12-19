import { UnsavedChangesProvider, useUnsavedNavigation } from '../../app/UnsavedChanges';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import type { Agent, SavedProvider } from '../../app/types';
import { AgentDefaultModel } from './AgentDefaultModel';
vi.mock('../../app/api', () => ({ api: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
function Leave({ leave }: { leave: () => void }) {
  const navigate = useUnsavedNavigation();
  return <button onClick={() => navigate(leave)}>Leave</button>;
}
function setup(leave = vi.fn()) {
  const refresh = vi.fn().mockResolvedValue(undefined);
  render(
    <ConfirmProvider>
      <UnsavedChangesProvider>
        <Leave leave={leave} />
        <AgentDefaultModel
          selected={
            {
              id: 'ui',
              resourceId: 'local:echo',
              name: 'Echo',
              modelConnectionId: 'c',
              provider: 'Cloud',
              model: 'first',
              effort: 'medium',
            } as Agent
          }
          savedProviders={[
            {
              id: 'c',
              provider: 'Cloud',
              models: ['first', 'second'],
              apiType: 'openai-responses',
            } as SavedProvider,
          ]}
          onAgentsChanged={refresh}
        />
      </UnsavedChangesProvider>
    </ConfirmProvider>,
  );
  return refresh;
}
it('writes a concrete agent default, not a chat override', async () => {
  vi.mocked(api).mockResolvedValueOnce({
    selection: { model: 'second', reasoningEffort: 'medium' },
  });
  const refresh = setup();
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'second' } });
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledWith(
    '/api/agents/local%3Aecho/model-selection',
    expect.objectContaining({ method: 'PUT' }),
  );
  expect(JSON.parse(String(vi.mocked(api).mock.calls[0][1]?.body))).toMatchObject({
    connectionId: 'c',
    model: 'second',
  });
});
it('resets only the selected owner after confirmation and refreshes', async () => {
  vi.mocked(api).mockResolvedValueOnce({ ok: true, clearedOverrides: 3 });
  const refresh = setup();
  fireEvent.click(screen.getByText('Reset all to default'));
  expect(screen.getByText(/operator scheduled jobs/)).toBeTruthy();
  expect(api).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Reset all to default'));
  await screen.findByText('Model overrides cleared: 3');
  expect(refresh).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledWith('/api/agents/local%3Aecho/model-selection/reset', {
    method: 'POST',
  });
});

it('guards pending and failed writes and retries the retained choice', async () => {
  let reject!: (e: Error) => void;
  vi.mocked(api)
    .mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    )
    .mockResolvedValueOnce({ selection: { model: 'second', reasoningEffort: 'medium' } });
  const leave = vi.fn();
  setup(leave);
  const model = screen.getByLabelText('Model') as HTMLSelectElement;
  fireEvent.change(model, { target: { value: 'second' } });
  fireEvent.click(screen.getByText('Leave'));
  expect(leave).not.toHaveBeenCalled();
  reject(new Error('offline'));
  await screen.findByText(/offline/);
  expect(model.value).toBe('second');
  expect(leave).not.toHaveBeenCalled();
  if (!screen.queryByRole('alertdialog')) fireEvent.click(screen.getByText('Leave'));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Save'));
  await waitFor(() => expect(leave).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledTimes(2);
});
it('shows acknowledged choice without a dirty guard if refresh fails', async () => {
  vi.mocked(api).mockResolvedValueOnce({
    selection: { model: 'second', reasoningEffort: 'medium' },
  });
  const leave = vi.fn();
  setup(leave).mockRejectedValueOnce(new Error('offline'));
  const model = screen.getByLabelText('Model') as HTMLSelectElement;
  fireEvent.change(model, { target: { value: 'second' } });
  await screen.findByText(/Default model saved/);
  expect(model.value).toBe('second');
  fireEvent.click(screen.getByText('Leave'));
  expect(leave).toHaveBeenCalledOnce();
});
