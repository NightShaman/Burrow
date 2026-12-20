import { useEffect, useState } from 'react';
import { api, type SessionSummary } from '../../app/api';
import type { SessionLabelEndpoint } from '../../app/modPanels';

type Claim = { agentId: string; sessionId: string; label: string; disambiguator?: string };
type OwnedLabel = { modId: string; label: string };
export type SessionLabels = ReadonlyMap<string, OwnedLabel>;
type AgentSessionLabels = ReadonlyMap<string, SessionLabels>;
const noEndpoints: readonly SessionLabelEndpoint[] = [];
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
  endpoints: readonly SessionLabelEndpoint[],
  signal: AbortSignal,
): Promise<AgentSessionLabels> {
  const responses = await Promise.all(
    [...new Map(endpoints.map((endpoint) => [endpoint.path, endpoint])).values()].map(
      async ({ modId, path }) => {
        try {
          // The catalog provided a same-owner path. Never send the active agent,
          // session IDs, or any conversation data to a label provider.
          return parseClaims(
            (await api<{ labels?: unknown }>(path, { signal, redirect: 'error' }))?.labels,
          ).map((row) => ({ ...row, modId }));
        } catch {
          return [];
        }
      },
    ),
  );
  type OwnedClaim = Claim & { modId: string };
  const claims = new Map<string, Map<string, OwnedClaim | null>>();
  for (const row of responses.flat()) {
    const bySession = claims.get(row.agentId) ?? new Map<string, OwnedClaim | null>();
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
                    {
                      modId: row.modId,
                      label:
                        (counts.get(row.label) ?? 0) > 1
                          ? `${row.label} · ${row.disambiguator || id}`
                          : row.label,
                    },
                  ] as const,
                ]
              : [],
          ),
        ),
      ] as const;
    }),
  );
}

export function useModSessionLabels(
  endpoints: readonly SessionLabelEndpoint[] = noEndpoints,
): AgentSessionLabels {
  const pathKey = JSON.stringify(endpoints);
  const [snapshot, setSnapshot] = useState<{ pathKey: string; labels: AgentSessionLabels }>();
  useEffect(() => {
    if (!endpoints.length) {
      setSnapshot(undefined);
      return;
    }
    const controller = new AbortController();
    void loadModSessionLabels(endpoints, controller.signal).then((labels) => {
      if (!controller.signal.aborted) setSnapshot({ pathKey, labels });
    });
    return () => controller.abort();
  }, [pathKey, endpoints]);
  // A disabled provider's previous result cannot flash while the new set loads.
  return snapshot && snapshot.pathKey === pathKey ? snapshot.labels : emptyLabels;
}

export function sessionDisplayLabel(
  session: SessionSummary,
  agentId: string,
  labels?: SessionLabels,
) {
  const { id, label, externalModOwnerId } = session;
  // Core’s reserved inbox predates provider labels and is not an external route.
  if (id === 'a2a') return label ?? 'A2A';
  const claim = labels?.get(id);
  // The catalog binds the contribution to its provider; only Core's summary
  // can bind that provider to this exact conversation.
  if (
    claim &&
    externalModOwnerId &&
    claim.modId === externalModOwnerId &&
    session.agentId === agentId
  ) {
    return claim.label;
  }
  if (session.displayName?.trim()) return session.displayName;
  return label ?? (id.startsWith('mod:') ? 'Mod chat' : id);
}
