export const traceTypedSchema = `
ALTER TABLE trace_records ADD COLUMN IF NOT EXISTS typed_seq bigint;
CREATE INDEX IF NOT EXISTS trace_records_typed_order ON trace_records(locator,stream,(coalesce(typed_seq,seq)));
`;
