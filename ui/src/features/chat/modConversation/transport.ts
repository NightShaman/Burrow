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

const terminalStatus = (status: FictionAttempt['status']) =>
  status === 'succeeded' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed';

/** RunProgress uses its own terminal vocabulary; chat terminal status does not. */
const progressStatus = (turn: FictionAttempt) =>
  turn.status === 'succeeded' ? 'complete' : turn.status === 'interrupted' ? 'cancelled' : 'failed';

export function publicThoughtModelCall(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

type PublicThoughtSegment = { modelCall: number | null; text: string };

export function fictionThoughtEntries(
  segments: PublicThoughtSegment[],
  turn: FictionAttempt,
): ProgressEntry[] {
  return segments.flatMap(({ text, modelCall }, index) =>
    text
      ? [
          {
            id: `${turn.id}:thought:${index}`,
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
export type CommandResponse = {
  status: number;
  response: {
    ok: boolean;
    result: {
      command: string | null;
      answerText: string;
      commandReceipt: { error?: string; interruptedAttemptIds?: string[] };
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
  inputs = new Map<string, FictionInput>();
  imported = new Map<string, ImportedEntry>();
  private inputCursor = '0';
  private importCursor = '0';
  attempts = new Map<string, FictionAttempt>();
  live = new Map<string, LiveAttempt>();
  initialized = false;
  commandsSupported = false;
  boundary: Boundary | null = null;
  olderCursor: string | null = null;
  forwardCursor = '0';
  private attemptHasOlder = false;
  private inputOlder: string | null = null;
  private importOlder: string | null = null;
  get hasOlder() {
    return this.attemptHasOlder || this.inputOlder !== null || this.importOlder !== null;
  }
  private syncing: Promise<void> | null = null;
  constructor(
    readonly id: string,
    readonly request: ConversationRequest,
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
  async load() {
    // Do not race a previous visibility cycle that is still consuming cursors.
    await this.syncing?.catch(() => undefined);
    // Snapshot first: history need not be scanned to recover current work.
    const snapshot = await this.call<{
      activeAttempt: FictionAttempt | null;
      queue: FictionAttempt[];
      turnCursor: string;
      inputCursor: string;
      importCursor: string;
      boundary?: Boundary | null;
    }>('snapshot');
    this.commandsSupported = snapshot.boundary !== undefined;
    if (snapshot.boundary) {
      const changed =
        this.boundary?.turnCursor !== snapshot.boundary.turnCursor ||
        this.boundary?.generation !== snapshot.boundary.generation;
      this.boundary = snapshot.boundary;
      if (changed) {
        this.inputs.clear();
        this.imported.clear();
        this.attempts.clear();
        this.live.clear();
        this.attemptHasOlder = false;
        this.inputOlder = this.importOlder = this.olderCursor = null;
        this.forwardCursor = snapshot.boundary.turnCursor;
        this.inputCursor = snapshot.boundary.inputCursor;
      }
      this.importCursor = snapshot.importCursor;
      this.merge([...(snapshot.activeAttempt ? [snapshot.activeAttempt] : []), ...snapshot.queue]);
      this.initialized = true;
      return;
    }
    this.forwardCursor = snapshot.turnCursor;
    this.inputCursor = snapshot.inputCursor;
    this.importCursor = snapshot.importCursor;
    this.merge([...(snapshot.activeAttempt ? [snapshot.activeAttempt] : []), ...snapshot.queue]);
    const history = await this.call<{
      items: FictionAttempt[];
      nextCursor: string | null;
      hasMore: boolean;
    }>('history');
    this.merge([...history.items].reverse());
    await this.readOlderProjections();
    this.olderCursor = history.nextCursor;
    this.attemptHasOlder = history.hasMore;
    this.initialized = true;
  }
  async older() {
    await this.readOlderProjections(false);
    if (!this.attemptHasOlder || !this.olderCursor) return;
    const page = await this.call<{
      items: FictionAttempt[];
      nextCursor: string | null;
      hasMore: boolean;
    }>('history', { cursor: this.olderCursor });
    if (this.boundary) return;
    this.merge([...page.items].reverse());
    this.olderCursor = page.nextCursor;
    this.attemptHasOlder = page.hasMore;
  }
  private async readOlderProjections(initial = true) {
    if (this.boundary) return;
    // Each stream has its own reverse cursor. Prepend older imports in admission
    // order, never timestamp order (legacy timestamps may regress).
    if (initial || this.inputOlder !== null) {
      const page = await this.call<ProjectionPage<FictionInput>>('inputs', {
        direction: 'reverse',
        ...(initial ? {} : { cursor: this.inputOlder }),
        limit: 100,
      });
      if (this.boundary) return;
      this.inputs = new Map(
        [...page.items]
          .reverse()
          .map((item) => [item.id, item] as const)
          .concat([...this.inputs]),
      );
      this.inputOlder = page.hasMore ? page.nextCursor : null;
    }
    if (initial || this.importOlder !== null) {
      const page = await this.call<ProjectionPage<ImportedEntry>>('importedHistory', {
        direction: 'reverse',
        ...(initial ? {} : { cursor: this.importOlder }),
        limit: 100,
      });
      if (this.boundary) return;
      this.imported = new Map(
        [...page.items]
          .reverse()
          .map((item) => [item.id, item] as const)
          .concat([...this.imported]),
      );
      this.importOlder = page.hasMore ? page.nextCursor : null;
    }
  }
  private async readProjections() {
    // Separate immutable admission streams: neither is an attempt/history cursor.
    // Start at the lock-consistent snapshot tails, not lifetime origin.
    let more = true;
    while (more) {
      const page = await this.call<ProjectionPage<FictionInput>>('inputs', {
        direction: 'forward',
        cursor: this.inputCursor,
        limit: 100,
      });
      for (const item of page.items) this.inputs.set(item.id, item);
      this.inputCursor = page.nextCursor ?? this.inputCursor;
      more = page.hasMore;
    }
    if (this.boundary) return;
    more = true;
    while (more) {
      const page = await this.call<ProjectionPage<ImportedEntry>>('importedHistory', {
        direction: 'forward',
        cursor: this.importCursor,
        limit: 100,
      });
      for (const item of page.items) this.imported.set(item.id, item);
      this.importCursor = page.nextCursor ?? this.importCursor;
      more = page.hasMore;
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
      if (found) return { inputId: attempt.inputId ?? attempt.id, attachmentId: found.id };
    }
  }
  sync(): Promise<void> {
    // Polling and post-send catch-up share one cursor consumer.
    if (!this.syncing) {
      this.syncing = this.synchronize().finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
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
      this.forwardCursor = admissions.nextCursor;
      this.merge(admissions.items);
    }
    await this.readProjections();
    for (const attempt of [...this.attempts.values()].filter(pendingAttempt)) {
      const live: LiveAttempt = this.live.get(attempt.id) ?? {
        cursor: '0',
        text: '',
        segments: [],
      };
      const page = await this.call<{
        items: { sequence: string; event: { type: string; delta?: string; modelCall?: unknown } }[];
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
        }
      }
      live.cursor = page.nextCursor;
      this.live.set(attempt.id, live);
      const { turn } = await this.call<{ turn: FictionAttempt }>('status', { turnId: attempt.id });
      this.merge([turn]);
      if (!pendingAttempt(turn)) this.live.delete(turn.id);
    }
  }
  command(command: string, idempotencyKey: string) {
    return this.call<CommandResponse>('command', { command, idempotencyKey });
  }
  async cancel(turnId: string) {
    const { turn } = await this.call<{ turn: FictionAttempt }>('cancel', { turnId });
    this.merge([turn]);
  }
  async retry(turnId: string, idempotencyKey: string) {
    const { turn } = await this.call<{ turn: FictionAttempt }>('retry', { turnId, idempotencyKey });
    this.merge([turn]);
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
      const id = turn.inputId ?? turn.id;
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
            ...(turn.error
              ? { modelFailure: { origin: 'unknown', code: turn.error, retryable: true } }
              : {}),
          },
        });
      }
    }
    return [...result, ...live.sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''))];
  }
}
/** Presentation only. No generation is started by mounting or updating these cards. */
export type FictionIllustration = {
  id: string;
  afterTurnId?: string;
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
