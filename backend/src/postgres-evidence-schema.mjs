export const workItemSchema = `
CREATE TABLE IF NOT EXISTS runtime_work_items (
  scope text NOT NULL, name text NOT NULL, historical boolean NOT NULL DEFAULT false,
  body json NOT NULL, PRIMARY KEY(scope,historical,name)
);
CREATE TABLE IF NOT EXISTS runtime_work_item_imports (
  scope text PRIMARY KEY, documents bigint NOT NULL, completed_at timestamptz NOT NULL DEFAULT now()
);`;
export const subagentSchema = `
${workItemSchema}
CREATE TABLE IF NOT EXISTS subagent_documents (
  scope text NOT NULL, child_id text NOT NULL, kind text NOT NULL,
  body json NOT NULL, imported_sha text, revision bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY(scope,kind,child_id)
);
CREATE TABLE IF NOT EXISTS subagent_history (
  scope text NOT NULL, child_id text NOT NULL, stream text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY, body json NOT NULL,
  source_line bigint, PRIMARY KEY(scope,child_id,stream,seq),
  UNIQUE(scope,child_id,stream,source_line)
);
CREATE TABLE IF NOT EXISTS subagent_imports (
  scope text PRIMARY KEY, documents bigint NOT NULL, completed_at timestamptz NOT NULL DEFAULT now()
);`;
export const traceSchema = `
CREATE TABLE IF NOT EXISTS trace_runs (
  locator text PRIMARY KEY, parent text NOT NULL, run_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  terminal json, revision bigint NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS trace_runs_directory ON trace_runs(parent,run_id);
CREATE TABLE IF NOT EXISTS trace_records (
  locator text REFERENCES trace_runs ON DELETE CASCADE, seq bigint GENERATED ALWAYS AS IDENTITY,
  stream text NOT NULL, record json NOT NULL, PRIMARY KEY(locator,seq)
);
CREATE INDEX IF NOT EXISTS trace_record_stream ON trace_records(locator,stream,seq);
CREATE TABLE IF NOT EXISTS trace_artifacts (
  locator text REFERENCES trace_runs ON DELETE CASCADE, name text NOT NULL, modified timestamptz NOT NULL DEFAULT clock_timestamp(),
  document json, content bytea, PRIMARY KEY(locator,name), CHECK (num_nonnulls(document,content)=1)
);
CREATE TABLE IF NOT EXISTS trace_output_chunks (
  locator text NOT NULL, name text NOT NULL, seq bigint GENERATED ALWAYS AS IDENTITY, content bytea NOT NULL,
  PRIMARY KEY(locator,name,seq), FOREIGN KEY(locator,name) REFERENCES trace_artifacts ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS trace_retention_state (locator text PRIMARY KEY, state json NOT NULL);
-- Deliberately independent of run lifetime: retention must never resurrect a legacy source.
CREATE TABLE IF NOT EXISTS trace_imports (locator text PRIMARY KEY, verified_at timestamptz NOT NULL DEFAULT clock_timestamp(), counts json NOT NULL);`;
