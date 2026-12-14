'use strict';

/**
 * Detach and single-flight helpers for quartermaster hooks (US-10 detach rule).
 *
 * Work that produces no session context must not hold the hook open: the hook spawns a detached child
 * (own process group, stdio ignored, unref'd) and returns. The child never writes to the session's
 * stdout, and it must be idempotent and single-flight, which the lock below provides. Vendored here
 * rather than shared across plugins on purpose: plugins install independently.
 */

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Starts `node <script> ...args` detached from this process. Returns true when the child was spawned.
 * Never throws: a hook that cannot detach simply skips the background work.
 */
function detachNode(script, args = [], options = {}) {
  try {
    const child = (options.spawn || childProcess.spawn)(process.execPath, [script, ...args], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: options.env || process.env,
      cwd: options.cwd,
    });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

/**
 * One attempt at an exclusive lock file. Returns a release function, or null when another live holder
 * has it. A lock older than `staleMs` belongs to a holder that died; it is removed and retried once,
 * after re-checking it is still the same file, so two stealers do not both delete a fresh lock.
 */
function tryLock(lockFile, options = {}) {
  const staleMs = options.staleMs ?? 30_000;
  const now = options.now ?? Date.now;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const descriptor = fs.openSync(lockFile, 'wx');
      try {
        fs.writeSync(descriptor, `${process.pid}\n`);
      } finally {
        fs.closeSync(descriptor);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // Already gone: a stealer judged it stale. Nothing else to undo.
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stat;
      try {
        stat = fs.statSync(lockFile);
      } catch {
        continue; // Released between our open and stat: try again.
      }
      if (now() - stat.mtimeMs < staleMs) return null;
      try {
        const again = fs.statSync(lockFile);
        if (again.ino === stat.ino && again.mtimeMs === stat.mtimeMs) fs.unlinkSync(lockFile);
      } catch {
        // Someone else removed it first; the retry decides.
      }
    }
  }
  return null;
}

/**
 * Waits up to `waitMs` for the lock, polling every `pollMs`. Returns a release function or null.
 */
function acquireLock(lockFile, options = {}) {
  const waitMs = options.waitMs ?? 0;
  const pollMs = options.pollMs ?? 50;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = tryLock(lockFile, options);
    if (release) return release;
    if (Date.now() >= deadline) return null;
    sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

module.exports = { acquireLock, detachNode, sleepSync, tryLock };
