import { executionHostRows, incompleteHostList, validRemoteTargetId } from './execution-host-identity.mjs';
import { processTimeout } from './process-execution-timeout.mjs';
import { isAbsoluteRemotePath } from './remote-execution-path.mjs';
import { createHash } from 'node:crypto';
import { remoteTelemetryConfiguration } from './remote-telemetry-configuration.mjs';
import { startExecutionDispatch } from './execution-operational-telemetry.mjs';

function requiredId(value, name) {
  if (name === 'target_id' && !validRemoteTargetId(value)) throw new Error('target_id_invalid');
  const text = String(value || '').trim();
  if (!text) throw new Error(`${name}_required`);
  return text;
}

export function processOperationId({ parentRunId, toolCallId } = {}) {
  const run = requiredId(parentRunId, 'parent_run_id');
  const call = requiredId(toolCallId, 'tool_call_id');
  const digest = createHash('sha256').update(`${run}\0${call}`).digest('hex').slice(0, 24);
  return `shell-${digest}`;
}

export function localExecutionTarget() {
  return Object.freeze({ kind: 'local' });
}

export function remoteExecutionTarget(providerId, targetId) {
  return Object.freeze({ kind: 'remote', providerId: requiredId(providerId, 'provider_id'), targetId: requiredId(targetId, 'target_id') });
}

/** Resolve the controller-owned target frozen into this run's context. */
export function resolveProcessExecutionTarget(runContext = {}) {
  const configured = runContext.processExecutionTarget || runContext.executionEnvironment || null;
  if (!configured) return localExecutionTarget();
  if (configured.kind === 'local') return localExecutionTarget();
  if (configured.kind === 'remote') return remoteExecutionTarget(configured.providerId, configured.targetId);
  throw new Error('execution_target_invalid');
}

/**
 * Routes a structured process request without changing the agent's tool set.
 * Controllers receive stable correlation identifiers. Resolved protected values
 * remain isolated in their dedicated transient field for authenticated delivery.
 */
export function createProcessExecutionRouter({ localExecute, remoteController = null } = {}) {
  if (typeof localExecute !== 'function') throw new Error('local_execute_required');
  return async function executeProcess(request = {}, context = {}) {
    const target = request.target || localExecutionTarget();
    if (target.kind === 'local') {
      const processRequest = request.process || request;
      if (processRequest.commandShell !== undefined) throw new Error('command_shell_requires_remote');
      return localExecute(context.abortSignal ? { ...processRequest, abortSignal: context.abortSignal } : processRequest, context);
    }
    if (target.kind !== 'remote') throw new Error('execution_target_invalid');
    if (!remoteController || typeof remoteController.executeProcess !== 'function') throw new Error('remote_process_controller_unavailable');
    const targetId = requiredId(target.targetId, 'target_id');
    const parentRunId = requiredId(context.parentRunId, 'parent_run_id');
    const toolCallId = requiredId(context.toolCallId, 'tool_call_id');
    const operationId = context.operationId || processOperationId({ parentRunId, toolCallId });
    const process = request.process || {};
    if (process.command != null && (typeof process.command !== 'string' || !process.command.trim())) throw new Error('command_invalid');
    if (process.executable != null && (typeof process.executable !== 'string' || !process.executable.trim())) throw new Error('executable_invalid');
    if (process.args != null && (!Array.isArray(process.args) || process.args.some((value) => typeof value !== 'string'))) throw new Error('args_invalid');
    const command = process.command?.trim() || '';
    const executable = process.executable?.trim() || '';
    if (process.commandShell !== undefined && (!['powershell', 'cmd'].includes(process.commandShell) || !command || executable)) throw new Error('command_shell_invalid');
    if (command && executable) throw new Error('command_and_executable_mutually_exclusive');
    if (!command && !executable) throw new Error('command_or_executable_required');
    if (process.cwd && !isAbsoluteRemotePath(process.cwd, context.workspaceRoot || target.workspaceRoot)) throw new Error('cwd_must_be_absolute');
    if (command && process.args?.length) throw new Error('args_with_command_invalid');
    // This private transport is owned by the run, never by request/process.
    const telemetryConfiguration = remoteTelemetryConfiguration(context.telemetry?.remoteConfiguration?.(parentRunId));
    const dispatch = {
      operationId,
      ...(context.outputCaller ? { outputCaller: context.outputCaller } : {}),
      targetId,
      parentRunId,
      toolCallId,
      ...(context.traceContext ? { traceContext: { ...context.traceContext } } : {}),
      ...(telemetryConfiguration ? { telemetryConfiguration } : {}),
      process: {
        ...(command ? { command, ...(process.commandShell !== undefined ? { commandShell: process.commandShell } : {}) } : { executable, args: process.args ? [...process.args] : [] }),
        ...(process.cwd ? { cwd: String(process.cwd) } : {}),
        // Ordinary env remains compatible; protected values use a distinct,
        // operation-scoped field so controllers cannot accidentally journal it.
        ...(process.env && !request.protectedValues ? { env: { ...process.env } } : {}),
        timeoutMs: processTimeout(process.timeoutMs),
      },
      ...(request.protectedValues ? { protectedValues: { ...request.protectedValues } } : {}),
      ...(request.protectedBindingMetadata ? { protectedBindingMetadata: request.protectedBindingMetadata.map((entry) => ({ ...entry })) } : {}),
    };
    const completeDispatch = startExecutionDispatch({ controller: remoteController, target, context, operation: 'process', operationId });
    let result;
    try {
      result = await remoteController.executeProcess(dispatch, { abortSignal: context.abortSignal || null });
      completeDispatch(result);
    } catch (error) { completeDispatch(null, error); throw error; }
    return result && typeof result === 'object' ? { ...result, operationId: result.operationId || operationId } : result;
  };
}

export function createExecutionProviderRegistry() {
  const controllers = new Map();
  return Object.freeze({
    register(providerId, controller, { replace = false } = {}) {
      const id = requiredId(providerId, 'provider_id');
      if (!controller || typeof controller.executeProcess !== 'function') throw new Error('execution_provider_invalid');
      const previous = controllers.get(id) || null;
      if (previous && !replace) throw new Error(`execution_provider_duplicate:${id}`);
      // Ownership belongs to this registration, not just the controller object.
      // A cleanup/exit invalidates a private candidate's saved commit as well.
      const registration = { controller };
      let active = true;
      let committed = !replace;
      if (committed) controllers.set(id, registration);
      const unregister = () => {
        active = false;
        if (controllers.get(id) === registration) controllers.delete(id);
      };
      // A replacement remains private until its host has fully activated and the
      // live mod registry is ready to publish it. This prevents work from being
      // routed into a candidate that may still be rolled back.
      unregister.commit = () => {
        if (!active) throw new Error(`execution_provider_registration_unavailable:${id}`);
        if (committed) {
          if (controllers.get(id) !== registration) throw new Error(`execution_provider_replacement_conflict:${id}`);
          return;
        }
        if ((controllers.get(id) || null) !== previous) throw new Error(`execution_provider_replacement_conflict:${id}`);
        controllers.set(id, registration);
        committed = true;
      };
      return unregister;
    },
    get(providerId) { return controllers.get(String(providerId || ''))?.controller || null; },
    async discoverHosts() {
      const snapshot = new Map(controllers);
      const hosts = [];
      const errors = [];
      for (const [providerId, { controller }] of snapshot) {
        if (typeof controller.listHosts !== 'function') {
          errors.push({ providerId, error: 'remote_host_listing_unsupported' });
          continue;
        }
        let rows;
        try { rows = await controller.listHosts(); }
        catch (error) {
          const code = String(error?.code || error?.message || '');
          errors.push({ providerId, error: /^remote_host_listing_(?:unsupported|unavailable|timeout|send_failed|failed|invalid)$/.test(code)
            ? code : 'remote_host_listing_failed' });
          continue;
        }
        if (controllers.get(providerId)?.controller !== controller) continue;
        const valid = Array.isArray(rows) ? executionHostRows(rows) : null;
        if (!valid || valid[incompleteHostList]) errors.push({ providerId, error: 'remote_host_listing_invalid' });
        for (const row of valid || []) hosts.push({ providerId, ...row });
      }
      hosts.sort((a, b) => a.providerId.localeCompare(b.providerId) || a.id.localeCompare(b.id));
      errors.sort((a, b) => a.providerId.localeCompare(b.providerId));
      const current = ({ providerId }) => controllers.get(providerId) === snapshot.get(providerId);
      return { hosts: hosts.filter(current), errors: errors.filter(current) };
    },
    async listHosts() { return (await this.discoverHosts()).hosts; },
    async describeHost(providerId, targetId) {
      const controller = controllers.get(requiredId(providerId, 'provider_id'))?.controller;
      if (!validRemoteTargetId(targetId) || !controller || typeof controller.describeHost !== 'function') return null;
      return controller.describeHost(targetId);
    },
    async configure(providerId, configuration) {
      const controller = controllers.get(requiredId(providerId, 'provider_id'))?.controller;
      if (!controller || typeof controller.configureTelemetry !== 'function') return { configured: false, reason: 'provider_configuration_unsupported' };
      return controller.configureTelemetry(configuration);
    },
  });
}

/** Signal an isolated POSIX process group, with direct-child fallback on Windows. */
export function terminateProcessGroup(child, signal) {
  if (!child.pid) return false;
  try {
    if (process.platform !== 'win32') { process.kill(-child.pid, signal); return true; }
    return child.kill(signal);
  } catch {
    try { return child.kill(signal); } catch { return false; }
  }
}
