import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type AnthropicUsage,
  type AnthropicFullResets,
  type OpenAiUsage,
  type OpenAiAccountStatus,
} from '../../app/api';
import {
  antigravityGroups,
  antigravityWindowLabels,
  type AntigravityGroup,
  type AntigravityUsageWindow,
} from '../../app/antigravityUsage';
import { isAntigravityGroupHidden } from '../../app/accountOrderStorage';
import { useAccountRailPreferences } from '../../app/useAccountRailPreferences';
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
  antigravityWindows?: AntigravityUsageWindow[];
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
let readSequence = 0;
const publishedSequence = new Map<string, number>();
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

async function loadAccount(provider: SavedProvider, vendor: AccountVendor, signal: AbortSignal) {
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
    if (vendor === 'Antigravity') {
      const result = await api<{
        ok: boolean;
        usage?: { windows?: AntigravityUsageWindow[] } | null;
      }>(
        `/api/antigravity/oauth/usage?connectionId=${encodeURIComponent(provider.id)}`,
        { signal },
        options,
      );
      if (!result.ok) throw new Error('Usage unavailable');
      next = {
        ...base,
        clock: clock ?? { serverMs: Date.now(), receivedAt: performance.now() },
        state: 'ready',
        bars: [],
        antigravityWindows: result.usage?.windows ?? [],
      };
    } else if (vendor === 'Anthropic') {
      const result = await api<AnthropicUsageResponse>(
        `/api/anthropic/oauth/usage?connectionId=${encodeURIComponent(provider.id)}`,
        { signal },
        options,
      );
      next = anthropicCard(
        { ...usageCardCache.get(key), ...base, clock, state: 'ready', bars: [] },
        result,
      );
    } else {
      const result = await api<{ usage?: OpenAiUsage | null }>(
        `/api/openai/oauth/usage?connectionId=${encodeURIComponent(provider.id)}`,
        { signal },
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
  return next;
}

type Accounts = ReturnType<typeof oauthAccounts>;
type Listener = (card: AccountUsageCard) => void;
const polls = new Map<
  string,
  { listeners: Set<Listener>; refresh: () => void; stop: () => void }
>();

// Antigravity accounts progress independently. Other vendors share the original
// batch barrier, so only identical batches at the same cadence share a timer.
function subscribeUsage(accounts: Accounts, ms: number, listener: Listener, manual: boolean) {
  const scope = JSON.stringify([
    ms,
    accounts.map(({ provider, vendor }) => accountCacheKey(provider.id, vendor)).sort(),
  ]);
  let poll = polls.get(scope);
  if (!poll) {
    const listeners = new Set<Listener>();
    let active: AbortController | undefined;
    const tick = () => {
      if (active) return;
      const controller = new AbortController();
      active = controller;
      void Promise.all(
        accounts.map(async ({ provider, vendor }) => {
          const sequence = ++readSequence;
          const card = await loadAccount(provider, vendor, controller.signal);
          if (controller.signal.aborted) return;
          // Different batches can overlap on one connection. Never roll back its sample.
          const key = accountCacheKey(provider.id, vendor);
          if (sequence > (publishedSequence.get(key) ?? 0)) {
            publishedSequence.set(key, sequence);
            usageCardCache.set(key, card);
          }
          const latest = usageCardCache.get(key) ?? card;
          for (const notify of listeners) notify(latest);
        }),
      ).finally(() => {
        if (active === controller) active = undefined;
      });
    };
    const timer = window.setInterval(tick, ms);
    poll = {
      listeners,
      refresh() {
        active?.abort();
        active = undefined;
        tick();
      },
      stop() {
        window.clearInterval(timer);
        active?.abort();
      },
    };
    polls.set(scope, poll);
  }
  poll.listeners.add(listener);
  if (manual || poll.listeners.size === 1) poll.refresh();
  return () => {
    poll.listeners.delete(listener);
    if (!poll.listeners.size) {
      poll.stop();
      polls.delete(scope);
    }
  };
}

export function useAccountUsage(
  providers: SavedProvider[],
  refreshMs = ACCOUNT_REFRESH_MS,
  revision = 0,
) {
  const accounts = useMemo(() => oauthAccounts(providers), [providers]);
  const signature = JSON.stringify(
    accounts.map(({ provider, vendor }) => [provider.id, vendor, provider.provider]),
  );
  const previousRevision = useRef(revision);
  const [cards, setCards] = useState<AccountUsageCard[]>([]);

  useEffect(() => {
    if (!accounts.length) {
      setCards([]);
      return;
    }

    setCards(
      accounts.map(({ provider, vendor }) => ({
        ...(usageCardCache.get(accountCacheKey(provider.id, vendor)) ?? {
          plan: null,
          state: 'loading' as const,
          bars: [],
        }),
        id: provider.id,
        name: provider.provider || vendor,
        vendor,
      })),
    );

    const manual = previousRevision.current !== revision;
    previousRevision.current = revision;
    const notify: Listener = (next) =>
      setCards((current) =>
        current.map((card) =>
          card.id === next.id && card.vendor === next.vendor ? { ...next, name: card.name } : card,
        ),
      );
    const groups = accounts.filter((a) => a.vendor === 'Antigravity').map((a) => [a]);
    const batch = accounts.filter((a) => a.vendor !== 'Antigravity');
    if (batch.length) groups.push(batch);
    const unsubscribe = groups.map((group) => subscribeUsage(group, refreshMs, notify, manual));
    return () => unsubscribe.forEach((stop) => stop());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, refreshMs, revision]);
  return cards;
}

export function accountUsageStatus(
  card: AccountUsageCard,
  elapsed = performance.now(),
): { label: string; tone: 'active' | 'paused' | 'quota-exceeded'; detail?: string } {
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
  windowLabel,
}: {
  bar: UsageBar;
  windowLabel?: 'visible' | 'accessible';
  tone: 'primary' | 'secondary';
  now: number | null;
}) {
  const remaining = bar.remainingPercent;
  const level =
    remaining === null ? 'unknown' : remaining <= 15 ? 'low' : remaining <= 50 ? 'medium' : 'high';
  return (
    <div
      className={`account-meter ${tone}`}
      role={windowLabel === 'accessible' ? 'group' : undefined}
      aria-label={windowLabel === 'accessible' ? bar.label : undefined}
    >
      {windowLabel === 'visible' && <small className="account-window-label">{bar.label}</small>}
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
  if (!validFullResets(inventory) || inventory.availableCount === 0) return null;
  const expiry = inventory.nearestExpiresAt;
  const expired = expiry !== null && now !== null && Date.parse(expiry) <= now;
  return (
    <span
      className="account-resets-summary"
      title={expiry ? `Earliest expiry: ${new Date(expiry).toLocaleString()}` : undefined}
    >
      <span>{expired ? 'Full resets awaiting refresh' : `${inventory.availableCount} Full`}</span>
      {!expired && (
        <small>
          {expiry ? `expires ${now === null ? '—' : formatResetIn(expiry, now)}` : 'expiry unknown'}
        </small>
      )}
    </span>
  );
}

export { accountStatusOrderKey } from '../../app/accountOrderStorage';

export function orderAccountStatusCards<T extends { id: string }>(cards: T[], order: string[]) {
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
  const { order, hiddenIds, hiddenAntigravityGroups } = useAccountRailPreferences();
  const visibleCards = useMemo(() => {
    const hidden = new Set(hiddenIds);
    return orderAccountStatusCards(
      cards.filter((card) => !hidden.has(card.id)),
      order,
    );
  }, [cards, order, hiddenIds]);
  return {
    visibleCards,
    antigravityGroupsFor: (id: string) =>
      antigravityGroups.filter(
        (group) => !isAntigravityGroupHidden(hiddenAntigravityGroups, id, group),
      ),
    allHidden: cards.length > 0 && !visibleCards.length,
    hasSavedOrder: order.length > 0,
    now,
    refresh: () => setRevision((value) => value + 1),
  };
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
      {card.state === 'ready' && !card.bars.length && (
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
        <AnthropicResets
          connectionId={card.id}
          name={card.name}
          onUsageRefresh={refresh}
          empty={(card.fullResets?.availableCount ?? 0) <= 0}
          inventoryFetchedAt={card.fullResetsFreshness?.fetchedAt}
        >
          <AnthropicResetInventory inventory={card.fullResets} now={serverNow(card.clock, now)} />
        </AnthropicResets>
      )}
      {card.vendor === 'OpenAI' && (
        <OpenAiResets connectionId={card.id} name={card.name} onUsageRefresh={refresh} />
      )}
    </>
  );
}

function antigravityBars(card: AccountUsageCard, group: AntigravityGroup): UsageBar[] {
  const windows = card.antigravityWindows?.filter((window) => window.group === group);
  if (!windows?.length) return [];
  return antigravityWindowLabels.map((label) => {
    const window = windows.find((entry) => entry.label === label);
    return {
      key: window?.key ?? label,
      label,
      remainingPercent:
        typeof window?.remainingPercent === 'number' && Number.isFinite(window.remainingPercent)
          ? Math.max(0, Math.min(100, window.remainingPercent))
          : null,
      resetAt: window?.resetAt ?? null,
    };
  });
}

function AntigravityMeters({
  card,
  bars,
  now,
  compact = false,
}: {
  card: AccountUsageCard;
  bars: UsageBar[];
  now: number;
  compact?: boolean;
}) {
  return (
    <>
      {card.state === 'error' && <small className="hint">Usage unavailable</small>}
      {bars.length ? (
        <div className={`account-meters two-up${compact ? '' : ' antigravity-meters'}`}>
          {bars.map((bar, index) => (
            <UsageMeter
              key={bar.label}
              bar={bar}
              windowLabel={compact ? 'accessible' : 'visible'}
              tone={index === 0 ? 'primary' : 'secondary'}
              now={serverNow(card.clock, now)}
            />
          ))}
        </div>
      ) : card.state !== 'error' ? (
        <small className="hint">
          {card.state === 'loading' ? 'Loading usage' : 'No usage windows reported.'}
        </small>
      ) : null}
    </>
  );
}

const compactAntigravityLabels: Record<AntigravityGroup, string> = {
  'Gemini Models': 'Gemini',
  'Claude and GPT models': 'Claude/GPT',
};

export function AccountStatusV2({ providers }: { providers: SavedProvider[] }) {
  const { visibleCards, antigravityGroupsFor, allHidden, hasSavedOrder, now, refresh } =
    useStatusData(providers);
  if (!visibleCards.length)
    return (
      <div className="panel-body">
        <p className="hint">
          {allHidden
            ? 'All accounts are hidden in Rail panels settings.'
            : 'No OAuth accounts connected.'}
        </p>
      </div>
    );

  const vendors: AccountVendor[] = ['OpenAI', 'Anthropic', 'Antigravity'];
  const cards = hasSavedOrder
    ? visibleCards
    : vendors.flatMap((vendor) => visibleCards.filter((card) => card.vendor === vendor));
  const groups: AccountUsageCard[][] = [];
  for (const card of cards) {
    const group = groups.at(-1);
    if (group?.[0].vendor === card.vendor) group.push(card);
    else groups.push([card]);
  }

  return (
    <section className="accounts-content account-status accounts-v2">
      {groups.map((group) => {
        const { id, vendor } = group[0];
        return (
          <section key={id} aria-label={vendor}>
            <h3>{vendor}</h3>
            {group.map((card) => {
              if (card.vendor === 'Antigravity') {
                const accountName = card.name.trim();
                const showAccountName =
                  accountName && accountName.toLowerCase() !== vendor.toLowerCase();
                return antigravityGroupsFor(card.id).map((modelGroup) => {
                  const model = compactAntigravityLabels[modelGroup];
                  const label = showAccountName ? `${model} · ${accountName}` : model;
                  return (
                    <div
                      className="account-line"
                      key={JSON.stringify([card.id, modelGroup])}
                      role="group"
                      aria-label={label}
                    >
                      <div className="account-top">
                        <b className="antigravity-row-label" title={label}>
                          {label}
                        </b>
                      </div>
                      <AntigravityMeters
                        card={card}
                        bars={antigravityBars(card, modelGroup)}
                        now={now}
                        compact
                      />
                    </div>
                  );
                });
              }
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
  const { visibleCards, antigravityGroupsFor, allHidden, now, refresh } = useStatusData(providers);
  if (!visibleCards.length)
    return (
      <div className="panel-body">
        <p className="hint">
          {allHidden
            ? 'All accounts are hidden in Rail panels settings.'
            : 'No Anthropic or OpenAI OAuth connections yet.'}
        </p>
      </div>
    );
  return (
    <section className="accounts-content account-status">
      <div className="account-stack">
        {visibleCards.map((card) => {
          if (card.vendor === 'Antigravity') {
            const groups = antigravityGroupsFor(card.id);
            if (!groups.length) {
              return (
                <AccountCard key={card.id} name={card.name} subtitle={card.vendor}>
                  {null}
                </AccountCard>
              );
            }
            return groups.map((group) => {
              const bars = antigravityBars(card, group);
              const status = accountUsageStatus({ ...card, bars }, now);
              return (
                <AccountCard
                  key={JSON.stringify([card.id, group])}
                  name={card.name}
                  subtitle={group}
                  status={status.label}
                  statusTone={status.tone}
                >
                  <AntigravityMeters card={card} bars={bars} now={now} />
                </AccountCard>
              );
            });
          }
          const status = accountUsageStatus(card, now);
          return (
            <AccountCard
              key={card.id}
              name={card.name}
              subtitle={card.vendor !== 'OpenAI' ? card.vendor : undefined}
              status={<span title={status.detail}>{status.label}</span>}
              statusTone={status.tone}
            >
              <AccountDetails card={card} now={now} refresh={refresh} />
            </AccountCard>
          );
        })}
      </div>
    </section>
  );
}
