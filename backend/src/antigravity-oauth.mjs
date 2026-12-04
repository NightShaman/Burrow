import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { openRemoteAntigravityLogin, remoteAntigravityStatus } from './codex-remote-process.mjs';

const unavailable = code => Object.assign(new Error(code), { code });
export async function resolveAntigravityProfile({ dataRoot, profileId = 'default', env = process.env } = {}) {
  const root = env.BURROW_RUNTIME_ROOT || env.BURROW_DATA_ROOT || dataRoot;
  if (!root || !path.isAbsolute(root) || !/^[a-z][a-z0-9-]*$/.test(profileId)) throw unavailable('antigravity_profile_invalid');
  const override = env.BURROW_ANTIGRAVITY_EXECUTABLE;
  if (override && !path.isAbsolute(override)) throw unavailable('antigravity_executable_path_invalid');
  const candidates = override ? [override] : String(env.PATH || '').split(path.delimiter).filter(path.isAbsolute).map(dir => path.join(dir, 'agy'));
  let executable;
  for (const file of candidates) {
    try { if ((await fs.stat(file)).isFile()) { await fs.access(file, constants.X_OK); executable = file; break; } } catch {}
  }
  if (!executable) throw unavailable('antigravity_executable_unavailable');
  const cwd = path.join(root, 'antigravity', profileId);
  for (const dir of [path.dirname(cwd), cwd]) {
    await fs.mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw unavailable('antigravity_profile_permissions_invalid');
  }
  // The CLI owns OAuth credentials, not the parent environment or model store.
  const keys = ['PATH','LANG','LC_ALL','LC_CTYPE','TZ','TERM','TMPDIR','SSL_CERT_FILE','SSL_CERT_DIR','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','https_proxy','http_proxy','no_proxy'];
  const childEnv = Object.fromEntries(keys.filter(key => typeof env[key] === 'string').map(key => [key, env[key]]));
  return { cwd, executable, env: { ...childEnv, HOME: cwd, XDG_CONFIG_HOME: path.join(cwd,'.config'), XDG_DATA_HOME: path.join(cwd,'.local','share'), XDG_CACHE_HOME: path.join(cwd,'.cache') } };
}

const marker = profile => path.join(profile.cwd, '.burrow-oauth-enrolled');
export const markAntigravitySignInRequired = profile => fs.rm(marker(profile), { force: true });
const rejected = (status, error) => ({ ok: false, status, error });
const enrolled = () => ({ ok: true, status: 'signed_in' });
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

export function createAntigravityOAuth({ dataRoot, resolveProfile = resolveAntigravityProfile, spawnProcess = spawn, transport, launchTimeoutMs = 15_000, loginTimeoutMs = 10 * 60_000 } = {}) {
  let active;
  let starting = false;
  const resolve = () => resolveProfile({ dataRoot });
  async function status() {
    if (transport) return transport.status();
    try {
      const profile = await resolve();
      return await fs.access(marker(profile), constants.F_OK).then(enrolled, () => ({ ok: true, status: 'not_configured' }));
    } catch (e) {
      return { ok: true, status: 'cli_unavailable', error: e?.code?.startsWith('antigravity_') ? e.code : 'antigravity_profile_unavailable' };
    }
  }
  async function start() {
    if (starting || active) return rejected(409, 'antigravity_oauth_login_in_progress');
    starting = true;
    let profile, child;
    try {
      if (transport) child = await transport.open();
      else {
        profile = await resolve();
        child = spawnProcess(profile.executable, ['acp','--login'], { cwd: profile.cwd, env: profile.env, stdio: ['pipe','pipe','pipe'] });
      }
    } catch (e) {
      return rejected(503, e?.code?.startsWith('antigravity_') ? e.code : 'antigravity_oauth_cli_failed');
    } finally { starting = false; }
    const session = { id: randomUUID(), ready: deferred(), done: deferred(), child, submitted: false, reason: null };
    active = session;
    let timer, killTimer;
    const stop = reason => {
      if (session.reason) return;
      session.reason = reason;
      session.ready.resolve(rejected(409, reason));
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 500);
      killTimer.unref();
    };
    session.stop = stop;
    const schedule = (ms, reason) => { clearTimeout(timer); timer = setTimeout(() => stop(reason), ms); timer.unref(); };
    schedule(launchTimeoutMs, 'antigravity_oauth_challenge_timeout');
    const discover = (stream) => {
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        if (session.reason || session.challenge) return;
        buffer = (buffer + chunk).slice(-32_768);
        for (const value of buffer.matchAll(/https:\/\/accounts\.google\.com\/[^\s\x1b\x07]+(?=\s|\x1b|\x07)/g)) {
          let url;
          try { url = new URL(value[0]); } catch { continue; }
          if (url.origin !== 'https://accounts.google.com' || !['/o/oauth2/auth','/o/oauth2/v2/auth'].includes(url.pathname)
              || url.searchParams.get('redirect_uri') !== 'https://antigravity.google/oauth-callback'
              || url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256'
              || !url.searchParams.get('state') || !url.searchParams.get('code_challenge')) continue;
          session.challenge = true;
          buffer = '';
          session.ready.resolve({ ok: true, id: session.id, status: 'awaiting_code', authorizationUrl: url.href });
          schedule(loginTimeoutMs, 'antigravity_oauth_login_expired');
          break;
        }
      });
      stream.on('error', () => stop('antigravity_oauth_cli_failed'));
    };
    discover(child.stdout); discover(child.stderr);
    child.stdin.on('error', () => stop('antigravity_oauth_cli_failed'));
    child.on('error', () => stop('antigravity_oauth_cli_failed'));
    child.once('close', async (code, signal) => {
      clearTimeout(timer); clearTimeout(killTimer);
      let result = rejected(409, session.reason || (session.submitted ? 'antigravity_oauth_code_rejected' : 'antigravity_oauth_challenge_unavailable'));
      if (code === 0 && !signal && !session.reason && session.submitted) {
        try {
          if (transport) {
            if ((await transport.status())?.status !== 'signed_in') throw new Error('antigravity_oauth_status_write_failed');
          } else await fs.writeFile(marker(profile), '', { flag: 'wx', mode: 0o600 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
          result = enrolled();
        }
        catch { result = rejected(500, 'antigravity_oauth_status_write_failed'); }
      }
      if (active === session) active = undefined;
      session.ready.resolve(result); session.done.resolve(result);
    });
    child.start?.();
    return session.ready.promise;
  }
  async function submit(id, input) {
    const session = active;
    if (!session || id !== session.id || session.reason || !session.challenge) return rejected(404, 'antigravity_oauth_login_not_found');
    if (session.submitted) return rejected(409, 'antigravity_oauth_code_already_submitted');
    const code = typeof input === 'string' ? input.trim() : '';
    if (!code || /[\s\0]/u.test(code)) return rejected(400, 'antigravity_oauth_code_invalid');
    if (code.includes('://')) {
      let callback;
      try { callback = new URL(code); } catch {}
      if (callback?.origin !== 'https://antigravity.google' || callback.pathname !== '/oauth-callback' || !callback.searchParams.get('code')) return rejected(400, 'antigravity_oauth_code_invalid');
    }
    session.submitted = true;
    session.child.stdin.end(`${code}\n`);
    return session.done.promise;
  }
  function cancel(id) {
    if (!active || id !== active.id) return rejected(404, 'antigravity_oauth_login_not_found');
    active.stop('antigravity_oauth_cancelled');
    return { ok: true, status: 'cancelled' };
  }
  return { status, start, submit, cancel };
}

/** Only hosts approved in the existing execution controller are selectable. */
export function createAntigravityOAuthHostRouter({ dataRoot, executionProviders } = {}) {
  const local = createAntigravityOAuth({ dataRoot });
  const remote = new Map();
  const controller = () => executionProviders?.get('node-goblin');
  const rows = async () => {
    try { return await controller()?.listHosts() || []; } catch { return []; }
  };
  async function get(targetId) {
    if (targetId === null) return local;
    if (!(await rows()).some(row => row.id === targetId)) return null;
    if (!remote.has(targetId)) remote.set(targetId, createAntigravityOAuth({ transport: {
      status: async () => {
        try { return await remoteAntigravityStatus(controller(), targetId); }
        catch { return { ok: true, status: 'cli_unavailable', error: 'antigravity_remote_transport_unavailable' }; }
      },
      open: () => openRemoteAntigravityLogin(controller(), targetId),
    } }));
    return remote.get(targetId);
  }
  const invoke = async (targetId, method, ...args) => {
    const service = await get(targetId);
    return service ? service[method](...args) : rejected(404, 'antigravity_execution_host_unavailable');
  };
  return {
    hosts: async () => ({ ok: true, hosts: (await rows()).map(({ id, name }) => ({ id, name: name || id })) }),
    status: targetId => invoke(targetId, 'status'),
    start: targetId => invoke(targetId, 'start'),
    submit: (id, code, targetId) => invoke(targetId, 'submit', id, code),
    cancel: (id, targetId) => invoke(targetId, 'cancel', id),
  };
}
