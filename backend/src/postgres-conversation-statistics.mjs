// v137. Session names recur across agents, but their sizes are independent.
// Sample frequent pairs, not every payload or trigram array at a higher target.
// Match the visibility expression in postgres-session-retrieval exactly.
export const POSTGRES_CONVERSATION_STATISTICS_SQL = `
CREATE STATISTICS conversation_session_visibility (mcv)
 ON agent_id, (NULLIF(metadata->'contextIsolation'->>'historySessionId',''))
 FROM conversation_sessions;
CREATE STATISTICS conversation_live_scope (mcv) ON agent_id, session_id FROM conversation_entries;
CREATE STATISTICS conversation_archive_scope (mcv) ON agent_id, session_id FROM conversation_archive_entries;
CREATE STATISTICS conversation_recall_scope (mcv) ON agent_id, session_id FROM conversation_recall_rows;
ALTER STATISTICS conversation_live_scope SET STATISTICS 1000;
ALTER STATISTICS conversation_archive_scope SET STATISTICS 250;
ALTER STATISTICS conversation_recall_scope SET STATISTICS 250;

-- Halve the default change fraction on the large, continuously changing tables.
-- Keep the absolute minimum and vacuum policy inherited from the server.
ALTER TABLE conversation_entries SET (autovacuum_analyze_scale_factor = 0.05);
ALTER TABLE conversation_archive_entries SET (autovacuum_analyze_scale_factor = 0.05);
ALTER TABLE conversation_recall_rows SET (autovacuum_analyze_scale_factor = 0.05);

-- Existing installations need these estimates before the next autoanalyze.
ANALYZE conversation_sessions (agent_id, session_id, metadata);
ANALYZE conversation_entries (agent_id, session_id, has_payload_id, archive_chat_projected, archive_chat_visible);
ANALYZE conversation_archive_entries (agent_id, session_id, source_id, has_payload_id);
ANALYZE conversation_recall_rows (agent_id, session_id, source_store, eligible, summary);
`;
