'use strict';

// FS-UI-1 FS-PRJ-3: the sidebar in a real Node-RED editor (Playwright).
// Skipped locally when Playwright is not installed unless required by the release gate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { makeUserDir, startNodeRed, PASSWORD } = require('../helpers/nr.js');

let playwright = null;
try {
  playwright = require('playwright');
} catch (error) {
  if (process.env.FS_REQUIRE_BROWSER_TESTS === '1') {
    throw new Error('Playwright is required for browser tests', { cause: error });
  }
  playwright = null;
}

const flows = [
  { id: 't1aaaaaaaaaaaaaa', type: 'tab', label: 'Main', disabled: false, info: '' },
  { id: 'f1aaaaaaaaaaaaaa', type: 'function', z: 't1aaaaaaaaaaaaaa', name: 'calc', func: 'return msg;', outputs: 1, x: 100, y: 100, wires: [[]] }
];

async function openEditor(browser, nr, { lang = 'en-US', colorScheme = 'light' } = {}) {
  const context = await browser.newContext({ locale: lang, colorScheme });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${nr.base}/`);
  await page.fill('#node-dialog-login-username', 'admin');
  await page.fill('#node-dialog-login-password', PASSWORD);
  await page.click('#node-dialog-login-submit');
  await page.waitForFunction(() => document.querySelector('i.fa-code-fork'), null, { timeout: 30_000 });
  // Let the editor finish loading the flows: it switches to the info tab on load.
  await page.waitForFunction(() => {
    const loading = document.querySelector('#red-ui-loading-progress');
    return !loading || getComputedStyle(loading).display === 'none';
  }, null, { timeout: 30_000 });
  await page.waitForTimeout(500);
  // Click the tab button like a user would (Node-RED 5 sidebar buttons); Node-RED 4
  // may keep the tab in its overflow menu, then use the public sidebar API.
  const button = page.locator('i.fa-code-fork').first().locator('xpath=ancestor-or-self::*[self::a or self::button][1]');
  const shown = () => page.evaluate(() => {
    const head = document.querySelector('.redkern-splitter-head');
    return Boolean(head && head.getBoundingClientRect().width > 0 && head.offsetParent);
  });
  if (await button.isVisible()) await button.click().catch(() => {});
  if (!(await shown())) await page.evaluate(() => RED.sidebar.show('redkern-splitter'));
  await page.waitForFunction(() => {
    const head = document.querySelector('.redkern-splitter-head');
    return Boolean(head && head.getBoundingClientRect().width > 0 && head.offsetParent);
  });
  return { page, errors, context };
}

test('FS-UI-1 FS-PRJ-3 sidebar tab: fa-code-fork, message catalog texts, state by icon and text', { skip: !playwright && 'playwright not installed' }, async () => {
  const userDir = await makeUserDir({ flows });
  const nr = await startNodeRed({ userDir });
  let browser;
  try {
    browser = await playwright.chromium.launch();
    await nr.waitStatus((s) => s.state === 'complete');
    const { page, errors } = await openEditor(browser, nr);
    await page.waitForFunction(() => document.querySelector('.redkern-splitter-state')?.getAttribute('data-kind') === 'ok');
    assert.ok(await page.$('i.fa-code-fork'), 'tab icon fa-code-fork is rendered');
    const stateText = await page.textContent('.redkern-splitter-state');
    assert.match(stateText, /Complete · [0-9a-f]{8}/);
    assert.ok(await page.$('.redkern-splitter-state i.fa-check-circle'), 'state has its own icon shape');
    const panel = await page.textContent('.redkern-splitter-panel');
    assert.ok(!/splitter\.[a-z]/.test(panel), `raw message keys in panel: ${panel}`);
    assert.match(panel, /Flow splitter/);
    const accent = await page.$eval('.redkern-splitter-head', (el) => getComputedStyle(el).borderTopColor);
    assert.equal(accent, 'rgb(212, 196, 240)');
    // Editor resources are served from resources/ of the module.
    await page.waitForFunction(() => document.querySelector('.redkern-splitter-title img')?.naturalWidth > 0);
    // Node-RED falls back to a default icon for unknown names: check it is ours from icons/.
    const svg = await page.evaluate(() => fetch(document.querySelector('.redkern-splitter-title img').src).then((r) => r.text()));
    assert.match(svg, /M20 50v-14 M20 36l-10 -14/);
    const css = await page.evaluate(() => [...document.styleSheets].some((sheet) => (sheet.href || '').endsWith('resources/@redkern/node-red-flow-splitter/plugin.css')));
    assert.ok(css, 'plugin.css loaded from resources/');

    // Drift turns the state yellow with a warning icon and lists the file.
    await fs.writeFile(path.join(userDir, 'src/tabs/main--t1aaaaaa/calc--f1aaaaaa.js'), 'changed');
    let verifyStarted;
    const verifyRequestStarted = new Promise((resolve) => { verifyStarted = resolve; });
    await page.route('**/redkern/splitter/verify', async (route) => {
      verifyStarted();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.continue();
    });
    await page.click('.redkern-splitter-head button');
    await verifyRequestStarted;
    const overlay = page.locator('.redkern-splitter-verify-overlay');
    await overlay.waitFor({ state: 'visible' });
    assert.equal(await overlay.getAttribute('aria-modal'), 'true');
    assert.match(await overlay.textContent(), /Verifying flows/);
    await overlay.waitFor({ state: 'detached' });
    await page.unroute('**/redkern/splitter/verify');
    // The panel re-renders on every status change: check everything in one go.
    await page.waitForFunction(() => {
      const pill = document.querySelector('.redkern-splitter-state[data-kind="warn"]');
      const list = document.querySelector('.redkern-splitter-drift');
      return Boolean(pill && pill.querySelector('i.fa-exclamation-triangle') &&
        getComputedStyle(pill).backgroundColor === 'rgb(255, 244, 204)' &&
        list && /calc--f1aaaaaa\.js/.test(list.textContent));
    });
    assert.deepEqual(errors, []);
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await nr.stop();
    }
  }
});

test('FS-UI-1 sidebar falls back to English for the unsupported uk locale', { skip: !playwright && 'playwright not installed' }, async () => {
  const userDir = await makeUserDir({ flows });
  const nr = await startNodeRed({ userDir });
  let browser;
  try {
    browser = await playwright.chromium.launch();
    await nr.waitStatus((s) => s.state === 'complete');
    const { page } = await openEditor(browser, nr, { lang: 'uk', colorScheme: 'dark' });
    await page.waitForFunction(() => /Complete/.test(document.querySelector('.redkern-splitter-state')?.textContent || ''));
    assert.match(await page.textContent('.redkern-splitter-panel'), /Flow splitter/);
    assert.match(await page.textContent('.redkern-splitter-panel'), /Verify/);
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await nr.stop();
    }
  }
});
