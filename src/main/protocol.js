'use strict';

/**
 * nimbus:// protocol.
 *
 *   nimbus://<name>/            -> src/pages/<name>/index.html
 *   nimbus://<name>/<file>      -> src/pages/<name>/<file>
 *   nimbus://shared/<file>      -> src/shared/<file>
 *   nimbus://common/<file>      -> src/pages/common/<file>
 *
 * Only GET/HEAD, only files inside the mapped directory, unknown paths -> 404.
 * A session may also refuse requests by who makes them (installOn).
 */

const fs = require('fs');
const path = require('path');
const { protocol } = require('electron');
const urls = require('./urls');

const SRC_ROOT = path.join(__dirname, '..');
const PAGES_ROOT = path.join(SRC_ROOT, 'pages');
const SHARED_ROOT = path.join(SRC_ROOT, 'shared');

const PAGE_NAMES = new Set(['newtab', 'history', 'bookmarks', 'downloads', 'settings', 'profiles', 'passwords', 'extensions', 'error', 'common']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf'
};

// Same policy the pages declare in their own <meta>; sent as a header too so a
// page that forgets the tag is still confined.
const PAGE_CSP = "default-src 'none'; script-src nimbus:; style-src nimbus: 'unsafe-inline'; " +
  "img-src nimbus: data: blob: https: http:; font-src nimbus:; connect-src 'none'";

/** Must run before app 'ready'. */
function registerScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: urls.INTERNAL_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true }
    }
  ]);
}

function textResponse(status, text) {
  return new Response(text, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store'
    }
  });
}

/**
 * Map a nimbus:// URL to an absolute file path, or null when it is not servable.
 * Exported for tests.
 */
function resolveFile(requestUrl) {
  const parsed = urls.parse(requestUrl);
  if (!parsed || parsed.protocol !== 'nimbus:') return null;
  const host = parsed.hostname.toLowerCase();
  let root;
  if (host === 'shared') root = SHARED_ROOT;
  else if (PAGE_NAMES.has(host)) root = path.join(PAGES_ROOT, host);
  else return null;

  let pathname;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch (err) {
    return null;
  }
  if (pathname.indexOf('\0') !== -1 || pathname.indexOf('\\') !== -1) return null;
  if (pathname === '' || pathname.endsWith('/')) pathname += 'index.html';
  const segments = pathname.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '..' || segment === '.' || segment.startsWith('.'))) return null;

  const file = path.resolve(root, segments.join(path.sep));
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  if (!Object.prototype.hasOwnProperty.call(MIME, path.extname(file).toLowerCase())) return null;
  return file;
}

async function handleRequest(request, allows) {
  // Refused like a request that was cancelled: the page learns nothing about what is there.
  if (allows && !allows(request)) return Response.error();
  if (request.method !== 'GET' && request.method !== 'HEAD') return textResponse(405, 'Method not allowed');
  const file = resolveFile(request.url);
  if (!file) return textResponse(404, 'Not found');
  let body;
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return textResponse(404, 'Not found');
    body = await fs.promises.readFile(file);
  } catch (err) {
    return textResponse(404, 'Not found');
  }
  const type = MIME[path.extname(file).toLowerCase()];
  const headers = {
    'Content-Type': type,
    'Content-Length': String(body.length),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache'
  };
  if (type.indexOf('text/html') === 0) {
    headers['Content-Security-Policy'] = PAGE_CSP;
    headers['Referrer-Policy'] = 'no-referrer';
  }
  return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers });
}

/**
 * Install the handler on one session (safe to call once per session).
 * `allows(request)`: optional, false refuses the request. Sessions whose
 * requests are not filtered with Electron's webRequest use it to keep web
 * content away from internal pages (sessions.js).
 */
function installOn(ses, allows) {
  if (!ses.protocol.isProtocolHandled(urls.INTERNAL_SCHEME)) {
    ses.protocol.handle(urls.INTERNAL_SCHEME, (request) => handleRequest(request, typeof allows === 'function' ? allows : null));
  }
}

module.exports = { registerScheme, installOn, resolveFile, PAGE_NAMES };
