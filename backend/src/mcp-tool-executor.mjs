import { inlineProjectSkills } from './inline-project-skills.mjs';
import { isCoreResponseOverflow } from './core-api-dispatch.mjs';
import { captureCallingThread } from './calling-thread-evidence.mjs';
import { mcpAppActivity, mcpAppDescriptor, mcpCallToolResult, mcpConnectionValues, mcpObject, modelMcpOutput,
  safeMcpAppJson, validMcpResourceUri, MAX_MCP_APP_ARGUMENT_BYTES, MAX_MCP_APP_RESULT_BYTES } from './mcp-app-protocol.mjs';
import { mcpAppSourceName } from './postgres-mcp-app-store.mjs';
import { redactProtectedText } from './redaction.mjs';
import { persistMcpImages } from './mcp-image-content.mjs';
import { invokeMcpTool, publicMcpError, publicMcpFailureDetail } from './mcporter-adapter.mjs';
import { grantedMcpTool, mcpCapabilitiesReceipt, mcpProvidersReceipt } from './mcp-menu.mjs';
import { requireBoundModTool, ModProviderUnavailableError } from './mod-agent-tools.mjs';
import { credentialProducer, protectMcpOutput, protectToolOutput } from './protected-values.mjs';

// burrow_api_request returns the Core HTTP response inside a successful MCP call.
function coreHttpReceipt(action, output, secrets) {
  if (action.mcpToolName !== 'burrow_api_request') return {};
  let response = output?.structuredContent ?? output;
  if (!output?.structuredContent && Array.isArray(output?.content)) {
    if (output.content.length !== 1 || output.content[0]?.type !== 'text') return {};
    try { response = JSON.parse(output.content[0].text); } catch { return {}; }
  }
  if (typeof response?.ok !== 'boolean' || !Number.isInteger(response.status)
      || response.status < 100 || response.status > 599) return {};
  const { method = 'GET', path } = action.mcpArguments || {};
  const route = typeof path === 'string' ? redactProtectedText(path, secrets).split(/[?#]/, 1)[0] : '';
  const verb = typeof method === 'string' ? method.toUpperCase() : '';
  const target = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(verb) && redactProtectedText(method, secrets) === method
    && (route === '/api' || route.startsWith('/api/')) ? verb + ' ' + route : null;
  const code = response.body?.error;
  return { operationOk: response.ok, httpStatus: response.status,
    ...(target ? { operationTarget: target } : {}),
    ...(response.ok === false && typeof code === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(code)
      && redactProtectedText(code, secrets) === code ? { toolErrorCode: code } : {}) };
}

async function recordMcpApp({ action, selected, store, agentId, sessionId, conversationId, activityId, traceLogger, uiResult, credentialValues, abortSignal }) {
  const resourceUri = selected.tool._meta?.ui?.resourceUri;
  if (!store || !agentId || !sessionId || !activityId || !traceLogger?.artifact || !traceLogger.traceDir || !traceLogger.runId
      || !validMcpResourceUri(resourceUri, { ui: true }) || redactProtectedText(resourceUri, credentialValues) !== resourceUri) return null;
  const input = safeMcpAppJson(mcpObject(action.mcpArguments) ? action.mcpArguments : {}, credentialValues, MAX_MCP_APP_ARGUMENT_BYTES);
  const { description, ...definition } = selected.tool;
  const tool = safeMcpAppJson({ ...definition, ...(description ? { description } : {}) }, credentialValues, 256 * 1024);
  if (!input || !tool || tool.name !== selected.tool.name || !mcpObject(tool.inputSchema) || tool._meta?.ui?.resourceUri !== resourceUri) return null;
  let appId;
  try {
    abortSignal?.throwIfAborted();
    appId = await store.create({ agentId, sessionId, conversationId: conversationId || sessionId,
      runId: traceLogger.runId, activityId, toolCallId: action.toolCallId || null, traceDir: traceLogger.traceDir,
      connectionId: selected.connection.id, toolName: selected.tool.name, resourceUri, tool, input, result: uiResult });
    abortSignal?.throwIfAborted();
    await traceLogger.artifact(mcpAppSourceName(appId), appId);
    abortSignal?.throwIfAborted();
    return mcpAppDescriptor({ appId, resourceUri, title: tool.title || tool.name, provider: redactProtectedText(selected.connection.name, credentialValues) });
  } catch {
    if (appId) await store.remove(appId).catch(() => {});
    // Optional UI must not erase ordinary MCP output. Do not serialize the
    // caught error: database diagnostics may contain provider payloads.
    if (!abortSignal?.aborted) await traceLogger.event?.('mcp-app-persistence-failed', { activityId }).catch(() => {});
    return null;
  }
}

// Concrete MCP implementation. Dispatch authorization, cancellation and receipts
// remain the caller's responsibility; grant and live mod checks are local here.
export async function executeMcpTool({ action, modelConfig = null, executionContext = null, agentId = null, sessionId = null, conversationId = null, resolvedConversationId = null, workspaceRoot = null, rootDir = null, abortSignal = null, traceLogger = null, invokeMcp = invokeMcpTool, surface = 'model' } = {}) {
  const cutoff = Date.now();
  if (action.tool === 'mcp_call') {
    if (resolvedConversationId != null && conversationId != null && resolvedConversationId !== conversationId)
      throw new Error('tool_caller_identity_mismatch');
    conversationId ??= resolvedConversationId;
    resolvedConversationId = conversationId;
  }
  if (action.tool === 'mcp_providers') return { result: mcpProvidersReceipt({ connections: executionContext?.mcpConnections, grants: executionContext?.mcpTools, agentId }) };
  if (action.tool === 'mcp_capabilities') return { result: mcpCapabilitiesReceipt({ connections: executionContext?.mcpConnections, grants: executionContext?.mcpTools, provider: action.mcpProvider, query: action.query, cursor: action.cursor, limit: action.limit }) };
  if (action.tool !== 'mcp_call') throw new Error('mcp_tool_unsupported');
  let selected = grantedMcpTool({ connections: executionContext?.mcpConnections, grants: executionContext?.mcpTools, provider: action.mcpProvider, toolName: action.mcpToolName, surface });
  const started = await traceLogger?.toolStart?.({ tool: 'mcp_call', toolCallId: action.toolCallId || null, provider: action.mcpProvider, mcpToolName: action.mcpToolName, connectionId: selected.connection?.id || null });
  let result;
  let mcpAppResult = null;
  let mcpApp = null;
  let accessError = selected.error;
  try {
    if (selected.error) throw new Error(selected.error);
    if (selected.connection.transport === 'mod') {
      // Reviews and discovery are snapshots. A revoked grant must fail even
      // when a queued action executes later in the same turn.
      const mcp = executionContext?.stores?.mcp;
      if (!mcp) throw new Error('mcp_store_required');
      const { id, mod } = selected.connection;
      const connection = await mcp.get(id);
      if (!connection?.enabled) throw new ModProviderUnavailableError();
      requireBoundModTool(id, mod, action.mcpToolName);
      const grants = await mcp.agentTools(agentId, {availableOnly:true});
      // A replacement can remove the tool from available grants during lookup.
      const tool = requireBoundModTool(id, mod, action.mcpToolName);
      if (tool.availability !== 'mod-authorized' && !grants.some((grant) => grant.connectionId === selected.connection.id && grant.toolName === action.mcpToolName && grant.enabled)) throw new Error('mcp_tool_not_granted');
    } else if (agentId && executionContext?.stores?.mcp?.appAccess) {
      // The turn snapshot constrains what can be used; a live recheck may
      // revoke it but cannot add new authority. Visibility may change during
      // discovery even if the same grant row and tool name still exist.
      const live = await executionContext.stores.mcp.appAccess(agentId, selected.connection.id);
      if (!live.connection) {
        accessError = live.missing ? 'mcp_provider_not_available' : 'mcp_tool_not_granted';
        throw new Error(accessError);
      }
      const current = grantedMcpTool({ connections: new Map([[selected.connection.id, live.connection]]),
        grants: live.grants, provider: selected.connection.id, toolName: action.mcpToolName, surface });
      if (current.error) { accessError = current.error; throw new Error(accessError); }
      selected = current;
    }
    abortSignal?.throwIfAborted();
    const evidenceRef = await captureCallingThread({ action, modelConfig, connection: selected.connection, context: executionContext, agentId, sessionId, conversationId, cutoff, surface });
    // Only a matched IPC result (including handler error) settles a dispatched
    // call. A timeout, cancellation or lost ACK may still lead to admission.
    const threadLifecycle = evidenceRef ? { awaitingReply: false, writes: new Set() } : undefined;
    let output;
    try {
      abortSignal?.throwIfAborted();
      output = selected.connection.transport === 'mod'
        ? await selected.connection.invoke(action.mcpToolName, action.mcpArguments, { threadLifecycle, context: { ...(evidenceRef ? { callingThreadEvidenceRef: evidenceRef } : {}), agentId, sessionId, conversationId, runId: executionContext?.parentRunId || null, followThroughOrigin: executionContext?.followThroughOrigin || null }, abortSignal })
        : await invokeMcp(selected.connection, { apiKey: selected.connection.apiKey, headers: selected.connection.headers, environmentVariables: selected.connection.environmentVariables, toolName: action.mcpToolName, arguments: action.mcpArguments, preserveContentResults: true, signal: abortSignal, ...(surface === 'app' ? { maxStdoutBytes: MAX_MCP_APP_RESULT_BYTES } : {}) });
    } finally {
      if (threadLifecycle && !threadLifecycle.awaitingReply) {
        const discard = async () => {
          try { await executionContext.stores.minions.discardUnadmittedThreadView(selected.connection.mod.id, evidenceRef); }
          catch { /* Cleanup must not replace the invocation outcome. */ }
        };
        // An unawaited settings write can outlive the handler. Don't delay
        // delivery of its result, or check admission ahead of that write.
        if (threadLifecycle.writes.size) void Promise.allSettled(threadLifecycle.writes).then(discard);
        else await discard();
      }
    }
    const protectedOutput = selected.connection.transport === 'mod'
      ? protectToolOutput(output, { registry: executionContext?.protectedValues,
        managedIssuer: (declaration) => {
          if (!agentId || !executionContext?.protectedValues || typeof selected.connection.resolveProtectedReference !== 'function') return null;
          return { managed: true, reference: declaration.reference, version: declaration.version,
            providerId: selected.connection.id,
            toolName: action.mcpToolName, mod: selected.connection.mod,
            caller: { agentId, sessionId, conversationId: resolvedConversationId },
            resolve: (reference, caller) => selected.connection.resolveProtectedReference(action.mcpToolName, reference, caller) };
        } })
      : protectMcpOutput(output, { provider: selected.connection.name, toolName: action.mcpToolName, mcpArguments: action.mcpArguments, registry: executionContext?.protectedValues });
    const withheld = protectedOutput.protection.status === 'withheld';
    const appCandidate = selected.connection.transport !== 'mod' && (surface === 'app' || selected.tool._meta?.ui?.resourceUri);
    let credentialValues = null;
    if (appCandidate && !withheld) {
      credentialValues = mcpConnectionValues(selected.connection, executionContext?.protectedValues);
      const standard = mcpCallToolResult(protectedOutput.safeOutput, credentialValues);
      if (standard) mcpAppResult = safeMcpAppJson(standard, credentialValues);
    }
    const modelOutput = selected.connection.transport === 'mod' ? protectedOutput.safeOutput : modelMcpOutput(protectedOutput.safeOutput, mcpConnectionValues(selected.connection));
    const protectedValues = protectedOutput.protectedValues.filter(item => selected.connection.transport === 'mod' || !item.field.split('.').includes('_meta'));
    const imageResult = await persistMcpImages(modelOutput, {
      agentWorkspaceRoot: executionContext?.agentWorkspaceRoot || workspaceRoot || rootDir,
      retentionDays: executionContext?.stores?.albdruck ? (await executionContext.stores.albdruck.readRetention()).attachmentDays : 30,
    });
    const isError = imageResult.output?.isError === true;
    result = {
      tool: 'mcp_call', ok: !withheld && !isError, provider: selected.connection.name, mcpToolName: action.mcpToolName, connectionId: selected.connection.id,
      output: imageResult.output,
      ...(protectedOutput.protection.status === 'clear' && !isError
        ? coreHttpReceipt(action, imageResult.output, mcpConnectionValues(selected.connection, executionContext?.protectedValues)) : {}),
      ...(imageResult.attachments.length ? { attachments: imageResult.attachments } : {}),
      ...(isError ? { error: 'mcp_tool_failed' } : {}),
      protection: protectedOutput.protection,
      ...(withheld ? { error: 'mcp_sensitive_response_withheld' } : {}),
      ...(protectedValues.length ? { protectedValues } : {}),
    };
    if (surface === 'model' && result.ok && selected.connection.transport === 'mod' &&
        output?.ok === true && output.projectSkillBinding && selected.connection.mod.contributions?.taskBoard?.projectContext) {
      // Do not turn a committed operation into a retry on guidance failure.
      try {
        const guidance = await inlineProjectSkills({ stores:executionContext.stores, owner:selected.connection.mod.id,
          agentId,sessionId,binding:output.projectSkillBinding });
        if (guidance) result.projectGuidance = guidance;
      } catch { result.projectGuidance = {error:'project_guidance_unavailable'}; }
    }
    // A model-only tool may still attach its view. App visibility controls
    // calls *from* the View, not this already-completed model invocation.
    if (mcpAppResult && surface === 'model') {
      mcpApp = await recordMcpApp({ action, selected, store: executionContext?.stores?.mcpApps,
        agentId, sessionId: sessionId || executionContext?.sessionId, conversationId: resolvedConversationId || traceLogger?.conversationId,
        activityId: started?.payload?.activityId, traceLogger, uiResult: mcpAppResult, credentialValues, abortSignal });
      mcpAppResult = null;
      if (mcpApp) result[mcpAppActivity] = mcpApp;
    }
  } catch (error) {
    if (error instanceof ModProviderUnavailableError) accessError = 'mcp_provider_not_available';
    const overflow = !accessError && selected.connection?.transport === 'mod' && isCoreResponseOverflow(error);
    const sensitiveProducer = credentialProducer({ provider: selected.connection?.name || action.mcpProvider, toolName: action.mcpToolName, mcpArguments: action.mcpArguments });
    result = {
      tool: 'mcp_call', ok: false, provider: action.mcpProvider, mcpToolName: action.mcpToolName, connectionId: selected.connection?.id || null,
      ...(overflow ? { error: 'core_api_response_too_large', outcome: 'unknown', retrySafe: false,
        message: 'The operation may have completed. Verify its outcome before retrying.' } : {
        error: accessError || (selected.connection?.transport === 'mod' ? (error?.message === 'mcp_tool_not_granted' ? 'mcp_tool_not_granted' : 'mcp_tool_failed') : publicMcpError(error, 'mcp_tool_failed')),
      }),
      // Credential providers may place retrieved values in an isError text
      // payload. That payload has not crossed the protection adapter, so do
      // not project free-form diagnostics from it into model-visible state.
      ...(surface === 'app' || selected.connection?.transport === 'mod' || sensitiveProducer || selected.tool?._meta?.ui?.resourceUri ? {} : publicMcpFailureDetail(error, mcpConnectionValues(selected.connection))),
    };
  }
  return { result, ...(surface === 'app' && mcpAppResult && result.output !== undefined ? { mcpAppResult } : {}), finishTrace: () => (traceLogger?.toolEnd || traceLogger?.tool)?.({ tool: 'mcp_call', toolCallId: action.toolCallId || null, ...(started?.payload?.activityId ? { activityId: started.payload.activityId } : {}), ok: result.ok, provider: result.provider, mcpToolName: result.mcpToolName, connectionId: result.connectionId, error: result.error || null, ...(mcpApp ? { mcpApp } : {}) }) };
}
