'use strict';

const { Auth, Config } = globalThis.RepoZip;
const SETTINGS = { showCheckboxes: true, showButton: true, compress: true, singleFileRaw: true };
const THEMES = ['auto', 'light', 'dark'];
const ACCOUNT_KEYS = ['token', 'tokenSource', 'login'];
const TOKEN_PATTERN = /^[A-Za-z0-9_]{20,255}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;

const $ = (id) => document.getElementById(id);
let activeTab = null;
let pageStatus = null;
// Set when sign-in failed for lack of a working Client ID, so saving one carries on with the sign-in.
let resumeSignIn = false;

init();

async function init() {
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  wireEvents();
  await Promise.all([loadSettings(), renderClientState(), loadPageState()]);
  await renderAccount();
}

function wireEvents() {
  $('dl-selected').addEventListener('click', () => requestDownload('selection'));
  $('dl-folder').addEventListener('click', () => requestDownload('folder'));
  $('dl-repo').addEventListener('click', () => requestDownload('repo'));
  $('signin').addEventListener('click', signIn);
  $('device-open').addEventListener('click', openDevicePage);
  $('device-cancel').addEventListener('click', cancelSignIn);
  $('account-signout').addEventListener('click', signOut);
  $('account-check').addEventListener('click', () => checkAccess($('account-result')));
  $('rate-check').addEventListener('click', () => checkAccess($('advanced-result')));
  $('client-form').addEventListener('submit', saveClientId);
  $('token-form').addEventListener('submit', saveToken);
  for (const key of Object.keys(SETTINGS)) {
    $(key).addEventListener('change', (event) => chrome.storage.local.set({ [key]: event.target.checked }));
  }
  $('theme').addEventListener('change', (event) => {
    applyTheme(event.target.value);
    chrome.storage.local.set({ theme: event.target.value });
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'theme' in changes) applyTheme(changes.theme.newValue);
    if ((area === 'local' && ACCOUNT_KEYS.some((k) => k in changes)) || (area === 'session' && 'authFlow' in changes)) {
      renderAccount();
    }
  });
}

function showResult(element, text, tone = '') {
  element.textContent = text;
  element.className = `result ${tone}`;
}

// ---------------------------------------------------------------------------
// Current page
// ---------------------------------------------------------------------------

function forwardToTab(message) {
  return chrome.runtime.sendMessage({ type: 'repozip:forward', tabId: activeTab.id, message });
}

async function loadPageState() {
  const onGitHub = activeTab?.id && /^https:\/\/github\.com\//.test(activeTab.url || '');
  pageStatus = null;
  if (onGitHub) {
    try {
      pageStatus = await forwardToTab({ type: 'repozip:status' });
    } catch {
      pageStatus = null;
    }
  }
  renderPageState(pageStatus);
}

function renderPageState(status) {
  const isRepoPage = !!(status?.ok && status.repo && (status.hasListing || status.kind === 'tree' || status.kind === 'blob'));
  const count = status?.selectedCount || 0;
  $('page-context').textContent = isRepoPage
    ? `${status.repo}${status.location ? ` › ${status.location}` : ''}${status.busy ? ' (download in progress)' : ''}`
    : 'Open a GitHub repository to download its files and folders.';
  $('dl-selected').textContent = count ? `Download ${count} selected item${count === 1 ? '' : 's'}` : 'Download selected';
  $('dl-selected').disabled = !isRepoPage || !count || status.busy;
  $('dl-folder').disabled = !isRepoPage || status.busy;
  $('dl-repo').disabled = !isRepoPage || status.busy;
}

async function requestDownload(mode) {
  try {
    const response = await forwardToTab({ type: 'repozip:download', request: { mode } });
    if (response?.ok === false) throw new Error(response.error || 'The page did not respond.');
    window.close();
  } catch (err) {
    $('page-context').textContent = `Couldn't start the download: ${err.message || err}`;
  }
}

// ---------------------------------------------------------------------------
// GitHub account
// ---------------------------------------------------------------------------

async function renderAccount() {
  const [{ token = '', tokenSource = '', login = '' }, { authFlow: flow }] = await Promise.all([
    chrome.storage.local.get(ACCOUNT_KEYS),
    chrome.storage.session.get('authFlow'),
  ]);
  const pending = flow?.status === 'pending' && Date.now() < flow.expiresAt;
  const signedIn = !pending && !!token;

  $('device-flow').hidden = !pending;
  $('account-signed-in').hidden = !signedIn;
  $('account-signed-out').hidden = pending || signedIn;
  if (pending) $('device-code').textContent = flow.userCode;
  if (signedIn) {
    $('account-name').textContent =
      tokenSource === 'oauth'
        ? `Signed in to GitHub${login ? ` as ${login}` : ''}.`
        : `Using a personal access token${login ? ` for ${login}` : ''}.`;
  }

  // Report how the last sign-in ended, once.
  if (flow?.status === 'done') {
    showResult($('account-result'), `Signed in${flow.login ? ` as ${flow.login}` : ''}.`, 'ok');
    chrome.storage.session.remove('authFlow');
  } else if (flow?.status === 'error') {
    showResult($('account-result'), flow.error, 'error');
    chrome.storage.session.remove('authFlow');
  }

  const user = pageStatus?.user;
  $('browser-session').textContent = !pageStatus?.ok
    ? ''
    : user
      ? `Your github.com sign-in (${user}) is also used for private repositories when needed.`
      : "You aren't signed in to github.com in this browser.";
}

async function signIn() {
  resumeSignIn = false;
  showResult($('account-result'), 'Contacting GitHub…');
  $('signin').disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'repozip:auth-start' });
    if (!response?.ok) {
      showResult($('account-result'), response?.error || 'Sign-in failed.', 'error');
      if (response?.code === 'no-client-id' || response?.code === 'incorrect_client_credentials') {
        resumeSignIn = true;
        openAdvanced('client-input');
      }
      return;
    }
    showResult($('account-result'), '');
    await renderAccount();
    $('device-flow').scrollIntoView({ block: 'nearest' });
  } finally {
    $('signin').disabled = false;
  }
}

async function openDevicePage() {
  const { authFlow: flow } = await chrome.storage.session.get('authFlow');
  if (!flow?.userCode) return;
  try {
    await navigator.clipboard.writeText(flow.userCode);
  } catch {
    // Clipboard access can be refused; the code is shown in the popup anyway.
  }
  await chrome.tabs.create({ url: flow.verificationUri || 'https://github.com/login/device' });
}

async function cancelSignIn() {
  await chrome.runtime.sendMessage({ type: 'repozip:auth-cancel' });
  showResult($('account-result'), 'Sign-in cancelled.');
  await renderAccount();
}

async function signOut() {
  await chrome.runtime.sendMessage({ type: 'repozip:auth-cancel' });
  await chrome.storage.local.remove(ACCOUNT_KEYS);
  showResult(
    $('account-result'),
    'Signed out. To revoke RepoZip completely, remove it under GitHub Settings › Applications.',
  );
  await renderAccount();
}

async function checkAccess(resultElement) {
  const { token = '' } = await chrome.storage.local.get('token');
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  showResult(resultElement, 'Checking…');
  try {
    const rate = await fetch('https://api.github.com/rate_limit', { headers, cache: 'no-store', credentials: 'omit' });
    if (rate.status === 401) {
      showResult(resultElement, 'GitHub rejected the saved sign-in (it may have expired or been revoked). Sign out and sign in again.', 'error');
      return;
    }
    if (!rate.ok) throw new Error(`HTTP ${rate.status}`);
    const core = (await rate.json()).resources?.core || {};
    const quota = `${core.remaining ?? '?'} of ${core.limit ?? '?'} API requests left this hour.`;
    if (!token) {
      showResult(resultElement, `Not signed in. ${quota}`);
      return;
    }
    const login = await Auth.fetchLogin(token).catch(() => null);
    showResult(resultElement, `${login ? `Signed in as ${login}. ` : 'Token accepted. '}${quota}`, 'ok');
  } catch (err) {
    showResult(resultElement, `Couldn't reach GitHub: ${err.message || err}`, 'error');
  }
}

// ---------------------------------------------------------------------------
// Advanced
// ---------------------------------------------------------------------------

function openAdvanced(focusId) {
  $('advanced').open = true;
  $(focusId)?.focus();
}

async function renderClientState() {
  const { oauthClientId = '' } = await chrome.storage.local.get('oauthClientId');
  $('client-input').value = oauthClientId;
  $('client-state').textContent = oauthClientId
    ? 'Using your own OAuth App.'
    : Config.oauthClientId
      ? 'Using the built-in OAuth App.'
      : 'Not set: Sign in with GitHub needs an OAuth App Client ID.';
}

async function saveClientId(event) {
  event.preventDefault();
  const value = $('client-input').value.trim();
  if (value && !CLIENT_ID_PATTERN.test(value)) {
    showResult($('advanced-result'), 'That does not look like a GitHub Client ID.', 'error');
    return;
  }
  if (value) await chrome.storage.local.set({ oauthClientId: value });
  else await chrome.storage.local.remove('oauthClientId');
  showResult($('advanced-result'), value ? 'Client ID saved.' : 'Client ID cleared.', 'ok');
  await renderClientState();
  // The earlier "not set up" or "not recognised" error no longer applies.
  if ($('account-result').classList.contains('error')) showResult($('account-result'), '');
  if (resumeSignIn && (value || Config.oauthClientId)) await signIn();
}

async function saveToken(event) {
  event.preventDefault();
  const value = $('token-input').value.trim();
  if (!TOKEN_PATTERN.test(value)) {
    showResult($('advanced-result'), 'That does not look like a GitHub token.', 'error');
    return;
  }
  showResult($('advanced-result'), 'Checking the token…');
  let login = null;
  try {
    login = await Auth.fetchLogin(value);
  } catch (err) {
    showResult($('advanced-result'), err.message || String(err), 'error');
    return;
  }
  await chrome.storage.local.set({ token: value, tokenSource: 'pat', login: login || '' });
  $('token-input').value = '';
  showResult($('advanced-result'), `Token saved${login ? ` for ${login}` : ''}.`, 'ok');
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function loadSettings() {
  const stored = await chrome.storage.local.get([...Object.keys(SETTINGS), 'theme']);
  for (const [key, fallback] of Object.entries(SETTINGS)) {
    $(key).checked = typeof stored[key] === 'boolean' ? stored[key] : fallback;
  }
  const theme = THEMES.includes(stored.theme) ? stored.theme : 'auto';
  $('theme').value = theme;
  applyTheme(theme);
}

/** "auto" leaves color-scheme as "light dark", so the popup follows the browser and system appearance live. */
function applyTheme(theme) {
  const value = theme === 'light' || theme === 'dark' ? theme : 'auto';
  if (value === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = value;
  $('theme-hint').hidden = value !== 'auto';
  try {
    localStorage.setItem('repozip-theme', value);
  } catch {
    // Only a cache for theme.js.
  }
}
