/* Command dispatch (2.2.4, 7.1), chrome-level keys (7.2), F6 regions (6.8), fullscreen (4.6). */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;
  var root = document.documentElement;
  var chromeEl = U.$('chrome');
  var hotzone = U.$('fs-hotzone');
  var bookmarksBar = U.$('bookmarks-bar');
  var omniInput = U.$('omnibox-input');

  /* ---------- fullscreen ---------- */
  var fsWindow = false;
  var fsPage = false;
  var fsOn = false;
  var revealTimer = 0;
  var hideTimer = 0;
  var toastTimer = 0;

  function isRevealed() {
    return root.getAttribute('data-chrome-reveal') === 'true';
  }
  function hideChrome() {
    clearTimeout(hideTimer);
    if (!isRevealed()) return;
    root.removeAttribute('data-chrome-reveal');
    NB.pop.reposition();
  }
  function scheduleHide() {
    clearTimeout(hideTimer);
    if (!isRevealed()) return;
    hideTimer = setTimeout(function () {
      if (!isRevealed()) return;
      if (chromeEl.matches(':hover') || chromeEl.contains(document.activeElement) || NB.pop.current) {
        scheduleHide();
        return;
      }
      hideChrome();
    }, 600);
  }
  function revealChrome() {
    if (!fsOn || fsPage) return false;
    clearTimeout(hideTimer);
    root.setAttribute('data-chrome-reveal', 'true');
    scheduleHide();
    return true;
  }
  function applyFullscreen() {
    var on = fsWindow || fsPage;
    if (on) {
      root.setAttribute('data-fullscreen', 'true');
      root.setAttribute('data-fullscreen-kind', fsPage ? 'page' : 'window');
      if (fsPage) hideChrome();
    } else {
      root.removeAttribute('data-fullscreen');
      root.removeAttribute('data-fullscreen-kind');
      root.removeAttribute('data-chrome-reveal');
      clearTimeout(hideTimer);
      clearTimeout(revealTimer);
    }
    if (on && !fsOn) {
      NB.find.close();
      if (NB.pop.current) NB.pop.close('silent');
      clearTimeout(toastTimer);
      /* page-initiated fullscreen raises both signals; wait a moment to pick the right hint */
      toastTimer = setTimeout(function () {
        if (!fsOn) return;
        var key = NB.isMac ? U.shortcut('fullscreen') : 'F11';
        NB.toast(fsPage ? 'Press Esc to exit full screen' : 'Press ' + key + ' to exit full screen', { duration: 3000 });
      }, 150);
    }
    if (!on && fsOn) clearTimeout(toastTimer);
    fsOn = on;
    NB.pop.reposition();
  }
  hotzone.addEventListener('pointerenter', function () {
    clearTimeout(revealTimer);
    revealTimer = setTimeout(revealChrome, 250);
  });
  hotzone.addEventListener('pointerleave', function () {
    clearTimeout(revealTimer);
  });
  chromeEl.addEventListener('pointerleave', scheduleHide);
  chromeEl.addEventListener('focusout', scheduleHide);
  NB.bus.on('popover-changed', scheduleHide);
  NB.bus.on('html-fullscreen', function (tab, on) {
    fsPage = !!on;
    applyFullscreen();
  });
  function exitPageFullscreen() {
    var tab = T.active();
    var p = T.call(tab, 'executeJavaScript', 'document.fullscreenElement && document.exitFullscreen()', true);
    if (p && p.catch) p.catch(function () {});
  }

  /* ---------- commands ---------- */
  function canFind(tab) {
    return !!tab && !U.isNewTab(tab.url);
  }
  function viewSource(tab) {
    if (!tab || U.isNewTab(tab.url) || U.isErrorPage(tab.url) || /^view-source:/i.test(tab.url)) return;
    T.openUrl('view-source:' + tab.url, 'new-fg');
  }
  function escapeFromPage() {
    /* a tab or bookmark being dragged goes back to where it was, and nothing else happens */
    if (U.cancelDrag()) return;
    /* the saved-logins list goes first, and only it */
    if (NB.passwords.closeList()) return;
    if (NB.pop.current) {
      NB.pop.close('escape');
      return;
    }
    if (NB.find.isOpen()) {
      NB.find.close({ focusPage: true });
      return;
    }
    if (fsPage) exitPageFullscreen();
  }

  function run(name, arg) {
    var tab = T.active();
    switch (name) {
      case 'new-tab':
        revealChrome();
        T.newTab();
        break;
      case 'close-tab':
        if (tab) T.close(tab.id);
        break;
      case 'reopen-tab':
        T.reopen();
        break;
      case 'next-tab':
        T.selectRelative(1);
        break;
      case 'prev-tab':
        T.selectRelative(-1);
        break;
      case 'select-tab':
        T.selectIndex(Number(arg) || 1);
        break;
      case 'focus-omnibox':
        revealChrome();
        NB.omnibox.focus();
        break;
      case 'find':
        if (canFind(tab)) NB.find.open();
        break;
      case 'find-next':
        if (canFind(tab)) NB.find.next();
        break;
      case 'find-prev':
        if (canFind(tab)) NB.find.prev();
        break;
      case 'reload':
        T.reload(tab, false);
        break;
      case 'hard-reload':
        T.reload(tab, true);
        break;
      case 'stop':
        T.stop(tab);
        break;
      case 'back':
        T.back(tab);
        break;
      case 'forward':
        T.forward(tab);
        break;
      case 'home':
        T.home(tab);
        T.focusPage();
        break;
      case 'zoom-in':
        NB.toolbar.zoomBy(1);
        break;
      case 'zoom-out':
        NB.toolbar.zoomBy(-1);
        break;
      case 'zoom-reset':
        NB.toolbar.zoomReset();
        break;
      case 'bookmark-page':
        if (T.canBookmark(tab)) {
          revealChrome();
          NB.bookmarks.starFlow();
        }
        break;
      case 'toggle-bookmarks-bar':
        NB.bookmarks.toggleBar();
        break;
      case 'open-history':
        T.openInternal('nimbus://history/');
        break;
      case 'open-downloads':
        T.openInternal('nimbus://downloads/');
        break;
      case 'open-bookmarks':
        T.openInternal('nimbus://bookmarks/');
        break;
      case 'open-settings':
        T.openInternal('nimbus://settings/');
        break;
      case 'open-profiles':
        T.openInternal('nimbus://profiles/');
        break;
      case 'open-passwords':
        T.openInternal('nimbus://passwords/');
        break;
      case 'open-extensions':
        T.openInternal('nimbus://extensions/');
        break;
      /* the saved-logins list: keys relayed by main while focus is in the page */
      case 'fill-next':
        NB.passwords.next();
        break;
      case 'fill-prev':
        NB.passwords.prev();
        break;
      case 'fill-choose':
        NB.passwords.chooseHighlighted();
        break;
      case 'profile-menu':
        NB.profiles.openMenu();
        break;
      case 'print':
        if (tab && !U.isNewTab(tab.url)) {
          var printing = T.call(tab, 'print');
          if (printing && printing.catch) printing.catch(function () { /* cancelled */ });
        }
        break;
      case 'view-source':
        viewSource(tab);
        break;
      case 'devtools':
        T.call(tab, 'openDevTools');
        break;
      case 'fullscreen':
        if (fsPage) exitPageFullscreen();
        else U.safe(NB.api.win.toggleFullscreen());
        break;
      case 'duplicate-tab':
        T.duplicate(tab);
        break;
      case 'pin-tab':
        T.togglePin(tab);
        break;
      case 'mute-tab':
        if (tab) T.setMuted(tab, !tab.muted);
        break;
      case 'escape':
        escapeFromPage();
        break;
      case 'page-pointer-down':
        /* a press inside the page (sent by main: such events never reach this document) */
        NB.passwords.closeList();
        NB.pop.closePassive();
        break;
    }
  }

  /* ---------- F6 region cycling ---------- */
  function regionOf(node) {
    if (!node || node === document.body || node.tagName === 'WEBVIEW') return 4;
    if (node === omniInput) return 0;
    if (U.$('toolbar').contains(node)) return 1;
    if (U.$('tabstrip').contains(node)) return 2;
    if (bookmarksBar.contains(node)) return 3;
    return 4;
  }
  function focusRegion(index) {
    switch (index) {
      case 0:
        NB.omnibox.focus();
        return true;
      case 1: {
        var first = NB.toolbar.firstButton();
        if (!first) return false;
        first.focus();
        return true;
      }
      case 2: {
        var tab = T.active();
        if (!tab) return false;
        tab.el.focus();
        return true;
      }
      case 3: {
        if (bookmarksBar.hidden) return false;
        var chip = bookmarksBar.querySelector('button[tabindex="0"]') || bookmarksBar.querySelector('button');
        if (!chip) return false;
        chip.focus();
        return true;
      }
      default:
        T.focusPage();
        return true;
    }
  }
  function cycleRegion(backwards) {
    if (fsOn && !isRevealed()) return;
    var current = regionOf(document.activeElement);
    for (var step = 1; step <= 5; step++) {
      var index = (current + (backwards ? -step : step) + 10) % 5;
      if (focusRegion(index)) return;
    }
  }

  document.addEventListener('keydown', function (ev) {
    if (ev.defaultPrevented) return;
    if (ev.key === 'F6' && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      if (NB.pop.current && NB.pop.current.mode === 'modal') return;
      ev.preventDefault();
      cycleRegion(ev.shiftKey);
      return;
    }
    if (ev.key === 'Escape' && !NB.pop.current) {
      var tab = T.active();
      if (tab && tab.loading) {
        ev.preventDefault();
        T.stop(tab);
      }
    }
  });

  NB.commands = {
    run: run,
    init: function () {
      NB.api.on('command', function (payload) {
        if (payload && payload.name) run(payload.name, payload.arg);
      });
      NB.api.on('open-tab', function (payload) {
        if (!payload || !payload.url) return;
        /* a link opened from an extension popup: the tab opens and the popup closes */
        NB.extensions.closePopup();
        var active = T.active();
        var index = active ? T.list.indexOf(active) + 1 : T.list.length;
        T.create({ url: String(payload.url), index: index, activate: !payload.background, focus: 'page' });
      });
      NB.api.on('fullscreen-changed', function (payload) {
        fsWindow = !!(payload && payload.on);
        if (!fsWindow) fsPage = false;
        applyFullscreen();
      });
      NB.api.on('maximize-changed', function (payload) {
        if (payload && payload.on) root.setAttribute('data-maximized', 'true');
        else root.removeAttribute('data-maximized');
      });
    }
  };
})();
