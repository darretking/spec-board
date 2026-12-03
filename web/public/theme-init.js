// Runs before the stylesheet paints: apply the stored theme and density (Settings → Appearance) so
// a dark-theme user never sees a light flash. A same-origin file, not an inline script, because
// the server's Content-Security-Policy does not allow inline scripts. Mirrors web/src/prefs.ts.
(function () {
  var root = document.documentElement;
  try {
    var t = localStorage.getItem('sb.theme');
    if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t);
    root.setAttribute('data-density', localStorage.getItem('sb.density') === 'compact' ? 'compact' : 'comfortable');
  } catch (e) {
    root.setAttribute('data-density', 'comfortable');
  }
})();
