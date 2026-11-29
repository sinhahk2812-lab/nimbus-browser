'use strict';

/**
 * Per-session setup: nimbus:// protocol, permission handlers, downloads,
 * request filtering (internal-page isolation, Do Not Track, third-party
 * cookie blocking) and a browser-like user agent.
 *
 * Request filtering comes in two forms, because Electron never calls an
 * extension's chrome.webRequest listeners in a session whose `webRequest`
 * the application listens on:
 *
 *   filters  Electron's `session.webRequest` (installRequestFilters). Used by
 *            the sessions that load no extensions: private windows and the
 *            browser UI's own. Extensions see no requests there.
 *   guard    Nimbus's own extension does the header work (guard.js) and the
 *            nimbus:// handler checks who is asking. Used by the session of
 *            a profile's normal windows, so that the profile's extensions
 *            see and block requests too.
 *
 * A profile session changes from the guard to the filters, never back
 * within a run, when the guard cannot do the whole job:
 *   - "Do Not Track" is on. An extension cannot see the requests other
 *     extensions make themselves, so the guard could not add the header to
 *     those; the filters can.
 *   - the guard did not start, or stopped.
 * Pages that are open at that moment keep going through the guard (their
 * requests were routed when they loaded); everything loaded later goes
 * through the filters.
 */

const { session, app } = require('electron');
const urls = require('./urls');
const nimbusProtocol = require('./protocol');
const guard = require('./guard');

// Chromium needs a moment between unloading an extension and loading it again.
const GUARD_RESTART_MS = 300;

function create(ctx) {
  /**
   * @type {WeakMap<Electron.Session, {isPrivate: boolean, partition: string, profileId: string|null,
   *   filtering: 'filters'|'guard'|'starting', reason: null|'dnt'|'unavailable', guard: object|null, ready: Promise<void>}>}
   */
  const known = new WeakMap();
  /** Sessions whose requests the guard filters, or did when their open pages loaded. */
  const guarded = new Set();
  let guardDir = null;
  let watchingContents = false;

  function cleanUserAgent(ua) {
    return String(ua || '')
      .replace(/\s(?:Electron|nimbus-browser|Nimbus)\/\S+/gi, '')
      .trim();
  }

  function topUrlOf(details) {
    try {
      if (details.frame && details.frame.top && details.frame.top.url) return details.frame.top.url;
    } catch (err) {
      // The frame was destroyed while the request was in flight.
    }
    try {
      if (details.webContents && !details.webContents.isDestroyed()) return details.webContents.getURL();
    } catch (err) {
      // Same as above.
    }
    return '';
  }

  function isThirdPartyRequest(details) {
    if (details.resourceType === 'mainFrame') return false;
    return urls.isThirdParty(details.url, topUrlOf(details));
  }

  /** May this request for a nimbus:// resource proceed? */
  function internalRequestAllowed(details) {
    if (details.resourceType === 'mainFrame') return true;
    if (typeof details.initiatorOrigin === 'string' && urls.isInternalUrl(details.initiatorOrigin)) return true;
    let frameUrl = '';
    try {
      frameUrl = details.frame ? details.frame.url : '';
    } catch (err) {
      frameUrl = '';
    }
    if (details.resourceType === 'subFrame') {
      // An iframe: only internal pages may embed internal pages.
      let parentUrl = '';
      try {
        parentUrl = details.frame && details.frame.parent ? details.frame.parent.url : '';
      } catch (err) {
        parentUrl = '';
      }
      return urls.isInternalUrl(parentUrl);
    }
    if (urls.isInternalUrl(frameUrl)) return true;
    // The browser UI itself may show internal images (favicons of internal pages).
    return !!(details.webContents && ctx.windows.byChromeContents(details.webContents));
  }

  /**
   * The same rule for a session without request filters, asked by the
   * nimbus:// handler: only an internal page, or the browser itself (a tab
   * opened or reloaded from the browser UI), gets an answer. Web pages,
   * extension pages and sandboxed frames do not, whatever they load it as.
   */
  function internalInitiatorAllowed(request) {
    const initiator = request.initiatorOrigin;
    return typeof initiator !== 'string' || urls.isInternalUrl(initiator + '/');
  }

  function deleteHeader(headers, name) {
    const wanted = name.toLowerCase();
    let found = false;
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === wanted) {
        delete headers[key];
        found = true;
      }
    }
    return found;
  }

  /**
   * Settings of the profile a session belongs to. The default session serves
   * the browser UI of several profiles (its own files only; site icons are
   * fetched by main through the tab sessions, see favicons.js): it has none.
   */
  function settingsOf(info) {
    const runtime = info.profileId ? ctx.profiles.runtime(info.profileId) : null;
    return runtime && !runtime.dead ? runtime.store.settings.raw() : null;
  }

  function installRequestFilters(ses, info) {
    if (info.filtersInstalled) return;
    info.filtersInstalled = true;
    ses.webRequest.onBeforeRequest((details, callback) => {
      if (urls.isInternalUrl(details.url) && !internalRequestAllowed(details)) {
        callback({ cancel: true });
        return;
      }
      callback({});
    });

    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const settings = settingsOf(info);
      if (!settings || (!settings.doNotTrack && !settings.blockThirdPartyCookies)) {
        callback({});
        return;
      }
      if (!/^(https?|wss?):/i.test(details.url)) {
        callback({});
        return;
      }
      const requestHeaders = Object.assign({}, details.requestHeaders);
      let changed = false;
      if (settings.doNotTrack) {
        requestHeaders.DNT = '1';
        requestHeaders['Sec-GPC'] = '1';
        changed = true;
      }
      if (settings.blockThirdPartyCookies && isThirdPartyRequest(details)) {
        if (deleteHeader(requestHeaders, 'cookie')) changed = true;
      }
      callback(changed ? { requestHeaders } : {});
    });

    ses.webRequest.onHeadersReceived((details, callback) => {
      const settings = settingsOf(info);
      if (!settings || !settings.blockThirdPartyCookies || !details.responseHeaders || !isThirdPartyRequest(details)) {
        callback({});
        return;
      }
      const responseHeaders = Object.assign({}, details.responseHeaders);
      if (deleteHeader(responseHeaders, 'set-cookie')) callback({ responseHeaders });
      else callback({});
    });
  }

  /* ---- the guard (profile sessions) ------------------------------------ */

  function guardConfig(info) {
    const settings = settingsOf(info);
    return {
      doNotTrack: !!(settings && settings.doNotTrack),
      blockThirdPartyCookies: !!(settings && settings.blockThirdPartyCookies)
    };
  }

  function runtimeOf(info) {
    const runtime = info.profileId ? ctx.profiles.runtime(info.profileId) : null;
    return runtime && !runtime.dead ? runtime : null;
  }

  /** The Extensions page says whether extensions see requests. */
  function announce(info) {
    const runtime = runtimeOf(info);
    if (runtime && ctx.extensions && typeof ctx.extensions.refresh === 'function') ctx.extensions.refresh(runtime);
  }

  /**
   * From now on the session's requests go through Electron's webRequest.
   * `live`: pages and extensions are already running in the session.
   */
  function useFilters(ses, info, reason, live) {
    if (info.filtering === 'filters') return;
    info.filtering = 'filters';
    info.reason = reason;
    installRequestFilters(ses, info);
    const runtime = runtimeOf(info);
    if (live && runtime && runtime.extensions && !ctx.quitting) {
      // The extensions' own background pages and workers were routed when they
      // started: start them again so that their requests are filtered too.
      Promise.resolve(ctx.extensions.unloadAll(runtime))
        .then(() => (runtime.dead ? null : ctx.extensions.loadAll(runtime)))
        .catch(() => {});
    }
    announce(info);
  }

  /** Tell the guard which page a tab shows (it cannot always tell from the requests). */
  function watchContents() {
    if (watchingContents) return;
    watchingContents = true;
    app.on('web-contents-created', (event, wc) => {
      const id = wc.id;
      const tell = (url) => {
        let ses = null;
        try {
          ses = wc.session;
        } catch (err) {
          ses = null;
        }
        const info = ses && guarded.has(ses) ? known.get(ses) : null;
        if (info && info.guard) guard.call(info.guard, 'top', [id, url]).catch(() => {});
      };
      wc.on('did-navigate', (navigation, url) => tell(String(url || '')));
      wc.once('destroyed', () => {
        for (const ses of guarded) {
          const info = known.get(ses);
          if (info && info.guard) guard.call(info.guard, 'top', [id, null]).catch(() => {});
        }
      });
    });
  }

  async function loadGuard(ses, info) {
    if (!guardDir) guardDir = guard.prepare(app.getPath('userData'));
    const handle = await guard.load(ses, guardDir, guardConfig(info));
    info.guard = handle;
    guarded.add(ses);
    watchContents();
    const lost = () => {
      if (info.guard !== handle) return;
      info.guard = null;
      guardLost(ses, info, handle);
    };
    handle.contents.once('render-process-gone', lost);
    handle.contents.once('destroyed', lost);
  }

  /**
   * The guard's background page went away while the session is in use. Pages
   * loaded from now on are filtered by Electron's webRequest; the guard is
   * started again for the pages that are already open.
   */
  function guardLost(ses, info, handle) {
    if (ctx.quitting || info.retired || !runtimeOf(info)) return;
    useFilters(ses, info, 'unavailable', true);
    guard.unload(ses, handle);
    new Promise((resolve) => setTimeout(resolve, GUARD_RESTART_MS))
      .then(() => (ctx.quitting || info.retired ? null : loadGuard(ses, info)))
      .catch((err) => {
        console.error('[nimbus] the request guard stopped and could not be started again; pages that are already open are not filtered until they are reloaded:', err && err.message ? err.message : err);
      });
  }

  function startGuard(ses, info) {
    if (guardConfig(info).doNotTrack) {
      useFilters(ses, info, 'dnt', false);
      return Promise.resolve();
    }
    info.filtering = 'starting';
    return loadGuard(ses, info).then(() => {
      if (info.filtering !== 'starting') return;
      // The settings may have changed while the guard was starting.
      if (guardConfig(info).doNotTrack) useFilters(ses, info, 'dnt', false);
      else info.filtering = 'guard';
      if (info.guard) guard.call(info.guard, 'configure', [guardConfig(info)]).catch(() => {});
    }, () => {
      if (info.filtering === 'starting') useFilters(ses, info, 'unavailable', false);
    });
  }

  function settingsChanged(ses, info) {
    if (info.retired) return;
    const config = guardConfig(info);
    if (info.filtering === 'guard' && config.doNotTrack) useFilters(ses, info, 'dnt', true);
    else if (info.filtering === 'filters' && info.reason === 'dnt') announce(info);
    // Also when the filters have taken over: the pages that were open then still depend on it.
    if (info.guard) guard.call(info.guard, 'configure', [config]).catch(() => {});
  }

  /**
   * Prepare a session for hosting tabs. Idempotent.
   * @param {Electron.Session} ses
   * @param {{isPrivate: boolean, partition: string, profileId: string|null}} info
   */
  function setup(ses, info) {
    if (known.has(ses)) return;
    const entry = {
      isPrivate: !!info.isPrivate,
      partition: info.partition,
      profileId: info.profileId || null,
      filtering: 'starting',
      reason: null,
      guard: null,
      ready: Promise.resolve()
    };
    known.set(ses, entry);
    // Only the normal windows of a profile load extensions.
    const forExtensions = !entry.isPrivate && !!entry.profileId;
    nimbusProtocol.installOn(ses, forExtensions ? internalInitiatorAllowed : null);
    ses.setUserAgent(cleanUserAgent(ses.getUserAgent()));
    if (forExtensions) {
      entry.ready = startGuard(ses, entry);
      const runtime = runtimeOf(entry);
      if (runtime) runtime.store.settings.on('change', () => settingsChanged(ses, entry));
    } else {
      entry.filtering = 'filters';
      installRequestFilters(ses, entry);
    }
    ctx.permissions.installOn(ses, entry.isPrivate, entry.profileId);
    ses.on('will-download', (event, item, webContents) => {
      const runtime = entry.profileId ? ctx.profiles.runtime(entry.profileId) : null;
      if (!runtime || runtime.dead) {
        // No profile owns this session (the browser UI's own, or a deleted profile).
        event.preventDefault();
        return;
      }
      ctx.downloads.handleWillDownload(runtime, entry.isPrivate, event, item, webContents);
    });
  }

  /** Resolves when the session's request filtering is in place: no page may load before. */
  function whenReady(ses) {
    const info = known.get(ses);
    return info ? info.ready : Promise.resolve();
  }

  /**
   * Do the extensions of this session get chrome.webRequest events?
   * `reason` says why not: 'dnt' ("Do Not Track" is, or was at start-up, on;
   * `doNotTrack` is the setting now) or 'unavailable'.
   */
  function extensionRequests(ses) {
    const info = known.get(ses);
    if (!info || info.filtering !== 'filters') return { visible: true, reason: null, doNotTrack: false };
    return { visible: false, reason: info.reason || 'unavailable', doNotTrack: guardConfig(info).doNotTrack };
  }

  /** The profile of this session was deleted. */
  function retire(ses) {
    const info = known.get(ses);
    if (!info) return;
    info.retired = true;
    guarded.delete(ses);
    const handle = info.guard;
    info.guard = null;
    if (handle) guard.unload(ses, handle);
  }

  /**
   * The default session only ever serves the browser UI of normal windows
   * (every profile) and the stand-alone Profiles window.
   */
  function setupDefault() {
    app.userAgentFallback = cleanUserAgent(app.userAgentFallback);
    setup(session.defaultSession, { isPrivate: false, partition: '', profileId: null });
  }

  function infoFor(ses) {
    return known.get(ses) || null;
  }

  /** Throw away everything a private session accumulated. */
  function discard(ses) {
    ctx.favicons.forget(ses);
    Promise.resolve()
      .then(() => ses.closeAllConnections())
      .then(() => ses.clearStorageData())
      .then(() => ses.clearCache())
      .then(() => ses.clearAuthCache())
      .then(() => ses.clearHostResolverCache())
      .catch(() => {});
  }

  return { setup, setupDefault, infoFor, discard, whenReady, extensionRequests, retire };
}

module.exports = { create };
