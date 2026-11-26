/* Nimbus bookmarks page (nimbus://bookmarks/) — DESIGN_SPEC 9.5 */
(function () {
  'use strict';

  var kit = window.PageKit;
  var api = kit.api;
  var el = kit.el;

  var $ = function (id) { return document.getElementById(id); };
  var treeNode = $('tree');
  var crumbsNode = $('crumbs');
  var listNode = $('list');

  var nodes = [];          // flat list from bookmarks.list()
  var byId = {};
  var kids = {};           // parentId ('' for roots) -> children in index order
  var selectedId = 'bar';
  var expanded = { bar: true, other: true };
  var query = '';
  var loaded = false;
  var failed = false;
  var generation = 0;
  var pendingFocus = null; // focus key to restore after the next render

  /* ---------------------------------------------------------------- model */

  function isFolder(node) {
    return !!node && node.type === 'folder';
  }

  function isRoot(node) {
    return !!node && (node.parentId === null || node.parentId === undefined);
  }

  function index(list) {
    nodes = (Array.isArray(list) ? list : []).filter(function (node) {
      return node && typeof node.id === 'string' && (node.type === 'folder' || node.type === 'bookmark');
    });
    byId = {};
    kids = {};
    nodes.forEach(function (node) { byId[node.id] = node; });
    nodes.forEach(function (node) {
      var key = isRoot(node) ? '' : node.parentId;
      (kids[key] = kids[key] || []).push(node);
    });
    Object.keys(kids).forEach(function (key) {
      kids[key].sort(function (a, b) { return (a.index || 0) - (b.index || 0); });
    });
  }

  function childrenOf(id) {
    return kids[id] || [];
  }

  function roots() {
    return childrenOf('').filter(isFolder);
  }

  function titleOf(node) {
    if (node.title) return node.title;
    return isFolder(node) ? 'Untitled folder' : kit.cleanUrl(node.url);
  }

  /** Nodes from the root folder down to (and including) the node. */
  function pathOf(id) {
    var path = [];
    var node = byId[id];
    var guard = 0;
    while (node && guard < 64) {
      path.unshift(node);
      node = isRoot(node) ? null : byId[node.parentId];
      guard += 1;
    }
    return path;
  }

  function pathText(id) {
    return pathOf(id).map(titleOf).join(' › ');
  }

  function isWithin(id, ancestorId) {
    return pathOf(id).some(function (node) { return node.id === ancestorId; });
  }

  function descendantCount(id) {
    var count = 0;
    childrenOf(id).forEach(function (child) {
      count += 1;
      if (isFolder(child)) count += descendantCount(child.id);
    });
    return count;
  }

  /** Options for a folder <select>: roots first, indented by depth; skips one subtree. */
  function folderOptions(excludeId) {
    var options = [];
    function walk(folder, depth) {
      if (folder.id === excludeId) return;
      var indent = '';
      for (var i = 0; i < depth; i++) indent += '   ';
      options.push({ value: folder.id, label: indent + titleOf(folder) });
      childrenOf(folder.id).filter(isFolder).forEach(function (child) { walk(child, depth + 1); });
    }
    roots().forEach(function (root) { walk(root, 0); });
    return options;
  }

  function searchResults() {
    var tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    var results = [];
    function matches(text) {
      var haystack = text.toLowerCase();
      return tokens.every(function (token) { return haystack.indexOf(token) !== -1; });
    }
    function walk(folder) {
      childrenOf(folder.id).forEach(function (child) {
        if (isFolder(child)) {
          if (matches(child.title || '')) results.push(child);
          walk(child);
        } else if (matches((child.title || '') + ' ' + (child.url || ''))) {
          results.push(child);
        }
      });
    }
    roots().forEach(walk);
    return results;
  }

  /* ---------------------------------------------------------------- focus */

  function focusKeyOf(node) {
    return node && typeof node.getAttribute === 'function' ? node.getAttribute('data-fk') : null;
  }

  function focusByKey(key) {
    if (!key) return false;
    var candidates = document.querySelectorAll('[data-fk]');
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i].getAttribute('data-fk') === key) {
        candidates[i].focus();
        return true;
      }
    }
    return false;
  }

  /* ----------------------------------------------------------------- tree */

  function buildBranch(folders, depth) {
    var list = el('ul');
    folders.forEach(function (folder) {
      var title = titleOf(folder);
      var subs = childrenOf(folder.id).filter(isFolder);
      var open = !!expanded[folder.id];
      var current = !query && folder.id === selectedId;
      var row = el('div', { class: 'bm-tree-row' });
      row.style.setProperty('--depth', String(depth));
      if (subs.length) {
        var toggle = el('button', {
          class: 'bm-tree-toggle', type: 'button', 'data-fk': 'toggle:' + folder.id,
          'aria-expanded': String(open), 'aria-label': (open ? 'Collapse ' : 'Expand ') + title,
          title: open ? 'Collapse' : 'Expand'
        }, kit.icon('chevron-right', 14));
        toggle.addEventListener('click', function () {
          expanded[folder.id] = !open;
          render();
        });
        row.appendChild(toggle);
      }
      var button = el('button', {
        class: 'bm-tree-folder', type: 'button', 'data-fk': 'tree:' + folder.id, 'data-id': folder.id,
        'aria-current': current ? 'true' : null, title: title
      }, [kit.icon(current ? 'folder-open' : 'folder'), el('span', { class: 'truncate', text: title })]);
      button.addEventListener('click', function () { selectFolder(folder.id); });
      row.appendChild(button);
      var item = el('li', null, row);
      if (subs.length && open) item.appendChild(buildBranch(subs, depth + 1));
      list.appendChild(item);
    });
    return list;
  }

  function renderTree() {
    kit.clear(treeNode);
    if (!loaded) return;
    treeNode.appendChild(buildBranch(roots(), 0));
  }

  treeNode.addEventListener('keydown', function (event) {
    var target = event.target;
    if (!target.classList || !target.classList.contains('bm-tree-folder')) return;
    var buttons = Array.prototype.slice.call(treeNode.querySelectorAll('.bm-tree-folder'));
    var position = buttons.indexOf(target);
    var id = target.getAttribute('data-id');
    var hasSubs = childrenOf(id).some(isFolder);
    var next = null;
    if (event.key === 'ArrowDown') next = buttons[position + 1];
    else if (event.key === 'ArrowUp') next = buttons[position - 1];
    else if (event.key === 'Home') next = buttons[0];
    else if (event.key === 'End') next = buttons[buttons.length - 1];
    else if (event.key === 'ArrowRight' && hasSubs && !expanded[id]) {
      event.preventDefault();
      expanded[id] = true;
      render();
      return;
    } else if (event.key === 'ArrowLeft' && hasSubs && expanded[id]) {
      event.preventDefault();
      expanded[id] = false;
      render();
      return;
    } else {
      return;
    }
    event.preventDefault();
    if (next) next.focus();
  });

  function selectFolder(id) {
    if (!byId[id]) return;
    selectedId = id;
    if (query) {
      query = '';
      searchUi.clear();
    }
    pathOf(id).forEach(function (node) {
      if (node.id !== id) expanded[node.id] = true;
    });
    pendingFocus = pendingFocus || 'tree:' + id;
    render();
  }

  /* ----------------------------------------------------------------- list */

  function renderCrumbs() {
    kit.clear(crumbsNode);
    if (!loaded) return;
    if (query) {
      crumbsNode.appendChild(el('span', { class: 'bm-crumb-text', text: 'Results for “' + query + '”' }));
      return;
    }
    var path = pathOf(selectedId);
    path.forEach(function (node, position) {
      if (position > 0) crumbsNode.appendChild(el('span', { class: 'bm-crumb-sep', 'aria-hidden': 'true', text: '›' }));
      var last = position === path.length - 1;
      var crumb = el('button', {
        class: 'bm-crumb', type: 'button', 'data-fk': 'crumb:' + node.id,
        'aria-current': last ? 'true' : null, text: titleOf(node)
      });
      crumb.addEventListener('click', function () {
        pendingFocus = 'crumb:' + node.id;
        selectFolder(node.id);
      });
      crumbsNode.appendChild(crumb);
    });
  }

  function buildRow(node) {
    var title = titleOf(node);
    var folder = isFolder(node);
    var titleNode;
    if (folder) {
      titleNode = el('button', { class: 'bm-row-title', type: 'button', 'data-fk': 'row:' + node.id, title: title, text: title });
      titleNode.addEventListener('click', function () { selectFolder(node.id); });
    } else {
      titleNode = el('a', { class: 'bm-row-title', 'data-fk': 'row:' + node.id, title: title + '\n' + node.url, text: title });
      kit.link(titleNode, node.url);
    }
    var meta;
    if (query) meta = pathText(node.parentId);
    else if (folder) meta = kit.plural(childrenOf(node.id).length, 'item', 'items');
    else meta = kit.cleanUrl(node.url);
    var more = el('button', {
      class: 'icon-btn icon-btn-sm reveal', type: 'button', 'data-fk': 'more:' + node.id,
      'aria-label': 'Options for ' + title, title: 'Options for ' + title,
      'aria-haspopup': 'menu', 'aria-expanded': 'false'
    }, kit.icon('more'));
    more.addEventListener('click', function () { openRowMenu(more, node); });
    return el('li', { class: 'list-row bm-row', 'data-id': node.id }, [
      folder ? kit.icon('folder', 16, 'bm-row-icon') : kit.favicon(node.favicon, 'globe'),
      titleNode,
      el('span', { class: 'bm-row-meta', title: meta, text: meta }),
      more
    ]);
  }

  function renderList() {
    kit.clear(listNode);
    if (failed) {
      listNode.appendChild(kit.errorState('Couldn\'t load your bookmarks', function () {
        failed = false;
        render();
        reload();
      }));
      return;
    }
    if (!loaded) {
      listNode.appendChild(kit.loadingState('Loading bookmarks…'));
      return;
    }
    var items = query ? searchResults() : childrenOf(selectedId);
    if (!items.length) {
      listNode.appendChild(query
        ? kit.emptyState({ icon: 'search', title: 'No bookmarks match “' + query + '”', body: 'Try a different word.' })
        : kit.emptyState({
          icon: 'folder-open', title: 'This folder is empty', body: 'Add a bookmark, or move one here.',
          button: { label: 'Add bookmark', icon: 'plus', onClick: function () { bookmarkDialog(null); } }
        }));
      return;
    }
    var card = el('ul', { class: 'card' });
    items.forEach(function (node) { card.appendChild(buildRow(node)); });
    listNode.appendChild(card);
  }

  function render() {
    var active = document.activeElement;
    var key = pendingFocus || ((treeNode.contains(active) || listNode.contains(active) || crumbsNode.contains(active)) ? focusKeyOf(active) : null);
    var hadFocus = !!key;
    pendingFocus = null;
    renderTree();
    renderCrumbs();
    renderList();
    if (hadFocus && !focusByKey(key)) {
      // The focused item is gone: fall back to the selected folder in the tree.
      if (!focusByKey('tree:' + selectedId)) searchUi.input.focus();
    }
  }

  /* -------------------------------------------------------------- loading */

  function reload() {
    var gen = generation + 1;
    generation = gen;
    return Promise.resolve()
      .then(function () { return api.bookmarks.list(); })
      .then(function (list) {
        if (gen !== generation) return;
        index(list);
        loaded = true;
        failed = false;
        if (!isFolder(byId[selectedId])) selectedId = roots().length ? roots()[0].id : 'bar';
        render();
      })
      .catch(function () {
        if (gen !== generation) return;
        if (!loaded) failed = true;
        render();
      });
  }

  /** Run a mutation, then refresh; a failure shows a toast and still refreshes. */
  function mutate(work) {
    return Promise.resolve()
      .then(work)
      .then(function (value) {
        return reload().then(function () { return value; });
      }, function () {
        kit.toast('Something went wrong. Try again.');
        return reload().then(function () { return null; });
      });
  }

  function required(value) {
    if (value === null || value === false || value === undefined) throw new Error('rejected');
    return value;
  }

  /* -------------------------------------------------------------- actions */

  function openRowMenu(anchor, node) {
    var siblings = childrenOf(node.parentId);
    var position = siblings.indexOf(node);
    var items;
    var moveItems = [
      { label: 'Move to…', icon: 'folder', onSelect: function () { moveDialog(node); } },
      { label: 'Move up', icon: 'chevron-up', disabled: position <= 0, onSelect: function () { shift(node, -1); } },
      { label: 'Move down', icon: 'chevron-down', disabled: position === -1 || position >= siblings.length - 1, onSelect: function () { shift(node, 1); } }
    ];
    if (isFolder(node)) {
      items = [
        { label: 'Open', icon: 'folder-open', onSelect: function () { selectFolder(node.id); } },
        { label: 'Rename…', icon: 'edit', onSelect: function () { folderDialog(node); } }
      ].concat(moveItems, [
        { type: 'separator' },
        { label: 'Delete', icon: 'trash', danger: true, onSelect: function () { deleteNode(node); } }
      ]);
    } else {
      items = [
        { label: 'Open in new tab', icon: 'external', disabled: !kit.isOpenable(node.url), onSelect: function () { kit.openUrl(node.url, { newTab: true, background: false }); } },
        { label: 'Edit…', icon: 'edit', onSelect: function () { bookmarkDialog(node); } }
      ].concat(moveItems, [
        { label: 'Copy link', icon: 'copy', onSelect: function () { copyLink(node.url); } },
        { type: 'separator' },
        { label: 'Delete', icon: 'trash', danger: true, onSelect: function () { deleteNode(node); } }
      ]);
    }
    kit.menu(anchor, items, { align: 'right' });
  }

  function copyLink(url) {
    kit.copyText(url).then(function (ok) {
      kit.toast(ok ? 'Link copied' : 'Couldn\'t copy the link');
    });
  }

  function shift(node, delta) {
    var siblings = childrenOf(node.parentId);
    var position = siblings.indexOf(node);
    var target = position + delta;
    if (position === -1 || target < 0 || target >= siblings.length) return;
    pendingFocus = 'more:' + node.id;
    mutate(function () {
      return Promise.resolve(api.bookmarks.move(node.id, { parentId: node.parentId, index: target })).then(required);
    });
  }

  function addressError(value) {
    var resolved = kit.resolveInput(value);
    return resolved && resolved.kind === 'url' ? '' : 'Enter a valid address, like example.com.';
  }

  /** "Add bookmark" (node === null) or "Edit bookmark". */
  function bookmarkDialog(node) {
    var parentId = node ? node.parentId : selectedId;
    var saved = null;
    kit.dialog({
      title: node ? 'Edit bookmark' : 'Add bookmark',
      confirmLabel: 'Save',
      fields: [
        { name: 'title', label: 'Name', value: node ? node.title : '', spellcheck: true },
        { name: 'url', label: 'Address', value: node ? node.url : '', placeholder: 'example.com', validate: addressError },
        { name: 'parentId', label: 'Folder', type: 'select', value: parentId, options: folderOptions(null) }
      ],
      onSubmit: function (values) {
        var url = kit.resolveInput(values.url).url;
        if (!node) {
          return Promise.resolve(api.bookmarks.add({ url: url, title: values.title, favicon: '', parentId: values.parentId }))
            .then(required)
            .then(function (created) { saved = created; });
        }
        var patch = { title: values.title, url: url };
        if (kit.hostOf(url) !== kit.hostOf(node.url)) patch.favicon = '';
        return Promise.resolve(api.bookmarks.update(node.id, patch))
          .then(required)
          .then(function (updated) {
            saved = updated;
            if (values.parentId === node.parentId) return null;
            return Promise.resolve(api.bookmarks.move(node.id, { parentId: values.parentId, index: childrenOf(values.parentId).length })).then(required);
          });
      }
    }).then(function (values) {
      if (!values) return;
      if (!node && saved && saved.id && values.parentId === selectedId && !query) pendingFocus = 'row:' + saved.id;
      reload();
    });
  }

  /** "New folder" (node === null) or "Rename folder". */
  function folderDialog(node) {
    var saved = null;
    kit.dialog({
      title: node ? 'Rename folder' : 'New folder',
      confirmLabel: node ? 'Save' : 'Create',
      fields: [{
        name: 'title', label: 'Name', value: node ? node.title : '', spellcheck: true,
        validate: function (value) { return value ? '' : 'Enter a name.'; }
      }],
      onSubmit: function (values) {
        var work = node
          ? api.bookmarks.update(node.id, { title: values.title })
          : api.bookmarks.addFolder({ title: values.title, parentId: selectedId });
        return Promise.resolve(work).then(required).then(function (result) { saved = result; });
      }
    }).then(function (values) {
      if (!values) return;
      if (!node) {
        expanded[selectedId] = true;
        if (saved && saved.id && !query) pendingFocus = 'row:' + saved.id;
      }
      reload();
    });
  }

  function moveDialog(node) {
    var options = folderOptions(isFolder(node) ? node.id : null);
    kit.dialog({
      title: 'Move to…',
      confirmLabel: 'Move',
      fields: [{ name: 'parentId', label: 'Folder', type: 'select', value: node.parentId, options: options }],
      onSubmit: function (values) {
        if (values.parentId === node.parentId) return true;
        return Promise.resolve(api.bookmarks.move(node.id, { parentId: values.parentId, index: childrenOf(values.parentId).length })).then(required);
      }
    }).then(function (values) {
      if (!values) return;
      if (values.parentId !== node.parentId) expanded[values.parentId] = true;
      reload();
    });
  }

  /** Key of the row that should take focus once `node` has left the list. */
  function neighbourKey(node) {
    var items = query ? searchResults() : childrenOf(selectedId);
    var position = items.indexOf(node);
    var neighbour = position === -1 ? null : (items[position + 1] || items[position - 1]);
    return neighbour ? 'more:' + neighbour.id : null;
  }

  function restore(snapshot) {
    var fields = { title: snapshot.title, parentId: snapshot.parentId };
    var create;
    if (snapshot.type === 'folder') {
      create = api.bookmarks.addFolder(fields);
    } else {
      fields.url = snapshot.url;
      fields.favicon = snapshot.favicon || '';
      create = api.bookmarks.add(fields);
    }
    return Promise.resolve(create).then(required).then(function (created) {
      pendingFocus = 'more:' + created.id;
      return api.bookmarks.move(created.id, { parentId: created.parentId, index: snapshot.index });
    });
  }

  function deleteNode(node) {
    var folder = isFolder(node);
    var inside = folder ? descendantCount(node.id) : 0;
    var title = titleOf(node);
    var snapshot = { type: node.type, title: node.title, url: node.url, favicon: node.favicon, parentId: node.parentId, index: childrenOf(node.parentId).indexOf(node) };
    var focusAfter = neighbourKey(node);

    function remove() {
      if (isWithin(selectedId, node.id)) selectedId = node.parentId;
      return Promise.resolve(api.bookmarks.remove(node.id)).then(required);
    }

    if (folder && inside > 0) {
      kit.confirm({
        title: 'Delete “' + title + '”?',
        message: 'This also deletes the ' + kit.plural(inside, 'item', 'items') + ' inside it. You can\'t undo this.',
        confirmLabel: 'Delete',
        onConfirm: remove
      }).then(function (confirmed) {
        if (!confirmed) return;
        pendingFocus = focusAfter;
        reload();
      });
      return;
    }

    pendingFocus = focusAfter;
    mutate(remove).then(function (ok) {
      if (!ok) return;
      kit.toast(folder ? 'Folder deleted' : 'Bookmark deleted', {
        action: { label: 'Undo', run: function () { mutate(function () { return restore(snapshot); }); } }
      });
    });
  }

  /* ------------------------------------------------------ header controls */

  var searchUi = kit.searchField(document.querySelector('.search-field'), function (value) {
    query = value;
    render();
  }, 150);

  $('new-folder').addEventListener('click', function () {
    if (loaded) folderDialog(null);
  });

  $('add-bookmark').addEventListener('click', function () {
    if (loaded) bookmarkDialog(null);
  });

  /* ---------------------------------------------------------- live update */

  var liveReload = kit.debounce(function () {
    // Menus and dialogs hold on to the nodes they were opened for.
    if (document.querySelector('dialog[open], .menu')) {
      liveReload();
      return;
    }
    reload();
  }, 120);

  if (api.bookmarks && api.bookmarks.onChange) api.bookmarks.onChange(liveReload);

  render();
  reload();
})();
