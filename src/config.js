/*
 * RepoZip - build-time configuration.
 */
(function (root) {
  'use strict';

  const config = Object.freeze({
    // Client ID of the GitHub OAuth App (or GitHub App) behind "Sign in with GitHub".
    // Registered with "Enable Device Flow" ticked (see README > Sign in with GitHub). Users can
    // override it under Advanced in the popup.
    // A client ID is public by design; never put a client secret in the extension.
    oauthClientId: 'Ov23linUNJ04M0Bwu3KA',
    // OAuth Apps need "repo" to read private repositories. GitHub Apps ignore scopes and use
    // the app's own permissions instead (Contents: read-only is enough).
    oauthScope: 'repo',
  });

  root.RepoZip = Object.assign(root.RepoZip || {}, { Config: config });
  if (typeof module === 'object' && module.exports) module.exports = config;
})(typeof globalThis !== 'undefined' ? globalThis : this);
