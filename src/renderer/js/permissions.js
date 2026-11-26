/* Permission bubble (5.13, 10.5): one request at a time per tab, queued, shown only for the active tab. */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;
  var api = NB.api.permissions;
  var layer = U.$('layer');
  var siteChip = U.$('site-chip');
  var omniboxEl = U.$('omnibox');

  var COPY = {
    'camera': { icon: 'camera', text: 'wants to use your camera' },
    'microphone': { icon: 'mic', text: 'wants to use your microphone' },
    'camera-microphone': { icon: 'camera', text: 'wants to use your camera and microphone' },
    'location': { icon: 'location', text: 'wants to know your location' },
    'notifications': { icon: 'bell', text: 'wants to send you notifications' }
  };

  var queues = {};        /* tab id -> [request] */
  var shown = null;       /* { el, request, tabId } */
  var seq = 0;

  function queueOf(tab) {
    return queues[tab.id] || (queues[tab.id] = []);
  }
  function respond(request, allow, remember) {
    U.safe(api.respond(request.id, !!allow, !!remember));
  }
  function tabForWebContents(id) {
    return T.list.filter(function (tab) {
      return T.call(tab, 'getWebContentsId') === id;
    })[0] || null;
  }

  function hide(restoreFocus) {
    if (!shown) return;
    var hadFocus = shown.el.contains(document.activeElement);
    shown.el.remove();
    shown = null;
    if (hadFocus && restoreFocus) T.focusPage();
  }
  function place() {
    if (!shown) return;
    var rect = U.isVisible(siteChip) ? siteChip.getBoundingClientRect() : omniboxEl.getBoundingClientRect();
    var width = shown.el.offsetWidth;
    var left = U.clamp(rect.left, 8, Math.max(8, window.innerWidth - width - 8));
    shown.el.style.left = Math.round(left) + 'px';
    shown.el.style.top = Math.round(rect.bottom + 6) + 'px';
  }
  function answer(tab, request, allow, remember) {
    var queue = queueOf(tab);
    var index = queue.indexOf(request);
    if (index >= 0) queue.splice(index, 1);
    respond(request, allow, remember);
    if (shown && shown.request === request) hide(true);
    evaluate();
  }

  function show(tab, request) {
    var copy = COPY[request.permission] || { icon: 'info', text: 'wants a permission' };
    var n = ++seq;
    var titleId = 'perm-title-' + n;
    var bodyId = 'perm-body-' + n;
    var remember = null;
    var body;
    if (NB.isPrivate) {
      body = U.el('p', { class: 'perm-body sr-only', id: bodyId, text: 'Choose Block or Allow.' });
    } else {
      remember = U.el('input', { type: 'checkbox', checked: true });
      remember.checked = true;
      body = U.el('label', { class: 'perm-body checkbox-row', id: bodyId }, [remember, U.el('span', { text: 'Remember my choice for this site' })]);
    }
    function decide(allow) {
      answer(tab, request, allow, remember ? remember.checked : false);
    }
    var dismiss = U.el('button', { class: 'icon-btn sm', type: 'button', 'aria-label': 'Dismiss', title: 'Dismiss', on: { click: function () { answer(tab, request, false, false); } } }, [U.icon('close', 16)]);
    var block = U.el('button', { class: 'btn btn-secondary', type: 'button', text: 'Block', on: { click: function () { decide(false); } } });
    var allow = U.el('button', { class: 'btn btn-primary', type: 'button', text: 'Allow', on: { click: function () { decide(true); } } });
    var el = U.el('div', { class: 'popover bubble perm-bubble', role: 'alertdialog', 'aria-labelledby': titleId, 'aria-describedby': bodyId }, [
      U.el('div', { class: 'perm-head' }, [
        U.el('span', { class: 'plate lg' }, [U.icon(copy.icon, 20)]),
        U.el('h2', { class: 'perm-title', id: titleId, text: U.originHost(request.origin) + ' ' + copy.text }),
        dismiss
      ]),
      body,
      U.el('div', { class: 'bubble-footer' }, [block, allow])
    ]);
    el.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        answer(tab, request, false, false);
      } else if (ev.key === 'Tab') {
        var items = U.focusables(el);
        var first = items[0];
        var last = items[items.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      }
    });
    layer.appendChild(el);
    shown = { el: el, request: request, tabId: tab.id };
    place();
    /* take focus the first time only; re-showing after another popover closes must not steal it */
    if (!request.presented) {
      request.presented = true;
      block.focus({ preventScroll: true });
    }
  }

  /* Show the bubble for the active tab's first queued request when no other popover is open. */
  function evaluate() {
    T.list.forEach(function (tab) {
      var pending = (queues[tab.id] || []).length > 0;
      var attention = pending && tab.id !== T.activeId;
      if (tab.attention !== attention) {
        tab.attention = attention;
        T.updated(tab);
      }
    });
    var tab = T.active();
    var request = tab ? (queues[tab.id] || [])[0] : null;
    var blocked = !!NB.pop.current;
    if (shown && (!request || shown.request !== request || blocked)) hide(false);
    if (request && !shown && !blocked) show(tab, request);
    /* the password bubble waits its turn behind this one */
    NB.bus.emit('permission-changed');
  }

  function denyAll(tab) {
    var queue = queues[tab.id] || [];
    delete queues[tab.id];
    queue.forEach(function (request) { respond(request, false, false); });
    if (shown && shown.tabId === tab.id) hide(true);
  }

  NB.bus.on('tab-activated', evaluate);
  NB.bus.on('popover-changed', evaluate);
  NB.bus.on('tab-closing', function (tab) {
    denyAll(tab);
  });
  NB.bus.on('tab-navigated', function (tab) {
    var queue = queues[tab.id];
    if (!queue || !queue.length) return;
    var parsed = U.parse(tab.url);
    var origin = parsed ? parsed.origin : '';
    var keep = queue.filter(function (request) { return request.origin === origin; });
    queue.filter(function (request) { return request.origin !== origin; }).forEach(function (request) { respond(request, false, false); });
    queues[tab.id] = keep;
    evaluate();
  });
  window.addEventListener('resize', place);

  NB.permissions = {
    init: function () {
      api.onRequest(function (request) {
        if (!request || request.id == null) return;
        var tab = tabForWebContents(request.webContentsId);
        if (!tab) {
          respond(request, false, false);
          return;
        }
        queueOf(tab).push(request);
        evaluate();
      });
    },
    /* Escape from inside the page: dismiss the visible request */
    dismissVisible: function () {
      if (!shown) return false;
      var tab = T.get(shown.tabId);
      if (tab) answer(tab, shown.request, false, false);
      else hide(true);
      return true;
    },
    isShowing: function () {
      return !!shown;
    }
  };
})();
