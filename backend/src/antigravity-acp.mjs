import { spawn as nodeSpawn } from 'node:child_process';
import { antigravityModelSlug } from './antigravity-credential.mjs';

const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const acpError = code => Object.assign(new Error(code), { code });
const isModelSlug = value => typeof value === 'string' && value === value.trim() && antigravityModelSlug.test(value);

// agy 1.5.24 acknowledges session/set_model with {}, followed by a full
// config_option_update. Model family and thought level are separate fields;
// for models without thought variants the latter is absent.
function exactConfiguredModel(options) {
  if (!Array.isArray(options)) return null;
  const model = options.filter(option => option?.id === 'model' && option.category === 'model' && option.type === 'select');
  const thought = options.filter(option => option?.id === 'thought_level' && option.category === 'thought_level' && option.type === 'select');
  if (model.length !== 1 || thought.length > 1) return null;
  const family = model[0].currentValue;
  const level = thought[0]?.currentValue;
  if (!isModelSlug(family) || (thought.length && !isModelSlug(level))) return null;
  return thought.length ? `${family}-${level}` : family;
}

/**
 * Run one prompt through the Antigravity CLI's ACP stdio server.
 *
 * `openProcess` may supply a child-shaped private transport instead of spawning
 * a local executable. The client attaches stdio handlers before calling `start`.
 *
 * `onPermissionRequest` receives the native ACP request params and must return
 * an ACP permission outcome. If omitted, permission requests are cancelled;
 * callers that use Antigravity's pre-authorized mode should launch with
 * `--dangerously-skip-permissions` in their supplied args.
 */
export async function runAntigravityAcp({
  executable,
  args = ['acp', '--stdio'],
  cwd,
  env = process.env,
  prompt,
  beforePrompt,
  preserveTerminalReport = false,
  model,
  sessionId,
  signal,
  onEvent = () => {},
  onPermissionRequest,
  permissionRequestTimeoutMs = 30_000,
  setupTimeoutMs = 30_000,
  spawn = nodeSpawn,
  openProcess,
} = {}) {
  if ((openProcess === undefined ? typeof executable !== 'string' || !executable : typeof openProcess !== 'function')
    || typeof cwd !== 'string' || !cwd || typeof prompt !== 'string' || !prompt.trim()) {
    return failure('antigravity_acp_input_required');
  }
  if (prompt.includes('\0') || !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    return failure('antigravity_acp_input_invalid');
  }
  if (!isModelSlug(model)) return failure('antigravity_acp_model_required');
  if (signal?.aborted) return failure('antigravity_acp_cancelled', true);

  let child;
  const pending = new Map();
  let nextId = 1;
  let input = '';
  let exitCode = null;
  let exitSignal = null;
  let closed = false, stdoutEnded = false;
  let receivedSessionId = typeof sessionId === 'string' ? sessionId : null;
  let text = '';
  let runError;
  let selectingModel = false, modelConfirmed = false, reportedModel = null;
  let wakeModelCheck;
  let closePromise;
  let killTimer, shutdownTimer, setupTimer;

  const stop = () => {
    if (!child || closed || killTimer) return;
    killTimer = setTimeout(() => { if (!closed) try { child.kill('SIGKILL'); } catch {} }, 500);
    killTimer.unref();
    try { child.kill('SIGTERM'); } catch {}
  };
  const failRun = code => {
    if (runError) return;
    const error = runError = Object.assign(new Error(code), { code });
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    wakeModelCheck?.();
    stop();
  };
  const abort = () => failRun('antigravity_acp_cancelled');
  const send = value => {
    if (runError) throw runError;
    if (closed || stdoutEnded || !child?.stdin?.writable) throw Object.assign(new Error('antigravity_acp_process_closed'), { code: 'antigravity_acp_process_closed' });
    child.stdin.write(`${JSON.stringify(value)}\n`);
  };
  const rpc = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method });
      try { send({ jsonrpc: '2.0', id, method, params }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  };
  const emit = event => { try { onEvent(event); } catch { /* Observers cannot break protocol handling. */ } };
  const permission = async message => {
    const reqId = message.id;
    let timeout;
    try {
      const outcome = typeof onPermissionRequest === 'function'
        ? await Promise.race([
          Promise.resolve(onPermissionRequest(message.params)),
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('permission_timeout')), permissionRequestTimeoutMs); timeout.unref(); }),
        ])
        : { outcome: 'cancelled' };
      send({ jsonrpc: '2.0', id: reqId, result: { outcome: outcome && typeof outcome === 'object' ? outcome : { outcome: 'cancelled' } } });
    } catch {
      try { send({ jsonrpc: '2.0', id: reqId, result: { outcome: { outcome: 'cancelled' } } }); } catch {}
    } finally { clearTimeout(timeout); }
  };
  const line = raw => {
    if (!raw.trim()) return;
    let message;
    try { message = JSON.parse(raw); } catch { failRun('antigravity_acp_protocol_invalid'); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
      failRun('antigravity_acp_protocol_invalid'); return;
    }
    if (own(message, 'method')) {
      if (message.method === 'session/update') {
        if (!receivedSessionId || message.params?.sessionId !== receivedSessionId) return;
        const update = message.params?.update;
        if (update?.sessionUpdate === 'config_option_update' && (selectingModel || modelConfirmed)) {
          reportedModel = exactConfiguredModel(update.configOptions);
          if (modelConfirmed && reportedModel !== model) failRun('antigravity_acp_model_pin_unverified');
          if (reportedModel === model) wakeModelCheck?.();
        }
        // For a Mod terminal report, text before a new tool invocation is
        // progress, not the final answer. Never fall back to a stale draft.
        // Status updates can interleave with chunks of the same answer.
        if (preserveTerminalReport && update?.sessionUpdate === 'tool_call') text = '';
        if (update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') text += update.content.text;
        emit({ type: 'update', update });
      } else if (message.method === 'session/request_permission' && own(message, 'id')) {
        void permission(message);
      } else if (own(message, 'id')) {
        try { send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not supported' } }); } catch {}
      }
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) {
      const code = message.error.code === -32000 && message.error.message === 'Authentication required' ? 'antigravity_acp_authentication_required' : 'antigravity_acp_rpc_error';
      const error = Object.assign(new Error(code), { code });
      error.rpcCode = message.error.code;
      request.reject(error);
    } else request.resolve(message.result);
  };

  const exitDetails = () => ({ exitCode, exitSignal, ...(openProcess && !closed ? { cleanupUnconfirmed: true } : {}) });
  // A disconnected transport may be unable to deliver a final close event.
  const waitForClose = async () => {
    if (!closePromise || closed) return;
    let timer;
    try {
      await Promise.race([closePromise, new Promise(resolve => { timer = setTimeout(resolve, 5_000); })]);
    } finally { clearTimeout(timer); }
  };

  try {
    child = openProcess ? await openProcess() : spawn(executable, args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    closePromise = new Promise(resolve => child.once('close', resolve));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    // A worker may lose its response pipe without exiting. A completed
    // prompt has already removed its pending RPC and may emit normal EOF.
    child.stdout.once('end', () => {
      stdoutEnded = true;
      if (input.trim()) { const last = input; input = ''; line(last); }
      if (pending.size || selectingModel) failRun('antigravity_acp_process_closed');
    });
    child.stdout.on('data', chunk => {
      input += chunk;
      let at;
      while ((at = input.indexOf('\n')) !== -1) { const current = input.slice(0, at); input = input.slice(at + 1); line(current); }
    });
    const onProcessError = () => failRun('antigravity_acp_process_failed');
    for (const emitter of [child, child.stdin, child.stdout, child.stderr]) emitter.on('error', onProcessError);
    child.stderr.resume();
    child.once('close', (code, sig) => {
      closed = true; exitCode = code; exitSignal = sig || null;
      if (input.trim()) { const last = input; input = ''; line(last); }
      const codeName = signal?.aborted ? 'antigravity_acp_cancelled' : code !== 0 ? 'antigravity_acp_process_failed' : 'antigravity_acp_process_closed';
      for (const request of pending.values()) request.reject(Object.assign(new Error(codeName), { code: codeName }));
      pending.clear();
      wakeModelCheck?.();
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.start?.();
    setupTimer = setTimeout(() => failRun(selectingModel ? 'antigravity_acp_model_pin_unverified' : 'antigravity_acp_setup_timeout'), setupTimeoutMs);
    setupTimer.unref();

    const initialized = await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'burrow', version: '1' },
    });
    if (initialized?.protocolVersion !== 1) throw Object.assign(new Error('protocol_version_unsupported'), { code: 'antigravity_acp_protocol_unsupported' });

    let sessionState;
    if (sessionId) {
      if (initialized.agentCapabilities?.loadSession || initialized.agentCapabilities?.load_session) {
        sessionState = await rpc('session/load', { sessionId, cwd, mcpServers: [] });
      } else if (initialized.agentCapabilities?.sessionCapabilities?.resume || initialized.agentCapabilities?.session_capabilities?.resume) {
        sessionState = await rpc('session/resume', { sessionId, cwd, mcpServers: [] });
      } else {
        throw Object.assign(new Error('session_resume_unsupported'), { code: 'antigravity_acp_session_resume_unsupported' });
      }
      const loadedId = sessionState?.sessionId ?? sessionState?.session_id;
      if (loadedId !== undefined && loadedId !== sessionId) throw acpError('antigravity_acp_session_mismatch');
    } else {
      sessionState = await rpc('session/new', { cwd, mcpServers: [] });
      receivedSessionId = sessionState?.sessionId || sessionState?.session_id || null;
    }
    if (typeof receivedSessionId !== 'string' || !receivedSessionId) throw Object.assign(new Error('session_id_missing'), { code: 'antigravity_acp_session_id_missing' });
    // Do not infer the catalog ID from the CLI's default (or load's replay).
    // Restoring a session can reset the model, so reselect and verify on every turn.
    const availableModels = sessionState?.models?.availableModels;
    if (!Array.isArray(availableModels) || !availableModels.some(item => item?.modelId === model)) throw acpError('antigravity_acp_model_unavailable');
    selectingModel = true;
    let ack;
    try { ack = await rpc('session/set_model', { sessionId: receivedSessionId, modelId: model }); }
    catch (error) {
      if (error.code === 'antigravity_acp_rpc_error') throw acpError('antigravity_acp_model_pin_unverified');
      throw error;
    }
    if (!ack || typeof ack !== 'object' || Array.isArray(ack)) throw acpError('antigravity_acp_model_pin_unverified');
    while (reportedModel !== model && !closed && !runError) {
      await new Promise(resolve => { wakeModelCheck = resolve; });
    }
    wakeModelCheck = null;
    if (runError) throw runError;
    if (closed || reportedModel !== model) throw acpError('antigravity_acp_model_pin_unverified');
    modelConfirmed = true;
    selectingModel = false;
    clearTimeout(setupTimer);
    text = ''; // session/load can replay previous assistant messages.
    if (beforePrompt) await beforePrompt();
    if (signal?.aborted || runError || closed) throw runError || acpError('antigravity_acp_process_failed');
    const promptResponse = await rpc('session/prompt', { sessionId: receivedSessionId, prompt: [{ type: 'text', text: prompt }] });
    if (typeof promptResponse?.stopReason !== 'string') throw Object.assign(new Error('stop_reason_missing'), { code: 'antigravity_acp_result_invalid' });
    // agy 1.5.25 returns this turn's optional aggregate on the matched prompt
    // RPC, including after session/load. usage_update is context occupancy.
    if (promptResponse.usage) emit({ type: 'prompt_usage', usage: promptResponse.usage });
    // EOF is the normal ACP stdio shutdown. Escalate if the server ignores it.
    if (!closed) child.stdin.end();
    shutdownTimer = setTimeout(stop, 1000);
    shutdownTimer.unref();
    await waitForClose();
    if (signal?.aborted) return failure('antigravity_acp_cancelled', true, exitDetails());
    if (runError && openProcess) return failure(runError.code, false, exitDetails());
    if (runError) throw runError;
    if (!closed || exitCode !== 0 || exitSignal) return failure('antigravity_acp_process_failed', false, exitDetails());
    return { ok: true, sessionId: receivedSessionId, text, stopReason: promptResponse.stopReason,
      exitCode, exitSignal, model };
  } catch (error) {
    stop();
    await waitForClose();
    const code = signal?.aborted ? 'antigravity_acp_cancelled' : error?.code || 'antigravity_acp_failed';
    return failure(code, code === 'antigravity_acp_cancelled', {
      ...(code === 'antigravity_acp_authentication_required' ? { nativeError: { code: error.rpcCode, message: 'Authentication required' } } : {}),
      ...(child ? exitDetails() : {}),
      // stderr and arbitrary native error text are deliberately never returned.
    });
  } finally {
    clearTimeout(killTimer); clearTimeout(shutdownTimer); clearTimeout(setupTimer);
    signal?.removeEventListener('abort', abort);
  }
}

function failure(code, cancelled = false, extra = {}) {
  return { ok: false, cancelled, code, error: cancelled ? 'Antigravity ACP cancelled.' : code === 'antigravity_acp_authentication_required'
    ? 'Antigravity ACP requires authentication.' : code === 'antigravity_acp_model_pin_unverified'
      ? 'Antigravity ACP did not confirm the exact selected model.' : 'Antigravity ACP request failed.', ...extra };
}
