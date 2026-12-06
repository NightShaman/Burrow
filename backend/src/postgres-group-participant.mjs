// Before sessionKind was persisted, a room reply and its participant execution
// shared the same durable run identity. Require this exact cross-source proof
// for a legacy lane: the group- spelling by itself is not provenance. Read the
// occurrence indexes, not the separate interactive Proof directory.
export function groupParticipantRunProvenanceSQL(agent, session, channelIds = null) {
  const matches = table => `EXISTS (SELECT 1 FROM ${table} participant
    WHERE participant.agent_id=${agent} AND participant.session_id=${session} AND participant.run_key=room.run_key)`;
  return `(CASE WHEN left(${session},6)='group-' ${channelIds ? `AND substr(${session},7)=ANY(${channelIds}::text[])` : ''} THEN EXISTS (
    SELECT 1 FROM conversation_entries room WHERE room.agent_id='group-channel'
      AND room.session_id=substr(${session},7) AND room.run_key IS NOT NULL
      AND (${matches('conversation_entries')} OR ${matches('conversation_archive_entries')})
  ) ELSE false END)`;
}
