import { chatProvider, isAntigravity, isNativeThinkingProvider } from './modelSelectionOptions';
import { useRef } from 'react';
import { api } from './api';
import type { Agent, SavedProvider } from './types';

type Selection = {
  agentId: string;
  model: string;
  connectionId: string;
  reasoningEffort: string;
  autoReasoning?: boolean;
  thinkingMode?: string | null;
  temperature?: number;
};

// An Auto toggle isn't a tuning edit. Core preserves the locked tuning when it is omitted
// on a saved pair. Only a first save needs to materialize the effective catalog default.
async function autoSelection(path: string, resourceId: string) {
  const { selection, defaultSelection } = await api<{
    selection: Selection;
    defaultSelection: Selection | null;
  }>(path);
  if (
    !selection ||
    selection.agentId !== resourceId ||
    !selection.connectionId ||
    !selection.model ||
    defaultSelection === undefined
  )
    throw new Error('Could not verify the current agent model.');
  const { connectionId, model, reasoningEffort, thinkingMode, temperature } = selection;
  return defaultSelection
    ? { connectionId, model }
    : { connectionId, model, reasoningEffort, thinkingMode, temperature };
}

type Entry = {
  autoOnly: boolean;
  next: Agent;
  version: number;
  waiters: ((accepted: boolean) => void)[];
};
// Overview requests may have started before a successful save. Track only
// acknowledged writes; failed/pending intents must not mask server snapshots.
const acknowledgedVersions = new Map<string, number>();
export const modelSelectionWriteVersion = (agentId: string) =>
  acknowledgedVersions.get(agentId) ?? 0;
/** Serialize writes per captured owner and settle callers only after the latest
 * merged intent is acknowledged. Older acknowledgements never replace it. */
export function useModelSelectionWriter(
  providers: SavedProvider[],
  commit: (id: string, patch: Partial<Agent>) => void,
  report: (message: string) => void,
  pendingChanged?: (id: string, pending: boolean) => void,
) {
  const entries = useRef(new Map<string, Entry>());
  return (selected: Agent, patch: Partial<Agent>): Promise<boolean> => {
    const resourceId = selected.resourceId ?? selected.id;
    const key = JSON.stringify(['local', resourceId]);
    const pending = entries.current.get(key);
    // Omission preserves Auto in Core. An unrelated tuning write must not replay a stale flag.
    const next = { ...selected, autoReasoning: undefined, ...pending?.next, ...patch };
    // A deliberate provider change replaces the old connection identity.
    if (
      patch.provider !== undefined &&
      patch.provider !== (pending?.next ?? selected).provider &&
      patch.modelConnectionId === undefined
    )
      next.modelConnectionId = providers.find(
        (item) => !isAntigravity(item) && item.provider === patch.provider,
      )?.id;
    const connection = chatProvider(next, providers);
    if (!connection || !connection.models.includes(next.model)) {
      report('Could not save model selection: the selected connection or model is unavailable.');
      return Promise.resolve(false);
    }
    const entry: Entry = pending ?? { autoOnly: true, next, version: 0, waiters: [] };
    entry.autoOnly &&= patch.autoReasoning !== undefined && Object.keys(patch).length === 1;
    entry.next = next;
    entry.version++;
    const completion = new Promise<boolean>((resolve) => entry.waiters.push(resolve));
    if (pending) return completion;
    entries.current.set(key, entry);
    pendingChanged?.(selected.id, true);
    void (async () => {
      let accepted = false;
      try {
        for (;;) {
          const version = entry.version,
            intent = entry.next;
          const connection = chatProvider(intent, providers);
          if (!connection) break;
          try {
            const path = `/api/agents/${encodeURIComponent(resourceId)}/model-selection`;
            const acp = isAntigravity(connection);
            const autoReasoning = acp ? false : intent.autoReasoning;
            const settings =
              entry.autoOnly && !acp
                ? await autoSelection(path, resourceId)
                : {
                    connectionId: connection.id,
                    model: intent.model,
                    reasoningEffort: acp ? 'off' : intent.effort,
                    ...(isNativeThinkingProvider(connection)
                      ? { thinkingMode: intent.thinkingMode ?? null }
                      : {}),
                    ...(!acp ? { temperature: intent.temperature } : {}),
                  };
            if (version !== entry.version) continue;
            if (settings.connectionId !== connection.id || settings.model !== intent.model)
              throw new Error(
                'The default model changed. Refresh agent settings before changing Auto.',
              );
            const { selection } = await api<{ selection: Selection }>(path, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...settings, autoReasoning }),
            });
            if (
              autoReasoning !== undefined &&
              (selection.agentId !== resourceId ||
                selection.autoReasoning !== autoReasoning ||
                selection.connectionId !== connection.id ||
                selection.model !== intent.model ||
                !selection.reasoningEffort ||
                (acp
                  ? selection.thinkingMode != null || selection.temperature != null
                  : !Number.isFinite(selection.temperature)) ||
                (settings.reasoningEffort !== undefined &&
                  settings.reasoningEffort !== selection.reasoningEffort))
            )
              throw new Error(
                acp
                  ? 'Invalid Antigravity model acknowledgement.'
                  : 'Invalid Auto reasoning acknowledgement.',
              );
            if (
              isNativeThinkingProvider(connection) &&
              settings.reasoningEffort !== undefined &&
              (selection.model !== intent.model ||
                selection.reasoningEffort !== settings.reasoningEffort ||
                (selection.thinkingMode ?? null) !== (settings.thinkingMode ?? null))
            )
              throw new Error('Invalid native model selection acknowledgement.');
            if (version === entry.version) {
              acknowledgedVersions.set(selected.id, modelSelectionWriteVersion(selected.id) + 1);
              commit(selected.id, {
                provider: connection.provider,
                modelConnectionId: connection.id,
                model: selection.model,
                effort: selection.reasoningEffort,
                autoReasoning: selection.autoReasoning,
                thinkingMode: selection.thinkingMode ?? null,
                temperature:
                  typeof selection.temperature === 'number' &&
                  Number.isFinite(selection.temperature)
                    ? selection.temperature
                    : acp
                      ? 0.2
                      : intent.temperature,
              });
              accepted = true;
            }
          } catch (error) {
            if (version === entry.version)
              report(`Could not save model selection: ${(error as Error).message}`);
          }
          if (version === entry.version) break;
        }
      } finally {
        entries.current.delete(key);
        pendingChanged?.(selected.id, false);
        entry.waiters.forEach((resolve) => resolve(accepted));
      }
    })();
    return completion;
  };
}
