import { parseReference } from './shared-reference.mjs';

const key = 'agent-conversation-privacy';
export async function conversationPrivacy(metadata, body) {
  if (body === undefined) return { ok: true, enabled: (await metadata.get(key)) !== false };
  if (typeof body?.enabled !== 'boolean' || Object.keys(body).length !== 1)
    return { ok: false, status: 400, error: 'conversation_privacy_invalid' };
  return { ok: true, enabled: await metadata.atomicUpdate(key, () => body.enabled) };
}

export async function openConversationAccess(context) {
  return Boolean(context?.agentId && context.stores?.metadata &&
    !(await conversationPrivacy(context.stores.metadata)).enabled);
}

// Only the original operator turn, never assembled prompts, history or tool results.
export function sharedLinks(text) {
  return Object.freeze((typeof text === 'string' ? text.match(/\[(?:message|group):[^\[\]\s]+\]/g) : null)?.filter(parseReference) || []);
}
