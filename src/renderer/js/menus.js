/* App menu (5.8, 8.3) and all-tabs menu (5.16). */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;

  var btnMenu = U.$('btn-menu');
  var allTabsBtn = U.$('all-tabs-btn');
  var zoomValue = null;

  function run(name, arg) {
    NB.commands.run(name, arg);
  }

  function zoomRow(group, ctx) {
    zoomValue = U.el('span', { class: 'menu-zoom-value', text: NB.toolbar.currentZoom() + '%' });
    var minus = U.el('button', { class: 'icon-btn', type: 'button', tabindex: '-1', on: { click: function () { NB.toolbar.zoomBy(-1, 'menu'); } } }, [U.icon('minus', 16)]);
    var plus = U.el('button', { class: 'icon-btn', type: 'button', tabindex: '-1', on: { click: function () { NB.toolbar.zoomBy(1, 'menu'); } } }, [U.icon('plus', 16)]);
    var full = U.el('button', {
      class: 'icon-btn',
      type: 'button',
      tabindex: '-1',
      on: {
        click: function () {
          ctx.close('silent');
          run('fullscreen');
        }
      }
    }, [U.icon('fullscreen', 16)]);
    U.setLabel(minus, 'Zoom out', 'zoom-out');
    U.setLabel(plus, 'Zoom in', 'zoom-in');
    U.setLabel(full, 'Full screen', 'fullscreen');
    group.appendChild(U.el('span', { class: 'menu-icon' }, [U.icon('zoom-in', 16)]));
    group.appendChild(U.el('span', { class: 'menu-label', text: 'Zoom' }));
    group.appendChild(minus);
    group.appendChild(zoomValue);
    group.appendChild(plus);
    group.appendChild(U.el('span', { class: 'menu-group-divider' }));
    group.appendChild(full);
  }
  NB.bus.on('zoom-changed', function (zoom) {
    if (zoomValue && zoomValue.isConnected) zoomValue.textContent = zoom + '%';
  });

  /* ---------- update waiting for a restart ---------- */
  // Application-wide state from main (updater.js). All the UI shows is a dot
  // on the menu button and one extra row at the top of the menu.
  var updateReady = '';
  function paintUpdate(status) {
    updateReady = status && status.state === 'ready' && status.version ? String(status.version) : '';
    if (updateReady) btnMenu.setAttribute('data-update', 'ready');
    else btnMenu.removeAttribute('data-update');
    U.setLabel(btnMenu, updateReady ? 'Nimbus menu \u2014 update ready' : 'Nimbus menu');
  }
  if (NB.api.updates) {
    try {
      NB.api.updates.onChange(paintUpdate);
      Promise.resolve(NB.api.updates.status()).then(paintUpdate, function () {});
    } catch (err) {
      /* no indicator */
    }
  }

  function appMenuItems() {
    var tab = T.active();
    var onNewTab = !tab || U.isNewTab(tab.url);
    var noSource = onNewTab || U.isErrorPage(tab.url) || /^view-source:/i.test(tab.url);
    var barOn = !!(NB.settings && NB.settings.showBookmarksBar);
    function cmd(label, icon, name, extra) {
      var item = { label: label, icon: icon, hint: U.shortcut(name), action: function () { run(name); } };
      if (extra) Object.keys(extra).forEach(function (k) { item[k] = extra[k]; });
      return item;
    }
    var update = updateReady ? [
      {
        label: 'Restart to update',
        icon: 'download',
        iconTone: 'accent',
        hint: updateReady,
        title: 'Version ' + updateReady + ' is ready. Your tabs come back after the restart.',
        action: function () { U.safe(NB.api.updates.restart()); }
      },
      { separator: true }
    ] : [];
    return update.concat([
      cmd('New tab', 'plus', 'new-tab'),
      { label: 'New window', icon: 'window', hint: U.shortcut('new-window'), action: function () { U.safe(NB.api.win.newWindow()); } },
      { label: 'New private window', icon: 'private', hint: U.shortcut('new-private-window'), action: function () { U.safe(NB.api.win.newPrivateWindow()); } },
      { label: 'Profiles', icon: 'profile', action: function () { run('open-profiles'); } },
      { separator: true },
      cmd('Bookmarks', 'bookmark', 'open-bookmarks'),
      cmd('History', 'history', 'open-history'),
      cmd('Downloads', 'download', 'open-downloads'),
      { label: 'Passwords', icon: 'key', action: function () { run('open-passwords'); } },
      { label: 'Extensions', icon: 'extension', action: function () { run('open-extensions'); } },
      { separator: true },
      { group: true, label: 'Zoom', build: zoomRow },
      { separator: true },
      cmd('Find in page…', 'find', 'find', { disabled: onNewTab }),
      cmd('Print…', 'print', 'print', { disabled: onNewTab }),
      { label: 'Show bookmarks bar', role: 'menuitemcheckbox', checked: barOn, hint: U.shortcut('toggle-bookmarks-bar'), action: function () { run('toggle-bookmarks-bar'); } },
      { separator: true },
      cmd('View page source', 'code', 'view-source', { disabled: noSource }),
      cmd('Developer tools', null, 'devtools'),
      { separator: true },
      cmd('Settings', 'settings', 'open-settings'),
      { label: 'About Nimbus', icon: 'logo', action: function () { T.openInternal('nimbus://settings/#about'); } }
    ]);
  }

  function openAppMenu() {
    if (NB.pop.isOpen('app-menu')) {
      NB.pop.close('action');
      return;
    }
    NB.menu.open({ id: 'app-menu', className: 'menu-app', label: 'Nimbus menu', anchor: btnMenu, trigger: btnMenu, align: 'right', items: appMenuItems() });
  }
  btnMenu.addEventListener('click', openAppMenu);

  /* ---------- all tabs ---------- */
  function tabIcon(tab) {
    if (U.isErrorPage(tab.url)) return U.icon('alert', 16);
    if (U.isInternal(tab.url)) return U.icon(NB.isPrivate && U.isNewTab(tab.url) ? 'private' : 'logo', 16);
    return U.favicon(tab.faviconFailed ? '' : tab.favicon, 'globe');
  }
  function allTabsItems(ctx) {
    return T.list.map(function (tab) {
      var isActive = tab.id === T.activeId;
      var title = T.titleOf(tab);
      function closeTab(ev, menu) {
        if (T.list.length <= 1) {
          menu.close('silent');
          T.close(tab.id);
          return;
        }
        T.close(tab.id, { focus: false });
        menu.refresh();
      }
      return {
        label: title,
        title: title,
        iconNode: tabIcon(tab),
        role: 'menuitemradio',
        checked: isActive,
        current: isActive,
        trailingIcon: tab.muted ? 'volume-off' : tab.audible ? 'volume' : null,
        button: { icon: 'close', label: 'Close tab', action: closeTab },
        onDelete: closeTab,
        action: function () {
          T.activate(tab.id, { focus: 'page' });
        }
      };
    });
  }
  function openAllTabs() {
    if (NB.pop.isOpen('all-tabs')) {
      NB.pop.close('action');
      return;
    }
    NB.menu.open({
      id: 'all-tabs',
      className: 'menu-tabs',
      label: 'All tabs',
      anchor: allTabsBtn,
      trigger: allTabsBtn,
      align: 'left',
      fitHeight: false,
      focusCurrent: true,
      keepOnTabSwitch: true,
      items: allTabsItems
    });
  }
  allTabsBtn.addEventListener('click', openAllTabs);

  NB.menus = { openAppMenu: openAppMenu, openAllTabs: openAllTabs };
})();
