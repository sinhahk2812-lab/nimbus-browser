/* Bookmark store mirror, bookmarks bar (5.6), star flow and bookmark/folder bubbles (5.9, 6.4, 8.2). */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;
  var api = NB.api.bookmarks;

  var bar = U.$('bookmarks-bar');
  var star = U.$('btn-star');
  var starIcon = star.querySelector('.icon');
  var omniboxEl = U.$('omnibox');

  var nodes = [];
  var byId = {};
  var lastFolder = 'bar';
  var chips = [];
  var overflowNodes = [];
  var moreBtn = null;
  var roving = null;
  var drag = null;

  /* ---------- store ---------- */
  function children(parentId) {
    return nodes.filter(function (n) { return n.parentId === parentId; }).sort(function (a, b) { return a.index - b.index; });
  }
  function findByUrl(url) {
    return nodes.filter(function (n) { return n.type === 'bookmark' && n.url === url; })[0] || null;
  }
  function refresh() {
    return U.safe(api.list()).then(function (list) {
      nodes = Array.isArray(list) ? list : [];
      byId = {};
      nodes.forEach(function (n) { byId[n.id] = n; });
      if (!byId[lastFolder]) lastFolder = 'bar';
      renderBar();
      updateStar();
    });
  }
  function folderOptions() {
    var out = [];
    function walk(parentId, depth) {
      children(parentId).forEach(function (n) {
        if (n.type !== 'folder') return;
        out.push({ id: n.id, label: new Array(depth * 3 + 1).join(' ') + (n.title || 'Untitled folder') });
        walk(n.id, depth + 1);
      });
    }
    ['bar', 'other'].forEach(function (rootId) {
      var root = byId[rootId];
      out.push({ id: rootId, label: (root && root.title) || (rootId === 'bar' ? 'Bookmarks bar' : 'Other bookmarks') });
      walk(rootId, 1);
    });
    return out;
  }

  /* ---------- star ---------- */
  function updateStar() {
    var tab = T.active();
    var visible = T.canBookmark(tab) && !tab.pendingUrl && !(NB.omnibox && NB.omnibox.isEditing());
    star.hidden = !visible;
    var marked = visible && !!findByUrl(tab.url);
    U.setIcon(starIcon, marked ? 'star-filled' : 'star', 16);
    star.setAttribute('aria-pressed', marked ? 'true' : 'false');
    U.setLabel(star, marked ? 'Edit bookmark' : 'Bookmark this page', 'bookmark-page');
    star.setAttribute('aria-haspopup', 'dialog');
    NB.toolbar.fixRoving();
  }
  function starAnchor() {
    if (U.isVisible(star)) return star.getBoundingClientRect();
    var box = omniboxEl.getBoundingClientRect();
    return { left: box.right - 1, right: box.right, top: box.top, bottom: box.bottom };
  }
  function starFlow(parentId) {
    var tab = T.active();
    if (!T.canBookmark(tab)) return;
    if (NB.pop.isOpen('bookmark')) {
      NB.pop.close('action');
      return;
    }
    var url = tab.url;
    U.safe(api.findByUrl(url)).then(function (existing) {
      if (existing) {
        openBookmarkBubble(existing, 'edit', starAnchor, 'right', star);
        return;
      }
      return U.safe(api.add({ url: url, title: T.titleOf(tab), favicon: tab.faviconFailed ? '' : tab.favicon || '', parentId: parentId || lastFolder })).then(function (node) {
        if (!node) return;
        lastFolder = node.parentId || lastFolder;
        if (!byId[node.id]) {
          nodes.push(node);
          byId[node.id] = node;
          updateStar();
        }
        openBookmarkBubble(node, 'added', starAnchor, 'right', star);
      });
    });
  }
  star.addEventListener('click', function () {
    starFlow();
  });

  /* ---------- bubbles ---------- */
  var bubbleSeq = 0;
  function field(labelText, control) {
    var id = 'bm-field-' + (++bubbleSeq);
    control.id = id;
    return U.el('div', { class: 'field' }, [U.el('label', { class: 'field-label', for: id, text: labelText }), control.parentNode || control]);
  }

  function openBookmarkBubble(node, mode, anchor, align, trigger) {
    var titleId = 'bm-bubble-title-' + (++bubbleSeq);
    var removed = false;
    var applied = false;
    var name = U.el('input', { class: 'text-input', type: 'text', spellcheck: 'false', autocomplete: 'off' });
    name.value = node.title || '';
    var select = U.el('select', { class: 'select-input' });
    folderOptions().forEach(function (opt) {
      var option = U.el('option', { value: opt.id, text: opt.label });
      if (opt.id === node.parentId) option.selected = true;
      select.appendChild(option);
    });
    U.el('span', { class: 'select-wrap' }, [select, U.icon('chevron-down', 14)]);

    function apply() {
      if (removed || applied) return;
      applied = true;
      var title = name.value.trim();
      if (title !== (node.title || '')) U.safe(api.update(node.id, { title: title }));
      if (select.value && select.value !== node.parentId) {
        lastFolder = select.value;
        U.safe(api.move(node.id, { parentId: select.value, index: 1e9 }));
      }
    }
    var el = U.el('form', { class: 'bubble', role: 'dialog', 'aria-labelledby': titleId, novalidate: true }, [
      U.el('h2', { class: 'bubble-title', id: titleId, text: mode === 'added' ? 'Bookmark added' : 'Edit bookmark' }),
      U.el('div', { class: 'bubble-form' }, [field('Name', name), field('Folder', select)]),
      U.el('div', { class: 'bubble-footer' }, [
        U.el('button', {
          class: 'btn btn-ghost danger push',
          type: 'button',
          text: 'Remove',
          on: {
            click: function () {
              removed = true;
              U.safe(api.remove(node.id));
              NB.pop.close('action');
            }
          }
        }),
        U.el('button', { class: 'btn btn-primary', type: 'submit', text: 'Done' })
      ])
    ]);
    el.addEventListener('submit', function (ev) {
      ev.preventDefault();
      NB.pop.close('action');
    });
    NB.pop.open({
      id: 'bookmark',
      el: el,
      anchor: anchor,
      align: align || 'right',
      trigger: trigger || null,
      mode: 'modal',
      initialFocus: name,
      selectOnFocus: true,
      onClose: apply
    });
  }

  /* mode: 'rename' (node required) or 'new' */
  function openFolderBubble(mode, node, anchor, trigger) {
    var titleId = 'bm-bubble-title-' + (++bubbleSeq);
    var errorId = 'bm-bubble-error-' + bubbleSeq;
    var name = U.el('input', { class: 'text-input', type: 'text', spellcheck: 'false', autocomplete: 'off' });
    name.value = mode === 'rename' ? node.title || '' : '';
    var error = U.el('div', { class: 'field-error', id: errorId, hidden: true }, [U.icon('alert', 14), U.el('span', { text: 'Enter a name.' })]);
    var el = U.el('form', { class: 'bubble', role: 'dialog', 'aria-labelledby': titleId, novalidate: true }, [
      U.el('h2', { class: 'bubble-title', id: titleId, text: mode === 'rename' ? 'Rename folder' : 'New folder' }),
      U.el('div', { class: 'bubble-form' }, [field('Name', name), error]),
      U.el('div', { class: 'bubble-footer' }, [
        U.el('button', { class: 'btn btn-secondary', type: 'button', text: 'Cancel', on: { click: function () { NB.pop.close('action'); } } }),
        U.el('button', { class: 'btn btn-primary', type: 'submit', text: mode === 'rename' ? 'Save' : 'Create' })
      ])
    ]);
    name.addEventListener('input', function () {
      error.hidden = true;
      name.removeAttribute('aria-invalid');
      name.removeAttribute('aria-describedby');
    });
    el.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var title = name.value.trim();
      if (!title) {
        error.hidden = false;
        name.setAttribute('aria-invalid', 'true');
        name.setAttribute('aria-describedby', errorId);
        name.focus();
        return;
      }
      if (mode === 'rename') U.safe(api.update(node.id, { title: title }));
      else U.safe(api.addFolder({ title: title, parentId: 'bar' }));
      NB.pop.close('action');
    });
    NB.pop.open({ id: 'bookmark-folder', el: el, anchor: anchor, align: 'left', trigger: trigger || null, mode: 'modal', initialFocus: name, selectOnFocus: true });
  }

  /* ---------- menus ---------- */
  function openNode(node, ev) {
    var disposition = T.dispositionFor(ev);
    T.openUrl(node.url, disposition);
  }
  function menuItems(list) {
    if (!list.length) return [{ label: 'Empty', disabled: true }];
    return list.map(function (n) {
      if (n.type === 'folder') {
        return {
          label: n.title || 'Untitled folder',
          icon: 'folder',
          submenu: function () { return menuItems(children(n.id)); }
        };
      }
      return {
        label: n.title || U.cleanUrl(n.url),
        iconNode: U.favicon(n.favicon, 'globe'),
        title: n.url,
        middleClick: true,
        action: function (ev) { openNode(n, ev); }
      };
    });
  }
  function openFolderMenu(node, chip) {
    if (chip.getAttribute('aria-expanded') === 'true') {
      NB.pop.close('action');
      return;
    }
    NB.menu.open({
      id: 'bookmark-folder-menu',
      className: 'menu-bookmarks',
      label: node.title || 'Folder',
      anchor: chip,
      trigger: chip,
      align: 'left',
      items: function () { return menuItems(children(node.id)); }
    });
  }
  function openMoreMenu() {
    if (moreBtn.getAttribute('aria-expanded') === 'true') {
      NB.pop.close('action');
      return;
    }
    NB.menu.open({
      id: 'bookmark-more-menu',
      className: 'menu-bookmarks',
      label: 'More bookmarks',
      anchor: moreBtn,
      trigger: moreBtn,
      align: 'right',
      items: function () { return menuItems(overflowNodes); }
    });
  }

  /* ---------- native context menus ---------- */
  function restoreBookmark(node) {
    U.safe(api.add({ url: node.url, title: node.title, favicon: node.favicon || '', parentId: node.parentId })).then(function (created) {
      if (created) U.safe(api.move(created.id, { parentId: node.parentId, index: node.index }));
    });
  }
  function chipContextMenu(node, chip, position) {
    U.safe(NB.api.menu.popup('bookmark', { id: node.id, type: node.type, url: node.url || '' }, position)).then(function (action) {
      var anchor = function () {
        var live = bar.querySelector('.bm-chip[data-id="' + String(node.id).replace(/"/g, '') + '"]');
        return (live || bar).getBoundingClientRect();
      };
      switch (action) {
        case 'open-new-tab':
          T.openUrl(node.url, 'new-bg');
          break;
        case 'open-all':
          children(node.id).forEach(function (child) {
            if (child.type === 'bookmark') T.openUrl(child.url, 'new-bg');
          });
          break;
        case 'edit':
          if (node.type === 'folder') openFolderBubble('rename', byId[node.id] || node, anchor, chip.isConnected ? chip : null);
          else openBookmarkBubble(byId[node.id] || node, 'edit', anchor, 'left', chip.isConnected ? chip : null);
          break;
        case 'copy-link':
          NB.toast('Link copied');
          break;
        case 'delete':
          U.safe(api.remove(node.id)).then(function (ok) {
            if (ok === false) return;
            if (node.type === 'folder') NB.toast('Folder deleted');
            else NB.toast('Bookmark deleted', { action: { label: 'Undo', run: function () { restoreBookmark(node); } } });
          });
          break;
        case 'add-folder':
          openFolderBubble('new', null, anchor, chip.isConnected ? chip : null);
          break;
        case 'manage':
          T.openInternal('nimbus://bookmarks/');
          break;
      }
    });
  }
  function barContextMenu(position) {
    U.safe(NB.api.menu.popup('bookmarks-bar', { canAddPage: T.canBookmark(T.active()) }, position)).then(function (action) {
      switch (action) {
        case 'add-page':
          starFlow('bar');
          break;
        case 'add-folder':
          openFolderBubble('new', null, function () {
            var rect = bar.getBoundingClientRect();
            return { left: position.x, right: position.x, top: rect.top, bottom: rect.bottom - 4 };
          }, null);
          break;
        case 'hide-bar':
          U.safe(NB.api.settings.set({ showBookmarksBar: false }));
          break;
        case 'manage':
          T.openInternal('nimbus://bookmarks/');
          break;
      }
    });
  }

  /* ---------- bar ---------- */
  function makeChip(node) {
    var isFolder = node.type === 'folder';
    var chip = U.el('button', {
      class: 'bm-chip',
      type: 'button',
      'data-id': node.id,
      'aria-haspopup': isFolder ? 'menu' : null,
      'aria-expanded': isFolder ? 'false' : null
    }, [isFolder ? U.icon('folder', 16) : U.favicon(node.favicon, 'globe')]);
    if (node.title) chip.appendChild(U.el('span', { class: 'bm-chip-title', text: node.title }));
    else chip.setAttribute('aria-label', isFolder ? 'Untitled folder' : U.cleanUrl(node.url));
    chip.title = isFolder ? node.title || 'Untitled folder' : (node.title ? node.title + '\n' : '') + node.url;
    chip._node = node;
    return chip;
  }
  function layoutBar() {
    if (bar.hidden || !chips.length) return;
    if (drag && bar.querySelector('[data-dragging]')) return;
    var focusedId = document.activeElement && document.activeElement._node ? document.activeElement._node.id : null;
    if (moreBtn.parentNode) moreBtn.remove();
    chips.forEach(function (chip) { bar.appendChild(chip); });
    var pad = parseFloat(getComputedStyle(bar).paddingRight) || 0;
    var barRect = bar.getBoundingClientRect();
    var edge = barRect.right - pad;
    var rights = chips.map(function (chip) { return chip.getBoundingClientRect().right; });
    overflowNodes = [];
    if (rights.length && rights[rights.length - 1] > edge + 0.5) {
      var limit = edge - moreBtn_width() - 2;
      chips.forEach(function (chip, i) {
        if (rights[i] > limit + 0.5) {
          chip.remove();
          overflowNodes.push(chip._node);
        }
      });
      bar.appendChild(moreBtn);
    }
    if (focusedId != null) {
      var again = chips.filter(function (c) { return c._node.id === focusedId && c.isConnected; })[0];
      if (again) again.focus({ preventScroll: true });
    }
    if (roving) roving.fix();
  }
  function moreBtn_width() {
    return parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--bookmark-chip-h')) || 24;
  }
  function renderBar() {
    var items = children('bar');
    var open = NB.pop.current;
    if (open && (open.id === 'bookmark-folder-menu' || open.id === 'bookmark-more-menu')) NB.pop.close('silent');
    bar.textContent = '';
    chips = items.map(makeChip);
    overflowNodes = [];
    if (!chips.length) {
      bar.appendChild(U.el('span', { class: 'bm-empty', text: 'Bookmarks you add to the bar show up here.' }));
      if (roving) roving.fix();
      return;
    }
    layoutBar();
  }

  moreBtn = U.el('button', { class: 'icon-btn bm-more', type: 'button', 'aria-label': 'More bookmarks', title: 'More bookmarks', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, [U.icon('chevron-right', 16)]);
  moreBtn.addEventListener('click', openMoreMenu);

  bar.addEventListener('click', function (ev) {
    var chip = ev.target.closest('.bm-chip');
    if (!chip || !chip._node) return;
    if (drag && drag.wasDragged()) return;
    var node = chip._node;
    if (node.type === 'folder') openFolderMenu(node, chip);
    else openNode(node, ev);
  });
  bar.addEventListener('auxclick', function (ev) {
    var chip = ev.target.closest('.bm-chip');
    if (!chip || !chip._node || ev.button !== 1) return;
    ev.preventDefault();
    var node = chip._node;
    if (node.type === 'bookmark') T.openUrl(node.url, 'new-bg');
  });
  bar.addEventListener('mousedown', function (ev) {
    if (ev.button === 1) ev.preventDefault();
  });
  bar.addEventListener('contextmenu', function (ev) {
    ev.preventDefault();
    var chip = ev.target.closest('.bm-chip');
    var position = { x: Math.round(ev.clientX), y: Math.round(ev.clientY) };
    if (chip && chip._node) chipContextMenu(chip._node, chip, position);
    else if (!ev.target.closest('.bm-more')) barContextMenu(position);
  });
  bar.addEventListener('keydown', function (ev) {
    var chip = ev.target.closest('.bm-chip');
    if (!chip || !chip._node) return;
    if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) {
      ev.preventDefault();
      var rect = chip.getBoundingClientRect();
      chipContextMenu(chip._node, chip, { x: Math.round(rect.left), y: Math.round(rect.bottom) });
    } else if (ev.key === 'ArrowDown' && chip._node.type === 'folder') {
      ev.preventDefault();
      openFolderMenu(chip._node, chip);
    }
  });

  var relayout = (function () {
    var raf = 0;
    return function () {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(layoutBar);
    };
  })();

  function applySettings(settings) {
    var show = !!(settings && settings.showBookmarksBar);
    if (bar.hidden === !show) return;
    bar.hidden = !show;
    if (show) renderBar();
    NB.pop.reposition();
  }

  NB.bus.on('tab-activated', updateStar);
  NB.bus.on('tab-navigated', function (tab) {
    if (tab.id === T.activeId) updateStar();
  });
  NB.bus.on('tab-navigated-in-page', function (tab) {
    if (tab.id === T.activeId) updateStar();
  });
  NB.bus.on('tab-updated', function (tab) {
    if (tab.id === T.activeId && star.hidden === (T.canBookmark(tab) && !tab.pendingUrl && !NB.omnibox.isEditing())) updateStar();
  });
  NB.bus.on('omnibox-state', updateStar);
  NB.bus.on('settings', applySettings);

  NB.bookmarks = {
    init: function () {
      roving = U.roving(bar, 'button');
      drag = U.dragReorder({
        container: bar,
        selector: '.bm-chip',
        onCommit: function (item, from, to) {
          var moved = chips.splice(from, 1)[0];
          chips.splice(to, 0, moved);
          if (item._node) U.safe(api.move(item._node.id, { parentId: 'bar', index: to }));
        }
      });
      if (window.ResizeObserver) new ResizeObserver(relayout).observe(bar);
      bar.hidden = !(NB.settings && NB.settings.showBookmarksBar);
      api.onChange(function () { refresh(); });
      return refresh();
    },
    all: function () {
      return nodes;
    },
    findByUrl: findByUrl,
    starFlow: starFlow,
    updateStar: updateStar,
    toggleBar: function () {
      U.safe(NB.api.settings.set({ showBookmarksBar: !(NB.settings && NB.settings.showBookmarksBar) }));
    }
  };
})();
