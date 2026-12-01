/* Nimbus settings page (nimbus://settings/) — DESIGN_SPEC 9.7 */
(function () {
  'use strict';

  var kit = window.PageKit;
  var api = kit.api;
  var el = kit.el;

  var SECTIONS = ['appearance', 'search', 'startup', 'downloads', 'passwords', 'privacy', 'about'];
  var RADIO_KEYS = ['theme', 'accent', 'density', 'startup'];

  var $ = function (id) { return document.getElementById(id); };
  var engineSelect = $('search-engine');
  var startupField = $('startup-url-field');
  var pathNode = $('download-path');
  var changePath = $('change-download-path');
  var engineSignature = null;

  if (kit.isPrivate) $('private-banner').hidden = false;

  function current() {
    return kit.settings || {};
  }

  function save(patch) {
    return kit.updateSettings(patch);
  }

  /* ----------------------------------------------------------- URL fields */

  function urlField(inputId, errorId, key) {
    var input = $(inputId);
    var error = $(errorId);
    var describedBy = input.getAttribute('aria-describedby') || '';

    function setInvalid(on) {
      error.hidden = !on;
      if (on) {
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute('aria-describedby', (describedBy + ' ' + errorId).trim());
      } else {
        input.removeAttribute('aria-invalid');
        if (describedBy) input.setAttribute('aria-describedby', describedBy);
        else input.removeAttribute('aria-describedby');
      }
    }

    function commit() {
      var raw = input.value.trim();
      var stored = current()[key] || '';
      if (raw === stored) {
        input.value = stored;
        setInvalid(false);
        return;
      }
      if (!raw) {
        setInvalid(false);
        input.value = '';
        var empty = {};
        empty[key] = '';
        save(empty);
        return;
      }
      var resolved = kit.resolveInput(raw);
      if (!resolved || resolved.kind !== 'url') {
        setInvalid(true);
        return;
      }
      setInvalid(false);
      input.value = resolved.url;
      var patch = {};
      patch[key] = resolved.url;
      save(patch);
    }

    input.addEventListener('blur', commit);
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        commit();
      } else if (event.key === 'Escape' && input.value !== (current()[key] || '')) {
        event.preventDefault();
        input.value = current()[key] || '';
        setInvalid(false);
      }
    });
    input.addEventListener('input', function () { setInvalid(false); });

    return {
      paint: function (settings) {
        // Never overwrite what someone is typing, or a value waiting to be corrected.
        if (document.activeElement === input || input.getAttribute('aria-invalid') === 'true') return;
        var value = settings[key] || '';
        if (input.value !== value) input.value = value;
      }
    };
  }

  var startupUrl = urlField('startup-url', 'startup-url-error', 'startupUrl');
  var homeUrl = urlField('home-url', 'home-url-error', 'homeUrl');

  /* ---------------------------------------------------------------- paint */

  function paintEngines(settings) {
    var engines = (Array.isArray(settings.searchEngines) ? settings.searchEngines : []).filter(function (engine) {
      return engine && typeof engine.id === 'string';
    });
    var signature = engines.map(function (engine) { return engine.id + '\u0000' + engine.name; }).join('\u0001');
    if (signature !== engineSignature) {
      engineSignature = signature;
      kit.clear(engineSelect);
      engines.forEach(function (engine) {
        engineSelect.appendChild(el('option', { value: engine.id, text: engine.name || engine.id }));
      });
    }
    engineSelect.disabled = engines.length === 0;
    if (engineSelect.value !== settings.searchEngine) engineSelect.value = settings.searchEngine;
  }

  /* ------------------------------------------------------------ passwords */

  // Whether passwords can be stored here at all (features spec F3.3, F3.11).
  var passwordStorage = (api.bootstrap && api.bootstrap.passwordStorage) || { protection: 'os', canStore: true };
  var offerSave = $('offer-save');
  var offerSaveDesc = $('offer-save-desc');

  function paintPasswords(settings) {
    var canStore = passwordStorage.canStore !== false;
    offerSave.disabled = !canStore;
    // Off and disabled whatever is stored: nothing can be saved securely here.
    offerSave.setAttribute('aria-checked', String(canStore && !!settings.offerToSavePasswords));
    offerSaveDesc.textContent = canStore
      ? 'Nimbus asks before saving. Never in private windows.'
      : 'Turned off because passwords can\'t be stored securely on this computer.';
  }

  function refreshPasswordStorage() {
    if (typeof api.passwordStatus !== 'function') return;
    Promise.resolve(api.passwordStatus()).then(function (status) {
      if (!status) return;
      passwordStorage = { protection: status.protection, canStore: status.canStore };
      paintPasswords(current());
    }, function () {});
  }

  $('manage-passwords').addEventListener('click', function () {
    api.openUrl('nimbus://passwords/');
  });

  function paint(settings) {
    if (!settings) return;

    RADIO_KEYS.forEach(function (key) {
      var radios = document.querySelectorAll('input[type="radio"][name="' + key + '"]');
      for (var i = 0; i < radios.length; i++) radios[i].checked = radios[i].value === settings[key];
    });

    var switches = document.querySelectorAll('.switch[data-setting]');
    for (var j = 0; j < switches.length; j++) {
      switches[j].setAttribute('aria-checked', String(!!settings[switches[j].getAttribute('data-setting')]));
    }

    paintPasswords(settings);
    paintEngines(settings);

    startupField.hidden = settings.startup !== 'page';
    startupUrl.paint(settings);
    homeUrl.paint(settings);

    var path = settings.downloadPath || '';
    pathNode.textContent = kit.middleTruncate(path, 56);
    pathNode.title = path;
  }

  /* ------------------------------------------------------------- controls */

  RADIO_KEYS.forEach(function (key) {
    var radios = document.querySelectorAll('input[type="radio"][name="' + key + '"]');
    for (var i = 0; i < radios.length; i++) {
      radios[i].addEventListener('change', function (event) {
        if (!event.target.checked) return;
        var patch = {};
        patch[key] = event.target.value;
        save(patch);
      });
    }
  });

  (function () {
    var switches = document.querySelectorAll('.switch[data-setting]');
    for (var i = 0; i < switches.length; i++) {
      switches[i].addEventListener('click', function (event) {
        var button = event.currentTarget;
        var patch = {};
        patch[button.getAttribute('data-setting')] = button.getAttribute('aria-checked') !== 'true';
        save(patch);
      });
    }
  })();

  engineSelect.addEventListener('change', function () {
    if (engineSelect.value) save({ searchEngine: engineSelect.value });
  });

  changePath.addEventListener('click', function () {
    if (changePath.disabled) return;
    changePath.disabled = true;
    Promise.resolve()
      .then(function () { return api.chooseDownloadFolder(); })
      .then(function (path) {
        if (typeof path === 'string' && path) return save({ downloadPath: path });
        return null;
      }, function () {
        kit.toast('Couldn\'t open the folder picker');
      })
      .then(function () {
        changePath.disabled = false;
        changePath.focus();
      });
  });

  $('clear-data').addEventListener('click', function () {
    kit.clearDataDialog();
  });

  /* ----------------------------------------------------------------- about */

  Promise.resolve()
    .then(function () { return api.appInfo(); })
    .then(function (info) {
      if (!info) return;
      if (info.version) $('about-version').textContent = 'Version ' + info.version;
      var parts = [];
      if (info.electron) parts.push('Electron ' + info.electron);
      if (info.chrome) parts.push('Chromium ' + String(info.chrome).split('.')[0]);
      $('about-engine').textContent = parts.join(' · ');
    })
    .catch(function () {
      $('about-version').textContent = '';
    });

  /* --------------------------------------------------------------- updates */

  // The state belongs to the application, not to the profile: every
  // Settings page of every profile shows the same thing.
  (function () {
    var updates = api.updates;
    var card = $('updates');
    if (!updates || typeof updates.status !== 'function') return;

    var statusIcon = $('update-status-icon');
    var statusText = $('update-status-text');
    var bar = $('update-progress');
    var fill = $('update-progress-fill');
    var note = $('update-note');
    var link = $('update-link');
    var action = $('update-action');
    var auto = $('update-auto');
    var linkUrl = '';
    var shown = null;
    var iconShown = '';

    function setIcon(name, tone) {
      var key = name + '/' + (tone || '');
      if (key === iconShown) return;
      iconShown = key;
      kit.clear(statusIcon);
      statusIcon.hidden = !name;
      if (!name) return;
      var node = kit.icon(name, 14, name === 'spinner' ? 'spinner' : '');
      if (name === 'spinner') node.setAttribute('data-motion', 'essential');
      statusIcon.appendChild(node);
      if (tone) statusIcon.setAttribute('data-tone', tone);
      else statusIcon.removeAttribute('data-tone');
    }

    function lastChecked(time) {
      if (!time) return 'Not checked yet.';
      var day = kit.startOfDay(Date.now()) === kit.startOfDay(time) ? 'today' : 'on ' + kit.formatDayMonth(time);
      return 'Last checked ' + day + ' at ' + kit.formatClock(time) + '.';
    }

    function setLink(text, url) {
      linkUrl = url || '';
      link.hidden = !linkUrl;
      link.textContent = text || '';
    }

    function paintUpdates(status) {
      if (!status) return;
      shown = status;
      card.hidden = false;
      var state = status.state;
      var version = status.version || '';
      var percent = null;
      var label = 'Check for updates';
      var primary = false;
      var busy = false;
      var text = '';
      var extra = '';
      setLink('', '');

      if (state === 'off') {
        setIcon('info');
        text = 'Updates are off because this copy of Nimbus runs from its source code.';
      } else if (state === 'checking') {
        setIcon('spinner');
        text = 'Checking for updates\u2026';
        busy = true;
      } else if (state === 'downloading') {
        var progress = status.progress || { received: 0, total: 0 };
        percent = progress.total > 0 ? Math.min(100, Math.floor((progress.received / progress.total) * 100)) : 0;
        setIcon('download');
        text = 'Downloading version ' + version + '\u2026 ' + percent + '%';
        busy = true;
      } else if (state === 'ready') {
        setIcon('check', 'accent');
        text = 'Version ' + version + ' is ready. Restart Nimbus to finish updating; your tabs will come back.';
        label = 'Restart to update';
        primary = true;
        setLink('What\u2019s new in ' + version, status.releaseUrl);
      } else if (state === 'up-to-date') {
        setIcon('check', 'accent');
        text = 'Nimbus is up to date. ' + lastChecked(status.lastCheck);
      } else if (state === 'failed') {
        setIcon('alert', 'warning');
        text = (status.error && status.error.message) || 'Couldn\u2019t check for updates.';
        label = 'Try again';
      } else if (state === 'full-download') {
        setIcon('info');
        text = 'Version ' + version + ' is available, but it needs a new copy of Nimbus and can\u2019t be installed from here.';
        setLink('Open the download page', status.releaseUrl);
      } else if (state === 'bad-update') {
        setIcon('alert', 'warning');
        text = 'Version ' + version + ' didn\u2019t start properly on this computer, so Nimbus keeps using ' + status.currentVersion + '. It will try again with the next version.';
        setLink('Open the download page', status.releaseUrl);
      } else {
        setIcon('');
        text = lastChecked(status.lastCheck);
      }

      if (status.rolledBack && state !== 'bad-update' && state !== 'off') {
        extra = 'Version ' + status.rolledBack.version + ' didn\u2019t start properly, so Nimbus went back to ' + status.currentVersion + '.';
      }

      statusText.textContent = text;
      note.hidden = !extra;
      note.textContent = extra;
      bar.hidden = percent === null;
      if (percent !== null) {
        fill.style.width = percent + '%';
        bar.setAttribute('aria-valuenow', String(percent));
      }
      action.textContent = label;
      action.className = 'btn ' + (primary ? 'btn-primary' : 'btn-secondary');
      action.disabled = busy || state === 'off';
      action.setAttribute('data-action', state === 'ready' ? 'restart' : 'check');
      auto.disabled = state === 'off';
      auto.setAttribute('aria-checked', String(!!status.auto));

      if (status.currentVersion) {
        $('about-version').textContent = 'Version ' + status.currentVersion;
      }
    }

    action.addEventListener('click', function () {
      if (action.disabled) return;
      var call = action.getAttribute('data-action') === 'restart' ? updates.restart : updates.check;
      Promise.resolve().then(function () { return call(); }).then(function (result) {
        if (result && typeof result === 'object') paintUpdates(result);
      }, function () {
        kit.toast('Couldn\u2019t reach the updater');
      });
    });
    auto.addEventListener('click', function () {
      if (auto.disabled) return;
      var on = auto.getAttribute('aria-checked') !== 'true';
      Promise.resolve().then(function () { return updates.setAuto(on); }).then(paintUpdates, function () {});
    });
    link.addEventListener('click', function () {
      if (linkUrl) api.openUrl(linkUrl, { newTab: true });
    });

    try {
      updates.onChange(paintUpdates);
    } catch (err) {
      /* the first status still paints */
    }
    Promise.resolve().then(function () { return updates.status(); }).then(paintUpdates, function () {});
  })();

  /* -------------------------------------------- sections: spy + deep links */

  var subnav = $('subnav');
  var header = document.querySelector('.page-header');
  var spyQueued = false;
  var pinned = null;       // section just navigated to; holds until the person scrolls

  function markCurrent(id) {
    var links = subnav.querySelectorAll('.subnav-item');
    for (var i = 0; i < links.length; i++) {
      if (links[i].getAttribute('href') === '#' + id) links[i].setAttribute('aria-current', 'true');
      else links[i].removeAttribute('aria-current');
    }
  }

  function spy() {
    spyQueued = false;
    var line = header.getBoundingClientRect().bottom + 24;
    var currentId = SECTIONS[0];
    SECTIONS.forEach(function (id) {
      if ($(id).getBoundingClientRect().top <= line) currentId = id;
    });
    var scroller = document.scrollingElement || document.documentElement;
    if (scroller.scrollHeight > window.innerHeight && window.innerHeight + scroller.scrollTop >= scroller.scrollHeight - 2) {
      currentId = SECTIONS[SECTIONS.length - 1];
    }
    markCurrent(pinned || currentId);
  }

  function unpin() {
    if (!pinned) return;
    pinned = null;
    queueSpy();
  }

  function queueSpy() {
    if (spyQueued) return;
    spyQueued = true;
    window.requestAnimationFrame(spy);
  }

  function goTo(id, smooth) {
    if (SECTIONS.indexOf(id) === -1) return false;
    var section = $(id);
    pinned = id;
    section.scrollIntoView({ behavior: smooth && !kit.reducedMotion() ? 'smooth' : 'auto', block: 'start' });
    var heading = section.querySelector('h2');
    if (heading) heading.focus({ preventScroll: true });
    queueSpy();
    return true;
  }

  function fromHash(smooth) {
    var id = decodeURIComponent(String(window.location.hash || '').replace(/^#/, ''));
    if (id) goTo(id, smooth);
  }

  subnav.addEventListener('click', function (event) {
    var link = event.target.closest ? event.target.closest('.subnav-item') : null;
    if (!link || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
    var id = link.getAttribute('href').slice(1);
    if (window.location.hash === '#' + id) {
      // Same section again: no hashchange fires, so move there ourselves.
      event.preventDefault();
      goTo(id, true);
    }
  });

  window.addEventListener('hashchange', function () { fromHash(true); });
  window.addEventListener('scroll', queueSpy, { passive: true });
  window.addEventListener('resize', queueSpy);
  window.addEventListener('wheel', unpin, { passive: true });
  window.addEventListener('touchmove', unpin, { passive: true });
  window.addEventListener('pointerdown', unpin, { passive: true });
  window.addEventListener('keydown', function (event) {
    if (/^(Arrow(Up|Down)|Page(Up|Down)|Home|End| )$/.test(event.key)) unpin();
  });

  /* ----------------------------------------------------------------- boot */

  paint(current());
  kit.onSettings(paint);
  // The opt-in on the Passwords page changes what "Offer to save" can do.
  kit.onSettings(refreshPasswordStorage);
  refreshPasswordStorage();
  kit.settingsReady.then(function (settings) {
    paint(settings || current());
    fromHash(false);
    queueSpy();
  });
})();
