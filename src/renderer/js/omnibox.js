/* Omnibox: display/input switching, suggestions, inline autocomplete, keyboard (5.4, 5.5, 6.3). */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;

  var box = U.$('omnibox');
  var input = U.$('omnibox-input');
  var display = U.$('omnibox-display');
  var listEl = U.el('div', { id: 'omnibox-list', role: 'listbox', 'aria-label': 'Suggestions' });

  var focused = false;
  var open = false;
  var rows = [];
  var selected = 0;
  var seq = 0;
  var userText = '';
  var completion = null;      /* { text, url, title, favicon } */
  var acAllowed = false;
  var historyCache = [];
  var remoteCache = [];
  var remoteTimer = 0;
  var pasteAndGo = false;

  input.placeholder = NB.isPrivate ? 'Search privately or enter address' : 'Search or enter address';

  function fullUrl(tab) {
    if (!tab) return '';
    var url = T.displayUrl(tab);
    return U.isNewTab(url) ? '' : url;
  }
  function tokensOf(q) {
    return q.toLowerCase().split(/\s+/).filter(Boolean);
  }
  function matchesAll(tokens, title, url) {
    var hay = ((title || '') + ' ' + (url || '')).toLowerCase();
    return tokens.every(function (t) { return hay.indexOf(t) >= 0; });
  }
  function emitState() {
    NB.bus.emit('omnibox-state');
  }

  /* ---------- resting display ---------- */
  function renderDisplay(tab) {
    var parts = U.cleanParts(tab ? T.displayUrl(tab) : '');
    display.textContent = '';
    if (!parts.host && !parts.rest) return false;
    var text = U.el('span', { class: 'url-text' }, [
      U.el('span', { class: 'url-host', text: parts.host }),
      parts.rest ? U.el('span', { class: 'url-rest', text: parts.rest }) : null
    ]);
    display.appendChild(text);
    return true;
  }
  function sync() {
    var tab = T.active();
    var full = fullUrl(tab);
    if (focused) {
      if (tab && tab.draft == null && !open && input.value !== full) {
        input.value = full;
        userText = full;
        completion = null;
      }
      box.removeAttribute('data-show-display');
      return;
    }
    var hasDisplay = renderDisplay(tab);
    var draft = tab ? tab.draft : null;
    input.value = draft != null ? draft : full;
    if (hasDisplay && draft == null) box.setAttribute('data-show-display', '');
    else box.removeAttribute('data-show-display');
    input.title = draft == null ? full : '';
  }

  /* ---------- dropdown ---------- */
  function placeList(el) {
    var rect = box.getBoundingClientRect();
    el.style.left = Math.round(rect.left) + 'px';
    el.style.top = Math.round(rect.bottom + 4) + 'px';
    el.style.width = Math.round(rect.width) + 'px';
  }
  function closeList() {
    clearTimeout(remoteTimer);
    seq++;
    if (open && NB.pop.current && NB.pop.current.el === listEl) NB.pop.close('silent');
    open = false;
    rows = [];
    selected = 0;
    input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', 'false');
  }
  function highlight(text, tokens) {
    var frag = document.createDocumentFragment();
    var lower = text.toLowerCase();
    var marks = [];
    tokens.forEach(function (t) {
      var from = 0;
      var at;
      while (t && (at = lower.indexOf(t, from)) >= 0) {
        marks.push([at, at + t.length]);
        from = at + t.length;
      }
    });
    marks.sort(function (a, b) { return a[0] - b[0]; });
    var pos = 0;
    marks.forEach(function (m) {
      if (m[1] <= pos) return;
      var start = Math.max(m[0], pos);
      if (start > pos) frag.appendChild(document.createTextNode(text.slice(pos, start)));
      frag.appendChild(U.el('b', { text: text.slice(start, m[1]) }));
      pos = m[1];
    });
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
    return frag;
  }
  function rowText(row) {
    return row.type === 'search' || row.type === 'suggestion' ? row.query : row.url;
  }
  function renderRow(row, index, tokens) {
    var el = U.el('div', { class: 'omni-row', role: 'option', id: 'omni-opt-' + index, 'aria-selected': index === selected ? 'true' : 'false' });
    var iconBox = U.el('span', { class: 'omni-icon' });
    var primary = '';
    var secondary = '';
    var hint = false;
    switch (row.type) {
      case 'search':
        iconBox.appendChild(U.icon('search', 16));
        primary = row.query;
        secondary = 'Search with ' + U.engine().name;
        hint = true;
        break;
      case 'suggestion':
        iconBox.appendChild(U.icon('search', 16));
        primary = row.query;
        break;
      case 'tab':
        iconBox.appendChild(U.icon('tab', 16));
        primary = row.title || U.cleanUrl(row.url);
        secondary = U.cleanUrl(row.url);
        break;
      case 'bookmark':
        iconBox.setAttribute('data-tone', 'accent');
        iconBox.appendChild(U.icon('star-filled', 16));
        primary = row.title || U.cleanUrl(row.url);
        secondary = U.cleanUrl(row.url);
        break;
      case 'history':
        iconBox.appendChild(U.favicon(row.favicon, 'clock'));
        primary = row.title || U.cleanUrl(row.url);
        secondary = U.cleanUrl(row.url);
        break;
      default:
        iconBox.appendChild(U.favicon(row.favicon, 'globe'));
        primary = row.title || U.cleanUrl(row.url) || row.url;
        secondary = U.cleanUrl(row.url);
    }
    if (secondary === primary) secondary = '';
    el.appendChild(iconBox);
    var primaryEl = U.el('span', { class: 'omni-primary' });
    primaryEl.appendChild(highlight(primary, tokens));
    el.appendChild(primaryEl);
    if (secondary) el.appendChild(U.el('span', { class: 'omni-secondary', 'data-tone': hint ? 'hint' : null, text: secondary }));
    el.appendChild(U.el('span', { class: 'omni-spacer' }));
    if (row.type === 'tab') el.appendChild(U.el('span', { class: 'omni-chip', text: 'Switch to tab' }));
    if (row.type === 'history' && row.id != null) {
      el.appendChild(U.el('button', { class: 'omni-remove', type: 'button', tabindex: '-1', 'aria-label': 'Remove from history', title: 'Remove from history' }, [U.icon('close', 12)]));
    }
    el.title = row.type === 'search' || row.type === 'suggestion' ? row.query : row.url;
    return el;
  }
  function markSelection() {
    Array.prototype.forEach.call(listEl.children, function (child, i) {
      child.setAttribute('aria-selected', i === selected ? 'true' : 'false');
    });
    if (rows.length) input.setAttribute('aria-activedescendant', 'omni-opt-' + selected);
    else input.removeAttribute('aria-activedescendant');
  }
  function renderList(tokens) {
    listEl.textContent = '';
    rows.forEach(function (row, i) {
      listEl.appendChild(renderRow(row, i, tokens));
    });
    if (!rows.length) {
      closeList();
      return;
    }
    if (!open || !NB.pop.current || NB.pop.current.el !== listEl) {
      open = true;
      NB.pop.open({
        id: 'omnibox',
        el: listEl,
        mode: 'passive',
        trigger: input,
        place: placeList,
        returnFocus: false,
        onClose: function () {
          open = false;
          rows = [];
          selected = 0;
          input.removeAttribute('aria-activedescendant');
        }
      });
    } else {
      NB.pop.reposition();
    }
    markSelection();
  }

  /* ---------- candidates and ranking (6.3.3) ---------- */
  function scoreOf(c, qn, tokens) {
    var host = U.hostOf(c.url).replace(/^www\./, '');
    var u = U.stripScheme(c.url).toLowerCase();
    var quality = 40;
    if (qn && host.indexOf(qn) === 0) quality = 100;
    else if (qn && u.indexOf(qn) === 0) quality = 80;
    else if (tokens[0] && (c.title || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).some(function (w) { return w.indexOf(tokens[0]) === 0; })) quality = 60;
    var score = quality;
    if (c.type === 'tab') score += 30;
    if (c.type === 'bookmark') score += 20;
    if (c.visitCount != null) {
      score += Math.min(30, 6 * Math.log2(1 + (c.visitCount || 0)));
      var age = Date.now() - (c.lastVisit || 0);
      if (age <= 864e5) score += 15;
      else if (age <= 7 * 864e5) score += 8;
    }
    c.quality = quality;
    c.score = score;
    return c;
  }
  function byScore(a, b) {
    return b.score - a.score;
  }

  function build(async) {
    if (!focused) return;
    if (async && selected > 0) return;
    var q = userText.trim();
    if (!q) {
      closeList();
      return;
    }
    var tokens = tokensOf(q);
    var resolved = U.resolveInput(q);
    var qn = U.stripScheme(q).toLowerCase();
    var current = T.active();
    var seen = {};

    var tabCands = T.list.filter(function (t) {
      return t !== current && !U.isNewTab(t.url) && !U.isErrorPage(t.url) && matchesAll(tokens, T.titleOf(t), t.url);
    }).map(function (t) {
      return scoreOf({ type: 'tab', url: t.url, title: T.titleOf(t), tabId: t.id }, qn, tokens);
    }).sort(byScore);

    var bookmarks = NB.bookmarks ? NB.bookmarks.all() : [];
    var bmCands = bookmarks.filter(function (b) {
      return b.type === 'bookmark' && b.url && matchesAll(tokens, b.title, b.url);
    }).map(function (b) {
      return scoreOf({ type: 'bookmark', url: b.url, title: b.title, favicon: b.favicon }, qn, tokens);
    }).sort(byScore);

    var bookmarked = {};
    bookmarks.forEach(function (b) {
      if (b.type === 'bookmark' && b.url) bookmarked[U.normalizeUrl(b.url)] = true;
    });
    var histCands = historyCache.filter(function (h) {
      return h && h.url && matchesAll(tokens, h.title, U.stripScheme(h.url));
    }).map(function (h) {
      var c = scoreOf({ type: 'history', id: h.id, url: h.url, title: h.title, favicon: h.favicon, visitCount: h.visitCount || 0, lastVisit: h.lastVisit || 0 }, qn, tokens);
      if (bookmarked[U.normalizeUrl(h.url)]) {
        c.type = 'bookmark';
        c.id = null;
      }
      return c;
    }).sort(byScore);

    function take(cands, cap) {
      var out = [];
      cands.forEach(function (c) {
        var key = U.normalizeUrl(c.url);
        if (seen[key] || out.length >= cap) return;
        seen[key] = true;
        out.push(c);
      });
      return out;
    }

    /* inline autocomplete (6.3.4): the best-scoring bookmark/history candidate must be a prefix match */
    var nextCompletion = null;
    if (acAllowed && userText === q && q.length >= 2 && !/\s/.test(q)) {
      var best = bmCands.concat(histCands).sort(byScore)[0];
      if (best && best.quality >= 80) {
        var rest;
        var target;
        if (best.quality === 100) {
          var host = U.hostOf(best.url).replace(/^www\./, '');
          rest = host.slice(qn.length);
          var m = /^([a-z][a-z0-9+.-]*:\/\/[^\/?#]*)/i.exec(best.url);
          target = m ? m[1] + '/' : best.url;
        } else {
          rest = U.stripScheme(best.url).slice(qn.length);
          target = best.url;
        }
        if (rest.length <= 120) {
          var known = U.normalizeUrl(target) === U.normalizeUrl(best.url);
          nextCompletion = { text: rest, url: target, title: known ? best.title : '', favicon: best.favicon };
        }
      }
    }
    var canApply = input.value === userText + (completion ? completion.text : '') && document.activeElement === input;
    if (nextCompletion && canApply) {
      completion = nextCompletion;
      if (input.value !== userText + completion.text) input.value = userText + completion.text;
      input.setSelectionRange(userText.length, input.value.length);
    } else if (!nextCompletion && completion && canApply) {
      completion = null;
      input.value = userText;
    } else if (!nextCompletion) {
      completion = null;
    }

    var out = [];
    var verbatim = null;
    if (resolved) {
      verbatim = resolved.kind === 'url'
        ? { type: 'navigate', url: resolved.url, title: '', verbatim: true }
        : { type: 'search', query: resolved.query, verbatim: true };
    }
    if (completion) {
      out.push({ type: 'navigate', url: completion.url, title: completion.title, favicon: completion.favicon, auto: true });
      seen[U.normalizeUrl(completion.url)] = true;
    }
    if (verbatim) {
      if (verbatim.type === 'navigate') {
        var vkey = U.normalizeUrl(verbatim.url);
        if (!seen[vkey]) {
          seen[vkey] = true;
          out.push(verbatim);
        }
      } else {
        out.push(verbatim);
      }
    }

    var local = take(tabCands, 2).concat(take(bmCands, 3), take(histCands, 4)).sort(byScore);
    local.forEach(function (c) {
      if (out.length < 8) out.push(c);
    });

    var allowRemote = resolved && resolved.kind === 'search' && q.length >= 2 && !NB.isPrivate && NB.settings.searchSuggestions !== false;
    if (allowRemote) {
      var typed = (resolved.query || q).toLowerCase();
      var used = {};
      used[typed] = true;
      var count = 0;
      remoteCache.forEach(function (s) {
        var key = String(s).toLowerCase();
        if (used[key] || count >= 4 || out.length >= 8) return;
        used[key] = true;
        count++;
        out.push({ type: 'suggestion', query: String(s) });
      });
    }

    rows = out;
    if (selected >= rows.length) selected = 0;
    renderList(tokens);
  }

  function runSuggest() {
    var mine = ++seq;
    var q = userText.trim();
    clearTimeout(remoteTimer);
    if (!q) {
      closeList();
      return;
    }
    /* keep earlier remote suggestions only while they still extend what is typed */
    var lower = q.toLowerCase();
    remoteCache = remoteCache.filter(function (s) { return String(s).toLowerCase().indexOf(lower) === 0; });
    selected = 0;
    build(false);

    U.safe(NB.api.history.suggest(q, 8)).then(function (entries) {
      if (mine !== seq || !focused) return;
      historyCache = Array.isArray(entries) ? entries : [];
      build(true);
    });

    var resolved = U.resolveInput(q);
    if (resolved && resolved.kind === 'search' && q.length >= 2 && !NB.isPrivate && NB.settings.searchSuggestions !== false) {
      remoteTimer = setTimeout(function () {
        U.safe(NB.api.suggest.search(resolved.query || q)).then(function (items) {
          if (mine !== seq || !focused) return;
          remoteCache = Array.isArray(items) ? items.filter(function (s) { return typeof s === 'string' && s; }).slice(0, 6) : [];
          build(true);
        });
      }, 150);
    } else {
      remoteCache = [];
    }
  }

  /* ---------- selection ---------- */
  function select(index) {
    if (!rows.length) return;
    selected = (index + rows.length) % rows.length;
    markSelection();
    if (selected === 0 && (rows[0].verbatim || rows[0].auto)) {
      input.value = userText + (completion ? completion.text : '');
      if (completion && completion.text) input.setSelectionRange(userText.length, input.value.length);
      else input.setSelectionRange(input.value.length, input.value.length);
    } else {
      input.value = rowText(rows[selected]);
      input.setSelectionRange(input.value.length, input.value.length);
    }
    var el = listEl.children[selected];
    if (el) el.scrollIntoView({ block: 'nearest' });
  }

  /* ---------- activation ---------- */
  function finishEditing(tab) {
    if (tab) tab.draft = null;
    userText = '';
    completion = null;
    closeList();
  }
  function go(url, disposition) {
    var tab = T.active();
    if (!tab || !url) return;
    if (disposition === 'new-bg') {
      T.openUrl(url, 'new-bg');
      return;
    }
    finishEditing(tab);
    if (disposition === 'new-fg') {
      input.blur();
      T.openUrl(url, 'new-fg');
    } else {
      T.navigate(tab, url);
      input.blur();
      T.focusPage();
    }
    sync();
    emitState();
  }
  function activateRow(row, disposition) {
    if (!row) return;
    if (row.type === 'tab') {
      var target = T.get(row.tabId);
      if (!target) return;
      var tab = T.active();
      finishEditing(tab);
      input.blur();
      var untouched = tab && T.isUntouchedNewTab(tab);
      T.activate(target.id, { focus: 'page' });
      if (untouched && tab !== target) T.close(tab.id, { silent: true, focus: false });
      return;
    }
    go(row.type === 'search' || row.type === 'suggestion' ? U.searchUrl(row.query) : row.url, disposition);
  }
  function commitTyped(disposition) {
    if (open && rows[selected]) {
      activateRow(rows[selected], disposition);
      return;
    }
    var resolved = U.resolveInput(input.value);
    if (resolved) go(resolved.url, disposition);
  }
  function removeHistoryRow(index) {
    var row = rows[index];
    if (!row || row.type !== 'history' || row.id == null) return;
    U.safe(NB.api.history.remove(row.id));
    historyCache = historyCache.filter(function (h) { return h.id !== row.id; });
    rows.splice(index, 1);
    if (!rows.length) {
      closeList();
      return;
    }
    selected = Math.min(selected, rows.length - 1);
    renderList(tokensOf(userText.trim()));
  }

  /* ---------- input events ---------- */
  input.addEventListener('mousedown', function (ev) {
    if (!focused && ev.button === 0) {
      ev.preventDefault();
      input.focus();
    }
  });
  input.addEventListener('focus', function () {
    if (focused) return;
    focused = true;
    box.setAttribute('data-focused', '');
    box.removeAttribute('data-show-display');
    var tab = T.active();
    input.value = tab && tab.draft != null ? tab.draft : fullUrl(tab);
    userText = input.value;
    completion = null;
    acAllowed = false;
    input.title = '';
    input.select();
    emitState();
  });
  input.addEventListener('blur', function () {
    if (!focused) return;
    focused = false;
    box.removeAttribute('data-focused');
    var tab = T.active();
    if (tab && tab.draft != null) tab.draft = userText;
    closeList();
    completion = null;
    sync();
    input.setSelectionRange(0, 0);
    emitState();
  });
  input.addEventListener('input', function (ev) {
    var tab = T.active();
    var value = input.value;
    var atEnd = input.selectionStart === value.length && input.selectionEnd === value.length;
    acAllowed = ev.inputType === 'insertText' && !ev.isComposing && atEnd;
    userText = value;
    completion = null;
    if (tab) tab.draft = value;
    emitState();
    if (ev.isComposing) return;
    runSuggest();
  });
  input.addEventListener('compositionend', function () {
    userText = input.value;
    acAllowed = false;
    runSuggest();
  });
  input.addEventListener('paste', function (ev) {
    if (!pasteAndGo) return;
    pasteAndGo = false;
    var text = ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
    var resolved = U.resolveInput(text.replace(/[\r\n]+/g, ' '));
    if (!resolved) return;
    ev.preventDefault();
    go(resolved.url, 'current');
  });
  input.addEventListener('keydown', function (ev) {
    var tab = T.active();
    /* Paste and go: Ctrl/Cmd+Shift+V */
    if (U.modKey(ev) && ev.shiftKey && (ev.key === 'V' || ev.key === 'v')) {
      pasteAndGo = true;
      setTimeout(function () { pasteAndGo = false; }, 400);
      return;
    }
    switch (ev.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
        ev.preventDefault();
        if (!open) {
          if (ev.key === 'ArrowDown' && input.value.trim()) {
            userText = input.value;
            completion = null;
            acAllowed = false;
            if (tab && tab.draft == null) tab.draft = userText;
            runSuggest();
            emitState();
          }
          return;
        }
        select(selected + (ev.key === 'ArrowDown' ? 1 : -1));
        break;
      case 'PageDown':
      case 'PageUp':
        if (!open) return;
        ev.preventDefault();
        select(ev.key === 'PageDown' ? rows.length - 1 : 0);
        break;
      case 'Enter':
        if (ev.isComposing) return;
        ev.preventDefault();
        commitTyped(ev.altKey ? 'new-fg' : 'current');
        break;
      case 'Delete':
        if (ev.shiftKey && open && rows[selected] && rows[selected].type === 'history') {
          ev.preventDefault();
          removeHistoryRow(selected);
        }
        break;
      case 'Escape': {
        ev.preventDefault();
        var full = fullUrl(tab);
        if (open || input.value !== full || (tab && tab.draft != null)) {
          closeList();
          if (tab) tab.draft = null;
          userText = full;
          completion = null;
          input.value = full;
          input.select();
          emitState();
        } else {
          input.blur();
          T.focusPage();
        }
        break;
      }
    }
  });

  /* ---------- list events ---------- */
  listEl.addEventListener('mousedown', function (ev) {
    ev.preventDefault();
  });
  function rowIndexFromEvent(ev) {
    var el = ev.target.closest('.omni-row');
    return el ? Array.prototype.indexOf.call(listEl.children, el) : -1;
  }
  listEl.addEventListener('click', function (ev) {
    var index = rowIndexFromEvent(ev);
    if (index < 0) return;
    if (ev.target.closest('.omni-remove')) {
      removeHistoryRow(index);
      return;
    }
    activateRow(rows[index], U.modKey(ev) ? 'new-bg' : ev.altKey ? 'new-fg' : 'current');
  });
  listEl.addEventListener('auxclick', function (ev) {
    var index = rowIndexFromEvent(ev);
    if (index < 0 || ev.button !== 1) return;
    ev.preventDefault();
    activateRow(rows[index], 'new-bg');
  });
  listEl.addEventListener('contextmenu', function (ev) {
    ev.preventDefault();
  });

  /* ---------- wiring ---------- */
  NB.bus.on('tab-activated', function () {
    closeList();
    userText = '';
    completion = null;
    if (focused) {
      var tab = T.active();
      input.value = tab && tab.draft != null ? tab.draft : fullUrl(tab);
      userText = input.value;
      input.select();
    }
    sync();
    emitState();
  });
  NB.bus.on('tab-updated', function (tab) {
    if (tab.id === T.activeId) sync();
  });
  NB.bus.on('tab-navigated', function (tab) {
    if (tab.id !== T.activeId) return;
    if (focused && tab.draft == null) closeList();
    sync();
    emitState();
  });
  NB.bus.on('tab-navigated-in-page', function (tab) {
    if (tab.id === T.activeId) sync();
  });

  NB.omnibox = {
    focus: function () {
      if (document.activeElement === input) {
        input.select();
        return;
      }
      input.focus();
      input.select();
    },
    isFocused: function () {
      return focused;
    },
    /* null when not editing; otherwise what the typed text would do */
    typingKind: function () {
      var tab = T.active();
      if (!focused || !tab || tab.draft == null) return null;
      var resolved = U.resolveInput(userText);
      return resolved && resolved.kind === 'url' ? 'url' : 'search';
    },
    isEditing: function () {
      var tab = T.active();
      return focused && !!tab && tab.draft != null;
    },
    sync: sync,
    close: closeList,
    input: input
  };
})();
