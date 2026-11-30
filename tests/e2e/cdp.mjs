// Minimal Chrome DevTools Protocol client over --remote-debugging-pipe (no dependencies).
// Works with any installed Chromium browser (Edge, Chrome) and can load unpacked
// extensions via Extensions.loadUnpacked, which branded builds still allow.

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export class CdpConnection extends EventEmitter {
  #nextId = 0;
  #pending = new Map();
  #buffer = '';

  constructor(writer, reader) {
    super();
    this.writer = writer;
    reader.setEncoding('utf8');
    reader.on('data', (chunk) => this.#onData(chunk));
    reader.on('close', () => this.#rejectAll(new Error('Browser connection closed')));
  }

  #onData(chunk) {
    this.#buffer += chunk;
    let end;
    while ((end = this.#buffer.indexOf('\0')) >= 0) {
      const message = JSON.parse(this.#buffer.slice(0, end));
      this.#buffer = this.#buffer.slice(end + 1);
      if (message.id === undefined) {
        this.emit('event', message);
        continue;
      }
      const pending = this.#pending.get(message.id);
      if (!pending) continue;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
    }
  }

  #rejectAll(error) {
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
  }

  send(method, params = {}, sessionId) {
    const id = ++this.#nextId;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method });
      this.writer.write(`${JSON.stringify(message)}\0`);
    });
  }

  /** Resolves with the params of the first matching event. */
  waitForEvent(method, predicate = () => true, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('event', listener);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      const listener = (event) => {
        if (event.method !== method || !predicate(event.params, event.sessionId)) return;
        clearTimeout(timer);
        this.off('event', listener);
        resolve(event.params);
      };
      this.on('event', listener);
    });
  }

  session(sessionId) {
    return { id: sessionId, send: (method, params) => this.send(method, params, sessionId) };
  }
}

export function findBrowsers() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const candidates = {
    edge: [
      process.env.EDGE_PATH,
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/microsoft-edge',
    ],
    chrome: [
      process.env.CHROME_PATH,
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
    ],
  };
  const found = {};
  for (const [name, paths] of Object.entries(candidates)) {
    const path = paths.find((p) => p && existsSync(p));
    if (path) found[name] = path;
  }
  return found;
}

export async function launchBrowser(executablePath, { userDataDir, headless = true, windowSize = '1400,1000' }) {
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-features=msEdgeSidebarV2,EdgeCollections,msShoppingExperience',
    `--window-size=${windowSize}`,
    ...(headless ? ['--headless=new'] : []),
    'about:blank',
  ];
  const proc = spawn(executablePath, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const conn = new CdpConnection(proc.stdio[3], proc.stdio[4]);
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  const version = await Promise.race([
    conn.send('Browser.getVersion'),
    exited.then(() => {
      throw new Error(`${executablePath} exited during startup`);
    }),
  ]);

  async function close() {
    try {
      await Promise.race([conn.send('Browser.close'), new Promise((r) => setTimeout(r, 5000))]);
    } catch {
      // The browser may already be gone.
    }
    const timeout = new Promise((r) => setTimeout(r, 10000, 'timeout'));
    if ((await Promise.race([exited, timeout])) === 'timeout') proc.kill();
    await exited;
  }

  return { conn, proc, version, close };
}
