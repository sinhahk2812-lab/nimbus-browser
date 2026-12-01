'use strict';

/**
 * The parts of self-update that need no Electron: version comparison, the
 * update manifest, and the on-disk state the loader and the updater share.
 * Pure Node (fs, path), so `node` alone can test it.
 *
 * ON-DISK CONTRACT (format 1). The loader (src/main/loader.js) lives in the
 * install folder and is only ever replaced by a full download, while this
 * file also ships inside every update. An update's code therefore meets an
 * older loader: nothing below may change meaning without a new `LOADER_API`
 * and a manifest that asks for it.
 *
 *   <userData>/app-updates/
 *     state.json            { format: 1,
 *                             boot:   { version, status: 'pending' | 'good' } | null,
 *                             failed: [{ version, sha256, reason, at }] }
 *     versions/<version>/   a complete copy of the app code: package.json,
 *                           src/…, and staged.json { format: 1, version,
 *                           electron, sha256, size, stagedAt }, written
 *                           before the directory is renamed into place
 *     tmp/                  scratch space of the updater, emptied at start
 *     prefs.json            the updater's own settings (the loader ignores it)
 *
 * A staged version is started from versions/<version>/src/main/main.js.
 */

const fs = require('fs');
const path = require('path');

// The one place updates come from. Whoever can publish releases there can
// update every installed copy: there is no code signature.
const REPO = 'sinhahk2812-lab/nimbus-browser';
const RELEASES_URL = 'https://github.com/' + REPO + '/releases';
const MANIFEST_NAME = 'nimbus-update.json';

const LOADER_API = 1;
const FORMAT = 1;
const DIR_NAME = 'app-updates';
const ENTRY = ['src', 'main', 'main.js'];
const MAX_FAILED = 20;

/* ---------------------------------------------------------------- versions */

// MAJOR.MINOR.PATCH, digits only: no pre-release or build suffixes, so the
// string is also safe as a directory name and inside a URL.
const VERSION_RE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** [major, minor, patch] or null. */
function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = VERSION_RE.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** -1, 0 or 1; null when either side is not a version. */
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function isNewer(candidate, than) {
  return compareVersions(candidate, than) === 1;
}

/* ---------------------------------------------------------------- manifest */

const SHA256_RE = /^[0-9a-f]{64}$/;
// Electron versions do carry suffixes (45.0.0-beta.3); compared for equality only.
const ELECTRON_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,32})?$/;

function payloadName(version) {
  return 'nimbus-app-' + version + '.zip';
}

/**
 * A manifest (already parsed JSON) reduced to the fields Nimbus uses, or
 * null when anything about it is off. Nothing in it is a URL Nimbus will
 * fetch: the payload address is built from the version.
 */
function cleanManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.format !== FORMAT) return null;
  if (!parseVersion(raw.version)) return null;
  if (typeof raw.electron !== 'string' || !ELECTRON_RE.test(raw.electron)) return null;
  if (raw.payload !== payloadName(raw.version)) return null;
  if (!Number.isSafeInteger(raw.size) || raw.size <= 0) return null;
  if (typeof raw.sha256 !== 'string' || !SHA256_RE.test(raw.sha256)) return null;
  const loaderApi = raw.loaderApi === undefined ? 1 : raw.loaderApi;
  if (!Number.isSafeInteger(loaderApi) || loaderApi < 1) return null;
  return {
    version: raw.version,
    electron: raw.electron,
    payload: raw.payload,
    size: raw.size,
    sha256: raw.sha256,
    loaderApi,
    // Only ever opened in a tab, and only when it is a page of the releases.
    notes: typeof raw.notes === 'string' && raw.notes.length <= 300 && raw.notes.indexOf(RELEASES_URL + '/') === 0 &&
      /^[\x21-\x7e]+$/.test(raw.notes) ? raw.notes : ''
  };
}

/**
 * May this file be part of an update? Only package.json and files under
 * src/, with names every file system Nimbus runs on takes as they are: no
 * Windows device names, no trailing dots, no ':' (alternate data streams),
 * nothing that two systems would spell differently.
 */
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const DEVICE_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

function isPayloadName(name) {
  if (typeof name !== 'string' || name.length > 240) return false;
  if (name !== 'package.json' && name.slice(0, 4) !== 'src/') return false;
  return name.split('/').every((segment) => SEGMENT_RE.test(segment) && !DEVICE_RE.test(segment) && segment.slice(-1) !== '.');
}

/* ------------------------------------------------------------------- paths */

function paths(userData) {
  const root = path.join(userData, DIR_NAME);
  return {
    root,
    state: path.join(root, 'state.json'),
    prefs: path.join(root, 'prefs.json'),
    versions: path.join(root, 'versions'),
    tmp: path.join(root, 'tmp'),
    version: (version) => path.join(root, 'versions', version),
    entry: (version) => path.join(root, 'versions', version, ...ENTRY)
  };
}

/* ------------------------------------------------------------------- state */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return null;
  }
}

/**
 * Write through a temporary file and a rename, so a crash leaves either the
 * old file or the new one. On Windows a rename onto an existing file can be
 * refused for a moment (a virus scanner has it open): tried a few times.
 */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n');
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(temp, file);
      return;
    } catch (err) {
      lastError = err;
    }
  }
  try {
    fs.unlinkSync(temp);
  } catch (err) {
    // nothing to tidy
  }
  throw lastError;
}

function cleanState(raw) {
  const state = { format: FORMAT, boot: null, failed: [] };
  if (!raw || typeof raw !== 'object' || raw.format !== FORMAT) return state;
  const boot = raw.boot;
  if (boot && typeof boot === 'object' && parseVersion(boot.version) && (boot.status === 'pending' || boot.status === 'good')) {
    state.boot = { version: boot.version, status: boot.status };
  }
  if (Array.isArray(raw.failed)) {
    for (const item of raw.failed) {
      if (!item || typeof item !== 'object' || !parseVersion(item.version)) continue;
      state.failed.push({
        version: item.version,
        sha256: typeof item.sha256 === 'string' && SHA256_RE.test(item.sha256) ? item.sha256 : '',
        reason: typeof item.reason === 'string' ? item.reason.slice(0, 200) : '',
        at: Number.isFinite(item.at) ? item.at : 0
      });
    }
    state.failed = state.failed.slice(-MAX_FAILED);
  }
  return state;
}

function readState(userData) {
  return cleanState(readJson(paths(userData).state));
}

function writeState(userData, state) {
  writeJson(paths(userData).state, cleanState(state));
}

/** Has exactly this build (version and, when known, checksum) failed to start before? */
function hasFailed(state, version, sha256) {
  return state.failed.some((item) => item.version === version && (!sha256 || !item.sha256 || item.sha256 === sha256));
}

function addFailed(state, version, sha256, reason) {
  state.failed = state.failed.filter((item) => item.version !== version);
  state.failed.push({ version, sha256: sha256 || '', reason: String(reason || '').slice(0, 200), at: Date.now() });
  state.failed = state.failed.slice(-MAX_FAILED);
}

/* ------------------------------------------------------------------ staged */

/**
 * What is in versions/<version>/, or null when it is not a complete staged
 * copy. Only looks at files; never runs anything from it.
 */
function readStaged(userData, version) {
  if (!parseVersion(version)) return null;
  const p = paths(userData);
  const dir = p.version(version);
  const info = readJson(path.join(dir, 'staged.json'));
  if (!info || info.format !== FORMAT || info.version !== version) return null;
  if (typeof info.electron !== 'string' || typeof info.sha256 !== 'string' || !SHA256_RE.test(info.sha256)) return null;
  const pkg = readJson(path.join(dir, 'package.json'));
  if (!pkg || pkg.version !== version) return null;
  try {
    if (!fs.statSync(p.entry(version)).isFile()) return null;
  } catch (err) {
    return null;
  }
  return { version, dir, entry: p.entry(version), electron: info.electron, sha256: info.sha256 };
}

/** Every complete staged copy, newest first. */
function listStaged(userData) {
  let names = [];
  try {
    names = fs.readdirSync(paths(userData).versions);
  } catch (err) {
    return [];
  }
  return names
    .filter((name) => parseVersion(name))
    .map((name) => readStaged(userData, name))
    .filter(Boolean)
    .sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * The start-up decision. Given what is staged and what happened last time,
 * choose the code to run. Pure: returns the new state instead of writing it.
 *
 * @param {{bundledVersion: string, electron: string, state: object, staged: object[]}} input
 * @returns {{run: object|null, state: object, changed: boolean, rolledBack: string[]}}
 *   `run` is the staged copy to start (null: the bundled code).
 */
function decide(input) {
  const state = cleanState(input.state);
  const rolledBack = [];
  let changed = false;
  let run = null;
  const candidates = (input.staged || []).slice().sort((a, b) => compareVersions(b.version, a.version));
  for (const candidate of candidates) {
    if (!isNewer(candidate.version, input.bundledVersion)) continue;       // never older than, or equal to, the install
    if (candidate.electron !== input.electron) continue;                    // built for another Electron
    if (hasFailed(state, candidate.version, candidate.sha256)) continue;
    if (state.boot && state.boot.version === candidate.version && state.boot.status === 'pending') {
      // It was started last time and never got as far as a window.
      addFailed(state, candidate.version, candidate.sha256, 'did not finish starting');
      state.boot = null;
      rolledBack.push(candidate.version);
      changed = true;
      continue;
    }
    run = candidate;
    break;
  }
  if (run) {
    if (!state.boot || state.boot.version !== run.version) {
      state.boot = { version: run.version, status: 'pending' };
      changed = true;
    }
  } else if (state.boot) {
    state.boot = null;
    changed = true;
  }
  return { run, state, changed, rolledBack };
}

module.exports = {
  REPO, RELEASES_URL, MANIFEST_NAME, LOADER_API, FORMAT, DIR_NAME, ENTRY,
  parseVersion, compareVersions, isNewer,
  payloadName, cleanManifest, isPayloadName,
  paths, readJson, writeJson, readState, writeState, cleanState, hasFailed, addFailed,
  readStaged, listStaged, decide
};
