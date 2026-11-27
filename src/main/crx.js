'use strict';

/**
 * CRX2 / CRX3 container parsing (features spec F4.4). Pure Node.
 *
 * Only the envelope is read: where the zip starts and which public key the
 * package names. **Signatures are not verified** — a .crx is trusted exactly
 * as much as a .zip, because the user chose the file. The key is used for one
 * thing only: to give the installed copy the extension id it was published
 * with.
 */

const crypto = require('crypto');

function notCrx() {
  const err = new Error('not-crx');
  err.code = 'not-crx';
  return err;
}

/**
 * A minimal protobuf reader: calls `visit(field, wireType, value)` for every
 * field, where `value` is a Buffer for length-delimited fields and undefined
 * for the others (which are skipped). Throws on malformed input.
 */
function readFields(buffer, visit) {
  let at = 0;
  const varint = () => {
    let value = 0;
    let shift = 0;
    for (;;) {
      if (at >= buffer.length || shift > 63) throw notCrx();
      const byte = buffer[at];
      at += 1;
      // Field numbers and lengths fit in 32 bits; anything wider is skipped data.
      if (shift < 32) value += (byte & 0x7f) * Math.pow(2, shift);
      shift += 7;
      if (!(byte & 0x80)) return value;
    }
  };
  while (at < buffer.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      varint();
      visit(field, wire);
    } else if (wire === 1) {
      at += 8;
      visit(field, wire);
    } else if (wire === 5) {
      at += 4;
      visit(field, wire);
    } else if (wire === 2) {
      const length = varint();
      if (length > buffer.length - at) throw notCrx();
      visit(field, wire, buffer.subarray(at, at + length));
      at += length;
    } else {
      throw notCrx();
    }
    if (at > buffer.length) throw notCrx();
  }
}

function parseV3(buffer) {
  if (buffer.length < 12) throw notCrx();
  const headerSize = buffer.readUInt32LE(8);
  if (headerSize > buffer.length - 12) throw notCrx();
  const header = buffer.subarray(12, 12 + headerSize);
  const rsaKeys = [];
  const allKeys = [];
  let crxId = null;
  const proof = (list) => (message) => {
    readFields(message, (field, wire, value) => {
      if (field === 1 && wire === 2) list.push(value);
    });
  };
  const ecKeys = [];
  readFields(header, (field, wire, value) => {
    if (wire !== 2) return;
    if (field === 2) proof(rsaKeys)(value);
    else if (field === 3) proof(ecKeys)(value);
    else if (field === 10000) {
      readFields(value, (inner, innerWire, innerValue) => {
        if (inner === 1 && innerWire === 2) crxId = innerValue;
      });
    }
  });
  allKeys.push(...rsaKeys, ...ecKeys);
  let publicKey = null;
  if (crxId && crxId.length === 16) {
    publicKey = allKeys.find((key) => crypto.createHash('sha256').update(key).digest().subarray(0, 16).equals(crxId)) || null;
  }
  if (!publicKey) publicKey = rsaKeys[0] || null;
  return { zip: buffer.subarray(12 + headerSize), publicKey: publicKey ? Buffer.from(publicKey) : null };
}

function parseV2(buffer) {
  if (buffer.length < 16) throw notCrx();
  const keyLength = buffer.readUInt32LE(8);
  const signatureLength = buffer.readUInt32LE(12);
  if (keyLength > buffer.length - 16 || signatureLength > buffer.length - 16 - keyLength) throw notCrx();
  const publicKey = keyLength ? Buffer.from(buffer.subarray(16, 16 + keyLength)) : null;
  return { zip: buffer.subarray(16 + keyLength + signatureLength), publicKey };
}

/**
 * @param {Buffer} buffer
 * @returns {{zip: Buffer, publicKey: Buffer|null}}
 * @throws Error('not-crx')
 */
function parse(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || buffer.toString('latin1', 0, 4) !== 'Cr24') throw notCrx();
  const version = buffer.readUInt32LE(4);
  if (version === 3) return parseV3(buffer);
  if (version === 2) return parseV2(buffer);
  throw notCrx();
}

function isCrx(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 4 && buffer.toString('latin1', 0, 4) === 'Cr24';
}

/** The Chromium extension id of a DER public key: sha256, first 16 bytes, nibbles as a–p. */
function idFromPublicKey(der) {
  const hash = crypto.createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i += 1) {
    id += String.fromCharCode(97 + (hash[i] >> 4)) + String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  return id;
}

module.exports = { parse, isCrx, idFromPublicKey };
