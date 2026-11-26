/* ==========================================================================
 * Nimbus internal pages: synchronous boot  (nimbus://common/boot.js)
 *
 * Loaded in <head> of every internal page, before first paint. Copies the
 * theme, accent, density and private flags from nimbusPage.bootstrap onto
 * <html> so tokens.css resolves to the right palette immediately. Tolerates a
 * missing window.nimbusPage (the page then keeps the defaults).
 * ========================================================================== */
(function () {
  'use strict';

  var THEMES = ['system', 'light', 'dark'];
  var ACCENTS = ['rain', 'sky', 'storm', 'dawn', 'ember', 'moss'];
  var DENSITIES = ['comfortable', 'compact'];

  function pick(value, allowed) {
    return allowed.indexOf(value) !== -1 ? value : allowed[0];
  }

  /** Apply settings to <html>. `isPrivate` is optional; when omitted the flag is left as is. */
  function apply(settings, isPrivate) {
    var root = document.documentElement;
    var s = settings || {};
    root.setAttribute('data-theme', pick(s.theme, THEMES));
    root.setAttribute('data-accent', pick(s.accent, ACCENTS));
    root.setAttribute('data-density', pick(s.density, DENSITIES));
    if (isPrivate === true) root.setAttribute('data-private', 'true');
    else if (isPrivate === false) root.removeAttribute('data-private');
  }

  var page = null;
  try {
    page = window.nimbusPage || null;
  } catch (err) {
    page = null;
  }
  var bootstrap = (page && page.bootstrap) || null;
  var isPrivate = !!(page && (page.isPrivate || (bootstrap && bootstrap.isPrivate)));

  apply(bootstrap && bootstrap.settings, isPrivate);
  // The stand-alone Profiles window has its own layout from the first paint.
  if (bootstrap && bootstrap.picker) document.documentElement.setAttribute('data-mode', 'picker');

  window.NimbusBoot = { apply: apply, accents: ACCENTS.slice() };
})();
