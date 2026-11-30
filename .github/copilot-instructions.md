# Copilot instructions for RepoZip

RepoZip is a Manifest V3 browser extension for Chrome and Edge. It downloads selected files and folders from GitHub repositories (public and private) as a ZIP. Plain JavaScript, no build step, no npm dependencies.

## Commands

No `npm install` is needed: there are no dependencies, and tests use Node's built-in runner (Node 18+). Prefer tools already installed on the machine over adding packages.

```powershell
npm test                                                           # all unit tests (tests/*.test.mjs)
node --test tests/github.test.mjs                                  # one unit test file
node --test --test-name-pattern="crc32" "tests/*.test.mjs"         # unit tests whose name matches
npm run test:e2e                                                   # end-to-end in installed Edge and Chrome against live github.com
npm run package                                                    # dist/repozip-<version>.zip for store upload (warns if src/config.js has no oauthClientId)
npm run store-assets                                               # store screenshots + promo tile into store/
```

End-to-end options (environment variables):

- `REPOZIP_E2E_BROWSERS=edge` or `chrome`: run one browser only.
- `REPOZIP_E2E_HEADED=1`: show the browser.
- `REPOZIP_E2E_ARTIFACTS=<dir>`: save screenshots.
- `GITHUB_TOKEN`: used only by the test to compute expected results. Set it with `$env:GITHUB_TOKEN = (gh auth token)`.

The end-to-end tests in each browser suite share one browser, page and state (`commit`, `folderTree`), so run the suite as a whole rather than filtering to a single test. There is no linter; `node --check <file>` is the quick syntax check.

`.mcp.json` configures a Playwright MCP server (pinned `@playwright/mcp`, using the installed Edge). Use it to inspect live github.com markup, for example before changing the selectors or embedded-JSON parsing in `content.js`. It can't load the unpacked extension, so test the extension with `npm run test:e2e`. The `--allow-remote=all` flag is there because some npm registry proxies serve tarballs from a different host, which npm 12 blocks by default.

## Architecture

**Shared modules without a bundler.** Each `src/*.js` file is an IIFE that attaches its API to `globalThis.RepoZip.<Name>` (`Zip`, `GitHub`, `Downloader`, `Auth`, `Config`) and also sets `module.exports`, so the same file runs as a content script, in the service worker, in the popup, and in Node tests via `createRequire`. Keep `package.json` free of `"type": "module"`, or Node loads `src/*.js` as ESM and the tests break. Tests and tools are `.mjs`.

**Load order is declared in several places; keep them in sync:**

- `manifest.json` `content_scripts`: `zip.js`, `github.js`, `downloader.js`, `content.js` (plus `content.css`).
- `background.js` `CONTENT_SCRIPTS`/`CONTENT_STYLES`: the same list, injected into GitHub tabs already open at install or update time.
- `background.js` `importScripts('src/config.js', 'src/auth.js')`.
- `popup/popup.html` script tags: `theme.js` in `<head>`, then `config.js`, `auth.js`, `popup.js`.
- `tools/package.mjs` `INCLUDE`: only `manifest.json`, `background.js`, `src/`, `popup/`, `icons/` ship. New runtime files elsewhere must be added there.

**Download pipeline** (`content.js` → `downloader.js` → `github.js` + `zip.js`):

1. `content.js` locates the ref and commit from GitHub's embedded page JSON (`script[data-target="react-app.embeddedData"]`, parsed by `GitHub.routeFromPayload`). It falls back to `GitHubClient.resolve`. A location is `{ owner, repo, ref, commit, path }`.
2. `Downloader.createZip` expands folders with `client.listTree` (returns `{ entries, incomplete }`), fetches every file **at the commit SHA** with `client.fetchFile`, compresses entries concurrently, and adds them in sorted order so archives are deterministic.
3. `Zip.ZipWriter` writes standard PKZIP with DEFLATE from `CompressionStream('deflate-raw')`. There is no ZIP64: limits are 65,535 entries and 4 GB.
4. Whole-repository downloads skip all of this and use GitHub's `/{owner}/{repo}/archive/{commit}.zip`.

**`GitHubClient` has three access paths**, chosen per repository at runtime:

- **REST API** (`api.github.com`, `Authorization: Bearer <token>` when signed in) for ref resolution and tree listing.
- **`raw.githubusercontent.com`** for public file contents. It isn't rate-limited, and no token is sent to it.
- **Session fallback** (`client.web = true`): github.com's own JSON endpoints (`/tree/...` with `Accept: application/json`, `/tree-list/{commit}`, `/raw/{commit}/{path}`) using the browser's github.com cookies (`credentials: 'same-origin'`). It is used when the API fails with a code in `WEB_FALLBACK_CODES` (`not-found`, `rate-limit`, `sso`, `bad-token`, `forbidden`). All other requests use `credentials: 'omit'`.

Errors are `RepoZipError` with a `code`. The fallback and the user-facing messages branch on these codes, so keep them stable when changing error handling.

**Sign in with GitHub** is the OAuth device flow in `src/auth.js`, run by the **service worker**. GitHub's `/login/device/code` and `/login/oauth/access_token` send no CORS headers, so only the worker (through the `https://github.com/*` host permission) can call them. Flow state lives in `chrome.storage.session` under `authFlow`, which content scripts can't read. The token, `tokenSource` (`oauth` or `pat`) and `login` live in `chrome.storage.local`. The built-in OAuth App Client ID is in `src/config.js` (public by design); a user override is stored as `oauthClientId`. Never add a client secret, and don't rely on expiring tokens, because refreshing them needs the secret. `AuthError` codes are part of the popup's behaviour: `no-client-id` and `incorrect_client_credentials` open **Advanced**, and saving a Client ID afterwards resumes the sign-in.

**Messaging:**

- Popup → service worker: `repozip:forward` (relay to a tab), `repozip:auth-start`, `repozip:auth-cancel`. The worker only accepts these from extension pages (`sender.url` starts with `chrome.runtime.getURL('')`).
- To the content script: `repozip:status`, `repozip:download` (`request.mode` is `selection`, `folder`, `repo` or `url`), `repozip:clear-selection`.

## Conventions

- **Settings** live in `chrome.storage.local`: `showCheckboxes`, `showButton`, `compress`, `singleFileRaw`, `theme` (`auto`/`light`/`dark`). Defaults are duplicated in `popup/popup.js` (`SETTINGS`) and `src/content.js` (`DEFAULT_SETTINGS`); change both. Both sides react to `chrome.storage.onChanged` rather than messaging each other.
- **GitHub DOM handling in `content.js`:**
  - Decorate only after the page settles, because touching the server-rendered list before React hydrates makes React discard it.
  - Rows are found from links inside `table[aria-labelledby="folders-and-files"]` that parse as `tree`/`blob` URLs in the same repository. A link only counts if it has more path segments than the current URL, which excludes the parent-directory and "View all files" links.
  - Re-scan on `MutationObserver`, `turbo:render` and `popstate`.
  - Mount the floating panel (shadow DOM) on `document.documentElement`, because Turbo replaces `<body>`.
  - Look rows up again at click time.
  - Stop propagation on injected checkboxes so GitHub doesn't navigate.
  - Re-injection dispatches `repozip:teardown` so the previous instance removes its UI.
- **Theming:**
  - The popup uses CSS `light-dark()` with `color-scheme: light dark`; a forced theme sets `data-theme` on `<html>`. This is why `minimum_chrome_version` is 123.
  - `popup/theme.js` applies the theme cached in `localStorage` (`repozip-theme`) before first paint; `popup.js` keeps that cache in sync with `chrome.storage.local`.
  - The on-page panel uses `--rz-*` variables that map to GitHub's Primer CSS variables in auto mode, with `:host([data-theme=...])` overrides.
- **Versioning:** bump `version` in both `manifest.json` and `package.json`. Every store upload needs a higher version.
- **Privacy docs must match behaviour.** `PRIVACY.md` and the README's Permissions, Privacy and store-listing sections list every host contacted and everything stored. Update them when data handling, hosts or permissions change.
- **Secrets:** fake tokens in tests must not look like real GitHub tokens (no `ghp_`/`gho_`/`github_pat_` prefixes, no `eyJ...` JWT literals), so secret scanners don't flag them. `.gitignore` excludes signing keys (`*.pem`), env files and build output.
- **Tests:**
  - Unit tests mock `fetch` through the `fetchImpl` option of `GitHubClient` and the `Auth` functions.
  - ZIP output is verified with the independent reader in `tests/helpers/read-zip.mjs`.
  - The end-to-end harness (`tests/e2e/cdp.mjs`) drives the installed browsers over `--remote-debugging-pipe`. It loads the extension with `Extensions.loadUnpacked`, because branded Chrome and Edge don't allow Playwright's extension loading.
  - The end-to-end tests simulate private repositories and GitHub's OAuth endpoints with CDP `Fetch` interception, so no real OAuth App or private repository is needed.
- **Assets:**
  - `tools/generate-icons.ps1` (Windows `System.Drawing`) regenerates `icons/`. The 128px icon keeps 16px transparent padding as the Chrome Web Store requires.
  - `npm run store-assets` re-renders `store/` from the real extension.
