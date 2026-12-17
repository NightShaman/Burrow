import type {
  ChatAttachment,
  ProgressEntry,
  SessionAttachment,
  SessionTurn,
} from '../../../app/api';
import type { ContextReport } from '../contextReport';
import { finalizeThoughtProgress } from '../chatThoughtProgress';

export type FictionAttempt = {
  id: string;
  inputId?: string;
  retryOf?: string | null;
  speakerId: string;
  runId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';
  message: string;
  attachments: (SessionAttachment & { id: string })[];
  answerText: string | null;
  /** Durable public thought deltas projected by Core; empty when absent. */
  thoughtText?: string;
  /** Core final public call identity; older responses may omit it. */
  thoughtModelCall?: number | null;
  thoughtSegments?: PublicThoughtSegment[];
  error?: string;
  createdAt: string;
};

const operatorInputId = (attempt: FictionAttempt) =>
  attempt.inputId ?? attempt.retryOf ?? attempt.id;

const terminalStatus = (status: FictionAttempt['status']) =>
  status === 'succeeded' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed';

/** RunProgress uses its own terminal vocabulary; chat terminal status does not. */
const progressStatus = (turn: FictionAttempt) =>
  turn.status === 'succeeded' ? 'complete' : turn.status === 'interrupted' ? 'cancelled' : 'failed';

export function publicThoughtModelCall(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

type PublicThoughtSegment = { thoughtPartial?: boolean; modelCall: number | null; text: string };

export function fictionThoughtEntries(
  segments: PublicThoughtSegment[],
  turn: FictionAttempt,
): ProgressEntry[] {
  return segments.flatMap(({ text, modelCall, thoughtPartial }, index) =>
    text || thoughtPartial === true
      ? [
          {
            id: `${turn.id}:thought:${index}`,
            ...(thoughtPartial === true ? { thoughtPartial: true } : {}),
            text,
            ts: turn.createdAt,
            status: 'streaming' as const,
            modelCall: publicThoughtModelCall(modelCall),
          },
        ]
      : [],
  );
}

function recordedProgress(turn: FictionAttempt) {
  const segments = turn.thoughtSegments ?? [
    { text: turn.thoughtText ?? '', modelCall: turn.thoughtModelCall ?? null },
  ];
  return finalizeThoughtProgress(
    fictionThoughtEntries(segments, turn),
    progressStatus(turn),
    turn.answerText ?? '',
  );
}
export type FictionInput = {
  id: string;
  sourceId?: string;
  message: string;
  attachments: (SessionAttachment & { id: string })[];
  createdAt: string;
};
export type ImportedEntry = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  speakerId?: string;
  attachments: (SessionAttachment & { id: string })[];
  createdAt: string;
};
type Boundary = {
  generation: number;
  resetAt: string | null;
  archiveId: string | null;
  inputCursor: string;
  turnCursor: string;
};
type Snapshot = {
  activeAttempt: FictionAttempt | null;
  queue: FictionAttempt[];
  turnCursor: string;
  inputCursor: string;
  importCursor: string;
  boundary?: Boundary | null;
  feedbackSupported?: boolean;
};
type CompactFeedback = { id: string; createdAt: string; displayText: string };
export type CommandResponse = {
  status: number;
  response: {
    ok: boolean;
    result: {
      command: string | null;
      runId?: string;
      answerText: string;
      commandReceipt: { error?: string; interruptedAttemptIds?: string[]; generation?: number };
      contextReport?: ContextReport;
    };
  };
  replayed: boolean;
};
type LiveAttempt = {
  cursor: string;
  modelCall?: unknown;
  text: string;
  segments: PublicThoughtSegment[];
};
type ProjectionPage<T> = { items: T[]; nextCursor: string | null; hasMore: boolean };
export type ConversationRequest = <T>(input: Record<string, unknown>) => Promise<T>;
export const pendingAttempt = (turn: FictionAttempt) => ['queued', 'running'].includes(turn.status);

/** Mod-local transport over Core authority. Cursors are opaque: never derive them from IDs. */
export class FictionConversation {
  private state = {
    inputs: new Map<string, FictionInput>(),
    imported: new Map<string, ImportedEntry>(),
    attempts: new Map<string, FictionAttempt>(),
    live: new Map<string, LiveAttempt>(),
    feedback: new Map<string, CompactFeedback>(),
    inputCursor: '0',
    importCursor: '0',
    feedbackCursor: '0',
    forwardCursor: '0',
    olderCursor: null as string | null,
    attemptHasOlder: false,
    inputOlder: null as string | null,
    importOlder: null as string | null,
    boundary: null as Boundary | null,
    feedbackSupported: undefined as boolean | undefined,
  };
  initialized = false;
  commandsSupported = false;
  get inputs() {
    return this.state.inputs;
  }
  get imported() {
    return this.state.imported;
  }
  get attempts() {
    return this.state.attempts;
  }
  get live() {
    return this.state.live;
  }
  get boundary() {
    return this.state.boundary;
  }
  get generation() {
    return this.boundary?.generation ?? 0;
  }
  get feedbackSupported() {
    return this.state.feedbackSupported === true;
  }
  get olderCursor() {
    return this.state.olderCursor;
  }
  get forwardCursor() {
    return this.state.forwardCursor;
  }
  get hasOlder() {
    return (
      this.state.attemptHasOlder ||
      this.state.inputOlder !== null ||
      this.state.importOlder !== null
    );
  }
  private syncing: Promise<void> | null = null;
  private tail = Promise.resolve();
  private enqueue(action: () => Promise<void>, stream = false) {
    const queued = this.tail.then(async () => {
      try {
        await action();
      } catch (cause) {
        this.observe?.(this, 'error');
        throw cause;
      }
      this.observe?.(this, stream ? 'sync' : 'history');
    });
    this.tail = queued.catch(() => undefined);
    return queued;
  }
  constructor(
    readonly id: string,
    readonly request: ConversationRequest,
    private readonly observe?: (
      chat: FictionConversation,
      event: 'sync' | 'history' | 'error',
    ) => void,
  ) {}
  private call<T>(operation: string, fields: Record<string, unknown> = {}) {
    return this.request<T>({ operation, conversationId: this.id, ...fields });
  }
  private merge(items: FictionAttempt[]) {
    for (const item of items) {
      const prior = this.attempts.get(item.id);
      // A delayed admission/history response cannot resurrect a terminal attempt.
      if (prior && !pendingAttempt(prior) && pendingAttempt(item)) continue;
      this.attempts.set(item.id, item);
    }
  }
  private reset(snapshot: Snapshot & { boundary: Boundary }) {
    this.state = {
      inputs: new Map(),
      imported: new Map(),
      attempts: new Map(),
      live: new Map(),
      feedback: new Map(),
      feedbackCursor: '0',
      inputCursor: snapshot.boundary.inputCursor,
      forwardCursor: snapshot.boundary.turnCursor,
      importCursor: snapshot.importCursor,
      olderCursor: null,
      attemptHasOlder: false,
      inputOlder: null,
      importOlder: null,
      boundary: snapshot.boundary,
      feedbackSupported: snapshot.feedbackSupported ?? this.state.feedbackSupported,
    };
  }
  load() {
    return this.enqueue(async () => {
      if (this.initialized) return;
      await this.initialize(await this.call<Snapshot>('snapshot'));
    });
  }
  private async initialize(snapshot: Snapshot) {
    this.commandsSupported = snapshot.boundary !== undefined;
    this.state.feedbackSupported = snapshot.feedbackSupported;
    if (snapshot.boundary) {
      this.reset({ ...snapshot, boundary: snapshot.boundary });
      this.merge([...(snapshot.activeAttempt ? [snapshot.activeAttempt] : []), ...snapshot.queue]);
      this.initialized = true;
      return;
    }
    this.state.forwardCursor = snapshot.turnCursor;
    this.state.inputCursor = snapshot.inputCursor;
    this.state.importCursor = snapshot.importCursor;
    this.merge([...(snapshot.activeAttempt ? [snapshot.activeAttempt] : []), ...snapshot.queue]);
    const history = await this.call<{
      items: FictionAttempt[];
      nextCursor: string | null;
      hasMore: boolean;
    }>('history');
    this.merge([...history.items].reverse());
    await this.readOlderProjections();
    this.state.olderCursor = history.nextCursor;
    this.state.attemptHasOlder = history.hasMore;
    this.initialized = true;
  }
  older() {
    return this.enqueue(async () => {
      if (this.commandsSupported) {
        await this.readGeneration((draft) => draft.readOlder());
      } else await this.readOlder();
    });
  }
  private async readOlder() {
    await this.readOlderProjections(false);
    if (!this.state.attemptHasOlder || !this.olderCursor) return;
    const page = await this.call<{
      items: FictionAttempt[];
      nextCursor: string | null;
      hasMore: boolean;
    }>('history', { cursor: this.olderCursor });
    if (this.boundary) return;
    this.merge([...page.items].reverse());
    this.state.olderCursor = page.nextCursor;
    this.state.attemptHasOlder = page.hasMore;
  }
  private async readOlderProjections(initial = true) {
    if (this.boundary) return;
    // Each stream has its own reverse cursor. Prepend older imports in admission
    // order, never timestamp order (legacy timestamps may regress).
    if (initial || this.state.inputOlder !== null) {
      const page = await this.call<ProjectionPage<FictionInput>>('inputs', {
        direction: 'reverse',
        ...(initial ? {} : { cursor: this.state.inputOlder }),
        limit: 100,
      });
      if (this.boundary) return;
      this.state.inputs = new Map(
        [...page.items]
          .reverse()
          .map((item) => [item.id, item] as const)
          .concat([...this.inputs]),
      );
      this.state.inputOlder = page.hasMore ? page.nextCursor : null;
    }
    if (initial || this.state.importOlder !== null) {
      const page = await this.call<ProjectionPage<ImportedEntry>>('importedHistory', {
        direction: 'reverse',
        ...(initial ? {} : { cursor: this.state.importOlder }),
        limit: 100,
      });
      if (this.boundary) return;
      this.state.imported = new Map(
        [...page.items]
          .reverse()
          .map((item) => [item.id, item] as const)
          .concat([...this.imported]),
      );
      this.state.importOlder = page.hasMore ? page.nextCursor : null;
    }
  }
  private async readProjections() {
    // Separate immutable admission streams: neither is an attempt/history cursor.
    // Start at the lock-consistent snapshot tails, not lifetime origin.
    let more = true;
    while (more) {
      const page = await this.call<ProjectionPage<FictionInput>>('inputs', {
        direction: 'forward',
        cursor: this.state.inputCursor,
        limit: 100,
      });
      for (const item of page.items) this.inputs.set(item.id, item);
      this.state.inputCursor = page.nextCursor ?? this.state.inputCursor;
      more = page.hasMore;
    }
    if (this.boundary) return;
    more = true;
    while (more) {
      const page = await this.call<ProjectionPage<ImportedEntry>>('importedHistory', {
        direction: 'forward',
        cursor: this.state.importCursor,
        limit: 100,
      });
      for (const item of page.items) this.imported.set(item.id, item);
      this.state.importCursor = page.nextCursor ?? this.state.importCursor;
      more = page.hasMore;
    }
  }
  private async readFeedback() {
    let more = true;
    while (more) {
      const cursor = this.state.feedbackCursor;
      let page: ProjectionPage<CompactFeedback>;
      try {
        page = await this.call<ProjectionPage<CompactFeedback>>('feedback', { cursor });
      } catch (error) {
        // Older Core accepts snapshots with boundaries, but rejects the new
        // operation. Only the first schema-valid probe may downgrade support.
        const failure = error as { status?: number; code?: string } | null;
        if (
          this.state.feedbackSupported === undefined &&
          cursor === '0' &&
          failure?.status === 400 &&
          failure.code === 'mod_capability_input_invalid'
        ) {
          this.state.feedbackSupported = false;
          return;
        }
        throw error;
      }
      this.state.feedbackSupported = true;
      for (const item of page.items) this.state.feedback.set(item.id, item);
      this.state.feedbackCursor = page.nextCursor ?? cursor;
      more = page.hasMore && cursor !== this.state.feedbackCursor;
    }
  }
  attachmentOwner(
    attachment: SessionAttachment,
  ): { inputId: string; attachmentId: string } | undefined {
    for (const entry of [...this.imported.values(), ...this.inputs.values()]) {
      const found = entry.attachments.find((item) => item === attachment);
      if (found) return { inputId: entry.id, attachmentId: found.id };
    }
    for (const attempt of this.attempts.values()) {
      const found = attempt.attachments.find((item) => item === attachment);
      if (found) return { inputId: operatorInputId(attempt), attachmentId: found.id };
    }
  }
  sync(): Promise<void> {
    // Polling and post-send catch-up share one cursor consumer.
    if (!this.syncing) {
      this.syncing = this.enqueue(
        () =>
          this.commandsSupported
            ? this.readGeneration((draft) => draft.synchronize())
            : this.synchronize(),
        true,
      ).finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
  }
  /** Post-write catch-up must start after any polling read already in flight. */
  syncAfterWrite() {
    return this.enqueue(
      () =>
        this.commandsSupported
          ? this.readGeneration((draft) => draft.synchronize())
          : this.synchronize(),
      true,
    );
  }
  private async readGeneration(read: (draft: FictionConversation) => Promise<void>) {
    const start = await this.call<Snapshot>('snapshot');
    const startGeneration = start.boundary?.generation ?? 0;
    // A snapshot fetched before a boundary we already observed cannot rewind it.
    if (startGeneration < this.generation) return;
    if (start.boundary && startGeneration > this.generation)
      this.reset({ ...start, boundary: start.boundary });

    // Do not publish any page or live delta before a closing boundary check.
    // Core serializes each read, not this sequence of requests as a whole.
    const draft = new FictionConversation(this.id, this.request);
    draft.commandsSupported = true;
    draft.state = {
      ...this.state,
      inputs: new Map(this.inputs),
      imported: new Map(this.imported),
      attempts: new Map(this.attempts),
      feedback: new Map(this.state.feedback),
      live: new Map(
        [...this.live].map(([id, entry]) => [
          id,
          {
            ...entry,
            segments: entry.segments.map((segment) => ({ ...segment })),
          },
        ]),
      ),
      feedbackSupported: start.feedbackSupported ?? this.state.feedbackSupported,
    };
    let failure: { cause: unknown } | undefined;
    try {
      await read(draft);
    } catch (cause) {
      failure = { cause };
    }
    const end = await this.call<Snapshot>('snapshot');
    const endGeneration = end.boundary?.generation ?? 0;
    if (endGeneration < this.generation) return;
    if (end.boundary && endGeneration > this.generation) {
      this.reset({ ...end, boundary: end.boundary });
      return; // Next poll drains only the new generation from its floors.
    }
    if (failure) throw failure.cause;
    this.state = draft.state;
  }
  private async synchronize() {
    // A reload after /new starts at the generation floor. Drain each full
    // page rather than skipping to the snapshot tail or showing archived rows.
    const limit = 100;
    let more = true;
    while (more) {
      const admissions: { items: FictionAttempt[]; nextCursor: string } = await this.call('turns', {
        cursor: this.forwardCursor,
        limit,
      });
      more = Boolean(
        this.boundary &&
          admissions.items.length === limit &&
          admissions.nextCursor !== this.forwardCursor,
      );
      this.state.forwardCursor = admissions.nextCursor;
      this.merge(admissions.items);
    }
    await this.readProjections();
    if (this.commandsSupported && this.state.feedbackSupported !== false) await this.readFeedback();
    for (const attempt of [...this.attempts.values()].filter(pendingAttempt)) {
      const live: LiveAttempt = this.live.get(attempt.id) ?? {
        cursor: '0',
        text: '',
        segments: [],
      };
      const page = await this.call<{
        items: {
          sequence: string;
          event: { type: string; delta?: string; thoughtPartial?: boolean; modelCall?: unknown };
        }[];
        nextCursor: string;
      }>('deltas', { turnId: attempt.id, cursor: live.cursor });
      for (const { event } of page.items) {
        if (event.modelCall !== undefined && event.modelCall !== live.modelCall) {
          live.text = '';
          live.modelCall = event.modelCall;
        }
        if (event.type === 'text') live.text += event.delta ?? '';
        if (event.type === 'thought' && typeof event.delta === 'string') {
          const modelCall = publicThoughtModelCall(live.modelCall) ?? null;
          if (live.segments.at(-1)?.modelCall !== modelCall)
            live.segments.push({ modelCall, text: '' });
          live.segments.at(-1)!.text += event.delta;
          if (event.thoughtPartial === true) live.segments.at(-1)!.thoughtPartial = true;
        }
      }
      live.cursor = page.nextCursor;
      this.live.set(attempt.id, live);
      const { turn } = await this.call<{ turn: FictionAttempt }>('status', { turnId: attempt.id });
      this.merge([turn]);
      if (!pendingAttempt(turn)) this.live.delete(turn.id);
    }
  }
  command(command: string, idempotencyKey: string, expectedGeneration: number) {
    return this.call<CommandResponse>('command', { command, idempotencyKey, expectedGeneration });
  }
  async cancel(turnId: string) {
    const { turn } = await this.call<{ turn: FictionAttempt }>('cancel', { turnId });
    if (this.commandsSupported) await this.syncAfterWrite();
    else this.merge([turn]);
  }
  async retry(turnId: string, idempotencyKey: string) {
    const { turn } = await this.call<{ turn: FictionAttempt }>('retry', { turnId, idempotencyKey });
    if (this.commandsSupported) await this.syncAfterWrite();
    else this.merge([turn]);
  }
  async attachment(inputId: string, attachmentId: string) {
    const { attachment } = await this.call<{
      attachment: {
        kind: string;
        dataUrl?: string;
        text?: string;
        type: string;
        unsupportedReason?: string;
      };
    }>('attachment', { inputId, attachmentId });
    if (attachment.dataUrl) return (await fetch(attachment.dataUrl)).blob();
    if (attachment.kind === 'text' && typeof attachment.text === 'string')
      return new Blob([attachment.text], { type: attachment.type });
    throw new Error(attachment.unsupportedReason || 'Attachment cannot be reopened by Core.');
  }
  projected(): SessionTurn[] {
    // Imported array order is authoritative, even if original timestamps regress.
    const result: SessionTurn[] = [...this.imported.values()].map((entry) => ({
      id: entry.id,
      type: 'message',
      role: entry.role,
      content: entry.content,
      ts: entry.createdAt,
      metadata: { fromAgentId: entry.speakerId, attachments: entry.attachments },
    }));
    const seen = new Set(this.imported.keys());
    const attempts = [...this.attempts.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    const inputs = new Map(this.inputs);
    // Compatibility fallback for a history page whose input stream is not caught up.
    for (const turn of attempts) {
      const id = operatorInputId(turn);
      if (!inputs.has(id))
        inputs.set(id, {
          id,
          message: turn.message,
          attachments: turn.attachments,
          createdAt: turn.createdAt,
        });
    }
    const live: SessionTurn[] = [];
    for (const input of inputs.values()) {
      if (!seen.has(input.id) && !input.sourceId)
        live.push({
          id: input.id,
          type: 'message',
          role: 'user',
          content: input.message,
          ts: input.createdAt,
          metadata: { attachments: input.attachments },
        });
    }
    for (const turn of attempts) {
      if (!pendingAttempt(turn)) {
        const progress = recordedProgress(turn);
        live.push({
          id: turn.id,
          type: 'message',
          role: 'assistant',
          content: turn.answerText ?? '',
          ts: turn.createdAt,
          runId: turn.runId,
          metadata: {
            fromAgentId: turn.speakerId,
            chatResultVersion: 2,
            terminalStatus: terminalStatus(turn.status),
            ...(progress ? { progress } : {}),
            ...(turn.error ? { modelFailure: conversationFailure(turn.error) } : {}),
          },
        });
      }
    }
    for (const item of this.state.feedback.values()) {
      live.push({
        id: `command:compact:${item.id}`,
        type: 'message',
        role: 'assistant',
        content: item.displayText,
        ts: item.createdAt,
      });
    }
    return [...result, ...live.sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''))];
  }
}
/** Presentation only. No generation is started by mounting or updating these cards. */
export type FictionIllustration = {
  id: string;
  afterTurnId?: string;
  /** Exact suffix of the linked assistant speech to omit from display only. */
  displaySuffixToHide?: string;
  speakerId: string;
  createdAt: string;
  status: 'pending' | 'completed' | 'failed';
  previewUrl?: string | null;
  error?: string | null;
};
export function illustrationTurns(cards: FictionIllustration[]): SessionTurn[] {
  return cards.map((card) => ({
    id: `illustration:${card.id}`,
    type: 'message',
    role: 'assistant',
    ts: card.createdAt,
    content:
      card.status === 'failed'
        ? `Image generation failed${card.error ? `: ${card.error}` : '.'}`
        : card.status === 'pending'
          ? 'Creating image…'
          : card.previewUrl
            ? ''
            : 'Image unavailable.',
    metadata: {
      fromAgentId: card.speakerId,
      attachments:
        card.status === 'completed' && card.previewUrl
          ? [{ name: 'Scene illustration', type: 'image/png', preview: card.previewUrl }]
          : [],
    },
  }));
}
export function withIllustrations(
  turns: SessionTurn[],
  cards: FictionIllustration[],
  projectedCards: SessionTurn[],
): SessionTurn[] {
  const result = [...turns];
  for (let index = 0; index < cards.length; index++) {
    const card = cards[index];
    const parent = card.afterTurnId ? result.findIndex((turn) => turn.id === card.afterTurnId) : -1;
    // Do not show a new illustration for an older Core page before its speech is loaded.
    if (card.afterTurnId && parent < 0) continue;
    const suffix = card.displaySuffixToHide;
    const speech = result[parent];
    if (
      typeof suffix === 'string' &&
      suffix.length > 0 &&
      speech?.type === 'message' &&
      speech.role === 'assistant' &&
      turns.includes(speech) &&
      typeof speech.content === 'string' &&
      speech.content.endsWith(suffix)
    ) {
      // Only original turns qualify: multiple cards cannot progressively trim speech.
      result[parent] = { ...speech, content: speech.content.slice(0, -suffix.length) };
    }
    const insertion =
      parent >= 0 ? parent + 1 : result.findIndex((turn) => (turn.ts ?? '') > card.createdAt);
    result.splice(insertion < 0 ? result.length : insertion, 0, projectedCards[index]);
  }
  return result;
}
export type FictionChatOptions = {
  conversationId: string;
  participants: { id: string; name: string; avatar: string }[];
  operator: { name: string; avatar: string };
  illustrations?: FictionIllustration[];
  disabled?: boolean;
  /** Detached surfaces retain composer state but do not synchronize. */
  active?: boolean;
  placeholder?: string;
  /** Theater admits one input and its cast in scene order; generation stays in Core. */
  send: (input: {
    message: string;
    attachments: ChatAttachment[];
    idempotencyKey: string;
  }) => Promise<unknown>;
};

function conversationFailure(code: string) {
  const message =
    code === 'mod_conversation_context_over_budget'
      ? 'Message saved. The conversation exceeds the model’s context window.'
      : code === 'mod_conversation_request_body_too_large'
        ? 'Message saved. The assembled conversation is too large to send.'
        : undefined;
  return { origin: 'unknown' as const, code, retryable: true, message };
}
