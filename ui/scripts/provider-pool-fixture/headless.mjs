// Owned fixture only: temporary profile/server, CDP over pipe, no live app.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const profile = await mkdtemp(join(homedir(), 'ui-owned-chromium-'));
const server = spawn('python3', ['scripts/provider-pool-fixture/serve.py']);
let browser;
try {
  const line = await new Promise((resolve, reject) => {
    server.stdout.once('data', (d) => resolve(String(d)));
    server.once('error', reject);
  });
  const port = /PORT=(\d+)/.exec(line)[1];
  browser = spawn(
    'chromium',
    [
      '--headless',
      '--no-sandbox',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-first-run',
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const exceptions = [],
    network = [];
  let id = 0,
    buffer = '';
  const pending = new Map();
  browser.stdio[4].on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\0')) >= 0) {
      const text = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!text) continue;
      const m = JSON.parse(text);
      if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params);
      if (m.method === 'Network.requestWillBeSent') network.push(m.params.request.url);
      const p = pending.get(m.id);
      if (p) {
        pending.delete(m.id);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      }
    }
  });
  const call = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const key = ++id;
      const timer = setTimeout(() => {
        pending.delete(key);
        reject(new Error(`CDP timeout ${method}`));
      }, 10000);
      pending.set(key, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      browser.stdio[3].write(
        JSON.stringify({ id: key, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0',
      );
    });
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const c = (method, params) => call(method, params, sessionId);
  await c('Page.enable');
  await c('Runtime.enable');
  await c('Network.enable');
  await c('Page.navigate', { url: `http://127.0.0.1:${port}` });
  const evaluate = async (expression) => {
    const r = await c('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  for (let i = 0; i < 50; i++) {
    if (await evaluate("!!document.querySelector('.connections-stack')")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const assert = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const click = async (text) => {
    await evaluate(
      `(()=>{const b=[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(text)});if(!b)throw Error('missing button '+${JSON.stringify(text)});b.click()})()`,
    );
    await sleep(80);
  };
  const fill = async (selector, value) => {
    await evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('missing field');const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value').set;setter.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));})()`,
    );
    await sleep(40);
  };
  const text = () => evaluate('document.body.innerText');

  await c('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(200);
  await fill('select', 'openai-lb');
  assert(
    await evaluate("!document.querySelector('input[type=password]')"),
    'pool credentials visible',
  );
  assert(
    await evaluate("![...document.querySelectorAll('button')].some(e=>e.textContent==='Connect')"),
    'pool discovery control visible',
  );
  assert(
    await evaluate(
      "[...document.querySelectorAll('button')].find(e=>e.textContent==='Save').disabled",
    ),
    'empty pool save allowed',
  );
  await evaluate(
    "document.querySelectorAll('.pool-accounts input')[0].click(); document.querySelectorAll('.pool-accounts input')[1].click()",
  );
  await sleep(80);
  await click('Save');
  const write = await evaluate(
    "window.fixtureEvidence.requests.find(r=>r.path==='/api/settings/model-connections').body",
  );
  assert(
    write.apiType === 'openai-lb' && write.pool.memberConnectionIds.join(',') === 'first,second',
    'pool write contract failed',
  );
  assert(
    write.pool.sticky === true && write.pool.preferEarlierReset === false,
    'fixed routing defaults changed',
  );
  assert(
    !('baseUrl' in write) && !('apiKey' in write) && !('oauthTokens' in write),
    'pool credential leak',
  );
  assert(!('models' in write), 'pool manually specifies models');
  assert(
    await evaluate("!window.fixtureEvidence.requests.some(r=>r.path.endsWith('/discover'))"),
    'pool discovery requested',
  );
  await evaluate(
    "[...document.querySelectorAll('.provider-card-select')].find(e=>e.textContent.startsWith('OpenAI LB')).click()",
  );
  await sleep(80);
  assert(
    await evaluate("document.querySelectorAll('.pool-accounts input:checked').length===2"),
    'edit members lost',
  );
  assert(await evaluate("!document.querySelector('.model-detail-panel')"), 'model details visible');
  const overflow = async () =>
    evaluate(
      "({width:innerWidth,body:document.documentElement.scrollWidth, columns:[...document.querySelectorAll('.settings-blank-column')].map(e=>({width:e.clientWidth,scroll:e.scrollWidth})),pool:document.querySelector('.provider-pool')?.getBoundingClientRect().toJSON()})",
    );
  const strategy = '.field-pair:nth-of-type(2) select';
  await fill(strategy, 'custom');
  await fill('.pool-member > input', '3');
  await fill(strategy, 'balanced');
  await fill(strategy, 'custom');
  assert(
    await evaluate(`document.querySelector('.pool-member > input').value==='3'`),
    'priority lost',
  );
  const desktop = await overflow();
  assert(
    desktop.body <= desktop.width && desktop.columns.every((e) => e.scroll <= e.width + 1),
    'desktop horizontal overflow',
  );
  await c('Page.captureScreenshot', { format: 'png' }).then(async (r) =>
    (await import('node:fs/promises')).writeFile(
      '/tmp/smatchet-pool-desktop.png',
      Buffer.from(r.data, 'base64'),
    ),
  );
  await click('Cancel');
  await fill('select', 'anthropic-lb');
  await fill('input[placeholder="Pool name"]', 'Anthropic LB');
  assert(
    await evaluate("document.querySelectorAll('.pool-accounts input').length===1"),
    'Anthropic membership wrong',
  );
  await evaluate("document.querySelector('.pool-accounts input').click()");
  await sleep(80);
  await evaluate(
    "document.querySelector('.connections-models-column .pool-account input').click()",
  );
  await sleep(80);
  await fill(strategy, 'custom');
  await fill('.pool-member > input', '2');
  await fill('input[max="100"]', '0');
  await click('Save');
  const anthropic = await evaluate(
    "window.fixtureEvidence.requests.filter(r=>r.path==='/api/settings/model-connections').at(-1).body",
  );
  assert(
    anthropic.apiType === 'anthropic-lb' &&
      anthropic.pool.enabled === false &&
      anthropic.pool.headroomPercent === 0 &&
      anthropic.pool.routingStrategy === 'custom' &&
      anthropic.pool.memberPriorities.claude === 2 &&
      anthropic.pool.memberConnectionIds[0] === 'claude',
    'Anthropic disabled pool write failed',
  );
  await evaluate(
    "[...document.querySelectorAll('.provider-card-select')].find(e=>e.textContent.startsWith('Anthropic LB')).click()",
  );
  await sleep(80);
  assert(
    await evaluate(
      "!document.querySelector('.connections-models-column .pool-account input').checked",
    ),
    'disabled state lost',
  );
  await c('Emulation.setDeviceMetricsOverride', {
    width: 1100,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(80);
  assert(
    await evaluate(
      `document.querySelector('.pool-member > input').value==='2' && document.querySelector('input[max="100"]').value==='0'`,
    ),
    'saved routing lost',
  );
  assert(
    await evaluate(
      `(()=>{const b=document.querySelector(".model-actions .primary");b.scrollIntoView({block:"center"});const r=b.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b})()`,
    ),
    'Save unreachable',
  );
  const narrow = await overflow();
  console.log(JSON.stringify({ narrow }));
  assert(
    narrow.body <= narrow.width && narrow.columns.every((e) => e.scroll <= e.width + 1),
    'narrow horizontal overflow',
  );
  await c('Page.captureScreenshot', { format: 'png' }).then(async (r) =>
    (await import('node:fs/promises')).writeFile(
      '/tmp/smatchet-pool-narrow.png',
      Buffer.from(r.data, 'base64'),
    ),
  );
  await click('Models');
  assert(
    await evaluate(
      "![...document.querySelectorAll('select option')].some(e=>e.value.endsWith('-lb'))",
    ),
    'Models exposes pool types',
  );
  assert(
    await evaluate(
      "![...document.querySelectorAll('.provider-card-select')].some(e=>e.textContent.startsWith('Anthropic LB') || e.textContent.startsWith('OpenAI LB'))",
    ),
    'Models exposes saved pools',
  );
  await evaluate(
    "[...document.querySelectorAll('.provider-card-select')].find(e=>e.textContent.startsWith('Personal ChatGPT')).click()",
  );
  await sleep(80);
  assert(
    await evaluate(
      "!!document.querySelector('input[type=password]') && !document.querySelector('.provider-pool')",
    ),
    'direct account broken',
  );
  await click('Load Balancing');
  assert(
    await evaluate(
      "document.querySelector('select').value==='openai-lb' && document.querySelectorAll('.provider-card-select').length===2",
    ),
    'pool relocation/reset failed',
  );
  await evaluate(
    "[...document.querySelectorAll('.provider-card-select')].find(e=>e.textContent.startsWith('OpenAI LB')).click()",
  );
  await sleep(80);
  assert(
    await evaluate("document.querySelectorAll('.pool-accounts input:checked').length===2"),
    'saved OpenAI members lost after navigation',
  );
  assert(exceptions.length === 0, 'browser exceptions');
  assert(
    network.every((url) => url.startsWith(`http://127.0.0.1:${port}/`) || url === 'about:blank'),
    'fixture external traffic',
  );
  console.log(
    JSON.stringify(
      {
        ok: true,
        checks: [
          'OpenAI create/save/edit without discovery or model selection',
          'Anthropic disabled save/edit',
          'credential-free contract',
          'automatic catalog payload',
          'direct account preserved',
          'Models/pools separation and navigation reset',
          'desktop+narrow overflow',
        ],
        desktop,
        narrow,
        exceptions,
        network,
      },
      null,
      2,
    ),
  );
} finally {
  browser?.kill('SIGTERM');
  server.kill('SIGTERM');
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
