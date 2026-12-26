// Only the authenticated operator route mints this descriptor. It describes
// delivery, never grants permissions or changes the runtime speaker.
export function operatorBroadcastDelivery(mode, recipients, requested) {
  const selected = recipients.filter(({ id }) => requested.has(id));
  const unavailable = requested.size - selected.length;
  const allOfKind = kind => selected.every(r => r.kind === kind) &&
    selected.length === recipients.filter(r => r.kind === kind).length;
  const audience = selected.length === recipients.length ? 'Everyone'
    : allOfKind('agent') ? 'All agents' : allOfKind('resident') ? 'All residents'
    : `Selected recipients: ${selected.map(r => r.id).join(', ')}`;
  return { sender: 'operator', authority: 'operator', mode,
    audience: unavailable ? `${audience} (+${unavailable} unavailable)` : audience };
}

export function broadcastAttribution(delivery) {
  if (delivery?.sender !== 'operator' || delivery.authority !== 'operator' ||
      !['message', 'announcement'].includes(delivery.mode) || typeof delivery.audience !== 'string') return '';
  return `[Delivered by the Broadcast System | ${delivery.mode} from the operator (operator authority) | Intended audience: ${JSON.stringify(delivery.audience)} | Runtime handles distribution; no relay needed]`;
}
