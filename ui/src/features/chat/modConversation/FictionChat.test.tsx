import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { mountFictionChat } from './FictionChat';
import type { ConversationRequest, FictionChatOptions } from './transport';

let dispose: (() => void) | undefined;
afterEach(() => {
  act(() => dispose?.());
  dispose = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const options: FictionChatOptions = {
  conversationId: 'fiction',
  participants: [{ id: 'mara', name: 'Mara', avatar: 'M' }],
  operator: { name: 'My King', avatar: 'K' },
  send: async () => ({}),
};
async function mount(
  overrides: Partial<FictionChatOptions> = {},
  respond?: (input: Record<string, unknown>) => unknown,
) {
  const calls: Record<string, unknown>[] = [];
  const root = document.createElement('div');
  document.body.append(root);
  const request: ConversationRequest = async <T,>(input: Record<string, unknown>) => {
    calls.push(input);
    const custom = respond?.(input);
    if (custom !== undefined) return (await custom) as T;
    if (input.operation === 'snapshot')
      return { activeAttempt: null, queue: [], turnCursor: '0' } as T;
    return { items: [], nextCursor: input.cursor ?? '0', hasMore: false } as T;
  };
  let surface!: ReturnType<typeof mountFictionChat>;
  await act(async () => {
    surface = mountFictionChat(root, { ...options, ...overrides }, request);
    dispose = surface.unmount;
  });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeTruthy());
  return {
    calls,
    update: (overrides: Partial<FictionChatOptions>) =>
      surface.update({ ...options, ...overrides }),
  };
}
it('keeps an ambiguous send draft and reuses its admission identity, without invoking slash commands', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValue({});
  const { calls } = await mount({ send });
  const composer = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(composer, { target: { value: '/stop' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await screen.findByText('Connection lost');
  expect((composer as HTMLTextAreaElement).value).toBe('/stop');
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0]);
  await waitFor(() => expect((composer as HTMLTextAreaElement).value).toBe(''));
  expect(calls.some((input) => input.operation === 'retry')).toBe(false);
  expect(screen.queryByRole('listbox')).toBeNull();
});
it('renders imported speech and an operator-only admission after reload without duplicating imported users', async () => {
  await mount({}, (input) => {
    if (input.operation === 'inputs')
      return {
        items: [
          {
            id: 'old',
            message: 'Original user',
            attachments: [],
            createdAt: '2026-12-08T01:00:00Z',
          },
          { id: 'only', message: '/dance', attachments: [], createdAt: '2026-12-08T02:00:00Z' },
        ],
        nextCursor: '2',
        hasMore: false,
      };
    if (input.operation === 'importedHistory')
      return {
        items: [
          {
            id: 'old',
            role: 'user',
            content: 'Original user',
            attachments: [],
            createdAt: '2026-12-08T01:00:00Z',
          },
          {
            id: 'answer',
            role: 'assistant',
            speakerId: 'mara',
            content: '**Original answer**',
            attachments: [],
            createdAt: '2026-12-08T01:00:01Z',
          },
        ],
        nextCursor: '2',
        hasMore: false,
      };
  });
  expect(screen.getAllByText('Original user')).toHaveLength(1);
  expect(screen.getByText('Original answer').tagName).toBe('STRONG');
  expect(screen.getByText('/dance')).toBeTruthy();
  expect(screen.getByLabelText('Mara avatar')).toBeTruthy();
});
it('presents illustration lifecycle using shared cards without exposing pending or failed preview URLs', async () => {
  await mount({
    illustrations: [
      {
        id: 'pending',
        speakerId: 'mara',
        createdAt: '2026-12-08T01:00:00Z',
        status: 'pending',
        previewUrl: '/never-pending.png',
      },
      {
        id: 'failed',
        speakerId: 'mara',
        createdAt: '2026-12-08T01:00:01Z',
        status: 'failed',
        previewUrl: '/never-failed.png',
        error: 'Paint caught fire',
      },
    ],
  });
  expect(screen.getByText('Creating image…')).toBeTruthy();
  expect(screen.getByText(/Paint caught fire/)).toBeTruthy();
  expect(screen.queryByRole('img', { name: 'Scene illustration' })).toBeNull();
});

it('sends over LAN HTTP without native randomUUID', async () => {
  vi.spyOn(crypto, 'randomUUID').mockImplementation(undefined as never);
  const send = vi.fn(async (_input: Parameters<FictionChatOptions['send']>[0]) => ({}));
  await mount({ send });
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
    target: { value: 'LAN message' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
});

it('anchors retries to the failed message rather than an ambiguous composer action list', async () => {
  const { calls } = await mount({}, (input) => {
    if (input.operation === 'history')
      return {
        items: [
          {
            id: 'failed-reply',
            inputId: 'input',
            speakerId: 'mara',
            runId: 'run',
            status: 'failed',
            message: 'A question',
            attachments: [],
            answerText: '',
            error: 'fixture failure',
            createdAt: '2026-12-08T07:00:00Z',
          },
        ],
        nextCursor: null,
        hasMore: false,
      };
    if (input.operation === 'retry')
      return {
        turn: {
          id: 'replacement',
          inputId: 'input',
          speakerId: 'mara',
          runId: 'retry-run',
          status: 'queued',
          message: 'A question',
          attachments: [],
          answerText: '',
          createdAt: '2026-12-08T07:01:00Z',
        },
      };
  });
  const retry = await screen.findByRole('button', { name: 'Retry Mara reply' });
  expect(retry.closest('.message-actions')).toBeTruthy();
  fireEvent.click(retry);
  await waitFor(() =>
    expect(calls.find((call) => call.operation === 'retry')?.turnId).toBe('failed-reply'),
  );
});

it('persists a scoped draft across unmount and recalls operator history', async () => {
  await mount({}, (input) =>
    input.operation === 'inputs'
      ? {
          items: [
            {
              id: 'old',
              message: 'Previously sent',
              attachments: [],
              createdAt: '2026-12-08T00:00:00Z',
            },
          ],
          nextCursor: '1',
          hasMore: false,
        }
      : undefined,
  );
  let input = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: 'Unsent saved draft' } });
  input.setSelectionRange(0, 0);
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  expect(input.value).toBe('Previously sent');
  input.setSelectionRange(input.value.length, input.value.length);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(input.value).toBe('Unsent saved draft');
  act(() => dispose?.());
  document.body.replaceChildren();
  dispose = undefined;
  await mount();
  input = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
  expect(input.value).toBe('Unsent saved draft');
});

it('reuses the same retry identity after an ambiguous response loss', async () => {
  const { calls } = await mount({}, (i) => {
    if (i.operation === 'history')
      return {
        items: [
          {
            id: 'failed',
            inputId: 'input',
            speakerId: 'mara',
            runId: 'run',
            status: 'failed',
            message: 'Question',
            attachments: [],
            answerText: '',
            error: 'failure',
            createdAt: '2026-12-08T00:00:00Z',
          },
        ],
        nextCursor: null,
        hasMore: false,
      };
    if (i.operation === 'retry') return Promise.reject(Error('Ambiguous response loss'));
  });
  const retry = screen.getByRole('button', { name: 'Retry Mara reply' });
  fireEvent.click(retry);
  await screen.findByText('Ambiguous response loss');
  fireEvent.click(retry);
  await waitFor(() => expect(calls.filter((i) => i.operation === 'retry')).toHaveLength(2));
  const retries = calls.filter((i) => i.operation === 'retry');
  expect(retries[0].turnId).toBe('failed');
  expect(retries[0].idempotencyKey).toEqual(expect.any(String));
  expect(retries[1]).toEqual(retries[0]);
});
it('guards concurrent retry clicks and removes the accepted original retry action', async () => {
  let resolve!: (value: unknown) => void;
  const response = new Promise((done) => {
    resolve = done;
  });
  const failed = {
    id: 'failed',
    inputId: 'input',
    speakerId: 'mara',
    runId: 'run',
    status: 'failed',
    message: 'Question',
    attachments: [],
    answerText: '',
    error: 'failure',
    createdAt: '2026-12-08T00:00:00Z',
  };
  const { calls } = await mount({}, (i) => {
    if (i.operation === 'history') return { items: [failed], nextCursor: null, hasMore: false };
    if (i.operation === 'retry') return response;
  });
  const retry = screen.getByRole('button', { name: 'Retry Mara reply' });
  fireEvent.click(retry);
  fireEvent.click(retry);
  expect(calls.filter((i) => i.operation === 'retry')).toHaveLength(1);
  expect((retry as HTMLButtonElement).disabled).toBe(true);
  await act(async () => resolve({ turn: { ...failed, id: 'replacement', status: 'queued' } }));
  expect(screen.queryByRole('button', { name: 'Retry Mara reply' })).toBeNull();
});

it('renders reasoning-only live deltas with the shared model-call label', async () => {
  const running = {
    id: 'thinking',
    inputId: 'input',
    speakerId: 'mara',
    runId: 'run',
    status: 'running',
    message: 'Question',
    attachments: [],
    answerText: '',
    createdAt: '2026-12-08T00:00:00Z',
  };
  await mount({}, (i) => {
    if (i.operation === 'snapshot')
      return {
        activeAttempt: running,
        queue: [],
        turnCursor: '1',
        inputCursor: '0',
        importCursor: '0',
      };
    if (i.operation === 'deltas')
      return {
        items: [
          {
            sequence: '1',
            event: { type: 'thought', modelCall: 2, delta: 'Considering the copper lantern.' },
          },
        ],
        nextCursor: '1',
      };
    if (i.operation === 'status') return { turn: running };
  });
  expect(await screen.findByText('Considering the copper lantern.')).toBeTruthy();
  expect(screen.getByText('Model call 2')).toBeTruthy();
});

it('preserves a newer draft and attachments when delayed admission succeeds', async () => {
  let resolve!: (value: unknown) => void;
  const response = new Promise((done) => {
    resolve = done;
  });
  const send = vi.fn(async () => response);
  await mount({ send });
  const picker = document.querySelector('input[type="file"]')!;
  fireEvent.change(picker, {
    target: { files: [new File(['first'], 'first.txt', { type: 'text/plain' })] },
  });
  await screen.findByText('first.txt');
  const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(draft, {
    target: { value: 'First input' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  fireEvent.change(picker, {
    target: { files: [new File(['second'], 'second.txt', { type: 'text/plain' })] },
  });
  await screen.findByText('second.txt');
  expect(draft.disabled).toBe(false);
  fireEvent.change(draft, { target: { value: 'Next unsent draft' } });
  await act(async () => resolve({}));
  expect(draft.value).toBe('Next unsent draft');
  expect(screen.queryByText('first.txt')).toBeNull();
  expect(screen.getByText('second.txt')).toBeTruthy();
});

it('stops synchronization while inactive and resumes the same composer without losing the draft', async () => {
  const { calls, update } = await mount();
  const input = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: 'Retained while inactive' } });
  vi.useFakeTimers();
  await act(async () => update({ active: false }));
  const count = calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2100);
  });
  expect(calls).toHaveLength(count);
  await act(async () => update({ active: true }));
  expect(calls.length).toBeGreaterThan(count);
  expect(screen.getByRole('textbox', { name: 'Message' })).toBe(input);
  expect(input.value).toBe('Retained while inactive');
});

it('dispatches discovered commands outside dialogue and reuses the command receipt on transport loss', async () => {
  const send = vi.fn();
  let requests = 0;
  const { calls } = await mount({ send }, (input) => {
    if (input.operation === 'snapshot')
      return {
        activeAttempt: null,
        queue: [],
        turnCursor: '0',
        inputCursor: '0',
        importCursor: '0',
        boundary: null,
      };
    if (input.operation === 'command') {
      if (++requests === 1) throw Error('Command receipt lost');
      return {
        status: 200,
        response: {
          ok: true,
          result: {
            command: 'stop',
            answerText: 'Stopped all admitted character attempts.',
            commandReceipt: {},
          },
        },
        replayed: true,
      };
    }
  });
  const composer = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: '/' } });
  expect(screen.getAllByRole('option')).toHaveLength(6);
  fireEvent.change(composer, { target: { value: '/stop' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await screen.findByText('Command receipt lost');
  expect(composer.value).toBe('/stop');
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await screen.findByText('This command already ran. Submit again to run it now.');
  expect(screen.queryByText('Stopped all admitted character attempts.')).toBeNull();
  expect(composer.value).toBe('/stop');
  const commands = calls.filter(({ operation }) => operation === 'command');
  expect(commands).toHaveLength(2);
  expect(commands[0]).toEqual(commands[1]);
  expect(commands[0].expectedGeneration).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it('uses one durable compact answer, clears archived feedback on mounted reset, and preserves the unsent draft', async () => {
  let generation = 0;
  let compacted = false;
  const answer = 'No compaction performed: fixture.';
  const { calls } = await mount({}, (input) => {
    if (input.operation === 'snapshot')
      return {
        activeAttempt: null,
        queue: [],
        turnCursor: '0',
        inputCursor: '0',
        importCursor: '0',
        feedbackSupported: true,
        boundary: generation
          ? { generation, resetAt: null, archiveId: 'archive', turnCursor: '0', inputCursor: '0' }
          : null,
      };
    if (input.operation === 'command') {
      compacted = true;
      return {
        response: {
          ok: true,
          result: {
            command: 'compact',
            runId: 'compact-run',
            answerText: answer,
            commandReceipt: {},
          },
        },
      };
    }
    if (input.operation === 'feedback') {
      return {
        items:
          compacted && !generation
            ? [{ id: 'compact-id', displayText: answer, createdAt: '2026-12-08T06:00:00Z' }]
            : [],
        nextCursor: '0',
        hasMore: false,
      };
    }
  });
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(editor, { target: { value: '/compact' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await screen.findByText(answer);
  expect(screen.getAllByText(answer)).toHaveLength(1);
  expect(screen.getByLabelText('Burrow avatar')).toBeTruthy();
  expect(calls.some(({ operation }) => operation === 'feedback')).toBe(true);
  fireEvent.change(editor, { target: { value: 'Unsent next line' } });
  generation++;
  await waitFor(() => expect(screen.queryByText(answer)).toBeNull(), { timeout: 2500 });
  expect(editor.value).toBe('Unsent next line');
});

it.each(['before retry', 'while retry is in flight'])(
  'discards an archived context receipt when reset happens %s without consuming the draft',
  async (resetTiming) => {
    let generation = 0;
    let attempts = 0;
    const archived = {
      status: 200,
      response: {
        ok: true,
        result: {
          command: 'context',
          answerText: 'Archived context answer',
          commandReceipt: {},
          contextReport: {
            version: 1,
            blocks: [{ title: 'Raw provider request (redacted)', markdown: 'Archived capture' }],
          },
        },
      },
      replayed: true,
    };
    const send = vi.fn();
    const { calls } = await mount({ send }, (input) => {
      if (input.operation === 'snapshot')
        return {
          activeAttempt: null,
          queue: [],
          turnCursor: '0',
          inputCursor: '0',
          importCursor: '0',
          boundary: generation
            ? { generation, resetAt: null, archiveId: 'archive', turnCursor: '0', inputCursor: '0' }
            : null,
        };
      if (input.operation === 'command') {
        if (++attempts === 1) throw Error('Context receipt lost');
        if (resetTiming === 'while retry is in flight' && generation === 0) {
          generation++;
          return archived;
        }
        return {
          ...archived,
          replayed: false,
          response: {
            ...archived.response,
            result: {
              ...archived.response.result,
              answerText: 'Current context answer',
              contextReport: undefined,
            },
          },
        };
      }
    });
    const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const click = () => fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    const commands = () => calls.filter(({ operation }) => operation === 'command');
    fireEvent.change(editor, { target: { value: '/context full' } });
    click();
    await screen.findByText('Context receipt lost');
    if (resetTiming === 'before retry') generation++;
    click();
    await screen.findByText(
      resetTiming === 'before retry'
        ? 'Conversation was reset. Submit again to run this command in the new conversation.'
        : 'This command already ran in the previous conversation. The conversation was reset.',
    );
    expect(editor.value).toBe('/context full');
    expect(screen.queryByText('Archived context answer')).toBeNull();
    expect(screen.queryByText('Raw provider request (redacted)')).toBeNull();
    if (resetTiming === 'before retry') expect(commands()).toHaveLength(1);
    else expect(commands()).toEqual([commands()[0], commands()[0]]);

    click();
    await screen.findByText('Current context answer');
    expect(commands().at(-1)?.idempotencyKey).not.toBe(commands()[0].idempotencyKey);
    expect(editor.value).toBe('');
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(['/context full', '/compact', '/new'])(
  'retires a stale %s key without clearing or automatically resubmitting the draft',
  async (command) => {
    let generation = 0;
    let requests = 0;
    const { calls } = await mount({}, (input) => {
      if (input.operation === 'snapshot')
        return {
          activeAttempt: null,
          queue: [],
          turnCursor: '0',
          inputCursor: '0',
          importCursor: '0',
          boundary: generation
            ? { generation, resetAt: null, archiveId: 'archive', turnCursor: '0', inputCursor: '0' }
            : null,
        };
      if (input.operation === 'command') {
        if (++requests === 1) throw Error('Request lost before admission');
        if (requests === 2) {
          generation++;
          throw Object.assign(Error('stale wire message'), {
            status: 409,
            code: 'mod_conversation_generation_stale',
          });
        }
        return {
          replayed: false,
          response: {
            ok: true,
            result: { command: 'context', answerText: 'Fresh result', commandReceipt: {} },
          },
        };
      }
    });
    const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' });
    const commands = () => calls.filter(({ operation }) => operation === 'command');
    fireEvent.change(editor, { target: { value: command } });
    fireEvent.click(button);
    await screen.findByText('Request lost before admission');
    expect(editor.value).toBe(command);
    fireEvent.click(button);
    await screen.findByText(
      'This command did not run because the conversation was reset. Submit again to run it in the new conversation.',
    );
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(editor.value).toBe(command);
    expect(commands()).toEqual([commands()[0], commands()[0]]);
    expect(commands()[0].expectedGeneration).toBe(0);

    fireEvent.click(button);
    await screen.findByText('Fresh result');
    expect(commands()).toHaveLength(3);
    expect(commands()[2].expectedGeneration).toBe(1);
    expect(commands()[2].idempotencyKey).not.toBe(commands()[0].idempotencyKey);
  },
);

it.each([true, false])(
  'survives remount during admission without automatically replaying or collapsing a later identical send',
  async (lateSuccess) => {
    let finish!: () => void;
    const send = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue({});
    const change = () =>
      fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
        target: { value: 'The lantern dims.' },
      });
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await mount({ send });
    change();
    submit();
    expect(sessionStorage.getItem('fiction-send:fiction')).not.toContain('lantern');
    act(() => dispose?.());
    if (lateSuccess) await act(async () => finish());
    await mount({ send });
    expect(send).toHaveBeenCalledTimes(1);
    submit();
    await waitFor(() => expect(sessionStorage.getItem('fiction-send:fiction')).toBeNull());
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    change();
    submit();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send.mock.calls[2][0].idempotencyKey).not.toEqual(send.mock.calls[0][0].idempotencyKey);
  },
);

it('allows an intentional identical new message after a lost response', async () => {
  const send = vi.fn().mockRejectedValueOnce(Error('No reply')).mockResolvedValue({});
  await mount({ send });
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
    target: { value: 'Again.' },
  });
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  submit();
  fireEvent.click(await screen.findByRole('button', { name: 'Treat as new message' }));
  submit();
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[0][0].idempotencyKey).not.toEqual(send.mock.calls[1][0].idempotencyKey);
});
it('keeps rejected input without implying an uncertain delivery', async () => {
  const send = vi
    .fn()
    .mockRejectedValue(Object.assign(new Error('request_body_too_large'), { status: 413 }));
  await mount({ send });
  const composer = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(composer, { target: { value: 'original' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await screen.findByText(/too large to send/);
  expect(screen.queryByText(/Send unconfirmed/)).toBeNull();
  expect((composer as HTMLTextAreaElement).value).toBe('original');
  expect(send).toHaveBeenCalledTimes(1);
});
it.each(['mod_conversation_context_over_budget', 'mod_conversation_request_body_too_large'])(
  'shows a saved turn after %s without replay',
  async (error) => {
    const { calls } = await mount({}, (input) =>
      input.operation === 'history'
        ? {
            items: [
              {
                id: 'receipt',
                inputId: 'original',
                speakerId: 'mara',
                runId: 'run',
                status: 'failed',
                message: 'Keep me',
                attachments: [],
                answerText: '',
                error,
                createdAt: '2026-12-08T07:00:00Z',
              },
            ],
            nextCursor: null,
            hasMore: false,
          }
        : undefined,
    );
    await screen.findByText(/Message saved/);
    expect(screen.getByText('Keep me')).toBeTruthy();
    expect(calls.some((i) => i.operation === 'retry')).toBe(false);
  },
);
