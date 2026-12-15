import { createHash } from 'node:crypto';

// Scheduled destinations keep the stable room id. Rotated lanes have 101
// characters after group-: outside the 96-character legacy room namespace,
// but within the 128-character Mod execution contract, even for long rooms.
export function groupSessionId({ channelId, generation = '0' }) {
  if (generation === '0') return `group-${channelId}`;
  return `group-${createHash('sha256').update(channelId).digest('hex')}-${generation}`;
}

export function isRotatedLaneCandidate(id) {
  return /^group-[0-9a-f]{64}-[0-9a-f-]{36}$/.test(id);
}
