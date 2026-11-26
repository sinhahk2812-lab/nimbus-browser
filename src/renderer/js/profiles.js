/* Profile chip and profile menu (features spec F1.5). */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;

  var chip = U.$('profile-chip');
  var strip = U.$('tabstrip');
  var tabsEl = U.$('tabs');
  var dragEl = U.$('tabstrip-drag');
  var avatarSlot = chip.querySelector('.profile-avatar');
  var labelEl = chip.querySelector('.profile-chip-label');

  var ACCENTS = ['rain', 'sky', 'storm', 'dawn', 'ember', 'moss'];
  var GLYPHS = ['initial', 'profile', 'home', 'briefcase', 'heart', 'star', 'globe', 'code', 'moon', 'sun', 'bell', 'shield'];
  var AVATAR_ICON = { sm: 14, md: 16, lg: 24 };
  var LABEL_MIN_WINDOW = 900;      /* the label needs a window at least this wide */
  var LABEL_ROOM = 112;            /* worst case the label adds to the chip: 6 gap + 96 label + padding */
  var ERRORS = {
    'busy': 'This profile is being cloned. Try again when that finishes.',
    'not-found': 'That profile no longer exists.'
  };

  /** The last list main sent: { profiles, currentId, lastUsedId, askAtStartup }. */
  var data = null;
  var menu = null;
  /** Latched while the tab strip has no room for the label (see updateCompact). */
  var crowded = false;

  function initialOf(name) {
    var first = Array.from(String(name || '').trim())[0];
    return first ? first.toLocaleUpperCase() : '';
  }

  /** Fill a .profile-avatar element. Names are untrusted: text only. */
  function paintAvatar(node, profile, size) {
    var accent = ACCENTS.indexOf(profile.accent) >= 0 ? profile.accent : ACCENTS[0];
    var glyph = GLYPHS.indexOf(profile.glyph) >= 0 ? profile.glyph : GLYPHS[0];
    node.setAttribute('data-size', size);
    node.setAttribute('data-accent', accent);
    node.setAttribute('aria-hidden', 'true');
    node.textContent = '';
    if (glyph === 'initial') node.textContent = initialOf(profile.name);
    else node.appendChild(U.icon(glyph, AVATAR_ICON[size] || 16));
    return node;
  }
  function avatar(profile, size) {
    return paintAvatar(U.el('span', { class: 'profile-avatar' }), profile, size);
  }

  /* ---------- chip ---------- */
  function shownLabelRoom() {
    /* Width the tabs could give up before they overflow, plus the slack of the drag area. */
    var tabCount = T.list.filter(function (t) { return !t.pinned; }).length;
    var minTab = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tab-min-w')) || 76;
    var gap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tab-gap')) || 2;
    var slack = Math.max(0, dragEl.getBoundingClientRect().width - 48);
    return tabsEl.clientWidth + slack - tabCount * (minTab + gap);
  }
  function updateCompact() {
    var overflowing = strip.getAttribute('data-overflow') === 'true';
    /* Showing the label takes room from the tabs. Once they overflowed, bring
       the label back only when it fits without making them overflow again;
       otherwise the two rules would chase each other. */
    if (overflowing) crowded = true;
    else if (crowded && shownLabelRoom() >= LABEL_ROOM) crowded = false;
    var showLabel = NB.profileCount >= 2 && window.innerWidth >= LABEL_MIN_WINDOW && !overflowing && !crowded;
    var compact = showLabel ? 'false' : 'true';
    if (chip.getAttribute('data-compact') !== compact) {
      chip.setAttribute('data-compact', compact);
      labelEl.hidden = !showLabel;
      NB.bus.emit('profile-chip-resized');
    }
  }
  function render() {
    var profile = NB.profile;
    paintAvatar(avatarSlot, profile, 'sm');
    labelEl.textContent = profile.name;
    chip.setAttribute('aria-label', 'Profile: ' + profile.name + (NB.isPrivate ? ', private window' : '') + '. Switch or manage profiles');
    chip.title = U.tooltip(profile.name + ' – switch profile', 'profile-menu');
    updateCompact();
  }

  /* ---------- menu ---------- */
  function header(group) {
    var profile = NB.profile;
    group.classList.add('menu-profile-head');
    group.appendChild(avatar(profile, 'md'));
    group.appendChild(U.el('span', { class: 'menu-profile-text' }, [
      U.el('span', { class: 'menu-profile-name', text: profile.name }),
      U.el('span', { class: 'menu-profile-caption', text: NB.isPrivate ? 'Private window' : 'This window' })
    ]));
  }
  function openProfile(id) {
    U.safe(NB.api.profiles.open(id)).then(function (result) {
      if (result && result.ok === false) NB.toast(ERRORS[result.error] || 'Something went wrong. Nothing was changed.');
    });
  }
  function menuItems() {
    var others = data ? data.profiles.filter(function (p) { return p.id !== NB.profile.id; }) : [];
    var items = [{ group: true, label: 'Current profile', build: header }];
    if (others.length) items.push({ separator: true });
    others.forEach(function (p) {
      items.push({
        label: p.name,
        title: p.name,
        iconNode: avatar(p, 'sm'),
        hint: p.normalWindows > 0 ? p.normalWindows + (p.normalWindows === 1 ? ' window' : ' windows') : '',
        action: function () { openProfile(p.id); }
      });
    });
    items.push(
      { separator: true },
      { label: 'Add profile…', icon: 'plus', action: function () { T.openInternal('nimbus://profiles/#new'); } },
      { label: 'Manage profiles', icon: 'settings', action: function () { T.openInternal('nimbus://profiles/'); } }
    );
    return items;
  }
  function openMenu() {
    if (NB.pop.isOpen('profile-menu')) {
      NB.pop.close('action');
      return;
    }
    menu = NB.menu.open({
      id: 'profile-menu',
      className: 'menu-profiles',
      label: 'Profiles',
      anchor: chip,
      trigger: chip,
      align: 'left',
      /* always back to the chip, also when the shortcut was pressed inside a page */
      restoreToPage: false,
      items: menuItems,
      onClose: function () { menu = null; }
    });
  }
  chip.addEventListener('click', openMenu);

  /* ---------- live updates ---------- */
  function apply(list) {
    if (!list || !Array.isArray(list.profiles)) return;
    data = list;
    var mine = list.profiles.filter(function (p) { return p.id === list.currentId; })[0];
    if (mine) NB.profile = { id: mine.id, name: mine.name, accent: mine.accent, glyph: mine.glyph };
    NB.profileCount = list.profiles.length;
    render();
    NB.bus.emit('profile', NB.profile);
    if (menu && NB.pop.isOpen('profile-menu')) menu.refresh();
  }

  function init() {
    render();
    if (NB.api.profiles) {
      NB.api.profiles.onChange(apply);
      U.safe(NB.api.profiles.list()).then(apply);
    }
    if (window.ResizeObserver) {
      var sizes = new ResizeObserver(updateCompact);
      sizes.observe(document.documentElement);
      /* the room for the label changes with the tabs and the drag area, not only with the window */
      sizes.observe(tabsEl);
      sizes.observe(dragEl);
    }
    window.addEventListener('resize', updateCompact);
    if (window.MutationObserver) {
      new MutationObserver(updateCompact).observe(strip, { attributes: true, attributeFilter: ['data-overflow'] });
      new MutationObserver(updateCompact).observe(tabsEl, { childList: true });
    }
  }

  NB.profiles = { init: init, openMenu: openMenu, avatar: avatar, render: render };
})();
