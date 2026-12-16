"use strict";
const DEFAULT_TICKET_LOCK_WAIT_MS = 3e4;
function createLocks(dependencies) {
  const { fs, path, ticketsDir, transaction, inTransaction } = dependencies;
  function ticketLockPath(slug, id) {
    return path.join(ticketsDir(slug), "." + path.basename(String(id)) + ".lock");
  }
  const lockSleep = new Int32Array(new SharedArrayBuffer(4));
  function busyWait(ms) {
    Atomics.wait(lockSleep, 0, 0, ms);
  }
  function ticketLockWaitMs() {
    const policy = Reflect.get(globalThis, /* @__PURE__ */ Symbol.for("sidequest.ticket-lock-wait-policy"));
    const waitMs = Number(policy?.waitMs);
    return Number.isFinite(waitMs) && waitMs > 0 ? Math.min(waitMs, DEFAULT_TICKET_LOCK_WAIT_MS) : DEFAULT_TICKET_LOCK_WAIT_MS;
  }
  function testClaimLockDelayMs() {
    const delay = Number(process.env.SIDEQUEST_TEST_CLAIM_LOCK_DELAY_MS);
    return Number.isInteger(delay) && delay > 0 ? delay : 0;
  }
  function newLockOwnerToken() {
    return `${process.pid}-${Date.now()}-${process.hrtime.bigint()}-${Math.random().toString(36).slice(2)}`;
  }
  function readLockOwner(lockPath) {
    try {
      const content = fs.readFileSync(lockPath, "utf8").trim();
      const parsed = JSON.parse(content);
      const pid = Number(parsed?.pid);
      const token = typeof parsed?.token === "string" ? parsed.token : null;
      return Number.isInteger(pid) && pid > 0 ? { pid, token } : null;
    } catch (_) {
      return null;
    }
  }
  function lockOwnerIsAlive(owner) {
    if (!owner || !Number.isInteger(owner.pid) || owner.pid < 1) return null;
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (error) {
      return error?.code === "EPERM";
    }
  }
  function lockCanBeReclaimed(lockPath) {
    const owner = readLockOwner(lockPath);
    const ownerIsAlive = lockOwnerIsAlive(owner);
    if (ownerIsAlive != null) return !ownerIsAlive;
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs > 3e4;
    } catch (_) {
      return true;
    }
  }
  function ownerTokenValue(ownerToken) {
    if (typeof ownerToken === "string") return ownerToken;
    return typeof ownerToken?.token === "string" ? ownerToken.token : null;
  }
  function lockOwnerMatches(lockPath, ownerToken) {
    const owner = readLockOwner(lockPath);
    return ownerTokenValue(ownerToken) != null && owner?.token === ownerTokenValue(ownerToken);
  }
  function acquireLock(lockPath, options = {}) {
    const RETRY_MS = 10;
    const MAX_ATTEMPTS = options.wait === false ? 2 : Number.POSITIVE_INFINITY;
    const deadline = Date.now() + ticketLockWaitMs();
    const ownerToken = newLockOwnerToken();
    for (let attempt = 0; attempt < MAX_ATTEMPTS && (attempt < 2 || Date.now() < deadline); attempt++) {
      try {
        const fd = fs.openSync(lockPath, "wx");
        try {
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: ownerToken }));
        } catch (_) {
          fs.closeSync(fd);
          try {
            fs.unlinkSync(lockPath);
          } catch (_2) {
          }
          return false;
        }
        fs.closeSync(fd);
        return { token: ownerToken, refresh: () => refreshLock(lockPath, ownerToken) };
      } catch (error) {
        if (!error || error.code !== "EEXIST") return false;
        if (lockCanBeReclaimed(lockPath)) {
          try {
            fs.unlinkSync(lockPath);
          } catch (_) {
          }
          continue;
        }
        busyWait(RETRY_MS);
      }
    }
    return false;
  }
  function refreshLock(lockPath, ownerToken) {
    if (!lockOwnerMatches(lockPath, ownerToken)) return { ok: false, reason: "lock_owner_lost" };
    try {
      const now = /* @__PURE__ */ new Date();
      fs.utimesSync(lockPath, now, now);
      return { ok: true };
    } catch (_) {
      return { ok: false, reason: "lock_owner_lost" };
    }
  }
  function releaseLock(lockPath, ownerToken) {
    const RETRY_MS = 5;
    for (let attempt = 0; attempt < 1e3; attempt++) {
      if (!lockOwnerMatches(lockPath, ownerToken)) return { ok: false, reason: "lock_owner_lost" };
      try {
        fs.unlinkSync(lockPath);
        return { ok: true };
      } catch (error) {
        if (!error || !["EACCES", "EBUSY", "EPERM"].includes(error.code)) return { ok: false, reason: "lock_owner_lost" };
        busyWait(RETRY_MS);
      }
    }
    return { ok: false, reason: "lock_owner_lost" };
  }
  function lockOrderViolation(slug, id) {
    const error = new Error(`ticket lock order violation: the file lock for ${String(slug)}/${String(id)} was requested while a board transaction is open. Take ticket file locks before entering the transaction (withTicketLocks for several), never inside it.`);
    error.code = "SIDEQUEST_LOCK_ORDER";
    return error;
  }
  function transactionIsOpen() {
    return typeof inTransaction === "function" && inTransaction() === true;
  }
  function acquireTicketLocks(slug, ids) {
    const ordered = [...new Set((Array.isArray(ids) ? ids : [ids]).map((id) => String(id)))].sort();
    if (transactionIsOpen()) throw lockOrderViolation(slug, ordered.join(","));
    const held = [];
    for (const id of ordered) {
      const lockPath = ticketLockPath(slug, id);
      const token = acquireLock(lockPath);
      if (!token) {
        releaseTicketLocks(held);
        return null;
      }
      held.push({ path: lockPath, token });
    }
    return held;
  }
  function releaseTicketLocks(held) {
    if (!Array.isArray(held)) return;
    for (let index = held.length - 1; index >= 0; index -= 1) releaseLock(held[index].path, held[index].token);
  }
  function withTicketFileLocks(slug, ids, fn) {
    const held = acquireTicketLocks(slug, ids);
    if (!held) return { ok: false, reason: "busy" };
    try {
      return fn();
    } finally {
      releaseTicketLocks(held);
    }
  }
  function withTicketFileLock(slug, id, fn) {
    return withTicketFileLocks(slug, [id], fn);
  }
  function withTicketLocks(slug, ids, fn) {
    return withTicketFileLocks(slug, ids, () => transaction(fn));
  }
  function withTicketLock(slug, id, fn) {
    return withTicketFileLocks(slug, [id], () => transaction(fn));
  }
  return {
    acquireLock,
    acquireTicketLocks,
    busyWait,
    refreshLock,
    releaseLock,
    releaseTicketLocks,
    testClaimLockDelayMs,
    ticketLockPath,
    withTicketFileLock,
    withTicketLock,
    withTicketLocks
  };
}
module.exports = { createLocks };
