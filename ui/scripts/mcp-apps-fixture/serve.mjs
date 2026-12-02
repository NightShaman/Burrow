// Disposable production-bundle UI fixture. One listener simulates Burrow's
// existing UI/API/document listener; this is not a production service or setup.
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { build } from 'vite';

const output = await mkdtemp(join(tmpdir(), 'burrow-mcp-apps-ui-'));
const source = resolve('scripts/mcp-apps-fixture');
const appHtml = await readFile(join(source, 'view.html'), 'utf8');
const documentPath = '/_burrow/mcp-app-document/' + 'a'.repeat(43);
const documentPolicy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; connect-src 'none'; frame-src 'none'; base-uri 'self'; object-src 'none'; form-action 'none'; worker-src 'none'; sandbox allow-scripts";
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
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (url.pathname.startsWith('/_burrow/mcp-app-document')) {
    res.setHeader('Content-Security-Policy', documentPolicy);
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), clipboard-write=()',
    );
    if (url.pathname !== documentPath || url.search || !['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(req.method === 'HEAD' ? '' : appHtml);
    return;
  }
  // The default Core UI has no restrictive document CSP. A dedicated browser
  // case can add a representative proxy policy with data: frame support.
  if (url.searchParams.has('host-csp'))
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'",
    );
  try {
    const pathname = url.pathname === '/' ? '/scripts/mcp-apps-fixture/index.html' : url.pathname;
    const file = resolve(output, '.' + pathname);
    if (!file.startsWith(output + '/')) throw Error('Invalid path');
    const bytes = await readFile(file);
    res
      .writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' })
      .end(bytes);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  }
});
server.listen(Number(process.argv[2] || 0), '0.0.0.0', () => {
  console.log(
    'MCP_APPS_UI_FIXTURE=' + JSON.stringify({ port: server.address().port, documentPath }),
  );
});
async function stop() {
  server.close();
  await rm(output, { recursive: true, force: true });
}
process.on('SIGTERM', () => void stop().then(() => process.exit(0)));
process.on('SIGINT', () => void stop().then(() => process.exit(0)));
