// Run from Burrow-UI with Playwright available and a sibling Theater checkout.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'vite';
const { chromium } = createRequire(import.meta.url)('playwright');
const control = await readFile('../Burrow-Theater/ui/control.js', 'utf8');
const vite = await createServer({
  configFile: false,
  plugins: [
    {
      name: 'fixture',
      resolveId(id) {
        if (id === '/fixture.js') return id;
      },
      load(id) {
        if (id === '/fixture.js')
          return ` import '/src/app.css';import React from 'react';import ReactDOM from 'react-dom/client';
 import {ModPanelHost} from '/src/features/mods/ModPanelHost.tsx';
 ReactDOM.createRoot(document.querySelector('#app')).render(React.createElement(ModPanelHost,{panel:{modId:'burrow-theater',name:'Theater',controlUrl:'/api/mods/burrow-theater/control.js'}}));`;
      },
    },
  ],
  esbuild: { jsx: 'automatic' },
  server: { host: '127.0.0.1', port: 0, hmr: false },
});
let browser;
try {
  await vite.listen();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  for (const fault of ['none', 'submit', 'stream', 'render', 'offline']) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 860 } });
    page.setDefaultTimeout(7000);
    const events = [],
      errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const scene = { id: 'scene', title: 'Midnight', roleId: 'mara', coreConversationId: 'conv-1' };
    const turn = {
      id: 'turn-1',
      inputId: 'input-1',
      speakerId: 'mara',
      runId: 'run-1',
      message: 'private question',
      attachments: [],
      createdAt: new Date().toISOString(),
      status: 'running',
      answerText: null,
    };
    let sent = false,
      statusReads = 0;
    await page.route('**/api/**', async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname;
      const json = (value) => route.fulfill({ json: value });
      if (path.endsWith('/control.js'))
        return route.fulfill({ contentType: 'text/javascript', body: control });
      if (path.endsWith('/bootstrap'))
        return json({
          roles: [{ id: 'mara', name: 'Mara', avatar: 'M' }],
          models: [],
          operator: { name: 'Alex', avatar: 'A' },
          conversations: [scene],
        });
      if (path.endsWith('/telemetry')) {
        events.push({ path, body: req.postDataJSON() });
        return fault === 'offline' ? route.abort() : route.fulfill({ status: 204 });
      }
      const fail = () => route.fulfill({ status: 503, json: { error: 'private failure' } });
      if (path.endsWith('/turn')) {
        if (fault === 'submit') return fail();
        sent = true;
        return json({ conversation: scene, inputId: turn.inputId, turns: [{ id: turn.id }] });
      }
      if (!path.endsWith('/conversations/v1')) return route.abort();
      const { operation, cursor } = req.postDataJSON();
      if (operation === 'snapshot')
        return json({
          activeAttempt: null,
          queue: [],
          turnCursor: '0',
          inputCursor: '0',
          importCursor: '0',
        });
      if (operation === 'turns' && sent && cursor === '0')
        return json({ items: [turn], nextCursor: '1' });
      if (operation === 'deltas') {
        if (fault === 'stream') return fail();
        return json({
          items: [{ sequence: '1', event: { type: 'text', delta: 'partial reply' } }],
          nextCursor: '1',
        });
      }
      if (operation === 'status' && fault === 'none' && ++statusReads === 1) return json({ turn });
      if (operation === 'status')
        return json({
          turn: {
            ...turn,
            status: 'succeeded',
            answerText: fault === 'render' ? { invalid: true } : 'private answer',
          },
        });
      return json({ items: [], nextCursor: cursor ?? '0', hasMore: false });
    });
    await page.route('**/fixture.html', (r) =>
      r.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><div id="app"></div><script type="module" src="/fixture.js"></script>`,
      }),
    );
    await page.goto(vite.resolvedUrls.local[0] + 'fixture.html');
    try {
      const box = page.getByRole('textbox', { name: 'Message' });
      await box.fill(turn.message);
      await page.getByRole('button', { name: 'Send message' }).click();
      if (fault === 'none') await page.getByText('partial reply', { exact: true }).waitFor();
      if (['none', 'offline'].includes(fault))
        await page.getByText('private answer', { exact: true }).waitFor();
      const has = (phase, status, id) =>
        events.some(
          ({ body: b }) => b.phase === phase && b.status === status && (!id || b.turnId === id),
        );
      for (
        let n = 0;
        n < 60 &&
        !(['none', 'offline'].includes(fault) ? has('render', 'ok', turn.id) : has(fault, 'error'));
        n++
      )
        await page.waitForTimeout(50);
      assert(has('submit', fault === 'submit' ? 'error' : 'ok'));
      if (fault === 'render') assert(has('render', 'error', turn.id));
      if (fault === 'stream') assert(has('stream', 'error', turn.id));
      if (fault === 'submit') assert.equal(await box.inputValue(), turn.message);
      else
        assert(events.some(({ body }) => body.phase === 'submit' && body.inputId === turn.inputId));
      if (['none', 'offline'].includes(fault)) {
        assert(has('stream', 'ok', turn.id) && has('render', 'ok', turn.id));
        if (fault === 'none') {
          for (
            let n = 0;
            n < 40 &&
            events.filter((e) => e.body.phase === 'render' && e.body.turnId === turn.id).length < 2;
            n++
          )
            await page.waitForTimeout(50);
          assert.equal(
            events.filter((e) => e.body.phase === 'render' && e.body.turnId === turn.id).length,
            2,
          );
        }
        const count = events.length;
        await page.waitForTimeout(900);
        assert.equal(events.length, count);
        const bounds = await box.boundingBox();
        console.log(await page.locator('.theater-chat').ariaSnapshot(), bounds);
        assert(bounds && bounds.y + bounds.height <= 860);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
      } else {
        assert(has(fault, 'error'));
        assert(!has('render', 'ok', turn.id));
      }
      for (const { path, body } of events) {
        assert.equal(path, '/api/mods/burrow-theater/_core/telemetry');
        assert.equal(body.conversationId, 'conv-1');
        assert(
          Object.keys(body).every((k) =>
            ['phase', 'status', 'inputId', 'turnId', 'conversationId'].includes(k),
          ),
        );
        assert(!JSON.stringify(body).includes('private'));
      }
      if (fault !== 'render') assert.deepEqual(errors, []);
      console.log(fault, events.map(({ body: b }) => b.phase + ':' + b.status).join(' '));
    } catch (e) {
      console.log(errors, events, await page.locator('body').innerText());
      throw e;
    }
    await page.close();
  }
} finally {
  await browser?.close();
  await vite.close();
}
