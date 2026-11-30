// Owned local fixture only; no live runtime, model request, operator tab or profile.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.FIXTURE_URL || 'http://127.0.0.1:5186';
if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname))
  throw Error('Use an owned loopback fixture');
const evidence = process.env.EVIDENCE_DIR || (await mkdtemp('/tmp/composer-code-browser-'));
await mkdir(evidence, { recursive: true });
const profile = await mkdtemp(join(homedir(), 'composer-code-browser-'));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROMIUM_PATH || '/snap/bin/chromium',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
  viewport: { width: 1440, height: 1000 },
});
const failures = [],
  groups = [],
  requests = [];
context.on('page', (page) => page.on('pageerror', (error) => failures.push(String(error))));
await context.route('**/*', (route) => {
  requests.push(route.request().url());
  if (new URL(route.request().url()).origin !== new URL(url).origin) return route.abort();
  return route.continue();
});
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url });
const page = context.pages()[0];
page.on('pageerror', (error) => failures.push(String(error)));
const message = () => page.getByRole('textbox', { name: 'Message', exact: true });
const code = (number = 1) =>
  page.getByRole('textbox', { name: `Code block ${number}`, exact: true });
const after = (number = 1) =>
  page.getByRole('textbox', { name: `Message after code block ${number}`, exact: true });
const wire = () => page.locator('#last-wire').textContent();
const clear = () => page.getByRole('button', { name: 'Clear draft', exact: true }).click();
const paste = async (text) => {
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await page.keyboard.press('Control+V');
};
try {
  await page.goto(url);
  await message().fill('Use `inline code` as usual.');
  assert.equal(await code().count(), 0);
  await clear();
  await message().pressSequentially('``');
  assert.equal(await code().count(), 0);
  await message().pressSequentially('`');
  await code().waitFor();
  assert(await code().evaluate((el) => el === document.activeElement));
  groups.push('typed third backtick, inline text, immediate caret transfer');

  await page.keyboard.type('First line');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('indented');
  await page.keyboard.press('Enter');
  const body = 'First line\n\n  indented\n';
  assert.equal(await code().inputValue(), body);
  assert.equal(await wire(), '');
  await code().press('Control+Enter');
  await page.waitForFunction(() => document.querySelector('#last-wire').textContent.length > 0);
  assert.equal(await wire(), '```\n' + body + '\n```');
  assert.equal(await page.locator('pre code').last().textContent(), body + '\n');
  assert(await message().evaluate((el) => el === document.activeElement));
  await page.getByRole('button', { name: 'Copy code block' }).last().click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), body);
  groups.push('native multiline/Tab, actual Chat send acceptance, rendered first line, Copy code');

  await message().fill('Unsent browser draft');
  await message().press('Home');
  await message().press('ArrowUp');
  await code().waitFor();
  await after().press('ArrowDown');
  assert.equal(await message().inputValue(), 'Unsent browser draft');
  await clear();
  await message().pressSequentially('```');
  await code().pressSequentially('abc');
  await code().press('Control+Z');
  assert((await code().inputValue()).length < 3, 'Native undo must edit literal code');
  await code().press('Control+Shift+Z');
  assert.equal(await code().inputValue(), 'abc');
  groups.push('code-history recall restores unsent draft; native code undo/redo');

  await clear();
  await message().fill('old');
  await message().dispatchEvent('compositionstart');
  await message().fill('old日本語');
  assert(await page.getByRole('button', { name: 'Send message', exact: true }).isDisabled());
  await message().dispatchEvent('compositionend', { data: '日本語' });
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  assert.equal(await wire(), 'old日本語');
  groups.push('synthetic IME lifecycle guards button send until composition commits');

  await clear();
  const pasted = 'Before\n```js\n  one();\n```\nBetween\n```\ntwo\n```\nAfter';
  await message().focus();
  await paste(pasted);
  await after(2).waitFor();
  assert.equal(await code().inputValue(), '  one();');
  assert.equal(await code(2).inputValue(), 'two');
  assert(await after(2).evaluate((el) => el === document.activeElement && el.selectionStart === 5));
  await page.keyboard.type(' the paste');
  await after(2).press('Enter');
  await page.waitForFunction(() =>
    document.querySelector('#last-wire').textContent.endsWith('After the paste'),
  );
  assert.equal(await wire(), pasted + ' the paste');
  groups.push(
    'native clipboard paste, multiple snippets, language header, endpoint and prose send',
  );

  await page.getByRole('button', { name: 'Restore same-line draft' }).click();
  assert.equal(await code().inputValue(), 'This is the first sentence.\n\n  second line');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  assert.equal(await wire(), '```\nThis is the first sentence.\n\n  second line\n```');
  assert.equal(
    await page.locator('pre code').last().textContent(),
    'This is the first sentence.\n\n  second line\n',
  );
  groups.push('unedited restored first-line draft survives send/render');

  await clear();
  await message().pressSequentially('```');
  await code().fill('```js\n  nested\n```');
  await code().press('Control+Enter');
  assert.equal(await wire(), '````\n```js\n  nested\n```\n````');
  await clear();
  await message().pressSequentially('```');
  await code().press('Backspace');
  assert.equal(await code().count(), 0);
  assert(await message().evaluate((el) => el === document.activeElement));
  groups.push('safe nested fences and empty block removal');

  await message().pressSequentially('```');
  await code().fill('\n  \t\n');
  await code().press('Escape');
  assert.equal(await code().count(), 0);
  assert.equal(await message().inputValue(), '');
  assert(await message().evaluate((el) => el === document.activeElement));
  await message().pressSequentially('```');
  await page.getByRole('button', { name: 'Continue message', exact: true }).click();
  assert(await after().evaluate((el) => el === document.activeElement));
  await page.getByRole('button', { name: 'Remove code block 1', exact: true }).click();
  assert.equal(await code().count(), 0);
  assert(await message().evaluate((el) => el === document.activeElement));
  await message().fill('Before\n```js\nRemove this snippet\n```\nAfter');
  await page.getByRole('button', { name: 'Remove code block 1', exact: true }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await code().count(), 0);
  assert.equal(await message().inputValue(), 'Before\nAfter');
  assert(await message().evaluate((el) => el === document.activeElement));
  await message().press('Enter');
  assert.equal(await wire(), 'Before\nAfter');
  groups.push(
    'empty Escape cancellation and explicit X removal by mouse/keyboard, prose send without fences',
  );

  await message().fill('Before\n```\none\n```\nBetween\n```\ntwo\n```\nAfter');
  await page.getByRole('button', { name: 'Remove code block 2', exact: true }).click();
  assert.equal(await code().inputValue(), 'one');
  assert.equal(await code(2).count(), 0);
  assert.equal(await after().inputValue(), 'Between\nAfter');
  assert(await after().evaluate((el) => el === document.activeElement));
  await after().press('Enter');
  assert.equal(await wire(), 'Before\n```\none\n```\nBetween\nAfter');
  groups.push(
    'removing one populated code block preserves other snippets, neighboring prose and Markdown',
  );

  await message().pressSequentially('```');
  await code().fill('Keep this code');
  await page.getByRole('checkbox', { name: 'Reject send' }).check();
  await code().press('Control+Enter');
  assert.equal(await code().inputValue(), 'Keep this code');
  await page.getByRole('checkbox', { name: 'Reject send' }).uncheck();
  await code().press('Escape');
  assert(await after().evaluate((el) => el === document.activeElement));
  await after().fill('Continue here.');
  await after().press('Enter');
  assert.equal(await wire(), '```\nKeep this code\n```\nContinue here.');
  await message().pressSequentially('```');
  await page.getByRole('button', { name: 'Switch conversation' }).click();
  assert.equal(await message().inputValue(), 'Other conversation');
  assert.equal(await code().count(), 0);
  groups.push('unaccepted send preserves code, Escape exit, prose continuation, scope switch');

  await page.getByRole('button', { name: 'Load example' }).click();
  for (const [theme, width, height] of [
    ['midnight', 1440, 1000],
    ['blue-hour', 1280, 720],
    ['halloween', 1920, 1080],
    ['midnight', 1024, 768],
  ]) {
    await page.setViewportSize({ width, height });
    await page.getByRole('combobox', { name: 'Theme' }).selectOption(theme);
    const lineToken = await page
      .locator('.fixture-shell')
      .evaluate((el) => getComputedStyle(el).getPropertyValue('--line').trim());
    assert.equal(
      lineToken,
      { midnight: '#263d58', 'blue-hour': '#315478', halloween: '#493457' }[theme],
      'Use a real product palette',
    );
    const send = await page
      .getByRole('button', { name: 'Send message', exact: true })
      .boundingBox();
    assert(send && send.y >= 0 && send.y + send.height <= height, 'Send must remain visible');
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'No page horizontal overflow',
    );
    await page.screenshot({ path: join(evidence, `${theme}-${width}x${height}.png`) });
  }
  await code().fill(
    'x'.repeat(500) + '\n' + Array.from({ length: 120 }, (_, i) => `  row ${i}`).join('\n'),
  );
  assert(
    await code().evaluate(
      (el) => el.scrollWidth > el.clientWidth && el.scrollHeight > el.clientHeight,
    ),
  );
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert((await code().boundingBox()).height <= 261);
  await page.screenshot({ path: join(evidence, 'long-code-scroll.png') });
  groups.push(
    'Midnight/Blue Hour/Halloween, four desktop viewports, bounded multiline/horizontal code scrolling',
  );

  await page.goto(url + '?group=1');
  await message().pressSequentially('```');
  await code().fill('literal code');
  await code().press('Escape');
  await after().fill('@Sma');
  await after().press('Enter');
  assert.equal(await after().inputValue(), '@Smatchet ');
  assert.equal(await wire(), '');
  await after().press('Enter');
  assert.equal(await wire(), '```\nliteral code\n```\n@Smatchet ');
  groups.push('parent group-mention Enter takes precedence over sending');

  assert.deepEqual(failures, []);
  assert(requests.every((request) => new URL(request).origin === new URL(url).origin));
  await writeFile(
    join(evidence, 'results.json'),
    JSON.stringify({ groups, failures, requests, evidence }, null, 2),
  );
  console.log(JSON.stringify({ passed: groups.length, groups, evidence }, null, 2));
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
}
