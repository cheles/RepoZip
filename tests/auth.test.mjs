import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Auth = require('../src/auth.js');

/** replies: [urlOrRegExp, reply | reply[]]; arrays are consumed one response per call. */
function mockFetch(replies) {
  const calls = [];
  const queues = replies.map(([pattern, reply]) => [pattern, Array.isArray(reply) ? [...reply] : reply]);
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: Object.fromEntries(new URLSearchParams(init.body || '')) });
    for (const [pattern, reply] of queues) {
      if (typeof pattern === 'string' ? url !== pattern : !pattern.test(url)) continue;
      const next = Array.isArray(reply) ? reply.shift() : reply;
      if (next instanceof Error) throw next;
      return new Response(JSON.stringify(next.json), { status: next.status || 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{"error":"Not Found"}', { status: 404 });
  };
  return { fetchImpl, calls };
}

test('requestDeviceCode posts the client ID and scope and returns the user code', async () => {
  const { fetchImpl, calls } = mockFetch([
    [Auth.DEVICE_CODE_URL, { json: { device_code: 'dev', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 } }],
  ]);
  const flow = await Auth.requestDeviceCode({ clientId: 'Ov23liExample', scope: 'repo', fetchImpl });
  assert.equal(flow.userCode, 'ABCD-1234');
  assert.equal(flow.deviceCode, 'dev');
  assert.equal(flow.interval, 5);
  assert.ok(flow.expiresAt > Date.now() + 890_000);
  assert.deepEqual(calls[0].body, { client_id: 'Ov23liExample', scope: 'repo' });
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.headers.Accept, 'application/json');
});

test('requestDeviceCode explains a missing, unknown or misconfigured OAuth App', async () => {
  await assert.rejects(Auth.requestDeviceCode({ clientId: '' }), (err) => err.code === 'no-client-id');
  const unknown = mockFetch([]);
  await assert.rejects(
    Auth.requestDeviceCode({ clientId: 'bogus', fetchImpl: unknown.fetchImpl }),
    (err) => err.code === 'incorrect_client_credentials' && /Client ID/.test(err.message),
  );
  const disabled = mockFetch([[Auth.DEVICE_CODE_URL, { status: 400, json: { error: 'device_flow_disabled' } }]]);
  await assert.rejects(
    Auth.requestDeviceCode({ clientId: 'x', fetchImpl: disabled.fetchImpl }),
    (err) => err.code === 'device_flow_disabled' && /Enable Device Flow/.test(err.message),
  );
});

test('pollForToken waits while pending, backs off on slow_down, survives network blips and returns the token', async () => {
  const waits = [];
  let polls = 0;
  const { fetchImpl, calls } = mockFetch([
    [Auth.TOKEN_URL, [
      { json: { error: 'authorization_pending' } },
      { json: { error: 'slow_down', interval: 10 } },
      new TypeError('Failed to fetch'),
      { json: { access_token: 'gho_example', token_type: 'bearer', scope: 'repo' } },
    ]],
  ]);
  const result = await Auth.pollForToken({
    clientId: 'client',
    deviceCode: 'dev',
    interval: 5,
    expiresAt: Date.now() + 60_000,
    fetchImpl,
    wait: async (ms) => waits.push(ms),
    onPoll: () => polls++,
  });
  assert.deepEqual(result, { token: 'gho_example', scope: 'repo' });
  assert.deepEqual(waits, [5000, 5000, 10000, 10000]);
  assert.equal(polls, 4);
  assert.deepEqual(calls[0].body, {
    client_id: 'client',
    device_code: 'dev',
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
});

test('pollForToken stops when the user denies access, the code expires or sign-in is cancelled', async () => {
  const denied = mockFetch([[Auth.TOKEN_URL, { json: { error: 'access_denied' } }]]);
  await assert.rejects(
    Auth.pollForToken({ clientId: 'c', deviceCode: 'd', expiresAt: Date.now() + 60_000, fetchImpl: denied.fetchImpl, wait: async () => {} }),
    (err) => err.code === 'access_denied',
  );
  await assert.rejects(
    Auth.pollForToken({ clientId: 'c', deviceCode: 'd', expiresAt: Date.now() - 1, fetchImpl: denied.fetchImpl, wait: async () => {} }),
    (err) => err.code === 'expired_token',
  );
  const controller = new AbortController();
  const pending = Auth.pollForToken({ clientId: 'c', deviceCode: 'd', interval: 60, expiresAt: Date.now() + 120_000, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (err) => err.name === 'AbortError');
});

test('fetchLogin returns the GitHub login and reports rejected tokens', async () => {
  const ok = mockFetch([[Auth.USER_URL, { json: { login: 'octocat' } }]]);
  assert.equal(await Auth.fetchLogin('gho_example', ok.fetchImpl), 'octocat');
  assert.equal(ok.calls[0].init.headers.Authorization, 'Bearer gho_example');
  const rejected = mockFetch([[Auth.USER_URL, { status: 401, json: { message: 'Bad credentials' } }]]);
  await assert.rejects(Auth.fetchLogin('bad', rejected.fetchImpl), (err) => err.code === 'bad-token');
});
