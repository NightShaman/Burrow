import { bindBroadcast } from './postgres-broadcast.mjs';
import { operatorBroadcastDelivery } from './broadcast-delivery.mjs';
import { buildSessionEntry } from './session-entry.mjs';
import { browserOriginConfig, browserRequestPolicy } from './browser-origin-policy.mjs';
import { randomUUID } from 'node:crypto';
import { canAdministerCore, coreApiCaller } from './core-api-dispatch.mjs';
import { hasActiveAgentOwner } from './mod-agent-runtime.mjs';
import { sharedLinks } from './conversation-privacy.mjs';

export function createOperatorBroadcastRoute({ stores, chatInputs, readJsonBody, sendJson }) {
  return async ({ req, res, url }) => {
    const listing = url.pathname === '/api/operator/broadcast/recipients';
    if (!listing && url.pathname !== '/api/operator/broadcast') return false;
    const reply = (status, body) => { sendJson(res, status, body); return true; };
    const policy = browserRequestPolicy(req, url, { ...browserOriginConfig(), checkOrigin: true });
    if (policy.error) return reply(policy.status, { ok: false, error: policy.error });
    res?.setHeader?.("cache-control", "private, no-store");
    if (coreApiCaller(req) || !canAdministerCore(req)) return reply(403, { ok: false, error: 'operator_authentication_required' });
    if (req.method !== (listing ? 'GET' : 'POST')) return reply(405, { ok: false, error: 'method_not_allowed' });
    const recipients = (await stores.agents.list()).filter(a => a.enabled && hasActiveAgentOwner(a))
      .map(({ id, name, modAgent }) => ({ id, name, kind: modAgent ? 'resident' : 'agent' }));
    if (listing) return reply(200, { recipients });
    const { recipientIds, message, mode, sendId } = await readJsonBody(req) ?? {};
    if (!Array.isArray(recipientIds) || !recipientIds.length || recipientIds.some(id => typeof id !== 'string' || !id.trim()) ||
        typeof message !== 'string' || !message.trim() || !['message', 'announcement'].includes(mode)) {
      return reply(400, { ok: false, error: 'invalid_broadcast' });
    }
    const eligible = new Set(recipients.map(a => a.id));
    const requested = new Set(recipientIds);
    const broadcast = operatorBroadcastDelivery(mode, recipients, requested);
    let claimFor;
    if (sendId !== undefined) {
      if (typeof sendId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(sendId)) {
        return reply(400, { ok: false, error: 'invalid_broadcast_send_id' });
      }
      const sender = req.burrowVerifiedAuth.enabled ? ['operator', req.broadcastRealm, req.burrowOperatorId] : ['local'];
      const binding = await bindBroadcast(stores.chatInputs.pool, { sender, sendId, mode, message, requested, label: broadcast.audience });
      if (!binding) return reply(409, { ok: false, error: 'broadcast_send_conflict' });
      claimFor = binding.claimFor;
      broadcast.audience = binding.label;
    }
    const results = [];
    for (const id of requested) {
      if (!eligible.has(id)) { results.push({ id, ok: false, error: 'recipient_unavailable' }); continue; }
      const target = { agentId: id, sessionId: 'default' };
      try {
        if (mode === 'announcement') {
          await stores.conversations.append({ ...target, claimBroadcast: claimFor?.(id), entry: buildSessionEntry({ sessionId: target.sessionId, role: 'user', content: message, metadata: { providerSpeaker: 'operator', broadcast } }) });
        } else {
          // Same durable FIFO and Stop semantics as a private queued operator turn.
          await chatInputs.submit({ ...target, message, intent: 'queue_next', idempotencyKey: randomUUID() }, sharedLinks(message).length > 0, broadcast, claimFor?.(id));
        }
        results.push({ id, ok: true });
      } catch {
        results.push({ id, ok: false, error: 'delivery_failed' });
      }
    }
    return reply(200, { results });
  };
}
