// Process-isolated MCP wire result launcher. The CLI's json formatter selects
// structuredContent/JSON text instead of serializing the complete MCP result.
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const [binary, configPath, target, argumentsJson, lifecycle, method = 'tools/call', timeoutValue = '300000'] = process.argv.slice(2);
const timeoutMs = Number(timeoutValue);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error('mcp_timeout_invalid');
let runtime;
try {
  // Resolve the installed integration, not Burrow's development dependency.
  const entry = path.join(path.dirname(await realpath(binary)), 'index.js');
  const { createRuntime } = await import(pathToFileURL(entry).href);
  // Runtime calls are headless: reject missing/rejected credentials instead of
  // opening an interactive OAuth flow inside a bounded tool subprocess.
  let result;
  if (lifecycle === 'keep_alive') {
    // Daemon recovery derives its executable from argv[1].
    process.argv[1] = await realpath(binary);
    // Use the SAME stable protected config and daemon as the CLI. The public
    // generated-runtime helper would copy credentials to a second config and
    // key a different daemon. This narrow daemon bridge mirrors CLI 0.13.x.
    const { DaemonClient } = await import(pathToFileURL(path.join(path.dirname(entry), 'daemon/client.js')).href);
    const daemon = new DaemonClient({ configPath, configExplicit: true });
    result = method === 'resources/read'
      ? await daemon.readResource({ server: 'connection', uri: target, timeoutMs, disableOAuth: true })
      : await daemon.callTool({ server: 'connection', tool: target, args: JSON.parse(argumentsJson), timeoutMs, disableOAuth: true });
  } else {
    runtime = await createRuntime({ configPath });
    result = method === 'resources/read'
      ? await runtime.readResource('connection', target, { timeoutMs, disableOAuth: true })
      : await runtime.callTool('connection', target, { args: JSON.parse(argumentsJson), timeoutMs, disableOAuth: true });
  }
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  if (method === 'resources/read' && [-32002, -32602, 'mcp_resource_invalid'].includes(error?.code)) {
    // No remote text/data: this is the process's typed rejection class.
    process.stdout.write(JSON.stringify({ invalidResource: true }));
  } else {
    process.stderr.write(String(error?.message || error));
    process.exitCode = 1;
  }
} finally {
  await runtime?.close();
}
