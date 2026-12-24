import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { api } from './app/api';
import { ConfirmProvider } from './app/ConfirmDialog';

const mocks = vi.hoisted(() => ({
  child: false,
  resetSession: vi.fn(),
  applyDefaultResets: vi.fn(),
  captureSessionIdentity: vi.fn(),
  refreshSessions: vi.fn(),
  reportError: vi.fn(),
  clearError: vi.fn(),
  setDraft: vi.fn(),
  clearAttachment: vi.fn(),
  isAttachmentScopeCurrent: vi.fn(),
  onReset: null as null | (() => void),
  activeRunId: '',
}));

vi.mock('./app/api', async (original) => ({
  ...(await original<typeof import('./app/api')>()),
  api: vi.fn(async () => ({})),
}));
vi.mock('./app/modPanels', async (original) => ({
  ...(await original<typeof import('./app/modPanels')>()),
  loadModDiscovery: vi.fn(async () => ({ modPanels: [], modArchives: [] })),
}));
vi.mock('./app/useRuntimeSelection', () => ({
  useRuntimeSelection: () => ({ selectedAgentId: 'smatchet' }),
}));
vi.mock('./app/useRuntimeAgents', () => ({
  formatAgentActivity: vi.fn(),
  useRuntimeAgents: () => ({
    agents: [
      {
        id: 'smatchet',
        name: 'Smatchet',
        avatar: 'S',
        provider: '',
        model: '',
        effort: '',
        temperature: 0.2,
        subagents: [],
      },
    ],
  }),
}));
vi.mock('./app/useRuntimeDashboard', () => ({
  useRuntimeDashboard: () => ({
    savedProviders: [],
    operatorProfile: { name: 'Rob', avatar: 'R' },
  }),
}));
vi.mock('./features/workspace/WorkspaceRail', () => ({ WorkspaceRail: () => null }));
vi.mock('./features/panels/RightRail', () => ({ RightRail: () => null }));
vi.mock('./features/chat/useChatRun', () => ({
  useChatRun: () => ({
    activeRunId: mocks.activeRunId,
    activeRunForSelection: mocks.activeRunId ? { runId: mocks.activeRunId } : null,
  }),
}));
vi.mock('./features/chat/useChatSession', () => ({
  useChatSession: () => ({
    ...mocks,
    toolActivityForRun: vi.fn(),
    isChildSession: mocks.child,
    sessionId: mocks.child ? 'child' : 'default',
    sessions: [{ id: 'default' }],
    attached: [],
    turns: [],
    draft: 'Keep my draft',
  }),
}));
vi.mock('./features/chat/ChatPage', () => ({
  Chat: ({ onChatSettings }: { onChatSettings: () => void }) => (
    <button onClick={onChatSettings}>Chat Settings</button>
  ),
}));
vi.mock('./features/chat/ChatModelSelector', async (original) => {
  const actual = await original<typeof import('./features/chat/ChatModelSelector')>();
  return {
    ...actual,
    ChatModelSelector: (props: Parameters<typeof actual.ChatModelSelector>[0]) => {
      if (props.section === 'room') mocks.onReset = props.onNewSession;
      return <actual.ChatModelSelector {...props} />;
    },
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.child = false;
  localStorage.clear();
  mocks.activeRunId = '';
  mocks.isAttachmentScopeCurrent.mockReturnValue(true);
  mocks.refreshSessions.mockResolvedValue(undefined);
});
afterEach(cleanup);

function renderApp() {
  const view = render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Chat Settings' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }));
  return view;
}

function resetButton(label = 'Reset Session') {
  return screen.getByRole('button', { name: label }) as HTMLButtonElement;
}

describe('Reset Session pending feedback', () => {
  it('disables and relabels reset until the request and session refresh finish', async () => {
    const reset = deferred<boolean>();
    const refresh = deferred<void>();
    mocks.resetSession.mockReturnValue(reset.promise);
    mocks.refreshSessions.mockReturnValue(refresh.promise);
    renderApp();
    expect(resetButton().disabled).toBe(false);
    fireEvent.click(resetButton());
    expect(resetButton('Resetting…').disabled).toBe(true);
    fireEvent.click(resetButton('Resetting…'));
    expect(mocks.resetSession).toHaveBeenCalledTimes(1);
    expect(mocks.setDraft).not.toHaveBeenCalled();
    expect(mocks.clearAttachment).not.toHaveBeenCalled();

    await act(async () => {
      reset.resolve(true);
      await reset.promise;
    });
    expect(mocks.setDraft).toHaveBeenCalledWith('');
    expect(mocks.clearAttachment).toHaveBeenCalledTimes(1);
    expect(resetButton('Resetting…').disabled).toBe(true);
    await act(async () => {
      refresh.resolve();
      await refresh.promise;
    });
    expect(resetButton().disabled).toBe(false);
  });

  it('blocks duplicate attempts even before React commits the pending state', async () => {
    const reset = deferred<boolean>();
    mocks.resetSession.mockReturnValue(reset.promise);
    renderApp();
    const attempt = mocks.onReset!;
    act(() => {
      attempt();
      attempt();
    });
    expect(mocks.resetSession).toHaveBeenCalledTimes(1);
    await act(async () => {
      reset.resolve(true);
      await reset.promise;
    });
    expect(resetButton().disabled).toBe(false);
  });

  it('restores reset after failure, preserves the draft and attachments, and permits retry', async () => {
    const reset = deferred<boolean>();
    mocks.resetSession.mockReturnValueOnce(reset.promise).mockResolvedValueOnce(true);
    renderApp();
    fireEvent.click(resetButton());
    await act(async () => {
      reset.reject(new Error('Reset unavailable'));
    });
    expect(resetButton().disabled).toBe(false);
    expect(mocks.reportError).toHaveBeenCalledWith(
      'Could not start a new session: Reset unavailable',
    );
    expect(mocks.setDraft).not.toHaveBeenCalled();
    expect(mocks.clearAttachment).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(resetButton());
    });
    expect(mocks.resetSession).toHaveBeenCalledTimes(2);
    expect(resetButton().disabled).toBe(false);
  });

  it('preserves operator text and attachments when reset outcome is unconfirmed', async () => {
    mocks.resetSession.mockRejectedValue(
      new Error('Reset outcome could not be confirmed. Refresh the session before trying again.'),
    );
    renderApp();
    await act(async () => {
      fireEvent.click(resetButton());
    });
    expect(mocks.reportError).toHaveBeenCalledWith(
      'Could not start a new session: Reset outcome could not be confirmed. Refresh the session before trying again.',
    );
    expect(mocks.setDraft).not.toHaveBeenCalled();
    expect(mocks.clearAttachment).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
    expect(mocks.resetSession).toHaveBeenCalledTimes(1);
  });

  it('restores reset when a late response is discarded after navigation', async () => {
    const reset = deferred<boolean>();
    mocks.resetSession.mockReturnValue(reset.promise);
    renderApp();
    fireEvent.click(resetButton());
    mocks.isAttachmentScopeCurrent.mockReturnValue(false);
    await act(async () => {
      reset.resolve(false);
      await reset.promise;
    });
    expect(resetButton().disabled).toBe(false);
    expect(mocks.setDraft).not.toHaveBeenCalled();
    expect(mocks.clearAttachment).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
  });

  it('retains the existing active-run reset lock', () => {
    mocks.activeRunId = 'running';
    renderApp();
    expect(resetButton().disabled).toBe(true);
    fireEvent.click(resetButton());
    act(() => {
      mocks.onReset!();
    });
    expect(mocks.resetSession).not.toHaveBeenCalled();
  });
});

it('places the group reset in Sessions and keeps the room confirmation', async () => {
  localStorage.setItem(
    'hc.groupChatTabs',
    JSON.stringify([{ id: 'group-tab', kind: 'group', channelId: 'design', label: 'Design Room' }]),
  );
  const room = {
    id: 'design',
    name: 'Design Room',
    generation: 'original',
    participantAgentIds: [],
  };
  const resetPath = '/api/group-channels/design/reset';
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/group-channels/design') return { channel: room, turns: [] };
    if (path === resetPath) return { channel: { ...room, generation: 'next' }, turns: [] };
    return {};
  });
  renderApp();
  const directResetClass = resetButton().className;
  fireEvent.click(screen.getByText('Design Room', { exact: true }));
  if (!screen.queryByRole('tab', { name: 'Group Chat' })) {
    fireEvent.click(await screen.findByRole('button', { name: 'Chat Settings' }));
  }
  fireEvent.click(screen.getByRole('tab', { name: 'Group Chat' }));
  expect(screen.queryByRole('button', { name: 'Reset Session' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }));
  const sessions = screen.getByRole('tabpanel', { name: 'Sessions' });
  const reset = await within(sessions).findByRole('button', { name: 'Reset Session' });
  expect(reset.className).toBe(directResetClass);
  fireEvent.click(reset);
  const dialog = screen.getByRole('alertdialog');
  expect(within(dialog).getByText('Reset session for Design Room?')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  expect(vi.mocked(api).mock.calls.some(([path]) => path === resetPath)).toBe(false);
  fireEvent.click(reset);
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reset Session' }),
    );
  });
  expect(api).toHaveBeenCalledWith(
    resetPath,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ expectedGeneration: 'original' }),
    }),
  );
  expect(mocks.resetSession).not.toHaveBeenCalled();
});
it('pins default deletion before confirmation and preserves the draft on conflict', async () => {
  mocks.captureSessionIdentity.mockResolvedValue('old-uuid');
  mocks.resetSession.mockRejectedValue({ status: 409, code: 'session_identity_changed' });
  renderApp();
  fireEvent.click(resetButton('Delete Session'));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain('transcript and archived conversation history');
  expect(dialog.textContent).toContain('memories, backups, and exports are not deleted');
  expect(mocks.resetSession).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(within(dialog).getByText('Delete Session')));
  expect(mocks.resetSession).toHaveBeenCalledWith({ expectedSessionUuid: 'old-uuid' });
  expect(mocks.setDraft).not.toHaveBeenCalled();
  expect(mocks.reportError).toHaveBeenCalledWith(expect.stringContaining('changed'));
});
it('clears the composer only after confirmed deletion', async () => {
  const pending = deferred<boolean>();
  mocks.captureSessionIdentity.mockResolvedValue('old-uuid');
  mocks.resetSession.mockReturnValue(pending.promise);
  renderApp();
  fireEvent.click(resetButton('Delete Session'));
  const dialog = await screen.findByRole('alertdialog');
  await act(async () => fireEvent.click(within(dialog).getByText('Delete Session')));
  expect(mocks.setDraft).not.toHaveBeenCalled();
  expect(resetButton().disabled).toBe(true);
  await act(async () => pending.resolve(true));
  expect(mocks.setDraft).toHaveBeenCalledWith('');
  expect(mocks.clearAttachment).toHaveBeenCalled();
  expect(mocks.refreshSessions).toHaveBeenCalled();
});

it('omits deletion in a child session', () => {
  mocks.child = true;
  renderApp();
  expect(resetButton()).toBeTruthy();
  expect(screen.queryByText('Delete Session')).toBeNull();
});
it('reports unsupported deletion without suggesting stale identity', async () => {
  mocks.captureSessionIdentity.mockResolvedValue('old-uuid');
  mocks.resetSession.mockRejectedValue({ status: 409, code: 'session_delete_unsupported' });
  renderApp();
  fireEvent.click(resetButton('Delete Session'));
  const dialog = await screen.findByRole('alertdialog');
  await act(async () => fireEvent.click(within(dialog).getByText('Delete Session')));
  expect(mocks.reportError).toHaveBeenCalledWith('This type of session cannot be deleted.');
  expect(mocks.setDraft).not.toHaveBeenCalled();
});

it('confirms once, sends one UUID and refreshes only reset defaults', async () => {
  renderApp();
  const path = '/api/sessions/reset-defaults';
  const requests = () => vi.mocked(api).mock.calls.filter(([url]) => url === path);
  const open = () => fireEvent.click(resetButton('Reset All Default Sessions'));
  open();
  await act(async () => {
    fireEvent.click(resetButton('Cancel'));
  });
  expect(requests()).toHaveLength(0);
  open();
  vi.mocked(api).mockImplementation(async (url) =>
    url === path
      ? {
          ok: true,
          results: ['reset', 'busy', 'empty', 'failed'].map((status, i) => ({
            agentId: `agent${i}`,
            status,
          })),
        }
      : {},
  );
  fireEvent.click(resetButton('Reset All'));
  expect(await screen.findByText('Default session reset failed for: agent3.')).toBeTruthy();
  expect(screen.queryByText('Default session results')).toBeNull();
  fireEvent.click(screen.getByText('Dismiss'));
  expect(screen.queryByText(/Default session reset failed/)).toBeNull();
  expect(requests()).toHaveLength(1);
  const init = requests()[0][1]!;
  expect(init.method).toBe('POST');
  expect(JSON.parse(String(init.body))).toEqual({
    operationId: expect.stringMatching(/^[a-f0-9-]{36}$/),
  });
  expect(mocks.applyDefaultResets).toHaveBeenCalledWith(['agent0']);
  expect(mocks.setDraft).not.toHaveBeenCalled();
});

it('reports an uncertain result without retrying', async () => {
  renderApp();
  fireEvent.click(resetButton('Reset All Default Sessions'));
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === '/api/sessions/reset-defaults') throw Error('offline');
    return {};
  });
  fireEvent.click(resetButton('Reset All'));
  expect(await screen.findByText(/Reset results could not be confirmed/)).toBeTruthy();
  expect(
    vi.mocked(api).mock.calls.filter(([url]) => url === '/api/sessions/reset-defaults'),
  ).toHaveLength(1);
  expect(mocks.applyDefaultResets).not.toHaveBeenCalled();
});

it('silently refreshes successes and skips busy and empty defaults', async () => {
  renderApp();
  fireEvent.click(resetButton('Reset All Default Sessions'));
  vi.mocked(api).mockResolvedValue({
    ok: true,
    results: ['reset', 'busy', 'empty'].map((status, i) => ({ agentId: `agent${i}`, status })),
  });
  await act(async () => fireEvent.click(resetButton('Reset All')));
  expect(mocks.applyDefaultResets).toHaveBeenCalledWith(['agent0']);
  expect(document.querySelector('.default-reset-error')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('alertdialog')).toBeNull();
});
