// Applies the saved theme before the popup paints, so a forced Light or Dark theme doesn't flash.
// popup.js keeps this cached copy in sync with chrome.storage.
'use strict';

try {
  const theme = localStorage.getItem('repozip-theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch {
  // Storage can be unavailable; the browser/system theme is used then.
}
