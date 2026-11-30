/*
 * RepoZip - GitHub URL parsing and client.
 *
 * Normal path: listings come from the REST API (api.github.com, optionally with
 * a token) and public file contents from raw.githubusercontent.com, which does
 * not count against the API rate limit.
 *
 * Fallback path ("web"): when the API cannot see a repository (private without
 * a token, a token without access) or is rate-limited, RepoZip uses the same
 * github.com JSON and /raw/ endpoints the GitHub UI uses, authenticated by the
 * user's existing github.com sign-in.
 */
(function (root) {
  'use strict';

  const API_BASE = 'https://api.github.com';
  const RAW_BASE = 'https://raw.githubusercontent.com';
  const WEB_BASE = 'https://github.com';
  const LFS_MEDIA_BASE = 'https://media.githubusercontent.com/media';
  const TREE_WALK_CONCURRENCY = 4;
  const WEB_WALK_CONCURRENCY = 6;
  const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/';
  // API failures that the github.com session can work around (including organizations
  // that block OAuth Apps, which answer 403).
  const WEB_FALLBACK_CODES = new Set(['not-found', 'rate-limit', 'sso', 'bad-token', 'forbidden']);

  // First path segments on github.com that are never "owner/repo" pairs.
  const RESERVED_OWNERS = new Set([
    'about', 'account', 'apps', 'blog', 'codespaces', 'collections', 'contact', 'copilot', 'customer-stories',
    'dashboard', 'enterprise', 'enterprises', 'events', 'explore', 'features', 'github-copilot', 'issues', 'join',
    'login', 'logout', 'marketplace', 'models', 'new', 'notifications', 'organizations', 'orgs', 'pricing', 'pulls',
    'readme', 'search', 'security', 'sessions', 'settings', 'signup', 'site', 'sponsors', 'stars', 'team', 'topics',
    'trending', 'users', 'watching',
  ]);

  class RepoZipError extends Error {
    constructor(message, { code = 'error', cause } = {}) {
      super(message, cause ? { cause } : undefined);
      this.name = 'RepoZipError';
      this.code = code;
    }
  }

  function abortError() {
    return new DOMException('The download was cancelled.', 'AbortError');
  }

  function isAbortError(err) {
    return !!err && (err.name === 'AbortError' || err.code === 20);
  }

  function decodeSegment(segment) {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }

  function encodePath(path) {
    return path.split('/').map(encodeURIComponent).join('/');
  }

  /**
   * Parses a github.com URL into { owner, repo, kind, rest }.
   * kind is 'root' (repo home), 'tree', 'blob' or 'other'; rest holds the
   * decoded segments after /tree/ or /blob/ (ref + path, not yet separated).
   */
  function parseGitHubUrl(input) {
    let url;
    try {
      url = new URL(input, 'https://github.com');
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return null;
    const parts = url.pathname.split('/').filter(Boolean).map(decodeSegment);
    if (parts.length < 2) return null;
    const [owner, repoSegment, kind, ...rest] = parts;
    if (RESERVED_OWNERS.has(owner.toLowerCase())) return null;
    const repo = repoSegment.replace(/\.git$/i, '');
    if (!kind) return { owner, repo, kind: 'root', rest: [] };
    if (kind === 'tree' || kind === 'blob') {
      return rest.length ? { owner, repo, kind, rest } : { owner, repo, kind: 'root', rest: [] };
    }
    return { owner, repo, kind: 'other', rest: [kind, ...rest] };
  }

  function sameRepo(a, b) {
    return !!a && !!b && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
  }

  function parentPath(path) {
    const index = path.lastIndexOf('/');
    return index < 0 ? '' : path.slice(0, index);
  }

  function baseName(path) {
    return path.slice(path.lastIndexOf('/') + 1);
  }

  function relativePath(path, base) {
    if (!base) return path;
    if (path === base) return '';
    return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
  }

  /** Returns the repository path for /tree|blob/ segments given a resolved ref, or null. */
  function stripRef(rest, location) {
    const joined = rest.join('/');
    for (const prefix of [location.ref, location.commit]) {
      if (!prefix) continue;
      if (joined === prefix) return '';
      if (joined.startsWith(`${prefix}/`)) return joined.slice(prefix.length + 1);
    }
    return null;
  }

  function sanitizeFileName(name) {
    const clean = String(name)
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 180);
    return clean || 'download';
  }

  function gitModeToUnix(mode) {
    if (mode === '120000') return 0o120777;
    if (mode === '100755') return 0o100755;
    return 0o100644;
  }

  function isLfsPointer(bytes) {
    if (bytes.length < LFS_POINTER_PREFIX.length || bytes.length > 1024) return false;
    const head = new TextDecoder().decode(bytes.subarray(0, LFS_POINTER_PREFIX.length));
    return head === LFS_POINTER_PREFIX;
  }

  /**
   * Extracts { ref, commit, path, tree, repo } from a github.com code-view
   * payload: either the JSON embedded in a page or a JSON response from a
   * /tree/ URL requested with Accept: application/json.
   */
  function routeFromPayload(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const routes = [payload, ...Object.values(payload)].filter((value) => value && typeof value === 'object');
    const route = routes.find(
      (r) => typeof r.path === 'string' && typeof r.refInfo?.name === 'string' && /^[0-9a-f]{40}$/i.test(r.refInfo.currentOid || ''),
    );
    if (!route) return null;
    const info = routes.map((r) => r.repo).find((r) => r && typeof r.ownerLogin === 'string' && typeof r.name === 'string');
    return {
      ref: route.refInfo.name,
      commit: route.refInfo.currentOid,
      path: route.path.replace(/^\/+|\/+$/g, ''),
      tree: route.tree && Array.isArray(route.tree.items) ? route.tree : null,
      repo: info ? { owner: info.ownerLogin, name: info.name, isPrivate: !!info.private } : null,
    };
  }

  /** Runs `worker` over a queue that may grow while it runs, with at most `limit` in flight. */
  function drainQueue(queue, limit, worker, signal) {
    return new Promise((resolve, reject) => {
      let active = 0;
      let next = 0;
      let failed = false;
      const pump = () => {
        if (failed) return;
        if (signal?.aborted) {
          failed = true;
          reject(abortError());
          return;
        }
        if (!active && next >= queue.length) {
          resolve();
          return;
        }
        while (active < limit && next < queue.length) {
          const item = queue[next++];
          active++;
          Promise.resolve()
            .then(() => worker(item))
            .then(
              () => {
                active--;
                pump();
              },
              (err) => {
                failed = true;
                reject(err);
              },
            );
        }
      };
      pump();
    });
  }

  class GitHubClient {
    constructor({ token = '', signal, fetchImpl, webFallback = true } = {}) {
      this.token = token.trim();
      this.signal = signal;
      this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
      this.webFallback = webFallback;
      // Set once raw.githubusercontent.com fails for a repo we can read via the API (private repos).
      this.useApiForContents = false;
      // Set once the API cannot be used for this repository; github.com (session) endpoints are used instead.
      this.web = false;
      // Set when GitHub rejected the saved token (expired or revoked) and the session was used instead.
      this.tokenRejected = false;
      this.treeListCache = new Map();
    }

    repoUrl(owner, repo, suffix = '') {
      return `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
    }

    webUrl(owner, repo, suffix = '') {
      return `${WEB_BASE}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
    }

    canUseWeb(err) {
      const usable = this.webFallback && err instanceof RepoZipError && WEB_FALLBACK_CODES.has(err.code);
      if (usable && err.code === 'bad-token') this.tokenRejected = true;
      return usable;
    }

    async request(url, { accept = 'application/vnd.github+json', auth = true, allowMissing = false, web = false } = {}) {
      if (this.signal?.aborted) throw abortError();
      const headers = { Accept: accept };
      if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
      // github.com requests carry the user's session cookies; redirects to raw/media hosts stay cookie-free.
      const credentials = web ? 'same-origin' : 'omit';
      let response;
      try {
        response = await this.fetchImpl(url, { headers, signal: this.signal, credentials });
      } catch (err) {
        if (isAbortError(err) || this.signal?.aborted) throw abortError();
        throw new RepoZipError(`Network error while contacting GitHub (${err.message || err}).`, { code: 'network', cause: err });
      }
      if (web) this.checkSignIn(response);
      if (response.ok) return response;
      if (allowMissing && (response.status === 404 || response.status === 422)) return null;
      throw await this.toError(response, { web });
    }

    /** github.com answers with a sign-in or SSO page (after redirects) when the session is missing or expired. */
    checkSignIn(response) {
      let final;
      try {
        final = new URL(response.url);
      } catch {
        return;
      }
      if (final.hostname === 'github.com' && /^\/(login|session|sessions|orgs\/[^/]+\/sso|enterprises\/[^/]+\/sso)(\/|$)/.test(final.pathname)) {
        throw new RepoZipError(
          'GitHub asked you to sign in again (this can happen with organization SSO). Reload the page, complete the sign-in, and try again.',
          { code: 'sign-in' },
        );
      }
    }

    async toError(response, { web = false } = {}) {
      let detail = '';
      try {
        detail = (await response.json()).message || '';
      } catch {
        // Non-JSON bodies (raw.githubusercontent.com) carry no extra detail.
      }
      const status = response.status;
      const remaining = response.headers.get('x-ratelimit-remaining');
      if (web && (status === 429 || status === 403)) {
        return new RepoZipError('GitHub is limiting requests right now. Wait a minute and try again.', { code: 'throttled' });
      }
      if ((status === 403 || status === 429) && (remaining === '0' || /rate limit/i.test(detail))) {
        const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
        const when = reset ? ` It resets at ${new Date(reset).toLocaleTimeString()}.` : '';
        return new RepoZipError(
          this.token
            ? `GitHub API rate limit reached.${when}`
            : `GitHub API rate limit reached (60 requests/hour without a token).${when} Add a personal access token in the RepoZip popup to raise the limit to 5,000/hour.`,
          { code: 'rate-limit' },
        );
      }
      if (status === 401) {
        return new RepoZipError('GitHub rejected your saved sign-in. Sign in again from the RepoZip popup.', { code: 'bad-token' });
      }
      if (status === 403 && /saml|sso/i.test(detail)) {
        return new RepoZipError('Your GitHub sign-in must be authorized for this organization\'s SSO.', { code: 'sso' });
      }
      if (status === 403) {
        return new RepoZipError(`GitHub denied access${detail ? `: ${detail}` : '.'}`, { code: 'forbidden' });
      }
      if (status === 404) {
        return new RepoZipError(
          this.token
            ? 'Not found on GitHub. Check that your GitHub sign-in has access to this repository.'
            : 'Not found on GitHub. If this is a private repository, use Sign in with GitHub in the RepoZip popup, or sign in to github.com in this browser.',
          { code: 'not-found' },
        );
      }
      return new RepoZipError(`GitHub request failed (HTTP ${status})${detail ? `: ${detail}` : '.'}`, { code: 'http' });
    }

    accessError(owner, repo) {
      return new RepoZipError(
        this.token
          ? `Couldn't access ${owner}/${repo} with your GitHub sign-in or your browser's GitHub session. If it belongs to an organization, an owner may need to approve RepoZip, or your sign-in may need SSO authorization.`
          : `Couldn't access ${owner}/${repo}. If it's private, use Sign in with GitHub in the RepoZip popup, or sign in to github.com in this browser.`,
        { code: 'no-access' },
      );
    }

    folderNotFound(path, commit) {
      return new RepoZipError(`Folder "${path || '/'}" was not found at commit ${commit.slice(0, 7)}.`, { code: 'path-not-found' });
    }

    async getRepo(owner, repo) {
      const response = await this.request(this.repoUrl(owner, repo), { allowMissing: true });
      return response ? response.json() : null;
    }

    /** Resolves a branch, tag or commit name to a full commit SHA, or null if unknown. */
    async commitSha(owner, repo, ref) {
      const response = await this.request(this.repoUrl(owner, repo, `/commits/${encodeURIComponent(ref)}`), {
        accept: 'application/vnd.github.sha',
        allowMissing: true,
      });
      if (!response) return null;
      const sha = (await response.text()).trim();
      return /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha) ? sha : null;
    }

    /** Resolves a GitHub URL target to { owner, repo, ref, commit, path, isPrivate? }. */
    async resolve(target) {
      if (!this.web) {
        try {
          return await this.resolveApi(target);
        } catch (err) {
          if (!this.canUseWeb(err)) throw err;
          this.web = true;
        }
      }
      return this.resolveWeb(target);
    }

    /**
     * Splits /tree/<ref>/<path> into ref and path. Branch names may contain
     * slashes, so candidates are tried shortest-first (git forbids a branch
     * "a" coexisting with "a/b", which makes the first hit unambiguous).
     */
    async resolveApi(target) {
      const { owner, repo } = target;
      if (target.kind === 'root' || !target.rest.length) {
        const info = await this.getRepo(owner, repo);
        if (!info) throw this.notFoundError(owner, repo);
        const commit = await this.commitSha(owner, repo, info.default_branch);
        if (!commit) throw new RepoZipError(`${owner}/${repo} has no commits yet.`, { code: 'empty' });
        return { owner, repo, ref: info.default_branch, commit, path: '', isPrivate: !!info.private };
      }
      const segments = target.rest;
      for (let count = 1; count <= segments.length; count++) {
        const ref = segments.slice(0, count).join('/');
        const commit = await this.commitSha(owner, repo, ref);
        if (commit) return { owner, repo, ref, commit, path: segments.slice(count).join('/') };
        if (count === 1 && !(await this.getRepo(owner, repo))) throw this.notFoundError(owner, repo);
      }
      throw new RepoZipError(`Couldn't find the branch, tag or commit in ${owner}/${repo} for "${segments.join('/')}".`, {
        code: 'ref-not-found',
      });
    }

    /** Lets github.com split ref and path: its /tree/ JSON reports both (works with the user's session). */
    async resolveWeb(target) {
      const { owner, repo } = target;
      const isBlob = target.kind === 'blob';
      const segments = isBlob ? target.rest.slice(0, -1) : target.rest;
      const url = segments.length ? this.webUrl(owner, repo, `/tree/${segments.map(encodeURIComponent).join('/')}`) : this.webUrl(owner, repo);
      const payload = await this.webJson(url);
      if (!payload) {
        if (segments.length && (await this.webJson(this.webUrl(owner, repo)))) {
          throw new RepoZipError(`Couldn't find "${target.rest.join('/')}" in ${owner}/${repo}. Check the branch and path.`, {
            code: 'ref-not-found',
          });
        }
        throw this.accessError(owner, repo);
      }
      const route = routeFromPayload(payload);
      if (!route) throw new RepoZipError('GitHub returned a page RepoZip does not understand. Reload the page and try again.', { code: 'web-format' });
      const path = isBlob ? [route.path, target.rest[target.rest.length - 1]].filter(Boolean).join('/') : route.path;
      return { owner, repo, ref: route.ref, commit: route.commit, path, isPrivate: route.repo?.isPrivate };
    }

    notFoundError(owner, repo) {
      return new RepoZipError(
        this.token
          ? `Repository ${owner}/${repo} was not found or your token cannot access it.`
          : `Repository ${owner}/${repo} was not found. If it is private, sign in to GitHub in this browser or add a personal access token in the RepoZip popup.`,
        { code: 'not-found' },
      );
    }

    /** Fetches a github.com page as JSON (the code view's own data). Returns the payload, or null on 404. */
    async webJson(url) {
      const response = await this.request(url, { accept: 'application/json', auth: false, allowMissing: true, web: true });
      if (!response) return null;
      if (!(response.headers.get('content-type') || '').includes('json')) {
        throw new RepoZipError('GitHub returned a page RepoZip does not understand. Reload the page and try again.', { code: 'web-format' });
      }
      return (await response.json())?.payload || null;
    }

    async getTree(owner, repo, treeish, recursive) {
      const response = await this.request(
        this.repoUrl(owner, repo, `/git/trees/${treeish}${recursive ? '?recursive=1' : ''}`),
        { allowMissing: true },
      );
      return response ? response.json() : null;
    }

    /**
     * Lists every entry below `path` at `commit` as { entries, incomplete }.
     * Entry paths are relative to `path`; `incomplete` names folders whose
     * listing may be missing files (only possible on the github.com fallback).
     */
    async listTree(owner, repo, commit, path, onFolder) {
      if (!this.web) {
        try {
          const treeish = path ? `${commit}:${encodePath(path)}` : commit;
          const data = await this.getTree(owner, repo, treeish, true);
          if (data && Array.isArray(data.tree)) {
            return { entries: data.truncated ? await this.walkTree(owner, repo, data.sha) : data.tree, incomplete: [] };
          }
          // A 404 means either a missing folder or a repository the API can't see (private).
          if (await this.getRepo(owner, repo)) throw this.folderNotFound(path, commit);
          throw this.notFoundError(owner, repo);
        } catch (err) {
          if (!this.canUseWeb(err)) throw err;
          this.web = true;
        }
      }
      return this.listTreeWeb(owner, repo, commit, path, onFolder);
    }

    /** Fallback for very large folders whose recursive listing GitHub truncates. */
    async walkTree(owner, repo, rootSha) {
      const results = [];
      const queue = [{ sha: rootSha, prefix: '' }];
      await drainQueue(
        queue,
        TREE_WALK_CONCURRENCY,
        async ({ sha, prefix }) => {
          const data = await this.getTree(owner, repo, sha, false);
          if (!data || !Array.isArray(data.tree)) throw new RepoZipError('A folder disappeared while listing files.');
          for (const entry of data.tree) {
            const fullPath = prefix ? `${prefix}/${entry.path}` : entry.path;
            results.push({ ...entry, path: fullPath });
            if (entry.type === 'tree') queue.push({ sha: entry.sha, prefix: fullPath });
          }
        },
        this.signal,
      );
      return results;
    }

    /** Walks folders through github.com's own JSON (one request per folder, authenticated by the session). */
    async listTreeWeb(owner, repo, commit, path, onFolder) {
      const entries = [];
      const truncated = [];
      const queue = [path];
      let scanned = 0;
      await drainQueue(
        queue,
        WEB_WALK_CONCURRENCY,
        async (dir) => {
          const payload = await this.webJson(this.webUrl(owner, repo, `/tree/${commit}${dir ? `/${encodePath(dir)}` : ''}`));
          const tree = routeFromPayload(payload)?.tree;
          if (!tree) {
            if (dir !== path) throw new RepoZipError(`GitHub couldn't list the folder "${dir}".`);
            if (payload || (path && (await this.webJson(this.webUrl(owner, repo, `/tree/${commit}`))))) throw this.folderNotFound(path, commit);
            throw this.accessError(owner, repo);
          }
          onFolder?.(++scanned);
          // Folders with more than 1,000 entries are cut short; totalCount reveals it.
          if (typeof tree.totalCount === 'number' && tree.totalCount > tree.items.length) truncated.push(dir);
          for (const item of tree.items) {
            const rel = relativePath(item.path, path);
            if (item.contentType === 'directory') {
              entries.push({ path: rel, type: 'tree' });
              queue.push(item.path);
            } else if (item.contentType === 'submodule') {
              entries.push({ path: rel, type: 'commit' });
            } else {
              const isLink = item.contentType === 'symlink_file' || item.contentType === 'symlink_directory';
              entries.push({ path: rel, type: 'blob', mode: isLink ? '120000' : '100644' });
            }
          }
        },
        this.signal,
      );

      if (truncated.length) {
        // GitHub's file index lists every file in one go, but skips folders such as vendor/, build/, log/ and tmp/.
        const known = new Set(entries.map((e) => e.path));
        for (const filePath of await this.webTreeList(owner, repo, commit)) {
          if (!truncated.some((dir) => !dir || filePath.startsWith(`${dir}/`))) continue;
          const rel = relativePath(filePath, path);
          if (known.has(rel)) continue;
          known.add(rel);
          entries.push({ path: rel, type: 'blob', mode: '100644' });
        }
      }
      return { entries, incomplete: truncated };
    }

    async webTreeList(owner, repo, commit) {
      const key = `${owner}/${repo}@${commit}`;
      if (!this.treeListCache.has(key)) {
        const promise = this.request(this.webUrl(owner, repo, `/tree-list/${commit}`), {
          accept: 'application/json',
          auth: false,
          web: true,
        }).then(async (response) => {
          const data = await response.json();
          return Array.isArray(data?.paths) ? data.paths : [];
        });
        this.treeListCache.set(key, promise);
      }
      return this.treeListCache.get(key);
    }

    /** Downloads one file. Returns { bytes, lfsPointer } where lfsPointer flags unresolved Git LFS files. */
    async fetchFile(owner, repo, commit, path, { sha } = {}) {
      const bytes = await this.fetchContents(owner, repo, commit, path, sha);
      // github.com/raw already serves LFS content, so a pointer there means the LFS object is unavailable.
      if (!isLfsPointer(bytes) || this.web) return { bytes, lfsPointer: isLfsPointer(bytes) };

      const mediaUrl = `${LFS_MEDIA_BASE}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${commit}/${encodePath(path)}`;
      try {
        const response = await this.request(mediaUrl, { accept: '*/*', auth: false, allowMissing: true });
        if (response) return { bytes: new Uint8Array(await response.arrayBuffer()), lfsPointer: false };
      } catch (err) {
        if (isAbortError(err)) throw err;
      }
      return { bytes, lfsPointer: true };
    }

    async fetchContents(owner, repo, commit, path, sha) {
      if (!this.web && !this.useApiForContents) {
        const rawUrl = `${RAW_BASE}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${commit}/${encodePath(path)}`;
        const response = await this.request(rawUrl, { accept: '*/*', auth: false, allowMissing: true });
        if (response) return new Uint8Array(await response.arrayBuffer());
        // raw.githubusercontent.com only serves public repositories.
        if (this.token) this.useApiForContents = true;
        else if (this.webFallback) this.web = true;
        else throw this.accessError(owner, repo);
      }
      if (!this.web) {
        const url = sha
          ? this.repoUrl(owner, repo, `/git/blobs/${sha}`)
          : this.repoUrl(owner, repo, `/contents/${encodePath(path)}?ref=${commit}`);
        try {
          const response = await this.request(url, { accept: 'application/vnd.github.raw+json' });
          return new Uint8Array(await response.arrayBuffer());
        } catch (err) {
          if (!this.canUseWeb(err)) throw err;
          this.web = true;
        }
      }
      // Redirects to raw.githubusercontent.com (or media.githubusercontent.com for LFS) with a short-lived token.
      const response = await this.request(this.webUrl(owner, repo, `/raw/${commit}/${encodePath(path)}`), {
        accept: '*/*',
        auth: false,
        allowMissing: true,
        web: true,
      });
      if (!response) throw this.accessError(owner, repo);
      return new Uint8Array(await response.arrayBuffer());
    }
  }

  const api = {
    GitHubClient,
    RepoZipError,
    abortError,
    isAbortError,
    parseGitHubUrl,
    sameRepo,
    parentPath,
    baseName,
    relativePath,
    stripRef,
    sanitizeFileName,
    gitModeToUnix,
    isLfsPointer,
    encodePath,
    routeFromPayload,
    drainQueue,
  };
  root.RepoZip = Object.assign(root.RepoZip || {}, { GitHub: api });
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
