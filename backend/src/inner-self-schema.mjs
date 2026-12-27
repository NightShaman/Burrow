// Identity, not memory, a mutable profile kind, or a reporting/history source.
export const POSTGRES_INNER_SELF_SQL = `
CREATE TABLE inner_self_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  enabled boolean NOT NULL DEFAULT false,
  questions text[] NOT NULL DEFAULT '{}',
  revision uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO inner_self_settings DEFAULT VALUES;
CREATE TABLE agent_inner_self (
  agent_id text PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  answers jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(answers)='object'),
  claim uuid,
  lease_until timestamptz,
  failed boolean NOT NULL DEFAULT false
);
`;
