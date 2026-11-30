/*
 * RepoZip - build-time configuration.
 */
(function (root) {
  'use strict';

  const config = Object.freeze({
    // Client ID of the GitHub OAuth App (or GitHub App) behind "Sign in with GitHub".
    // Register one with "Enable Device Flow" ticked (see README > Sign in with GitHub) and paste
    // its Client ID here before packaging. Users can also set one under Advanced in the popup.
    // A client ID is public by design; never put a client secret in the extension.
    oauthClientId: '',
    // OAuth Apps need "repo" to read private repositories. GitHub Apps ignore scopes and use
    // the app's own permissions instead (Contents: read-only is enough).
    oauthScope: 'repo',
  });

  root.RepoZip = Object.assign(root.RepoZip || {}, { Config: config });
  if (typeof module === 'object' && module.exports) module.exports = config;
})(typeof globalThis !== 'undefined' ? globalThis : this);
