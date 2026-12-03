// Presentation fixture only. Production relay, CSP compilation, capability
// authority and grants belong to Core and its actual-Core acceptance harness.
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { build } from 'vite';

const output = await mkdtemp(join(tmpdir(), 'burrow-mcp-apps-ui-'));
const source = resolve('scripts/mcp-apps-fixture');
const appHtml = await readFile(join(source, 'view.html'), 'utf8');
const token = 'a'.repeat(43);
const bootstrapId = 'b'.repeat(43);
const relayPath = '/_burrow/mcp-app-sandbox/' + token;
const documentPath = '/_burrow/mcp-app-document/' + token;
const documentPolicy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; worker-src 'none'; sandbox allow-scripts";
await build({
  build: {
    outDir: output,
    emptyOutDir: true,
    rollupOptions: { input: join(source, 'index.html') },
  },
});
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
};
let hostOrigin;
// Deliberately minimal synthetic relay, not a second production implementation.
function syntheticRelay(config) {
  const channel = new MessageChannel();
  const frame = document.createElement('iframe');
  frame.sandbox = 'allow-scripts';
  frame.style = 'width:100%;height:100%;border:0';
  frame.referrerPolicy = 'no-referrer';
  let installed = false;
  channel.port1.onmessage = ({ data }) => {
    if (data.method === 'ui/notifications/sandbox-resource-ready') {
      if (!installed) {
        installed = true;
        frame.src = config.documentPath;
        document.body.append(frame);
      }
    } else frame.contentWindow?.postMessage(data, '*');
  };
  addEventListener('message', (event) => {
    if (event.source === frame.contentWindow && event.origin === 'null')
      channel.port1.postMessage(event.data);
  });
  channel.port1.start();
  parent.postMessage(
    {
      jsonrpc: '2.0',
      method: 'ui/notifications/sandbox-proxy-ready',
      params: { _meta: { 'burrow/channel': config.bootstrapId } },
    },
    config.hostOrigin,
    [channel.port2],
  );
}
const sandbox = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.url === relayPath && hostOrigin) {
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors ${hostOrigin}; sandbox allow-scripts allow-same-origin`,
    );
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        `<!doctype html><style>html,body{height:100%;margin:0}</style><script>(${syntheticRelay.toString()})(${JSON.stringify({ hostOrigin, documentPath, bootstrapId })})</script>`,
      );
  } else if (req.url === documentPath) {
    res.setHeader('Content-Security-Policy', documentPolicy);
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), clipboard-write=()',
    );
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(appHtml);
  } else res.writeHead(404).end('Not found');
});
await new Promise((resolve) => sandbox.listen(0, '0.0.0.0', resolve));
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + req.headers.host);
  const sandboxOrigin = `http://${url.hostname}:${sandbox.address().port}`;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (url.pathname.startsWith('/_burrow/')) {
    res.writeHead(404).end('Not found');
    return;
  }
  if (url.searchParams.has('host-csp'))
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src ${sandboxOrigin}; connect-src 'self'; object-src 'none'; base-uri 'self'`,
    );
  try {
    const pathname = url.pathname === '/' ? '/scripts/mcp-apps-fixture/index.html' : url.pathname;
    const file = resolve(output, '.' + pathname);
    if (!file.startsWith(output + '/')) throw Error('Invalid path');
    let bytes = await readFile(file);
    if (extname(file) === '.html') {
      hostOrigin = url.origin;
      bytes = bytes
        .toString()
        .replace(
          '</head>',
          `<script type="application/json" id="mcp-apps-fixture-sandbox">${JSON.stringify({ sandboxUrl: sandboxOrigin + relayPath, bootstrapId })}</script></head>`,
        );
    }
    res
      .writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' })
      .end(bytes);
  } catch {
    res.writeHead(404).end('Not found');
  }
});
server.listen(Number(process.argv[2] || 0), '0.0.0.0', () =>
  console.log(
    'MCP_APPS_UI_FIXTURE=' +
      JSON.stringify({
        port: server.address().port,
        sandboxPort: sandbox.address().port,
        documentPath,
      }),
  ),
);
async function stop() {
  await Promise.all(
    [server, sandbox].map(
      (listener) =>
        new Promise((resolve) => {
          listener.close(resolve);
          listener.closeAllConnections();
        }),
    ),
  );
  await rm(output, { recursive: true, force: true });
}
process.on('SIGTERM', () => void stop().then(() => process.exit(0)));
process.on('SIGINT', () => void stop().then(() => process.exit(0)));
