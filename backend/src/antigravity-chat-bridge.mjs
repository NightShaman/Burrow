import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';

// A private per-prompt socket, not a service reachable via an HTTP URL.
// Serialize calls (including calls on different MCP connections). The parent
// returns a receipt only after normal review, execution and continuation prep.
export async function openChatBridge(schemas, invoke, signal) {
  const catalog = schemas.map(({ function: f }) => ({
    name: f.name,
    description: f.description,
    inputSchema: f.parameters,
  }));
  const names = new Set(catalog.map((tool) => tool.name));
  if (names.size !== catalog.length || [...names].some((name) => !/^[a-zA-Z][\w-]*$/.test(name)))
    throw new Error('antigravity_chat_catalog_invalid');
  const root = await mkdtemp('/tmp/burrow-acp-');
  const path = join(root, 'mcp');
  const sockets = new Set();
  let tail = Promise.resolve(),
    closed = false,
    listed = false;
  const server = createServer((socket) => {
    // A stdio relay is one MCP session. Reserve IDs before queueing so a
    // retransmission cannot create another Burrow side effect.
    const seen = new Set();
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    const lines = createInterface({ input: socket });
    lines.on('error', () => socket.destroy());
    lines.on('line', (line) => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      if (request?.jsonrpc !== '2.0' || request.id == null) return;
      const { id, method, params } = request;
      const reply = (message) => {
        if (!closed && !socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', id, ...message }) + '\n');
      };
      const reject = () => reply({ error: { code: -32602, message: 'Unavailable tool or invalid request' } });
      if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || seen.has(id)) return reject();
      seen.add(id);
      if (method === 'initialize')
        return reply({
          result: {
            protocolVersion: params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'burrow', version: '1.0.0' },
          },
        });
      if (method === 'ping') return reply({ result: {} });
      if (method === 'tools/list') {
        listed = true;
        return reply({ result: { tools: catalog } });
      }
      if (method !== 'tools/call') return reply({ error: { code: -32601, message: 'Method not found' } });
      const args = params?.arguments ?? {};
      if (!names.has(params?.name) || typeof args !== 'object' || Array.isArray(args)) return reject();
      tail = tail
        .then(async () => {
          if (closed || signal.aborted || socket.destroyed) return;
          const result = await invoke({ id: randomUUID(), name: params.name, arguments: args });
          reply({ result });
        })
        .catch(reject);
    });
  });
  const close = async () => {
    closed = true;
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  };
  try {
    server.listen(path);
    await once(server, 'listening');
    return {
      close,
      get listed() {
        return listed;
      },
      config: {
        command: process.execPath,
        args: [fileURLToPath(new URL('./antigravity-chat-relay.mjs', import.meta.url)), path],
        timeoutSeconds: -1,
        tools: Object.fromEntries([...names].map((name) => [name, { eager: true }])),
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
