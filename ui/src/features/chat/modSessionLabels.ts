import { useEffect, useState } from 'react';
import { api } from '../../app/api';

type Claim = { agentId: string; sessionId: string; label: string; disambiguator?: string };
export type SessionLabels = ReadonlyMap<string, string>;
type AgentSessionLabels = ReadonlyMap<string, SessionLabels>;
const emptyLabels: AgentSessionLabels = new Map();

function parseClaims(value: unknown): Claim[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const { agentId, sessionId, label, disambiguator } = row;
    return typeof agentId === 'string' &&
      agentId &&
      typeof sessionId === 'string' &&
      sessionId &&
      typeof label === 'string' &&
      label.trim()
      ? [
          {
            agentId,
            sessionId,
            label: label.trim(),
            disambiguator: typeof disambiguator === 'string' ? disambiguator.trim() : undefined,
          },
        ]
      : [];
  });
}

export async function loadModSessionLabels(
  paths: readonly string[],
  signal: AbortSignal,
): Promise<AgentSessionLabels> {
  const responses = await Promise.all(
    [...new Set(paths)].map(async (path) => {
      try {
        // The catalog provided a same-owner path. Never send the active agent,
        // session IDs, or any conversation data to a label provider.
        return parseClaims(
          (await api<{ labels?: unknown }>(path, { signal, redirect: 'error' }))?.labels,
        );
      } catch {
        return [];
      }
    }),
  );
  const claims = new Map<string, Map<string, Claim | null>>();
  for (const row of responses.flat()) {
    const bySession = claims.get(row.agentId) ?? new Map<string, Claim | null>();
    // A conflicting claim is not an override. Only Core's saved metadata
    // or the exact address can represent the session in that case.
    bySession.set(row.sessionId, bySession.has(row.sessionId) ? null : row);
    claims.set(row.agentId, bySession);
  }
  return new Map(
    [...claims].map(([agentId, bySession]) => {
      const counts = new Map<string, number>();
      for (const row of bySession.values())
        if (row) counts.set(row.label, (counts.get(row.label) ?? 0) + 1);
      return [
        agentId,
        new Map(
          [...bySession].flatMap(([id, row]) =>
            row
              ? [
                  [
                    id,
                    (counts.get(row.label) ?? 0) > 1
                      ? `${row.label} · ${row.disambiguator || id}`
                      : row.label,
                  ] as const,
                ]
              : [],
          ),
        ),
      ] as const;
    }),
  );
}

export function useModSessionLabels(paths: readonly string[] | undefined): AgentSessionLabels {
  const pathKey = JSON.stringify(paths ?? []);
  const [snapshot, setSnapshot] = useState<{ pathKey: string; labels: AgentSessionLabels }>();
  useEffect(() => {
    const endpoints: string[] = JSON.parse(pathKey);
    if (!endpoints.length) {
      setSnapshot(undefined);
      return;
    }
    const controller = new AbortController();
    void loadModSessionLabels(endpoints, controller.signal).then((labels) => {
      if (!controller.signal.aborted) setSnapshot({ pathKey, labels });
    });
    return () => controller.abort();
  }, [pathKey, paths]);
  // A disabled provider's previous result cannot flash while the new set loads.
  return snapshot?.pathKey === pathKey ? snapshot.labels : emptyLabels;
}

export function sessionDisplayLabel(id: string, saved?: string | null, labels?: SessionLabels) {
  return id === 'a2a' ? (saved ?? 'A2A') : (labels?.get(id) ?? saved ?? id);
}
