import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';

export const antigravityModelSlug = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
export const antigravityError = code => Object.assign(new Error(code), { code });
export const antigravityProfileKey = (...identity) => createHash('sha256').update(JSON.stringify(identity)).digest('hex');
const filename = 'antigravity-oauth-token';
export const MAX_ANTIGRAVITY_CREDENTIAL_BYTES = 64 * 1024;
const privateOwner = stat => (!process.getuid || stat.uid === process.getuid()) && !(stat.mode & 0o077);
export async function privateDirectory(dir) {
  await fs.mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || !privateOwner(stat)) throw antigravityError('antigravity_profile_permissions_invalid');
  return dir;
}

export function parseAntigravityCredential(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_ANTIGRAVITY_CREDENTIAL_BYTES) throw antigravityError('antigravity_credential_invalid');
  let value;
  try { value = JSON.parse(raw); } catch { throw antigravityError('antigravity_credential_invalid'); }
  const token = value?.token;
  if (!['access_token', 'refresh_token', 'token_type'].every(key => typeof token?.[key] === 'string' && token[key])
      || !Number.isFinite(Date.parse(token.expiry)) || !Number.isFinite(token.expires_in)
      || typeof value.auth_method !== 'string' || !value.auth_method) throw antigravityError('antigravity_credential_invalid');
  return value;
}

function credentialDir(profile) { return path.join(profile.cwd, '.gemini', 'antigravity-cli'); }
export async function readAntigravityCredential(profile) {
  const dir = credentialDir(profile);
  for (const part of [path.dirname(dir), dir]) {
    const stat = await fs.lstat(part);
    if (!stat.isDirectory() || !privateOwner(stat)) throw antigravityError('antigravity_profile_permissions_invalid');
  }
  const handle = await fs.open(path.join(dir, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !privateOwner(stat) || stat.size > MAX_ANTIGRAVITY_CREDENTIAL_BYTES) throw antigravityError('antigravity_profile_permissions_invalid');
    const raw = await handle.readFile('utf8');
    parseAntigravityCredential(raw);
    return raw;
  } finally { await handle.close(); }
}

const runningProfiles = new Set();
export async function stageAntigravityCredential(profile, credential) {
  parseAntigravityCredential(credential);
  if (runningProfiles.has(profile.cwd)) throw antigravityError('antigravity_profile_in_use');
  runningProfiles.add(profile.cwd);
  const dir = credentialDir(profile);
  const file = path.join(dir, filename);
  const staged = path.join(dir, `.${filename}-${randomUUID()}`);
  try {
    await privateDirectory(path.dirname(dir));
    await privateDirectory(dir);
    await fs.writeFile(staged, credential, { flag: 'wx', mode: 0o600 });
    try { await fs.rename(staged, file); }
    finally { await fs.rm(staged, { force: true }); }
  } catch (error) {
    runningProfiles.delete(profile.cwd);
    throw error;
  }
  return async () => {
    try { await fs.rm(file, { force: true }); }
    finally { runningProfiles.delete(profile.cwd); }
  };
}
