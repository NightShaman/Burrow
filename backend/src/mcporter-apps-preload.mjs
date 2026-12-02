// Small, version-pinned extension of the installed mcporter integration. Its
// public runtime currently has no client capability option and drops Tool._meta
// before discovery. Do not modify the shared install or connect around its
// managed daemon. Remove this shim once those hooks are public upstream.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

const capability = JSON.stringify({ 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } });
const patches = new Map([
  ['runtime/transport.js', [['capabilities: { elicitation: { form: {}, url: {} } },', `capabilities: { elicitation: { form: {}, url: {} }, extensions: ${capability} },`]]],
  ['runtime.js', [['outputSchema: options.includeSchema ? tool.outputSchema : undefined,', 'outputSchema: options.includeSchema ? tool.outputSchema : undefined,\n                title: tool.title,\n                _meta: tool._meta,']]],
  ['cli/list-command.js', [['outputSchema: entry.tool.outputSchema,', 'outputSchema: entry.tool.outputSchema,\n                        title: entry.tool.title,\n                        _meta: entry.tool._meta,']]],
  // Lossless UTF-8 across daemon socket chunks (HTML and Unicode data).
  ['daemon/host.js', [["    if (error instanceof OAuthTimeoutError ||", "    if (errorCode === -32002 || errorCode === -32602) return 'mcp_resource_invalid';\n    if (error instanceof OAuthTimeoutError ||"]]],
  ['daemon/client.js', [["socket.on('data', (chunk) => {", "socket.setEncoding('utf8');\n            socket.on('data', (chunk) => {"]]],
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
    return { ...loaded, source };
  },
});
