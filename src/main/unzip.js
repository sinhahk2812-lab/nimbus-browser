'use strict';

/**
 * A zip reader on `zlib` and `fs` only (features spec F4.4). Pure Node.
 *
 * This is hostile-input code: an archive is something a user downloaded.
 *   - every entry name is checked before anything is written (absolute names,
 *     `..` segments, NUL bytes, drive prefixes and symbolic links refuse the
 *     whole archive);
 *   - the number of entries and the declared sizes are checked against the
 *     limits from the central directory before anything is inflated, and the
 *     same sizes cap the inflation itself;
 *   - zip64, multi-disk and encrypted archives are refused.
 *
 * Failures are `Error`s whose `code` (and message) is one of
 * 'unsupported-zip', 'unsafe-zip', 'too-large'.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const EOCD_MIN = 22;
const EOCD_SCAN = 65557; // 22 + the longest possible comment

const MB = 1024 * 1024;
const DEFAULT_LIMITS = Object.freeze({
  archiveBytes: 100 * MB,
  entries: 5000,
  fileBytes: 50 * MB,
  totalBytes: 250 * MB
});

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

let crcTable = null;
function crc32(buffer) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function limitsOf(limits) {
  const out = Object.assign({}, DEFAULT_LIMITS);
  if (limits && typeof limits === 'object') {
    for (const key of Object.keys(DEFAULT_LIMITS)) {
      if (Number.isFinite(limits[key]) && limits[key] >= 0) out[key] = limits[key];
    }
  }
  return out;
}

/**
 * The relative path (forward slashes) an entry name stands for, or throws
 * 'unsafe-zip'. A trailing slash (directory entry) is kept.
 */
function safeName(rawName) {
  const name = String(rawName).replace(/\\/g, '/');
  if (!name || name.indexOf('\0') !== -1) throw fail('unsafe-zip');
  if (name.charAt(0) === '/' || /^[A-Za-z]:/.test(name)) throw fail('unsafe-zip');
  const segments = name.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === '..') throw fail('unsafe-zip');
    // "a//b" and "./a" name nothing a well-formed archive needs.
    if (segment === '.' || (segment === '' && i !== segments.length - 1)) throw fail('unsafe-zip');
  }
  return name;
}

/** Entries Nimbus never unpacks: directories, macOS droppings, Chromium's own metadata. */
function isSkipped(name) {
  if (name.charAt(name.length - 1) === '/') return true;
  const segments = name.split('/');
  if (segments[0] === '__MACOSX' || segments[0] === '_metadata') return true;
  return segments[segments.length - 1] === '.DS_Store';
}

/**
 * Read the central directory.
 * @param {Buffer} buffer
 * @param {object} [limits]
 * @returns {{name: string, method: number, flags: number, crc: number, compressedSize: number, size: number,
 *            offset: number, isDirectory: boolean, isSymlink: boolean}[]}
 */
function list(buffer, limits) {
  const lim = limitsOf(limits);
  if (!Buffer.isBuffer(buffer)) throw fail('unsupported-zip');
  if (buffer.length > lim.archiveBytes) throw fail('too-large');
  if (buffer.length < EOCD_MIN) throw fail('unsupported-zip');

  let eocd = -1;
  const stop = Math.max(0, buffer.length - EOCD_SCAN);
  for (let i = buffer.length - EOCD_MIN; i >= stop; i -= 1) {
    if (buffer.readUInt32LE(i) === SIG_EOCD && i + EOCD_MIN + buffer.readUInt16LE(i + 20) <= buffer.length) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw fail('unsupported-zip');
  if (eocd >= 20 && buffer.readUInt32LE(eocd - 20) === SIG_ZIP64_LOCATOR) throw fail('unsupported-zip');

  const disk = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const countHere = buffer.readUInt16LE(eocd + 8);
  const count = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (disk !== 0 || centralDisk !== 0 || countHere !== count) throw fail('unsupported-zip');
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw fail('unsupported-zip');
  if (count > lim.entries) throw fail('too-large');
  if (centralOffset + centralSize > eocd) throw fail('unsupported-zip');

  const entries = [];
  let at = centralOffset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > eocd || buffer.readUInt32LE(at) !== SIG_CENTRAL) throw fail('unsupported-zip');
    const madeBy = buffer.readUInt16LE(at + 4);
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const compressedSize = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const diskStart = buffer.readUInt16LE(at + 34);
    const externalAttrs = buffer.readUInt32LE(at + 38);
    const offset = buffer.readUInt32LE(at + 42);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > eocd) throw fail('unsupported-zip');
    if (flags & 0x0001) throw fail('unsupported-zip'); // encrypted
    if (diskStart !== 0) throw fail('unsupported-zip');
    if (compressedSize === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw fail('unsupported-zip');
    const rawName = buffer.subarray(at + 46, at + 46 + nameLength);
    const name = rawName.toString(flags & 0x0800 ? 'utf8' : 'latin1');
    const unixMode = (madeBy >>> 8) === 3 ? externalAttrs >>> 16 : 0;
    entries.push({
      name,
      method,
      flags,
      crc,
      compressedSize,
      size,
      offset,
      isDirectory: name.charAt(name.length - 1) === '/' || name.charAt(name.length - 1) === '\\',
      isSymlink: (unixMode & 0o170000) === 0o120000
    });
    at = next;
  }
  return entries;
}

/**
 * Everything that can be decided without inflating: names, links, methods,
 * limits, where each entry's data lies. Throws before anything is written.
 */
function plan(buffer, limits) {
  const lim = limitsOf(limits);
  const entries = list(buffer, lim);
  const files = [];
  const seen = new Set();
  let total = 0;
  for (const entry of entries) {
    const name = safeName(entry.name);
    if (entry.isSymlink) throw fail('unsafe-zip');
    if (isSkipped(name)) continue;
    if (seen.has(name)) throw fail('unsafe-zip');
    seen.add(name);
    if (entry.method !== 0 && entry.method !== 8) throw fail('unsupported-zip');
    if (entry.size > lim.fileBytes) throw fail('too-large');
    total += entry.size;
    if (total > lim.totalBytes) throw fail('too-large');
    if (entry.offset + 30 > buffer.length || buffer.readUInt32LE(entry.offset) !== SIG_LOCAL) throw fail('unsupported-zip');
    const start = entry.offset + 30 + buffer.readUInt16LE(entry.offset + 26) + buffer.readUInt16LE(entry.offset + 28);
    if (start + entry.compressedSize > buffer.length) throw fail('unsupported-zip');
    if (entry.method === 0 && entry.compressedSize !== entry.size) throw fail('unsupported-zip');
    files.push({ name, entry, start });
  }
  return { files, total };
}

function inflate(buffer, file) {
  const entry = file.entry;
  const data = buffer.subarray(file.start, file.start + entry.compressedSize);
  let out;
  if (entry.method === 0) {
    out = data;
  } else {
    try {
      // One spare byte: an entry that inflates past its declared size fails here.
      out = zlib.inflateRawSync(data, { maxOutputLength: entry.size + 1 });
    } catch (err) {
      throw fail('unsupported-zip');
    }
  }
  if (out.length !== entry.size || crc32(out) !== entry.crc) throw fail('unsupported-zip');
  return out;
}

/**
 * Unpack into `destDir` (created when needed; it should be a fresh, empty
 * directory). Nothing is written unless every name and size passed the
 * checks; when a later entry turns out to be corrupt the caller removes
 * `destDir`.
 * @returns {Promise<{files: number, bytes: number}>}
 */
async function extract(buffer, destDir, limits) {
  const { files, total } = plan(buffer, limits);
  const root = path.resolve(destDir);
  const targets = files.map((file) => {
    const target = path.resolve(root, file.name.split('/').join(path.sep));
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw fail('unsafe-zip');
    return target;
  });
  await fs.promises.mkdir(root, { recursive: true, mode: 0o755 });
  const madeDirs = new Set([root]);
  for (let i = 0; i < files.length; i += 1) {
    const data = inflate(buffer, files[i]);
    const dir = path.dirname(targets[i]);
    try {
      if (!madeDirs.has(dir)) {
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o755 });
        madeDirs.add(dir);
      }
      // 'wx': never follow or replace something that is already there.
      await fs.promises.writeFile(targets[i], data, { mode: 0o644, flag: 'wx' });
    } catch (err) {
      if (err && typeof err.code === 'string' && /^(unsupported-zip|unsafe-zip|too-large)$/.test(err.code)) throw err;
      // "a" as a file and "a/b" as another, or the same name twice on a
      // case-insensitive disk: not an archive we unpack.
      throw fail('unsupported-zip');
    }
  }
  return { files: files.length, bytes: total };
}

/**
 * The directory inside an unpacked archive that holds manifest.json: the
 * top level, or its only directory (zips of a folder). Null when neither.
 */
function findRoot(destDir) {
  const has = (dir) => {
    try {
      return fs.statSync(path.join(dir, 'manifest.json')).isFile();
    } catch (err) {
      return false;
    }
  };
  if (has(destDir)) return destDir;
  let names;
  try {
    names = fs.readdirSync(destDir, { withFileTypes: true });
  } catch (err) {
    return null;
  }
  const dirs = names.filter((entry) => entry.isDirectory());
  if (dirs.length === 1 && has(path.join(destDir, dirs[0].name))) return path.join(destDir, dirs[0].name);
  return null;
}

module.exports = { list, plan, extract, findRoot, crc32, safeName, DEFAULT_LIMITS };
