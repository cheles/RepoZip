# RepoZip for GitHub – Privacy Policy

_Last updated: 30 November 2026_

RepoZip for GitHub ("RepoZip") is a browser extension that downloads files and folders from GitHub repositories as ZIP files. This policy explains what data RepoZip handles and how.

## Summary

- RepoZip has **no servers**. The developer does not collect, receive, store, sell or share any of your data.
- RepoZip talks **only to GitHub** (`github.com`, `api.github.com`, `raw.githubusercontent.com`, `media.githubusercontent.com` and `codeload.github.com`), and only to download what you ask for.
- Your GitHub sign-in token and settings stay **in your browser**.
- RepoZip contains no analytics, tracking, advertising or remote code.

## Data RepoZip handles

| Data | Why | Where it goes |
| --- | --- | --- |
| **GitHub sign-in token**, created when you use *Sign in with GitHub* or paste a personal access token | To read repositories you have access to (including private ones) through the GitHub API | Stored in the extension's local storage in your browser. Sent only to `api.github.com`, in the `Authorization` header of requests RepoZip makes for your downloads. |
| **Your GitHub username** (login) | To show which account you are signed in with | Stored in the extension's local storage in your browser. Never transmitted. |
| **The GitHub page you are viewing** (repository, branch, folder and the file list on screen) | To add checkboxes to GitHub file lists and to know which files to download | Read inside your browser. Only repository names and paths you select are sent, to GitHub, to download those files. |
| **Repository contents** you choose to download | To build the ZIP file | Downloaded from GitHub and zipped inside your browser. Saved by your browser's normal download feature. |
| **Settings** (theme, checkbox and button visibility, compression, OAuth Client ID) | To remember your preferences | Stored in the extension's local storage in your browser. |

When you are signed in to github.com in your browser, RepoZip's requests to github.com include your existing GitHub session cookies, exactly as if you were browsing GitHub. This lets you download private repositories you can already see. RepoZip never reads, stores or transmits those cookies itself.

RepoZip does **not** collect your browsing history, and it does not run on websites other than `github.com`.

## Sharing

RepoZip does not share data with anyone. Requests go directly from your browser to GitHub, which processes them under the [GitHub Privacy Statement](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement).

## Retention and control

- **Sign out** in the RepoZip popup to delete the saved token and username from your browser.
- To revoke RepoZip's access on GitHub as well, go to **GitHub › Settings › Applications › Authorized OAuth Apps** and revoke it (or delete the personal access token you created).
- Uninstalling RepoZip deletes all of its stored data.

## Limited Use

RepoZip's use of information complies with the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), including the Limited Use requirements. Data is used only to provide RepoZip's single purpose: downloading GitHub files and folders. It is never transferred, sold or used for advertising, credit-worthiness or any other purpose.

## Security

All communication with GitHub uses HTTPS. RepoZip requests access only to `github.com` pages. The sign-in token is never shown on web pages or exposed to GitHub's own page scripts.

## Children

RepoZip is a developer tool and is not directed at children.

## Changes

If this policy changes, the updated version will be published at the same address with a new "Last updated" date. Any change in how data is handled will also be announced in the extension's release notes.

## Contact

Questions or requests: open an issue in the RepoZip repository, or email the publisher contact address shown on the extension's Chrome Web Store or Microsoft Edge Add-ons page.

RepoZip is an independent project. It is not affiliated with, sponsored by or endorsed by GitHub, Inc.
