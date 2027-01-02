// Apple's menu for the right mouse button belongs to a browser: reload, open in a new window, save the picture. It stays
// where somebody writes or has selected text. This runs in every page that the app shows, also in its own.
(() => {
  'use strict';
  const written = 'textarea, input:not([type=button], [type=submit], [type=checkbox], [type=radio], [type=range], [type=file])';
  const aboutText = (at) =>
    at instanceof Element &&
    (at.matches(written) || at.isContentEditable || (String(getSelection()) !== '' && !at.closest('a[href], img, video')));
  window.addEventListener('contextmenu', (e) => aboutText(e.target) || e.preventDefault(), true);
})();
