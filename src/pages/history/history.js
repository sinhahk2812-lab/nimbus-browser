/* Nimbus history page (nimbus://history/) — DESIGN_SPEC 9.4 */
(function () {
  'use strict';

  var kit = window.PageKit;
  var api = kit.api;
  var el = kit.el;

  var PAGE_SIZE = 100;
  var COUNT_LIMIT = 100000;

  var $ = function (id) { return document.getElementById(id); };
  var groupsNode = $('groups');
  var stateNode = $('state');
  var sentinel = $('sentinel');
  var resultLine = $('result-line');
  var actionsBar = $('actions');
  var selectionBar = $('selection-bar');
  var selectionCount = $('selection-count');

  var query = '';
  var generation = 0;      // bumped on every fresh load; stale responses are dropped
  var entries = [];        // loaded entries, newest first
  var groups = [];         // { dayStart, node, list, rows: { id: li } }
  var done = false;
  var loading = false;
  var failed = false;
  var selected = {};       // id -> true
  var lastToggled = null;

  if (kit.isPrivate) $('private-banner').hidden = false;

  /* ------------------------------------------------------------ rendering */

  function dayLabel(dayStart) {
    var today = kit.startOfDay(Date.now());
    var yesterday = kit.startOfDay(today - 1);
    var long = kit.formatLongDate(dayStart);
    if (dayStart === today) return 'Today · ' + long;
    if (dayStart === yesterday) return 'Yesterday · ' + long;
    return long;
  }

  function titleOf(entry) {
    return entry.title || kit.cleanUrl(entry.url);
  }

  function createGroup(dayStart) {
    var headingId = kit.nextId('day');
    var list = el('ul', { class: 'card', 'aria-labelledby': headingId });
    var heading = el('div', { class: 'day-heading sticky-heading' }, el('h2', { id: headingId, text: dayLabel(dayStart) }));
    if (!query) {
      var button = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Delete day' });
      button.addEventListener('click', function () { deleteDay(group, button); });
      heading.appendChild(button);
    }
    var group = { dayStart: dayStart, list: list, rows: {}, node: el('section', { class: 'history-group' }, [heading, list]) };
    groups.push(group);
    groupsNode.appendChild(group.node);
    return group;
  }

  function buildRow(entry) {
    var title = titleOf(entry);
    var box = el('input', { type: 'checkbox', class: 'checkbox', 'aria-label': 'Select ' + title });
    box.checked = !!selected[entry.id];
    box.addEventListener('click', function (event) {
      toggle(entry.id, box.checked, event.shiftKey);
    });
    var anchor = el('a', { class: 'history-title', title: title + '\n' + entry.url, text: title });
    kit.link(anchor, entry.url);
    var remove = el('button', {
      class: 'icon-btn icon-btn-sm reveal', type: 'button',
      'aria-label': 'Remove from history: ' + title, title: 'Remove from history'
    }, kit.icon('close'));
    remove.addEventListener('click', function () { removeEntries([entry.id], remove); });
    var time = el('time', { class: 'history-time', datetime: new Date(entry.lastVisit).toISOString(), text: kit.formatClock(entry.lastVisit) });
    return el('li', { class: 'list-row history-row', 'data-id': entry.id, 'data-selected': selected[entry.id] ? 'true' : null }, [
      el('label', { class: 'history-check' }, box),
      time,
      kit.favicon(entry.favicon, 'globe'),
      anchor,
      el('span', { class: 'history-host', text: kit.hostOf(entry.url) }),
      remove
    ]);
  }

  function appendEntries(list) {
    list.forEach(function (entry) {
      if (!entry || !entry.id) return;
      var dayStart = kit.startOfDay(entry.lastVisit);
      var group = groups[groups.length - 1];
      if (!group || group.dayStart !== dayStart) group = createGroup(dayStart);
      var row = buildRow(entry);
      group.rows[entry.id] = row;
      group.list.appendChild(row);
      entries.push(entry);
    });
  }

  function clearView() {
    kit.clear(groupsNode);
    groups = [];
    entries = [];
  }

  function paintState() {
    kit.clear(stateNode);
    if (failed) {
      stateNode.appendChild(kit.errorState('Couldn\'t load your history', function () {
        failed = false;
        loadMore();
      }));
      return;
    }
    if (loading) {
      stateNode.appendChild(kit.loadingState(entries.length ? 'Loading more…' : 'Loading history…'));
      return;
    }
    if (done && !entries.length) {
      stateNode.appendChild(query
        ? kit.emptyState({ icon: 'search', title: 'No results for “' + query + '”', body: 'Try a different word or check the spelling.' })
        : kit.emptyState({ icon: 'history', title: 'No history yet', body: 'Pages you visit will show up here.' }));
    }
  }

  function paintResultLine(count) {
    if (!query || count === null || count === 0) {
      resultLine.hidden = true;
      resultLine.textContent = '';
      return;
    }
    resultLine.hidden = false;
    resultLine.textContent = kit.plural(count, 'result', 'results') + ' for “' + query + '”';
  }

  /* -------------------------------------------------------------- loading */

  function sentinelNear() {
    return sentinel.getBoundingClientRect().top - window.innerHeight < 400;
  }

  function loadMore() {
    if (loading || done || failed) return;
    loading = true;
    paintState();
    var gen = generation;
    var offset = entries.length;
    Promise.resolve()
      .then(function () { return api.history.search({ query: query, limit: PAGE_SIZE, offset: offset }); })
      .then(function (list) {
        if (gen !== generation) return;
        var page = Array.isArray(list) ? list : [];
        loading = false;
        if (page.length < PAGE_SIZE) done = true;
        appendEntries(page);
        paintState();
        if (query && offset === 0) countResults(gen, page.length);
        if (!done && sentinelNear()) loadMore();
      })
      .catch(function () {
        if (gen !== generation) return;
        loading = false;
        failed = true;
        paintState();
      });
  }

  function countResults(gen, firstPageLength) {
    if (firstPageLength < PAGE_SIZE) {
      paintResultLine(firstPageLength);
      return;
    }
    Promise.resolve()
      .then(function () { return api.history.search({ query: query, limit: COUNT_LIMIT, offset: 0 }); })
      .then(function (all) {
        if (gen === generation) paintResultLine(Array.isArray(all) ? all.length : firstPageLength);
      })
      .catch(function () {});
  }

  /** Start over for the current query. */
  function reload() {
    generation += 1;
    loading = false;
    done = false;
    failed = false;
    clearSelection();
    clearView();
    paintResultLine(null);
    loadMore();
  }

  /** Which control of which row has keyboard focus, so a refresh can put it back. */
  function focusedRowControl() {
    var active = document.activeElement;
    if (!active || !groupsNode.contains(active)) return null;
    var row = active.closest('.history-row');
    return {
      id: row ? row.getAttribute('data-id') : null,
      selector: active.classList.contains('history-title') ? '.history-title' : active.classList.contains('checkbox') ? '.checkbox' : '.icon-btn'
    };
  }

  function restoreFocus(memo) {
    if (!memo) return;
    var row = memo.id ? rowFor(memo.id) : null;
    var target = row ? row.querySelector(memo.selector) : null;
    (target || searchUi.input).focus({ preventScroll: true });
  }

  /** Refresh the first page without flashing a loading state. */
  function softReload() {
    var gen = generation + 1;
    generation = gen;
    loading = true;
    Promise.resolve()
      .then(function () { return api.history.search({ query: query, limit: PAGE_SIZE, offset: 0 }); })
      .then(function (list) {
        if (gen !== generation) return;
        var page = Array.isArray(list) ? list : [];
        var focus = focusedRowControl();
        loading = false;
        failed = false;
        done = page.length < PAGE_SIZE;
        clearView();
        appendEntries(page);
        paintState();
        restoreFocus(focus);
        if (!done && sentinelNear()) loadMore();
      })
      .catch(function () {
        if (gen !== generation) return;
        loading = false;
        paintState();
      });
  }

  if (typeof IntersectionObserver === 'function') {
    new IntersectionObserver(function (records) {
      if (records.some(function (record) { return record.isIntersecting; })) loadMore();
    }, { rootMargin: '0px 0px 400px 0px' }).observe(sentinel);
  } else {
    window.addEventListener('scroll', function () {
      if (sentinelNear()) loadMore();
    }, { passive: true });
  }

  /* ------------------------------------------------------------ selection */

  function selectedIds() {
    return Object.keys(selected);
  }

  function rowFor(id) {
    for (var i = 0; i < groups.length; i++) {
      if (groups[i].rows[id]) return groups[i].rows[id];
    }
    return null;
  }

  function paintSelection() {
    var count = selectedIds().length;
    selectionBar.hidden = count === 0;
    actionsBar.hidden = count !== 0;
    selectionCount.textContent = count ? count + ' selected' : '';
  }

  function setSelected(id, on) {
    if (on) selected[id] = true;
    else delete selected[id];
    var row = rowFor(id);
    if (!row) return;
    if (on) row.setAttribute('data-selected', 'true');
    else row.removeAttribute('data-selected');
    var box = row.querySelector('.checkbox');
    if (box) box.checked = on;
  }

  function toggle(id, on, range) {
    if (range && lastToggled && lastToggled !== id) {
      var from = -1;
      var to = -1;
      entries.forEach(function (entry, index) {
        if (entry.id === lastToggled) from = index;
        if (entry.id === id) to = index;
      });
      if (from !== -1 && to !== -1) {
        for (var i = Math.min(from, to); i <= Math.max(from, to); i++) setSelected(entries[i].id, on);
      }
    }
    setSelected(id, on);
    lastToggled = id;
    paintSelection();
  }

  function clearSelection() {
    selectedIds().forEach(function (id) { setSelected(id, false); });
    selected = {};
    lastToggled = null;
    paintSelection();
  }

  $('selection-cancel').addEventListener('click', function () {
    var first = selectedIds()[0];
    var row = first && rowFor(first);
    clearSelection();
    var box = row && row.querySelector('.checkbox');
    if (box) box.focus();
    else searchUi.input.focus();
  });

  $('selection-delete').addEventListener('click', function () {
    var ids = selectedIds();
    if (!ids.length) return;
    removeEntries(ids, null).then(function (removed) {
      if (removed > 1) kit.toast(removed + ' pages removed from history');
      searchUi.input.focus();
    });
  });

  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape' || event.defaultPrevented || !selectedIds().length) return;
    if (document.querySelector('dialog[open], .menu')) return;
    if (event.target === searchUi.input && searchUi.input.value) return;
    clearSelection();
  });

  /* -------------------------------------------------------------- removal */

  function dropFromView(ids) {
    var gone = {};
    ids.forEach(function (id) { gone[id] = true; });
    entries = entries.filter(function (entry) { return !gone[entry.id]; });
    ids.forEach(function (id) {
      if (selected[id]) delete selected[id];
      groups.forEach(function (group) {
        var row = group.rows[id];
        if (!row) return;
        delete group.rows[id];
        kit.removeRow(row).then(function () {
          if (Object.keys(group.rows).length === 0 && group.node.parentNode) {
            group.node.parentNode.removeChild(group.node);
            groups = groups.filter(function (g) { return g !== group; });
            if (!entries.length) paintState();
          }
        });
      });
    });
    paintSelection();
    if (!done && sentinelNear()) loadMore();
  }

  /** Remove entries by id; `origin` is the control that asked (for focus hand-over). */
  function removeEntries(ids, origin) {
    var nextFocus = null;
    if (origin) {
      var row = origin.closest('.history-row');
      var sibling = row && (row.nextElementSibling || row.previousElementSibling);
      nextFocus = sibling ? sibling.querySelector('.icon-btn') : null;
    }
    return Promise.all(ids.map(function (id) {
      return Promise.resolve()
        .then(function () { return api.history.remove(id); })
        .then(function (ok) { return ok ? id : null; }, function () { return null; });
    })).then(function (results) {
      var removed = results.filter(Boolean);
      if (removed.length !== ids.length) kit.toast('Some pages couldn\'t be removed');
      dropFromView(removed);
      if (origin) (nextFocus || searchUi.input).focus();
      return removed.length;
    });
  }

  function deleteDay(group, button) {
    var dayStart = group.dayStart;
    var until = kit.nextDay(dayStart);
    var shortDate = kit.formatDayMonth(dayStart);
    var loaded = Object.keys(group.rows).length;
    Promise.resolve()
      .then(function () { return api.history.search({ from: dayStart, to: until, limit: COUNT_LIMIT, offset: 0 }); })
      .then(function (list) { return Array.isArray(list) ? list.length : loaded; }, function () { return loaded; })
      .then(function (count) {
        var total = Math.max(count, loaded);
        return kit.confirm({
          title: 'Delete this day?',
          message: 'This removes ' + kit.plural(total, 'page', 'pages') + ' from ' + shortDate + '. You can\'t undo this.',
          confirmLabel: 'Delete',
          onConfirm: function () { return api.history.clear({ since: dayStart, until: until }); }
        });
      })
      .then(function (confirmed) {
        if (!confirmed) return;
        dropFromView(Object.keys(group.rows));
        kit.toast('History for ' + shortDate + ' deleted');
        if (!document.contains(button) || button.closest('.row-removing')) searchUi.input.focus();
      });
  }

  /* ------------------------------------------------------ header controls */

  var searchUi = kit.searchField(document.querySelector('.search-field'), function (value) {
    query = value;
    window.scrollTo(0, 0);
    reload();
  }, 200);

  $('clear-data').addEventListener('click', function () {
    kit.clearDataDialog().then(function (cleared) {
      if (cleared) reload();
    });
  });

  /* ---------------------------------------------------------- live update */

  var liveRefresh = kit.debounce(function () {
    if (query || window.scrollY > 4 || selectedIds().length) return;
    if (document.querySelector('dialog[open], .menu')) return;
    // Keyboard focus inside the list is carried over by softReload(); skipping
    // the refresh instead would leave the page stale for as long as a row has
    // focus (for example after history was cleared from Settings).
    softReload();
  }, 1000);

  if (api.history && api.history.onChange) api.history.onChange(liveRefresh);

  reload();
})();
