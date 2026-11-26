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
