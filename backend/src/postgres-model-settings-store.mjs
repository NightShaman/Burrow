import { withPostgresChangeTransaction } from './postgres-change-actor.mjs';
import { requireAntigravityChatModel } from './antigravity-model-selection.mjs';
import { antigravityApi, ANTIGRAVITY_RUNNER_ONLY } from './antigravity-api.mjs';
import { discoverAntigravityModels } from './antigravity-catalog.mjs';
import { parseAntigravityCredential } from './antigravity-credential.mjs';
import { PostgresModelUsage } from './postgres-model-usage.mjs';
import { withCodexEligibility } from './codex-pool-routing.mjs';
import { PostgresProviderPoolMetrics } from './postgres-provider-pool-metrics.mjs';
import { normalizePostgresPool } from './postgres-foundation.mjs';
import { randomUUID } from 'node:crypto';
import { closePostgresPool, withPostgresTransaction } from './postgres-foundation.mjs';
import { decrypt, encrypt } from './model-secret-codec.mjs';
import { validateToolReasoningOverride } from './tool-reasoning-settings.mjs';
import { assertConnection, publicConnection, normalizeModels, mergeModelMetadata, normalizeReasoningEffort, normalizeTemperature, assertIdentity } from './model-settings-normalization.mjs';
import { canonicalizeOauthConnection, normalizeAuth, mergeOpenAiOAuthTokens, secretPreview, refreshAnthropicOauth } from './model-settings-auth.mjs';
import { isProviderPool, assertProviderPoolMembers, providerPoolModels } from './provider-pool-settings.mjs';
import { discoverModels } from './model-catalog-service.mjs';
import { modelSettingsFailureDiagnostic } from './model-settings-diagnostics.mjs';
import { refreshOpenAiOAuth } from './openai-oauth-login.mjs';
import { operationalEvent } from './operational-log.mjs';
import { isAnthropicMessagesConnection, normalizeAnthropicThinkingMode, validateAnthropicThinkingSelection } from './anthropic-model-capabilities.mjs';

export const POSTGRES_MODEL_SETTINGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chat_identities (
  kind TEXT NOT NULL CHECK (kind IN ('operator', 'agent')),
  id TEXT NOT NULL, name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS model_connections (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, api_type TEXT NOT NULL, base_url TEXT NOT NULL,
  accepted_input_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS model_connections_provider_ci ON model_connections (translate(provider,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'));
CREATE TABLE IF NOT EXISTS model_connection_secrets (
  id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES model_connections(id) ON DELETE CASCADE,
  name TEXT NOT NULL, ciphertext BYTEA NOT NULL, nonce BYTEA NOT NULL, auth_tag BYTEA NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(connection_id, name)
);
CREATE TABLE IF NOT EXISTS model_auth_previews (
  connection_id TEXT PRIMARY KEY REFERENCES model_connections(id) ON DELETE CASCADE,
  value_json TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_settings_cache (
  cache_key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_model_selections (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES model_connections(id) ON DELETE RESTRICT,
  model_id TEXT NOT NULL, reasoning_effort TEXT NOT NULL DEFAULT 'off',
  temperature DOUBLE PRECISION NOT NULL DEFAULT 0.2 CHECK (temperature >= 0 AND temperature <= 2),
  updated_at TEXT NOT NULL
);
`;
export const POSTGRES_MINION_MODEL_SETTINGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_minion_model_selections (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES model_connections(id) ON DELETE RESTRICT,
  model_id TEXT NOT NULL, reasoning_effort TEXT NOT NULL DEFAULT 'off',
  temperature DOUBLE PRECISION NOT NULL DEFAULT 0.2 CHECK (temperature >= 0 AND temperature <= 2),
  updated_at TIMESTAMPTZ NOT NULL
);
`;
export const POSTGRES_PROVIDER_POOL_SCHEMA_SQL = `
ALTER TABLE model_connections ADD COLUMN pool_json JSONB;
CREATE TABLE provider_pool_affinity (
  pool_id TEXT, thread_key TEXT, owner_id TEXT, substitute_id TEXT,
  substitute_until TIMESTAMPTZ, updated_at TIMESTAMPTZ, PRIMARY KEY(pool_id,thread_key)
);
CREATE TABLE provider_pool_health (
  pool_id TEXT, member_id TEXT, cooldown_until TIMESTAMPTZ, last_reason TEXT,
  updated_at TIMESTAMPTZ, PRIMARY KEY(pool_id,member_id)
);
`;
const now = () => new Date().toISOString();
const AUTH = 'providerAuth';
const API_KEY = 'apiKey';
const CONNECTION_WRITE_LOCK = 'burrow-model-settings-connection-write';
const IDENTITY_WRITE_LOCK = 'burrow-model-settings-identity-write';
const OAUTH_REFRESH_LOCK = 'burrow-model-settings-oauth-refresh';
const LEGACY_ANTIGRAVITY = 'native-harness:antigravity';
const LEGACY_ANTIGRAVITY_CONNECTION = `${LEGACY_ANTIGRAVITY}:connection`;
const ANTIGRAVITY_PROVIDER = 'google-antigravity';
const OAUTH_REFRESH_TIMEOUT_MS = 15_000;

const OPENAI_REFRESH_INTERVAL = 8 * 86_400_000;
const retryKey = id => `openai-refresh-retry:${id}`;

const GUARDIAN_AGE = 12 * 3_600_000;
function refreshReason({ auth, writtenAt }, nowMs, rejectedAccessToken, guardian) {
  if (guardian) return auth?.type === 'oauth' && /^openai$/i.test(auth.provider)
    && nowMs >= writtenAt + GUARDIAN_AGE ? 'proactive' : null;
  if (auth?.type !== 'oauth') return null;
  const openai = /openai/i.test(auth.provider || '');
  if (openai && rejectedAccessToken && auth.accessToken === rejectedAccessToken) return 'rejected';
  if (Number(auth.expiresAt) <= nowMs + 60_000) return 'expiry';
  return openai && nowMs >= writtenAt + OPENAI_REFRESH_INTERVAL ? 'proactive' : null;
}

// Read and write on the pinned session, under the same lock as rotation. A new
// encrypted row version (including operator login) bypasses any old cooldown.
async function openAiExchange(client, id, record, options, reason) {
  const key = retryKey(id);
  const { auth, version } = record;
  const { nowMs } = options;
  const result = await client.query('SELECT value_json::text AS state FROM model_settings_cache WHERE cache_key=$1', [key]);
  const state = json(result.rows[0]?.state);
  const prior = state.version === version ? state : {};
  if (prior.retryAt > nowMs) {
    throw Object.assign(new Error('model_auth_refresh_failed'), { code: prior.code, upstreamStatus: prior.status,
      retryAt: prior.retryAt, reauthRequired: prior.reauthRequired, coolingDown: true });
  }
  try {
    return await refreshOpenAiOAuth(auth, options);
  } catch (error) {
    const diagnostic = modelSettingsFailureDiagnostic(error, 'model_auth_refresh_failed');
    const status = diagnostic.upstreamStatus;
    const base = error.reauthRequired ? 900_000 : status === 401 ? 60_000 : 15_000;
    const delay = Math.min(900_000, Math.max(base, 2 * (prior.delay || 0)));
    const retryAt = Math.max(options.responseNow() + delay, error.retryAt || 0);
    const next = { version, delay, retryAt, code: diagnostic.errorCode, status, reauthRequired: Boolean(error.reauthRequired) };
    await client.query(`INSERT INTO model_settings_cache(cache_key,value_json,updated_at) VALUES($1,$2,$3)
      ON CONFLICT(cache_key) DO UPDATE SET value_json=EXCLUDED.value_json, updated_at=EXCLUDED.updated_at`,
      [key, JSON.stringify(next), new Date().toISOString()]);
    throw Object.assign(error, { retryAt, refreshReason: reason });
  }
}

// Cancel the caller's wait, never a refresh which may already have consumed a
// single-use token upstream. Both promise outcomes remain observed after abort.
function waitForAuth(pending, signal) {
  if (!signal) return pending;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

const json = (value, fallback = {}) => { try { return JSON.parse(value); } catch { return fallback; } };

const selectionColumns = minion => `agent_id,connection_id,model_id,reasoning_effort,thinking_mode,temperature,updated_at${minion ? '' : ',auto_reasoning'}`;

function publicSelection(row, minion, acp = false) {
  if (!row) return null;
  return { agentId: row.agent_id, connectionId: row.connection_id, model: row.model_id,
    reasoningEffort: row.reasoning_effort, ...(minion ? {} : { autoReasoning: row.auto_reasoning }),
    thinkingMode: row.thinking_mode, ...(acp ? {} : { temperature: Number(row.temperature) }), updatedAt: row.updated_at };
}

export class PostgresModelSettingsStore {
  constructor({ pool, key, ownsPool = false, clock = now, logger = null } = {}) {
    if (!pool?.query || !pool?.connect) throw new Error('model_settings_postgres_pool_required');
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('settings_encryption_key_invalid');
    this.pool = normalizePostgresPool(pool); this.key = key; this.ownsPool = ownsPool; this.clock = clock;
    this.logger = logger;
    this.oauthRefreshes = new Map();
    this.usageRecorder = new PostgresModelUsage(this.pool);
    this.providerPoolMetrics = new PostgresProviderPoolMetrics(this.pool);
  }
  async close() {
    // A canceled caller may have left a rotation queued for checkout or still
    // committing. Keep the pool available until that owned work finishes.
    while (this.oauthRefreshes.size) await Promise.allSettled([...this.oauthRefreshes.values()]);
    if (this.ownsPool) await closePostgresPool(this.pool);
  }
  async identitySnapshot(client = this.pool) {
    const [agents, operator] = await Promise.all([
      client.query("SELECT id, name, avatar, updated_at AS \"updatedAt\" FROM chat_identities WHERE kind='agent' ORDER BY id COLLATE \"C\""),
      client.query("SELECT id, name, avatar, updated_at AS \"updatedAt\" FROM chat_identities WHERE kind='operator' AND id='default'")
    ]);
    const listed = agents.rows.slice();
    return { operator: operator.rows[0] || { id: 'default', name: '', avatar: '', updatedAt: null }, agents: listed };
  }
  async identities() { return this.identitySnapshot(); }
  async saveIdentity(input = {}) {
    const identity = assertIdentity(input);
    return withPostgresChangeTransaction(this.pool, async (client) => {
      let registeredName = '';
      if (identity.kind === 'agent') {
        const { rows } = await client.query('SELECT name FROM agents WHERE id=$1 FOR KEY SHARE', [identity.id]);
        if (!rows.length) throw new Error('agent_not_found');
        registeredName = rows[0].name;
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${IDENTITY_WRITE_LOCK}:${identity.kind}:${identity.id}`]);
      const existing = await client.query('SELECT name, avatar FROM chat_identities WHERE kind=$1 AND id=$2 FOR UPDATE', [identity.kind, identity.id]);
      const name = identity.name === undefined ? (existing.rows[0]?.name || registeredName) : identity.name;
      const avatar = identity.avatar === undefined ? (existing.rows[0]?.avatar || '') : identity.avatar;
      const timestamp = this.clock();
      await client.query(`INSERT INTO chat_identities (kind,id,name,avatar,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5)
        ON CONFLICT(kind,id) DO UPDATE SET name=EXCLUDED.name,avatar=EXCLUDED.avatar,updated_at=EXCLUDED.updated_at`, [identity.kind, identity.id, name, avatar, timestamp]);
      return this.identitySnapshot(client);
    });
  }
  selectSql(where = '') { return `SELECT c.*, c.pool_json::text AS pool_json, c.accepted_input_json::text AS accepted_input_json, c.models_json::text AS models_json, legacy.id AS secret_id, auth.id AS auth_secret_id, p.value_json::text AS auth_preview_json FROM model_connections c LEFT JOIN model_connection_secrets legacy ON legacy.connection_id=c.id AND legacy.name='${API_KEY}' LEFT JOIN model_connection_secrets auth ON auth.connection_id=c.id AND auth.name='${AUTH}' LEFT JOIN model_auth_previews p ON p.connection_id=c.id ${where}`; }
  async list({ agentId = null, migrateLegacy = true } = {}) { if (migrateLegacy) await this.migrateAntigravityConnection(); const r = await this.pool.query(`${this.selectSql()} ORDER BY c.updated_at DESC`); return withCodexEligibility(await Promise.all(r.rows.map(async row => { const connection = publicConnection(row); if (agentId) { const native = await this.pool.query('SELECT model_id FROM model_catalog WHERE connection_id=$1 AND available', [row.id]); const ids = new Set(native.rows.map(x => x.model_id)); connection.models = connection.models.filter(x => ids.has(x.id)); } return connection; }))); }
  async get(id) { const r = await this.pool.query(`${this.selectSql('WHERE c.id=$1')}`, [id]); return publicConnection(r.rows[0]); }
  async secret(id, name) { const r = await this.pool.query('SELECT * FROM model_connection_secrets WHERE connection_id=$1 AND name=$2', [id, name]); return r.rows[0] ? decrypt(this.key, r.rows[0]) : null; }
  async apiKey(id) { return this.secret(id, API_KEY); }
  async cacheGet(key) {
    const result = await this.pool.query('SELECT value_json::text AS value_json FROM model_settings_cache WHERE cache_key=$1', [String(key)]);
    return result.rows[0] ? json(result.rows[0].value_json, {}) : {};
  }
  async cacheSet(key, value, timestamp = this.clock()) {
    await this.pool.query(`INSERT INTO model_settings_cache(cache_key,value_json,updated_at) VALUES($1,$2,$3)
      ON CONFLICT(cache_key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=EXCLUDED.updated_at`, [String(key), JSON.stringify(value ?? {}), timestamp]);
    return value ?? {};
  }
  async antigravityCredential(id) {
    if (!id) return null;
    const auth = await this.auth(id);
    if (auth?.provider !== ANTIGRAVITY_PROVIDER || !auth.credential || !auth.accountId) return null;
    return { credential: (await this.resolveAuth(id)).token, accountId: auth.accountId };
  }
  async refreshAntigravityCredential(id, auth, nowMs) {
    const prior = parseAntigravityCredential(auth.credential);
    if (Date.parse(prior.token.expiry) > nowMs) return auth;
    // Let the official CLI refresh Google OAuth. A compare-and-swap ensures an
    // older refresh cannot overwrite a concurrently reconnected account.
    let candidate;
    try {
      await discoverAntigravityModels({ apiKey: auth.credential, signal: AbortSignal.timeout(15_000),
        onCredential: value => { candidate = value; } });
      const fresh = parseAntigravityCredential(candidate);
      if (fresh.id_token_email !== prior.id_token_email || Date.parse(fresh.token.expiry) <= nowMs) throw new Error('antigravity_authentication_required');
    } catch (error) {
      // A failed vendor exchange may have raced a successful operator reconnect.
      // Do not conceal a newer usable sign-in for this exact account.
      const current = await this.auth(id);
      if (current?.provider === ANTIGRAVITY_PROVIDER && current.accountId === auth.accountId && current.credential !== auth.credential) {
        let saved;
        try { saved = parseAntigravityCredential(current.credential); } catch { /* not a usable reconnect */ }
        if (typeof saved?.id_token_email === 'string' && typeof prior.id_token_email === 'string'
            && saved.id_token_email.toLowerCase() === prior.id_token_email.toLowerCase() && Date.parse(saved.token.expiry) > nowMs) return current;
      }
      throw error;
    }
    return withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CONNECTION_WRITE_LOCK]);
      const current = await this.authWithClient(client, id);
      if (current?.provider !== ANTIGRAVITY_PROVIDER || current.accountId !== auth.accountId || !current.credential) throw new Error('antigravity_authentication_required');
      if (current.credential !== auth.credential) return current;
      const updated = { ...current, credential: candidate };
      await this.writeAuth(client, id, updated, ANTIGRAVITY_PROVIDER, this.clock());
      return updated;
    });
  }
  async legacyAntigravityIdWithClient(client) {
    const result = await client.query(`SELECT c.id FROM model_settings_cache legacy JOIN model_connections c
      ON c.id=(legacy.value_json::jsonb->>'connectionId') AND c.api_type='antigravity' WHERE legacy.cache_key=$1`, [LEGACY_ANTIGRAVITY_CONNECTION]);
    return result.rows[0]?.id ?? null;
  }
  async legacyAntigravityConnectionId() {
    await this.migrateAntigravityConnection();
    return this.legacyAntigravityIdWithClient(this.pool);
  }
  async createLegacyAntigravityConnection(client, credential, legacyAccountId) {
    const labels = await client.query(`SELECT translate(provider,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') AS provider FROM model_connections`);
    const taken = new Set(labels.rows.map(row => row.provider));
    let provider = 'Antigravity';
    for (let n = 2; taken.has(provider.toLowerCase()); n++) provider = `Antigravity ${n}`;
    const connection = await this.writeAntigravityConnection(client, { provider, legacyAccountId }, credential);
    await client.query(`INSERT INTO model_settings_cache(cache_key,value_json,updated_at) VALUES($1,$2,$3)
      ON CONFLICT(cache_key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=EXCLUDED.updated_at`,
      [LEGACY_ANTIGRAVITY_CONNECTION, JSON.stringify({ connectionId: connection.id }), this.clock()]);
    return connection;
  }
  async removeLegacyAntigravityConnection() {
    return withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CONNECTION_WRITE_LOCK]);
      const id = await this.legacyAntigravityIdWithClient(client);
      if (id) await this.removeConnectionWithClient(client, id);
      // Handle DELETE before migration without needing to decrypt or import a
      // credential about to be removed. Never infer ownership from a row label.
      await client.query('DELETE FROM model_settings_cache WHERE cache_key=ANY($1::text[])', [[LEGACY_ANTIGRAVITY, LEGACY_ANTIGRAVITY_CONNECTION]]);
    });
  }
  async saveAntigravityConnection(target, credential) {
    return withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CONNECTION_WRITE_LOCK]);
      if (target.legacy) {
        const id = await this.legacyAntigravityIdWithClient(client);
        // A challenge is tied to the slot observed at start, even across servers.
        if (id !== target.connectionId) throw new Error('antigravity_oauth_legacy_connection_changed');
        if (!id) return this.createLegacyAntigravityConnection(client, credential);
      }
      return this.writeAntigravityConnection(client, target, credential);
    });
  }
  async writeAntigravityConnection(client, { connectionId, provider, legacyAccountId }, credential) {
    const parsed = parseAntigravityCredential(credential);
    const id = connectionId || randomUUID();
    const current = publicConnection((await client.query(this.selectSql('WHERE c.id=$1'), [id])).rows[0]);
    if (connectionId && current?.apiType !== 'antigravity') throw new Error('antigravity_oauth_connection_not_found');
    const previous = current ? await this.authWithClient(client, id, current.provider) : null;
    if (previous?.credential) {
      const priorEmail = parseAntigravityCredential(previous.credential).id_token_email;
      if (!priorEmail || priorEmail.toLowerCase() !== parsed.id_token_email?.toLowerCase()) throw new Error('antigravity_oauth_account_mismatch');
    }
    const connection = assertConnection({ provider: current?.provider || provider, apiType: 'antigravity' });
    const stamp = this.clock();
    if (!current) {
      const duplicate = await client.query(`SELECT id FROM model_connections WHERE translate(provider,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')=translate($1,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')`, [connection.provider]);
      if (duplicate.rows.length) throw new Error('provider_label_duplicate');
      await client.query(`INSERT INTO model_connections (id,provider,api_type,base_url,accepted_input_json,models_json,created_at,updated_at)
        VALUES ($1,$2,'antigravity',$3,$4,'[]',$5,$5)`, [id, connection.provider, connection.baseUrl, JSON.stringify(connection.acceptedInput), stamp]);
    } else await client.query('UPDATE model_connections SET updated_at=$2 WHERE id=$1', [id, stamp]);
    // Invalidate a discovery already in flight with the prior credential.
    await client.query(`DELETE FROM model_settings_cache WHERE cache_key=$1`, [`model_catalog:${id}`]);
    await this.writeAuth(client, id, { type: 'oauth', provider: ANTIGRAVITY_PROVIDER, source: 'google-oauth',
      credential, accountId: previous?.accountId || legacyAccountId || randomUUID() }, connection.provider, stamp);
    return publicConnection((await client.query(this.selectSql('WHERE c.id=$1'), [id])).rows[0]);
  }
  async migrateAntigravityConnection() {
    if (!(await this.cacheGet(LEGACY_ANTIGRAVITY)).ciphertext) return;
    await withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CONNECTION_WRITE_LOCK]);
      const saved = await client.query('SELECT value_json::text AS value_json FROM model_settings_cache WHERE cache_key=$1 FOR UPDATE', [LEGACY_ANTIGRAVITY]);
      const sealed = json(saved.rows[0]?.value_json);
      if (!sealed.ciphertext) return;
      const old = JSON.parse(decrypt(this.key, { id: LEGACY_ANTIGRAVITY, connection_id: 'antigravity', name: LEGACY_ANTIGRAVITY,
        ciphertext: Buffer.from(sealed.ciphertext, 'base64'), nonce: Buffer.from(sealed.nonce, 'base64'), auth_tag: Buffer.from(sealed.authTag, 'base64') }));
      await this.createLegacyAntigravityConnection(client, old.credential, old.accountId);
      await client.query('DELETE FROM model_settings_cache WHERE cache_key=$1', [LEGACY_ANTIGRAVITY]);
    });
  }
  async auth(id) { const structured = await this.secret(id, AUTH); if (structured) return json(structured, null); const key = await this.apiKey(id); if (!key) return null; const c = await this.get(id); return { type: 'api_key', provider: c?.provider || null, source: 'legacy-api-key', apiKey: key }; }
  async hasAuth(id) {
    const connection = await this.get(id);
    if (!isProviderPool(connection || {})) return Boolean(await this.auth(id));
    if (!connection.pool?.enabled) return false;
    const members = await Promise.all(connection.pool.memberConnectionIds.map(memberId => this.get(memberId)));
    try { assertProviderPoolMembers(connection, members.filter(Boolean)); return true; } catch { return false; }
  }
  async authRecord(client, id, provider) {
    const { rows: [row] } = await client.query('SELECT * FROM model_connection_secrets WHERE connection_id=$1 AND name=$2', [id, AUTH]);
    if (row) return { auth: json(decrypt(this.key, row), null), writtenAt: new Date(row.updated_at).getTime(), version: row.nonce.toString('hex') };
    const legacy = await client.query('SELECT * FROM model_connection_secrets WHERE connection_id=$1 AND name=$2', [id, API_KEY]);
    return { auth: legacy.rows[0] ? { type: 'api_key', provider, source: 'legacy-api-key', apiKey: decrypt(this.key, legacy.rows[0]) } : null };
  }
  async authWithClient(client, id, provider = null) { return (await this.authRecord(client, id, provider)).auth; }
  async saveSecret(client, connectionId, name, value, timestamp) {
    const old = await client.query('SELECT id FROM model_connection_secrets WHERE connection_id=$1 AND name=$2 FOR UPDATE', [connectionId, name]);
    const id = old.rows[0]?.id || randomUUID(); const sealed = encrypt(this.key, id, connectionId, name, value);
    await client.query(`INSERT INTO model_connection_secrets (id,connection_id,name,ciphertext,nonce,auth_tag,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7) ON CONFLICT (connection_id,name) DO UPDATE SET ciphertext=EXCLUDED.ciphertext,nonce=EXCLUDED.nonce,auth_tag=EXCLUDED.auth_tag,updated_at=EXCLUDED.updated_at`, [id, connectionId, name, sealed.ciphertext, sealed.nonce, sealed.authTag, timestamp]);
    return id;
  }
  async save(input = {}, discoveryOptions = {}) {
    return this.#saveConnection(input, discoveryOptions, null);
  }
  async replaceImportedConnection(input, existingId, discoveryOptions = {}) {
    if (!existingId || !String(input.id ?? '').trim()) throw new Error('model_connection_id_required');
    return this.#saveConnection(input, discoveryOptions, existingId);
  }
  async #saveConnection(input, discoveryOptions, replaceId) {
    // Provider I/O must complete before acquiring connection-write/SQL locks.
    if (isProviderPool(input)) {
      const connection = assertConnection(input);
      if (input.auth || input.apiKey || input.oauthTokens) throw new Error('provider_pool_credentials_forbidden');
      const members = await Promise.all(connection.pool.memberConnectionIds.map(id => this.get(id)));
      assertProviderPoolMembers({ ...connection, id: input.id }, members.filter(Boolean));
      for (const member of members) if (!member.models.length) {
        const models = await this.discoverModels({ ...discoveryOptions, id: member.id, signal: discoveryOptions.signal || AbortSignal.timeout(15_000) });
        if (!models.length) throw new Error('provider_pool_member_catalog_empty');
      }
    }
    const id = String(input.id ?? '').trim() || randomUUID();
    return withPostgresTransaction(this.pool, async (client) => {
      // Serialize all connection writes so provider-label renames cannot deadlock
      // while acquiring locks in opposite (id/provider) orders.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CONNECTION_WRITE_LOCK]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [id]);
      const existing = await client.query('SELECT id,provider,api_type,pool_json FROM model_connections WHERE id=$1 FOR UPDATE', [id]);
      // A conflict discovered before acquiring the write lock may be stale.
      // Never delete a renamed connection, or merge into a third connection.
      if (replaceId !== null) {
        const old = await client.query('SELECT provider FROM model_connections WHERE id=$1 FOR UPDATE', [replaceId]);
        if (existing.rowCount || !old.rowCount || old.rows[0].provider.toLowerCase() !== String(input.provider).toLowerCase()) {
          throw new Error('model_connection_conflict_changed');
        }
        await this.#removeWithLegacyMapping(client, replaceId);
      }
      const priorAuth = existing.rows[0] ? await this.authWithClient(client, id, existing.rows[0].provider) : null;
      if (input.oauthTokens !== undefined && (input.auth !== undefined || input.apiKey)) throw new Error('model_oauth_tokens_conflicting_auth');
      const supplied = input.oauthTokens !== undefined
        ? mergeOpenAiOAuthTokens(priorAuth, input.oauthTokens)
        : normalizeAuth(input, input.provider);
      const auth = supplied || priorAuth;
      const connection = canonicalizeOauthConnection(assertConnection(input), auth);
      if (connection.pool) {
        // Older clients omit policy fields. Preserve explicit values on edit,
        // but distinguish new pools from pre-strategy OpenAI pools.
        const prior = existing.rows[0]?.api_type === connection.apiType ? existing.rows[0].pool_json : null;
        const policy = connection.pool;
        policy.routingStrategy ??= prior?.routingStrategy ?? (prior && connection.apiType === 'openai-lb' ? 'five_hour_first' : 'balanced');
        policy.headroomPercent ??= prior?.headroomPercent ?? 5;
        policy.memberPriorities ??= Object.fromEntries(Object.entries(prior?.memberPriorities ?? {})
          .filter(([memberId]) => policy.memberConnectionIds.includes(memberId)));
      }
      const antigravity = connection.apiType === 'antigravity';
      if (antigravity || existing.rows[0]?.api_type === 'antigravity') {
        if (!antigravity || existing.rows[0]?.api_type !== 'antigravity' || priorAuth?.provider !== ANTIGRAVITY_PROVIDER || supplied) throw new Error('antigravity_oauth_connection_required');
      }
      let poolMembers = [];
      if (isProviderPool(connection)) {
        if (supplied || priorAuth) throw new Error('provider_pool_credentials_forbidden');
        const memberRows = await client.query(this.selectSql('WHERE c.id=ANY($1::text[])'), [connection.pool.memberConnectionIds]);
        poolMembers = connection.pool.memberConnectionIds.map(memberId => memberRows.rows.map(publicConnection).find(member => member.id === memberId)).filter(Boolean);
        assertProviderPoolMembers({ ...connection, id }, poolMembers);
        if (poolMembers.some(member => !member.models.length)) throw new Error('provider_pool_member_catalog_empty');
      }
      // Member credential/API changes must preserve every referencing pool.
      const references = await client.query(this.selectSql("WHERE c.pool_json->'memberConnectionIds' ? $1 AND c.id<>$1"), [id]);
      for (const row of references.rows) {
        const parent = publicConnection(row);
        const rows = await client.query(this.selectSql('WHERE c.id=ANY($1::text[])'), [parent.pool.memberConnectionIds]);
        assertProviderPoolMembers(parent, rows.rows.map(publicConnection).map(member => member.id === id ? { ...connection, id, auth: auth ? secretPreview(auth, connection.provider) : null } : member));
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [connection.provider.toLowerCase()]);
      const duplicate = await client.query(`SELECT id FROM model_connections WHERE translate(provider,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')=translate($1,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') AND id<>$2 FOR UPDATE`, [connection.provider, id]);
      if (duplicate.rows[0]) throw new Error('provider_label_duplicate');
      const stamp = this.clock();
      const priorRow = existing.rows[0] ? await client.query('SELECT models_json::text AS models_json FROM model_connections WHERE id=$1', [id]) : null;
      const existingModels = normalizeModels(json(priorRow?.rows[0]?.models_json, []), connection);
      const priorById = new Map(existingModels.map((model) => [model.id, model]));
      // UI capability receipts cannot write provider instructions. Resolve their
      // profiles under the write lock so a concurrent refresh remains authoritative.
      const submitted = discoveryOptions.uiSave && Array.isArray(input.models) ? input.models.map(model => {
        if (!model || typeof model !== 'object') return model;
        const { persistentProfile, ...metadata } = model;
        const hosted = connection.apiType === 'openai-responses' && new URL(connection.baseUrl).origin === 'https://api.openai.com';
        const profile = !model.manual && model.id === 'gpt-6.3-astra'
          ? hosted ? { hosted: true } : priorById.get(model.id)?.persistentProfile : null;
        return { ...metadata, persistentSupported: Boolean(profile), ...(profile ? { persistentProfile: profile } : {}) };
      }) : input.models;
      const submittedModels = normalizeModels(submitted, connection);
      const submittedById = new Map((Array.isArray(input.models) ? input.models : []).filter(model => model && typeof model === 'object').map(model => [String(model.id ?? '').trim(), model]));
      if (antigravity && submittedModels.some(model => !priorById.has(model.id) || model.manual)) throw new Error('antigravity_model_not_discovered');
      let models = submittedModels.map(model => {
        const prior = priorById.get(model.id);
        const supplied = submittedById.get(model.id) || {};
        if (antigravity) {
          // Only selection and user overrides are writable. The CLI owns raw
          // capabilities, provenance, display metadata and model identity.
          const patch = { id: model.id, selected: model.selected };
          for (const [override, projection] of [['contextWindowOverride', null], ['acceptedInputOverride', 'acceptedInput'], ['acceptedOutputOverride', 'acceptedOutput']]) {
            if (supplied[override] === null || (projection && Object.hasOwn(supplied, projection) && !Object.hasOwn(supplied, override))) patch[override] = null;
            else if (model[override] !== undefined) patch[override] = model[override];
          }
          if (supplied.contextWindowMode === 'auto') patch.contextWindowOverride = null;
          return mergeModelMetadata(prior, patch, connection);
        }
        if (!prior) return model;
        const patch = !Object.hasOwn(supplied, 'manual')
          ? { ...model, manual: prior.manual } : model;
        // Keep field ownership until after merging: normalization deliberately
        // omits nulls, but an explicit clear must remove historical intent/facts.
        const owned = { ...patch };
        for (const key of ['contextWindowOverride', 'acceptedInputOverride', 'acceptedOutputOverride', 'discoveredContextWindow', 'contextWindow', 'outputTokens']) {
          if (Object.hasOwn(supplied, key) && supplied[key] === null) owned[key] = null;
        }
        if (supplied.contextWindowMode === 'auto') owned.contextWindowOverride = null;
        // Full Auto-shaped modality projections own the override even when JSON
        // serialization omitted its undefined value. Selection-only edits do not.
        for (const [effective, override] of [['acceptedInput', 'acceptedInputOverride'], ['acceptedOutput', 'acceptedOutputOverride']]) {
          if (Object.hasOwn(supplied, effective) && !Object.hasOwn(supplied, override)) owned[override] = null;
        }
        return mergeModelMetadata(prior, owned, { ...connection, refresh: supplied.discoverySnapshot === true });
      });
      // Saves patch catalog entries; omitted/empty lists never erase discovery or
      // models added by a concurrent refresh. Explicit selected:false disables.
      models.push(...existingModels.filter(model => !models.some(item => item.id === model.id)));
      if (isProviderPool(connection)) {
        models = providerPoolModels(poolMembers);
      }
      await client.query(`INSERT INTO model_connections (id,provider,api_type,base_url,accepted_input_json,models_json,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7) ON CONFLICT (id) DO UPDATE SET provider=EXCLUDED.provider,api_type=EXCLUDED.api_type,base_url=EXCLUDED.base_url,accepted_input_json=EXCLUDED.accepted_input_json,models_json=EXCLUDED.models_json,updated_at=EXCLUDED.updated_at`, [id, connection.provider, connection.apiType, connection.baseUrl, JSON.stringify(connection.acceptedInput), JSON.stringify(models), stamp]);
      await client.query('UPDATE model_connections SET auto_use_expiring_resets=$2 WHERE id=$1', [id, connection.autoUseExpiringResets && auth?.type === 'oauth' && String(auth?.provider || '').toLowerCase() === 'openai']);
      await client.query('UPDATE model_connections SET pool_json=$2 WHERE id=$1', [id, connection.pool ? JSON.stringify(connection.pool) : null]);
      if (supplied) await this.writeAuth(client, id, supplied, connection.provider, stamp, input.auth === undefined);
      for (const reference of references.rows) {
        const parent = publicConnection(reference);
        const rows = await client.query(this.selectSql('WHERE c.id=ANY($1::text[])'), [parent.pool.memberConnectionIds]);
        const members = parent.pool.memberConnectionIds.map(memberId => rows.rows.map(publicConnection).find(member => member.id === memberId)).filter(Boolean);
        const union = providerPoolModels(members);
        await client.query('UPDATE model_connections SET models_json=$2,updated_at=$3 WHERE id=$1', [parent.id, JSON.stringify(union), stamp]);
      }
      const row = await client.query(this.selectSql('WHERE c.id=$1'), [id]); return publicConnection(row.rows[0]);
    });
  }
  async writeAuth(client, id, auth, provider, stamp, legacy = false) {
    if (auth.type === 'api_key' && legacy) { await this.saveSecret(client, id, API_KEY, auth.apiKey, stamp); await client.query('DELETE FROM model_connection_secrets WHERE connection_id=$1 AND name=$2', [id, AUTH]); await client.query('DELETE FROM model_auth_previews WHERE connection_id=$1', [id]); return; }
    await this.saveSecret(client, id, AUTH, JSON.stringify(auth), stamp);
    await client.query(`INSERT INTO model_auth_previews(connection_id,value_json,updated_at) VALUES($1,$2,$3) ON CONFLICT(connection_id) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=EXCLUDED.updated_at`, [id, JSON.stringify(secretPreview(auth, provider)), stamp]);
  }
  async toolReasoningEfforts() {
    // Empty string is the private database key for native tools. Missing rows
    // inherit policy, not a stored default or a tool grant.
    const { rows } = await this.pool.query(`SELECT NULLIF(connection_id, '') AS "connectionId", tool_name AS "toolName", effort
      FROM tool_reasoning_efforts ORDER BY connection_id COLLATE "C", tool_name COLLATE "C"`);
    return rows;
  }
  async saveToolReasoningEffort(input) {
    const { connectionId, toolName, effort } = validateToolReasoningOverride(input);
    if (effort === null) {
      await this.pool.query('DELETE FROM tool_reasoning_efforts WHERE connection_id=$1 AND tool_name=$2', [connectionId ?? '', toolName]);
    } else {
      await this.pool.query(`INSERT INTO tool_reasoning_efforts(connection_id,tool_name,effort) VALUES ($1,$2,$3)
        ON CONFLICT(connection_id,tool_name) DO UPDATE SET effort=EXCLUDED.effort`, [connectionId ?? '', toolName, effort]);
    }
  }
  async modelSelection(agentId, { minion = false } = {}) {
    const agent = String(agentId ?? '').trim();
    if (!agent) throw new Error('agent_id_invalid');
    const table = minion ? 'agent_minion_model_selections' : 'agent_model_selections';
    const result = await this.pool.query(`SELECT ${selectionColumns(minion)},
      (SELECT api_type FROM model_connections WHERE id=s.connection_id) AS api_type FROM ${table} s WHERE agent_id=$1`, [agent]);
    return publicSelection(result.rows[0], minion, result.rows[0]?.api_type === 'antigravity');
  }
  async clearModelSelection(agentId, { minion = false } = {}) {
    const agent = String(agentId ?? '').trim();
    if (!agent) throw new Error('agent_id_invalid');
    await this.pool.query(`DELETE FROM ${minion ? 'agent_minion_model_selections' : 'agent_model_selections'} WHERE agent_id=$1`, [agent]);
  }
  async saveModelSelection({ agentId, connectionId, model, reasoningEffort, autoReasoning, thinkingMode = undefined, temperature = undefined, minion = false } = {}) {
    const agent = String(agentId ?? '').trim();
    if (!agent) throw new Error('agent_id_invalid');
    const id = String(connectionId ?? '').trim();
    const modelId = String(model ?? '').trim();
    if (!minion && autoReasoning !== undefined && typeof autoReasoning !== 'boolean') throw new Error('model_auto_reasoning_invalid');
    if (minion && !id && !modelId) {
      await this.pool.query('DELETE FROM agent_minion_model_selections WHERE agent_id=$1', [agent]);
      return null;
    }
    return withPostgresTransaction(this.pool, async (client) => {
      const connectionRow = await client.query('SELECT * FROM model_connections WHERE id=$1 FOR SHARE', [id]);
      if (!connectionRow.rows[0]) throw new Error('model_connection_not_found');
      const connectionResult = await client.query(this.selectSql('WHERE c.id=$1'), [id]);
      const connection = publicConnection(connectionResult.rows[0]);
      const acp = antigravityApi(connection);
      if (acp) {
        if (minion) throw new Error(ANTIGRAVITY_RUNNER_ONLY);
        const owner = await client.query('SELECT 1 FROM agents WHERE id=$1 AND mod_agent_json IS NULL FOR SHARE', [agent]);
        if (!owner.rowCount) throw new Error('antigravity_native_agent_required');
        requireAntigravityChatModel(connection, { connectionId, model, reasoningEffort, autoReasoning, thinkingMode, temperature });
        // Effort variants belong to the CLI slug. Never carry Auto or manual
        // controls across the switch; the legacy temperature column is NOT NULL.
        reasoningEffort = 'off';
        autoReasoning = false;
        thinkingMode = null;
      }
      const native = await client.query('SELECT metadata FROM model_catalog WHERE connection_id=$1 AND model_id=$2 AND available FOR SHARE', [id, modelId]);
      const enabled = native.rows[0]?.metadata?.selected !== false ? native.rows[0]?.metadata : null;
      if (!enabled) throw new Error('model_not_enabled_for_connection');
      if (isProviderPool(connection)) {
        if (!connection.pool?.enabled) throw new Error('provider_pool_disabled');
      } else if (!acp && !await this.authWithClient(client, id, connection.provider)) throw new Error('model_connection_auth_required');
      const table = minion ? 'agent_minion_model_selections' : 'agent_model_selections';
      const columns = selectionColumns(minion);
      const priorSql = `SELECT ${columns} FROM ${table} WHERE agent_id=$1 FOR UPDATE`;
      let prior = (await client.query(priorSql, [agent])).rows[0];
      if (!prior) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`agent-model-selection:${agent}`]);
        prior = (await client.query(priorSql, [agent])).rows[0];
      }
      // Omitted thinking mode is retained only for the same connection/model; an explicit
      // null intentionally restores legacy behavior, and 'default' is a real
      // provider-default selection, not an alias for null.
      const sameModel = prior?.connection_id === connection.id && prior?.model_id === modelId;
      // Toggling Auto on the current selection must not erase its manual effort.
      const effort = normalizeReasoningEffort(!minion && autoReasoning !== undefined && sameModel && reasoningEffort === undefined
        ? prior.reasoning_effort : reasoningEffort);
      const selectedMode = normalizeAnthropicThinkingMode(thinkingMode === undefined
        ? (sameModel ? prior.thinking_mode : null) : thinkingMode);
      if (selectedMode !== null) {
        if (!isAnthropicMessagesConnection(connection)) throw new Error('model_thinking_mode_not_supported');
        validateAnthropicThinkingSelection({ model: modelId, anthropicMetadata: enabled.anthropicMetadata,
          reasoningEfforts: enabled.reasoningEfforts, thinkingMode: selectedMode, reasoningEffort: effort });
      } else if (enabled.reasoningEfforts?.length && effort !== 'off' && !enabled.reasoningEfforts.includes(effort)) {
        // Preserve the pre-existing validation contract for migrated/null rows.
        throw new Error('model_reasoning_effort_not_supported');
      }
      const selectedTemperature = acp ? 0.2 : normalizeTemperature(temperature, prior ? Number(prior.temperature) : 0.2);
      const values = [agent, connection.id, modelId, effort, selectedMode, selectedTemperature, this.clock()];
      // Auto is per agent, not per model. Reuse the locked value across model
      // switches unless the caller explicitly changes it. Minions have no column.
      if (!minion) values.push(autoReasoning ?? prior?.auto_reasoning ?? false);
      const result = await client.query(`INSERT INTO ${table} (${columns}) VALUES ($1,$2,$3,$4,$5,$6,$7${minion ? '' : ',$8'})
        ON CONFLICT(agent_id) DO UPDATE SET connection_id=EXCLUDED.connection_id,model_id=EXCLUDED.model_id,reasoning_effort=EXCLUDED.reasoning_effort,thinking_mode=EXCLUDED.thinking_mode,temperature=EXCLUDED.temperature,updated_at=EXCLUDED.updated_at${minion ? '' : ',auto_reasoning=EXCLUDED.auto_reasoning'}
        RETURNING ${columns}`, values);
      return publicSelection(result.rows[0], minion, acp);
    });
  }

  // Use the same credential timestamp, pinned lock, recheck and durable cooldown
  // as foreground requests. No dependency on usage polling or model selection.
  async maintainOpenAiAuth(id, { fetchImpl = fetch, nowMs = Date.now() } = {}) {
    await this.resolveAuth(id, { fetchImpl, nowMs, guardian: true });
  }

  async resolveAuth(id, { fetchImpl = fetch, nowMs = Date.now(), signal = null, rejectedAccessToken = null, guardian = false, freshRead = false } = {}) {
    signal?.throwIfAborted();
    // A forced request cannot join a fast-path read of the rejected token.
    // Track it for shutdown; the database lock and token comparison coalesce rotations.
    // Explicit Connect must not inherit a failure still pending for the
    // pre-Save refresh token. The pinned lock, re-read and per-version cooldown
    // still serialize provider exchanges, including across store instances.
    const flight = guardian || rejectedAccessToken || freshRead ? Symbol() : id;
    let pending = this.oauthRefreshes.get(flight);
    if (!pending) {
      // Register before the first lookup can yield. Concurrent calls share the
      // entire lifecycle, including failure and work queued on a max=1 pool.
      pending = this.resolveAuthUncancelled(id, { fetchImpl, nowMs, rejectedAccessToken, guardian });
      this.oauthRefreshes.set(flight, pending);
      pending.then(() => this.oauthRefreshes.delete(flight), error => {
        this.oauthRefreshes.delete(flight);
        // The last caller may already have stopped. Retain a safe diagnostic,
        // not an unhandled rejection or raw upstream response/credentials.
        this.logRefreshFailure(id, error);
      });
    }
    return waitForAuth(pending, signal);
  }

  logRefreshFailure(id, error) {
    if (!this.logger || error.coolingDown) return;
    operationalEvent(this.logger, 'model_auth_refresh_failed', {
      connectionId: id, ...modelSettingsFailureDiagnostic(error),
      ...(['rejected', 'proactive', 'expiry'].includes(error.refreshReason) ? { stage: error.refreshReason } : {}),
      ...(['recognized', 'empty_or_non_json', 'unknown_code', 'no_code'].includes(error.responseKind) ? { responseKind: error.responseKind } : {}),
      ...(Number.isSafeInteger(error.retryAt) ? { retryAt: error.retryAt } : {}),
    }, { component: 'models' });
  }
  async resolveAuthUncancelled(id, { fetchImpl, nowMs, rejectedAccessToken, guardian }) {
    // Include lookup and lock waits when anchoring relative delays to the response.
    const started = performance.now();
    const responseNow = () => nowMs + Math.ceil(performance.now() - started);
    const connection = await this.get(id);
    if (!connection) throw new Error('model_connection_not_found');
    let record = await this.authRecord(this.pool, id, connection.provider);
    let { auth } = record;
    if (!auth) throw new Error('model_connection_auth_required');
    if (guardian && (isProviderPool(connection) || !refreshReason(record, nowMs, null, true))) return;
    if (connection.apiType === 'antigravity') {
      if (auth.provider !== ANTIGRAVITY_PROVIDER || !auth.credential) throw new Error('antigravity_authentication_required');
      auth = await this.refreshAntigravityCredential(id, auth, nowMs);
      return { type: 'oauth', provider: ANTIGRAVITY_PROVIDER, source: auth.source, token: auth.credential };
    }
    if (refreshReason(record, nowMs, rejectedAccessToken, guardian)) {
      // The lock is session-scoped and held on the same pinned client used for
      // the re-read/write. This avoids a max=1 pool deadlock and lets ordinary
      // operator writes proceed until the short persistence transaction.
      const client = await this.pool.connect();
      let locked = false;
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`${OAUTH_REFRESH_LOCK}:${id}`]);
        locked = true;
        const current = await client.query(`${this.selectSql('WHERE c.id=$1')}`, [id]);
        if (!current.rows[0]) throw new Error('model_connection_not_found');
        const currentConnection = publicConnection(current.rows[0]);
        record = await this.authRecord(client, id, currentConnection.provider);
        auth = record.auth;
        if (!auth) throw new Error('model_connection_auth_required');
        if (guardian && isProviderPool(currentConnection)) return;
        const reason = refreshReason(record, nowMs, rejectedAccessToken, guardian);
        if (reason) {
          const provider = auth.provider || currentConnection.provider;
          let refreshed;
          try {
            // Only this exchange owns the network deadline. Neither a stopped
            // run nor background catalog deadline may cancel its token body.
            const signal = AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS);
            refreshed = /openai/i.test(provider)
              ? await openAiExchange(client, id, record, { fetchImpl, nowMs, signal, responseNow }, reason)
              : /anthropic|claude/i.test(provider)
                ? await refreshAnthropicOauth(auth, { fetchImpl, nowMs, signal })
                : (() => { throw new Error('model_auth_refresh_provider_unsupported'); })();
          } catch (error) {
            // An operator may have reauthorized while the provider was failing.
            // A stale failure must not conceal a genuinely newer usable login.
            const saved = await this.authWithClient(client, id, currentConnection.provider);
            const usable = saved?.type === 'oauth'
              ? saved.accessToken && Number(saved.expiresAt) > nowMs + 60_000
              : saved?.type === 'api_key' ? saved.apiKey : saved?.token;
            if (guardian || !usable || (reason !== 'proactive' && JSON.stringify(saved) === JSON.stringify(auth)) ||
                (rejectedAccessToken && saved.accessToken === rejectedAccessToken)) throw error;
            this.logRefreshFailure(id, error);
            auth = saved;
          }
          if (refreshed) {
            await client.query('BEGIN');
            try {
              auth = await this.persistAuthOnClient(client, id, refreshed, this.clock(), auth.refreshToken || null, auth);
              await client.query('COMMIT');
            } catch (error) {
              await client.query('ROLLBACK').catch(() => {});
              throw error;
            }
          }
        }
      } finally {
        if (locked) {
          try {
            await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`${OAUTH_REFRESH_LOCK}:${id}`]);
          } catch (error) {
            // An unlock failure means the session may still hold the advisory
            // lock. Destroy it rather than returning a potentially locked
            // client to the pool.
            client.release(error);
            throw error;
          }
        }
        client.release();
      }
    }
    const token = auth.type === 'oauth' ? auth.accessToken : auth.type === 'api_key' ? auth.apiKey : auth.token;
    if (!token) throw new Error('model_connection_auth_required');
    return { type: auth.type || 'api_key', provider: auth.provider || connection.provider, source: auth.source || null, token, expiresAt: auth.expiresAt || null };
  }
  async persistDiscoveredModels(id, discovered, { onlyIfEmpty = false, ticket = null, connection = null } = {}) {
    // An empty upstream snapshot is not evidence that an OAuth account lost all models.
    // Fail the refresh before replacing either its catalog or dependent pool catalogs.
    if (!Array.isArray(discovered) || discovered.length === 0) throw new Error('member_catalog_empty');
    return withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CONNECTION_WRITE_LOCK]);
      const result = await client.query(this.selectSql('WHERE c.id=$1'), [id]);
      const member = publicConnection(result.rows[0]);
      if (!member) throw new Error('model_connection_not_found');
      if (member.apiType !== 'antigravity') assertProviderPoolMembers({ apiType: member.auth?.provider === 'openai' ? 'openai-lb' : 'anthropic-lb', pool: { memberConnectionIds: [id] } }, [member]);
      if (onlyIfEmpty && member.models.length) return;
      const cacheKey = `model_catalog:${id}`;
      const cached = await client.query('SELECT value_json::text AS value_json FROM model_settings_cache WHERE cache_key=$1', [cacheKey]);
      const state = json(cached.rows[0]?.value_json, {});
      if (ticket && state.ticket !== ticket) return;
      if (connection && (connection.baseUrl !== member.baseUrl || connection.apiType !== member.apiType)) return;
      // Keep explicit choices even while an upstream ID is temporarily absent.
      const choices = { ...state.choices, ...Object.fromEntries(member.models.map(model => [model.id, model.selected])) };
      const prior = new Map(member.models.map(model => [model.id, model]));
      const models = discovered.map(model => mergeModelMetadata(prior.get(model.id), { ...model, ...(prior.get(model.id)?.manual ? { manual: true } : {}), selected: choices[model.id] ?? true }, { ...member, refresh: true }));
      for (const model of member.models) if (model.manual && !models.some(item => item.id === model.id)) models.push(model);
      const stamp = this.clock();
      await client.query(`INSERT INTO model_settings_cache(cache_key,value_json,updated_at) VALUES($1,$2,$3)
        ON CONFLICT(cache_key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=EXCLUDED.updated_at`, [cacheKey, JSON.stringify({ ...state, choices }), stamp]);
      await client.query('UPDATE model_connections SET models_json=$2,updated_at=$3 WHERE id=$1', [id, JSON.stringify(models), stamp]);
      const refs = await client.query(this.selectSql("WHERE c.pool_json->'memberConnectionIds' ? $1"), [id]);
      for (const row of refs.rows) {
        const parent = publicConnection(row);
        const rows = await client.query(this.selectSql('WHERE c.id=ANY($1::text[])'), [parent.pool.memberConnectionIds]);
        const members = parent.pool.memberConnectionIds.map(id => rows.rows.map(publicConnection).find(member => member.id === id)).filter(Boolean);
        await client.query('UPDATE model_connections SET models_json=$2,updated_at=$3 WHERE id=$1', [parent.id, JSON.stringify(providerPoolModels(members)), stamp]);
      }
      return true;
    });
  }
  async discoverModels(options = {}) {
    const connection = await this.get(options.id || options.connectionId);
    if (!connection) throw new Error('model_connection_not_found');
    if (isProviderPool(connection)) {
      const members = await Promise.all(connection.pool.memberConnectionIds.map(id => this.get(id)));
      assertProviderPoolMembers(connection, members.filter(Boolean));
      const catalogs = await Promise.all(members.map(async member => {
        const models = await this.discoverModels({ ...options, id: member.id, connectionId: member.id, apiType: member.apiType, baseUrl: member.baseUrl });
        return { ...member, models };
      }));
      return providerPoolModels(catalogs);
    }
    let auth = options.auth || await this.auth(connection.id) || {};
    const resolved = !options.auth && auth.type === 'oauth' ? await this.resolveAuth(connection.id, options) : null;
    if (resolved) auth = await this.auth(connection.id) || auth;
    const token = options.apiKey || resolved?.token || auth.apiKey || auth.accessToken || auth.token;
    const ticket = randomUUID();
    if (auth.type === 'oauth') await withPostgresTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CONNECTION_WRITE_LOCK]);
      if (connection.apiType === 'antigravity' && token !== (await this.authWithClient(client, connection.id))?.credential) throw new Error('antigravity_credentials_changed');
      await client.query(`INSERT INTO model_settings_cache(cache_key,value_json,updated_at) VALUES($1,$2,$3)
        ON CONFLICT(cache_key) DO UPDATE SET value_json=model_settings_cache.value_json::jsonb || EXCLUDED.value_json::jsonb,updated_at=EXCLUDED.updated_at`, [`model_catalog:${connection.id}`, JSON.stringify({ ticket }), this.clock()]);
    });
    const models = await discoverModels({ ...options, baseUrl: options.baseUrl || connection.baseUrl, provider: options.provider || connection.provider, apiType: options.apiType || connection.apiType, auth, apiKey: token, fetchImpl: options.fetchImpl || fetch, catalogFetchImpl: options.catalogFetchImpl || options.fetchImpl || fetch, store: options.store || this });
    // Stale discovery tickets can return models without committing a catalog.
    if (auth.type === 'oauth' && await this.persistDiscoveredModels(connection.id, models, { ticket, connection })) {
      options.onCatalogCommitted?.(connection.id);
    }
    return models;
  }

  async refreshOAuthCatalogs(options = {}) {
    if (this.catalogRefresh) return this.catalogRefresh;
    const run = async () => {
      const results = [];
      for (const connection of await this.list()) {
        options.signal?.throwIfAborted();
        if (isProviderPool(connection) || connection.auth?.type !== 'oauth') continue;
        try {
          await this.discoverModels({ ...options, id: connection.id,
            signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
          results.push({ id: connection.id, ok: true });
        } catch (error) {
          // Preserve a bounded diagnostic before this API turns exceptions into
          // !ok. Never return provider responses, parser prose or credentials.
          results.push({ id: connection.id, ok: false, error: modelSettingsFailureDiagnostic(error) });
        }
      }
      return results;
    };
    this.catalogRefresh = run().finally(() => { this.catalogRefresh = null; });
    return this.catalogRefresh;
  }

  async persistAuthOnClient(client, id, auth, timestamp = this.clock(), expectedRefreshToken = undefined, expectedAuth = undefined) {
    const row = await client.query('SELECT provider,api_type,base_url FROM model_connections WHERE id=$1 FOR UPDATE', [id]);
    const current = row.rows[0];
    if (!current) throw new Error('model_connection_not_found');
    if (current.api_type === 'antigravity') throw new Error('antigravity_oauth_connection_required');
    if (expectedRefreshToken !== undefined) {
      const stored = await this.authWithClient(client, id, current.provider);
      if (stored?.refreshToken !== expectedRefreshToken) return stored || auth;
      if (expectedAuth && JSON.stringify(stored) !== JSON.stringify(expectedAuth)) {
        if (stored?.type !== 'oauth' || !/openai/i.test(stored.provider || '') || expectedAuth.type !== 'oauth') return stored || auth;
        // A token-only edit can retain the very refresh token this exchange
        // just consumed. Do not discard its replacement: preserve edited
        // fields, but advance that same token lineage to the provider's rotation.
        auth = { ...auth };
        for (const key of new Set([...Object.keys(expectedAuth), ...Object.keys(stored)])) {
          if (key === 'refreshToken' || JSON.stringify(stored[key]) === JSON.stringify(expectedAuth[key])) continue;
          if (Object.hasOwn(stored, key)) auth[key] = stored[key];
          else delete auth[key];
        }
        if (stored.accessToken !== expectedAuth.accessToken) {
          // Identity belongs to the selected access token, including when only
          // the in-flight provider reply introduced those claims.
          for (const key of ['accountId', 'planType', 'email']) {
            if (Object.hasOwn(stored, key)) auth[key] = stored[key];
            else delete auth[key];
          }
        }
      }
    }
    const canonical = canonicalizeOauthConnection({ provider: current.provider, apiType: current.api_type, baseUrl: current.base_url }, auth);
    if (canonical.apiType !== current.api_type) await client.query('UPDATE model_connections SET api_type=$1, updated_at=$2 WHERE id=$3', [canonical.apiType, timestamp, id]);
    await this.writeAuth(client, id, auth, current.provider || auth.provider, timestamp, false);
    return auth;
  }
  async persistAuth(id, auth, timestamp = this.clock(), expectedRefreshToken = undefined, expectedAuth = undefined) {
    return withPostgresTransaction(this.pool, (client) => this.persistAuthOnClient(client, id, auth, timestamp, expectedRefreshToken, expectedAuth));
  }
  async remove(id) { return withPostgresTransaction(this.pool, async (client) => {
    const connectionId = String(id ?? '').trim();
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CONNECTION_WRITE_LOCK]);
    return this.#removeWithLegacyMapping(client, connectionId);
  }); }
  async #removeWithLegacyMapping(client, connectionId) {
    if (await this.legacyAntigravityIdWithClient(client) === connectionId) {
      await client.query('DELETE FROM model_settings_cache WHERE cache_key=$1', [LEGACY_ANTIGRAVITY_CONNECTION]);
    }
    return this.removeConnectionWithClient(client, connectionId);
  }
  async removeConnectionWithClient(client, connectionId) {
    const refs = await client.query("SELECT id FROM model_connections WHERE pool_json->'memberConnectionIds' ? $1 AND id<>$1", [connectionId]);
    if (refs.rows.length) throw new Error('provider_pool_member_in_use');
    const locked = await client.query('SELECT id FROM model_connections WHERE id=$1 FOR UPDATE', [connectionId]);
    if (!locked.rows[0]) return false;
    await client.query('DELETE FROM model_settings_cache WHERE cache_key=$1', [retryKey(connectionId)]);
    await client.query('DELETE FROM agent_model_selections WHERE connection_id=$1', [connectionId]);
    await client.query('DELETE FROM agent_minion_model_selections WHERE connection_id=$1', [connectionId]);
    await client.query('DELETE FROM provider_pool_affinity WHERE pool_id=$1', [connectionId]);
    await client.query('DELETE FROM provider_pool_health WHERE pool_id=$1', [connectionId]);
    return (await client.query('DELETE FROM model_connections WHERE id=$1', [connectionId])).rowCount > 0;
  }
}
