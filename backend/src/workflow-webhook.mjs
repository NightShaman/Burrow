export const WORKFLOW_WEBHOOK_PATH = '/api/events';

export const POSTGRES_WORKFLOW_WEBHOOK_SQL = `
CREATE TABLE workflow_webhook_sources (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  credential_digest BYTEA UNIQUE
);
CREATE TABLE workflow_webhook_watches (
  id UUID PRIMARY KEY,
  source_id UUID NOT NULL REFERENCES workflow_webhook_sources(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  conditions JSONB NOT NULL,
  cooldown_seconds INTEGER NOT NULL CHECK (cooldown_seconds >= 0),
  last_accepted_at TIMESTAMPTZ,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  session_id TEXT NOT NULL,
  instruction TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX workflow_webhook_watches_source_idx ON workflow_webhook_watches(source_id,id);
-- Share the existing durable queue and lane/ownership fencing. GitHub fields
-- are all NULL on webhook rows, so exact GitHub identity queries cannot see them.
ALTER TABLE github_completion_events
  ADD COLUMN source_id UUID,
  ADD COLUMN source_name TEXT,
  ADD COLUMN name TEXT,
  ADD COLUMN payload JSONB,
  ALTER COLUMN repository DROP NOT NULL,
  ALTER COLUMN workflow DROP NOT NULL,
  ALTER COLUMN run_id DROP NOT NULL,
  ALTER COLUMN run_attempt DROP NOT NULL,
  ALTER COLUMN head_sha DROP NOT NULL,
  ALTER COLUMN conclusion DROP NOT NULL,
  ALTER COLUMN url DROP NOT NULL,
  ADD CONSTRAINT completion_event_source_shape CHECK (
    CASE WHEN source_id IS NULL THEN
      source_name IS NULL AND name IS NULL AND payload IS NULL AND
      repository IS NOT NULL AND workflow IS NOT NULL AND run_id IS NOT NULL AND
      run_attempt IS NOT NULL AND head_sha IS NOT NULL AND conclusion IS NOT NULL AND url IS NOT NULL
    ELSE
      source_name IS NOT NULL AND name IS NOT NULL AND payload IS NOT NULL AND
      repository IS NULL AND workflow IS NULL AND run_id IS NULL AND run_attempt IS NULL AND
      head_sha IS NULL AND conclusion IS NULL AND url IS NULL AND task_wait_id IS NULL AND task_id IS NULL
    END);
CREATE TABLE workflow_webhook_deliveries (
  source_id UUID NOT NULL,
  watch_id UUID NOT NULL REFERENCES workflow_webhook_watches(id) ON DELETE CASCADE,
  delivery_digest BYTEA NOT NULL,
  event_id UUID REFERENCES github_completion_events(id) ON DELETE CASCADE,
  PRIMARY KEY (source_id,watch_id,delivery_digest)
);
CREATE INDEX workflow_webhook_deliveries_watch_idx ON workflow_webhook_deliveries(watch_id);
CREATE INDEX workflow_webhook_deliveries_event_idx ON workflow_webhook_deliveries(event_id);
`;

const bearerToken = /^[A-Za-z0-9._~+\/-]+=*$/;
export const validWebhookSecret = value => typeof value === 'string' && value.length <= 4096 && bearerToken.test(value);

function invalid(field) { throw new Error(`completion_event_invalid_${field}`); }
const jsonScalar = value => value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value);

export function normalizeWebhookConditions(value) {
  if (!Array.isArray(value) || value.length > 64) invalid('conditions');
  return value.map(condition => {
    if (!condition || typeof condition !== 'object' || Array.isArray(condition) ||
        Object.keys(condition).length !== 2 || !Object.hasOwn(condition, 'path') || !Object.hasOwn(condition, 'equals') ||
        typeof condition.path !== 'string' || condition.path.length > 512 ||
        !/^[^.\0]+(?:\.[^.\0]+)*$/u.test(condition.path) || !jsonScalar(condition.equals)) invalid('conditions');
    return { path: condition.path, equals: condition.equals };
  });
}

export function webhookConditionsMatch(payload, conditions) {
  return conditions.every(({ path, equals }) => {
    let value = payload;
    for (const segment of path.split('.')) {
      if (value === null || typeof value !== 'object' ||
          (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(segment)) || !Object.hasOwn(value, segment)) return false;
      value = value[segment];
    }
    return value === equals;
  });
}
