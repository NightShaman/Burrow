import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs, createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { antigravityError, privateDirectory } from './antigravity-credential.mjs';

const run = promisify(execFile);
const updater = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';
const artifactOrigin = 'https://storage.googleapis.com';
const architecture = { x64: 'amd64', arm64: 'arm64' }[process.arch];
export const supportedAntigravityPlatform = () => process.platform === 'linux' && Boolean(architecture);
const integrationRoot = root => path.join(root, 'integrations', 'antigravity');
export async function resolveAntigravityExecutable(root, env = process.env) {
  if (!supportedAntigravityPlatform()) throw antigravityError('antigravity_platform_unsupported');
  const override = env.BURROW_ANTIGRAVITY_EXECUTABLE;
  if (override && !path.isAbsolute(override)) throw antigravityError('antigravity_executable_path_invalid');
  const candidates = override ? [override] : [path.join(integrationRoot(root), 'agy'), ...String(env.PATH || '').split(path.delimiter).filter(path.isAbsolute).map(dir => path.join(dir, 'agy'))];
  for (const file of candidates) {
    try { if ((await fs.stat(file)).isFile()) { await fs.access(file, constants.X_OK); return file; } } catch {}
  }
  return null;
}

const installs = new Map();
export async function ensureAntigravityCli(root, env = process.env) {
  const existing = await resolveAntigravityExecutable(root, env);
  if (existing) return existing;
  if (env.BURROW_ANTIGRAVITY_EXECUTABLE) throw antigravityError('antigravity_executable_unavailable');
  if (installs.has(root)) return installs.get(root);
  const pending = refreshAntigravityCli(root).then(result => result.executable).finally(() => installs.delete(root));
  installs.set(root, pending);
  return pending;
}

async function binaryDigest(file) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Never execute a pre-existing (potentially restored) launcher to check its version.
// The old OAuth-only installer left no receipt; re-verify from Google once on upgrade.
async function current(binary, receipt, manifest) {
  try {
    if (!(await fs.lstat(binary)).isFile() || !(await fs.lstat(receipt)).isFile()) return false;
    await fs.access(binary, constants.X_OK);
    const saved = JSON.parse(await fs.readFile(receipt, 'utf8'));
    return saved.version === manifest.version && saved.archive === manifest.sha512 &&
      saved.arch === architecture && saved.binary === await binaryDigest(binary);
  } catch { return false; }
}

// Deployment manages only Burrow's copy. PATH and operator overrides are runtime
// selection mechanisms, never destinations for vendor updates.
export async function refreshAntigravityCli(root, { fetchImpl = fetch, onInstall } = {}) {
  if (!supportedAntigravityPlatform()) throw antigravityError('antigravity_platform_unsupported');
  const dir = integrationRoot(root);
  let staging;
  let stage = 'manifest';
  try {
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await privateDirectory(dir);
    const destination = path.join(dir, 'agy');
    const receipt = path.join(dir, 'release.json');
    const timeout = AbortSignal.timeout(120_000);
    const source = await fetchImpl(`${updater}/manifests/linux_${architecture}.json`, { signal: timeout, redirect: 'error' });
    if (!source.ok) throw new Error();
    const manifest = await source.json();
    const url = new URL(manifest.url);
    if (url.origin !== artifactOrigin || !url.pathname.startsWith('/antigravity-public/antigravity-cli/') || url.username || url.password
      || !/^[a-f0-9]{128}$/i.test(manifest.sha512 || '') || !/^\d+\.\d+\.\d+$/.test(manifest.version || '')) throw new Error();
    const result = { executable: destination, version: manifest.version };
    if (await current(destination, receipt, manifest)) return { ...result, changed: false };
    onInstall?.(manifest.version);
    stage = 'download';
    staging = await fs.mkdtemp(path.join(dir, '.install-'));
    const file = path.join(staging, 'artifact.tar.gz');
    const response = await fetchImpl(url, { signal: timeout, redirect: 'error' });
    if (!response.ok || !response.body) throw new Error();
    const hash = createHash('sha512');
    await pipeline(response.body, new Transform({ transform(chunk, _, callback) { hash.update(chunk); callback(null, chunk); } }), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal: timeout });
    stage = 'checksum';
    if (hash.digest('hex') !== manifest.sha512.toLowerCase()) throw new Error();
    stage = 'launcher';
    const binary = path.join(staging, 'agy');
    // Extract only the exact verified vendor member, without interpreting its paths or permissions.
    const tar = await fs.open(binary, 'wx', 0o700);
    try {
      const { spawn } = await import('node:child_process');
      const child = spawn('tar', ['-xOzf', file, 'antigravity'], { stdio: ['ignore', tar.fd, 'ignore'], signal: timeout });
      await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error())); });
    } finally { await tar.close(); }
    const { stdout } = await run(binary, ['--version'], { timeout: 5_000, cwd: staging, env: { HOME: staging, PATH: '/usr/bin:/bin' } });
    if (stdout.trim() !== manifest.version) throw new Error();
    const metadata = path.join(staging, 'release.json');
    await fs.writeFile(metadata, JSON.stringify({ version: manifest.version, arch: architecture,
      archive: manifest.sha512, binary: await binaryDigest(binary) }), { flag: 'wx', mode: 0o600 });
    // Publish the executable last. If interrupted between renames, the digest
    // mismatch forces repair next time and the old launcher remains usable.
    await fs.rename(metadata, receipt);
    await fs.rename(binary, destination);
    return { ...result, changed: true };
  } catch { throw antigravityError(`antigravity_cli_${stage}_failed`); }
  finally { if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {}); }
}
