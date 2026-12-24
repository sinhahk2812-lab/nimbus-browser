/* Nimbus profiles page (nimbus://profiles/) — FEATURES_SPEC F1.6, F1.7, F2.3
 *
 * The same document serves the Profiles tab and the stand-alone Profiles
 * window (bootstrap.picker). Profile names are untrusted text: they are only
 * ever written with textContent.
 */
(function () {
  'use strict';

  var kit = window.PageKit;
  var api = kit.api;
  var profilesApi = api && api.profiles ? api.profiles : null;
  var el = kit.el;
  var $ = function (id) { return document.getElementById(id); };

  var ACCENTS = [
    { id: 'rain', name: 'Rain' }, { id: 'sky', name: 'Sky' }, { id: 'storm', name: 'Storm' },
    { id: 'dawn', name: 'Dawn' }, { id: 'ember', name: 'Ember' }, { id: 'moss', name: 'Moss' }
  ];
  var GLYPHS = [
    { id: 'initial', name: 'First letter' }, { id: 'profile', name: 'Person' }, { id: 'home', name: 'Home' },
    { id: 'briefcase', name: 'Work' }, { id: 'heart', name: 'Heart' }, { id: 'star', name: 'Star' },
    { id: 'globe', name: 'Globe' }, { id: 'code', name: 'Code' }, { id: 'moon', name: 'Moon' },
    { id: 'sun', name: 'Sun' }, { id: 'bell', name: 'Bell' }, { id: 'shield', name: 'Shield' }
  ];
  var COPY_OPTIONS = [
    { id: 'settings', label: 'Settings and shortcuts', hint: 'Theme, search engine, start-up and new tab shortcuts.' },
    { id: 'bookmarks', label: 'Bookmarks' },
    { id: 'history', label: 'Browsing history' },
    { id: 'siteData', label: 'Cookies and site data', hint: 'Keeps you signed in to sites in the new profile.' },
    { id: 'passwords', label: 'Saved passwords' },
    { id: 'extensions', label: 'Extensions', hint: 'Their settings come along. Extensions loaded from a folder keep using that folder.' }
  ];
  var MAX_NAME = 32;
  var MAX_PROFILES = 24;
  var NAME_TAKEN = 'You already have a profile with that name.';
  var NAME_EMPTY = 'Enter a name.';
  var GENERIC_ERROR = 'Something went wrong. Nothing was changed.';
  var ERRORS = {
    'limit': 'You can have up to 24 profiles.',
    'last': 'You need at least one profile.',
    'busy': 'This profile is being cloned. Try again when that finishes.',
    'downloads-active': 'This profile has downloads in progress. Wait for them to finish, or cancel them.',
    'windows-open': 'Some windows couldn\'t be closed. Close them and try again.',
    'not-found': 'That profile no longer exists.'
  };

  var isPicker = kit.isPicker;
  var gridNode = $('grid');
  var stateNode = $('state');
  var jobNode = $('job');
  var askSwitch = $('ask-switch');
  var askDesc = $('ask-desc');

  /** The last list from main: { profiles, currentId, lastUsedId, askAtStartup, job }. */
  var data = null;
  /** id -> { node, avatar, name, badge, status, more, open, profile } */
  var cards = {};
  /** The running clone job (progress object), or null. */
  var job = null;
  var jobView = null;
  /** A failed job waiting to be dismissed. */
  var failure = null;
  var focusedInitially = false;

  function quote(name) {
    return '“' + name + '”';
  }

  function errorText(code) {
    return ERRORS[code] || GENERIC_ERROR;
  }

  function nameKey(name) {
    return String(name).trim().toLocaleLowerCase();
  }

  function nameTaken(name, exceptId) {
    var key = nameKey(name);
    return !!data && data.profiles.some(function (p) { return p.id !== exceptId && nameKey(p.name) === key; });
  }

  function firstFreeAccent(fallback) {
    var used = {};
    (data ? data.profiles : []).forEach(function (p) { used[p.accent] = true; });
    for (var i = 0; i < ACCENTS.length; i++) {
      if (!used[ACCENTS[i].id]) return ACCENTS[i].id;
    }
    return fallback || 'rain';
  }

  function find(id) {
    return data ? data.profiles.filter(function (p) { return p.id === id; })[0] || null : null;
  }

  /* ------------------------------------------------------------- cards */

  function statusText(profile) {
    if (!profile.windows) return 'Not open';
    return 'Open in ' + profile.windows + (profile.windows === 1 ? ' window' : ' windows');
  }

  function openProfile(id) {
    var profile = find(id);
    if (!profile) return;
    Promise.resolve(profilesApi.open(id, { newWindow: !isPicker && profile.isCurrent })).then(function (result) {
      if (result && result.ok === false) kit.toast(errorText(result.error));
    }, function () {
      kit.toast(GENERIC_ERROR);
    });
  }

  function cardMenu(card) {
    var profile = card.profile;
    var only = data.profiles.length <= 1;
    var busy = !!job;
    kit.menu(card.more, [
      { label: 'Edit…', icon: 'edit', onSelect: function () { editDialog(profile.id); } },
      { label: 'Clone…', icon: 'copy', disabled: busy, onSelect: function () { cloneDialog(profile.id); } },
      { label: 'Copy launch option', icon: 'link', onSelect: function () { copyLaunchOption(profile.id); } },
      { type: 'separator' },
      {
        label: 'Delete…',
        icon: 'trash',
        danger: true,
        disabled: only || busy,
        title: only ? 'You need at least one profile' : null,
        onSelect: function () { deleteDialog(profile.id); }
      }
    ], { align: 'right', label: 'Options for ' + profile.name });
  }

  function buildCard(profile) {
    var card = { profile: profile };
    card.avatar = kit.profileAvatar(profile, 'lg');
    card.name = el('h2', { class: 'profile-name' });
    card.badge = el('span', { class: 'profile-badge', text: 'This profile', hidden: true });
    card.status = el('p', { class: 'profile-status' });
    card.more = el('button', { class: 'icon-btn', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, kit.icon('more', 16));
    card.open = el('button', { class: 'btn ' + (isPicker ? 'btn-primary' : 'btn-secondary'), type: 'button', 'data-action': 'open' });
    card.node = el('li', { class: 'card profile-card', 'data-id': profile.id }, [
      card.avatar,
      el('div', { class: 'profile-card-text' }, [card.name, card.badge, card.status]),
      card.more,
      el('div', { class: 'profile-card-footer' }, card.open)
    ]);
    card.more.addEventListener('click', function () { cardMenu(card); });
    card.open.addEventListener('click', function () { openProfile(card.profile.id); });
    return card;
  }

  function paintCard(card, profile) {
    card.profile = profile;
    kit.paintProfileAvatar(card.avatar, profile, 'lg');
    card.name.textContent = profile.name;
    card.name.title = profile.name;
    card.badge.hidden = isPicker || !profile.isCurrent;
    card.status.textContent = statusText(profile);
    card.more.setAttribute('aria-label', 'Options for ' + profile.name);
    card.more.title = 'Options for ' + profile.name;
    card.open.textContent = isPicker ? 'Open' : (profile.isCurrent ? 'New window' : 'Open window');
    if (isPicker) card.open.setAttribute('aria-label', 'Open ' + profile.name);
    card.open.disabled = !!job && job.sourceId === profile.id;
  }

  function renderGrid() {
    var seen = {};
    data.profiles.forEach(function (profile, index) {
      seen[profile.id] = true;
      var card = cards[profile.id];
      if (!card) {
        card = buildCard(profile);
        cards[profile.id] = card;
      }
      paintCard(card, profile);
      // Keep registry order without detaching cards that are already in place (focus survives).
      if (gridNode.children[index] !== card.node) gridNode.insertBefore(card.node, gridNode.children[index] || null);
    });
    Object.keys(cards).forEach(function (id) {
      if (seen[id]) return;
      var node = cards[id].node;
      if (node.contains(document.activeElement)) {
        var fallback = isPicker ? $('add-profile-picker') : $('add-profile');
        if (fallback) fallback.focus();
      }
      if (node.parentNode) node.parentNode.removeChild(node);
      delete cards[id];
    });
  }

  function renderStartup() {
    var several = data.profiles.length >= 2;
    askSwitch.disabled = !several;
    askSwitch.setAttribute('aria-checked', String(several && !!data.askAtStartup));
    askDesc.textContent = several ? 'Shows your profiles before any window opens.' : 'Add a second profile to use this.';
  }

  function applyList(list) {
    if (!list || !Array.isArray(list.profiles)) return;
    var previous = data;
    data = list;
    kit.clear(stateNode);
    if (previous) {
      // Announce deletions in whichever Profiles page is still open.
      previous.profiles.forEach(function (old) {
        if (!list.profiles.some(function (p) { return p.id === old.id; })) kit.toast(quote(old.name) + ' deleted');
      });
    }
    if (list.job && (!job || job.jobId === list.job.jobId)) applyProgress(list.job, true);
    else if (!list.job && job) setJob(null);
    renderGrid();
    renderStartup();
    if (isPicker && !focusedInitially) {
      focusedInitially = true;
      var preferred = cards[list.lastUsedId] || cards[list.profiles[0].id];
      if (preferred && !document.querySelector('dialog[open]')) preferred.open.focus();
    }
  }

  /* -------------------------------------------------- shared dialog parts */

  function choiceField(label, group) {
    var id = kit.nextId('choice');
    group.setAttribute('aria-labelledby', id);
    return el('div', { class: 'choice-field' }, [el('span', { class: 'choice-label', id: id, text: label }), group]);
  }

  function swatchPicker(selected) {
    var name = kit.nextId('accent');
    var group = el('div', { class: 'swatches', role: 'radiogroup' });
    var inputs = [];
    ACCENTS.forEach(function (accent) {
      var input = el('input', { type: 'radio', name: name, value: accent.id });
      input.checked = accent.id === selected;
      inputs.push(input);
      group.appendChild(el('label', { class: 'swatch', 'data-accent': accent.id }, [
        input,
        el('span', { class: 'swatch-chip' }, kit.icon('check', 16)),
        el('span', { class: 'swatch-name', text: accent.name })
      ]));
    });
    return {
      node: choiceField('Colour', group),
      group: group,
      value: function () {
        var hit = inputs.filter(function (input) { return input.checked; })[0];
        return hit ? hit.value : selected;
      }
    };
  }

  function initialOf(name) {
    var first = Array.from(String(name || '').trim())[0];
    return first ? first.toLocaleUpperCase() : 'A';
  }

  function glyphPicker(selected) {
    var name = kit.nextId('glyph');
    var group = el('div', { class: 'glyphs', role: 'radiogroup' });
    var inputs = [];
    var initialChip = null;
    GLYPHS.forEach(function (glyph) {
      var input = el('input', { type: 'radio', name: name, value: glyph.id, 'aria-label': glyph.name });
      input.checked = glyph.id === selected;
      inputs.push(input);
      var chip = el('span', { class: 'glyph-chip', 'aria-hidden': 'true' });
      if (glyph.id === 'initial') initialChip = chip;
      else chip.appendChild(kit.icon(glyph.id, 16));
      group.appendChild(el('label', { class: 'glyph-option', title: glyph.name }, [input, chip]));
    });
    return {
      node: choiceField('Icon', group),
      group: group,
      setInitial: function (text) { initialChip.textContent = initialOf(text); },
      value: function () {
        var hit = inputs.filter(function (input) { return input.checked; })[0];
        return hit ? hit.value : selected;
      }
    };
  }

  function validateName(exceptId) {
    return function (value) {
      if (!value) return NAME_EMPTY;
      if (nameTaken(value, exceptId)) return NAME_TAKEN;
      return '';
    };
  }

  /** Map a name error from main onto the field; true when it was one. */
  function showNameError(field, code) {
    if (code !== 'name-taken' && code !== 'name-empty') return false;
    field.setError(code === 'name-taken' ? NAME_TAKEN : NAME_EMPTY);
    field.control.focus();
    return true;
  }

  /* ------------------------------------------------- add / edit dialogs */

  /** The dialog shared by "Add profile" and "Edit profile". */
  function profileDialog(options) {
    var swatches = swatchPicker(options.accent);
    var glyphs = glyphPicker(options.glyph);
    var preview = kit.profileAvatar({ name: options.name, accent: options.accent, glyph: options.glyph }, 'lg');
    var nameField = null;

    function current() {
      return { name: nameField.control.value, accent: swatches.value(), glyph: glyphs.value() };
    }
    function refresh() {
      var now = current();
      glyphs.setInitial(now.name);
      kit.paintProfileAvatar(preview, { name: now.name.trim() || 'A', accent: now.accent, glyph: now.glyph }, 'lg');
    }

    return kit.dialog({
      title: options.title,
      fields: [{
        name: 'name', label: 'Name', value: options.name, placeholder: 'Work, Personal, School',
        validate: validateName(options.exceptId)
      }],
      content: el('div', { class: 'dialog-sections' }, [swatches.node, glyphs.node]),
      confirmLabel: options.confirmLabel,
      setup: function (ctl) {
        nameField = ctl.fields[0];
        nameField.control.maxLength = MAX_NAME;
        ctl.form.insertBefore(el('div', { class: 'profile-preview', 'aria-hidden': 'true' }, preview), nameField.node);
        nameField.control.addEventListener('input', refresh);
        swatches.group.addEventListener('change', refresh);
        glyphs.group.addEventListener('change', refresh);
        refresh();
      },
      onSubmit: function (values) {
        var input = { name: values.name, accent: swatches.value(), glyph: glyphs.value() };
        return Promise.resolve(options.submit(input)).then(function (result) {
          if (result && result.ok) {
            options.done(result, input);
            return true;
          }
          var code = result ? result.error : '';
          if (showNameError(nameField, code)) return false;
          kit.toast(errorText(code));
          return true;
        });
      }
    });
  }

  function addDialog() {
    if (!data || document.querySelector('dialog[open]')) return;
    if (data.profiles.length >= MAX_PROFILES) {
      kit.toast(ERRORS.limit);
      return;
    }
    profileDialog({
      title: 'Add profile',
      name: '',
      accent: firstFreeAccent('rain'),
      glyph: 'initial',
      exceptId: null,
      confirmLabel: 'Add profile',
      submit: function (input) { return profilesApi.create(input); },
      done: function (result) { kit.toast(quote(result.profile.name) + ' added'); }
    });
  }

  function editDialog(id) {
    var profile = find(id);
    if (!profile) return;
    profileDialog({
      title: 'Edit profile',
      name: profile.name,
      accent: profile.accent,
      glyph: profile.glyph,
      exceptId: id,
      confirmLabel: 'Save',
      submit: function (input) { return profilesApi.update(id, input); },
      done: function () { kit.toast('Profile updated'); }
    });
  }

  function copyLaunchOption(id) {
    kit.copyText('--profile=' + id).then(function (ok) {
      kit.toast(ok ? 'Launch option copied' : GENERIC_ERROR);
    });
  }

  /* ------------------------------------------------------------ delete */

  function deleteDialog(id) {
    var profile = find(id);
    if (!profile) return;
    var paragraphs = [];
    if (profile.windows > 0) {
      paragraphs.push(el('p', {
        class: 'dialog-message',
        text: profile.windows === 1 ? 'Its open window will close.' : 'Its ' + profile.windows + ' open windows will close.'
      }));
    }
    kit.dialog({
      title: 'Delete ' + quote(profile.name) + '?',
      message: 'This permanently removes this profile\'s bookmarks, history, saved passwords, extensions, cookies and site data from this computer. Files you downloaded stay where they are. You can\'t undo this.',
      content: paragraphs.length ? el('div', { class: 'dialog-paragraphs' }, paragraphs) : null,
      confirmLabel: 'Delete profile',
      busyLabel: 'Deleting…',
      danger: true,
      onSubmit: function () {
        // The "deleted" toast comes from the list change, so it also shows in
        // the Profiles window when this tab's own window had to close.
        return Promise.resolve(profilesApi.remove(id)).then(function (result) {
          if (!result || !result.ok) kit.toast(errorText(result && result.error));
          return true;
        });
      }
    });
  }

  /* ------------------------------------------------------------- clone */

  var CLONE_ERRORS = {
    'no-space': function () { return 'There isn\'t enough free disk space to clone this profile. Nothing was created.'; },
    'windows-open': function (name) { return 'Some windows of ' + quote(name) + ' couldn\'t be closed. Close them and try again.'; },
    'downloads-active': function (name) { return quote(name) + ' has downloads in progress. Wait for them to finish, or cancel them, then try again.'; },
    'source-changing': function (name) { return quote(name) + ' kept changing while it was being copied. Close anything still using it and try again.'; },
    'busy': function () { return 'Another profile is being cloned. Try again when it finishes.'; },
    'limit': function () { return 'You can have up to 24 profiles.'; }
  };

  function cloneErrorText(code, sourceName) {
    var make = CLONE_ERRORS[code];
    return make ? make(sourceName) : 'Something went wrong while copying. Nothing was created.';
  }

  /** "Work copy", "Work copy 2", … always within 32 characters. */
  function copyName(sourceName) {
    for (var n = 1; n < 1000; n++) {
      var suffix = n === 1 ? ' copy' : ' copy ' + n;
      var candidate = sourceName.slice(0, MAX_NAME - suffix.length).trim() + suffix;
      if (!nameTaken(candidate, null)) return candidate;
    }
    return sourceName.slice(0, MAX_NAME);
  }

  function startClone(source, request, nameField) {
    return Promise.resolve(profilesApi.clone(source.id, request)).then(function (result) {
      if (result && result.ok) return { done: true };
      var code = result ? result.error : '';
      if (code === 'has-windows') return { done: true, confirmWindows: result.windows };
      if (nameField && showNameError(nameField, code)) return { done: false };
      showFailure(cloneErrorText(code, source.name));
      return { done: true };
    });
  }

  function closeWindowsDialog(source, request, count) {
    var options = {
      title: 'Close ' + source.name + '\'s windows to clone it?',
      message: 'Nimbus needs to close the ' + (count === 1 ? 'open window' : count + ' open windows') + ' of ' + quote(source.name) +
        ' so nothing changes while it\'s being copied. You can open it again as soon as the copy is done.',
      confirmLabel: 'Close windows and clone',
      setup: function (ctl) { options.initialFocus = ctl.cancel; },
      onSubmit: function () {
        var confirmed = { name: request.name, accent: request.accent, copy: request.copy, closeWindows: true };
        return startClone(source, confirmed, null).then(function () { return true; });
      }
    };
    kit.dialog(options);
  }

  function cloneDialog(id) {
    var source = find(id);
    if (!source || job) return;
    var swatches = swatchPicker(firstFreeAccent(source.accent));
    var boxes = {};
    var group = el('div', { class: 'dialog-group', role: 'group' });
    var headingId = kit.nextId('copy-heading');
    group.setAttribute('aria-labelledby', headingId);
    group.appendChild(el('span', { class: 'choice-label', id: headingId, text: 'What to copy' }));
    COPY_OPTIONS.forEach(function (option) {
      var hintId = option.hint ? kit.nextId('copy-hint') : null;
      var input = el('input', { type: 'checkbox', name: option.id, 'aria-describedby': hintId });
      input.checked = true;
      boxes[option.id] = input;
      group.appendChild(el('label', { class: 'check' }, [
        input,
        el('span', { class: 'check-text' }, [
          el('span', { text: option.label }),
          option.hint ? el('span', { class: 'check-hint', id: hintId, text: option.hint }) : null
        ])
      ]));
    });
    group.appendChild(el('p', { class: 'dialog-note', text: 'Open tabs and the download list aren\'t copied. Some sites may ask you to sign in again.' }));

    var nameField = null;
    var followUp = null;
    kit.dialog({
      title: 'Clone ' + quote(source.name),
      fields: [{ name: 'name', label: 'Name', value: copyName(source.name), validate: validateName(null) }],
      content: el('div', { class: 'dialog-sections' }, [swatches.node, group]),
      confirmLabel: 'Clone',
      setup: function (ctl) {
        nameField = ctl.fields[0];
        nameField.control.maxLength = MAX_NAME;
      },
      onSubmit: function (values) {
        var copy = {};
        COPY_OPTIONS.forEach(function (option) { copy[option.id] = boxes[option.id].checked; });
        var request = { name: values.name, accent: swatches.value(), copy: copy };
        return startClone(source, request, nameField).then(function (outcome) {
          if (outcome.confirmWindows) followUp = { request: request, count: outcome.confirmWindows };
          return outcome.done;
        });
      }
    }).then(function () {
      // Asked only once the options dialog has closed and handed focus back.
      if (followUp) closeWindowsDialog(source, followUp.request, followUp.count);
    });
  }

  /* ---------------------------------------------------------- job card */

  function showFailure(message) {
    failure = message;
    renderJob();
  }

  function setJob(next) {
    job = next;
    renderJob();
    if (data) renderGrid();
  }

  function detailText(progress) {
    if (progress.phase === 'closing') return 'Closing windows…';
    if (progress.phase === 'preparing') return 'Getting ready…';
    if (progress.phase === 'finishing') return 'Finishing…';
    return kit.formatSize(progress.copiedBytes) + ' of ' + kit.formatSize(progress.totalBytes);
  }

  function buildJobView() {
    var view = {};
    view.title = el('span', { class: 'job-title-text' });
    view.fill = el('div', { class: 'progress-fill' });
    view.bar = el('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Clone progress', 'aria-valuemin': '0', 'aria-valuemax': '100' }, view.fill);
    view.detail = el('p', { class: 'job-detail' });
    view.cancel = el('button', { class: 'btn btn-ghost job-cancel', type: 'button', text: 'Cancel' });
    view.node = el('div', { class: 'card job-card', role: 'group', 'aria-label': 'Clone progress' }, [
      el('div', { class: 'job-title' }, [kit.icon('copy', 16), view.title]),
      view.bar,
      view.detail,
      view.cancel
    ]);
    view.cancel.addEventListener('click', function () {
      if (!job) return;
      view.cancel.disabled = true;
      Promise.resolve(profilesApi.cancelClone(job.jobId)).then(function (result) {
        if (!result || !result.ok) view.cancel.disabled = false;
      }, function () {
        view.cancel.disabled = false;
      });
    });
    return view;
  }

  function renderJob() {
    if (job) {
      if (!jobView) {
        kit.clear(jobNode);
        jobView = buildJobView();
        jobNode.appendChild(jobView.node);
      }
      jobView.title.textContent = 'Cloning ' + quote(job.sourceName) + ' to ' + quote(job.name) + '…';
      var determinate = job.totalBytes > 0 && (job.phase === 'copying' || job.phase === 'finishing');
      if (determinate) {
        var percent = Math.max(0, Math.min(100, Math.round((job.copiedBytes / job.totalBytes) * 100)));
        jobView.bar.removeAttribute('data-indeterminate');
        jobView.bar.setAttribute('aria-valuenow', String(percent));
        jobView.fill.style.width = percent + '%';
      } else {
        jobView.bar.setAttribute('data-indeterminate', 'true');
        jobView.bar.removeAttribute('aria-valuenow');
        jobView.fill.style.width = '';
      }
      jobView.detail.textContent = detailText(job);
      jobView.cancel.hidden = job.phase === 'finishing';
      return;
    }
    jobView = null;
    kit.clear(jobNode);
    if (failure) {
      var dismiss = el('button', { class: 'btn btn-ghost', type: 'button', text: 'Dismiss' });
      dismiss.addEventListener('click', function () {
        failure = null;
        renderJob();
        var fallback = isPicker ? $('add-profile-picker') : $('add-profile');
        if (fallback) fallback.focus();
      });
      jobNode.appendChild(el('div', { class: 'job-error', role: 'group', 'aria-label': 'Clone failed' }, [
        kit.icon('alert', 16),
        el('span', { class: 'job-error-text', text: failure }),
        dismiss
      ]));
    }
  }

  /** A progress event from main (`quiet`: taken from list(), no toasts). */
  function applyProgress(progress, quiet) {
    if (!progress || typeof progress !== 'object') return;
    if (progress.phase === 'done' || progress.phase === 'failed' || progress.phase === 'cancelled') {
      var hadFocus = !!jobView && jobView.node.contains(document.activeElement);
      setJob(null);
      if (hadFocus) {
        var fallback = isPicker ? $('add-profile-picker') : $('add-profile');
        if (fallback) fallback.focus();
      }
      if (quiet) return;
      if (progress.phase === 'done') {
        var created = progress.profile;
        kit.toast(quote(progress.name) + ' is ready', {
          duration: 8000,
          action: created ? { label: 'Open', run: function () { openProfile(created.id); } } : null
        });
      } else if (progress.phase === 'cancelled') {
        kit.toast('Cloning cancelled. Nothing was created.');
      } else {
        kit.toast(cloneErrorText(progress.error, progress.sourceName));
        showFailure(cloneErrorText(progress.error, progress.sourceName));
      }
      return;
    }
    failure = null;
    setJob(progress);
  }

  /* --------------------------------------------------- import from Chrome */

  var importApi = (api && api.chromeImport) ? api.chromeImport : null;
  var importNode = null;      // container for progress / report, inserted after #job
  var importJob = null;       // latest progress payload from main

  var IMPORT_ERRORS = {
    'chrome-open': 'Close Chrome and try again.',
    'limit': 'You already have 24 profiles, so this one was skipped.',
    'no-sqlite': 'This build of Nimbus can\u2019t read Chrome\u2019s databases.',
    'not-found': 'That Chrome profile is no longer available.',
    'invalid': 'Something went wrong. Nothing was created for this profile.',
    'io': 'Something went wrong. Nothing was created for this profile.'
  };

  function importArea() {
    if (!importNode) {
      importNode = el('div', { id: 'import-area' });
      if (jobNode.parentNode) jobNode.parentNode.insertBefore(importNode, jobNode.nextSibling);
    }
    return importNode;
  }

  function plural(n, one, many) {
    return n + ' ' + (n === 1 ? one : (many || one + 's'));
  }

  /** The dialog that detects Chrome and lets the user pick profiles and data. */
  function importDialog() {
    if (!importApi || document.querySelector('dialog[open]')) return;
    if (data && data.profiles.length >= MAX_PROFILES) {
      kit.toast(ERRORS.limit);
      return;
    }
    Promise.resolve(importApi.detect()).then(function (result) {
      showImportDialog(result && result.installs ? result : { installs: [], support: null });
    }, function () {
      kit.toast(GENERIC_ERROR);
    });
  }

  function showImportDialog(detection) {
    var support = detection.support || {};
    var entries = [];     // { token, label, open }
    var anyOpen = false;
    detection.installs.forEach(function (install) {
      if (install.open) anyOpen = true;
      install.profiles.forEach(function (profile) {
        entries.push({ token: profile.token, label: profile.chromeName + '  ·  ' + install.browser, open: install.open });
      });
    });

    var listGroup = el('div', { class: 'dialog-group import-profiles', role: 'group' });
    var catBoxes = {};
    var checkboxes = {};

    function renderList() {
      kit.clear(listGroup);
      var headingId = kit.nextId('import-heading');
      listGroup.setAttribute('aria-labelledby', headingId);
      listGroup.appendChild(el('span', { class: 'choice-label', id: headingId, text: 'Chrome profiles to import' }));
      if (!entries.length) {
        listGroup.appendChild(el('p', { class: 'dialog-note', text: 'No Chrome profiles were found automatically. Use \u201CChoose a folder\u2026\u201D to point at a Chrome \u201CUser Data\u201D folder or a single profile folder.' }));
        return;
      }
      entries.forEach(function (entry) {
        var input = checkboxes[entry.token] || el('input', { type: 'checkbox', name: entry.token });
        if (!checkboxes[entry.token]) input.checked = true;
        checkboxes[entry.token] = input;
        listGroup.appendChild(el('label', { class: 'check' }, [
          input,
          el('span', { class: 'check-text' }, [
            el('span', { text: entry.label }),
            entry.open ? el('span', { class: 'check-hint import-warn', text: 'This browser looks like it is open. Close it before importing.' }) : null
          ])
        ]));
      });
    }

    var catGroup = el('div', { class: 'dialog-group', role: 'group' });
    (function buildCats() {
      var headingId = kit.nextId('import-cats');
      catGroup.setAttribute('aria-labelledby', headingId);
      catGroup.appendChild(el('span', { class: 'choice-label', id: headingId, text: 'What to bring across' }));
      [
        { id: 'bookmarks', label: 'Bookmarks' },
        { id: 'history', label: 'Browsing history' },
        { id: 'passwords', label: 'Saved passwords', hint: 'Only where Nimbus can decrypt them on this computer.' },
        { id: 'cookies', label: 'Cookies and sessions', hint: 'Keeps you signed in where possible. Many sites will still ask you to sign in again.' },
        { id: 'settings', label: 'Search engine and homepage' },
        { id: 'extensions', label: 'List extensions', hint: 'Nimbus can\u2019t install Chrome Web Store extensions; it only reports which you had.' }
      ].forEach(function (cat) {
        var hintId = cat.hint ? kit.nextId('import-hint') : null;
        var input = el('input', { type: 'checkbox', name: cat.id, 'aria-describedby': hintId });
        input.checked = true;
        catBoxes[cat.id] = input;
        catGroup.appendChild(el('label', { class: 'check' }, [
          input,
          el('span', { class: 'check-text' }, [
            el('span', { text: cat.label }),
            cat.hint ? el('span', { class: 'check-hint', id: hintId, text: cat.hint }) : null
          ])
        ]));
      });
    })();

    var chooseBtn = el('button', { class: 'btn btn-ghost import-choose', type: 'button' }, [kit.icon('folder', 16), el('span', { text: 'Choose a folder\u2026' })]);
    chooseBtn.addEventListener('click', function () {
      chooseBtn.disabled = true;
      Promise.resolve(importApi.chooseFolder()).then(function (result) {
        chooseBtn.disabled = false;
        if (!result || !result.ok) {
          if (result && result.error === 'not-chrome') kit.toast('That folder doesn\u2019t look like a Chrome profile folder.');
          return;
        }
        (result.install.profiles || []).forEach(function (profile) {
          if (entries.some(function (e) { return e.token === profile.token; })) return;
          entries.push({ token: profile.token, label: profile.chromeName + '  ·  ' + result.install.browser, open: result.install.open });
        });
        renderList();
      }, function () {
        chooseBtn.disabled = false;
        kit.toast(GENERIC_ERROR);
      });
    });

    renderList();

    var caveat = el('p', { class: 'dialog-note', text: (support.note ? support.note + ' ' : '') + 'Chrome must be closed. Sites that tie a sign-in to a device will still ask you to sign in again.' });

    kit.dialog({
      title: 'Import from Chrome',
      message: 'Each Chrome profile you pick becomes a new Nimbus profile. Nothing in Chrome is changed.',
      content: el('div', { class: 'dialog-sections' }, [listGroup, chooseBtn, catGroup, caveat]),
      confirmLabel: 'Import',
      onSubmit: function () {
        var tokens = entries.filter(function (e) { return checkboxes[e.token] && checkboxes[e.token].checked; }).map(function (e) { return e.token; });
        if (!tokens.length) {
          kit.toast('Pick at least one Chrome profile to import.');
          return false;
        }
        var categories = {};
        Object.keys(catBoxes).forEach(function (id) { categories[id] = catBoxes[id].checked; });
        return Promise.resolve(importApi.start({ tokens: tokens, categories: categories })).then(function (result) {
          if (result && result.ok) return true;
          kit.toast(result && result.error === 'busy' ? 'Another import or clone is already running.' : GENERIC_ERROR);
          return result && result.error === 'busy' ? true : false;
        });
      }
    });
  }

  function categoryLine(label, text) {
    return el('li', {}, [el('span', { class: 'import-cat', text: label + ': ' }), el('span', { text: text })]);
  }

  /** One profile's result block in the report. */
  function reportBlock(report) {
    var lines = [];
    if (report.status === 'done') {
      lines.push(categoryLine('Bookmarks', String(report.bookmarks.imported)));
      lines.push(categoryLine('History', plural(report.history.imported, 'page')));
      var pw = report.passwords;
      var pwText = plural(pw.imported, 'password');
      if (pw.duplicates) pwText += ', ' + pw.duplicates + ' already saved';
      if (pw.encrypted) pwText += ', ' + pw.encrypted + ' couldn\u2019t be decrypted';
      if (pw.storageOff) pwText += ' (password storage is off in this profile)';
      lines.push(categoryLine('Passwords', pwText));
      var ck = report.cookies;
      var ckText = plural(ck.imported, 'cookie');
      if (ck.appBound) ckText += ', ' + ck.appBound + ' App-Bound (skipped)';
      if (ck.expired) ckText += ', ' + ck.expired + ' expired';
      if (ck.noKey) ckText += ', ' + ck.noKey + ' needed a key Nimbus doesn\u2019t have';
      if (ck.failed) ckText += ', ' + ck.failed + ' failed';
      lines.push(categoryLine('Cookies', ckText));
      var setBits = [];
      if (report.settings.searchEngine) setBits.push('search engine');
      if (report.settings.homepage) setBits.push('homepage');
      lines.push(categoryLine('Settings', setBits.length ? setBits.join(' and ') + ' applied' : 'nothing to map'));
      var ex = report.extensions;
      var exText = (ex.reAddable.length + ex.webStore.length) === 0 ? 'none'
        : ex.webStore.length + ' can\u2019t be auto-installed (Web Store)' + (ex.reAddable.length ? ', ' + ex.reAddable.length + ' could be re-added as unpacked folders' : '');
      lines.push(categoryLine('Extensions', exText));
    }
    var statusText = report.status === 'done' ? 'Imported as \u201C' + report.newName + '\u201D'
      : report.status === 'skipped' ? 'Skipped — ' + (IMPORT_ERRORS[report.error] || 'not imported')
      : report.status === 'cancelled' ? 'Cancelled'
      : (IMPORT_ERRORS[report.error] || 'Couldn\u2019t be imported');
    return el('div', { class: 'import-report-item', 'data-status': report.status }, [
      el('div', { class: 'import-report-head' }, [
        kit.icon(report.status === 'done' ? 'check' : (report.status === 'failed' ? 'alert' : 'profile'), 16),
        el('span', { class: 'import-report-name', text: report.chromeName }),
        el('span', { class: 'import-report-status', text: statusText })
      ]),
      lines.length ? el('ul', { class: 'import-report-lines' }, lines) : null
    ]);
  }

  function renderImport() {
    var area = importArea();
    kit.clear(area);
    if (!importJob) return;
    var running = importJob.phase !== 'done' && importJob.phase !== 'cancelled';
    if (running) {
      var cancel = el('button', { class: 'btn btn-ghost job-cancel', type: 'button', text: 'Cancel' });
      cancel.addEventListener('click', function () {
        cancel.disabled = true;
        Promise.resolve(importApi.cancel(importJob.jobId)).then(function (r) { if (!r || !r.ok) cancel.disabled = false; }, function () { cancel.disabled = false; });
      });
      var fill = el('div', { class: 'progress-fill' });
      area.appendChild(el('div', { class: 'card job-card import-card', role: 'group', 'aria-label': 'Chrome import progress' }, [
        el('div', { class: 'job-title' }, [kit.icon('download', 16), el('span', { class: 'job-title-text', text: 'Importing from Chrome\u2026' + (importJob.currentName ? ' (' + importJob.currentName + ')' : '') })]),
        el('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Import progress', 'data-indeterminate': 'true' }, fill),
        el('p', { class: 'job-detail', text: plural(importJob.done, 'profile') + ' of ' + importJob.total }),
        cancel
      ]));
      return;
    }
    // Final report.
    var dismiss = el('button', { class: 'btn btn-secondary', type: 'button', text: 'Done' });
    dismiss.addEventListener('click', function () {
      importJob = null;
      renderImport();
      var fallback = $('import-chrome') || $('add-profile');
      if (fallback) fallback.focus();
    });
    var items = (importJob.reports || []).map(reportBlock);
    var imported = (importJob.reports || []).filter(function (r) { return r.status === 'done'; }).length;
    var heading = importJob.phase === 'cancelled' ? 'Import cancelled'
      : imported === 0 ? 'Nothing was imported'
      : 'Imported ' + plural(imported, 'profile');
    area.appendChild(el('section', { class: 'card import-report', role: 'group', 'aria-label': 'Chrome import report' }, [
      el('div', { class: 'import-report-top' }, [
        el('h2', { class: 'import-report-title', text: heading }),
        dismiss
      ]),
      el('div', { class: 'import-report-body' }, items),
      el('p', { class: 'import-report-foot', text: 'Open an imported profile from its card. Google, banks and sites with device-bound sign-ins may still ask you to sign in again.' })
    ]));
  }

  function applyImportProgress(progress) {
    if (!progress || typeof progress !== 'object') return;
    importJob = progress;
    renderImport();
    if (progress.phase === 'done' || progress.phase === 'cancelled') {
      var imported = (progress.reports || []).filter(function (r) { return r.status === 'done'; }).length;
      if (progress.phase === 'cancelled') kit.toast('Import cancelled.');
      else if (imported > 0) kit.toast(plural(imported, 'profile') + ' imported from Chrome');
    }
  }

  /* -------------------------------------------------------------- start */

  function openFromHash() {
    if (location.hash !== '#new') return;
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch (err) {
      /* the hash stays; the dialog still opens once */
    }
    addDialog();
  }

  function load() {
    return Promise.resolve(profilesApi.list()).then(function (list) {
      applyList(list);
      openFromHash();
    }, function () {
      kit.clear(stateNode);
      stateNode.appendChild(kit.errorState('Couldn\'t load your profiles', load));
    });
  }

  // One of the two headers (and, in the Profiles window, the sidebar) is unused.
  var unused = isPicker ? [$('sidebar'), $('page-header')] : [$('picker-header'), $('picker-add')];
  unused.forEach(function (node) {
    if (node && node.parentNode) node.parentNode.removeChild(node);
  });
  if (isPicker) document.documentElement.setAttribute('data-mode', 'picker');

  if (!profilesApi) {
    stateNode.appendChild(kit.errorState('Profiles aren\'t available here'));
    return;
  }

  var addButton = isPicker ? $('add-profile-picker') : $('add-profile');
  addButton.addEventListener('click', addDialog);
  var importButton = $('import-chrome');
  if (importButton) {
    if (importApi && !isPicker) importButton.addEventListener('click', importDialog);
    else if (importButton.parentNode) importButton.parentNode.removeChild(importButton);
  }
  askSwitch.addEventListener('click', function () {
    if (askSwitch.disabled) return;
    var next = askSwitch.getAttribute('aria-checked') !== 'true';
    askSwitch.setAttribute('aria-checked', String(next));
    Promise.resolve(profilesApi.setAskAtStartup(next)).then(function (result) {
      if (!result || !result.ok) throw new Error('rejected');
      askSwitch.setAttribute('aria-checked', String(!!result.askAtStartup));
    }).catch(function () {
      askSwitch.setAttribute('aria-checked', String(!next));
      kit.toast(GENERIC_ERROR);
    });
  });

  profilesApi.onChange(applyList);
  profilesApi.onCloneProgress(function (progress) { applyProgress(progress, false); });
  if (importApi && !isPicker) {
    importApi.onProgress(applyImportProgress);
    // Recover a job that was already running when this page opened.
    Promise.resolve(importApi.current()).then(function (job) { if (job) applyImportProgress(job); }, function () {});
  }
  window.addEventListener('hashchange', openFromHash);
  load();
})();
