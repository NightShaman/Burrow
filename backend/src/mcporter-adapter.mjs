import { operationalEvent, infrastructureErrorCode, operationalId } from './operational-log.mjs';
import { operationalTelemetry } from './operational-telemetry.mjs';
import { normalizeMcpHeaders, normalizeMcpTools, normalizeMcpTimeout, DEFAULT_MCP_TIMEOUT_MS } from './mcp-settings-store.mjs';
import { mcpConnectionValues } from './mcp-app-protocol.mjs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactProtectedText } from './redaction.mjs';
import { providerErrorSecrets, sanitizeProviderMessage } from './model-failure.mjs';

function runtimeRootOrThrow(runtimeRoot = null) {
  const resolved = String(runtimeRoot || process.env.BURROW_RUNTIME_ROOT || '').trim();
  if (!resolved) throw new Error('burrow_runtime_root_required');
  return path.resolve(resolved);
}

export function resolveMcporterRuntime({ runtimeRoot = null, root = null, binary = null } = {}) {
  // `runtimeRoot` is the historical explicit mcporter integration root. Keep
  // that contract for direct callers; only omitted values derive from Burrow.
  const resolvedRoot = root || runtimeRoot || process.env.BURROW_MCPORTER_ROOT || path.join(runtimeRootOrThrow(), 'integrations', 'mcporter');
  return {
    root: path.resolve(resolvedRoot),
    binary: binary || process.env.BURROW_MCPORTER_BIN || path.join(resolvedRoot, 'node_modules', '.bin', 'mcporter'),
  };
}

// Compatibility exports. Production calls resolve these at invocation time so
// a migrated runtime is never silently redirected to a historic install path.
export const MCPORTER_ROOT = process.env.BURROW_MCPORTER_ROOT || (process.env.BURROW_RUNTIME_ROOT ? path.join(process.env.BURROW_RUNTIME_ROOT, 'integrations', 'mcporter') : null);
export const MCPORTER_BIN = process.env.BURROW_MCPORTER_BIN || (MCPORTER_ROOT ? path.join(MCPORTER_ROOT, 'node_modules', '.bin', 'mcporter') : null);
const text = (value) => String(value ?? '').trim();
const DEFAULT_STREAM_CAPTURE_BYTES = 256 * 1024;
const providerStates = new Map();
let providerStateStore = null;
let providerLogger = console;
const stateStorageFailures = new Set();
export function configureMcpProviderStateStore(store = null, { logger = console } = {}) {
  providerStateStore = store; providerLogger = logger; stateStorageFailures.clear(); providerStates.clear();
}

function providerId(connection) { return text(connection?.id) || 'connection'; }
function providerEvent(connection, status, { runtimeRoot = null, error = null } = {}) {
  if (connection?.lifecycle !== 'keep_alive') return Promise.resolve();
  const event = { ts: new Date().toISOString(), providerId: providerId(connection), status };
  if (error) event.error = publicMcpError(error);
  const previous = providerStates.get(event.providerId);
  if (previous?.status === status && previous?.error === event.error && !previous.lastKnown && !stateStorageFailures.has(event.providerId)) return Promise.resolve();
  providerStates.set(event.providerId, event);
  // The daemon check/operation, not cached catalog data, owns these states.
  // This is an MCP dependency observation, not execution-host reachability.
  if ((status === 'unavailable' && previous?.status !== 'unavailable') || (status === 'ready' && previous?.status === 'unavailable')) {
    try { operationalTelemetry('dependency-state', { dependency: 'mcp', outcome: status === 'ready' ? 'restored' : 'unavailable', durationMs: 0 }); } catch { /* Optional observation cannot fail MCP work. */ }
  }
  const fields = { providerId: operationalId(event.providerId) };
  if (status === 'unavailable' && previous?.status !== 'unavailable') operationalEvent(providerLogger, 'mcp_provider_unavailable', { ...fields, errorCode: event.error || 'mcp_runtime_failed' }, { level: 'warn', component: 'mcp' });
  if (status === 'ready' && previous?.status === 'unavailable') operationalEvent(providerLogger, 'mcp_provider_restored', fields, { level: 'info', component: 'mcp' });
  if (providerStateStore) return Promise.resolve().then(() => providerStateStore.append(event)).then(() => {
    if (stateStorageFailures.delete(event.providerId)) operationalEvent(providerLogger, 'mcp_provider_state_persistence_restored', fields, { level: 'info', component: 'mcp' });
  }, error => {
    if (!stateStorageFailures.has(event.providerId)) operationalEvent(providerLogger, 'mcp_provider_state_persistence_failed', { ...fields, errorCode: infrastructureErrorCode(error, 'mcp_provider_state_storage_failed') }, { level: 'error', component: 'mcp' });
    stateStorageFailures.add(event.providerId);
  });
  return Promise.resolve();
}

export async function hydrateMcpProviderStates({ runtimeRoot = null } = {}) {
  const root = runtimeRoot || resolveMcporterRuntime({ runtimeRoot }).root;
  if (providerStateStore) {
    await providerStateStore.migrateLegacy(root);
    const events = await providerStateStore.current();
    for (const event of events) providerStates.set(String(event.providerId), { ...event, lastKnown: true });
    return events.length;
  }
  return 0;
}

export function mcpProviderState(connection) {
  if (connection?.lifecycle !== 'keep_alive') return { status: 'available', updatedAt: null };
  const state = providerStates.get(providerId(connection));
  return state ? { status: state.status, updatedAt: state.ts, ...(state.lastKnown ? { lastKnown: true } : {}), ...(state.error ? { error: state.error } : {}) } : { status: 'unknown', updatedAt: null };
}
const boundedJson = (value, maxChars = 1_000) => { try { const rendered = typeof value === 'string' ? value : JSON.stringify(value); return rendered.length <= maxChars ? rendered : `${rendered.slice(0, maxChars)}…`; } catch { return String(value).slice(0, maxChars); } };
// MCP diagnostics are external, untrusted text. Public errors must be stable
// classifications, never launcher stderr or remote server payloads.
export function publicMcpError(error, fallback = 'mcp_runtime_failed') {
  const message = String(error?.message || error || '');
  if (/^mcp_(?:connection_disabled|transport_invalid|tool_name_invalid|discovery_invalid_response|runtime_timeout|runtime_failed|tool_failed|resource_invalid|response_too_large)$/.test(message)) return message;
  if (message.startsWith('mcp_tool_failed:')) return 'mcp_tool_failed';
  if (message.startsWith('mcp_runtime_failed:')) return 'mcp_runtime_failed';
  return fallback;
}

function appendTail(state, chunk, limitBytes) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  state.originalBytes += buffer.length;
  state.chunks.push(buffer);
  state.capturedBytes += buffer.length;
  while (state.capturedBytes > limitBytes && state.chunks.length) {
    const overflow = state.capturedBytes - limitBytes;
    const first = state.chunks[0];
    if (first.length <= overflow) {
      state.chunks.shift();
      state.capturedBytes -= first.length;
    } else {
      state.chunks[0] = first.subarray(overflow);
      state.capturedBytes -= overflow;
    }
  }
}

function renderedStream(state) {
  const output = Buffer.concat(state.chunks).toString('utf8');
  return state.originalBytes > state.capturedBytes ? `[${state.originalBytes - state.capturedBytes} earlier bytes omitted]
${output}` : output;
}

function diagnosticText(value, protectedValues = []) {
  return redactProtectedText(String(value || '').slice(0, 4_000), protectedValues).trim() || null;
}

const safeProviderCode = (value, protectedValues = []) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(value)) return null;
  return redactProtectedText(value, protectedValues) === value ? value : null;
};
const safeHttpStatus = (value) => Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;

function runtimeFailure(code, { stdout = '', stderr = '', detail = null, protectedValues = [], toolErrorCode = null, httpStatus = null } = {}) {
  const error = new Error(code);
  // Keep raw streams only on the transient internal Error so callers can
  // recognize mcporter's documented non-zero exit for an MCP isError result.
  // Nothing serializes these fields; publicMcpFailureDetail exposes only the
  // bounded, redacted diagnostic below.
  error.stdout = stdout;
  error.stderr = stderr;
  error.diagnostic = diagnosticText(detail ?? (stderr || stdout), protectedValues);
  // Remote provider codes are useful causal context, but only expose a small,
  // inert identifier. The provider's free-form text stays in the redacted,
  // bounded diagnostic rather than becoming a public error classification.
  if (safeProviderCode(toolErrorCode, protectedValues)) error.toolErrorCode = toolErrorCode;
  if (safeHttpStatus(httpStatus)) error.httpStatus = httpStatus;
  return error;
}

function providerFailureDetail(result) {
  const contentText = Array.isArray(result?.content)
    ? result.content.filter((item) => item?.type === 'text' && typeof item.text === 'string').map((item) => item.text).join('\n')
    : null;
  // MCP tool failures may wrap the provider's JSON envelope in either
  // structuredContent or a text block. Only project the typed code/status;
  // never copy the envelope's details/body into public diagnostics.
  const parsedText = (() => {
    if (!contentText) return null;
    try { const value = JSON.parse(contentText); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
  })();
  const envelope = [result?.structuredContent, parsedText, result]
    .find((value) => value && typeof value === 'object' && !Array.isArray(value)
      && (value.ok === false || value.success === false || value.isError === true)
      && (typeof value.error === 'string' || (value.error && typeof value.error === 'object')));
  const error = envelope?.error ?? result?.error;
  const toolErrorCode = typeof error === 'string' ? safeProviderCode(error) : safeProviderCode(error?.code);
  const detail = envelope
    ? (typeof error === 'string' ? (toolErrorCode || null) : error?.message || toolErrorCode || null)
    : (typeof error === 'string' ? error : error?.message || contentText || null);
  return { detail, toolErrorCode, httpStatus: safeHttpStatus(envelope?.status) };
}

export function publicMcpFailureDetail(error, protectedValues = []) {
  const detail = diagnosticText(error?.diagnostic || error?.message, protectedValues);
  const toolErrorCode = safeProviderCode(error?.toolErrorCode, protectedValues);
  const httpStatus = safeHttpStatus(error?.httpStatus);
  return { ...(toolErrorCode ? { toolErrorCode } : {}), ...(httpStatus ? { httpStatus } : {}), ...(detail ? { diagnostic: detail } : {}) };
}

/** Project only the mcporter list command's structured failure, not process streams. */
export function publicMcpDiscoveryFailure(error, connection, credentials) {
  const code = publicMcpError(error);
  const failure = { ok: false, status: 400, error: code };
  if (!credentials || code !== 'mcp_runtime_failed' || typeof error?.stdout !== 'string' || error.stdout.length > 64_000) return failure;
  const { apiKey, headers = {}, environmentVariables = {} } = credentials;
  let result;
  try { result = JSON.parse(error.stdout); } catch { return failure; }
  // Discovery uses `list connection --json`; only this documented server-error
  // shape can supply UI details. Do not expose the rendered envelope or stderr.
  if (result?.mode !== 'server' || result.name !== 'connection' || !result.issue || result.status === 'ok') return failure;
  const secrets = providerErrorSecrets({ apiKey, baseUrl: connection?.baseUrl }, headers);
  const connectionValues = [...Object.values(headers || {}), ...Object.values(environmentVariables || {})].filter(value => typeof value === 'string' && value);
  const protectedValues = [...new Set([...secrets, ...connectionValues.flatMap(value => [value, encodeURIComponent(value.toWellFormed()), JSON.stringify(value).slice(1, -1)])])];
  const message = sanitizeProviderMessage(result.issue.rawMessage, protectedValues)
    || sanitizeProviderMessage(result.error, protectedValues);
  const httpStatus = safeHttpStatus(result.issue.statusCode);
  return { ...failure, ...(message ? { message } : {}), ...(httpStatus ? { httpStatus } : {}) };
}

// This environment is passed only to this connection's mcporter subprocess
// (and its inherited daemon), including the full-content launcher.
function connectionEnvironment(connection) {
  const env = { ...process.env };
  delete env.BURROW_MCP_TLS_ORIGIN;
  delete env.BURROW_MCP_DEADLINE;
  const appsPreload = new URL('./mcporter-apps-preload.mjs', import.meta.url).href;
  env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --import=${JSON.stringify(appsPreload)}`.trim();
  if (connection.transport === 'http' && connection.verifyTls === false) {
    const url = new URL(connection.baseUrl);
    if (url.protocol === 'https:') {
      env.BURROW_MCP_TLS_ORIGIN = url.origin;
      const preload = new URL('./mcporter-tls-preload.mjs', import.meta.url).href;
      env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --import=${JSON.stringify(preload)}`.trim();
    }
  }
  return env;
}

function run(command, args, { cwd, timeoutMs = DEFAULT_MCP_TIMEOUT_MS, killAfterMs = 1_000, maxStreamCaptureBytes = DEFAULT_STREAM_CAPTURE_BYTES, maxStdoutBytes = Infinity, protectedValues = [], signal = null, env = process.env } = {}) {
  signal?.throwIfAborted();
  const deadline = Math.min(Date.now() + timeoutMs, Number(env.BURROW_MCP_DEADLINE) || Infinity);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const captureLimit = Math.max(1, Number(maxStreamCaptureBytes) || DEFAULT_STREAM_CAPTURE_BYTES);
    const stdoutState = { chunks: [], originalBytes: 0, capturedBytes: 0 };
    const stderrState = { chunks: [], originalBytes: 0, capturedBytes: 0 };
    let settled = false;
    let timedOut = false;
    let stdoutExceeded = false;
    let killTimer = null;
    const killGroup = (sig) => {
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig); else child.kill(sig); }
      catch (error) { if (error?.code !== 'ESRCH') throw error; }
    };
    const terminate = () => {
      if (killTimer) return;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => { try { killGroup('SIGKILL'); } catch {} }, Math.max(1, Number(killAfterMs) || 1_000));
      killTimer.unref?.();
    };
    const onAbort = () => terminate();
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (fn) => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); clearTimeout(timer); if (!signal?.aborted && !timedOut && !stdoutExceeded) clearTimeout(killTimer); fn(); };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(1, deadline - Date.now()));
    if (signal?.aborted) onAbort();
    // stdout is protocol data, not a diagnostic tail. Preserve it in full for
    // discovery, ordinary tool JSON, and full-content results alike.
    child.stdout.on('data', (chunk) => {
      if (stdoutExceeded) return;
      if (stdoutState.originalBytes + chunk.length > maxStdoutBytes) { stdoutExceeded = true; terminate(); return; }
      stdoutState.chunks.push(chunk);
      stdoutState.originalBytes += chunk.length;
      stdoutState.capturedBytes += chunk.length;
    });
    child.stderr.on('data', (chunk) => { appendTail(stderrState, chunk, captureLimit); });
    child.once('error', (error) => finish(() => reject(signal?.aborted ? signal.reason : error)));
    child.once('close', (code) => finish(() => {
      const stdout = renderedStream(stdoutState);
      const stderr = renderedStream(stderrState);
      if (signal?.aborted) reject(signal.reason || new Error('mcp_runtime_cancelled'));
      else if (stdoutExceeded) reject(new Error('mcp_response_too_large'));
      else if (timedOut || Date.now() >= deadline) reject(runtimeFailure('mcp_runtime_timeout', { stdout, stderr, protectedValues }));
      else code === 0 ? resolve(stdout) : reject(runtimeFailure('mcp_runtime_failed', { stdout, stderr, protectedValues }));
    }));
  });
}

function configFor(connection, apiKey, environmentVariables = {}, headers = {}) {
  const customHeaders = connection.transport === 'stdio' ? {} : normalizeMcpHeaders(headers);
  if (Object.values(customHeaders).some(value => value === null)) throw new Error('mcp_header_value_required');
  const httpHeaders = { ...(apiKey && !Object.hasOwn(customHeaders, 'authorization') ? { Authorization: `Bearer ${apiKey}` } : {}), ...customHeaders };
  const lifecycle = connection.lifecycle === 'keep_alive' ? { lifecycle: 'keep-alive' } : {};
  // mcporter treats a server env map as the complete child environment rather
  // than an overlay. Preserve the service PATH so stdio providers can resolve
  // legitimate user-installed CLIs (for example, Bitwarden's `bw`), while
  // allowing a provider-specific PATH to override it deliberately.
  const childEnvironment = {
    ...(text(process.env.PATH) ? { PATH: process.env.PATH } : {}),
    ...environmentVariables,
  };
  const definition = connection.transport === 'stdio'
    ? { command: connection.command, args: Array.isArray(connection.args) ? connection.args : [], ...(Object.keys(childEnvironment).length ? { env: childEnvironment } : {}), ...lifecycle }
    : { baseUrl: connection.baseUrl, headers: httpHeaders, ...lifecycle };
  // mcporter ignores this extension, but config identity/mtime must change
  // when certificate policy changes so an old daemon cannot retain opt-out.
  // One config revision invalidates warm pre-Apps daemons using mcporter's
  // existing stale-config restart, without changing their connection identity.
  return { mcpServers: { connection: definition }, ...(connection.lifecycle === 'keep_alive' ? { burrowMcpApps: 5 } : {}), ...(connection.transport === 'http' ? { burrowTls: { verifyTls: connection.verifyTls !== false } } : {}) };
}

async function withConnectionConfig(connection, apiKey, environmentVariables, headers, operation, { runtimeRoot = null, binary = null, runCommand = run, signal = null, timeoutMs = normalizeMcpTimeout(connection.timeoutMs) } = {}) {
  signal?.throwIfAborted();
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => { const remaining = deadline - Date.now(); if (remaining <= 0) throw new Error('mcp_runtime_timeout'); return remaining; };
  const resolved = resolveMcporterRuntime({ runtimeRoot, binary });
  runtimeRoot = resolved.root; binary = resolved.binary;
  const env = connectionEnvironment(connection);
  const configRoot = path.join(runtimeRoot, 'runtime');
  await mkdir(configRoot, { recursive: true, mode: 0o700 });
  signal?.throwIfAborted();
  // Keep-alive servers are keyed by their stable config path in mcporter's
  // daemon. Ephemeral calls retain the old disposable configuration behavior.
  if (connection.lifecycle === 'keep_alive') {
    const configPath = path.join(configRoot, `mcp-${text(connection.id) || 'connection'}.json`);
    const config = JSON.stringify(configFor(connection, apiKey, environmentVariables, headers));
    // Do not touch an unchanged config: mcporter uses its mtime to decide
    // whether an existing daemon must be replaced.
    const existing = await readFile(configPath, 'utf8').catch(() => null);
    if (existing !== config) await writeFile(configPath, config, { mode: 0o600 });
    signal?.throwIfAborted();
    if (!['ready', 'unavailable'].includes(providerStates.get(providerId(connection))?.status)) await providerEvent(connection, 'starting', { runtimeRoot });
    try {
      // daemon start is idempotent in mcporter: it both verifies an existing
      // daemon and recreates one that vanished. Never advertise a keep-alive
      // provider merely because its old catalog is cached.
      signal?.throwIfAborted();
      await runCommand(binary, ['daemon', 'start', '--config', configPath], { cwd: runtimeRoot, env, signal, timeoutMs: remainingMs(), protectedValues: [apiKey, ...Object.values(environmentVariables || {}), ...Object.values(headers || {})] });
      signal?.throwIfAborted();
    } catch (error) {
      if (!signal?.aborted) await providerEvent(connection, 'unavailable', { runtimeRoot, error });
      throw error;
    }
    try {
      signal?.throwIfAborted();
      const result = await operation(configPath, { binary, runtimeRoot, env: { ...env, BURROW_MCP_DEADLINE: String(deadline) }, remainingMs });
      await providerEvent(connection, 'ready', { runtimeRoot });
      return result;
    } catch (error) {
      // Typed negative application results also prove the provider answered.
      const answered = ['mcp_tool_failed','mcp_resource_invalid'].includes(publicMcpError(error));
      if (!signal?.aborted) await providerEvent(connection, answered ? 'ready' : 'unavailable', { runtimeRoot, ...(answered ? {} : { error }) });
      throw error;
    }
  }
  signal?.throwIfAborted();
  const temporary = await mkdtemp(path.join(configRoot, 'mcp-'));
  const configPath = path.join(temporary, 'mcporter.json');
  try { signal?.throwIfAborted(); await writeFile(configPath, JSON.stringify(configFor(connection, apiKey, environmentVariables, headers)), { mode: 0o600 }); signal?.throwIfAborted(); return await operation(configPath, { binary, runtimeRoot, env: { ...env, BURROW_MCP_DEADLINE: String(deadline) }, remainingMs }); } finally { await rm(temporary, { recursive: true, force: true }); }
}

export async function stopPersistentMcpConnection(connection, { apiKey, environmentVariables = {}, headers = {}, binary = null, runtimeRoot = null, runCommand = run } = {}) {
  if (connection?.lifecycle !== 'keep_alive') return false;
  ({ root: runtimeRoot, binary } = resolveMcporterRuntime({ runtimeRoot, binary }));
  const configPath = path.join(runtimeRoot, 'runtime', `mcp-${text(connection.id) || 'connection'}.json`);
  // A keep-alive connection does not materialize its config or daemon until
  // first use. Disabling or deleting one that was never used is already stopped.
  const configExists = await readFile(configPath).then(() => true).catch((error) => {
    if (error?.code === 'ENOENT') return false;
    throw error;
  });
  if (!configExists) return true;
  try {
    await runCommand(binary, ['daemon', 'stop', '--config', configPath], { cwd: runtimeRoot, env: connectionEnvironment(connection), timeoutMs: normalizeMcpTimeout(connection.timeoutMs), protectedValues: [apiKey, ...Object.values(environmentVariables || {}), ...Object.values(headers || {})] });
    await providerEvent(connection, 'stopped', { runtimeRoot });
  } catch (error) {
    await providerEvent(connection, 'unavailable', { runtimeRoot, error });
    throw error;
  }
  await rm(configPath, { force: true });
  return true;
}

export async function reconcilePersistentMcpConnection(previous, next, { previousApiKey, nextApiKey, previousEnvironmentVariables = {}, nextEnvironmentVariables = {}, previousHeaders = {}, nextHeaders = {}, binary = null, runtimeRoot = null, runCommand = run } = {}) {
  if (previous?.lifecycle !== 'keep_alive') return false;
  const changed = !next || !next.enabled || next.lifecycle !== 'keep_alive' || JSON.stringify(configFor(previous, previousApiKey, previousEnvironmentVariables, previousHeaders)) !== JSON.stringify(configFor(next, nextApiKey, nextEnvironmentVariables, nextHeaders));
  if (!changed) return false;
  return stopPersistentMcpConnection(previous, { apiKey: previousApiKey, environmentVariables: previousEnvironmentVariables, headers: previousHeaders, binary, runtimeRoot, runCommand });
}

export async function ensureMcpProvider(connection, { apiKey, environmentVariables = {}, headers = {}, binary = null, runtimeRoot = null, runCommand = run } = {}) {
  if (!connection?.enabled) throw new Error('mcp_connection_disabled');
  if (!['http', 'stdio'].includes(connection.transport)) throw new Error('mcp_transport_invalid');
  if (connection.lifecycle !== 'keep_alive') return mcpProviderState(connection);
  await withConnectionConfig(connection, apiKey, environmentVariables, headers, async () => null, { runtimeRoot, binary, runCommand });
  return mcpProviderState(connection);
}

export async function discoverMcpTools(connection, { signal = null, apiKey, environmentVariables = {}, headers = {}, binary = null, runtimeRoot = null, runCommand = run } = {}) {
  if (!connection?.enabled) throw new Error('mcp_connection_disabled');
  if (!['http', 'stdio'].includes(connection.transport)) throw new Error('mcp_transport_invalid');
  try {
    return await withConnectionConfig(connection, apiKey, environmentVariables, headers, async (configPath, runtime) => {
      const output = await runCommand(runtime.binary, ['list', 'connection', '--config', configPath, '--json', '--timeout', String(runtime.remainingMs())], { cwd: runtime.runtimeRoot, env: runtime.env, signal, timeoutMs: runtime.remainingMs(), protectedValues: [apiKey, ...Object.values(environmentVariables || {}), ...Object.values(headers || {})] });
      const parsed = JSON.parse(output);
      if (parsed?.status !== 'ok' || !Array.isArray(parsed.tools)) throw new Error('mcp_discovery_invalid_response');
      return normalizeMcpTools(parsed.tools.map(tool => { if (typeof tool === 'string') return tool; const catalogTool = { ...tool }; delete catalogTool.timeoutMs; return catalogTool; }), { credentials: mcpConnectionValues({ ...connection, apiKey, headers, environmentVariables }) });
    }, { runtimeRoot, binary, runCommand, signal });
  } catch (error) { if (error instanceof SyntaxError) throw new Error('mcp_discovery_invalid_response'); throw error; }
}

export async function invokeMcpTool(connection, { apiKey, environmentVariables = {}, headers = {}, toolName, arguments: toolArguments = {}, preserveContentResults = false, binary = null, runtimeRoot = null, runCommand = run, signal = null, maxStdoutBytes = Infinity } = {}) {
  signal?.throwIfAborted();
  if (!connection?.enabled) throw new Error('mcp_connection_disabled');
  if (!['http', 'stdio'].includes(connection.transport)) throw new Error('mcp_transport_invalid');
  if (!text(toolName)) throw new Error('mcp_tool_name_invalid');
  return withConnectionConfig(connection, apiKey, environmentVariables, headers, async (configPath, runtime) => {
    let output;
    let launcherFailure = null;
    try {
      const timeoutMs = runtime.remainingMs();
      const command = preserveContentResults ? process.execPath : runtime.binary;
      const args = preserveContentResults
        ? [fileURLToPath(new URL('./mcporter-content-launcher.mjs', import.meta.url)), runtime.binary, configPath, toolName, JSON.stringify(toolArguments), connection.lifecycle || 'ephemeral', 'tools/call', String(timeoutMs)]
        : ['call', `connection.${toolName}`, '--config', configPath, '--args', JSON.stringify(toolArguments), '--output', 'json', '--timeout', String(timeoutMs)];
      signal?.throwIfAborted();
      output = await runCommand(command, args, { cwd: runtime.runtimeRoot, env: runtime.env, signal, timeoutMs: runtime.remainingMs(), maxStdoutBytes, protectedValues: [apiKey, ...Object.values(environmentVariables || {}), ...Object.values(headers || {})] });
    } catch (error) {
      // mcporter deliberately exits non-zero for a valid MCP `{ isError:
      // true }` result, while writing that result to stdout. Parse it before
      // treating the process exit as a launcher/runtime failure.
      if (String(error?.message || error) !== 'mcp_runtime_failed' || typeof error?.stdout !== 'string') throw error;
      launcherFailure = error;
      output = error.stdout;
    }
    signal?.throwIfAborted();
    // A transport that supplies a diagnostic tail must never expose a partial
    // protocol response (which may contain raw image bytes) as successful text.
    // Our runner preserves stdout in full; this also protects injected runners.
    if (/^\[\d+ earlier bytes omitted\]\r?\n/.test(output)) throw new Error('mcp_response_too_large');
    try {
      const parsed = JSON.parse(output);
      const structuredFailure = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed.isError === true || parsed.error || parsed.ok === false || parsed.success === false);
      if (launcherFailure && !structuredFailure) throw launcherFailure;
      if (preserveContentResults && Array.isArray(parsed?.content) && (parsed.isError === true || !structuredFailure)) return parsed;
      if (structuredFailure) {
        const providerFailure = providerFailureDetail(parsed);
        throw runtimeFailure('mcp_tool_failed', { stdout: boundedJson(parsed), protectedValues: [apiKey, ...Object.values(environmentVariables || {}), ...Object.values(headers || {})], toolErrorCode: providerFailure.toolErrorCode, httpStatus: providerFailure.httpStatus, detail: providerFailure.detail });
      }
      return parsed;
    } catch (error) {
      if (launcherFailure && String(error?.message || error) !== 'mcp_tool_failed') throw launcherFailure;
      if (String(error?.message || error) === 'mcp_tool_failed') throw error;
      return output.trim();
    }
  }, { runtimeRoot, binary, runCommand, signal, timeoutMs: normalizeMcpTimeout(connection.tools?.find(tool => tool.name === toolName)?.timeoutMs, normalizeMcpTimeout(connection.timeoutMs)) });
}

// Resource identifiers are passed as MCP data to the configured connection,
// never interpreted as HTTP destinations or used to select another provider.
export async function readMcpResource(connection, { uri, apiKey, environmentVariables = {}, headers = {}, binary = null, runtimeRoot = null, runCommand = run, signal = null } = {}) {
  signal?.throwIfAborted();
  if (!connection?.enabled) throw new Error('mcp_connection_disabled');
  if (!['http', 'stdio'].includes(connection.transport)) throw new Error('mcp_transport_invalid');
  if (typeof uri !== 'string' || !uri) throw new Error('mcp_resource_invalid');
  return withConnectionConfig(connection, apiKey, environmentVariables, headers, async (configPath, runtime) => {
    const output = await runCommand(process.execPath, [fileURLToPath(new URL('./mcporter-content-launcher.mjs', import.meta.url)), runtime.binary, configPath, uri, '{}', connection.lifecycle || 'ephemeral', 'resources/read', String(runtime.remainingMs())], {
      cwd: runtime.runtimeRoot, env: runtime.env, signal, timeoutMs: runtime.remainingMs(), maxStdoutBytes: 8 * 1024 * 1024,
      protectedValues: [apiKey, ...Object.values(environmentVariables || {}), ...Object.values(headers || {})],
    });
    signal?.throwIfAborted();
    let result;
    try { result = JSON.parse(output); } catch { throw new Error('mcp_resource_invalid'); }
    if (!Array.isArray(result?.contents)) throw new Error('mcp_resource_invalid');
    return result;
  }, { runtimeRoot, binary, runCommand, signal });
}

export async function diagnoseMcpConnection(connection, { apiKey, environmentVariables = {}, headers = {}, toolName = null, arguments: toolArguments = {}, binary = null, runtimeRoot = null, runCommand = run } = {}) {
  try {
    if (toolName) {
      await invokeMcpTool(connection, { apiKey, environmentVariables, headers, toolName, arguments: toolArguments, binary, runtimeRoot, runCommand });
      return { ok: true, diagnostic: null };
    }
    const tools = await discoverMcpTools(connection, { apiKey, environmentVariables, headers, binary, runtimeRoot, runCommand });
    return { ok: true, diagnostic: null, toolCount: tools.length };
  } catch (error) {
    return { ok: false, error: publicMcpError(error, toolName ? 'mcp_tool_failed' : 'mcp_runtime_failed'), ...publicMcpFailureDetail(error, [apiKey, ...Object.values(environmentVariables || {}), ...Object.values(headers || {})]) };
  }
}

export const __test__ = { appendTail, renderedStream, run, configFor, connectionEnvironment, resolveMcporterRuntime, diagnosticText, providerStates, defaultStreamCaptureBytes: DEFAULT_STREAM_CAPTURE_BYTES };
