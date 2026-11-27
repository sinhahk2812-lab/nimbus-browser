/* Nimbus extensions page (nimbus://extensions/) — FEATURES_SPEC F4.5.
   Everything an extension says about itself (name, description, version, loader messages) is
   untrusted text: it reaches the page through textContent / attribute values only. Files are
   chosen in a native dialog opened by the main process; this page never handles a path. */
(function () {
  'use strict';

  var K = window.PageKit;
  var el = K.el;
  var api = K.api && K.api.extensions;

  var grid = document.getElementById('grid');
  var state = document.getElementById('state');
  var loadFolderBtn = document.getElementById('load-folder');
  var installFileBtn = document.getElementById('install-file');

  /* What was checked on this Electron version (the same table is in README.md). */
  var WORKS = [
    'Content scripts on web pages',
    'Popups of toolbar buttons',
    'Options pages (in a tab)',
    'Background service workers (Manifest V3) and background pages (Manifest V2)',
    'Messages between an extension’s pages, content scripts and background (chrome.runtime)',
    'chrome.storage (local and session; “sync” is kept on this computer only)',
    'chrome.alarms and chrome.i18n',
    'chrome.scripting (executeScript, insertCSS)'
  ];
  var PARTLY = [
    'chrome.tabs: query, get, update, reload and sendMessage work, but extensions can’t open or close tabs, and nearly every tab — the popup included — is reported as the active one, so “the current tab” is often the wrong tab',
    'Toolbar buttons: only the popup. Badges and buttons without a popup don’t show',
    'Seeing and blocking network requests (chrome.webRequest): Manifest V2 extensions can do both, so Manifest V2 ad and tracker blockers block — but not while “Send a ‘Do Not Track’ request” is on in Settings. Manifest V3 extensions can watch requests but not block them; Chromium allows blocking only for Manifest V2'
  ];
  var BROKEN = [
    'Installing from the Chrome Web Store, and automatic updates',
    'Private windows',
    'Request-blocking rules (declarativeNetRequest), so Manifest V3 ad and tracker blockers don’t block',
    'Keyboard shortcuts (chrome.commands)',
    'Right-click menu items (chrome.contextMenus)',
    'Notifications',
    'Side panels and replacing the new tab page',
    'Bookmarks, history, downloads, cookies, windows and web navigation APIs',
    'Talking to other programs on this computer'
  ];

  var PICK_ERRORS = {
    'manifest-invalid': 'This extension’s manifest.json can’t be read.',
    'unsupported-type': 'Themes and Chrome apps aren’t supported.',
    'not-crx': 'That file isn’t a valid extension package.',
    'unsupported-zip': 'That file isn’t a valid extension package.',
    'unsafe-zip': 'That file isn’t a valid extension package.',
    'too-large': 'That extension is too large to install.',
    'already-added': 'That folder is already added.',
    'limit': 'You can have up to 100 extensions in a profile.',
    'read-failed': 'The file couldn’t be read.'
  };

  var items = [];
  var loaded = false;
  var busy = {};          /* id -> true while a reload is running */
  var picking = false;

  function quoted(name) {
    return '“' + name + '”';
  }

  function fillList(node, lines) {
    lines.forEach(function (line) {
      node.appendChild(el('li', { text: line }));
    });
    return node;
  }

  fillList(document.getElementById('works'), WORKS);
  fillList(document.getElementById('partly'), PARTLY);
  fillList(document.getElementById('broken'), BROKEN);
  document.getElementById('private-banner').hidden = !K.isPrivate;

  /* The extension's icon (a data: URL made by the main process) or our glyph. */
  function plate(icon, small) {
    var node = el('span', { class: 'ext-plate', 'data-size': small ? 'sm' : null, 'aria-hidden': 'true' });
    if (typeof icon === 'string' && /^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/i.test(icon)) {
      var img = el('img', { alt: '', draggable: 'false' });
      img.addEventListener('error', function () {
        K.clear(node);
        node.appendChild(K.icon('extension', 20));
      });
      img.src = icon;
      node.appendChild(img);
    } else {
      node.appendChild(K.icon('extension', 20));
    }
    return node;
  }

  function warningBlock(lines) {
    return el('div', { class: 'ext-note ext-warnings' }, [
      K.icon('warning', 16),
      el('div', { class: 'ext-note-body' }, [
        el('p', { text: 'Parts of this extension may not work in Nimbus:' }),
        fillList(el('ul'), lines)
      ])
    ]);
  }

  function sourceLine(item) {
    if (item.source === 'folder') return 'Loaded from ' + K.middleTruncate(item.location || 'a folder', 48);
    return item.source === 'crx' ? 'Installed from a .crx file' : 'Installed from a .zip file';
  }

  function report(result) {
    return result && typeof result === 'object' ? result : { ok: false, error: 'failed' };
  }

  /* ------------------------------------------------------------- actions */
  function toggle(item, button) {
    var on = button.getAttribute('aria-checked') !== 'true';
    button.setAttribute('aria-checked', String(on));
    button.disabled = true;
    Promise.resolve(api.setEnabled(item.id, on)).then(report, function () { return { ok: false }; }).then(function (result) {
      button.disabled = false;
      if (!result.ok) {
        K.toast('Something went wrong. Try again.');
        refresh();
        return;
      }
      if (!on) K.toast(quoted(item.name) + ' turned off');
      else if (result.extension && result.extension.status === 'error') K.toast(quoted(item.name) + ' couldn’t be loaded');
      else K.toast(quoted(item.name) + ' turned on');
      refresh();
    });
  }

  function reload(item) {
    if (busy[item.id]) return;
    busy[item.id] = true;
    render();
    Promise.resolve(api.reload(item.id)).then(report, function () { return { ok: false }; }).then(function (result) {
      delete busy[item.id];
      if (result.ok && result.extension && result.extension.status === 'loaded') K.toast(quoted(result.extension.name) + ' reloaded');
      else if (result.ok) K.toast(quoted(item.name) + ' couldn’t be loaded');
      else K.toast('Something went wrong. Try again.');
      refresh();
    });
  }

  function remove(item) {
    var message = 'Its settings and data in this profile are removed too.';
    if (item.source === 'folder') message += ' The folder on your computer isn’t touched.';
    K.confirm({ title: 'Remove ' + quoted(item.name) + '?', message: message, confirmLabel: 'Remove' }).then(function (yes) {
      if (!yes) return;
      Promise.resolve(api.remove(item.id)).then(report, function () { return { ok: false }; }).then(function (result) {
        K.toast(result.ok ? quoted(item.name) + ' removed' : 'Something went wrong. Try again.');
        refresh();
      });
    });
  }

  function openMore(item, anchor) {
    K.menu(anchor, [
      {
        type: 'checkbox',
        label: 'Show in toolbar',
        checked: item.pinned && item.hasPopup,
        disabled: !item.hasPopup,
        title: item.hasPopup ? null : 'This extension has no popup',
        onSelect: function (checked) {
          Promise.resolve(api.setPinned(item.id, checked)).then(refresh, refresh);
        }
      },
      {
        label: 'Show folder',
        icon: 'folder-open',
        onSelect: function () {
          Promise.resolve(api.showFolder(item.id)).then(function (ok) {
            if (!ok) K.toast('The folder couldn’t be opened.');
          }, function () {});
        }
      },
      {
        label: 'Copy ID',
        icon: 'copy',
        onSelect: function () {
          Promise.resolve(K.copyText(item.id)).then(function () {
            K.toast('ID copied');
          });
        }
      }
    ], { align: 'right' });
  }

  /* --------------------------------------------------------------- cards */
  function card(item, openAccess) {
    var status = item.status === 'loading' ? 'loaded' : item.status;
    var node = el('li', { class: 'card ext-card', 'data-id': item.id, 'data-status': status });

    var toggleBtn = el('button', {
      class: 'switch', type: 'button', role: 'switch',
      'aria-checked': String(!!item.enabled),
      'aria-label': 'Turn ' + item.name + ' on or off',
      'data-action': 'toggle'
    });
    toggleBtn.addEventListener('click', function () { toggle(item, toggleBtn); });
    node.appendChild(el('div', { class: 'ext-top' }, [
      plate(item.icon),
      el('div', { class: 'ext-heading' }, [
        el('h2', { class: 'ext-name', text: item.name, title: item.name }),
        el('span', { class: 'ext-version', text: item.version })
      ]),
      toggleBtn
    ]));

    if (item.description) node.appendChild(el('p', { class: 'ext-desc', text: item.description, title: item.description }));

    var access = el('details', { class: 'ext-access' }, [el('summary', { text: 'What it can access' })]);
    if (openAccess) access.open = true;
    if (item.access.length) access.appendChild(fillList(el('ul'), item.access));
    else access.appendChild(el('p', { class: 'ext-access-none', text: 'No special access.' }));
    node.appendChild(access);

    if (item.warnings.length) node.appendChild(warningBlock(item.warnings));

    if (status === 'error') {
      node.appendChild(el('div', { class: 'ext-note ext-error', 'data-tone': 'danger' }, [
        K.icon('alert', 16),
        el('div', { class: 'ext-note-body' }, [
          el('p', { text: 'This extension couldn’t be loaded.' }),
          el('p', { class: 'ext-error-message', text: item.error || '' })
        ])
      ]));
    }

    node.appendChild(el('p', { class: 'ext-meta', title: item.source === 'folder' ? item.location : null }, [
      'ID ', el('span', { class: 'mono', text: item.id }), ' · ' + sourceLine(item)
    ]));

    var footer = el('div', { class: 'ext-footer' });
    if (item.hasOptions) {
      var options = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Options', 'data-action': 'options' });
      options.addEventListener('click', function () {
        Promise.resolve(api.openOptions(item.id)).then(report, function () { return { ok: false }; }).then(function (result) {
          if (!result.ok) K.toast('The options page couldn’t be opened.');
        });
      });
      footer.appendChild(options);
    }
    var reloading = !!busy[item.id];
    var reloadBtn = el('button', { class: 'btn btn-ghost', type: 'button', 'data-action': 'reload', disabled: !item.enabled || reloading ? '' : null }, [
      K.icon('reload'), el('span', { text: reloading ? 'Reloading…' : 'Reload' })
    ]);
    reloadBtn.addEventListener('click', function () { reload(item); });
    footer.appendChild(reloadBtn);
    var removeBtn = el('button', { class: 'btn btn-ghost-danger', type: 'button', text: 'Remove', 'data-action': 'remove' });
    removeBtn.addEventListener('click', function () { remove(item); });
    footer.appendChild(removeBtn);
    var more = el('button', {
      class: 'icon-btn ext-more', type: 'button', 'data-action': 'more', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
      'aria-label': 'More options for ' + item.name, title: 'More options for ' + item.name
    }, K.icon('more'));
    more.addEventListener('click', function () { openMore(item, more); });
    footer.appendChild(more);
    node.appendChild(footer);
    return node;
  }

  function render() {
    if (!loaded) return;
    /* keep what the user had open and where the keyboard was */
    var open = {};
    Array.prototype.forEach.call(grid.querySelectorAll('.ext-card'), function (node) {
      var details = node.querySelector('.ext-access');
      if (details && details.open) open[node.getAttribute('data-id')] = true;
    });
    var active = document.activeElement;
    var focusCard = active && active.closest ? active.closest('.ext-card') : null;
    var focusKey = focusCard && grid.contains(focusCard) ? { id: focusCard.getAttribute('data-id'), action: active.getAttribute('data-action') } : null;

    K.clear(grid);
    K.clear(state);
    if (!items.length) {
      grid.hidden = true;
      state.appendChild(K.emptyState({
        icon: 'extension',
        title: 'No extensions yet',
        body: 'Install one from a .zip or .crx file, or load a folder you’re working on.',
        button: { label: 'Install from a file…', icon: 'file', onClick: function () { pick('file'); } }
      }));
      return;
    }
    grid.hidden = false;
    items.forEach(function (item) {
      grid.appendChild(card(item, !!open[item.id]));
    });
    if (focusKey && focusKey.action) {
      var again = null;
      Array.prototype.forEach.call(grid.querySelectorAll('.ext-card'), function (node) {
        if (node.getAttribute('data-id') === focusKey.id) again = node.querySelector('[data-action="' + focusKey.action + '"]');
      });
      if (again && !again.disabled) again.focus();
    }
  }

  function apply(list) {
    items = Array.isArray(list) ? list.filter(function (item) { return item && typeof item.id === 'string'; }) : [];
    loaded = true;
    render();
  }

  function refresh() {
    return Promise.resolve(api.list()).then(apply, function () {
      if (loaded) return;
      K.clear(state);
      state.appendChild(K.errorState('Extensions couldn’t be loaded', refresh));
    });
  }

  /* ------------------------------------------------------ pick + install */
  function installDialog(token, summary) {
    var update = !!summary.replaces;
    var content = el('div', { class: 'ext-dialog-body' });
    content.appendChild(el('div', { class: 'ext-dialog-head' }, [
      plate(summary.icon, true),
      el('div', { class: 'ext-dialog-headtext' }, [
        el('div', { class: 'ext-dialog-name', text: summary.name, title: summary.name }),
        el('div', { class: 'ext-dialog-version', text: update ? 'Version ' + summary.replaces.version + ' → ' + summary.version : 'Version ' + summary.version })
      ])
    ]));
    if (summary.access.length) {
      content.appendChild(el('div', null, [
        el('p', { class: 'ext-dialog-can', text: 'It can:' }),
        fillList(el('ul', { class: 'ext-dialog-list' }), summary.access)
      ]));
    } else {
      content.appendChild(el('p', { class: 'ext-dialog-plain', text: 'It doesn’t ask for any special access.' }));
    }
    if (summary.warnings.length) content.appendChild(warningBlock(summary.warnings));
    content.appendChild(el('p', {
      class: 'ext-dialog-note',
      text: summary.source === 'folder'
        ? 'Nimbus will use this folder as it is. Changes you make there take effect when you reload the extension.'
        : 'Nimbus can’t check who made this file. Only add extensions from a source you trust.'
    }));

    var outcome = null;
    return K.dialog({
      title: (update ? 'Update ' : 'Add ') + quoted(summary.name) + '?',
      content: content,
      confirmLabel: update ? 'Update' : 'Add extension',
      busyLabel: update ? 'Updating…' : 'Adding…',
      /* adding an extension grants access: the safe choice has the focus */
      setup: function (parts) {
        Promise.resolve().then(function () { parts.cancel.focus(); });
      },
      onSubmit: function () {
        return Promise.resolve(api.install(token)).then(report, function () { return { ok: false, error: 'failed' }; }).then(function (result) {
          outcome = result;
          return true;
        });
      }
    }).then(function (values) {
      if (values === null || !outcome) {
        Promise.resolve(api.cancel(token)).catch(function () {});
        return;
      }
      if (outcome.ok) {
        K.toast(update || outcome.updated
          ? quoted(outcome.extension.name) + ' updated to ' + outcome.extension.version
          : quoted(outcome.extension.name) + ' added');
      } else if (outcome.error === 'limit') {
        K.toast(PICK_ERRORS.limit);
      } else if (outcome.error === 'expired') {
        K.toast('That took too long. Choose the extension again.');
      } else {
        var reason = String(outcome.message || 'it could not be loaded').split('\n')[0];
        if (reason.length > 120) reason = reason.slice(0, 119) + '…';
        K.toast(quoted(summary.name) + ' couldn’t be added: ' + reason, { duration: 8000 });
      }
      refresh();
    });
  }

  function pick(kind) {
    if (picking || !api) return;
    picking = true;
    Promise.resolve(api.pick(kind)).then(report, function () { return { ok: false, error: 'read-failed' }; }).then(function (result) {
      picking = false;
      if (result.ok) return installDialog(result.token, result.summary);
      if (result.error === 'cancelled') return null;
      if (result.error === 'no-manifest') {
        K.toast(kind === 'folder'
          ? 'That folder doesn’t contain an extension (no manifest.json).'
          : 'That file doesn’t contain an extension (no manifest.json).');
      } else {
        K.toast(PICK_ERRORS[result.error] || 'The file couldn’t be read.');
      }
      return null;
    });
  }

  loadFolderBtn.addEventListener('click', function () { pick('folder'); });
  installFileBtn.addEventListener('click', function () { pick('file'); });

  if (!api) {
    state.appendChild(K.errorState('Extensions aren’t available here', null));
    return;
  }
  state.appendChild(K.loadingState('Loading extensions…'));
  api.onChange(apply);
  refresh();
})();
