import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { antigravityError as unavailable, privateDirectory, readAntigravityCredential } from './antigravity-credential.mjs';
import { ensureAntigravityCli, resolveAntigravityExecutable, supportedAntigravityPlatform } from './antigravity-cli.mjs';

export async function resolveAntigravityProfile({ dataRoot, profileId, env = process.env, provision = false } = {}) {
  const root = env.BURROW_RUNTIME_ROOT || env.BURROW_DATA_ROOT || dataRoot;
  if (!root || !path.isAbsolute(root) || !/^(?:default|[a-f0-9]{64}|login-[a-f0-9-]{36})$/.test(profileId || '')) throw unavailable('antigravity_profile_invalid');
  const executable = provision ? await ensureAntigravityCli(root, env) : await resolveAntigravityExecutable(root, env);
  if (!executable) throw unavailable('antigravity_executable_unavailable');
  const cwd = path.join(root, 'antigravity', profileId);
  for (const dir of [path.dirname(cwd), cwd]) await privateDirectory(dir);
  // Never inherit ambient auth, desktop settings or a provider API key.
  const keys = ['PATH','LANG','LC_ALL','LC_CTYPE','TZ','TERM','TMPDIR','SSL_CERT_FILE','SSL_CERT_DIR','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','https_proxy','http_proxy','no_proxy'];
  const childEnv = Object.fromEntries(keys.filter(key => typeof env[key] === 'string').map(key => [key, env[key]]));
  return { cwd, executable, env: { ...childEnv, HOME: cwd, XDG_CONFIG_HOME: path.join(cwd,'.config'), XDG_DATA_HOME: path.join(cwd,'.local','share'), XDG_CACHE_HOME: path.join(cwd,'.cache') } };
}

const rejected = (status, error) => ({ ok: false, status, error });
const enrolled = connection => ({ ok: true, status: 'signed_in', ...(connection ? { connection } : {}) });
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

export function createAntigravityOAuth({ dataRoot, credentialStore, resolveProfile = resolveAntigravityProfile, spawnProcess = spawn,
  supported = supportedAntigravityPlatform, launchTimeoutMs = 15_000, loginTimeoutMs = 10 * 60_000 } = {}) {
  let active;
  let removing = false;
  async function status() {
    if ((await credentialStore.list()).some(item => item.apiType === 'antigravity' && item.authConfigured)) return enrolled();
    if (!supported()) return { ok: true, status: 'cli_unavailable', error: 'antigravity_platform_unsupported' };
    return { ok: true, status: 'not_configured' };
  }
  async function remove() {
    if (active || removing) return rejected(409, 'antigravity_oauth_login_in_progress');
    removing = true;
    try {
      await credentialStore.removeLegacyAntigravityConnection();
      return { ok: true, status: 'not_configured' };
    } catch { return rejected(500, 'antigravity_oauth_status_write_failed'); }
    finally { removing = false; }
  }
  async function start(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return rejected(400, 'antigravity_oauth_target_invalid');
    if (removing) return rejected(409, 'antigravity_oauth_login_in_progress');
    const connectionId = typeof input?.connectionId === 'string' ? input.connectionId.trim() : '';
    const provider = typeof input?.provider === 'string' ? input.provider.trim() : '';
    if ((Object.hasOwn(input, 'provider') && !provider) || (Object.hasOwn(input, 'connectionId') && !connectionId)) return rejected(400, 'antigravity_oauth_target_invalid');
    if (connectionId && provider) return rejected(400, 'antigravity_oauth_target_conflict');
    const legacy = !connectionId && !provider;
    const target = legacy ? { legacy } : connectionId ? { connectionId } : { provider };
    const targetKey = JSON.stringify(target);
    if (active) {
      // Only retries of the same connection may recover a challenge.
      if (active.targetKey !== targetKey || active.reason || active.submitted || active.phase === 'settled') return rejected(409, 'antigravity_oauth_login_in_progress');
      return active.ready.promise;
    }
    const session = { id: randomUUID(), targetKey, ready: deferred(), done: deferred(), submitted: false, childClosed: false, phase: 'starting', reason: null };
    active = session;
    let profile, child;
    try {
      if (legacy) target.connectionId = await credentialStore.legacyAntigravityConnectionId();
      if (connectionId && (await credentialStore.get(connectionId))?.apiType !== 'antigravity') throw unavailable('antigravity_oauth_connection_not_found');
      profile = await resolveProfile({ dataRoot, profileId: `login-${session.id}`, provision: true });
      // agy creates its own directories with ordinary default modes. Set a
      // private umask in the login child, not in the shared Burrow process.
      child = spawnProcess('/bin/sh', ['-c', 'umask 077; exec "$@"', 'antigravity-login', profile.executable, 'acp', '--login'], { cwd: profile.cwd, env: profile.env, stdio: ['pipe','pipe','pipe'] });
    } catch (e) {
      if (profile) await fs.rm(profile.cwd, { recursive: true, force: true }).catch(() => {});
      active = undefined;
      const code = e?.code;
      const result = rejected(code === 'antigravity_oauth_connection_not_found' ? 404 : 503, typeof code === 'string' && code.startsWith('antigravity_') ? code : 'antigravity_oauth_cli_failed');
      session.ready.resolve(result);
      return result;
    }
    session.child = child;
    session.phase = 'pending';
    let timer, killTimer;
    const stop = reason => {
      if (session.reason || session.phase !== 'pending') return;
      session.reason = reason;
      session.ready.resolve(rejected(409, reason));
      if (session.childClosed) return;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 500);
      killTimer.unref();
    };
    session.stop = stop;
    const schedule = (ms, reason) => { clearTimeout(timer); timer = setTimeout(() => stop(reason), ms); timer.unref(); };
    schedule(launchTimeoutMs, 'antigravity_oauth_challenge_timeout');
    let invalidGrant = false;
    const discover = (stream) => {
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        if (session.reason) return;
        buffer = (buffer + chunk).slice(-32_768);
        if (session.submitted) {
          // Keep only a known classification, never pass through vendor output.
          invalidGrant ||= buffer.includes('token exchange failed: oauth2: "invalid_grant"');
        }
        if (session.challenge) return;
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
      session.childClosed = true;
      clearTimeout(timer); clearTimeout(killTimer);
      let result = session.reason ? rejected(409, session.reason) : session.submitted
        ? (invalidGrant ? rejected(409, 'antigravity_oauth_code_rejected') : rejected(502, 'antigravity_oauth_cli_failed'))
        : rejected(409, 'antigravity_oauth_challenge_unavailable');
      if (code === 0 && !signal && !session.reason && session.submitted) {
        try {
          const credential = await readAntigravityCredential(profile).catch(() => null);
          if (!credential) throw unavailable('antigravity_oauth_credential_unreadable');
          // The exact target owns the commit. Once claimed, cancel can no longer win.
          if (!session.reason) {
            session.phase = 'committing';
            let connection = await credentialStore.saveAntigravityConnection(target, credential);
            result = enrolled(connection);
            // Discover under this connection's credential, not the operator's host.
            // An unavailable catalog must not undo otherwise successful authorization.
            try {
              await credentialStore.discoverModels({ id: connection.id, signal: AbortSignal.timeout(12_000) });
              connection = await credentialStore.get(connection.id);
              if (connection) result = enrolled(connection);
            } catch { /* The normal Discover action can retry. */ }
          }
        } catch (error) {
          const reason = error?.code ?? error?.message;
          if (['antigravity_oauth_account_mismatch', 'provider_label_duplicate', 'antigravity_oauth_connection_not_found', 'antigravity_oauth_legacy_connection_changed'].includes(reason)) result = rejected(409, reason);
          else result = rejected(500, reason === 'antigravity_oauth_credential_unreadable' ? reason : 'antigravity_oauth_status_write_failed');
        }
      }
      if (session.reason) result = rejected(409, session.reason);
      session.phase = 'settled';
      await fs.rm(profile.cwd, { recursive: true, force: true }).catch(() => {});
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
  async function cancel(id) {
    const session = active;
    if (!session || id !== session.id || session.phase === 'starting') return rejected(404, 'antigravity_oauth_login_not_found');
    if (session.phase === 'committing') return rejected(409, 'antigravity_oauth_login_committing');
    session.stop('antigravity_oauth_cancelled');
    // Do not tell a client it can restart while the cancelled attempt still owns the profile.
    await session.done.promise;
    if (session.reason !== 'antigravity_oauth_cancelled') return rejected(404, 'antigravity_oauth_login_not_found');
    return { ok: true, status: 'cancelled' };
  }
  return { status, start, submit, cancel, remove };
}
