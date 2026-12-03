'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { CLAUDE_CONFIG_DIR, DEFAULT_GATEWAY_PORTS, LIFECYCLE_LOG_PATH, PROXY_PORT, PUBLIC_SHIM_PORT } = require('./runtime.js');

const MAX_RECORDS = 200;
const PARENT_COMMAND_MAX_CHARS = 300;

function lifecycleLogPath() {
  return LIFECYCLE_LOG_PATH;
}

// Best effort and bounded: /proc on Linux, one short `ps` on macOS, nothing
// elsewhere. Only the rare ensure/startAll records pay for it.
function parentCommand(ppid = process.ppid) {
  if (!Number.isInteger(ppid) || ppid <= 0) return null;
  let command = null;
  try {
    if (process.platform === 'linux') {
      command = fs.readFileSync(`/proc/${ppid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
    } else if (process.platform === 'darwin') {
      const result = spawnSync('ps', ['-o', 'command=', '-p', String(ppid)], { encoding: 'utf8', timeout: 1000 });
      command = result.status === 0 ? String(result.stdout || '').trim() : null;
    }
  } catch { command = null; }
  return command ? command.slice(0, PARENT_COMMAND_MAX_CHARS) : null;
}

// Who asked (SQ-476): two callers sharing one state dir but deriving different
// ports used to replace each other's gateway with nothing in the log naming the
// mismatch. Every ensure/startAll record now carries the caller's HOME, config
// dir, and the ports it derived and chose, so the next mismatch names itself.
// The parent never changes within a process, so it is looked up at most once.
let cachedParentCommand;
function callerProvenance() {
  if (cachedParentCommand === undefined) cachedParentCommand = parentCommand();
  return {
    home: process.env.HOME || null,
    configDir: CLAUDE_CONFIG_DIR,
    derivedPorts: { shim: DEFAULT_GATEWAY_PORTS.shim, proxy: DEFAULT_GATEWAY_PORTS.proxy },
    ports: { shim: PUBLIC_SHIM_PORT, proxy: PROXY_PORT },
    ppid: process.ppid,
    parentCommand: cachedParentCommand,
  };
}

function lifecycleRecord(event, fields = {}) {
  const record = {
    at: new Date().toISOString(),
    event,
    component: fields.component,
    pid: fields.pid,
  };
  for (const key of ['startedAt', 'outcome', 'errorType', 'reason']) {
    if (fields[key] != null) record[key] = fields[key];
  }
  if (fields.signal !== undefined) record.signal = fields.signal;
  if (fields.exitCode !== undefined) record.exitCode = fields.exitCode;
  if (fields.child) record.child = fields.child;
  if (fields.recorded) record.recorded = fields.recorded;
  if (Array.isArray(fields.reaped)) record.reaped = fields.reaped;
  if (fields.provenance) record.provenance = fields.provenance;
  return record;
}

function keepRecentRecords(recordPath) {
  let lines;
  try { lines = fs.readFileSync(recordPath, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return; }
  if (lines.length < MAX_RECORDS) return;
  fs.writeFileSync(recordPath, lines.slice(-(MAX_RECORDS - 1)).join('\n') + '\n');
}

function recordGatewayLifecycle(event, fields) {
  try {
    const recordPath = lifecycleLogPath();
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    keepRecentRecords(recordPath);
    fs.appendFileSync(recordPath, JSON.stringify(lifecycleRecord(event, fields)) + '\n');
  } catch {}
}

function readLifecycleRecords() {
  try {
    return fs.readFileSync(lifecycleLogPath(), 'utf8').split(/\r?\n/).flatMap((line) => {
      try { return line ? [JSON.parse(line)] : []; } catch { return []; }
    });
  } catch { return []; }
}

function latestObservedLifecycleExit() {
  return readLifecycleRecords().findLast((record) => record.event === 'supervisor-exit' || record.event === 'worker-exit' || record.event === 'proxy-exit') || null;
}

function latestHookWaitCutShort() {
  return readLifecycleRecords().findLast((record) => record.event === 'ensure-hook-wait-cut-short') || null;
}

module.exports = { callerProvenance, latestHookWaitCutShort, latestObservedLifecycleExit, lifecycleLogPath, parentCommand, readLifecycleRecords, recordGatewayLifecycle };
