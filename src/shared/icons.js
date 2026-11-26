/* ==========================================================================
 * Nimbus icon set  (src/shared/icons.js)
 *
 * Classic script, no modules. READ-ONLY for builders.
 *   chrome UI:       <script src="../shared/icons.js"></script>
 *   internal pages:  <script src="nimbus://shared/icons.js"></script>
 *
 * API
 *   window.NimbusIcons            { name: '<svg ...>...</svg>', ... }  (frozen)
 *   window.nimbusIcon(name, size) -> SVG string. size in CSS px, default 16.
 *                                    Unknown names return the "file" glyph's
 *                                    box with nothing in it (never throws).
 *
 * Drawing rules (keep them if you ever add a glyph)
 *   - 20 x 20 grid, 2px safe margin (live area 3..17)
 *   - stroke only: currentColor, 1.5 wide, round caps, round joins, no fill
 *   - the only filled shapes are: star-filled, the dots in "more" / "palette",
 *     and "play" stays outlined like everything else
 *   - corner radius of drawn boxes: 1.5
 *   - every icon is decorative by default (aria-hidden="true"); the control
 *     that hosts it carries the accessible name
 *
 * The logo mark ("crown and strata") is the cloud crown drawn as three arcs
 * that never close, resting on two staggered horizon lines. The same staggered
 * lines are reused for the app-menu glyph ("menu") and, sinking under a half
 * disc, for the private-window glyph ("private").
 * ========================================================================== */
(function (root) {
  'use strict';

  var HEAD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">';
  var TAIL = '</svg>';
  var DOT = ' fill="currentColor" stroke="none"';

  var CROWN = 'M5.2 11.2A3.3 3.3 0 0 1 6.9 5.6a4.9 4.9 0 0 1 9 1.6 2.6 2.6 0 0 1 .9 4';
  var GLASS = '<circle cx="9" cy="9" r="5.25"/><path d="M13 13l4 4"/>';
  var RING = '<circle cx="10" cy="10" r="7"/>';
  var SPEAKER = '<path d="M3.5 8v4h2.8L10 15V5L6.3 8z"/>';
  var LOCK_BODY = '<rect x="4.5" y="9" width="11" height="8" rx="1.5"/>';
  var STAR = 'M10 3l2.2 4.6 5 .7-3.6 3.5.9 5L10 14.4l-4.5 2.4.9-5-3.6-3.5 5-.7z';
  var FOLDER = 'M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.8 2h6A1.5 1.5 0 0 1 17 8v6.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5z';

  var G = {
    /* ---- identity ---- */
    'logo': '<path class="nimbus-logo-crown" d="' + CROWN + '"/><path class="nimbus-logo-strata" d="M3 14h10.5M7.5 17h9.5"/>',
    'private': '<path d="M5 10a5 5 0 0 1 10 0"/><path d="M2.5 10h15M5.5 13.5h9M8.5 17h3"/>',
    'menu': '<path d="M3.5 6h9M7.5 10h9M3.5 14h9"/>',

    /* ---- navigation ---- */
    'back': '<path d="M16 10H4M9 5l-5 5 5 5"/>',
    'forward': '<path d="M4 10h12M11 5l5 5-5 5"/>',
    'reload': '<path d="M16.2 12a6.5 6.5 0 1 1-1.5-6.5l1.8 2"/><path d="M16.5 3.5v4h-4"/>',
    'stop': '<path d="M5 5l10 10M15 5L5 15"/>',
    'home': '<path d="M3.5 9.5L10 4l6.5 5.5"/><path d="M5.5 8.5V16h9V8.5"/><path d="M8.5 16v-4h3v4"/>',
    'undo': '<path d="M4 8h8a4 4 0 0 1 0 8H8"/><path d="M7 5L4 8l3 3"/>',
    'external': '<path d="M11 4h5v5M16 4l-7 7"/><path d="M8 5.5H5.5A1.5 1.5 0 0 0 4 7v7.5A1.5 1.5 0 0 0 5.5 16H13a1.5 1.5 0 0 0 1.5-1.5V12"/>',
    'link': '<path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.8-2.8a3 3 0 0 0-4.2-4.2l-1 1"/><path d="M11.5 8.5a3 3 0 0 0-4.2 0l-2.8 2.8a3 3 0 0 0 4.2 4.2l1-1"/>',

    /* ---- chevrons ---- */
    'chevron-up': '<path d="M5 12.5l5-5 5 5"/>',
    'chevron-down': '<path d="M5 7.5l5 5 5-5"/>',
    'chevron-left': '<path d="M12.5 5l-5 5 5 5"/>',
    'chevron-right': '<path d="M7.5 5l5 5-5 5"/>',

    /* ---- basic actions ---- */
    'plus': '<path d="M10 4v12M4 10h12"/>',
    'minus': '<path d="M4 10h12"/>',
    'close': '<path d="M6 6l8 8M14 6l-8 8"/>',
    'check': '<path d="M4 10.5l4 4 8-9"/>',
    'more': '<circle cx="4.5" cy="10" r="1.3"' + DOT + '/><circle cx="10" cy="10" r="1.3"' + DOT + '/><circle cx="15.5" cy="10" r="1.3"' + DOT + '/>',
    'search': GLASS,
    'find': '<path d="M3 5h9M3 9h3.5M3 13h3.5"/><circle cx="12" cy="12" r="3.5"/><path d="M14.6 14.6L17 17"/>',
    'zoom-in': GLASS + '<path d="M9 6.8v4.4M6.8 9h4.4"/>',
    'zoom-out': GLASS + '<path d="M6.8 9h4.4"/>',
    'copy': '<rect x="7" y="7" width="9.5" height="9.5" rx="1.5"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2"/>',
    'trash': '<path d="M3.5 5.5h13"/><path d="M8 5.5V4a.5.5 0 0 1 .5-.5h3a.5.5 0 0 1 .5.5v1.5"/><path d="M5.5 5.5l.7 9.6a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4l.7-9.6"/><path d="M8.5 9v4.5M11.5 9v4.5"/>',
    'edit': '<path d="M13.2 3.8l3 3L7 16H4v-3z"/><path d="M11.5 5.5l3 3"/>',
    'pin': '<path d="M7.5 3.5h5l-.7 5 2.7 2.5v1h-9v-1l2.7-2.5z"/><path d="M10 12v5"/>',
    'print': '<path d="M6 7V3.5h8V7"/><path d="M6 14H4.5A1.5 1.5 0 0 1 3 12.5v-4A1.5 1.5 0 0 1 4.5 7h11A1.5 1.5 0 0 1 17 8.5v4a1.5 1.5 0 0 1-1.5 1.5H14"/><path d="M6 11.5h8v5H6z"/>',
    'code': '<path d="M7 6l-4 4 4 4M13 6l4 4-4 4"/><path d="M11.2 4.5l-2.4 11"/>',
    'fullscreen': '<path d="M3.5 7.5v-4h4M12.5 3.5h4v4M16.5 12.5v4h-4M7.5 16.5h-4v-4"/>',
    'fullscreen-exit': '<path d="M7.5 3.5v4h-4M16.5 7.5h-4v-4M12.5 16.5v-4h4M3.5 12.5h4v4"/>',

    /* ---- security and status ---- */
    'lock': LOCK_BODY + '<path d="M7 9V6.5a3 3 0 0 1 6 0V9"/>',
    'lock-open': LOCK_BODY + '<path d="M7 9V6.5a3 3 0 0 1 5.8-1"/>',
    'warning': '<path d="M10 3.5l7 12.5H3z"/><path d="M10 8.5v3.5M10 14.1v.1"/>',
    'alert': RING + '<path d="M10 6.5v4M10 13.4v.1"/>',
    'info': RING + '<path d="M10 9.2v4.3M10 6.5v.1"/>',
    'shield': '<path d="M10 3l6 2.2v4.3c0 3.6-2.4 6.3-6 7.5-3.6-1.2-6-3.9-6-7.5V5.2z"/>',
    'offline': '<path d="' + CROWN + '"/><path d="M3 14h4M4 3.5l12 13.5"/>',
    'spinner': '<path d="M10 3a7 7 0 1 0 7 7"/>',

    /* ---- bookmarks, history, downloads ---- */
    'star': '<path d="' + STAR + '"/>',
    'star-filled': '<path d="' + STAR + '" fill="currentColor"/>',
    'bookmark': '<path d="M6 3.5h8a1 1 0 0 1 1 1V17l-5-3.5L5 17V4.5a1 1 0 0 1 1-1z"/>',
    'folder': '<path d="' + FOLDER + '"/>',
    'folder-open': '<path d="M3 15l2.2-5.5h12.3L15.3 16H4.2A1.2 1.2 0 0 1 3 14.8V6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.8 2H14A1.5 1.5 0 0 1 15.5 8v1.5"/>',
    'folder-plus': '<path d="' + FOLDER + '"/><path d="M10 9.5v4M8 11.5h4"/>',
    'history': '<path d="M3.8 12a6.5 6.5 0 1 0 1.5-6.5l-1.8 2"/><path d="M3.5 3.5v4h4"/><path d="M10 6.5V10l2.5 1.5"/>',
    'clock': RING + '<path d="M10 6v4l2.8 1.7"/>',
    'download': '<path d="M10 3.5v9M6 9l4 4 4-4"/><path d="M4 16.5h12"/>',
    'file': '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3h4.8L15 6.7v8.8a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 5 15.5z"/><path d="M11 3.2V7h3.8"/>',
    'image': '<rect x="3" y="4" width="14" height="12" rx="1.5"/><circle cx="7.2" cy="8" r="1.3"/><path d="M3.5 14l3.8-3.5 3 2.5 2.7-2.3 3.5 3.3"/>',
    'pause': '<path d="M7 4.5v11M13 4.5v11"/>',
    'play': '<path d="M6.5 4.5v11l9-5.5z"/>',

    /* ---- tabs and windows ---- */
    'tab': '<path d="M3 15.5V7a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 11 7v1.5h4.5A1.5 1.5 0 0 1 17 10v5.5"/><path d="M2.5 15.5h15"/>',
    'window': '<rect x="3" y="4" width="14" height="12" rx="1.5"/><path d="M3 7.5h14"/>',
    'volume': SPEAKER + '<path d="M12.8 7.8a3.2 3.2 0 0 1 0 4.4M14.9 5.6a6.2 6.2 0 0 1 0 8.8"/>',
    'volume-off': SPEAKER + '<path d="M13 8l4 4M17 8l-4 4"/>',
    'globe': RING + '<path d="M3 10h14"/><path d="M10 3c2 2 3 4.4 3 7s-1 5-3 7c-2-2-3-4.4-3-7s1-5 3-7z"/>',

    /* ---- permissions ---- */
    'camera': '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h1.7l1.2-1.8h5.2L13.8 6h1.7A1.5 1.5 0 0 1 17 7.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5z"/><circle cx="10" cy="10.8" r="2.8"/>',
    'mic': '<rect x="7.5" y="3" width="5" height="8.5" rx="2.5"/><path d="M4.5 10a5.5 5.5 0 0 0 11 0M10 15.5v2"/>',
    'location': '<path d="M10 17.5s5.5-4.9 5.5-9a5.5 5.5 0 0 0-11 0c0 4.1 5.5 9 5.5 9z"/><circle cx="10" cy="8.5" r="2"/>',
    'bell': '<path d="M5 13.5V9a5 5 0 0 1 10 0v4.5l1.5 1.5h-13z"/><path d="M8.5 17a1.6 1.6 0 0 0 3 0"/>',

    /* ---- settings ---- */
    'settings': '<path d="M3 6.5h6M13 6.5h4M3 13.5h2M9 13.5h8"/><circle cx="11" cy="6.5" r="2"/><circle cx="7" cy="13.5" r="2"/>',
    'palette': '<path d="M10 3a7 7 0 1 0 0 14c1.1 0 1.8-.8 1.8-1.7 0-1.3-1-1.5-1-2.6 0-.8.7-1.4 1.6-1.4H14a3 3 0 0 0 3-3C17 5.5 13.9 3 10 3z"/><circle cx="6.8" cy="9.6" r="1"' + DOT + '/><circle cx="8.6" cy="6.6" r="1"' + DOT + '/><circle cx="12" cy="6.3" r="1"' + DOT + '/>',
    'grid': '<rect x="3.5" y="3.5" width="5.5" height="5.5" rx="1.2"/><rect x="11" y="3.5" width="5.5" height="5.5" rx="1.2"/><rect x="3.5" y="11" width="5.5" height="5.5" rx="1.2"/><rect x="11" y="11" width="5.5" height="5.5" rx="1.2"/>',
    'sun': '<circle cx="10" cy="10" r="3.2"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4"/>',
    'moon': '<path d="M16.6 11.3A6.8 6.8 0 1 1 8.7 3.4a6 6 0 0 0 7.9 7.9z"/>',
    'power': '<path d="M10 3v6"/><path d="M6 5.6a6 6 0 1 0 8 0"/>',

    /* ---- profiles, passwords, extensions ---- */
    'profile': '<circle cx="10" cy="7" r="3"/><path d="M4 16.5a6 6 0 0 1 12 0"/>',
    'briefcase': '<rect x="3" y="6.5" width="14" height="9.5" rx="1.5"/><path d="M7.5 6.5V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.5M3 11h14"/>',
    'heart': '<path d="M10 16.5S3.5 12.6 3.5 8a3.4 3.4 0 0 1 6.5-1.4A3.4 3.4 0 0 1 16.5 8c0 4.6-6.5 8.5-6.5 8.5z"/>',
    'key': '<circle cx="7" cy="13" r="3.5"/><path d="M9.5 10.5l7-7M14 6l2.5 2.5M11.8 8.2l1.7 1.7"/>',
    'eye': '<path d="M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z"/><circle cx="10" cy="10" r="2.2"/>',
    'eye-off': '<path d="M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z"/><circle cx="10" cy="10" r="2.2"/><path d="M4 3.5l12 13"/>',
    'sparkle': '<path d="M10 3.5l1.6 4.9 4.9 1.6-4.9 1.6L10 16.5l-1.6-4.9L3.5 10l4.9-1.6z"/>',
    'upload': '<path d="M10 12.5v-9M6 7l4-4 4 4"/><path d="M4 16.5h12"/>',
    'extension': '<rect x="3" y="8" width="9" height="9" rx="1.5"/><rect x="12.5" y="3" width="4.5" height="4.5" rx="1.2"/><path d="M12 5.2H9.5a1.5 1.5 0 0 0-1.5 1.5V8"/>'
  };

  var icons = {};
  Object.keys(G).forEach(function (name) {
    icons[name] = HEAD + G[name] + TAIL;
  });
  if (Object.freeze) Object.freeze(icons);

  function nimbusIcon(name, size) {
    var svg = Object.prototype.hasOwnProperty.call(icons, name) ? icons[name] : HEAD + TAIL;
    var s = Number(size);
    if (!s || s === 16) return svg;
    return svg.replace('width="16" height="16"', 'width="' + s + '" height="' + s + '"');
  }

  root.NimbusIcons = icons;
  root.nimbusIcon = nimbusIcon;
})(typeof window !== 'undefined' ? window : this);
