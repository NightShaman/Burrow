import { persistResult } from './persist-result.mjs';
import { DEFAULT_PROCESS_TIMEOUT_MS, processTimeout } from '../process-execution-timeout.mjs';
import { captureRedactedOutput } from './redacted-output.mjs';
import { terminateProcessGroup } from '../process-execution-router.mjs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createTraceLogger } from '../trace-logger.mjs';
import { redactProtectedText } from '../redaction.mjs';
import { resolveRuntimeTraceRoot } from '../config.mjs';

function nowMs() {
  return Date.now();
}

function safeName(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || randomUUID();
}

function commandHash(command) {
  return createHash('sha256').update(String(command || '')).digest('hex').slice(0, 12);
}

function executionEnv(env = {}, inheritEnv = false) {
  const base = inheritEnv ? { ...process.env } : { PATH: process.env.PATH, HOME: process.env.HOME };
  return Object.fromEntries(Object.entries({ ...base, ...env }).filter(([, value]) => value !== undefined && value !== null));
}


export async function runExec({
  command,
  executable = null,
  args = [],
  cwd,
  env = {},
  timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS,
  abortSignal = null,
  traceLogger,
  rootDir,
  runId,
  artifactPrefix,
  reason = null,
  inheritEnv = false,
  maxOutputChars = 100_000,
  protectedValues = [],
  // Composite tools own their logical tool span while retaining exec artifacts.
  emitToolEvents = true,
} = {}) {
  timeoutMs = processTimeout(timeoutMs);
  if (command != null && (typeof command !== 'string' || !command.trim())) throw new Error('command_invalid');
  if (executable != null && (typeof executable !== 'string' || !executable.trim())) throw new Error('executable_invalid');
  if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) throw new Error('args_invalid');
  const hasCommand = typeof command === 'string';
  const file = executable?.trim() || '';
  const hasExecutable = Boolean(file);
  if (hasCommand && hasExecutable) throw new Error('command_and_executable_mutually_exclusive');
  if (!hasCommand && !hasExecutable) throw new Error('command_or_executable_required');
  if (hasCommand && args.length) throw new Error('args_with_command_invalid');
  const argv = hasExecutable ? [...args] : [];
  // This is an evidence/display field only. argv execution below never passes
  // through a shell or reconstructs this string.
  const displayCommand = hasExecutable ? [file, ...argv].join(' ') : command;

  const logger = traceLogger || createTraceLogger({ rootDir: await resolveRuntimeTraceRoot(rootDir || process.cwd()), runId });
  const startedAt = nowMs();
  const requestedOutputChars = Number(maxOutputChars);
  maxOutputChars = Number.isFinite(requestedOutputChars) ? Math.max(1, Math.floor(requestedOutputChars) || 100_000) : 100_000;
  const makeState = () => ({ originalBytes: 0, redactedBytes: 0, redactedChars: 0, inline: '', complete: false });
  const stdoutState = makeState(), stderrState = makeState();
  const prefix = safeName(artifactPrefix || `shell_exec-${commandHash(displayCommand)}`);
  const redact = value => redactProtectedText(value, protectedValues);
  const stdoutPath = await logger.artifact(`${prefix}-stdout.txt`, '');
  const stderrPath = await logger.artifact(`${prefix}-stderr.txt`, '');
  const started = emitToolEvents ? await logger.toolStart?.({ tool: 'shell_exec', command: redact(displayCommand), cwd: cwd || process.cwd(), reason: typeof reason === 'string' ? reason.slice(0, 500) : null }) : null;
  const activityId = started?.payload?.activityId || null;

  let timedOut = false;
  let killed = false;
  let cancelled = false;
  const child = spawn(hasExecutable ? file : command, hasExecutable ? argv : [], {
    cwd: cwd || process.cwd(),
    env: executionEnv(env, inheritEnv),
    shell: !hasExecutable,
    // A shell may leave grandchildren holding stdout/stderr open. Run it in
    // its own process group so timeout/cancel can terminate the whole command.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let outputError = null;
  const captures = [[child.stdout, stdoutPath, stdoutState], [child.stderr, stderrPath, stderrState]].map(([source, filePath, state]) =>
    captureRedactedOutput(source, filePath, { destination: logger.outputStream?.(filePath), protectedValues, maxOutputChars, state }).catch(error => {
      outputError ||= error; terminateProcessGroup(child, 'SIGKILL');
    }));
  const exit = await new Promise((resolve) => {
    let settled = false;
    let killTimer = null;
    let fallbackTimer = null;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const terminate = (signal) => terminateProcessGroup(child, signal);
    const stop = (kind) => {
      if (settled) return;
      timedOut ||= kind === 'timeout';
      cancelled ||= kind === 'cancel';
      killed = terminate('SIGTERM') || killed;
      killTimer = setTimeout(() => terminate('SIGKILL'), 1_000);
      killTimer.unref?.();
      // `close` normally settles us. This prevents a shell grandchild holding
      // inherited pipes from stranding the chat run forever.
      fallbackTimer = setTimeout(() => {
        child.stdout.destroy(new Error('exec_output_interrupted')); child.stderr.destroy(new Error('exec_output_interrupted'));
        finish({ exitCode: null, signal: 'SIGTERM', error: new Error(kind === 'timeout' ? 'exec_timeout' : 'exec_cancelled') });
      }, 1_100);
      fallbackTimer.unref?.();
    };
    const onAbort = () => stop('cancel');
    timer = setTimeout(() => stop('timeout'), timeoutMs);
    child.once('error', (error) => finish({ exitCode: null, signal: null, error }));
    child.once('close', (exitCode, signal) => finish({ exitCode, signal, error: null }));
    if (abortSignal?.aborted) onAbort();
    else abortSignal?.addEventListener('abort', onAbort, { once: true });
  });

  await Promise.all(captures);
  const durationMs = nowMs() - startedAt;
  const envelope = state => {
    let text = state.inline;
    // Do not split a scalar or the redaction marker at the inline boundary.
    text = text.replace(/[\uD800-\uDBFF]$/u, '');
    const partialMarker = text.match(/\[(?:r(?:e(?:d(?:a(?:c(?:t(?:e(?:d)?)?)?)?)?)?)?)?$/u);
    if (partialMarker && (state.inline + (state.inlineLookahead || '')).slice(partialMarker.index, partialMarker.index + 10) === '[redacted]') {
      text = text.slice(0, partialMarker.index) + '[redacted]';
    }
    return { text, truncated: state.redactedChars > text.length || !state.complete };
  };
  const stdoutEnvelope = envelope(stdoutState), stderrEnvelope = envelope(stderrState);
  const stdout = stdoutEnvelope.text, stderr = stderrEnvelope.text;
  const ok = exit.exitCode === 0 && !timedOut && !cancelled && !exit.error && !outputError;
  const result = {
    tool: 'shell_exec',
    ok,
    command: redact(displayCommand),
    reason: typeof reason === 'string' ? reason.slice(0, 500) : null,
    cwd: cwd || process.cwd(),
    exitCode: exit.exitCode,
    signal: exit.signal,
    timedOut,
    cancelled,
    killed,
    durationMs,
    stdout,
    stderr,
    stdoutTruncated: stdoutEnvelope.truncated,
    stderrTruncated: stderrEnvelope.truncated,
    stdoutOriginalChars: stdoutState.originalBytes,
    stderrOriginalChars: stderrState.originalBytes,
    error: (exit.error || outputError) ? redact(String((exit.error || outputError).message || exit.error || outputError)) : null,
    // Complete means every byte observed from the process pipes reached the redacted artifact.
    artifactOutputComplete: stdoutState.complete && stderrState.complete,
    stdoutCapturedBytes: stdoutState.originalBytes,
    stderrCapturedBytes: stderrState.originalBytes,
    stdoutOriginalBytes: stdoutState.originalBytes,
    stderrOriginalBytes: stderrState.originalBytes,
    stdoutArtifactBytes: stdoutState.artifactBytes,
    stderrArtifactBytes: stderrState.artifactBytes,
    artifacts: {
      stdoutPath,
      stderrPath,
      resultPath: null,
    },
  };

  const resultPath = path.join(logger.traceDir, 'artifacts', `${prefix}-result.json`);
  result.artifacts.resultPath = resultPath;
  await persistResult(logger, resultPath, result);

  if (emitToolEvents) await (logger.toolEnd || logger.tool)?.({
    tool: 'shell_exec',
    ...(activityId ? { activityId } : {}),
    ok: result.ok,
    command: result.command,
    cwd: result.cwd,
    reason: typeof reason === 'string' ? reason.slice(0, 500) : null,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    durationMs: result.durationMs,
    artifactOutputComplete: result.artifactOutputComplete,
    stdoutOriginalBytes: result.stdoutOriginalBytes,
    stderrOriginalBytes: result.stderrOriginalBytes,
    stdoutArtifactBytes: result.stdoutArtifactBytes,
    stderrArtifactBytes: result.stderrArtifactBytes,
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: Buffer.byteLength(stderr),
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
    artifacts: result.artifacts,
  });

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rootDir = process.argv[2] || process.cwd();
  const command = process.argv.slice(3).join(' ');
  const result = await runExec({ rootDir, runId: 'manual-shell_exec-smoke', command });
  console.log(JSON.stringify(result, null, 2));
}
