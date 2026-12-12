// The sender chooses IDs, never the namespace, speaker, timestamp or quote.
// This is an excerpt, not a grant to browse the originating conversation.
export async function resolveCitations(store, agentId, sessionId, ids, signal) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('agent_message_citations_invalid');
  }
  const requested = new Set(ids);
  const rows = await store.listOriginalEntriesById({ agentId, sessionId, entryIds: [...requested], signal });
  const unavailable = () => { throw new Error('agent_message_citations_unavailable'); };
  const entries = rows.map(row => {
    const meta = row.metadata || {};
    const timestamp = row.ts ?? row.timestamp;
    if (!requested.delete(row.id) || row.sessionId !== sessionId || row.type !== 'message' ||
        row.visibility !== 'chat' || row.entersPrompt !== true || row.contentTruncated ||
        typeof row.content !== 'string' || !row.content.trim() || !Number.isFinite(Date.parse(timestamp)) ||
        meta.groupChannelId || meta.externalTurn || meta.fromAgentId || meta.completionEvent ||
        /<secret\b|protected:\/\//i.test(row.content)) unavailable();
    const speaker = row.role === 'user' && meta.providerSpeaker === 'operator' &&
      (meta.source == null || ['operator-chat', 'queue_next', 'chat', 'operator'].includes(meta.source)) ? 'operator'
      : row.role === 'assistant' ? 'assistant' : null;
    if (!speaker) unavailable();
    return { entryId: row.id, timestamp, speaker, text: row.content };
  });
  if (requested.size || !entries.some(entry => entry.speaker === 'operator')) unavailable();
  return { agentId, sessionId, entries };
}
