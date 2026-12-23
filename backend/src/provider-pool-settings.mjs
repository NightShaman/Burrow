function normalize(value) { return String(value ?? '').trim(); }

export function isProviderPool(connection = {}) { return ['openai-lb', 'anthropic-lb'].includes(connection.apiType); }

export function normalizeProviderPool(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('provider_pool_invalid');
  if (typeof value.enabled !== 'boolean') throw new Error('provider_pool_enabled_required');
  if (!Array.isArray(value.memberConnectionIds) || value.memberConnectionIds.some(id => typeof id !== 'string' || !id.trim())) throw new Error('provider_pool_members_invalid');
  if (value.sticky !== undefined && typeof value.sticky !== 'boolean') throw new Error('provider_pool_sticky_invalid');
  if (value.preferEarlierReset !== undefined && typeof value.preferEarlierReset !== 'boolean') throw new Error('provider_pool_prefer_earlier_reset_invalid');
  const memberConnectionIds = [...new Set(value.memberConnectionIds.map(normalize))];
  if (!memberConnectionIds.length) throw new Error('provider_pool_members_required');
  const { routingStrategy, headroomPercent, memberPriorities } = value;
  if (routingStrategy !== undefined && !['balanced', 'five_hour_first', 'custom'].includes(routingStrategy))
    throw new Error('provider_pool_routing_strategy_invalid');
  if (headroomPercent !== undefined && (!Number.isFinite(headroomPercent) || headroomPercent < 0 || headroomPercent > 100))
    throw new Error('provider_pool_headroom_invalid');
  if (memberPriorities !== undefined && (!memberPriorities || typeof memberPriorities !== 'object' || Array.isArray(memberPriorities) ||
    Object.entries(memberPriorities).some(([id, rank]) => !memberConnectionIds.includes(id) || !Number.isSafeInteger(rank) || rank < 1)))
    throw new Error('provider_pool_member_priorities_invalid');
  return { enabled: value.enabled, memberConnectionIds,
    ...(routingStrategy !== undefined ? { routingStrategy } : {}),
    ...(headroomPercent !== undefined ? { headroomPercent } : {}),
    ...(memberPriorities !== undefined ? { memberPriorities: { ...memberPriorities } } : {}), sticky: value.sticky ?? true, preferEarlierReset: value.preferEarlierReset ?? false };
}

export function assertProviderPoolMembers(connection, members = []) {
  const family = connection.apiType === 'openai-lb' ? 'openai' : 'anthropic';
  for (const id of connection.pool.memberConnectionIds) {
    const member = members.find(item => item.id === id);
    if (!member) throw new Error('provider_pool_member_not_found');
    if (id === connection.id || isProviderPool(member)) throw new Error('provider_pool_nested');
    if (member.auth?.type !== 'oauth') throw new Error('provider_pool_member_oauth_required');
    const provider = String(member.auth.provider || '').toLowerCase();
    const matching = family === 'openai'
      ? provider === 'openai' && ['openai-responses', 'openai-chat-completions'].includes(member.apiType)
      : ['anthropic', 'claude'].includes(provider) && member.apiType === 'anthropic-messages';
    if (!matching) throw new Error('provider_pool_member_family_mismatch');
  }
}

export function providerPoolModels(members = []) {
  if (!members.length) return [];
  const catalogs = members.map(member => new Map((member.models || [])
    .filter(model => !model.manual).map(model => [model.id, model])));
  return [...catalogs[0].values()].filter(model => catalogs.every(catalog => catalog.has(model.id)))
    .map(model => {
      const persistentSupported = model.id === 'gpt-6.3-astra' && members.every((member, index) =>
        member.apiType === 'openai-responses' && member.enabled !== false && member.disabled !== true &&
        catalogs[index].get(model.id).persistentSupported === true);
      const { persistentProfile, ...metadata } = model;
      // The selected account owns its profile; a logical pool must not borrow
      // instructions from the first account in its intersection.
      return { ...metadata, selected: true, ...(model.id === 'gpt-6.3-astra' ? { persistentSupported } : {}) };
    });
}
