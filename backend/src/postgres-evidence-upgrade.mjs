export const chunkProvenance = `
-- Already committed scopes skip replay; unchecked pre-existing chunks are live.
ALTER TABLE subagent_chunks ADD COLUMN IF NOT EXISTS imported boolean NOT NULL DEFAULT false;
`;
export const previewSchema = `
ALTER TABLE trace_artifacts ADD COLUMN IF NOT EXISTS output_chars bigint;
`;
