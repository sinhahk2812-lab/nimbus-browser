/* Runs synchronously in <head>: theme attributes are on <html> before first paint (3.1, 6.10). */
(function () {
  'use strict';
  var nimbus = window.nimbus || {};
  var boot = nimbus.bootstrap || {};
  var win = nimbus.win || {};
  var root = document.documentElement;

  var THEMES = ['system', 'light', 'dark'];
  var ACCENTS = ['rain', 'sky', 'storm', 'dawn', 'ember', 'moss'];
  var DENSITIES = ['comfortable', 'compact'];

  var NB = (window.NB = {
    api: nimbus,
    settings: boot.settings || {},
    isPrivate: boot.isPrivate != null ? !!boot.isPrivate : !!win.isPrivate,
    platform: boot.platform || win.platform || 'linux',
    partition: boot.partition || ''
  });
  if (!NB.partition) NB.partition = NB.isPrivate ? 'nimbus-private-1' : 'persist:nimbus';
  NB.isMac = NB.platform === 'darwin';
  /* The profile this window belongs to (kept current by js/profiles.js). */
  NB.profile = boot.profile || { id: 'default', name: 'Personal', accent: 'rain', glyph: 'initial' };
  NB.profileCount = boot.profileCount > 0 ? boot.profileCount : 1;

  function pick(value, allowed) {
    return allowed.indexOf(value) >= 0 ? value : allowed[0];
  }

  NB.applyThemeAttributes = function (settings) {
    var s = settings || {};
    root.setAttribute('data-theme', pick(s.theme, THEMES));
    root.setAttribute('data-accent', pick(s.accent, ACCENTS));
    root.setAttribute('data-density', pick(s.density, DENSITIES));
    root.setAttribute('data-platform', NB.platform);
    if (NB.isPrivate) root.setAttribute('data-private', 'true');
    else root.removeAttribute('data-private');
  };

  NB.applyThemeAttributes(NB.settings);
})();
