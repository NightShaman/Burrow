import { createHash } from 'node:crypto';
import { groupAttachments } from './group-attachments.mjs';
import { groupSessionId, isRotatedLaneCandidate } from './group-session-id.mjs';
import { readGroupChannel } from './group-channel-store.mjs';
import { createGroupChannelContext } from './group-channel-a2a.mjs';
import { validatedSourceImages } from './model-adapters/reference-image-capability.mjs';

// Resolve an ordinal, never an arbitrary image locator from the browser. A
// deleted chat job no longer owns the private session locator needed to read it.
export async function forgeReferencePreview(store, id, index, room) {
  await store.owner();
  const { rows } = await store.pool.query(`SELECT record->'inputs'->'references'->$2::int AS ref
    FROM forge_archive WHERE id=$1`, [id, index]);
  const ref = rows[0]?.ref;
  if (!ref?.sha256) return null;
  try {
    let source;
    if (ref.kind === 'artifact') {
      [source] = (await store.artifactReferenceSnapshot(ref)).sourceImages;
    } else if (ref.kind === 'chat') {
      const job = await store.get(id);
      const original = job.referenceImages?.[index];
      if (!original?.sessionId || !original.attachmentId || original.sha256 !== ref.sha256) return null;
      const { agentId, sessionId, attachmentId } = original;
      let group;
      if (room?.rootDir && sessionId.startsWith('group-')) {
        const metadata = await room.conversationStore.getMetadata({ agentId, sessionId });
        const rotated = isRotatedLaneCandidate(sessionId);
        const channelId = rotated ? metadata?.groupChannelId : sessionId.slice(6);
        if (metadata?.groupChannelId && metadata.groupChannelId !== channelId) return null;
        const channel = channelId && await readGroupChannel({ rootDir: room.rootDir, id: channelId });
        if (channel && groupSessionId({ channelId, generation: channel.generation }) !== sessionId) return null;
        if (!channel && (metadata?.sessionKind === 'group-channel' ||
            (await room.conversationStore.listLegacyGroupParticipantSessions({agentId, sessionIds:[sessionId]})).length)) return null;
        if (channel) {
          if (!(Date.parse(channel.createdAt) <= Date.parse(job.createdAt))) return null;
          group = groupAttachments({ ...room, agentId, operatorPreview: true, context: createGroupChannelContext({
            channelId, generation: channel.generation, rootDir: room.rootDir, channelCreatedAt: channel.createdAt,
            participantAgentIds: channel.participantAgentIds }) });
        }
      }
      [source] = (await store.attachmentReferenceSnapshot({ agentId, sessionId, attachmentId, groupAttachments: group })).sourceImages;
    } else {
      if (!ref.id) return null;
      const images = store.referenceImages;
      const saved = ref.kind === 'operator' ? await images.readOperator(ref.id)
        : ref.kind === 'sheet' ? await images.readSheet(ref.agentId, ref.id)
        : ref.kind === 'portrait' ? await images.read(ref.agentId, ref.id) : null;
      if (saved?.image?.id !== ref.id) return null;
      [source] = validatedSourceImages([{ bytes: saved.bytes, mimeType: saved.image.mimeType }]);
    }
    return createHash('sha256').update(source.bytes).digest('hex') === ref.sha256 ? source : null;
  } catch {
    // Missing, inaccessible or replaced: never disclose private lookup errors.
    return null;
  }
}
