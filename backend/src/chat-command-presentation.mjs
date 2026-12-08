export function commandText(title, fields = []) {
  return [title, ...fields.filter((field) => field?.[1] !== null && field?.[1] !== undefined).map(([label, value]) => `${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)].join('\n');
}

export function contextMeterLines(context = {}, compaction = {}, memory = {}) {
  return [
    ['Context scope', context.scope || 'historical'],
    ['Usage', context.percent === null || context.percent === undefined ? 'unknown' : `${context.percent}%`],
    ['Budget pressure (classification, not execution status)', context.pressure || 'unknown'],
    [context.source === 'provider-input-tokens' ? 'Reported input tokens' : 'Estimated tokens', context.estimatedTokens ?? 'unknown'],
    ...(context.requestId ? [['Request ID', context.requestId], ['Requested model', context.model || 'unknown'], ['Reported model', context.responseModel || 'unknown'], ['Serving provider', context.providerName || context.provider || 'unknown']] : []),
    ...(context.provenance ? [['Context basis', context.provenance]] : []),
    ['Capacity tokens', context.capacityTokens ?? 'unknown'],
    ['Compaction', compaction.active ? 'active' : 'idle'],
    ['Memory source', memory.source || 'none'],
  ];
}
