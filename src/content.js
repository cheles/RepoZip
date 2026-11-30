/*
 * RepoZip - content script for github.com.
 *
 * Adds selection checkboxes to repository file lists, a floating download
 * button, and runs download jobs requested from the page, popup or context menu.
 */
(() => {
  'use strict';

  const lib = globalThis.RepoZip;
  if (!lib?.GitHub || !lib?.Downloader || !lib?.Zip) return;
  const { GitHub, Downloader } = lib;

  const TEARDOWN_EVENT = 'repozip:teardown';
  const LISTING_SELECTOR = 'table[aria-labelledby="folders-and-files"], [aria-labelledby="files"]';
  const DEFAULT_SETTINGS = Object.freeze({ showCheckboxes: true, showButton: true, compress: true, singleFileRaw: true });
  const LARGE_FILE_COUNT = 2000;
  const LARGE_TOTAL_BYTES = 500 * 1024 * 1024;
  const SUCCESS_MESSAGE_MS = 6000;
  const SCAN_DELAY_MS = 120;

  // Remove the UI of a previous instance (for example after the extension was updated).
  document.dispatchEvent(new CustomEvent(TEARDOWN_EVENT));

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    theme: 'auto',
    selection: new Map(),
    pagePath: null,
    rows: [],
    lastToggledKey: null,
    job: null,
    progress: null,
    message: null,
    ready: false,
  };

  let alive = true;
  let observer = null;
  let scanTimer = 0;
  let messageTimer = 0;
  let panel = null;

  // ---------------------------------------------------------------------------
  // Page inspection
  // ---------------------------------------------------------------------------

  function pageTarget() {
    const target = GitHub.parseGitHubUrl(location.href);
    return target && target.kind !== 'other' ? target : null;
  }

  function extensionAlive() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  /** Finds the rows of the repository file list together with the item each row links to. */
  function collectRows(target) {
    // Child links always have more segments than the listing's own URL (ref + path).
    // This skips "parent directory" and "View all files" links.
    const minSegments = Math.max(target.rest.length + 1, 2);
    const byRow = new Map();
    for (const container of document.querySelectorAll(LISTING_SELECTOR)) {
      for (const link of container.querySelectorAll('a[href]')) {
        if (link.closest('[data-testid="up-tree"]') || link.getAttribute('aria-label') === 'Parent directory') continue;
        const item = GitHub.parseGitHubUrl(link.href);
        if (!item || (item.kind !== 'tree' && item.kind !== 'blob') || !GitHub.sameRepo(item, target)) continue;
        if (item.rest.length < minSegments) continue;
        const row = link.closest('tr, [role="row"]');
        if (!row || !container.contains(row) || row.closest('thead')) continue;
        let entry = byRow.get(row);
        if (!entry) {
          entry = {
            key: `${item.kind}:${item.rest.join('/')}`,
            kind: item.kind,
            rest: item.rest,
            name: link.getAttribute('title') || link.textContent.trim() || item.rest[item.rest.length - 1],
            row,
            links: [],
          };
          byRow.set(row, entry);
        }
        entry.links.push(link);
      }
    }
    return [...byRow.values()];
  }

  /**
   * Reads the ref/commit GitHub embeds in the page so most downloads need no
   * API call to resolve the branch. Only trusted when it matches the URL,
   * because the embedded data can be stale after client-side navigation.
   */
  function embeddedLocation(target) {
    const page = pageTarget();
    if (!page || !GitHub.sameRepo(page, target) || page.rest.join('/') !== target.rest.join('/')) return null;
    const scripts = document.querySelectorAll('script[type="application/json"][data-target="react-app.embeddedData"]');
    for (const script of scripts) {
      let route;
      try {
        route = GitHub.routeFromPayload(JSON.parse(script.textContent)?.payload);
      } catch {
        continue;
      }
      if (!route) continue;
      if (route.repo && !GitHub.sameRepo({ owner: route.repo.owner, repo: route.repo.name }, target)) continue;
      const matches = target.rest.length
        ? target.rest.join('/') === [route.ref, route.path].filter(Boolean).join('/')
        : route.path === '';
      if (!matches) continue;
      return {
        owner: target.owner,
        repo: target.repo,
        ref: route.ref,
        commit: route.commit,
        path: route.path,
        isPrivate: route.repo?.isPrivate,
      };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Selection UI
  // ---------------------------------------------------------------------------

  function scheduleScan() {
    if (alive && !scanTimer) scanTimer = setTimeout(scan, SCAN_DELAY_MS);
  }

  function scan() {
    scanTimer = 0;
    if (!alive) return;
    if (!extensionAlive()) {
      teardown();
      return;
    }
    if (location.pathname !== state.pagePath) {
      state.pagePath = location.pathname;
      state.selection.clear();
      state.lastToggledKey = null;
    }
    const target = pageTarget();
    state.rows = target ? collectRows(target) : [];
    refresh();
  }

  function refresh() {
    decorateRows();
    renderPanel();
  }

  function decorateRows() {
    const show = state.settings.showCheckboxes;
    if (!show) removeCheckboxes();
    for (const item of state.rows) {
      const selected = state.selection.has(item.key);
      item.row.classList.toggle('repozip-selected', selected);
      if (!show) continue;
      for (const link of item.links) {
        const host = link.closest('.react-directory-filename-column') || link.parentElement;
        if (!host) continue;
        let box = host.querySelector(':scope > input.repozip-cb');
        if (!box) {
          box = createCheckbox(false);
          host.insertBefore(box, host.firstChild);
        }
        box.dataset.repozipKey = item.key;
        box.checked = selected;
        box.setAttribute('aria-label', `Select ${item.name} for ZIP download`);
      }
    }
    decorateHeader(show);
  }

  function decorateHeader(show) {
    const selectedCount = state.rows.filter((r) => state.selection.has(r.key)).length;
    for (const table of document.querySelectorAll('table[aria-labelledby="folders-and-files"]')) {
      const cells = [...table.querySelectorAll(':scope > thead > tr > th')];
      const nameCells = cells.filter((th) => th.textContent.trim() === 'Name');
      for (const th of nameCells.length ? nameCells : cells.slice(0, 1)) {
        let box = th.querySelector(':scope > input.repozip-all');
        if (!show || !state.rows.length) {
          box?.remove();
          continue;
        }
        if (!box) {
          box = createCheckbox(true);
          th.insertBefore(box, th.firstChild);
        }
        box.checked = selectedCount > 0 && selectedCount === state.rows.length;
        box.indeterminate = selectedCount > 0 && selectedCount < state.rows.length;
      }
    }
  }

  function createCheckbox(isSelectAll) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = isSelectAll ? 'repozip-cb repozip-all' : 'repozip-cb';
    box.title = isSelectAll
      ? 'Select all items for ZIP download (RepoZip)'
      : 'Select for ZIP download (RepoZip). Shift+click selects a range.';
    if (isSelectAll) box.setAttribute('aria-label', 'Select all items for ZIP download');
    box.addEventListener('click', isSelectAll ? onSelectAllClick : onCheckboxClick);
    // Keep GitHub's row handlers from treating checkbox clicks as navigation.
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'keydown']) {
      box.addEventListener(type, stopPropagation);
    }
    return box;
  }

  function stopPropagation(event) {
    event.stopPropagation();
  }

  function removeCheckboxes() {
    for (const box of document.querySelectorAll('input.repozip-cb')) box.remove();
  }

  function setSelected(key, selected) {
    if (!selected) {
      state.selection.delete(key);
      return;
    }
    const item = state.rows.find((r) => r.key === key);
    if (item) state.selection.set(key, { kind: item.kind, rest: item.rest, name: item.name });
  }

  function toggleWithRange(key, selected, extendRange) {
    const keys = state.rows.map((r) => r.key);
    const from = extendRange ? keys.indexOf(state.lastToggledKey) : -1;
    const to = keys.indexOf(key);
    if (from >= 0 && to >= 0) {
      for (let i = Math.min(from, to); i <= Math.max(from, to); i++) setSelected(keys[i], selected);
    } else {
      setSelected(key, selected);
    }
    state.lastToggledKey = key;
    refresh();
  }

  function onCheckboxClick(event) {
    event.stopPropagation();
    const box = event.currentTarget;
    // Look the row up at click time: GitHub can re-render the list between scans.
    refreshRows();
    const item = rowItem(box);
    if (!item) {
      refresh();
      return;
    }
    toggleWithRange(item.key, box.checked, event.shiftKey);
  }

  function onSelectAllClick(event) {
    event.stopPropagation();
    const selected = event.currentTarget.checked;
    refreshRows();
    for (const row of state.rows) setSelected(row.key, selected);
    refresh();
  }

  function onDoubleClick(event) {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('a, button, input, select, textarea, summary, [role="button"], [contenteditable="true"]')) return;
    refreshRows();
    const item = rowItem(event.target);
    if (!item) return;
    event.preventDefault();
    window.getSelection()?.removeAllRanges();
    toggleWithRange(item.key, !state.selection.has(item.key), event.shiftKey);
  }

  function refreshRows() {
    const target = pageTarget();
    state.rows = target ? collectRows(target) : [];
  }

  function rowItem(element) {
    const row = element.closest('tr, [role="row"]');
    return row ? state.rows.find((r) => r.row === row) : undefined;
  }

  function clearSelection() {
    state.selection.clear();
    state.lastToggledKey = null;
    refresh();
  }

  // ---------------------------------------------------------------------------
  // Floating panel
  // ---------------------------------------------------------------------------

  const DOWNLOAD_ICON =
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M2.75 14A1.75 1.75 0 0 1 1 12.25v-2.5a.75.75 0 0 1 1.5 0v2.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25v-2.5a.75.75 0 0 1 1.5 0v2.5A1.75 1.75 0 0 1 13.25 14Z"/><path fill="currentColor" d="M7.25 7.689V2a.75.75 0 0 1 1.5 0v5.689l1.97-1.969a.749.749 0 1 1 1.06 1.06l-3.25 3.25a.749.749 0 0 1-1.06 0L4.22 6.78a.749.749 0 1 1 1.06-1.06l1.97 1.969Z"/></svg>';

  const PANEL_HTML = `
    <style>
      /* "auto" uses GitHub's own theme variables, so the panel matches the page. */
      :host {
        --rz-fg: var(--fgColor-default, #1f2328);
        --rz-muted: var(--fgColor-muted, #59636e);
        --rz-bg: var(--overlay-bgColor, var(--bgColor-default, #ffffff));
        --rz-border: var(--borderColor-default, #d1d9e0);
        --rz-danger: var(--borderColor-danger-emphasis, #cf222e);
        --rz-attention: var(--borderColor-attention-emphasis, #9a6700);
        --rz-success: var(--borderColor-success-emphasis, #1a7f37);
        --rz-track: var(--bgColor-neutral-muted, rgba(129, 139, 152, 0.2));
        --rz-accent: var(--bgColor-accent-emphasis, #0969da);
        --rz-focus: var(--focus-outlineColor, #0969da);
        --rz-btn-fg: var(--button-default-fgColor-rest, #25292e);
        --rz-btn-bg: var(--button-default-bgColor-rest, #f6f8fa);
        --rz-btn-hover: var(--button-default-bgColor-hover, #eff2f5);
        --rz-btn-border: var(--button-default-borderColor-rest, #d1d9e0);
        --rz-primary-fg: var(--button-primary-fgColor-rest, #ffffff);
        --rz-primary-bg: var(--button-primary-bgColor-rest, #1f883d);
        --rz-primary-hover: var(--button-primary-bgColor-hover, #1c8139);
        --rz-primary-border: var(--button-primary-borderColor-rest, rgba(31, 35, 40, 0.15));
        --rz-shadow: var(--shadow-floating-medium, 0 8px 24px rgba(37, 41, 46, 0.2));
        --rz-shadow-small: var(--shadow-floating-small, 0 1px 3px rgba(31, 35, 40, 0.12), 0 8px 24px rgba(66, 74, 83, 0.12));
      }
      :host([data-theme="light"]) {
        color-scheme: light;
        --rz-fg: #1f2328; --rz-muted: #59636e; --rz-bg: #ffffff; --rz-border: #d1d9e0;
        --rz-danger: #cf222e; --rz-attention: #9a6700; --rz-success: #1a7f37;
        --rz-track: rgba(129, 139, 152, 0.2); --rz-accent: #0969da; --rz-focus: #0969da;
        --rz-btn-fg: #25292e; --rz-btn-bg: #f6f8fa; --rz-btn-hover: #eff2f5; --rz-btn-border: #d1d9e0;
        --rz-primary-fg: #ffffff; --rz-primary-bg: #1f883d; --rz-primary-hover: #1c8139; --rz-primary-border: rgba(31, 35, 40, 0.15);
        --rz-shadow: 0 8px 24px rgba(37, 41, 46, 0.2);
        --rz-shadow-small: 0 1px 3px rgba(31, 35, 40, 0.12), 0 8px 24px rgba(66, 74, 83, 0.12);
      }
      :host([data-theme="dark"]) {
        color-scheme: dark;
        --rz-fg: #f0f6fc; --rz-muted: #9198a1; --rz-bg: #151b23; --rz-border: #3d444d;
        --rz-danger: #f85149; --rz-attention: #d29922; --rz-success: #3fb950;
        --rz-track: rgba(101, 108, 118, 0.2); --rz-accent: #1f6feb; --rz-focus: #1f6feb;
        --rz-btn-fg: #f0f6fc; --rz-btn-bg: #212830; --rz-btn-hover: #262c36; --rz-btn-border: #3d444d;
        --rz-primary-fg: #ffffff; --rz-primary-bg: #238636; --rz-primary-hover: #29903b; --rz-primary-border: rgba(240, 246, 252, 0.1);
        --rz-shadow: 0 8px 24px rgba(1, 4, 9, 0.6);
        --rz-shadow-small: 0 1px 3px rgba(1, 4, 9, 0.4), 0 8px 24px rgba(1, 4, 9, 0.4);
      }
      [hidden] { display: none !important; }
      .panel {
        position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
        display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
        font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
        color: var(--rz-fg);
      }
      .card {
        box-sizing: border-box; width: 320px; padding: 12px 14px;
        background: var(--rz-bg);
        border: 1px solid var(--rz-border);
        border-radius: 12px;
        box-shadow: var(--rz-shadow);
      }
      .card[data-tone="error"] { border-color: var(--rz-danger); }
      .card[data-tone="warn"] { border-color: var(--rz-attention); }
      .card[data-tone="success"] { border-color: var(--rz-success); }
      .title { font-weight: 600; margin-bottom: 4px; }
      .text { overflow-wrap: anywhere; }
      .bar { height: 6px; margin-top: 10px; border-radius: 3px; overflow: hidden; background: var(--rz-track); }
      .fill { height: 100%; width: 0; background: var(--rz-accent); transition: width 0.15s ease; }
      .bar.indeterminate .fill { width: 35%; animation: slide 1.1s ease-in-out infinite; }
      @keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(290%); } }
      ul { margin: 8px 0 0; padding-left: 18px; color: var(--rz-muted); font-size: 12px; }
      .row { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
      .actions { display: flex; align-items: center; gap: 8px; }
      button {
        font: inherit; font-size: 13px; cursor: pointer; border-radius: 6px; padding: 4px 12px;
        border: 1px solid var(--rz-btn-border);
        background: var(--rz-btn-bg);
        color: var(--rz-btn-fg);
      }
      button:hover { background: var(--rz-btn-hover); }
      button:focus-visible { outline: 2px solid var(--rz-focus); outline-offset: 2px; }
      .download {
        display: inline-flex; align-items: center; gap: 8px; padding: 9px 16px; border-radius: 999px;
        font-size: 14px; font-weight: 600;
        background: var(--rz-primary-bg);
        color: var(--rz-primary-fg);
        border-color: var(--rz-primary-border);
        box-shadow: var(--rz-shadow-small);
      }
      .download:hover { background: var(--rz-primary-hover); }
      .clear {
        width: 32px; height: 32px; padding: 0; border-radius: 50%;
        box-shadow: var(--rz-shadow-small);
      }
    </style>
    <div class="panel">
      <div class="card" part="status" hidden>
        <div class="title">RepoZip</div>
        <div class="text" role="status" aria-live="polite"></div>
        <div class="bar"><div class="fill"></div></div>
        <ul hidden></ul>
        <div class="row">
          <button type="button" class="cancel">Cancel</button>
          <button type="button" class="dismiss">Dismiss</button>
        </div>
      </div>
      <div class="actions" hidden>
        <button type="button" class="clear" title="Clear selection" aria-label="Clear selection">&#x2715;</button>
        <button type="button" class="download">${DOWNLOAD_ICON}<span class="label">Download</span></button>
      </div>
    </div>`;

  function ensurePanel() {
    if (panel?.host.isConnected) return panel;
    const host = document.createElement('div');
    host.id = 'repozip-panel-host';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = PANEL_HTML;
    const q = (selector) => shadow.querySelector(selector);
    panel = {
      host,
      status: q('.card'),
      text: q('.text'),
      bar: q('.bar'),
      fill: q('.fill'),
      warnings: q('ul'),
      cancel: q('.cancel'),
      dismiss: q('.dismiss'),
      actions: q('.actions'),
      clear: q('.clear'),
      download: q('.download'),
      label: q('.label'),
    };
    panel.download.addEventListener('click', () => startDownload({ mode: 'selection' }));
    panel.clear.addEventListener('click', clearSelection);
    panel.cancel.addEventListener('click', () => state.job?.controller.abort());
    panel.dismiss.addEventListener('click', () => setMessage(null));
    // Turbo navigations replace <body>, so the panel lives on <html>.
    document.documentElement.appendChild(host);
    return panel;
  }

  function renderPanel() {
    const target = pageTarget();
    const showActions = !state.job && state.ready && state.settings.showButton && state.rows.length > 0;
    const showStatus = !!(state.job || state.message);
    if (!showActions && !showStatus) {
      if (panel) panel.host.style.display = 'none';
      return;
    }
    const p = ensurePanel();
    p.host.style.display = '';
    if (state.theme === 'light' || state.theme === 'dark') p.host.dataset.theme = state.theme;
    else delete p.host.dataset.theme;

    p.actions.hidden = !showActions;
    if (showActions) {
      const count = state.selection.size;
      const atRoot = target?.kind === 'root';
      p.label.textContent = count ? `Download ${count} selected` : atRoot ? 'Download repository' : 'Download folder';
      p.download.title = count
        ? 'Download the selected files and folders as a ZIP'
        : atRoot
          ? 'Download the whole repository as a ZIP'
          : 'Download everything in this folder as a ZIP';
      p.clear.hidden = !count;
    }

    p.status.hidden = !showStatus;
    if (state.job) {
      const ratio = state.progress?.ratio;
      p.status.dataset.tone = 'info';
      p.text.textContent = state.progress?.text || 'Preparing…';
      p.bar.hidden = false;
      p.bar.classList.toggle('indeterminate', ratio == null);
      p.fill.style.width = ratio == null ? '' : `${Math.round(Math.min(1, ratio) * 100)}%`;
      p.warnings.hidden = true;
      p.cancel.hidden = false;
      p.dismiss.hidden = true;
    } else if (state.message) {
      p.status.dataset.tone = state.message.tone;
      p.text.textContent = state.message.text;
      p.bar.hidden = true;
      p.cancel.hidden = true;
      p.dismiss.hidden = false;
      p.warnings.replaceChildren(
        ...state.message.details.map((detail) => {
          const li = document.createElement('li');
          li.textContent = detail;
          return li;
        }),
      );
      p.warnings.hidden = !state.message.details.length;
    }
  }

  function setProgress(text, ratio = null) {
    state.progress = { text, ratio };
    renderPanel();
  }

  function setMessage(text, tone = 'info', details = []) {
    clearTimeout(messageTimer);
    state.message = text ? { text, tone, details } : null;
    if (text && tone === 'success') messageTimer = setTimeout(() => setMessage(null), SUCCESS_MESSAGE_MS);
    renderPanel();
  }

  // ---------------------------------------------------------------------------
  // Downloads
  // ---------------------------------------------------------------------------

  async function readToken() {
    try {
      const { token = '' } = await chrome.storage.local.get('token');
      return typeof token === 'string' ? token : '';
    } catch {
      throw new GitHub.RepoZipError('RepoZip was updated or reloaded. Refresh this page and try again.');
    }
  }

  async function startDownload(request) {
    if (state.job) return;
    const controller = new AbortController();
    state.job = { controller };
    setMessage(null);
    setProgress('Preparing…');
    try {
      const token = await readToken();
      const client = new GitHub.GitHubClient({ token, signal: controller.signal });
      const result = await runRequest(client, request, controller.signal);
      state.job = null;
      if (result) setMessage(result.text, result.details?.length ? 'warn' : 'success', result.details || []);
    } catch (err) {
      state.job = null;
      if (GitHub.isAbortError(err) || controller.signal.aborted) {
        setMessage('Download cancelled.', 'info');
      } else {
        console.error('[RepoZip]', err);
        setMessage(err?.message || String(err), 'error');
      }
    } finally {
      controller.abort();
      state.job = null;
      state.progress = null;
      renderPanel();
    }
  }

  async function runRequest(client, request, signal) {
    const page = pageTarget();
    switch (request?.mode) {
      case 'selection': {
        if (!page) throw new GitHub.RepoZipError('Open a folder in a GitHub repository first.');
        const picks = [...state.selection.values()];
        return picks.length ? downloadSelection(client, page, picks, signal) : downloadFolder(client, page, signal);
      }
      case 'folder':
        if (!page) throw new GitHub.RepoZipError('Open a folder in a GitHub repository first.');
        return downloadFolder(client, page, signal);
      case 'repo':
        if (!page) throw new GitHub.RepoZipError('Open a GitHub repository first.');
        return downloadRepository(client, page);
      case 'url': {
        const target = GitHub.parseGitHubUrl(request.url || '');
        if (!target || target.kind === 'other') throw new GitHub.RepoZipError('That link does not point to a file or folder in a GitHub repository.');
        if (target.kind === 'root') return downloadRepository(client, target);
        if (target.kind === 'blob') return downloadFile(client, target, signal);
        return downloadFolder(client, target, signal);
      }
      default:
        throw new GitHub.RepoZipError('Unknown download request.');
    }
  }

  async function locate(client, target) {
    setProgress('Finding the branch and commit…');
    const location = embeddedLocation(target) || (await client.resolve(target));
    if (location.isPrivate) {
      // Private repositories: use the token if there is one, otherwise the browser's GitHub sign-in.
      if (client.token) client.useApiForContents = true;
      else client.web = true;
    }
    return location;
  }

  async function downloadSelection(client, page, picks, signal) {
    const location = await locate(client, page);
    const directory = page.kind === 'blob' ? GitHub.parentPath(location.path) : location.path;
    const items = [];
    for (const pick of picks) {
      let path = GitHub.stripRef(pick.rest, location);
      if (path === null) path = (await client.resolve({ ...page, kind: pick.kind, rest: pick.rest })).path;
      items.push({ type: pick.kind === 'tree' ? 'tree' : 'blob', path });
    }
    if (items.length === 1 && items[0].type === 'blob' && state.settings.singleFileRaw) {
      return saveSingleFile(client, location, items[0].path);
    }
    const label = items.length === 1 ? GitHub.baseName(items[0].path) : GitHub.baseName(directory) || location.ref || 'files';
    return zipAndSave(client, location, items, directory, `${location.repo}-${label}.zip`, signal);
  }

  async function downloadFolder(client, target, signal) {
    const location = await locate(client, target);
    const folder = target.kind === 'blob' ? GitHub.parentPath(location.path) : location.path;
    if (!folder) return downloadRepository(client, target, location);
    const name = `${location.repo}-${GitHub.baseName(folder)}.zip`;
    return zipAndSave(client, location, [{ type: 'tree', path: folder }], GitHub.parentPath(folder), name, signal);
  }

  async function downloadFile(client, target, signal) {
    const location = await locate(client, target);
    if (state.settings.singleFileRaw) return saveSingleFile(client, location, location.path);
    const name = `${location.repo}-${GitHub.baseName(location.path)}.zip`;
    return zipAndSave(client, location, [{ type: 'blob', path: location.path }], GitHub.parentPath(location.path), name, signal);
  }

  /** The whole repository comes straight from GitHub's own archive endpoint (no API quota, any size). */
  async function downloadRepository(client, target, knownLocation) {
    let ref = knownLocation?.commit || embeddedLocation(target)?.commit;
    if (!ref) ref = target.rest.length ? (await locate(client, target)).commit : 'HEAD';
    const url = `https://github.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/archive/${ref}.zip`;
    triggerDownload(url);
    return { text: `Started GitHub's ZIP download of ${target.owner}/${target.repo}.` };
  }

  async function saveSingleFile(client, location, path) {
    const name = GitHub.baseName(path);
    setProgress(`Downloading ${name}…`);
    const { bytes, lfsPointer } = await client.fetchFile(location.owner, location.repo, location.commit, path);
    saveBlob(new Blob([bytes]), GitHub.sanitizeFileName(name));
    const details = lfsPointer ? ['This Git LFS file could not be fetched; the download contains its pointer file.'] : [];
    return { text: `Saved ${name} (${Downloader.formatBytes(bytes.length)}).`, details: [...details, ...authNotes(client)] };
  }

  function authNotes(client) {
    return client.tokenRejected
      ? ["GitHub rejected your saved sign-in (it may have expired or been revoked), so your browser's GitHub session was used. Sign in again from the RepoZip popup."]
      : [];
  }

  async function zipAndSave(client, location, items, basePath, zipName, signal) {
    const fileName = GitHub.sanitizeFileName(zipName);
    const result = await Downloader.createZip({
      client,
      location,
      items,
      basePath,
      compress: state.settings.compress,
      signal,
      confirmLarge: confirmLargeDownload,
      onProgress: onJobProgress,
    });
    saveBlob(result.blob, fileName);
    const details = [];
    if (result.submodules.length) {
      details.push(`Skipped ${result.submodules.length} submodule(s): ${result.submodules.slice(0, 5).join(', ')}${result.submodules.length > 5 ? ', …' : ''}`);
    }
    if (result.lfsUnresolved.length) {
      details.push(`${result.lfsUnresolved.length} Git LFS file(s) could not be fetched; the ZIP contains their pointer files.`);
    }
    if (result.incompleteFolders.length) {
      details.push(
        `${result.incompleteFolders.slice(0, 3).join(', ')}${result.incompleteFolders.length > 3 ? ', …' : ''} ` +
          'has more than 1,000 entries, so files inside vendor/, build/, log/ or tmp/ folders there may be missing. Sign in with GitHub in the RepoZip popup for a complete listing.',
      );
    }
    details.push(...authNotes(client));
    return {
      text: `Saved ${fileName} (${result.fileCount.toLocaleString()} files, ${Downloader.formatBytes(result.blob.size)}).`,
      details,
    };
  }

  function onJobProgress(progress) {
    if (progress.phase === 'list') {
      const where = progress.path || 'the repository';
      setProgress(progress.folders > 1 ? `Listing files in ${where}… (${progress.folders.toLocaleString()} folders)` : `Listing files in ${where}…`);
    } else if (progress.phase === 'download') {
      setProgress(
        `Downloading ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()} files · ${Downloader.formatBytes(progress.bytes)}`,
        progress.total ? progress.done / progress.total : null,
      );
    } else if (progress.phase === 'zip') {
      setProgress(`Creating ZIP with ${progress.total.toLocaleString()} files…`, 1);
    }
  }

  function confirmLargeDownload({ fileCount, totalBytes }) {
    if (fileCount < LARGE_FILE_COUNT && totalBytes < LARGE_TOTAL_BYTES) return true;
    return window.confirm(
      `RepoZip: this will download ${fileCount.toLocaleString()} files (${Downloader.formatBytes(totalBytes)}). Continue?`,
    );
  }

  function saveBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    triggerDownload(url, fileName);
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  function triggerDownload(url, fileName) {
    // A detached anchor keeps GitHub's (Turbo) click handlers out of the way.
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName || '';
    anchor.rel = 'noopener';
    anchor.click();
  }

  // ---------------------------------------------------------------------------
  // Messaging, settings and lifecycle
  // ---------------------------------------------------------------------------

  function statusInfo() {
    const target = pageTarget();
    return {
      ok: true,
      repo: target ? `${target.owner}/${target.repo}` : null,
      kind: target?.kind || null,
      location: target ? target.rest.join('/') : '',
      hasListing: state.rows.length > 0,
      selectedCount: state.selection.size,
      busy: !!state.job,
      // GitHub puts the signed-in user's login here (empty when signed out).
      user: document.querySelector('meta[name="user-login"]')?.getAttribute('content') || '',
    };
  }

  function onMessage(message, _sender, sendResponse) {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('repozip:')) return false;
    switch (message.type) {
      case 'repozip:status':
        sendResponse(statusInfo());
        break;
      case 'repozip:download':
        startDownload(message.request || { mode: 'selection' });
        sendResponse({ ok: true });
        break;
      case 'repozip:clear-selection':
        clearSelection();
        sendResponse({ ok: true });
        break;
      default:
        return false;
    }
    return false;
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local') return;
    let changed = false;
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (key in changes) {
        state.settings[key] = typeof changes[key].newValue === 'boolean' ? changes[key].newValue : DEFAULT_SETTINGS[key];
        changed = true;
      }
    }
    if ('theme' in changes) {
      state.theme = validTheme(changes.theme.newValue);
      changed = true;
    }
    if (changed) refresh();
  }

  function validTheme(value) {
    return value === 'light' || value === 'dark' ? value : 'auto';
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get([...Object.keys(DEFAULT_SETTINGS), 'theme']);
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (typeof stored[key] === 'boolean') state.settings[key] = stored[key];
      }
      state.theme = validTheme(stored.theme);
    } catch {
      // Defaults are fine if storage is unavailable.
    }
  }

  /**
   * GitHub server-renders the file list and then hydrates it with React.
   * Touching that DOM before hydration finishes makes React discard it, so
   * the first decoration waits until the page has loaded and gone idle.
   */
  function whenPageSettled() {
    return new Promise((resolve) => {
      const idle = () => (window.requestIdleCallback ? requestIdleCallback(() => resolve(), { timeout: 1500 }) : setTimeout(resolve, 300));
      if (document.readyState === 'complete') idle();
      else window.addEventListener('load', idle, { once: true });
    });
  }

  function teardown() {
    if (!alive) return;
    alive = false;
    clearTimeout(scanTimer);
    clearTimeout(messageTimer);
    observer?.disconnect();
    state.job?.controller.abort();
    document.removeEventListener(TEARDOWN_EVENT, teardown);
    document.removeEventListener('dblclick', onDoubleClick);
    document.removeEventListener('turbo:render', scheduleScan);
    window.removeEventListener('popstate', scheduleScan);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch {
      // The extension context may already be gone.
    }
    panel?.host.remove();
    removeCheckboxes();
    for (const row of document.querySelectorAll('.repozip-selected')) row.classList.remove('repozip-selected');
  }

  async function init() {
    document.addEventListener(TEARDOWN_EVENT, teardown);
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.storage.onChanged.addListener(onStorageChanged);
    await Promise.all([loadSettings(), whenPageSettled()]);
    if (!alive) return;
    state.ready = true;
    document.addEventListener('dblclick', onDoubleClick);
    document.addEventListener('turbo:render', scheduleScan);
    window.addEventListener('popstate', scheduleScan);
    observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    scan();
  }

  init();
})();
