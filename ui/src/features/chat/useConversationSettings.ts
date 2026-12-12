import { useCallback, useEffect, useRef, useState } from 'react';
import { api, jsonMutation } from '../../app/api';
import type { Agent, SavedProvider } from '../../app/types';

export type ConversationModel = Partial<
  Pick<Agent, 'effort' | 'temperature' | 'thinkingMode' | 'persistent'>
> & {
  model: string;
  modelConnectionId: string;
};
type Settings = { ok: true; projectId: string | null; models: Record<string, ConversationModel> };
function checkedSettings(data: Settings): Settings {
  if (
    !data?.ok ||
    !data.models ||
    (data.projectId !== null && typeof data.projectId !== 'string')
  ) {
    throw new Error('Invalid response from Core.');
  }
  return data;
}
type Patch = { projectId?: string | null; models?: Record<string, ConversationModel | null> };
type Address = { channelId: string } | { agentId: string; sessionId: string };
type Snapshot = { data?: Settings; pending: number; error?: string };
const empty: Snapshot = { pending: 0 };

export function conversationSettingsPath(address: Address): string {
  const query =
    'channelId' in address
      ? new URLSearchParams({ channelId: address.channelId })
      : new URLSearchParams({ agentId: address.agentId, sessionId: address.sessionId });
  return `/api/conversation-settings?${query}`;
}

export function conversationAgent(
  agent: Agent,
  override: ConversationModel | undefined,
  providers: SavedProvider[],
): Agent {
  return override
    ? {
        ...agent,
        ...override,
        provider: providers.find(({ id }) => id === override.modelConnectionId)?.provider ?? '',
        thinkingMode: override.thinkingMode ?? null,
      }
    : agent;
}

export function useConversationSettings(address: Address | null) {
  const path = address && conversationSettingsPath(address);
  const [snapshot, setSnapshot] = useState<{ path: string; state: Snapshot }>();
  const writers = useRef(
    new Map<string, { tail: Promise<unknown>; pending: number; data?: Settings }>(),
  );
  const current = useRef<string | null>(null);
  const activeRead = useRef<AbortController | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    current.current = path;
    if (!path) return;
    const controller = new AbortController();
    activeRead.current = controller;
    const activeWrite = writers.current.get(path);
    setSnapshot({ path, state: { pending: activeWrite?.pending ?? 0, data: activeWrite?.data } });
    void (async () => {
      await activeWrite?.tail;
      if (controller.signal.aborted) return;
      try {
        const data = checkedSettings(await api<Settings>(path, { signal: controller.signal }));
        if (!controller.signal.aborted && !writers.current.has(path))
          setSnapshot({ path, state: { data, pending: 0 } });
      } catch (error) {
        if (!controller.signal.aborted && !writers.current.has(path)) {
          setSnapshot({
            path,
            state: {
              pending: 0,
              error: `Could not load conversation settings: ${error instanceof Error ? error.message : String(error)}`,
            },
          });
        }
      }
    })();
    return () => {
      controller.abort();
      current.current = null;
    };
  }, [path, reload]);

  const write = useCallback(
    async (patch: Patch) => {
      if (!path || current.current !== path) throw new Error('Conversation changed.');
      activeRead.current?.abort();
      let writer = writers.current.get(path);
      if (!writer) {
        writer = { tail: Promise.resolve(), pending: 0 };
        writers.current.set(path, writer);
      }
      const owner = writer;
      owner.pending++;
      setSnapshot((previous) => ({
        path,
        state: {
          data: previous?.path === path ? previous.state.data : undefined,
          pending: owner.pending,
        },
      }));
      const request = owner.tail.then(() =>
        api<Settings>(path, jsonMutation('PATCH', patch)).then(checkedSettings),
      );
      owner.tail = request.catch(() => {});
      try {
        owner.data = await request;
      } catch (error) {
        if (current.current === path) {
          setSnapshot((previous) => ({
            path,
            state: {
              ...previous?.state,
              pending: owner.pending,
              error: `Could not save conversation settings: ${error instanceof Error ? error.message : String(error)}`,
            },
          }));
        }
        throw error;
      } finally {
        owner.pending--;
        if (!owner.pending) writers.current.delete(path);
        if (current.current === path) {
          setSnapshot((previous) => ({
            path,
            state: {
              ...previous?.state,
              data: owner.data ?? previous?.state.data,
              pending: owner.pending,
            },
          }));
        }
      }
    },
    [path],
  );

  return {
    ...(snapshot?.path === path ? snapshot.state : empty),
    write,
    refresh: () => setReload((n) => n + 1),
  };
}
