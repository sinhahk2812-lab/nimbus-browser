/* Downloads button states and popover (5.7, 10.4). */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;
  var api = NB.api.downloads;

  var button = U.$('btn-downloads');
  var track = button.querySelector('.dl-track');
  var fill = button.querySelector('.dl-fill');
  var dot = button.querySelector('.dl-dot');
  fill.setAttribute('data-motion', 'essential');

  var list = [];
  var unseen = false;
  var ui = null;          /* { el, body, rows: {id: row}, mode } */
  var autoTimer = 0;

  function isActive(d) {
    return d.state === 'progressing' || d.state === 'paused';
  }

  function statusLine(d) {
    var got = U.formatSize(d.received);
    var hasTotal = d.total > 0;
    switch (d.state) {
      case 'progressing': {
        var text = hasTotal ? got + ' of ' + U.formatSize(d.total) : got;
        if (d.speed > 0) {
          text += ' · ' + U.formatSpeed(d.speed);
          if (hasTotal) {
            var left = U.formatTimeLeft((d.total - d.received) / d.speed);
            if (left) text += ' · ' + left;
          }
        }
        return text;
      }
      case 'paused':
        return 'Paused · ' + (hasTotal ? got + ' of ' + U.formatSize(d.total) : got);
      case 'completed':
        return U.formatSize(d.total || d.received) + ' · Done';
      case 'cancelled':
        return 'Cancelled';
      default:
        return 'Download failed';
    }
  }

  /* ---------- toolbar button ---------- */
  function updateButton() {
    var active = list.filter(isActive);
    var label = 'Downloads';
    if (active.length) {
      button.setAttribute('data-active', '');
      track.hidden = false;
      dot.hidden = true;
      var known = active.filter(function (d) { return d.total > 0; });
      label += ', ' + active.length + ' in progress';
      if (known.length) {
        var received = known.reduce(function (sum, d) { return sum + d.received; }, 0);
        var total = known.reduce(function (sum, d) { return sum + d.total; }, 0);
        var pct = U.clamp(Math.round((received / total) * 100), 0, 100);
        button.removeAttribute('data-indeterminate');
        fill.style.width = pct + '%';
        label += ', ' + pct + '%';
      } else {
        fill.style.width = '';
        button.setAttribute('data-indeterminate', '');
      }
    } else {
      button.removeAttribute('data-active');
      button.removeAttribute('data-indeterminate');
      track.hidden = true;
      dot.hidden = !unseen;
      if (unseen) label += ', new files ready';
    }
    button.setAttribute('aria-label', label);
    button.title = label;
  }

  /* ---------- popover rows ---------- */
  function openFile(d) {
    U.safe(api.open(d.id)).then(function (ok) {
      if (ok === false) NB.toast('This file was moved or deleted.');
    });
  }
  function actionButton(icon, label, run) {
    return U.el('button', {
      class: 'icon-btn sm',
      type: 'button',
      'aria-label': label,
      title: label,
      on: {
        click: function (ev) {
          ev.stopPropagation();
          run();
        }
      }
    }, [U.icon(icon, 16)]);
  }
  function buildActions(row, d) {
    row.actions.textContent = '';
    var id = d.id;
    if (d.state === 'progressing') {
      row.actions.appendChild(actionButton('pause', 'Pause', function () { U.safe(api.pause(id)); }));
      row.actions.appendChild(actionButton('close', 'Cancel', function () { U.safe(api.cancel(id)); }));
    } else if (d.state === 'paused') {
      row.actions.appendChild(actionButton('play', 'Resume', function () { U.safe(api.resume(id)); }));
      row.actions.appendChild(actionButton('close', 'Cancel', function () { U.safe(api.cancel(id)); }));
    } else if (d.state === 'completed') {
      row.actions.appendChild(actionButton('folder-open', 'Show in folder', function () {
        U.safe(api.showInFolder(id)).then(function (ok) {
          if (ok === false) NB.toast('This file was moved or deleted.');
        });
      }));
    } else {
      row.actions.appendChild(actionButton('close', 'Remove from list', function () { U.safe(api.remove(id)); }));
    }
  }
  function patchRow(row, d) {
    row.data = d;
    var name = U.middleTruncate(d.filename || 'download', 28);
    if (row.name.textContent !== name) row.name.textContent = name;
    row.el.title = d.filename || '';
    var status = statusLine(d);
    if (row.status.textContent !== status) row.status.textContent = status;
    var showBar = isActive(d);
    row.bar.hidden = !showBar;
    if (showBar) row.fill.style.width = (d.total > 0 ? U.clamp((d.received / d.total) * 100, 0, 100) : d.state === 'paused' ? 0 : 35) + '%';
    if (row.state !== d.state) {
      var hadFocus = row.actions.contains(document.activeElement);
      row.state = d.state;
      row.el.setAttribute('data-state', d.state);
      buildActions(row, d);
      if (d.state === 'completed') {
        row.el.setAttribute('data-openable', '');
        row.el.tabIndex = 0;
        row.el.setAttribute('role', 'button');
        row.el.setAttribute('aria-label', 'Open ' + (d.filename || 'file'));
      } else {
        row.el.removeAttribute('data-openable');
        row.el.removeAttribute('tabindex');
        row.el.removeAttribute('role');
        row.el.removeAttribute('aria-label');
      }
      if (hadFocus) {
        var first = row.actions.querySelector('button');
        if (first) first.focus({ preventScroll: true });
      }
    }
  }
  function makeRow(d) {
    var row = { state: null, data: d };
    row.name = U.el('div', { class: 'dl-name' });
    row.status = U.el('div', { class: 'dl-status' });
    row.fill = U.el('div', { class: 'dl-bar-fill' });
    row.bar = U.el('div', { class: 'dl-bar', hidden: true }, [row.fill]);
    row.actions = U.el('div', { class: 'dl-actions' });
    row.el = U.el('div', { class: 'dl-item' }, [
      U.el('span', { class: 'plate' }, [U.icon('file', 16)]),
      U.el('div', { class: 'dl-main' }, [row.name, row.status, row.bar]),
      row.actions
    ]);
    row.el.addEventListener('click', function () {
      if (row.data.state === 'completed') openFile(row.data);
    });
    row.el.addEventListener('keydown', function (ev) {
      if (ev.target !== row.el || row.data.state !== 'completed') return;
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        openFile(row.data);
      }
    });
    patchRow(row, d);
    return row;
  }
  function renderRows() {
    if (!ui) return;
    var top = list.slice(0, 5);
    var keep = {};
    top.forEach(function (d) { keep[d.id] = true; });
    var focusLost = false;
    Object.keys(ui.rows).forEach(function (id) {
      if (keep[id]) return;
      if (ui.rows[id].el.contains(document.activeElement)) focusLost = true;
      ui.rows[id].el.remove();
      delete ui.rows[id];
    });
    if (ui.empty) {
      ui.empty.remove();
      ui.empty = null;
    }
    if (!top.length) {
      ui.empty = U.el('div', { class: 'dl-empty', text: 'No downloads yet' });
      ui.body.appendChild(ui.empty);
    }
    top.forEach(function (d, i) {
      var row = ui.rows[d.id];
      if (row) patchRow(row, d);
      else row = ui.rows[d.id] = makeRow(d);
      if (ui.body.children[i] !== row.el) ui.body.insertBefore(row.el, ui.body.children[i] || null);
    });
    if (focusLost && ui.mode === 'modal') {
      var next = U.focusables(ui.el)[0];
      if (next) next.focus({ preventScroll: true });
    }
    NB.pop.reposition();
  }

  /* ---------- popover ---------- */
  function armAutoClose() {
    clearTimeout(autoTimer);
    if (!ui || ui.mode !== 'passive') return;
    autoTimer = setTimeout(function () {
      if (!ui || ui.mode !== 'passive') return;
      if (ui.el.matches(':hover') || ui.el.contains(document.activeElement)) {
        armAutoClose();
        return;
      }
      NB.pop.close('timer');
    }, 5000);
  }
  function openPopover(mode) {
    if (ui && NB.pop.isOpen('downloads')) {
      if (mode === 'modal' && ui.mode === 'modal') {
        NB.pop.close('action');
        return;
      }
      if (mode === 'passive') {
        armAutoClose();
        return;
      }
    }
    var showAll = U.el('button', {
      class: 'btn btn-ghost compact',
      type: 'button',
      text: 'Show all',
      on: {
        click: function () {
          NB.pop.close('silent');
          T.openInternal('nimbus://downloads/');
        }
      }
    });
    var body = U.el('div', { class: 'dl-list' });
    var el = U.el('div', { class: 'dl-popover', role: 'dialog', 'aria-label': 'Downloads' }, [
      U.el('div', { class: 'dl-header' }, [U.el('h2', { class: 'dl-heading', text: 'Downloads' }), showAll]),
      body
    ]);
    ui = { el: el, body: body, rows: {}, mode: mode, empty: null };
    renderRows();
    unseen = false;
    updateButton();
    NB.pop.open({
      id: 'downloads',
      el: el,
      anchor: button,
      align: 'right',
      trigger: button,
      mode: mode,
      initialFocus: function () {
        var first = body.querySelector('[tabindex="0"], button');
        return first || showAll;
      },
      onClose: function () {
        clearTimeout(autoTimer);
        ui = null;
      }
    });
    armAutoClose();
  }
  button.addEventListener('click', function () {
    openPopover('modal');
  });
  button.addEventListener('animationend', function () {
    button.removeAttribute('data-nudge');
  });

  function onUpdate(payload) {
    if (!payload) return;
    var previous = list;
    list = Array.isArray(payload.list) ? payload.list : list;
    if (payload.reason === 'started') {
      button.removeAttribute('data-nudge');
      void button.offsetWidth;
      button.setAttribute('data-nudge', '');
      if (!NB.pop.current) openPopover('passive');
    } else if (payload.reason === 'done' && payload.id != null) {
      var item = list.filter(function (d) { return d.id === payload.id; })[0];
      var before = previous.filter(function (d) { return d.id === payload.id; })[0];
      if (item && item.state === 'completed' && (!before || before.state !== 'completed')) {
        var message = (item.filename || 'File') + ' downloaded';
        if (ui) NB.announce(message);
        else {
          unseen = true;
          NB.toast(message);
        }
      }
    }
    updateButton();
    renderRows();
  }

  NB.downloads = {
    init: function () {
      api.onUpdate(onUpdate);
      return U.safe(api.list()).then(function (items) {
        if (Array.isArray(items)) list = items;
        updateButton();
        renderRows();
      });
    },
    openPopover: openPopover
  };
})();
