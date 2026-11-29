/* Nimbus new tab page (nimbus://newtab/) — DESIGN_SPEC 9.3 */
(function () {
  'use strict';

  var kit = window.PageKit;
  var api = kit.api;
  var el = kit.el;

  var MAX_TILES = 8;
  var PREFS_KEY = 'nimbus.newtab.prefs';

  var $ = function (id) { return document.getElementById(id); };
  var searchForm = $('nt-search');
  var searchInput = $('nt-search-input');

  /* ------------------------------------------------------------- search */

  searchForm.addEventListener('submit', function (event) {
    event.preventDefault();
    var resolved = kit.resolveInput(searchInput.value);
    if (!resolved) return;
    kit.openUrl(resolved.url);
  });

  /* ------------------------------------------------------ private window */

  if (kit.isPrivate) {
    document.title = 'Private tab';
    $('nt-title').hidden = true;
    $('nt-private').hidden = false;
    searchInput.placeholder = 'Search privately';
    searchInput.setAttribute('aria-label', 'Search privately');
    return;
  }

  /* --------------------------------------------------------------- prefs */

  function loadPrefs() {
    var prefs = { clock: true, shortcuts: true, bookmarks: true };
    try {
      var stored = JSON.parse(window.localStorage.getItem(PREFS_KEY) || 'null');
      if (stored && typeof stored === 'object') {
        Object.keys(prefs).forEach(function (key) {
          if (typeof stored[key] === 'boolean') prefs[key] = stored[key];
        });
      }
    } catch (err) {
      /* storage unavailable: keep the defaults */
    }
    return prefs;
  }

  function savePrefs() {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (err) {
      /* storage unavailable: the choice lasts for this page only */
    }
  }

  var prefs = loadPrefs();

  /* ------------------------------------------------- clock and greeting */

  var clockSection = $('nt-clock');
  var timeNode = $('nt-time');
  var greetingNode = $('nt-greeting');
  var clockTimer = 0;

  function greetingFor(hour) {
    if (hour >= 5 && hour <= 11) return 'Good morning';
    if (hour >= 12 && hour <= 17) return 'Good afternoon';
    return 'Good evening';
  }

  function paintClock() {
    var nowDate = new Date();
    timeNode.textContent = kit.formatClock(nowDate);
    timeNode.setAttribute('datetime', nowDate.toISOString());
    greetingNode.textContent = greetingFor(nowDate.getHours()) + ' · ' +
      nowDate.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
  }

  function scheduleClock() {
    clearTimeout(clockTimer);
    if (!prefs.clock) return;
    paintClock();
    clockTimer = setTimeout(scheduleClock, 60000 - (Date.now() % 60000) + 40);
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) scheduleClock();
  });

  /* ----------------------------------------------------------- shortcuts */

  var shortcutsSection = $('nt-shortcuts');
  var tilesNode = $('nt-tiles');
  var firstRunNode = $('nt-first-run');
  var stored = [];        // the saved array: { id, url, title, favicon, kind }
  var topSites = [];
  var shortcutsLoaded = false;

  function newId() {
    return 's' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
  }

  function sanitise(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(function (item) {
      return item && typeof item.url === 'string' && item.url && (item.kind === 'pinned' || item.kind === 'hidden');
    }).map(function (item) {
      return {
        id: typeof item.id === 'string' && item.id ? item.id : newId(),
        url: item.url,
        title: typeof item.title === 'string' ? item.title : '',
        favicon: typeof item.favicon === 'string' ? item.favicon : '',
        kind: item.kind
      };
    });
  }

  function persist() {
    return Promise.resolve()
      .then(function () { return api.shortcuts.save(stored); })
      .catch(function () { kit.toast('Couldn\'t save your shortcuts'); });
  }

  /** Pinned items in stored order, then top sites not pinned or hidden, up to 8. */
  function visibleTiles() {
    var taken = {};
    var tiles = [];
    stored.forEach(function (item) {
      var key = kit.normalizeUrl(item.url);
      if (item.kind === 'pinned' && !taken[key] && tiles.length < MAX_TILES) {
        tiles.push({ id: item.id, url: item.url, title: item.title, favicon: item.favicon, pinned: true });
      }
      taken[key] = true;
    });
    topSites.forEach(function (site) {
      if (tiles.length >= MAX_TILES || !site || !site.url) return;
      var key = kit.normalizeUrl(site.url);
      if (taken[key]) return;
      taken[key] = true;
      tiles.push({ id: null, url: site.url, title: site.title || '', favicon: site.favicon || '', pinned: false });
    });
    return tiles;
  }

  function titleOf(tile) {
    return tile.title || kit.hostOf(tile.url) || kit.cleanUrl(tile.url);
  }

  function letterPlate(plate, tile) {
    kit.clear(plate);
    var source = kit.hostOf(tile.url) || tile.title || '?';
    plate.setAttribute('data-letter', 'true');
    plate.textContent = source.charAt(0).toUpperCase();
  }

  function buildPlate(tile) {
    var plate = el('span', { class: 'nt-plate', 'aria-hidden': 'true' });
    if (!kit.safeImageUrl(tile.favicon)) {
      letterPlate(plate, tile);
      return plate;
    }
    var img = el('img', { alt: '', width: 24, height: 24, decoding: 'async' });
    img.addEventListener('error', function () { letterPlate(plate, tile); }, { once: true });
    plate.appendChild(img);
    /* the icon comes from main as a data: URL; the page never loads the site's address */
    kit.faviconSource(tile.favicon, function (usable) {
      if (usable) img.src = usable;
      else letterPlate(plate, tile);
    });
    return plate;
  }

  function focusTile(key, preferMenu) {
    var nodes = tilesNode.querySelectorAll('.nt-tile');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute('data-key') === key) {
        var target = (preferMenu && nodes[i].querySelector('.nt-tile-more')) || nodes[i].querySelector('.nt-tile-link');
        if (target) target.focus();
        return true;
      }
    }
    return false;
  }

  function focusTileAt(index) {
    var links = tilesNode.querySelectorAll('.nt-tile-link');
    if (!links.length) return;
    links[Math.min(index, links.length - 1)].focus();
  }

  function renderTiles() {
    if (!shortcutsLoaded) return;
    var tiles = visibleTiles();
    var pinnedCount = tiles.filter(function (tile) { return tile.pinned; }).length;
    kit.clear(tilesNode);

    tiles.forEach(function (tile, index) {
      var title = titleOf(tile);
      var anchor = el('a', { class: 'nt-tile-link', title: title }, [
        buildPlate(tile),
        el('span', { class: 'nt-tile-title', text: title })
      ]);
      kit.link(anchor, tile.url);
      var more = el('button', {
        class: 'icon-btn icon-btn-sm nt-tile-more', type: 'button',
        'aria-label': 'Options for ' + title, title: 'Options for ' + title,
        'aria-haspopup': 'menu', 'aria-expanded': 'false'
      }, kit.icon('more'));
      more.addEventListener('click', function () {
        openTileMenu(more, tile, index, pinnedCount);
      });
      tilesNode.appendChild(el('li', { class: 'nt-tile', 'data-key': kit.normalizeUrl(tile.url) }, [
        anchor,
        tile.pinned ? kit.icon('pin', 12, 'nt-tile-pin') : null,
        more
      ]));
    });

    if (tiles.length < MAX_TILES) {
      var add = el('button', { class: 'nt-tile-link', type: 'button', id: 'nt-add' }, [
        el('span', { class: 'nt-plate', 'data-add': 'true', 'aria-hidden': 'true' }, kit.icon('plus', 20)),
        el('span', { class: 'nt-tile-title', text: 'Add shortcut' })
      ]);
      add.addEventListener('click', function () { editDialog(null); });
      tilesNode.appendChild(el('li', { class: 'nt-tile', 'data-key': '' }, add));
    }

    firstRunNode.hidden = tiles.length > 0;
    shortcutsSection.hidden = !prefs.shortcuts;
  }

  function openTileMenu(anchor, tile, index, pinnedCount) {
    var key = kit.normalizeUrl(tile.url);
    var items = [];
    if (tile.pinned) {
      items.push({ label: 'Unpin', icon: 'pin', onSelect: function () {
        stored = stored.filter(function (item) { return item.id !== tile.id; });
        persist();
        renderTiles();
        if (!focusTile(key, true)) focusTileAt(index);
      } });
    } else {
      items.push({ label: 'Pin', icon: 'pin', onSelect: function () {
        stored.push({ id: newId(), url: tile.url, title: tile.title, favicon: tile.favicon, kind: 'pinned' });
        persist();
        renderTiles();
        focusTile(key, true);
      } });
    }
    items.push({ label: 'Edit…', icon: 'edit', onSelect: function () { editDialog(tile); } });
    if (tile.pinned && pinnedCount > 1) {
      items.push({ label: 'Move left', icon: 'chevron-left', disabled: index === 0, onSelect: function () { movePinned(tile, -1); } });
      items.push({ label: 'Move right', icon: 'chevron-right', disabled: index >= pinnedCount - 1, onSelect: function () { movePinned(tile, 1); } });
    }
    items.push({ label: 'Remove', icon: 'trash', onSelect: function () { removeTile(tile, index); } });
    kit.menu(anchor, items, { align: 'right' });
  }

  function movePinned(tile, delta) {
    var pinned = stored.filter(function (item) { return item.kind === 'pinned'; });
    var others = stored.filter(function (item) { return item.kind !== 'pinned'; });
    var from = -1;
    pinned.forEach(function (item, i) { if (item.id === tile.id) from = i; });
    var to = from + delta;
    if (from === -1 || to < 0 || to >= pinned.length) return;
    var moved = pinned.splice(from, 1)[0];
    pinned.splice(to, 0, moved);
    stored = pinned.concat(others);
    persist();
    renderTiles();
    focusTile(kit.normalizeUrl(tile.url), true);
  }

  function removeTile(tile, index) {
    var before = stored.slice();
    if (tile.pinned) {
      stored = stored.filter(function (item) { return item.id !== tile.id; });
    } else {
      stored.push({ id: newId(), url: tile.url, title: tile.title, favicon: tile.favicon, kind: 'hidden' });
    }
    persist();
    renderTiles();
    focusTileAt(index);
    kit.toast('Shortcut removed', {
      action: {
        label: 'Undo',
        run: function () {
          stored = before;
          persist();
          renderTiles();
          focusTile(kit.normalizeUrl(tile.url), false);
        }
      }
    });
  }

  /** "Add shortcut" (tile === null) or "Edit shortcut". */
  function editDialog(tile) {
    kit.dialog({
      title: tile ? 'Edit shortcut' : 'Add shortcut',
      confirmLabel: 'Save',
      fields: [
        { name: 'title', label: 'Name', value: tile ? titleOf(tile) : '', spellcheck: true },
        {
          name: 'url', label: 'Address', value: tile ? tile.url : '', placeholder: 'example.com',
          validate: function (value) {
            var resolved = kit.resolveInput(value);
            return resolved && resolved.kind === 'url' && kit.isOpenable(resolved.url) ? '' : 'Enter a valid address, like example.com.';
          }
        }
      ]
    }).then(function (values) {
      if (!values) return;
      var url = kit.resolveInput(values.url).url;
      var key = kit.normalizeUrl(url);
      var title = values.title || kit.hostOf(url) || kit.cleanUrl(url);
      var sameSite = tile && kit.hostOf(tile.url) === kit.hostOf(url);
      var favicon = sameSite ? tile.favicon : '';
      // A shortcut for this address replaces any earlier pinned or hidden entry for it.
      stored = stored.filter(function (item) {
        return (tile && tile.pinned && item.id === tile.id) || kit.normalizeUrl(item.url) !== key;
      });
      if (tile && tile.pinned) {
        stored.forEach(function (item) {
          if (item.id === tile.id) {
            item.url = url;
            item.title = title;
            item.favicon = favicon;
          }
        });
      } else {
        var pinned = stored.filter(function (item) { return item.kind === 'pinned'; });
        var others = stored.filter(function (item) { return item.kind !== 'pinned'; });
        pinned.push({ id: newId(), url: url, title: title, favicon: favicon, kind: 'pinned' });
        stored = pinned.concat(others);
      }
      persist();
      renderTiles();
      focusTile(key, false);
      if (!favicon) borrowFavicon(key, url);
    });
  }

  /**
   * A shortcut entered by hand has no icon. If history knows the page (or, failing
   * that, another page of the same site), use its icon instead of the letter plate.
   */
  function borrowFavicon(key, url) {
    var host = kit.hostOf(url);
    if (!host || !api.history || typeof api.history.search !== 'function') return;
    Promise.resolve()
      .then(function () { return api.history.search({ query: host, limit: 50 }); })
      .then(function (list) {
        var exact = '';
        var site = '';
        (Array.isArray(list) ? list : []).forEach(function (entry) {
          if (!entry || !entry.favicon) return;
          if (!exact && kit.normalizeUrl(entry.url) === key) exact = entry.favicon;
          if (!site && kit.hostOf(entry.url) === host) site = entry.favicon;
        });
        var found = exact || site;
        if (!found) return;
        var changed = false;
        stored.forEach(function (item) {
          if (item.kind === 'pinned' && !item.favicon && kit.normalizeUrl(item.url) === key) {
            item.favicon = found;
            changed = true;
          }
        });
        if (!changed) return;
        // Re-rendering replaces the tiles: put keyboard focus back where it was.
        var active = document.activeElement;
        var holder = active && tilesNode.contains(active) ? active.closest('.nt-tile') : null;
        var focusedKey = holder ? holder.getAttribute('data-key') : null;
        var onMenu = !!(active && active.classList && active.classList.contains('nt-tile-more'));
        persist();
        renderTiles();
        if (focusedKey !== null) focusTile(focusedKey, onMenu);
      })
      .catch(function () { /* the letter plate stays */ });
  }

  function loadTopSites() {
    return Promise.resolve()
      .then(function () { return api.history.topSites(12); })
      .then(function (list) { topSites = Array.isArray(list) ? list : []; })
      .catch(function () { topSites = []; });
  }

  function loadShortcuts() {
    var listed = Promise.resolve()
      .then(function () { return api.shortcuts.list(); })
      .then(function (list) { stored = sanitise(list); })
      .catch(function () { stored = []; });
    return Promise.all([listed, loadTopSites()]).then(function () {
      shortcutsLoaded = true;
      renderTiles();
    });
  }

  var refreshTopSites = kit.debounce(function () {
    // Leave the grid alone while someone is working in it.
    if (tilesNode.contains(document.activeElement) || document.querySelector('.menu, dialog[open]')) return;
    loadTopSites().then(renderTiles);
  }, 1000);

  /* ----------------------------------------------------- recent bookmarks */

  var recentSection = $('nt-recent');
  var chipsNode = $('nt-chips');
  var hasBookmarks = false;

  function renderRecent(nodes) {
    var recent = (Array.isArray(nodes) ? nodes : []).filter(function (node) {
      return node && node.type === 'bookmark' && node.url;
    }).sort(function (a, b) {
      return (b.createdAt || 0) - (a.createdAt || 0);
    }).slice(0, 6);
    var hadFocus = chipsNode.contains(document.activeElement) ? document.activeElement.getAttribute('data-id') : null;
    kit.clear(chipsNode);
    recent.forEach(function (node) {
      var title = node.title || kit.cleanUrl(node.url);
      var chip = el('a', { class: 'nt-chip', title: title, 'data-id': node.id }, [
        kit.favicon(node.favicon, 'globe'),
        el('span', { class: 'nt-chip-title', text: title })
      ]);
      kit.link(chip, node.url);
      chipsNode.appendChild(el('li', null, chip));
      if (hadFocus && hadFocus === node.id) chip.focus();
    });
    hasBookmarks = recent.length > 0;
    recentSection.hidden = !prefs.bookmarks || !hasBookmarks;
  }

  function loadRecent() {
    return Promise.resolve()
      .then(function () { return api.bookmarks.list(); })
      .then(renderRecent)
      .catch(function () { renderRecent([]); });
  }

  /* ----------------------------------------------------------- customise */

  var customise = $('nt-customise');

  function applyPrefs() {
    clockSection.hidden = !prefs.clock;
    shortcutsSection.hidden = !prefs.shortcuts || !shortcutsLoaded;
    recentSection.hidden = !prefs.bookmarks || !hasBookmarks;
    scheduleClock();
  }

  customise.hidden = false;
  customise.addEventListener('click', function () {
    function row(key, label) {
      return {
        type: 'checkbox', label: label, checked: prefs[key],
        onSelect: function (checked) {
          prefs[key] = checked;
          savePrefs();
          applyPrefs();
        }
      };
    }
    kit.menu(customise, [
      row('clock', 'Clock and greeting'),
      row('shortcuts', 'Shortcuts'),
      row('bookmarks', 'Recent bookmarks')
    ], { align: 'right', label: 'Customise this page' });
  });

  window.addEventListener('storage', function (event) {
    if (event.key !== PREFS_KEY) return;
    prefs = loadPrefs();
    applyPrefs();
  });

  /* ---------------------------------------------------------------- boot */

  applyPrefs();
  loadShortcuts();
  loadRecent();

  if (api.history && api.history.onChange) api.history.onChange(refreshTopSites);
  if (api.bookmarks && api.bookmarks.onChange) api.bookmarks.onChange(kit.debounce(loadRecent, 150));
})();
