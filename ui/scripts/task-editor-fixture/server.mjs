import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '../../dist');
if (!process.env.BURROW_PM_ROOT) throw Error('Set BURROW_PM_ROOT to the PM checkout.');
const pm = path.resolve(process.env.BURROW_PM_ROOT);
const port = Number(process.env.FIXTURE_PORT ?? 38647);
const fromPm = (file) => import(pathToFileURL(path.join(pm, file)).href);
const { fixture, rules } = await fromPm('test/fixture.mjs');
const { activate } = await fromPm('server/index.mjs');
const manifest = JSON.parse(await fs.readFile(path.join(pm, 'burrow.mod.json'), 'utf8'));
const f = await fixture();
await f.op('configure', {
  ...rules,
  questions: [
    { id: 'checks', label: 'Acceptance checks', requirement: 'save' },
    { id: 'queue', label: 'Dispatch owner', requirement: 'queue' },
    { id: 'notes', label: 'Notes', requirement: 'optional' },
  ],
});
f.cards.get('one').title = 'Verify published source receipts against the intended tree';
f.cards.get('two').title = 'Exercise native task links and keyboard navigation';
f.cards.get('two').prerequisiteTaskId = 'one';
f.cards.set('review', {
  ...f.cards.get('one'),
  id: 'review',
  status: 'review',
  title: 'Review browser and queue evidence',
  metadata: {
    other: { keep: true },
    burrowPm: {
      answers: { checks: 'Verify the native card at desktop and mobile widths' },
      pin: {
        objective: 'Show handoff evidence on the existing task',
        criteria: 'Native card renders proof and saves Mod answers',
        limits: 'No publication, install, or live state changes',
      },
      handoff: {
        done: 'Mounted the operating view under Tasks and placed project fields on the existing editor.',
        verification:
          'Chromium fixture checked card links, required questions, keyboard focus, and save payloads.',
        open: 'Independent source audit and release remain separate.',
        evidence: ['https://example.test/receipts/chromium'],
      },
    },
  },
});
f.cards.set('manual', {
  ...f.cards.get('one'),
  id: 'manual',
  status: 'in_progress',
  title: 'An unrelated work order already in progress',
});
await activate(f.context);
let installed = true;
let failState = false;
const mutations = [];
const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
const s = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    const send = (data, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const readCard = (c) => ({
      priority: 'normal',
      ...c,
      createdAt: '2026-12-10T16:00:00Z',
      updatedAt: '2026-12-10T16:00:00Z',
    });
    if (p === '/fixture/mutations') return send({ mutations });
    if (p === '/fixture/fail-state' && req.method === 'POST') {
      failState = true;
      return send({ ok: true });
    }
    if (p === '/api/mods/burrow-pm/state' && failState)
      return send({ ok: false, error: 'fixture_state_unavailable' }, 503);
    if (p === '/fixture/no-mod' && req.method === 'POST') {
      installed = false;
      return send({ ok: true });
    }
    if (p === '/api/mods')
      return send({
        ok: true,
        mods: installed
          ? [
              {
                ...manifest,
                status: 'active',
                ui: { controlUrl: '/api/mods/burrow-pm/ui/control.js' },
              },
            ]
          : [],
      });
    if (p === '/api/task-board/projects')
      return send({ ok: true, projects: [{ id: rules.projectId, name: 'Release preparation' }] });
    if (p === '/api/task-board/tasks' && req.method === 'GET')
      return send({ ok: true, tasks: [...f.cards.values()].map(readCard) });
    const t = p.match(/^\/api\/task-board\/tasks\/([^/]+)(?:\/(.+))?$/);
    if (
      (t && !t[2] && req.method === 'PATCH') ||
      (p === '/api/task-board/tasks' && req.method === 'POST')
    ) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const { metadataPatch, ...rest } = body;
      const id = t?.[1] ?? `new-${mutations.length + 1}`;
      const c = { ...(f.cards.get(id) ?? { id, metadata: {} }), ...rest };
      if (metadataPatch) {
        c.metadata = Object.fromEntries([
          ...Object.entries(c.metadata),
          ...Object.entries(metadataPatch).map(([k, v]) => [k, { ...c.metadata[k], ...v }]),
        ]);
      }
      mutations.push({ method: req.method, id, body, storedMetadata: c.metadata });
      f.cards.set(id, c);
      return send({ ok: true, task: readCard(c) });
    }
    if (t && req.method === 'GET') {
      const c = f.cards.get(t[1]);
      if (!c) return send({ ok: false, error: 'task_not_found' }, 404);
      return send(
        t[2]
          ? { ok: true, events: [], attachments: [], waits: [] }
          : { ok: true, task: readCard(c) },
      );
    }
    if (['/api/agents', '/api/agents/overview'].includes(p)) return send({ ok: true, agents: [] });
    if (p === '/api/settings/ui-preferences') return send({ ok: true, values: {} });
    if (p === '/api/setup/status')
      return send({ ok: true, installed: true, configured: true, wizardStep: 'ready' });
    if (p === '/api/auth/mode') return send({ ok: true, mode: 'open' });
    const asset = p.match(/^\/api\/mods\/burrow-pm\/(ui\/(?:control|common|taskEditor)\.js)$/);
    if (asset) {
      res.setHeader('content-type', 'text/javascript');
      return res.end(await fs.readFile(pm + '/' + asset[1]));
    }
    if (p === '/api/mods/burrow-pm/options')
      return send({
        ok: true,
        agents: [
          { id: 'lead', label: 'Hatchet' },
          { id: 'worker', label: 'Smatchet' },
        ],
      });
    const handler = f.routes.get(req.method + ' ' + p.replace(/^\/api\/mods\/burrow-pm/, ''));
    if (p.startsWith('/api/mods/burrow-pm/') && handler) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const r = await handler({ auth: { enabled: false }, body: raw ? JSON.parse(raw) : null });
      return send(r.body, r.status);
    }
    if (p.startsWith('/api/')) return send({ ok: false, error: 'fixture_route_unavailable' }, 404);
    const file = p === '/' ? 'index.html' : p.slice(1);
    if (!/^(?:assets\/[a-z0-9._-]+|[a-z0-9._-]+)$/i.test(file) || file.startsWith('.'))
      return send({ ok: false }, 404);
    res.setHeader('content-type', mime[path.extname(file)] ?? 'application/octet-stream');
    res.end(await fs.readFile(path.join(dist, file)));
  } catch (e) {
    res.statusCode = 500;
    res.end(String(e));
  }
});
s.listen(port, process.env.FIXTURE_HOST ?? '127.0.0.1');
