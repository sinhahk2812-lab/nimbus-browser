'use strict';

/**
 * Profile cloning (features spec F2).
 *
 * One job at a time, app-wide. The source profile's windows are closed and
 * the profile is locked, its stores and Chromium storage are flushed, the
 * chosen data is copied into <userData>/profiles/.clone-<newId>/ and only
 * then renamed into place. Writing the registry entry is the commit point:
 * anything left behind by a crash, a failure or a cancel before it is not a
 * profile and is removed (here, or by the house-keeping of the next start).
 *
 * No path ever comes from a renderer: the copy plan is built from the source
 * profile's own directories and the fixed lists below.
 */

const fs = require('fs');
const path = require('path');
const { defaultSettings, newId } = require('./store');
const { MAX_PROFILES, PROFILES_DIR, PARTITIONS_DIR, partitionDirName } = require('./profiles');

const COPY_OPTIONS = ['settings', 'bookmarks', 'history', 'siteData', 'passwords', 'extensions'];

/** Store files per option. `session.json` and `downloads.json` are never copied. */
const STORE_FILES = {
  settings: ['settings.json', 'shortcuts.json'],
  bookmarks: ['bookmarks.json'],
  history: ['history.json'],
  siteData: ['permissions.json'],
  passwords: ['passwords.json'],
  extensions: ['extensions.json']
};
const EXTENSIONS_DIR = 'extensions';

/** Caches and derived data at the top of a partition: never copied. */
const PARTITION_SKIP = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache',
  'blob_storage', 'Session Storage', 'Shared Dictionary', 'Service Worker',
  'Network Persistent State', 'TransportSecurity', 'Reporting and NEL', 'Reporting and NEL-journal'
]);
/** Extension storage inside a partition: travels with the "extensions" option. */
const EXTENSION_STORAGE = new Set([
  'Local Extension Settings', 'Extension State', 'Extension Rules', 'Extension Scripts',
  'Sync Extension Settings', 'Managed Extension Settings'
]);
const SKIP_NAMES = new Set(['LOCK', 'LOG', 'LOG.old', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']);

const COPY_CONCURRENCY = 4;
const PROGRESS_INTERVAL_MS = 250; // at most 4 progress events per second
const SETTLE_MS = 400;
const CONSISTENCY_PASSES = 3;
const SPACE_MARGIN_BYTES = 16 * 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CloneError extends Error {
  constructor(code) {
    super('clone: ' + code);
    this.code = code;
  }
}

function skippedName(name) {
  return SKIP_NAMES.has(name) || /\.tmp$/i.test(name);
}

/**
 * List the regular files below `root` as {rel, size, mtimeMs}. Symbolic
 * links, sockets, FIFOs and devices are left out; `accept(relPath, depth)`
 * can prune entries.
 */
async function walk(root, accept) {
  const out = [];
  async function visit(dir, rel, depth) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
      throw err;
    }
    for (const entry of entries) {
      if (skippedName(entry.name)) continue;
      const childRel = rel ? rel + '/' + entry.name : entry.name;
      if (accept && !accept(childRel, entry.name, depth)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full, childRel, depth + 1);
      } else if (entry.isFile()) {
        let stat;
        try {
          stat = await fs.promises.lstat(full);
        } catch (err) {
          continue; // vanished between the listing and the stat
        }
        if (stat.isFile()) out.push({ rel: childRel, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }
  await visit(root, '', 0);
  return out;
}

function create(ctx) {
  const userData = ctx.profiles.userData;
  const profilesRoot = path.join(userData, PROFILES_DIR);
  const partitionsRoot = path.join(userData, PARTITIONS_DIR);

  /** The running job, or null. */
  let job = null;

  function progressOf(current) {
    const out = {
      jobId: current.id,
      sourceId: current.sourceId,
      sourceName: current.sourceName,
      name: current.name,
      phase: current.phase,
      copiedBytes: current.copiedBytes,
      totalBytes: current.totalBytes
    };
    if (current.profile) out.profile = current.profile;
    if (current.error) out.error = current.error;
    return out;
  }

  /** Progress of the running job for a Profiles page that opens mid-job. */
  function current() {
    return job ? progressOf(job) : null;
  }

  function usesProfile(id) {
    return !!job && job.sourceId === id;
  }

  function isRunning() {
    return !!job;
  }

  function emit(currentJob) {
    const payload = progressOf(currentJob);
    ctx.ipc.eachProfilesReceiver((send) => send('nimbus:profiles:cloneProgress', payload), true);
  }

  function setPhase(currentJob, phase) {
    currentJob.phase = phase;
    currentJob.lastEmit = Date.now();
    emit(currentJob);
    // Card states ("Clone…" disabled, source locked) follow the job.
    ctx.profiles.emitChanged();
  }

  function emitThrottled(currentJob) {
    const now = Date.now();
    if (now - currentJob.lastEmit < PROGRESS_INTERVAL_MS) return;
    currentJob.lastEmit = now;
    emit(currentJob);
  }

  function checkCancel(currentJob) {
    if (currentJob.cancelRequested) throw new CloneError('cancelled');
  }

  /* ---- validation -------------------------------------------------------- */

  function readCopyOptions(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const copy = {};
    for (const key of COPY_OPTIONS) {
      if (!Object.prototype.hasOwnProperty.call(source, key) || source[key] === undefined) copy[key] = true;
      else if (typeof source[key] === 'boolean') copy[key] = source[key];
      else return null;
    }
    return copy;
  }

  /**
   * Start a clone. Resolves as soon as the job exists; everything after that
   * is reported through progress events.
   */
  function start(sourceId, options, caller) {
    const source = ctx.profiles.get(sourceId);
    if (!source) return { ok: false, error: 'not-found' };
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    const fields = ctx.profiles.validateFields({ name: opts.name, accent: opts.accent, glyph: source.glyph }, true, null);
    if (!fields.ok) return fields;
    const copy = readCopyOptions(opts.copy);
    if (!copy) return { ok: false, error: 'invalid' };

    if (job) return { ok: false, error: 'busy' };
    if (ctx.chromeImport && ctx.chromeImport.isRunning && ctx.chromeImport.isRunning()) return { ok: false, error: 'busy' };
    if (ctx.profiles.isLocked(sourceId)) return { ok: false, error: 'busy' };
    if (ctx.profiles.count() >= MAX_PROFILES) return { ok: false, error: 'limit' };
    if (ctx.downloads.activeCount(sourceId) > 0) return { ok: false, error: 'downloads-active' };
    const open = ctx.profiles.windowsOf(sourceId).length;
    if (open > 0 && opts.closeWindows !== true) return { ok: false, error: 'has-windows', windows: open };

    job = {
      id: newId(),
      sourceId,
      sourceName: source.name,
      newId: ctx.profiles.newId(),
      name: fields.values.name,
      accent: fields.values.accent,
      glyph: source.glyph,
      copy,
      phase: 'closing',
      copiedBytes: 0,
      totalBytes: 0,
      lastEmit: 0,
      cancelRequested: false,
      profile: null,
      error: ''
    };
    const started = job;
    // Locked from the first moment: no window of the source can open mid-copy.
    ctx.profiles.lock(sourceId);
    run(started, caller).catch((err) => {
      console.error('[nimbus] clone job ended unexpectedly:', err && err.message ? err.message : err);
    });
    return { ok: true, jobId: started.id };
  }

  function cancel(jobId) {
    if (!job || job.id !== jobId) return { ok: false, error: 'not-found' };
    if (job.phase === 'finishing') return { ok: false, error: 'too-late' };
    job.cancelRequested = true;
    return { ok: true };
  }

  /** The app is quitting: stop copying; the next start removes what is left. */
  function abort() {
    if (job) job.cancelRequested = true;
  }

  /* ---- the copy plan ----------------------------------------------------- */

  function partitionPathOf(runtime) {
    if (runtime.hasSession()) {
      const live = runtime.session().storagePath;
      if (live) return live;
    }
    return runtime.partitionPath;
  }

  /** Which entries of the partition belong to this job. */
  function partitionFilter(copy) {
    if (!copy.siteData && !copy.extensions) return null;
    return (rel, name, depth) => {
      // "Network" holds cookies on some platforms; the same derived files are skipped there.
      if (depth === 1 && rel.indexOf('Network/') === 0 && PARTITION_SKIP.has(name)) return false;
      if (depth !== 0) return true;
      if (PARTITION_SKIP.has(name)) return false;
      const isExtensionStorage = EXTENSION_STORAGE.has(name);
      if (copy.siteData) return copy.extensions || !isExtensionStorage;
      return isExtensionStorage;
    };
  }

  async function statFile(file) {
    try {
      const stat = await fs.promises.lstat(file);
      return stat.isFile() ? stat : null;
    } catch (err) {
      return null;
    }
  }

  async function storePlan(runtime, copy) {
    const plan = [];
    for (const key of COPY_OPTIONS) {
      if (!copy[key]) continue;
      for (const name of STORE_FILES[key]) {
        const stat = await statFile(path.join(runtime.dir, name));
        if (stat) plan.push({ rel: name, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
    if (copy.extensions) {
      const files = await walk(path.join(runtime.dir, EXTENSIONS_DIR), (rel, name) => name.charAt(0) !== '.' || rel.indexOf('/') !== -1);
      for (const file of files) plan.push({ rel: EXTENSIONS_DIR + '/' + file.rel, size: file.size, mtimeMs: file.mtimeMs });
    }
    return plan;
  }

  /** Copy `files` (relative to `from`) into `to`, at most four at a time. */
  async function copyFiles(currentJob, from, to, files, count) {
    let next = 0;
    let failure = null;
    const madeDirs = new Set();
    async function worker() {
      while (next < files.length && !failure) {
        const file = files[next];
        next += 1;
        try {
          checkCancel(currentJob);
          const target = path.join(to, file.rel);
          const dir = path.dirname(target);
          if (!madeDirs.has(dir)) {
            await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
            madeDirs.add(dir);
          }
          try {
            await fs.promises.copyFile(path.join(from, file.rel), target);
          } catch (err) {
            // A file that vanished is reconciled by the consistency pass.
            if (!err || err.code !== 'ENOENT') throw err;
          }
          if (count) {
            currentJob.copiedBytes = Math.min(currentJob.copiedBytes + file.size, currentJob.totalBytes);
            emitThrottled(currentJob);
          }
        } catch (err) {
          failure = failure || err;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, files.length) }, worker));
    if (failure) throw failure;
  }

  /**
   * Compare the partition with what was copied and repair the copy. Returns
   * true when nothing had changed.
   */
  async function reconcile(currentJob, source, target, copied, filter) {
    const fresh = await walk(source, filter);
    const seen = new Set();
    const again = [];
    for (const file of fresh) {
      seen.add(file.rel);
      const before = copied.get(file.rel);
      if (!before || before.size !== file.size || before.mtimeMs !== file.mtimeMs) again.push(file);
    }
    const vanished = Array.from(copied.keys()).filter((rel) => !seen.has(rel));
    if (!again.length && !vanished.length) return true;
    for (const rel of vanished) {
      await fs.promises.rm(path.join(target, rel), { force: true }).catch(() => {});
      copied.delete(rel);
    }
    await copyFiles(currentJob, source, target, again, false);
    for (const file of again) copied.set(file.rel, file);
    return false;
  }

  function mapError(err) {
    if (err instanceof CloneError) return err.code;
    if (err && (err.code === 'ENOSPC' || err.code === 'EDQUOT')) return 'no-space';
    return 'io';
  }

  /* ---- the job ----------------------------------------------------------- */

  async function run(currentJob, caller) {
    const sourceId = currentJob.sourceId;
    const temp = path.join(profilesRoot, '.clone-' + currentJob.newId);
    const finalStore = path.join(profilesRoot, currentJob.newId);
    const finalPartition = path.join(partitionsRoot, partitionDirName(currentJob.newId));
    let runtime = null;
    let unloaded = false;
    let committed = false;
    let outcome = 'done';

    try {
      /* closing */
      setPhase(currentJob, 'closing');
      await ctx.profiles.keepVisible(sourceId, caller);
      const closed = await ctx.profiles.closeWindows(ctx.profiles.windowsOf(sourceId));
      if (!closed || ctx.profiles.windowsOf(sourceId).length) throw new CloneError('windows-open');
      checkCancel(currentJob);

      /* preparing: quiesce the source */
      setPhase(currentJob, 'preparing');
      runtime = ctx.profiles.runtime(sourceId);
      if (!runtime || runtime.dead) throw new CloneError('io');
      runtime.store.flushSync();
      await runtime.store.settled();
      if (runtime.vault && typeof runtime.vault.flushSync === 'function') runtime.vault.flushSync();
      if (runtime.extensions && typeof runtime.extensions.flushSync === 'function') runtime.extensions.flushSync();
      if (runtime.hasSession()) {
        const ses = runtime.session();
        if (ctx.extensions && typeof ctx.extensions.unloadAll === 'function') {
          unloaded = true;
          await ctx.extensions.unloadAll(runtime);
        }
        ses.flushStorageData();
        await ses.cookies.flushStore();
        await ses.closeAllConnections();
        await sleep(SETTLE_MS);
      }
      checkCancel(currentJob);

      const sourcePartition = partitionPathOf(runtime);
      const filter = partitionFilter(currentJob.copy);
      const storeFiles = await storePlan(runtime, currentJob.copy);
      const partitionFiles = filter ? await walk(sourcePartition, filter) : [];
      currentJob.totalBytes = storeFiles.concat(partitionFiles).reduce((sum, file) => sum + file.size, 0);
      checkCancel(currentJob);

      let space = null;
      try {
        space = await fs.promises.statfs(userData);
      } catch (err) {
        space = null; // the platform cannot tell: copy and see
      }
      if (space && Number(space.bavail) * Number(space.bsize) < currentJob.totalBytes * 1.1 + SPACE_MARGIN_BYTES) {
        throw new CloneError('no-space');
      }

      /* copying */
      setPhase(currentJob, 'copying');
      const tempStore = path.join(temp, 'store');
      const tempPartition = path.join(temp, 'partition');
      await fs.promises.mkdir(tempStore, { recursive: true, mode: 0o700 });
      await fs.promises.mkdir(tempPartition, { recursive: true, mode: 0o700 });
      await copyFiles(currentJob, runtime.dir, tempStore, storeFiles, true);
      await copyFiles(currentJob, sourcePartition, tempPartition, partitionFiles, true);

      /* consistency: nothing may have changed underneath the copy */
      if (filter) {
        const copied = new Map(partitionFiles.map((file) => [file.rel, file]));
        let stable = false;
        for (let pass = 0; pass < CONSISTENCY_PASSES && !stable; pass += 1) {
          checkCancel(currentJob);
          stable = await reconcile(currentJob, sourcePartition, tempPartition, copied, filter);
        }
        if (!stable) throw new CloneError('source-changing');
      }
      checkCancel(currentJob);

      /* finishing: from here on the job cannot be cancelled */
      currentJob.copiedBytes = currentJob.totalBytes;
      setPhase(currentJob, 'finishing');
      const settingsFile = path.join(tempStore, 'settings.json');
      let settings = null;
      try {
        settings = JSON.parse(await fs.promises.readFile(settingsFile, 'utf8'));
      } catch (err) {
        settings = null;
      }
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = defaultSettings();
      settings.accent = currentJob.accent;
      await fs.promises.writeFile(settingsFile, JSON.stringify(settings, null, 2), 'utf8');

      fs.renameSync(tempStore, finalStore);
      if (partitionFiles.length) {
        fs.mkdirSync(partitionsRoot, { recursive: true });
        fs.renameSync(tempPartition, finalPartition);
      }
      const entry = {
        id: currentJob.newId,
        name: currentJob.name,
        accent: currentJob.accent,
        glyph: currentJob.glyph,
        createdAt: Date.now()
      };
      // The registry write is the commit point.
      if (!ctx.profiles.register(entry)) throw new CloneError('io');
      committed = true;
      currentJob.profile = ctx.profiles.info(entry, null);
    } catch (err) {
      const code = mapError(err);
      outcome = code === 'cancelled' ? 'cancelled' : 'failed';
      if (outcome === 'failed') currentJob.error = code;
    }

    /* always */
    await fs.promises.rm(temp, { recursive: true, force: true }).catch(() => {});
    if (!committed) {
      // A failure between the two renames leaves directories no registry entry names.
      await fs.promises.rm(finalStore, { recursive: true, force: true }).catch(() => {});
      await fs.promises.rm(finalPartition, { recursive: true, force: true }).catch(() => {});
    }
    ctx.profiles.unlock(sourceId);
    if (unloaded && runtime && !runtime.dead && typeof ctx.extensions.loadAll === 'function') {
      await Promise.resolve(ctx.extensions.loadAll(runtime)).catch(() => {});
    }
    currentJob.phase = outcome;
    if (job === currentJob) job = null;
    emit(currentJob);
    ctx.profiles.emitChanged();
  }

  return { start, cancel, abort, current, usesProfile, isRunning };
}

module.exports = { create, walk, COPY_OPTIONS, PARTITION_SKIP, EXTENSION_STORAGE };
