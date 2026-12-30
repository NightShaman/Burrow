import { diagnosticText } from './native-minion-diagnostics.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';

/** ChildProcess-shaped adapter; private RPC bytes never enter tool evidence. */
export async function openRemoteCodexProcess(controller, targetId, cwd, { signal } = {}) {
  if (typeof controller?.codexRpc !== 'function') throw new Error('codex_remote_transport_unavailable');
  return openRemoteProcess(controller, targetId, { cwd }, 'codex', signal);
}

export async function openRemoteClaudeProcess(controller, targetId, cwd, { args, token, signal } = {}) {
  if (typeof controller?.codexRpc !== 'function') throw new Error('claude_remote_transport_unavailable');
  return openRemoteProcess(controller, targetId, { cwd, args, token }, 'claude', signal);
}

export async function openRemoteGeminiProcess(controller, targetId, cwd, { args, apiKey, signal } = {}) {
  if (typeof controller?.codexRpc !== 'function') throw new Error('gemini_remote_transport_unavailable');
  return openRemoteProcess(controller, targetId, { cwd, args, apiKey }, 'gemini', signal);
}

export const openRemoteAntigravityProcess = (controller, targetId, cwd, { profileKey, credential, signal }) =>
  openRemoteProcess(controller, targetId, { cwd, profileKey, credential }, 'antigravity', signal);

// Local-only admission state: direct controllers own dispatch on invocation;
// the Mod host has an asynchronous authority check before IPC handoff.
const unknownOpens = new WeakSet();
const pendingAdmissions = new WeakMap();

// Core host only. State never lives on controller errors or wire payloads.
export function beginNativeAdmission(request) {
  const admission = pendingAdmissions.get(request);
  if (admission) admission.dispatched = false;
  return admission;
}

async function nativeOpen(rpc, options, admission) {
  const { signal } = admission;
  if (!signal) return rpc('open', options, admission);
  const cancelled = () => new Error('native_cancelled');
  if (signal.aborted) throw cancelled();
  let abort;
  try {
    const cancellation = new Promise((_, reject) => {
      abort = () => reject(cancelled());
      signal.addEventListener('abort', abort, { once: true });
    });
    // Attach both handlers even if a controller aborts synchronously. A late
    // response cannot create a child, start ACP or change the reported result.
    const opening = new Promise(resolve => resolve(rpc('open', options, admission)));
    return await Promise.race([cancellation, opening]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// Direct controllers may supply arbitrary codes as well as arbitrary text.
// A prefix is not proof that a value is a public diagnostic.
const antigravityDiagnostics = new Set([
  'antigravity_auth_required', 'antigravity_cli_spawn_failed', 'antigravity_credential_invalid',
  'antigravity_executable_unavailable', 'antigravity_invocation_invalid', 'antigravity_platform_unsupported',
  'antigravity_profile_in_use', 'antigravity_profile_unavailable',
]);

async function openRemoteProcess(controller, targetId, options, runtime, signal) {
  let readProof, continuousReader = false;
  const redact = value => {
    if (runtime === 'antigravity') return antigravityDiagnostics.has(value) ? value : '';
    for (const secret of [options.token, options.apiKey, readProof].filter(Boolean)) value = value.split(secret).join('[redacted]');
    return value;
  };
  const transportError = (stage, error) => {
    const fallback = `${runtime}_remote_${stage}_failed`;
    if (runtime === 'antigravity' || stage === 'open') {
      let code = fallback;
      try {
        const candidate = error?.code;
        if (runtime === 'antigravity' ? antigravityDiagnostics.has(candidate)
          : ['ECONNREFUSED', 'EACCES', 'ENOENT', 'E2BIG', 'ETIMEDOUT', 'ECONNRESET'].includes(candidate)) code = candidate;
      } catch { /* Never forward exceptions from diagnostic accessors. */ }
      return Object.assign(new Error(code), { code, stage });
    }
    return Object.assign(new Error(diagnosticText(error?.message, redact) || fallback),
      { code: error?.code == null ? fallback : diagnosticText(String(error.code), redact), stage });
  };
  const operationId = `${runtime}-${randomUUID()}`;
  const admission = { dispatched: false, signal };
  const rpc = (method, params = {}, opening) => {
    const request = { targetId, method: `${runtime}.${method}`,
      ...(method === 'open' ? { readProtocol: 1, continuousReader: true } : {}), params: { operationId, ...params } };
    if (!opening) return controller.codexRpc(request);
    opening.dispatched = true;
    pendingAdmissions.set(request, opening);
    try { return controller.codexRpc(request); }
    finally { pendingAdmissions.delete(request); }
  };
  try {
    // Negotiate outside invocation parameters so old gateways (including
    // strict Antigravity argument validation) retain destructive reads.
    const opened = await nativeOpen(rpc, options, admission);
    // Both destructive and acknowledged gateway protocols echo this ID.
    if (signal?.aborted) throw new Error('native_cancelled');
    if (opened?.operationId !== operationId) throw new Error('native_open_uncorrelated');
    if (opened?.readProtocol != null) {
      if (opened.readProtocol !== 1 || opened.operationId !== operationId || typeof opened.readProof !== 'string'
        || !/^[0-9a-f-]{36}\.[0-9a-f-]{36}$/.test(opened.readProof)) throw new Error('native_read_protocol_invalid');
      readProof = opened.readProof;
      continuousReader = opened.continuousReader === true;
    }
  } catch (error) {
    // Open can time out after spawning; reconcile its operation ID without leaking login output.
    if (admission.dispatched) {
      try { void rpc('close', { signal: 'SIGTERM' }).catch(() => {}); } catch { /* Preserve the open failure. */ }
    }
    const failure = transportError('open', error);
    failure.launchStatus = admission.dispatched ? 'unknown' : 'rejected';
    if (admission.dispatched) unknownOpens.add(failure);
    throw failure;
  }
  const child = new EventEmitter();
  child.continuousReader = continuousReader;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  let closed = false;
  const finish = result => { if (closed) return; closed = true; child.stdout.end(); child.stderr.end(); child.emit('close', result?.exitCode ?? null, result?.signal ?? null); };
  child.stdin = new Writable({ write(data, encoding, callback) {
    // Gateway frames are bounded to 128 KiB; a checkpoint JSONL request may be larger.
    void (async () => {
      let text = data.toString('utf8');
      while (text.length) {
        let end = Math.min(text.length, 16 * 1024);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        await rpc('write', { data: text.slice(0, end) });
        text = text.slice(end);
      }
    })().then(() => callback(), error => callback(transportError('write', error)));
  },
    final(callback) { rpc('close').then(() => { callback(); }, error => { callback(transportError('close', error)); }); } });
  child.kill = signal => { void rpc('close', { signal }).then(() => {}, error => child.emit('error', transportError('close', error))); return true; };
  // Only reads and their ACKs are replayable. Retry through the public
  // controller each time (including authority and admission checks).
  let sequence = 1;
  async function read(ack, deadline) {
    let delay = 100;
    for (;;) {
      if (Date.now() >= deadline) throw new Error('native_read_expired');
      try {
        const result = await rpc('read', { readProof, sequence, ...(ack ? { ack: true } : {}) });
        if (Date.now() >= deadline) throw new Error('native_read_expired');
        if (result?.operationId !== operationId || result.sequence !== sequence || typeof result.done !== 'boolean'
          || (ack ? result.acknowledged !== true : result.acknowledged != null
            || typeof result.data !== 'string' || result.data.length > 32 * 1024
            || (result.stderr != null && (typeof result.stderr !== 'string' || result.stderr.length > 8000))))
          throw new Error('native_read_response_invalid');
        return result;
      } catch (error) {
        if (!['native_read_interrupted', 'codex_rpc_timeout', 'codex_rpc_send_failed'].includes(error?.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
        delay = Math.min(1000, delay * 2);
      }
    }
  }
  function accept(stream, data, deadline) {
    if (!data) return;
    if (!readProof) { stream.write(data); return; }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('native_read_expired')), Math.max(0, deadline - Date.now()));
      try { stream.write(data, error => { clearTimeout(timer); if (error) reject(error); else resolve(); }); }
      catch (error) { clearTimeout(timer); reject(error); }
    });
  }
  let started = false;
  child.start = () => { if (started || closed) return; started = true; void (async () => {
    try {
      while (!closed) {
        const deadline = Date.now() + 60_000;
        const result = readProof ? await read(false, deadline) : await rpc('read');
        if (closed) break;
        await accept(child.stdout, result.data, deadline);
        await accept(child.stderr, result.stderr, deadline);
        if (result.processError) child.emit('error', transportError('process', { message: result.processError, code: result.code }));
        if (readProof) {
          // Once accepted never deliver this sequence again, even if the
          // terminal ACK was processed but its response was lost.
          const receipt = await read(true, deadline);
          if (receipt.done !== result.done) throw new Error('native_read_ack_invalid');
          sequence++;
        }
        if (result.done) { finish(result); break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    } catch (error) {
      // The process owner escalates shutdown. A signal ACK is not an exit.
      if (!closed) child.emit('error', transportError('read', error));
    }
  })(); };
  return child;
}

// An open failure after dispatch is not a negative acknowledgement. Never
// infer task delivery from process lifetime or from best-effort signalling.
export function remoteLaunchFailure(runtime, error, result) {
  if (!unknownOpens.has(error)) return result;
  const launchWarning = 'Remote launch unconfirmed. The process may still be running and a follow-up could overlap it. '
    + (runtime === 'gemini' ? 'Gemini receives the task at launch. It may already have run. Resending could repeat work.' : 'No task prompt was sent.');
  return { ...result, spawned: null, sideEffectsApplied: null, launchStatus: 'unknown', launchWarning,
    warnings: [...result.warnings, launchWarning], summary: `${result.summary} ${launchWarning}` };
}
