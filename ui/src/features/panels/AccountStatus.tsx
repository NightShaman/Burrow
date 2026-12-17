import { useEffect, useMemo, useState, type DragEvent } from 'react';
import {
  api,
  type AnthropicUsage,
  type AnthropicFullResets,
  type OpenAiUsage,
  type OpenAiAccountStatus,
} from '../../app/api';
import { readAccountOrder, writeAccountOrder } from '../../app/accountOrderStorage';
import { responseClock, serverNow, type ServerClock } from '../../app/serverClock';
import type { SavedProvider } from '../../app/types';
import { AccountCard } from './AccountCard';
import { OpenAiResets } from './OpenAiResets';
import { AnthropicResets, validFullResets } from './AnthropicResets';

export type AccountVendor = 'Antigravity' | 'Anthropic' | 'OpenAI';
export type UsageBar = {
  key: string;
  label: string;
  remainingPercent: number | null;
  resetAt: string | null;
};
export type AccountUsageCard = {
  id: string;
  name: string;
  vendor: AccountVendor;
  plan: string | null;
  state: 'loading' | 'ready' | 'error';
  bars: UsageBar[];
  accountStatus?: OpenAiAccountStatus;
  fullResets?: AnthropicFullResets | null;
  fullResetsFreshness?: AnthropicUsage['fullResetsFreshness'];
  inventoryReceivedAt?: number;
  clock?: ServerClock | null;
  error?: string;
  sample?: { ageMs: number; receivedAt: number } | null;
  rateLimited?: boolean;
  retry?: { afterMs: number; receivedAt: number } | null;
};

const oauthConfigured = (provider: SavedProvider) =>
  provider.auth?.type === 'oauth' ||
  provider.auth?.source === 'oauth' ||
  provider.auth?.source === 'openai-oauth' ||
  provider.auth?.source === 'anthropic-oauth' ||
  provider.auth?.source === 'claude-code' ||
  provider.authSource === 'oauth' ||
  provider.authSource === 'openai-oauth' ||
  provider.authSource === 'anthropic-oauth' ||
  provider.oauthConfigured === true;

export function accountVendor(provider: SavedProvider): AccountVendor | null {
  const identity = provider.auth?.provider?.toLowerCase();
  if (provider.apiType === 'antigravity' || identity === 'google-antigravity') return 'Antigravity';
  if (identity === 'anthropic') return 'Anthropic';
  if (identity === 'openai') return 'OpenAI';
  if (identity) return null;
  const source = provider.auth?.source ?? provider.authSource;
  if (source === 'anthropic-oauth' || source === 'claude-code') return 'Anthropic';
  if (source === 'openai-oauth') return 'OpenAI';
  if (provider.apiType === 'anthropic-messages') return 'Anthropic';
  if (provider.apiType === 'openai-responses') return 'OpenAI';
  return null;
}

export function oauthAccounts(providers: SavedProvider[]) {
  return providers
    .map((provider) => ({ provider, vendor: accountVendor(provider) }))
    .filter(
      (entry): entry is { provider: SavedProvider; vendor: AccountVendor } =>
        entry.vendor !== null && oauthConfigured(entry.provider),
    );
}

const titleCase = (value: string) =>
  value
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ');

export function formatResetIn(resetAt: string | null | undefined, nowMs: number = Date.now()) {
  if (!resetAt) return null;
  const target = new Date(resetAt).getTime();
  if (!Number.isFinite(target)) return null;
  const deltaMs = target - nowMs;
  if (deltaMs <= 0) return 'now';
  const minutes = Math.round(deltaMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days}d ${restHours}h` : `${days}d`;
}

const remainingFrom = (usedPercent: number | null | undefined) =>
  typeof usedPercent === 'number' && Number.isFinite(usedPercent)
    ? Math.max(0, Math.min(100, 100 - usedPercent))
    : null;

export function anthropicBars(usage: AnthropicUsage | null): UsageBar[] {
  if (!usage?.windows?.length) return [];
  const byKey = new Map(usage.windows.map((window) => [window.key, window]));
  const ordered = [byKey.get('five_hour'), byKey.get('seven_day'), ...usage.windows].filter(
    Boolean,
  ) as AnthropicUsage['windows'];
  const seen = new Set<string>();
  return ordered
    .filter((window) => (seen.has(window.key) ? false : (seen.add(window.key), true)))
    .slice(0, 2)
    .map((window) => ({
      key: window.key,
      label: titleCase(window.key),
      remainingPercent: remainingFrom(window.usedPercent),
      resetAt: window.resetAt ?? null,
    }));
}

export function openAiBars(usage: OpenAiUsage | null): UsageBar[] {
  if (!usage?.windows?.length) return [];
  const byKey = new Map(usage.windows.map((window) => [window.key, window]));
  const ordered = [byKey.get('primary'), byKey.get('secondary'), ...usage.windows].filter(
    Boolean,
  ) as OpenAiUsage['windows'];
  const seen = new Set<string>();
  return ordered
    .filter((window) => (seen.has(window.key) ? false : (seen.add(window.key), true)))
    .slice(0, 2)
    .map((window) => ({
      key: window.key,
      label: window.label || titleCase(window.key),
      remainingPercent: remainingFrom(window.usedPercent),
      resetAt: window.resetAt ?? null,
    }));
}

const ACCOUNT_REFRESH_MS = 30_000;

// Session-only display state retains the original sample age and cooldown across remounts.
// Retained percentages never establish model-pool eligibility.
const usageCardCache = new Map<string, AccountUsageCard>();
const accountCacheKey = (id: string, vendor: AccountVendor) => `${vendor}:${id}`;

type AnthropicUsageResponse = {
  ok?: boolean;
  usage?: AnthropicUsage | null;
  fetchedAt?: string | null;
  serverTime?: string;
  sampleAgeMs?: number | null;
  lastSuccess?: { fetchedAt: string; usage: AnthropicUsage } | null;
  lastError?: { status: number; error: string } | null;
  retryAfterMs?: number;
  error?: string;
};

export function anthropicCard(
  base: AccountUsageCard,
  result: AnthropicUsageResponse,
): AccountUsageCard {
  const receivedAt = performance.now();
  const serverMs = result.serverTime ? Date.parse(result.serverTime) : NaN;
  const clock = Number.isFinite(serverMs) ? { serverMs, receivedAt } : base.clock;
  const fetchedAt = result.fetchedAt ?? result.lastSuccess?.fetchedAt;
  const derivedAge = fetchedAt && clock ? clock.serverMs - Date.parse(fetchedAt) : NaN;
  const age = 'sampleAgeMs' in result ? (result.sampleAgeMs ?? NaN) : derivedAge;
  const usage = result.usage ?? result.lastSuccess?.usage;
  const failed = base.state === 'error' || result.ok === false;
  const inventoryFreshness = validFullResets(usage?.fullResets)
    ? usage?.fullResetsFreshness
    : undefined;
  return {
    ...base,
    clock,
    fullResets:
      usage && !failed && usage.fullResets === null
        ? null
        : validFullResets(usage?.fullResets)
          ? usage.fullResets
          : base.fullResets,
    fullResetsFreshness: inventoryFreshness
      ? {
          ...inventoryFreshness,
          stale: failed || inventoryFreshness.stale,
        }
      : {
          fetchedAt: base.fullResetsFreshness?.fetchedAt ?? null,
          sampleAgeMs: base.fullResetsFreshness?.sampleAgeMs ?? null,
          stale: true,
        },
    inventoryReceivedAt: inventoryFreshness ? receivedAt : base.inventoryReceivedAt,
    state: failed ? 'error' : 'ready',
    bars: usage ? anthropicBars(usage) : 'lastSuccess' in result ? [] : base.bars,
    sample:
      Number.isFinite(age) && age >= 0
        ? { ageMs: age, receivedAt }
        : 'lastSuccess' in result
          ? null
          : (base.sample ?? null),
    rateLimited:
      failed &&
      (result.lastError?.status === 429 || result.error === 'anthropic_oauth_usage_failed:429'),
    retry:
      typeof result.retryAfterMs === 'number' &&
      Number.isFinite(result.retryAfterMs) &&
      result.retryAfterMs > 0
        ? { afterMs: result.retryAfterMs, receivedAt }
        : null,
    error: result.error ?? base.error,
  };
}

export function useAccountUsage(
  providers: SavedProvider[],
  refreshMs = ACCOUNT_REFRESH_MS,
  revision = 0,
) {
  const accounts = useMemo(() => oauthAccounts(providers), [providers]);
  const signature = accounts.map((entry) => `${entry.provider.id}:${entry.vendor}`).join('|');
  const [cards, setCards] = useState<AccountUsageCard[]>([]);

  useEffect(() => {
    if (!accounts.length) {
      setCards([]);
      return;
    }
    let cancelled = false;
    setCards(
      accounts.map(({ provider, vendor }) => ({
        ...(usageCardCache.get(accountCacheKey(provider.id, vendor)) ?? {
          plan: null,
          state: vendor === 'Antigravity' ? ('ready' as const) : ('loading' as const),
          bars: [],
        }),
        id: provider.id,
        name: provider.provider || vendor,
        vendor,
      })),
    );

    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      await Promise.all(
        accounts.map(async ({ provider, vendor }) => {
          if (vendor === 'Antigravity') return;
          const key = accountCacheKey(provider.id, vendor);
          let next: AccountUsageCard;
          const base = {
            id: provider.id,
            name: provider.provider || vendor,
            vendor,
            plan: null as string | null,
          };
          let clock: ServerClock | null = null;
          let failedBody: Promise<AnthropicUsageResponse | null> | undefined;
          const options = {
            onResponse: (response: Response) => {
              clock = responseClock(response);
              if (vendor === 'Anthropic' && !response.ok) {
                // api() intentionally throws on HTTP errors; retain the additive usage metadata.
                failedBody = response
                  .clone()
                  .json()
                  .catch(() => null);
              }
            },
          };
          try {
            if (vendor === 'Anthropic') {
              const result = await api<AnthropicUsageResponse>(
                `/api/anthropic/oauth/usage?connectionId=${encodeURIComponent(provider.id)}`,
                {},
                options,
              );
              next = anthropicCard(
                { ...usageCardCache.get(key), ...base, clock, state: 'ready', bars: [] },
                result,
              );
            } else {
              const result = await api<{ usage?: OpenAiUsage | null }>(
                `/api/openai/oauth/usage?connectionId=${encodeURIComponent(provider.id)}`,
                {},
                options,
              );
              next = {
                ...base,
                clock,
                accountStatus: result.usage?.accountStatus,
                plan: result.usage?.planType ? titleCase(result.usage.planType) : null,
                state: 'ready',
                bars: openAiBars(result.usage ?? null),
              };
            }
          } catch (error) {
            const previous = usageCardCache.get(key);
            next = {
              ...base,
              ...previous,
              state: 'error',
              bars: previous?.bars ?? [],
              error: error instanceof Error ? error.message : 'Usage unavailable',
            };
            if (vendor === 'Anthropic') {
              const metadata = await failedBody;
              if (metadata && typeof metadata === 'object') {
                next = anthropicCard({ ...next, clock: clock ?? next.clock }, metadata);
              } else {
                // A network failure cannot renew a sample or a cooldown.
                next.rateLimited = false;
                next.fullResetsFreshness = {
                  fetchedAt: next.fullResetsFreshness?.fetchedAt ?? null,
                  sampleAgeMs: next.fullResetsFreshness?.sampleAgeMs ?? null,
                  stale: true,
                };
              }
            }
          }
          if (cancelled) return;
          usageCardCache.set(key, next);
          setCards((current) =>
            current.map((card) =>
              card.id === provider.id && card.vendor === vendor ? next : card,
            ),
          );
        }),
      );
      loading = false;
    };

    void load();
    const interval = window.setInterval(() => void load(), refreshMs);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, refreshMs, revision]);

  return cards;
}

export function accountUsageStatus(
  card: AccountUsageCard,
  elapsed = performance.now(),
): { label: string; tone: 'active' | 'paused' | 'quota-exceeded'; detail?: string } {
  if (card.vendor === 'Antigravity') return { label: 'Usage unavailable', tone: 'paused' };
  if (card.state === 'loading') return { label: 'Checking', tone: 'paused' };
  // A failed meter refresh is not an account restriction. Use the last reported
  // account evidence; transport errors/cooldowns must not replace its status.
  if (card.vendor !== 'OpenAI') {
    const known = card.bars.filter((bar) => bar.remainingPercent !== null);
    if (!known.length) return { label: 'Unknown', tone: 'paused' };
    return known.some((bar) => bar.remainingPercent === 0)
      ? { label: 'Limit Exceeded', tone: 'quota-exceeded' }
      : { label: 'Available', tone: 'active' };
  }
  const status = card.accountStatus;
  if (!status || !Number.isFinite(Date.parse(status.checkedAt)))
    return { label: 'Unknown', tone: 'paused' };
  const now = serverNow(card.clock, elapsed);
  if (now === null) return { label: 'Unknown', tone: 'paused' };
  const detail = `${status.reason} · ${status.scope}${status.resetAt ? ` · resets ${new Date(status.resetAt).toLocaleString()}` : ''} · checked ${new Date(status.checkedAt).toLocaleString()}`;
  if (
    now - Date.parse(status.checkedAt) > 600_000 ||
    (status.resetAt && Date.parse(status.resetAt) <= now)
  )
    return { label: 'Stale', tone: 'paused', detail };
  return {
    label: status.status === 'available' ? 'Available' : status.label,
    tone:
      status.status === 'available'
        ? 'active'
        : status.status === 'unknown'
          ? 'paused'
          : 'quota-exceeded',
    detail,
  };
}

function UsageMeter({
  bar,
  tone,
  now,
}: {
  bar: UsageBar;
  tone: 'primary' | 'secondary';
  now: number | null;
}) {
  const remaining = bar.remainingPercent;
  const level =
    remaining === null ? 'unknown' : remaining <= 15 ? 'low' : remaining <= 50 ? 'medium' : 'high';
  return (
    <div className={`account-meter ${tone}`}>
      <div className="usage">
        <i style={{ width: `${remaining ?? 0}%` }} />
      </div>
      <small className={`usage-percent ${level}`}>
        {remaining === null ? '—' : `${remaining}%`}
      </small>
      <small className="account-reset-time" aria-hidden={!bar.resetAt}>
        {bar.resetAt ? (now === null ? '—' : formatResetIn(bar.resetAt, now)) : '\u00a0'}
      </small>
    </div>
  );
}

export function AnthropicResetInventory({
  inventory,
  now,
}: {
  inventory?: AnthropicFullResets | null;
  now: number | null;
}) {
  if (
    !inventory ||
    !Number.isSafeInteger(inventory.availableCount) ||
    inventory.availableCount < 0 ||
    (inventory.nearestExpiresAt !== null &&
      !Number.isFinite(Date.parse(inventory.nearestExpiresAt)))
  )
    return null;
  const expiry = inventory.nearestExpiresAt;
  const expired = expiry !== null && now !== null && Date.parse(expiry) <= now;
  return (
    <span
      className="account-resets-summary"
      title={expiry ? `Earliest expiry: ${new Date(expiry).toLocaleString()}` : undefined}
    >
      <span>{expired ? 'Full resets awaiting refresh' : `${inventory.availableCount} Full`}</span>
      {!expired && inventory.availableCount > 0 && (
        <small>
          {expiry ? `expires ${now === null ? '—' : formatResetIn(expiry, now)}` : 'expiry unknown'}
        </small>
      )}
    </span>
  );
}

export const accountStatusOrderKey = 'hc.accountStatusOrder';

export function orderAccountStatusCards(cards: AccountUsageCard[], order: string[]) {
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...cards].sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
}

function useStatusData(providers: SavedProvider[]) {
  const [revision, setRevision] = useState(0);
  const cards = useAccountUsage(providers, ACCOUNT_REFRESH_MS, revision);
  const [now, setNow] = useState(performance.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), ACCOUNT_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);
  return { cards, now, refresh: () => setRevision((value) => value + 1) };
}

function AccountDetails({
  card,
  now,
  refresh,
}: {
  card: AccountUsageCard;
  now: number;
  refresh: () => void;
}) {
  return (
    <>
      {' '}
      {card.state === 'loading' && <small className="hint">Loading usage</small>}
      {card.vendor !== 'Antigravity' && card.state === 'ready' && !card.bars.length && (
        <small className="hint">No usage windows reported.</small>
      )}
      {card.bars.length > 0 && (
        <div className={`account-meters ${card.bars.length === 2 ? 'two-up' : ''}`}>
          {card.bars.map((bar, index) => (
            <UsageMeter
              key={bar.key}
              bar={bar}
              tone={index === 0 ? 'primary' : 'secondary'}
              now={serverNow(card.clock, now)}
            />
          ))}
        </div>
      )}
      {card.vendor === 'Anthropic' && (
        <AnthropicResets connectionId={card.id} name={card.name} onUsageRefresh={refresh}>
          <AnthropicResetInventory inventory={card.fullResets} now={serverNow(card.clock, now)} />
        </AnthropicResets>
      )}
      {card.vendor === 'OpenAI' && (
        <OpenAiResets connectionId={card.id} name={card.name} onUsageRefresh={refresh} />
      )}
    </>
  );
}

export function AccountStatusV2({ providers }: { providers: SavedProvider[] }) {
  const { cards, now, refresh } = useStatusData(providers);
  if (!cards.length)
    return (
      <div className="panel-body">
        <p className="hint">No OAuth accounts connected.</p>
      </div>
    );
  return (
    <section className="accounts-content account-status accounts-v2">
      {(['OpenAI', 'Anthropic', 'Antigravity'] as const).map((vendor) => {
        const accounts = cards.filter((card) => card.vendor === vendor);
        if (!accounts.length) return null;
        return (
          <section key={vendor} aria-label={vendor}>
            <h3>{vendor}</h3>
            {accounts.map((card) => {
              const status = accountUsageStatus(card, now);
              return (
                <div className="account-line" key={card.id}>
                  <div className="account-top">
                    <b>{card.name}</b>
                    <span
                      className={`account-connection-status ${status.tone}`}
                      title={status.detail}
                    >
                      {status.label}
                    </span>
                  </div>
                  <AccountDetails card={card} now={now} refresh={refresh} />
                </div>
              );
            })}
          </section>
        );
      })}
    </section>
  );
}

export function AccountStatus({ providers }: { providers: SavedProvider[] }) {
  const { cards, now, refresh } = useStatusData(providers);
  const [order, setOrder] = useState(() => readAccountOrder(accountStatusOrderKey));
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const orderedCards = useMemo(() => orderAccountStatusCards(cards, order), [cards, order]);

  useEffect(() => {
    setOrder((current) => {
      const next = [
        ...current,
        ...cards.map((card) => card.id).filter((id) => !current.includes(id)),
      ];
      if (next.length === current.length && next.every((id, index) => id === current[index]))
        return current;
      writeAccountOrder(accountStatusOrderKey, next);
      return next;
    });
  }, [cards]);

  const clearDrag = () => {
    setDraggedId(null);
    setDropTargetId(null);
  };
  const reorder = (dragged: string, target: string) =>
    setOrder((current) => {
      const next = [...current];
      const sourceIndex = next.indexOf(dragged);
      const targetIndex = next.indexOf(target);
      if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return current;
      next.splice(sourceIndex, 1);
      next.splice(targetIndex, 0, dragged);
      writeAccountOrder(accountStatusOrderKey, next);
      return next;
    });
  const handleDrop = (event: DragEvent<HTMLElement>, targetId: string) => {
    event.preventDefault();
    const sourceId = event.dataTransfer.getData('text/plain') || draggedId;
    if (sourceId && sourceId !== targetId) reorder(sourceId, targetId);
    clearDrag();
  };

  if (!cards.length)
    return (
      <div className="panel-body">
        <p className="hint">No Anthropic or OpenAI OAuth connections yet.</p>
      </div>
    );
  return (
    <section className="accounts-content account-status">
      <div className="account-stack">
        {orderedCards.map((card) => {
          const isDragging = draggedId === card.id;
          const isDropTarget = dropTargetId === card.id && !isDragging;
          const status = accountUsageStatus(card, now);
          return (
            <AccountCard
              key={card.id}
              name={card.name}
              subtitle={card.vendor !== 'OpenAI' ? card.vendor : undefined}
              status={<span title={status.detail}>{status.label}</span>}
              statusTone={status.tone}
              className={`${isDragging ? 'dragging' : ''} ${isDropTarget ? 'drop-target' : ''}`}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', card.id);
                setDraggedId(card.id);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setDropTargetId(card.id);
              }}
              onDragLeave={() =>
                setDropTargetId((current) => (current === card.id ? null : current))
              }
              onDrop={(event) => handleDrop(event, card.id)}
              onDragEnd={clearDrag}
            >
              <AccountDetails card={card} now={now} refresh={refresh} />
            </AccountCard>
          );
        })}
      </div>
    </section>
  );
}
