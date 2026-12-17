import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { antigravityError, antigravityProfileKey, parseAntigravityCredential, privateDirectory, readAntigravityCredential, stageAntigravityCredential } from './antigravity-credential.mjs';
import { resolveAntigravityProfile } from './antigravity-oauth.mjs';

const antigravitySecret = (auth, apiKey) => auth?.apiKey || apiKey || auth?.token;

function antigravityProtectedValues(credential, parsed = parseAntigravityCredential(credential)) {
  return [...new Set([credential, parsed.token.access_token, parsed.token.refresh_token, parsed.id_token, parsed.id_token_email]
    .filter(value => typeof value === 'string' && value))].sort((a, b) => b.length - a.length);
}

function antigravityDiagnosticCode(diagnostic, fallback) {
  if (/please sign in|authentication required|not logged in|invalid_grant/i.test(diagnostic)) return 'antigravity_authentication_required';
  if (/invalid model selection \(--model/i.test(diagnostic)) return 'antigravity_model_unavailable';
  return fallback;
}

// Run only the installed official CLI. A unique private home owns all vendor
// writes (including token refreshes), and the CLI runs in an empty workspace,
// not Burrow's runtime directory or the operator's project.
export async function runAntigravityCli({ usage = false, credential, signal, onLine, timeoutMs,
  maxBytes, onCredential, resolveProfile = resolveAntigravityProfile } = {}) {
  signal?.throwIfAborted();
  if (!credential) throw antigravityError('antigravity_authentication_required');
  const parsed = parseAntigravityCredential(credential);
  const protectedValues = antigravityProtectedValues(credential, parsed);
  const profile = await resolveProfile({ dataRoot: '/mnt/local/burrow', profileId: antigravityProfileKey('catalog', randomUUID()) });
  const workspace = path.join(profile.cwd, 'workspace');
  try {
    await privateDirectory(workspace);
    const unstage = await stageAntigravityCredential(profile, credential);
    try {
      signal?.throwIfAborted();
      const result = await runProcess({ usage, profile, workspace, signal, onLine, timeoutMs, maxBytes, protectedValues });
      if (result.ok && onCredential) await onCredential(await readAntigravityCredential(profile));
      return result;
    } finally { await unstage(); }
  } finally { await fs.rm(profile.cwd, { recursive: true, force: true }); }
}

async function runProcess({ usage, profile, workspace, signal, onLine, timeoutMs = 300_000, maxBytes = 8 * 1024 * 1024, protectedValues }) {
  const child = spawn('/bin/sh', ['-c', 'umask 077; exec "$@"', 'antigravity-catalog', profile.executable, ...(usage ? ['usage', '--json'] : ['models'])], {
    cwd: workspace, env: profile.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
  });
  let stopError, killTimer, closed = false, stderr = '';
  const kill = (sig) => { if (child.pid) try { process.kill(-child.pid, sig); } catch { /* group already exited */ } };
  const stop = (error) => {
    if (stopError || closed) return;
    stopError = error;
    kill('SIGTERM');
    killTimer = setTimeout(() => kill('SIGKILL'), 500);
    killTimer.unref();
  };
  const abort = () => stop(antigravityError('antigravity_cancelled'));
  const timer = setTimeout(() => stop(antigravityError('antigravity_cli_timeout')), timeoutMs);
  timer.unref();
  const close = new Promise(resolve => child.once('close', (code, exitSignal) => { closed = true; resolve({ code, exitSignal }); }));
  child.once('error', () => stop(antigravityError('antigravity_cli_unavailable')));
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(antigravityError('antigravity_cli_input_failed')); });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16_384); });
  child.stderr.on('error', () => stop(antigravityError('antigravity_cli_output_failed')));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  child.stdin.end();
  let pending = '', bytes = 0;
  try {
    child.stdout.setEncoding('utf8');
    for await (const chunk of child.stdout) {
      if (stopError) throw stopError;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) throw antigravityError('antigravity_cli_output_too_large');
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end).replace(/\r$/, '');
        pending = pending.slice(end + 1);
        await onLine?.(line, protectedValues);
      }
    }
    if (pending && !stopError) await onLine?.(pending, protectedValues);
    const exit = await close;
    if (stopError) throw stopError;
    signal?.throwIfAborted();
    return { ok: exit.code === 0 && !exit.exitSignal, failureCode: antigravityDiagnosticCode(stderr, 'antigravity_cli_failed') };
  } catch (error) {
    stop(error);
    await close;
    throw stopError || error;
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function discoverAntigravityModels({ auth, apiKey, signal, onCredential, runCli = runAntigravityCli } = {}) {
  const models = new Map();
  let invalid = false;
  const exit = await runCli({ credential: antigravitySecret(auth, apiKey), signal, onCredential, timeoutMs: 30_000,
    onLine(raw, secrets = []) {
      const line = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
      if (!line || /^(?:Available models:?|Fetching available models\.\.\.)$/i.test(line)) return;
      const match = /^([a-zA-Z0-9][a-zA-Z0-9_.-]{0,127})(?: {2,}|[ \t]*\t[ \t]*)([^\x00-\x1f\x7f]{1,512})$/.exec(line);
      if (!match || secrets.some(secret => line.includes(secret))) { invalid = true; return; }
      const [, id, displayName] = match;
      if (models.has(id) && models.get(id).displayName !== displayName) invalid = true;
      models.set(id, { id, displayName, selected: true, manual: false, supportsTemperature: false,
        discoveredInput: ['text'], discoveredOutput: ['text'] });
    },
  });
  if (!exit.ok) throw antigravityError(exit.failureCode);
  if (invalid || !models.size) throw antigravityError('antigravity_catalog_invalid');
  return [...models.values()];
}
