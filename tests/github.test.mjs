import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readZip } from './helpers/read-zip.mjs';

const require = createRequire(import.meta.url);
require('../src/zip.js');
const GitHub = require('../src/github.js');
const Downloader = require('../src/downloader.js');

const SHA = 'a'.repeat(40);
const API = 'https://api.github.com/repos/octo/repo';
const WEB = 'https://github.com/octo/repo';
const encoder = new TextEncoder();

/** routes: [urlOrRegExp, { status, json, body, headers, url }] - unmatched URLs return 404. */
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {}, credentials: init.credentials });
    for (const [pattern, reply] of routes) {
      if (typeof pattern === 'string' ? url === pattern : pattern.test(url)) {
        const isJson = reply.json !== undefined;
        const body = isJson ? JSON.stringify(reply.json) : reply.body ?? '';
        const headers = { ...(isJson ? { 'content-type': 'application/json; charset=utf-8' } : {}), ...reply.headers };
        const response = new Response(body, { status: reply.status || 200, headers });
        // Simulates the final URL after redirects.
        Object.defineProperty(response, 'url', { value: reply.url || url });
        return response;
      }
    }
    return new Response('{"message":"Not Found"}', { status: 404, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, calls };
}

/** A github.com /tree/ JSON payload as returned to the code view. */
function treePayload(path, items, { ref = SHA, totalCount } = {}) {
  return {
    payload: {
      codeViewTreeRoute: {
        path,
        refInfo: { name: ref, currentOid: SHA, refType: ref === SHA ? 'tree' : 'branch' },
        tree: { items, totalCount: totalCount ?? items.length },
      },
    },
  };
}

test('parseGitHubUrl recognises repository pages and ignores everything else', () => {
  assert.deepEqual(GitHub.parseGitHubUrl('https://github.com/octo/repo'), { owner: 'octo', repo: 'repo', kind: 'root', rest: [] });
  assert.equal(GitHub.parseGitHubUrl('https://github.com/octo/repo.git').repo, 'repo');
  assert.deepEqual(GitHub.parseGitHubUrl('/octo/repo/tree/feature/x/src%20dir'), {
    owner: 'octo',
    repo: 'repo',
    kind: 'tree',
    rest: ['feature', 'x', 'src dir'],
  });
  assert.deepEqual(GitHub.parseGitHubUrl('https://github.com/octo/repo/blob/main/a.txt?plain=1#L3').rest, ['main', 'a.txt']);
  assert.equal(GitHub.parseGitHubUrl('https://github.com/octo/repo/issues/1').kind, 'other');
  for (const url of ['https://github.com/settings/profile', 'https://gist.github.com/octo/repo', 'https://github.com/octo', 'not a url']) {
    assert.equal(GitHub.parseGitHubUrl(url), null, url);
  }
});

test('stripRef removes the resolved ref (including slashed branch names)', () => {
  const location = { ref: 'feature/x', commit: SHA };
  assert.equal(GitHub.stripRef(['feature', 'x', 'src', 'a.js'], location), 'src/a.js');
  assert.equal(GitHub.stripRef(['feature', 'x'], location), '');
  assert.equal(GitHub.stripRef([SHA, 'docs'], location), 'docs');
  assert.equal(GitHub.stripRef(['feature', 'xy', 'src'], location), null);
});

test('resolve tries ref candidates shortest-first so branch names may contain slashes', async () => {
  const { fetchImpl, calls } = mockFetch([
    [`${API}/commits/feature%2Fx`, { body: SHA }],
    [`${API}/commits/feature`, { status: 422, json: { message: 'No commit found for SHA: feature' } }],
    [API, { json: { default_branch: 'main' } }],
  ]);
  const client = new GitHub.GitHubClient({ fetchImpl });
  const location = await client.resolve({ owner: 'octo', repo: 'repo', kind: 'tree', rest: ['feature', 'x', 'src', 'lib'] });
  assert.deepEqual(location, { owner: 'octo', repo: 'repo', ref: 'feature/x', commit: SHA, path: 'src/lib' });
  assert.equal(calls[0].headers.Accept, 'application/vnd.github.sha');
  assert.ok(!('Authorization' in calls[0].headers), 'no auth header without a token');
});

test('resolve uses the default branch on the repository home page', async () => {
  const { fetchImpl } = mockFetch([
    [API, { json: { default_branch: 'dev', private: true } }],
    [`${API}/commits/dev`, { body: `${SHA}\n` }],
  ]);
  const client = new GitHub.GitHubClient({ fetchImpl, token: 'ghp_example' });
  const location = await client.resolve({ owner: 'octo', repo: 'repo', kind: 'root', rest: [] });
  assert.deepEqual(location, { owner: 'octo', repo: 'repo', ref: 'dev', commit: SHA, path: '', isPrivate: true });
});

test('resolve reports an access problem when neither the API nor the session can see the repository', async () => {
  const { fetchImpl, calls } = mockFetch([]);
  const client = new GitHub.GitHubClient({ fetchImpl });
  await assert.rejects(
    client.resolve({ owner: 'octo', repo: 'repo', kind: 'tree', rest: ['main', 'a', 'b', 'c'] }),
    (err) => err.code === 'no-access' && /Sign in with GitHub/.test(err.message) && /sign in to github\.com/.test(err.message),
  );
  assert.deepEqual(
    calls.map((c) => c.url),
    [`${API}/commits/main`, API, `${WEB}/tree/main/a/b/c`, WEB],
  );
});

test('resolve falls back to github.com, which splits slashed refs and paths itself', async () => {
  const { fetchImpl, calls } = mockFetch([[`${WEB}/tree/feature/x/src`, { json: treePayload('src', [], { ref: 'feature/x' }) }]]);
  const client = new GitHub.GitHubClient({ fetchImpl });
  const location = await client.resolve({ owner: 'octo', repo: 'repo', kind: 'blob', rest: ['feature', 'x', 'src', 'a.js'] });
  assert.deepEqual(location, { owner: 'octo', repo: 'repo', ref: 'feature/x', commit: SHA, path: 'src/a.js', isPrivate: undefined });
  assert.equal(client.web, true);
  assert.equal(calls.at(-1).credentials, 'same-origin', 'github.com requests carry the session');
});

test('listTree lists a folder by commit:path and walks trees GitHub truncates', async () => {
  const { fetchImpl, calls } = mockFetch([
    [`${API}/git/trees/${SHA}:src/my%20dir?recursive=1`, { json: { sha: 'root', truncated: true, tree: [] } }],
    [`${API}/git/trees/root`, { json: { tree: [{ path: 'a.txt', type: 'blob' }, { path: 'sub', type: 'tree', sha: 'subsha' }] } }],
    [`${API}/git/trees/subsha`, { json: { tree: [{ path: 'b.txt', type: 'blob' }] } }],
  ]);
  const client = new GitHub.GitHubClient({ fetchImpl });
  const { entries, incomplete } = await client.listTree('octo', 'repo', SHA, 'src/my dir');
  assert.deepEqual(entries.map((e) => e.path).sort(), ['a.txt', 'sub', 'sub/b.txt']);
  assert.deepEqual(incomplete, []);
  assert.equal(calls.length, 3);
});

test('a private folder without a token is listed and downloaded through the github.com session', async () => {
  const { fetchImpl, calls } = mockFetch([
    [`${WEB}/tree/${SHA}/.maestro`, {
      json: treePayload('.maestro', [
        { name: 'flows', path: '.maestro/flows', contentType: 'directory' },
        { name: 'config.yaml', path: '.maestro/config.yaml', contentType: 'file' },
        { name: 'latest', path: '.maestro/latest', contentType: 'symlink_file' },
        { name: 'shared', path: '.maestro/shared', contentType: 'submodule' },
      ]),
    }],
    [`${WEB}/tree/${SHA}/.maestro/flows`, { json: treePayload('.maestro/flows', [{ name: 'login.yaml', path: '.maestro/flows/login.yaml', contentType: 'file' }]) }],
    [`${WEB}/raw/${SHA}/.maestro/config.yaml`, { body: 'appId: demo', url: `https://raw.githubusercontent.com/octo/repo/${SHA}/.maestro/config.yaml?token=x` }],
  ]);
  const client = new GitHub.GitHubClient({ fetchImpl });
  const { entries } = await client.listTree('octo', 'repo', SHA, '.maestro');
  assert.deepEqual(
    entries.map((e) => `${e.type}:${e.path}:${e.mode || ''}`).sort(),
    ['blob:config.yaml:100644', 'blob:flows/login.yaml:100644', 'blob:latest:120000', 'commit:shared:', 'tree:flows:'],
  );
  const file = await client.fetchFile('octo', 'repo', SHA, '.maestro/config.yaml', { sha: 'ignored' });
  assert.equal(new TextDecoder().decode(file.bytes), 'appId: demo');

  const byHost = (host) => calls.filter((c) => new URL(c.url).hostname === host);
  assert.ok(byHost('github.com').every((c) => c.credentials === 'same-origin'));
  assert.ok([...byHost('api.github.com'), ...byHost('raw.githubusercontent.com')].every((c) => c.credentials === 'omit'));
  assert.equal(byHost('api.github.com').length, 2, 'one failed listing and one repository check before falling back');
});

test('the session fallback fills folders over 1,000 entries from the file index and flags them', async () => {
  const rateLimited = { status: 403, json: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0' } };
  const { fetchImpl } = mockFetch([
    [new RegExp(`^${API}/`), rateLimited],
    [`${WEB}/tree/${SHA}/big`, { json: treePayload('big', [{ name: 'a.txt', path: 'big/a.txt', contentType: 'file' }], { totalCount: 1500 }) }],
    [`${WEB}/tree-list/${SHA}`, { json: { paths: ['big/a.txt', 'big/b.txt', 'big/nested/c.txt', 'other/d.txt'] } }],
  ]);
  const { entries, incomplete } = await new GitHub.GitHubClient({ fetchImpl }).listTree('octo', 'repo', SHA, 'big');
  assert.deepEqual(entries.map((e) => e.path).sort(), ['a.txt', 'b.txt', 'nested/c.txt']);
  assert.deepEqual(incomplete, ['big']);
});

test('the session fallback explains when GitHub asks the user to sign in again', async () => {
  const { fetchImpl } = mockFetch([
    [`${WEB}/raw/${SHA}/a.txt`, { body: '<html>Sign in</html>', url: 'https://github.com/orgs/octo/sso?return_to=%2Focto%2Frepo' }],
  ]);
  const client = new GitHub.GitHubClient({ fetchImpl });
  client.web = true;
  await assert.rejects(client.fetchFile('octo', 'repo', SHA, 'a.txt'), (err) => err.code === 'sign-in');
});

test('a missing folder in a visible repository is reported as missing, not as an access problem', async () => {
  const { fetchImpl } = mockFetch([[API, { json: { default_branch: 'main' } }]]);
  await assert.rejects(
    new GitHub.GitHubClient({ fetchImpl }).listTree('octo', 'repo', SHA, 'nope'),
    (err) => err.code === 'path-not-found' && /"nope" was not found/.test(err.message),
  );
});

test('fetchFile uses raw.githubusercontent.com and falls back to the API for private repositories', async () => {
  const rawUrl = `https://raw.githubusercontent.com/octo/repo/${SHA}/dir/a%20b.txt`;
  const publicFetch = mockFetch([[rawUrl, { body: 'public' }]]);
  const anonymous = new GitHub.GitHubClient({ fetchImpl: publicFetch.fetchImpl, token: '' });
  assert.equal(new TextDecoder().decode((await anonymous.fetchFile('octo', 'repo', SHA, 'dir/a b.txt')).bytes), 'public');
  assert.ok(!('Authorization' in publicFetch.calls[0].headers));

  const privateFetch = mockFetch([[`${API}/git/blobs/blobsha`, { body: 'private' }]]);
  const authed = new GitHub.GitHubClient({ fetchImpl: privateFetch.fetchImpl, token: 'ghp_example' });
  const first = await authed.fetchFile('octo', 'repo', SHA, 'dir/a b.txt', { sha: 'blobsha' });
  assert.equal(new TextDecoder().decode(first.bytes), 'private');
  assert.equal(privateFetch.calls[1].headers.Authorization, 'Bearer ghp_example');
  assert.equal(privateFetch.calls[1].headers.Accept, 'application/vnd.github.raw+json');

  await authed.fetchFile('octo', 'repo', SHA, 'dir/a b.txt', { sha: 'blobsha' });
  assert.equal(privateFetch.calls.length, 3, 'later files skip the raw host');
});

test('fetchFile resolves Git LFS pointers through media.githubusercontent.com', async () => {
  const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 7\n';
  const { fetchImpl } = mockFetch([
    [`https://raw.githubusercontent.com/octo/repo/${SHA}/big.bin`, { body: pointer }],
    [`https://media.githubusercontent.com/media/octo/repo/${SHA}/big.bin`, { body: 'payload' }],
  ]);
  const result = await new GitHub.GitHubClient({ fetchImpl }).fetchFile('octo', 'repo', SHA, 'big.bin');
  assert.equal(new TextDecoder().decode(result.bytes), 'payload');
  assert.equal(result.lfsPointer, false);
});

test('rate-limit responses explain how to raise the limit', async () => {
  const { fetchImpl } = mockFetch([
    [API, { status: 403, json: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' } }],
  ]);
  await assert.rejects(
    new GitHub.GitHubClient({ fetchImpl }).getRepo('octo', 'repo'),
    (err) => err.code === 'rate-limit' && /token/.test(err.message),
  );
});

test('createZip zips folders and files relative to the base path and skips submodules', async () => {
  const listed = [];
  const client = {
    async listTree(owner, repo, commit, path) {
      listed.push(path);
      return {
        entries: [
          { path: 'index.js', type: 'blob', mode: '100644', sha: 's1', size: 8 },
          { path: 'bin', type: 'tree', mode: '040000', sha: 't1' },
          { path: 'bin/cli', type: 'blob', mode: '100755', sha: 's2', size: 7 },
          { path: 'vendor/lib', type: 'commit', mode: '160000', sha: 'c1' },
        ],
        incomplete: ['vendor'],
      };
    },
    async fetchFile(owner, repo, commit, path) {
      return { bytes: encoder.encode(`content of ${path}`), lfsPointer: false };
    },
  };
  const progress = [];
  const result = await Downloader.createZip({
    client,
    location: { owner: 'octo', repo: 'repo', commit: SHA },
    items: [
      { type: 'tree', path: 'pkg/src' },
      { type: 'blob', path: 'pkg/README.md' },
    ],
    basePath: 'pkg',
    onProgress: (p) => progress.push(p),
  });

  assert.deepEqual(listed, ['pkg/src']);
  assert.equal(result.fileCount, 3);
  assert.deepEqual(result.submodules, ['pkg/src/vendor/lib']);
  assert.deepEqual(result.incompleteFolders, ['pkg/src/vendor']);
  const entries = await readZip(new Uint8Array(await result.blob.arrayBuffer()));
  assert.deepEqual(entries.map((e) => e.name), ['README.md', 'src/bin/cli', 'src/index.js']);
  assert.equal(new TextDecoder().decode(entries[1].data), 'content of pkg/src/bin/cli');
  assert.equal(entries[1].unixMode, 0o100755);
  const last = progress.filter((p) => p.phase === 'download').at(-1);
  assert.equal(last.done, last.total);
});

test('createZip honours cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  const client = {
    listTree: async () => ({ entries: [{ path: 'a.txt', type: 'blob', mode: '100644', sha: 's' }], incomplete: [] }),
    fetchFile: async () => ({ bytes: new Uint8Array(1), lfsPointer: false }),
  };
  await assert.rejects(
    Downloader.createZip({ client, location: { owner: 'o', repo: 'r', commit: SHA }, items: [{ type: 'tree', path: 'x' }], signal: controller.signal }),
    (err) => GitHub.isAbortError(err),
  );
});
