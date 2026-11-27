/* Navigation buttons, site chip + site info bubble, zoom chip + zoom bubble (5.1, 5.4, 5.10, 5.11, 6.5). */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;

  var toolbarEl = U.$('toolbar');
  var omniboxEl = U.$('omnibox');
  var btnBack = U.$('btn-back');
  var btnForward = U.$('btn-forward');
  var btnReload = U.$('btn-reload');
  var btnHome = U.$('btn-home');
  var siteChip = U.$('site-chip');
  var zoomChip = U.$('zoom-chip');
  var chipIcon = siteChip.querySelector('.icon');
  var chipLabel = siteChip.querySelector('.site-chip-label');
  var reloadIcon = btnReload.querySelector('.icon');

  var roving = null;

  U.copyText = function (text) {
    function fallback() {
      var area = U.el('textarea', { class: 'sr-only', 'aria-hidden': 'true', tabindex: '-1' });
      area.value = text;
      document.body.appendChild(area);
      var previous = document.activeElement;
      area.select();
      var ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (err) {
        ok = false;
      }
      area.remove();
      if (previous && previous.focus) previous.focus({ preventScroll: true });
      return ok;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, fallback);
    }
    return Promise.resolve(fallback());
  };

  /* ---------- navigation buttons ---------- */
  U.setLabel(btnBack, 'Back', 'back');
  U.setLabel(btnForward, 'Forward', 'forward');
  U.setLabel(btnHome, 'Home', 'home');
  U.setLabel(U.$('new-tab-btn'), 'New tab', 'new-tab');

  function updateNav() {
    var tab = T.active();
    var focusedEl = document.activeElement;
    btnBack.disabled = !tab || !tab.canBack;
    btnForward.disabled = !tab || !tab.canForward;
    /* a button that disables itself while focused would drop focus on <body>; hand it to the page */
    if ((focusedEl === btnBack || focusedEl === btnForward) && focusedEl.disabled) T.focusPage();
    var loading = !!tab && tab.loading;
    U.setIcon(reloadIcon, loading ? 'stop' : 'reload', 16);
    if (loading) U.setLabel(btnReload, 'Stop loading');
    else U.setLabel(btnReload, 'Reload', 'reload');
    if (roving) roving.fix();
  }
  btnBack.addEventListener('click', function () {
    T.back(T.active());
  });
  btnForward.addEventListener('click', function () {
    T.forward(T.active());
  });
  btnReload.addEventListener('click', function (ev) {
    var tab = T.active();
    if (!tab) return;
    if (tab.loading) T.stop(tab);
    else T.reload(tab, ev.shiftKey);
  });
  btnHome.addEventListener('click', function () {
    T.home(T.active());
    T.focusPage();
  });

  /* ---------- site chip ---------- */
  function chipState(tab) {
    var typing = NB.omnibox ? NB.omnibox.typingKind() : null;
    if (typing) return { icon: typing === 'search' ? 'search' : 'globe', disabled: true };
    if (!tab) return { icon: 'search', disabled: true };
    var url = T.displayUrl(tab);
    var info = U.errorInfo(tab.url);
    if (info && !tab.pendingUrl) {
      if (info.code <= -200 && info.code >= -299) {
        return { kind: 'insecure', icon: 'warning', label: 'Not secure', tone: 'danger', aria: 'Connection is not secure. View site information' };
      }
      return { icon: 'globe', disabled: true };
    }
    if (!url || U.isNewTab(url)) return { icon: 'search', disabled: true };
    if (/^view-source:/i.test(url)) return { icon: 'code', label: 'Source', tone: 'static', aria: 'Page source', disabled: true, announce: true };
    if (U.isExtension(url)) return { icon: 'extension', label: 'Extension', tone: 'static', aria: 'Extension page', disabled: true, announce: true };
    if (/^https:/i.test(url)) return { kind: 'secure', icon: 'lock', aria: 'Connection is secure. View site information' };
    if (/^http:/i.test(url)) return { kind: 'insecure', icon: 'warning', label: 'Not secure', tone: 'danger', aria: 'Connection is not secure. View site information' };
    if (U.isInternal(url)) return { kind: 'nimbus', icon: 'logo', label: 'Nimbus', tone: 'accent', aria: 'Nimbus page. View site information' };
    if (/^file:/i.test(url)) return { kind: 'file', icon: 'file', label: 'File', aria: 'Local file. View site information' };
    return { icon: 'globe', disabled: true };
  }
  var chip = { disabled: true };
  function updateChip() {
    chip = chipState(T.active());
    U.setIcon(chipIcon, chip.icon, 14);
    chipLabel.hidden = !chip.label;
    chipLabel.textContent = chip.label || '';
    siteChip.disabled = !!chip.disabled;
    if (chip.tone) siteChip.setAttribute('data-tone', chip.tone);
    else siteChip.removeAttribute('data-tone');
    if (chip.disabled && !chip.announce) {
      siteChip.setAttribute('aria-hidden', 'true');
      siteChip.removeAttribute('aria-label');
      siteChip.removeAttribute('title');
      siteChip.removeAttribute('aria-haspopup');
    } else {
      siteChip.removeAttribute('aria-hidden');
      siteChip.setAttribute('aria-label', chip.aria);
      siteChip.title = chip.aria;
      if (chip.disabled) siteChip.removeAttribute('aria-haspopup');
      else siteChip.setAttribute('aria-haspopup', 'dialog');
    }
    if (roving) roving.fix();
  }

  var SITE_COPY = {
    secure: { icon: 'lock', title: 'Connection is secure', body: 'Information you send to this site, like passwords or card numbers, is private.' },
    insecure: { icon: 'warning', tone: 'danger', title: 'Connection is not secure', body: "Don't enter passwords or card numbers here. Anyone on the network could see them." },
    nimbus: { icon: 'logo', title: 'This is a Nimbus page', body: "It's part of your browser and stays on this computer." },
    file: { icon: 'file', title: "You're viewing a local file", body: 'This file is stored on your computer.' }
  };
  function openSiteInfo() {
    var tab = T.active();
    var copy = SITE_COPY[chip.kind];
    if (!tab || !copy) return;
    if (NB.pop.isOpen('site-info')) {
      NB.pop.close('action');
      return;
    }
    var url = T.displayUrl(tab);
    var host = U.hostOf(url) || U.cleanUrl(url);
    if (chip.kind === 'nimbus') host = U.cleanUrl(url);
    if (chip.kind === 'file') {
      try {
        host = decodeURIComponent(url.replace(/^file:\/\//i, ''));
      } catch (err) {
        host = url.replace(/^file:\/\//i, '');
      }
    }
    var titleId = 'site-info-title';
    var el = U.el('div', { class: 'bubble', role: 'dialog', 'aria-labelledby': titleId }, [
      U.el('div', { class: 'siteinfo-head' }, [
        U.el('span', { class: 'plate', 'data-tone': copy.tone || null }, [U.icon(copy.icon, 16)]),
        U.el('div', null, [
          U.el('h2', { class: 'siteinfo-title', id: titleId, text: copy.title }),
          U.el('p', { class: 'siteinfo-body', text: copy.body })
        ])
      ]),
      U.el('div', { class: 'siteinfo-host', text: host, title: host }),
      U.el('div', { class: 'siteinfo-actions' }, [
        U.el('button', {
          class: 'btn btn-ghost',
          type: 'button',
          text: 'Copy address',
          on: {
            click: function () {
              NB.pop.close('action');
              Promise.resolve(U.copyText(url)).then(function () {
                NB.toast('Address copied');
              });
            }
          }
        })
      ])
    ]);
    NB.pop.open({ id: 'site-info', el: el, anchor: siteChip, align: 'left', trigger: siteChip, mode: 'modal' });
  }
  siteChip.addEventListener('click', openSiteInfo);

  /* ---------- zoom ---------- */
  var STEPS = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500];
  var zoomUi = null;
  var zoomTimer = 0;

  function currentZoom() {
    var tab = T.active();
    return tab ? tab.zoom || 100 : 100;
  }
  function updateZoomChip() {
    var zoom = currentZoom();
    var show = zoom !== 100;
    zoomChip.hidden = !show;
    zoomChip.textContent = zoom + '%';
    var label = 'Zoom ' + zoom + '%. Change zoom';
    zoomChip.setAttribute('aria-label', label);
    zoomChip.title = label;
    zoomChip.setAttribute('aria-haspopup', 'dialog');
    if (zoomUi) zoomUi.value.textContent = zoom + '%';
    NB.bus.emit('zoom-changed', zoom);
    if (roving) roving.fix();
  }
  function zoomAnchor() {
    if (U.isVisible(zoomChip)) return zoomChip.getBoundingClientRect();
    var box = omniboxEl.getBoundingClientRect();
    return { left: box.right - 1, right: box.right, top: box.top, bottom: box.bottom };
  }
  function armZoomTimer() {
    clearTimeout(zoomTimer);
    if (!zoomUi || zoomUi.mode !== 'passive') return;
    zoomTimer = setTimeout(function () {
      if (!zoomUi || zoomUi.mode !== 'passive') return;
      if (zoomUi.el.matches(':hover') || zoomUi.el.contains(document.activeElement)) {
        armZoomTimer();
        return;
      }
      NB.pop.close('timer');
    }, 2000);
  }
  function openZoomBubble(mode) {
    if (zoomUi && NB.pop.isOpen('zoom')) {
      if (mode === 'modal' && zoomUi.mode === 'modal') {
        NB.pop.close('action');
        return;
      }
      if (mode === zoomUi.mode || zoomUi.mode === 'modal') {
        zoomUi.value.textContent = currentZoom() + '%';
        NB.pop.reposition();
        armZoomTimer();
        return;
      }
    }
    var value = U.el('span', { class: 'zoom-value', 'aria-live': 'polite', text: currentZoom() + '%' });
    var minus = U.el('button', { class: 'icon-btn', type: 'button', on: { click: function () { zoomBy(-1, 'bubble'); } } }, [U.icon('minus', 16)]);
    var plus = U.el('button', { class: 'icon-btn', type: 'button', on: { click: function () { zoomBy(1, 'bubble'); } } }, [U.icon('plus', 16)]);
    var reset = U.el('button', { class: 'btn btn-ghost', type: 'button', text: 'Reset', on: { click: function () { zoomReset('bubble'); } } });
    U.setLabel(minus, 'Zoom out', 'zoom-out');
    U.setLabel(plus, 'Zoom in', 'zoom-in');
    var el = U.el('div', { class: 'zoom-bubble', role: 'dialog', 'aria-label': 'Zoom' }, [minus, value, plus, reset]);
    zoomUi = { el: el, value: value, mode: mode };
    NB.pop.open({
      id: 'zoom',
      el: el,
      anchor: zoomAnchor,
      align: 'right',
      trigger: mode === 'modal' ? zoomChip : null,
      mode: mode,
      fitHeight: false,
      onClose: function () {
        clearTimeout(zoomTimer);
        zoomUi = null;
      }
    });
    armZoomTimer();
  }
  function setZoom(percent, source) {
    var tab = T.active();
    if (!tab) return;
    tab.zoom = percent;
    T.call(tab, 'setZoomFactor', percent / 100);
    updateZoomChip();
    if (source === 'menu' || source === 'bubble') {
      armZoomTimer();
      return;
    }
    var open = NB.pop.current;
    if (open && open.mode === 'modal' && open.id !== 'zoom') return;
    openZoomBubble('passive');
  }
  function zoomBy(direction, source) {
    var zoom = currentZoom();
    var next = zoom;
    if (direction > 0) {
      next = STEPS.filter(function (s) { return s > zoom; })[0] || STEPS[STEPS.length - 1];
    } else {
      var lower = STEPS.filter(function (s) { return s < zoom; });
      next = lower.length ? lower[lower.length - 1] : STEPS[0];
    }
    setZoom(next, source);
  }
  function zoomReset(source) {
    setZoom(100, source);
  }
  zoomChip.addEventListener('click', function () {
    openZoomBubble('modal');
  });

  /* ---------- wiring ---------- */
  function updateAll() {
    updateNav();
    updateChip();
    updateZoomChip();
  }
  NB.bus.on('tab-updated', function (tab) {
    if (tab.id !== T.activeId) return;
    updateNav();
    updateChip();
    if (zoomChip.hidden === (tab.zoom !== 100) || zoomChip.textContent !== tab.zoom + '%') updateZoomChip();
  });
  NB.bus.on('tab-activated', function (tab) {
    var factor = T.call(tab, 'getZoomFactor');
    if (typeof factor === 'number' && factor > 0) tab.zoom = Math.round(factor * 100);
    updateAll();
  });
  NB.bus.on('tab-navigated', function (tab) {
    if (tab.id === T.activeId) updateAll();
  });
  NB.bus.on('omnibox-state', updateChip);
  NB.bus.on('settings', function (settings) {
    btnHome.hidden = !settings.showHomeButton;
    if (roving) roving.fix();
  });

  NB.toolbar = {
    init: function () {
      btnHome.hidden = !(NB.settings && NB.settings.showHomeButton);
      roving = U.roving(toolbarEl, 'button');
      updateAll();
    },
    update: updateAll,
    updateChip: updateChip,
    zoomBy: zoomBy,
    zoomReset: zoomReset,
    currentZoom: currentZoom,
    fixRoving: function () {
      if (roving) roving.fix();
    },
    firstButton: function () {
      return roving ? roving.items()[0] : null;
    }
  };
})();
