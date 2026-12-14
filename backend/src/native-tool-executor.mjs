import { TRAVERSAL_RECEIPT_ROWS } from './search-match-receipt.mjs';
import { createHash } from 'node:crypto';
import { selectOperationExecutionContext } from './operation-execution-context.mjs';
import { resolveRemotePath } from './remote-execution-path.mjs';
import { redactText } from './redaction.mjs';
import { runExec } from './harness/exec.mjs';
import { createProcessExecutionRouter, processOperationId, resolveProcessExecutionTarget } from './process-execution-router.mjs';
import { createNativeFilesystemExecutionRouter, resolveNativeFilesystemExecutionTarget } from './native-filesystem-execution-router.mjs';
import { readFileEnvelope } from './harness/read-file.mjs';
import { writeFileEnvelope } from './harness/write-file.mjs';
import { applyPatchEnvelope } from './harness/apply-patch.mjs';
import { editFileEnvelope, gitDiffEnvelope, gitStatusEnvelope, globEnvelope, listFilesEnvelope, searchFilesEnvelope, statPathEnvelope } from './harness/developer-tools.mjs';
import { activeModToolConnection } from './mod-agent-tools.mjs';
import { resolveManagedProtectedBindings } from './protected-values.mjs';
import path from 'node:path';

function withExecutionProvenance(result, target, executionContext, toolCallId) {
  if (!result || typeof result !== 'object') return result;
  const parentRunId = executionContext?.parentRunId || null;
  return {
    ...result,
    ...(executionContext?.executionTargets ? { workspaceRoot: executionContext?.target?.root || executionContext?.workspaceRoot || null } : {}),
    execution: target?.kind === 'remote'
      ? { kind: 'remote', providerId: target.providerId, targetId: target.targetId, ...(executionContext?.executionTargets ? { workspaceRoot: executionContext?.target?.root || executionContext?.workspaceRoot || target?.workspaceRoot || null, executionTargetId: executionContext?.selectedExecutionTargetId || executionContext?.defaultExecutionTargetId || null } : {}), parentRunId, toolCallId: toolCallId || null, operationId: result.operationId || null }
      : { kind: 'local', ...(executionContext?.executionTargets ? { workspaceRoot: executionContext?.target?.root || executionContext?.workspaceRoot || target?.workspaceRoot || null, executionTargetId: executionContext?.selectedExecutionTargetId || executionContext?.defaultExecutionTargetId || null } : {}), parentRunId, toolCallId: toolCallId || null },
  };
}

// Concrete native filesystem/process implementation for already-reviewed actions.
// The dispatcher owns batch identity, live safety, cancellation fencing and receipts.
export function createNativeToolExecutor({ executionContext = null, executionRoot, rootDir = null, traceLogger = null, artifactPrefix = null, abortSignal = null, agentId = null, sessionId = null, resolvedConversationId = null } = {}) {
  const routeFilesystem = createNativeFilesystemExecutionRouter({
    localExecute: async ({ tool, arguments: args }) => {
      if (tool === 'files_read') return readFileEnvelope(args);
      if (tool === 'files_list') return listFilesEnvelope(args);
      if (tool === 'files_find') return globEnvelope(args);
      if (tool === 'files_inspect') return statPathEnvelope(args);
      if (tool === 'files_search') return searchFilesEnvelope(args);
      if (tool === 'files_write') return writeFileEnvelope(args);
      if (tool === 'files_edit') return editFileEnvelope(args);
      if (tool === 'files_patch') return applyPatchEnvelope(args);
      throw new Error('native_filesystem_tool_unsupported');
    },
    remoteController: executionContext?.processExecutionController || null,
  });
  const executeFilesystem = async (action, args) => {
    const target = resolveNativeFilesystemExecutionTarget(executionContext || {});
    const traversal = action.tool === 'files_find' || action.tool === 'files_search';
    const unsupported = { tool: action.tool, ok: false, error: 'traversal_cursor_unsupported', dirPath: args.dirPath };
    if (traversal && action.cursor != null) {
      if (target.kind !== 'remote') return withExecutionProvenance(unsupported, target, executionContext, action.toolCallId);
      args.cursor = action.cursor;
    }
    // A separate hint keeps legacy gateways' non-paginated limits unchanged.
    if (traversal && target.kind === 'remote') {
      const requested = action.tool === 'files_find' ? args.maxEntries : args.maxMatches;
      if (!(requested > 0 && Number.isSafeInteger(requested) && requested <= TRAVERSAL_RECEIPT_ROWS)) {
        args.receiptPageSize = TRAVERSAL_RECEIPT_ROWS;
      }
    }
    if (traversal && target.kind === 'remote' && (agentId || sessionId || resolvedConversationId)) {
      args.traversalScope = createHash('sha256').update(JSON.stringify([
        agentId, sessionId, resolvedConversationId, target.providerId, target.targetId, executionContext?.selectedExecutionTargetId,
      ])).digest('hex');
    }
    const result = await routeFilesystem({ target, operation: { tool: action.tool, arguments: args } }, {
      parentRunId: executionContext?.parentRunId || traceLogger?.runId,
      toolCallId: action.toolCallId,
      workspaceRoot: executionRoot,
      // The remote router starts the Core tool span before resolving its carrier.
      telemetry: executionContext?.telemetry || null,
      traceContext: executionContext?.traceContext || null,
      abortSignal,
    });
    // A legacy provider may ignore an unknown argument and return page one.
    const ignored = traversal && action.cursor != null && result?.ok && typeof result.hasMore !== 'boolean';
    const receipt = withExecutionProvenance(ignored ? { ...unsupported, operationId: result.operationId } : result, target, executionContext, action.toolCallId);
    // Relative receipt paths belong to the workspace used for this dispatch.
    return target.kind === 'remote' && receipt ? { ...receipt, workspaceRoot: executionRoot } : receipt;
  };

  const workspacePath = (filePath) => {
    if (!filePath) return filePath;
    if (resolveNativeFilesystemExecutionTarget(executionContext || {}).kind === 'remote') return resolveRemotePath(filePath, executionRoot);
    if (path.isAbsolute(filePath)) return filePath;
    return path.resolve(executionRoot || rootDir || process.cwd(), filePath);
  };

  return async function executeNativeTool(action, { observedToolResults = [] } = {}) {
    if (action.executionTarget !== undefined) {
      const selected = selectOperationExecutionContext(executionContext, action.executionTarget);
      const root = selected?.target?.root || selected?.workspaceRoot || executionRoot;
      return createNativeToolExecutor({ executionContext: selected, executionRoot: root, rootDir, traceLogger, artifactPrefix, abortSignal, agentId, sessionId, resolvedConversationId })(
        { ...action, executionTarget: undefined }, { observedToolResults });
    }
    if (action.tool === 'shell_exec') {
      const target = resolveProcessExecutionTarget(executionContext || {});
      const assignmentId = executionContext?.selectedExecutionTargetId || executionContext?.defaultExecutionTargetId;
      const matches = row => row?.id === assignmentId && row?.kind === 'remote' && row.providerId === target.providerId && row.targetId === target.targetId;
      const assignment = executionContext?.executionTargets?.find(matches);
      const caller = executionContext?.agentId;
      const session = executionContext?.sessionId;
      const outputCaller = assignment && typeof caller === 'string' && caller && typeof session === 'string' && session && (!agentId || caller === agentId) && (!sessionId || session === sessionId)
        ? createHash('sha256').update(JSON.stringify([caller, session, assignmentId, target.providerId, target.targetId, assignment.workspaceRoot])).digest('hex') : null;
      if (action.outputRead !== undefined) {
        // A page lookup is never a dispatch, retry, or a local shell fallback.
        const { operationId, stream, offsetBytes = 0, maxBytes = 16384 } = action.outputRead || {};
        const controller = executionContext?.processExecutionController;
        const authorized = async () => {
          const current = await executionContext.resolveAgentRuntime(caller);
          return current?.agentId === caller && current.executionTargets?.some(row => matches(row) && row.workspaceRoot === assignment.workspaceRoot)
            && current.executionProviders?.get(target.providerId) === controller && !abortSignal?.aborted;
        };
        let receipt = { operationId, status: 'unavailable' };
        try {
          if (outputCaller && controller?.readProcessOutput && !action.command && !action.cwd && !Object.keys(action.protectedBindings || {}).length
            && /^shell-[a-f0-9]{24}$/.test(operationId) && ['stdout', 'stderr'].includes(stream)
            && Number.isSafeInteger(offsetBytes) && offsetBytes >= 0 && Number.isSafeInteger(maxBytes)
            && maxBytes >= 4 && maxBytes <= 16384 && await authorized()) {
            const page = await controller.readProcessOutput({ targetId: target.targetId, operationId, stream, offsetBytes, maxBytes, outputCaller });
            if (page?.operationId === operationId && await authorized()) {
              if (['expired', 'unavailable'].includes(page.status)) receipt = { operationId, status: page.status, reason: page.reason };
              else if (['complete', 'partial'].includes(page.status) && page.stream === stream && page.offsetBytes === offsetBytes
                && typeof page.text === 'string' && Buffer.byteLength(page.text) <= maxBytes) receipt = page;
            }
          }
        } catch { /* unavailable, including revocation or provider replacement */ }
        const { text: content, ...outputReceipt } = receipt;
        const ok = typeof content === 'string';
        return { result: withExecutionProvenance({ tool: 'shell_exec', ok, operationId, outputReceipt,
          ...(ok ? { content } : { error: `output_${receipt.status}` }) }, target, executionContext, action.toolCallId) };
      }
      const cwd = action.cwd && target.kind === 'local' ? path.resolve(action.cwd) : action.cwd || executionRoot;
      const traceDetails = {
        command: redactText(action.command).slice(0, 2000),
        cwd: redactText(cwd).slice(0, 1000),
        reason: typeof action.reason === 'string' ? action.reason.slice(0, 500) : null,
        workspaceRoot: executionRoot,
        executionTargetId: executionContext?.selectedExecutionTargetId || executionContext?.defaultExecutionTargetId || null,
        providerId: target.kind === 'remote' ? target.providerId : null,
      };
      const started = await traceLogger?.toolStart?.({
        ...traceDetails,
        tool: 'shell_exec',
        toolCallId: action.toolCallId || null,
        targetId: target.kind === 'remote' ? target.targetId : null,
        executionTarget: target.kind,
      });
      // The authoritative backend resolves protected references. Remote values
      // are passed only to the authenticated process controller, never embedded
      // in command text or ordinary process environment fields.
      const protectedInput = await resolveManagedProtectedBindings(action.protectedBindings, executionContext?.protectedValues, {
        caller: { agentId, sessionId, conversationId: resolvedConversationId },
        authorize: async (entry) => {
          const mod = activeModToolConnection(entry.providerId);
          if (!mod || mod !== entry.mod || !mod.tools.some((tool) => tool.name === entry.toolName)) return false;
          const mcp = executionContext?.stores?.mcp;
          if (!mcp) return false;
          const connection = await mcp.get(entry.providerId);
          const grants = await mcp.agentTools(agentId, {availableOnly:true});
          return Boolean(connection?.enabled && (mod.tools.find((tool) => tool.name === entry.toolName)?.availability === 'mod-authorized' || grants.some((grant) => grant.connectionId === entry.providerId && grant.toolName === entry.toolName && grant.enabled)));
        },
      });
      if (protectedInput.errors.length) {
        const result = { tool: 'shell_exec', ok: false, command: action.command, cwd, error: protectedInput.errors.join(','), protectedBindings: protectedInput.bindings };
        return { result, finishTrace: () => (traceLogger?.toolEnd || traceLogger?.tool)?.({
          ...traceDetails,
          tool: 'shell_exec',
          ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}),
          toolCallId: action.toolCallId || null,
          targetId: target.kind === 'remote' ? target.targetId : null,
          executionTarget: target.kind,
          ok: false,
          error: result.error,
        }) };
      }
      const process = {
        command: action.command,
        ...(action.timeoutMs !== undefined ? { timeoutMs: action.timeoutMs } : {}),
        ...(action.commandShell !== undefined ? { commandShell: action.commandShell } : {}),
        cwd,
        env: protectedInput.env,
        traceLogger,
        // This proposal boundary owns the one logical shell tool activity.
        // runExec still writes its usual stdout/stderr/result artifacts.
        emitToolEvents: !traceLogger,
        artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-shell_exec`,
        reason: action.reason,
        abortSignal,
        protectedValues: Object.values(protectedInput.env),
      };
      const routeProcess = executionContext?.processExecutionRouter || createProcessExecutionRouter({
        localExecute: runExec,
        remoteController: executionContext?.processExecutionController || null,
      });
      // Compute before dispatch: even a lost terminal response has a locator.
      const parentRunId = executionContext?.parentRunId || traceLogger?.runId;
      const locator = outputCaller && parentRunId && action.toolCallId
        ? processOperationId({ parentRunId, toolCallId: action.toolCallId }) : null;
      let result;
      try {
        result = await routeProcess({ target, process, protectedBindings: action.protectedBindings,
          ...(target.kind === 'remote' && protectedInput.bindings.length ? { protectedValues: protectedInput.env, protectedBindingMetadata: protectedInput.bindings } : {}) }, {
          parentRunId: executionContext?.parentRunId || traceLogger?.runId,
          toolCallId: action.toolCallId,
          ...(outputCaller ? { outputCaller } : {}),
          workspaceRoot: executionRoot,
          telemetry: executionContext?.telemetry || null,
          traceContext: executionContext?.telemetry?.traceContextForTool?.(executionContext?.parentRunId || traceLogger?.runId, action.toolCallId) || executionContext?.traceContext || null,
          abortSignal,
        });
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : /^remote_process_controller_unavailable$/.test(error?.message) ? error.message : 'process_dispatch_failed';
        result = { tool: 'shell_exec', ok: false, command: action.command, cwd: process.cwd, error: code, failureClass: 'tool_dispatch_failed' };
      }
      if (locator) {
        result = { ...result, operationId: locator, outputReceipt: {
          ...(result.outputReceipt || { status: 'unavailable', reason: result.failureClass ? 'outcome_unknown' : 'unsupported' }),
          operationId: locator,
        } };
      }
      if (protectedInput.bindings.length) result.protectedBindings = protectedInput.bindings;
      result = withExecutionProvenance(result, target, executionContext, action.toolCallId);
      return { result, finishTrace: () => (traceLogger?.toolEnd || traceLogger?.tool)?.({
        ...traceDetails,
        exitCode: result.exitCode ?? null,
        signal: result.signal || null,
        timedOut: result.timedOut === true,
        cancelled: result.cancelled === true,
        durationMs: result.durationMs,
        stdoutBytes: Buffer.byteLength(result.stdout || ''),
        stderrBytes: Buffer.byteLength(result.stderr || ''),
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated,
        artifacts: result.artifacts,
        operationId: result.execution?.operationId || result.operationId || null,
        tool: 'shell_exec',
        ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}),
        toolCallId: action.toolCallId || null,
        targetId: target.kind === 'remote' ? target.targetId : null,
        executionTarget: target.kind,
        ok: result.ok,
        error: result.error || null,
      }) };
    }

    if (action.tool === 'files_read') { return { result: await executeFilesystem(action, { filePath: workspacePath(action.filePath), workspaceRoot: executionRoot, rootDir, traceLogger, artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-read`, reason: action.reason, offsetBytes: action.offsetBytes ?? 0, ...(action.maxBytes ? { maxBytes: action.maxBytes } : {}) }) }; }
    if (action.tool === 'files_list') { return { result: await executeFilesystem(action, { dirPath: action.dirPath || executionRoot, workspaceRoot: executionRoot, maxDepth: action.maxDepth, maxEntries: action.maxEntries, traceLogger, rootDir, artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-list`, reason: action.reason }) }; }
    if (action.tool === 'files_find') { return { result: await executeFilesystem(action, { pattern: action.pattern, dirPath: action.dirPath || executionRoot, workspaceRoot: executionRoot, maxDepth: action.maxDepth, maxEntries: action.maxEntries, traceLogger, rootDir, artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-files_find`, reason: action.reason }) }; }
    if (action.tool === 'files_inspect') { return { result: await executeFilesystem(action, { path: workspacePath(action.path), workspaceRoot: executionRoot, traceLogger, rootDir, artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-stat`, reason: action.reason }) }; }
    if (action.tool === 'files_search') { return { result: await executeFilesystem(action, { query: action.query, dirPath: action.dirPath || executionRoot, workspaceRoot: executionRoot, maxDepth: action.maxDepth, maxMatches: action.maxMatches, traceLogger, rootDir, artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-search`, reason: action.reason }) }; }
    if (action.tool === 'git_status' || action.tool === 'git_diff') {
      const target = resolveProcessExecutionTarget(executionContext || {});
      const routeProcess = executionContext?.processExecutionRouter || createProcessExecutionRouter({
        localExecute: runExec,
        remoteController: executionContext?.processExecutionController || null,
      });
      const execute = (process) => routeProcess({ target, process }, {
        parentRunId: executionContext?.parentRunId || traceLogger?.runId,
        toolCallId: action.toolCallId,
        workspaceRoot: executionRoot,
        telemetry: executionContext?.telemetry || null,
        traceContext: executionContext?.telemetry?.traceContextForTool?.(executionContext?.parentRunId || traceLogger?.runId, action.toolCallId) || executionContext?.traceContext || null,
        abortSignal,
      });
      const envelope = action.tool === 'git_status' ? gitStatusEnvelope : gitDiffEnvelope;
      const result = await envelope({
        dirPath: action.dirPath || executionRoot, workspaceRoot: executionRoot, traceLogger, rootDir,
        artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-${action.tool}`, reason: action.reason, execute,
        toolCallId: action.toolCallId || null, executionTarget: target.kind,
        providerId: target.kind === 'remote' ? target.providerId : null,
        targetId: target.kind === 'remote' ? target.targetId : null,
      });
      return { result: withExecutionProvenance(result, target, executionContext, action.toolCallId) };
    }
    if (action.tool === 'files_edit') { return { result: await executeFilesystem(action, { filePath: workspacePath(action.filePath), oldText: action.oldText, newText: action.newText, workspaceRoot: executionRoot, traceLogger, rootDir, artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-edit`, reason: action.reason }) }; }

    if (action.tool === 'files_write') {
      return { result: await executeFilesystem(action, {
        filePath: workspacePath(action.filePath),
        content: action.content,
        workspaceRoot: executionRoot,
        traceLogger,
        artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-write`,
      }) };
    }

    if (action.tool === 'files_patch') {
      return { result: await executeFilesystem(action, {
        patch: action.patch,
        workspaceRoot: executionRoot,
        baseRoot: executionRoot,
        rootDir,
        traceLogger,
        artifactPrefix: `${artifactPrefix || 'proposal'}-${action.index}-patch`,
        observedToolResults,
      }) };
    }

    throw new Error('native_tool_unsupported');
  };
}
