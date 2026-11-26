'use strict';

/**
 * Search suggestions (spec 2.2.3): one cookie-less request from the main
 * process to the selected engine's OpenSearch endpoint.
 */

const { net } = require('electron');
const urls = require('./urls');

const TIMEOUT_MS = 1500;
const MAX_RESULTS = 6;
const MAX_QUERY = 256;
const MAX_BODY = 256 * 1024;

function create() {
  /** @param {object} runtime the caller's profile runtime */
  async function search(runtime, query) {
    if (!runtime || runtime.dead) return [];
    const settings = runtime.store.settings.raw();
    const q = typeof query === 'string' ? query.trim().slice(0, MAX_QUERY) : '';
    if (!q || !settings.searchSuggestions || !net.isOnline()) return [];
    const engine = runtime.store.settings.currentEngine();
    if (!engine || !engine.suggestUrl) return [];
    const target = engine.suggestUrl.replace(/%s/g, encodeURIComponent(q));
    const parsed = urls.parse(target);
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await net.fetch(target, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'follow',
        referrerPolicy: 'no-referrer',
        headers: { Accept: 'application/json, application/x-suggestions+json, */*;q=0.5' },
        signal: controller.signal
      });
      if (!response.ok) return [];
      const text = await response.text();
      if (text.length > MAX_BODY) return [];
      const data = JSON.parse(text);
      if (!Array.isArray(data) || !Array.isArray(data[1])) return [];
      const seen = new Set();
      const out = [];
      for (const item of data[1]) {
        if (typeof item !== 'string') continue;
        const value = item.trim().slice(0, 200);
        if (!value || seen.has(value)) continue;
        seen.add(value);
        out.push(value);
        if (out.length >= MAX_RESULTS) break;
      }
      return out;
    } catch (err) {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  return { search };
}

module.exports = { create };
