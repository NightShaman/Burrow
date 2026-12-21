import { Archive } from '../tasks/ArchivePage';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearBasicCredentials, setBasicCredentials } from '../../app/auth';
import { DecisionHistory, OperatorDecisions } from './OperatorDecisions';
import type { OperatorDecision } from './operatorDecisionsApi';

const base = '/api/operator-decisions';
const createdAt = '2026-12-12T20:00:00.000Z';
function row(id: string, question: string, options: string[] = []): OperatorDecision {
  return {
    id,
    status: 'pending',
    question,
    context: 'The release candidate passed its smoke test.',
    options,
    recommendation: 'Use the canary first.',
    agentId: 'quill',
    modId: 'burrow-pm',
    sessionId: 'release-planning',
    runId: 'run-1',
    projectId: 'burrow',
    projectName: 'Burrow',
    taskId: 'task-1',
    workRef: 'PM-27',
    createdAt,
    answer: null,
  };
}
const renderDecisions = () =>
  render(<OperatorDecisions agents={[{ id: 'quill', name: 'Quill' }]} />);
const open = () => fireEvent.click(screen.getByRole('button', { name: /^Operator Decisions/ }));
const history = () => {
  fireEvent.keyDown(document, { key: 'Escape' });
  render(<DecisionHistory agents={[]} />);
};
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));

function fixture(initial: OperatorDecision[]) {
  const state = { rows: initial, conflict: false, failList: false, failAnswer: false, pageSize: 1 };
  const requests: { path: string; credentials: string | null; body?: unknown }[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const event = (text: string) => stream?.enqueue(new TextEncoder().encode(text));
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    requests.push({
      path: input,
      credentials: new Headers(init.headers).get('authorization'),
      body: init.body && JSON.parse(String(init.body)),
    });
    const url = new URL(input, 'https://example.invalid');
    if (url.pathname === `${base}/events`) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
            once: true,
          });
          event('data: {}\r\n\r\n');
        },
        cancel() {
          stream = undefined;
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname === base) {
      if (state.failList) return Response.json({ ok: false }, { status: 503 });
      const matching = state.rows.filter((row) => row.status === url.searchParams.get('status'));
      const start = url.searchParams.get('cursor') === 'second+/' ? state.pageSize : 0;
      return Response.json({
        ok: true,
        decisions: matching.slice(start, start + state.pageSize),
        pendingCount: state.rows.filter((item) => item.status === 'pending').length,
        nextCursor: matching.length > start + state.pageSize ? 'second+/' : null,
      });
    }
    if (!url.pathname.startsWith(base))
      return Response.json({
        items: [],
        sessions: [],
        cards: [],
        projects: [],
        tasks: [],
        dates: [],
        nextCursor: null,
      });
    const id = decodeURIComponent(url.pathname.split('/')[3]);
    const target = state.rows.find((item) => item.id === id)!;
    if (state.failAnswer) return Response.json({ ok: false }, { status: 503 });
    const payload = JSON.parse(String(init.body));
    target.status = 'answered';
    target.answer = {
      text: state.conflict
        ? 'Answered in another tab'
        : (payload.text ?? target.options[payload.optionIndex]),
      optionIndex: state.conflict ? null : (payload.optionIndex ?? null),
      answeredAt: createdAt,
      answeredBy: 'operator',
    };
    if (state.conflict) return Response.json({ ok: false }, { status: 409 });
    return Response.json({ ok: true, decision: target });
  });
  vi.stubGlobal('fetch', fetch);
  return { state, event, requests };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearBasicCredentials();
});

describe('Operator Decisions', () => {
  it('updates the visible and accessible pending count while closed', async () => {
    const { state, event } = fixture([]);
    renderDecisions();
    const trigger = await screen.findByRole('button', { name: 'Operator Decisions, 0 pending' });
    expect(trigger.querySelector('.decisions-count')?.textContent).toBe('0');
    state.rows.push(row('release', 'Release now?'));
    await act(async () => event('data: {}\n\n'));
    await screen.findByRole('button', { name: 'Operator Decisions, 1 pending' });
    expect(trigger.querySelector('.decisions-count')?.textContent).toBe('1');
    expect(screen.queryByRole('dialog')).toBeNull();
    open();
    expect(screen.getByRole('dialog').querySelector('.decisions-count')?.textContent).toBe('1');
  });

  it('keeps a global count, pages the inbox, sends only the chosen index, and shows recorded history', async () => {
    setBasicCredentials('king', 'fixture password');
    const { requests } = fixture([
      row('first/slash', 'Where should the release go first?', ['Canary', 'Production']),
      row('second', 'What should the announcement say?'),
    ]);
    renderDecisions();
    const trigger = await screen.findByRole('button', { name: 'Operator Decisions, 2 pending' });
    trigger.focus();
    open();
    const dialog = screen.getByRole('dialog');
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: 'Close Operator Decisions' }),
    );
    expect(
      within(dialog).getByRole('heading', { name: 'Where should the release go first?' }),
    ).toBeTruthy();
    expect(within(dialog).getByText('PM-27')).toBeTruthy();
    expect(within(dialog).getByText('Use the canary first.')).toBeTruthy();
    expect(
      (within(dialog).getByRole('button', { name: 'Send answer' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Load more' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('button', { name: /announcement say/ });
    expect(requests.some(({ path }) => path.includes('cursor=second%2B%2F'))).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Canary' }));
    send();
    await screen.findByText('Answer recorded.');
    expect(requests.find(({ path }) => path.endsWith('/answer'))).toMatchObject({
      path: `${base}/first%2Fslash/answer`,
      body: { optionIndex: 0 },
    });
    expect(screen.queryByText('History')).toBeNull();
    expect(requests.some(({ path }) => path.includes('status=answered'))).toBe(false);
    history();
    await screen.findByRole('heading', { name: 'Recorded answer' });
    expect(screen.getAllByText('Canary')).toHaveLength(2);
    expect(screen.getByText(/operator ·/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-label')).toBe('Operator Decisions, 1 pending');
    expect(requests.every(({ credentials }) => credentials?.startsWith('Basic '))).toBe(true);
    expect(requests.some(({ path }) => path === `${base}/events`)).toBe(true);
  });

  it('invalidates on split SSE messages, ignores heartbeats, and preserves exact custom text through refresh and retry', async () => {
    const { state, event, requests } = fixture([
      row('note', 'What should the notice say?', ['Default notice']),
    ]);
    state.pageSize = 2;
    renderDecisions();
    await screen.findByRole('button', { name: 'Operator Decisions, 1 pending' });
    open();
    fireEvent.click(await screen.findByRole('radio', { name: 'Write a custom answer' }));
    const text = '  Hold for QA.\nPreserve exact spacing.  ';
    const input = screen.getByRole('textbox', { name: 'Custom answer' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: text } });
    await waitFor(() =>
      expect(requests.filter(({ path }) => path.includes('status=pending')).length).toBeGreaterThan(
        1,
      ),
    );
    const before = requests.length;
    await act(async () => event(': heartbeat\r\n\r\n'));
    expect(requests).toHaveLength(before);
    state.rows.unshift(row('new', 'New decision from another conversation'));
    await act(async () => {
      event('data: {}\r\n\r');
      event('\n');
    });
    await screen.findByRole('button', { name: 'Operator Decisions, 2 pending' });
    expect(input.value).toBe(text);
    fireEvent.click(screen.getByRole('button', { name: /New decision from another/ }));
    fireEvent.click(screen.getByRole('button', { name: /What should the notice say/ }));
    const restored = screen.getByRole('textbox', { name: 'Custom answer' }) as HTMLTextAreaElement;
    expect(restored.value).toBe(text);
    state.failAnswer = true;
    send();
    await screen.findByText('Could not send your answer. Try again.');
    expect(restored.value).toBe(text);
    state.failAnswer = false;
    send();
    await screen.findByText('Answer recorded.');
    expect(requests.filter(({ path }) => path.endsWith('/answer')).map(({ body }) => body)).toEqual(
      [{ text }, { text }],
    );
    history();
    await screen.findByRole('heading', { name: 'Recorded answer' });
    expect(document.querySelector('.decisions-recorded p')?.textContent).toBe(text);
  });

  it('refreshes after a stale answer without retrying the mutation or reopening the decision', async () => {
    const { state, requests } = fixture([row('stale', 'Is it ready to ship?')]);
    state.conflict = true;
    renderDecisions();
    await screen.findByRole('button', { name: 'Operator Decisions, 1 pending' });
    open();
    fireEvent.change(screen.getByRole('textbox', { name: 'Custom answer' }), {
      target: { value: 'No' },
    });
    send();
    await screen.findByText(/no longer pending/);
    await screen.findByText('No pending decisions.');
    expect(screen.queryByRole('button', { name: 'Send answer' })).toBeNull();
    expect(requests.filter(({ path }) => path.endsWith('/answer'))).toHaveLength(1);
    history();
    await screen.findByText('Answered in another tab');
  });

  it('opens read-only Archive history on demand, pages it and refreshes via the inbox stream', async () => {
    const answered = (id: string): OperatorDecision => ({
      ...row(id, `Question ${id}`),
      status: 'answered',
      answer: {
        text: `Answer ${id}`,
        optionIndex: null,
        answeredAt: createdAt,
        answeredBy: 'Alex',
      },
    });
    const { state, event, requests } = fixture([answered('A'), answered('B')]);
    renderDecisions();
    const view = render(<Archive agents={[]} decisionsEnabled={false} />);
    expect(screen.queryByRole('button', { name: /^Decisions/ })).toBeNull();
    view.rerender(<Archive agents={[]} />);
    expect(requests.some((r) => r.path.includes('status=answered'))).toBe(false);
    state.failList = true;
    fireEvent.click(screen.getByRole('button', { name: /^Decisions/ }));
    await screen.findByText('Could not load decision history.');
    state.failList = false;
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Decision history' })).getByText('Retry'),
    );
    await screen.findByText('Answer A');
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText('All dates')).toBeNull();
    fireEvent.click(screen.getByText('Load more'));
    fireEvent.click(await screen.findByRole('button', { name: /Question B/ }));
    await screen.findByText('Answer B');
    expect(screen.queryByText('Send answer')).toBeNull();
    state.rows[1].answer!.text = 'Updated answer';
    await act(async () => event('data: {}\n\n'));
    await screen.findByText('Updated answer');
    expect(requests.filter((r) => r.path === `${base}/events`)).toHaveLength(1);
  });

  it('distinguishes an unavailable inbox from a confirmed empty inbox and retries', async () => {
    const { state } = fixture([]);
    state.failList = true;
    renderDecisions();
    open();
    await screen.findByText('Could not load the inbox.');
    expect(screen.queryByText('No pending decisions.')).toBeNull();
    state.failList = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('No pending decisions.');
  });
});
