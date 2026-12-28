import { restoredTracePath } from './restored-trace-path.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { MCP_APP_RELAY_PATH, mcpAppDocumentPolicy } from './mcp-app-sandbox.mjs';
import path from 'node:path';
import { reviewProposalActions } from './action-safety.mjs';
import { executeReviewedProposalActions } from './proposal-execution.mjs';
import { createTraceLogger } from './trace-logger.mjs';
import { invokeMcpTool, readMcpResource, publicMcpError } from './mcporter-adapter.mjs';
import { grantedMcpTool } from './mcp-menu.mjs';
import { hasMcpAppSource } from './postgres-mcp-app-store.mjs';
import { protectToolOutput } from './protected-values.mjs';
import { redactProtectedText } from './redaction.mjs';
import { MCP_APP_MIME, MAX_MCP_APP_ARGUMENT_BYTES, mcpAppResourceUi, mcpCallToolResult, mcpConnectionValues, mcpObject,
  mcpVisibleTo, resourceHtml, safeMcpAppJson, validMcpResourceUri } from './mcp-app-protocol.mjs';

export class McpAppError extends Error {
  constructor(message, statusCode) { super(message); this.statusCode = statusCode; }
}
const appError = (error, status) => new McpAppError(error, status);
const missing = () => appError('mcp_app_not_found', 404);
const forbidden = () => appError('mcp_app_access_denied', 403);
const invalidResource = () => appError('mcp_app_resource_invalid', 422);
const keysWithin = (object, keys) => mcpObject(object) && Object.keys(object).every(key => keys.includes(key));

function requestMethod(body) {
  const invalid = () => appError('mcp_app_rpc_invalid', 400);
  if (!keysWithin(body, ['method', 'params'])) throw invalid();
  const { method, params } = body;
  if (method === 'tools/call') {
    if (!keysWithin(params, ['name', 'arguments']) || typeof params.name !== 'string' || !params.name || params.name.length > 240 || params.name.trim() !== params.name || /[\x00-\x1f\x7f]/.test(params.name)
      || (params.arguments !== undefined && (!mcpObject(params.arguments) || Buffer.byteLength(JSON.stringify(params.arguments)) > MAX_MCP_APP_ARGUMENT_BYTES))) throw invalid();
  } else if (method === 'resources/read') {
    if (!keysWithin(params, ['uri']) || !validMcpResourceUri(params.uri)) throw invalid();
  } else throw invalid();
  return { method, params };
}

function upstreamFailure(error) {
  if (error?.message === 'mcp_resource_invalid' || error?.message === 'mcp_response_too_large') return invalidResource();
  if (publicMcpError(error) === 'mcp_runtime_timeout') return appError('mcp_runtime_timeout', 504);
  return appError('mcp_app_upstream_failed', 502);
}

// Private, bound invocation service. No browser argument controls the caller,
// provider, credentials, originating run, or (on the initial load) URI.
export function createMcpAppService({ stores, resolveAgentRuntime, readResource = readMcpResource, invokeMcp = invokeMcpTool, sourceExists = hasMcpAppSource, traceState,
  traceForRpc = binding => createTraceLogger({ rootDir: path.dirname(binding.traceDir), runId: `mcp-app-rpc-${randomUUID()}`,
    sessionId: binding.sessionId, conversationId: binding.conversationId }) } = {}) {
  function checkAdmission(signal, assertListenerCurrent) {
    signal?.throwIfAborted();
    assertListenerCurrent?.();
  }

  async function authorize(appId, signal, assertListenerCurrent) {
    const check = () => checkAdmission(signal, assertListenerCurrent);
    check();
    let binding = await stores.mcpApps.get(appId);
    check();
    if (!binding) throw missing();
    let agentRuntime;
    try { agentRuntime = await resolveAgentRuntime(binding.agentId); }
    catch (error) { check(); if (error?.statusCode === 404) throw missing(); if (error?.statusCode === 409) throw forbidden(); throw error; }
    check();
    if (!agentRuntime || agentRuntime.agentId !== binding.agentId || agentRuntime.agent?.enabled === false
      || (agentRuntime.agent?.modAgent && agentRuntime.agent.modAgent.capabilities?.mcp !== true)) throw forbidden();
    if (traceState) {
      const traceDir = restoredTracePath(await traceState(),binding);
      check();
      if (!traceDir) throw missing();
      binding = {...binding,traceDir};
    }
    const exists = await sourceExists(binding);
    check();
    if (!exists) throw missing();
    const access = await stores.mcp.appAccess(binding.agentId, binding.connectionId);
    check();
    if (access.missing) throw missing();
    if (access.denied) throw forbidden();
    const { connection, grants } = access;
    const originTool = connection.tools.find(item => item.name === binding.toolName);
    if (!originTool || originTool._meta?.ui?.resourceUri !== binding.resourceUri) throw missing();
    if (!mcpVisibleTo(originTool, 'model') || !grants.has(`${binding.connectionId}:${binding.toolName}`)) throw forbidden();
    return { binding, connection, grants, agentRuntime };
  }

  async function read(connection, uri, signal, secrets = mcpConnectionValues(connection)) {
    signal?.throwIfAborted();
    if (redactProtectedText(uri, secrets) !== uri) throw invalidResource();
    try {
      const { apiKey, headers, environmentVariables } = connection;
      const result = await readResource(connection, { uri, apiKey, headers, environmentVariables, signal });
      signal?.throwIfAborted();
      if (!Array.isArray(result?.contents) || !result.contents.length || !result.contents.every(item => mcpObject(item)
        && validMcpResourceUri(item.uri) && (typeof item.text === 'string') !== (typeof item.blob === 'string'))) throw invalidResource();
      return result;
    } catch (error) { if (signal?.aborted || error instanceof McpAppError) throw error; throw upstreamFailure(error); }
  }

  async function resource(appId, { parentOrigin, sandboxOrigin, listenerGeneration, signal, assertListenerCurrent } = {}) {
    if (!listenerGeneration || !sandboxOrigin || sandboxOrigin === parentOrigin) throw appError('mcp_app_sandbox_unavailable', 503);
    const { binding, connection } = await authorize(appId, signal, assertListenerCurrent);
    checkAdmission(signal, assertListenerCurrent);
    const result = await read(connection, binding.resourceUri, signal);
    const afterRead = await authorize(appId, signal, assertListenerCurrent);
    const matching = result.contents.filter(item => item.uri === binding.resourceUri);
    if (matching.length !== 1) throw invalidResource();
    const [primary] = matching;
    const html = resourceHtml(primary);
    const secrets = [...mcpConnectionValues(connection), ...mcpConnectionValues(afterRead.connection)];
    if (!html || redactProtectedText(html, secrets) !== html) throw invalidResource();
    const ui = mcpAppResourceUi(primary, parentOrigin, secrets);
    const approved = mcpAppDocumentPolicy({ parentOrigin, csp: ui.csp });
    if (Object.keys(approved.csp).length) ui.csp = approved.csp;
    else delete ui.csp;
    // Redact against current credentials too (they may have rotated since the
    // stored snapshot), without rerunning or accepting client-supplied context.
    const safeContext = values => {
      const result = mcpCallToolResult(binding.result, values);
      if (!result) throw invalidResource();
      const safe = safeMcpAppJson({ tool: binding.tool, input: binding.input, result }, values);
      if (!safe || !mcpCallToolResult(safe.result) || safe.tool?.name !== binding.toolName) throw invalidResource();
      return safe;
    };
    safeContext(secrets);
    signal?.throwIfAborted();
    const bootstrapId = randomBytes(32).toString('base64url');
    const token = await stores.mcpApps.createDocument({ appId, parentOrigin, html, policy: approved.policy, sandboxOrigin, bootstrapId, listenerGeneration });
    const logger = traceForRpc(binding);
    try { await logger.event('mcp-app-csp', { appId, sourceRunId: binding.runId, sourceActivityId: binding.activityId, csp: approved.csp }); }
    finally { await logger.terminal(); }
    // The provider read may finish after revocation. Check again before
    // returning the HTML or the capability to the browser.
    const current = await authorize(appId, signal, assertListenerCurrent);
    checkAdmission(signal, assertListenerCurrent);
    const currentSecrets = [...secrets, ...mcpConnectionValues(current.connection)];
    const serializedUi = JSON.stringify(ui);
    if (redactProtectedText(html, currentSecrets) !== html ||
      redactProtectedText(serializedUi, currentSecrets) !== serializedUi) throw invalidResource();
    const safe = safeContext(currentSecrets);
    return { ok: true, app: { mimeType: MCP_APP_MIME, sandboxUrl: `${sandboxOrigin}${MCP_APP_RELAY_PATH}/${token}`, bootstrapId, html, ...safe, ...(Object.keys(ui).length ? { ui } : {}) } };
  }

  async function document(token) {
    const snapshot = await stores.mcpApps.getDocument(token);
    if (!snapshot?.sandboxOrigin || !snapshot.bootstrapId || !snapshot.listenerGeneration) throw missing();
    // The read-only capability replaces cookies only for this exact HTML. It
    // cannot replace the authenticated RPC authority or revive a revoked grant.
    const { connection } = await authorize(snapshot.appId);
    if (redactProtectedText(snapshot.html, mcpConnectionValues(connection)) !== snapshot.html) throw missing();
    return snapshot;
  }

  async function rpc(appId, body, { signal, assertListenerCurrent } = {}) {
    const { method, params } = requestMethod(body);
    const { binding, connection, grants, agentRuntime } = await authorize(appId, signal, assertListenerCurrent);
    if (method === 'resources/read') {
      const logger = traceForRpc(binding);
      const initialSecrets = mcpConnectionValues(connection);
      const receipt = { appId, sourceRunId: binding.runId, sourceActivityId: binding.activityId, method };
      let trace = safeMcpAppJson(receipt, initialSecrets);
      try {
        await logger.event('mcp-app-rpc', trace);
        const current = await authorize(appId, signal, assertListenerCurrent);
        const secrets = [...initialSecrets, ...mcpConnectionValues(current.connection)];
        // Record the URI only with the dispatch credentials available for
        // redaction. The provider still receives the original URI.
        trace = safeMcpAppJson({ ...receipt, resourceUri: params.uri.split(/[?#]/, 1)[0] }, secrets);
        checkAdmission(signal, assertListenerCurrent);
        const result = await read(current.connection, params.uri, signal, secrets);
        // A binary resource is opaque; at minimum recognize explicit secret
        // markup/known credentials in UTF-8 (including base64-wrapped HTML).
        for (const item of result.contents) {
          const candidate = typeof item.blob === 'string' ? Buffer.from(item.blob, 'base64').toString('utf8') : item.text;
          if (redactProtectedText(candidate, secrets) !== candidate) throw invalidResource();
        }
        const protectedResult = protectToolOutput(result);
        const safe = safeMcpAppJson(protectedResult.safeOutput, secrets);
        if (!safe || !Array.isArray(safe.contents)) throw invalidResource();
        await logger.event('mcp-app-rpc-result', { ...trace, ok: true });
        return { ok: true, result: safe };
      } catch (error) {
        const code = signal?.aborted ? 'mcp_app_request_cancelled'
          : ['mcp_app_resource_invalid', 'mcp_app_sandbox_unavailable', 'mcp_app_upstream_failed', 'mcp_runtime_timeout'].includes(error?.message) ? error.message : 'mcp_app_request_failed';
        await logger.event('mcp-app-rpc-result', { ...trace, ok: false, error: code });
        throw error;
      } finally { await logger.terminal(); }
    }

    const mcpConnections = new Map([[binding.connectionId, connection]]);
    if (grantedMcpTool({ connections: mcpConnections, grants, provider: binding.connectionId, toolName: params.name, surface: 'app' }).error) throw forbidden();
    const action = { tool: 'mcp_call', index: 0, toolCallId: `mcp-app-${randomUUID()}`, mcpProvider: binding.connectionId,
      mcpToolName: params.name, mcpArguments: params.arguments || {} };
    const executionContext = { stores, agentId: binding.agentId, sessionId: binding.sessionId, conversationId: binding.conversationId,
      parentRunId: binding.runId, agentRuntime, resolveAgentRuntime, agentWorkspaceRoot: agentRuntime.agentWorkspaceRoot,
      mcpTools: grants, mcpConnections, protectedValues: new Map(), abortSignal: signal };
    const { reviews, ok } = await reviewProposalActions({ actions: [action], executionContext, mcpSurface: 'app', signal });
    checkAdmission(signal, assertListenerCurrent);
    if (!ok) throw forbidden();
    const logger = traceForRpc(binding);
    let result;
    let execution;
    let dispatchFailure;
    let dispatched = false;
    try {
      await logger.event('mcp-app-rpc', { appId, sourceRunId: binding.runId, sourceActivityId: binding.activityId, method });
      checkAdmission(signal, assertListenerCurrent);
      execution = await executeReviewedProposalActions({ actions: [action], reviews, executionContext, traceLogger: logger,
        agentId: binding.agentId, sessionId: binding.sessionId, conversationId: binding.conversationId, abortSignal: signal,
        invokeMcp: async (_connection, options) => {
          let current;
          try {
            current = await authorize(appId, signal, assertListenerCurrent);
            const target = grantedMcpTool({ connections: new Map([[binding.connectionId, current.connection]]),
              grants: current.grants, provider: binding.connectionId, toolName: action.mcpToolName, surface: 'app' });
            if (target.error) throw forbidden();
            checkAdmission(signal, assertListenerCurrent);
          }
          catch (error) { dispatchFailure = error; throw error; }
          const { apiKey, headers, environmentVariables } = current.connection;
          // The executor projects the response using its own connection
          // snapshot. Include credentials from both service snapshots too.
          for (const value of [...mcpConnectionValues(connection), ...mcpConnectionValues(current.connection)]) {
            executionContext.protectedValues.set(Symbol(), { value });
          }
          dispatched = true;
          return invokeMcp(current.connection, { ...options, apiKey, headers, environmentVariables });
        }, mcpSurface: 'app', onMcpAppResult: value => { result = value; } });
    } finally { await logger.terminal(); }
    signal?.throwIfAborted();
    if (!dispatched) assertListenerCurrent?.();
    if (dispatchFailure) throw dispatchFailure;
    if (result) return { ok: true, result }; // isError:true is a valid MCP result, not transport failure.
    if (execution.skipped.length) throw forbidden();
    const error = execution.toolResults[0]?.error;
    if (error === 'mcp_sensitive_response_withheld') throw appError(error, 422);
    if (['mcp_provider_not_available', 'mcp_tool_not_granted', 'mcp_tool_not_found'].includes(error)) {
      // The executor can reject before calling the wrapper. Preserve the
      // originating App's 404 if its binding no longer exists or matches.
      await authorize(appId, signal, assertListenerCurrent);
      throw forbidden();
    }
    throw upstreamFailure(new Error(error));
  }
  return { resource, rpc, document };
}
