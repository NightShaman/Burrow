import { sharedLinks } from './conversation-privacy.mjs';
import { serializeSessionAdmission } from './session-admission.mjs';

// Keep the recipient's place until the room final is durable. The runtime session
// lock alone is released *before* that write. Other rooms/participants never wait.
export function createGroupSteering() {
  const lanes = new Map();
  const queues = new Map();
  return function enqueue({ agentId, sessionId, runId, entry, wake, signal }) {
    const key = JSON.stringify([agentId, sessionId]);
    const lane = lanes.get(key) || { pending: new Map(), size: 0 };
    lanes.set(key, lane);
    lane.size++;
    const item = { entry, wake, signal, handled: false };
    // A Mod dispatch carries its own execution contract. Uploads and explicit
    // reply targets need the dedicated turn's attachment/quotation handling.
    const operator = entry.metadata?.sender === 'operator';
    if ((operator || (wake && entry.metadata?.delivery === 'group-chat' && !entry.metadata.sender))
        && !entry.metadata.attachments?.length && !entry.metadata.replyToEntryId) {
      lane.pending.set(entry.id, item);
    }
    const offered = new Map();
    const staged = new Set();
    let active = false;
    const available = target => active && !signal.aborted && target && target !== item
      && !target.signal.aborted && !target.handled && lane.pending.get(target.entry.id) === target;
    const steering = Object.freeze({
      sharesLink(reference) {
        return [...offered.values()].some(target => available(target) && target.entry.metadata?.sender === 'operator' &&
          sharedLinks(target.entry.content).includes(reference));
      },
      offer(messages) {
        // Reassembly after compaction replaces speculative offers, not staged acknowledgements.
        offered.clear();
        for (const target of staged) offered.set(target.entry.id, target);
        const updates = [];
        for (const message of messages) {
          const target = lane.pending.get(message.id);
          if (!available(target) || staged.has(target) || message.metadata?.roomExcerpt) continue;
          offered.set(message.id, target);
          updates.push({ entryId: message.id, speaker: target.wake ? 'peer' : 'operator' });
        }
        return updates;
      },
      acknowledge(actor, run, entryIds) {
        const targets = [...new Set(entryIds)].map(id => offered.get(id));
        if (actor !== agentId || run !== runId || !targets.every(available)) throw new Error('group_steer_not_available');
        for (const target of targets) staged.add(target);
        return targets.map(target => target.entry.id);
      },
    });
    return {
      steering,
      acknowledged() { return [...staged].filter(available); },
      async run(work, onQueuedCancel) {
        try {
          return await serializeSessionAdmission(queues, key, () => {
            lane.pending.delete(entry.id);
            if (item.handled) return;
            active = true;
            return work();
          }, signal);
        } catch (error) {
          if (!active && signal.aborted) await onQueuedCancel();
          throw error;
        } finally {
          active = false;
          lane.pending.delete(entry.id);
          lane.size--;
          if (!lane.size) lanes.delete(key);
        }
      },
    };
  };
}
