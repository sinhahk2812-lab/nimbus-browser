/* Password manager in the browser UI (features spec F3.9): the key button, the save / update bubble
   and the saved-logins list under a sign-in field. This document never holds a password: main sends
   site names and usernames only, and the list fills through main. */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;
  var api = NB.api.passwords;
  var layer = U.$('layer');
  var btnKey = U.$('btn-key');
  var omniboxEl = U.$('omnibox');

  var BULLETS_BUBBLE = '••••••••';
  var BULLETS_ROW = '••••••';
  var MAX_VISIBLE_ROWS = 5;
  /* a list that has only just appeared ignores a choice: the press was aimed at whatever was there before */
  var CHOOSE_GUARD_MS = 500;

  function tabForWebContents(id) {
    return T.list.filter(function (tab) {
      return T.call(tab, 'getWebContentsId') === id;
    })[0] || null;
  }
  function isHttp(origin) {
    return /^http:/i.test(String(origin || ''));
  }
  function openManager() {
    T.openInternal('nimbus://passwords/');
  }
  function insecureLine(className) {
    return U.el('div', { class: className }, [U.icon('warning', 14), U.el('span', { text: 'This page isn\'t secure' })]);
  }

  /* ====================== save / update bubble ====================== */
  var offers = {};        /* tab id -> offer {offerId, webContentsId, kind, origin, username, draft, presented} */
  var shown = null;       /* { el, offer, tabId, input } */
  var seq = 0;

  function offerTabId(offerId) {
    return Object.keys(offers).filter(function (tabId) { return offers[tabId].offerId === offerId; })[0] || null;
  }
  function hideBubble(restoreFocus) {
    if (!shown) return;
    var hadFocus = shown.el.contains(document.activeElement);
    if (shown.input) shown.offer.draft = shown.input.value;
    shown.el.remove();
    shown = null;
    btnKey.setAttribute('aria-expanded', 'false');
    if (hadFocus && restoreFocus) T.focusPage();
  }
  function placeBubble() {
    if (!shown) return;
    var rect = U.isVisible(btnKey) ? btnKey.getBoundingClientRect() : omniboxEl.getBoundingClientRect();
    var width = shown.el.offsetWidth;
    var left = U.clamp(rect.right - width, 8, Math.max(8, window.innerWidth - width - 8));
    shown.el.style.left = Math.round(left) + 'px';
    shown.el.style.top = Math.round(rect.bottom + 6) + 'px';
  }
  function forget(tabId) {
    var offer = offers[tabId];
    if (!offer) return;
    delete offers[tabId];
    if (shown && shown.offer === offer) hideBubble(true);
  }
  function resolve(tabId, action) {
    var offer = offers[tabId];
    if (!offer) return;
    var username = shown && shown.offer === offer && shown.input ? shown.input.value : offer.draft;
    var host = U.originHost(offer.origin);
    forget(tabId);
    evaluate();
    var edits = action === 'save' && offer.kind === 'save' ? { username: String(username == null ? offer.username : username) } : undefined;
    U.safe(api.resolveOffer(offer.offerId, action, edits)).then(function (result) {
      if (!result || !result.ok) return;
      if (action === 'save') {
        NB.toast(offer.kind === 'update' ? 'Password updated' : 'Password saved', { action: { label: 'Manage', run: openManager } });
      } else if (action === 'never') {
        NB.toast('Nimbus won\'t offer to save passwords for ' + host);
      }
    });
  }

  function showBubble(tab, offer) {
    var n = ++seq;
    var titleId = 'pw-title-' + n;
    var isUpdate = offer.kind === 'update';
    var host = U.originHost(offer.origin);
    var input = null;
    var usernameNode;
    if (isUpdate) {
      usernameNode = U.el('div', { class: 'pw-value' + (offer.username ? '' : ' is-empty'), text: offer.username || 'No username' });
    } else {
      input = U.el('input', { class: 'text-input', id: 'pw-username-' + n, type: 'text', maxlength: '256', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' });
      input.value = offer.draft != null ? offer.draft : offer.username;
      usernameNode = input;
    }
    function act(action) {
      resolve(tab.id, action);
    }
    var dismiss = U.el('button', { class: 'icon-btn sm', type: 'button', 'aria-label': 'Dismiss', title: 'Dismiss', on: { click: function () { act('dismiss'); } } }, [U.icon('close', 16)]);
    var never = isUpdate ? null : U.el('button', { class: 'btn btn-ghost push', type: 'button', text: 'Never for this site', on: { click: function () { act('never'); } } });
    var notNow = U.el('button', { class: 'btn btn-secondary', type: 'button', text: 'Not now', on: { click: function () { act('dismiss'); } } });
    var save = U.el('button', { class: 'btn btn-primary', type: 'button', text: isUpdate ? 'Update' : 'Save', on: { click: function () { act('save'); } } });
    var el = U.el('div', { class: 'popover bubble pw-bubble', role: 'dialog', 'aria-labelledby': titleId }, [
      U.el('div', { class: 'perm-head' }, [
        U.el('span', { class: 'plate lg' }, [U.icon('key', 20)]),
        U.el('h2', { class: 'perm-title', id: titleId, text: isUpdate ? 'Update password?' : 'Save password?' }),
        dismiss
      ]),
      U.el('div', { class: 'pw-site', text: host }),
      isHttp(offer.origin) ? insecureLine('pw-insecure') : null,
      U.el('div', { class: 'bubble-form' }, [
        U.el('div', { class: 'field' }, [
          input ? U.el('label', { class: 'field-label', for: input.id, text: 'Username' }) : U.el('span', { class: 'field-label', text: 'Username' }),
          usernameNode
        ]),
        U.el('div', { class: 'field' }, [
          U.el('span', { class: 'field-label', text: 'Password' }),
          U.el('div', { class: 'pw-value pw-dots' }, [
            U.el('span', { 'aria-hidden': 'true', text: BULLETS_BUBBLE }),
            U.el('span', { class: 'sr-only', text: 'Hidden' })
          ])
        ])
      ]),
      U.el('div', { class: 'bubble-footer' }, [never, notNow, save])
    ]);
    el.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        act('dismiss');
      } else if (ev.key === 'Enter' && ev.target === input && !ev.isComposing) {
        ev.preventDefault();
        act('save');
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
    shown = { el: el, offer: offer, tabId: tab.id, input: input };
    btnKey.setAttribute('aria-expanded', 'true');
    placeBubble();
    /* passive: the user is in the middle of something on the page, so focus stays where it is */
    if (!offer.presented) {
      offer.presented = true;
      NB.announce((isUpdate ? 'Update password for ' : 'Save password for ') + host + '? Press ' + (NB.isMac ? 'Cmd' : 'Ctrl') + '+L, then Tab, to reach the key button.');
    }
  }

  /* The key button and the bubble follow the active tab; a permission request goes first. */
  function evaluate() {
    var tab = T.active();
    var offer = tab ? offers[tab.id] : null;
    var label = offer && offer.kind === 'update' ? 'Update password' : 'Save password';
    if (btnKey.hidden !== !offer) {
      btnKey.hidden = !offer;
      NB.toolbar.fixRoving();
    }
    btnKey.setAttribute('aria-label', label);
    btnKey.title = label;
    var blocked = !!NB.pop.current || (NB.permissions && NB.permissions.isShowing());
    if (shown && (!offer || shown.offer !== offer || blocked)) hideBubble(false);
    if (offer && !shown && !blocked) showBubble(tab, offer);
    else placeBubble();
  }

  btnKey.addEventListener('click', function () {
    var tab = T.active();
    if (!tab || !offers[tab.id]) return;
    if (NB.pop.current) NB.pop.close('silent');
    evaluate();
    if (shown) {
      var target = shown.input || U.focusables(shown.el)[0];
      if (target) target.focus({ preventScroll: true });
    }
  });

  /* ====================== saved-logins list (fill offer) ====================== */
  var list = null;        /* { el, offer, rows, index, pointerDownAt } */

  function armed(on) {
    if (list) U.safe(api.setPickerArmed(list.offer.webContentsId, !!on));
  }
  function closeList(tellMain) {
    if (!list) return false;
    var offer = list.offer;
    list.el.remove();
    list = null;
    U.safe(api.setPickerArmed(offer.webContentsId, false));
    if (tellMain) U.safe(api.dismissPicker(offer.webContentsId));
    return true;
  }
  function highlight(index) {
    if (!list) return;
    list.index = index;
    list.rows.forEach(function (row, i) {
      row.setAttribute('aria-selected', i === index ? 'true' : 'false');
    });
    if (index >= 0) {
      var row = list.rows[index];
      if (row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
      NB.announce(list.offer.logins[index].username || 'No username');
    }
    armed(index >= 0);
  }
  function choose(index) {
    if (!list || index < 0 || index >= list.offer.logins.length) return;
    if (Date.now() - list.shownAt < CHOOSE_GUARD_MS) return;
    var offer = list.offer;
    var login = offer.logins[index];
    closeList(false);
    T.focusPage();
    U.safe(api.fill(offer.webContentsId, offer.token, login.id)).then(function (result) {
      if (result && !result.ok && result.error === 'unreadable') NB.toast('That password can\'t be read on this computer.');
    });
  }

  /* Field rect (page CSS px) -> window coordinates; null when the field is not inside the page area. */
  function placeList(el, offer, tab) {
    var wv = tab.webview.getBoundingClientRect();
    var z = (tab.zoom || 100) / 100;
    var rect = offer.rect;
    var fieldLeft = wv.left + rect.x * z;
    var fieldTop = wv.top + rect.y * z;
    var fieldBottom = fieldTop + rect.height * z;
    var fieldRight = fieldLeft + rect.width * z;
    if (fieldBottom <= wv.top || fieldTop >= wv.bottom || fieldRight <= wv.left || fieldLeft >= wv.right) return false;
    var width = U.clamp(Math.round(rect.width * z), 240, 344);
    el.style.width = width + 'px';
    var left = U.clamp(fieldLeft, 8, Math.max(8, window.innerWidth - width - 8));
    var height = el.offsetHeight;
    var top = fieldBottom + 4;
    if (top + height > window.innerHeight - 8) top = Math.max(8, fieldTop - height - 4);
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
    return true;
  }

  function showList(offer) {
    closeList(false);
    var tab = tabForWebContents(offer.webContentsId);
    if (!tab || tab.id !== T.activeId || !tab.webview || NB.pop.current || !offer.logins.length) {
      U.safe(api.dismissPicker(offer.webContentsId));
      return;
    }
    var host = U.originHost(offer.origin);
    var rows = offer.logins.map(function (login, i) {
      /* usernames are untrusted text: textContent only */
      var row = U.el('div', { class: 'fill-row', role: 'option', id: 'fill-opt-' + i, 'aria-selected': 'false' }, [
        U.el('span', { class: 'fill-icon' }, [U.icon('key', 16)]),
        U.el('span', { class: 'fill-name' + (login.username ? '' : ' is-empty'), text: login.username || 'No username' }),
        U.el('span', { class: 'fill-dots', 'aria-hidden': 'true', text: BULLETS_ROW })
      ]);
      row.addEventListener('click', function () { choose(i); });
      return row;
    });
    var options = U.el('div', { class: 'fill-options' }, rows);
    var manage = U.el('button', { class: 'fill-manage', type: 'button', tabindex: '-1', text: 'Manage passwords' });
    manage.addEventListener('click', function () {
      closeList(true);
      T.create({ url: 'nimbus://passwords/', activate: true, focus: 'page' });
    });
    var el = U.el('div', { class: 'fill-list', role: 'listbox', 'aria-label': 'Saved logins for ' + host }, [
      offer.secure ? null : insecureLine('fill-insecure'),
      options,
      U.el('div', { class: 'fill-divider', role: 'presentation' }),
      manage
    ]);
    /* focus stays in the page: a press here must not move it */
    el.addEventListener('mousedown', function (ev) {
      ev.preventDefault();
      if (list) list.pointerDownAt = Date.now();
    });
    layer.appendChild(el);
    if (rows.length > MAX_VISIBLE_ROWS) {
      options.style.maxHeight = (rows[0].offsetHeight * MAX_VISIBLE_ROWS) + 'px';
      options.style.overflowY = 'auto';
    }
    if (!placeList(el, offer, tab)) {
      el.remove();
      U.safe(api.dismissPicker(offer.webContentsId));
      return;
    }
    list = { el: el, offer: offer, rows: rows, index: -1, pointerDownAt: 0, shownAt: Date.now() };
    var count = offer.logins.length;
    NB.announce(count + (count === 1 ? ' saved login for ' : ' saved logins for ') + host + '. Press the Down arrow to choose one.');
  }

  function move(delta) {
    if (!list) return;
    var count = list.rows.length;
    var next = list.index < 0 ? (delta > 0 ? 0 : count - 1) : (list.index + delta + count) % count;
    highlight(next);
  }

  /* ====================== wiring ====================== */
  NB.bus.on('tab-activated', function (tab, previous) {
    closeList(true);
    evaluate();
    /* a Passwords page left in the background hides what it had revealed (its document is not told otherwise) */
    if (previous && previous !== tab && U.internalPageName(previous.url) === 'passwords') {
      var id = T.call(previous, 'getWebContentsId');
      if (typeof id === 'number') U.safe(api.tabHidden(id));
    }
  });
  NB.bus.on('popover-changed', function (p) {
    if (p) closeList(true);
    evaluate();
  });
  NB.bus.on('permission-changed', evaluate);
  NB.bus.on('tab-closing', function (tab) {
    if (list && tabForWebContents(list.offer.webContentsId) === tab) closeList(false);
    forget(tab.id);
  });
  window.addEventListener('resize', function () {
    closeList(true);
    placeBubble();
  });
  window.addEventListener('blur', function () {
    /* the list only ever appears once focus is in the page, so a blur after that is the window losing focus */
    setTimeout(function () {
      if (list && Date.now() - list.pointerDownAt >= 300) closeList(true);
    }, 0);
  });

  NB.passwords = {
    init: function () {
      api.onOffer(function (payload) {
        if (!payload || typeof payload.offerId !== 'string') return;
        var tab = tabForWebContents(payload.webContentsId);
        if (!tab) {
          U.safe(api.resolveOffer(payload.offerId, 'dismiss'));
          return;
        }
        forget(tab.id);
        offers[tab.id] = {
          offerId: payload.offerId,
          webContentsId: payload.webContentsId,
          kind: payload.kind === 'update' ? 'update' : 'save',
          origin: String(payload.origin || ''),
          username: String(payload.username || ''),
          draft: null,
          presented: false
        };
        evaluate();
      });
      api.onOfferEnded(function (payload) {
        var tabId = payload ? offerTabId(payload.offerId) : null;
        if (tabId === null) return;
        forget(tabId);
        evaluate();
      });
      api.onFillOffer(function (payload) {
        if (!payload || !Array.isArray(payload.logins) || !payload.rect) return;
        showList({
          webContentsId: payload.webContentsId,
          token: payload.token,
          origin: String(payload.origin || ''),
          rect: payload.rect,
          secure: payload.secure === true,
          logins: payload.logins.map(function (login) { return { id: String(login.id), username: String(login.username || '') }; })
        });
      });
      api.onFillEnded(function (payload) {
        if (!list || !payload || payload.webContentsId !== list.offer.webContentsId || payload.token !== list.offer.token) return;
        /* a press on a row blurs the page for a moment: the click that follows still counts */
        if (Date.now() - list.pointerDownAt < 300) return;
        closeList(false);
      });
    },
    /* commands relayed by main while focus is in the page */
    next: function () { move(1); },
    prev: function () { move(-1); },
    chooseHighlighted: function () {
      if (list && list.index >= 0) choose(list.index);
    },
    /* Escape or a press in the page; returns true when a list was open */
    closeList: function () {
      return closeList(true);
    },
    isListOpen: function () {
      return !!list;
    }
  };
})();
