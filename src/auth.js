/*
 * RepoZip - "Sign in with GitHub" using the OAuth device flow.
 * https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow
 *
 * The device flow needs no client secret, which makes it suitable for a browser
 * extension. These endpoints don't support CORS, so they are called from the
 * service worker, which may reach github.com through its host permission.
 */
(function (root) {
  'use strict';

  const DEVICE_CODE_URL = 'https://github.com/login/device/code';
  const TOKEN_URL = 'https://github.com/login/oauth/access_token';
  const USER_URL = 'https://api.github.com/user';
  const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
  const DEFAULT_INTERVAL_SECONDS = 5;
  const DEFAULT_EXPIRY_SECONDS = 900;

  const MESSAGES = {
    'no-client-id': "Sign in with GitHub isn't set up yet. Add an OAuth App Client ID under Advanced.",
    incorrect_client_credentials: "GitHub doesn't recognise the OAuth App Client ID. Check it under Advanced.",
    device_flow_disabled: 'Device Flow is turned off for this OAuth App. Turn on "Enable Device Flow" in the app settings on GitHub.',
    expired_token: 'The sign-in code expired. Start again.',
    access_denied: 'Sign-in was cancelled on GitHub.',
    incorrect_device_code: 'GitHub rejected the sign-in code. Start again.',
    unsupported_grant_type: 'GitHub rejected the sign-in request. Start again.',
  };

  class AuthError extends Error {
    constructor(code, message = MESSAGES[code]) {
      super(message || `GitHub sign-in failed (${code}).`);
      this.name = 'AuthError';
      this.code = code;
    }
  }

  function abortError() {
    return new DOMException('Sign-in was cancelled.', 'AbortError');
  }

  function defaultFetch(...args) {
    return fetch(...args);
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function postForm(fetchImpl, url, params, signal) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        credentials: 'omit',
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw abortError();
      throw new AuthError('network', `Couldn't reach GitHub (${err.message || err}).`);
    }
    // GitHub answers 404 {"error":"Not Found"} for an unknown client ID.
    if (response.status === 404) throw new AuthError('incorrect_client_credentials');
    let data = null;
    try {
      data = await response.json();
    } catch {
      // Handled below.
    }
    if (data && typeof data.error === 'string') return data;
    if (!response.ok || !data) {
      throw new AuthError(response.status >= 500 ? 'server' : 'http', `GitHub sign-in failed (HTTP ${response.status}).`);
    }
    return data;
  }

  function errorFor(data) {
    return new AuthError(data.error, MESSAGES[data.error] || data.error_description || undefined);
  }

  /** Step 1: asks GitHub for a user code. Resolves to { deviceCode, userCode, verificationUri, expiresAt, interval }. */
  async function requestDeviceCode({ clientId, scope = '', fetchImpl = defaultFetch, signal } = {}) {
    if (!clientId) throw new AuthError('no-client-id');
    const data = await postForm(fetchImpl, DEVICE_CODE_URL, { client_id: clientId, scope }, signal);
    if (data.error) throw errorFor(data);
    if (typeof data.device_code !== 'string' || typeof data.user_code !== 'string') {
      throw new AuthError('http', 'GitHub returned an unexpected sign-in response.');
    }
    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: /^https:\/\/github\.com\//.test(data.verification_uri) ? data.verification_uri : 'https://github.com/login/device',
      expiresAt: Date.now() + (Number(data.expires_in) || DEFAULT_EXPIRY_SECONDS) * 1000,
      interval: Math.max(1, Number(data.interval) || DEFAULT_INTERVAL_SECONDS),
    };
  }

  /** Step 2: polls until the user approves the code on GitHub. Resolves to { token, scope }. */
  async function pollForToken({
    clientId,
    deviceCode,
    interval = DEFAULT_INTERVAL_SECONDS,
    expiresAt,
    fetchImpl = defaultFetch,
    wait = sleep,
    signal,
    onPoll,
  }) {
    let seconds = interval;
    for (;;) {
      await wait(seconds * 1000, signal);
      if (signal?.aborted) throw abortError();
      if (Date.now() >= expiresAt) throw new AuthError('expired_token');
      await onPoll?.();
      let data;
      try {
        data = await postForm(fetchImpl, TOKEN_URL, { client_id: clientId, device_code: deviceCode, grant_type: DEVICE_GRANT }, signal);
      } catch (err) {
        // Network blips and GitHub hiccups shouldn't end the sign-in; the code stays valid until it expires.
        if (err instanceof AuthError && (err.code === 'network' || err.code === 'server')) continue;
        throw err;
      }
      if (typeof data.access_token === 'string' && data.access_token) {
        return { token: data.access_token, scope: typeof data.scope === 'string' ? data.scope : '' };
      }
      if (data.error === 'authorization_pending') continue;
      if (data.error === 'slow_down') {
        seconds = Math.max(seconds + 5, Number(data.interval) || 0);
        continue;
      }
      throw errorFor(data);
    }
  }

  /** Returns the GitHub login for a token, or null if GitHub doesn't say. */
  async function fetchLogin(token, fetchImpl = defaultFetch) {
    const response = await fetchImpl(USER_URL, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
      credentials: 'omit',
    });
    if (response.status === 401) throw new AuthError('bad-token', 'GitHub rejected this token (it may be expired or revoked).');
    if (!response.ok) return null;
    const data = await response.json();
    return typeof data?.login === 'string' ? data.login : null;
  }

  const api = { requestDeviceCode, pollForToken, fetchLogin, sleep, AuthError, DEVICE_CODE_URL, TOKEN_URL, USER_URL };
  root.RepoZip = Object.assign(root.RepoZip || {}, { Auth: api });
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
