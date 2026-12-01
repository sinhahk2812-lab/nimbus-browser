#!/usr/bin/env node
'use strict';

/**
 * Build the two files an in-app update consists of, from the working tree:
 *
 *   dist/release/nimbus-app-<version>.zip   src/ and package.json
 *   dist/release/nimbus-update.json         the manifest the updater reads:
 *                                           version, Electron version, file
 *                                           name, size, SHA-256, release page
 *
 * Usage:  node scripts/make-release.js [--out <dir>] [--electron <version>]
 *
 * No dependencies. The result depends only on the files' names and contents
 * (entries are sorted and carry a fixed date), so the same tree gives the
 * same bytes and the same checksum with the same Node version.
 *
 * The Electron version written into the manifest is the one installed in
 * node_modules — the one scripts/make-win-zip.sh puts into the full
 * download. An installed Nimbus only takes an update whose Electron version
 * is exactly its own; for any other it tells the user to download Nimbus
 * again.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { makeZip } = require('./lib/zip');
const core = require('../src/main/update-core');

const ROOT = path.resolve(__dirname, '..');
const JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini)$|(\.swp|\.log|\.tmp|~)$/i;

function installedElectron(root) {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(root, 'node_modules', 'electron', 'package.json'), 'utf8')).version);
  } catch (err) {
    return '';
  }
}

/** Every file of the update, as zip entries sorted by name. */
function payloadEntries(root) {
  const out = [{ name: 'package.json', data: fs.readFileSync(path.join(root, 'package.json')) }];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (JUNK.test(entry.name)) continue;
      const name = rel + '/' + entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, name);
      else if (entry.isFile()) out.push({ name, data: fs.readFileSync(full) });
      else throw new Error(name + ' is neither a file nor a folder (links are not packaged)');
    }
  };
  walk(path.join(root, 'src'), 'src');
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set();
  for (const entry of out) {
    if (!core.isPayloadName(entry.name)) {
      throw new Error('"' + entry.name + '" cannot be part of an update: use only letters, digits, ".", "-" and "_" in file names');
    }
    // Windows and macOS would write these two to the same file.
    const folded = entry.name.toLowerCase();
    if (seen.has(folded)) throw new Error('"' + entry.name + '" differs from another file only by upper and lower case');
    seen.add(folded);
  }
  return out;
}

/**
 * @param {{root?: string, outDir?: string, electron?: string, write?: boolean}} [options]
 * @returns {{version, manifest, manifestText, zip, zipPath, manifestPath, files}}
 */
function buildRelease(options) {
  const o = options || {};
  const root = path.resolve(o.root || ROOT);
  const outDir = path.resolve(o.outDir || path.join(root, 'dist', 'release'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = String(pkg.version);
  if (!core.parseVersion(version)) {
    throw new Error('package.json version ' + JSON.stringify(version) + ' must be MAJOR.MINOR.PATCH with digits only (for example 1.0.1)');
  }
  const electron = o.electron || installedElectron(root);
  if (!electron) throw new Error('Electron is not installed here (run "npm install"), or pass --electron <version>');
  if (!fs.existsSync(path.join(root, ...core.ENTRY))) throw new Error(core.ENTRY.join('/') + ' is missing');

  const entries = payloadEntries(root);
  const zip = makeZip(entries);
  const raw = {
    format: core.FORMAT,
    version,
    electron,
    loaderApi: core.LOADER_API,
    payload: core.payloadName(version),
    size: zip.length,
    sha256: crypto.createHash('sha256').update(zip).digest('hex'),
    notes: core.RELEASES_URL + '/tag/v' + version
  };
  if (!core.cleanManifest(raw)) throw new Error('the manifest would not be accepted by the updater: ' + JSON.stringify(raw));
  const manifestText = JSON.stringify(raw, null, 2) + '\n';
  const zipPath = path.join(outDir, raw.payload);
  const manifestPath = path.join(outDir, core.MANIFEST_NAME);
  if (o.write !== false) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(zipPath, zip);
    fs.writeFileSync(manifestPath, manifestText);
  }
  return { version, manifest: raw, manifestText, zip, zipPath, manifestPath, files: entries.length };
}

function main(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) options.outDir = argv[++i];
    else if (argv[i] === '--electron' && argv[i + 1]) options.electron = argv[++i];
    else {
      console.error('usage: node scripts/make-release.js [--out <dir>] [--electron <version>]');
      return 2;
    }
  }
  let result;
  try {
    result = buildRelease(options);
  } catch (err) {
    console.error('make-release: ' + (err && err.message ? err.message : err));
    return 1;
  }
  const rel = (file) => path.relative(process.cwd(), file) || file;
  console.log('Nimbus ' + result.version + ' for Electron ' + result.manifest.electron);
  console.log('  ' + rel(result.zipPath) + '  (' + result.files + ' files, ' + result.manifest.size + ' bytes)');
  console.log('  ' + rel(result.manifestPath));
  console.log('  sha256 ' + result.manifest.sha256);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { buildRelease, payloadEntries };
