# RepoZip for GitHub

A Manifest V3 browser extension for **Microsoft Edge** and **Google Chrome** that lets you select files and folders in any GitHub repository, public or private, and download them as a single ZIP.

RepoZip is an independent project. It is not affiliated with, sponsored by or endorsed by GitHub, Inc.

## Features

- **Selection:** a checkbox on every row of a repository's file list. You can also double-click a row, Shift+click to select a range, or use the header checkbox to select everything.
- **Floating button:** zips the selected items. With nothing selected, it downloads the current folder, or the whole repository from the repository home page.
- **Context menu:** entries on github.com for the selection, the current folder, the whole repository, or any linked file or folder.
- **Private repositories:** **Sign in with GitHub** (OAuth device flow), a personal access token, or simply your existing github.com sign-in in the browser.
- **Theme:** *Match browser & system* (follows Chrome's or Edge's light/dark appearance, and through it the OS), *Light* or *Dark*.
- **Faithful archives:**
  - Folder structure is kept relative to the current folder.
  - Executable bits and symlinks are kept.
  - Git LFS files are fetched.
  - Submodules are listed as skipped.
- **Any ref:** branches (including names with slashes like `feature/x`), tags and commit SHAs.
- **Feedback:** progress, cancellation, and actionable error messages.
- **No third-party or remote code:** the ZIP writer uses the browser's native `CompressionStream`.

## Install (unpacked)

1. Open `edge://extensions` in Edge or `chrome://extensions` in Chrome.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder (the one containing `manifest.json`).

GitHub tabs that are already open get RepoZip automatically; there's no need to reload them.

## Signing in

Public repositories work without signing in. For private repositories RepoZip uses, in order:

| Method | How | Notes |
| --- | --- | --- |
| **Sign in with GitHub** | Popup › **Sign in with GitHub**, then enter the code on github.com | OAuth device flow. Uses the official API with 5,000 requests per hour. Needs an OAuth App Client ID (see below). |
| **Personal access token** | Popup › **Advanced** › paste a token | Fine-grained (Contents: read-only) or classic (`repo` scope). |
| **Your github.com session** | Automatic | If the API can't see a repository, RepoZip uses the same github.com endpoints as the GitHub UI, with your browser's existing sign-in. It also takes over when the API is rate-limited, a saved sign-in has expired, or an organization blocks the OAuth App. |

The token and your username are stored in `chrome.storage.local`, in this browser only, and the token is only ever sent to `api.github.com`. The device code lives in `chrome.storage.session`, which content scripts can't read. **Sign out** deletes the token.

### Set up "Sign in with GitHub" (publisher, one time)

The device flow needs an OAuth App Client ID, but **no client secret**. Never put a client secret in the extension.

1. Go to <https://github.com/settings/applications/new>. To own the app as an organization, use *Organization settings › Developer settings › OAuth Apps* instead. For a public store listing, use a personal account or organization that people outside your company can authorize. Apps owned by enterprise-managed accounts may be restricted.
2. Fill in the form:
   - **Application name:** RepoZip (GitHub rejects names that start with "GitHub" or "Gist")
   - **Homepage URL:** your repository or store page
   - **Redirect URI:** the same URL. The device flow doesn't use it, but GitHub requires one. Leave **Allow wildcard matching** off.
   - Tick **Enable Device Flow**.
   - Untick **Expire user access tokens**. Renewing expiring tokens needs the client secret, which can't ship in an extension, so users would otherwise have to sign in again every 8 hours.
3. Click **Register application** and copy the **Client ID**.
4. Put the Client ID in `src/config.js` (`oauthClientId`) before running `npm run package`. For local testing you can paste it in the popup under **Advanced** instead.

Notes:

- OAuth Apps need the `repo` scope to read private repositories, which GitHub describes as full access. RepoZip only ever reads.
- For read-only access, register a **GitHub App** instead:
  - Set *Repository permissions › Contents: Read-only*.
  - Tick **Enable Device Flow**.
  - Turn off **Expire user authorization tokens**; otherwise users must sign in again every 8 hours.
  - Users must install the app on their repositories.
  - Its Client ID works in the same `oauthClientId` setting.
- Organizations with **OAuth App access restrictions** must approve the app. Users can request this on GitHub's authorization page. Until it's approved, RepoZip falls back to the browser session for that organization's repositories.

## Theme

Popup › **Settings › Theme**:

- **Match browser & system** (default) follows `prefers-color-scheme`. That reflects Chrome's *Appearance › Mode* or Edge's *Appearance › Overall appearance*, which follow the OS when set to *Device* or *System default*. Browsers don't expose the OS setting separately. On github.com, the floating button and status card match GitHub's own theme.
- **Light** or **Dark** forces that theme in the popup and in the floating button and status card on GitHub.

## How it works

| Action | Source |
| --- | --- |
| Find the branch and commit | Data embedded in the GitHub page, or `GET /repos/{o}/{r}/commits/{ref}`. Session fallback: `github.com/{o}/{r}/tree/{ref}/{path}` as JSON. |
| List a folder | `GET /repos/{o}/{r}/git/trees/{commit}:{path}?recursive=1`, walking the tree when GitHub truncates it. Session fallback: per-folder JSON from github.com. |
| File contents | `raw.githubusercontent.com` at the commit SHA, the Git blobs API for private repositories, or `github.com/{o}/{r}/raw/{commit}/{path}` with the session |
| Whole repository | GitHub's own `/{o}/{r}/archive/{commit}.zip` |

Every file comes from the same commit SHA, so a ZIP is always a consistent snapshot. A single selected file is saved as-is unless you turn off **Save a single selected file without zipping**.

Limits:

- ZIP size: 65,535 files and 4 GB (no ZIP64).
- RepoZip asks for confirmation before downloading more than 2,000 files or 500 MB.
- On the session fallback, folders with more than 1,000 direct entries are completed from GitHub's file index. That index skips `vendor/`, `build/`, `log/` and `tmp/` folders, and RepoZip warns when this happens.

## Permissions

| Permission | Why |
| --- | --- |
| `https://github.com/*` | Adds the checkboxes and download button to GitHub pages. Lets the service worker call GitHub's OAuth device-flow endpoints, which don't support CORS. |
| `contextMenus` | Right-click download actions |
| `scripting` | Adds RepoZip's bundled content script to GitHub tabs that were already open at install or update time |
| `storage` | Settings, and the sign-in token if you sign in |

## Privacy

See [PRIVACY.md](PRIVACY.md). In short, RepoZip has no servers, analytics, ads or remote code, and only talks to GitHub.

## Publishing

### Checklist

- [x] `oauthClientId` is set in `src/config.js`. To use a different OAuth App, change it there; `npm run package` warns if it's empty.
- [ ] Publish `PRIVACY.md` at a public URL, for example the file's page in your public repository or GitHub Pages.
- [ ] Run `npm test`, `npm run test:e2e` and `npm run package`. Upload `dist/repozip-<version>.zip`.
- [ ] Run `npm run store-assets` to create store images in `store/`:
  - Three 1280×800 screenshots (at least one is required).
  - A 440×280 small promo tile (recommended).
- [ ] Chrome Web Store:
  - [Developer account](https://chrome.google.com/webstore/devconsole) with the one-time registration fee paid.
  - 2-Step Verification on the Google account.
  - Verified contact email.
  - Trader or non-trader declaration.
- [ ] Edge Add-ons: [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge) account (free).
- [ ] Every update needs a higher `version` in `manifest.json`.

### Store listing

- **Name:** RepoZip for GitHub
- **Summary (≤132 characters):** Select files and folders in any GitHub repository and download them as one ZIP. Works with public and private repos.
- **Category:** Developer Tools
- **Description:**

  > RepoZip adds checkboxes to repository file lists on github.com so you can pick exactly the files and folders you need and download them as a single ZIP, without cloning the whole repository.
  >
  > • Tick files and folders (or double-click rows, Shift+click for ranges, or select all), then click Download.
  > • Download the current folder, or the whole repository, in one click.
  > • Right-click a link to any file or folder in a repository to download it directly.
  > • Works with branches, tags and commits, including branch names with slashes.
  > • Private repositories: use "Sign in with GitHub", or just stay signed in to github.com in your browser.
  > • Keeps folder structure, executable bits and symlinks, fetches Git LFS files, and reports skipped submodules.
  > • Automatic, light or dark theme. Automatic follows your browser and system.
  >
  > Privacy: RepoZip has no servers, analytics or ads. It only talks to GitHub, and your sign-in stays in your browser.
  >
  > RepoZip is an independent project and is not affiliated with or endorsed by GitHub, Inc.

Don't use GitHub's logos (Octocat or Invertocat) in the icon or promo images. Screenshots of github.com showing RepoZip in use are fine.

### Privacy practices tab (Chrome) / Privacy (Edge Partner Center)

- **Single purpose:** Download selected files and folders from GitHub repositories as a ZIP file.
- **Permission justifications:**
  - `storage`: Saves the user's settings (theme, display options) and, only if the user signs in, their GitHub sign-in token and username, locally in the browser.
  - `contextMenus`: Adds right-click items on github.com to download the selection, the current folder, the whole repository, or a linked file or folder.
  - `scripting`: When the extension is installed or updated, injects its own bundled content script into github.com tabs that are already open, so they work without a reload. No remote code is injected.
  - Host permission `https://github.com/*`: Runs the content script that adds checkboxes and the download button to GitHub repository pages. Also lets the service worker call GitHub's OAuth device-flow endpoints (`github.com/login/device/code` and `github.com/login/oauth/access_token`), which don't support CORS. Limited to github.com.
- **Remote code:** No, I am not using remote code.
- **Data usage:**
  - Tick **Authentication information** (the GitHub token, stored locally and sent only to GitHub's API).
  - Tick **Website content** (the GitHub file list and the repository files the user downloads).
  - Tick all three certifications: no sale or transfer to third parties outside the approved use cases, no use unrelated to the single purpose, and no use for creditworthiness or lending.
- **Privacy policy URL:** the public URL of `PRIVACY.md`.

### Notes for reviewers / certification testers

> Open any public repository folder, for example https://github.com/github/gitignore/tree/main/community. Tick a few rows and click the green "Download N selected" button at the bottom right. Signing in is optional. "Sign in with GitHub" in the toolbar popup uses GitHub's OAuth device flow: RepoZip shows a code to enter at github.com/login/device. No test account is needed for public repositories.

## Development

```powershell
npm test               # unit tests (ZIP writer, GitHub client, device flow, downloader), Node 18+
npm run test:e2e       # loads the extension into the installed Edge and Chrome and tests it on github.com
npm run package        # builds dist/repozip-<version>.zip
npm run store-assets   # renders store screenshots and the promo tile into store/
```

None of these need `npm install`. The end-to-end test and the store-asset script drive the installed browsers over the DevTools protocol (`tests/e2e/cdp.mjs`). They load the extension with `Extensions.loadUnpacked`, which branded Edge and Chrome still allow. The end-to-end test stands in for GitHub's OAuth endpoints, so it covers the full sign-in flow without a registered app.

Optional environment variables:

- `REPOZIP_E2E_BROWSERS=edge` or `chrome`: limit the run to one browser.
- `REPOZIP_E2E_HEADED=1`: show the browser window.
- `REPOZIP_E2E_ARTIFACTS=<dir>`: save screenshots.
- `GITHUB_TOKEN`: used only by the test to compute expected results.

`tools/generate-icons.ps1` regenerates the icons (Windows).

## License

[MIT](LICENSE): free for anyone to use, copy, modify and redistribute, including commercially.
