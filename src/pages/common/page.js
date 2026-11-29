/* ==========================================================================
 * Nimbus internal pages: shared kit  (nimbus://common/page.js)
 *
 * Classic script. Exposes window.PageKit:
 *   api                     window.nimbusPage, or the standalone mock (mock.js)
 *   settings / onSettings   current Settings object and change subscription
 *   el, icon, favicon       DOM builders (text only; never HTML from data)
 *   faviconSource           a site icon as a data: URL from main (never loaded by the page)
 *   resolveInput            DESIGN_SPEC 6.3.1, identical to the address bar
 *   format helpers          DESIGN_SPEC 10.7
 *   dialog, confirm, menu, toast, emptyState, loadingState, searchField,
 *   clearDataDialog, link, removeRow, copyText, updateSettings
 * ========================================================================== */
(function () {
  'use strict';

  var api = window.nimbusPage || window.NimbusMockPage || null;
  var isPrivate = !!(api && (api.isPrivate || (api.bootstrap && api.bootstrap.isPrivate)));
  var uid = 0;

  function nextId(prefix) {
    uid += 1;
    return (prefix || 'pk') + '-' + uid;
  }

  /* ------------------------------------------------------------------ DOM */

  function append(node, children) {
    if (children === null || children === undefined || children === false) return;
    if (Array.isArray(children)) {
      for (var i = 0; i < children.length; i++) append(node, children[i]);
    } else if (children instanceof Node) {
      node.appendChild(children);
    } else {
      node.appendChild(document.createTextNode(String(children)));
    }
  }

  /** el('div', {class:'x', onclick: fn, hidden: true}, [children | 'text']) */
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === null || value === undefined || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = String(value);
        else if (key.slice(0, 2) === 'on' && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else if (value === true) node.setAttribute(key, '');
        else node.setAttribute(key, String(value));
      });
    }
    append(node, children);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  /** <span class="icon"> holding a glyph from the trusted, static icon set. */
  function icon(name, size, className) {
    var span = document.createElement('span');
    span.className = 'icon' + (className ? ' ' + className : '');
    setIcon(span, name, size);
    return span;
  }

  function setIcon(span, name, size) {
    span.innerHTML = typeof window.nimbusIcon === 'function' ? window.nimbusIcon(name, size || 16) : '';
    span.setAttribute('data-icon-name', name);
  }

  /** Fill every static <span data-icon="name" data-icon-size="n"> under root. */
  function hydrateIcons(root) {
    var nodes = (root || document).querySelectorAll('[data-icon]');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      setIcon(node, node.getAttribute('data-icon'), Number(node.getAttribute('data-icon-size')) || 16);
      node.removeAttribute('data-icon');
    }
  }

  function debounce(fn, wait) {
    var timer = 0;
    function debounced() {
      var args = arguments;
      var self = this;
      clearTimeout(timer);
      timer = setTimeout(function () {
        timer = 0;
        fn.apply(self, args);
      }, wait);
    }
    debounced.cancel = function () {
      clearTimeout(timer);
      timer = 0;
    };
    return debounced;
  }

  function reducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  /* ----------------------------------------------------------------- URLs */

  function parseUrl(url) {
    try {
      return new URL(String(url));
    } catch (err) {
      return null;
    }
  }

  /** Host for display (no leading www.), or '' when the URL has none. */
  function hostOf(url) {
    var parsed = parseUrl(url);
    if (!parsed || !parsed.host) return '';
    return parsed.host.replace(/^www\./i, '');
  }

  /** DESIGN_SPEC 5.4 clean URL: { host, rest, text }. */
  function cleanUrlParts(url) {
    var raw = String(url === null || url === undefined ? '' : url);
    var match = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(raw);
    if (match) {
      var host = match[2].replace(/^www\./i, '');
      var rest = match[3] === '/' ? '' : match[3];
      return { host: host, rest: rest, text: host + rest };
    }
    match = /^(nimbus:\/\/[^/?#]*)(.*)$/i.exec(raw);
    if (match) {
      var tail = match[2] === '/' ? '' : match[2];
      return { host: match[1], rest: tail, text: match[1] + tail };
    }
    return { host: raw, rest: '', text: raw };
  }

  function cleanUrl(url) {
    return cleanUrlParts(url).text;
  }

  /** DESIGN_SPEC 6.3.3: lower-case host, no scheme, no www., no fragment, no trailing slash. */
  function normalizeUrl(url) {
    var raw = String(url === null || url === undefined ? '' : url).trim();
    var hash = raw.indexOf('#');
    if (hash !== -1) raw = raw.slice(0, hash);
    raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    var cut = raw.search(/[/?]/);
    var host = (cut === -1 ? raw : raw.slice(0, cut)).toLowerCase().replace(/^www\./, '');
    var rest = cut === -1 ? '' : raw.slice(cut);
    return (host + rest).replace(/\/+$/, '');
  }

  var NAVIGABLE = /^(https?:|nimbus:|about:blank$)/i;
  var NEEDS_HOST = /^(file:|view-source:)/i;
  var OPENABLE = /^(https?:|file:|nimbus:|view-source:|about:blank$)/i;

  /** True when the URL may be opened from an internal page at all. */
  function isOpenable(url) {
    return OPENABLE.test(String(url || ''));
  }

  /** Icon addresses we know how to show (an http(s) one only through faviconSource). */
  function safeImageUrl(url) {
    var value = String(url || '');
    return /^(https?:|nimbus:|blob:|data:image\/)/i.test(value) ? value : '';
  }

  /* ---------- favicon sources ----------
   * A site's icon address may not exist, and the pages' CSP lets no image in from the network.
   * So a page never loads a remote icon itself: main fetches it through the window's own tab
   * session and answers with a data: URL, or '' when there is no usable image.
   * faviconSource(url, done) calls done(usableSrc or '') — at once when the answer is known.
   * Rows built in the same turn are asked for in one call, each address once. */
  var FAVICON_BATCH = 100;   // main looks at no more per call (favicons.js MAX_BATCH)
  var FAVICON_KEPT = 300;
  var faviconData = {};
  var faviconKeys = [];
  var faviconWaiting = {};
  var faviconQueue = [];
  var faviconTimer = 0;
  var faviconAsking = false;

  function faviconSettle(url, data) {
    var value = typeof data === 'string' && /^data:image\//i.test(data) ? data : '';
    var waiting = faviconWaiting[url] || [];
    delete faviconWaiting[url];
    if (value && !Object.prototype.hasOwnProperty.call(faviconData, url)) {
      /* misses are not kept here: main remembers them for a while and then looks again */
      faviconData[url] = value;
      faviconKeys.push(url);
      if (faviconKeys.length > FAVICON_KEPT) delete faviconData[faviconKeys.shift()];
    }
    waiting.forEach(function (done) {
      done(value);
    });
  }

  function faviconFlush() {
    faviconTimer = 0;
    /* one call at a time: the rest of a long list waits for the answer */
    if (faviconAsking) return;
    var batch = faviconQueue.splice(0, FAVICON_BATCH);
    if (!batch.length) return;
    faviconAsking = true;
    var asked;
    try {
      asked = Promise.resolve(api.favicons.resolveAll(batch));
    } catch (err) {
      asked = Promise.resolve([]);
    }
    asked.catch(function () { return []; }).then(function (list) {
      faviconAsking = false;
      batch.forEach(function (url, index) {
        faviconSettle(url, Array.isArray(list) ? list[index] : '');
      });
      if (faviconQueue.length && !faviconTimer) faviconTimer = setTimeout(faviconFlush, 0);
    });
  }

  function faviconSource(url, done) {
    var src = safeImageUrl(url);
    if (!/^https?:/i.test(src)) {
      done(src);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(faviconData, src)) {
      done(faviconData[src]);
      return;
    }
    if (!api || !api.favicons || typeof api.favicons.resolveAll !== 'function') {
      done('');
      return;
    }
    if (faviconWaiting[src]) {
      faviconWaiting[src].push(done);
      return;
    }
    faviconWaiting[src] = [done];
    faviconQueue.push(src);
    if (!faviconTimer) faviconTimer = setTimeout(faviconFlush, 0);
  }

  function openUrl(url, options) {
    if (!isOpenable(url)) return Promise.resolve();
    if (api && typeof api.openUrl === 'function') {
      return Promise.resolve(api.openUrl(url, options || {})).catch(function () {});
    }
    window.location.href = url;
    return Promise.resolve();
  }

  /**
   * Make `anchor` a real link to an untrusted URL. http(s)/nimbus links navigate
   * natively (so Enter, Ctrl+click and middle-click work); schemes Chromium will
   * not follow from a page (file:, view-source:) go through nimbusPage.openUrl;
   * anything else is inert.
   */
  function link(anchor, url) {
    var value = String(url || '');
    if (NAVIGABLE.test(value)) {
      anchor.setAttribute('href', value);
    } else if (NEEDS_HOST.test(value)) {
      anchor.setAttribute('href', '#');
      var open = function (event) {
        if (event.type === 'auxclick' && event.button !== 1) return;
        event.preventDefault();
        var newTab = event.type === 'auxclick' || event.ctrlKey || event.metaKey;
        openUrl(value, { newTab: newTab, background: newTab });
      };
      anchor.addEventListener('click', open);
      anchor.addEventListener('auxclick', open);
    } else {
      anchor.setAttribute('role', 'link');
      anchor.setAttribute('aria-disabled', 'true');
    }
    anchor.setAttribute('rel', 'noreferrer');
    return anchor;
  }

  /* --------------------------------------------- resolveInput (spec 6.3.1) */

  var FILE_EXT = {};
  ('js ts jsx tsx json css scss html htm xml yml yaml toml ini cfg conf log txt csv pdf ' +
    'doc docx xls xlsx ppt pptx png jpg jpeg gif svg webp mp3 mp4 avi rar tar gz exe dll ' +
    'bat cmd c h cpp hpp cs java kt go rb php lua sql').split(' ').forEach(function (ext) {
    FILE_EXT[ext] = true;
  });

  var LABEL_RE = /^[\p{L}\p{N}]([\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
  var FALLBACK_SEARCH_URL = 'https://duckduckgo.com/?q=%s';

  function currentEngine(settings) {
    var s = settings || PageKit.settings || {};
    var engines = Array.isArray(s.searchEngines) ? s.searchEngines : [];
    for (var i = 0; i < engines.length; i++) {
      if (engines[i] && engines[i].id === s.searchEngine) return engines[i];
    }
    return engines[0] || { id: 'duckduckgo', name: 'DuckDuckGo', searchUrl: FALLBACK_SEARCH_URL };
  }

  function isIPv4(host) {
    var parts = host.split('.');
    if (parts.length !== 4) return false;
    return parts.every(function (part) {
      return /^\d{1,3}$/.test(part) && Number(part) <= 255;
    });
  }

  /** resolveInput(text) -> { kind: 'url' | 'search', url } or null. */
  function resolveInput(text, settings) {
    function search(query) {
      var template = currentEngine(settings).searchUrl || FALLBACK_SEARCH_URL;
      return { kind: 'search', url: template.split('%s').join(encodeURIComponent(query)) };
    }
    function url(value) {
      return { kind: 'url', url: value };
    }

    var t = String(text === null || text === undefined ? '' : text).trim();
    if (!t) return null;                                                  // 1
    if (t.charAt(0) === '?') {                                            // 2
      var q = t.slice(1).trim();
      return q ? search(q) : null;
    }
    if (/^javascript:/i.test(t)) return search(t);                        // 3
    var hasSpace = /\s/.test(t);
    if (!hasSpace && (/^(https?:\/\/|file:\/\/|nimbus:\/\/|view-source:)/i.test(t) || t === 'about:blank')) {
      return url(t);                                                      // 4
    }
    if (hasSpace) return search(t);                                       // 5

    var cut = t.search(/[/?#]/);                                          // 6
    var authority = cut === -1 ? t : t.slice(0, cut);
    var rest = cut === -1 ? '' : t.slice(cut);
    if (authority.indexOf('@') !== -1) return search(t);
    var host = authority;
    var port = '';
    var portMatch = /^(.*):(\d{1,5})$/.exec(authority);
    if (portMatch) {
      host = portMatch[1];
      port = portMatch[2];
    }

    if (host.toLowerCase() === 'localhost') return url('http://' + t);    // 7
    if (isIPv4(host) || /^\[[0-9a-f:.]*:[0-9a-f:.]*\]$/i.test(host)) return url('http://' + t); // 8

    var labels = host.split('.');
    var allValid = host.length > 0 && labels.every(function (label) {
      return LABEL_RE.test(label);
    });
    if (host.indexOf('.') !== -1 && allValid) {                           // 9
      var tld = labels[labels.length - 1].toLowerCase();
      if (/^\p{L}{2,}$/u.test(tld) || tld.indexOf('xn--') === 0) {
        if (FILE_EXT[tld] && rest === '' && !port) return search(t);
        return url('https://' + t);
      }
      return search(t);
    }
    if (labels.length === 1 && allValid && (port || rest.charAt(0) === '/')) {
      return url('http://' + t);                                          // 10
    }
    return search(t);                                                     // 11
  }

  /* ------------------------------------------------- formatting (spec 10.7) */

  function trimNumber(value, decimals) {
    var text = value.toFixed(decimals);
    return text.indexOf('.') === -1 ? text : text.replace(/0+$/, '').replace(/\.$/, '');
  }

  /** "512 B", "12.4 KB", "3.2 MB", "1.25 GB" (base 1024). */
  function formatSize(bytes) {
    var n = Number(bytes);
    if (!isFinite(n) || n < 0) n = 0;
    if (n < 1024) return Math.round(n) + ' B';
    var units = ['KB', 'MB', 'GB'];
    var value = n / 1024;
    var unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    if (units[unit] === 'GB') return trimNumber(value, 2) + ' GB';
    if (value >= 99.95) return Math.round(value) + ' ' + units[unit];
    return trimNumber(value, 1) + ' ' + units[unit];
  }

  function formatSpeed(bytesPerSecond) {
    return formatSize(bytesPerSecond) + '/s';
  }

  /** "5 s left", "3 min left", "1 h 20 min left"; '' when unknown. */
  function formatTimeLeft(seconds) {
    var s = Number(seconds);
    if (!isFinite(s) || s < 0) return '';
    s = Math.ceil(s);
    if (s < 60) return Math.max(1, s) + ' s left';
    if (s < 3600) return Math.round(s / 60) + ' min left';
    var hours = Math.floor(s / 3600);
    var minutes = Math.round((s - hours * 3600) / 60);
    if (minutes === 60) {
      hours += 1;
      minutes = 0;
    }
    return minutes ? hours + ' h ' + minutes + ' min left' : hours + ' h left';
  }

  function formatClock(time) {
    return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatLongDate(time) {
    return new Date(time).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  }

  function formatDayMonth(time) {
    return new Date(time).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
  }

  /** Keep the start and the last 12 characters, joined with an ellipsis. */
  function middleTruncate(text, max) {
    var value = String(text === null || text === undefined ? '' : text);
    var limit = Math.max(Number(max) || 40, 16);
    if (value.length <= limit) return value;
    return value.slice(0, limit - 13) + '…' + value.slice(-12);
  }

  function startOfDay(time) {
    var d = new Date(time);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function nextDay(dayStart) {
    var d = new Date(dayStart);
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function plural(count, one, many) {
    return count + ' ' + (count === 1 ? one : many);
  }

  /* ------------------------------------------------------------ components */

  /** 16 px favicon with a glyph fallback when missing or broken. */
  function favicon(url, fallbackIcon, size) {
    var px = size || 16;
    var holder = el('span', { class: 'favicon' });
    var fallback = fallbackIcon || 'globe';
    function useFallback() {
      holder.innerHTML = window.nimbusIcon(fallback, px);
    }
    if (!safeImageUrl(url)) {
      useFallback();
      return holder;
    }
    var img = el('img', { alt: '', width: px, height: px, decoding: 'async' });
    img.addEventListener('error', useFallback, { once: true });
    holder.appendChild(img);
    /* never the site's address itself: see faviconSource */
    faviconSource(url, function (usable) {
      if (usable) img.src = usable;
      else useFallback();
    });
    return holder;
  }

  function emptyState(options) {
    var node = el('div', { class: 'empty-state' }, [
      el('div', { class: 'empty-plate' }, icon(options.icon, 24)),
      el('h2', { class: 'empty-title', text: options.title }),
      options.body ? el('p', { class: 'empty-body', text: options.body }) : null
    ]);
    if (options.button) {
      var button = el('button', { class: 'btn ' + (options.button.primary === false ? 'btn-secondary' : 'btn-primary'), type: 'button' }, [
        options.button.icon ? icon(options.button.icon) : null,
        el('span', { text: options.button.label })
      ]);
      button.addEventListener('click', options.button.onClick);
      node.appendChild(button);
    }
    return node;
  }

  function loadingState(label) {
    var spinner = icon('spinner', 16, 'spinner');
    spinner.setAttribute('data-motion', 'essential');
    return el('div', { class: 'loading-state', role: 'status' }, [spinner, el('span', { text: label || 'Loading…' })]);
  }

  function errorState(title, retry) {
    return emptyState({
      icon: 'alert',
      title: title,
      body: 'Something went wrong. Try again in a moment.',
      button: retry ? { label: 'Try again', icon: 'reload', primary: false, onClick: retry } : null
    });
  }

  /* toast: one at a time, 4 s, pauses while hovered or focused */
  var toastHost = null;
  var toastTimer = 0;
  var toastNode = null;

  function ensureToastHost() {
    if (!toastHost) {
      toastHost = el('div', { class: 'toasts', id: 'page-toasts', role: 'status', 'aria-live': 'polite' });
      document.body.appendChild(toastHost);
    }
    return toastHost;
  }

  function dismissToast(node) {
    var target = node || toastNode;
    if (!target) return;
    if (target === toastNode) {
      clearTimeout(toastTimer);
      toastNode = null;
    }
    target.setAttribute('data-leaving', 'true');
    setTimeout(function () {
      if (target.parentNode) target.parentNode.removeChild(target);
    }, reducedMotion() ? 0 : 120);
  }

  /** toast('Bookmark deleted', { action: { label: 'Undo', run: fn }, duration: 4000 }) */
  function toast(text, options) {
    var host = ensureToastHost();
    if (toastNode) {
      if (toastNode.parentNode) toastNode.parentNode.removeChild(toastNode);
      clearTimeout(toastTimer);
      toastNode = null;
    }
    var node = el('div', { class: 'toast' }, el('span', { class: 'toast-text', text: text }));
    var action = options && options.action;
    if (action) {
      var button = el('button', { class: 'toast-action', type: 'button', text: action.label });
      button.addEventListener('click', function () {
        dismissToast(node);
        action.run();
      });
      node.appendChild(button);
    }
    var hovered = false;
    var focused = false;
    function arm() {
      clearTimeout(toastTimer);
      if (hovered || focused) return;
      toastTimer = setTimeout(function () {
        if (toastNode === node) dismissToast(node);
      }, options && options.duration > 0 ? options.duration : 4000);
    }
    node.addEventListener('pointerenter', function () { hovered = true; arm(); });
    node.addEventListener('pointerleave', function () { hovered = false; arm(); });
    node.addEventListener('focusin', function () { focused = true; arm(); });
    node.addEventListener('focusout', function () { focused = false; arm(); });
    node.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') dismissToast(node);
    });
    host.appendChild(node);
    toastNode = node;
    arm();
    return node;
  }

  /** Copy text to the clipboard; resolves true when it worked. */
  function copyText(text) {
    var value = String(text === null || text === undefined ? '' : text);
    function legacy() {
      var area = el('textarea', { class: 'sr-only', 'aria-hidden': 'true', tabindex: '-1' });
      area.value = value;
      var active = document.activeElement;
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (err) {
        ok = false;
      }
      document.body.removeChild(area);
      if (active && typeof active.focus === 'function') active.focus();
      return ok;
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(value).then(function () { return true; }, legacy);
    }
    return Promise.resolve(legacy());
  }

  /* form fields used by dialogs */
  function buildField(spec) {
    var id = nextId('field');
    var errorId = id + '-error';
    var control;
    var wrap = null;
    if (spec.type === 'select') {
      control = el('select', { class: 'input', id: id, name: spec.name });
      (spec.options || []).forEach(function (option) {
        var node = el('option', { value: option.value, text: option.label });
        if (String(option.value) === String(spec.value)) node.selected = true;
        control.appendChild(node);
      });
      wrap = el('span', { class: 'select' }, [control, icon('chevron-down', 16, 'select-icon')]);
    } else {
      control = el('input', {
        class: 'input', id: id, name: spec.name, type: 'text', autocomplete: 'off',
        spellcheck: spec.spellcheck ? 'true' : 'false', placeholder: spec.placeholder || null
      });
      control.value = spec.value === null || spec.value === undefined ? '' : String(spec.value);
    }
    var error = el('p', { class: 'field-error', id: errorId, hidden: true }, [icon('alert', 14), el('span')]);
    var node = el('div', { class: 'field' }, [
      el('label', { class: 'field-label', for: id, text: spec.label }),
      wrap || control,
      error
    ]);
    function setError(message) {
      if (message) {
        error.lastChild.textContent = message;
        error.hidden = false;
        control.setAttribute('aria-invalid', 'true');
        control.setAttribute('aria-describedby', errorId);
      } else {
        error.hidden = true;
        control.removeAttribute('aria-invalid');
        control.removeAttribute('aria-describedby');
      }
    }
    control.addEventListener('input', function () { setError(''); });
    return {
      spec: spec,
      node: node,
      control: control,
      setError: setError,
      value: function () {
        return spec.type === 'select' ? control.value : control.value.trim();
      }
    };
  }

  /**
   * Modal dialog. Resolves with the field values (object) when confirmed, or
   * null when cancelled.
   *   { title, message, fields:[{name,label,type,value,options,placeholder,validate}],
   *     content: Node, confirmLabel, cancelLabel, danger, busyLabel,
   *     onSubmit(values) -> may return a promise; resolving false keeps it open,
   *     setup({dialog, form, confirm, cancel, fields}) }
   */
  function dialog(options) {
    return new Promise(function (resolve) {
      var trigger = document.activeElement;
      var titleId = nextId('dialog-title');
      var messageId = options.message ? nextId('dialog-message') : null;
      var result = null;
      var busy = false;

      var node = el('dialog', { class: 'dialog', 'aria-labelledby': titleId, 'aria-describedby': messageId });
      var form = el('form', { class: 'dialog-form', novalidate: true, method: 'dialog' });
      form.appendChild(el('h2', { class: 'dialog-title', id: titleId, text: options.title }));
      if (options.message) form.appendChild(el('p', { class: 'dialog-message', id: messageId, text: options.message }));

      var fields = (options.fields || []).map(buildField);
      fields.forEach(function (field) { form.appendChild(field.node); });
      if (options.content) form.appendChild(options.content);

      var failure = el('p', { class: 'field-error', role: 'alert', hidden: true }, [icon('alert', 14), el('span', { text: 'Something went wrong. Try again.' })]);
      form.appendChild(failure);

      var confirmLabel = options.confirmLabel || 'Save';
      var cancel = el('button', { class: 'btn btn-secondary', type: 'button', text: options.cancelLabel || 'Cancel' });
      var confirm = el('button', { class: 'btn ' + (options.danger ? 'btn-danger' : 'btn-primary'), type: 'submit', text: confirmLabel });
      form.appendChild(el('div', { class: 'dialog-footer' }, [cancel, confirm]));
      node.appendChild(form);

      function values() {
        var out = {};
        fields.forEach(function (field) { out[field.spec.name] = field.value(); });
        return out;
      }

      cancel.addEventListener('click', function () {
        if (!busy) node.close();
      });
      node.addEventListener('cancel', function (event) {
        if (busy) event.preventDefault();
      });
      // Tab cycles inside the dialog instead of stepping out to the browser UI.
      node.addEventListener('keydown', function (event) {
        if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
        var stops = Array.prototype.filter.call(
          node.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]'),
          function (item) {
            return !item.disabled && item.tabIndex >= 0 && item.getClientRects().length > 0;
          }
        );
        if (!stops.length) {
          event.preventDefault();
          return;
        }
        var first = stops[0];
        var last = stops[stops.length - 1];
        var active = document.activeElement;
        if (event.shiftKey && (active === first || !node.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !node.contains(active))) {
          event.preventDefault();
          first.focus();
        }
      });
      // Enter submits from every field, including selects and checkboxes.
      form.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
        var target = event.target;
        var tag = target && target.tagName;
        if (tag === 'SELECT' || (tag === 'INPUT' && (target.type === 'checkbox' || target.type === 'radio'))) {
          event.preventDefault();
          if (!confirm.disabled) form.requestSubmit(confirm);
        }
      });
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        if (busy || confirm.disabled) return;
        var current = values();
        var firstInvalid = null;
        fields.forEach(function (field) {
          var message = typeof field.spec.validate === 'function' ? field.spec.validate(current[field.spec.name], current) : '';
          field.setError(message || '');
          if (message && !firstInvalid) firstInvalid = field;
        });
        if (firstInvalid) {
          firstInvalid.control.focus();
          return;
        }
        failure.hidden = true;
        var outcome;
        try {
          outcome = options.onSubmit ? options.onSubmit(current) : true;
        } catch (err) {
          failure.hidden = false;
          return;
        }
        busy = true;
        confirm.disabled = true;
        if (options.busyLabel) confirm.textContent = options.busyLabel;
        Promise.resolve(outcome).then(function (ok) {
          busy = false;
          confirm.disabled = false;
          confirm.textContent = confirmLabel;
          if (ok === false) return;
          result = current;
          node.close();
        }, function () {
          busy = false;
          confirm.disabled = false;
          confirm.textContent = confirmLabel;
          failure.hidden = false;
        });
      });
      node.addEventListener('close', function () {
        if (node.parentNode) node.parentNode.removeChild(node);
        if (trigger && document.contains(trigger) && typeof trigger.focus === 'function') trigger.focus();
        resolve(result);
      });

      document.body.appendChild(node);
      if (typeof options.setup === 'function') {
        options.setup({ dialog: node, form: form, confirm: confirm, cancel: cancel, fields: fields });
      }
      node.showModal();
      if (fields.length) {
        fields[0].control.focus();
        if (typeof fields[0].control.select === 'function') fields[0].control.select();
      } else if (options.danger) {
        cancel.focus();
      } else if (options.initialFocus) {
        options.initialFocus.focus();
      } else {
        confirm.focus();
      }
    });
  }

  /** Destructive confirmation: focus starts on "Cancel". Resolves true/false. */
  function confirmDialog(options) {
    return dialog({
      title: options.title,
      message: options.message,
      confirmLabel: options.confirmLabel || 'Delete',
      danger: options.danger !== false,
      busyLabel: options.busyLabel,
      onSubmit: options.onConfirm
    }).then(function (values) {
      return values !== null;
    });
  }

  /* menu: HTML menu per spec 8.1, modal-light */
  var openMenu = null;

  function closeMenu(restoreFocus) {
    if (openMenu) openMenu.close(restoreFocus !== false);
  }

  /**
   * menu(anchor, items, { align: 'right' | 'left' })
   * item: { label, icon, danger, disabled, title, onSelect }
   *       { type: 'separator' }
   *       { type: 'checkbox', label, checked, onSelect(checked) }   (stays open)
   */
  function menu(anchor, items, options) {
    closeMenu(false);
    var align = (options && options.align) || 'right';
    var catcher = el('div', { class: 'menu-catcher' });
    var node = el('div', { class: 'menu', role: 'menu', 'aria-label': (options && options.label) || anchor.getAttribute('aria-label') || 'Menu' });
    var rows = [];
    var closed = false;

    function enabledRows() {
      return rows.filter(function (row) { return row.getAttribute('aria-disabled') !== 'true'; });
    }

    function close(restoreFocus) {
      if (closed) return;
      closed = true;
      openMenu = null;
      anchor.setAttribute('aria-expanded', 'false');
      document.removeEventListener('keydown', onKeydown, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onResize);
      if (catcher.parentNode) catcher.parentNode.removeChild(catcher);
      if (node.parentNode) node.parentNode.removeChild(node);
      if (restoreFocus && document.contains(anchor)) anchor.focus();
    }

    function onResize() {
      close(true);
    }

    function focusRow(row) {
      if (row) row.focus();
    }

    function move(delta) {
      var list = enabledRows();
      if (!list.length) return;
      var index = list.indexOf(document.activeElement);
      var next = index === -1 ? (delta > 0 ? 0 : list.length - 1) : (index + delta + list.length) % list.length;
      focusRow(list[next]);
    }

    function onKeydown(event) {
      var list = enabledRows();
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      } else if (event.key === 'Tab') {
        event.preventDefault();
        close(true);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        move(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        move(-1);
      } else if (event.key === 'Home' || event.key === 'PageUp') {
        event.preventDefault();
        focusRow(list[0]);
      } else if (event.key === 'End' || event.key === 'PageDown') {
        event.preventDefault();
        focusRow(list[list.length - 1]);
      } else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        var letter = event.key.toLowerCase();
        var start = list.indexOf(document.activeElement);
        for (var i = 1; i <= list.length; i++) {
          var candidate = list[(start + i + list.length) % list.length];
          if ((candidate.getAttribute('data-label') || '').charAt(0) === letter) {
            event.preventDefault();
            focusRow(candidate);
            break;
          }
        }
      }
    }

    items.forEach(function (item) {
      if (!item) return;
      if (item.type === 'separator') {
        node.appendChild(el('div', { class: 'menu-separator', role: 'separator' }));
        return;
      }
      var isCheck = item.type === 'checkbox';
      var slot = el('span', { class: 'icon menu-item-icon' });
      var row = el('button', {
        class: 'menu-item', type: 'button', tabindex: '-1',
        role: isCheck ? 'menuitemcheckbox' : 'menuitem',
        'aria-checked': isCheck ? String(!!item.checked) : null,
        'aria-disabled': item.disabled ? 'true' : null,
        'data-danger': item.danger ? 'true' : null,
        title: item.title || null,
        'data-label': String(item.label).toLowerCase()
      }, [slot, el('span', { class: 'menu-item-label', text: item.label })]);
      function paintSlot() {
        if (isCheck) slot.innerHTML = row.getAttribute('aria-checked') === 'true' ? window.nimbusIcon('check', 16) : '';
        else slot.innerHTML = item.icon ? window.nimbusIcon(item.icon, 16) : '';
      }
      paintSlot();
      row.addEventListener('pointermove', function () {
        if (!item.disabled && document.activeElement !== row) row.focus();
      });
      row.addEventListener('click', function () {
        if (item.disabled) return;
        if (isCheck) {
          var next = row.getAttribute('aria-checked') !== 'true';
          row.setAttribute('aria-checked', String(next));
          paintSlot();
          if (item.onSelect) item.onSelect(next);
          return;
        }
        close(true);
        if (item.onSelect) item.onSelect();
      });
      rows.push(row);
      node.appendChild(row);
    });

    catcher.addEventListener('pointerdown', function (event) {
      event.preventDefault();
      close(true);
    });
    catcher.addEventListener('contextmenu', function (event) {
      event.preventDefault();
    });

    document.body.appendChild(catcher);
    document.body.appendChild(node);

    // Position: 6 px below the anchor, aligned to one of its edges, kept 8 px inside the viewport.
    var rect = anchor.getBoundingClientRect();
    var width = node.offsetWidth;
    var height = node.offsetHeight;
    var left = align === 'left' ? rect.left : rect.right - width;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    var top = rect.bottom + 6;
    if (top + height > window.innerHeight - 8) {
      var above = rect.top - 6 - height;
      top = above >= 8 ? above : Math.max(8, window.innerHeight - height - 8);
    }
    node.style.left = Math.round(left) + 'px';
    node.style.top = Math.round(top) + 'px';

    anchor.setAttribute('aria-haspopup', 'menu');
    anchor.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', onKeydown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onResize);
    openMenu = { close: close };
    focusRow(enabledRows()[0] || node);
    return openMenu;
  }

  /** Wire a static .search-field: debounce, clear button, Escape clears. */
  function searchField(root, onQuery, delay) {
    var input = root.querySelector('input');
    var clearButton = root.querySelector('.search-clear');
    var last = '';
    function emit() {
      var value = input.value.trim();
      if (value === last) return;
      last = value;
      onQuery(value);
    }
    var debounced = debounce(emit, delay === undefined ? 200 : delay);
    function sync() {
      if (clearButton) clearButton.hidden = input.value === '';
    }
    input.addEventListener('input', function () {
      sync();
      debounced();
    });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && input.value !== '') {
        event.preventDefault();
        input.value = '';
        sync();
        debounced.cancel();
        emit();
      } else if (event.key === 'Enter') {
        debounced.cancel();
        emit();
      }
    });
    if (clearButton) {
      clearButton.addEventListener('click', function () {
        input.value = '';
        sync();
        debounced.cancel();
        emit();
        input.focus();
      });
    }
    sync();
    return {
      input: input,
      value: function () { return input.value.trim(); },
      clear: function () {
        input.value = '';
        last = '';
        sync();
      }
    };
  }

  /** Collapse a row (height and opacity) and remove it; resolves when gone. */
  function removeRow(row) {
    return new Promise(function (resolve) {
      if (!row || !row.parentNode) {
        resolve();
        return;
      }
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        if (row.parentNode) row.parentNode.removeChild(row);
        resolve();
      }
      if (reducedMotion()) {
        finish();
        return;
      }
      var height = row.getBoundingClientRect().height;
      row.style.height = height + 'px';
      row.style.minHeight = '0';
      row.classList.add('row-removing');
      void row.offsetHeight;
      row.style.height = '0px';
      row.style.opacity = '0';
      row.addEventListener('transitionend', function (event) {
        if (event.target === row && event.propertyName === 'height') finish();
      });
      setTimeout(finish, 400);
    });
  }

  /* shared "Clear browsing data" dialog (spec 9.2) */
  function clearDataDialog() {
    var ranges = [
      { value: '3600000', label: 'Last hour' },
      { value: '86400000', label: 'Last 24 hours' },
      { value: '604800000', label: 'Last 7 days' },
      { value: '2419200000', label: 'Last 4 weeks' },
      { value: '0', label: 'All time' }
    ];
    var boxes = {};
    function check(name, label, checked, hint) {
      var input = el('input', { type: 'checkbox', name: name });
      input.checked = checked;
      boxes[name] = input;
      return el('label', { class: 'check' }, [
        input,
        el('span', { class: 'check-text' }, [
          el('span', { text: label }),
          hint ? el('span', { class: 'check-hint', text: hint }) : null
        ])
      ]);
    }
    var content = el('div', { class: 'dialog-group', role: 'group', 'aria-label': 'Data to clear' }, [
      check('history', 'Browsing history', true),
      check('cookies', 'Cookies and other site data', false, 'Signs you out of most sites.'),
      check('cache', 'Cached images and files', true),
      check('downloads', 'Download list', false, 'Your downloaded files stay on your computer.'),
      check('passwords', 'Saved passwords', false, 'Removes passwords saved in this profile in the chosen time range.'),
      el('p', { class: 'dialog-note', text: 'Cookies and cached files are always cleared for all time.' })
    ]);
    return dialog({
      title: 'Clear browsing data',
      fields: [{ name: 'range', label: 'Time range', type: 'select', value: '3600000', options: ranges }],
      content: content,
      confirmLabel: 'Clear data',
      busyLabel: 'Clearing…',
      danger: true,
      setup: function (ctl) {
        function sync() {
          ctl.confirm.disabled = !Object.keys(boxes).some(function (key) { return boxes[key].checked; });
        }
        Object.keys(boxes).forEach(function (key) { boxes[key].addEventListener('change', sync); });
        sync();
      },
      onSubmit: function (values) {
        var range = Number(values.range) || 0;
        return api.data.clear({
          history: boxes.history.checked,
          cookies: boxes.cookies.checked,
          cache: boxes.cache.checked,
          downloads: boxes.downloads.checked,
          passwords: boxes.passwords.checked,
          since: range ? Date.now() - range : 0
        });
      }
    }).then(function (values) {
      if (values) toast('Browsing data cleared');
      return !!values;
    });
  }

  /* --------------------------------------------------------- profile avatar */

  var AVATAR_ACCENTS = ['rain', 'sky', 'storm', 'dawn', 'ember', 'moss'];
  var AVATAR_GLYPHS = ['initial', 'profile', 'home', 'briefcase', 'heart', 'star', 'globe', 'code', 'moon', 'sun', 'bell', 'shield'];
  var AVATAR_ICON = { sm: 14, md: 16, lg: 24 };

  /** Fill a .profile-avatar element from { name, accent, glyph }. Names are untrusted: text only. */
  function paintProfileAvatar(node, profile, size) {
    var accent = AVATAR_ACCENTS.indexOf(profile.accent) !== -1 ? profile.accent : AVATAR_ACCENTS[0];
    var glyph = AVATAR_GLYPHS.indexOf(profile.glyph) !== -1 ? profile.glyph : AVATAR_GLYPHS[0];
    node.setAttribute('data-size', size || 'md');
    node.setAttribute('data-accent', accent);
    node.setAttribute('data-glyph', glyph);
    node.setAttribute('aria-hidden', 'true');
    node.textContent = '';
    if (glyph === 'initial') {
      var first = Array.from(String(profile.name || '').trim())[0];
      node.textContent = first ? first.toLocaleUpperCase() : '';
    } else {
      node.appendChild(icon(glyph, AVATAR_ICON[size] || 16));
    }
    return node;
  }

  function profileAvatar(profile, size) {
    return paintProfileAvatar(el('span', { class: 'profile-avatar' }), profile, size);
  }

  /* --------------------------------------------------------------- settings */

  var settingsListeners = [];

  function applySettings(next) {
    if (!next || typeof next !== 'object') return;
    PageKit.settings = next;
    if (window.NimbusBoot) window.NimbusBoot.apply(next, isPrivate);
    settingsListeners.slice().forEach(function (listener) {
      try {
        listener(next);
      } catch (err) {
        /* one listener must not break the others */
      }
    });
  }

  /**
   * Save a settings patch. The patch is applied to this page straight away (so
   * theme, accent and density preview instantly), then confirmed by main; a
   * failed save rolls the page back.
   */
  function updateSettings(patch) {
    if (!api || !api.settings || !patch) return Promise.resolve(PageKit.settings);
    var previous = PageKit.settings;
    var preview = {};
    Object.keys(previous || {}).forEach(function (key) { preview[key] = previous[key]; });
    Object.keys(patch).forEach(function (key) { preview[key] = patch[key]; });
    applySettings(preview);
    return Promise.resolve()
      .then(function () { return api.settings.set(patch); })
      .then(function (next) {
        if (next && typeof next === 'object') applySettings(next);
        return PageKit.settings;
      }, function () {
        applySettings(previous);
        toast('Couldn\'t save that setting');
        return PageKit.settings;
      });
  }

  function onSettings(listener) {
    settingsListeners.push(listener);
    return function () {
      var index = settingsListeners.indexOf(listener);
      if (index !== -1) settingsListeners.splice(index, 1);
    };
  }

  /* ---------------------------------------------------------------- export */

  var PageKit = {
    api: api,
    isPrivate: isPrivate,
    isMock: !window.nimbusPage,
    /** The profile this tab belongs to: { id, name, accent, glyph }; null in the Profiles window. */
    profile: (api && api.bootstrap && api.bootstrap.profile) || null,
    isPicker: !!(api && api.bootstrap && api.bootstrap.picker),
    settings: (api && api.bootstrap && api.bootstrap.settings) || null,
    settingsReady: null,
    onSettings: onSettings,
    updateSettings: updateSettings,
    copyText: copyText,
    nextId: nextId,
    el: el,
    clear: clear,
    icon: icon,
    setIcon: setIcon,
    hydrateIcons: hydrateIcons,
    debounce: debounce,
    reducedMotion: reducedMotion,
    parseUrl: parseUrl,
    hostOf: hostOf,
    cleanUrl: cleanUrl,
    cleanUrlParts: cleanUrlParts,
    normalizeUrl: normalizeUrl,
    isOpenable: isOpenable,
    safeImageUrl: safeImageUrl,
    faviconSource: faviconSource,
    openUrl: openUrl,
    link: link,
    resolveInput: resolveInput,
    currentEngine: currentEngine,
    formatSize: formatSize,
    formatSpeed: formatSpeed,
    formatTimeLeft: formatTimeLeft,
    formatClock: formatClock,
    formatLongDate: formatLongDate,
    formatDayMonth: formatDayMonth,
    middleTruncate: middleTruncate,
    startOfDay: startOfDay,
    nextDay: nextDay,
    plural: plural,
    favicon: favicon,
    emptyState: emptyState,
    loadingState: loadingState,
    errorState: errorState,
    toast: toast,
    dialog: dialog,
    confirm: confirmDialog,
    menu: menu,
    closeMenu: closeMenu,
    profileAvatar: profileAvatar,
    paintProfileAvatar: paintProfileAvatar,
    searchField: searchField,
    removeRow: removeRow,
    clearDataDialog: clearDataDialog
  };
  window.PageKit = PageKit;

  /* ------------------------------------------------------------------ init */

  hydrateIcons(document);
  ensureToastHost();
  if (window.NimbusBoot) window.NimbusBoot.apply(PageKit.settings, isPrivate);

  if (api && api.settings) {
    try {
      api.settings.onChange(applySettings);
    } catch (err) {
      /* stay on the bootstrap settings */
    }
    PageKit.settingsReady = Promise.resolve()
      .then(function () { return api.settings.get(); })
      .then(function (settings) {
        applySettings(settings);
        return PageKit.settings;
      })
      .catch(function () { return PageKit.settings; });
  } else {
    PageKit.settingsReady = Promise.resolve(PageKit.settings);
  }

  // Narrow layout: the sidebar is a scrolling top bar; keep the current page's item in view.
  var sidebar = document.querySelector('.sidebar');
  var currentNav = sidebar && sidebar.querySelector('.nav-item[aria-current="page"]');
  if (currentNav) {
    var revealCurrentNav = function () {
      if (sidebar.scrollWidth <= sidebar.clientWidth) return;
      var bar = sidebar.getBoundingClientRect();
      var item = currentNav.getBoundingClientRect();
      // The logo is pinned to the left edge of the bar: links must clear it and the 16 px fade beside it.
      var brand = sidebar.querySelector('.brand');
      var left = (brand ? brand.getBoundingClientRect().right : bar.left) + 16;
      if (item.right > bar.right - 8) sidebar.scrollLeft += item.right - bar.right + 8;
      else if (item.left < left) sidebar.scrollLeft -= left - item.left;
    };
    revealCurrentNav();
    window.addEventListener('resize', revealCurrentNav);
  }

  // Sticky group headings sit right under the sticky page header.
  var header = document.querySelector('.page-header');
  if (header && typeof ResizeObserver === 'function') {
    var publish = function () {
      document.documentElement.style.setProperty('--page-header-h', Math.round(header.getBoundingClientRect().height) + 'px');
    };
    new ResizeObserver(publish).observe(header);
    publish();
  }
  // ...and the header shows its lower edge while content is scrolled under it.
  if (header) {
    var markScrolled = function () {
      if (window.scrollY > 0) document.documentElement.setAttribute('data-scrolled', '');
      else document.documentElement.removeAttribute('data-scrolled');
    };
    window.addEventListener('scroll', markScrolled, { passive: true });
    markScrolled();
  }
})();
