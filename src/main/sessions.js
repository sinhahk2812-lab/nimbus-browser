'use strict';

/**
 * Per-session setup: nimbus:// protocol, permission handlers, downloads,
 * request filtering (internal-page isolation, Do Not Track, third-party
 * cookie blocking) and a browser-like user agent.
 */

const { session, app } = require('electron');
const urls = require('./urls');
const nimbusProtocol = require('./protocol');

function create(ctx) {
  /** @type {WeakMap<Electron.Session, {isPrivate: boolean, partition: string, profileId: string|null}>} */
  const known = new WeakMap();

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
   * the browser UI of several profiles (favicons only): it has none.
   */
  function settingsOf(info) {
    const runtime = info.profileId ? ctx.profiles.runtime(info.profileId) : null;
    return runtime && !runtime.dead ? runtime.store.settings.raw() : null;
  }

  function installRequestFilters(ses, info) {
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

  /**
   * Prepare a session for hosting tabs. Idempotent.
   * @param {Electron.Session} ses
   * @param {{isPrivate: boolean, partition: string, profileId: string|null}} info
   */
  function setup(ses, info) {
    if (known.has(ses)) return;
    const entry = { isPrivate: !!info.isPrivate, partition: info.partition, profileId: info.profileId || null };
    known.set(ses, entry);
    nimbusProtocol.installOn(ses);
    ses.setUserAgent(cleanUserAgent(ses.getUserAgent()));
    installRequestFilters(ses, entry);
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

  return { setup, setupDefault, infoFor, discard };
}

module.exports = { create };
