#!/usr/bin/env node
'use strict';

// Probe cache for SessionStart hooks (SQ-481, story US-10). Every process a SessionStart hook execs is a chance to
// stall behind the machine-wide Endpoint Security deadline miss SQ-478 measured, so a probe whose answer rarely
// changes is cached here with a freshness stamp:
//   fresh  -> the cached value is returned and nothing is spawned;
//   stale  -> the cached value is still returned at once, and one detached, single-flight child refreshes it;
//   miss   -> no value exists for this key, so the probe runs live and its answer is stored.
// A miss is the only path that blocks on a probe. Callers put whatever makes an old answer WRONG (not merely old)
// into the key, so a changed key is a miss and never serves an answer that belongs to different inputs.

const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { stateRoot } = require('./paths.js');

// A refresh probe runs for a few seconds at most (doctor: 3s, auth status: 2s per call). A lock older than this
// belongs to a child that died without releasing it, so the next stale read may take it over.
const LOCK_STALE_MS = 60_000;
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function probeCacheDirectory(env = process.env) {
  return path.join(stateRoot(env), 'probe-cache');
}

function digest(value, length = 16) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length);
}

function entryFile(directory, name) {
  return path.join(directory, `${name}.json`);
}

function lockFile(directory, name) {
  return path.join(directory, `${name}.lock`);
}

function readEntry(directory, name, fileSystem = fs) {
  try {
    const entry = JSON.parse(fileSystem.readFileSync(entryFile(directory, name), 'utf8'));
    return entry && typeof entry === 'object' && typeof entry.key === 'string' && Number.isFinite(entry.at) && 'value' in entry
      ? entry
      : null;
  } catch (_) {
    return null;
  }
}

function writeEntry(directory, name, key, value, now = Date.now(), fileSystem = fs) {
  try {
    fileSystem.mkdirSync(directory, { recursive: true });
    const destination = entryFile(directory, name);
    const temporary = `${destination}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fileSystem.writeFileSync(temporary, `${JSON.stringify({ key, at: now, value })}\n`, 'utf8');
    fileSystem.renameSync(temporary, destination);
    return true;
  } catch (_) {
    // An unwritable cache only costs the next start a live probe.
    return false;
  }
}

function entryState(entry, key, ttlMs, now = Date.now()) {
  if (!entry || entry.key !== key) return 'miss';
  const ttl = typeof ttlMs === 'function' ? ttlMs(entry.value) : ttlMs;
  const age = now - entry.at;
  return age >= 0 && age < ttl ? 'fresh' : 'stale';
}

function acquireLock(file, now, fileSystem = fs) {
  try {
    fileSystem.writeFileSync(file, String(now), { flag: 'wx' });
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') return false;
  }
  try {
    const stamp = Number(fileSystem.readFileSync(file, 'utf8'));
    if (Number.isFinite(stamp) && now - stamp >= 0 && now - stamp < LOCK_STALE_MS) return false;
    fileSystem.rmSync(file, { force: true });
    fileSystem.writeFileSync(file, String(now), { flag: 'wx' });
    return true;
  } catch (_) {
    return false;
  }
}

function encodeJob(job) {
  return Buffer.from(JSON.stringify(job), 'utf8').toString('base64');
}

function decodeJob(encoded) {
  return JSON.parse(Buffer.from(String(encoded), 'base64').toString('utf8'));
}

// Starts at most one detached refresh per cache entry. The child gets no stdio (it can never write to the session's
// stdout), its own process group, and is unref'd so the hook exits without waiting for it.
function scheduleRefresh({ directory, name, refresh, now = Date.now(), spawn = childProcess.spawn, fileSystem = fs }) {
  if (!refresh?.module || !refresh?.exportName) return false;
  try {
    fileSystem.mkdirSync(directory, { recursive: true });
  } catch (_) {
    return false;
  }
  const lock = lockFile(directory, name);
  if (!acquireLock(lock, now, fileSystem)) return false;
  try {
    const job = { directory, name, lock, module: refresh.module, exportName: refresh.exportName, args: refresh.args || [] };
    const child = spawn(process.execPath, [__filename, encodeJob(job)], { detached: true, stdio: 'ignore', windowsHide: true });
    child?.unref?.();
    return true;
  } catch (_) {
    fileSystem.rmSync(lock, { force: true });
    return false;
  }
}

function cachedProbe({
  directory,
  name,
  key,
  ttlMs,
  live,
  cacheable = () => true,
  refresh = null,
  now = Date.now(),
  spawn,
  fileSystem = fs,
}) {
  const entry = readEntry(directory, name, fileSystem);
  const state = entryState(entry, key, ttlMs, now);
  if (state === 'fresh') return { state, value: entry.value, refreshScheduled: false };
  if (state === 'stale') {
    const refreshScheduled = scheduleRefresh({ directory, name, refresh, now, spawn, fileSystem });
    return { state, value: entry.value, refreshScheduled };
  }
  const value = live();
  if (cacheable(value)) writeEntry(directory, name, key, value, now, fileSystem);
  return { state, value, refreshScheduled: false };
}

// Runs inside the detached child. The refresh export returns { key, value } computed from the child's own
// environment, or null to leave the entry alone. Only modules inside this plugin are loaded.
function runRefreshJob(job, fileSystem = fs) {
  try {
    const modulePath = path.resolve(String(job.module));
    if (!modulePath.startsWith(`${PLUGIN_ROOT}${path.sep}`)) return false;
    const refresh = require(modulePath)[job.exportName];
    if (typeof refresh !== 'function') return false;
    const result = refresh(...(Array.isArray(job.args) ? job.args : []));
    if (!result || typeof result.key !== 'string') return false;
    return writeEntry(job.directory, job.name, result.key, result.value, Date.now(), fileSystem);
  } catch (_) {
    return false;
  } finally {
    try {
      fileSystem.rmSync(job.lock, { force: true });
    } catch (_) {
      // The lock goes stale on its own after LOCK_STALE_MS.
    }
  }
}

module.exports = {
  LOCK_STALE_MS,
  cachedProbe,
  decodeJob,
  digest,
  encodeJob,
  entryFile,
  entryState,
  lockFile,
  probeCacheDirectory,
  readEntry,
  runRefreshJob,
  scheduleRefresh,
  writeEntry,
};

// Runs after module.exports is complete: the refresh module loaded below requires this file back, and must see
// its full exports rather than a partial object from inside a circular load.
if (require.main === module) {
  try {
    runRefreshJob(decodeJob(process.argv[2]));
  } catch (_) {
    // A refresh child has no audience: it never writes to stdout or stderr.
  }
}
