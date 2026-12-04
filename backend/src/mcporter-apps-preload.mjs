// Small, version-pinned extension of the installed mcporter integration. Its
// public runtime currently has no client capability option and drops Tool._meta
// before discovery, and loses operational budgets at several boundaries. Do not modify the shared install or connect around its
// managed daemon. Remove this shim once those hooks are public upstream.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';

// Per-operation scope also works in the shared daemon without mixing concurrent
// callers. Requests consume their caller budget; cached negotiation has a
// separate cache-owned lifetime while each caller budgets its own wait.
const deadlines = new AsyncLocalStorage();
const operationTimeouts = new WeakSet();
function deadlineError() {
  const error = new Error('mcp_runtime_timeout');
  operationTimeouts.add(error);
  return error;
}
function checkBudget(scope = deadlines.getStore()) {
  if (!scope) return;
  scope.signal?.throwIfAborted();
  if (scope.deadline <= Date.now()) throw deadlineError();
}
function invocationDeadline(timeoutMs) {
  const inherited = deadlines.getStore()?.deadline;
  const supplied = Number(process.env.BURROW_MCP_DEADLINE);
  return Math.min(inherited ?? (Number.isSafeInteger(supplied) && supplied > 0 ? supplied : Infinity), Date.now() + (timeoutMs ?? 300_000));
}
// Waiting owns only this caller, never the shared connection or setup promise.
export function budgetWait(promise) {
  const scope = deadlines.getStore();
  if (!scope) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      scope.signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, scope.signal.reason);
    const timer = setTimeout(() => finish(reject, deadlineError()), Math.max(0, scope.deadline - Date.now()));
    scope.signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(value => {
      try { checkBudget(scope); finish(resolve, value); } catch (error) { finish(reject, error); }
    }, error => finish(reject, error));
    try { checkBudget(scope); } catch (error) { finish(reject, error); }
  });
}
function requestBudget(options = {}) {
  const scope = deadlines.getStore();
  if (!scope) return options;
  checkBudget(scope);
  const remaining = scope.deadline - Date.now();
  const signal = scope.signal && options.signal ? AbortSignal.any([scope.signal, options.signal]) : scope.signal ?? options.signal;
  return { ...options, signal, timeout: remaining, maxTotalTimeout: remaining, resetTimeoutOnProgress: false };
}
// Each daemon socket owns one operation. EOF is cancellation, not authority to
// finish an abandoned request. Shared cache setup runs in its own scope below.
export async function socketOperation(socket, request, action) {
  if (!['callTool', 'listTools', 'readResource', 'listResources'].includes(request?.method)) return action();
  const controller = new AbortController();
  const abort = () => controller.abort(deadlineError());
  const deadline = request.params?.burrowDeadline ?? Date.now() + (request.params?.timeoutMs ?? 300_000);
  const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
  socket.once('end', abort);
  socket.once('close', abort);
  if (socket.destroyed || socket.readableEnded) abort();
  try { return await deadlines.run({ deadline, signal: controller.signal }, action); }
  finally { clearTimeout(timer); socket.off('end', abort); socket.off('close', abort); }
}
// One deadline crosses daemon readiness and socket transit. The installed
// client's restart-and-replay branch is deliberately bypassed for operations:
// a lost response cannot establish that a side effect did not happen.
export async function daemonOperation(client, method, params, timeoutMs) {
  const deadline = invocationDeadline(timeoutMs);
  const scope = { deadline };
  return deadlines.run(scope, async () => {
    checkBudget();
    await budgetWait(client.ensureDaemon(Math.max(1, deadline - Date.now())));
    checkBudget();
    return client.sendRequest(method, { ...params, burrowDeadline: deadline }, Math.max(1, deadline - Date.now()));
  });
}
// Progress frames do not extend the socket's absolute operation lifetime.
export function budgetSocket(socket) {
  const scope = deadlines.getStore();
  if (!scope) return socket;
  const timer = setTimeout(() => socket.destroy(deadlineError()), Math.max(0, scope.deadline - Date.now()));
  socket.once('close', () => clearTimeout(timer));
  return socket;
}
export function socketDispatchAllowed(socket) {
  try { checkBudget(); return true; }
  catch (error) { socket.destroy(error); return false; }
}
export function budgetClient(client) {
  for (const method of ['connect', 'request']) {
    const original = client[method];
    client[method] = function (...args) {
      const index = method === 'request' && (args[1]?.['~standard'] || args[1]?.parse) ? 2 : 1;
      args[index] = requestBudget(args[index]);
      return Promise.resolve(original.apply(this, args)).catch(error => {
        if (error?.code === 'REQUEST_TIMEOUT' || deadlines.getStore()?.signal?.aborted) operationTimeouts.add(error);
        throw error;
      });
    };
  }
  return client;
}
export function budgetRuntime(runtime) {
  const connect = runtime.connect;
  runtime.connect = function (server, options = {}) {
    if (options.skipCache || options.maxOAuthAttempts !== undefined) return connect.call(this, server, options);
    // Cached initialization belongs to the cache, not its first waiter. Keep a
    // finite setup watchdog; each waiter still consumes its own absolute budget.
    const setupMs = Math.max(300_000, (deadlines.getStore()?.deadline ?? Date.now()) - Date.now());
    const pending = deadlines.run({ deadline: Date.now() + setupMs }, () => connect.call(this, server, { ...options, oauthTimeoutMs: setupMs }));
    return budgetWait(pending);
  };
  const reset = runtime.resetConnectionOnError;
  runtime.resetConnectionOnError = function (server, error, context) {
    if (operationTimeouts.has(error)) return;
    return reset.call(this, server, error, context);
  };
  for (const method of ['listTools', 'callTool', 'readResource', 'listResources']) {
    const original = runtime[method];
    runtime[method] = function (...args) {
      const options = args[method === 'callTool' || method === 'readResource' ? 2 : 1] || {};
      const deadline = invocationDeadline(options.timeoutMs);
      return deadlines.run({ deadline, signal: deadlines.getStore()?.signal }, () => {
        checkBudget();
        return original.apply(this, args);
      });
    };
  }
  return runtime;
}
export function isOperationTimeout(error) { return operationTimeouts.has(error); }
const budgetImport = `import { budgetClient, budgetRuntime, budgetWait, socketOperation, daemonOperation, budgetSocket, socketDispatchAllowed, isOperationTimeout } from ${JSON.stringify(import.meta.url)};\n`;

const capability = JSON.stringify({ 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } });
const patches = new Map([
  ['runtime/transport.js', [['const client = new Client(clientInfo, clientOptions);', 'const client = budgetClient(new Client(clientInfo, clientOptions));'], ['capabilities: { elicitation: { form: {}, url: {} } },', `capabilities: { elicitation: { form: {}, url: {} }, extensions: ${capability} },`]]],
  ['runtime.js', [['return runtime;', 'return budgetRuntime(runtime);'], ['await raceWithTimeout(listPromise, timeoutMs)', 'await budgetWait(listPromise)'], ['await raceWithTimeout(resultPromise, timeoutMs)', 'await budgetWait(resultPromise)'], ["return await client.readResource({ uri });", "return await client.readResource({ uri }, { timeout: options.timeoutMs, maxTotalTimeout: options.timeoutMs });"], ['outputSchema: options.includeSchema ? tool.outputSchema : undefined,', 'outputSchema: options.includeSchema ? tool.outputSchema : undefined,\n                title: tool.title,\n                _meta: tool._meta,']]],
  ['cli/tool-cache.js', [['        includeSchema,', '        includeSchema,\n        timeoutMs: options.timeoutMs,']]],
  ['cli/list-command.js', [['                    includeSchema: true,', '                    includeSchema: true,\n                    timeoutMs,'], ['\n                includeSchema: true,', '\n                includeSchema: true,\n                timeoutMs,'], ['{ autoAuthorize: false, allowCachedAuth: true, disableOAuth }', '{ autoAuthorize: false, allowCachedAuth: true, disableOAuth, timeoutMs }'], ['outputSchema: entry.tool.outputSchema,', 'outputSchema: entry.tool.outputSchema,\n                        title: entry.tool.title,\n                        _meta: entry.tool._meta,']]],
  // Lossless UTF-8 across daemon socket chunks (HTML and Unicode data).
  ['daemon/host.js', [["({ response, shouldShutdown } = await processRequestWithNotices(rawPayload, runtime, managedServers, activity, metadata, logContext, preParsedRequest)", "({ response, shouldShutdown } = await socketOperation(socket, preParsedRequest, () => processRequestWithNotices(rawPayload, runtime, managedServers, activity, metadata, logContext, preParsedRequest))"], ["runtime.readResource(params.server, params.uri, {", "runtime.readResource(params.server, params.uri, { timeoutMs: params.timeoutMs,"], ["}), operationCeilingMs());\n                    markActivity(params.server, activity);\n                    if (loggable) {\n                        logEvent(logContext, `readResource success", "}), operationCeilingMs(params.timeoutMs));\n                    markActivity(params.server, activity);\n                    if (loggable) {\n                        logEvent(logContext, `readResource success"], ["    if (error instanceof OAuthTimeoutError ||", "    if (errorCode === -32002 || errorCode === -32602) return 'mcp_resource_invalid';\n    if (isOperationTimeout(error)) return DAEMON_OPERATION_TIMEOUT_CODE;\n    if (error instanceof OAuthTimeoutError ||"]]],
  ['daemon/client.js', [["const socket = net.createConnection(this.socketPath);", "const socket = budgetSocket(net.createConnection(this.socketPath));"], ["socket.on('connect', () => {", "socket.on('connect', () => {\n                if (!socketDispatchAllowed(socket)) return;"], ['        await this.ensureDaemon(timeoutMs);\n        try {\n            return (await this.sendRequest(method, params, timeoutMs));\n        }\n        catch (error) {\n            if (isTransportError(error)) {\n                await this.restartDaemon();\n                return (await this.sendRequest(method, params, timeoutMs));\n            }\n            throw error;\n        }\n    }\n', '        return daemonOperation(this, method, params, timeoutMs);\n    }\n'], ["this.invoke('readResource', params)", "this.invoke('readResource', params, params.timeoutMs)"], ["socket.on('data', (chunk) => {", "socket.setEncoding('utf8');\n            socket.on('data', (chunk) => {"]]],
]);
const versions = new Map();
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    const match = /^(file:.*\/mcporter\/)dist\/(.*)$/.exec(url);
    if (!match || !patches.has(match[2])) return loaded;
    if (!versions.has(match[1])) versions.set(match[1], JSON.parse(readFileSync(new URL('package.json', match[1]), 'utf8')).version);
    if (versions.get(match[1]) !== '0.13.7') throw new Error('burrow_mcporter_apps_version_unsupported');
    let source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
    for (const [from, to] of patches.get(match[2])) {
      if (source.indexOf(from) < 0 || source.indexOf(from) !== source.lastIndexOf(from)) throw new Error('burrow_mcporter_apps_hook_mismatch');
      source = source.replace(from, to);
    }
    if (['runtime.js', 'runtime/transport.js', 'daemon/host.js', 'daemon/client.js'].includes(match[2])) source = budgetImport + source;
    return { ...loaded, source };
  },
});
