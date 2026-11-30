/*
 * RepoZip - background service worker.
 * Owns the context menus, relays popup/menu commands to the content script and
 * runs "Sign in with GitHub" (OAuth device flow).
 */
'use strict';

importScripts('src/config.js', 'src/auth.js');

const { Auth, Config } = globalThis.RepoZip;

const CONTENT_SCRIPTS = ['src/zip.js', 'src/github.js', 'src/downloader.js', 'src/content.js'];
const CONTENT_STYLES = ['src/content.css'];
// chrome.storage.session is in memory and, by default, hidden from content scripts.
const AUTH_FLOW_KEY = 'authFlow';

const MENU_MODES = {
  'repozip-selection': 'selection',
  'repozip-folder': 'folder',
  'repozip-repo': 'repo',
};
const MENU_LINK = 'repozip-link';
const PAGE_PATTERNS = ['https://github.com/*/*'];
const LINK_PATTERNS = ['https://github.com/*/*/tree/*', 'https://github.com/*/*/blob/*'];

chrome.runtime.onInstalled.addListener(() => {
  createMenus();
  injectIntoOpenTabs();
});

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    const pageContexts = ['page', 'selection'];
    chrome.contextMenus.create({
      id: 'repozip-selection',
      title: 'Download selected items as ZIP',
      contexts: pageContexts,
      documentUrlPatterns: PAGE_PATTERNS,
    });
    chrome.contextMenus.create({
      id: 'repozip-folder',
      title: 'Download this folder as ZIP',
      contexts: pageContexts,
      documentUrlPatterns: PAGE_PATTERNS,
    });
    chrome.contextMenus.create({
      id: 'repozip-repo',
      title: 'Download whole repository as ZIP',
      contexts: pageContexts,
      documentUrlPatterns: PAGE_PATTERNS,
    });
    chrome.contextMenus.create({
      id: MENU_LINK,
      title: 'Download linked file or folder',
      contexts: ['link'],
      targetUrlPatterns: LINK_PATTERNS,
      documentUrlPatterns: ['https://github.com/*'],
    });
  });
}

/** Content scripts declared in the manifest only reach tabs loaded after install, so add them to open tabs. */
async function injectIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ url: 'https://github.com/*' });
  await Promise.allSettled(tabs.filter((tab) => tab.id && !tab.discarded).map((tab) => injectContentScripts(tab.id)));
}

async function injectContentScripts(tabId) {
  await chrome.scripting.insertCSS({ target: { tabId }, files: CONTENT_STYLES });
  await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPTS });
}

async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch {
    await injectContentScripts(tabId);
    return chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  const request = info.menuItemId === MENU_LINK ? { mode: 'url', url: info.linkUrl } : { mode: MENU_MODES[info.menuItemId] };
  if (!request.mode) return;
  sendToTab(tab.id, { type: 'repozip:download', request }).catch((err) => console.warn('[RepoZip] Context menu action failed:', err));
});

// ---------------------------------------------------------------------------
// Sign in with GitHub (device flow)
// ---------------------------------------------------------------------------

let activeSignIn = null;

async function oauthClientId() {
  const { oauthClientId = '' } = await chrome.storage.local.get('oauthClientId');
  return String(oauthClientId || Config.oauthClientId || '').trim();
}

/** What the popup may see: never the device code or client ID. */
function publicFlow(flow) {
  return flow && { status: flow.status, userCode: flow.userCode, verificationUri: flow.verificationUri, expiresAt: flow.expiresAt };
}

async function startSignIn() {
  stopPolling();
  const clientId = await oauthClientId();
  const code = await Auth.requestDeviceCode({ clientId, scope: Config.oauthScope });
  const flow = { status: 'pending', clientId, ...code };
  await chrome.storage.session.set({ [AUTH_FLOW_KEY]: flow });
  pollForToken(flow);
  return publicFlow(flow);
}

function stopPolling() {
  activeSignIn?.abort();
  activeSignIn = null;
}

function pollForToken(flow) {
  const controller = new AbortController();
  activeSignIn = controller;
  Auth.pollForToken({
    clientId: flow.clientId,
    deviceCode: flow.deviceCode,
    interval: flow.interval,
    expiresAt: flow.expiresAt,
    signal: controller.signal,
    // An extension API call on every poll keeps the service worker alive while the user is on github.com.
    onPoll: () => chrome.storage.session.set({ authPolledAt: Date.now() }),
  })
    .then(async ({ token }) => {
      const login = (await Auth.fetchLogin(token).catch(() => null)) || '';
      await chrome.storage.local.set({ token, tokenSource: 'oauth', login });
      await chrome.storage.session.set({ [AUTH_FLOW_KEY]: { status: 'done', login } });
    })
    .catch(async (err) => {
      if (controller.signal.aborted) return;
      await chrome.storage.session.set({ [AUTH_FLOW_KEY]: { status: 'error', error: err?.message || String(err) } });
    })
    .finally(() => {
      if (activeSignIn === controller) activeSignIn = null;
    });
}

async function cancelSignIn() {
  stopPolling();
  await chrome.storage.session.remove(AUTH_FLOW_KEY);
}

// Resume a sign-in that was still waiting when Chrome stopped the service worker.
chrome.storage.session.get(AUTH_FLOW_KEY).then(({ [AUTH_FLOW_KEY]: flow }) => {
  if (!activeSignIn && flow?.status === 'pending' && flow.deviceCode && Date.now() < flow.expiresAt) pollForToken(flow);
});

// ---------------------------------------------------------------------------
// Messages (only from this extension's own pages, i.e. the popup)
// ---------------------------------------------------------------------------

function reply(promise, sendResponse) {
  promise.then(
    (result) => sendResponse({ ok: true, ...result }),
    (err) => sendResponse({ ok: false, error: String(err?.message || err), code: err?.code }),
  );
  return true;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const fromExtensionPage = sender.id === chrome.runtime.id && !!sender.url?.startsWith(chrome.runtime.getURL(''));
  if (!fromExtensionPage) return false;
  switch (message?.type) {
    case 'repozip:forward':
      if (!Number.isInteger(message.tabId)) return false;
      sendToTab(message.tabId, message.message).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    case 'repozip:auth-start':
      return reply(startSignIn().then((flow) => ({ flow })), sendResponse);
    case 'repozip:auth-cancel':
      return reply(cancelSignIn().then(() => ({})), sendResponse);
    default:
      return false;
  }
});
