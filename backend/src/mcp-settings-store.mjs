import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { mcpObject, mcpUiToolMeta } from './mcp-app-protocol.mjs';
import { redactProtectedText } from './redaction.mjs';

export const DEFAULT_MCP_TIMEOUT_MS = 300_000;
export function normalizeMcpTimeout(value, fallback = DEFAULT_MCP_TIMEOUT_MS) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error('mcp_timeout_invalid');
  return value;
}

const AAD_PREFIX = 'burrow-mcp-secret-v1';
const text = (value) => String(value ?? '').trim();
export function settingsKeyFromEnvironment(env = process.env) {
  const encoded = text(env.BURROW_SETTINGS_KEY);
  if (!encoded) throw new Error('settings_encryption_key_missing');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32) throw new Error('settings_encryption_key_invalid');
  return key;
}
function aad(secretId, connectionId, name) { return Buffer.from(`${AAD_PREFIX}|${secretId}|connection|${connectionId}|${name}`); }
export function encryptMcpSecret(key, secretId, connectionId, name, value) { const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, nonce); cipher.setAAD(aad(secretId, connectionId, name)); return { ciphertext: Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]), nonce, authTag: cipher.getAuthTag() }; }
export function decryptMcpSecret(key, row) {
  let lastError;
  for (const prefix of [AAD_PREFIX, 'hatchetclaw-mcp-secret-v1']) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, row.nonce);
      decipher.setAAD(Buffer.from(`${prefix}|${row.id}|connection|${row.connection_id}|${row.name}`));
      decipher.setAuthTag(row.auth_tag);
      return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8');
    } catch (error) { lastError = error; }
  }
  throw lastError;
}
export function normalizeMcpTools(value, { credentials = [] } = {}) {
  const seen = new Set();
  const clean = value => redactProtectedText(value, credentials);
  const safeSchema = value => JSON.parse(JSON.stringify(value), (key, entry) => {
    if (key && clean(key) !== key) return undefined;
    return typeof entry === 'string' ? clean(entry) : entry;
  });
  const tools = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const item = typeof raw === 'string' ? { name: raw } : raw || {};
    const name = text(item.name);
    if (!name || name.length > 240 || seen.has(name) || name !== clean(name)) continue;
    seen.add(name);
    const ui = mcpUiToolMeta(item);
    if (ui?.resourceUri && clean(ui.resourceUri) !== ui.resourceUri) delete ui.resourceUri;
    const title = clean(text(item.title)).slice(0, 256);
    tools.push({
      name, description: clean(text(item.description)) || null,
      ...(item.timeoutMs !== undefined ? { timeoutMs: normalizeMcpTimeout(item.timeoutMs) } : {}),
      inputSchema: mcpObject(item.inputSchema) ? safeSchema(item.inputSchema) : { type: 'object', properties: {} },
      ...(title ? { title } : {}),
      ...(mcpObject(item.outputSchema) ? { outputSchema: safeSchema(item.outputSchema) } : {}),
      ...(ui && Object.keys(ui).length ? { _meta: { ui } } : {}),
    });
  }
  return tools;
}
export function normalizeMcpEnvironmentVariables(value) {
  const seen = new Set();
  if (value.environmentVariables === undefined) return null;
  if (!Array.isArray(value.environmentVariables)) throw new Error('mcp_environment_variables_invalid');
  return value.environmentVariables.map((entry) => ({ name: text(entry?.name), value: entry?.value === undefined ? undefined : String(entry.value) })).filter((entry) => {
    if (!entry.name) return false;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(entry.name) || seen.has(entry.name)) throw new Error('mcp_environment_variable_name_invalid');
    seen.add(entry.name);
    return true;
  });
}
// Lowercase names are the secret-store identity; values are never trimmed.
export function normalizeMcpHeaders(headers) {
  if (headers === undefined) return null;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers) || Object.keys(headers).length > 64) throw new Error('mcp_headers_invalid');
  const entries = [], seen = new Set();
  for (const [name, value] of Object.entries(headers)) {
    const canonical = name.toLowerCase();
    if (name.length > 128 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || seen.has(canonical)) throw new Error('mcp_header_name_invalid');
    seen.add(canonical);
    if (value !== null && (typeof value !== 'string' || /[\r\n\0]/.test(value) || Buffer.byteLength(value, 'utf8') > 8192)) throw new Error('mcp_header_value_invalid');
    entries.push([canonical, value]);
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
}
export function normalizeMcpInput(value = {}) {
  if (value.verifyTls !== undefined && typeof value.verifyTls !== 'boolean') throw new Error('mcp_verify_tls_invalid');
  const name = text(value.name); const transport = text(value.transport).toLowerCase();
  if (!name || name.length > 120) throw new Error('mcp_name_invalid');
  if (!['http', 'stdio'].includes(transport)) throw new Error('mcp_transport_invalid');
  const lifecycle = text(value.lifecycle || 'ephemeral').toLowerCase();
  if (!['ephemeral', 'keep_alive'].includes(lifecycle)) throw new Error('mcp_lifecycle_invalid');
  const baseUrl = text(value.baseUrl);
  const command = text(value.command);
  const args = Array.isArray(value.args) ? value.args.map((item) => text(item)).filter(Boolean) : [];
  if (transport === 'http' && !/^https?:\/\//i.test(baseUrl)) throw new Error('mcp_base_url_invalid');
  if (transport === 'stdio' && (!command || command.length > 240)) throw new Error('mcp_command_invalid');
  if (args.some((item) => item.length > 2_000)) throw new Error('mcp_args_invalid');
  return { name, transport, lifecycle, timeoutMs: normalizeMcpTimeout(value.timeoutMs), baseUrl: transport === 'http' ? baseUrl : '', command: transport === 'stdio' ? command : null, args: transport === 'stdio' ? args : [], enabled: value.enabled !== false, verifyTls: value.verifyTls !== false, tools: normalizeMcpTools(value.tools), environmentVariables: normalizeMcpEnvironmentVariables(value), headers: normalizeMcpHeaders(value.headers) };
}
// Compatibility export only; persistence requires the PostgreSQL store.
export class McpSettingsStore {
  constructor() { throw new Error('postgres_required'); }
}
