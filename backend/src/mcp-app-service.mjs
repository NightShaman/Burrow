import { randomUUID } from 'node:crypto';
import { mcpAppDocumentPolicy } from './mcp-app-sandbox.mjs';
import path from 'node:path';
import { reviewProposalActions } from './action-safety.mjs';
import { executeReviewedProposalActions } from './proposal-execution.mjs';
import { createTraceLogger } from './trace-logger.mjs';
import { readMcpResource, publicMcpError } from './mcporter-adapter.mjs';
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
export function createMcpAppService({ stores, resolveAgentRuntime, readResource = readMcpResource, invokeMcp, sourceExists = hasMcpAppSource,
  traceForRpc = binding => createTraceLogger({ rootDir: path.dirname(binding.traceDir), runId: `mcp-app-rpc-${randomUUID()}`,
    sessionId: binding.sessionId, conversationId: binding.conversationId }) } = {}) {
  async function authorize(appId, signal) {
    signal?.throwIfAborted();
    const binding = await stores.mcpApps.get(appId);
    if (!binding || !await sourceExists(binding)) throw missing();
    const access = await stores.mcp.appAccess(binding.agentId, binding.connectionId);
    if (access.missing) throw missing();
    if (access.denied) throw forbidden();
    const { connection, grants } = access;
    const originTool = connection.tools.find(item => item.name === binding.toolName);
    if (!originTool || originTool._meta?.ui?.resourceUri !== binding.resourceUri) throw missing();
    if (!mcpVisibleTo(originTool, 'model') || !grants.has(`${binding.connectionId}:${binding.toolName}`)) throw forbidden();
    let agentRuntime;
    try { agentRuntime = await resolveAgentRuntime(binding.agentId); }
    catch (error) { if (error?.statusCode === 404) throw missing(); if (error?.statusCode === 409) throw forbidden(); throw error; }
    if (!agentRuntime || agentRuntime.agentId !== binding.agentId || agentRuntime.agent?.enabled === false
      || (agentRuntime.agent?.modAgent && agentRuntime.agent.modAgent.capabilities?.mcp !== true)) throw forbidden();
    signal?.throwIfAborted();
    return { binding, connection, grants, agentRuntime };
  }

  async function read(connection, uri, signal) {
    if (redactProtectedText(uri, mcpConnectionValues(connection)) !== uri) throw invalidResource();
    try {
      const { apiKey, headers, environmentVariables } = connection;
      const result = await readResource(connection, { uri, apiKey, headers, environmentVariables, signal });
      signal?.throwIfAborted();
      if (!Array.isArray(result?.contents) || !result.contents.length || !result.contents.every(item => mcpObject(item)
        && validMcpResourceUri(item.uri) && (typeof item.text === 'string') !== (typeof item.blob === 'string'))) throw invalidResource();
      return result;
    } catch (error) { if (signal?.aborted || error instanceof McpAppError) throw error; throw upstreamFailure(error); }
  }

  async function resource(appId, { parentOrigin, signal } = {}) {
    const { binding, connection } = await authorize(appId, signal);
    const result = await read(connection, binding.resourceUri, signal);
    const matching = result.contents.filter(item => item.uri === binding.resourceUri);
    if (matching.length !== 1) throw invalidResource();
    const [primary] = matching;
    const html = resourceHtml(primary);
    const secrets = mcpConnectionValues(connection);
    if (!html || redactProtectedText(html, secrets) !== html) throw invalidResource();
    const ui = mcpAppResourceUi(primary, parentOrigin, secrets);
    const approved = mcpAppDocumentPolicy({ parentOrigin, csp: ui.csp });
    if (Object.keys(approved.csp).length) ui.csp = approved.csp;
    else delete ui.csp;
    // Redact against current credentials too (they may have rotated since the
    // stored snapshot), without rerunning or accepting client-supplied context.
    const safe = safeMcpAppJson({ tool: binding.tool, input: binding.input, result: binding.result }, secrets);
    if (!safe || !mcpCallToolResult(safe.result) || safe.tool?.name !== binding.toolName) throw invalidResource();
    // Validate/redact all private context before issuing a read capability.
    signal?.throwIfAborted();
    const token = await stores.mcpApps.createDocument({ appId, parentOrigin, html, policy: approved.policy });
    const logger = traceForRpc(binding);
    try { await logger.event('mcp-app-csp', { appId, sourceRunId: binding.runId, sourceActivityId: binding.activityId, csp: approved.csp }); }
    finally { await logger.terminal(); }
    return { ok: true, app: { mimeType: MCP_APP_MIME, documentUrl: `/_burrow/mcp-app-document/${token}`, html, ...safe, ...(Object.keys(ui).length ? { ui } : {}) } };
  }

  async function document(token, { parentOrigin } = {}) {
    const snapshot = await stores.mcpApps.getDocument(token);
    if (!snapshot || snapshot.parentOrigin !== parentOrigin) throw missing();
    // The read-only capability replaces cookies only for this exact HTML. It
    // cannot replace the authenticated RPC authority or revive a revoked grant.
    const { connection } = await authorize(snapshot.appId);
    if (redactProtectedText(snapshot.html, mcpConnectionValues(connection)) !== snapshot.html) throw missing();
    return snapshot;
  }

  async function rpc(appId, body, { signal } = {}) {
    const { method, params } = requestMethod(body);
    const { binding, connection, grants, agentRuntime } = await authorize(appId, signal);
    if (method === 'resources/read') {
      const logger = traceForRpc(binding);
      const secrets = mcpConnectionValues(connection);
      // Resource arguments remain opaque upstream. Receipts omit query/fragment
      // data and redact credentials/references. Bodies and raw errors are never logged.
      const trace = safeMcpAppJson({ appId, sourceRunId: binding.runId, sourceActivityId: binding.activityId, method,
        resourceUri: params.uri.split(/[?#]/, 1)[0] }, secrets);
      try {
        await logger.event('mcp-app-rpc', trace);
        const result = await read(connection, params.uri, signal);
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
          : ['mcp_app_resource_invalid', 'mcp_app_upstream_failed', 'mcp_runtime_timeout'].includes(error?.message) ? error.message : 'mcp_app_request_failed';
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
    if (!ok) throw forbidden();
    const logger = traceForRpc(binding);
    let result;
    let execution;
    try {
      await logger.event('mcp-app-rpc', { appId, sourceRunId: binding.runId, sourceActivityId: binding.activityId, method });
      execution = await executeReviewedProposalActions({ actions: [action], reviews, executionContext, traceLogger: logger,
        agentId: binding.agentId, sessionId: binding.sessionId, conversationId: binding.conversationId, abortSignal: signal,
        invokeMcp, mcpSurface: 'app', onMcpAppResult: value => { result = value; } });
    } finally { await logger.terminal(); }
    signal?.throwIfAborted();
    if (result) return { ok: true, result }; // isError:true is a valid MCP result, not transport failure.
    if (execution.skipped.length) throw forbidden();
    const error = execution.toolResults[0]?.error;
    if (error === 'mcp_sensitive_response_withheld') throw appError(error, 422);
    if (['mcp_provider_not_available', 'mcp_tool_not_granted', 'mcp_tool_not_found'].includes(error)) throw forbidden();
    throw upstreamFailure(new Error(error));
  }
  return { resource, rpc, document };
}
