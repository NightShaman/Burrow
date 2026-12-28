export const childSchema = `
CREATE TABLE IF NOT EXISTS subagent_chunks (
  scope text NOT NULL, child_id text NOT NULL, name text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY, content bytea NOT NULL,
  PRIMARY KEY(scope,child_id,name,seq)
);
CREATE INDEX IF NOT EXISTS child_documents_key ON subagent_documents(child_id text_pattern_ops);
CREATE INDEX IF NOT EXISTS child_history_key ON subagent_history(child_id text_pattern_ops);
CREATE INDEX IF NOT EXISTS child_chunks_key ON subagent_chunks(child_id text_pattern_ops);
ALTER TABLE subagent_imports ADD COLUMN IF NOT EXISTS recursive_verified boolean NOT NULL DEFAULT false;
`;
