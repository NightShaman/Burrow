import { createOperatorOperations } from './mod-operator-operations.mjs';
import { boundaryFailure, boundaryDiagnostic } from './diagnostic-boundary.mjs';
import { operationalEvent, infrastructureErrorCode, operationalId } from './operational-log.mjs';
import { knownExecutionProvider } from './execution-provider-policy.mjs';
import { approveOperatorExecutionProvider, executionProviderEligibility, isOperatorModAction } from './execution-provider-approval.mjs';
import { coreApiCaller } from './core-api-dispatch.mjs';
import crypto, { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { discoverMods, parseCoreRelease, parseModManifest, MOD_DATA_DIRECTORY } from './mod-runtime.mjs';
import { releaseVersion } from './release-version.mjs';
import { settingsKeyFromEnvironment } from './settings-key.mjs';
import { isSecretReference } from './secret-references.mjs';

const execFileAsync = promisify(execFile);
const MOD_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VERSION = /^v?(\d{4}\.\d{2}\.\d{2}(?:\.\d+)?|\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;
const GIT_TIMEOUT_MS = 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_SOURCE_REFRESH = Object.freeze({ enabled: true, intervalMs: 21_600_000, staleMs: 900_000, concurrency: 4, maxBackoffMs: 86_400_000 });
const DEFAULT_ARCHIVE_RESOURCES = Object.freeze({ reserveBytes: 256 * 1024 * 1024, checkIntervalMs: 25 });

function positiveTimerMs(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) throw Object.assign(new Error(`mod_source_refresh_${field}_invalid`), { statusCode: 400 });
  return value;
}
export function validateModSourceRefreshConfig(value, { partial = false, base = DEFAULT_SOURCE_REFRESH } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('mod_source_refresh_config_invalid'), { statusCode: 400 });
  const allowed = new Set(['enabled', 'intervalMs', 'staleMs', 'concurrency', 'maxBackoffMs']);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw Object.assign(new Error('mod_source_refresh_config_invalid'), { statusCode: 400 });
  if (!partial && !Object.hasOwn(value, 'enabled')) throw Object.assign(new Error('mod_source_refresh_enabled_invalid'), { statusCode: 400 });
  if (!partial && !Object.hasOwn(value, 'intervalMs')) throw Object.assign(new Error('mod_source_refresh_intervalMs_invalid'), { statusCode: 400 });
  if (!partial && !Object.hasOwn(value, 'staleMs')) throw Object.assign(new Error('mod_source_refresh_staleMs_invalid'), { statusCode: 400 });
  const output = { ...base };
  if (Object.hasOwn(value, 'enabled')) { if (typeof value.enabled !== 'boolean') throw Object.assign(new Error('mod_source_refresh_enabled_invalid'), { statusCode: 400 }); output.enabled = value.enabled; }
  if (Object.hasOwn(value, 'intervalMs')) output.intervalMs = positiveTimerMs(value.intervalMs, 'intervalMs');
  if (Object.hasOwn(value, 'staleMs')) output.staleMs = positiveTimerMs(value.staleMs, 'staleMs');
  if (Object.hasOwn(value, 'concurrency')) { if (!Number.isSafeInteger(value.concurrency) || value.concurrency < 1) throw Object.assign(new Error('mod_source_refresh_concurrency_invalid'), { statusCode: 400 }); output.concurrency = value.concurrency; }
  if (Object.hasOwn(value, 'maxBackoffMs')) output.maxBackoffMs = positiveTimerMs(value.maxBackoffMs, 'maxBackoffMs');
  return output;
}

function now() { return new Date().toISOString(); }
function sourceId(url) { return crypto.createHash('sha256').update(url).digest('hex').slice(0, 24); }
// Source claims are discovery hints, not ownership. Only a successful install
// establishes provenance. An existing package without provenance is never
// adopted just because one of its claimants is currently the only one left.
const SOURCE_CONFLICT = 'mod_source_conflict';
const SOURCE_UNBOUND = 'mod_source_unbound';
const SOURCE_BINDING_UNAVAILABLE = 'mod_source_binding_unavailable';
function resolveModSource(id, record, claims, sourcesById, hasPackage = false) {
  const bound = record?.source_id ? sourcesById.get(record.source_id) : null;
  const competing = bound ? claims.some(row => row.id !== bound.id) : claims.length > 1;
  const sourceConflict = competing
    ? { code: SOURCE_CONFLICT, sourceIds: claims.map(row => row.id).sort() } : undefined;
  if (record?.source_id) {
    return bound?.mod_id === id ? { source: bound, sourceConflict }
      : { sourceConflict, reason: SOURCE_BINDING_UNAVAILABLE };
  }
  if (sourceConflict) return { sourceConflict, reason: SOURCE_CONFLICT };
  if (record || (hasPackage && claims.length)) return { reason: SOURCE_UNBOUND };
  return { source: claims[0] };
}
function sourceLookup(sources) {
  const byId = new Map(); const claims = new Map();
  for (const row of sources) {
    byId.set(row.id, row);
    if (!row.mod_id) continue;
    if (!claims.has(row.mod_id)) claims.set(row.mod_id, []);
    claims.get(row.mod_id).push(row);
  }
  return { byId, claims };
}
function modSourceError(reason) {
  return Object.assign(new Error(reason), { statusCode: 409 });
}
function normalizeVersion(value) { const text = String(value || '').trim(); return text.startsWith('v') ? text.slice(1) : text; }
function versionParts(value) {
  const text = normalizeVersion(value);
  const calendar = text.match(/^(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d+))?$/);
  if (calendar) return { core: calendar.slice(1, 4).map(BigInt).concat(BigInt(calendar[4] || 0)), pre: null };
  const match = text.match(/^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) throw new Error('mod_version_unavailable');
  return { core: match[1].split('.').map(BigInt), pre: match[2]?.split('.') || null };
}
function compareVersions(a, b) {
  const aa = versionParts(a); const bb = versionParts(b);
  for (let i = 0; i < Math.max(aa.core.length, bb.core.length); i += 1) {
    const difference = (aa.core[i] || 0n) - (bb.core[i] || 0n);
    if (difference) return difference > 0n ? 1 : -1;
  }
  if (!aa.pre || !bb.pre) return aa.pre ? -1 : bb.pre ? 1 : 0;
  for (let i = 0; i < Math.max(aa.pre.length, bb.pre.length); i += 1) {
    const left = aa.pre[i]; const right = bb.pre[i];
    if (left === right) continue;
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const ln = /^\d+$/.test(left); const rn = /^\d+$/.test(right);
    if (ln && rn) { const diff = BigInt(left) - BigInt(right); if (diff) return diff > 0n ? 1 : -1; }
    else if (ln !== rn) return ln ? -1 : 1;
    else return left < right ? -1 : 1;
  }
  return 0;
}
function newerVersion(candidate, installed) {
  return Boolean(candidate && installed && VERSION.test(candidate) && VERSION.test(installed) && compareVersions(candidate, installed) > 0);
}
function autoUpdateError(error) {
  const code = String(error?.message || 'mod_auto_update_failed');
  if (code.startsWith('system_mod_capability_unsupported:')) return 'mod_auto_update_core_incompatible';
  if (code === 'secret_reference_provider_unavailable') return code;
  const manifestCode = code.split(':')[0];
  return /^mod_[a-z0-9_]{1,72}$/.test(manifestCode) ? manifestCode : infrastructureErrorCode(error, 'mod_auto_update_failed');
}
function coreVersionSatisfied(minimum) {
  const current = parseCoreRelease(releaseVersion);
  const required = parseCoreRelease(minimum);
  if (!current || !required) return false;
  for (let index = 0; index < 4; index += 1) {
    if (current[index] !== required[index]) return current[index] > required[index];
  }
  return true;
}

export function normalizeModSourceUrl(value) {
  const input = String(value || '').trim();
  if (!input || /[\r\n\0]/.test(input)) throw new Error('mod_source_url_invalid');
  const scp = input.match(/^([A-Za-z0-9_.-]+)@([A-Za-z0-9.-]+):(.+)$/);
  if (scp) {
    const repo = scp[3].replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
    if (!repo || repo.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('mod_source_repository_invalid');
    return `${scp[1]}@${scp[2]}:${repo}.git`;
  }
  let parsed;
  try { parsed = new URL(input); } catch { throw new Error('mod_source_url_invalid'); }
  if (!['http:', 'https:', 'ssh:'].includes(parsed.protocol)) throw new Error('mod_source_protocol_unsupported');
  if (!parsed.hostname || parsed.search || parsed.hash) throw new Error('mod_source_repository_invalid');
  if (parsed.password || (parsed.username && parsed.protocol !== 'ssh:')) throw new Error('mod_source_embedded_credentials_forbidden');
  const pathname = parsed.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!pathname || pathname.split('/').some((part) => part === '..')) throw new Error('mod_source_repository_invalid');
  parsed.pathname = `${pathname}.git`;
  return parsed.toString().replace(/\/$/, '');
}

function credentialInput(value = {}) {
  if (!value || typeof value !== 'object') return null;
  const username = String(value.username || (value.token ? 'oauth2' : '')).trim();
  const password = String(value.password || value.token || '');
  if (!password) return null;
  return { username: username || 'oauth2', password };
}
function aad(source) { return Buffer.from(`burrow-mod-source-secret-v1|${source}`); }
function sealCredential(key, source, value) {
  const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, nonce); cipher.setAAD(aad(source));
  return { ciphertext: Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]), nonce, authTag: cipher.getAuthTag() };
}
function openCredential(key, source, row) {
  const decipher = createDecipheriv('aes-256-gcm', key, row.nonce); decipher.setAAD(aad(source)); decipher.setAuthTag(row.auth_tag);
  return JSON.parse(Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8'));
}
function safeGitError(error) {
  const text = String(error?.stderr || error?.message || error).replace(/(?:https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@');
  if (/authentication|authorization|credentials|could not read username|permission denied|access denied/i.test(text)) return 'mod_source_authentication_failed';
  if (/timed out|aborted/i.test(text)) return 'mod_source_timeout';
  return 'mod_source_git_failed';
}
async function gitContext(url, credential, { parentRoot = os.tmpdir(), resourceMonitor = null } = {}) {
  const root = await fs.mkdtemp(path.join(parentRoot, 'burrow-mod-git-'));
  let askpass = null;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: 'http:https:ssh', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10' });
  if (process.env.GIT_SSL_CAINFO) env.GIT_SSL_CAINFO = process.env.GIT_SSL_CAINFO;
  if (credential) {
    if (!url.startsWith('https://')) { await fs.rm(root, { recursive: true, force: true }); throw new Error('mod_source_credentials_require_https'); }
    askpass = path.join(root, 'askpass.sh');
    await fs.writeFile(askpass, '#!/bin/sh\ncase "$1" in *sername*) printf "%s" "$BURROW_GIT_USERNAME";; *) printf "%s" "$BURROW_GIT_PASSWORD";; esac\n', { mode: 0o700 });
    env.GIT_CONFIG_COUNT = '1'; env.GIT_CONFIG_KEY_0 = 'http.followRedirects'; env.GIT_CONFIG_VALUE_0 = 'false';
    Object.assign(env, { GIT_ASKPASS: askpass, BURROW_GIT_USERNAME: credential.username, BURROW_GIT_PASSWORD: credential.password });
  }
  const run = async (args, options = {}) => {
    const { resourceMonitor: commandMonitor = resourceMonitor, ...execOptions } = options;
    try {
      if (!commandMonitor) return await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', ...args], { cwd: root, env, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, ...execOptions });
      const initial = await fs.statfs(commandMonitor.root, { bigint: true });
      if (initial.bavail * initial.bsize < BigInt(commandMonitor.reserveBytes)) throw new Error('mod_archive_resources_exceeded');
      return await new Promise((resolve, reject) => {
        let resourcesExceeded = false;
        const child = execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', ...args], { cwd: root, env, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, ...execOptions }, (error, stdout, stderr) => error ? reject(resourcesExceeded ? new Error('mod_archive_resources_exceeded') : error) : resolve({ stdout, stderr }));
        let checking = false;
        const timer = setInterval(async () => {
          if (checking) return;
          checking = true;
          try {
            const stats = await fs.statfs(commandMonitor.root, { bigint: true });
            if (stats.bavail * stats.bsize < BigInt(commandMonitor.reserveBytes)) { resourcesExceeded = true; child.kill('SIGKILL'); }
          } catch { resourcesExceeded = true; child.kill('SIGKILL'); }
          finally { checking = false; }
        }, commandMonitor.checkIntervalMs);
        timer.unref?.(); child.once('close', () => clearInterval(timer)); child.once('error', () => clearInterval(timer));
      });
    } catch (error) { if (error?.message === 'mod_archive_resources_exceeded') throw error; throw new Error(safeGitError(error)); }
  };
  return { root, run, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}
async function prepareRepository(url, credential, { archivePath = null, archiveReserve = null } = {}) {
  const context = await gitContext(url, credential, { ...(archivePath ? { parentRoot: path.dirname(archivePath) } : {}), resourceMonitor: archiveReserve });
  try {
    const { stdout } = await context.run(['ls-remote', '--tags', '--refs', url]);
    const tags = stdout.split('\n').filter(Boolean).map((line) => { const [oid, ref] = line.split('\t'); return { oid, tag: ref?.replace('refs/tags/', '') }; }).filter(({ tag }) => VERSION.test(tag));
    if (!tags.length) throw new Error('mod_source_version_invalid');
    tags.sort((a, b) => compareVersions(a.tag, b.tag) || a.tag.localeCompare(b.tag)); const { tag, oid } = tags.at(-1); const repo = path.join(context.root, 'repository.git');
    await context.run(['init', '--bare', repo]);
    await context.run(['--git-dir', repo, 'fetch', '--depth=1', '--no-tags', url, `refs/tags/${tag}:refs/tags/${tag}`]);
    const fetched = (await context.run(['--git-dir', repo, 'rev-parse', `refs/tags/${tag}`])).stdout.trim();
    if (fetched !== oid) throw new Error('mod_source_tag_changed');
    let manifest;
    try { manifest = JSON.parse((await context.run(['--git-dir', repo, 'show', `${tag}:burrow.mod.json`], { maxBuffer: 1024 * 1024 })).stdout); }
    catch { throw new Error('mod_source_manifest_invalid'); }
    const modId = String(manifest?.id || '').trim(); const modName = String(manifest?.name || '').trim();
    if ((modId === MOD_DATA_DIRECTORY || !MOD_ID.test(modId)) || !modName) throw new Error('mod_source_manifest_invalid');
    if (manifest.version != null && (!VERSION.test(String(manifest.version)) || compareVersions(manifest.version, tag) !== 0)) throw new Error('mod_source_manifest_version_mismatch');
    if (archivePath) {
      await context.run(['--git-dir', repo, 'archive', '--format=tar.gz', `--prefix=${modId}/`, `--output=${archivePath}`, tag]);
      await fs.stat(archivePath);
    }
    return { modId, modName, latestVersion: normalizeVersion(tag), archiveUrl: `git-tag:${tag}` };
  } finally { await context.cleanup(); }
}

async function archiveSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const handle = await fs.open(filePath, 'r');
  try { for await (const chunk of handle.createReadStream()) hash.update(chunk); } finally { await handle.close(); }
  return hash.digest('hex');
}

async function validateArchiveEntries(archivePath) {
  const [{ stdout: names }, { stdout: verbose }] = await Promise.all([
    execFileAsync('tar', ['-tzf', archivePath], { maxBuffer: 8 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' }),
    execFileAsync('tar', ['--numeric-owner', '-tvzf', archivePath], { maxBuffer: 16 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' }),
  ]);
  const entries = names.split('\n').filter(Boolean);
  // Entry count is not archive capacity. Listing buffers, path/type checks and
  // available-disk admission below bound resources without rejecting tiny files.
  if (!entries.length) throw new Error('mod_archive_invalid');
  for (const entry of entries) {
    const normalized = entry.replaceAll('\\', '/');
    if (normalized.startsWith('/') || normalized.split('/').some((part) => part === '..')) throw new Error('mod_archive_path_invalid');
  }
  let expandedBytes = 0;
  for (const line of verbose.split('\n').filter(Boolean)) {
    const type = line[0];
    if (type === 'l' || type === 'h' || type === 'b' || type === 'c' || type === 'p') throw new Error('mod_archive_special_entry_invalid');
    const match = line.match(/^.\S*\s+\d+\/\d+\s+(\d+)\s+/);
    if (!match) throw new Error('mod_archive_invalid');
    expandedBytes += Number(match[1]);
    if (!Number.isSafeInteger(expandedBytes)) throw new Error('mod_archive_resources_exceeded');
  }
  return { entries: entries.length, expandedBytes };
}

async function directoryBytes(root) {
  let total = 0;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(target);
    else if (entry.isFile()) total += (await fs.stat(target)).size;
  }
  return total;
}

async function archiveBudget(stagingRoot, archivePath, policy) {
  const stats = await fs.statfs(stagingRoot, { bigint: true });
  const available = Number(stats.bavail * stats.bsize);
  await fs.stat(archivePath);
  // The compressed archive is already reflected in available space. Preserve
  // the configured reserve rather than treating compression ratio as capacity.
  return Math.max(0, available - policy.reserveBytes);
}

async function extractArchiveWithBudget(archivePath, extractRoot, budgetBytes, policy) {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes <= 0) throw new Error('mod_archive_resources_unavailable');
  await new Promise((resolve, reject) => {
    const child = spawn('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', archivePath, '-C', extractRoot], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; let exceeded = false; let checking = false;
    child.stderr.on('data', (chunk) => { if (stderr.length < 8192) stderr += chunk; });
    const timeout = setTimeout(() => { exceeded = true; child.kill('SIGKILL'); }, GIT_TIMEOUT_MS); timeout.unref?.();
    const timer = setInterval(async () => {
      if (checking || exceeded) return;
      checking = true;
      try {
        const [bytes, stats] = await Promise.all([directoryBytes(extractRoot), fs.statfs(extractRoot, { bigint: true })]);
        if (bytes > budgetBytes || stats.bavail * stats.bsize < BigInt(policy.reserveBytes)) { exceeded = true; child.kill('SIGKILL'); }
      } catch (error) { if (error?.code !== 'ENOENT') { exceeded = true; child.kill('SIGKILL'); } } finally { checking = false; }
    }, policy.checkIntervalMs);
    timer.unref?.();
    child.once('error', (error) => { clearInterval(timer); clearTimeout(timeout); reject(error); });
    child.once('close', async (code) => {
      clearInterval(timer); clearTimeout(timeout);
      try {
        if (exceeded || await directoryBytes(extractRoot) > budgetBytes) return reject(new Error('mod_archive_resources_exceeded'));
        if (code !== 0) return reject(new Error(stderr.trim() || 'mod_archive_extract_failed'));
        resolve();
      } catch (error) { reject(error); }
    });
  });
}

async function findPreparedMod(extractRoot) {
  const found = [];
  async function walk(dir, depth = 0) {
    if (depth > 5 || found.length > 1) return;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('mod_archive_symlink_invalid');
      if (entry.isFile() && entry.name === 'burrow.mod.json') found.push(dir);
      else if (entry.isDirectory()) await walk(target, depth + 1);
    }
  }
  await walk(extractRoot);
  if (found.length !== 1) throw new Error(found.length ? 'mod_archive_multiple_manifests' : 'mod_archive_manifest_missing');
  const manifest = JSON.parse(await fs.readFile(path.join(found[0], 'burrow.mod.json'), 'utf8'));
  const id = String(manifest?.id || '').trim();
  if (id === MOD_DATA_DIRECTORY || !MOD_ID.test(id)) throw new Error('mod_manifest_invalid');
  return parseModManifest(found[0], id);
}

async function syncDirectory(directoryPath) {
  const handle = await fs.open(directoryPath, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

// Persist file contents and child directory entries before committing SQL.
async function syncTree(root) {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) await syncTree(child);
    else if (entry.isFile()) {
      const handle = await fs.open(child, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    } else throw new Error('mod_tree_entry_invalid');
  }
  await syncDirectory(root);
}

async function durableJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value)}\n`); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temporary, filePath);
  const directory = await fs.open(path.dirname(filePath), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

async function removeDurably(filePath) {
  await fs.rm(filePath, { force: true });
  const directory = await fs.open(path.dirname(filePath), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

export function createModDistribution({ runtimeRoot, restart = null, onLifecycleChange = null, isLifecycleReady = () => true, logger = console, settingsKey = null, archiveResources = {}, removePath = fs.rm, renamePath = fs.rename, copyPath = fs.cp, cleanupPath = fs.rm, repositoryPreparation = prepareRepository, repositoryFactory = null, resolveSecretReference = null, autoStartPolling = true } = {}) {
  if (!runtimeRoot || typeof repositoryFactory !== 'function') throw new Error('mod_distribution_configuration_required');
  const modsRoot = path.join(runtimeRoot, 'mods');
  const archivePolicy = {
    ...DEFAULT_ARCHIVE_RESOURCES,
    ...(process.env.BURROW_MOD_ARCHIVE_RESERVE_BYTES ? { reserveBytes: Number(process.env.BURROW_MOD_ARCHIVE_RESERVE_BYTES) } : {}),
    ...archiveResources,
  };
  if (!Number.isSafeInteger(archivePolicy.reserveBytes) || archivePolicy.reserveBytes < 0 || !Number.isSafeInteger(archivePolicy.checkIntervalMs) || archivePolicy.checkIntervalMs < 1) throw new Error('mod_archive_resource_policy_invalid');
  const locks = new Set();
  let refreshPromise = null;
  let pollTimer = null;
  let closed = false;
  let failureCount = 0;
  const failedSources = new Set();
  let refreshUnavailable = false;
  let pollingUnavailable = false;
  const report = (type, fields = {}, level = 'warn') => operationalEvent(logger, type, fields, { level, component: 'mod-distribution' });
  function backgroundFailure(area, error) {
    const failed = area === 'refresh' ? refreshUnavailable : pollingUnavailable;
    if (!failed) report(`mod_source_${area}_unavailable`, { errorCode: infrastructureErrorCode(error, 'mod_source_storage_failed') });
    if (area === 'refresh') refreshUnavailable = true; else pollingUnavailable = true;
  }
  function sourceErrorCode(error) {
    const codes = ['mod_source_authentication_failed', 'mod_source_timeout', 'mod_source_git_failed', 'mod_source_manifest_invalid', 'mod_source_version_invalid', 'mod_source_manifest_version_mismatch', 'mod_source_tag_changed', 'secret_reference_provider_unavailable'];
    return codes.includes(error?.message) ? error.message : infrastructureErrorCode(error, 'mod_source_refresh_failed');
  }
  const recoveryRoot = path.join(modsRoot, '.recovery');
  async function reconcileModOperations() {
    let names;
    try { names = await fs.readdir(recoveryRoot); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for (const name of names.filter((entry) => entry.endsWith('.json'))) {
      const journalPath = path.join(recoveryRoot, name);
      const journal = JSON.parse(await fs.readFile(journalPath, 'utf8'));
      const expectedTarget = path.join(modsRoot, journal.modId || '');
      report('mod_operation_recovery_started', { modId: operationalId(journal.modId) }, 'warn');
      if (journal.operation === 'install') {
        if (journal.version !== 1 || typeof journal.operationId !== 'string' || !journal.operationId || journal.modId === MOD_DATA_DIRECTORY || !MOD_ID.test(journal.modId) || journal.target !== expectedTarget || path.dirname(journal.backup) !== modsRoot || !path.basename(journal.backup).startsWith(`${journal.modId}.backup-`)) throw new Error('mod_install_recovery_journal_invalid');
        if (journal.previousInstallation && (journal.previousInstallation.modId !== journal.modId || !Object.hasOwn(journal.previousInstallation, 'operation'))) throw new Error('mod_install_recovery_journal_invalid');
        const recoveryDb = await repositoryFactory();
        try {
          const committed = journal.phase !== 'compensating' && await recoveryDb.installationOperation(journal.modId) === journal.operationId;
          if (journal.phase === 'compensating' && journal.previousInstallation) {
            await recoveryDb.transaction(tx => tx.restoreInstallation(journal.previousInstallation, journal.operationId, journal.installationApproval));
          }
          if (committed) {
            await cleanupPath(journal.backup, { recursive: true, force: true });
          } else {
            const backupPresent = await fs.stat(journal.backup).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
            if (backupPresent || !journal.hadTarget) await cleanupPath(journal.target, { recursive: true, force: true });
            if (backupPresent) await renamePath(journal.backup, journal.target);
          }
          await syncDirectory(modsRoot);
          await onLifecycleChange?.({ modId: journal.modId, enabled: journal.enabled, installed: journal.hadTarget || committed, action: 'update' });
          await removeDurably(journalPath);
          report('mod_operation_recovered', { modId: operationalId(journal.modId), operation: 'install' }, 'info');
        } finally { await recoveryDb.close(); }
        continue;
      }
      if (journal.operation !== 'uninstall'  || (journal.modId === MOD_DATA_DIRECTORY || !MOD_ID.test(journal.modId)) || journal.target !== expectedTarget || !journal.quarantine.startsWith(`${expectedTarget}.uninstall-`) || journal.recovery !== `${journal.quarantine}.recovery`) throw new Error('mod_uninstall_recovery_journal_invalid');
      if (journal.committed) {
        await cleanupPath(journal.quarantine, { recursive: true, force: true });
        await cleanupPath(journal.recovery, { recursive: true, force: true });
        await removeDurably(journalPath);
        report('mod_operation_recovered', { modId: operationalId(journal.modId), operation: 'uninstall' }, 'info');
        continue;
      }
      const targetPresent = await fs.stat(journal.target).then(() => true, () => false);
      if (!targetPresent) {
        const preferred = journal.phase === 'journaled' ? journal.quarantine : journal.recovery;
        const fallback = preferred === journal.recovery ? journal.quarantine : journal.recovery;
        const restore = await fs.stat(preferred).then(() => preferred, () => fallback);
        await renamePath(restore, journal.target);
      }
      await cleanupPath(journal.quarantine, { recursive: true, force: true });
      await cleanupPath(journal.recovery, { recursive: true, force: true });
      const recoveryDb = await repositoryFactory();
      try {
        await recoveryDb.transaction((tx) => tx.restoreMetadata(journal));
      } finally { await recoveryDb.close(); }
      await onLifecycleChange?.({ modId: journal.modId, enabled: [true, 1].includes(journal.lifecycle?.enabled), installed: true, action: 'uninstall-recovery' });
      await syncDirectory(modsRoot);
      await removeDurably(journalPath);
      report('mod_operation_recovered', { modId: operationalId(journal.modId), operation: 'uninstall' }, 'info');
    }
    await fs.rmdir(recoveryRoot).catch((error) => { if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') throw error; });
  }
  const ready = reconcileModOperations();
  // Install a rejection observer immediately: callers still receive the same
  // rejected promise, but startup failures cannot become transient unhandled
  // rejections before the server reaches its explicit readiness await.
  void ready.catch(error => report('mod_operation_recovery_failed', { errorCode: infrastructureErrorCode(error, 'mod_operation_recovery_failed') }, 'error'));
  async function refreshSettings(db) {
    const row = await db.refreshSettings();
    try { return validateModSourceRefreshConfig(JSON.parse(row?.value_json || '{}'), { partial: true }); }
    catch (error) { throw boundaryFailure('mod_source_refresh_settings_corrupt', error, 'parse'); }
  }
  function clearPoll() { if (pollTimer) clearTimeout(pollTimer); pollTimer = null; }
  function armPoll(wait) {
    if (closed) return;
    const delay = Math.min(wait, MAX_TIMER_DELAY_MS);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (wait > MAX_TIMER_DELAY_MS) { armPoll(wait - MAX_TIMER_DELAY_MS); return; }
      void refresh().catch(() => {}).finally(() => schedulePoll()).catch(error => backgroundFailure('polling', error));
    }, delay);
    pollTimer.unref?.();
  }
  async function schedulePoll(delay = null) {
    clearPoll();
    if (closed) return;
    const db = await repositoryFactory();
    let settings;
    try { settings = await refreshSettings(db); } finally { await db.close(); }
    if (pollingUnavailable) report('mod_source_polling_restored', {}, 'info');
    pollingUnavailable = false;
    if (!settings.enabled) return;
    const multiplier = 2 ** Math.min(failureCount, 52);
    const backedOff = Math.min(settings.intervalMs * multiplier, settings.maxBackoffMs);
    const wait = delay ?? (Number.isSafeInteger(backedOff) ? backedOff : settings.maxBackoffMs);
    if (!closed) armPoll(wait);
  }
  async function sourceRefreshConfig() {
    const db = await repositoryFactory();
    try { return { ok: true, sourceRefresh: await refreshSettings(db) }; } finally { await db.close(); }
  }
  async function saveSourceRefreshConfig(value) {
    const db = await repositoryFactory();
    try {
      const config = validateModSourceRefreshConfig(value, { base: await refreshSettings(db) });
      await db.saveRefreshSettings(config, now());
      if (pollingReady) await schedulePoll();
      return { ok: true, sourceRefresh: config };
    } finally { await db.close(); }
  }
  async function sourceCredential(db, id) {
    const row = await db.sourceCredential(id);
    if (!row) return null;
    const credential = openCredential(settingsKey || settingsKeyFromEnvironment(), id, row);
    if (!isSecretReference(credential.password)) return credential;
    if (typeof resolveSecretReference !== 'function') throw new Error('secret_reference_provider_unavailable');
    return { ...credential, password: await resolveSecretReference(credential.password) };
  }
  async function refreshSource(db, row) {
    const checkedAt = now();
    try {
      const inspected = await repositoryPreparation(row.url, await sourceCredential(db, row.id));
      await db.updateSourceReady({ ...inspected, id: row.id }, checkedAt);
      if (failedSources.delete(row.id) || row.status === 'failed') report('mod_source_restored', { sourceId: operationalId(row.id) }, 'info');
      return { ...row, ...inspected, status: 'ready', error: null };
    } catch (error) {
      const message = sourceErrorCode(error);
      if (!failedSources.has(row.id)) report('mod_source_unavailable', { sourceId: operationalId(row.id), ...boundaryDiagnostic(error, 'source_refresh'), errorCode: sourceErrorCode(error) });
      failedSources.add(row.id);
      await db.updateSourceFailed(row.id, message, checkedAt);
      return { ...row, status: 'failed', error: message };
    }
  }
  async function list({ refreshStale = true } = {}) {
    await ready;
    const db = await repositoryFactory();
    try {
      const discovered = await discoverMods({ runtimeRoot, logger, createDirectory: refreshStale });
      const installed = new Map((await db.installationRows()).map((row) => [row.mod_id, row]));
      const lifecycle = new Map((await db.lifecycleRows()).map((row) => [row.mod_id, row]));
      const sources = await db.sourceRows();
      const { byId, claims } = sourceLookup(sources);
      const packages = new Map(discovered.map(mod => [mod.id, mod]));
      const mods = [];
      for (const id of new Set([...packages.keys(), ...claims.keys(), ...installed.keys()])) {
        const mod = packages.get(id); const record = installed.get(id);
        const { source, sourceConflict, reason } = resolveModSource(id, record, claims.get(id) || [], byId, Boolean(mod));
        const version = record?.version || normalizeVersion(mod?.manifest?.version || '') || undefined;
        const latestVersion = source?.latest_version || undefined;
        const canInstall = source?.status === 'ready';
        const autoUpdateAvailable = Boolean(mod && record?.source_id && canInstall);
        const autoUpdateReason = record?.auto_update_reason || (record?.auto_update_enabled && !autoUpdateAvailable ? 'mod_auto_update_source_unavailable' : null);
        // Failed discovery uses the directory ID as a placeholder, not a display name.
        mods.push({ id, name: mod?.manifest?.name ? mod.name : source?.mod_name || id, version,
          status: mod ? (mod.status === 'failed' ? 'failed' : 'installed') : 'available',
          ...(mod ? { enabled: [true, 1].includes(lifecycle.get(id)?.enabled), system: mod.manifest?.system === true, systemCapabilities: [...(mod.systemCapabilities || [])] } : {}),
          ...(record?.source_id ? { boundSourceId: record.source_id } : {}),
          source: source?.url ?? byId.get(record?.source_id)?.url, latestVersion,
          updateAvailable: canInstall && newerVersion(latestVersion, version),
          autoUpdateEnabled: [true, 1].includes(record?.auto_update_enabled), autoUpdateAvailable,
          ...(autoUpdateReason ? { autoUpdateReason } : {}),
          canInstall, ...(sourceConflict ? { sourceConflict } : {}), ...((reason || source?.error) ? { reason: reason || source.error } : {}) });
      }
      const refreshConfig = await refreshSettings(db);
      const stale = sources.some((row) => !row.last_checked_at || Date.now() - Date.parse(row.last_checked_at) >= refreshConfig.staleMs);
      if (pollingReady && refreshStale && refreshConfig.enabled && stale && !refreshPromise) queueMicrotask(() => { void refresh().catch(() => {}); });
      return { ok: true, restartRequired: false, sourceRefresh: { enabled: Boolean(refreshConfig.enabled), intervalMs: refreshConfig.intervalMs, staleMs: refreshConfig.staleMs, concurrency: refreshConfig.concurrency, maxBackoffMs: refreshConfig.maxBackoffMs, refreshing: Boolean(refreshPromise), failures: failureCount }, mods, sources: sources.map((row) => ({ id: row.id, url: row.url, modId: row.mod_id || undefined, status: row.status, credential: { configured: [true, 1].includes(row.credential_configured) }, ...(row.error ? { error: row.error } : {}), ...(row.last_checked_at ? { lastCheckedAt: row.last_checked_at } : {}) })) };
    } finally { await db.close(); }
  }
  async function addSource(urlValue, authValue = null) {
    await ready;
    const url = normalizeModSourceUrl(urlValue); const id = sourceId(url); const timestamp = now(); const auth = credentialInput(authValue); const db = await repositoryFactory();
    try {
      const row = await db.ensureSource(id, url, timestamp);
      if (auth) {
        const encrypted = sealCredential(settingsKey || settingsKeyFromEnvironment(), row.id, auth);
        await db.saveCredential(row, encrypted, timestamp);
      }

      const refreshed = await refreshSource(db, row);
      if (refreshed.status !== 'ready' || !refreshed.modId) return { ok: refreshed.status === 'ready', source: refreshed, ...(refreshed.error ? { error: refreshed.error } : {}) };
      const record = (await db.installationRows()).find(row => row.mod_id === refreshed.modId);
      const { byId, claims } = sourceLookup(await db.sourceRows());
      const { sourceConflict } = resolveModSource(refreshed.modId, record, claims.get(refreshed.modId) || [], byId);
      return { ok: true, source: refreshed, ...(sourceConflict ? { sourceConflict } : {}) };
    } finally { await db.close(); }
  }
  let refreshProgress;
  async function refresh({ observe } = {}) {
    await ready;
    if (refreshPromise) { observe?.(refreshProgress); return refreshPromise; }
    // Joiners (including a manual refresh during automatic polling) see the
    // same flight. Late workers from a failed flight cannot touch the next.
    const progress = refreshProgress = { phase: 'checking', completedSources: 0, totalSources: null, currentModId: null };
    observe?.(progress);
    refreshPromise = (async () => {
      const db = await repositoryFactory();
      let rows; let settings;
      try { rows = await db.sourceRows(); settings = await refreshSettings(db); } finally { await db.close(); }
      progress.totalSources = rows.length;
      let failed = false; let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(settings.concurrency, rows.length) }, async () => {
        while (cursor < rows.length) {
          const row = rows[cursor++]; const workerDb = await repositoryFactory();
          try { const result = await refreshSource(workerDb, row); failed ||= result.status === 'failed'; progress.completedSources++; } finally { await workerDb.close(); }
        }
      }));
      if (isLifecycleReady()) await runAutoUpdates(progress);
      Object.assign(progress, { phase: 'inventory', currentModId: null });
      failureCount = failed ? failureCount + 1 : 0;
      const result = await list();
      if (refreshUnavailable) report('mod_source_refresh_restored', {}, 'info');
      refreshUnavailable = false;
      return result;
    })();
    try { return await refreshPromise; } catch (error) { failureCount += 1; backgroundFailure('refresh', error); throw error; } finally { refreshPromise = null; }
  }
  async function removeSource(id) {
    await ready; const db = await repositoryFactory(); try { const removed = (await db.removeSource(String(id))).changes > 0; return { ok: removed, removed }; } finally { await db.close(); } }
  async function removeSourceCredential(id) {
    await ready; const db = await repositoryFactory(); try { const removed = (await db.removeCredential(String(id))).changes > 0; return { ok: true, removed }; } finally { await db.close(); } }
  async function setAutoUpdate(modId, enabled) {
    await ready;
    const id = String(modId || '').trim();
    if (id === MOD_DATA_DIRECTORY || !MOD_ID.test(id)) throw Object.assign(new Error('mod_id_invalid'), { statusCode: 400 });
    if (typeof enabled !== 'boolean') throw Object.assign(new Error('mod_auto_update_enabled_invalid'), { statusCode: 400 });
    if (locks.has(id)) throw Object.assign(new Error('mod_install_in_progress'), { statusCode: 409 });
    locks.add(id);
    let db;
    try {
      db = await repositoryFactory();
      const record = await db.installation(id);
      if (!record) throw Object.assign(new Error('mod_not_found'), { statusCode: 404 });
      if (enabled) {
        const source = record.source_id && await db.sourceById(record.source_id);
        if (!source || source.mod_id !== id || source.status !== 'ready') throw Object.assign(new Error('mod_auto_update_source_unavailable'), { statusCode: 409 });
      }
      const changed = await db.setAutoUpdate(id, enabled, record.source_id);
      if (!changed.changes) throw Object.assign(new Error('mod_auto_update_source_changed'), { statusCode: 409 });
      return { ok: true, autoUpdateEnabled: enabled };
    } finally { try { await db?.close(); } finally { locks.delete(id); } }
  }
  async function runAutoUpdates(progress) {
    progress.phase = 'updates';
    const db = await repositoryFactory();
    let candidates;
    try {
      const [installations, sources] = await Promise.all([db.installationRows(), db.sourceRows()]);
      const byId = new Map(sources.map(row => [row.id, row]));
      candidates = installations.filter(row => [true, 1].includes(row.auto_update_enabled)).map(row => ({ row, source: byId.get(row.source_id) }));
    } finally { await db.close(); }
    for (const { row, source } of candidates) {
      Object.assign(progress, { phase: 'updates', currentModId: row.mod_id });
      const reason = !source || source.mod_id !== row.mod_id || source.status !== 'ready'
        ? source?.error || 'mod_auto_update_source_unavailable'
        : !VERSION.test(source.latest_version || '') || !VERSION.test(row.version || '') ? 'mod_auto_update_version_unavailable'
          : !newerVersion(source.latest_version, row.version) ? null : undefined;
      if (reason !== undefined) {
        const reasonDb = await repositoryFactory();
        try { await reasonDb.setAutoUpdateReason(row.mod_id, row.source_id, reason); } finally { await reasonDb.close(); }
        continue;
      }
      try { await install(row.mod_id, source.latest_version, { autoSourceId: source.id, progress }); }
      catch (error) {
        const reasonDb = await repositoryFactory();
        try { await reasonDb.setAutoUpdateReason(row.mod_id, row.source_id, autoUpdateError(error)); } finally { await reasonDb.close(); }
      }
    }
  }
  async function install(modId, requestedVersion = null, { operatorInitiated = false, autoSourceId = null, progress = {} } = {}) {
    progress.phase = 'preparing';
    await ready;
    const id = String(modId || '').trim(); if ((id === MOD_DATA_DIRECTORY || !MOD_ID.test(id))) throw new Error('mod_id_invalid');
    if (locks.has(id)) throw Object.assign(new Error('mod_install_in_progress'), { statusCode: 409 });
    locks.add(id); let db = null; let scratch;
    try {
      db = await repositoryFactory();
      const target = path.join(modsRoot, id);
      const record = (await db.installationRows()).find(row => row.mod_id === id);
      const { byId, claims } = sourceLookup(await db.sourceRows());
      const hadTarget = await fs.lstat(target).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
      const { source, reason } = resolveModSource(id, record, claims.get(id) || [], byId, hadTarget);
      if (reason) throw modSourceError(reason);
      if (!source) throw new Error('mod_source_not_resolved');
      if (autoSourceId) {
        const current = await db.installation(id);
        if (!current?.auto_update_enabled || current.source_id !== autoSourceId || source.id !== autoSourceId || source.status !== 'ready' || !newerVersion(requestedVersion, current.version)) throw new Error('mod_auto_update_source_changed');
      }
      scratch = await fs.mkdtemp(path.join(runtimeRoot, `.mod-staging-${process.pid}-`));
      const archive = path.join(scratch, 'mod.tar.gz'); const extract = path.join(scratch, 'extract');
      progress.phase = 'downloading';
      const inspected = await repositoryPreparation(source.url, await sourceCredential(db, source.id), { archivePath: archive, archiveReserve: { root: scratch, reserveBytes: archivePolicy.reserveBytes, checkIntervalMs: archivePolicy.checkIntervalMs } });
      progress.phase = 'validating';
      if (inspected.modId !== id) throw new Error('mod_manifest_id_mismatch');
      const version = inspected.latestVersion;
      if (requestedVersion && compareVersions(requestedVersion, version) !== 0) throw new Error('mod_version_unavailable');
      const archiveInfo = await validateArchiveEntries(archive); await fs.mkdir(extract);
      const budget = await archiveBudget(scratch, archive, archivePolicy);
      if (archiveInfo.expandedBytes > budget) throw new Error('mod_archive_resources_exceeded');
      await extractArchiveWithBudget(archive, extract, budget, archivePolicy);
      const prepared = await findPreparedMod(extract);
      if (prepared.id !== id) throw new Error('mod_manifest_id_mismatch');
      if (prepared.manifest.minCoreVersion !== undefined && !coreVersionSatisfied(prepared.manifest.minCoreVersion)) throw new Error(autoSourceId ? 'mod_auto_update_core_incompatible' : 'mod_core_incompatible');
      if (autoSourceId) {
        const current = await db.installation(id);
        const bound = await db.sourceById(autoSourceId);
        if (!current?.auto_update_enabled || current.source_id !== autoSourceId || bound?.mod_id !== id || bound.status !== 'ready' || !newerVersion(version, current.version)) throw new Error('mod_auto_update_source_changed');
        if (prepared.manifest.restartRequired === true || restart) throw new Error('mod_auto_update_restart_required');
        const existing = (await discoverMods({ runtimeRoot, logger })).find(mod => mod.id === id);
        if (!existing) throw new Error('mod_auto_update_incompatible');
        // A failed manifest cannot establish prior privileges. Only a validated,
        // non-system replacement may repair it automatically from its bound source.
        if (existing.status === 'failed' && prepared.systemCapabilities.length) throw new Error('mod_auto_update_approval_required');
        const previousCapabilities = new Set(existing.systemCapabilities || []);
        const newCapabilities = prepared.systemCapabilities.filter(capability => !previousCapabilities.has(capability));
        if (newCapabilities.length) {
          const authority = await db.readModAuthority(id);
          if (newCapabilities.some(capability => !authority?.grants?.includes(capability))) throw new Error('mod_auto_update_approval_required');
        }
      }
      progress.phase = 'installing';
      const digest = await archiveSha256(archive);
      const wasInstalled = Boolean(record);
      const enabled = [true, 1].includes((await db.lifecycle(prepared.id))?.enabled);
      // Reject already-active work before touching the files used by the live
      // registry. transitionMod checks again after candidate activation to close
      // the race with work that starts during staging.
      if (wasInstalled && enabled) await onLifecycleChange?.({ modId: prepared.id, enabled: true, installed: true, action: 'update-preflight' });
      const backup = `${target}.backup-${crypto.randomUUID()}`;
      const targetPresent = await fs.lstat(target).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
      if (targetPresent !== hadTarget) throw Object.assign(new Error('mod_install_in_progress'), { statusCode: 409 });
      const operationId = crypto.randomUUID();
      const journalPath = path.join(recoveryRoot, `install-${id}-${operationId}.json`);
      const previousInstallation = await db.installationSnapshot?.(id, source.id);
      const journal = { ...(previousInstallation ? { previousInstallation } : {}), version: 1, operation: 'install', operationId, modId: prepared.id, target, backup, hadTarget, digest, enabled, wasInstalled };
      await durableJson(journalPath, journal);
      let metadataCommitted = false;
      const candidate = { ...prepared, systemCapabilities: prepared.manifest.systemCapabilities };
      const candidateInstallation = { source_url: source.url, version: prepared.manifest.version === version ? version : null, archive_sha256: digest };
      const executionApprovalEligible = operatorInitiated && knownExecutionProvider(prepared.id)
        && (await executionProviderEligibility(db, candidate, candidateInstallation)).eligible;
      let installationApproval = null;
      try {
        if (hadTarget) await renamePath(target, backup);
        await syncTree(prepared.root);
        await renamePath(prepared.root, target);
        const directory = await fs.open(modsRoot, 'r');
        try { await directory.sync(); } finally { await directory.close(); }
        let persisted = false;
        const persistInstallation = async (validate = () => {}) => {
          if (persisted) throw new Error('mod_installation_already_persisted');
          await db.transaction(async tx => {
            await tx.saveInstallation(source, prepared, version, digest, now(), operationId);
            if (executionApprovalEligible) installationApproval = await approveOperatorExecutionProvider(tx, candidate, { candidateInstallation });
            validate();
          });
          // COMMIT itself yields. A controller may have withdrawn after the last
          // transaction callback check; compensation restores this exact write.
          validate();
          persisted = true;
        };
        if (wasInstalled && enabled) {
          progress.phase = 'lifecycle';
          await onLifecycleChange?.({ modId: prepared.id, enabled: true, installed: true, action: 'update', updateStrategy: prepared.manifest.updateStrategy, persistInstallation });
        }
        if (!persisted) await persistInstallation();
        metadataCommitted = true;
        await cleanupPath(backup, { recursive: true, force: true });
        await removeDurably(journalPath);
      } catch (error) {
        if (metadataCommitted) throw error;
        // Persist compensation intent before undoing a committed metadata write.
        // A restart must not mistake its operation marker for update success.
        try {
          await durableJson(journalPath, { ...journal, phase: 'compensating', installationApproval });
          if (previousInstallation) await db.transaction(tx => tx.restoreInstallation(previousInstallation, operationId, installationApproval));
        } catch (recoveryError) {
          error.databaseRecoveryError = recoveryError;
          report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'databaseRecovery', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error');
        }
        if (!error.databaseRecoveryError) try {
          const backupPresent = await fs.stat(backup).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });
          if (backupPresent || !hadTarget) await cleanupPath(target, { recursive: true, force: true });
          if (backupPresent) await renamePath(backup, target);
          await syncDirectory(modsRoot);
        } catch (recoveryError) { error.filesystemRecoveryError = recoveryError; report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'filesystemRecovery', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error'); }
        if (wasInstalled && enabled && !error.filesystemRecoveryError && !error.databaseRecoveryError) {
          try { await onLifecycleChange?.({ modId: prepared.id, enabled: true, installed: true, action: 'update', updateStrategy: prepared.manifest.updateStrategy }); }
          catch (recoveryError) { error.runtimeRecoveryError = recoveryError; report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'runtimeRecovery', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error'); }
        }
        if (!error.filesystemRecoveryError && !error.runtimeRecoveryError && !error.databaseRecoveryError) await removeDurably(journalPath);
        throw error;
      }
      restart?.();
      return { ok: true, modId: prepared.id, version, archiveSha256: digest, restartRequired: Boolean(prepared.manifest.restartRequired || restart || (installationApproval && wasInstalled && enabled)) };
    } finally {
      try { await db?.close(); } finally {
        try { if (scratch) await fs.rm(scratch, { recursive: true, force: true }); } finally { locks.delete(id); }
      }
    }
  }
  async function setEnabled(modId, enabled, { operatorInitiated = false } = {}) {
    await ready;
    const id = String(modId || '').trim(); if ((id === MOD_DATA_DIRECTORY || !MOD_ID.test(id))) throw new Error('mod_id_invalid');
    if (locks.has(id)) throw Object.assign(new Error('mod_install_in_progress'), { statusCode: 409 });
    locks.add(id); let db = null;
    try {
      db = await repositoryFactory();
      const discovered = await discoverMods({ runtimeRoot, logger });
      if (!discovered.some((entry) => entry.id === id)) throw Object.assign(new Error('mod_not_found'), { statusCode: 404 });
      const timestamp = now();
      const previous = await db.previousLifecycle(id);
      let approval = null;
      let reactivate = false;
      if (enabled && operatorInitiated && knownExecutionProvider(id)) {
        await db.transaction(async tx => {
          reactivate = (await executionProviderEligibility(tx, discovered.find(entry => entry.id === id))).eligible;
          approval = await approveOperatorExecutionProvider(tx, discovered.find(entry => entry.id === id), { restoreRevoked: true });
          await tx.setLifecycle(id, enabled, timestamp);
        });
      } else await db.setLifecycle(id, enabled, timestamp);
      try { await onLifecycleChange?.({ modId: id, enabled: Boolean(enabled), installed: true, action: enabled ? 'enable' : 'disable', ...(reactivate ? { reactivate: true } : {}) }); }
      catch (error) {
        if (reactivate) {
          await db.transaction(async tx => {
            await tx.restoreLifecycle(id, previous, timestamp);
            if (approval) await tx.restoreExecutionProviderApproval(approval);
          });
          try { await onLifecycleChange?.({ modId: id, enabled: [true, 1].includes(previous?.enabled), installed: true, action: 'enable-recovery' }); }
          catch (recoveryError) { error.runtimeRecoveryError = recoveryError; report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'runtimeRecovery', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error'); }
        } else await db.restoreLifecycle(id, previous, timestamp);
        throw error;
      }
      restart?.();
      return { ok: true, modId: id, enabled: Boolean(enabled), restartRequired: Boolean(restart) };
    } finally { try { await db?.close(); } finally { locks.delete(id); } }
  }
  async function uninstall(modId) {
    await ready;
    const id = String(modId || '').trim(); if ((id === MOD_DATA_DIRECTORY || !MOD_ID.test(id))) throw new Error('mod_id_invalid');
    if (locks.has(id)) throw Object.assign(new Error('mod_install_in_progress'), { statusCode: 409 });
    locks.add(id); let db = null;
    try {
      db = await repositoryFactory();
      const discovered = await discoverMods({ runtimeRoot, logger });
      const mod = discovered.find((entry) => entry.id === id);
      if (!mod) throw Object.assign(new Error('mod_not_found'), { statusCode: 404 });
      const target = path.join(modsRoot, id); const quarantine = `${target}.uninstall-${crypto.randomUUID()}`; const recovery = `${quarantine}.recovery`;
      const metadata = await db.transaction(tx => tx.uninstallMetadata(id));
      const { installation, lifecycle } = metadata;
      const journalPath = path.join(recoveryRoot, `uninstall-${id}-${crypto.randomUUID()}.json`);
      const journal = { version: 1, operation: 'uninstall', modId: id, target, quarantine, recovery, ...metadata, phase: 'journaled', committed: false };
      await durableJson(journalPath, journal);
      await renamePath(target, quarantine);
      // Recursive removal may fail after deleting part of the tree. Preserve an
      // independent recovery copy until files, runtime registry, and DB agree.
      try {
        await copyPath(quarantine, recovery, { recursive: true, preserveTimestamps: true });
        await syncTree(recovery);
        await syncDirectory(modsRoot);
        await durableJson(journalPath, { ...journal, phase: 'prepared' });
      } catch (error) {
        try {
          await renamePath(quarantine, target);
          await cleanupPath(recovery, { recursive: true, force: true });
          await syncDirectory(modsRoot);
          await removeDurably(journalPath);
        } catch (recoveryError) { error.filesystemRecoveryError = recoveryError; report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'filesystemRecovery', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error'); }
        throw error;
      }
      let runtimeRemoved = false; let recordsDeleted = false; let committed = false;
      try {
        await onLifecycleChange?.({ modId: id, enabled: false, installed: false, action: 'uninstall' });
        runtimeRemoved = true;
        await db.transaction((tx) => tx.removeMetadata(id));
        recordsDeleted = true;
        await durableJson(journalPath, { ...journal, phase: 'removing' });
        await removePath(quarantine, { recursive: true, force: true });
        await durableJson(journalPath, { ...journal, phase: 'committed', committed: true });
        committed = true;
        await cleanupPath(recovery, { recursive: true, force: true });
        await removeDurably(journalPath);
        await fs.rmdir(recoveryRoot).catch((error) => { if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') throw error; });
      } catch (error) {
        // Once the durable committed marker exists, cleanup is retryable startup
        // work. Never resurrect files or records for an already-committed delete.
        if (committed) throw error;
        try {
          await cleanupPath(quarantine, { recursive: true, force: true });
          await renamePath(recovery, target);
          await syncDirectory(modsRoot);
        } catch (recoveryError) { error.filesystemRecoveryError = recoveryError; report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'filesystemRecovery', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error'); }
        if (recordsDeleted) {
          try { await db.transaction((tx) => tx.restoreMetadata(metadata)); }
          catch (recoveryError) { error.databaseRecoveryError = recoveryError; report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'databaseRecovery', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error'); }
        }
        if (runtimeRemoved) {
          try { await onLifecycleChange?.({ modId: id, enabled: [true, 1].includes(lifecycle?.enabled), installed: true, action: 'uninstall-recovery' }); }
          catch (recoveryError) { error.runtimeRecoveryError = recoveryError; report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'runtimeRecovery', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error'); }
        }
        if (!error.filesystemRecoveryError && !error.databaseRecoveryError && !error.runtimeRecoveryError) {
          try { await removeDurably(journalPath); } catch (recoveryError) { error.journalCleanupError = recoveryError; report('mod_operation_compensation_failed', { modId: operationalId(id), phase: 'journalCleanup', errorCode: infrastructureErrorCode(recoveryError, 'mod_operation_recovery_failed') }, 'error'); }
        }
        throw error;
      }
      restart?.();
      return { ok: true, modId: id, uninstalled: true, settingsPreserved: true, restartRequired: Boolean(restart) };
    } finally { try { await db?.close(); } finally { locks.delete(id); } }
  }
  let pollingReady = null;
  function startPolling() {
    if (closed || pollingReady) return;
    pollingReady = ready.then(() => schedulePoll());
    void pollingReady.catch(error => backgroundFailure('polling', error));
  }
  if (autoStartPolling) startPolling();
  return { ready, startPolling, list, readInventory: () => list({ refreshStale: false }), sourceRefreshConfig, saveSourceRefreshConfig, addSource, refresh, removeSource, removeSourceCredential, setAutoUpdate, install, enable: (id, options) => setEnabled(id, true, options), disable: (id) => setEnabled(id, false), uninstall, async close() { closed = true; clearPoll(); try { await ready; await pollingReady; await refreshPromise; } catch {} } };
}

export function createModManagementRoute({ getDistribution = () => null, distribution: fixedDistribution, startupStatus = () => null, readJsonBody, sendJson } = {}) {
  const operations = createOperatorOperations({
    validModId: id => typeof id === 'string' && id !== MOD_DATA_DIRECTORY && MOD_ID.test(id),
    validVersion: version => typeof version === 'string' && VERSION.test(version),
  });
  const route = async ({ req, res, url, internal } = {}) => {
    if (url.pathname !== '/api/mod-management' && !url.pathname.startsWith('/api/mod-management/')) return false;
    const distribution = fixedDistribution || getDistribution();
    if (!distribution) { sendJson(res, 503, { ok: false, error: 'mod_runtime_unavailable', startup: startupStatus() }); return true; }
    const receipt = url.pathname.match(/^\/api\/mod-management\/operations(?:\/([^/]+))?$/);
    if (receipt && (req.method === 'GET' || (!receipt[1] && req.method === 'POST'))) {
      res.setHeader('cache-control', 'private, no-store');
      const actor = coreApiCaller(req);
      const identity = actor ? ['internal', actor.ownerModId, actor.caller.agentId] : req.referenceScope;
      if (!isOperatorModAction(req, internal) || !identity) {
        sendJson(res, 403, { ok: false, error: 'operator_authentication_required' }); return true;
      }
      const scope = JSON.stringify(identity);
      const send = (status, body) => sendJson(res, status, body);
      if (req.method === 'GET') operations.read(scope, receipt[1], send);
      else operations.submit(scope, await readJsonBody(req), distribution, send);
      return true;
    }
    if (url.pathname === '/api/mod-management/secret-reference-pages' && req.method === 'GET') {
      res.setHeader('cache-control', 'private, no-store');
      const actor = coreApiCaller(req);
      const scope = actor ? ['internal', actor.ownerModId, actor.caller.agentId] : req.referenceScope;
      if (!scope || !isOperatorModAction(req, internal)) { sendJson(res, 403, { ok: false, error: 'forbidden' }); return true; }
      let body;
      try { body = await distribution.referencePage(url.searchParams, scope); }
      catch (error) {
        const status = [400, 409].includes(error?.statusCode) ? error.statusCode : 503;
        const code = status === 400 ? 'query_invalid' : status === 503 ? 'provider_unavailable'
          : error.message === 'secret_reference_provider_ambiguous' ? 'provider_ambiguous' : 'cursor_stale';
        sendJson(res, status, { ok: false, error: `secret_reference_${code}` }); return true;
      }
      sendJson(res, 200, body); return true;
    }
    if (url.pathname === '/api/mod-management' && req.method === 'GET') {
      const inventory = await distribution.list();
      sendJson(res, 200, typeof distribution.referencePage === 'function'
        ? { ...inventory, secretReferencePages: { version: 1, maxRows: 100, maxBytes: 524288 } } : inventory);
      return true;
    }
    if (url.pathname === '/api/mod-management/source-refresh' && req.method === 'GET') { sendJson(res, 200, await distribution.sourceRefreshConfig()); return true; }
    if (url.pathname === '/api/mod-management/source-refresh' && req.method === 'PUT') { const body = await readJsonBody(req); sendJson(res, 200, await distribution.saveSourceRefreshConfig(body)); return true; }
    if (url.pathname === '/api/mod-management/secret-references' && req.method === 'GET') { sendJson(res, 200, await distribution.listSecretReferences?.(url.searchParams.get('scheme') || null) || { references: [] }); return true; }
    if (url.pathname === '/api/mod-management/sources' && req.method === 'POST') { const body = await readJsonBody(req); const result = await distribution.addSource(body.url, body.auth || body.credentials || (body.token ? { token: body.token, username: body.username } : null)); sendJson(res, result.ok ? 201 : 502, result); return true; }
    if (url.pathname === '/api/mod-management/refresh' && req.method === 'POST') { sendJson(res, 200, await distribution.refresh()); return true; }
    let match = url.pathname.match(/^\/api\/mod-management\/sources\/([^/]+)\/credential$/);
    if (match && req.method === 'DELETE') { const result = await distribution.removeSourceCredential(decodeURIComponent(match[1])); sendJson(res, 200, result); return true; }
    match = url.pathname.match(/^\/api\/mod-management\/sources\/([^/]+)$/);
    if (match && req.method === 'DELETE') { const result = await distribution.removeSource(decodeURIComponent(match[1])); sendJson(res, result.ok ? 200 : 404, result); return true; }
    match = url.pathname.match(/^\/api\/mod-management\/([^/]+)\/auto-update$/);
    if (match && req.method === 'PUT') {
      if (!isOperatorModAction(req)) { sendJson(res, 403, { ok: false, error: 'operator_authentication_required' }); return true; }
      const body = await readJsonBody(req);
      sendJson(res, 200, await distribution.setAutoUpdate(decodeURIComponent(match[1]), body?.enabled));
      return true;
    }
    match = url.pathname.match(/^\/api\/mod-management\/([^/]+)\/(install|enable|disable|uninstall)$/);
    if (match && req.method === 'POST') {
      const id = decodeURIComponent(match[1]);
      let result;
      if (match[2] === 'install') {
        const body = await readJsonBody(req);
        try {
          result = await distribution.install(id, body.version || body.targetVersion, { operatorInitiated: isOperatorModAction(req) });
        } catch (error) {
          if (error?.statusCode !== 409 || ![SOURCE_CONFLICT, SOURCE_UNBOUND, SOURCE_BINDING_UNAVAILABLE].includes(error.message)) throw error;
          sendJson(res, 409, { ok: false, error: error.message });
          return true;
        }
      } else {
        result = match[2] === 'enable'
          ? await distribution.enable(id, { operatorInitiated: isOperatorModAction(req) })
          : await distribution[match[2]](id);
      }
      sendJson(res, 200, result); return true;
    }
    return false;
  };
  return Object.assign(route, { close: operations.close });
}
