/* Tab model, <webview> lifecycle, tab strip (5.2, 6.1, 6.2, 6.6, 6.9), session save and the status bubble. */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;

  var stripEl = U.$('tabstrip');
  var tablistEl = U.$('tablist');
  var pinnedEl = U.$('pinned-tabs');
  var tabsEl = U.$('tabs');
  var panelsEl = U.$('panels');
  var newTabBtn = U.$('new-tab-btn');
  var allTabsBtn = U.$('all-tabs-btn');
  var statusEl = U.$('status-bubble');

  var list = [];
  var byId = {};
  var activeId = null;
  var nextId = 1;
  var closedStack = [];
  var frozen = false;
  var booting = true;
  /* must match RESTORE_PREFIX in src/main/tabmove.js */
  var RESTORE_PREFIX = 'about:blank#nimbus-restore-';

  function active() {
    return byId[activeId] || null;
  }
  function pinnedCount() {
    return list.filter(function (t) { return t.pinned; }).length;
  }

  /* ---------- derived values ---------- */
  function displayUrl(tab) {
    if (tab.pendingUrl) return tab.pendingUrl;
    var info = U.errorInfo(tab.url);
    return info ? info.url : tab.url;
  }
  function sessionUrl(tab) {
    var info = U.errorInfo(tab.url);
    return info ? info.url || U.NEWTAB : tab.url;
  }
  function titleOf(tab) {
    if (U.isNewTab(tab.url) && !tab.pendingUrl) return 'New tab';
    var info = U.errorInfo(tab.url);
    if (info) return U.hostOf(info.url) || U.cleanUrl(info.url) || 'Problem loading page';
    if (tab.title) return tab.title;
    return U.cleanUrl(displayUrl(tab)) || 'New tab';
  }
  function isUntouchedNewTab(tab) {
    return U.isNewTab(tab.url) && !tab.pendingUrl && !tab.canBack && !tab.draft;
  }
  function canBookmark(tab) {
    return !!tab && !U.isNewTab(tab.url) && !U.isErrorPage(tab.url) && !U.isExtension(tab.url) && !!tab.url;
  }

  /* ---------- guarded webview calls ---------- */
  function isReal(tab) {
    return !!tab.webview && typeof tab.webview.loadURL === 'function';
  }
  function call(tab, method) {
    if (!tab || !tab.webview || !tab.ready || typeof tab.webview[method] !== 'function') return undefined;
    try {
      return tab.webview[method].apply(tab.webview, Array.prototype.slice.call(arguments, 2));
    } catch (err) {
      return undefined;
    }
  }
  /* A failed load leaves its own history entry right before our error page; going back one step
     would only re-run the failed load, so Back skips that entry (not for crashed tabs, where the
     previous entry is the page itself). */
  function ownError(tab) {
    return tab.ownErrors[tab.url] ? U.errorInfo(tab.url) : null;
  }
  function backOffset(tab) {
    var info = ownError(tab);
    return info && info.code !== -1000 ? -2 : -1;
  }
  function refreshNav(tab) {
    var offset = backOffset(tab);
    tab.canBack = offset === -1 ? !!call(tab, 'canGoBack') : !!call(tab, 'canGoToOffset', offset);
    tab.canForward = !!call(tab, 'canGoForward');
  }
  function readZoom(tab) {
    var factor = call(tab, 'getZoomFactor');
    if (typeof factor === 'number' && factor > 0) tab.zoom = Math.round(factor * 100);
  }

  /* ---------- rendering one tab ---------- */
  function iconKey(tab) {
    if (tab.loading) return 'spinner';
    if (U.isErrorPage(tab.url)) return 'glyph:alert';
    if (U.isInternal(tab.url)) return 'brand:' + (NB.isPrivate && U.isNewTab(tab.url) ? 'private' : 'logo');
    if (tab.favicon && !tab.faviconFailed) return 'img:' + tab.favicon;
    if (U.isExtension(tab.url)) return 'glyph:extension';
    return 'glyph:globe';
  }
  function renderIcon(tab) {
    var key = iconKey(tab);
    if (tab.iconKey === key) return;
    tab.iconKey = key;
    var box = tab.iconEl;
    box.textContent = '';
    if (key === 'spinner') {
      box.dataset.kind = 'spinner';
      var spin = U.icon('spinner', 14);
      spin.setAttribute('data-motion', 'essential');
      box.appendChild(spin);
    } else if (key.indexOf('img:') === 0) {
      box.dataset.kind = 'img';
      var img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      var failed = function () {
        if (tab.iconKey !== key) return;
        tab.faviconFailed = true;
        renderIcon(tab);
      };
      img.addEventListener('error', failed);
      box.appendChild(img);
      /* never the site's address itself: see U.faviconSource */
      U.faviconSource(tab.favicon, function (usable) {
        if (tab.iconKey !== key) return;
        if (usable) img.src = usable;
        else failed();
      });
    } else {
      var name = key.split(':')[1];
      box.dataset.kind = key.indexOf('brand:') === 0 ? 'brand' : name === 'alert' ? 'alert' : 'glyph';
      box.appendChild(U.icon(name, 16));
    }
  }
  function flag(el, name, on) {
    if (on) el.setAttribute(name, '');
    else el.removeAttribute(name);
  }
  function renderTab(tab) {
    var el = tab.el;
    var title = titleOf(tab);
    if (tab.titleEl.textContent !== title) tab.titleEl.textContent = title;
    el.title = title;
    var label = title;
    if (tab.loading) label += ', loading';
    if (tab.muted) label += ', muted';
    else if (tab.audible) label += ', playing audio';
    if (tab.pinned) label += ', pinned';
    el.setAttribute('aria-label', label);
    flag(el, 'data-loading', tab.loading);
    flag(el, 'data-audible', tab.audible && !tab.muted);
    flag(el, 'data-muted', tab.muted);
    flag(el, 'data-pinned', tab.pinned);
    flag(el, 'data-attention', tab.attention);
    flag(el, 'data-unloaded', !tab.webview);
    U.setIcon(tab.audioIcon, tab.muted ? 'volume-off' : 'volume', 14);
    U.setLabel(tab.audioBtn, tab.muted ? 'Unmute tab' : 'Mute tab', 'mute-tab');
    renderIcon(tab);
  }
  function updated(tab) {
    if (!byId[tab.id]) return;
    renderTab(tab);
    NB.bus.emit('tab-updated', tab);
  }

  /* ---------- session ---------- */
  function sessionState() {
    return {
      tabs: list.map(function (t) {
        return { url: sessionUrl(t), title: titleOf(t), pinned: !!t.pinned, favicon: t.favicon && t.favicon.length < 4096 ? t.favicon : '' };
      }),
      activeIndex: Math.max(0, list.indexOf(active()))
    };
  }
  function saveNow() {
    if (NB.isPrivate || booting || !list.length) return;
    try {
      var p = NB.api.session.save(sessionState());
      if (p && p.catch) p.catch(function () {});
    } catch (err) { /* window is going away */ }
  }
  var scheduleSave = U.debounce(saveNow, 1000);
  window.addEventListener('beforeunload', function () {
    scheduleSave.cancel();
    saveNow();
  });

  /* ---------- strip layout: overflow, fades, narrow ---------- */
  function updateFade() {
    var max = tabsEl.scrollWidth - tabsEl.clientWidth;
    var left = tabsEl.scrollLeft > 1;
    var right = tabsEl.scrollLeft < max - 1;
    var value = max > 1 ? (left && right ? 'both' : left ? 'left' : right ? 'right' : '') : '';
    if (value) tabsEl.setAttribute('data-fade', value);
    else tabsEl.removeAttribute('data-fade');
  }
  function updateLayout() {
    var overflow = tabsEl.scrollWidth > tabsEl.clientWidth + 1;
    if (overflow) stripEl.setAttribute('data-overflow', 'true');
    else stripEl.removeAttribute('data-overflow');
    allTabsBtn.hidden = !overflow;
    list.forEach(function (t) {
      if (t.pinned) {
        t.el.removeAttribute('data-narrow');
        return;
      }
      var w = t.el.offsetWidth;
      flag(t.el, 'data-narrow', w > 0 && w < 100);
    });
    updateFade();
  }
  var layoutSoon = (function () {
    var raf = 0;
    var timer = 0;
    return function () {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(updateLayout);
      clearTimeout(timer);
      timer = setTimeout(updateLayout, U.cssMs('--dur-base') + 40);
    };
  })();
  /* The strip changes width with the window and, a moment later, with the window-controls
     overlay (env(titlebar-area-width)); either can leave the active tab scrolled out of sight (6.2). */
  if (window.ResizeObserver) {
    new ResizeObserver(function () {
      layoutSoon();
      if (!booting) scrollActiveIntoView(true);
    }).observe(tabsEl);
  }
  window.addEventListener('resize', function () {
    releaseFreeze(true);
    layoutSoon();
  });
  tabsEl.addEventListener('scroll', updateFade, { passive: true });
  stripEl.addEventListener('wheel', function (ev) {
    if (tabsEl.scrollWidth <= tabsEl.clientWidth) return;
    var delta = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
    tabsEl.scrollLeft += delta;
    ev.preventDefault();
  }, { passive: false });

  function scrollActiveIntoView(instant) {
    var tab = active();
    if (!tab || tab.pinned) return;
    tab.el.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: instant === true || U.reducedMotion() || booting ? 'auto' : 'smooth' });
  }

  /* ---------- width freeze after closing with the pointer (6.1) ---------- */
  function freezeWidths() {
    list.forEach(function (t) {
      if (t.pinned) return;
      var w = t.el.getBoundingClientRect().width;
      t.el.style.flex = '0 0 ' + w + 'px';
      t.el.style.minWidth = w + 'px';
      t.el.style.maxWidth = w + 'px';
    });
    frozen = true;
  }
  function releaseFreeze(instant) {
    if (!frozen) return;
    frozen = false;
    var tabs = list.filter(function (t) { return !t.pinned; });
    var from = tabs.map(function (t) { return t.el.getBoundingClientRect().width; });
    tabs.forEach(function (t) {
      t.el.style.flex = '';
      t.el.style.minWidth = '';
      t.el.style.maxWidth = '';
    });
    if (instant || U.reducedMotion()) {
      layoutSoon();
      return;
    }
    var to = tabs.map(function (t) { return t.el.getBoundingClientRect().width; });
    tabs.forEach(function (t, i) {
      if (Math.abs(to[i] - from[i]) < 1) return;
      t.el.style.transition = 'none';
      t.el.style.maxWidth = from[i] + 'px';
    });
    void tabsEl.offsetWidth;
    tabs.forEach(function (t, i) {
      if (Math.abs(to[i] - from[i]) < 1) return;
      t.el.style.transition = '';
      t.el.style.maxWidth = to[i] + 'px';
    });
    setTimeout(function () {
      if (frozen) return;
      tabs.forEach(function (t) { t.el.style.maxWidth = ''; });
      updateLayout();
    }, U.cssMs('--dur-base') + 30);
  }
  stripEl.addEventListener('pointerleave', function () {
    releaseFreeze(false);
  });

  /* ---------- status bubble (5.14) ---------- */
  var statusTimer = 0;
  function setStatus(text) {
    clearTimeout(statusTimer);
    if (text) {
      statusEl.textContent = text;
      statusEl.hidden = false;
      void statusEl.offsetWidth;
      statusEl.setAttribute('data-show', '');
    } else {
      statusEl.removeAttribute('data-show');
      statusTimer = setTimeout(function () {
        statusEl.hidden = true;
        statusEl.textContent = '';
      }, U.cssMs('--dur-fast') + 20);
    }
  }

  /* ---------- favicons by page URL ----------
     A page restored from the back/forward cache does not report its favicon again, so remember
     the last one seen for each URL (this window only, in memory) and reuse it on navigation. */
  var faviconByUrl = {};
  var faviconUrls = [];
  function rememberFavicon(url, favicon) {
    if (!url || !favicon || favicon.length > 4096) return;
    if (!Object.prototype.hasOwnProperty.call(faviconByUrl, url)) {
      faviconUrls.push(url);
      if (faviconUrls.length > 400) delete faviconByUrl[faviconUrls.shift()];
    }
    faviconByUrl[url] = favicon;
  }
  function knownFavicon(url) {
    return Object.prototype.hasOwnProperty.call(faviconByUrl, url) ? faviconByUrl[url] : '';
  }

  /* ---------- webview ---------- */
  function load(tab, url) {
    if (!tab.webview) return;
    if (!isReal(tab)) {
      /* Standalone preview without Electron: reflect the navigation in the UI state only. */
      tab.url = url;
      tab.pendingUrl = null;
      tab.title = '';
      tab.loading = false;
      NB.bus.emit('tab-navigated', tab);
      return;
    }
    if (tab.ready || tab.attached) {
      try {
        var p = tab.webview.loadURL(url);
        if (p && p.catch) p.catch(function () { /* reported through did-fail-load */ });
      } catch (err) {
        /* 'did-attach' can arrive before this document has been told the guest's id; until then
           loadURL() throws and a src change is dropped as well. Keep the URL for 'dom-ready'. */
        if (tab.ready) tab.webview.setAttribute('src', url);
        else tab.queuedUrl = url;
      }
    } else {
      /* The guest does not exist yet (the element is still attaching): a src change made now is
         dropped by Electron, so keep the URL and load it as soon as the guest is attached. */
      tab.queuedUrl = url;
    }
  }
  function flushQueued(tab) {
    var url = tab.queuedUrl;
    if (!url) return;
    tab.queuedUrl = null;
    load(tab, url);
  }

  function showError(tab, failedUrl, code, desc) {
    var errorUrl = U.errorPageUrl(failedUrl, code, desc);
    /* remembered so Back / Reload can tell our own error entries from a hand-typed error URL */
    tab.ownErrors[errorUrl] = true;
    tab.pendingUrl = null;
    tab.url = errorUrl;
    tab.title = '';
    tab.favicon = '';
    load(tab, errorUrl);
    updated(tab);
    NB.bus.emit('tab-navigated', tab);
  }

  function wire(tab, wv) {
    function on(name, fn) {
      wv.addEventListener(name, function (ev) {
        if (tab.webview !== wv || !byId[tab.id]) return;
        fn(ev);
      });
    }
    /* Focus asked for while the guest was still attaching does not reach the page: the element
       takes focus, the guest that appears later does not, and the document ends up with nothing
       focused. Hand focus over again once the guest exists, unless the person has moved on. */
    function handOverFocus() {
      if (!tab.focusWhenReady || tab.id !== activeId) return;
      var current = document.activeElement;
      if (current && current !== document.body && current !== wv) return;
      if (current === wv) wv.blur();
      wv.focus();
    }
    on('did-attach', function () {
      tab.attached = true;
      flushQueued(tab);
      handOverFocus();
    });
    on('dom-ready', function () {
      tab.ready = true;
      flushQueued(tab);
      handOverFocus();
      tab.focusWhenReady = false;
      if (tab.muted) call(tab, 'setAudioMuted', true);
      refreshNav(tab);
      readZoom(tab);
      updated(tab);
    });
    on('did-start-loading', function () {
      tab.loading = true;
      refreshNav(tab);
      updated(tab);
    });
    on('did-stop-loading', function () {
      tab.loading = false;
      tab.pendingUrl = null;
      refreshNav(tab);
      readZoom(tab);
      updated(tab);
      NB.bus.emit('tab-loaded', tab);
    });
    on('did-navigate', function (ev) {
      var previous = tab.url;
      var requested = tab.pendingUrl || tab.url;
      var url = ev.url;
      /* Chromium reports the inner URL for view-source: pages; keep the prefix the user asked for */
      if (/^view-source:/i.test(requested) && !/^view-source:/i.test(url) && U.normalizeUrl(requested.slice(12)) === U.normalizeUrl(url)) {
        url = 'view-source:' + url;
      }
      tab.pendingUrl = null;
      tab.url = url;
      tab.draft = null;
      if (U.hostOf(previous) !== U.hostOf(url) || U.isInternal(url) || /^view-source:/i.test(url)) {
        tab.favicon = '';
        tab.faviconFailed = false;
      }
      if (!U.isInternal(url) && knownFavicon(url)) {
        tab.favicon = knownFavicon(url);
        tab.faviconFailed = false;
      }
      if (previous !== url) tab.title = '';
      tab.audible = false;
      refreshNav(tab);
      readZoom(tab);
      if (tab.id === activeId) setStatus('');
      updated(tab);
      NB.bus.emit('tab-navigated', tab, previous);
      scheduleSave();
    });
    on('did-navigate-in-page', function (ev) {
      if (ev.isMainFrame === false) return;
      tab.url = ev.url;
      refreshNav(tab);
      updated(tab);
      NB.bus.emit('tab-navigated-in-page', tab);
      scheduleSave();
    });
    on('page-title-updated', function (ev) {
      tab.title = ev.title || '';
      updated(tab);
      scheduleSave();
    });
    on('page-favicon-updated', function (ev) {
      var first = ev.favicons && ev.favicons[0];
      if (!first || U.isInternal(tab.url)) return;
      tab.favicon = first;
      tab.faviconFailed = false;
      rememberFavicon(tab.url, first);
      updated(tab);
      scheduleSave();
    });
    on('did-fail-load', function (ev) {
      if (ev.isMainFrame === false || ev.errorCode === -3 || !ev.errorCode) return;
      if (U.isErrorPage(ev.validatedURL)) return;
      showError(tab, ev.validatedURL || displayUrl(tab), ev.errorCode, ev.errorDescription || '');
    });
    on('render-process-gone', function (ev) {
      if (ev.details && ev.details.reason === 'clean-exit') return;
      tab.loading = false;
      tab.audible = false;
      showError(tab, displayUrl(tab), -1000, 'TAB_CRASHED');
    });
    on('media-started-playing', function () {
      tab.audible = true;
      updated(tab);
    });
    on('media-paused', function () {
      setTimeout(function () {
        if (tab.webview !== wv || !byId[tab.id]) return;
        tab.audible = !!call(tab, 'isCurrentlyAudible');
        updated(tab);
      }, 250);
    });
    on('update-target-url', function (ev) {
      if (tab.id === activeId) setStatus(ev.url || '');
    });
    on('found-in-page', function (ev) {
      NB.bus.emit('found-in-page', tab, ev.result || {});
    });
    on('enter-html-full-screen', function () {
      NB.bus.emit('html-fullscreen', tab, true);
    });
    on('leave-html-full-screen', function () {
      NB.bus.emit('html-fullscreen', tab, false);
    });
    on('close', function () {
      close(tab.id);
    });
    on('focus', function () {
      NB.pop.closePassive();
    });
  }

  function ensureWebview(tab) {
    if (tab.webview) return;
    var wv = document.createElement('webview');
    /* partition must be set before src and before the element is attached */
    wv.setAttribute('partition', NB.partition);
    wv.setAttribute('allowpopups', '');
    tab.webview = wv;
    tab.ready = false;
    tab.attached = false;
    tab.queuedUrl = null;
    var restore = tab.restore;
    tab.restore = '';
    if (restore) {
      /* A tab moved here from another window: main restores its back/forward list in place of
         the first load. If it cannot (the token is used up), the guest opens about:blank and the
         address is loaded the ordinary way. */
      var wanted = tab.url;
      var first = function (ev) {
        wv.removeEventListener('did-navigate', first);
        if (tab.webview !== wv || !byId[tab.id] || ev.url !== 'about:blank' || wanted === 'about:blank') return;
        /* ...and the blank page is not something to go Back to */
        var loaded = function () {
          wv.removeEventListener('did-navigate', loaded);
          if (tab.webview !== wv || !byId[tab.id]) return;
          call(tab, 'clearHistory');
          refreshNav(tab);
          updated(tab);
        };
        wv.addEventListener('did-navigate', loaded);
        navigate(tab, wanted);
      };
      wv.addEventListener('did-navigate', first);
    }
    wire(tab, wv);
    wv.setAttribute('src', restore ? RESTORE_PREFIX + restore : tab.url);
    tab.panel.appendChild(wv);
    if (isReal(tab)) tab.loading = true;
    renderTab(tab);
  }

  /* ---------- create ---------- */
  function placeTabEl(tab) {
    var container = tab.pinned ? pinnedEl : tabsEl;
    var index = list.indexOf(tab);
    var next = null;
    for (var i = index + 1; i < list.length; i++) {
      if (list[i].pinned === tab.pinned && list[i].el.parentNode === container) {
        next = list[i].el;
        break;
      }
    }
    container.insertBefore(tab.el, next);
  }

  function create(options) {
    var o = options || {};
    releaseFreeze(true);
    var tab = {
      id: nextId++,
      url: o.url || U.NEWTAB,
      pendingUrl: null,
      title: o.title || '',
      favicon: o.favicon || '',
      faviconFailed: false,
      pinned: !!o.pinned,
      loading: false,
      audible: false,
      muted: !!o.muted,
      attention: false,
      webview: null,
      ready: false,
      canBack: false,
      canForward: false,
      zoom: 100,
      draft: null,
      ownErrors: {},
      restore: typeof o.restore === 'string' ? o.restore : '',
      find: { open: false, query: '', active: 0, matches: 0 },
      iconKey: ''
    };
    (Array.isArray(o.ownErrors) ? o.ownErrors : []).forEach(function (url) {
      tab.ownErrors[url] = true;
    });
    tab.iconEl = U.el('span', { class: 'tab-icon' });
    tab.titleEl = U.el('span', { class: 'tab-title' });
    tab.audioIcon = U.icon('volume', 14);
    tab.audioBtn = U.el('button', { class: 'tab-audio', type: 'button', tabindex: '-1' }, [tab.audioIcon]);
    tab.closeBtn = U.el('button', { class: 'tab-close', type: 'button', tabindex: '-1' }, [U.icon('close', 12)]);
    U.setLabel(tab.closeBtn, 'Close tab', 'close-tab');
    tab.el = U.el('div', {
      class: 'tab',
      role: 'tab',
      id: 'tab-' + tab.id,
      tabindex: '-1',
      'aria-selected': 'false',
      'aria-controls': 'panel-' + tab.id
    }, [tab.iconEl, tab.titleEl, tab.audioBtn, tab.closeBtn]);
    tab.el._tab = tab;
    tab.panel = U.el('div', { class: 'tab-panel', role: 'tabpanel', id: 'panel-' + tab.id, 'aria-labelledby': 'tab-' + tab.id });

    var pins = pinnedCount();
    var index = o.index == null ? list.length : o.index;
    index = tab.pinned ? U.clamp(index, 0, pins) : U.clamp(index, pins, list.length);
    list.splice(index, 0, tab);
    byId[tab.id] = tab;

    renderTab(tab);
    var animate = o.animate !== false && !booting && !tab.pinned && !U.reducedMotion();
    if (animate) tab.el.classList.add('tab-entering');
    placeTabEl(tab);
    panelsEl.appendChild(tab.panel);
    if (animate) {
      void tab.el.offsetWidth;
      requestAnimationFrame(function () {
        tab.el.classList.remove('tab-entering');
      });
      /* The tab only starts to grow in that frame, which can come late on a busy machine; the
         layout pass and the scroll timed from here may then measure it half grown (or not grown
         at all) and leave it without its narrow state or partly out of view. Do both again once
         it has reached its width. */
      var grown = function (ev) {
        if (ev.target !== tab.el || ev.propertyName !== 'max-width') return;
        tab.el.removeEventListener('transitionend', grown);
        layoutSoon();
        scrollActiveIntoView();
      };
      tab.el.addEventListener('transitionend', grown);
      setTimeout(scrollActiveIntoView, U.cssMs('--dur-base') + 40);
    }

    if (o.activate !== false) activate(tab.id, { focus: o.focus });
    else if (!o.lazy) ensureWebview(tab);
    layoutSoon();
    scheduleSave();
    NB.bus.emit('tabs-changed');
    return tab;
  }

  function newTab(options) {
    var o = options || {};
    return create({ url: o.url || U.NEWTAB, index: o.index, activate: true, focus: o.url ? 'page' : 'omnibox' });
  }

  /* ---------- activate ---------- */
  function focusPage() {
    var tab = active();
    var wv = tab && tab.webview;
    if (wv && typeof wv.focus === 'function') wv.focus();
    /* nothing to focus yet (lazy tab, or no webview support): at least leave the chrome control */
    if (document.activeElement !== wv && document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    /* a webview that is still attaching cannot pass focus on to its page yet; hand it over when ready */
    if (tab) tab.focusWhenReady = !!wv && (!tab.ready || document.activeElement !== wv);
  }

  function activate(id, options) {
    var o = options || {};
    var tab = byId[id];
    if (!tab) return;
    var previous = active();
    var focusedTab = document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('tab');
    if (previous !== tab) {
      activeId = id;
      if (NB.pop.current && !NB.pop.current.keepOnTabSwitch) NB.pop.close('tab-switch');
      setStatus('');
      list.forEach(function (t) {
        var selected = t === tab;
        t.el.setAttribute('aria-selected', selected ? 'true' : 'false');
        t.el.tabIndex = selected ? 0 : -1;
        t.panel.classList.toggle('active', selected);
      });
      ensureWebview(tab);
      scrollActiveIntoView();
      NB.bus.emit('tab-activated', tab, previous);
      scheduleSave();
    }
    if (o.focus === false) return;
    if (o.focus === 'omnibox' && NB.omnibox) NB.omnibox.focus();
    else if (o.focus === 'tab' || (focusedTab && o.focus !== 'page')) tab.el.focus({ preventScroll: true });
    else if (U.isNewTab(tab.url) && !tab.pendingUrl && o.focus !== 'page' && NB.omnibox) NB.omnibox.focus();
    else focusPage();
  }

  /* ---------- close / reopen ---------- */
  function close(id, options) {
    var o = options || {};
    var tab = byId[id];
    if (!tab) return;
    if (list.length === 1) {
      scheduleSave.cancel();
      /* o.moved: the tab lives on in another window, which saves it with its own session */
      if (!o.moved) saveNow();
      U.safe(NB.api.win.close());
      return;
    }
    var index = list.indexOf(tab);
    if (!o.moved) {
      closedStack.push({ url: sessionUrl(tab), title: titleOf(tab), pinned: tab.pinned, index: index, favicon: tab.favicon });
      if (closedStack.length > 25) closedStack.shift();
    }
    NB.bus.emit('tab-closing', tab);

    if (o.viaPointer && !tab.pinned && !U.reducedMotion()) freezeWidths();
    list.splice(index, 1);
    delete byId[id];
    if (activeId === id) {
      activeId = null;
      var next = list[index] || list[index - 1];
      activate(next.id, { focus: o.focus });
    }
    tab.panel.remove();
    tab.webview = null;
    var el = tab.el;
    el.setAttribute('aria-hidden', 'true');
    el.removeAttribute('id');
    if (U.reducedMotion() || tab.pinned) {
      el.remove();
    } else {
      el.style.flex = '';
      el.style.minWidth = '';
      el.style.maxWidth = '';
      el.classList.add('tab-leaving');
      setTimeout(function () { el.remove(); layoutSoon(); }, U.cssMs('--dur-fast') + 30);
    }
    if (!o.silent) NB.announce('Tab closed');
    layoutSoon();
    scheduleSave();
    NB.bus.emit('tabs-changed');
  }

  function closeMany(tabs, keep) {
    if (!tabs.length) return;
    if (keep && tabs.indexOf(active()) >= 0) activate(keep.id, { focus: false });
    tabs.forEach(function (t) {
      close(t.id, { silent: true, focus: false });
    });
  }

  function reopen() {
    var entry = closedStack.pop();
    if (!entry) return null;
    return create({ url: entry.url, title: entry.title, favicon: entry.favicon, pinned: entry.pinned, index: entry.index, activate: true, focus: 'page' });
  }

  /* ---------- navigation ---------- */
  function navigate(tab, url) {
    if (!tab || !url) return;
    tab.draft = null;
    if (NB.pop.current && NB.pop.current.mode === 'passive' && !NB.pop.current.sticky) NB.pop.close('silent');
    if (!tab.webview) {
      tab.url = url;
      tab.title = '';
      tab.favicon = '';
      if (tab.id === activeId) ensureWebview(tab);
      updated(tab);
      NB.bus.emit('tab-navigated', tab);
      scheduleSave();
      return;
    }
    tab.pendingUrl = url;
    load(tab, url);
    updated(tab);
  }
  function reload(tab, hard) {
    if (!tab) return;
    var info = U.errorInfo(tab.url);
    if (info && ownError(tab) && call(tab, 'canGoToOffset', -1)) {
      /* the entry before our error page is the failed (or crashed) page: retry it in place
         instead of stacking a new entry for every attempt */
      tab.draft = null;
      tab.pendingUrl = info.url || null;
      call(tab, 'goToOffset', -1);
      updated(tab);
      return;
    }
    if (info && info.url) {
      navigate(tab, info.url);
      return;
    }
    if (!tab.webview) {
      if (tab.id === activeId) ensureWebview(tab);
      return;
    }
    call(tab, hard ? 'reloadIgnoringCache' : 'reload');
  }
  function stop(tab) {
    if (!tab) return;
    call(tab, 'stop');
    tab.pendingUrl = null;
    updated(tab);
  }
  function back(tab) {
    if (!tab) return;
    var offset = backOffset(tab);
    if (offset === -1) {
      if (call(tab, 'canGoBack')) call(tab, 'goBack');
    } else if (call(tab, 'canGoToOffset', offset)) {
      call(tab, 'goToOffset', offset);
    }
  }
  function forward(tab) {
    if (tab && call(tab, 'canGoForward')) call(tab, 'goForward');
  }
  function home(tab) {
    navigate(tab, (NB.settings && NB.settings.homeUrl) || U.NEWTAB);
  }

  /* disposition: 'current' | 'new-fg' | 'new-bg' | 'new-window' */
  function openUrl(url, disposition) {
    var tab = active();
    var index = tab ? list.indexOf(tab) + 1 : list.length;
    if (disposition === 'new-window') {
      U.safe(NB.api.win.newWindow(url));
    } else if (disposition === 'new-fg') {
      create({ url: url, index: index, activate: true, focus: 'page' });
    } else if (disposition === 'new-bg') {
      create({ url: url, index: index, activate: false });
    } else if (tab) {
      navigate(tab, url);
      focusPage();
    }
  }
  function dispositionFor(ev) {
    if (!ev) return 'current';
    if (ev.button === 1 || U.modKey(ev)) return 'new-bg';
    if (ev.shiftKey) return 'new-window';
    return 'current';
  }

  /* Switch to a tab already showing the internal page, else open it (7.1). */
  function openInternal(url) {
    var name = U.internalPageName(url);
    var existing = list.filter(function (t) { return !U.isErrorPage(t.url) && U.internalPageName(t.pendingUrl || t.url) === name; })[0];
    if (existing) {
      if (existing.url !== url && /#/.test(url)) navigate(existing, url);
      activate(existing.id, { focus: 'page' });
      return existing;
    }
    var tab = active();
    if (tab && isUntouchedNewTab(tab)) {
      navigate(tab, url);
      focusPage();
      return tab;
    }
    return create({ url: url, activate: true, focus: 'page' });
  }

  /* ---------- tab commands ---------- */
  function duplicate(tab) {
    if (!tab) return null;
    return create({ url: sessionUrl(tab), title: tab.title, favicon: tab.favicon, pinned: tab.pinned, index: list.indexOf(tab) + 1, activate: true, focus: 'page' });
  }
  function togglePin(tab) {
    if (!tab) return;
    releaseFreeze(true);
    list.splice(list.indexOf(tab), 1);
    tab.pinned = !tab.pinned;
    /* end of the pinned group when pinning, start of the unpinned group when unpinning */
    list.splice(pinnedCount(), 0, tab);
    tab.el.removeAttribute('data-narrow');
    renderTab(tab);
    placeTabEl(tab);
    NB.announce(tab.pinned ? 'Tab pinned' : 'Tab unpinned');
    layoutSoon();
    scrollActiveIntoView();
    scheduleSave();
    NB.bus.emit('tabs-changed');
  }
  function setMuted(tab, muted) {
    if (!tab) return;
    tab.muted = !!muted;
    call(tab, 'setAudioMuted', tab.muted);
    updated(tab);
  }
  function moveBy(tab, delta) {
    var group = list.filter(function (t) { return t.pinned === tab.pinned; });
    var i = group.indexOf(tab);
    var j = i + delta;
    if (j < 0 || j >= group.length) return;
    group.splice(i, 1);
    group.splice(j, 0, tab);
    var others = list.filter(function (t) { return t.pinned !== tab.pinned; });
    list = tab.pinned ? group.concat(others) : others.concat(group);
    placeTabEl(tab);
    tab.el.focus({ preventScroll: true });
    scrollActiveIntoView();
    NB.announce('Tab moved to position ' + (list.indexOf(tab) + 1) + ' of ' + list.length);
    scheduleSave();
    NB.bus.emit('tabs-changed');
  }
  function selectRelative(delta, focus) {
    var i = list.indexOf(active());
    if (i < 0 || list.length < 2) return;
    activate(list[(i + delta + list.length) % list.length].id, { focus: focus });
  }
  function selectIndex(n) {
    var tab = n >= 9 ? list[list.length - 1] : list[n - 1];
    if (tab) activate(tab.id);
  }

  /* ---------- moving a tab to another window ----------
     The page cannot change windows: it is opened again there (with its back/forward list, see
     src/main/tabmove.js) and closed here once the other window has it. Until main says so the
     tab stays where it is, so a move that fails loses nothing. */
  function moveState(tab) {
    var id;
    try {
      id = tab.webview && tab.ready && isReal(tab) ? tab.webview.getWebContentsId() : undefined;
    } catch (err) {
      id = undefined;
    }
    return {
      webContentsId: id,
      url: tab.url,
      title: tab.title,
      favicon: tab.favicon && tab.favicon.length < 4096 ? tab.favicon : '',
      pinned: !!tab.pinned,
      muted: !!tab.muted,
      ownErrors: Object.keys(tab.ownErrors).slice(-20)
    };
  }
  function moved(tab, result) {
    if (!result || !result.ok) return false;
    if (byId[tab.id]) {
      close(tab.id, { moved: true, silent: true, focus: false });
      NB.announce(result.where === 'window' ? 'Tab moved to the other window' : 'Tab moved to a new window');
    }
    return true;
  }
  function moveToNewWindow(tab) {
    if (!tab || !byId[tab.id] || list.length < 2) return Promise.resolve(false);
    return U.safe(NB.api.tabs.moveToNewWindow(moveState(tab))).then(function (result) {
      if (moved(tab, result)) return true;
      NB.toast('The tab could not be moved to a new window.');
      return false;
    });
  }

  /* ---- a tab dragged out of the strip (this window is the source) ---- */
  var ghostEl = null;
  var markerEl = null;
  function showGhost(preview, x, y) {
    if (!ghostEl) {
      ghostEl = U.el('div', { class: 'tab-ghost', 'aria-hidden': 'true' }, [U.el('span', { class: 'tab-icon' }), U.el('span', { class: 'tab-title' })]);
      document.body.appendChild(ghostEl);
    }
    if (preview) {
      var box = ghostEl.firstChild;
      box.textContent = '';
      box.dataset.kind = 'glyph';
      box.appendChild(U.icon('globe', 16));
      if (preview.iconEl) {
        /* this window's own tab: show exactly its icon */
        box.dataset.kind = preview.iconEl.dataset.kind === 'spinner' ? 'glyph' : preview.iconEl.dataset.kind;
        if (preview.iconEl.dataset.kind !== 'spinner') {
          box.textContent = '';
          Array.prototype.forEach.call(preview.iconEl.childNodes, function (node) {
            box.appendChild(node.cloneNode(true));
          });
        }
      } else if (preview.favicon) {
        U.faviconSource(preview.favicon, function (usable) {
          if (!usable || !ghostEl || ghostEl.firstChild !== box) return;
          var img = document.createElement('img');
          img.alt = '';
          img.src = usable;
          box.textContent = '';
          box.dataset.kind = 'img';
          box.appendChild(img);
        });
      }
      ghostEl.lastChild.textContent = preview.title || 'Tab';
      flag(ghostEl, 'data-pinned', !!preview.pinned);
    }
    /* the pointer holds the ghost where it would hold a tab: a little in from its left edge */
    ghostEl.style.transform = 'translate(' + Math.round(x - 28) + 'px, ' + Math.round(y - 15) + 'px)';
  }
  function hideGhost() {
    if (ghostEl) ghostEl.remove();
    ghostEl = null;
  }
  var dragMoveQueued = false;
  function reportDragMove() {
    if (dragMoveQueued) return;
    dragMoveQueued = true;
    requestAnimationFrame(function () {
      dragMoveQueued = false;
      if (ghostEl && !dropPreview) U.safe(NB.api.tabs.dragMove());
    });
  }
  var detach = {
    margin: 16,
    band: function () {
      return stripEl.getBoundingClientRect();
    },
    onStart: function (item, ev) {
      var tab = item._tab;
      if (NB.pop.current) NB.pop.close('silent');
      showGhost({ title: titleOf(tab), iconEl: tab.iconEl, pinned: tab.pinned }, ev.clientX, ev.clientY);
      U.safe(NB.api.tabs.dragStart({ title: titleOf(tab), favicon: tab.favicon && tab.favicon.length < 4096 ? tab.favicon : '', pinned: !!tab.pinned }));
    },
    onMove: function (item, ev) {
      showGhost(null, ev.clientX, ev.clientY);
      reportDragMove();
    },
    onStop: function () {
      hideGhost();
      U.safe(NB.api.tabs.dragEnd());
    },
    onDrop: function (item) {
      var tab = item._tab;
      if (!tab || !byId[tab.id]) return;
      /* the only tab can join another window, but there is no point in a new window for it */
      U.safe(NB.api.tabs.drop(moveState(tab), { allowNewWindow: list.length > 1 })).then(function (result) {
        moved(tab, result);
      });
    }
  };

  /* ---- a tab dragged over this window from another one (this window is the target) ---- */
  var dropPreview = false;
  /* Where a tab dropped at (x, y) would go: null outside the tab strip, else its index in the
     list and the x of the gap it would open. Pinned tabs stay among the pinned ones. */
  function dropSlot(x, y, pinned) {
    var strip = stripEl.getBoundingClientRect();
    if (y < strip.top - 8 || y >= strip.bottom + 12 || x < 0 || x >= window.innerWidth) return null;
    var group = list.filter(function (t) { return t.pinned === pinned; });
    var k = 0;
    while (k < group.length) {
      var r = group[k].el.getBoundingClientRect();
      if (x < r.left + r.width / 2) break;
      k++;
    }
    var edge;
    var box = (pinned && group.length ? pinnedEl : tabsEl).getBoundingClientRect();
    if (!group.length) edge = pinned ? tablistEl.getBoundingClientRect().left : box.left;
    else if (k < group.length) edge = group[k].el.getBoundingClientRect().left;
    else edge = group[k - 1].el.getBoundingClientRect().right;
    var height = list[0].el.offsetHeight;
    return {
      index: (pinned ? 0 : pinnedCount()) + k,
      x: U.clamp(edge, box.left, Math.max(box.left, box.right)),
      y: strip.top + (strip.height - height) / 2,
      h: height
    };
  }
  function clearDropPreview() {
    if (!dropPreview) return;
    dropPreview = false;
    hideGhost();
    if (markerEl) markerEl.remove();
    markerEl = null;
    stripEl.removeAttribute('data-drop-target');
  }
  function onForeignDrag(payload) {
    if (!payload || payload.phase !== 'over' || !list.length) {
      clearDropPreview();
      return;
    }
    var preview = payload.preview || {};
    var slot = dropSlot(payload.x, payload.y, !!preview.pinned);
    /* over the strip the ghost hangs just below it, so the tabs and the marker stay in view */
    showGhost(dropPreview ? null : preview, payload.x, slot ? stripEl.getBoundingClientRect().bottom + 19 : payload.y);
    dropPreview = true;
    if (!slot) {
      if (markerEl) markerEl.remove();
      markerEl = null;
      stripEl.removeAttribute('data-drop-target');
      return;
    }
    if (!markerEl) {
      markerEl = U.el('div', { class: 'tab-drop-marker', 'aria-hidden': 'true' });
      document.body.appendChild(markerEl);
    }
    markerEl.style.height = slot.h + 'px';
    markerEl.style.transform = 'translate(' + Math.round(slot.x - 1) + 'px, ' + Math.round(slot.y) + 'px)';
    markerEl.dataset.index = String(slot.index);
    stripEl.setAttribute('data-drop-target', '');
  }
  function onAdopt(payload) {
    clearDropPreview();
    if (!payload || !payload.token || !payload.tab || !list.length) return;
    var t = payload.tab;
    var slot = dropSlot(payload.x, payload.y, !!t.pinned);
    if (!slot) {
      U.safe(NB.api.tabs.adopted(payload.token, { ok: false, reason: 'outside' }));
      return;
    }
    var tab = create({
      url: String(t.url),
      title: t.title,
      favicon: t.favicon,
      pinned: !!t.pinned,
      muted: !!t.muted,
      restore: t.restore,
      ownErrors: t.ownErrors,
      index: slot.index,
      activate: true,
      focus: 'page'
    });
    NB.announce('Tab moved here');
    U.safe(NB.api.tabs.adopted(payload.token, { ok: true, index: list.indexOf(tab) }));
  }
  if (NB.api.on) {
    NB.api.on('tab-drag', onForeignDrag);
    NB.api.on('tab-adopt', onAdopt);
  }

  /* ---------- native tab context menu (8.2) ---------- */
  function contextMenu(tab, position) {
    var index = list.indexOf(tab);
    var context = {
      pinned: tab.pinned,
      muted: tab.muted,
      canReopen: closedStack.length > 0,
      tabCount: list.length,
      hasTabsToRight: list.slice(index + 1).some(function (t) { return !t.pinned; })
    };
    U.safe(NB.api.menu.popup('tab', context, position)).then(function (action) {
      if (!action || !byId[tab.id]) {
        if (action === 'reopen') reopen();
        return;
      }
      var at = list.indexOf(tab);
      switch (action) {
        case 'new-tab-right':
          create({ url: U.NEWTAB, index: at + 1, activate: true, focus: 'omnibox' });
          break;
        case 'move-to-window':
          moveToNewWindow(tab);
          break;
        case 'reload':
          reload(tab, false);
          break;
        case 'duplicate':
          duplicate(tab);
          break;
        case 'pin':
          togglePin(tab);
          break;
        case 'mute':
          setMuted(tab, !tab.muted);
          break;
        case 'close':
          close(tab.id);
          break;
        case 'close-others':
          closeMany(list.filter(function (t) { return t !== tab && !t.pinned; }), tab);
          break;
        case 'close-right':
          closeMany(list.slice(at + 1).filter(function (t) { return !t.pinned; }), tab);
          break;
        case 'reopen':
          reopen();
          break;
      }
    });
  }

  /* ---------- strip events ---------- */
  function tabFromEvent(ev) {
    var el = ev.target.closest && ev.target.closest('.tab');
    return el && el._tab && byId[el._tab.id] ? el._tab : null;
  }
  tablistEl.addEventListener('mousedown', function (ev) {
    /* keep focus where it is; activation decides where focus goes */
    if (ev.button === 0 || ev.button === 1) ev.preventDefault();
  });
  tablistEl.addEventListener('click', function (ev) {
    var tab = tabFromEvent(ev);
    if (!tab) return;
    if (ev.target.closest('.tab-close')) {
      close(tab.id, { viaPointer: ev.detail > 0 });
    } else if (ev.target.closest('.tab-audio')) {
      setMuted(tab, !tab.muted);
    }
  });
  tablistEl.addEventListener('auxclick', function (ev) {
    var tab = tabFromEvent(ev);
    if (tab && ev.button === 1) {
      ev.preventDefault();
      close(tab.id, { viaPointer: true });
    }
  });
  tablistEl.addEventListener('contextmenu', function (ev) {
    var tab = tabFromEvent(ev);
    if (!tab) return;
    ev.preventDefault();
    contextMenu(tab, { x: Math.round(ev.clientX), y: Math.round(ev.clientY) });
  });
  tablistEl.addEventListener('keydown', function (ev) {
    var tab = tabFromEvent(ev);
    if (!tab || ev.target !== tab.el) return;
    var index = list.indexOf(tab);
    var mod = ev.ctrlKey || ev.metaKey;
    if (mod && ev.shiftKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
      ev.preventDefault();
      moveBy(tab, ev.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (mod || ev.altKey) return;
    var target = null;
    switch (ev.key) {
      case 'ArrowLeft':
        target = list[(index - 1 + list.length) % list.length];
        break;
      case 'ArrowRight':
        target = list[(index + 1) % list.length];
        break;
      case 'Home':
        target = list[0];
        break;
      case 'End':
        target = list[list.length - 1];
        break;
      case 'Delete':
        ev.preventDefault();
        close(tab.id, { focus: 'tab' });
        return;
      case 'Enter':
      case ' ':
        ev.preventDefault();
        activate(tab.id, { focus: 'page' });
        return;
      case 'ContextMenu':
      case 'F10':
        if (ev.key === 'F10' && !ev.shiftKey) return;
        ev.preventDefault();
        var rect = tab.el.getBoundingClientRect();
        contextMenu(tab, { x: Math.round(rect.left), y: Math.round(rect.bottom) });
        return;
      default:
        return;
    }
    ev.preventDefault();
    if (target) activate(target.id, { focus: 'tab' });
  });

  function wireDrag(container, pinned) {
    U.dragReorder({
      container: container,
      selector: '.tab',
      scroller: pinned ? null : tabsEl,
      ignore: '.tab-close, .tab-audio',
      detach: detach,
      onDown: function (item) {
        if (item._tab && byId[item._tab.id]) activate(item._tab.id);
      },
      onStart: function () {
        releaseFreeze(true);
      },
      onCommit: function (item, from, to) {
        var group = list.filter(function (t) { return t.pinned === pinned; });
        var others = list.filter(function (t) { return t.pinned !== pinned; });
        var moved = group.splice(from, 1)[0];
        group.splice(to, 0, moved);
        list = pinned ? group.concat(others) : others.concat(group);
        scheduleSave();
        NB.bus.emit('tabs-changed');
      }
    });
  }
  wireDrag(pinnedEl, true);
  wireDrag(tabsEl, false);

  newTabBtn.addEventListener('click', function () {
    newTab();
  });

  /* ---------- boot ---------- */
  function restore(state) {
    var tabs = state && Array.isArray(state.tabs) && state.tabs.length ? state.tabs : [{ url: U.NEWTAB }];
    var activeIndex = U.clamp(Number(state && state.activeIndex) || 0, 0, tabs.length - 1);
    tablistEl.setAttribute('data-no-anim', '');
    var created = tabs.map(function (t) {
      return create({
        url: (t && t.url) || U.NEWTAB,
        title: t && t.title,
        favicon: t && t.favicon,
        pinned: !!(t && t.pinned),
        /* only a tab moved out of another window brings these (src/main/tabmove.js) */
        muted: !!(t && t.muted),
        restore: t && t.restore,
        ownErrors: t && t.ownErrors,
        activate: false,
        lazy: true,
        animate: false
      });
    });
    /* pinned tabs sort first, so look the active one up by identity */
    activate(created[activeIndex].id);
    booting = false;
    requestAnimationFrame(function () {
      tablistEl.removeAttribute('data-no-anim');
      updateLayout();
      scrollActiveIntoView();
    });
  }

  NB.tabs = {
    get list() {
      return list;
    },
    get activeId() {
      return activeId;
    },
    active: active,
    get: function (id) {
      return byId[id] || null;
    },
    create: create,
    newTab: newTab,
    close: close,
    activate: activate,
    navigate: navigate,
    reload: reload,
    stop: stop,
    back: back,
    forward: forward,
    home: home,
    openUrl: openUrl,
    openInternal: openInternal,
    dispositionFor: dispositionFor,
    duplicate: duplicate,
    moveToNewWindow: moveToNewWindow,
    togglePin: togglePin,
    setMuted: setMuted,
    reopen: reopen,
    canReopen: function () {
      return closedStack.length > 0;
    },
    selectRelative: selectRelative,
    selectIndex: selectIndex,
    displayUrl: displayUrl,
    titleOf: titleOf,
    canBookmark: canBookmark,
    isUntouchedNewTab: isUntouchedNewTab,
    focusPage: focusPage,
    call: call,
    updated: updated,
    setStatus: setStatus,
    restore: restore,
    scheduleSave: scheduleSave
  };
})();
