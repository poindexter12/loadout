'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { cachedProbe, digest } = require('./probe-cache.js');

const DOCTOR_TIMEOUT_MS = 3000;
const MAX_DIAGNOSTIC_LENGTH = 240;
// Doctor reports live runtime state (shim running, the pinned Codex login), so its answer is trusted for ten
// minutes: long enough that back-to-back starts and resumes spawn nothing, short enough that one stale start is the
// most a changed state can hide. That holds for a doctor that ran and said something is wrong (doctor-exit) as much
// as for a healthy one: a broken install stays broken until someone fixes it, and re-running doctor on every start
// would keep the exec fan-out this cache exists to remove. A check that got no answer at all (timeout, spawn error,
// empty output) is never fresh: it is served once and refreshed in the background, because it says nothing about
// the gateway and the next start should not repeat it.
const GATEWAY_CHECK_TTL_MS = 10 * 60 * 1000;

// The doctor lines this check reads. model-gateway 0.57.0 (SQ-493) removed claude-code-proxy, so a healthy doctor
// has no proxy, `version:` or `codex auth:` line any more: the Codex login is reported by the `codex account:` and
// `codex login:` lines. Proxy-era lines an older model-gateway still prints are ignored, never required or judged,
// so neither generation produces a finding about a proxy. The `copilot:` line is opt-in state and decides nothing
// here. test/session-start-freshness.test.js pins each phrasing against model-gateway's lib/commands.js, so a
// rewording there fails loudly instead of going quiet.
const SHIM_RUNNING = /^shim \(model router\).*running/im;
const CODEX_LOGIN_OK = /^codex login: .+ is the pinned identity\b/m;
const CODEX_LOGIN_REFUSED = /^codex (?:account: NOT PINNED|login: REFUSED)\b/m;
// Proxy-era model-gateway (before 0.57.0) printed its login as `codex auth: authenticated` or `codex auth: MISSING`.
const LEGACY_CODEX_AUTH = /^codex auth:\s*(.+)$/m;

function codexAuthState(output) {
  const legacy = output.match(LEGACY_CODEX_AUTH)?.[1];
  const legacyOk = legacy !== undefined && /authenticated/i.test(legacy) && !/not authenticated/i.test(legacy);
  if (CODEX_LOGIN_REFUSED.test(output) || (legacy !== undefined && !legacyOk)) return false;
  if (CODEX_LOGIN_OK.test(output) || legacyOk) return true;
  // No Codex login line at all says nothing either way, so it is not reported as unauthenticated.
  return undefined;
}

function parseGatewayDoctorOutput(output) {
  const parsed = { available: true, shim: SHIM_RUNNING.test(output) };
  const auth = codexAuthState(output);
  if (auth !== undefined) parsed.auth = auth;
  return parsed;
}

function doctorOutput(result) {
  return `${result?.stdout || ''}${result?.stderr || ''}`.trim();
}

function compactDiagnostic(output) {
  const candidates = String(output || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((line) => line && !/(?:token|secret|password|authorization|bearer)/i.test(line));
  const diagnostic = candidates.find((line) => /(?:error|down|missing|unavailable|failed|not authenticated|not wired|not pinned|refused)/i.test(line)) || candidates[0] || '';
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

// Bumped whenever parseGatewayDoctorOutput changes what it returns, so an entry an older parser wrote is a miss.
// Version 2 is SQ-518: the proxy-era parser read model-gateway 0.57.0's output as `auth: false` (no `codex auth:`
// line), and without the bump that entry would be served as healthy-but-unauthenticated for up to ten minutes.
const GATEWAY_PARSE_VERSION = 2;

// The install path and version name the doctor binary itself: an update installs a new path, and an old install's
// answer is wrong for the new one, so a changed install is a miss and runs live. The parse version does the same
// for a quartermaster update that changes how doctor's answer is read.
function gatewayCacheKey(gateway) {
  return JSON.stringify([path.resolve(gateway.installPath), gateway.version || null, GATEWAY_PARSE_VERSION]);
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
  GATEWAY_PARSE_VERSION,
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
