/* Nimbus passwords page (nimbus://passwords/) — features spec F3.8.
 *
 * Passwords reach this page only when the user asks to see one (Reveal) and
 * are dropped again after 30 seconds; copying goes through the main process,
 * which also clears the clipboard. Site names and usernames are untrusted
 * text: they are only ever set as textContent / attributes, never as HTML. */
(function () {
  'use strict';

  var kit = window.PageKit;
  var el = kit.el;
  var api = kit.api;
  var pw = api.passwords;

  var BULLETS = '••••••••';
  var REVEAL_MS = 30000;
  var COPIED_TOAST = 'Password copied. It will be cleared from the clipboard in 30 seconds.';

  var $ = function (id) { return document.getElementById(id); };
  var listEl = $('list');
  var stateEl = $('state');
  var countEl = $('count');
  var neverEl = $('never');
  var protectionEl = $('protection');
  var addButton = $('add');
  var generateButton = $('generate');
  var moreButton = $('more');

  var status = { protection: 'os', backend: '', canStore: true, optedIn: false, count: 0, isPrivate: kit.isPrivate };
  var logins = [];
  var never = [];
  var query = '';
  var loaded = false;
  var removing = Promise.resolve();

  function hostOf(origin) {
    return String(origin).replace(/^https?:\/\//i, '');
  }
  function isHttp(origin) {
    return /^http:/i.test(String(origin));
  }
  function iconButton(icon, label, action, id) {
    var button = el('button', { class: 'icon-btn', type: 'button', 'aria-label': label, title: label, 'data-action': action, 'data-id': id || null }, kit.icon(icon));
    return button;
  }

  /* ------------------------------------------------------------- reveal */

  var revealed = null;   // { id, cell, button, timer }

  function hideRevealed() {
    if (!revealed) return;
    var item = revealed;
    revealed = null;
    clearTimeout(item.timer);
    if (item.cell.isConnected) paintHidden(item.cell);
    if (item.button.isConnected) paintEye(item.button, false);
  }
  function paintHidden(cell) {
    cell.textContent = BULLETS;
    cell.removeAttribute('title');
    cell.removeAttribute('data-revealed');
    cell.setAttribute('aria-label', 'Password hidden');
  }
  function paintEye(button, on) {
    var host = button.getAttribute('data-host') || '';
    var label = on ? 'Hide password' : 'Show password for ' + host;
    kit.setIcon(button.firstChild, on ? 'eye-off' : 'eye');
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
    button.setAttribute('aria-label', label);
    button.title = label;
  }
  function toggleReveal(login, cell, button) {
    if (revealed && revealed.id === login.id) {
      hideRevealed();
      return;
    }
    hideRevealed();
    Promise.resolve(pw.reveal(login.id)).then(function (password) {
      if (typeof password !== 'string') {
        kit.toast('That password can\'t be read on this computer.');
        return;
      }
      if (!cell.isConnected || document.hidden) return;
      hideRevealed();
      cell.textContent = password;
      cell.title = password;
      cell.setAttribute('data-revealed', 'true');
      cell.setAttribute('aria-label', 'Password');
      paintEye(button, true);
      revealed = { id: login.id, cell: cell, button: button, timer: setTimeout(hideRevealed, REVEAL_MS) };
    }, function () {});
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) hideRevealed();
  });
  window.addEventListener('pagehide', hideRevealed);
  // A background tab stays "visible" to its document in Nimbus (the browser UI
  // only hides its panel): the browser tells this page when its tab is left,
  // and losing focus counts too.
  window.addEventListener('blur', hideRevealed);
  if (typeof pw.onHide === 'function') pw.onHide(hideRevealed);

  /* --------------------------------------------------------------- rows */

  function copyPassword(login) {
    Promise.resolve(pw.copy(login.id)).then(function (ok) {
      kit.toast(ok ? COPIED_TOAST : 'That password can\'t be read on this computer.');
    }, function () {});
  }

  function deleteLogin(login, row) {
    hideRevealed();
    Promise.resolve(pw.remove(login.id)).then(function (result) {
      if (!result || !result.ok) return;
      removing = kit.removeRow(row);
      kit.toast('Password deleted', {
        duration: 8000,
        action: {
          label: 'Undo',
          run: function () {
            Promise.resolve(pw.restore(result.undoToken)).then(function (restored) {
              if (!restored || !restored.ok) kit.toast('The password couldn\'t be restored');
            }, function () {});
          }
        }
      });
    }, function () {});
  }

  function rowMenu(anchor, login, row) {
    kit.menu(anchor, [
      {
        label: 'Copy username',
        icon: 'copy',
        disabled: login.username === '',
        onSelect: function () {
          kit.copyText(login.username).then(function (ok) {
            if (ok) kit.toast('Username copied');
          });
        }
      },
      { label: 'Edit…', icon: 'edit', onSelect: function () { editDialog(login); } },
      { type: 'separator' },
      { label: 'Delete', icon: 'trash', danger: true, onSelect: function () { deleteLogin(login, row); } }
    ]);
  }

  function buildRow(login) {
    var host = hostOf(login.origin);
    var insecure = isHttp(login.origin);
    var siteIcon = el('span', { class: 'pw-site-icon', 'data-insecure': insecure ? 'true' : null, title: insecure ? 'Not secure' : null },
      kit.icon(insecure ? 'warning' : 'globe', 16));
    if (insecure) siteIcon.appendChild(el('span', { class: 'sr-only', text: 'Not secure' }));
    else siteIcon.setAttribute('aria-hidden', 'true');
    var site = kit.link(el('a', { class: 'pw-site', text: host, title: host }), login.origin + '/');
    var user = el('span', { class: 'pw-user', 'data-empty': login.username ? null : 'true', text: login.username || 'No username', title: login.username || null });
    var cell = el('span', { class: 'pw-secret' });
    var eye = iconButton('eye', 'Show password for ' + host, 'reveal', login.id);
    eye.setAttribute('data-host', host);
    eye.setAttribute('aria-pressed', 'false');
    var copy = iconButton('copy', 'Copy password for ' + host, 'copy', login.id);
    var more = iconButton('more', 'Options for ' + host, 'more', login.id);
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    if (login.unreadable) {
      cell.textContent = 'Can\'t be read on this computer';
      cell.setAttribute('data-unreadable', 'true');
      eye.disabled = true;
      copy.disabled = true;
    } else {
      paintHidden(cell);
    }
    var row = el('div', { class: 'list-row pw-row' }, [siteIcon, site, user, cell, el('div', { class: 'row-actions' }, [eye, copy, more])]);
    var item = el('li', { 'data-id': login.id }, row);
    eye.addEventListener('click', function () { toggleReveal(login, cell, eye); });
    copy.addEventListener('click', function () { copyPassword(login); });
    more.addEventListener('click', function () { rowMenu(more, login, item); });
    return item;
  }

  function matches(login, tokens) {
    var haystack = (hostOf(login.origin) + ' ' + login.username).toLowerCase();
    return tokens.every(function (token) { return haystack.indexOf(token) !== -1; });
  }

  function renderList() {
    // Focus survives a refresh: remember which control of which login had it.
    var active = document.activeElement;
    var focusKey = active && listEl.contains(active) ? [active.getAttribute('data-id'), active.getAttribute('data-action')] : null;
    hideRevealed();
    var tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    var visible = tokens.length ? logins.filter(function (login) { return matches(login, tokens); }) : logins;

    kit.clear(listEl);
    kit.clear(stateEl);
    visible.forEach(function (login) { listEl.appendChild(buildRow(login)); });
    listEl.hidden = visible.length === 0;

    if (tokens.length) countEl.textContent = kit.plural(visible.length, 'result', 'results') + ' for “' + query + '”';
    else countEl.textContent = logins.length ? kit.plural(logins.length, 'password', 'passwords') : '';

    if (!visible.length) {
      if (tokens.length) {
        stateEl.appendChild(kit.emptyState({ icon: 'search', title: 'No passwords match “' + query + '”', body: 'Try a different word.' }));
      } else {
        stateEl.appendChild(kit.emptyState({
          icon: 'key',
          title: 'No saved passwords',
          body: status.canStore
            ? 'When you sign in to a site, Nimbus can offer to remember the password.'
            : 'Saving is turned off on this computer. See the note above.',
          button: { label: 'Add password', icon: 'plus', onClick: function () { addDialog(); } }
        }));
      }
    }
    if (focusKey && focusKey[0]) {
      var again = listEl.querySelector('li[data-id="' + focusKey[0].replace(/[^0-9a-f]/g, '') + '"] [data-action="' + String(focusKey[1]).replace(/[^a-z]/g, '') + '"]');
      if (again && !again.disabled) again.focus({ preventScroll: true });
    }
  }

  function renderNever() {
    kit.clear(neverEl);
    if (!never.length) {
      neverEl.appendChild(el('li', null, el('div', { class: 'list-row pw-never-empty', text: 'No sites yet.' })));
      return;
    }
    never.forEach(function (origin) {
      var host = hostOf(origin);
      var remove = iconButton('close', 'Remove ' + host + ' from this list', 'remove-never');
      remove.addEventListener('click', function () {
        Promise.resolve(pw.removeNever(origin)).then(function () {
          kit.toast('Nimbus will offer to save passwords for ' + host + ' again');
        }, function () {});
      });
      neverEl.appendChild(el('li', null, el('div', { class: 'list-row' }, [
        el('span', { class: 'pw-never-host', text: host, title: origin }),
        el('div', { class: 'row-actions' }, remove)
      ])));
    });
  }

  /* ---------------------------------------------------- protection note */

  function renderProtection() {
    kit.clear(protectionEl);
    if (status.protection === 'os') {
      protectionEl.hidden = true;
      return;
    }
    protectionEl.hidden = false;
    var title;
    var body;
    var button;
    if (!status.optedIn) {
      title = 'Nimbus can\'t protect saved passwords on this computer';
      body = status.protection === 'weak'
        ? 'No system keyring was found, so passwords could only be stored in a form that other programs on this computer could read. Saving is turned off.'
        : 'Encryption isn\'t available on this system, so passwords could only be stored as plain text. Saving is turned off.';
      button = el('button', { class: 'btn btn-secondary', id: 'opt-in', type: 'button', text: 'Save passwords anyway…' });
      button.addEventListener('click', function () { optInDialog(); });
    } else {
      title = 'Saved passwords aren\'t encrypted on this computer';
      body = 'Other programs running under your account can read them. Use a system keyring to protect them.';
      button = el('button', { class: 'btn btn-ghost', id: 'stop-saving', type: 'button', text: 'Stop saving' });
      button.addEventListener('click', function () {
        kit.updateSettings({ allowWeakPasswordStorage: false }).then(function () {
          kit.toast('Nimbus won\'t save new passwords');
        });
      });
    }
    protectionEl.appendChild(kit.icon('warning'));
    protectionEl.appendChild(el('div', { class: 'pw-protection-text' }, [
      el('span', { class: 'pw-protection-title', text: title }),
      el('span', { class: 'pw-protection-body', text: body }),
      el('div', { class: 'pw-protection-actions' }, button)
    ]));
  }

  /* ------------------------------------------------------------ opt-in */

  /** "Save passwords without encryption?" — resolves true once storing is allowed. */
  function optInDialog() {
    var first = status.protection === 'none'
      ? 'Encryption isn\'t available, so saved passwords would be stored as readable text. Any program running under your account, and anyone who can read your files, could read them.'
      : 'This computer has no system keyring, so Nimbus can only scramble saved passwords with a key that is the same on every computer. Any program running under your account, and anyone who can read your files, could recover them.';
    return kit.dialog({
      title: 'Save passwords without encryption?',
      message: first,
      content: el('p', { class: 'dialog-message', text: 'You can turn this off again at any time.' }),
      confirmLabel: 'Save anyway',
      danger: true,
      onSubmit: function () {
        return Promise.resolve(pw.optIn()).then(function (result) {
          if (!result || !result.ok) return false;
          status.canStore = true;
          status.optedIn = true;
          return refresh();
        });
      }
    }).then(function (values) {
      return values !== null;
    });
  }

  /** Run `next` once passwords may be stored (asking first when they may not). */
  function whenStorable(next) {
    if (status.canStore) {
      next();
      return;
    }
    optInDialog().then(function (ok) {
      if (ok) next();
    });
  }

  /* --------------------------------------------------------- generator */

  var SETS = {
    lower: 'abcdefghijklmnopqrstuvwxyz',
    upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    digits: '0123456789',
    symbols: '!@#$%^&*()-_=+[]{};:,.?'
  };
  var LOOK_ALIKE = '0Oo1lI';

  /** Uniform integer in [0, n) by rejection sampling on a Uint32. */
  function randomBelow(n) {
    var buffer = new Uint32Array(1);
    var limit = Math.floor(4294967296 / n) * n;
    for (;;) {
      window.crypto.getRandomValues(buffer);
      if (buffer[0] < limit) return buffer[0] % n;
    }
  }

  function generatePassword(options) {
    var names = ['lower', 'upper'];
    if (options.digits) names.push('digits');
    if (options.symbols) names.push('symbols');
    var sets = names.map(function (name) {
      var chars = SETS[name];
      if (options.avoid) chars = chars.split('').filter(function (ch) { return LOOK_ALIKE.indexOf(ch) === -1; }).join('');
      return chars;
    });
    var union = sets.join('');
    var out = sets.map(function (chars) { return chars.charAt(randomBelow(chars.length)); });
    while (out.length < options.length) out.push(union.charAt(randomBelow(union.length)));
    out.length = options.length;
    for (var i = out.length - 1; i > 0; i--) {
      var j = randomBelow(i + 1);
      var swap = out[i];
      out[i] = out[j];
      out[j] = swap;
    }
    return out.join('');
  }

  /** The "Generate password" dialog. With `forField` it resolves the chosen password (or null). */
  function generatorDialog(forField) {
    var output = el('input', { class: 'input', id: 'gen-output', type: 'text', readonly: true, 'aria-label': 'Generated password', spellcheck: 'false', autocomplete: 'off' });
    var again = iconButton('reload', 'Generate another', 'again');
    var copy = iconButton('copy', 'Copy', 'copy');
    var lengthId = kit.nextId('gen-length');
    var range = el('input', { id: lengthId, type: 'range', min: '8', max: '64', step: '1', value: '20' });
    var lengthValue = el('span', { class: 'gen-length-value' });
    var boxes = {};
    function check(name, label, checked) {
      var input = el('input', { type: 'checkbox', name: name });
      input.checked = checked;
      boxes[name] = input;
      return el('label', { class: 'check' }, [input, el('span', { class: 'check-text' }, el('span', { text: label }))]);
    }
    function regenerate() {
      var length = Math.max(8, Math.min(64, parseInt(range.value, 10) || 20));
      var text = length + ' characters';
      lengthValue.textContent = text;
      range.setAttribute('aria-valuetext', text);
      output.value = generatePassword({ length: length, digits: boxes.digits.checked, symbols: boxes.symbols.checked, avoid: boxes.avoid.checked });
    }
    function copyValue() {
      return Promise.resolve(pw.copyText(output.value)).then(function (ok) {
        if (ok) kit.toast(COPIED_TOAST);
        return ok;
      }, function () { return false; });
    }
    var content = el('div', { class: 'pw-fields' }, [
      el('div', { class: 'gen-output' }, [output, again, copy]),
      el('div', { class: 'gen-length' }, [
        el('div', { class: 'gen-length-head' }, [el('label', { class: 'field-label', for: lengthId, text: 'Length' }), lengthValue]),
        range
      ]),
      el('div', { class: 'dialog-group', role: 'group', 'aria-label': 'Characters' }, [
        check('digits', 'Numbers (0–9)', true),
        check('symbols', 'Symbols (!@#$…)', true),
        check('avoid', 'Avoid look-alike characters (0 O o 1 l I)', false)
      ])
    ]);
    range.addEventListener('input', regenerate);
    Object.keys(boxes).forEach(function (name) { boxes[name].addEventListener('change', regenerate); });
    again.addEventListener('click', regenerate);
    copy.addEventListener('click', copyValue);
    regenerate();
    var chosen = null;
    return kit.dialog({
      title: 'Generate password',
      content: content,
      cancelLabel: forField ? 'Cancel' : 'Close',
      confirmLabel: forField ? 'Use password' : 'Copy password',
      initialFocus: output,
      onSubmit: function () {
        if (forField) {
          chosen = output.value;
          return true;
        }
        return copyValue().then(function () { return true; });
      }
    }).then(function (values) {
      output.value = '';
      return values ? chosen : null;
    });
  }

  /* ------------------------------------------------------- add / edit */

  function loginDialog(login) {
    var editing = !!login;
    var userId = kit.nextId('pw-user');
    var passId = kit.nextId('pw-pass');
    var userError = el('p', { class: 'field-error', id: userId + '-error', hidden: true }, [kit.icon('alert', 14), el('span')]);
    var passError = el('p', { class: 'field-error', id: passId + '-error', hidden: true }, [kit.icon('alert', 14), el('span')]);
    var user = el('input', { class: 'input', id: userId, name: 'username', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '256' });
    var pass = el('input', { class: 'input', id: passId, name: 'password', type: 'password', autocomplete: 'new-password', spellcheck: 'false', maxlength: '1024', placeholder: editing ? 'Unchanged' : null });
    var eye = el('button', { class: 'icon-btn icon-btn-sm', type: 'button', 'aria-label': 'Show password', title: 'Show password', 'aria-pressed': 'false' }, kit.icon('eye', 16));
    var generate = el('button', { class: 'btn btn-ghost pw-generate-link', type: 'button', text: 'Generate a strong password' });
    if (editing) user.value = login.username;

    function setError(node, control, message) {
      node.lastChild.textContent = message || '';
      node.hidden = !message;
      if (message) {
        control.setAttribute('aria-invalid', 'true');
        control.setAttribute('aria-describedby', node.id);
      } else {
        control.removeAttribute('aria-invalid');
        control.removeAttribute('aria-describedby');
      }
    }
    function showPassword(on) {
      pass.type = on ? 'text' : 'password';
      kit.setIcon(eye.firstChild, on ? 'eye-off' : 'eye', 16);
      eye.setAttribute('aria-pressed', on ? 'true' : 'false');
      eye.setAttribute('aria-label', on ? 'Hide password' : 'Show password');
      eye.title = on ? 'Hide password' : 'Show password';
    }
    user.addEventListener('input', function () { setError(userError, user, ''); });
    pass.addEventListener('input', function () { setError(passError, pass, ''); });
    eye.addEventListener('click', function () { showPassword(pass.type === 'password'); });
    generate.addEventListener('click', function () {
      generatorDialog(true).then(function (value) {
        if (typeof value !== 'string') return;
        pass.value = value;
        setError(passError, pass, '');
        showPassword(true);
        pass.focus();
      });
    });

    var content = el('div', { class: 'pw-fields' }, [
      el('div', { class: 'field' }, [el('label', { class: 'field-label', for: userId, text: 'Username' }), user, userError]),
      el('div', { class: 'field' }, [
        el('label', { class: 'field-label', for: passId, text: 'Password' }),
        el('div', { class: 'pw-field-wrap' }, [pass, eye]),
        passError,
        generate
      ])
    ]);

    var siteField = null;
    function siteUrl(value) {
      var resolved = kit.resolveInput(value);
      return resolved && resolved.kind === 'url' && /^https?:\/\//i.test(resolved.url) ? resolved.url : '';
    }
    function submit(values) {
      var site = siteUrl(values.site);
      var password = pass.value;
      if (!editing && password === '') {
        setError(passError, pass, 'Enter a password.');
        pass.focus();
        return false;
      }
      var send = function () {
        var request = editing
          ? pw.update(login.id, { site: site, username: user.value, password: password })
          : pw.add({ site: site, username: user.value, password: password });
        return Promise.resolve(request).then(function (result) {
          if (result && result.ok) {
            kit.toast(editing ? 'Password updated' : 'Password saved');
            return true;
          }
          var error = result && result.error;
          if (error === 'exists') {
            setError(userError, user, 'You already saved a password for this site and username.');
            user.focus();
          } else if (error === 'invalid-site') {
            siteField.setError('Enter a site address, like example.com.');
            siteField.control.focus();
          } else if (error === 'invalid') {
            setError(passError, pass, 'Enter a password.');
            pass.focus();
          } else if (error === 'not-found') {
            kit.toast('That password no longer exists');
            return true;
          } else if (error === 'limit') {
            kit.toast('The password list is full');
          } else {
            throw new Error('save failed');
          }
          return false;
        });
      };
      if (password !== '' && !status.canStore) {
        // Editing reached a new password while storing is off: ask first.
        return optInDialog().then(function (ok) { return ok ? send() : false; });
      }
      return send();
    }

    return kit.dialog({
      title: editing ? 'Edit password' : 'Add password',
      fields: [{
        name: 'site',
        label: 'Site',
        placeholder: 'example.com',
        value: editing ? login.origin : '',
        validate: function (value) { return siteUrl(value) ? '' : 'Enter a site address, like example.com.'; }
      }],
      content: content,
      confirmLabel: 'Save',
      setup: function (ctl) { siteField = ctl.fields[0]; },
      onSubmit: submit
    }).then(function (values) {
      pass.value = '';
      return values;
    });
  }

  function addDialog() {
    whenStorable(function () { loginDialog(null); });
  }
  function editDialog(login) {
    loginDialog(login);
  }

  /* -------------------------------------------------- import / export */

  function importFile() {
    Promise.resolve(pw.importCsv()).then(function (result) {
      if (!result) return;
      if (!result.ok) {
        if (result.error === 'not-csv') kit.toast('That file doesn\'t look like a password export. It needs the columns url, username and password.');
        else if (result.error === 'too-large') kit.toast('That file is too large to import.');
        else if (result.error === 'read-failed') kit.toast('The file couldn\'t be read.');
        return;
      }
      var lines = [];
      if (result.imported) lines.push(kit.plural(result.imported, 'password', 'passwords') + ' imported.');
      if (result.duplicates) lines.push(result.duplicates + ' skipped because ' + (result.duplicates === 1 ? 'it was' : 'they were') + ' already saved.');
      if (result.invalid) lines.push(result.invalid + ' skipped because the row had no valid address or no password.');
      if (!lines.length) lines.push('The file had no passwords in it.');
      kit.dialog({
        title: 'Import finished',
        content: el('div', { class: 'pw-result' }, lines.map(function (line) { return el('p', { text: line }); })),
        confirmLabel: 'Done',
        setup: function (ctl) { ctl.cancel.hidden = true; }
      });
    }, function () {
      kit.toast('The file couldn\'t be read.');
    });
  }

  function exportFile() {
    var count = logins.length;
    kit.dialog({
      title: 'Export passwords?',
      message: 'The file will contain ' + (count === 1 ? 'the 1 password' : 'all ' + count + ' passwords') + ' from this profile as readable text. Anyone who can open the file can read them.',
      content: el('p', { class: 'dialog-message', text: 'Keep it somewhere safe and delete it when you\'re done.' }),
      confirmLabel: 'Export…',
      danger: true
    }).then(function (values) {
      if (!values) return;
      Promise.resolve(pw.exportCsv()).then(function (result) {
        if (!result) return;
        if (result.ok) {
          kit.toast('Passwords exported', { action: { label: 'Show in folder', run: function () { pw.showExported(result.path); } } });
        } else if (result.error === 'write-failed') {
          kit.toast('The file couldn\'t be saved.');
        }
      }, function () {
        kit.toast('The file couldn\'t be saved.');
      });
    });
  }

  /* ------------------------------------------------------------ wiring */

  function refresh() {
    return Promise.all([pw.status(), pw.list()]).then(function (results) {
      return removing.then(function () {
        status = results[0] || status;
        logins = (results[1] && results[1].logins) || [];
        never = (results[1] && results[1].never) || [];
        loaded = true;
        renderProtection();
        renderList();
        renderNever();
      });
    }, function () {
      if (loaded) return;
      kit.clear(stateEl);
      stateEl.appendChild(kit.errorState('Couldn\'t load your passwords', refresh));
    });
  }

  kit.searchField(document.querySelector('.search-field'), function (value) {
    query = value;
    renderList();
  }, 150);

  addButton.addEventListener('click', function () { addDialog(); });
  generateButton.addEventListener('click', function () { generatorDialog(false); });
  moreButton.addEventListener('click', function () {
    kit.menu(moreButton, [
      { label: 'Import from a file…', icon: 'file', onSelect: function () { whenStorable(importFile); } },
      { label: 'Export to a file…', icon: 'upload', disabled: logins.length === 0, onSelect: exportFile }
    ]);
  });

  if (kit.isPrivate) $('private-banner').hidden = false;
  stateEl.appendChild(kit.loadingState());
  pw.onChange(function () { refresh(); });
  // "Offer to save" and the opt-in live in the settings: the note follows them.
  kit.onSettings(function () { if (loaded) refresh(); });
  refresh();
})();
