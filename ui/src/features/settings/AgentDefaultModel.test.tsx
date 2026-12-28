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
function setup(leave = vi.fn(), native = false, additional: SavedProvider[] = []) {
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
              temperature: 0.6,
              autoReasoning: additional.length > 0,
              thinkingMode: native ? 'adaptive' : null,
            } as Agent
          }
          savedProviders={[
            {
              id: 'c',
              url: '',
              apiKey: '',
              provider: 'Cloud',
              models: ['first', 'second'],
              apiType: native ? 'anthropic-messages' : 'openai-responses',
              modelEfforts: { first: ['medium', 'high'] },
              ...(native
                ? {
                    connectionModels: [
                      {
                        id: 'first',
                        name: 'first',
                        selected: true,
                        supportsTemperature: false,
                        thinkingModes: ['adaptive', 'disabled'],
                        thinkingEfforts: { adaptive: ['medium'] },
                      },
                    ],
                  }
                : {}),
            } as SavedProvider,
            ...additional,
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
  fireEvent.click(screen.getByText('Save changes'));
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
  fireEvent.click(screen.getByText('Save changes'));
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
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/Default model saved/);
  expect(model.value).toBe('second');
  fireEvent.click(screen.getByText('Leave'));
  expect(leave).toHaveBeenCalledOnce();
});
it('keeps same-model acknowledged effort through zero temperature retry and stale refresh', async () => {
  const selection = { model: 'first', reasoningEffort: 'high', temperature: 0.6 };
  vi.mocked(api)
    .mockResolvedValueOnce({ selection })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ selection: { ...selection, temperature: 0 } });
  const refresh = setup();
  const effort = screen.getByLabelText('Effort') as HTMLSelectElement;
  fireEvent.change(effort, { target: { value: 'high' } });
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(effort.value).toBe('high');
  fireEvent.change(screen.getByRole('slider'), { target: { value: '0' } });
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/offline/);
  expect(screen.getByText('Temperature 0.0')).toBeTruthy();
  expect((screen.getByText('Reset all to default') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  for (const [, options] of vi.mocked(api).mock.calls.slice(1))
    expect(JSON.parse(String(options?.body))).toMatchObject({
      model: 'first',
      reasoningEffort: 'high',
      temperature: 0,
    });
  expect(screen.getByText('Temperature 0.0')).toBeTruthy();
});
it('requires a compatible native pair and hides unsupported temperature', async () => {
  vi.mocked(api).mockResolvedValueOnce({
    selection: { model: 'first', thinkingMode: 'disabled', reasoningEffort: 'off' },
  });
  const leave = vi.fn();
  const refresh = setup(leave, true);
  expect(screen.queryByRole('slider')).toBeNull();
  fireEvent.change(screen.getByLabelText('Thinking'), { target: { value: 'disabled' } });
  expect(api).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'off' } });
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(JSON.parse(String(vi.mocked(api).mock.calls[0][1]?.body))).toMatchObject({
    thinkingMode: 'disabled',
    reasoningEffort: 'off',
  });
});
it('commits once after explicit save and isolates failed adjustments until retry or discard', async () => {
  vi.mocked(api).mockRejectedValueOnce(new Error('offline'));
  setup();
  const slider = screen.getByRole('slider') as HTMLInputElement;
  fireEvent.pointerDown(slider);
  for (const value of ['0.4', '0.2', '0']) fireEvent.change(slider, { target: { value } });
  expect(api).not.toHaveBeenCalled();
  fireEvent.pointerUp(slider);
  fireEvent.blur(slider);
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/offline/);
  expect(api).toHaveBeenCalledOnce();
  expect(JSON.parse(String(vi.mocked(api).mock.calls[0][1]?.body)).temperature).toBe(0);
  expect((screen.getByLabelText('Effort') as HTMLSelectElement).disabled).toBe(false);
  fireEvent.click(screen.getAllByText('Discard').at(-1)!);
  expect(slider.value).toBe('0.6');
  expect(api).toHaveBeenCalledOnce();
});

it('toggles Auto without replaying stale tuning and rejects a mismatched owner on acknowledgement', async () => {
  const selection = {
    agentId: 'local:echo',
    connectionId: 'c',
    model: 'first',
    reasoningEffort: 'high',
    temperature: 0.9,
    autoReasoning: true,
  };
  const current = { selection, defaultSelection: selection };
  vi.mocked(api)
    .mockReset()
    .mockResolvedValueOnce(current)
    .mockResolvedValueOnce({ selection })
    .mockResolvedValueOnce(current)
    .mockResolvedValueOnce({ selection: { ...selection, agentId: 'other', autoReasoning: false } })
    .mockResolvedValueOnce(current)
    .mockResolvedValueOnce({ selection: { ...selection, autoReasoning: false } });
  const refresh = setup();
  const auto = screen.getByLabelText('Auto reasoning') as HTMLInputElement;
  expect(auto.checked).toBe(false);
  fireEvent.click(auto);
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(auto.checked).toBe(true);
  expect(JSON.parse(String(vi.mocked(api).mock.calls[1][1]?.body))).toEqual({
    connectionId: 'c',
    model: 'first',
    autoReasoning: true,
  });
  expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe('high');
  expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('0.9');
  fireEvent.click(auto);
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/Invalid Auto reasoning acknowledgement/);
  expect(refresh).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  expect(auto.checked).toBe(false);
  expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe('high');
});
it('materializes the effective unsaved model and mode on first opt-in, rejecting an ignored toggle', async () => {
  const selection = {
    agentId: 'local:echo',
    connectionId: 'c',
    model: 'first',
    reasoningEffort: 'medium',
    thinkingMode: 'adaptive',
    temperature: 0.2,
    autoReasoning: false,
  };
  vi.mocked(api)
    .mockReset()
    .mockResolvedValueOnce({ selection, defaultSelection: null })
    .mockResolvedValueOnce({ selection });
  const refresh = setup(vi.fn(), true);
  fireEvent.click(screen.getByLabelText('Auto reasoning'));
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/Invalid Auto reasoning acknowledgement/);
  expect(JSON.parse(String(vi.mocked(api).mock.calls[1][1]?.body))).toEqual({
    connectionId: 'c',
    model: 'first',
    reasoningEffort: 'medium',
    thinkingMode: 'adaptive',
    temperature: 0.2,
    autoReasoning: true,
  });
  expect(refresh).not.toHaveBeenCalled();
});
it('does not revert a changed model in another tab on Auto opt-in', async () => {
  const selection = {
    agentId: 'local:echo',
    connectionId: 'c',
    model: 'second',
    autoReasoning: false,
  };
  vi.mocked(api).mockReset().mockResolvedValueOnce({ selection, defaultSelection: selection });
  setup();
  fireEvent.click(screen.getByLabelText('Auto reasoning'));
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/default model changed/);
  expect(api).toHaveBeenCalledOnce();
});

it('switches an Auto-enabled agent to an exact ACP selection without replaying tuning', async () => {
  const request = {
    connectionId: 'ag',
    model: 'Gemini-Exact',
    reasoningEffort: 'off',
    autoReasoning: false,
  };
  const selection = { agentId: 'local:echo', ...request };
  vi.mocked(api)
    .mockResolvedValueOnce({ selection: { ...selection, model: 'wrong' } })
    .mockResolvedValueOnce({ selection });
  const refresh = setup(vi.fn(), true, [
    {
      id: 'ag',
      provider: 'Google',
      apiType: 'antigravity',
      authConfigured: true,
      auth: { type: 'oauth', provider: 'google-antigravity' },
      url: '',
      apiKey: '',
      models: [request.model],
      modelLabels: { [request.model]: 'Readable' },
      defaultEfforts: { [request.model]: 'high' },
      connectionModels: [
        {
          id: request.model,
          selected: true,
          manual: false,
          discoveredInput: ['text'],
          discoveredOutput: ['text'],
        },
      ],
    },
  ]);
  expect(screen.getByLabelText('Auto reasoning')).toHaveProperty('checked', true);
  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ag' } });
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/Invalid Antigravity model acknowledgement/);
  expect(refresh).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledTimes(2);
  for (const [path, init] of vi.mocked(api).mock.calls) {
    expect(path).toBe('/api/agents/local%3Aecho/model-selection');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual(request);
  }
  expect(screen.getByLabelText('Model')).toHaveProperty('value', request.model);
  expect(screen.getByText('Readable')).toBeTruthy();
  expect(screen.queryByLabelText('Auto reasoning')).toBeNull();
  expect(screen.queryByLabelText('Effort')).toBeNull();
  expect(screen.queryByLabelText('Thinking')).toBeNull();
  expect(screen.queryByRole('slider')).toBeNull();
});
