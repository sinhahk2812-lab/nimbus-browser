'use strict';

/**
 * Favicons for the browser UI and the internal pages (nimbus://).
 *
 * A page only names its icon (and Chromium guesses /favicon.ico when it names
 * none), so the address may not exist. Neither the browser UI nor an internal
 * page therefore loads an icon address itself: the main process fetches it
 * through the tab session of the asking window (the profile's own, or a
 * private window's in-memory one), checks that it really is a small image and
 * hands over a data: URL, or '' when there is nothing to show.
 *
 * Results are kept in memory only, per session, so nothing a private window
 * fetched outlives it or reaches another profile.
 */

const urls = require('./urls');

const TIMEOUT_MS = 10000;
const MAX_URL = 2048;
const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 300;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const FOUND_TTL_MS = 60 * 60 * 1000;
const MISSING_TTL_MS = 5 * 60 * 1000;
// A list asked for in one go (an internal page with many rows).
const MAX_BATCH = 100;
const BATCH_PARALLEL = 6;

/** The image type of `bytes` by its signature, or '' (SVG is text and is taken from the header). */
function sniff(bytes) {
  const b = bytes;
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return 'image/x-icon';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  return '';
}

/** Read at most `limit` bytes of a fetch response; null when it is longer. */
async function readLimited(response, limit) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > limit) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(part.value));
  }
  return Buffer.concat(chunks, total);
}

function create() {
  /** @type {WeakMap<Electron.Session, {entries: Map<string, {data: string, at: number}>, bytes: number, pending: Map<string, Promise<string>>}>} */
  const caches = new WeakMap();

  function cacheOf(ses) {
    let cache = caches.get(ses);
    if (!cache) {
      cache = { entries: new Map(), bytes: 0, pending: new Map() };
      caches.set(ses, cache);
    }
    return cache;
  }

  function remember(cache, url, data) {
    const old = cache.entries.get(url);
    if (old) {
      cache.bytes -= old.data.length;
      cache.entries.delete(url);
    }
    cache.entries.set(url, { data, at: Date.now() });
    cache.bytes += data.length;
    // Oldest first: a Map keeps insertion order and a hit re-inserts its entry.
    for (const [key, entry] of cache.entries) {
      if (cache.entries.size <= MAX_ENTRIES && cache.bytes <= MAX_CACHE_BYTES) break;
      if (key === url) continue;
      cache.bytes -= entry.data.length;
      cache.entries.delete(key);
    }
  }

  async function download(ses, url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await ses.fetch(url, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'follow',
        referrerPolicy: 'no-referrer',
        headers: { Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8' },
        signal: controller.signal
      });
      if (!response.ok) {
        if (response.body) response.body.cancel().catch(() => {});
        return '';
      }
      const bytes = await readLimited(response, MAX_BYTES);
      if (!bytes || !bytes.length) return '';
      let type = sniff(bytes);
      if (!type) {
        const declared = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (declared !== 'image/svg+xml' && declared !== 'image/avif') return '';
        type = declared;
      }
      return 'data:' + type + ';base64,' + bytes.toString('base64');
    } catch (err) {
      return '';
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The icon at `url` as a data: URL, fetched through `ses`; '' when there is
   * none (not found, not an image, too large, unreachable). Never rejects.
   * @param {Electron.Session} ses
   * @param {string} url
   * @returns {Promise<string>}
   */
  function resolve(ses, url) {
    if (!ses || typeof url !== 'string' || !url || url.length > MAX_URL) return Promise.resolve('');
    const parsed = urls.parse(url);
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return Promise.resolve('');
    const key = parsed.href;
    const cache = cacheOf(ses);
    const hit = cache.entries.get(key);
    if (hit) {
      if (Date.now() - hit.at < (hit.data ? FOUND_TTL_MS : MISSING_TTL_MS)) {
        cache.entries.delete(key);
        cache.entries.set(key, hit);
        return Promise.resolve(hit.data);
      }
      cache.bytes -= hit.data.length;
      cache.entries.delete(key);
    }
    const running = cache.pending.get(key);
    if (running) return running;
    const work = download(ses, key).then((data) => {
      // A cache cleared while the request ran (see forget) stays cleared.
      if (cache.pending.get(key) === work) {
        cache.pending.delete(key);
        remember(cache, key, data);
      }
      return data;
    });
    cache.pending.set(key, work);
    return work;
  }

  /**
   * Several icons in one call, for a page that lists many sites: the answers
   * in the order asked ('' for anything unusable), a few fetches at a time.
   * Never rejects.
   * @param {Electron.Session} ses
   * @param {string[]} list at most MAX_BATCH addresses are looked at
   * @returns {Promise<string[]>}
   */
  async function resolveAll(ses, list) {
    if (!Array.isArray(list)) return [];
    const wanted = list.slice(0, MAX_BATCH);
    const out = wanted.map(() => '');
    const distinct = new Map();
    wanted.forEach((url, index) => {
      if (typeof url !== 'string' || !url) return;
      if (distinct.has(url)) distinct.get(url).push(index);
      else distinct.set(url, [index]);
    });
    const queue = Array.from(distinct.keys());
    const worker = async () => {
      while (queue.length) {
        const url = queue.shift();
        const data = await resolve(ses, url);
        for (const index of distinct.get(url)) out[index] = data;
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_PARALLEL, queue.length) }, worker));
    return out;
  }

  /** Drop everything kept for a session (its cache was cleared, or a private window closed). */
  function forget(ses) {
    if (ses) caches.delete(ses);
  }

  return { resolve, resolveAll, forget };
}

module.exports = { create, sniff, MAX_BATCH };
