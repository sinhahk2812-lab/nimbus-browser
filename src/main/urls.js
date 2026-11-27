'use strict';

/**
 * URL helpers shared by the main-process modules. Pure Node, no Electron.
 */

const INTERNAL_SCHEME = 'nimbus';
const INTERNAL_PREFIX = 'nimbus://';
const NEW_TAB_URL = 'nimbus://newtab/';

// Schemes a tab is allowed to show.
// chrome-extension: pages (options pages, popups) are further restricted to
// the extensions loaded in the profile of the window (guests.js, extensions.js).
const TAB_PROTOCOLS = new Set(['http:', 'https:', 'file:', 'nimbus:', 'data:', 'blob:', 'chrome-extension:']);
// Schemes web content may open in a new tab (window.open, target=_blank).
const WEB_OPENABLE_PROTOCOLS = new Set(['http:', 'https:', 'blob:']);
// Schemes that may be handed to the operating system, after confirmation.
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
// Schemes recorded in history.
const HISTORY_PROTOCOLS = new Set(['http:', 'https:', 'file:']);

const MAX_URL_LENGTH = 1024 * 1024 * 2;

function parse(url) {
  if (typeof url !== 'string' || !url || url.length > MAX_URL_LENGTH) return null;
  try {
    return new URL(url);
  } catch (err) {
    return null;
  }
}

function isExtensionUrl(url) {
  return typeof url === 'string' && /^chrome-extension:\/\//i.test(url.trim());
}

function isInternalUrl(url) {
  return typeof url === 'string' && url.slice(0, INTERNAL_PREFIX.length).toLowerCase() === INTERNAL_PREFIX;
}

/** True when `url` may be loaded as the top-level document of a tab. */
function isAllowedTabUrl(url) {
  if (typeof url !== 'string') return false;
  const text = url.trim();
  if (!text) return false;
  if (/^about:blank$/i.test(text)) return true;
  if (/^view-source:/i.test(text)) {
    const inner = parse(text.slice('view-source:'.length));
    return !!inner && (inner.protocol === 'http:' || inner.protocol === 'https:' || inner.protocol === 'file:');
  }
  const parsed = parse(text);
  return !!parsed && TAB_PROTOCOLS.has(parsed.protocol);
}

/** True when web content (an http/https page) may open `url` in a new tab. */
function isWebOpenableUrl(url) {
  if (typeof url !== 'string') return false;
  if (/^about:blank$/i.test(url.trim())) return true;
  const parsed = parse(url.trim());
  return !!parsed && WEB_OPENABLE_PROTOCOLS.has(parsed.protocol);
}

function isExternalUrl(url) {
  const parsed = parse(url);
  return !!parsed && EXTERNAL_PROTOCOLS.has(parsed.protocol);
}

function isRecordableUrl(url) {
  const parsed = parse(url);
  return !!parsed && HISTORY_PROTOCOLS.has(parsed.protocol);
}

function originOf(url) {
  const parsed = parse(url);
  if (!parsed) return '';
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
  if (parsed.protocol === 'nimbus:') return 'nimbus://' + parsed.host;
  if (parsed.protocol === 'file:') return 'file://';
  return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
}

function hostOf(url) {
  const parsed = parse(url);
  return parsed ? parsed.hostname.toLowerCase() : '';
}

function stripWww(host) {
  return host.indexOf('www.') === 0 ? host.slice(4) : host;
}

/** URL without scheme and without a leading "www." (used for matching). */
function withoutScheme(url) {
  return String(url || '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^www\./i, '');
}

// Second-level labels that act as public suffixes under two-letter TLDs.
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'mil', 'nom', 'sch', 'ltd', 'plc']);

/**
 * Approximate registrable domain ("site") of a host. Works offline without
 * the public-suffix list: the last two labels, or three when the second-level
 * label is a well-known suffix under a country TLD (example.co.uk).
 */
function siteOf(host) {
  const name = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!name) return '';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name) || name.indexOf(':') !== -1) return name;
  const labels = name.split('.');
  if (labels.length <= 2) return name;
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  if (tld.length === 2 && SECOND_LEVEL.has(second)) return labels.slice(-3).join('.');
  return labels.slice(-2).join('.');
}

function isThirdParty(requestUrl, topUrl) {
  const request = parse(requestUrl);
  const top = parse(topUrl);
  if (!request || !top) return false;
  if (top.protocol !== 'http:' && top.protocol !== 'https:') return false;
  if (!/^(https?|wss?):$/.test(request.protocol)) return false;
  return siteOf(request.hostname) !== siteOf(top.hostname);
}

module.exports = {
  INTERNAL_SCHEME,
  INTERNAL_PREFIX,
  NEW_TAB_URL,
  parse,
  isInternalUrl,
  isExtensionUrl,
  isAllowedTabUrl,
  isWebOpenableUrl,
  isExternalUrl,
  isRecordableUrl,
  originOf,
  hostOf,
  stripWww,
  withoutScheme,
  siteOf,
  isThirdParty
};
