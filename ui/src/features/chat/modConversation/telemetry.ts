import { fetchApi } from '../../../app/api';
import type { FictionConversation, ConversationRequest } from './transport';

type Phase = 'submit' | 'stream' | 'render';
type Status = 'ok' | 'error';
type Correlation = { turnId?: string; inputId?: string };

// Only opaque identifiers cross this boundary. Never serialize a Mod response or exception.
function identifier(value: unknown) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]+$/.test(value) ? value : undefined;
}

export function chatTelemetry(modId: string | undefined, conversationId: string) {
  function emit(phase: Phase, status: Status, ids: Correlation = {}) {
    if (!modId) return;
    void fetchApi(`/api/mods/${encodeURIComponent(modId)}/_core/telemetry`, {
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({
        phase,
        status,
        conversationId: identifier(conversationId),
        inputId: identifier(ids.inputId),
        turnId: identifier(ids.turnId),
      }),
    })
      .then((response) => response.body?.cancel())
      .catch(() => {});
  }
  let previous = new Map<string, string>();
  let inputs = new Set<string>();
  let failedTurn: string | undefined;
  let initialized = false;
  let healthy: boolean | undefined;
  let pending: Correlation[] = [];
  return {
    observe(request: ConversationRequest): ConversationRequest {
      return async <T>(input: Record<string, unknown>) => {
        if (input.operation !== 'deltas' && input.operation !== 'status') return request<T>(input);
        try {
          return await request<T>(input);
        } catch (error) {
          failedTurn = identifier(input.turnId);
          throw error;
        }
      };
    },
    submit(status: Status, result?: unknown) {
      let ids: Correlation = {};
      try {
        const receipt = result as Correlation | undefined;
        ids = { inputId: receipt?.inputId, turnId: receipt?.turnId };
      } catch {
        /* An opaque receipt cannot change admission. */
      }
      emit('submit', status, ids);
    },
    // Observe the serialized cursor consumer, not every poll, token or React repaint.
    stream(chat: FictionConversation, event: 'sync' | 'history' | 'error') {
      if (event === 'error') {
        if (healthy !== false) emit('stream', 'error', { turnId: failedTurn });
        failedTurn = undefined;
        healthy = false;
        return;
      }
      if (event === 'history') {
        for (const turn of chat.attempts.values()) {
          if (turn.status !== 'queued' && turn.status !== 'running')
            previous.set(turn.id, turn.status);
        }
        inputs = new Set(chat.inputs.keys());
        return;
      }
      const current = new Map<string, string>();
      const changes: Correlation[] = [];
      for (const turn of chat.attempts.values()) {
        current.set(turn.id, turn.status);
        if (previous.get(turn.id) === turn.status) continue;
        if (!initialized && turn.status !== 'running' && turn.status !== 'queued') continue;
        changes.push({ turnId: turn.id, inputId: turn.inputId });
      }
      if (initialized && inputs.size !== chat.inputs.size) {
        const represented = new Set(changes.map((change) => change.inputId));
        for (const inputId of chat.inputs.keys()) {
          if (!inputs.has(inputId) && !represented.has(inputId)) changes.push({ inputId });
        }
      }
      inputs = new Set(chat.inputs.keys());
      initialized = true;
      if (!changes.length && healthy !== true) changes.push({});
      previous = current;
      healthy = true;
      for (const ids of changes) emit('stream', 'ok', ids);
      if (changes.length) pending = [...pending, ...changes];
    },
    get frame() {
      return pending;
    },
    committed(frame: Correlation[]) {
      if (!frame.length || pending[0] !== frame[0]) return;
      pending = pending.slice(frame.length);
      for (const ids of frame) emit('render', 'ok', ids);
    },
    failed() {
      emit('render', 'error', pending.length === 1 ? pending[0] : undefined);
    },
  };
}
