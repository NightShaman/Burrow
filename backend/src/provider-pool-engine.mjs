// Native provider pooling owns only routing state, never provider credentials.
import { randomUUID } from 'node:crypto';

export const AFFINITY_CACHE_TTL_MS = 1_800_000;
export const USAGE_STALE_MS = 120_000;
// Five-hour headroom applies within the eligible routing tier.
export const STICKY_REMAINING_FLOOR = 5;
const CAPACITIES = { openai: [1, 5, 10, 25], anthropic: [1, 5, 20, 1.25, 6.25] };
const time = (value) => typeof value === 'number' ? value : Date.parse(value);

export function poolThreadKey(options = {}) {
  const value = options.threadKey || options.threadId || options.conversationId || options.sessionId
    || options.session?.id || options.session?.sessionId || options.traceLogger?.conversationId || options.traceLogger?.sessionId;
  // Requests without a session must not accidentally share native state.
  return String(value || `request:${randomUUID()}`);
}

const fiveHour = window => Number(window.windowSeconds) === 18_000 ||
  (window.key === 'five_hour' && !(Number(window.windowSeconds) > 0));

export function evaluatePoolUsage(result, { family, model = '', now = Date.now(), headroomPercent = STICKY_REMAINING_FLOOR, staleMs = USAGE_STALE_MS } = {}) {
  // Usage telemetry is advisory unless it carries positive exhaustion evidence.
  // A failed refresh may still carry the last successful sample; keep its real
  // timestamp and use it for quota walls, while allowing unknown telemetry.
  if (!result?.usage) return { eligible: true, reason: 'usage_missing', weight: 1, advisory: true };
  const fetched = time(result.fetchedAt);
  const stale = !Number.isFinite(fetched) || now - fetched >= staleMs || fetched > now + 60_000;
  const usage = result.usage;
  const applicable = (usage.windows || []).filter((window) => {
    if (family !== 'anthropic') return !window.scope || window.scope === model;
    // A retained sample can still be fresh when its provider window resets.
    const reset = time(window.resetAt);
    if (Number.isFinite(reset) && reset <= now) return false;
    if (window.key === 'seven_day_sonnet') return /sonnet/i.test(model);
    if (window.key === 'seven_day_opus') return /opus/i.test(model);
    return window.key === 'five_hour' || window.key === 'seven_day' || window.key === 'seven_day_oauth_apps';
  });
  // The quota sample may outlive its window. Retain the account class but
  // never carry pre-reset pressure or exhaustion into the renewed window.
  const renewed = window => family === 'openai' && fiveHour(window) &&
    fetched < time(window.resetAt) && time(window.resetAt) <= now;
  const windows = applicable.filter(window => !renewed(window));
  const renewedWall = applicable.some(window => renewed(window) && Number(window.usedPercent) >= 100);
  const blocked = usage.blocked === true && !(renewedWall &&
    (!usage.accountStatus || usage.accountStatus.reason === 'short_window_exhausted'));
  const exhaustedWindows = windows.filter(window => Number.isFinite(Number(window.usedPercent)) && Number(window.usedPercent) >= 100);
  const resetTimes = windows.map(window => time(window.resetAt)).filter(reset => Number.isFinite(reset) && reset > now);
  const blockingResets = exhaustedWindows.map(window => time(window.resetAt)).filter(reset => Number.isFinite(reset) && reset > now);
  // Fresh samples are authoritative. A stale successful sample remains
  // authoritative until each exhausted window resets; absent reset evidence
  // requires a successful refresh, rather than treating expiry as recovery.
  const unresolvedExhaustion = exhaustedWindows.some(window => !Number.isFinite(time(window.resetAt)) || time(window.resetAt) > now);
  const authoritativeExhaustion = unresolvedExhaustion || (blocked && (!stale || !exhaustedWindows.length));
  if (stale) return { eligible: !authoritativeExhaustion, reason: authoritativeExhaustion ? 'quota_exhausted' : 'usage_stale', exhausted: Boolean(authoritativeExhaustion), pressure: false, weight: 1, advisory: true, blockedUntil: blockingResets.length ? Math.max(...blockingResets) : null, resetAt: resetTimes.length ? Math.min(...resetTimes) : null };
  const metadata = usage.tierMetadata;
  const capacity = Number(metadata?.capacity ?? metadata?.capacityMultiplier ?? metadata?.weight ?? metadata?.multiplier);
  if (!metadata || metadata.known === false || metadata.supported === false || !CAPACITIES[family]?.includes(capacity)) {
    return { eligible: !authoritativeExhaustion, reason: authoritativeExhaustion ? 'quota_exhausted' : 'tier_unknown', tier: metadata?.tier || metadata?.planType || usage.planType || null, weight: 1, advisory: true, exhausted: Boolean(authoritativeExhaustion), blockedUntil: blockingResets.length ? Math.max(...blockingResets) : null };
  }
  if (!windows.length || windows.some((window) => window.usedPercent == null || !Number.isFinite(Number(window.usedPercent)))) {
    return { eligible: !authoritativeExhaustion, reason: authoritativeExhaustion ? 'quota_exhausted' : 'usage_missing', weight: 1, advisory: true, exhausted: Boolean(authoritativeExhaustion), blockedUntil: blockingResets.length ? Math.max(...blockingResets) : null };
  }
  // Pressure and independent exhaustion are intentionally separate predicates.
  const exhausted = blocked || windows.some((window) => Number(window.usedPercent) >= 100);
  // Only provider-declared five-hour windows qualify. A weekly/unknown primary
  // (including Pro plans without a short window) must not acquire a fake wall.
  const atHeadroom = window => headroomPercent > 0 && fiveHour(window) && Number(window.usedPercent) >= 100 - headroomPercent;
  const pressure = windows.some(atHeadroom);
  const used = Math.max(...windows.map((window) => Number(window.usedPercent)));
  const resets = resetTimes;
  const weeklyResets = family === 'openai' ? windows.filter(window => Number(window.windowSeconds) === 604_800).map(window => time(window.resetAt)).filter(reset => Number.isFinite(reset) && reset > now) : [];
  const pressureResets = windows.filter(window => Number(window.usedPercent) >= 100 || atHeadroom(window)).map(window => time(window.resetAt)).filter(reset => Number.isFinite(reset) && reset > now);
  return { eligible: !exhausted && !pressure, reason: exhausted ? 'quota_exhausted' : pressure ? 'quota_pressure' : null,
    exhausted, pressure, capacity, remainingPercent: Math.max(0, 100 - used), weight: capacity * Math.max(0, 1 - used / 100), ...(family === 'openai' ? { weeklyResetAt: weeklyResets.length ? Math.min(...weeklyResets) : null } : {}), resetAt: resets.length ? Math.min(...resets) : null, blockedUntil: pressureResets.length ? Math.max(...pressureResets) : null };
}

// All known constraints for one account must expire; the first account to
// become available determines the pool retry time. Unknown availability is not
// permission to hammer accounts already proven unavailable.
export function poolRetryNotBefore(diagnostics, now = Date.now()) {
  const resets = diagnostics.filter(row => !row.eligible).map(row => row.blockedUntil).filter(value => Number.isFinite(value) && value > now);
  return resets.length ? Math.min(...resets) : null;
}

export class ProviderPoolEngine {
  constructor({ store, connection, usageService, clock = Date.now, random = Math.random, refreshConnection = null } = {}) {
    if (!store?.pool?.connect) throw new Error('provider_pool_postgres_required');
    if (!connection?.id) throw new Error('provider_pool_connection_required');
    this.refreshConnection = refreshConnection;
    this.db = store.pool;
    this.connection = connection;
    this.usageService = usageService;
    this.clock = clock;
    this.random = random;
    this.affinityCache = new Map(); // Advisory cache only: never bypass durable ownership reads.
  }

  async select({ threadKey, model, exclude = [], requiredMemberId = null, preferredMemberId = null } = {}) {
    const refreshed = await this.refreshConnection?.();
    if (refreshed) this.connection = refreshed.connection;
    const connection = this.connection;
    const flags = connection.pool || {};
    if (!flags.enabled) throw new Error('provider_pool_disabled');
    if (refreshed && !requiredMemberId && !connection.models?.some(item => item.id === model && item.selected !== false)) throw new Error('model_not_enabled_for_connection');
    const ids = [...new Set(flags.memberConnectionIds || [])];
    const family = connection.apiType === 'anthropic-lb' ? 'anthropic' : 'openai';
    const now = this.clock();
    const diagnostics = await Promise.all(ids.map(async (id) => {
      try {
        if (refreshed && !refreshed.members.find(member => member.id === id)?.models?.some(item => item.id === model)) return { id, eligible: false, reason: 'model_unavailable' };
        const method = family === 'anthropic' ? 'anthropicOauthUsage' : 'openaiOauthUsage';
        const usage = await this.usageService?.[method]?.({ connectionId: id });
        const renewable = usage?.usage?.windows?.some(window => family === 'anthropic'
          ? window.key === 'five_hour' : (!window.scope || window.scope === model) && fiveHour(window));
        return { id, ...(renewable ? { renewable: true } : {}), ...evaluatePoolUsage(usage, { family, model, headroomPercent: flags.headroomPercent, now: this.clock() }) };
      } catch { return { id, ...evaluatePoolUsage(null, { family, model, now: this.clock() }) }; }
    }));
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      // Transaction-scoped PostgreSQL lock also covers the initially absent row.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['provider-pool', connection.id, threadKey])]);
      const affinity = (await client.query('SELECT * FROM provider_pool_affinity WHERE pool_id=$1 AND thread_key=$2 FOR UPDATE', [connection.id, threadKey])).rows[0];
      const health = (await client.query('SELECT * FROM provider_pool_health WHERE pool_id=$1', [connection.id])).rows;
      for (const candidate of diagnostics) {
        if (exclude.includes(candidate.id)) { candidate.eligible = false; candidate.reason = 'attempt_failed'; candidate.hardBlocked = true; }
        const state = health.find((row) => row.member_id === candidate.id);
        if (state && time(state.cooldown_until) > now) { candidate.eligible = false; candidate.reason = state.last_reason || 'cooldown'; candidate.hardBlocked = true; candidate.blockedUntil = Math.max(candidate.blockedUntil || 0, time(state.cooldown_until)); }
      }
      // Account-bound evidence constrains the destination, not eligibility.
      // Never force an exhausted/cooling account just because it owns a turn.
      if (requiredMemberId && !diagnostics.some(row => row.id === requiredMemberId)) {
        throw Object.assign(new Error('provider_pool_continuation_owner_unavailable'), {
          diagnostics, rejection: { memberId: requiredMemberId, reason: 'member_removed', hard: true },
        });
      }
      // The five-hour headroom floor reserves NEW work and portable handoffs;
      // it is not an exhaustion wall for a turn that cannot safely replay.
      // Cooldowns, exclusions, missing usage and actual exhaustion still block.
      const headroomContinuation = (id) => diagnostics.find(candidate =>
        candidate.id === id && candidate.pressure && !candidate.exhausted &&
        !candidate.hardBlocked && candidate.reason === 'quota_pressure');
      const pinnedHeadroom = requiredMemberId && headroomContinuation(requiredMemberId);
      const available = diagnostics.filter((candidate) => candidate.eligible);
      const eligible = (id) => available.find((candidate) => candidate.id === id);
      let selected;
      let rebalanceReason = null;
      let owner = affinity?.owner_id;
      let substitute = null;
      let substituteUntil = null;
      const weighted = (candidates) => {
        const total = candidates.reduce((sum, candidate) => sum + candidate.weight, 0);
        let cursor = this.random() * total;
        return candidates.find((candidate) => (cursor -= candidate.weight) < 0) || candidates.at(-1);
      };
      // Account-bound and portable active turns may keep their serving
      // account. Durable affinity alone never outranks recovered capacity.
      const strategy = flags.routingStrategy ?? (family === 'openai' ? 'five_hour_first' : 'balanced');
      const priorities = flags.memberPriorities ?? {};
      const rank = candidate => {
        if (strategy === 'custom') return Object.hasOwn(priorities, candidate.id) ? priorities[candidate.id] : 1;
        return strategy === 'five_hour_first' && !candidate.renewable ? 2 : 1;
      };
      const best = available.reduce((min, candidate) => Math.min(min, rank(candidate)), Infinity);
      const tier = available.filter(candidate => rank(candidate) === best);
      const sticky = id => tier.find(candidate => candidate.id === id);
      const weeklyCandidates = family === 'openai' && flags.preferEarlierReset === true
        ? tier.filter(candidate => candidate.weeklyResetAt != null) : [];
      if (requiredMemberId) {
        // Native IDs and signed blocks may only return to the account that made them.
        selected = eligible(requiredMemberId) || pinnedHeadroom;
        if (!selected) throw Object.assign(new Error('provider_pool_continuation_owner_unavailable'), { diagnostics, retryNotBefore: diagnostics.find(row => row.id === requiredMemberId)?.blockedUntil || null, rejection: { memberId: requiredMemberId, reason: diagnostics.find(row => row.id === requiredMemberId)?.reason || 'member_unavailable', hard: true } });
      } else if (eligible(preferredMemberId) && !sticky(preferredMemberId)) {
        selected = eligible(preferredMemberId);
      } else if (weeklyCandidates.length) {
        const earliest = Math.min(...weeklyCandidates.map(candidate => candidate.weeklyResetAt));
        selected = weighted(weeklyCandidates.filter(candidate => candidate.weeklyResetAt === earliest));
        rebalanceReason = 'weekly_reset_preference';
      } else if (preferredMemberId && eligible(preferredMemberId)) {
        selected = eligible(preferredMemberId);
      } else if (flags.sticky !== false && owner && ids.includes(owner)) {
        if (affinity.substitute_id && time(affinity.substitute_until) > now) selected = sticky(affinity.substitute_id);
        if (!selected) selected = sticky(owner);
      }
      if (!requiredMemberId && !rebalanceReason && owner && !eligible(owner) &&
        diagnostics.find(candidate => candidate.id === owner)?.pressure) rebalanceReason = 'sticky_headroom_floor';
      if (!selected && available.length) {
        if (family === 'anthropic' && flags.preferEarlierReset === true) selected = [...tier].sort((a, b) => (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity))[0];
        else selected = weighted(tier);
      }
      // Only an existing portable continuation may use its pressured owner as
      // last resort. New requests and a failed/excluded owner never acquire it.
      if (!selected && preferredMemberId && owner === preferredMemberId && ids.includes(owner)) {
        selected = headroomContinuation(owner);
        if (selected) rebalanceReason = 'owner_continued_past_headroom';
      }
      if (!selected) throw Object.assign(new Error('provider_pool_no_eligible_members'), { diagnostics, retryNotBefore: poolRetryNotBefore(diagnostics, now) });
      if (!requiredMemberId && !rebalanceReason && flags.sticky !== false &&
          diagnostics.some(row => row.id === owner && rank(row) > rank(selected))) {
        rebalanceReason = strategy === 'custom' ? 'custom_priority' : 'five_hour_preference';
      }
      // A temporarily unavailable owner retains ownership indefinitely. Removal is permanent.
      if (!owner || !ids.includes(owner) || flags.sticky === false) owner = selected.id;
      if (owner !== selected.id) {
        substitute = selected.id;
        const ownerState = health.find((row) => row.member_id === owner);
        const quotaReset = diagnostics.find((candidate) => candidate.id === owner)?.blockedUntil;
        substituteUntil = affinity?.substitute_id === selected.id && time(affinity.substitute_until) > now
          ? new Date(affinity.substitute_until)
          : new Date(Math.max(now + 60_000, time(ownerState?.cooldown_until) || 0, quotaReset || 0));
      }
      await client.query(`INSERT INTO provider_pool_affinity(pool_id,thread_key,owner_id,substitute_id,substitute_until,updated_at)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(pool_id,thread_key) DO UPDATE SET
        owner_id=EXCLUDED.owner_id,substitute_id=EXCLUDED.substitute_id,substitute_until=EXCLUDED.substitute_until,updated_at=EXCLUDED.updated_at`,
      [connection.id, threadKey, owner, substitute, substituteUntil, new Date(now)]);
      await client.query('COMMIT');
      for (const [key, cached] of this.affinityCache) if (cached.expiresAt <= now) this.affinityCache.delete(key);
      if (this.affinityCache.size >= 1000) this.affinityCache.delete(this.affinityCache.keys().next().value);
      this.affinityCache.set(threadKey, { ownerId: owner, expiresAt: now + AFFINITY_CACHE_TTL_MS });
      return { memberId: selected.id, ownerId: owner, logicalConnectionId: connection.id, diagnostics, substitute: owner !== selected.id, rebalanceReason };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  // Promote only after the alternate has successfully replayed the complete
  // request. The lock and compare-and-swap prevent a concurrent reroute from
  // being silently overwritten by a late replay response.
  async promote({ threadKey, memberId, previousOwnerId = null }) {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['provider-pool', this.connection.id, threadKey])]);
      const result = await client.query(`UPDATE provider_pool_affinity
        SET owner_id=$3, substitute_id=NULL, substitute_until=NULL, updated_at=$4
        WHERE pool_id=$1 AND thread_key=$2 AND substitute_id=$3
        AND ($5::text IS NULL OR owner_id=$5)`,
      [this.connection.id, threadKey, memberId, new Date(this.clock()), previousOwnerId]);
      await client.query('COMMIT');
      if (result.rowCount) this.affinityCache.set(threadKey,
        { ownerId: memberId, expiresAt: this.clock() + AFFINITY_CACHE_TTL_MS });
      return result.rowCount === 1;
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }

  async cooldown(memberId, reason, durationMs = 60_000) {
    const now = this.clock();
    const result = await this.db.query(`INSERT INTO provider_pool_health(pool_id,member_id,cooldown_until,last_reason,updated_at)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(pool_id,member_id) DO UPDATE SET
      cooldown_until=GREATEST(provider_pool_health.cooldown_until,EXCLUDED.cooldown_until),last_reason=EXCLUDED.last_reason,updated_at=EXCLUDED.updated_at
      RETURNING cooldown_until,last_reason,updated_at`,
    [this.connection.id, memberId, new Date(now + durationMs), reason, new Date(now)]);
    return result.rows[0] || null;
  }
}
