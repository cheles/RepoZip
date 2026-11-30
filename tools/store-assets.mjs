// Renders Chrome Web Store / Edge Add-ons images into store/ from the real extension:
//   store/screenshot-1-select.png   1280x800  selecting files on github.com
//   store/screenshot-2-saved.png    1280x800  the ZIP was saved
//   store/screenshot-3-popup.png    1280x800  the popup in light and dark themes
//   store/promo-small-440x280.png   440x280   small promo tile
//
//   npm run store-assets            (uses installed Chrome, or Edge)

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowsers, launchBrowser } from '../tests/e2e/cdp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'store');
const FOLDER_URL = 'https://github.com/github/gitignore/tree/main/community';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openPage(conn, { width, height }) {
  const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
  const session = conn.session(sessionId);
  await session.send('Page.enable');
  await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const page = {
    async evaluate(expression) {
      const { result, exceptionDetails } = await session.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    },
    async waitFor(expression, timeout = 60000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await page.evaluate(expression).catch(() => false)) return;
        await sleep(150);
      }
      throw new Error(`Timed out waiting for ${expression}`);
    },
    async navigate(url) {
      const loaded = conn.waitForEvent('Page.loadEventFired', (_, id) => id === sessionId, 60000);
      await session.send('Page.navigate', { url });
      await loaded;
    },
    async capture(file) {
      await sleep(400);
      const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(OUT, file), Buffer.from(data, 'base64'));
      console.log(`  store/${file}`);
    },
    close: () => conn.send('Target.closeTarget', { targetId }),
  };
  return page;
}

const panel = (selector) => `document.getElementById('repozip-panel-host')?.shadowRoot?.querySelector(${JSON.stringify(selector)})`;
const rowBox = (name) =>
  `[...document.querySelectorAll('input.repozip-cb:not(.repozip-all)')].find((b) => b.dataset.repozipKey.endsWith('/community/${name}') && b.getClientRects().length)`;

async function githubScreenshots(conn) {
  const page = await openPage(conn, { width: 1280, height: 800 });
  await page.navigate(FOLDER_URL);
  await page.waitFor(`!!(${rowBox('AWS')})`);
  for (const name of ['AWS', 'DotNet', 'Golang', 'Alteryx.gitignore']) await page.evaluate(`(${rowBox(name)}).click()`);
  // Show the file list from its header, with GitHub's sticky header out of the way.
  await page.evaluate(`document.querySelector('table[aria-labelledby="folders-and-files"]').scrollIntoView({ block: 'start', behavior: 'instant' }); window.scrollBy(0, -70);`);
  await page.waitFor(`${panel('.label')}?.textContent === 'Download 4 selected'`);
  await page.capture('screenshot-1-select.png');

  await page.evaluate(`${panel('.download')}.click()`);
  await page.waitFor(`${panel('.text')}?.textContent.startsWith('Saved ')`);
  await page.capture('screenshot-2-saved.png');
  await page.close();
}

async function popupScreenshot(conn, extensionId) {
  const page = await openPage(conn, { width: 1280, height: 800 });
  const popupUrl = `chrome-extension://${extensionId}/popup/popup.html`;
  await page.navigate(popupUrl);
  await page.evaluate(`(async () => {
    document.head.insertAdjacentHTML('beforeend', \`<style>
      html, body { width: auto; height: 100%; margin: 0; padding: 0; overflow: hidden; }
      body { display: flex; align-items: center; justify-content: center; gap: 56px;
             background: linear-gradient(135deg, #2ea043 0%, #1a7f37 100%); }
      .intro { color: #fff; max-width: 360px; font: 16px/1.5 "Segoe UI", system-ui, sans-serif; }
      .intro img { width: 96px; height: 96px; }
      .intro h1 { font-size: 40px; margin: 12px 0 8px; color: #fff; }
      .intro h1 span { color: rgba(255,255,255,.8); font-weight: 400; }
      iframe { width: 340px; height: 660px; border: 0; border-radius: 12px; box-shadow: 0 20px 50px rgba(0,0,0,.35); background: #fff; }
    </style>\`);
    document.body.innerHTML = \`
      <div class="intro">
        <img src="../icons/icon128.png" alt="">
        <h1>RepoZip <span>for GitHub</span></h1>
        <p>Download the files and folders you pick from any GitHub repository as one ZIP. Light, dark or automatic theme.</p>
      </div>
      <iframe id="light" src="${popupUrl}"></iframe>
      <iframe id="dark" src="${popupUrl}"></iframe>\`;
    document.documentElement.removeAttribute('data-theme');
    await Promise.all(['light', 'dark'].map((id) => new Promise((resolve) => {
      document.getElementById(id).addEventListener('load', resolve, { once: true });
    })));
  })()`);
  await page.waitFor(`[...document.querySelectorAll('iframe')].every((f) => f.contentDocument?.getElementById('signin')?.offsetParent)`);
  // Applied after the popups finish loading their own settings.
  await page.evaluate(`['light', 'dark'].forEach((id) => {
    const doc = document.getElementById(id).contentDocument;
    doc.documentElement.dataset.theme = id;
    doc.documentElement.style.overflow = 'hidden';
    doc.getElementById('theme').value = id;
    doc.getElementById('theme-hint').hidden = true;
  })`);
  await page.capture('screenshot-3-popup.png');
  await page.close();
}

async function promoTile(conn, extensionId) {
  const page = await openPage(conn, { width: 440, height: 280 });
  await page.navigate(`chrome-extension://${extensionId}/icons/icon128.png`);
  await page.evaluate(`(() => {
    document.documentElement.innerHTML = \`<body style="margin:0;width:440px;height:280px;display:flex;align-items:center;justify-content:center;gap:22px;
        background:linear-gradient(135deg,#2ea043 0%,#1a7f37 100%);font-family:'Segoe UI',system-ui,sans-serif;color:#fff">
      <img src="icon128.png" width="120" height="120" style="filter:drop-shadow(0 6px 14px rgba(0,0,0,.25))">
      <div style="font-size:46px;font-weight:700;letter-spacing:-0.5px">RepoZip</div></body>\`;
  })()`);
  await page.waitFor(`document.querySelector('img')?.complete`);
  await page.capture('promo-small-440x280.png');
  await page.close();
}

const browsers = findBrowsers();
const executable = browsers.chrome || browsers.edge;
if (!executable) throw new Error('Install Chrome or Edge to render store assets.');
mkdirSync(OUT, { recursive: true });
const workDir = mkdtempSync(join(tmpdir(), 'repozip-store-'));
const browser = await launchBrowser(executable, { userDataDir: join(workDir, 'profile') });
try {
  const { conn } = browser;
  const { id } = await conn.send('Extensions.loadUnpacked', { path: ROOT });
  await conn.send('Browser.setDownloadBehavior', { behavior: 'deny' });
  console.log(`Rendering store assets with ${browser.version.product}:`);
  await githubScreenshots(conn);
  await popupScreenshot(conn, id);
  await promoTile(conn, id);
} finally {
  await browser.close();
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
