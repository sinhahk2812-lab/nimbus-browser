/* Nimbus downloads page (nimbus://downloads/) — DESIGN_SPEC 9.6 */
(function () {
  'use strict';

  var kit = window.PageKit;
  var api = kit.api;
  var el = kit.el;

  var $ = function (id) { return document.getElementById(id); };
  var listNode = $('list');
  var stateNode = $('state');
  var clearButton = $('clear-finished');

  var all = [];            // complete list from main, newest first
  var rows = {};           // id -> row record
  var query = '';
  var loaded = false;
  var failed = false;
  var stateKey = '';

  function isActive(item) {
    return item.state === 'progressing' || item.state === 'paused';
  }

  function nameOf(item) {
    if (item.filename) return item.filename;
    var path = String(item.path || '');
    var cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    return (cut === -1 ? path : path.slice(cut + 1)) || kit.cleanUrl(item.url) || 'Download';
  }

  /* --------------------------------------------------------------- status */

  function statusLine(item) {
    var received = Number(item.received) || 0;
    var total = Number(item.total) || 0;
    var speed = Number(item.speed) || 0;
    var parts;
    if (item.state === 'progressing') {
      if (total > 0) {
        parts = [kit.formatSize(received) + ' of ' + kit.formatSize(total), kit.formatSpeed(speed)];
        var left = speed > 0 ? kit.formatTimeLeft((total - received) / speed) : '';
        if (left) parts.push(left);
      } else {
        parts = [kit.formatSize(received), kit.formatSpeed(speed)];
      }
      return parts.join(' · ');
    }
    if (item.state === 'paused') {
      return 'Paused · ' + kit.formatSize(received) + (total > 0 ? ' of ' + kit.formatSize(total) : '');
    }
    if (item.state === 'completed') {
      parts = [kit.formatSize(total || received), 'Done'];
      if (item.startedAt) parts.push(kit.formatClock(item.startedAt));
      return parts.join(' · ');
    }
    if (item.state === 'cancelled') return 'Cancelled';
    return 'Download failed';
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  /* -------------------------------------------------------------- actions */

  function refresh() {
    return Promise.resolve()
      .then(function () { return api.downloads.list(); })
      .then(function (list) {
        loaded = true;
        failed = false;
        sync(list, null, null);
      })
      .catch(function () {
        if (!loaded) failed = true;
        paintState();
      });
  }

  function act(method, id) {
    return Promise.resolve()
      .then(function () { return api.downloads[method](id); })
      .then(function (ok) {
        if (!ok && (method === 'open' || method === 'showInFolder')) kit.toast('This file was moved or deleted.');
        return ok;
      }, function () {
        kit.toast('Something went wrong. Try again.');
        return false;
      })
      .then(function (ok) {
        return refresh().then(function () { return ok; });
      });
  }

  function textButton(label, name, onClick) {
    var button = el('button', { class: 'btn btn-ghost', type: 'button', 'aria-label': label + ': ' + name, text: label });
    button.addEventListener('click', onClick);
    return button;
  }

  function removeButton(item, name) {
    var button = el('button', {
      class: 'icon-btn', type: 'button', 'aria-label': 'Remove from list: ' + name, title: 'Remove from list'
    }, kit.icon('close'));
    button.addEventListener('click', function () { act('remove', item.id); });
    return button;
  }

  function buildActions(item, name) {
    var id = item.id;
    if (item.state === 'progressing') {
      return [
        textButton('Pause', name, function () { act('pause', id); }),
        textButton('Cancel', name, function () { act('cancel', id); })
      ];
    }
    if (item.state === 'paused') {
      return [
        textButton('Resume', name, function () { act('resume', id); }),
        textButton('Cancel', name, function () { act('cancel', id); })
      ];
    }
    if (item.state === 'completed') {
      return [
        textButton('Open', name, function () { act('open', id); }),
        textButton('Show in folder', name, function () { act('showInFolder', id); }),
        removeButton(item, name)
      ];
    }
    return [
      textButton('Copy link', name, function () {
        kit.copyText(item.url).then(function (ok) {
          kit.toast(ok ? 'Link copied' : 'Couldn\'t copy the link');
        });
      }),
      removeButton(item, name)
    ];
  }

  /* ----------------------------------------------------------------- rows */

  function createRow(item) {
    var nameSlot = el('div', { class: 'dl-name-slot' });
    var host = el('span', { class: 'dl-host truncate' });
    var status = el('span', { class: 'dl-status' });
    var fill = el('div', { class: 'progress-fill' });
    var progress = el('div', { class: 'progress dl-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', hidden: true }, fill);
    var actions = el('div', { class: 'dl-actions' });
    var node = el('li', { class: 'dl-row', 'data-id': item.id }, [
      el('div', { class: 'dl-plate', 'aria-hidden': 'true' }, kit.icon('file', 20)),
      el('div', { class: 'dl-main' }, [nameSlot, host, status, progress]),
      actions
    ]);
    return { id: item.id, node: node, nameSlot: nameSlot, host: host, status: status, progress: progress, fill: fill, actions: actions, state: null, name: null, removing: false };
  }

  /** Update one row in place; controls are rebuilt only when the state changes. */
  function updateRow(row, item) {
    var name = nameOf(item);
    if (row.state !== item.state || row.name !== name) {
      var active = document.activeElement;
      var focusWasInside = row.node.contains(active);
      var focusWasName = focusWasInside && row.nameSlot.contains(active);
      row.state = item.state;
      row.name = name;
      row.node.setAttribute('data-state', item.state);

      kit.clear(row.nameSlot);
      var shown = kit.middleTruncate(name, 64);
      var nameNode;
      if (item.state === 'completed') {
        nameNode = el('button', { class: 'link-btn dl-name', type: 'button', title: name, 'aria-label': 'Open ' + name, text: shown });
        nameNode.addEventListener('click', function () { act('open', item.id); });
      } else {
        nameNode = el('span', { class: 'dl-name', title: name, text: shown });
      }
      row.nameSlot.appendChild(nameNode);

      kit.clear(row.actions);
      buildActions(item, name).forEach(function (button) { row.actions.appendChild(button); });
      row.progress.setAttribute('aria-label', 'Download progress: ' + name);

      if (focusWasInside) {
        var target = (focusWasName && row.nameSlot.querySelector('button')) || row.actions.querySelector('button');
        if (target) target.focus();
      }
    }

    setText(row.host, kit.hostOf(item.url) || kit.cleanUrl(item.url));
    setText(row.status, statusLine(item));

    var showBar = isActive(item);
    row.progress.hidden = !showBar;
    if (showBar) {
      var total = Number(item.total) || 0;
      var received = Number(item.received) || 0;
      if (item.state === 'paused') row.progress.setAttribute('data-paused', 'true');
      else row.progress.removeAttribute('data-paused');
      if (total > 0) {
        var percent = Math.max(0, Math.min(100, Math.round((received / total) * 100)));
        row.progress.removeAttribute('data-indeterminate');
        row.progress.removeAttribute('data-motion');
        row.progress.setAttribute('aria-valuenow', String(percent));
        row.fill.style.width = Math.max(0, Math.min(100, (received / total) * 100)).toFixed(1) + '%';
      } else {
        row.progress.removeAttribute('aria-valuenow');
        row.fill.style.width = '';
        if (item.state === 'progressing') {
          row.progress.setAttribute('data-indeterminate', 'true');
          row.progress.setAttribute('data-motion', 'essential');
        } else {
          row.progress.removeAttribute('data-indeterminate');
          row.progress.removeAttribute('data-motion');
          row.fill.style.width = '50%';
        }
      }
    }
  }

  function matches(item) {
    if (!query) return true;
    var haystack = (nameOf(item) + ' ' + (item.url || '')).toLowerCase();
    return query.toLowerCase().split(/\s+/).filter(Boolean).every(function (token) {
      return haystack.indexOf(token) !== -1;
    });
  }

  function liveRows() {
    return Array.prototype.filter.call(listNode.children, function (node) {
      return !node.classList.contains('row-removing') && node.getAttribute('data-gone') !== 'true';
    });
  }

  function dropRow(row, animate) {
    delete rows[row.id];
    row.removing = true;
    row.node.setAttribute('data-gone', 'true');
    if (row.node.contains(document.activeElement)) {
      var live = liveRows();
      var sibling = row.node.nextElementSibling || row.node.previousElementSibling;
      while (sibling && live.indexOf(sibling) === -1) sibling = sibling.nextElementSibling;
      var target = sibling ? sibling.querySelector('.dl-actions button') : null;
      (target || searchUi.input).focus();
    }
    if (animate) {
      kit.removeRow(row.node).then(paintState);
    } else if (row.node.parentNode) {
      row.node.parentNode.removeChild(row.node);
    }
  }

  /** Bring the DOM in line with `list` without rebuilding rows that stay. */
  function sync(list, reason, changedId) {
    all = (Array.isArray(list) ? list : []).filter(function (item) { return item && item.id !== undefined && item.id !== null; });
    var visible = all.filter(matches);
    var keep = {};
    visible.forEach(function (item) { keep[item.id] = true; });

    Object.keys(rows).forEach(function (id) {
      if (!keep[id]) dropRow(rows[id], reason === 'removed' && String(changedId) === id);
    });

    var live = liveRows();
    visible.forEach(function (item, position) {
      var row = rows[item.id];
      if (!row) {
        row = createRow(item);
        rows[item.id] = row;
      }
      updateRow(row, item);
      if (live[position] !== row.node) {
        var from = live.indexOf(row.node);
        if (from !== -1) live.splice(from, 1);
        listNode.insertBefore(row.node, live[position] || null);
        live.splice(position, 0, row.node);
      }
    });

    clearButton.disabled = !all.some(function (item) { return !isActive(item); });
    paintState();
  }

  function paintState() {
    var count = Object.keys(rows).length;
    listNode.hidden = listNode.children.length === 0;
    var key;
    if (failed) key = 'failed';
    else if (!loaded) key = 'loading';
    else if (count > 0 || listNode.children.length > 0) key = 'list';
    else if (query) key = 'none:' + query;
    else key = 'empty';
    if (key === stateKey) return;
    stateKey = key;
    kit.clear(stateNode);
    if (key === 'failed') {
      stateNode.appendChild(kit.errorState('Couldn\'t load your downloads', function () {
        failed = false;
        paintState();
        refresh();
      }));
    } else if (key === 'loading') {
      stateNode.appendChild(kit.loadingState('Loading downloads…'));
    } else if (key === 'empty') {
      stateNode.appendChild(kit.emptyState({ icon: 'download', title: 'No downloads yet', body: 'Files you download will show up here.' }));
    } else if (key !== 'list') {
      stateNode.appendChild(kit.emptyState({ icon: 'search', title: 'No downloads match “' + query + '”', body: 'Try a different word.' }));
    }
  }

  /* ------------------------------------------------------ header controls */

  var searchUi = kit.searchField(document.querySelector('.search-field'), function (value) {
    query = value;
    sync(all, null, null);
  }, 150);

  clearButton.addEventListener('click', function () {
    clearButton.disabled = true;
    Promise.resolve()
      .then(function () { return api.downloads.clearFinished(); })
      .catch(function () { kit.toast('Something went wrong. Try again.'); })
      .then(refresh)
      .then(function () {
        if (clearButton.disabled) searchUi.input.focus();
      });
  });

  /* ---------------------------------------------------------- live update */

  if (api.downloads && api.downloads.onUpdate) {
    api.downloads.onUpdate(function (payload) {
      if (!payload || !Array.isArray(payload.list)) {
        refresh();
        return;
      }
      loaded = true;
      failed = false;
      sync(payload.list, payload.reason, payload.id);
    });
  }

  paintState();
  refresh();
})();
