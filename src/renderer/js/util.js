/* Shared helpers: event bus, safe DOM building, URL logic, formatting, shortcuts, roving focus, drag-reorder. */
(function () {
  'use strict';
  var NB = window.NB;
  var U = (NB.util = {});

  /* ---------- event bus ---------- */
  var listeners = {};
  NB.bus = {
    on: function (name, cb) {
      (listeners[name] || (listeners[name] = [])).push(cb);
    },
    emit: function (name, a, b) {
      (listeners[name] || []).slice().forEach(function (cb) {
        try {
          cb(a, b);
        } catch (err) {
          console.error('[nimbus] listener for "' + name + '" failed', err);
        }
      });
    }
  };

  /* ---------- DOM ---------- */
  U.$ = function (id) {
    return document.getElementById(id);
  };

  /* el('div', {class:'x', text:'safe text', on:{click:fn}, attrs…}, [children]) — never parses HTML. */
  U.el = function (tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        var value = props[key];
        if (value == null || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'on') Object.keys(value).forEach(function (ev) { node.addEventListener(ev, value[ev]); });
        else if (key === 'hidden') node.hidden = !!value;
        else node.setAttribute(key, value === true ? '' : String(value));
      });
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach(function (child) {
        if (child == null || child === false) return;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      });
    }
    return node;
  };

  /* Icons come from the trusted, static icon set; this is the only innerHTML use. */
  U.setIcon = function (span, name, size) {
    if (span.dataset.icon === name && span.dataset.iconSize === String(size || 16) && span.firstChild) return span;
    span.dataset.icon = name;
    span.dataset.iconSize = String(size || 16);
    span.innerHTML = window.nimbusIcon(name, size || 16);
    return span;
  };
  U.icon = function (name, size, className) {
    var span = document.createElement('span');
    span.className = 'icon' + (className ? ' ' + className : '');
    return U.setIcon(span, name, size);
  };
  U.hydrateIcons = function (rootNode) {
    rootNode.querySelectorAll('.icon[data-icon]').forEach(function (span) {
      span.innerHTML = window.nimbusIcon(span.dataset.icon, Number(span.dataset.iconSize) || 16);
    });
  };

  /* ---------- favicon sources ----------
   * A site's icon address may not exist (Chromium guesses /favicon.ico for a page that names
   * none), and an <img> pointed at it would log a failed request in this document. So the
   * browser UI never loads a remote icon itself: main fetches it through the window's own tab
   * session and answers with a data: URL, or '' when there is no usable image.
   * U.faviconSource(src, done) calls done(usableSrc or '') — at once when the answer is known. */
  var faviconData = {};
  var faviconKeys = [];
  var faviconWaiting = {};
  U.faviconSource = function (src, done) {
    if (!src || !/^https?:/i.test(src)) {
      done(src || '');
      return;
    }
    var api = NB.api && NB.api.favicons;
    if (!api) {
      /* standalone preview (mock.js): there is no main process to ask */
      done(src);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(faviconData, src)) {
      done(faviconData[src]);
      return;
    }
    if (faviconWaiting[src]) {
      faviconWaiting[src].push(done);
      return;
    }
    faviconWaiting[src] = [done];
    U.safe(api.resolve(src)).then(function (data) {
      var value = typeof data === 'string' && /^data:image\//i.test(data) ? data : '';
      var waiting = faviconWaiting[src];
      delete faviconWaiting[src];
      if (value) {
        /* misses are not kept here: main remembers them for a while and then looks again */
        faviconData[src] = value;
        faviconKeys.push(src);
        if (faviconKeys.length > 200) delete faviconData[faviconKeys.shift()];
      }
      waiting.forEach(function (cb) {
        cb(value);
      });
    });
  };

  /* A 16px favicon with a glyph fallback when missing or broken. */
  U.favicon = function (src, fallback, size) {
    var box = U.el('span', { class: 'favicon' });
    var px = size || 16;
    function useFallback() {
      box.textContent = '';
      box.appendChild(U.icon(fallback || 'globe', px));
    }
    if (src && /^(https?:|data:image\/|nimbus:|blob:)/i.test(src)) {
      var img = document.createElement('img');
      img.alt = '';
      img.width = px;
      img.height = px;
      img.draggable = false;
      img.addEventListener('error', useFallback);
      box.appendChild(img);
      U.faviconSource(src, function (usable) {
        if (usable) img.src = usable;
        else useFallback();
      });
    } else {
      useFallback();
    }
    return box;
  };

  U.isVisible = function (node) {
    return !!(node && node.isConnected && node.getClientRects().length);
  };
  U.focusables = function (rootNode) {
    return Array.prototype.filter.call(
      rootNode.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
      function (n) {
        return !n.disabled && n.tabIndex >= 0 && U.isVisible(n);
      }
    );
  };
  U.reducedMotion = function () {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  };
  U.cssMs = function (token) {
    var raw = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    var n = parseFloat(raw);
    if (!isFinite(n)) return 0;
    return /ms$/.test(raw) ? n : n * 1000;
  };
  U.debounce = function (fn, ms) {
    var timer = 0;
    function run() {
      var args = arguments;
      clearTimeout(timer);
      timer = setTimeout(function () {
        timer = 0;
        fn.apply(null, args);
      }, ms);
    }
    run.cancel = function () {
      clearTimeout(timer);
      timer = 0;
    };
    run.flush = function () {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
        fn();
      }
    };
    return run;
  };
  U.clamp = function (n, lo, hi) {
    return Math.max(lo, Math.min(hi, n));
  };
  U.safe = function (promise) {
    return Promise.resolve(promise).catch(function (err) {
      console.warn('[nimbus]', err);
      return undefined;
    });
  };

  /* ---------- URLs ---------- */
  U.NEWTAB = 'nimbus://newtab/';
  U.isNewTab = function (url) {
    return /^nimbus:\/\/newtab\/?(?:[?#].*)?$/i.test(url || '');
  };
  U.isInternal = function (url) {
    return /^nimbus:\/\//i.test(url || '');
  };
  /* a page of an installed extension (its options page, for instance) */
  U.isExtension = function (url) {
    return /^chrome-extension:\/\//i.test(url || '');
  };
  U.isErrorPage = function (url) {
    return /^nimbus:\/\/error\//i.test(url || '');
  };
  U.errorInfo = function (url) {
    if (!U.isErrorPage(url)) return null;
    var q = url.indexOf('?');
    var params = new URLSearchParams(q >= 0 ? url.slice(q + 1).split('#')[0] : '');
    return { url: params.get('url') || '', code: parseInt(params.get('code') || '0', 10) || 0, desc: params.get('desc') || '' };
  };
  U.errorPageUrl = function (failedUrl, code, desc) {
    return 'nimbus://error/?url=' + encodeURIComponent(failedUrl || '') + '&code=' + encodeURIComponent(String(code)) + '&desc=' + encodeURIComponent(desc || '');
  };
  U.internalPageName = function (url) {
    var m = /^nimbus:\/\/([a-z0-9-]+)/i.exec(url || '');
    return m ? m[1].toLowerCase() : '';
  };
  U.parse = function (url) {
    try {
      return new URL(url);
    } catch (err) {
      return null;
    }
  };
  U.hostOf = function (url) {
    var m = /^[a-z][a-z0-9+.-]*:\/\/([^\/?#]*)/i.exec(url || '');
    if (!m) return '';
    return m[1].replace(/^[^@]*@/, '').toLowerCase();
  };
  /* host (with port when not default) for the permission title */
  U.originHost = function (origin) {
    var parsed = U.parse(origin);
    return parsed && parsed.host ? parsed.host : String(origin || '');
  };

  /* Clean URL (5.4): {host, rest}. host is shown in primary, rest in tertiary. */
  U.cleanParts = function (url) {
    var text = String(url || '');
    if (!text || U.isNewTab(text)) return { host: '', rest: '' };
    var m = /^https?:\/\/([^\/?#]*)(.*)$/i.exec(text);
    if (m) {
      var rest = m[2] === '/' ? '' : m[2];
      return { host: m[1].replace(/^www\./i, ''), rest: rest };
    }
    m = /^(nimbus:\/\/[^\/?#]*)(.*)$/i.exec(text);
    if (m) return { host: m[1], rest: m[2] === '/' ? '' : m[2] };
    return { host: text, rest: '' };
  };
  U.cleanUrl = function (url) {
    var parts = U.cleanParts(url);
    return parts.host + parts.rest;
  };
  /* For de-duplication (6.3.3): lower-case host, no scheme, no www., no fragment, no trailing slash. */
  U.normalizeUrl = function (url) {
    var text = String(url || '').replace(/#.*$/, '');
    var m = /^([a-z][a-z0-9+.-]*:\/\/)?([^\/?]*)(.*)$/i.exec(text);
    if (!m) return text;
    return (m[2].toLowerCase().replace(/^www\./, '') + m[3]).replace(/\/+$/, '');
  };
  /* URL without scheme and www. — the "u" of 6.3.3 */
  U.stripScheme = function (url) {
    return String(url || '').replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^www\./i, '');
  };

  U.engine = function () {
    var s = NB.settings || {};
    var list = Array.isArray(s.searchEngines) ? s.searchEngines : [];
    var found = list.filter(function (e) { return e && e.id === s.searchEngine; })[0] || list[0];
    return found || { id: 'duckduckgo', name: 'DuckDuckGo', searchUrl: 'https://duckduckgo.com/?q=%s' };
  };
  U.searchUrl = function (query) {
    return String(U.engine().searchUrl || '').replace('%s', encodeURIComponent(query));
  };

  var FILE_EXT = ('js ts jsx tsx json css scss html htm xml yml yaml toml ini cfg conf log txt csv pdf ' +
    'doc docx xls xlsx ppt pptx png jpg jpeg gif svg webp mp3 mp4 avi rar tar gz exe dll ' +
    'bat cmd c h cpp hpp cs java kt go rb php lua sql').split(' ');
  var LABEL = /^[\p{L}\p{N}]([\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;

  /* 6.3.1 — identical to the new tab page's implementation. */
  U.resolveInput = function (text) {
    var t = String(text == null ? '' : text).trim();
    function search(q) {
      return { kind: 'search', url: U.searchUrl(q), query: q };
    }
    function url(u) {
      return { kind: 'url', url: u };
    }
    if (!t) return null;
    if (t.charAt(0) === '?') {
      var q = t.slice(1).trim();
      return q ? search(q) : null;
    }
    if (/^javascript:/i.test(t)) return search(t);
    var hasSpace = /\s/.test(t);
    if ((!hasSpace && /^(https?:\/\/|file:\/\/|nimbus:\/\/|chrome-extension:\/\/|view-source:)/i.test(t)) || t === 'about:blank') return url(t);
    if (hasSpace) return search(t);

    var cut = t.search(/[\/?#]/);
    var authority = cut < 0 ? t : t.slice(0, cut);
    var rest = cut < 0 ? '' : t.slice(cut);
    if (authority.indexOf('@') >= 0) return search(t);
    var host = authority;
    var port = '';
    var colon = authority.lastIndexOf(':');
    if (colon >= 0 && /^\d{1,5}$/.test(authority.slice(colon + 1))) {
      host = authority.slice(0, colon);
      port = authority.slice(colon + 1);
    }
    if (host.toLowerCase() === 'localhost') return url('http://' + t);
    var ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4 && ipv4.slice(1).every(function (n) { return Number(n) <= 255; })) return url('http://' + t);
    if (/^\[[0-9a-f:.]+\]$/i.test(host) && host.indexOf(':') >= 0) return url('http://' + t);

    var labels = host.split('.');
    var allValid = host.length > 0 && labels.every(function (l) { return LABEL.test(l); });
    if (host.indexOf('.') >= 0 && allValid) {
      var tld = labels[labels.length - 1].toLowerCase();
      if (/^\p{L}{2,}$/u.test(tld) || /^xn--/.test(tld)) {
        if (FILE_EXT.indexOf(tld) >= 0 && !rest && !port) return search(t);
        return url('https://' + t);
      }
      return search(t);
    }
    if (labels.length === 1 && allValid && (port || rest.charAt(0) === '/')) return url('http://' + t);
    return search(t);
  };

  /* ---------- formatting (10.7) ---------- */
  U.formatSize = function (bytes) {
    var n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return Math.round(n) + ' B';
    var units = ['KB', 'MB', 'GB'];
    var value = n / 1024;
    var unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    var text;
    if (units[unit] === 'GB') text = value.toFixed(2);
    else if (value >= 100) text = String(Math.round(value));
    else text = value.toFixed(1).replace(/\.0$/, '');
    return text + ' ' + units[unit];
  };
  U.formatSpeed = function (bytesPerSecond) {
    return U.formatSize(bytesPerSecond) + '/s';
  };
  U.formatTimeLeft = function (seconds) {
    if (!isFinite(seconds) || seconds < 0) return '';
    var s = Math.max(1, Math.round(seconds));
    if (s < 60) return s + ' s left';
    var minutes = Math.round(s / 60);
    if (minutes < 60) return minutes + ' min left';
    var hours = Math.floor(minutes / 60);
    var rem = minutes % 60;
    return hours + ' h' + (rem ? ' ' + rem + ' min' : '') + ' left';
  };
  U.middleTruncate = function (text, max) {
    var str = String(text || '');
    var limit = max || 34;
    if (str.length <= limit) return str;
    var tail = str.slice(-12);
    var head = str.slice(0, Math.max(1, limit - 13));
    return head + '…' + tail;
  };

  /* ---------- shortcuts (7.3): one table keyed by command name ---------- */
  var SHORTCUTS = {
    'new-tab': ['Ctrl+T', 'Cmd+T'],
    'new-window': ['Ctrl+N', 'Cmd+N'],
    'new-private-window': ['Ctrl+Shift+N', 'Cmd+Shift+N'],
    'close-tab': ['Ctrl+W', 'Cmd+W'],
    'reopen-tab': ['Ctrl+Shift+T', 'Cmd+Shift+T'],
    'focus-omnibox': ['Ctrl+L', 'Cmd+L'],
    'find': ['Ctrl+F', 'Cmd+F'],
    'find-next': ['Ctrl+G', 'Cmd+G'],
    'find-prev': ['Ctrl+Shift+G', 'Cmd+Shift+G'],
    'reload': ['Ctrl+R', 'Cmd+R'],
    'hard-reload': ['Ctrl+Shift+R', 'Cmd+Shift+R'],
    'back': ['Alt+Left', 'Cmd+['],
    'forward': ['Alt+Right', 'Cmd+]'],
    'home': ['Alt+Home', 'Cmd+Shift+H'],
    'zoom-in': ['Ctrl+Plus', 'Cmd+Plus'],
    'zoom-out': ['Ctrl+-', 'Cmd+-'],
    'zoom-reset': ['Ctrl+0', 'Cmd+0'],
    'bookmark-page': ['Ctrl+D', 'Cmd+D'],
    'toggle-bookmarks-bar': ['Ctrl+Shift+B', 'Cmd+Shift+B'],
    'open-history': ['Ctrl+H', 'Cmd+Y'],
    'open-downloads': ['Ctrl+J', 'Cmd+Shift+J'],
    'open-bookmarks': ['Ctrl+Shift+O', 'Cmd+Alt+B'],
    'open-settings': ['Ctrl+,', 'Cmd+,'],
    'print': ['Ctrl+P', 'Cmd+P'],
    'view-source': ['Ctrl+U', 'Cmd+Alt+U'],
    'devtools': ['F12', 'Cmd+Alt+I'],
    'fullscreen': ['F11', 'Ctrl+Cmd+F'],
    'mute-tab': ['Ctrl+M', 'Ctrl+M'],
    'profile-menu': ['Ctrl+Shift+M', 'Cmd+Shift+M']
  };
  var MAC_SYMBOL = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Cmd: '⌘' };
  var MAC_ORDER = ['Ctrl', 'Alt', 'Shift', 'Cmd'];
  var MAC_KEYS = { Left: '←', Right: '→', Plus: '+' };
  U.shortcut = function (command) {
    var entry = SHORTCUTS[command];
    if (!entry) return '';
    if (!NB.isMac) return entry[0];
    if (!entry[1]) return '';
    var parts = entry[1].split('+');
    var key = parts.pop();
    if (key === '' && parts.length) key = '+';
    var mods = MAC_ORDER.filter(function (m) { return parts.indexOf(m) >= 0; }).map(function (m) { return MAC_SYMBOL[m]; }).join('');
    return mods + (MAC_KEYS[key] || key);
  };
  U.tooltip = function (label, command) {
    var sc = command ? U.shortcut(command) : '';
    return sc ? label + ' (' + sc + ')' : label;
  };
  U.setLabel = function (button, label, command) {
    button.setAttribute('aria-label', label);
    button.title = U.tooltip(label, command);
  };
  /* Ctrl on Windows/Linux, Cmd on macOS */
  U.modKey = function (ev) {
    return NB.isMac ? ev.metaKey : ev.ctrlKey;
  };

  /* ---------- roving focus for toolbars (6.8) ---------- */
  U.roving = function (container, selector) {
    function items() {
      return Array.prototype.filter.call(container.querySelectorAll(selector), function (n) {
        return !n.disabled && n.getAttribute('aria-hidden') !== 'true' && U.isVisible(n);
      });
    }
    function fix() {
      var list = items();
      var all = container.querySelectorAll(selector);
      var current = list.filter(function (n) { return n.tabIndex === 0; })[0] || list[0];
      Array.prototype.forEach.call(all, function (n) {
        n.tabIndex = n === current ? 0 : -1;
      });
    }
    container.addEventListener('focusin', function (ev) {
      var target = ev.target.closest(selector);
      if (!target || !container.contains(target)) return;
      Array.prototype.forEach.call(container.querySelectorAll(selector), function (n) {
        n.tabIndex = n === target ? 0 : -1;
      });
    });
    container.addEventListener('keydown', function (ev) {
      if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
      var target = ev.target.closest(selector);
      if (!target || ev.target !== target) return;
      var list = items();
      var i = list.indexOf(target);
      if (i < 0) return;
      var next = -1;
      if (ev.key === 'ArrowRight') next = (i + 1) % list.length;
      else if (ev.key === 'ArrowLeft') next = (i - 1 + list.length) % list.length;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = list.length - 1;
      if (next < 0) return;
      ev.preventDefault();
      list[next].focus();
    });
    fix();
    return { fix: fix, items: items };
  };

  /* ---------- pointer drag-reorder (6.6), shared by tabs and bookmark chips ----------
   * options: container, selector, scroller (optional), ignore (selector for inner controls),
   *          onDown(item, ev), onStart(item), onEnd(), onCommit(item, fromIndex, toIndex)
   * Returns { wasDragged() } so click handlers can ignore the click that ends a drag.
   *
   * Escape cancels a drag. Pressing a tab activates it, which moves keyboard focus into its
   * page, so the key usually never reaches this document: main reports an Escape pressed in a
   * page as the 'escape' command, and that calls U.cancelDrag(). */
  var dragCancellers = [];
  U.cancelDrag = function () {
    return dragCancellers.reduce(function (any, cancel) {
      return cancel() || any;
    }, false);
  };
  U.dragReorder = function (options) {
    var container = options.container;
    var drag = null;
    var draggedAt = 0;

    function gapOf() {
      var gap = parseFloat(getComputedStyle(container).columnGap);
      return isFinite(gap) ? gap : 0;
    }

    /* options.detach (tabs only): the item leaves its container when the pointer goes further
       than `margin` above or below the band the container sits in, or out of the window
       sideways. While detached nothing is reordered; the owner shows what is being dragged and
       decides on release what a drop there means. Coming back into the band resumes reordering. */
    function outside(ev, margin) {
      var band = options.detach.band();
      return ev.clientY < band.top - margin || ev.clientY >= band.bottom + margin ||
        ev.clientX < -margin || ev.clientX >= window.innerWidth + margin;
    }
    function setDetached(on, ev) {
      drag.detached = on;
      if (on) {
        drag.items.forEach(function (n) {
          n.style.transform = '';
        });
        drag.item.setAttribute('data-detached', '');
        options.detach.onStart(drag.item, ev);
      } else {
        drag.item.removeAttribute('data-detached');
        options.detach.onStop(drag.item);
      }
    }

    function begin() {
      var items = Array.prototype.filter.call(container.querySelectorAll(options.selector), function (n) {
        return n.parentNode === container && !n.classList.contains('tab-leaving');
      });
      drag.items = items;
      drag.index = items.indexOf(drag.item);
      drag.rects = items.map(function (n) {
        var r = n.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width, mid: r.left + r.width / 2 };
      });
      drag.gap = gapOf();
      drag.scroll0 = options.scroller ? options.scroller.scrollLeft : 0;
      drag.active = true;
      drag.target = drag.index;
      drag.item.setAttribute('data-dragging', '');
      if (options.onStart) options.onStart(drag.item);
      tick();
    }

    function layout() {
      if (!drag || !drag.active) return;
      var me = drag.rects[drag.index];
      var scrollDelta = options.scroller ? options.scroller.scrollLeft - drag.scroll0 : 0;
      var min = drag.rects[0].left - me.left;
      var max = drag.rects[drag.rects.length - 1].right - me.width - me.left;
      var tx = U.clamp(drag.dx + scrollDelta, min, max);
      drag.tx = tx;
      drag.item.style.transform = 'translateX(' + tx + 'px)';
      var centre = me.mid + tx;
      var shift = me.width + drag.gap;
      var target = drag.index;
      drag.items.forEach(function (n, j) {
        if (j === drag.index) return;
        var offset = 0;
        /* inclusive: at the clamped ends the centre lands exactly on the neighbour's midpoint */
        if (j < drag.index && centre <= drag.rects[j].mid + 0.5) {
          offset = shift;
          target--;
        } else if (j > drag.index && centre >= drag.rects[j].mid - 0.5) {
          offset = -shift;
          target++;
        }
        n.style.transform = offset ? 'translateX(' + offset + 'px)' : '';
      });
      drag.target = target;
    }

    function tick() {
      if (!drag || !drag.active) return;
      var scroller = options.scroller;
      if (!drag.detached && scroller && scroller.scrollWidth > scroller.clientWidth + 1) {
        var box = scroller.getBoundingClientRect();
        if (drag.x < box.left + 32 && scroller.scrollLeft > 0) scroller.scrollLeft -= 8;
        else if (drag.x > box.right - 32 && scroller.scrollLeft < scroller.scrollWidth - scroller.clientWidth) scroller.scrollLeft += 8;
        layout();
      }
      drag.raf = requestAnimationFrame(tick);
    }

    function cleanup() {
      if (!drag) return;
      cancelAnimationFrame(drag.raf);
      clearTimeout(drag.timer);
      var d = drag;
      drag = null;
      if (d.items) {
        d.items.forEach(function (n) {
          n.style.transform = '';
        });
      }
      d.item.removeAttribute('data-dragging');
      d.item.removeAttribute('data-settling');
      if (d.detached) {
        d.item.removeAttribute('data-detached');
        options.detach.onStop(d.item);
      }
      try {
        d.item.releasePointerCapture(d.pointerId);
      } catch (err) { /* already released */ }
      document.removeEventListener('keydown', onKey, true);
      if (d.active && options.onEnd) options.onEnd();
    }

    function finish(commit) {
      if (!drag) return;
      if (!drag.active) {
        cleanup();
        return;
      }
      if (drag.settling) return;
      if (drag.detached) {
        /* the item never left its place in the container: there is nothing to settle */
        var detached = drag.item;
        draggedAt = Date.now();
        cleanup();
        if (commit) options.detach.onDrop(detached);
        return;
      }
      drag.settling = true;
      cancelAnimationFrame(drag.raf);
      draggedAt = Date.now();
      var d = drag;
      var from = d.index;
      var to = commit ? d.target : from;
      var me = d.rects[from];
      /* Transforms are relative to the item's own layout box, so scrolling does not change the slot offset. */
      var slot = 0;
      if (to > from) slot = d.rects[to].right - me.width - me.left;
      else if (to < from) slot = d.rects[to].left - me.left;
      if (!commit) {
        d.items.forEach(function (n, j) {
          if (j !== from) n.style.transform = '';
        });
      }
      d.item.setAttribute('data-settling', '');
      d.item.style.transform = 'translateX(' + slot + 'px)';
      d.timer = setTimeout(function () {
        var item = d.item;
        /* Commit to the DOM with every transform cleared in the same frame, without transitions. */
        container.setAttribute('data-reordering', '');
        d.items.forEach(function (n) {
          n.style.transition = 'none';
        });
        cleanup();
        if (to !== from) {
          var ref = to > from ? d.items[to].nextSibling : d.items[to];
          container.insertBefore(item, ref);
          options.onCommit(item, from, to);
        }
        void container.offsetWidth;
        d.items.forEach(function (n) {
          n.style.transition = '';
        });
        container.removeAttribute('data-reordering');
      }, U.cssMs('--dur-base') + 20);
    }

    function onKey(ev) {
      if (ev.key === 'Escape' && drag && drag.active) {
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      }
    }

    container.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0 || drag) return;
      var item = ev.target.closest(options.selector);
      if (!item || item.parentNode !== container) return;
      if (options.ignore && ev.target.closest(options.ignore)) return;
      if (options.onDown) options.onDown(item, ev);
      drag = { item: item, pointerId: ev.pointerId, startX: ev.clientX, x: ev.clientX, dx: 0, active: false };
      try {
        item.setPointerCapture(ev.pointerId);
      } catch (err) { /* synthetic pointer */ }
      document.addEventListener('keydown', onKey, true);
    });
    container.addEventListener('pointermove', function (ev) {
      if (!drag || ev.pointerId !== drag.pointerId || drag.settling) return;
      drag.x = ev.clientX;
      drag.dx = ev.clientX - drag.startX;
      if (!drag.active) {
        if (Math.abs(drag.dx) < 6 && !(options.detach && outside(ev, options.detach.margin))) return;
        begin();
      }
      if (options.detach) {
        var out = outside(ev, drag.detached ? 0 : options.detach.margin);
        if (out !== !!drag.detached) setDetached(out, ev);
        if (drag.detached) {
          options.detach.onMove(drag.item, ev);
          return;
        }
      }
      layout();
    });
    container.addEventListener('pointerup', function (ev) {
      if (drag && ev.pointerId === drag.pointerId) finish(true);
    });
    container.addEventListener('pointercancel', function (ev) {
      if (drag && ev.pointerId === drag.pointerId) finish(false);
    });
    dragCancellers.push(function () {
      if (!drag || !drag.active || drag.settling) return false;
      finish(false);
      return true;
    });

    return {
      wasDragged: function () {
        return Date.now() - draggedAt < 400;
      }
    };
  };
})();
