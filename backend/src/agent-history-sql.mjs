// Migration 155. Project only restorable fields. A logical key belongs to one
// source row, so concurrent writers serialize on its native PK/row lock; never
// infer the previous state from a history scan or an aggregate of sibling rows.
const sources = {
  agents: `
    (r.id, 'identity', 'agent', jsonb_build_object('name', r.name, 'enabled', r.enabled,
      'personality', r.context_config_json->>'personality')),
    (r.id, 'global_profile', 'RULES', jsonb_build_object('enabled', r.use_global_rules)),
    (r.id, 'global_profile', 'ORIENTATION', jsonb_build_object('enabled', r.use_global_orientation))`,
  chat_identities: `
    (r.id, 'identity', 'chat', jsonb_build_object('name', r.name, 'avatar', r.avatar))`,
  agent_profile_documents: `
    (r.agent_id, 'profile', r.kind, jsonb_build_object('markdown', r.markdown))`,
  global_profile_documents: `
    (NULL::text, 'profile', r.kind, jsonb_build_object('markdown', r.markdown))`,
  agent_mcp_tools: `
    (r.agent_id, 'mcp_tool', jsonb_build_array(r.connection_id, r.tool_name)::text,
      jsonb_build_object('connectionId', r.connection_id, 'toolName', r.tool_name, 'enabled', r.enabled))`,
  agent_skill_assignments: `
    (r.agent_id, 'skill', r.skill_id, jsonb_build_object('skillId', r.skill_id))`,
  skill_global_assignments: `
    (NULL::text, 'skill', r.skill_id, jsonb_build_object('skillId', r.skill_id))`,
};

// The same typed projection drives the migration snapshot and both sides of
// each trigger. STRICT gives an empty set for the absent side of INSERT/DELETE.
function install([table, values]) {
  return `
CREATE FUNCTION agent_history_fields(r ${table})
RETURNS TABLE(agent_id text, kind text, key text, val jsonb)
LANGUAGE sql STABLE STRICT AS $$
  SELECT * FROM (VALUES ${values}) AS fields(agent_id, kind, key, val)
  ${table === 'chat_identities' ? "WHERE r.kind = 'agent'" : ''}
$$;
CREATE TRIGGER record_agent_change AFTER INSERT OR UPDATE OR DELETE ON ${table}
  FOR EACH ROW EXECUTE FUNCTION record_agent_change();
INSERT INTO agent_change_history(agent_id, kind, key, actor, after_value)
  SELECT f.agent_id, f.kind, f.key, '{"type":"system","id":"baseline"}', f.val
  FROM ${table} AS src CROSS JOIN LATERAL agent_history_fields(src) AS f;
`;
}

export const POSTGRES_AGENT_HISTORY_SQL = `
CREATE TABLE agent_change_history (
  id bigserial PRIMARY KEY,
  agent_id text,
  kind text NOT NULL,
  key text NOT NULL,
  actor jsonb NOT NULL DEFAULT '{"type":"system"}',
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  before_value jsonb,
  after_value jsonb,
  change_xid uuid NOT NULL DEFAULT gen_random_uuid(),
  UNIQUE NULLS NOT DISTINCT (change_xid, agent_id, kind, key)
);
CREATE INDEX agent_change_history_subject ON agent_change_history(kind,key,agent_id,id DESC);
CREATE INDEX agent_change_history_page ON agent_change_history(agent_id, id DESC);

CREATE FUNCTION record_agent_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delta record;
  source_actor jsonb := NULLIF(current_setting('burrow.change_actor', true), '')::jsonb;
  tx uuid := NULLIF(current_setting('burrow.history_tx', true),'')::uuid;
  event_id bigint;
  reverted boolean;
BEGIN
  -- A transaction-local UUID avoids accidentally coalescing with an imported
  -- revision after restoring a dump on another cluster with overlapping XIDs.
  IF tx IS NULL THEN
    tx := gen_random_uuid();
    PERFORM set_config('burrow.history_tx',tx::text,true);
  END IF;
  -- Array equality matches NULL global scopes and handles PK moves as
  -- separate removal and addition, without reserving a synthetic agent id.
  FOR delta IN
    SELECT coalesce(b.agent_id, a.agent_id) AS agent_id, coalesce(b.kind, a.kind) AS kind,
           coalesce(b.key, a.key) AS key, b.val AS prior, a.val AS next_value
    FROM agent_history_fields(OLD) b FULL JOIN agent_history_fields(NEW) a
      ON ARRAY[b.agent_id,b.kind,b.key] = ARRAY[a.agent_id,a.kind,a.key]
    WHERE b.val IS DISTINCT FROM a.val
  LOOP
    INSERT INTO agent_change_history(change_xid, agent_id, kind, key, actor, before_value, after_value)
      VALUES (tx, delta.agent_id, delta.kind, delta.key,
        jsonb_strip_nulls(jsonb_build_object('type', coalesce(nullif(source_actor->>'type',''), 'system'),
                                             'id', source_actor->>'id')),
        delta.prior, delta.next_value)
    ON CONFLICT (change_xid, agent_id, kind, key) DO UPDATE
      SET after_value = excluded.after_value
    RETURNING id, before_value IS NOT DISTINCT FROM after_value INTO event_id, reverted;
    IF reverted THEN
      DELETE FROM agent_change_history WHERE id = event_id;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- Keep writers out until the snapshot and triggers commit together.
LOCK TABLE ${Object.keys(sources).join(', ')} IN SHARE ROW EXCLUSIVE MODE;
${Object.entries(sources).map(install).join('')}
`;
