'use strict';

/**
 * Preload for every tab. Web pages get nothing from it: window.nimbusPage is
 * exposed only to top-level nimbus:// documents, and the main process checks
 * the sender frame again on every call. Runs sandboxed.
 *
 * On top-level http(s) documents a second block (at the end of this file)
 * watches sign-in forms for the password manager. It exposes nothing to the
 * page either: it works on the shared DOM from this isolated world and talks
 * to the main process over four send-only channels.
 */

const { contextBridge, ipcRenderer } = require('electron');

function isTopFrame() {
  try {
    return window === window.top;
  } catch (err) {
    return false;
  }
}

if (location.protocol === 'nimbus:' && isTopFrame()) {
  const invoke = function (channel) {
    return function () {
      const args = Array.prototype.slice.call(arguments);
      return ipcRenderer.invoke.apply(ipcRenderer, ['nimbus:' + channel].concat(args));
    };
  };

  /** Subscribe to a main -> page channel; returns an unsubscribe function. */
  const subscribe = function (channel, callback) {
    if (typeof callback !== 'function') return function () {};
    const listener = function (event, payload) {
      callback(payload);
    };
    ipcRenderer.on(channel, listener);
    return function () {
      ipcRenderer.removeListener(channel, listener);
    };
  };

  let bootstrap = null;
  try {
    bootstrap = ipcRenderer.sendSync('nimbus:bootstrap:page');
  } catch (err) {
    bootstrap = null;
  }
  if (!bootstrap) bootstrap = { settings: null, isPrivate: false, platform: process.platform, profile: null, picker: false };

  // Profile management exists only on nimbus://profiles/ (and main checks the
  // sender again on every call).
  const profiles = location.hostname === 'profiles' ? {
    list: invoke('profiles:list'),
    create: invoke('profiles:create'),
    update: invoke('profiles:update'),
    remove: invoke('profiles:remove'),
    open: invoke('profiles:open'),
    setAskAtStartup: invoke('profiles:setAskAtStartup'),
    clone: invoke('profiles:clone'),
    cancelClone: invoke('profiles:cancelClone'),
    onChange: function (callback) { return subscribe('nimbus:profiles:changed', callback); },
    onCloneProgress: function (callback) { return subscribe('nimbus:profiles:cloneProgress', callback); }
  } : null;

  // Import from Chrome: only on nimbus://profiles/ (main checks the sender
  // again, and no call carries a path — detection returns opaque tokens).
  const chromeImport = location.hostname === 'profiles' ? {
    detect: invoke('chromeImport:detect'),
    chooseFolder: invoke('chromeImport:chooseFolder'),
    start: invoke('chromeImport:start'),
    cancel: invoke('chromeImport:cancel'),
    current: invoke('chromeImport:current'),
    onProgress: function (callback) { return subscribe('nimbus:chromeImport:progress', callback); }
  } : null;

  // The vault is reachable only from nimbus://passwords/ (main checks again).
  const passwords = location.hostname === 'passwords' ? {
    status: invoke('passwords:status'),
    list: invoke('passwords:list'),
    reveal: invoke('passwords:reveal'),
    copy: invoke('passwords:copy'),
    copyText: invoke('passwords:copyText'),
    add: invoke('passwords:add'),
    update: invoke('passwords:update'),
    remove: invoke('passwords:remove'),
    restore: invoke('passwords:restore'),
    removeNever: invoke('passwords:removeNever'),
    optIn: invoke('passwords:optIn'),
    importCsv: invoke('passwords:importCsv'),
    exportCsv: invoke('passwords:exportCsv'),
    showExported: invoke('passwords:showExported'),
    onChange: function (callback) { return subscribe('nimbus:passwords:changed', callback); },
    onHide: function (callback) { return subscribe('nimbus:passwords:hide', callback); }
  } : null;

  // Extensions are installed and managed only from nimbus://extensions/
  // (main checks again). No call takes a path or a URL.
  const extensions = location.hostname === 'extensions' ? {
    list: invoke('extensions:listAll'),
    pick: invoke('extensions:pick'),
    install: invoke('extensions:install'),
    cancel: invoke('extensions:cancel'),
    setEnabled: invoke('extensions:setEnabled'),
    setPinned: invoke('extensions:setPinned'),
    reload: invoke('extensions:reload'),
    remove: invoke('extensions:remove'),
    openOptions: invoke('extensions:openOptions'),
    showFolder: invoke('extensions:showFolder'),
    onChange: function (callback) { return subscribe('nimbus:extensions:changed', callback); }
  } : null;

  if (bootstrap.picker) {
    // The stand-alone Profiles window belongs to no profile: nothing but the
    // profiles namespace would be answered there.
    contextBridge.exposeInMainWorld('nimbusPage', {
      bootstrap: bootstrap,
      isPrivate: false,
      profiles: profiles
    });
  } else {
    const api = {
      bootstrap: bootstrap,
      isPrivate: !!bootstrap.isPrivate,

      settings: {
        get: invoke('settings:get'),
        set: invoke('settings:set'),
        onChange: function (callback) { return subscribe('nimbus:settings:changed', callback); }
      },

      bookmarks: {
        list: invoke('bookmarks:list'),
        add: invoke('bookmarks:add'),
        addFolder: invoke('bookmarks:addFolder'),
        update: invoke('bookmarks:update'),
        remove: invoke('bookmarks:remove'),
        move: invoke('bookmarks:move'),
        findByUrl: invoke('bookmarks:findByUrl'),
        onChange: function (callback) { return subscribe('nimbus:bookmarks:changed', callback); }
      },

      history: {
        search: invoke('history:search'),
        remove: invoke('history:remove'),
        clear: invoke('history:clear'),
        suggest: invoke('history:suggest'),
        topSites: invoke('history:topSites'),
        onChange: function (callback) { return subscribe('nimbus:history:changed', callback); }
      },

      downloads: {
        list: invoke('downloads:list'),
        pause: invoke('downloads:pause'),
        resume: invoke('downloads:resume'),
        cancel: invoke('downloads:cancel'),
        open: invoke('downloads:open'),
        showInFolder: invoke('downloads:showInFolder'),
        remove: invoke('downloads:remove'),
        clearFinished: invoke('downloads:clearFinished'),
        onUpdate: function (callback) { return subscribe('nimbus:downloads:updated', callback); }
      },

      data: {
        clear: invoke('data:clear')
      },

      suggest: {
        search: invoke('suggest:search')
      },

      // Site icons as data: URLs (main fetches them; the page never does).
      favicons: {
        resolveAll: invoke('favicons:resolveAll')
      },

      shortcuts: {
        list: invoke('shortcuts:list'),
        save: invoke('shortcuts:save')
      },

      openUrl: invoke('page:openUrl'),
      chooseDownloadFolder: invoke('page:chooseDownloadFolder'),
      appInfo: invoke('page:appInfo')
    };
    if (profiles) api.profiles = profiles;
    if (chromeImport) api.chromeImport = chromeImport;
    if (passwords) api.passwords = passwords;
    if (extensions) api.extensions = extensions;
    if (location.hostname === 'settings') {
      api.updates = {
        status: invoke('updates:status'),
        check: invoke('updates:check'),
        setAuto: invoke('updates:setAuto'),
        restart: invoke('updates:restart'),
        onChange: function (callback) { return subscribe('nimbus:updates:changed', callback); }
      };
    }
    if (location.hostname === 'passwords' || location.hostname === 'settings') {
      api.passwordStatus = invoke('passwords:status');
    }
    contextBridge.exposeInMainWorld('nimbusPage', api);
  }
}


/* ------------------------------------------------------------------------ *
 * Password manager: sign-in capture and fill offers (features spec F3.5).
 *
 * Top-level http(s) documents only (this preload does not run in sub-frames).
 * Nothing is exposed to the page: there is no contextBridge call in this
 * block, the listeners live in this isolated world, and only events the
 * browser itself dispatched (isTrusted) are acted on. The main process takes
 * the origin from the sender frame, never from these messages.
 * ------------------------------------------------------------------------ */
if ((location.protocol === 'http:' || location.protocol === 'https:') && isTopFrame()) {
  (function () {
    const MAX_CAPTURES = 5;
    const MAX_USERNAME = 256;
    const MAX_PASSWORD = 1024;
    const MAX_SCOPE_PASSWORDS = 3;
    const RESEND_SAME_PAIR_MS = 3000;
    const CONFIRM_DELAYS = [1500, 4000];
    const BLUR_DELAY_MS = 120;
    const MOVE_SETTLE_MS = 150;
    const CHECK_DELAY_MS = 500;
    const USER_INPUT_WINDOW_MS = 1000;

    function send(channel, payload) {
      try {
        if (payload === undefined) ipcRenderer.send('nimbus:passwords:' + channel);
        else ipcRenderer.send('nimbus:passwords:' + channel, payload);
      } catch (err) {
        // The frame is going away.
      }
    }

    /* ---- field detection ------------------------------------------------ */

    /** Password fields the user typed into (trusted input) or Nimbus filled. */
    const tracked = new WeakSet();
    /** The same fields, so a scope without a <form> can be found from a click. */
    let trackedList = [];

    function track(field) {
      if (tracked.has(field)) return;
      tracked.add(field);
      trackedList = trackedList.filter((item) => item.isConnected).slice(-19);
      trackedList.push(field);
    }

    function isInput(node) {
      return !!node && node.nodeType === 1 && node.localName === 'input';
    }

    function isVisible(node) {
      if (!node || !node.isConnected) return false;
      const rect = node.getBoundingClientRect();
      if (!(rect.width > 0) || !(rect.height > 0)) return false;
      const style = getComputedStyle(node);
      return style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.display !== 'none';
    }

    /** A password input, or one that was a password input when it was typed into ("show password"). */
    function isPasswordField(node) {
      return isInput(node) && (node.type === 'password' || tracked.has(node));
    }

    function isUsablePassword(node) {
      return isPasswordField(node) && !node.disabled && !node.readOnly && isVisible(node);
    }

    function hasToken(node, attribute, word) {
      const value = (node.getAttribute(attribute) || '').toLowerCase();
      return value.split(/\s+/).indexOf(word) !== -1;
    }

    function isNewPassword(field) {
      return (field.getAttribute('autocomplete') || '').toLowerCase().indexOf('new-password') !== -1;
    }

    function visiblePasswords(root) {
      return Array.prototype.filter.call(root.querySelectorAll('input'), isUsablePassword);
    }

    /** The form of a field; without one, the widest container that still looks like one sign-in form. */
    function scopeOf(field) {
      const form = field.closest('form');
      if (form) return form;
      let scope = field.parentElement || document.body;
      while (scope && scope !== document.body && scope.parentElement) {
        if (visiblePasswords(scope.parentElement).length > MAX_SCOPE_PASSWORDS) break;
        scope = scope.parentElement;
      }
      return scope || document.body;
    }

    function isTextLike(node) {
      if (!isInput(node) || tracked.has(node)) return false;
      const type = (node.getAttribute('type') || '').trim().toLowerCase();
      return type === '' || type === 'text' || type === 'email' || type === 'tel';
    }

    /** The last visible text field before `password` in its scope, preferring a declared username. */
    function usernameFieldFor(password, scope) {
      let last = null;
      let preferred = null;
      const inputs = scope.querySelectorAll('input');
      for (let i = 0; i < inputs.length; i += 1) {
        const input = inputs[i];
        if (input === password) break;
        if (!(input.compareDocumentPosition(password) & 4)) continue;   // not before the password field
        if (!isTextLike(input) || !isVisible(input)) continue;
        last = input;
        const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase();
        if (autocomplete.indexOf('username') !== -1 || autocomplete.indexOf('email') !== -1) preferred = input;
      }
      return preferred || last;
    }

    /* ---- capture -------------------------------------------------------- */

    let captures = 0;
    let lastPair = '';
    let lastPairAt = 0;
    const sentPairs = new Set();

    function confirmLater(field) {
      let done = false;
      CONFIRM_DELAYS.forEach((delay) => {
        setTimeout(() => {
          if (done) return;
          // The form went away without a navigation: the sign-in worked.
          if (!field.isConnected || !isVisible(field)) {
            done = true;
            send('captureConfirmed');
          }
        }, delay);
      });
    }

    function captureScope(scope) {
      if (captures >= MAX_CAPTURES) return;
      const fields = visiblePasswords(scope);
      if (!fields.length) return;
      const signup = fields.length >= 2 || fields.some(isNewPassword);
      let chosen = null;
      for (const field of fields) {
        if (isNewPassword(field) && field.value !== '') {
          chosen = field;
          break;
        }
      }
      if (!chosen) {
        for (const field of fields) {
          if (field.value !== '') chosen = field;
        }
      }
      // Only what the user typed (or Nimbus filled) can be offered for saving.
      if (!chosen || !tracked.has(chosen)) return;
      const password = chosen.value;
      if (password.length < 1 || password.length > MAX_PASSWORD) return;
      const usernameField = usernameFieldFor(signup ? fields[0] : chosen, scope);
      const username = usernameField ? usernameField.value : '';
      if (username.length > MAX_USERNAME) return;

      const pair = username + '\n' + password;
      const now = Date.now();
      if (sentPairs.has(pair) && !(pair === lastPair && now - lastPairAt > RESEND_SAME_PAIR_MS)) return;
      sentPairs.add(pair);
      lastPair = pair;
      lastPairAt = now;
      captures += 1;
      send('capture', { username: username, password: password, signup: signup });
      confirmLater(chosen);
    }

    /** The sign-in scope a submitting element belongs to, if it has a tracked password field. */
    function scopeForNode(node) {
      if (!node || node.nodeType !== 1) return null;
      let form = node.localName === 'form' ? node : node.closest('form');
      if (!form && typeof node.getAttribute === 'function' && node.getAttribute('form')) {
        const owner = document.getElementById(node.getAttribute('form'));
        if (owner && owner.localName === 'form') form = owner;
      }
      if (form) return form;
      for (const field of trackedList) {
        if (!field.isConnected || field.closest('form')) continue;
        const scope = scopeOf(field);
        if (scope.contains(node)) return scope;
      }
      return null;
    }

    function onSubmission(node) {
      const scope = scopeForNode(node);
      if (scope) captureScope(scope);
    }

    document.addEventListener('input', (event) => {
      if (!event.isTrusted) return;
      const target = event.target;
      if (isInput(target) && target.type === 'password') track(target);
      if (focus && target === focus.field) closeFocus();
    }, true);

    document.addEventListener('submit', (event) => {
      if (event.isTrusted) onSubmission(event.target);
    }, true);

    document.addEventListener('keydown', (event) => {
      if (!event.isTrusted || event.key !== 'Enter' || event.isComposing) return;
      if (isInput(event.target)) onSubmission(event.target);
    }, true);

    document.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      const target = event.target && event.target.nodeType === 1 ? event.target : null;
      const button = target ? target.closest('button, input[type="submit" i], input[type="button" i], input[type="image" i], a[role="button" i], [role="button" i]') : null;
      if (button) onSubmission(button);
      // A click on a field that already has focus (autofocus, or the list was closed) asks again.
      if (target && isInput(target) && document.activeElement === target && !(focus && focus.open && focus.field === target)) offerFor(target);
    }, true);

    // After a submission that navigated, main asks whether this document
    // still shows a sign-in form. No form: the sign-in went through.
    ipcRenderer.on('nimbus:passwords:check', () => {
      const answer = () => {
        setTimeout(() => {
          if (!visiblePasswords(document).length) send('captureConfirmed');
        }, CHECK_DELAY_MS);
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', answer, { once: true });
      else answer();
    });

    /* ---- fill offer ----------------------------------------------------- */

    let tokenCounter = 0;
    /** The field the current offer is for: {token, field, kind, password, username, open, rect}. */
    let focus = null;
    let selfFocus = false;
    let blurTimer = 0;
    let moveTimer = 0;

    function rectOf(field) {
      const rect = field.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    }

    function actionIsSecure(field) {
      if (location.protocol !== 'https:') return true;
      const form = field.closest('form');
      if (!form) return true;
      try {
        // getAttribute: a control named "action" cannot stand in for the real one.
        return new URL(form.getAttribute('action') || location.href, document.baseURI).protocol !== 'http:';
      } catch (err) {
        return true;
      }
    }

    /** What focusing `target` could fill: {kind, password, username} or null. */
    function fillTargetFor(target) {
      if (!isInput(target) || target.disabled || target.readOnly || !isVisible(target)) return null;
      if (target.type === 'password') {
        if (isNewPassword(target)) return null;
        const scope = scopeOf(target);
        return { kind: 'password', password: target, username: usernameFieldFor(target, scope) };
      }
      if (!isTextLike(target)) return null;
      const scope = scopeOf(target);
      const fields = visiblePasswords(scope).filter((field) => field.type === 'password');
      // One password field: a sign-in form. More: a sign-up or change form.
      if (fields.length !== 1 || isNewPassword(fields[0])) return null;
      if (usernameFieldFor(fields[0], scope) !== target) return null;
      return { kind: 'username', password: fields[0], username: target };
    }

    function closeFocus() {
      clearTimeout(blurTimer);
      if (!focus || !focus.open) return;
      focus.open = false;
      send('fieldBlur', { token: focus.token });
    }

    function offerFor(target) {
      const found = fillTargetFor(target);
      if (!found || !document.hasFocus()) return;
      closeFocus();
      tokenCounter += 1;
      const rect = rectOf(target);
      focus = { token: tokenCounter, field: target, kind: found.kind, password: found.password, username: found.username, open: true, rect: rect };
      send('fieldFocus', { token: focus.token, kind: found.kind, rect: rect, secureAction: actionIsSecure(target) });
    }

    // Focus events are "trusted" even when a script moved the focus, so a
    // page could pop the list up under the pointer. Only focus that follows
    // the user's own press or key counts.
    let lastUserInput = 0;
    const noteUserInput = (event) => {
      if (event.isTrusted) lastUserInput = Date.now();
    };
    document.addEventListener('pointerdown', noteUserInput, true);
    document.addEventListener('keydown', noteUserInput, true);

    document.addEventListener('focusin', (event) => {
      if (!event.isTrusted || selfFocus) return;
      clearTimeout(blurTimer);
      if (focus && focus.open && event.target === focus.field) return;
      if (Date.now() - lastUserInput > USER_INPUT_WINDOW_MS) return;
      offerFor(event.target);
    }, true);

    document.addEventListener('focusout', (event) => {
      if (!focus || event.target !== focus.field) return;
      const current = focus;
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (focus === current && document.activeElement !== current.field) closeFocus();
      }, BLUR_DELAY_MS);
    }, true);

    /** The field moved (scroll, resize): the list goes, and comes back once things settle. */
    function onViewportMoved() {
      if (!focus || !focus.open) return;
      const now = rectOf(focus.field);
      if (Math.abs(now.x - focus.rect.x) < 1 && Math.abs(now.y - focus.rect.y) < 1 &&
          Math.abs(now.width - focus.rect.width) < 1 && Math.abs(now.height - focus.rect.height) < 1) return;
      const field = focus.field;
      closeFocus();
      clearTimeout(moveTimer);
      moveTimer = setTimeout(() => {
        if (document.activeElement === field && focus && focus.field === field && !focus.open) offerFor(field);
      }, MOVE_SETTLE_MS);
    }
    window.addEventListener('scroll', onViewportMoved, true);
    window.addEventListener('resize', onViewportMoved, true);
    window.addEventListener('pagehide', closeFocus, true);
    window.addEventListener('blur', closeFocus);

    function setValue(field, value) {
      // The native setter (this world never sees a page's own property), then
      // the events a typing user would cause, so scripted forms notice.
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }

    ipcRenderer.on('nimbus:passwords:fill', (event, payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.origin !== location.origin) return;
      if (!focus || payload.token !== focus.token) return;
      if (typeof payload.password !== 'string' || typeof payload.username !== 'string') return;
      const password = focus.password;
      const username = focus.username;
      if (!password || !password.isConnected || password.disabled || password.readOnly) return;
      clearTimeout(blurTimer);
      clearTimeout(moveTimer);
      focus.open = false;
      if (username && username.isConnected && payload.username !== '' && !username.disabled && !username.readOnly) {
        setValue(username, payload.username);
      }
      setValue(password, payload.password);
      track(password);
      // Nothing is submitted and nothing is clicked: the user does that.
      selfFocus = true;
      try {
        password.focus();
      } finally {
        selfFocus = false;
      }
    });
  })();
}
