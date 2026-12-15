#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { claudeDir } = require('../lib/paths.js');
const { detachNode, tryLock } = require('./lib/detach.js');

const CACHE_MAX_AGE_MS = 60 * 60 * 1000;
const MARKETPLACE_URL = 'https://raw.githubusercontent.com/poindexter12/loadout/main/.claude-plugin/marketplace.json';
const REQUEST_TIMEOUT_MS = 5_000;
// A refresh holds the lock for at most one request; a lock this old belongs to a child that died.
const LOCK_STALE_MS = 30_000;
const DETACHED_FLAG = '--detached';

function cacheFile(environment = process.env) {
  return path.join(claudeDir(environment), 'loadout', 'marketplace-freshness.json');
}

function readCache(fileSystem = fs, environment = process.env) {
  try {
    return JSON.parse(fileSystem.readFileSync(cacheFile(environment), 'utf8'));
  } catch (_) {
    return null;
  }
}

function cacheIsCurrent(cache, now = Date.now()) {
  const checkedAt = Date.parse(cache?.checkedAt || '');
  return Number.isFinite(checkedAt) && now - checkedAt >= 0 && now - checkedAt < CACHE_MAX_AGE_MS;
}

function requestManifest(request = https.get, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const response = request(MARKETPLACE_URL, { headers: { accept: 'application/json' } }, (incoming) => {
      let body = '';
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk) => { body += chunk; });
      incoming.on('end', () => {
        if (incoming.statusCode !== 200) {
          reject(new Error(`unexpected status ${incoming.statusCode}`));
          return;
        }
        try {
          const manifest = JSON.parse(body);
          if (!Array.isArray(manifest.plugins)) throw new Error('plugins array missing');
          resolve(manifest);
        } catch (error) {
          reject(error);
        }
      });
    });
    response.setTimeout(timeoutMs, () => response.destroy(new Error('request timed out')));
    response.on('error', reject);
  });
}

function writeCache(cache, fileSystem = fs, environment = process.env) {
  const destination = cacheFile(environment);
  fileSystem.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.tmp`;
  fileSystem.writeFileSync(temporary, `${JSON.stringify(cache)}\n`, 'utf8');
  fileSystem.renameSync(temporary, destination);
}

async function refreshCache(options = {}) {
  const now = options.now ?? Date.now();
  const existing = readCache(options.fileSystem, options.environment);
  if (cacheIsCurrent(existing, now)) return existing;
  try {
    const manifest = await (options.requestManifest || requestManifest)();
    const cache = { checkedAt: new Date(now).toISOString(), manifest };
    writeCache(cache, options.fileSystem, options.environment);
    return cache;
  } catch (_) {
    const cache = { checkedAt: new Date(now).toISOString(), unavailable: true };
    try {
      writeCache(cache, options.fileSystem, options.environment);
    } catch (_) {
      // The prompt guard still treats an unwritable cache as unknown.
    }
    return cache;
  }
}

function lockFile(environment = process.env) {
  return `${cacheFile(environment)}.lock`;
}

/**
 * Single-flight refresh for the detached child: when another child already holds the lock, or the
 * cache turned current while this one was starting, it does nothing. Returns the cache it left, or null
 * when it skipped.
 */
async function refreshSingleFlight(options = {}) {
  const now = options.now ?? Date.now();
  if (cacheIsCurrent(readCache(options.fileSystem, options.environment), now)) return null;
  let release;
  try {
    release = tryLock(lockFile(options.environment), { staleMs: LOCK_STALE_MS });
  } catch {
    return null;
  }
  if (!release) return null;
  try {
    return await refreshCache(options);
  } finally {
    release();
  }
}

/**
 * SessionStart side: the cache produces no session context, so the hook never waits on the network.
 * A current cache costs one file read and no process; a stale one starts a detached refresh and
 * returns at once (US-10 detach rule).
 */
function refreshInBackground(options = {}) {
  const now = options.now ?? Date.now();
  if (cacheIsCurrent(readCache(options.fileSystem, options.environment), now)) return false;
  return (options.detach || detachNode)(__filename, [DETACHED_FLAG], { env: options.environment });
}

async function main() {
  // The detached child, and any direct run, refresh silently: nothing here writes session output.
  await refreshSingleFlight();
}

if (require.main === module) main().catch(() => {});

module.exports = {
  CACHE_MAX_AGE_MS,
  DETACHED_FLAG,
  LOCK_STALE_MS,
  MARKETPLACE_URL,
  REQUEST_TIMEOUT_MS,
  cacheFile,
  cacheIsCurrent,
  lockFile,
  readCache,
  refreshCache,
  refreshInBackground,
  refreshSingleFlight,
  requestManifest,
  writeCache,
};
