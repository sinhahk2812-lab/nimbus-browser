'use strict';

/**
 * A zip writer on `zlib` only, used by the release script
 * (scripts/make-release.js) and by the tests (test/lib.js).
 */

const zlib = require('zlib');

const DOS_DATE = (1 << 5) | 1; // 1980-01-01, time 00:00:00

/**
 * Build a zip archive with zlib only. Entries: { name, data, store?, mode?,
 * declaredSize?, crc?, flags? }. `mode` is a unix mode (0o120777 makes a
 * symbolic link entry); `declaredSize` and `crc` let a test write an archive
 * that lies about its contents.
 *
 * The output depends on the entries alone: every entry is dated 1980-01-01,
 * so the same input always gives the same bytes (with the same zlib).
 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(String(entry.name), 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data === undefined ? '' : String(entry.data), 'utf8');
    const method = entry.store ? 0 : 8;
    const body = method === 0 ? data : zlib.deflateRawSync(data);
    const crc = entry.crc === undefined ? zlib.crc32(data) >>> 0 : entry.crc >>> 0;
    const size = entry.declaredSize === undefined ? data.length : entry.declaredSize;
    const flags = entry.flags === undefined ? 0x0800 : entry.flags;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.mode === undefined ? 0o100644 : entry.mode) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat(locals.concat([directory, end]));
}

module.exports = { makeZip };
