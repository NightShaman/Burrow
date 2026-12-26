// Own Chromium profile; the fixture intercepts Core requests before rendering App.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const profile = await mkdtemp(join(homedir(), 'ui-owned-chromium-'));
let browser;
try {
  const port = Number(process.argv[2] ?? 5186);
  const base = `http://127.0.0.1:${port}/scripts/conversation-ui-fixture/`;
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
  const evaluate = async (expression) => {
    const r = await c('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const sleep = (ms = 75) => new Promise((resolve) => setTimeout(resolve, ms));
  const assert = (pass, message) => {
    if (!pass) throw new Error(message);
  };
  const wait = async (predicate, attempts = 100) => {
    for (let i = 0; i < attempts; i++) {
      if (await evaluate(predicate)) return;
      await sleep();
    }
    throw new Error(`Timed out: ${predicate}`);
  };
  const click = (selector) =>
    evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const fill = (selector, value) =>
    evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input',{ bubbles: true }));
    input.dispatchEvent(new Event('change',{ bubbles: true }));
  })()`);
  const screenshot = async (name) => {
    const { data } = await c('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
    await writeFile(`/tmp/smatchet-conversation-${name}.jpg`, Buffer.from(data, 'base64'));
  };
  const assertComposerAtBottom = async (name) => {
    const gap = await evaluate(`(() => {
      const workspace = document.querySelector('.workspace').getBoundingClientRect();
      const composer = document.querySelector('.workspace .composer-wrap').getBoundingClientRect();
      return Math.round(workspace.bottom - composer.bottom);
    })()`);
    assert(gap >= 0 && gap <= 32, `${name}: composer is ${gap}px from workspace bottom`);
  };
  for (const [width, height] of [
    [1440, 960],
    [2540, 1270],
  ]) {
    await c('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await c('Page.navigate', { url: `${base}?empty` });
    await wait("!!document.querySelector('.chat-view .composer-wrap')");
    await wait("document.querySelector('.new-session-empty img')?.naturalWidth > 0");
    await assertComposerAtBottom(`Empty Private (${width}×${height})`);
    await evaluate(
      `Array.from(document.querySelectorAll('.document-tab-select')).find(button => button.textContent.includes('Release planning')).click()`,
    );
    await wait(
      "!!document.querySelector('.group-page .composer-wrap') && document.querySelector('.group-transcript h1')?.textContent === 'Release planning'",
    );
    await wait("document.querySelector('.new-session-empty img')?.naturalWidth > 0");
    await assertComposerAtBottom(`Empty Group (${width}×${height})`);
    await screenshot(`empty-group-${width}`);
  }
  const gear = '.chat-settings-trigger';
  const rail = '#conversation-settings-rail';
  const close = `${rail} [aria-label="Close Chat Settings"]`;
  const railLayout = (expectedTab) =>
    evaluate(`(() => {
      const content = document.querySelector('.chat-settings-content');
      const tabs = [...content.querySelectorAll('[role=tab]')];
      const active = tabs.filter(tab => tab.ariaSelected === 'true');
      const widths = tabs.map(tab => tab.getBoundingClientRect().width);
      const style = tab => getComputedStyle(tab).backgroundColor;
      return {
        labels: tabs.map(tab => tab.textContent.trim()).join('|'),
        equal: Math.max(...widths) - Math.min(...widths) < 1,
        sessionsOnOneLine: (() => {
          const range = document.createRange();
          range.selectNodeContents(tabs[1]);
          return range.getClientRects().length === 1;
        })(),
        highlighted: active.length === 1 && active[0].textContent.trim() === ${JSON.stringify(expectedTab)} && tabs.filter(tab => tab !== active[0]).every(tab => style(tab) !== style(active[0])),
        overflow: [...content.querySelectorAll('ul, .group-participant-grid, [role=tab], select')]
          .filter(el => el.getClientRects().length)
          .concat(content)
          .some(el => el.scrollWidth > el.clientWidth + 1),
      };
    })()`);
  const assertRailLayout = async (expectedTab) => {
    const result = await railLayout(expectedTab);
    assert(
      result.labels === 'Agent|Sessions|Group Chat' &&
        result.equal &&
        result.sessionsOnOneLine &&
        result.highlighted &&
        !result.overflow,
      `Rail layout on ${expectedTab}: ${JSON.stringify(result)}`,
    );
  };
  const layout = () =>
    evaluate(`(() => {
    const chat = document.querySelector('.chat-messages');
    const rails = [...document.querySelectorAll('.left-rail,.right-rail')].filter(el=>el.getClientRects().length);
    return { scroll: chat.scrollTop, draft: document.querySelector('textarea').value, rails: rails.map(e => [e.className,e.getBoundingClientRect().width]), overflow: document.documentElement.scrollWidth > innerWidth };
  })()`);
  for (const [width, height, side, collapsed] of [
    [1440, 960, 'right', true],
    [1440, 960, 'right', false],
    [1160, 850, 'left', true],
    [1160, 850, 'left', false],
  ]) {
    await c('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await c('Page.navigate', {
      url: `${base}?side=${side}&${side}=${collapsed ? 'collapsed' : 'expanded'}`,
    });
    await wait(
      `document.querySelector('${gear}') && document.querySelectorAll('.chat-messages .message-bubble').length > 8`,
    );
    await assertComposerAtBottom(`Populated Private (${width}×${height})`);
    await fill('textarea', 'Unsent private draft');
    await evaluate(`document.querySelector('.chat-messages').scrollTop = 170`);
    await sleep();
    const before = await layout();
    await evaluate(`document.querySelector('${gear}').focus()`);
    await click(gear);
    await wait(
      `document.querySelector('${rail}:not([hidden])') && !document.querySelector('#chat-model').disabled`,
    );
    await assertRailLayout('Agent');
    const open = await layout();
    assert(
      open.rails.length === 2 &&
        open.rails.some(([name]) => name.startsWith(side) && name.includes('chat-settings-rail')),
      'settings took wrong rail',
    );
    const other = side === 'left' ? 'right' : 'left';
    assert(
      JSON.stringify(open.rails.find(([name]) => name.startsWith(other))) ===
        JSON.stringify(before.rails.find(([name]) => name.startsWith(other))),
      'other rail changed',
    );
    assert(open.draft === before.draft && !open.overflow, 'draft changed or layout overflows');
    await click('#chat-settings-tab-room');
    await wait(
      "document.querySelector('#chat-session')?.getClientRects().length > 0 && !!document.querySelector('#chat-a2a-in-default')",
    );
    assert(
      await evaluate("!document.querySelector('.group-chat-trigger')"),
      'legacy header trigger remains',
    );
    await assertRailLayout('Sessions');
    await evaluate("document.querySelector('#chat-settings-tab-room').focus()");
    await c('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight' });
    await wait(
      "document.activeElement.id==='chat-settings-tab-group' && document.querySelector('#chat-settings-tab-group').ariaSelected==='true' && document.querySelectorAll('.group-room-actions').length===2",
    );
    assert(
      await evaluate(
        "!document.querySelector('[role=dialog]') && !!document.querySelector('textarea').getClientRects().length",
      ),
      'group directory obstructs private chat',
    );
    await assertRailLayout('Group Chat');
    if (side === 'right' && collapsed) {
      await screenshot('private-right-group');
      const autoOpen = '[aria-label="Auto-open Release planning"]';
      assert(
        await evaluate(`!document.querySelector('${autoOpen}').checked`),
        'Auto-open must start off',
      );
      await click(autoOpen);
      await wait(
        "conversationFixtureEvidence.some(r => r.path === '/api/group-channels?view=activity')",
      );
      assert(
        await evaluate(
          `document.querySelector('${autoOpen}').getBoundingClientRect().width > document.querySelector('${autoOpen}').getBoundingClientRect().height && !document.querySelector('.room-unread')`,
        ),
        'Auto-open switch layout or initial history',
      );
      await click(autoOpen);
      await click('.group-panel-heading button');
      await wait("document.activeElement.id==='new-group-name'");
      await screenshot('private-right-group-create');
      await fill('#new-group-name', 'New release sync');
      await click('.group-participant:nth-child(1) input');
      await click('.group-participant:nth-child(2) input');
      await click('#create-group-room [type=submit]');
      await wait(
        "document.querySelector('.group-transcript h1')?.textContent==='New release sync' && document.querySelector('[aria-current=true] strong')?.textContent==='New release sync'",
      );
      assert(
        await evaluate(
          "document.querySelector('.group-add-participant label').control === document.querySelector('.group-add-participant select')",
        ),
        'add participant selector is missing its visible label',
      );
      await fill('.group-add-participant select', 'quill');
      await click('.group-add-participant button');
      await wait(
        `!!document.querySelector('.group-members [aria-label="Settings for Quill"]') && document.querySelector('[aria-current=true] small')?.textContent==='3 members'`,
      );
      assert(
        await evaluate(
          "conversationFixtureEvidence.some(r=>r.method==='POST' && r.path==='/api/group-channels/room-created/participants' && r.body.participantAgentIds.join()==='quill')",
        ),
        'wrong add scope',
      );
      await click('[aria-label="Room options for New release sync"]');
      await click('[aria-label="Delete New release sync"]');
      await click('.group-room-confirm .secondary');
      assert(
        await evaluate("!conversationFixtureEvidence.some(r=>r.method==='DELETE')"),
        'cancel deleted the room',
      );
      await click('[aria-label="Room options for New release sync"]');
      await click('[aria-label="Delete New release sync"]');
      await click('.group-room-confirm .danger');
      await wait(
        `document.querySelector('textarea')?.value==='Unsent private draft' && !document.querySelector('[aria-label="Room options for New release sync"]')`,
      );
      assert(
        await evaluate(
          "conversationFixtureEvidence.some(r=>r.method==='DELETE' && r.path==='/api/group-channels/room-created')",
        ),
        'wrong deletion scope',
      );
    }
    if (side === 'left' && collapsed) {
      await click('.group-room-actions button:first-child');
      await wait(
        "document.querySelector('.group-transcript h1')?.textContent==='Release planning' && document.querySelector('[aria-current=true] strong')?.textContent==='Release planning'",
      );
      await assertComposerAtBottom(`Populated Group with settings open (${width}×${height})`);
      await screenshot('group-left-directory');
    }
    await click('#chat-settings-tab-room');
    if (side === 'right' && collapsed) await screenshot('private-right-room');
    if (side === 'left' && collapsed) {
      await wait(
        "document.querySelector('.group-transcript h1')?.textContent.includes('Release planning')",
      );
      await click('[aria-label="Settings for Hatchet"]');
      await wait(
        "document.querySelector('.chat-settings-field select').value === 'hatchet' && !document.querySelector('#chat-model').disabled",
      );
      await fill('#chat-model', 'gpt-5.2-mini');
      await wait(
        "document.querySelector('.chat-model-inheritance')?.textContent.includes('Conversation override')",
      );
      assert(
        await evaluate(
          "conversationFixtureEvidence.some(r => r.method==='PATCH' && r.path.includes('channelId=room-a') && r.body.models?.hatchet?.model==='gpt-5.2-mini')",
        ),
        'model scope incorrect',
      );
      await screenshot('group-left-agent');
      await fill('textarea', '$project');
      await wait(
        "[...document.querySelectorAll('[role=option]')].some(e=>e.textContent.includes('Burrow'))",
      );
      await evaluate(
        "[...document.querySelectorAll('[role=option]')].find(e=>e.textContent.includes('Burrow')).click()",
      );
      await wait(
        "conversationFixtureEvidence.some(r => r.method==='PATCH' && r.path.includes('channelId=room-a') && r.body.projectId==='burrow')",
      );
      await fill('textarea', 'Unsent group draft');
      await evaluate(
        "[...document.querySelectorAll('.document-tab-select')].find(e=>e.textContent==='Design studio').click()",
      );
      await wait(
        "document.querySelector('.group-transcript h1')?.textContent.includes('Design studio') && document.querySelector('textarea')?.value==='' && document.querySelector('#chat-model').value==='gpt-5.2'",
      );
      await evaluate(
        "[...document.querySelectorAll('.document-tab-select')].find(e=>e.textContent==='Release planning').click()",
      );
      await wait("document.querySelector('textarea')?.value==='Unsent group draft'");
      await evaluate(
        "[...document.querySelectorAll('.document-tab-select')].find(e=>e.textContent==='Chat · Smatchet').click()",
      );
      await wait("document.querySelector('textarea')?.value==='Unsent private draft'");
    }
    await click(close);
    await wait(`document.querySelector('${rail}').hidden`);
    const after = await layout();
    assert(
      JSON.stringify(after.rails) === JSON.stringify(before.rails) &&
        before.draft === after.draft &&
        !after.overflow,
      'saved rail/draft not restored',
    );
    if (!collapsed)
      assert(
        Math.abs(before.scroll - after.scroll) < 4,
        `scroll drift: ${before.scroll} -> ${after.scroll}`,
      );
    console.log(`${width}×${height} ${side} ${collapsed ? 'collapsed' : 'expanded'} verified`);
  }
  for (const [width, height, side] of [
    [850, 760, 'left'],
    [390, 844, 'right'],
  ]) {
    await c('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await c('Page.navigate', { url: `${base}?empty&longNames&side=${side}` });
    await wait(`!!document.querySelector('${gear}')`);
    await click(gear);
    await wait(`!document.querySelector('${rail}').hidden`);
    await assertRailLayout('Agent');
    await click('#chat-settings-tab-room');
    await assertRailLayout('Sessions');
    await click('#chat-settings-tab-group');
    await wait("document.querySelectorAll('.group-room-actions').length === 2");
    await assertRailLayout('Group Chat');
    await click('.group-panel-heading button');
    await wait("document.activeElement.id === 'new-group-name'");
    await assertRailLayout('Group Chat');
    assert(
      await evaluate(`(() => {
        const name = [...document.querySelectorAll('.group-participant-name')].at(-1);
        return name.offsetHeight > parseFloat(getComputedStyle(name).lineHeight) && name.scrollWidth <= name.clientWidth + 1;
      })()`),
      'Long participant name is not readable at narrow width',
    );
    await screenshot(`narrow-create-${width}`);
    await click('#create-group-room button.secondary');
    await wait("document.activeElement.textContent.trim() === 'New room'");
    if (width === 390) {
      await click(close);
      await click('[aria-label^="Select Quill"]');
      await wait(
        `document.querySelector('.document-tab-select[aria-selected=true]')?.textContent === 'Chat · Quill of the International Release and Design Council'`,
      );
      assert(
        await evaluate(`(() => {
          const tabs = document.querySelector('.document-tabs');
          return tabs.scrollWidth <= tabs.clientWidth + 1;
        })()`),
        'Long chat name overflowed the mobile tab strip',
      );
    }
    console.log(`${width}×${height} ${side} rail long room and participant names verified`);
  }
  for (const [width, height, side, active] of [
    [1860, 1360, 'right', true],
    [850, 760, 'right', false],
  ]) {
    await c('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await c('Page.navigate', { url: `${base}?empty&groupLayout&side=${side}` });
    await wait(`!!document.querySelector('${gear}')`);
    if (active) {
      await evaluate(
        "[...document.querySelectorAll('.document-tab-select')].find(e => e.textContent.includes('Release planning')).click()",
      );
      await wait("!!document.querySelector('.group-page .chat-settings-trigger')");
    }
    await click(gear);
    await click('#chat-settings-tab-group');
    await wait("document.querySelectorAll('.group-room-picker li').length === 7");
    if (active)
      await wait("!!document.querySelector('.group-participant-slot .group-add-participant')");
    await click('.group-panel-heading button');
    await wait("document.querySelectorAll('.group-participant input').length === 8");
    const result = await evaluate(`(() => {
      const content = document.querySelector('.chat-settings-content');
      const lists = [...content.querySelectorAll('.group-room-picker ul, .group-participant-grid')];
      const footer = content.querySelector('#create-group-room footer');
      const scrolls = element => element.scrollHeight > element.clientHeight + 1;
      return {
        railScrolls: scrolls(content),
        listsScroll: lists.some(scrolls),
        footerFits: footer.getBoundingClientRect().bottom <= content.getBoundingClientRect().bottom + 1,
      };
    })()`);
    assert(
      !result.listsScroll &&
        (active ? !result.railScrolls && result.footerFits : result.railScrolls),
      `${width}×${height} group layout: ${JSON.stringify(result)}`,
    );
    await screenshot(`group-scroll-${width}`);
    await evaluate("document.querySelector('.group-participant:last-child input').focus()");
    await c('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
    });
    await c('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
    });
    await wait("document.activeElement.textContent.trim() === 'Cancel'");
    assert(
      await evaluate(`(() => {
      const cancel = document.activeElement.getBoundingClientRect();
      const content = document.querySelector('.chat-settings-content').getBoundingClientRect();
      return cancel.top >= content.top && cancel.bottom <= content.bottom && cancel.bottom <= innerHeight;
    })()`),
      'Tabbing to Cancel did not scroll it into view',
    );
    await click('#create-group-room button.secondary');
    await wait("document.activeElement.textContent.trim() === 'New room'");
    console.log(
      `${width}×${height} Group Chat: content fits when possible, keyboard can reach Cancel`,
    );
  }
  const persistentSwitch = '#chat-persistent-mode';
  const duration = '.chat-settings-rail .persistent-hours-input input';
  const extension = '.persistent-run-activity .persistent-hours-input input';
  const extend = '.persistent-run-extension > button';
  const runPlus = '.chat-settings-rail button[aria-label^="Increase run duration"]';
  const extensionPlus = 'button[aria-label^="Increase extension duration"]';
  const extensionMinus = 'button[aria-label^="Decrease extension duration"]';
  const typeHours = async (selector, text) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).select()`);
    await c('Input.insertText', { text });
  };
  const changeTabByLabel = (label) =>
    evaluate(
      `[...document.querySelectorAll('.document-tab-select')].find(e => e.textContent === ${JSON.stringify(label)}).click()`,
    );
  await c('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 960,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await c('Page.navigate', { url: `${base}?empty&persistent` });
  await wait(`!!document.querySelector('${gear}')`);
  await click(gear);
  await wait(`document.querySelector('${persistentSwitch}')?.disabled === false`);
  await fill('#chat-effort', 'high');
  await wait(
    `document.querySelector('#chat-effort')?.value === 'high' && !document.querySelector('#chat-effort').disabled`,
  );
  await click(persistentSwitch);
  await wait(
    `document.querySelector('#chat-effort')?.disabled && document.querySelector('${duration}')?.value === '4' && !document.querySelector('${duration}').disabled`,
  );
  await click(runPlus);
  await wait(
    `document.querySelector('${duration}')?.value === '5' && !document.querySelector('${duration}').disabled && conversationFixtureEvidence.some(r => r.method === 'PATCH' && r.body.models?.smatchet?.persistent?.hours === 5)`,
  );
  await typeHours(duration, '24');
  assert(
    await evaluate(
      '!conversationFixtureEvidence.some(r => r.body?.models?.smatchet?.persistent?.hours === 24)',
    ),
    'Typing changed the saved run duration before commit',
  );
  await c('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
  });
  await c('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
  });
  await wait(
    `conversationFixtureEvidence.some(r => r.method === 'PATCH' && r.path.includes('agentId=smatchet&sessionId=default') && r.body.models?.smatchet?.persistent?.hours === 24 && r.body.models.smatchet.effort === 'high') && !document.querySelector('${persistentSwitch}').disabled`,
  );
  await screenshot('persistent-private-settings');
  await click(persistentSwitch);
  await wait(
    `!document.querySelector('#chat-effort')?.disabled && document.querySelector('#chat-effort')?.value === 'high'`,
  );
  await fill('#chat-model', 'gpt-5.2-mini');
  await wait(
    `document.querySelector('#chat-model')?.value === 'gpt-5.2-mini' && !document.querySelector('${persistentSwitch}')`,
  );
  assert(
    await evaluate(
      "!('persistent' in conversationFixtureEvidence.filter(r => r.method === 'PATCH').at(-1).body.models.smatchet)",
    ),
    'Persistent Mode leaked across model identity',
  );
  await click('#chat-settings-tab-room');
  await fill('#chat-session', 'notes');
  await wait(`!!document.querySelector('${extend}')`);
  await click(close);
  await typeHours(extension, '25');
  await wait(`document.querySelector('${extend}').disabled`);
  await typeHours(extension, '2');
  await wait(`!document.querySelector('${extend}').disabled`);
  assert(
    await evaluate("!conversationFixtureEvidence.some(r => r.path.endsWith('/extend'))"),
    'Selecting hours unexpectedly extended a run',
  );
  await click(extend);
  await wait(
    `document.querySelector('[role="timer"]')?.textContent.startsWith('5h') && conversationFixtureEvidence.some(r => r.path === '/api/chat/private-persistent/extend' && r.body.agentId === 'smatchet' && r.body.sessionId === 'notes' && r.body.hours === 2)`,
  );
  await screenshot('persistent-private-live');
  await changeTabByLabel('Release planning');
  await wait(`!!document.querySelector('${extend}')`);
  await click(gear);
  await click('#chat-settings-tab-agent');
  const participant = '.chat-settings-field select';
  await fill(participant, 'hatchet');
  await wait(`document.querySelector('${persistentSwitch}')?.disabled === false`);
  await click(persistentSwitch);
  await wait(
    `conversationFixtureEvidence.some(r => r.method === 'PATCH' && r.path.includes('channelId=room-a') && Object.keys(r.body.models ?? {}).join() === 'hatchet' && r.body.models.hatchet.persistent?.enabled)`,
  );
  await fill(participant, 'smatchet');
  await wait(`document.querySelector('${persistentSwitch}')?.checked === false`);
  await fill(participant, 'hatchet');
  await wait(`document.querySelector('${persistentSwitch}')?.checked === true`);
  await click(extensionPlus);
  await wait(`document.querySelector('${extension}').value === '2'`);
  await click(extensionMinus);
  await wait(`document.querySelector('${extension}').value === '1'`);
  await click(extend);
  await wait(
    `document.querySelector('[role="timer"]')?.textContent.startsWith('4h') && conversationFixtureEvidence.some(r => r.path === '/api/chat/group-persistent/extend' && r.body.agentId === 'hatchet' && r.body.sessionId === 'group-room-a' && r.body.hours === 1)`,
  );
  await screenshot('persistent-group-live');
  await c('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await click(close);
  assert(
    await evaluate(
      "(() => { const e = document.querySelector('.persistent-run-activity'); return e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth; })()",
    ),
    'Live controls clipped at narrow width',
  );
  await screenshot('persistent-live-narrow');
  console.log(
    'Persistent Mode: keyboard entry, step buttons, bounds, private settings and named run, participant isolation, explicit extension and narrow live layout verified',
  );
  await c('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 960,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await c('Page.navigate', {
    url: `${base}?residents&persistent&longNames&right=collapsed&left=collapsed`,
  });
  const planningTab = '.document-tab-select[role=tab]';
  const openRoom = (prefix) =>
    evaluate(
      `[...document.querySelectorAll('${planningTab}')].find(tab => tab.textContent.startsWith(${JSON.stringify(prefix)})).click()`,
    );
  await wait(`!!document.querySelector('.document-tab-group ${planningTab}')`);
  await openRoom('Release planning');
  const residentSettings = '[aria-label="Settings for Kerning"]';
  await wait(`!!document.querySelector('${residentSettings}')`);
  await click(residentSettings);
  await wait(
    `document.querySelector('${participant}')?.value === 'kerning' && document.querySelector('#chat-provider')?.disabled === false`,
  );
  assert(
    await evaluate("document.querySelector('#chat-provider').value === ''"),
    'Resident without a default should start without a provider',
  );
  await fill('#chat-provider', 'primary');
  await wait(
    "document.querySelector('#chat-model')?.value === 'gpt-5.2' && !document.querySelector('#chat-model').disabled",
  );
  assert(
    await evaluate(
      `!document.querySelector('${persistentSwitch}') && !document.querySelector('${duration}')`,
    ),
    'Resident was offered Persistent Mode on a capable model',
  );
  await fill('#chat-effort', 'high');
  await wait(
    "document.querySelector('#chat-effort')?.value === 'high' && !document.querySelector('#chat-effort').disabled && conversationFixtureEvidence.some(r => r.method === 'PATCH' && r.body.models?.kerning?.effort === 'high')",
  );
  await click(extend);
  await wait(
    `document.querySelector('[role="timer"]')?.textContent.startsWith('4h') && conversationFixtureEvidence.some(r => r.path === '/api/chat/group-persistent/extend' && r.body.agentId === 'hatchet' && r.body.sessionId === 'group-room-a' && r.body.hours === 1)`,
  );
  await screenshot('resident-settings-native-extend');
  await fill('#chat-model', 'gpt-5.2-mini');
  await wait(
    "document.querySelector('#chat-model')?.value === 'gpt-5.2-mini' && !document.querySelector('#chat-model').disabled",
  );
  await fill(participant, 'hatchet');
  await wait(`document.querySelector('${persistentSwitch}')?.disabled === false`);
  await fill(participant, 'kerning');
  await wait("document.querySelector('#chat-model')?.value === 'gpt-5.2-mini'");
  await evaluate('setFixtureResidentA2A(false)');
  // The registry refreshes every 15 seconds. Keep the rail and room mounted.
  const participantUnavailable = `document.querySelector('${participant}')?.value === '' && !document.querySelector('#chat-model')`;
  await wait(participantUnavailable, 240);
  assert(
    await evaluate(`(() => {
      const picker = document.querySelector('${participant}');
      return !picker.querySelector('[value="kerning"]') && !!picker.querySelector('[value="hatchet"]') &&
        !!document.querySelector('${residentSettings}') &&
        document.body.textContent.includes('Participant settings are unavailable.') &&
        !document.querySelector('#chat-provider, .chat-model-inheritance') &&
        conversationFixtureEvidence.filter(r => r.method === 'PATCH').length === 3;
    })()`),
    'Loss of A2A must keep the resident in the room without selecting another participant or writing settings',
  );
  await screenshot('resident-a2a-unavailable');
  await evaluate('setFixtureResidentA2A(true)');
  await wait("document.querySelector('#chat-model')?.value === 'gpt-5.2-mini'", 240);
  console.log('Resident A2A loss and recovery: no fallback, no write, saved model restored');
  await evaluate('removeFixtureResident()');
  await wait(
    `document.querySelector('${participant}')?.value === '' && !document.querySelector('#chat-model')`,
  );
  await evaluate('restoreFixtureResident()');
  await openRoom('Design studio');
  await wait(`!!document.querySelector('${residentSettings}')`);
  await click(residentSettings);
  await wait(
    `document.querySelector('${participant}')?.value === 'kerning' && document.querySelector('#chat-provider')?.value === ''`,
  );
  await c('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await click(close);
  await wait(`document.querySelector('${rail}').hidden`);
  const roomLabel = await evaluate(`(() => {
    const tab = document.querySelector('.document-tab-select[aria-selected=true]');
    const heading = document.querySelector('.group-transcript h1');
    const bounds = tab.getBoundingClientRect();
    return tab.textContent === heading.textContent && heading.classList.contains('sr-only') &&
      !document.querySelector('.group-heading') && bounds.left >= 0 && bounds.right <= innerWidth &&
      tab.scrollWidth <= tab.clientWidth + 1 ? tab.textContent : '';
  })()`);
  assert(
    roomLabel?.startsWith('Design studio —'),
    'Active long room title is not readable at narrow width',
  );
  const { nodes } = await c('Accessibility.getFullAXTree');
  assert(
    nodes.some(
      ({ role, name, ignored }) => !ignored && role.value === 'region' && name?.value === roomLabel,
    ),
    'Room transcript region has no accessible name',
  );
  assert(
    nodes.some(
      ({ role, name, ignored }) =>
        !ignored && role.value === 'heading' && name?.value === roomLabel,
    ),
    'Room heading missing from the accessibility tree',
  );
  await screenshot('room-title-narrow');
  await openRoom('Release planning');
  await wait(`!!document.querySelector('${residentSettings}')`);
  await click(residentSettings);
  await wait("document.querySelector('#chat-model')?.value === 'gpt-5.2-mini'");
  await click('.chat-model-inheritance button');
  await wait("document.querySelector('#chat-provider')?.value === ''");
  assert(
    await evaluate(`(() => {
    const writes = conversationFixtureEvidence.filter(request => request.method !== 'GET' && request.method !== 'POST');
    return writes.length === 4 && writes.every(({ method, path, body }) =>
      method === 'PATCH' && path === '/api/conversation-settings?channelId=room-a' && Object.keys(body.models).join() === 'kerning' &&
      (body.models.kerning === null || !('persistent' in body.models.kerning))) &&
      writes[0].body.models.kerning.modelConnectionId === 'primary' &&
      writes[1].body.models.kerning.effort === 'high' &&
      writes[2].body.models.kerning.model === 'gpt-5.2-mini' && writes[3].body.models.kerning === null &&
      !conversationFixtureEvidence.some(({ method, path }) => method !== 'GET' && path.includes('/model-selection'));
  })()`),
    'Resident save or reset escaped exact room/member scope',
  );
  console.log(
    'Resident model/effort save and reset, native-only Persistent Mode and independent Extend, unavailable-member guard, room isolation, and accessible narrow room verified',
  );
  for (const width of [1366, 390]) {
    await c('Emulation.setDeviceMetricsOverride', {
      width,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await evaluate("sessionStorage.removeItem('groupStage')");
    await c('Page.navigate', { url: `${base}?groupActivity` });
    const openActivityRoom = async () => {
      await wait(`!!document.querySelector('.document-tab-group ${planningTab}')`);
      await openRoom('Release planning');
      await wait("!!document.querySelector('.group-transcript .message')");
    };
    const messages = "document.querySelector('.group-transcript .chat-messages')";
    const status = "document.querySelector('.group-work-status')";
    const count = "document.querySelectorAll('.group-transcript .message').length";
    const busy = `${status}?.innerText.includes('Working: Smatchet, Hatchet') && ${status}.innerText.includes('8 queued') && ${count} === 20`;
    await openActivityRoom();
    await wait(busy);
    const reloadRoom = async () => {
      const start = await evaluate('performance.timeOrigin');
      await c('Page.reload');
      await wait(`performance.timeOrigin !== ${start}`);
      await openActivityRoom();
    };
    await reloadRoom();
    await wait(busy);
    assert(
      await evaluate(
        `(()=>{const s=${status}; const m=${messages}; return s.scrollWidth<=s.clientWidth && s.getBoundingClientRect().right<=innerWidth && m.scrollHeight-m.clientHeight-m.scrollTop<2;})()`,
      ),
      'Status overflow or latest message displaced',
    );
    // Narrow layouts scroll the entire page; desktop scrolls the transcript.
    await evaluate(`${status}.scrollIntoView({block:'center'})`);
    await screenshot(`busy-group-${width}`);
    const innerScroll = await evaluate(`${messages}.scrollHeight > ${messages}.clientHeight`);
    const anchor = `${messages}.querySelectorAll('.message')[4]`;
    await evaluate(`${anchor}.scrollIntoView({block:'center'})`);
    if (innerScroll) await wait(`${messages}.dataset.followLatest==='false'`);
    const anchorY = `${anchor}.getBoundingClientRect().top`;
    const position = await evaluate(anchorY);
    assert(position > 0 && position < 820, 'Reader anchor not visible');
    await evaluate("groupStage('stream')");
    await wait(
      `${count} === 21 && ${messages}.textContent.includes('Draft in progress') && !${status}.innerText.includes('queued')`,
    );
    assert((await evaluate(anchorY)) === position, 'Streaming moved the reader');
    await evaluate("groupStage('done')");
    const settled = `!${status} && ${count}===21 && ${messages}.textContent.includes('Review complete') && !${messages}.textContent.includes('Draft in progress')`;
    await wait(settled);
    assert((await evaluate(anchorY)) === position, 'Completion moved the reader');
    if (innerScroll) {
      await click('[aria-label="Jump to latest message"]');
      await wait(`${messages}.dataset.followLatest==='true'`);
    }
    await reloadRoom();
    await wait(settled);
    console.log(
      `Group activity ${width}px: concurrent runs, queue, refresh, streaming, reader position, completion and idle refresh passed`,
    );
  }
  assert(!exceptions.length, 'Uncaught browser exception');
  assert(
    network.every((url) => url.startsWith('http://127.0.0.1:') || url.startsWith('data:')),
    'Fixture contacted an external origin',
  );
} finally {
  if (browser) {
    browser.stdio[3].end();
    const closed = new Promise((resolve) => browser.once('exit', resolve));
    const killer = setTimeout(() => browser.kill('SIGKILL'), 4000);
    await closed;
    clearTimeout(killer);
  }
  await rm(profile, { recursive: true, force: true });
}
