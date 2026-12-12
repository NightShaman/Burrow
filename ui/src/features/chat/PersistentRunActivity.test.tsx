import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { PersistentRunActivity } from './PersistentRunActivity';
import { projectChatActivity } from './chatActivityProjection';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

const makeRun = (now = Date.now()) => ({
  runId: 'run/1',
  agentId: 'agent-a',
  sessionId: 'session-a',
  persistent: {
    startedAt: new Date(now - 61_000).toISOString(),
    deadline: new Date(now + 119_000).toISOString(),
    hours: 1,
    extensions: [],
  },
});

it('counts down from Core and extends only the exact run after explicit activation', async () => {
  const run = makeRun();
  const exactButton = () => screen.getByRole('button', { name: 'Extend' });
  const view = render(<PersistentRunActivity run={run} />);
  expect(screen.getByRole('timer').textContent).toBe('1m left');
  fireEvent.change(screen.getByRole('textbox', { name: 'Extension duration' }), {
    target: { value: '24' },
  });
  expect(api).not.toHaveBeenCalled();
  vi.mocked(api).mockResolvedValue({
    persistent: {
      ...run.persistent,
      deadline: new Date(Date.parse(run.persistent.deadline) + 24 * 3_600_000).toISOString(),
      hours: 25,
    },
  });
  fireEvent.click(exactButton());
  expect(api).toHaveBeenCalledWith(
    '/api/chat/run%2F1/extend',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ agentId: 'agent-a', sessionId: 'session-a', hours: 24 }),
    }),
  );
  await waitFor(() => expect(screen.getByRole('timer').textContent).toBe('24h 1m left'));
  view.rerender(<PersistentRunActivity run={{ ...run }} />);
  expect(screen.getByRole('timer').textContent).toBe('24h 1m left');
  view.rerender(<PersistentRunActivity run={{ ...run, sessionId: 'session-b' }} />);
  expect(screen.getByRole('timer').textContent).toBe('1m left');
});

it('blocks invalid extension text and steps within whole-hour bounds without sending', () => {
  render(<PersistentRunActivity run={makeRun()} />);
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Extension duration' });
  const extend = screen.getByRole<HTMLButtonElement>('button', { name: 'Extend' });
  const less = screen.getByRole<HTMLButtonElement>('button', { name: /Decrease extension/ });
  const more = screen.getByRole<HTMLButtonElement>('button', { name: /Increase extension/ });
  expect(field.value).toBe('1');
  expect(less.disabled).toBe(true);
  fireEvent.click(more);
  expect(field.value).toBe('2');
  fireEvent.click(less);
  expect(field.value).toBe('1');
  for (const value of ['', '0', '25', '1.5', '1e1']) {
    fireEvent.change(field, { target: { value } });
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(extend.disabled).toBe(true);
    fireEvent.click(extend);
  }
  fireEvent.change(field, { target: { value: '24' } });
  expect(more.disabled).toBe(true);
  expect(extend.disabled).toBe(false);
  expect(api).not.toHaveBeenCalled();
});

it('shows failed Extend without making up time or transferring errors between runs', async () => {
  const run = makeRun();
  const view = render(<PersistentRunActivity run={run} />);
  vi.mocked(api).mockRejectedValueOnce(new Error('chat_run_not_found'));
  fireEvent.click(screen.getByRole('button', { name: 'Extend' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not extend run');
  expect(screen.getByRole('timer').textContent).toBe('1m left');
  view.rerender(<PersistentRunActivity run={{ ...run, runId: 'new' }} />);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('updates at the deadline and removes Extend when time is up', () => {
  vi.useFakeTimers();
  const now = Date.now();
  const run = makeRun(now);
  run.persistent.deadline = new Date(now + 1_000).toISOString();
  render(<PersistentRunActivity run={run} />);
  expect(screen.getByRole('timer').textContent).toBe('Less than 1m left');
  act(() => vi.advanceTimersByTime(1_000));
  expect(screen.getByRole('timer').textContent).toBe('Deadline reached');
  expect(screen.queryByRole('button', { name: 'Extend' })).toBeNull();
});

it('projects Persistent Mode from the matching foreground run, not same-id side/other runs', () => {
  const run = makeRun();
  const live = { ...run, status: 'running' };
  const result = projectChatActivity(
    {
      ok: true,
      runs: [
        { ...live, lane: 'side_question' },
        { ...live, agentId: 'other' },
        { ...live, status: 'completed' },
        live,
      ],
    },
    {
      agentId: run.agentId,
      sessionId: run.sessionId,
      isChildSession: false,
      hadRuns: false,
      now: Date.now(),
    },
  );
  expect(result.runtimeRun?.persistentActivity).toEqual({ ...run, cancelling: false });
});
