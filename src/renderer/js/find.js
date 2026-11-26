/* Find in page (5.12, 6.7). State lives on each tab: tab.find = { open, query, active, matches }. */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;

  var bar = U.$('findbar');
  var input = U.el('input', { class: 'find-input', type: 'text', 'aria-label': 'Find in page', placeholder: 'Find in page', spellcheck: 'false', autocomplete: 'off' });
  var count = U.el('span', { class: 'find-count', 'aria-live': 'polite' });
  var prev = U.el('button', { class: 'icon-btn', type: 'button' }, [U.icon('chevron-up', 16)]);
  var next = U.el('button', { class: 'icon-btn', type: 'button' }, [U.icon('chevron-down', 16)]);
  var closeBtn = U.el('button', { class: 'icon-btn', type: 'button' }, [U.icon('close', 16)]);
  U.setLabel(prev, 'Previous match', 'find-prev');
  U.setLabel(next, 'Next match', 'find-next');
  U.setLabel(closeBtn, 'Close find bar');
  bar.appendChild(U.icon('find', 16));
  bar.appendChild(input);
  bar.appendChild(count);
  bar.appendChild(U.el('span', { class: 'find-divider' }));
  bar.appendChild(prev);
  bar.appendChild(next);
  bar.appendChild(closeBtn);

  function renderCount(tab) {
    var f = tab.find;
    var none = !!f.query && f.searched && f.matches === 0;
    count.textContent = !f.query || !f.searched ? '' : none ? 'No matches' : f.active + ' of ' + f.matches;
    if (none) count.setAttribute('data-none', '');
    else count.removeAttribute('data-none');
    var disabled = !f.query || none;
    prev.disabled = disabled;
    next.disabled = disabled;
  }
  function show(tab) {
    var wasHidden = bar.hidden;
    bar.hidden = false;
    if (input.value !== tab.find.query) input.value = tab.find.query;
    renderCount(tab);
    return wasHidden;
  }
  /* A new search session: Electron's findNext flag is true for the first request of a session. */
  function search(tab) {
    var f = tab.find;
    if (!f.query) {
      T.call(tab, 'stopFindInPage', 'clearSelection');
      f.active = 0;
      f.matches = 0;
      f.searched = false;
    } else {
      T.call(tab, 'findInPage', f.query, { forward: true, findNext: true });
    }
    if (tab.id === T.activeId) renderCount(tab);
  }
  function step(forward) {
    var tab = T.active();
    if (!tab) return;
    if (!tab.find.open) {
      open();
      return;
    }
    if (!tab.find.query) return;
    T.call(tab, 'findInPage', tab.find.query, { forward: forward, findNext: false });
  }
  function open() {
    var tab = T.active();
    if (!tab) return;
    tab.find.open = true;
    show(tab);
    input.focus();
    input.select();
    if (tab.find.query && !tab.find.searched) search(tab);
  }
  function close(options) {
    var tab = T.active();
    var hadFocus = bar.contains(document.activeElement);
    if (tab && tab.find.open) {
      tab.find.open = false;
      tab.find.searched = false;
      T.call(tab, 'stopFindInPage', 'keepSelection');
    }
    if (bar.hidden) return false;
    bar.hidden = true;
    if ((options && options.focusPage) || hadFocus) T.focusPage();
    return true;
  }

  input.addEventListener('input', function () {
    var tab = T.active();
    if (!tab) return;
    tab.find.query = input.value;
    search(tab);
  });
  bar.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close({ focusPage: true });
    } else if (ev.key === 'Enter' && ev.target === input) {
      ev.preventDefault();
      step(!ev.shiftKey);
    }
  });
  prev.addEventListener('click', function () { step(false); });
  next.addEventListener('click', function () { step(true); });
  closeBtn.addEventListener('click', function () { close({ focusPage: true }); });

  NB.bus.on('found-in-page', function (tab, result) {
    if (!tab.find.open) return;
    tab.find.searched = true;
    if (typeof result.matches === 'number') tab.find.matches = result.matches;
    if (typeof result.activeMatchOrdinal === 'number') tab.find.active = result.activeMatchOrdinal;
    if (tab.id === T.activeId) renderCount(tab);
  });
  NB.bus.on('tab-activated', function (tab, previous) {
    if (previous && previous.find.open && bar.contains(document.activeElement)) input.blur();
    if (tab.find.open) show(tab);
    else bar.hidden = true;
  });
  /* A main-frame navigation keeps the bar open and re-runs the query once the page has loaded. */
  NB.bus.on('tab-navigated', function (tab) {
    if (!tab.find.open) return;
    tab.find.searched = false;
    tab.find.active = 0;
    tab.find.matches = 0;
    tab.find.rerun = true;
    if (tab.id === T.activeId) renderCount(tab);
  });
  NB.bus.on('tab-loaded', function (tab) {
    if (tab.find.open && tab.find.rerun && tab.find.query) {
      tab.find.rerun = false;
      search(tab);
    }
  });

  NB.find = {
    open: open,
    close: close,
    next: function () { step(true); },
    prev: function () { step(false); },
    isOpen: function () {
      return !bar.hidden;
    }
  };
})();
