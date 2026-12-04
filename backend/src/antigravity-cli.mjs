import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs, createWriteStream } from 'node:fs';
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
  const pending = install(root).finally(() => installs.delete(root));
  installs.set(root, pending);
  return pending;
}

async function install(root) {
  const dir = integrationRoot(root);
  let staging;
  let stage = 'manifest';
  try {
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await privateDirectory(dir);
    staging = await fs.mkdtemp(path.join(dir, '.install-'));
    const timeout = AbortSignal.timeout(120_000);
    const source = await fetch(`${updater}/manifests/linux_${architecture}.json`, { signal: timeout, redirect: 'error' });
    if (!source.ok) throw new Error();
    const manifest = await source.json();
    const url = new URL(manifest.url);
    if (url.origin !== artifactOrigin || !url.pathname.startsWith('/antigravity-public/antigravity-cli/') || url.username || url.password
      || !/^[a-f0-9]{128}$/i.test(manifest.sha512 || '') || !/^\d+\.\d+\.\d+$/.test(manifest.version || '')) throw new Error();
    stage = 'download';
    const file = path.join(staging, 'artifact.tar.gz');
    const response = await fetch(url, { signal: timeout, redirect: 'error' });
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
    if (!stdout.includes(manifest.version)) throw new Error();
    const destination = path.join(dir, 'agy');
    await fs.rename(binary, destination);
    return destination;
  } catch { throw antigravityError(`antigravity_cli_${stage}_failed`); }
  finally { if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {}); }
}
