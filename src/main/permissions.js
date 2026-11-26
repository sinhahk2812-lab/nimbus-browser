'use strict';

/**
 * Site permissions (spec 2.2.9).
 *
 * - fullscreen, pointer lock and sanitised clipboard writes are allowed;
 * - camera / microphone / location / notifications are asked in the browser
 *   UI of the window that hosts the tab;
 * - "mailto:" hand-offs to the operating system are confirmed with a native
 *   dialog; every other external protocol and every other permission is denied.
 */

const { dialog, webContents: allWebContents } = require('electron');
const urls = require('./urls');
const { newId } = require('./store');

const AUTO_ALLOW = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write']);

function create(ctx) {
  /** id -> { callback, contentsId, hostId, origin, permission } */
  const pending = new Map();
  /** "contentsId|origin|permission" for answers given without "remember" */
  const granted = new Set();

  function grantKey(contentsId, origin, permission) {
    return contentsId + '|' + origin + '|' + permission;
  }

  function parts(permission) {
    return permission === 'camera-microphone' ? ['camera', 'microphone'] : [permission];
  }

  /** @returns {boolean|undefined} decision stored in `runtime`'s profile (normal windows only) */
  function remembered(runtime, origin, permission) {
    if (!runtime) return undefined;
    const store = runtime.store.permissions;
    const direct = store.get(origin, permission);
    if (direct !== undefined) return direct;
    if (permission === 'camera-microphone') {
      const camera = store.get(origin, 'camera');
      const microphone = store.get(origin, 'microphone');
      if (camera === false || microphone === false) return false;
      if (camera === true && microphone === true) return true;
    }
    return undefined;
  }

  function isGranted(contentsId, origin, permission) {
    return parts(permission).every((part) => granted.has(grantKey(contentsId, origin, part)));
  }

  function mapRequest(permission, details) {
    if (permission === 'media') {
      const types = details && Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
      const video = types.indexOf('video') !== -1;
      const audio = types.indexOf('audio') !== -1;
      if (video && audio) return 'camera-microphone';
      if (video) return 'camera';
      if (audio) return 'microphone';
      return null;
    }
    if (permission === 'geolocation' || permission === 'geolocation-approximate') return 'location';
    if (permission === 'notifications') return 'notifications';
    return null;
  }

  function mapCheck(permission, details) {
    if (permission === 'media') {
      const type = details && details.mediaType;
      if (type === 'video') return 'camera';
      if (type === 'audio') return 'microphone';
      return 'camera-microphone';
    }
    if (permission === 'geolocation' || permission === 'geolocation-approximate') return 'location';
    if (permission === 'notifications') return 'notifications';
    return null;
  }

  function isAskableOrigin(origin) {
    return /^https?:\/\//.test(origin) || origin === 'file://';
  }

  function confirmExternal(webContents, details, callback) {
    const target = details && typeof details.externalURL === 'string' ? details.externalURL : '';
    const parsed = urls.parse(target);
    const record = ctx.windows.forContents(webContents);
    if (!parsed || parsed.protocol !== 'mailto:' || !record || record.win.isDestroyed()) {
      callback(false);
      return;
    }
    let address = '';
    try {
      address = decodeURIComponent(parsed.pathname || '').slice(0, 120);
    } catch (err) {
      address = '';
    }
    dialog.showMessageBox(record.win, {
      type: 'question',
      buttons: ['Open email app', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Open email app?',
      message: 'Open your email app?',
      detail: address
        ? 'This page wants to start an email to ' + address + '.'
        : 'This page wants to start a new email.'
    }).then((result) => callback(result.response === 0), () => callback(false));
  }

  function handleRequest(isPrivate, profileId, webContents, permission, callback, details) {
    if (AUTO_ALLOW.has(permission)) {
      callback(true);
      return;
    }
    if (permission === 'openExternal') {
      confirmExternal(webContents, details, callback);
      return;
    }
    const mapped = mapRequest(permission, details);
    const record = ctx.windows.forGuest(webContents);
    if (!mapped || !record) {
      callback(false);
      return;
    }
    const origin = urls.originOf((details && details.requestingUrl) || webContents.getURL());
    if (!isAskableOrigin(origin)) {
      callback(false);
      return;
    }
    if (!isPrivate) {
      const stored = remembered(ctx.profiles.of(record), origin, mapped);
      if (stored !== undefined) {
        callback(stored);
        return;
      }
    }
    if (isGranted(webContents.id, origin, mapped)) {
      callback(true);
      return;
    }
    const id = newId();
    pending.set(id, { callback, contentsId: webContents.id, hostId: record.id, origin, permission: mapped });
    const delivered = ctx.windows.send(record, 'nimbus:permissions:request', {
      id,
      origin,
      permission: mapped,
      webContentsId: webContents.id
    });
    if (!delivered) settle(id, false);
  }

  function handleCheck(isPrivate, profileId, webContents, permission, requestingOrigin, details) {
    if (AUTO_ALLOW.has(permission)) return true;
    const mapped = mapCheck(permission, details);
    if (!mapped) return false;
    const origin = urls.originOf(requestingOrigin || (details && details.requestingUrl) || '');
    if (!isAskableOrigin(origin)) return false;
    const wanted = mapped === 'camera-microphone' ? ['camera', 'microphone'] : [mapped];
    // The profile comes from the session the check was made in.
    const runtime = isPrivate || !profileId ? null : ctx.profiles.runtime(profileId);
    const usable = runtime && !runtime.dead ? runtime : null;
    return wanted.some((part) => {
      if (usable && remembered(usable, origin, part) === true) return true;
      return !!webContents && granted.has(grantKey(webContents.id, origin, part));
    });
  }

  /**
   * @param {Electron.Session} ses
   * @param {boolean} isPrivate
   * @param {string|null} profileId the profile the session belongs to
   */
  function installOn(ses, isPrivate, profileId) {
    ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
      try {
        handleRequest(isPrivate, profileId, webContents, permission, callback, details);
      } catch (err) {
        callback(false);
      }
    });
    ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
      try {
        return handleCheck(isPrivate, profileId, webContents, permission, requestingOrigin, details);
      } catch (err) {
        return false;
      }
    });
  }

  function settle(id, allow) {
    const request = pending.get(id);
    if (!request) return null;
    pending.delete(id);
    try {
      request.callback(!!allow);
    } catch (err) {
      // The requesting frame is gone.
    }
    return request;
  }

  /** Answer from the browser UI. */
  function respond(record, id, allow, remember) {
    const request = pending.get(id);
    if (!request || !record || request.hostId !== record.id) return;
    settle(id, allow);
    if (allow) {
      for (const part of parts(request.permission)) granted.add(grantKey(request.contentsId, request.origin, part));
    }
    const runtime = ctx.profiles.of(record);
    if (remember === true && !record.isPrivate && runtime) {
      const store = runtime.store.permissions;
      store.set(request.origin, request.permission, !!allow);
      if (request.permission === 'camera-microphone') {
        store.set(request.origin, 'camera', !!allow);
        store.set(request.origin, 'microphone', !!allow);
      }
    }
  }

  /** A tab committed a main-frame navigation. */
  function onNavigate(webContents, url) {
    const origin = urls.originOf(url);
    const prefix = webContents.id + '|';
    for (const [id, request] of Array.from(pending.entries())) {
      if (request.contentsId === webContents.id && request.origin !== origin) settle(id, false);
    }
    for (const key of Array.from(granted)) {
      if (key.indexOf(prefix) === 0 && key.indexOf(prefix + origin + '|') !== 0) granted.delete(key);
    }
  }

  /** A tab was closed. */
  function dropContents(contentsId) {
    const prefix = contentsId + '|';
    for (const [id, request] of Array.from(pending.entries())) {
      if (request.contentsId === contentsId) settle(id, false);
    }
    for (const key of Array.from(granted)) {
      if (key.indexOf(prefix) === 0) granted.delete(key);
    }
  }

  /** A window was closed. */
  function dropWindow(record) {
    for (const [id, request] of Array.from(pending.entries())) {
      if (request.hostId === record.id) settle(id, false);
    }
  }

  /** Forget what one profile remembered, and the session grants of its tabs. */
  function clearRemembered(runtime) {
    runtime.store.permissions.clear();
    for (const key of Array.from(granted)) {
      const contentsId = Number(key.slice(0, key.indexOf('|')));
      const wc = allWebContents.fromId(contentsId);
      const owner = wc && !wc.isDestroyed() ? ctx.windows.forGuest(wc) : null;
      if (!owner || owner.profileId === runtime.id) granted.delete(key);
    }
  }

  return { installOn, respond, onNavigate, dropContents, dropWindow, clearRemembered };
}

module.exports = { create };
