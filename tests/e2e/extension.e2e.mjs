// End-to-end test: loads the unpacked extension into the installed Edge and/or Chrome
// and exercises it against live github.com pages.
//
//   npm run test:e2e
//   REPOZIP_E2E_BROWSERS=edge   REPOZIP_E2E_HEADED=1   REPOZIP_E2E_ARTIFACTS=<dir for screenshots>
//   GITHUB_TOKEN (optional) is used only by the test itself to compute expected results.

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowsers, launchBrowser } from './cdp.mjs';
import { readZip } from '../helpers/read-zip.mjs';

const EXTENSION_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = 'github/gitignore';
const FOLDER = 'community';
const FOLDER_URL = `https://github.com/${REPO}/tree/main/${FOLDER}`;
const ARTIFACTS = process.env.REPOZIP_E2E_ARTIFACTS || '';
const HEADLESS = !process.env.REPOZIP_E2E_HEADED;
const TIMEOUT = 60000;
const SHIFT = 8;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decoder = new TextDecoder();

async function githubApi(path) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com${path}`, { headers });
  if (!response.ok) throw new Error(`GitHub API ${path}: HTTP ${response.status}`);
  return response.json();
}

async function rawFile(commit, path) {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`https://raw.githubusercontent.com/${REPO}/${commit}/${encoded}`);
  if (!response.ok) throw new Error(`raw ${path}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

class Page {
  constructor(conn, sessionId, targetId) {
    this.conn = conn;
    this.session = conn.session(sessionId);
    this.targetId = targetId;
  }

  async evaluate(expression) {
    const { result, exceptionDetails } = await this.session.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }

  async waitFor(expression, { timeout = TIMEOUT, message } = {}) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.evaluate(expression);
        if (last) return last;
      } catch (err) {
        last = err.message;
      }
      await sleep(150);
    }
    throw new Error(`Timed out waiting for ${message || expression} (last value: ${JSON.stringify(last)})`);
  }

  async click(elementExpression, { modifiers = 0, clickCount = 1 } = {}) {
    await this.activate();
    // Only click once the element is really under the pointer and the layout has settled:
    // GitHub smooth-scrolls and inserts a sticky header shortly after the page scrolls.
    const { x, y } = await this.waitFor(
      `(async () => {
        const el = ${elementExpression};
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const measure = () => {
          const r = el.getBoundingClientRect();
          return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
        };
        const before = measure();
        const frames = new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await Promise.race([frames, new Promise((resolve) => setTimeout(resolve, 300))]);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const after = measure();
        if (!before || !after || before.x !== after.x || before.y !== after.y) return null;
        const root = el.getRootNode();
        const hit = (root.elementFromPoint ? root : document).elementFromPoint(after.x, after.y);
        return hit && (hit === el || el.contains(hit)) ? after : null;
      })()`,
      { message: `clickable ${elementExpression}` },
    );
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
    for (let count = 1; count <= clickCount; count++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await this.session.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: count, modifiers });
      }
    }
  }

  async navigate(url) {
    const loaded = this.conn.waitForEvent('Page.loadEventFired', (_, sessionId) => sessionId === this.session.id, TIMEOUT);
    await this.session.send('Page.navigate', { url });
    await loaded;
  }

  async activate() {
    await this.conn.send('Target.activateTarget', { targetId: this.targetId });
  }

  async screenshot(name, clipExpression) {
    if (!ARTIFACTS) return;
    const params = { format: 'png' };
    if (clipExpression) {
      const clip = await this.evaluate(
        `(() => { const r = (${clipExpression}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 }; })()`,
      );
      Object.assign(params, { clip, captureBeyondViewport: true });
    }
    const { data } = await this.session.send('Page.captureScreenshot', params);
    mkdirSync(ARTIFACTS, { recursive: true });
    writeFileSync(join(ARTIFACTS, name), Buffer.from(data, 'base64'));
  }

  async close() {
    await this.conn.send('Target.closeTarget', { targetId: this.targetId });
  }
}

async function openPage(conn, url) {
  const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(conn, sessionId, targetId);
  await page.session.send('Page.enable');
  await page.session.send('Runtime.enable');
  if (url) await page.navigate(url);
  return page;
}

async function waitForTarget(conn, predicate, timeout = TIMEOUT) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const { targetInfos } = await conn.send('Target.getTargets');
    const target = targetInfos.find(predicate);
    if (target) return target;
    await sleep(150);
  }
  throw new Error('Timed out waiting for a browser target');
}

/** Attaches to the extension's service worker (an open popup keeps it running). */
async function attachServiceWorker(conn, extensionId) {
  const url = `chrome-extension://${extensionId}/background.js`;
  const target = await waitForTarget(conn, (t) => t.type === 'service_worker' && t.url === url);
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const session = conn.session(sessionId);
  await session.send('Runtime.enable');
  return session;
}

/** Runs `trigger` and resolves with the first download it starts. */
async function captureDownload(conn, downloadDir, page, trigger, timeout = 120000) {
  let begun = null;
  const finished = new Map();
  const listener = ({ method, params }) => {
    if (method === 'Browser.downloadWillBegin' && !begun) begun = params;
    if (method === 'Browser.downloadProgress' && (params.state === 'completed' || params.state === 'canceled')) {
      finished.set(params.guid, params.state);
    }
  };
  conn.on('event', listener);
  try {
    await trigger();
    const deadline = Date.now() + timeout;
    while (!(begun && finished.has(begun.guid))) {
      if (Date.now() > deadline) {
        const status = await page.evaluate(PANEL_STATUS).catch(() => null);
        throw new Error(`${begun ? `Download ${begun.suggestedFilename} did not finish` : 'No download started'}; panel says: ${status}`);
      }
      await sleep(100);
    }
  } finally {
    conn.off('event', listener);
  }
  assert.equal(finished.get(begun.guid), 'completed', `${begun.suggestedFilename} completed`);
  return { name: begun.suggestedFilename, url: begun.url, bytes: new Uint8Array(readFileSync(join(downloadDir, begun.guid))) };
}

// Expressions evaluated in the GitHub page (DOM is shared with the content script).
const rowBox = (key) =>
  `[...document.querySelectorAll('input.repozip-cb:not(.repozip-all)')].find((b) => b.dataset.repozipKey === ${JSON.stringify(key)} && b.getClientRects().length)`;
const rowIcon = (key) => `(${rowBox(key)})?.closest('.react-directory-filename-column')?.querySelector(':scope > svg')`;
const SELECT_ALL = `[...document.querySelectorAll('input.repozip-all')].find((b) => b.getClientRects().length)`;
const panel = (selector) => `document.getElementById('repozip-panel-host')?.shadowRoot?.querySelector(${JSON.stringify(selector)})`;
const PANEL_LABEL = `${panel('.actions')}?.hidden === false ? ${panel('.label')}.textContent : null`;
const PANEL_STATUS = `${panel('.card')}?.hidden === false ? ${panel('.text')}.textContent : null`;
const SELECTED_KEYS = `[...document.querySelectorAll('tr.repozip-selected')].map((tr) => tr.querySelector('input.repozip-cb')?.dataset.repozipKey).sort()`;
const ROW_KEYS = `[...new Set([...document.querySelectorAll('input.repozip-cb:not(.repozip-all)')].map((b) => b.dataset.repozipKey))]`;
const EMBEDDED_COMMIT = `(() => {
  for (const s of document.querySelectorAll('script[data-target="react-app.embeddedData"]')) {
    const m = s.textContent.match(/"currentOid":"([0-9a-f]{40})"/);
    if (m) return m[1];
  }
  return null;
})()`;

const key = (kind, path) => `${kind}:main/${FOLDER}/${path}`;

const found = findBrowsers();
const wanted = (process.env.REPOZIP_E2E_BROWSERS || 'edge,chrome').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

for (const name of wanted) {
  const executable = found[name];
  describe(`RepoZip in ${name}`, { skip: !executable && `${name} is not installed` }, () => {
    let browser;
    let conn;
    let page;
    let extensionId;
    let commit;
    let folderTree;
    let workDir;
    let downloadDir;
    const extensionErrors = [];
    const pageErrors = [];

    before(async () => {
      workDir = mkdtempSync(join(tmpdir(), `repozip-e2e-${name}-`));
      downloadDir = join(workDir, 'downloads');
      mkdirSync(downloadDir);
      browser = await launchBrowser(executable, { userDataDir: join(workDir, 'profile'), headless: HEADLESS });
      conn = browser.conn;
      console.log(`# ${name}: ${browser.version.product} (${HEADLESS ? 'headless' : 'headed'})`);
      ({ id: extensionId } = await conn.send('Extensions.loadUnpacked', { path: EXTENSION_DIR }));
      await conn.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloadDir, eventsEnabled: true });

      conn.on('event', ({ method, params }) => {
        if (method === 'Runtime.exceptionThrown') {
          const details = params.exceptionDetails;
          const text = details.exception?.description || details.text;
          const urls = [details.url, ...(details.stackTrace?.callFrames || []).map((f) => f.url)].join(' ');
          (urls.includes(`chrome-extension://${extensionId}`) ? extensionErrors : pageErrors).push(text);
        } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
          const text = params.args.map((a) => a.value ?? a.description ?? '').join(' ');
          (text.startsWith('[RepoZip]') ? extensionErrors : pageErrors).push(text);
        }
      });

      page = await openPage(conn, FOLDER_URL);
    });

    after(async () => {
      if (pageErrors.length) console.log(`# ${name}: page logged ${pageErrors.length} error(s):\n#   ${pageErrors.map((e) => e.split('\n')[0]).join('\n#   ')}`);
      await browser?.close();
      if (workDir) rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    });

    test('adds a checkbox to every row of the file list', async () => {
      await page.waitFor(`${ROW_KEYS}.length > 0`, { message: 'RepoZip checkboxes' });
      commit = await page.evaluate(EMBEDDED_COMMIT);
      assert.match(commit, /^[0-9a-f]{40}$/);
      folderTree = (await githubApi(`/repos/${REPO}/git/trees/${commit}:${FOLDER}?recursive=1`)).tree;
      const expected = folderTree
        .filter((e) => !e.path.includes('/'))
        .map((e) => key(e.type === 'tree' ? 'tree' : 'blob', e.path))
        .sort();

      await page.waitFor(`${ROW_KEYS}.length === ${expected.length}`, { message: `${expected.length} rows` });
      assert.deepEqual((await page.evaluate(ROW_KEYS)).sort(), expected);
      assert.ok(await page.evaluate(SELECT_ALL), 'select-all checkbox in the header');
      assert.equal(await page.waitFor(PANEL_LABEL), 'Download folder');
    });

    test('selects rows with click, shift+click, select-all and clear', async () => {
      await page.click(rowBox(key('tree', 'BoxLang')));
      await page.waitFor(`${SELECTED_KEYS}.length === 1`);
      assert.equal(await page.evaluate(PANEL_LABEL), 'Download 1 selected');

      await page.click(rowBox(key('tree', 'Elixir')), { modifiers: SHIFT });
      await page.waitFor(`${SELECTED_KEYS}.length === 4`);
      assert.deepEqual(await page.evaluate(SELECTED_KEYS), ['BoxLang', 'CFML', 'DotNet', 'Elixir'].map((n) => key('tree', n)));
      assert.equal(await page.evaluate('location.pathname'), `/${REPO}/tree/main/${FOLDER}`, 'clicking a checkbox does not navigate');

      await page.click(SELECT_ALL);
      const total = (await page.evaluate(ROW_KEYS)).length;
      await page.waitFor(`${SELECTED_KEYS}.length === ${total}`);
      assert.equal(await page.evaluate(PANEL_LABEL), `Download ${total} selected`);

      await page.click(panel('.clear'));
      await page.waitFor(`${SELECTED_KEYS}.length === 0`);
      assert.equal(await page.evaluate(PANEL_LABEL), 'Download folder');
    });

    test('downloads the selection as a ZIP that matches the repository', async () => {
      await page.click(rowBox(key('tree', 'AWS')));
      await page.click(rowIcon(key('tree', 'DotNet')), { clickCount: 2 });
      await page.click(rowBox(key('blob', 'Alteryx.gitignore')));
      await page.waitFor(`${SELECTED_KEYS}.length === 3`);
      assert.equal(await page.evaluate(PANEL_LABEL), 'Download 3 selected');
      await page.screenshot(`${name}-selection.png`);

      const download = await captureDownload(conn, downloadDir, page, () => page.click(panel('.download')));
      assert.equal(download.name, 'gitignore-community.zip');
      const entries = await readZip(download.bytes);
      const expected = folderTree
        .filter((e) => e.type === 'blob' && (e.path.startsWith('AWS/') || e.path.startsWith('DotNet/') || e.path === 'Alteryx.gitignore'))
        .map((e) => e.path)
        .sort();
      assert.deepEqual(entries.map((e) => e.name).sort(), expected);
      for (const entry of entries) {
        assert.deepEqual(entry.data, await rawFile(commit, `${FOLDER}/${entry.name}`), `content of ${entry.name}`);
      }
      assert.match(await page.waitFor(PANEL_STATUS), new RegExp(`^Saved gitignore-community\\.zip \\(${expected.length} files`));
      await page.screenshot(`${name}-saved.png`);
    });

    test('popup shows page status and its settings toggle the page UI', async () => {
      const popup = await openPage(conn, `chrome-extension://${extensionId}/popup/popup.html`);
      try {
        await popup.waitFor(`document.getElementById('account-signed-out').hidden === false`, { message: 'signed-out account section' });
        assert.equal(await popup.evaluate(`document.getElementById('theme').value`), 'auto');
        assert.deepEqual(
          await popup.evaluate(`['showCheckboxes','showButton','compress','singleFileRaw'].map((id) => document.getElementById(id).checked)`),
          [true, true, true, true],
        );
        const status = await popup.evaluate(`(async () => {
          const [tab] = await chrome.tabs.query({ url: 'https://github.com/${REPO}/*' });
          return chrome.runtime.sendMessage({ type: 'repozip:forward', tabId: tab.id, message: { type: 'repozip:status' } });
        })()`);
        assert.equal(status.repo, REPO);
        assert.equal(status.hasListing, true);
        assert.equal(status.selectedCount, 3);
        assert.equal(status.user, '', 'the test browser is not signed in to github.com');
        await popup.screenshot(`${name}-popup.png`, 'document.body');

        await popup.click(`document.getElementById('showCheckboxes')`);
        await page.waitFor(`document.querySelectorAll('input.repozip-cb').length === 0`, { message: 'checkboxes removed' });
        await popup.click(`document.getElementById('showCheckboxes')`);
        await page.waitFor(`${ROW_KEYS}.length > 0`, { message: 'checkboxes restored' });
      } finally {
        await popup.close();
      }
    });

    test('popup and context-menu requests are relayed to the page by the service worker', async () => {
      const popup = await openPage(conn, `chrome-extension://${extensionId}/popup/popup.html`);
      const forward = (request) =>
        popup.evaluate(`(async () => {
          const [tab] = await chrome.tabs.query({ url: 'https://github.com/${REPO}/*' });
          return chrome.runtime.sendMessage({ type: 'repozip:forward', tabId: tab.id, message: { type: 'repozip:download', request: ${JSON.stringify(request)} } });
        })()`);
      try {
        const file = await captureDownload(conn, downloadDir, page, () =>
          forward({ mode: 'url', url: `https://github.com/${REPO}/blob/main/${FOLDER}/AWS/CDK.gitignore` }),
        );
        assert.equal(file.name, 'CDK.gitignore');
        assert.deepEqual(file.bytes, await rawFile(commit, `${FOLDER}/AWS/CDK.gitignore`));

        const zip = await captureDownload(conn, downloadDir, page, () =>
          forward({ mode: 'url', url: `https://github.com/${REPO}/tree/main/${FOLDER}/Golang` }),
        );
        assert.equal(zip.name, 'gitignore-Golang.zip');
        const names = (await readZip(zip.bytes)).map((e) => e.name).sort();
        assert.deepEqual(names, folderTree.filter((e) => e.type === 'blob' && e.path.startsWith('Golang/')).map((e) => e.path).sort());
      } finally {
        await popup.close();
      }
    });

    test('downloads from a repository the API cannot see (private, no token) through the GitHub session', async () => {
      // Make api.github.com and direct raw.githubusercontent.com requests 404, exactly as for a private repository.
      // Requests that github.com/raw redirects to raw.githubusercontent.com still go through.
      const counts = { api: 0, rawDirect: 0, rawViaGitHub: 0 };
      const notFound = {
        responseCode: 404,
        responseHeaders: [
          { name: 'Access-Control-Allow-Origin', value: '*' },
          { name: 'Content-Type', value: 'application/json' },
        ],
        body: Buffer.from('{"message":"Not Found"}').toString('base64'),
      };
      const onPaused = ({ method, params, sessionId }) => {
        if (method !== 'Fetch.requestPaused' || sessionId !== page.session.id) return;
        const host = new URL(params.request.url).hostname;
        const block = host === 'api.github.com' || (host === 'raw.githubusercontent.com' && !params.redirectedRequestId);
        if (host === 'api.github.com') counts.api++;
        else if (host === 'raw.githubusercontent.com') counts[block ? 'rawDirect' : 'rawViaGitHub']++;
        page.session
          .send(block ? 'Fetch.fulfillRequest' : 'Fetch.continueRequest', { requestId: params.requestId, ...(block ? notFound : {}) })
          .catch(() => {});
      };
      conn.on('event', onPaused);
      await page.session.send('Fetch.enable', {
        patterns: [{ urlPattern: 'https://api.github.com/*' }, { urlPattern: 'https://raw.githubusercontent.com/*' }],
      });
      const popup = await openPage(conn, `chrome-extension://${extensionId}/popup/popup.html`);
      try {
        await page.activate();
        if ((await page.evaluate(SELECTED_KEYS)).length) await page.click(panel('.clear'));
        await page.waitFor(`${SELECTED_KEYS}.length === 0`);
        await page.click(rowBox(key('tree', 'JavaScript')));
        await page.click(rowBox(key('tree', 'Linux')));
        await page.waitFor(`${SELECTED_KEYS}.length === 2`);

        const zip = await captureDownload(conn, downloadDir, page, () => page.click(panel('.download')));
        const expected = folderTree
          .filter((e) => e.type === 'blob' && (e.path.startsWith('JavaScript/') || e.path.startsWith('Linux/')))
          .map((e) => e.path)
          .sort();
        const entries = await readZip(zip.bytes);
        assert.deepEqual(entries.map((e) => e.name).sort(), expected);
        for (const entry of entries) {
          assert.deepEqual(entry.data, await rawFile(commit, `${FOLDER}/${entry.name}`), `content of ${entry.name}`);
        }
        assert.ok(counts.api >= 1, `the API was tried first: ${JSON.stringify(counts)}`);
        assert.equal(counts.rawDirect, 0, 'after falling back, no requests are wasted on raw.githubusercontent.com');
        assert.equal(counts.rawViaGitHub, expected.length, 'every file came through github.com/raw');

        // A link elsewhere in the repository: GitHub resolves the ref and path itself.
        const linked = await captureDownload(conn, downloadDir, page, () =>
          popup.evaluate(`(async () => {
            const [tab] = await chrome.tabs.query({ url: 'https://github.com/${REPO}/*' });
            return chrome.runtime.sendMessage({ type: 'repozip:forward', tabId: tab.id, message: { type: 'repozip:download', request: { mode: 'url', url: 'https://github.com/${REPO}/tree/main/${FOLDER}/Obsidian' } } });
          })()`),
        );
        assert.equal(linked.name, 'gitignore-Obsidian.zip');
        assert.deepEqual(
          (await readZip(linked.bytes)).map((e) => e.name).sort(),
          folderTree.filter((e) => e.type === 'blob' && e.path.startsWith('Obsidian/')).map((e) => e.path).sort(),
        );
      } finally {
        await popup.close();
        await page.session.send('Fetch.disable');
        conn.off('event', onPaused);
      }
    });

    test('theme follows the browser and system, and Light/Dark override the popup and the on-page panel', async () => {
      const popup = await openPage(conn, `chrome-extension://${extensionId}/popup/popup.html`);
      const background = () => popup.evaluate(`getComputedStyle(document.body).backgroundColor`);
      const panelBackground = `getComputedStyle(${panel('.card')}).backgroundColor`;
      const setTheme = (value) =>
        popup.evaluate(`(() => { const s = document.getElementById('theme'); s.value = '${value}'; s.dispatchEvent(new Event('change')); })()`);
      const emulate = (scheme) =>
        popup.session.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      try {
        await popup.waitFor(`document.getElementById('theme').value === 'auto'`);
        await emulate('dark');
        assert.equal(await background(), 'rgb(13, 17, 23)', 'automatic theme follows a dark browser/system');
        await emulate('light');
        assert.equal(await background(), 'rgb(255, 255, 255)', 'automatic theme follows a light browser/system');

        await emulate('light');
        await setTheme('dark');
        assert.equal(await background(), 'rgb(13, 17, 23)', 'Dark overrides a light system');
        await page.waitFor(`document.getElementById('repozip-panel-host')?.dataset.theme === 'dark'`, { message: 'dark panel' });
        assert.equal(await page.evaluate(panelBackground), 'rgb(21, 27, 35)', 'Dark overrides the (light) GitHub page theme');
        await popup.screenshot(`${name}-popup-dark.png`, 'document.body');

        await emulate('dark');
        await setTheme('light');
        assert.equal(await background(), 'rgb(255, 255, 255)', 'Light overrides a dark system');
        await page.waitFor(`document.getElementById('repozip-panel-host')?.dataset.theme === 'light'`, { message: 'light panel' });

        // A forced theme is applied before the popup paints the next time it opens.
        const reopened = await openPage(conn, `chrome-extension://${extensionId}/popup/popup.html`);
        assert.equal(await reopened.evaluate(`document.documentElement.dataset.theme`), 'light');
        await reopened.close();

        await setTheme('auto');
        assert.equal(await popup.evaluate(`document.documentElement.dataset.theme ?? 'auto'`), 'auto');
        await page.waitFor(`!('theme' in document.getElementById('repozip-panel-host').dataset)`, { message: 'panel back to GitHub theme' });
      } finally {
        await popup.close();
      }
    });

    test('Sign in with GitHub runs the device flow and the page uses (and recovers from) the saved sign-in', async () => {
      const CLIENT_ID = 'Ov23liRepoZipE2E01';
      const UNKNOWN_CLIENT_ID = 'Ov23liNotRegistered0';
      const FAKE_TOKEN = 'e2e-placeholder-not-a-real-credential';
      const popup = await openPage(conn, `chrome-extension://${extensionId}/popup/popup.html`);
      await popup.waitFor(`document.getElementById('account-signed-out').hidden === false`);

      // Stand in for GitHub's OAuth endpoints, which need a registered OAuth App.
      await popup.evaluate(`chrome.runtime.sendMessage({ type: 'repozip:auth-cancel' })`); // wakes the service worker
      const worker = await attachServiceWorker(conn, extensionId);
      const deviceCodeRequests = [];
      const tokenRequests = [];
      let tokenPolls = 0;
      const json = (body, { cors = false, status = 200 } = {}) => ({
        responseCode: status,
        responseHeaders: [
          { name: 'Content-Type', value: 'application/json' },
          ...(cors ? [{ name: 'Access-Control-Allow-Origin', value: '*' }] : []),
        ],
        body: Buffer.from(JSON.stringify(body)).toString('base64'),
      });
      const onWorkerRequest = ({ method, params, sessionId }) => {
        if (method !== 'Fetch.requestPaused' || sessionId !== worker.id) return;
        const { url, method: httpMethod, postData = '' } = params.request;
        const form = Object.fromEntries(new URLSearchParams(postData));
        let reply = null;
        if (httpMethod !== 'OPTIONS') {
          // github.com sends no CORS headers: the worker must reach it through its host permission.
          if (url === 'https://github.com/login/device/code') {
            deviceCodeRequests.push(form);
            reply =
              form.client_id === UNKNOWN_CLIENT_ID
                ? json({ error: 'Not Found' }, { status: 404 }) // what GitHub answers for an unknown Client ID
                : json({ device_code: 'e2e-device-code', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 });
          } else if (url === 'https://github.com/login/oauth/access_token') {
            tokenRequests.push(form);
            reply = ++tokenPolls < 2 ? json({ error: 'authorization_pending' }) : json({ access_token: FAKE_TOKEN, token_type: 'bearer', scope: 'repo' });
          } else if (url === 'https://api.github.com/user') {
            reply = json({ login: 'octocat' }, { cors: true });
          }
        }
        worker
          .send(reply ? 'Fetch.fulfillRequest' : 'Fetch.continueRequest', { requestId: params.requestId, ...(reply || {}) })
          .catch(() => {});
      };
      conn.on('event', onWorkerRequest);
      await worker.send('Fetch.enable', {
        patterns: [{ urlPattern: 'https://github.com/login/*' }, { urlPattern: 'https://api.github.com/user' }],
      });

      const authHeaders = [];
      const onPageRequest = ({ method, params, sessionId }) => {
        if (method !== 'Fetch.requestPaused' || sessionId !== page.session.id) return;
        authHeaders.push(params.request.headers.Authorization || '');
        page.session.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      };

      try {
        const builtInClientId = await popup.evaluate(`globalThis.RepoZip.Config.oauthClientId`);
        if (builtInClientId) {
          assert.equal(await popup.evaluate(`document.getElementById('client-state').textContent`), 'Using the built-in OAuth App.');
        } else {
          // Without a client ID the popup points to the setting instead of failing silently.
          await popup.click(`document.getElementById('signin')`);
          await popup.waitFor(`document.getElementById('account-result').textContent.includes("isn't set up")`);
          assert.equal(await popup.evaluate(`document.getElementById('advanced').open`), true);
        }

        // A Client ID under Advanced overrides the built-in OAuth App. Start with one GitHub doesn't know.
        const saveClientId = async (value) => {
          await popup.evaluate(`document.getElementById('advanced').open = true`);
          await popup.evaluate(`document.getElementById('client-input').value = '${value}'`);
          await popup.click(`document.querySelector('#client-form button')`);
          await popup.waitFor(`document.getElementById('client-state').textContent === 'Using your own OAuth App.'`);
        };
        await saveClientId(UNKNOWN_CLIENT_ID);
        await popup.click(`document.getElementById('signin')`);
        await popup.waitFor(`document.getElementById('account-result').textContent.includes("doesn't recognise the OAuth App Client ID")`);
        assert.equal(await popup.evaluate(`document.getElementById('advanced').open`), true, 'Advanced opens to fix the Client ID');

        // Saving a working Client ID clears the error and continues to the GitHub code without another click.
        await saveClientId(CLIENT_ID);
        await popup.waitFor(`document.getElementById('device-code').textContent === 'WDJB-MJHT'`, { message: 'sign-in resumed after saving the Client ID' });
        assert.equal(await popup.evaluate(`document.getElementById('device-flow').hidden`), false);
        assert.equal(await popup.evaluate(`document.getElementById('account-result').textContent`), '', 'the stale error is gone');
        assert.deepEqual(deviceCodeRequests, [
          { client_id: UNKNOWN_CLIENT_ID, scope: 'repo' },
          { client_id: CLIENT_ID, scope: 'repo' },
        ]);
        await popup.screenshot(`${name}-popup-signin.png`, 'document.body');

        await popup.click(`document.getElementById('device-open')`);
        // Signed-out visitors are redirected to /login?return_to=…/login/device.
        const deviceTab = await waitForTarget(
          conn,
          (t) => t.type === 'page' && decodeURIComponent(t.url).startsWith('https://github.com/login') && decodeURIComponent(t.url).includes('/login/device'),
        );
        await conn.send('Target.closeTarget', { targetId: deviceTab.targetId });

        await popup.waitFor(`document.getElementById('account-name').textContent === 'Signed in to GitHub as octocat.'`, {
          message: 'signed-in state',
        });
        assert.deepEqual(tokenRequests.at(-1), {
          client_id: CLIENT_ID,
          device_code: 'e2e-device-code',
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        });
        const stored = await popup.evaluate(`chrome.storage.local.get(['token', 'tokenSource', 'login'])`);
        assert.deepEqual(stored, { token: FAKE_TOKEN, tokenSource: 'oauth', login: 'octocat' });
        assert.equal(await popup.evaluate(`chrome.storage.session.get('authFlow').then((s) => s.authFlow ?? null)`), null);

        // The page sends the saved sign-in to the API; GitHub rejects this fake token, so the session takes over.
        conn.on('event', onPageRequest);
        await page.session.send('Fetch.enable', { patterns: [{ urlPattern: 'https://api.github.com/*' }] });
        const zip = await captureDownload(conn, downloadDir, page, () =>
          popup.evaluate(`(async () => {
            const [tab] = await chrome.tabs.query({ url: 'https://github.com/${REPO}/*' });
            return chrome.runtime.sendMessage({ type: 'repozip:forward', tabId: tab.id, message: { type: 'repozip:download', request: { mode: 'url', url: 'https://github.com/${REPO}/tree/main/${FOLDER}/Python' } } });
          })()`),
        );
        assert.ok(authHeaders.includes(`Bearer ${FAKE_TOKEN}`), 'the saved sign-in was sent to api.github.com');
        assert.deepEqual(
          (await readZip(zip.bytes)).map((e) => e.name).sort(),
          folderTree.filter((e) => e.type === 'blob' && e.path.startsWith('Python/')).map((e) => e.path).sort(),
        );
        assert.match(
          await page.waitFor(`${panel('ul')}?.textContent || null`),
          /rejected your saved sign-in/,
          'the user is told to sign in again',
        );

        await popup.click(`document.getElementById('account-signout')`);
        await popup.waitFor(`document.getElementById('account-signed-out').hidden === false`);
        assert.deepEqual(await popup.evaluate(`chrome.storage.local.get(['token', 'tokenSource', 'login'])`), {});
      } finally {
        conn.off('event', onWorkerRequest);
        conn.off('event', onPageRequest);
        await page.session.send('Fetch.disable').catch(() => {});
        await worker.send('Fetch.disable').catch(() => {});
        await popup.evaluate(`chrome.storage.local.remove('oauthClientId')`).catch(() => {});
        await popup.close();
      }
    });

    test('repository home page downloads the whole repository through GitHub', async () => {
      await page.activate();
      await page.navigate(`https://github.com/${REPO}`);
      await page.waitFor(`${ROW_KEYS}.length > 0`, { message: 'checkboxes on the repository home page' });
      const keys = await page.evaluate(ROW_KEYS);
      assert.ok(keys.every((k) => /^(tree|blob):main\/[^/]+$/.test(k)), `only direct children are selectable: ${keys.filter((k) => !/^(tree|blob):main\/[^/]+$/.test(k))}`);
      assert.equal(await page.waitFor(PANEL_LABEL), 'Download repository');

      const archive = await captureDownload(conn, downloadDir, page, () => page.click(panel('.download')));
      assert.match(archive.url, /github\.com\/github\/gitignore\/(archive|zip)\//);
      assert.ok(archive.name.endsWith('.zip'), archive.name);
      assert.deepEqual([...archive.bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04], 'archive is a ZIP');
    });

    test('logs no extension errors', () => {
      assert.deepEqual(extensionErrors, []);
    });
  });
}
