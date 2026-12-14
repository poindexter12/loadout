'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { cachedProbe, digest } = require('./probe-cache.js');

const DOCTOR_TIMEOUT_MS = 3000;
const MAX_DIAGNOSTIC_LENGTH = 240;
// Doctor reports live runtime state (proxy answering, codex auth), so its answer is trusted for ten minutes: long
// enough that back-to-back starts and resumes spawn nothing, short enough that one stale start is the most a
// changed state can hide. That holds for a doctor that ran and said something is wrong (doctor-exit) as much as for
// a healthy one: a broken install stays broken until someone fixes it, and re-running doctor on every start would
// keep the exec fan-out this cache exists to remove. A check that got no answer at all (timeout, spawn error, empty
// output) is never fresh: it is served once and refreshed in the background, because it says nothing about the
// gateway and the next start should not repeat it.
const GATEWAY_CHECK_TTL_MS = 10 * 60 * 1000;

function parseGatewayDoctorOutput(output) {
  const auth = output.match(/^codex auth:\s*(.+)$/m)?.[1];
  return {
    available: true,
    proxyVersion: output.match(/^version:.*?(\d+\.\d+\.\d+\S*)\s*$/m)?.[1],
    auth: /authenticated/i.test(auth || '') && !/not authenticated/i.test(auth || ''),
    proxy: /^proxy \(claude-code-proxy\).*(answering \/v1\/models|running)/im.test(output),
    shim: /^shim \(model router\).*running/im.test(output),
  };
}

function doctorOutput(result) {
  return `${result?.stdout || ''}${result?.stderr || ''}`.trim();
}

function compactDiagnostic(output) {
  const candidates = String(output || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((line) => line && !/(?:token|secret|password|authorization|bearer)/i.test(line));
  const diagnostic = candidates.find((line) => /(?:error|down|missing|unavailable|failed|not authenticated|not wired)/i.test(line)) || candidates[0] || '';
  return diagnostic.slice(0, MAX_DIAGNOSTIC_LENGTH);
}

function errorCode(error) {
  const code = String(error?.code || '').trim();
  return /^[A-Z][A-Z0-9_-]*$/i.test(code) ? code : 'unknown error';
}

function failedCheck(state, diagnostic = '') {
  return { available: false, state, ...(diagnostic ? { diagnostic } : {}) };
}

function doctorResult(result) {
  if (result?.error?.code === 'ETIMEDOUT') return failedCheck('timeout', `timed out after ${DOCTOR_TIMEOUT_MS / 1000}s`);
  if (result?.error) return failedCheck('spawn-error', `could not start (${errorCode(result.error)})`);

  const output = doctorOutput(result);
  if (result?.status !== 0) {
    const diagnostic = compactDiagnostic(output);
    return failedCheck('doctor-exit', `exited with status ${result?.status ?? 'unknown'}${diagnostic ? `: ${diagnostic}` : ''}`);
  }
  if (!output) return failedCheck('empty-output', 'returned no diagnostic output');
  return { state: 'healthy', ...parseGatewayDoctorOutput(output) };
}

function runGatewayDoctor(command, args, timeout) {
  try {
    return childProcess.spawnSync(command, args, { encoding: 'utf8', timeout, windowsHide: true });
  } catch (error) {
    return { error };
  }
}

function localGatewayCheck(gateway, {
  existsSync = fs.existsSync,
  nodePath = process.execPath,
  runDoctor = runGatewayDoctor,
} = {}) {
  if (!gateway?.installPath) return failedCheck('missing-checker', 'install path is unavailable');
  const gatewayScript = path.join(gateway.installPath, 'bin', 'model-gateway.js');
  if (!existsSync(gatewayScript)) return failedCheck('missing-checker', 'checker script is missing');
  return doctorResult(runDoctor(nodePath, [gatewayScript, 'doctor'], DOCTOR_TIMEOUT_MS));
}

const ANSWERED_STATES = new Set(['healthy', 'doctor-exit']);

function gatewayCheckTtl(check) {
  return ANSWERED_STATES.has(check?.state) ? GATEWAY_CHECK_TTL_MS : 0;
}

// The install path and version name the doctor binary itself: an update installs a new path, and an old install's
// answer about its proxy floor is wrong for the new one, so a changed install is a miss and runs live.
function gatewayCacheKey(gateway) {
  return JSON.stringify([path.resolve(gateway.installPath), gateway.version || null]);
}

function gatewayCacheName(gateway) {
  return `gateway-doctor-${digest(path.resolve(gateway.installPath))}`;
}

// Detached-child entry point (lib/probe-cache.js runRefreshJob).
function refreshGatewayCheck(gateway) {
  return { key: gatewayCacheKey(gateway), value: localGatewayCheck(gateway) };
}

function cachedGatewayCheck(gateway, {
  directory,
  now = Date.now(),
  spawn,
  existsSync = fs.existsSync,
  check = localGatewayCheck,
  fileSystem,
} = {}) {
  // A missing checker is decided without spawning anything, so it is never cached and never served stale.
  if (!directory || !gateway?.installPath || !existsSync(path.join(gateway.installPath, 'bin', 'model-gateway.js'))) {
    return check(gateway);
  }
  return cachedProbe({
    directory,
    name: gatewayCacheName(gateway),
    key: gatewayCacheKey(gateway),
    ttlMs: gatewayCheckTtl,
    live: () => check(gateway),
    refresh: {
      module: __filename,
      exportName: 'refreshGatewayCheck',
      args: [{ installPath: gateway.installPath, version: gateway.version || null }],
    },
    now,
    spawn,
    fileSystem,
  }).value;
}

module.exports = {
  DOCTOR_TIMEOUT_MS,
  GATEWAY_CHECK_TTL_MS,
  cachedGatewayCheck,
  gatewayCacheKey,
  gatewayCacheName,
  gatewayCheckTtl,
  refreshGatewayCheck,
  MAX_DIAGNOSTIC_LENGTH,
  compactDiagnostic,
  doctorResult,
  localGatewayCheck,
  parseGatewayDoctorOutput,
};
