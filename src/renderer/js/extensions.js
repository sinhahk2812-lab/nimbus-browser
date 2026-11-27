/* Extensions in the browser UI (features spec F4.6): toolbar buttons of pinned extensions, the
   Extensions menu and the popup popover. This document never installs or manages anything: it
   shows what main reports for the window's own profile. Names and titles from extensions are
   untrusted text and only ever reach the DOM as text or attribute values. */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;
  var api = NB.api.extensions;

  var actionsEl = U.$('ext-actions');
  var btnExtensions = U.$('btn-extensions');

  var POPUP_W = 320;
  var POPUP_H = 200;
  var HEAD_H = 36;
  var MEASURE_AFTER_MS = 400;

  var list = [];          /* ToolbarExt[] as main reported it */
  var menu = null;        /* the open Extensions menu's ctx */
  var popup = null;       /* { ext, el, body, webview, webContentsId } */

  U.setLabel(btnExtensions, 'Extensions');

  function byId(id) {
    return list.filter(function (ext) { return ext.id === id; })[0] || null;
  }

  /* How many action buttons the toolbar has room for (F4.6). */
  function limitFor(width) {
    if (width >= 1100) return 4;
    if (width >= 900) return 3;
    if (width >= 700) return 1;
    return 0;
  }

  /* The extension's own icon (a data: URL made by main), or our glyph. */
  function iconNode(ext, size) {
    if (!ext.icon || !/^data:image\/(png|jpeg|gif|webp);base64,/i.test(ext.icon)) return U.icon('extension', size);
    var img = document.createElement('img');
    img.alt = '';
    img.width = size;
    img.height = size;
    img.draggable = false;
    img.className = 'ext-icon';
    img.addEventListener('error', function () {
      if (img.parentNode) img.parentNode.replaceChild(U.icon('extension', size), img);
    });
    img.src = ext.icon;
    return img;
  }

  function actionButton(id) {
    var found = null;
    Array.prototype.forEach.call(actionsEl.querySelectorAll('.ext-action'), function (button) {
      if (button.dataset.extId === id) found = button;
    });
    return found;
  }

  function render() {
    var focusedId = document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('ext-action')
      ? document.activeElement.dataset.extId
      : null;
    Array.prototype.slice.call(actionsEl.querySelectorAll('.ext-action')).forEach(function (button) {
      button.remove();
    });
    var show = !NB.isPrivate && list.length > 0;
    actionsEl.hidden = !show;
    if (show) {
      var limit = limitFor(window.innerWidth);
      list.filter(function (ext) { return ext.pinned && ext.popupUrl; }).slice(0, limit).forEach(function (ext) {
        var button = U.el('button', {
          class: 'icon-btn ext-action',
          type: 'button',
          'data-ext-id': ext.id,
          'aria-haspopup': 'dialog',
          'aria-expanded': popup && popup.ext.id === ext.id ? 'true' : 'false',
          'aria-label': ext.name,
          title: ext.title || ext.name
        }, [iconNode(ext, 16)]);
        button.addEventListener('click', function () {
          togglePopup(ext.id);
        });
        actionsEl.insertBefore(button, btnExtensions);
      });
      if (focusedId) {
        var again = actionButton(focusedId);
        (again || btnExtensions).focus({ preventScroll: true });
      }
    }
    NB.toolbar.fixRoving();
    NB.pop.reposition();
  }

  function apply(next) {
    list = Array.isArray(next) ? next.filter(function (ext) { return ext && typeof ext.id === 'string'; }) : [];
    /* a popup whose extension was turned off, reloaded or removed goes away with it */
    if (popup) {
      var still = byId(popup.ext.id);
      if (!still || still.popupUrl !== popup.ext.popupUrl) NB.pop.close('silent');
    }
    render();
    if (menu && NB.pop.isOpen('ext-menu')) menu.refresh();
  }

  /* ====================== popup ====================== */
  function popupAnchor(id) {
    return function () {
      var button = actionButton(id);
      return button && U.isVisible(button) ? button : btnExtensions;
    };
  }

  function sizePopup(width, height) {
    if (!popup) return;
    var top = popup.el.getBoundingClientRect().top;
    var maxW = Math.max(200, Math.min(800, window.innerWidth - 16));
    var maxH = Math.max(40, Math.min(600, window.innerHeight - top - HEAD_H - 8));
    popup.body.style.width = U.clamp(Math.round(width), 200, maxW) + 'px';
    popup.body.style.height = U.clamp(Math.round(height), 40, maxH) + 'px';
    NB.pop.reposition();
  }

  function measureFallback(target) {
    if (popup !== target || target.sized || target.failed || !target.webview) return;
    var asked;
    try {
      asked = target.webview.executeJavaScript(
        /* the body's own box (the viewport would only give back the size the popup already has) */
        '(function(){var d=document.documentElement,b=document.body;if(!b)return[d.scrollWidth,d.scrollHeight];' +
        'var s=getComputedStyle(b),n=function(v){return parseFloat(v)||0};' +
        'return[Math.ceil(Math.max(b.offsetWidth,b.scrollWidth)+n(s.marginLeft)+n(s.marginRight)),' +
        'Math.ceil(Math.max(b.offsetHeight,b.scrollHeight)+n(s.marginTop)+n(s.marginBottom))]})()');
    } catch (err) {
      return;
    }
    Promise.resolve(asked).then(function (size) {
      if (popup !== target || target.sized || !Array.isArray(size)) return;
      var width = Number(size[0]);
      var height = Number(size[1]);
      if (width > 0 && height > 0) sizePopup(width, height);
    }, function () {});
  }

  function popupFailed() {
    if (!popup || popup.failed) return;
    popup.failed = true;
    if (popup.webview) popup.webview.remove();
    popup.webview = null;
    popup.body.removeAttribute('data-loading');
    popup.body.textContent = '';
    popup.body.appendChild(U.el('p', { class: 'ext-popup-error', text: 'This popup couldn’t be loaded.' }));
    NB.pop.reposition();
  }

  function openPopup(id) {
    var ext = byId(id);
    if (!ext || !ext.popupUrl || NB.isPrivate) return;
    var anchor = popupAnchor(id);
    var trigger = anchor();

    var closeBtn = U.el('button', { class: 'icon-btn sm', type: 'button' }, [U.icon('close', 12)]);
    U.setLabel(closeBtn, 'Close');
    closeBtn.addEventListener('click', function () {
      NB.pop.close('action');
    });
    var head = U.el('div', { class: 'ext-popup-head' }, [
      iconNode(ext, 16),
      U.el('span', { class: 'ext-popup-name', text: ext.name }),
      closeBtn
    ]);
    var spinner = U.icon('spinner', 16, 'ext-popup-spinner');
    spinner.setAttribute('data-motion', 'essential');
    var body = U.el('div', { class: 'ext-popup-body', 'data-loading': '' }, [spinner]);
    body.style.width = POPUP_W + 'px';
    body.style.height = POPUP_H + 'px';
    var el = U.el('div', { class: 'ext-popup', role: 'dialog', 'aria-label': ext.name }, [head, body]);

    var wv = document.createElement('webview');
    /* partition before src and before the element is attached; main checks the URL again */
    wv.setAttribute('partition', NB.partition);
    wv.setAttribute('allowpopups', '');
    wv.setAttribute('src', ext.popupUrl);
    var mine = { ext: ext, el: el, body: body, webview: wv, webContentsId: 0, failed: false, sized: false, pendingSize: null };

    wv.addEventListener('dom-ready', function () {
      if (popup !== mine) return;
      var url = '';
      try {
        mine.webContentsId = wv.getWebContentsId();
        url = wv.getURL();
      } catch (err) {
        url = '';
      }
      if (!/^chrome-extension:/i.test(url)) {
        popupFailed();
        return;
      }
      body.removeAttribute('data-loading');
      if (mine.pendingSize && mine.pendingSize.webContentsId === mine.webContentsId) {
        mine.sized = true;
        sizePopup(mine.pendingSize.width, mine.pendingSize.height);
      }
      /* Chromium stops reporting a guest's preferred size while a debugger is attached to it
         (DevTools on the popup, a test driver). Then, and only then, the page is asked once. */
      setTimeout(function () { measureFallback(mine); }, MEASURE_AFTER_MS);
      /* the popup is the dialog's content: hand it the keyboard */
      if (el.contains(document.activeElement) || document.activeElement === document.body) wv.focus();
    });
    wv.addEventListener('did-fail-load', function (ev) {
      if (popup !== mine || !ev.isMainFrame || ev.errorCode === -3) return;
      popupFailed();
    });
    /* window.close() in the popup */
    wv.addEventListener('close', function () {
      if (popup === mine) NB.pop.close('action');
    });
    body.appendChild(wv);

    popup = mine;
    NB.pop.open({
      id: 'ext-popup',
      el: el,
      anchor: anchor,
      align: 'right',
      trigger: trigger,
      mode: 'modal',
      fitHeight: false,
      /* back to the button the popup hangs from, as for the other toolbar popovers */
      restoreToPage: false,
      initialFocus: closeBtn,
      onClose: function () {
        if (popup === mine) popup = null;
        /* the anchor may have been re-created while the popup was open */
        Array.prototype.forEach.call(actionsEl.querySelectorAll('.ext-action'), function (button) {
          button.setAttribute('aria-expanded', 'false');
        });
        btnExtensions.setAttribute('aria-expanded', 'false');
        /* destroy the guest: a popup does not keep running once it is closed */
        if (mine.webview) mine.webview.remove();
        mine.webview = null;
      }
    });
  }

  function togglePopup(id) {
    if (popup && popup.ext.id === id && NB.pop.isOpen('ext-popup')) {
      NB.pop.close('action');
      return;
    }
    openPopup(id);
  }

  /* ====================== Extensions menu ====================== */
  function menuItems() {
    var rows = list.map(function (ext) {
      var item = {
        label: ext.name,
        title: ext.name,
        iconNode: iconNode(ext, 16)
      };
      if (!ext.popupUrl) {
        item.disabled = true;
        item.hint = 'No popup';
        return item;
      }
      item.action = function () {
        openPopup(ext.id);
      };
      item.button = {
        icon: 'pin',
        pressed: !!ext.pinned,
        label: ext.pinned ? 'Remove ' + ext.name + ' from the toolbar' : 'Show ' + ext.name + ' in the toolbar',
        action: function () {
          U.safe(api.setPinned(ext.id, !ext.pinned));
        }
      };
      return item;
    });
    if (rows.length) rows.push({ separator: true });
    rows.push({ label: 'Manage extensions', icon: 'settings', action: function () { NB.commands.run('open-extensions'); } });
    return rows;
  }

  function openMenu() {
    if (NB.pop.isOpen('ext-menu')) {
      NB.pop.close('action');
      return;
    }
    menu = NB.menu.open({
      id: 'ext-menu',
      className: 'menu-extensions',
      label: 'Extensions',
      anchor: btnExtensions,
      trigger: btnExtensions,
      align: 'right',
      items: menuItems,
      onClose: function () {
        menu = null;
      }
    });
  }
  btnExtensions.addEventListener('click', openMenu);

  function init() {
    render();
    if (!api || NB.isPrivate) return;
    api.onChange(apply);
    api.onPopupSize(function (size) {
      if (!popup || !size || popup.failed) return;
      var id = popup.webContentsId;
      if (!id && popup.webview) {
        try {
          id = popup.webview.getWebContentsId();
        } catch (err) {
          id = 0;
        }
      }
      if (id && id !== size.webContentsId) return;
      if (!id) {
        /* the guest reported before the element did: keep it for dom-ready */
        popup.pendingSize = size;
        return;
      }
      popup.sized = true;
      sizePopup(size.width, size.height);
    });
    U.safe(api.list()).then(apply);
    var lastLimit = limitFor(window.innerWidth);
    function onResize() {
      var limit = limitFor(window.innerWidth);
      if (limit !== lastLimit) {
        lastLimit = limit;
        render();
      }
    }
    if (window.ResizeObserver) new ResizeObserver(onResize).observe(document.documentElement);
    window.addEventListener('resize', onResize);
  }

  NB.extensions = {
    init: init,
    openMenu: openMenu,
    openPopup: openPopup,
    /* an open-tab request from the popup: the tab opens, the popup closes */
    closePopup: function () {
      if (NB.pop.isOpen('ext-popup')) NB.pop.close('silent');
    },
    get list() {
      return list.slice();
    }
  };
})();
