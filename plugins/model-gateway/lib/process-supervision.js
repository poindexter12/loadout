'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const {
  CLAUDE_CONFIG_DIR, CLI_PATH, DEFAULT_GATEWAY_PORTS, LEGACY_SHIM_PORT, LOGS, PROXY_BIN, PROXY_PORT, PUBLIC_SHIM_PORT,
  derivedGatewayPorts, physicalConfigDir, resolveNewestInstalledCliPath, SHIM_PORT, STATE,
} = require('./runtime.js');
const { recordGatewayLifecycle } = require('./lifecycle-diagnostics.js');

// Every rejection carries the three facts a caller needs to tell one failure from
// another: how long it took, whether any response headers arrived first, and whether
// the socket came back out of a keep-alive pool. Without them a `catch` can only
// report "it failed", which is how an /v1/models probe managed a ~50% false-negative
// rate for eleven days without anyone being able to name the cause (SQ-63).
function annotateFetchFailure(error, { url, startedAt, headersReceived, reusedSocket }) {
  if (!error || typeof error !== 'object') return error;
  if (error.fetchUrl === undefined) error.fetchUrl = url;
  if (error.elapsedMs === undefined) error.elapsedMs = Date.now() - startedAt;
  if (error.reusedSocket === undefined) error.reusedSocket = reusedSocket === true;
  if (error.phase === undefined) error.phase = headersReceived ? 'reading the response body' : 'before any response headers';
  return error;
}

// SQ-346: port 0 means "no listener assigned yet", never "the default port". Node's
// http client disagrees: an explicit `:0` in the URL arrives as the number 0, and
// `options.port = options.port || defaultPort || 80` turns that falsy 0 into 80. So a
// probe aimed at an unassigned port silently interrogates whatever answers on :80 and
// reports the gateway healthy on the strength of an unrelated server. On this project's
// macOS host that is a local nginx returning 200 to every path, which is why six
// ensure/lock/guardian tests failed here and passed on a CI runner with nothing on :80.
// A raw `net.connect` to port 0 fails with EADDRNOTAVAIL, so the socket layer already
// agrees; only the HTTP layer's default-port fallback needs blocking.
function isProbeablePort(port) {
  const value = Number(port);
  return Number.isInteger(value) && value > 0 && value <= 65535;
}

function unassignedPortOf(url) {
  try { return new URL(String(url)).port === '0'; } catch { return false; }
}

function unassignedPortError(url) {
  const error = new Error(`no port assigned: ${url}`);
  error.code = 'EADDRNOTAVAIL';
  error.unassignedPort = true;
  return error;
}

function fetchUrl(url, { timeout = 15000, headers = {} } = {}) {
  if (unassignedPortOf(url)) {
    const startedAt = Date.now();
    return Promise.reject(annotateFetchFailure(unassignedPortError(url), {
      url, startedAt, headersReceived: false, reusedSocket: false,
    }));
  }
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const startedAt = Date.now();
    let headersReceived = false;
    const fail = (error) => reject(annotateFetchFailure(error, {
      url, startedAt, headersReceived, reusedSocket: req?.reusedSocket,
    }));
    // agent:false: a probe must never ride a pooled keep-alive socket (SQ-239). The
    // guardian polls every 5000ms, exactly Node's global-agent idle timeout, so the
    // free socket's idle timer fired into the reused request and failed it after
    // 0-1ms ("no answer within 2000ms ... on a reused keep-alive socket"), and after
    // a sleep a pooled socket can be dead while the clock that would retire it paused.
    const req = mod.get(url, { agent: false, headers: { 'user-agent': 'model-gateway', ...headers } }, (res) => {
      headersReceived = true;
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchUrl(res.headers.location, { timeout, headers }));
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on('error', fail);
    });
    req.on('error', fail);
    // A timeout must be machine-distinguishable from a refused or reset connection,
    // so it gets a code and its own budget rather than only a message.
    req.setTimeout(timeout, () => {
      const error = new Error('timeout: ' + url);
      error.code = 'ETIMEDOUT';
      error.timeoutMs = timeout;
      req.destroy(error);
    });
  });
}

// Renders an annotated fetch rejection as one operator-readable clause. Four different
// root causes have to read differently here: a probe that ran out of time, a refused
// connection, a reset mid-body, and anything else.
function describeFetchFailure(error) {
  if (!error) return 'failed with no error';
  const cause = error.code === 'ETIMEDOUT'
    ? `no answer within ${error.timeoutMs ?? '?'}ms`
    : `${error.code || error.name || 'Error'}: ${error.message}`;
  const where = error.phase ? ` ${error.phase}` : '';
  const socket = error.reusedSocket ? ' on a reused keep-alive socket' : '';
  const elapsed = typeof error.elapsedMs === 'number' ? ` after ${error.elapsedMs}ms` : '';
  return `${cause}${where}${socket}${elapsed}`;
}

function portListening(port, timeout = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(timeout, () => done(false));
  });
}

// Catalog refresh and startup recovery both need to tolerate a busy shim. This matches
// the /v1/models request budget used by catalog writes, rather than rejecting a shim
// that has answered health checks a little slower than the old one-second probe.
const SHIM_HEALTH_TIMEOUT_MS = 3000;

// The /healthz body when the shim on `port` answers 200, else null. A 200 with
// an unparsable body still counts as healthy (an empty identity).
async function shimHealthOnPort(port, { timeout = SHIM_HEALTH_TIMEOUT_MS, fetch = fetchUrl } = {}) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { timeout });
    if (response.status !== 200) return null;
    try { return JSON.parse(response.body.toString()) || {}; } catch { return {}; }
  } catch { return null; }
}

async function shimHealthy() {
  return (await shimHealthOnPort(SHIM_PORT)) !== null;
}

function pidFile(name) { return path.join(STATE, name + '.pid'); }
function pidRecordFile(name) { return path.join(STATE, name + '.pid.json'); }
function removePid(name, expectedPid = null) {
  if (expectedPid !== null && readPid(name) !== expectedPid) return false;
  try { fs.rmSync(pidFile(name)); } catch {}
  try { fs.rmSync(pidRecordFile(name)); } catch {}
  return true;
}
function readPid(name) {
  try { return Number(fs.readFileSync(pidFile(name), 'utf8').trim()) || null; } catch { return null; }
}
function readPidRecord(name) {
  const pid = readPid(name);
  if (!pid) return null;
  try {
    const record = JSON.parse(fs.readFileSync(pidRecordFile(name), 'utf8'));
    return record?.pid === pid ? record : null;
  } catch { return null; }
}
// SQ-476: every pid record names the gateway it belongs to -- the ports and
// state dir of the process that started it, which a supervised child inherits
// through its environment. Two callers sharing this state dir can derive
// different ports, and a record that stored none let the one that saw nothing
// on its own port reap a healthy gateway listening on the other.
function gatewayRecordIdentity() {
  return { shimPort: PUBLIC_SHIM_PORT, proxyPort: PROXY_PORT, stateDir: STATE };
}
function validPort(value) {
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : null;
}
// Records written before SQ-476 carry no ports; null means "unknown port".
function recordedGatewayPorts(record) {
  const shimPort = validPort(record?.shimPort);
  return shimPort ? { shimPort, proxyPort: validPort(record.proxyPort), stateDir: record.stateDir || null } : null;
}
function pidRecordBody(pid, process, identity) {
  return {
    pid,
    command: process?.command || null,
    startedAt: process?.startedAt || null,
    ...(identity || {}),
  };
}
function writePidRecord(name, pid, { identity = gatewayRecordIdentity() } = {}) {
  const process = processInfoSync(pid);
  fs.writeFileSync(pidFile(name), String(pid));
  fs.writeFileSync(pidRecordFile(name), JSON.stringify(pidRecordBody(pid, process, identity)));
}
async function writePidRecordAsync(name, pid, { inspectProcess, probeChildren = null, stillActive = () => true, identity = gatewayRecordIdentity() } = {}) {
  fs.writeFileSync(pidFile(name), String(pid));
  const readProcess = inspectProcess || ((processPid) => processInfoAsync(processPid, { probeChildren }));
  const process = await readProcess(pid);
  if (!stillActive() || readPid(name) !== pid) return;
  fs.writeFileSync(pidRecordFile(name), JSON.stringify(pidRecordBody(pid, process, identity)));
}
function processDescription(process) {
  return process?.command || 'not a gateway process';
}
function recordMatchesProcess(record, pid, process) {
  return Boolean(record && record.pid === pid && (
    (record.command && record.command === process.command)
    || (record.startedAt && record.startedAt === process.startedAt)
  ));
}
function proxyRecordNeedsBinaryIdentity(record, pid) {
  return !record || (record.pid === pid && !record.command && !record.startedAt);
}
function retirePidRecord(name, pid, process, report = console.error) {
  const reason = process
    ? `PID ${pid} no longer belongs to this gateway: ${processDescription(process)}`
    : `PID ${pid} is gone`;
  report(`model-gateway: pid record ${name} retired because ${reason}`);
  removePid(name);
}
// The rewriter did not start this process, so its own ports say nothing about
// the gateway the PID serves: keep the ports the old record named, or leave the
// rewritten record portless (unknown) when it named none.
function rewritePidRecord(name, pid, process, report = console.error) {
  report(`model-gateway: pid record ${name} rewritten for replaced PID ${pid}: ${processDescription(process)}`);
  writePidRecord(name, pid, { identity: recordedGatewayPorts(readPidRecord(name)) });
}
function commandExecutable(command) {
  return String(command).match(/^\s*(?:"([^"]+)"|(\S+))/)?.slice(1).find(Boolean) || null;
}
function commandIncludesFile(command, filePath) {
  const normalizedFilePath = normalizedPath(filePath);
  if (String(command).replace(/[\\/]+/g, '/').toLowerCase().includes(normalizedFilePath)) return true;
  const executable = commandExecutable(command);
  return Boolean(executable && normalizedPath(executable) === normalizedFilePath);
}
function processRunsThisProxyBinary(process, proxyBinary = PROXY_BIN) {
  return Boolean(process && commandIncludesFile(process.command, proxyBinary));
}
function processBelongsToThisInstall(process) {
  return Boolean(process && installBelongsToThisPlugin(gatewayInstallRootFromCommand(process.command)));
}
function proxyRunsUnderRecordedGuardian(process) {
  const guardianPid = readPid('guardian');
  if (!guardianPid || guardianPid === process?.pid) return false;
  return processIsOwnedByThisInstall(guardianPid, { record: readPidRecord('guardian'), name: 'guardian' })
    && isDescendantOf(process.pid, guardianPid);
}
function processIsOwnedByThisInstall(pid, { record = null, name = null } = {}) {
  const process = processInfoSync(pid);
  if (!process) return false;
  if (processBelongsToThisInstall(process)) return !record || recordMatchesProcess(record, pid, process);
  return name === 'proxy' && processRunsThisProxyBinary(process) && (
    recordMatchesProcess(record, pid, process)
    || proxyRecordNeedsBinaryIdentity(record, pid)
    || proxyRunsUnderRecordedGuardian(process)
  );
}
function recordedGatewayPid(name, { report = console.error } = {}) {
  const pid = readPid(name);
  if (!pid) return null;
  const record = readPidRecord(name);
  const process = processInfoSync(pid);
  if (!process) {
    retirePidRecord(name, pid, null, report);
    return null;
  }
  if (processIsOwnedByThisInstall(pid, { record, name })) {
    if (!record) rewritePidRecord(name, pid, process, report);
    return pid;
  }
  if (processBelongsToThisInstall(process)) {
    rewritePidRecord(name, pid, process, report);
    return pid;
  }
  retirePidRecord(name, pid, process, report);
  return null;
}
function recordedGatewayPids(options) {
  return [...new Set(['guardian', 'shim', 'proxy'].map((name) => recordedGatewayPid(name, options)).filter(Boolean))];
}
// `signal` escalates a stop this process already asked for politely (SIGKILL after a
// SIGTERM that ran over its budget).
function killPid(pid, options = {}) {
  if (!pid || !processIsOwnedByThisInstall(pid, options)) return false;
  try { process.kill(pid, options.signal || 'SIGTERM'); } catch {}
  return true;
}
function stopProcess(name, options) {
  const pid = recordedGatewayPid(name, options);
  if (pid) killPid(pid, { name, record: readPidRecord(name) });
  removePid(name);
}
function recordStopRequest(operation, name) {
  const pid = recordedGatewayPid(name);
  if (!pid) return;
  const component = name === 'guardian' ? 'supervisor' : name;
  recordGatewayLifecycle(`${operation}-${component}-stop-requested`, {
    component: 'controller',
    pid: process.pid,
    child: { component, pid },
    signal: 'SIGTERM',
  });
}
function commandResultSync(command, commandArgs) {
  return spawnSync(command, commandArgs, { encoding: 'utf8', windowsHide: true });
}
const DARWIN = process.platform === 'darwin';
const DARWIN_NETSTAT_ARGS = ['-anv', '-p', 'tcp'];
// On macOS `lsof` walks every process's descriptor table to answer a port
// query, which takes seconds on a loaded host and overruns the probe budget,
// so a plainly inspectable listener came back as an unconfirmed owner
// (SQ-161). `netstat -anv -p tcp` reads the socket table in tens of
// milliseconds and names the owner in its process:pid column, so darwin asks
// it first and only falls back to lsof when it has no answer. The process
// name in that column is truncated and may contain spaces, so the row is
// matched by shape rather than split on whitespace.
function listenerPidFromDarwinNetstat(output, port) {
  const pattern = new RegExp(`^tcp\\d*\\s+\\d+\\s+\\d+\\s+\\S+\\.${port}\\s+\\S+\\s+LISTEN\\s+(?:\\d+\\s+){4}(?:.*?):(\\d+)(?:\\s|$)`, 'm');
  return Number(String(output).match(pattern)?.[1]) || null;
}
function listeningSocketInodesInProc(port) {
  if (process.platform !== 'linux') return new Set();
  const portSuffix = `:${Number(port).toString(16).padStart(4, '0').toUpperCase()}`;
  const inodes = new Set();
  for (const tablePath of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of fs.readFileSync(tablePath, 'utf8').trim().split(/\r?\n/).slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields[1]?.endsWith(portSuffix) && fields[3] === '0A' && fields[9]) inodes.add(fields[9]);
      }
    } catch {}
  }
  return inodes;
}
function processOwningPortInProc(port) {
  const inodes = listeningSocketInodesInProc(port);
  if (!inodes.size) return null;
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        // /proc is always POSIX-shaped. This function only ever runs when
        // process.platform === 'linux' (checked in the async twin below and by
        // listeningSocketInodesInProc above), and path.posix.join states that
        // layout outright rather than depending on the host's path flavor.
        for (const descriptor of fs.readdirSync(path.posix.join('/proc', entry, 'fd'))) {
          const target = fs.readlinkSync(path.posix.join('/proc', entry, 'fd', descriptor));
          if (inodes.has(target.match(/^socket:\[(\d+)\]$/)?.[1])) return Number(entry);
        }
      } catch {}
    }
  } catch {}
  return null;
}
function processOwningPortSync(port) {
  if (!port) return null;
  if (DARWIN) {
    const netstat = commandResultSync('netstat', DARWIN_NETSTAT_ARGS);
    const pid = netstat.status === 0 ? listenerPidFromDarwinNetstat(netstat.stdout, port) : null;
    if (pid) return pid;
  }
  const result = commandResultSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
  const ownerPid = result.status === 0 ? Number(String(result.stdout).trim().split(/\s+/)[0]) || null : null;
  return ownerPid || processOwningPortInProc(port);
}
function processInfoFromOutput(output) {
  const match = String(output).match(/^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/m);
  return match ? { command: match[4], parentPid: Number(match[2]) || null, pid: Number(match[1]), startedAt: match[3] } : null;
}
function processInfoSync(pid) {
  if (!pid) return null;
  const result = commandResultSync('ps', ['-p', String(pid), '-o', 'pid=,ppid=,lstart=,args=']);
  return result.status === 0 ? processInfoFromOutput(result.stdout) : null;
}
function processTableFromOutput(output) {
  return new Map(String(output).trim().split(/\r?\n/).map((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/);
    return match ? [Number(match[1]), { command: match[4], parentPid: Number(match[2]) || null, pid: Number(match[1]), startedAt: match[3] }] : null;
  }).filter(Boolean));
}
function processTableSync() {
  const result = commandResultSync('ps', ['-eo', 'pid=,ppid=,lstart=,args=']);
  return result.status === 0 ? processTableFromOutput(result.stdout) : null;
}
function probeTimeoutMs() {
  return Math.max(1, Number(process.env.CODEX_GATEWAY_PROBE_TIMEOUT_MS) || 2000);
}
function waitForProbeChildClose(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('close', finish);
    child.once('error', finish);
    if (child.exitCode != null || child.signalCode != null) finish();
  });
}
function probeChildClosedWithin(closed, timeout = 250) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeout);
    timer.unref?.();
    void closed.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
async function stopProbeChild(child, closed) {
  if (child?.pid) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    if (!(await probeChildClosedWithin(closed))) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
    }
  }
  await closed;
}
function stopProbeChildSync(child) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
}
function createProbeChildRegistry() {
  const children = new Map();
  let queue = Promise.resolve();
  let stopping = false;
  function run(runProbe) {
    const queued = queue.then(() => stopping
      ? { status: null, stdout: '', stderr: '', timedOut: true }
      : runProbe());
    queue = queued.catch(() => {});
    return queued;
  }
  function track(child) {
    const closed = waitForProbeChildClose(child);
    children.set(child, closed);
    void closed.then(() => children.delete(child));
    return closed;
  }
  async function stop() {
    stopping = true;
    await Promise.all([...children].map(([child, closed]) => stopProbeChild(child, closed)));
    await queue;
  }
  function stopSync() {
    stopping = true;
    for (const child of children.keys()) stopProbeChildSync(child);
  }
  return { run, stop, stopSync, track };
}
function commandResultAsync(command, commandArgs, { timeout = probeTimeoutMs(), spawnProcess = spawn, probeChildren = null, queued = false } = {}) {
  if (probeChildren && !queued) {
    return probeChildren.run(() => commandResultAsync(command, commandArgs, { timeout, spawnProcess, probeChildren, queued: true }));
  }
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child;
    let closed;
    try {
      // Detached, so a timed-out probe can be signalled as a process group
      // (stopProbeChild) and never leave a grandchild holding the pipe open.
      child = spawnProcess(command, commandArgs, { detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      closed = probeChildren ? probeChildren.track(child) : waitForProbeChildClose(child);
    } catch (error) {
      finish({ status: null, stdout, stderr: String(error), timedOut: false });
      return;
    }
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => finish({ status: null, stdout, stderr: `${stderr}${error}`, timedOut: false }));
    child.once('close', (status) => finish({ status, stdout, stderr, timedOut }));
    timer = setTimeout(() => {
      timedOut = true;
      void stopProbeChild(child, closed).then(
        () => finish({ status: null, stdout, stderr, timedOut: true }),
        () => finish({ status: null, stdout, stderr, timedOut: true }),
      );
    }, timeout);
    timer.unref?.();
  });
}
// Keep Linux discovery working without lsof, including in lifecycle/recovery
// probes. Yield during the /proc walk and share the caller's deadline instead
// of blocking the supervisor's health endpoint with synchronous filesystem IO.
async function processOwningPortInProcAsync(port, { timeout = probeTimeoutMs(), now = Date.now, fsImpl = fs.promises } = {}) {
  if (process.platform !== 'linux') return null;
  const deadline = now() + timeout;
  const portSuffix = `:${Number(port).toString(16).padStart(4, '0').toUpperCase()}`;
  const inodes = new Set();
  for (const tablePath of ['/proc/net/tcp', '/proc/net/tcp6']) {
    if (now() >= deadline) return undefined;
    try {
      for (const line of (await fsImpl.readFile(tablePath, 'utf8')).trim().split(/\r?\n/).slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields[1]?.endsWith(portSuffix) && fields[3] === '0A' && fields[9]) inodes.add(fields[9]);
      }
    } catch {}
  }
  if (!inodes.size) return null;
  try {
    for (const entry of await fsImpl.readdir('/proc')) {
      if (now() >= deadline) return undefined;
      if (!/^\d+$/.test(entry)) continue;
      try {
        // See the sync twin above: /proc is always POSIX-shaped, so the layout
        // is stated with path.posix.join rather than the host's path flavor.
        for (const descriptor of await fsImpl.readdir(path.posix.join('/proc', entry, 'fd'))) {
          if (now() >= deadline) return undefined;
          const target = await fsImpl.readlink(path.posix.join('/proc', entry, 'fd', descriptor));
          if (inodes.has(target.match(/^socket:\[(\d+)\]$/)?.[1])) return Number(entry);
        }
      } catch {}
    }
  } catch {}
  return null;
}
async function processOwningPortAsync(port, { commandResult = commandResultAsync, probeChildren = null, timeout = probeTimeoutMs(), now = Date.now, procOwner = processOwningPortInProcAsync } = {}) {
  if (!port) return null;
  const deadline = now() + timeout;
  if (DARWIN) {
    const netstat = await commandResult('netstat', DARWIN_NETSTAT_ARGS, { probeChildren, timeout });
    const pid = !netstat.timedOut && netstat.status === 0 ? listenerPidFromDarwinNetstat(netstat.stdout, port) : null;
    if (pid) return pid;
    if (now() >= deadline) return undefined;
  }
  const result = await commandResult('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { probeChildren, timeout: Math.max(1, deadline - now()) });
  if (result.timedOut) return undefined;
  const pid = result.status === 0 ? Number(String(result.stdout).trim().split(/\s+/)[0]) || null : null;
  if (pid) return pid;
  if (now() >= deadline) return undefined;
  return procOwner(port, { timeout: deadline - now(), now });
}
async function processInfoAsync(pid, { commandResult = commandResultAsync, probeChildren = null, timeout } = {}) {
  if (!pid) return null;
  const result = await commandResult('ps', ['-p', String(pid), '-o', 'pid=,ppid=,lstart=,args='], { probeChildren, timeout });
  if (result.timedOut) return undefined;
  return result.status === 0 ? processInfoFromOutput(result.stdout) : null;
}
async function processTableAsync({ commandResult = commandResultAsync, probeChildren = null } = {}) {
  const result = await commandResult('ps', ['-eo', 'pid=,ppid=,lstart=,args='], { probeChildren });
  if (result.timedOut) return undefined;
  return result.status === 0 ? processTableFromOutput(result.stdout) : null;
}
function gatewayInstallRoot() {
  return path.resolve(path.join(CLI_PATH, '..', '..'));
}
function resolvedPhysicalPath(filePath) {
  const absolutePath = path.resolve(filePath);
  try { return fs.realpathSync.native(absolutePath); } catch { return absolutePath; }
}
function normalizedPath(filePath) {
  return resolvedPhysicalPath(filePath).replace(/[\\/]+/g, '/').toLowerCase();
}
function gatewayInstallRootFromCommand(command) {
  const match = String(command).match(/(?:^|\s)(?:"([^"]*model-gateway(?:[\\/]\d+\.\d+\.\d+)?[\\/]bin[\\/]model-gateway\.js)"|'([^']*model-gateway(?:[\\/]\d+\.\d+\.\d+)?[\\/]bin[\\/]model-gateway\.js)'|([^\s]*model-gateway(?:[\\/]\d+\.\d+\.\d+)?[\\/]bin[\\/]model-gateway\.js))/i);
  const cliPath = match?.slice(1).find(Boolean);
  return cliPath ? path.resolve(path.join(cliPath, '..', '..')) : null;
}
function pluginCacheIdentity(installRoot) {
  if (!installRoot) return null;
  const physicalInstallRoot = resolvedPhysicalPath(installRoot);
  if (!/^\d+\.\d+\.\d+$/.test(path.basename(physicalInstallRoot))) return null;
  const pluginRoot = path.dirname(physicalInstallRoot);
  const marketplaceRoot = path.dirname(pluginRoot);
  const cacheRoot = path.dirname(marketplaceRoot);
  if (path.basename(pluginRoot).toLowerCase() !== 'model-gateway'
    || path.basename(cacheRoot).toLowerCase() !== 'cache'
    || path.basename(path.dirname(cacheRoot)).toLowerCase() !== 'plugins') return null;
  return normalizedPath(pluginRoot);
}
function installBelongsToThisPlugin(installRoot, currentInstallRoot = gatewayInstallRoot()) {
  if (!installRoot) return false;
  if (normalizedPath(installRoot) === normalizedPath(currentInstallRoot)) return true;
  const installIdentity = pluginCacheIdentity(installRoot);
  const currentIdentity = pluginCacheIdentity(currentInstallRoot);
  return Boolean(installIdentity && currentIdentity && installIdentity === currentIdentity);
}
function portOwner(port = PUBLIC_SHIM_PORT) {
  const pid = processOwningPortSync(port);
  if (!pid) return null;
  const process = processInfoSync(pid);
  return { installRoot: process ? gatewayInstallRootFromCommand(process.command) : null, pid };
}
// Absence of a discovered PID is not evidence that a bound port is free.
// Only same-install may receive control HTTP; unowned permits startup/record
// cleanup. Unknown is retryable, and never authorizes a lifecycle mutation.
async function resolvePortOwner(port = PUBLIC_SHIM_PORT, {
  owner = processOwningPortAsync,
  inspectProcess = processInfoAsync,
  listening = portListening,
  belongsToThisInstall = installBelongsToThisPlugin,
  probeChildren = null,
  timeout = probeTimeoutMs(),
  now = Date.now,
} = {}) {
  const deadline = now() + timeout;
  const remainingTimeout = () => Math.max(1, deadline - now());
  let lastPid = null;
  for (let attempt = 0; attempt < 2 && now() < deadline; attempt += 1) {
    try {
      if (!(await listening(port, remainingTimeout()))) return { state: 'unowned', pid: null };
      const pid = await owner(port, { probeChildren, timeout: remainingTimeout() });
      if (!pid) continue;
      const previousPid = lastPid;
      lastPid = pid;
      if (now() >= deadline) break;
      const process = await inspectProcess(pid, { probeChildren, timeout: remainingTimeout() });
      if (!process) continue;
      const installRoot = gatewayInstallRootFromCommand(process.command);
      if (!installRoot) continue;
      // A changing PID during an inconclusive inspection needs a fresh attempt.
      if (previousPid && previousPid !== pid) break;
      return { state: belongsToThisInstall(installRoot) ? 'same-install' : 'foreign-install', installRoot, pid };
    } catch { /* discovery failure remains unknown and retryable */ }
  }
  return { state: 'unknown', pid: lastPid };
}
function unknownPortOwnerReason(owner, port = PUBLIC_SHIM_PORT) {
  return `could not confirm the owner of :${port} (last observed PID ${owner.pid || 'unknown'}); left the listener untouched. Retry ensure or stop after process inspection is available; do not kill an unconfirmed listener`;
}
function portOwnerRefusal(owner, port = PUBLIC_SHIM_PORT) {
  if (owner.state === 'same-install' || owner.state === 'unowned') return null;
  return owner.state === 'foreign-install' ? foreignPortOwnerReason(owner, port) : unknownPortOwnerReason(owner, port);
}
function foreignPortOwner(port = PUBLIC_SHIM_PORT) {
  const owner = portOwner(port);
  if (!owner || installBelongsToThisPlugin(owner.installRoot)) return null;
  return owner;
}
// The refusal itself is correct and stays: never stop or signal another install
// root's process, which is usually another account's gateway (SQ-175). What it
// must also say is that `ensure` cannot clear it, and what does.
function foreignOwnerRemedy(port = PUBLIC_SHIM_PORT) {
  return `that listener is another install's gateway (usually another Claude account's) and is left running. This config dir (${STATE}) needs its own ports: set CODEX_GATEWAY_PORT and CODEX_GATEWAY_PROXY_PORT to a free pair for it, or stop that gateway from the account that owns it, then run ensure again (:${port} is this config dir's port, not a shared one)`;
}
function foreignPortOwnerReason(owner, port = PUBLIC_SHIM_PORT) {
  return `refusing to stop PID ${owner.pid} on :${port}; it belongs to a different install root (${owner.installRoot || 'unknown'}), not ${gatewayInstallRoot()}; ${foreignOwnerRemedy(port)}`;
}
// Whose shim answered /healthz on this account's port. A shim reports the STATE
// dir it serves, so a foreign answer is caught even when its version is newer
// than ours. Shims from before SQ-175 report no identity; for those, only the
// already-not-ready path (a version mismatch) pays for a process-table lookup,
// because that is exactly the case that was misreported as "stale shim version"
// with `ensure` as the remedy, while `ensure` could only refuse.
function foreignShimOwner({
  health,
  servingVersionMatches,
  stateDir = STATE,
  lookup = () => foreignPortOwner(PUBLIC_SHIM_PORT),
} = {}) {
  if (!health?.ok) return null;
  if (typeof health.stateDir === 'string' && health.stateDir) {
    if (normalizedPath(health.stateDir) === normalizedPath(stateDir)) return null;
    return { pid: health.supervisorPid || health.pid || null, installRoot: health.installRoot || null, stateDir: health.stateDir };
  }
  if (servingVersionMatches) return null;
  try {
    const owner = lookup();
    return owner ? { pid: owner.pid || null, installRoot: owner.installRoot || null, stateDir: null } : null;
  } catch { return null; }
}
function foreignShimOwnerMessage(owner, port = PUBLIC_SHIM_PORT) {
  const who = [owner?.pid ? `PID ${owner.pid}` : null, owner?.installRoot || owner?.stateDir || 'unknown install root'].filter(Boolean).join(', ');
  return `Codex dispatch refused: this account's gateway port :${port} is held by a shim supervisor from a different install root (${who}), not this account's gateway. This is not a stale shim version, and \`ensure\` cannot replace it: ${foreignOwnerRemedy(port)}. No Anthropic fallback was used.`;
}
function isDescendantInProcessTable(pid, ancestorPid, processes) {
  const visited = new Set();
  let currentPid = pid;
  while (currentPid && !visited.has(currentPid)) {
    if (currentPid === ancestorPid) return true;
    visited.add(currentPid);
    currentPid = processes.get(currentPid)?.parentPid || null;
  }
  return false;
}
function isDescendantOf(pid, ancestorPid) {
  const processes = processTableSync();
  return Boolean(processes && isDescendantInProcessTable(pid, ancestorPid, processes));
}
async function isDescendantOfAsync(pid, ancestorPid, { processTable = processTableAsync } = {}) {
  const processes = await processTable();
  return processes ? isDescendantInProcessTable(pid, ancestorPid, processes) : undefined;
}
async function processIsOwnedByThisInstallAsync(pid, { record = null, name = null, inspectProcess, probeChildren = null } = {}) {
  const readProcess = inspectProcess || ((processPid) => processInfoAsync(processPid, { probeChildren }));
  const process = await readProcess(pid);
  if (!process) return process === undefined ? undefined : false;
  if (processBelongsToThisInstall(process)) return !record || recordMatchesProcess(record, pid, process);
  return name === 'proxy' && processRunsThisProxyBinary(process) && (
    recordMatchesProcess(record, pid, process) || proxyRecordNeedsBinaryIdentity(record, pid)
  );
}
async function killPidAsync(pid, { trusted = false, ...ownershipOptions } = {}) {
  const owned = trusted ? true : await processIsOwnedByThisInstallAsync(pid, ownershipOptions);
  if (owned !== true) return owned;
  try { process.kill(pid, 'SIGTERM'); } catch {}
  return true;
}
function samePhysicalDir(a, b) {
  return normalizedPath(physicalConfigDir(a)) === normalizedPath(physicalConfigDir(b));
}
// A shim that reports identity must be this state dir's and this guardian's.
// One that reports none (pre-SQ-175) is trusted only on the port its record
// names, never on a port merely guessed for a portless record.
function healthBelongsToRecordedGuardian(health, { guardianPid, stateDir = STATE, portIsRecorded }) {
  const reportsStateDir = typeof health?.stateDir === 'string' && health.stateDir;
  const reportsSupervisor = Number.isInteger(health?.supervisorPid);
  if (reportsStateDir && !samePhysicalDir(health.stateDir, stateDir)) return false;
  if (reportsSupervisor && health.supervisorPid !== guardianPid) return false;
  return Boolean(reportsStateDir || reportsSupervisor || portIsRecorded);
}
// Where a portless guardian record's gateway can be listening: this caller's
// port, the legacy pair, and this tree's hash pair -- the only ports two
// callers sharing this state dir could have derived.
function portlessRecordCandidatePorts() {
  return [...new Set([PUBLIC_SHIM_PORT, DEFAULT_GATEWAY_PORTS.shim, LEGACY_SHIM_PORT, derivedGatewayPorts(CLAUDE_CONFIG_DIR).shim])];
}
// SQ-476: the gateway the guardian pid record names, when it is alive, belongs
// to this install, and its shim answers /healthz 200 on the port the record
// names (or, for a portless record, on a candidate port where the shim proves
// it is this state dir's). Null when there is no such gateway, in which case
// reaping the recorded pids is still correct.
async function healthyRecordedGateway({
  guardianPid = recordedGatewayPid('guardian'),
  record = guardianPid ? readPidRecord('guardian') : null,
  probe = shimHealthOnPort,
} = {}) {
  if (!guardianPid) return null;
  const recorded = recordedGatewayPorts(record);
  const ports = recorded ? [recorded.shimPort] : portlessRecordCandidatePorts();
  const answers = await Promise.all(ports.map(async (port) => ({ port, health: await probe(port) })));
  const match = answers.find(({ health }) => health
    && healthBelongsToRecordedGuardian(health, { guardianPid, portIsRecorded: Boolean(recorded) }));
  if (!match) return null;
  return {
    guardianPid,
    shimPort: match.port,
    proxyPort: recorded?.proxyPort || null,
    portRecorded: Boolean(recorded),
    health: match.health,
  };
}
// The loud half of the guard: names both ports, the caller, and the fix.
function recordedPortMismatchWarning(gateway, { derivedShimPort = PUBLIC_SHIM_PORT, home = process.env.HOME || '(unset)', configDir = CLAUDE_CONFIG_DIR } = {}) {
  const proxy = gateway.proxyPort ? `/${gateway.proxyPort}` : '';
  return `model-gateway: WARNING: port mismatch. This state dir (${STATE}) already has a healthy gateway (guardian PID ${gateway.guardianPid}) on :${gateway.shimPort}${proxy}, but this caller derived :${derivedShimPort}/${PROXY_PORT} (HOME=${home}, config dir ${configDir}). Left that gateway running and started nothing; sessions wired to :${derivedShimPort} will not reach it. Fix the caller: unset its HOME override, or set CODEX_GATEWAY_PORT=${gateway.shimPort}${gateway.proxyPort ? ` and CODEX_GATEWAY_PROXY_PORT=${gateway.proxyPort}` : ''} for it.`;
}
// Reaps the recorded guardian/shim/proxy that are not part of a live gateway.
// Spared: descendants of `supervisorPid` (the confirmed owner of this caller's
// port), and -- unless `spareHealthyGateway` is false, as for an explicit
// `stop` -- the healthy gateway the guardian record names on whatever port
// (SQ-476). Reaping stays allowed when that recorded gateway is unhealthy, gone,
// or its port answers for another state dir or supervisor.
async function reapGatewayOrphans(supervisorPid = null, {
  spareHealthyGateway = true,
  findHealthyGateway = healthyRecordedGateway,
} = {}) {
  const reaped = [];
  const spared = spareHealthyGateway ? await findHealthyGateway() : null;
  const roots = [supervisorPid, spared?.guardianPid].filter(Boolean);
  const processes = roots.length ? processTableSync() : null;
  // Without a process table the healthy gateway's children cannot be told from
  // orphans; leave everything rather than guess.
  if (spared && !processes) return reaped;
  for (const name of ['guardian', 'shim', 'proxy']) {
    const pid = recordedGatewayPid(name);
    if (!pid || roots.includes(pid)) continue;
    if (processes && roots.some((root) => isDescendantInProcessTable(pid, root, processes))) continue;
    killPid(pid, { name, record: readPidRecord(name) });
    reaped.push(pid);
  }
  return reaped;
}
async function stopAll({ report = console.log, resolveOwner = resolvePortOwner } = {}) {
  const owner = await resolveOwner(PUBLIC_SHIM_PORT);
  const reason = portOwnerRefusal(owner);
  if (reason) {
    report(`model-gateway: ${reason}.`);
    return { ok: false, reason };
  }
  for (const name of ['shim', 'guardian', 'proxy']) recordStopRequest('stop', name);
  for (const name of ['shim', 'guardian', 'proxy']) stopProcess(name);
  if (owner.pid) killPid(owner.pid);
  // An explicit stop is unchanged by SQ-476: it stops what the records name.
  await reapGatewayOrphans(null, { spareHealthyGateway: false });
  return { ok: true };
}
// A SIGTERMed supervisor does not exit until its worker has drained, so "it has not
// exited yet" and "it will not exit" are different states. The flat 3s wait this
// replaced conflated them: on 2026-09-30 at load average 29, `update-loadout` reported
// `could not restart shim supervisor` for a SIGTERM that had worked, and a second,
// identical run found :20216 already free (SQ-252). Same failure shape as the 1s
// /healthz probe in SQ-244.
//
// Two budgets, because the callers differ in what happens to an unconfirmed stop:
//   - A quiet (SessionStart hook) stop keeps the short wait. Claude Code kills that
//     hook at 30s, HOOK_RECOVERY_RESERVE_MS in commands.js budgets 3s for this wait,
//     and an unconfirmed stop there is handed to a detached recovery controller that
//     starts the successor as soon as the port frees (SQ-235). Waiting longer would
//     spend the hook's whole budget learning what the controller handles anyway.
//   - An interactive stop (`setup`, `update-loadout`, `restart`) waits for the drain
//     it is actually waiting on, so its budget tracks CODEX_GATEWAY_DRAIN_TIMEOUT_MS
//     the way startupWaitMsFor does, and never less than 12s.
const HANDED_OFF_SUPERVISOR_STOP_WAIT_MS = 3000;
const MIN_SUPERVISOR_STOP_WAIT_MS = 12000;
// SIGKILL leaves nothing to tear down: the kernel reaps the process and closes its
// listener. This budget covers that reap, not another drain.
const SUPERVISOR_STOP_ESCALATION_WAIT_MS = 3000;
// The listener closes as the process exits, so once the exit is confirmed the port
// check needs a moment, not a second full budget.
const SUPERVISOR_PORT_RELEASE_GRACE_MS = 500;
function drainTimeoutMs() {
  return Number(process.env.CODEX_GATEWAY_DRAIN_TIMEOUT_MS) || 30000;
}
function supervisorStopWaitMs(quiet) {
  return quiet ? HANDED_OFF_SUPERVISOR_STOP_WAIT_MS : Math.max(MIN_SUPERVISOR_STOP_WAIT_MS, drainTimeoutMs());
}
// The supervisor was already asked to stop and is being replaced deliberately, so a
// graceful stop that outlives its budget is escalated rather than abandoned.
function hardKillSupervisor(pid, options = {}) {
  if (!pid) return false;
  return killPid(pid, { ...options, signal: 'SIGKILL' });
}
// null once the supervisor is gone and its port is free; otherwise which half of the
// stop is still outstanding, so a refusal can say which instead of guessing.
async function supervisorStopPending(targetPid, budgetMs, { awaitProcessExit, awaitShimExit }) {
  const deadline = Date.now() + budgetMs;
  if (!(await awaitProcessExit(targetPid, budgetMs))) return 'running';
  if (!(await awaitShimExit(Math.max(SUPERVISOR_PORT_RELEASE_GRACE_MS, deadline - Date.now())))) return 'bound';
  return null;
}
function supervisorStopPendingReason(pending, { pid, waitedMs, escalated, port = PUBLIC_SHIM_PORT }) {
  const who = pid ? ` (PID ${pid})` : '';
  const sent = escalated ? 'SIGTERM and then SIGKILL' : 'SIGTERM';
  const state = pending === 'running' ? 'has not exited yet' : `exited, but :${port} is still bound`;
  return `the shim supervisor on :${port}${who} ${state} ${Math.round(waitedMs / 1000)}s after ${sent}; that stop is still in flight rather than failed, and nothing was started in its place. Nothing needs stopping by hand: run ensure again, which starts a successor as soon as the port is free`;
}
async function stopRunningSupervisor({
  quiet = false,
  operation = 'restart',
  report = console.log,
  resolveOwner = resolvePortOwner,
  stopWaitMs = supervisorStopWaitMs(quiet),
  // Escalation belongs to a stop whose caller has no fallback. A quiet stop's
  // unconfirmed outcome is owned by the detached recovery controller, and SIGKILL
  // would abort the deliberate drain that controller is waiting out.
  escalate = !quiet,
  awaitProcessExit = waitForProcessExit,
  awaitShimExit = waitForShimExit,
  hardKill = hardKillSupervisor,
} = {}) {
  const owner = await resolveOwner(PUBLIC_SHIM_PORT);
  const reason = portOwnerRefusal(owner);
  // ownerState lets a caller tell an unconfirmed (untouched, still serving)
  // listener from a foreign install's conflict without parsing the reason.
  if (reason) return { ok: false, reason, ownerState: owner.state };
  const pid = owner.pid;
  const targetPid = pid || readPid('guardian');
  // Read before stopProcess('guardian'), which retires the record it identifies by.
  const targetIdentity = pid ? {} : { name: 'guardian', record: readPidRecord('guardian') };
  if (targetPid) {
    recordGatewayLifecycle(`${operation}-supervisor-stop-requested`, {
      component: 'controller',
      pid: process.pid,
      child: { component: 'supervisor', pid: targetPid },
      signal: 'SIGTERM',
    });
  }
  if (pid) killPid(pid);
  else stopProcess('guardian');
  const startedAt = Date.now();
  const waits = { awaitProcessExit, awaitShimExit };
  let pending = await supervisorStopPending(targetPid, stopWaitMs, waits);
  let escalated = false;
  if (pending && escalate && targetPid) {
    escalated = hardKill(targetPid, targetIdentity) === true;
    recordGatewayLifecycle(`${operation}-supervisor-stop-escalated`, {
      component: 'controller',
      pid: process.pid,
      child: { component: 'supervisor', pid: targetPid },
      signal: 'SIGKILL',
      pending,
      waitedMs: Date.now() - startedAt,
      sent: escalated,
    });
    pending = await supervisorStopPending(targetPid, SUPERVISOR_STOP_ESCALATION_WAIT_MS, waits);
  }
  if (pending) {
    return {
      ok: false,
      pending,
      escalated,
      reason: supervisorStopPendingReason(pending, { pid, waitedMs: Date.now() - startedAt, escalated }),
    };
  }
  await reapGatewayOrphans(null);
  if (!quiet) report(`model-gateway: stopped stale shim supervisor${pid ? ` (PID ${pid})` : ''}${escalated ? '; its graceful stop ran over, so it was force-stopped' : ''}.`);
  const siblingInstallRoot = owner.state === 'same-install' && normalizedPath(owner.installRoot) !== normalizedPath(gatewayInstallRoot())
    ? owner.installRoot : null;
  return { ok: true, pid, siblingInstallRoot, escalated };
}
function postJson(url, body, timeout = 2000) {
  // SQ-346: same default-port trap as fetchUrl, and a POST to a stranger on :80 is
  // worse than a GET, so refuse an unassigned port before the request is built.
  if (unassignedPortOf(url)) return Promise.reject(unassignedPortError(url));
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request(url, { method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': payload.length } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout: ' + url)));
    req.end(payload);
  });
}
async function waitForProcessExit(pid, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!processInfoSync(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !processInfoSync(pid);
}
async function waitForShimExit(timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!(await portListening(SHIM_PORT, 100))) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !(await portListening(SHIM_PORT, 100));
}
async function stopShimWithDrain({ quiet = false, timeout = drainTimeoutMs(), report = console.log, resolveOwner = resolvePortOwner } = {}) {
  const owner = await resolveOwner(SHIM_PORT);
  const reason = portOwnerRefusal(owner, SHIM_PORT);
  if (reason) return { ok: false, reason };
  if (owner.state === 'unowned') {
    removePid('shim');
    return { ok: true, drained: true, running: false };
  }
  if (!quiet) report(`model-gateway: restarting shim. It stopped accepting new requests and is waiting up to ${Math.ceil(timeout / 1000)}s for in-flight requests to finish.`);
  try {
    const response = await postJson(`http://127.0.0.1:${SHIM_PORT}/drain`, { timeout });
    if (response.status !== 202) throw new Error(`drain endpoint returned ${response.status}`);
  } catch (error) {
    if (!quiet) report(`model-gateway: could not ask the shim to drain (${error.message}); force-stopping it.`);
    stopProcess('shim');
    return { ok: true, drained: false, forced: true, reason: error.message };
  }
  if (await waitForShimExit(timeout)) {
    removePid('shim');
    if (!quiet) report('model-gateway: in-flight shim requests finished; restarting shim.');
    return { ok: true, drained: true };
  }
  if (!quiet) report(`model-gateway: shim drain timed out after ${Math.ceil(timeout / 1000)}s; force-stopping it.`);
  stopProcess('shim');
  return { ok: true, drained: false, forced: true, reason: 'drain timeout' };
}
async function restartWorkerWithDrain({ quiet = false, timeout = drainTimeoutMs(), report = console.log, resolveOwner = resolvePortOwner } = {}) {
  const owner = await resolveOwner(PUBLIC_SHIM_PORT);
  const reason = portOwnerRefusal(owner, PUBLIC_SHIM_PORT);
  if (reason) return { ok: false, reason };
  if (owner.state === 'unowned') return { ok: true, running: false };
  if (!quiet) report(`model-gateway: restarting shim without dropping its listener; waiting up to ${Math.ceil(timeout / 1000)}s for in-flight requests.`);
  try {
    const response = await postJson(`http://127.0.0.1:${PUBLIC_SHIM_PORT}/restart`, { script: resolveNewestInstalledCliPath() }, 2000);
    if (response.status === 202) return { ok: true, draining: true };
    if (response.status === 404) {
      if (!quiet) report('model-gateway: upgrading the legacy shim to a supervised listener; this one transition reconnects live sessions.');
      return stopShimWithDrain({ quiet, timeout, report, resolveOwner });
    }
    throw new Error(`restart endpoint returned ${response.status}`);
  } catch (error) { return { ok: false, reason: error.message }; }
}
function spawnDetached(name, command, cmdArgs, env) {
  const out = fs.openSync(path.join(LOGS, name + '.log'), 'a');
  const child = spawn(command, cmdArgs, { detached: true, stdio: ['ignore', out, out], env: { ...process.env, ...env }, windowsHide: true });
  writePidRecord(name, child.pid);
  child.unref();
  fs.closeSync(out);
  return child.pid;
}

// Shared patience threshold: a probe must fail this many consecutive times before a
// caller treats the thing it is probing as actually down. createProxyRecovery's
// guardian loop has used this since e05f1947; startAll() (lib/commands.js) reuses the
// same number via confirmProbeDown below so a single bad /healthz probe can no longer
// make a one-shot `ensure` tear down a supervisor that has been healthy for hours
// (see the SQ-23 incident: two concurrent `ensure` processes, one bad probe, one
// SIGTERM to a supervisor healthy for 16 hours).
const PROBE_FAILURE_THRESHOLD = 3;

// One-shot sibling of createProxyRecovery's consecutive-failure patience. The guardian
// loop accumulates a failure count across repeated calls from a long-running process;
// a CLI invocation like `ensure` only runs once, so it needs the same patience inline:
// retry `probe` up to `threshold` times (pausing `delayMs` between attempts), and only
// report "down" once every attempt agrees. A probe that succeeds at any point returns
// immediately with no added delay, so the common already-healthy path pays nothing.
// The single /v1/models probe budget. It lived as a bare literal in three separate
// copies of the probe, so nobody could tell whether "the timeout" was one number or
// three that happened to agree.
const PROBE_TIMEOUT_MS = 2000;

// Probes now answer with a detail record rather than a bare boolean, and both shapes
// have to keep working: callers and tests still inject `async () => true`.
function probeSucceeded(value) {
  if (value && typeof value === 'object' && 'ok' in value) return Boolean(value.ok);
  return Boolean(value);
}

function probeFailureReason(value) {
  return value && typeof value === 'object' && value.reason ? String(value.reason) : null;
}

async function confirmProbeDown(probe, {
  threshold = PROBE_FAILURE_THRESHOLD,
  delayMs = 300,
  isUp = probeSucceeded,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  let value;
  for (let attempt = 1; attempt <= threshold; attempt += 1) {
    value = await probe();
    if (isUp(value)) return { down: false, value, attempts: attempt };
    if (attempt < threshold) await pause(delayMs);
  }
  return { down: true, value, attempts: threshold };
}

// The one /v1/models probe. lib/commands.js and lib/request-worker.js used to keep
// byte-identical private copies whose `catch { return false; }` collapsed a timeout,
// an ECONNREFUSED, a mid-body reset and a non-200 status into the same unreadable
// `false` (SQ-63). `reason` is the discriminator those copies threw away; it is the
// only thing that makes a repeating probe failure diagnosable from a log file.
async function proxyModelsProbe(port = PROXY_PORT, fetch = fetchUrl, { timeout = PROBE_TIMEOUT_MS } = {}) {
  const startedAt = Date.now();
  // SQ-346: refuse before the request, not inside the HTTP client. An unassigned port
  // cannot host this proxy, and dispatching the request at all is what let Node's
  // default-port fallback answer from :80 (see unassignedPortOf above).
  if (!isProbeablePort(port)) {
    return {
      ok: false,
      status: null,
      code: 'EADDRNOTAVAIL',
      elapsedMs: Date.now() - startedAt,
      reason: `no proxy port assigned (port ${port}), so nothing could be probed`,
    };
  }
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/models`, { timeout });
    const elapsedMs = Date.now() - startedAt;
    if (response.status === 200) return { ok: true, status: 200, code: null, elapsedMs, reason: null };
    return {
      ok: false,
      status: response.status ?? null,
      code: null,
      elapsedMs,
      reason: `answered HTTP ${response.status} after ${elapsedMs}ms`,
    };
  } catch (error) {
    const elapsedMs = typeof error?.elapsedMs === 'number' ? error.elapsedMs : Date.now() - startedAt;
    return {
      ok: false,
      status: null,
      code: error?.code ?? null,
      elapsedMs,
      reason: describeFetchFailure(error),
    };
  }
}

async function proxyModelsAnswering(port = PROXY_PORT, fetch = fetchUrl) {
  return (await proxyModelsProbe(port, fetch)).ok;
}

function waitForPortRelease(port, { listening = portListening, attempts = 20, delay = 100 } = {}) {
  return (async () => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (!(await listening(port))) return true;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return !(await listening(port));
  })();
}

function spawnSupervisedProxy({ command = PROXY_BIN, port = PROXY_PORT, logs = LOGS, spawnProcess = spawn } = {}) {
  const output = fs.openSync(path.join(logs, 'proxy.log'), 'a');
  const child = spawnProcess(command, ['serve', '--no-monitor'], {
    stdio: ['ignore', output, output], env: { ...process.env, PORT: String(port) }, windowsHide: true,
  });
  child.once('error', () => {});
  fs.closeSync(output);
  return child;
}

function createProxyRecovery({
  proxyBinary = PROXY_BIN,
  proxyPort = PROXY_PORT,
  probe = () => proxyModelsProbe(proxyPort),
  listening = portListening,
  probeChildren = createProbeChildRegistry(),
  owner = (port) => processOwningPortAsync(port, { probeChildren }),
  inspectProcess = (pid) => processInfoAsync(pid, { probeChildren }),
  processTable = () => processTableAsync({ probeChildren }),
  ownsProxy = async (pid) => {
    const proxyProcess = await inspectProcess(pid);
    if (!proxyProcess?.command) return undefined;
    if (!processRunsThisProxyBinary(proxyProcess, proxyBinary)) return false;
    return isDescendantOfAsync(pid, process.pid, { processTable });
  },
  stop = (pid) => killPidAsync(pid, { trusted: true }),
  waitForRelease = waitForPortRelease,
  start = spawnSupervisedProxy,
  onStarted = () => {},
  binaryExists = fs.existsSync,
  now = Date.now,
  report = console.error,
  recordLifecycle = () => {},
  initialBackoffMs = 1000,
  maximumBackoffMs = 30000,
  probeFailureThreshold = PROBE_FAILURE_THRESHOLD,
} = {}) {
  let recovery = null;
  let halted = false;
  let supervisedProxy = null;
  let restartAttempt = 0;
  let nextRestartAt = 0;
  let probeFailures = 0;

  function log(message) {
    report(`${new Date(now()).toISOString()} model-gateway: ${message}`);
  }

  // Appended rather than spliced in: the "did not answer (N of M consecutive checks)"
  // prefix is what operators and log-counting greps already key on, so the new
  // discriminator has to extend those lines without rewriting them.
  function probeDetail(reason) {
    return reason ? ` [probe: ${reason}]` : '';
  }

  async function recover() {
    if (recovery) return recovery;
    if (halted) return { ok: false, state: 'foreign-port-owner' };
    recovery = (async () => {
      const firstProbe = await probe();
      if (probeSucceeded(firstProbe)) {
        restartAttempt = 0;
        nextRestartAt = 0;
        probeFailures = 0;
        return { ok: true, state: 'healthy' };
      }
      const probeReason = probeFailureReason(firstProbe);
      if (halted) return { ok: false, state: 'stopped' };
      if (now() < nextRestartAt) return { ok: false, state: 'backing-off', nextRestartAt };

      // A proxy that still holds the port is alive but busy until proven otherwise: one
      // slow /v1/models answer must not cost it a SIGTERM mid-request. Only a run of
      // consecutive silent checks earns a restart. A released port needs no such patience.
      probeFailures += 1;
      const portBound = await listening(proxyPort);
      if (portBound && probeFailures < probeFailureThreshold) {
        log(`proxy /v1/models did not answer (${probeFailures} of ${probeFailureThreshold} consecutive checks) while :${proxyPort} is still bound; leaving it running${probeDetail(probeReason)}`);
        return { ok: false, state: 'probe-unconfirmed', probeFailures, probeFailureThreshold, probeReason };
      }
      probeFailures = 0;
      restartAttempt += 1;
      const backoffMs = Math.min(maximumBackoffMs, initialBackoffMs * (2 ** (restartAttempt - 1)));
      nextRestartAt = now() + backoffMs;
      recordLifecycle('proxy-recovery-started', {
        component: 'supervisor',
        pid: process.pid,
        outcome: `attempt-${restartAttempt}`,
      });
      log(`proxy /v1/models unavailable; restart attempt ${restartAttempt}${probeDetail(probeReason)}`);
      if (!binaryExists(proxyBinary)) {
        log(`proxy restart skipped because ${proxyBinary} is missing`);
        recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'binary-missing' });
        return { ok: false, state: 'binary-missing', retryAt: nextRestartAt };
      }
      if (portBound) {
        const pid = await owner(proxyPort);
        if (pid === undefined) {
          log(`proxy restart deferred because the ownership probe for :${proxyPort} timed out; refusing to stop an unknown owner`);
          recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'owner-unknown' });
          return { ok: false, state: 'owner-unknown', retryAt: nextRestartAt };
        }
        if (!pid) {
          log(`proxy restart deferred because an unresponsive listener still owns :${proxyPort}`);
          recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'port-owned' });
          return { ok: false, state: 'port-owned', retryAt: nextRestartAt };
        }
        const ownedByProxy = await ownsProxy(pid);
        if (ownedByProxy === undefined) {
          log(`proxy restart deferred because the ownership probe for PID ${pid} timed out; refusing to stop an unknown owner`);
          recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'owner-unknown' });
          return { ok: false, state: 'owner-unknown', retryAt: nextRestartAt };
        }
        if (!ownedByProxy) {
          const ownerProcess = await inspectProcess(pid);
          if (!ownerProcess?.command) {
            log(`proxy restart deferred because process inspection could not confirm PID ${pid}; leaving the listener untouched and retrying later`);
            recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'owner-unknown' });
            return { ok: false, state: 'owner-unknown', retryAt: nextRestartAt };
          }
          const installRoot = gatewayInstallRootFromCommand(ownerProcess.command);
          halted = true;
          log(`proxy restart refused because PID ${pid} owns :${proxyPort} from a different install root (${installRoot || 'unknown'}), not ${gatewayInstallRoot()}`);
          recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'foreign-port-owner' });
          return { ok: false, state: 'foreign-port-owner' };
        }
        recordLifecycle('proxy-stop-requested', {
          component: 'supervisor',
          pid: process.pid,
          child: { component: 'proxy', pid },
          signal: 'SIGTERM',
        });
        await stop(pid);
        if (!(await waitForRelease(proxyPort, { listening }))) {
          log(`proxy restart deferred because PID ${pid} did not release :${proxyPort}`);
          recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'port-stuck' });
          return { ok: false, state: 'port-stuck', retryAt: nextRestartAt };
        }
      }
      if (halted) return { ok: false, state: 'stopped' };
      const proxy = await start({ command: proxyBinary, port: proxyPort });
      if (proxy?.pid) supervisedProxy = proxy;
      onStarted(proxy?.pid);
      if (proxy?.pid) {
        recordLifecycle('proxy-started', {
          component: 'supervisor',
          pid: process.pid,
          child: { component: 'proxy', pid: proxy.pid },
        });
        if (typeof proxy.once === 'function') {
          proxy.once('exit', (exitCode, signal) => {
            if (supervisedProxy === proxy) supervisedProxy = null;
            recordLifecycle('proxy-exit', {
              component: 'supervisor',
              pid: process.pid,
              child: { component: 'proxy', pid: proxy.pid },
              exitCode,
              signal,
            });
          });
        }
      }
      const restartProbe = await probe();
      if (probeSucceeded(restartProbe)) {
        restartAttempt = 0;
        nextRestartAt = 0;
        probeFailures = 0;
        log('proxy recovered and /v1/models is ready');
        recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'recovered' });
        return { ok: true, state: 'recovered' };
      }
      log(`proxy restart started; /v1/models is not ready yet${probeDetail(probeFailureReason(restartProbe))}`);
      recordLifecycle('proxy-recovery-finished', { component: 'supervisor', pid: process.pid, outcome: 'starting' });
      return { ok: false, state: 'starting', retryAt: nextRestartAt };
    })();
    try { return await recovery; } finally { recovery = null; }
  }

  async function stopRecovery() {
    halted = true;
    await probeChildren.stop();
    if (recovery) await recovery;
    const proxy = supervisedProxy;
    if (proxy?.pid) {
      await stop(proxy.pid);
      await waitForRelease(proxyPort, { listening });
    }
  }

  return { recover, stop: stopRecovery, stopSync: () => probeChildren.stopSync() };
}

// SQ-239: after a Mac sleeps, a keep-alive socket pooled before the sleep can be dead
// (the peer or the network dropped it) while nothing on this side noticed. Node's timers
// run on a monotonic clock that stops during sleep on macOS, so an idle timeout that
// would have retired the socket never fires; the next request reuses it and waits on
// TCP retransmits. A process that was suspended (sleep, SIGSTOP) sees one tick of its
// interval arrive far later than scheduled, by the wall clock, the monotonic clock, or
// both. That gap is the signal: the caller drops every pooled idle socket so the next
// request opens a fresh connection.
const WAKE_CHECK_INTERVAL_MS = 5000;
const WAKE_GAP_THRESHOLD_MS = 15000;

function createWakeDetector({
  onWake,
  intervalMs = WAKE_CHECK_INTERVAL_MS,
  thresholdMs = WAKE_GAP_THRESHOLD_MS,
  wallNow = Date.now,
  monotonicNow = () => performance.now(),
  schedule = (callback, ms) => setInterval(callback, ms),
  cancel = (timer) => clearInterval(timer),
} = {}) {
  let lastWall = wallNow();
  let lastMonotonic = monotonicNow();
  function check() {
    const wall = wallNow();
    const monotonic = monotonicNow();
    const elapsedMs = Math.max(wall - lastWall, monotonic - lastMonotonic);
    lastWall = wall;
    lastMonotonic = monotonic;
    const gapMs = elapsedMs - intervalMs;
    if (gapMs < thresholdMs) return null;
    try { onWake?.({ gapMs: Math.round(gapMs) }); } catch {}
    return Math.round(gapMs);
  }
  const timer = schedule(check, intervalMs);
  timer?.unref?.();
  return { check, stop: () => cancel(timer) };
}

// Destroys the idle sockets an agent holds for reuse; in-flight sockets are left alone,
// so a long streaming response that survived the sleep is not cut.
function dropPooledSockets(agents) {
  let dropped = 0;
  for (const agent of agents) {
    for (const sockets of Object.values(agent?.freeSockets || {})) {
      for (const socket of [...(sockets || [])]) {
        socket.destroy();
        dropped += 1;
      }
    }
  }
  return dropped;
}

module.exports = {
  commandIncludesFile, commandResultAsync, confirmProbeDown, createProbeChildRegistry, createProxyRecovery, createWakeDetector, describeFetchFailure, dropPooledSockets, fetchUrl, foreignOwnerRemedy, foreignPortOwner, foreignPortOwnerReason, foreignShimOwner, foreignShimOwnerMessage, gatewayInstallRoot, gatewayRecordIdentity, healthBelongsToRecordedGuardian, healthyRecordedGateway, installBelongsToThisPlugin, recordedGatewayPorts, recordedPortMismatchWarning, shimHealthOnPort, isDescendantOfAsync, isProbeablePort, killPid, killPidAsync, pidFile, pidRecordFile, pluginCacheIdentity, portListening, postJson,
  processInfoAsync, processIsOwnedByThisInstall, processIsOwnedByThisInstallAsync, processOwningPort: processOwningPortSync, processOwningPortAsync, processOwningPortInProcAsync, processTableAsync, resolvePortOwner, portOwnerRefusal, PROBE_FAILURE_THRESHOLD, PROBE_TIMEOUT_MS,
  probeFailureReason, probeSucceeded, proxyModelsAnswering, proxyModelsProbe, readPid, readPidRecord, recordedGatewayPids, reapGatewayOrphans, removePid, restartWorkerWithDrain, shimHealthy, spawnDetached,
  spawnSupervisedProxy, stopAll, stopProcess, stopRunningSupervisor, stopShimWithDrain, supervisorStopWaitMs, waitForPortRelease, waitForShimExit, writePidRecord, writePidRecordAsync,
  HANDED_OFF_SUPERVISOR_STOP_WAIT_MS, MIN_SUPERVISOR_STOP_WAIT_MS, SUPERVISOR_STOP_ESCALATION_WAIT_MS,
};
