/* #layer management: one popover at a time (6.8), the HTML menu component (8.1), toasts and announcements (5.15). */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var layer = U.$('layer');
  var current = null;

  var catcher = U.el('div', { id: 'layer-catcher', hidden: true });
  layer.appendChild(catcher);

  function focusPage() {
    if (NB.tabs && NB.tabs.focusPage) NB.tabs.focusPage();
  }
  function anchorRect(p) {
    var a = typeof p.anchor === 'function' ? p.anchor() : p.anchor;
    if (a && a.getBoundingClientRect) {
      if (!U.isVisible(a)) return null;
      return a.getBoundingClientRect();
    }
    return a || null;
  }
  function place(p) {
    if (p.place) {
      p.place(p.el);
      return;
    }
    var rect = anchorRect(p) || p.lastRect;
    if (!rect) return;
    p.lastRect = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    var width = p.el.offsetWidth;
    var left = p.align === 'right' ? rect.right - width : rect.left;
    left = U.clamp(left, 8, Math.max(8, window.innerWidth - width - 8));
    var top = rect.bottom + (p.gap == null ? 6 : p.gap);
    p.el.style.left = Math.round(left) + 'px';
    p.el.style.top = Math.round(top) + 'px';
    if (p.fitHeight !== false) p.el.style.maxHeight = Math.max(120, window.innerHeight - top - 8) + 'px';
  }

  function open(p) {
    var active = document.activeElement;
    var fromPage = !active || active === document.body || active.tagName === 'WEBVIEW';
    if (current) close('replace');
    p.mode = p.mode || 'modal';
    p.restoreToPage = p.restoreToPage != null ? p.restoreToPage : fromPage;
    clearTimeout(p.el._nbRemoveTimer);
    p.el.removeAttribute('data-closing');
    p.el.classList.add('popover');
    if (p.id) p.el.dataset.popover = p.id;
    catcher.hidden = p.mode !== 'modal';
    layer.appendChild(p.el);
    current = p;
    place(p);
    if (p.trigger) {
      p.trigger.setAttribute('aria-expanded', 'true');
    }
    if (p.mode === 'modal' && p.initialFocus !== false) {
      var target = typeof p.initialFocus === 'function' ? p.initialFocus() : p.initialFocus;
      if (!target) target = U.focusables(p.el)[0];
      if (!target) {
        p.el.tabIndex = -1;
        target = p.el;
      }
      target.focus({ preventScroll: true });
      if (p.selectOnFocus && target.select) target.select();
    }
    NB.bus.emit('popover-changed', p);
    return p;
  }

  function close(reason) {
    var p = current;
    if (!p) return;
    current = null;
    catcher.hidden = true;
    if (p.trigger) p.trigger.setAttribute('aria-expanded', 'false');
    var hadFocus = p.el.contains(document.activeElement);
    p.el.setAttribute('data-closing', '');
    var el = p.el;
    el._nbRemoveTimer = setTimeout(function () {
      if (el.parentNode && (!current || current.el !== el)) el.remove();
    }, U.cssMs('--dur-instant') + 20);
    var restore = reason !== 'replace' && reason !== 'tab-switch' && reason !== 'silent' && (p.mode === 'modal' || hadFocus);
    if (restore && p.returnFocus !== false) {
      if (!p.restoreToPage && p.trigger && U.isVisible(p.trigger) && !p.trigger.disabled) p.trigger.focus({ preventScroll: true });
      else focusPage();
    }
    if (p.onClose) {
      try {
        p.onClose(reason || 'programmatic');
      } catch (err) {
        console.error(err);
      }
    }
    NB.bus.emit('popover-changed', null);
  }

  catcher.addEventListener('mousedown', function (ev) {
    ev.preventDefault();
    close('outside');
  });
  catcher.addEventListener('contextmenu', function (ev) {
    ev.preventDefault();
  });
  catcher.addEventListener('wheel', function (ev) {
    ev.preventDefault();
  }, { passive: false });

  document.addEventListener('keydown', function (ev) {
    if (!current || ev.defaultPrevented) return;
    var p = current;
    var inside = p.el.contains(document.activeElement);
    if (ev.key === 'Escape') {
      if (p.mode === 'modal' || inside || (p.trigger && document.activeElement === p.trigger)) {
        ev.preventDefault();
        close('escape');
      }
      return;
    }
    if (ev.key === 'Tab' && p.mode === 'modal') {
      if (p.closeOnTab) {
        ev.preventDefault();
        close('escape');
        return;
      }
      var list = U.focusables(p.el);
      if (!list.length) {
        ev.preventDefault();
        return;
      }
      var first = list[0];
      var last = list[list.length - 1];
      if (!inside) {
        ev.preventDefault();
        (ev.shiftKey ? last : first).focus();
      } else if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  });

  window.addEventListener('resize', function () {
    if (current) place(current);
  });
  /* Clicks inside a <webview> never reach this document: passive popovers close on window blur
     and on the active webview's focus event (wired per webview in tabs.js). */
  window.addEventListener('blur', function () {
    if (current && current.mode === 'passive' && !current.sticky) close('blur');
  });

  NB.pop = {
    open: open,
    close: close,
    get current() {
      return current;
    },
    isOpen: function (id) {
      return !!current && current.id === id;
    },
    reposition: function () {
      if (current) place(current);
    },
    closePassive: function () {
      if (current && current.mode === 'passive' && !current.sticky) close('blur');
    }
  };

  /* ====================== HTML menu ====================== */
  function buildRow(item, ctx) {
    if (item.separator) return U.el('div', { class: 'menu-sep', role: 'separator' });

    if (item.group) {
      var group = U.el('div', { class: 'menu-group', role: 'group', 'aria-label': item.label });
      item.build(group, ctx);
      return group;
    }

    var role = item.role || 'menuitem';
    var row = U.el('div', {
      class: 'menu-row',
      role: role,
      tabindex: '-1',
      'aria-disabled': item.disabled ? 'true' : null,
      'aria-checked': role !== 'menuitem' ? (item.checked ? 'true' : 'false') : null,
      'aria-haspopup': item.submenu ? 'menu' : null,
      'data-danger': item.danger ? '' : null,
      'data-current': item.current ? '' : null,
      title: item.title || null
    });
    var slot = U.el('span', { class: 'menu-icon', 'data-tone': item.iconTone || null });
    if (item.iconNode) slot.appendChild(item.iconNode);
    else if (role !== 'menuitem' && item.checked && !item.icon) slot.appendChild(U.icon('check', 16));
    else if (item.icon) slot.appendChild(U.icon(item.icon, 16));
    row.appendChild(slot);
    row.appendChild(U.el('span', { class: 'menu-label', text: item.label }));
    if (item.trailingIcon) row.appendChild(U.icon(item.trailingIcon, 14, 'menu-trailing-icon'));
    if (item.hint) row.appendChild(U.el('span', { class: 'menu-hint', text: item.hint }));
    if (item.submenu) row.appendChild(U.icon('chevron-right', 14, 'menu-trailing-icon'));
    if (item.button) {
      var btn = U.el('button', {
        class: 'menu-row-btn',
        type: 'button',
        tabindex: '-1',
        'aria-label': item.button.label,
        title: item.button.label,
        'aria-pressed': item.button.pressed == null ? null : item.button.pressed ? 'true' : 'false'
      }, [U.icon(item.button.icon, item.button.pressed == null ? 12 : 14)]);
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        item.button.action(ev, ctx);
      });
      row.appendChild(btn);
    }
    row._item = item;
    return row;
  }

  function openMenu(options) {
    var el = U.el('div', { class: 'menu ' + (options.className || ''), role: 'menu', 'aria-label': options.label || null });
    var body = U.el('div', { class: 'menu-body' });
    el.appendChild(body);
    var stack = [{ items: options.items, title: options.label || '' }];
    var typeBuffer = '';
    var typeTimer = 0;

    var ctx = {
      el: el,
      close: function (reason) {
        if (NB.pop.current && NB.pop.current.el === el) NB.pop.close(reason || 'action');
      },
      refresh: function (items) {
        if (items) stack[stack.length - 1].items = items;
        var index = stops().indexOf(document.activeElement);
        render(false);
        var list = stops();
        if (list.length) list[U.clamp(index, 0, list.length - 1)].focus({ preventScroll: true });
      }
    };

    function stops() {
      return Array.prototype.filter.call(body.querySelectorAll('.menu-row, .menu-group button'), function (n) {
        return n.getAttribute('aria-disabled') !== 'true' && !n.disabled;
      });
    }
    function render(swap) {
      var level = stack[stack.length - 1];
      var items = typeof level.items === 'function' ? level.items() : level.items;
      body.textContent = '';
      if (swap) {
        body.removeAttribute('data-swap');
        void body.offsetWidth;
        body.setAttribute('data-swap', '');
      }
      if (stack.length > 1) {
        var back = buildRow({ label: 'Back', icon: 'chevron-left', hint: level.title, back: true }, ctx);
        body.appendChild(back);
        body.appendChild(buildRow({ separator: true }, ctx));
      }
      items.forEach(function (item) {
        body.appendChild(buildRow(item, ctx));
      });
    }
    function focusFirst() {
      var list = stops();
      var start = stack.length > 1 && list.length > 1 ? 1 : 0;
      if (list[start]) list[start].focus({ preventScroll: true });
      else {
        el.tabIndex = -1;
        el.focus({ preventScroll: true });
      }
    }
    function drill(item) {
      stack.push({ items: item.submenu, title: item.label });
      render(true);
      focusFirst();
    }
    function leave() {
      if (stack.length < 2) return;
      var left = stack.pop();
      render(true);
      var rows = stops().filter(function (n) { return n._item && n._item.label === left.title && n._item.submenu; });
      if (rows[0]) rows[0].focus({ preventScroll: true });
      else focusFirst();
    }
    function activate(row, ev) {
      var item = row._item;
      if (!item || item.disabled) return;
      if (item.back) {
        leave();
        return;
      }
      if (item.submenu) {
        drill(item);
        return;
      }
      if (!item.keepOpen) ctx.close('action');
      if (item.action) item.action(ev, ctx);
    }
    function move(delta, from) {
      var list = stops();
      if (!list.length) return;
      var i = list.indexOf(from || document.activeElement);
      var next = i < 0 ? (delta > 0 ? 0 : list.length - 1) : (i + delta + list.length) % list.length;
      list[next].focus();
    }

    body.addEventListener('click', function (ev) {
      var row = ev.target.closest('.menu-row');
      if (row && body.contains(row)) activate(row, ev);
    });
    body.addEventListener('auxclick', function (ev) {
      if (ev.button !== 1) return;
      var row = ev.target.closest('.menu-row');
      if (row && body.contains(row) && row._item && row._item.middleClick) {
        ev.preventDefault();
        activate(row, ev);
      }
    });
    body.addEventListener('pointermove', function (ev) {
      var row = ev.target.closest('.menu-row');
      if (row && row.getAttribute('aria-disabled') !== 'true' && document.activeElement !== row && !ev.target.closest('.menu-group')) {
        row.focus({ preventScroll: true });
      }
    });
    body.addEventListener('contextmenu', function (ev) {
      ev.preventDefault();
    });
    el.addEventListener('keydown', function (ev) {
      var active = document.activeElement;
      var row = active && active.classList && active.classList.contains('menu-row') ? active : null;
      switch (ev.key) {
        case 'ArrowDown':
          ev.preventDefault();
          move(1);
          break;
        case 'ArrowUp':
          ev.preventDefault();
          move(-1);
          break;
        case 'Home':
          ev.preventDefault();
          if (stops()[0]) stops()[0].focus();
          break;
        case 'End':
          ev.preventDefault();
          var all = stops();
          if (all.length) all[all.length - 1].focus();
          break;
        case 'ArrowRight':
          if (row && row._item && row._item.submenu) {
            ev.preventDefault();
            drill(row._item);
          }
          break;
        case 'ArrowLeft':
          if (stack.length > 1) {
            ev.preventDefault();
            leave();
          }
          break;
        case 'Enter':
        case ' ':
          if (row) {
            ev.preventDefault();
            activate(row, ev);
          }
          break;
        case 'Delete':
          if (row && row._item && row._item.onDelete) {
            ev.preventDefault();
            row._item.onDelete(ev, ctx);
          }
          break;
        default:
          if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey && /\S/.test(ev.key)) {
            clearTimeout(typeTimer);
            typeBuffer += ev.key.toLowerCase();
            typeTimer = setTimeout(function () { typeBuffer = ''; }, 600);
            var rows = stops().filter(function (n) { return n._item && !n._item.back; });
            var start = rows.indexOf(active);
            var ordered = rows.slice(start + 1).concat(rows.slice(0, start + 1));
            var hit = ordered.filter(function (n) { return n._item.label.toLowerCase().indexOf(typeBuffer) === 0; })[0];
            if (!hit && typeBuffer.length > 1) {
              typeBuffer = ev.key.toLowerCase();
              hit = ordered.filter(function (n) { return n._item.label.toLowerCase().indexOf(typeBuffer) === 0; })[0];
            }
            if (hit) {
              ev.preventDefault();
              hit.focus();
            }
          }
      }
    });

    render(false);
    NB.pop.open({
      id: options.id || 'menu',
      el: el,
      anchor: options.anchor,
      align: options.align || 'left',
      trigger: options.trigger,
      mode: 'modal',
      closeOnTab: true,
      restoreToPage: options.restoreToPage,
      keepOnTabSwitch: !!options.keepOnTabSwitch,
      fitHeight: options.fitHeight,
      initialFocus: function () {
        var list = stops();
        if (options.focusCurrent) {
          var cur = list.filter(function (n) { return n.hasAttribute('data-current'); })[0];
          if (cur) return cur;
        }
        return list[0] || null;
      },
      onClose: options.onClose
    });
    var focused = document.activeElement;
    if (focused && focused.scrollIntoView && el.contains(focused)) focused.scrollIntoView({ block: 'nearest' });
    return ctx;
  }
  NB.menu = { open: openMenu };

  /* ====================== toasts ====================== */
  var toastsEl = U.$('toasts');
  var toast = null;

  function dismissToast(immediate) {
    if (!toast) return;
    var t = toast;
    toast = null;
    clearTimeout(t.timer);
    if (immediate) {
      t.el.remove();
      return;
    }
    t.el.setAttribute('data-leaving', '');
    setTimeout(function () { t.el.remove(); }, U.cssMs('--dur-fast') + 20);
  }

  NB.toast = function (text, options) {
    var opts = options || {};
    dismissToast(true);
    var el = U.el('div', { class: 'toast' }, [U.el('span', { class: 'toast-text', text: text })]);
    var t = { el: el, timer: 0, remaining: opts.duration || 4000, started: 0, paused: false };
    if (opts.action) {
      el.appendChild(U.el('button', {
        class: 'toast-action',
        type: 'button',
        text: opts.action.label,
        on: {
          click: function () {
            dismissToast(false);
            opts.action.run();
          }
        }
      }));
    }
    function arm() {
      t.started = Date.now();
      clearTimeout(t.timer);
      t.timer = setTimeout(function () {
        if (toast === t) dismissToast(false);
      }, t.remaining);
    }
    function pause() {
      if (t.paused) return;
      t.paused = true;
      clearTimeout(t.timer);
      t.remaining = Math.max(800, t.remaining - (Date.now() - t.started));
    }
    function resume() {
      if (!t.paused || el.matches(':hover') || el.contains(document.activeElement)) return;
      t.paused = false;
      arm();
    }
    el.addEventListener('pointerenter', pause);
    el.addEventListener('pointerleave', resume);
    el.addEventListener('focusin', pause);
    el.addEventListener('focusout', function () { setTimeout(resume, 0); });
    toastsEl.appendChild(el);
    toast = t;
    arm();
    return el;
  };
  NB.toast.dismiss = dismissToast;

  /* Screen-reader only message through the #toasts live region. */
  NB.announce = function (text) {
    var el = U.el('div', { class: 'sr-only', text: text });
    toastsEl.appendChild(el);
    setTimeout(function () { el.remove(); }, 3000);
  };
})();
