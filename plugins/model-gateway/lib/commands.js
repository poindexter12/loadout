#!/usr/bin/env node
'use strict';
/*
 * model-gateway: put your ChatGPT/Codex subscription models in Claude Code's
 * /model picker.
 *
 * This file's `serve-shim` mode is a local router. Claude Code's
 * ANTHROPIC_BASE_URL points HERE. Requests for `claude-gpt-*` models go
 * straight to the ChatGPT Codex backend with this tree's pinned Codex login
 * (lib/codex-backend.js, US-9); everything else passes through to
 * api.anthropic.com untouched (claude.ai login keeps working). The shim's
 * /v1/models advertises the pinned account's Codex models under a bare
 * `claude-` prefix because Claude Code's gateway model discovery drops ids
 * that don't start with "claude" or "anthropic".
 *
 * Default mode above is zero-admin and always available, but Claude Code's
 * built-in /remote-control only lights up when ANTHROPIC_BASE_URL is exactly
 * the real Anthropic host. There's no supported way to get gateway routing
 * and that exact host at once without touching the OS resolver, so it's an
 * opt-in "RC-compatibility" mode: the user (never this plugin) adds one hosts
 * entry mapping api.anthropic.com to loopback, and once detected the shim
 * additionally binds loopback:80 and Claude Code's env is pointed at
 * http://api.anthropic.com instead of 127.0.0.1:<shim port>. See
 * detectHostsCompat / syncCompatMode below. Never automatic on the hosts side;
 * only the env switch and the extra listener are automatic.
 */

const { fork, spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomically } = require('./atomic-file.js');
const grokBackend = require('./grok-backend.js');
const {
  canReplaceInstalledCliPath, CLAUDE_CONFIG_DIR, CLI_PATH, GATEWAY_MODELS_CACHE, MODEL_PROFILE_HEADER, MODEL_WINDOW_POLICY,
  gatewayAdvertisedWindow, gatewayClientModelId, gatewayDiscoveryModels, readGatewayDiscoveryCache,
  resolveGatewayModelPolicy, sameGatewayDiscoveryModels, SOCKET_PATH, resolveNewestInstalledCliPath,
  syncGatewayDiscoveryCache,
  STATE, LOGS, BIN_DIR, WIRING_CONFIG_PATH, SHIM_FAILURE_PATH, PLUGIN_VERSION,
  LEGACY_PROXY_BIN, REQUEST_ROUTE_LOG_PATH,
  codexAccountSetCommand, suggestedCodexHome,
} = require('./runtime.js');
const { CodexAccountError, pinCodexAccount, readCodexAccount, verifyCodexAccount } = require('./codex-auth.js');
const {
  CopilotAuthError, copilotAccountPath, copilotTokenPath, getCopilotSession, loginCopilotAccount, logoutCopilotAccount,
  readCopilotPin, showCopilotAccount,
} = require('./copilot-auth.js');
const {
  describeHiddenCopilotModels, hiddenCopilotModels, listCopilotModels, readCopilotCache, refreshCopilotModels,
} = require('./copilot-catalog.js');
const {
  aliasAdvertisedTargets, aliasModelIds, aliasPickerId, modelProfilesPath, prepareAlias,
  profileFor, profileList, PROFILE_LIST_COMMAND, readModelProfiles, validateProfileName,
  validateProfilePattern, writeModelProfiles,
} = require('./model-profiles.js');
const { callerProvenance, latestHookWaitCutShort, latestObservedLifecycleExit, lifecycleLogPath, recordGatewayLifecycle } = require('./lifecycle-diagnostics.js');
// Catalog row/readiness shape is shared with request-worker.js — see catalog.js
// for why these live there and why the write/read shells below do not.
const {
  CATALOG_PATH, CATALOG_SCHEMA_VERSION, CATALOG_STALE_MS, buildCatalog, catalogReadiness, codexCatalogRoster, getGrokReadiness,
  modelCatalogDetails, readJsonFile,
} = require('./catalog.js');

// STATE and every path under it are owned by runtime.js (imported above), so this
// module and the request worker cannot drift onto different account trees.
const ENSURE_LOCK_PATH = path.join(STATE, 'ensure.lock');
const ENSURE_RESULT_PATH = path.join(STATE, 'ensure.lastResult.json');
// tryClaimEnsureLock's create (openSync 'wx') and its pid write (writeSync) are
// two separate syscalls, not one atomic op. A concurrent claimant that hits
// EEXIST in that gap reads an empty/unwritten file, and must not mistake that
// for an abandoned lock -- give a legitimate in-flight writer this long to
// finish before an unparseable lock file is treated as reclaimable.
const ENSURE_LOCK_WRITE_GRACE_MS = 2000;
// That grace only covers a lock with no pid in it yet. A lock that names a LIVE
// pid is otherwise trusted forever, and liveness is not ownership: pids get
// recycled, so a holder that died mid-recovery can have its number reappear on an
// unrelated process, and the lock then never becomes reclaimable -- every later
// `ensure` takes the follower path, waits out its deadline, and nobody ever
// recovers the gateway. That is the mirror image of the double-holder race
// observed on Windows CI and just as platform-independent (POSIX pids wrap too).
// So cap absolute lock age: past this the holder is presumed gone whatever its
// pid claims. 150x the write grace keeps the cap far above any legitimate hold --
// an `ensure` holder is bounded by its own startup wait, and its followers give up
// after startupWaitMsFor + 8s (~20s) -- so a slow-but-live holder is never robbed
// mid-recovery.
const ENSURE_LOCK_MAX_AGE_MS = 150 * ENSURE_LOCK_WRITE_GRACE_MS; // 5 minutes
// Per-account ports (SQ-175): one definition, in runtime.js. This file used to
// carry its own fixed 18764 copy, which would have kept every account on
// one listener even after runtime.js learned to separate them.
const { PUBLIC_SHIM_PORT, SHIM_PORT } = require('./runtime.js');
const QUIET_STARTUP_WAIT_MS = 12000;

const {
  COMPAT_BASE_URL, COMPAT_HOST, COMPAT_PORT, DEFAULT_BASE_URL, HOSTS_BLOCK_END, HOSTS_BLOCK_LINE, LEGACY_DEFAULT_BASE_URL,
  HOSTS_BLOCK_START, PIN_ALIASES, PIN_OVERRIDE_PATH, STATIC_ENV_BLOCK, CODEX_UNKNOWN_MODEL_WINDOW,
} = require('./runtime.js');
const {
  codexBaseFromId, detectedPinDefaults, effectivePins, envBlockFor, gatewayEnvBlock, isGatewayModelId,
  isValidPin, ourBaseUrls, ownedPinValues, readPinOverrides, refreshDetectedPins, writePinOverrides,
} = require('./pins.js');

// Versions through 0.4.1 wrote this unsafe global override. Remove it during
// the next env write/remove, but leave a user-supplied different value alone.
const LEGACY_ENV_BLOCK = {
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: '950000',
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: '920000',
};

const USAGE = `usage: model-gateway.js <command>

  setup            start the shim and wire Claude Code; also retires a claude-code-proxy left by
                   an older model-gateway (its binary in ${BIN_DIR} and the process it started;
                   ~/.config/claude-code-proxy is left alone)
  codex-account set --codex-home <dir> | codex-account show
                   pin (or show) the Codex login this tree uses: <dir>/auth.json, from
                   \`CODEX_HOME=<dir> codex login\`. Required for Codex models;
                   ~/.codex is refused. Nothing pins automatically.
  login            print the Codex CLI login and codex-account set commands for this tree
  copilot-account login [--replace] | copilot-account show [--offline] | copilot-account logout
                   sign in to GitHub Copilot with a device code and pin that GitHub account to
                   this tree (login), show the pinned login, host, whether a GitHub token is
                   saved, and the Copilot seat (show; --offline skips the seat lookup), or
                   remove this tree's token and pin (logout). login refuses a different
                   account than the one already pinned unless --replace is given. Copilot
                   CLI, gh, VS Code and keychain credentials are never used.
  copilot-models refresh
                   re-fetch the pinned account's Copilot model list into
                   ${path.join(STATE, 'copilot-models.json')} and refresh the catalog
  start | stop    start/stop the shim (detached, logs in ${LOGS})
  ensure [--quiet] start whatever isn't running; used by the SessionStart hook
                   lifecycle changes require confirmed listener ownership;
                   unknown listeners are untouched: restore process inspection, retry
                   foreign installs must be managed through their own install
                   concurrent ensure invocations are serialized by a lockfile; a second,
                   overlapping ensure waits briefly and reports the first one's outcome
                   instead of independently deciding recovery is needed
  status           show what's running
  models           show the model list the shim advertises to Claude Code
  catalog [--json] [--refresh] print the sidequest-readable model catalog (${path.join(STATE, 'catalog.json')})
  pin [--opus|--sonnet|--fable <model|default>]
                   show or persist Claude alias pins (${PIN_OVERRIDE_PATH})
  alias set <name> <model-id> | alias rm <name> | alias list
                   name a gateway model so you can select it as \`/model <name>\`. Names are
                   this tree's own (${path.join(STATE, 'model-profiles.json')}); the shim
                   advertises one row per name, pointing at the named model's own window.
                   The target must be a model the shim advertises now. A name may not be
                   one of Claude Code's own (opus, sonnet, haiku, fable, best, default,
                   opusplan: it resolves those client-side, so the gateway never sees them)
                   or an advertised gateway id, one of this tree's effective Claude pins,
                   and must match ^[a-z0-9][a-z0-9._-]{0,31}$.
                   Start a new Claude Code session for a new name to reach the picker.
  profile set <name> [--allow <pattern,..>] [--deny <pattern,..>]
  profile alias <name> <shortcut> <model-id|--rm> | profile list | profile rm <name>
                   a named model filter one project selects, so that project's /model list
                   is shorter than this tree's roster. Patterns are \`*\` globs over bare
                   model ids; deny wins over allow, and no allow means everything. A
                   profile shortcut overrides a tree shortcut of the same name. The filter
                   HIDES ROWS ONLY: an id it hides still routes when it is typed, so this
                   is a shorter picker, not a security boundary.
  env [--write-project [--profile <name>] | --write-user | --remove] [--reconcile]
                   print the Claude Code env block, or merge/remove wiring
                   (--write-project writes .claude/settings.local.json; --write-user
                   is an opt-in shared fallback in ~/.claude/settings.json)
                   --profile selects a model profile for this project, as an
                   \`${MODEL_PROFILE_HEADER}\` line merged into ANTHROPIC_CUSTOM_HEADERS;
                   every other line of that key is kept. --remove, and a --write-project
                   without --profile, remove only that line (and the key with it when
                   nothing else is left)
                   these two are the only commands that replace an ANTHROPIC_BASE_URL
                   pointing somewhere other than this gateway or Anthropic; setup and
                   ensure leave such a project alone and name the URL instead
  doctor [--prune-wired-projects]
                   full health check; WARNs about recorded projects still wired to a
                   disabled or stopped gateway and prints each one's env --remove
                   command; --prune-wired-projects drops stale wired-projects.json entries
  wired-projects [--prune-wired-projects]
                   just doctor's read-only wired-projects report (update-loadout runs it
                   on a tree that disabled the plugin)
  remote-control <enable|disable|doctor>
                   manage the opt-in hosts-file compatibility mode
  serve-shim       (internal) run the router in the foreground

  Codex backend:
    Codex requests go straight to the ChatGPT Codex backend with this tree's pinned
    login (codex-account set); models come from that login's models_cache.json.

  Copilot backend:
    copilot-<model> ids use this tree's pinned GitHub account (copilot-account login);
    models come from that account's copilot-models.json (copilot-models refresh).
    Tokens are stored only under ${STATE} and are never printed.

  Request route logging (on by default; set CODEX_GATEWAY_REQUEST_LOG=0 to opt out):
    CODEX_GATEWAY_REQUEST_LOG=0
    Writes JSONL route metadata to ${REQUEST_ROUTE_LOG_PATH}. Override the path with
    CODEX_GATEWAY_REQUEST_LOG_PATH. It records no request bodies, prompts, tools, or auth.`;

const cmd = process.argv[2];
const args = process.argv.slice(3);
const flag = (f) => args.includes(f);

// A `--json` invocation's stdout is a machine contract. `catalog --refresh --json` writes the catalog on the
// way out, and that write logs when it preserves models from a subset response, so a diagnostic line landed
// ahead of the JSON and Sidequest's catalog refresh threw on parse and silently gave up (SQ-2208). Human lines
// still get emitted, on stderr, where they belong once stdout is data.
// SessionStart hook stdout is model context and nothing else, so every actionable gateway state reached the
// model and nobody else: on 2026-08-13 this hook found the session unwired, said so, and the user only learned
// it hours later by asking which hooks had run (SQ-1901). systemMessage is the one channel Claude Code shows
// the user, and it is only readable inside a JSON object, so the hook path buffers its lines, hands the model
// the same text it always got, and puts the states someone has to go fix in front of the user.
let bufferedHookLines = null;
const userActionNotices = [];

function log(m) {
  if (bufferedHookLines) { bufferedHookLines.push(String(m)); return; }
  if (flag('--json')) console.error(m); else console.log(m);
}

function noticeForUser(text, { toStderr = false } = {}) {
  userActionNotices.push(text);
  if (bufferedHookLines) bufferedHookLines.push(text);
  else if (toStderr) console.error(text);
  else log(text);
}

// A notice that must reach stderr even inside the SessionStart hook, where
// noticeForUser buffers it into the hook's JSON instead.
function warnLoudly(text) {
  noticeForUser(text, { toStderr: true });
  if (bufferedHookLines) console.error(text);
}

function flushHookOutput() {
  if (!bufferedHookLines) return;
  const lines = bufferedHookLines;
  bufferedHookLines = null;
  const output = {};
  if (lines.length) output.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: lines.join('\n') };
  const [worst, ...rest] = userActionNotices;
  // One line, every session start, so noise discipline is part of the contract: the first actionable state names
  // its own fix, and the rest are counted with the one command that lists them all.
  if (worst) output.systemMessage = rest.length ? `${worst} (+${rest.length} more: run \`node "${CLI_PATH}" doctor\`)` : worst;
  if (Object.keys(output).length) process.stdout.write(JSON.stringify(output));
}
// Flushes first so a die() from anywhere inside the hook path still emits what was buffered; otherwise the
// buffering below would turn a mid-run failure into total silence.
function die(m, code) { flushHookOutput(); console.error('model-gateway: ' + m); process.exit(code == null ? 1 : code); }
function mkdirs() { for (const d of [STATE, LOGS, BIN_DIR]) fs.mkdirSync(d, { recursive: true }); }

// Cross-process mutual exclusion for `ensure`. There is no other serialization
// between independent `ensure` OS processes (e.g. two SessionStart hooks firing
// close together): without this, two of them can each observe the same dying
// supervisor, each independently decide recovery is needed, and each spawn a
// guardian — exactly the SQ-23 incident (concurrent `ensure`s tore down a
// supervisor that had been healthy for 16 hours). A second concurrent `ensure`
// waits briefly for the first to finish and reports its actual outcome, or
// times out and exits cleanly without ever calling startAll() itself.
function isPidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function readEnsureLockHolder() {
  try { return JSON.parse(fs.readFileSync(ENSURE_LOCK_PATH, 'utf8')); } catch { return null; }
}
function readLastEnsureResult() {
  try { return JSON.parse(fs.readFileSync(ENSURE_RESULT_PATH, 'utf8')); } catch { return null; }
}
// A lock file that vanished under us reads as infinitely old: the reclaim that
// triggers is a no-op rmSync, and the next attempt's openSync settles who owns it.
function ensureLockAgeMs() {
  try { return Date.now() - fs.statSync(ENSURE_LOCK_PATH).mtimeMs; } catch { return Infinity; }
}
// Claims the lock file exclusively. A lock left behind by a process that is no
// longer alive (a crash that skipped cleanup) is stale and gets reclaimed rather
// than blocking forever.
function tryClaimEnsureLock() {
  mkdirs();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(ENSURE_LOCK_PATH, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = readEnsureLockHolder();
      // A named, dead pid is unambiguously stale: reclaim immediately.
      if (holder?.pid && !isPidAlive(holder.pid)) {
        try { fs.rmSync(ENSURE_LOCK_PATH); } catch {}
        continue;
      }
      // An unparseable lock (holder is null: the file exists but is empty or
      // malformed) is NOT the same evidence. It is also what a legitimate
      // concurrent claimant's lock file looks like for the instant between its
      // create and its pid write. Reclaiming it unconditionally lets two
      // processes both become holder (observed on Windows CI: two `ensure`
      // OS processes both logged ensure-recovery-started 2ms apart). Only
      // reclaim once the file is older than a real writer would ever take.
      // A lock that does name a live pid gets the far longer absolute cap
      // instead: trusted while a real recovery could still be running, reclaimed
      // past the age where a recycled pid is the likelier explanation for that
      // liveness than a holder still doing the work.
      if (ensureLockAgeMs() > (holder ? ENSURE_LOCK_MAX_AGE_MS : ENSURE_LOCK_WRITE_GRACE_MS)) {
        try { fs.rmSync(ENSURE_LOCK_PATH); } catch {}
        continue;
      }
      return false;
    }
  }
  return false;
}
async function acquireEnsureLock({
  timeoutMs = 20000,
  pollMs = 200,
  now = Date.now,
  pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
} = {}) {
  if (tryClaimEnsureLock()) return { role: 'holder' };
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (!fs.existsSync(ENSURE_LOCK_PATH)) return { role: 'follower', outcome: readLastEnsureResult() };
    await pause(pollMs);
  }
  return { role: 'follower', outcome: null, timedOut: true };
}
function releaseEnsureLock(outcome) {
  // Atomic on purpose: a follower reads this file the instant the lock disappears,
  // and a truncate-in-place write is observable as an empty or half-written file.
  // The follower's parse then fails, it reports "another ensure is already
  // recovering" and exits, discarding the outcome this run just produced for it.
  // tmp+rename means every reader sees one whole version or the other.
  try { writeFileAtomically(ENSURE_RESULT_PATH, JSON.stringify({ ...outcome, at: new Date().toISOString() })); } catch {}
  // Never remove a lock we no longer hold. A claim can end before the process
  // does: the absolute age cap in tryClaimEnsureLock hands the lock to a new
  // holder while the old one is still running, and an unconditional rmSync here
  // would then delete THAT process's live lock -- freeing a third `ensure` to
  // start a concurrent recovery, which is the SQ-23 failure this lock exists to
  // prevent. Re-read and match our own pid; another holder's lock, or one already
  // gone, is left alone. The outcome above is still recorded either way: it is a
  // real result of a real run, and a follower reading a stale-but-complete one is
  // strictly better than a follower reading nothing.
  if (readEnsureLockHolder()?.pid !== process.pid) return;
  try { fs.rmSync(ENSURE_LOCK_PATH); } catch {}
}

const {
  confirmProbeDown, createProbeChildRegistry, createWakeDetector, dropPooledSockets, fetchUrl, foreignPortOwner, foreignShimOwner, foreignShimOwnerMessage, killPidAsync, portListening, postJson, processOwningPort, processOwningPortAsync, recordedGatewayPids, retireLegacyProxyProcess, reapGatewayOrphans, resolvePortOwner, portOwnerRefusal,
  removePid, restartWorkerWithDrain, shimHealthy, spawnDetached, stopAll, stopProcess, stopRunningSupervisor,
  stopShimWithDrain, waitForShimExit, writePidRecordAsync, readPid, writePidRecord, processIsOwnedByThisInstallAsync,
  healthyRecordedGateway, recordedPortMismatchWarning,
} = require('./process-supervision.js');

// How long the supervisor waits for its worker to answer a relayed /healthz before it
// answers 503 itself (SQ-239). Longer than any caller's own probe budget, so it only
// bounds how long a stalled worker can pin relay sockets.
const HEALTH_RELAY_TIMEOUT_MS = 5000;

const {
  cleanLegacyEnvSettings, cleanLegacyGatewayModelCache, effectiveBaseUrl, foreignBaseUrlForWrite,
  gatewayPluginEnablement, gatewayProfileHeader, isForeignBaseUrl, isWired, migrateLegacyProjectSettings, projectsStillWired,
  projectSelectedProfile, projectWiringAudit, pruneProjectWiringRegistry, readSettingsForWrite, reconcileRegisteredProjectWirings, recordProjectWiring, registeredProjectWirings,
  selectedWiringScope, setGatewayProfileHeader, stripGatewayProfileHeader, retireWiringModeConfig, settingsPath, wiredMode, writeSettings,
} = require('./settings-wiring.js');

// ------------------------------------------------- RC-compatibility hosts

const {
  addManagedHostsBlock, configureRemoteControl, detectHostsCompat, findConflictingHostsMappings, hostsFilePath,
  managedHostsBlock, parseHostsCompatBlock, parseHostsCompatEntry, removeManagedHostsBlock, remoteControlCommand,
} = require('./remote-control.js');
// The readiness helpers, the shim health probe and dispatch-route
// parsing have one copy, in request-worker.js; this module imports (and
// re-exports) them instead of keeping copies that drift (SQ-35).
const {
  codexAccountCheck, DispatchSessionRouteCache,
  dispatchModelFromRawBody, dispatchRouteFromMessages,
  effectiveCodexSentryPolicy, fetchShimHealth, getCodexReadiness: workerCodexReadiness, runWorker, servingShimVersion,
} = require('./request-worker.js');
function compatibilityPortOwnerIdentifiers() {
  const portLookup = spawnSync('lsof', ['-nP', `-iTCP:${COMPAT_PORT}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', windowsHide: true });
  if (portLookup.status !== 0) return [];
  const output = String(portLookup.stdout || '');
  return [...new Set(output.split(/\s+/).map(Number).filter(Boolean))];
}

function processNameForIdentifier(processIdentifier) {
  const processLookup = spawnSync('ps', ['-p', String(processIdentifier), '-o', 'comm='], { encoding: 'utf8', windowsHide: true });
  if (processLookup.status !== 0) return null;
  return String(processLookup.stdout || '').trim() || null;
}

function compatibilityPortConflict() {
  const owners = compatibilityPortOwnerIdentifiers().map((processIdentifier) => {
    const processName = processNameForIdentifier(processIdentifier);
    return { processIdentifier, processName };
  });
  if (!owners.length) return null;
  const holders = owners.map(({ processIdentifier, processName }) => {
    const holder = processName ? `${processName} (PID ${processIdentifier})` : `PID ${processIdentifier}`;
    return processName && /docker/i.test(processName) ? `Docker Desktop (${holder})` : holder;
  });
  const includesDockerDesktop = owners.some(({ processName }) => processName && /docker/i.test(processName));
  const releaser = owners.length === 1
    ? (includesDockerDesktop ? 'Docker Desktop' : 'that process')
    : (includesDockerDesktop ? 'Docker Desktop and the other listed processes' : 'the listed processes');
  return `port ${COMPAT_PORT}: held by ${holders.join(', ')}. RC-compatibility cannot start until ${releaser} release${owners.length === 1 ? 's' : ''} port ${COMPAT_PORT}.`;
}

configureRemoteControl({ args, flag, log, die, doctor, fetchShimHealth, startAll, syncCompatMode, compatibilityPortConflict });

// Model Gateway runs where it is installed. Project-scoped installs and
// project-local wiring are the standard configuration. We still report an
// installed user copy for diagnosis, without treating either scope as broken.
//
// Returns 'user', 'project-only', or 'unknown' when installed_plugins.json is
// absent (for example, a --plugin-dir development checkout).
function installScope() {
  try {
    const file = path.join(CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = (data.plugins && data.plugins['model-gateway@loadout']) || [];
    if (!entries.length) return 'unknown';
    return entries.some((e) => e.scope === 'user') ? 'user' : 'project-only';
  } catch { return 'unknown'; }
}

const CODEX_READINESS_MESSAGES = {
  'shim-down': () => `Codex dispatch refused: the model-gateway shim is down. Run \`node "${CLI_PATH}" ensure\`, then retry. No Anthropic fallback was used.`,
  // SQ-175: a port held by another install root (usually another Claude account's
  // gateway) used to fall through to serving-version-mismatch, which prescribed an
  // `ensure` that can only refuse to stop the foreign process.
  'foreign-shim-owner': (checks) => foreignShimOwnerMessage(checks?.foreignShimOwner, PUBLIC_SHIM_PORT),
  'serving-version-mismatch': () => `Codex dispatch refused: model-gateway is serving a stale shim version. Run \`node "${resolveNewestInstalledCliPath()}" ensure\`, then retry. No Anthropic fallback was used.`,
};

// One readiness, in lib/request-worker.js (getCodexReadiness): the pinned Codex
// account and its login on disk, the shim, and the serving version. This file
// only supplies its own message table, whose commands name this CLI's path.
function getCodexReadiness(options = {}) {
  return workerCodexReadiness({ ...options, messages: CODEX_READINESS_MESSAGES });
}

// ------------------------------------------------------------------- setup

// Nothing ever capped the gateway's own append-only logs: on the maintainer's
// machine the old proxy.log reached 19MB, guardian.log 8.7MB, and request-routes.jsonl
// 5.0MB, all still growing. 10MB per file keeps days of history for a
// postmortem while bounding each log at twice the cap on disk (the live file
// plus the single `.1` predecessor below). Do not read the observed sizes as
// the normal rate: most of guardian.log was one probe defect repeating itself.
const LOG_ROTATION_CAP_BYTES = 10 * 1024 * 1024;

// The append-only logs this plugin owns and writes without bound. shim.log and
// lifecycle.jsonl are deliberately absent: both were kilobytes when these were
// megabytes, and lifecycle.jsonl is the exit evidence `doctor` reads. proxy.log left with
// claude-code-proxy (SQ-493); retireLegacyProxy removes a leftover one.
const ROTATED_LOG_NAMES = ['guardian.log'];

function rotatableLogPaths({
  directory = LOGS,
  names = ROTATED_LOG_NAMES,
  routeLogPath = REQUEST_ROUTE_LOG_PATH,
} = {}) {
  return [...new Set([...names.map((name) => path.join(directory, name)), routeLogPath])];
}

// Copy-then-truncate rather than rename: every supervisor holds its log open
// in append mode for its whole lifetime (spawnDetached in
// process-supervision.js), so a rename
// would leave those writers pointed at the renamed inode and the cap would
// never bind on a gateway that stays up for days — exactly the case that
// produced the 19MB proxy.log. Truncating the inode they already hold leaves
// them appending to a file that is now empty. The cost is the handful of lines
// written between the copy and the truncate.
function rotateOversizedLog(filePath, { capBytes = LOG_ROTATION_CAP_BYTES, fsImpl = fs, report = console.error } = {}) {
  let size;
  try { size = fsImpl.statSync(filePath).size; } catch { return null; }
  if (size <= capBytes) return null;
  const previousPath = `${filePath}.1`;
  try {
    fsImpl.copyFileSync(filePath, previousPath);
    fsImpl.truncateSync(filePath, 0);
  } catch (error) {
    report(`model-gateway: could not rotate ${filePath}: ${error.code || error.message}`);
    return null;
  }
  return { path: filePath, previousPath, rotatedBytes: size };
}

// Swept from `ensure`: it is the command that runs often, already holds the
// ensure lock, and already owns this kind of housekeeping. Exactly one
// predecessor is kept per log — a rotation overwrites the previous `.1`.
function sweepOversizedLogs({
  paths = rotatableLogPaths(),
  capBytes = LOG_ROTATION_CAP_BYTES,
  fsImpl = fs,
  report = console.error,
} = {}) {
  const rotated = [];
  for (const filePath of paths) {
    const result = rotateOversizedLog(filePath, { capBytes, fsImpl, report });
    if (result) rotated.push(result);
  }
  return rotated;
}

// ------------------------------------------- legacy claude-code-proxy (SQ-493)
//
// Until SQ-493 the gateway downloaded claude-code-proxy into $STATE/bin and its
// supervisor ran it. Nothing does now. A tree updated from that version can
// still hold the binary and its leftovers, and a proxy its old supervisor
// started. setup, ensure and stop retire them: the process only through
// retireLegacyProxyProcess (the `proxy` pid record plus this tree's own binary
// path, never the port, so another tool's claude-code-proxy -- muximus runs its
// own on 127.0.0.1:18765 -- is never touched), then the files below.
// ~/.config/claude-code-proxy is claude-code-proxy's own login, not this
// gateway's, and is deliberately left alone.
const LEGACY_PROXY_CONFIG_DIR = path.join(os.homedir(), '.config', 'claude-code-proxy');

function legacyProxyLeftovers({ binDir = BIN_DIR, state = STATE, logs = LOGS, fsImpl = fs } = {}) {
  const found = [];
  let entries = [];
  try { entries = fsImpl.readdirSync(binDir); } catch { /* no bin dir */ }
  const binaryName = path.basename(LEGACY_PROXY_BIN);
  // The binary, its .old-<version>-<ms> predecessors, and setup's stage-* dirs.
  for (const entry of entries.map(String)) {
    if (entry.startsWith(binaryName) || entry.startsWith('stage-')) found.push(path.join(binDir, entry));
  }
  for (const file of [
    path.join(state, 'proxy-serving-version.txt'),
    path.join(state, 'codex-upstream-blocked.json'),
    path.join(logs, 'proxy.log'),
    path.join(logs, 'proxy.log.1'),
  ]) {
    if (fsImpl.existsSync(file)) found.push(file);
  }
  return found;
}

// Returns what it did; prints only when it did something, unless `announce`
// (setup, which the updater runs) asks for the ~/.config note regardless.
function retireLegacyProxy({
  announce = false,
  retireProcess = retireLegacyProxyProcess,
  leftovers = legacyProxyLeftovers,
  configDir = LEGACY_PROXY_CONFIG_DIR,
  binDir = BIN_DIR,
  fsImpl = fs,
  report = log,
} = {}) {
  const processResult = retireProcess();
  const removed = [];
  for (const file of leftovers({ fsImpl })) {
    try {
      fsImpl.rmSync(file, { recursive: true, force: true });
      removed.push(file);
    } catch (error) {
      report(`model-gateway: could not remove leftover ${file}: ${error.code || error.message}`);
    }
  }
  // An empty bin dir held only the proxy; drop it too.
  try {
    if (fsImpl.existsSync(binDir) && !fsImpl.readdirSync(binDir).length) fsImpl.rmdirSync(binDir);
  } catch { /* not empty or already gone */ }
  const acted = Boolean(processResult?.stopped) || removed.length > 0;
  if (processResult?.stopped) {
    report(`model-gateway: stopped the claude-code-proxy this tree's old gateway started (PID ${processResult.pid}); model-gateway no longer uses claude-code-proxy.`);
  } else if (processResult?.running) {
    report(`model-gateway: the legacy proxy pid record named PID ${processResult.pid}, which is not this tree's claude-code-proxy; left it running and dropped the record.`);
  }
  if (removed.length) report(`model-gateway: removed ${removed.length} claude-code-proxy leftover${removed.length === 1 ? '' : 's'}: ${removed.join(', ')}`);
  const configPresent = fsImpl.existsSync(configDir);
  if ((acted || announce) && configPresent) {
    report(`model-gateway: left ${configDir} alone: it is claude-code-proxy's own login, not model-gateway's, and another tool's claude-code-proxy may still use it. Remove it yourself if nothing else does.`);
  }
  return { process: processResult, removed, configLeft: configPresent ? configDir : null };
}

// SQ-343. What setup says, and does instead of starting anything, when Claude
// Code has this plugin turned off for the active tree. Pure so tests can pin it.
function disabledSetupMessage(enablement, stillWired = []) {
  const lines = [`model-gateway: ${enablement.pluginId} is disabled in ${enablement.file}, so setup left the gateway alone: nothing was downloaded, started, or wired. Set it to true there (or enable it from /plugin) and run setup again to use the gateway.`];
  lines.push(...staleWiringLines(stillWired, staleWiringReasons(enablement, true)));
  return lines.join('\n');
}

// SQ-345. Why a recorded project still wired to this gateway cannot count on
// reaching the API, or [] when nothing stands in its way.
function staleWiringReasons(enablement, shimRunning) {
  const reasons = [];
  if (enablement && !enablement.enabled) reasons.push(`${enablement.pluginId} is disabled in ${enablement.file}, so nothing starts the gateway for them`);
  if (!shimRunning) reasons.push(`the gateway shim is not listening on :${PUBLIC_SHIM_PORT}`);
  return reasons;
}

// The exact, project-scoped way to unwire one project. env --remove only edits
// the project's settings.local.json, so wiring that lives in a committed
// settings.json gets the key to delete instead of a command that would not touch it.
function unwireInstruction(wiring, cliPath = CLI_PATH) {
  const where = `${wiring.project}: ${wiring.file} sets ANTHROPIC_BASE_URL=${wiring.value}.`;
  if (wiring.source === 'project-shared') {
    return `${where} env --remove only edits settings.local.json, so delete ANTHROPIC_BASE_URL from that committed settings.json by hand.`;
  }
  return `${where} Unwire it: cd "${wiring.project}" && node "${cliPath}" env --remove`;
}

// One WARN block shared by doctor, wired-projects (what update-loadout prints on
// a disabled tree), and setup's disabled path, so the three cannot drift.
function staleWiringLines(wired, reasons, cliPath = CLI_PATH) {
  if (wired.length === 0 || reasons.length === 0) return [];
  return [
    `model-gateway: WARN: ${wired.length} recorded project(s) still route ANTHROPIC_BASE_URL through this gateway, but ${reasons.join(', and ')}; their API calls fail with ECONNREFUSED whenever the gateway is not running. Nothing was removed. Unwire each one:`,
    ...wired.map((wiring) => `model-gateway: WARN:   ${unwireInstruction(wiring, cliPath)}`),
  ];
}

function staleRegistryEntryText(stale) {
  if (stale.reason === 'invalid') return `${JSON.stringify(stale.entry)}: not an absolute project path`;
  if (stale.reason === 'duplicate') return `${stale.project}: recorded more than once`;
  if (stale.reason === 'missing') return `${stale.project}: the project directory no longer exists`;
  return `${stale.project}: its settings no longer point at this gateway${stale.value ? ` (ANTHROPIC_BASE_URL=${stale.value})` : ''}`;
}

// SQ-345. The full wired-projects report: projects still wired while the gateway
// is disabled or down, then registry entries that no longer describe a wired
// project. Pure, so tests can pin the wording; `prune` is the result of an
// explicit --prune-wired-projects and never happens here.
function projectWiringReportLines(audit, { enablement, shimRunning, prune = null, cliPath = CLI_PATH } = {}) {
  if (audit.unreadable) {
    return [`model-gateway: WARN: ${audit.registry} is unreadable (${audit.unreadable}); recorded project wiring was not checked and the file was left as it is.`];
  }
  if (!audit.exists || (audit.wired.length === 0 && audit.stale.length === 0)) {
    return [`wired projects: none recorded in ${audit.registry}`];
  }
  const lines = [];
  const reasons = staleWiringReasons(enablement, shimRunning);
  if (audit.wired.length > 0 && reasons.length === 0) {
    lines.push(`wired projects: ${audit.wired.length} recorded project(s) route through this gateway, which is enabled and listening`);
  }
  lines.push(...staleWiringLines(audit.wired, reasons, cliPath));
  if (audit.stale.length > 0) {
    lines.push(`wired projects: ${audit.registry} has ${audit.stale.length} stale entr${audit.stale.length === 1 ? 'y' : 'ies'}:`);
    for (const stale of audit.stale) lines.push(`  ${staleRegistryEntryText(stale)}`);
    lines.push(prune
      ? `wired projects: pruned ${prune.pruned.length} stale entr${prune.pruned.length === 1 ? 'y' : 'ies'} from ${audit.registry}`
      : `wired projects: left as is. Run \`node "${cliPath}" doctor --prune-wired-projects\` to drop them; nothing prunes them otherwise.`);
  }
  return lines;
}

function reportProjectWiring({ enablement, shimRunning, pruneWiredProjects = false }) {
  const audit = projectWiringAudit();
  const prune = pruneWiredProjects ? pruneProjectWiringRegistry(audit) : null;
  for (const line of projectWiringReportLines(audit, { enablement, shimRunning, prune })) log(line);
  return { audit, prune };
}

// `wired-projects [--prune-wired-projects]`: the read-only half of doctor that
// update-loadout runs on a tree that disabled the plugin. It starts nothing.
async function wiredProjectsCommand({
  enablement = gatewayPluginEnablement(),
  pruneWiredProjects = flag('--prune-wired-projects'),
  probeShim = fetchShimHealth,
} = {}) {
  const shimRunning = Boolean(await probeShim());
  return reportProjectWiring({ enablement, shimRunning, pruneWiredProjects });
}

async function setup({ enablement = gatewayPluginEnablement(), stillWired = projectsStillWired } = {}) {
  if (!enablement.enabled) {
    log(disabledSetupMessage(enablement, stillWired()));
    return { skipped: 'plugin-disabled', enablement };
  }
  mkdirs();
  log('codex backend: the ChatGPT Codex backend with this tree\'s pinned Codex login');
  const supervisorRestart = await restartShimIfOutdated({ operation: 'setup' });
  const restartOutcome = supervisorRestartOutcome(supervisorRestart);
  if (restartOutcome.fatal) die(restartOutcome.message);
  if (restartOutcome.message) log(restartOutcome.message);
  if (!supervisorRestart) {
    const restarting = await restartWorkerWithDrain();
    if (!restarting.ok) die(`could not restart shim worker: ${restarting.reason}`);
  }

  // one-shot: start everything, and finish the wiring when auth already works
  const r = await startAll({ lifecycleOperation: 'setup' });
  if (!r.ok) die(r.reason);
  // After the supervisor restart above, so an old supervisor cannot restart
  // the proxy this just stopped (SQ-493). The updater runs setup, so this is
  // where an update says what it removed and that ~/.config was left alone.
  retireLegacyProxy({ announce: true });
  // The pinned account is the only Codex login this tree may use. Unpinned,
  // setup prints this tree's exact `codex-account set` command and stops
  // before wiring.
  const check = codexAccountCheck();
  if (!check.ok) {
    for (const line of directSetupAccountLines(check)) log(line);
    return;
  }
  log(`Codex account: ${check.email}, Codex home ${check.codexHome}`);
  await refreshDetectedPins({ force: true });
  const { mode } = await resolveIntendedMode();
  if (isWired()) {
    const current = wiredMode();
    if (!current || !current.scope) {
      // Refusing to copy an environment value into settings is deliberate (it may point at someone's dev
      // instance), but saying only that left no route forward, so setup skipped the write on every run and the
      // machine stayed permanently wired by one terminal (SQ-1901). Name the command that does converge it.
      log(`already wired through ${current ? current.source : 'ANTHROPIC_BASE_URL'}, which has no settings file this command can write, so nothing here is permanent: any session started outside that environment is unwired. Run \`node "${CLI_PATH}" env --write-project\` to write this project's .claude/settings.local.json. Claude alias pins were left alone; they belong wherever that base URL is defined.`);
    } else if (current.mode !== mode) {
      writeEnv(current.scope, false, { mode, quiet: true });
      log(`model-gateway: hosts compatibility state changed since last wired; switched ${current.scope} settings to ${mode} mode. Restart Claude Code.`);
    } else {
      writeEnv(current.scope, false, { mode, quiet: true });
      log('already wired; refreshed Claude alias pins. Restart Claude Code and open /model');
    }
    await statusReport();
    return;
  }
  writeEnv(selectedWiringScope(), false, { mode });
  await writeCatalog().catch(() => { /* advisory only; Claude Code can retry on the next ensure */ });
  await statusReport();
}

// ------------------------------------------------------- process management

// Parse the first "x.y.z" out of a --version line into [major, minor, patch]
// ints, ignoring a leading 'v' or any pre-release/build suffix. null when none.
function parseSemver(text) {
  const m = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// true when semver a is strictly less than b, comparing major/minor/patch as
// ints (never lexicographically: '0.1.9' must read as older than '0.1.14').
function semverLt(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

function servingVersionIsNewer(servingVersion, installedVersion) {
  const serving = parseSemver(servingVersion);
  const installed = parseSemver(installedVersion);
  return Boolean(serving && installed && semverLt(installed, serving));
}

function staleSessionReloadNotice(installedVersion, health) {
  const servingVersion = servingShimVersion(health);
  if (!servingVersionIsNewer(servingVersion, installedVersion)) return null;
  return `model-gateway: this session loaded ${installedVersion}, but the serving shim is newer (${servingVersion}). Reload plugins with /reload-plugins or restart Claude Code; the newer shim was left running.`;
}

function startupWaitMsFor(quiet) {
  return quiet
    ? QUIET_STARTUP_WAIT_MS
    : Math.max(12000, (Number(process.env.CODEX_GATEWAY_DRAIN_TIMEOUT_MS) || 30000) + 12000);
}

async function waitForStartupReadiness({
  timeout,
  shimReady = shimHealthy,
  shimFailureExists = () => fs.existsSync(SHIM_FAILURE_PATH),
  readShimFailure = () => fs.readFileSync(SHIM_FAILURE_PATH, 'utf8').trim(),
  now = Date.now,
  pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
} = {}) {
  const deadline = now() + timeout;
  while (now() < deadline) {
    if (await shimReady()) return { ok: true };
    if (shimFailureExists()) return { ok: false, reason: readShimFailure(), timedOut: false };
    await pause(300);
  }
  return { ok: false, timedOut: true };
}

function reportSiblingSupervisorReplacement(stopped, quiet) {
  if (!quiet && stopped.siblingInstallRoot) log(`model-gateway: replaced older sibling shim version at ${stopped.siblingInstallRoot}.`);
}

// SQ-235 (2026-09-29 21:03Z): spawnDetached's `detached: true` already gives a child
// its own session, so a process-GROUP kill of the SessionStart hook cannot reach it.
// The hook timeout reached it anyway: the worker and both proxies of the replacement
// supervisor were SIGTERMed directly, before the supervisor itself even logged its
// own stop request, exactly when the 30s hook timeout expired. That is a
// descendant-tree kill -- it follows parent PIDs, and while `ensure` is alive every
// process it spawns is its child whatever session it leads. So anything that must
// outlive the hook is launched through a short-lived intermediate that spawns it and
// exits at once, leaving it parented to init/launchd and out of the hook's tree
// before `ensure` does anything else.
const REPARENTING_LAUNCHER = [
  "const { spawn } = require('node:child_process');",
  "const fs = require('node:fs');",
  'const [logPath, command, ...commandArgs] = JSON.parse(process.argv[1]);',
  "const out = fs.openSync(logPath, 'a');",
  "const child = spawn(command, commandArgs, { detached: true, stdio: ['ignore', out, out], windowsHide: true });",
  "child.once('error', () => process.exit(1));",
  'if (child.pid) { process.stdout.write(String(child.pid)); child.unref(); process.exit(0); }',
].join('\n');

function spawnReparented(name, command, cmdArgs, env, { launch = spawnSync, fallback = spawnDetached } = {}) {
  const launched = launch(process.execPath, ['-e', REPARENTING_LAUNCHER, JSON.stringify([path.join(LOGS, name + '.log'), command, ...cmdArgs])], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  const pid = Number(String(launched?.stdout || '').trim());
  // A launcher that could not report its child must not leave the gateway with no
  // supervisor at all: fall back to the direct detached spawn, which only loses the
  // hook-timeout protection.
  if (!launched || launched.status !== 0 || !Number.isInteger(pid) || pid <= 0) return fallback(name, command, cmdArgs, env);
  writePidRecord(name, pid);
  return pid;
}

// SessionStart no longer runs `ensure --quiet` under a 30s hook timeout: since SQ-483
// a single hooks/session-start.js hook launches it in a detached child and returns at
// once. HOOK_BUDGET_MS is kept as the quiet run's own bound: quiet ensure still stops
// waiting early enough to report its outcome and release the ensure lock itself,
// however much of the budget the lock wait and health probes already spent, so a
// SessionStart-launched ensure can never hold the lock for an interactive run's wait.
const HOOK_BUDGET_MS = 25000;
const MIN_QUIET_STARTUP_WAIT_MS = 1000;
function quietStartupWaitMsWithinHookBudget({ elapsedMs = process.uptime() * 1000 } = {}) {
  return Math.max(MIN_QUIET_STARTUP_WAIT_MS, Math.min(QUIET_STARTUP_WAIT_MS, Math.floor(HOOK_BUDGET_MS - elapsedMs)));
}
// The lock wait leaves room for what the holder does after it: up to three 2s health
// probes, a 3s stop wait, and a short startup wait.
const HOOK_RECOVERY_RESERVE_MS = 10000;
function hookBudgetRemainingMs({ elapsedMs = process.uptime() * 1000 } = {}) {
  return Math.max(MIN_QUIET_STARTUP_WAIT_MS, Math.floor(HOOK_BUDGET_MS - HOOK_RECOVERY_RESERVE_MS - elapsedMs));
}

// SQ-235 (2026-09-29 22:32Z): a bound-but-slow supervisor was SIGTERMed, took 3 minutes
// to drain, and `ensure` gave up after its 3s stop wait and never started a successor,
// so :20216 went dark the moment the drain finished. A successor cannot bind until the
// incumbent releases the listener, which the supervisor does only after its worker has
// drained. When the incumbent outlives the stop wait, the restart is owned by this
// controller instead: reparented off the hook (see spawnReparented), it waits for the
// release and starts exactly one successor under the same ensure lock SessionStart hooks
// take, so a concurrent ensure can never launch a competing supervisor.
const RECOVERY_CONTROLLER = 'recovery-controller';
const RECOVERY_CONTROLLER_TIMEOUT_MS = 10 * 60 * 1000;

async function recoveryControllerActive({
  readControllerPid = () => readPid(RECOVERY_CONTROLLER),
  isOwned = (pid) => processIsOwnedByThisInstallAsync(pid),
} = {}) {
  const pid = readControllerPid();
  if (!pid || pid === process.pid) return false;
  return (await isOwned(pid)) === true;
}

function scheduleDetachedShimRecovery(incumbentPid, { launch = spawnReparented } = {}) {
  return launch(RECOVERY_CONTROLLER, process.execPath, [resolveNewestInstalledCliPath(), 'recover-shim', String(incumbentPid || '')], {});
}

async function recoverShimAfterIncumbent({
  incumbentPid = Number(args[0]) || null,
  isPortBound = portListening,
  start = startAll,
  claimLock = tryClaimEnsureLock,
  releaseLock = releaseEnsureLock,
  now = Date.now,
  pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  timeoutMs = RECOVERY_CONTROLLER_TIMEOUT_MS,
  pollMs = 250,
  // No hook owns this process, so it can afford the interactive startup patience.
  startupWaitMs = startupWaitMsFor(false),
} = {}) {
  const record = (outcome, extra = {}) => recordGatewayLifecycle('recovery-controller-finished', {
    component: RECOVERY_CONTROLLER,
    pid: process.pid,
    child: incumbentPid ? { component: 'supervisor', pid: incumbentPid } : undefined,
    outcome,
    ...extra,
  });
  recordGatewayLifecycle('recovery-controller-started', {
    component: RECOVERY_CONTROLLER,
    pid: process.pid,
    child: incumbentPid ? { component: 'supervisor', pid: incumbentPid } : undefined,
  });
  const deadline = now() + timeoutMs;
  try {
    while (await isPortBound(PUBLIC_SHIM_PORT)) {
      if (now() >= deadline) {
        // Leave a still-bound incumbent alone: the next ensure probes it afresh.
        record('incumbent-did-not-release');
        return { ok: false, reason: `incumbent shim supervisor did not release :${PUBLIC_SHIM_PORT}` };
      }
      await pause(pollMs);
    }
    while (!claimLock()) {
      if (now() >= deadline) {
        record('ensure-lock-unavailable');
        return { ok: false, reason: 'ensure lock stayed held' };
      }
      await pause(pollMs);
    }
    let outcome = { ok: false, message: 'recovery controller did not complete' };
    try {
      // A concurrent SessionStart may have started a successor between the release
      // and this lock claim. It can still be starting (its ensure released the lock
      // after a cut-short wait), so probing it now would find a bound-but-unhealthy
      // listener and stop it. A bound listener under the lock means the job is done.
      if (await isPortBound(PUBLIC_SHIM_PORT)) {
        outcome = { ok: true, message: null };
        record('successor-already-bound');
        return { ok: true, started: [] };
      }
      const result = await start({ quiet: true, lifecycleOperation: 'recover-shim', startupWaitMs });
      outcome = { ok: result.ok, message: result.ok ? null : `model-gateway could not start: ${result.reason}` };
      record(result.ok ? 'supervisor-ready' : 'supervisor-not-ready', { started: result.started || [] });
      return result;
    } finally {
      releaseLock(outcome);
    }
  } finally {
    if (readPid(RECOVERY_CONTROLLER) === process.pid) removePid(RECOVERY_CONTROLLER);
  }
}

// Stops the incumbent supervisor for a recovery. A stop that returns before the
// incumbent released :PUBLIC_SHIM_PORT is not a failure to recover but a drain still in
// progress: the restart is handed to the detached controller rather than abandoned.
async function stopIncumbentForRecovery({ quiet, operation, incumbentPid, stopSupervisor, isPortBound, scheduleRecovery, resolveStopOwner = resolvePortOwner }) {
  // Only a stop that was actually sent can be finished by waiting for the release.
  // stopRunningSupervisor also returns ok:false when it refuses to signal an owner it
  // cannot confirm, and nothing will ever release the port in that case.
  let refused = false;
  const stopped = await stopSupervisor({
    quiet,
    operation,
    resolveOwner: async (port) => {
      const owner = await resolveStopOwner(port);
      refused = Boolean(portOwnerRefusal(owner));
      return owner;
    },
  });
  // A stop that was sent but not confirmed inside the wait is handed off whether or
  // not the listener is still bound: the controller starts the successor as soon as
  // the port is free, which may already be now. Only a refused stop is a failure.
  const stillBound = !stopped.ok && !refused && (await isPortBound(PUBLIC_SHIM_PORT));
  recordGatewayLifecycle(`${operation}-supervisor-stop-finished`, {
    component: 'controller',
    pid: process.pid,
    child: incumbentPid ? { component: 'supervisor', pid: incumbentPid } : undefined,
    outcome: stopped.ok ? 'exited' : (refused ? 'refused' : (stillBound ? 'still-draining' : 'exit-unconfirmed')),
    ...(stopped.ok ? {} : { reason: stopped.reason }),
  });
  if (stopped.ok || refused) return { stopped };
  scheduleRecovery(incumbentPid);
  return {
    stopped,
    handedOff: {
      ok: false,
      reason: `the shim supervisor on :${PUBLIC_SHIM_PORT} did not exit within the stop wait; a detached recovery controller starts its successor once it releases the port`,
      started: [RECOVERY_CONTROLLER],
      handedOff: true,
      waitCutShort: quiet,
    },
  };
}

async function startAll({
  quiet = false,
  lifecycleOperation = null,
  resolveOwner = resolvePortOwner,
  probeShimHealth = fetchShimHealth,
  shimReady = shimHealthy,
  confirmDown = confirmProbeDown,
  isPortBound = portListening,
  // A number, or a function read when the wait begins, so a hook-bound caller can
  // spend only what its budget has left after the probes and any stop.
  startupWaitMs = startupWaitMsFor(quiet),
  launchSupervisor = spawnReparented,
  stopSupervisor = stopRunningSupervisor,
  scheduleRecovery = scheduleDetachedShimRecovery,
  controllerActive = recoveryControllerActive,
  findRecordedGateway = healthyRecordedGateway,
  reapOrphans = reapGatewayOrphans,
} = {}) {
  const owner = await resolveOwner(PUBLIC_SHIM_PORT);
  const reason = portOwnerRefusal(owner, PUBLIC_SHIM_PORT);
  if (reason) return { ok: false, reason };
  let recoveryAttempted = false;
  const finishRecovery = (result) => {
    if (recoveryAttempted && lifecycleOperation) {
      recordGatewayLifecycle(`${lifecycleOperation}-recovery-finished`, {
        component: lifecycleOperation,
        pid: process.pid,
        outcome: result.ok ? 'ready' : (result.handedOff ? 'handed-off-to-recovery-controller' : 'failed'),
        provenance: callerProvenance(),
      });
    }
    return { ...result, recoveryAttempted };
  };
  const beginRecovery = (why) => {
    if (recoveryAttempted || !lifecycleOperation) return;
    recoveryAttempted = true;
    recordGatewayLifecycle(`${lifecycleOperation}-recovery-started`, {
      component: lifecycleOperation,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      reason: why,
      provenance: callerProvenance(),
    });
  };
  const operationName = lifecycleOperation || 'start';
  // SQ-476: the reap below kills PIDs another caller's gateway may be serving
  // with, so whatever it does kill is recorded with who asked.
  const reapRecordedOrphans = async (supervisorPid, options) => {
    const reaped = await reapOrphans(supervisorPid, options);
    if (reaped.length) {
      recordGatewayLifecycle(`${operationName}-reaped-recorded-pids`, {
        component: operationName,
        pid: process.pid,
        reaped,
        provenance: callerProvenance(),
      });
    }
    return reaped;
  };
  // SQ-476: a caller that derived a different port from the one this state
  // dir's healthy gateway serves on must not replace it. It leaves the gateway
  // running, starts nothing, and says loudly which ports disagree and why.
  const adoptRecordedGateway = (gateway) => {
    if (gateway.shimPort !== PUBLIC_SHIM_PORT) warnLoudly(recordedPortMismatchWarning(gateway));
    recordGatewayLifecycle(`${operationName}-adopted-recorded-gateway`, {
      component: operationName,
      pid: process.pid,
      outcome: 'left-healthy-recorded-gateway-running',
      recorded: {
        guardianPid: gateway.guardianPid,
        shimPort: gateway.shimPort,
        portRecorded: gateway.portRecorded,
      },
      provenance: callerProvenance(),
    });
    return finishRecovery({
      ok: true,
      started: [],
      adoptedRecordedGateway: { guardianPid: gateway.guardianPid, shimPort: gateway.shimPort },
    });
  };
  mkdirs();
  const portOwner = owner.pid;
  const started = [];
  // A bound port means someone is home; a single failed /healthz probe is not proof
  // they are unhealthy. The SQ-23 incident tore down a supervisor that had been
  // healthy for 16 hours on exactly one bad probe during a concurrent `ensure` race.
  // Only decide the supervisor is actually down after PROBE_FAILURE_THRESHOLD
  // consecutive failures (PROBE_FAILURE_THRESHOLD in process-supervision.js). A port that isn't bound at all needs no such patience — it is
  // already unambiguous — so this never adds latency to a normal cold start.
  const portBound = await isPortBound(PUBLIC_SHIM_PORT);
  let health = null;
  let healthProbeAttempts = 0;
  if (portBound) {
    const healthProbe = await confirmDown(probeShimHealth, { isUp: (value) => value != null });
    health = healthProbe.value;
    healthProbeAttempts = healthProbe.attempts;
  }
  const staleSessionNotice = staleSessionReloadNotice(PLUGIN_VERSION, health);
  if (staleSessionNotice) noticeForUser(staleSessionNotice, { toStderr: true });
  // SQ-235: never leave :PUBLIC_SHIM_PORT dark after a stop. When the incumbent does
  // not exit inside the stop wait (a graceful drain took 3 minutes at 22:32Z), the
  // restart is handed to a detached controller instead of reported as a failure.
  const stopIncumbent = async () => {
    const { stopped, handedOff } = await stopIncumbentForRecovery({
      quiet,
      operation: lifecycleOperation || 'restart',
      incumbentPid: portOwner,
      stopSupervisor,
      isPortBound,
      scheduleRecovery,
    });
    if (handedOff) return finishRecovery(handedOff);
    if (!stopped.ok) return finishRecovery(stopped);
    reportSiblingSupervisorReplacement(stopped, quiet);
    return null;
  };
  // A controller already waiting on the incumbent owns this recovery; stopping or
  // starting anything here would race it for the listener.
  const deferToController = async () => {
    if (!(await controllerActive())) return null;
    return finishRecovery({
      ok: false,
      reason: `a detached recovery controller is already restarting the shim supervisor on :${PUBLIC_SHIM_PORT}`,
      started: [],
      handedOff: true,
      waitCutShort: quiet,
    });
  };
  if (health && shimNeedsRestart(PLUGIN_VERSION, health)) {
    const deferred = await deferToController();
    if (deferred) return deferred;
    beginRecovery(`installed model-gateway ${PLUGIN_VERSION} is newer than the serving shim (${servingShimVersion(health)})`);
    const failed = await stopIncumbent();
    if (failed) return failed;
  } else if (health) {
    await reapRecordedOrphans(portOwner);
  } else if (portBound) {
    const deferred = await deferToController();
    if (deferred) return deferred;
    beginRecovery(`shim /healthz did not answer after ${healthProbeAttempts} consecutive check${healthProbeAttempts === 1 ? '' : 's'} while :${PUBLIC_SHIM_PORT} stayed bound`);
    const failed = await stopIncumbent();
    if (failed) return failed;
  } else {
    // Nothing answers on this caller's port. Before reaping what the shared
    // state dir records, check whether that record is a healthy gateway on
    // another port (SQ-476: a caller with an overridden HOME derived a different
    // port and replaced a gateway that had been serving all along).
    const recorded = await findRecordedGateway();
    if (recorded) return adoptRecordedGateway(recorded);
    await reapRecordedOrphans(null, { findHealthyGateway: async () => null });
  }
  // Same patience for the final "is the shim actually serving" check, but only when
  // we have not just torn something down ourselves (in which case we already know
  // it's down; no need to wait) and something is plausibly bound on the shim's own
  // port (otherwise a cold start with nothing running would pay a needless delay).
  const shimPortBound = !recoveryAttempted && (await isPortBound(SHIM_PORT));
  const shimReadyProbe = await confirmDown(shimReady, {
    isUp: (value) => value === true,
    threshold: shimPortBound ? undefined : 1,
  });
  if (shimReadyProbe.down) {
    beginRecovery(`shim /healthz did not answer after ${shimReadyProbe.attempts} consecutive check${shimReadyProbe.attempts === 1 ? '' : 's'}`);
    try { fs.rmSync(SHIM_FAILURE_PATH); } catch {}
    // SQ-235 (21:03Z): reparented, not merely detached. The hook's own timeout kill
    // reached a supervisor this process had spawned because it was still our child.
    launchSupervisor('guardian', process.execPath, [resolveNewestInstalledCliPath(), 'serve-shim'], {});
    started.push('shim');
  }
  const waitMs = typeof startupWaitMs === 'function' ? startupWaitMs() : startupWaitMs;
  const readiness = await waitForStartupReadiness({ timeout: waitMs, shimReady });
  if (readiness.ok) {
    if (!quiet && started.length) log(`started: ${started.join(', ')}`);
    await writeCatalog().catch(() => { /* advisory only; sidequest just won't see fresh models */ });
    return finishRecovery({ ok: true, started });
  }
  if (!readiness.timedOut) return finishRecovery({ ok: false, reason: readiness.reason });
  // Our own wait window can expire while the gateway is, in fact, serving — exactly
  // what happened in the SQ-23 incident, where both racing `ensure` processes
  // reported "failed" while the gateway answered HTTP 200 in under 1ms. One
  // last authoritative check of live server state before this reports a false
  // failure: a racer whose own wait timed out but which can observe the gateway now
  // serving must report ready, not failed.
  if (await shimReady()) {
    await writeCatalog().catch(() => { /* advisory only; sidequest just won't see fresh models */ });
    return finishRecovery({ ok: true, started, recoveredAfterOwnTimeout: true });
  }
  return finishRecovery({
    ok: false,
    reason: `not healthy after ${Math.ceil(waitMs / 1000)}s (check logs in ${LOGS})`,
    started,
    waitCutShort: quiet,
  });
}

// Only the supervisor's /healthz carries `supervised`; a bare worker answer
// (or a pre-SQ-493 supervisor, which set `proxyRecovery` and is older anyway)
// is not proof the current supervisor is serving.
function shimNeedsRestart(installedVersion, health) {
  if (health?.supervised !== true) return true;
  const running = parseSemver(servingShimVersion(health));
  const installed = parseSemver(installedVersion);
  return !running || !installed || semverLt(running, installed);
}

async function restartSupervisorForVersionMismatch({ quiet = false, operation = 'restart', health = null, fetchHealth = fetchShimHealth, start = startAll } = {}) {
  const currentHealth = health || await fetchHealth().catch(() => null);
  if (currentHealth && !shimNeedsRestart(PLUGIN_VERSION, currentHealth)) return null;
  const stopped = await stopRunningSupervisor({ quiet, operation });
  if (!stopped.ok) return stopped;
  reportSiblingSupervisorReplacement(stopped, quiet);
  return start({ quiet, lifecycleOperation: operation });
}

// How `update` treats a supervisor restart it attempted after installing the
// proxy (SQ-183). An unconfirmed :18764 owner was left untouched and keeps
// serving, so the update itself succeeded: the outdated supervisor refreshes
// on the next `ensure`, just as a proxy that could not restart does. A foreign
// install's conflict, or a stop that ran and failed, is still fatal.
function supervisorRestartOutcome(result) {
  if (!result || result.ok) return { fatal: false, message: null };
  if (result.ownerState === 'unknown') {
    return {
      fatal: false,
      message: `model-gateway: shim supervisor not restarted: ${result.reason}. The update is installed; the running supervisor keeps serving and refreshes on the next \`ensure\`.`,
    };
  }
  return { fatal: true, message: `could not restart shim supervisor: ${result.reason}` };
}

async function restartShimIfOutdated({
  quiet = false,
  operation = 'restart',
  fetchHealth = fetchShimHealth,
  restartWorker = restartWorkerWithDrain,
  restartSupervisor = restartSupervisorForVersionMismatch,
  start = startAll,
} = {}) {
  let health;
  try { health = await fetchHealth(); } catch { return null; }
  if (!shimNeedsRestart(PLUGIN_VERSION, health)) return null;
  return restartSupervisor({ quiet, operation, health, restartWorker, start });
}

// What mode the running shim actually achieved this session: compat only if
// the user's hosts entry is present AND the shim actually managed to bind
// loopback:COMPAT_PORT (never trust the hosts file alone — a bind failure,
// e.g. no permission or something else already on :80, must fall back).
async function resolveIntendedMode() {
  const health = await fetchShimHealth();
  const compat = (health && health.compat) || { hostsDetected: false, port80Bound: false };
  return { mode: compat.hostsDetected && compat.port80Bound ? 'compat' : 'default', compat };
}

async function statusReport({ readiness = null } = {}) {
  const codex = readiness || await getCodexReadiness();
  const { checks, health } = codex;
  log('codex backend: ChatGPT Codex backend with this tree\'s pinned login');
  if (checks.shimRunning) log(`models advertised to Claude Code: ${health?.models ?? 'unavailable'}`);
  log(`shim (model router) on :${SHIM_PORT}: ${checks.shimRunning ? `running${checks.servingVersion ? ` (serving ${checks.servingVersion})` : ' (serving version unavailable)'}` : 'DOWN'}`);
  const foreignOwner = foreignPortOwner(PUBLIC_SHIM_PORT);
  if (foreignOwner) log(`shim supervisor conflict: PID ${foreignOwner.pid} owns :${PUBLIC_SHIM_PORT} from a different install root (${foreignOwner.installRoot || 'unknown'}).`);
  const compat = health?.compat;
  if (compat?.hostsDetected) {
    log(`RC-compatibility hosts entry: detected (${compat.hostsLine})`);
    log(`  127.0.0.1:${COMPAT_PORT} bound: ${compat.port80Bound ? 'yes' : `no${compat.reason ? ` (${compat.reason})` : ''}`}`);
  } else if (compat) {
    log('RC-compatibility hosts entry: not present (default gateway mode)');
  }
  log(`Codex readiness: ${codex.state}`);
  if (!codex.ready) log(codex.message);
  return { ok: codex.ready, health, readiness: codex };
}

// -------------------------------------------------------------- env wiring

function pinCommand() {
  if (args.length === 0) {
    for (const [alias, pin] of Object.entries(effectivePins())) {
      log(`${alias}: ${pin.value} (${pin.override ? `overridden; shipped default: ${pin.default}` : 'default'})`);
    }
    return;
  }

  const overrides = readPinOverrides();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    const alias = option && option.startsWith('--') ? option.slice(2) : null;
    const value = args[index + 1];
    if (!Object.hasOwn(PIN_ALIASES, alias) || value == null) {
      die('pin expects --opus, --sonnet, or --fable followed by a model id or default', 2);
    }
    if (value === 'default') {
      delete overrides[alias];
      continue;
    }
    if (!isValidPin(value)) die(`invalid ${alias} pin: use a non-empty model id without whitespace or shell characters`, 2);
    overrides[alias] = value;
  }
  writePinOverrides(overrides);
  log(`saved Claude alias pins to ${PIN_OVERRIDE_PATH}`);
  // SQ-307: "rewire this project" is advice to run a command that replaces the
  // project's base URL, so when that URL is someone else's gateway, say what the
  // rewire would cost before recommending it.
  const foreign = foreignBaseUrlForWrite(selectedWiringScope());
  if (foreign) {
    log(`${foreignBaseUrlSentence(foreign)}, so these pins stay inactive until you run \`node "${CLI_PATH}" env --write-project\`, which replaces that URL with this project's gateway wiring.`);
    return;
  }
  log('Rewire this project with env --write-project, then start a new Claude Code session for the change to apply.');
}

// -------------------------------------------------- custom model shortcuts

const ALIAS_USAGE = 'usage: model-gateway.js alias set <name> <model-id> | alias rm <name> | alias list';

// The gateway models a shortcut may name: the shim's live roster, minus the
// shortcut rows it already serves (those have no catalog details, which is the
// same test catalog.json uses). The shim is the only honest source -- the
// Antigravity rows are live-only -- so a shortcut cannot be set while it is
// down, and the refusal says so rather than accepting a name for a roster
// nobody has seen.
async function advertisedGatewayIds({ fetchModels = fetchShimModels } = {}) {
  registerCopilotWindows();
  const models = await fetchModels();
  return models.map((model) => model.id).filter((id) => modelCatalogDetails(id) != null);
}

function aliasTargetReport(aliases, advertisedIds) {
  const live = new Set(aliasAdvertisedTargets(advertisedIds, { aliases }).map(({ name }) => name));
  return Object.entries(aliases).map(([name, target]) => ({ name, target, advertised: live.has(name) }));
}

// `alias set <name> <model-id>`, `alias rm <name>`, `alias list`. fetchModels
// is a test seam; production reads the running shim.
async function aliasCommand({
  argv = args,
  stateDir = STATE,
  fetchModels = fetchShimModels,
  write = log,
  fail = die,
  setExitCode = (code) => { process.exitCode = code; },
} = {}) {
  const [action, ...rest] = argv;
  const profile = readModelProfiles({ stateDir });
  const file = modelProfilesPath(stateDir);
  if (profile.reason === 'symlinked') {
    return fail(`alias: ${file} is a symlink, not this tree's own shortcut file, so it was not read. Remove it and run the command again.`);
  }
  if (profile.reason === 'malformed' || profile.reason === 'unreadable') {
    return fail(`alias: ${file} could not be read as this tree's shortcut file (${profile.reason}). Fix or remove it, then run the command again.`);
  }

  if (action === 'list' || action === undefined) {
    if (rest.length) return fail(`alias list takes no arguments.\n${ALIAS_USAGE}`);
    const names = Object.keys(profile.aliases);
    if (!names.length) {
      write(`model shortcuts: none (${file}); add one with \`node "${CLI_PATH}" alias set <name> <model-id>\``);
      return { aliases: {} };
    }
    let advertisedIds = null;
    try { advertisedIds = await advertisedGatewayIds({ fetchModels }); } catch { advertisedIds = null; }
    write(`model shortcuts: ${names.length} in ${file}`);
    for (const { name, target, advertised } of aliasTargetReport(profile.aliases, advertisedIds || [])) {
      if (!advertisedIds) write(`  ${name} -> ${target} (the shim is not running, so this target was not checked)`);
      else if (advertised) write(`  ${name} -> ${target}`);
      else {
        write(`  ${name} -> ${target} (MISSING: that model is not advertised now, so \`/model ${name}\` is refused; repoint it or run \`node "${CLI_PATH}" alias rm ${name}\`)`);
        setExitCode(1);
      }
    }
    return { aliases: profile.aliases };
  }

  if (action === 'rm') {
    const [name, ...extra] = rest;
    if (!name || extra.length) return fail(`alias rm takes one name.\n${ALIAS_USAGE}`);
    if (!Object.hasOwn(profile.aliases, name)) {
      return fail(`alias rm: this tree has no shortcut named \`${name}\`. \`node "${CLI_PATH}" alias list\` shows the ones it has.`);
    }
    const { [name]: removed, ...aliases } = profile.aliases;
    writeModelProfiles({ aliases, profiles: profile.profiles }, { stateDir });
    write(`Removed the model shortcut \`${name}\` (was ${removed}) from ${file}. It stays in an open session's picker until Claude Code restarts.`);
    return { removed: name, target: removed };
  }

  if (action === 'set') {
    const [name, target, ...extra] = rest;
    if (!name || !target || extra.length) return fail(`alias set takes a name and a model id.\n${ALIAS_USAGE}`);
    let advertisedIds;
    try {
      advertisedIds = await advertisedGatewayIds({ fetchModels });
    } catch (error) {
      return fail(`alias set: the shim is not answering (${error.message}), so the target cannot be checked against the models it advertises. Run \`node "${CLI_PATH}" ensure\`, then try again.`);
    }
    const prepared = prepareAlias({ name, target, advertisedIds, pinValues: effectivePinValues() });
    if (prepared.message) return fail(`alias set refused: ${prepared.message}.`);
    const aliases = { ...profile.aliases, [prepared.name]: prepared.target };
    writeModelProfiles({ aliases, profiles: profile.profiles }, { stateDir });
    write(`Saved the model shortcut \`${prepared.name}\` -> ${prepared.target} to ${file}.`);
    write(`The shim advertises it as \`${aliasPickerId(prepared.name, prepared.advertisedId)}\` straight away; start a new Claude Code session to see it in /model, or type \`/model ${prepared.name}\` now.`);
    return { name: prepared.name, target: prepared.target };
  }

  return fail(ALIAS_USAGE);
}

// -------------------------------------------------- per-project model profiles

const PROFILE_USAGE = 'usage: model-gateway.js profile set <name> [--allow <pattern,..>] [--deny <pattern,..>] | profile alias <name> <shortcut> <model-id|--rm> | profile list | profile rm <name>';

// This tree's effective Claude pins, bare-form checked by the shortcut name
// rules: a shortcut named after a pinned model would capture every request
// Claude Code makes for opus/sonnet/fable (SQ-537).
function effectivePinValues() {
  return Object.values(effectivePins()).map((pin) => pin.value).filter(Boolean);
}

// `--allow a,b` or `--allow=a,b`. Returns the raw value (an empty string clears
// the list) or undefined when the option is absent, plus the remaining
// positional arguments.
function takePatternOption(argv, option) {
  const rest = [];
  let value;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === option) {
      value = argv[index + 1] === undefined ? '' : argv[index + 1];
      index += 1;
      continue;
    }
    if (argument.startsWith(`${option}=`)) {
      value = argument.slice(option.length + 1);
      continue;
    }
    rest.push(argument);
  }
  return { value, rest };
}

function parsePatternList(raw) {
  const patterns = String(raw).split(',').map((pattern) => pattern.trim()).filter(Boolean);
  const refusal = patterns.map((pattern) => validateProfilePattern(pattern)).find(Boolean);
  return refusal ? { message: refusal } : { patterns };
}

function describeProfile(entry) {
  const shortcuts = Object.entries(entry.aliases);
  return [
    `allow: ${entry.allow.length ? entry.allow.join(', ') : 'everything'}`,
    `deny: ${entry.deny.length ? entry.deny.join(', ') : 'nothing'}`,
    `shortcuts: ${shortcuts.length ? shortcuts.map(([name, target]) => `${name} -> ${target}`).join(', ') : 'none'}`,
  ].join('; ');
}

function profileSelectionHint(name) {
  return `Select it in a project: cd <project> && node "${CLI_PATH}" env --write-project --profile ${name} (it writes \`${MODEL_PROFILE_HEADER}: ${name}\` into that project's ANTHROPIC_CUSTOM_HEADERS, keeping any header of your own), then start a new Claude Code session.`;
}

const PROFILE_HIDING_NOTE = 'A profile hides rows from the /model list only; a hidden id typed by hand still routes, exactly as a window-floor row does. It is a shorter picker, not a security boundary.';

// `profile set|alias|rm|list`. fetchModels is a test seam; production reads the
// running shim, exactly as `alias set` does, because only the shim knows the
// roster a shortcut target has to be in.
async function profileCommand({
  argv = args,
  stateDir = STATE,
  fetchModels = fetchShimModels,
  write = log,
  fail = die,
} = {}) {
  const [action, ...rest] = argv;
  const record = readModelProfiles({ stateDir });
  const file = modelProfilesPath(stateDir);
  if (record.reason === 'symlinked') {
    return fail(`profile: ${file} is a symlink, not this tree's own profile file, so it was not read. Remove it and run the command again.`);
  }
  if (record.reason === 'malformed' || record.reason === 'unreadable') {
    return fail(`profile: ${file} could not be read as this tree's profile file (${record.reason}). Fix or remove it, then run the command again.`);
  }
  const unknownProfile = (name) => `this tree has no model profile named \`${name}\`. \`node "${CLI_PATH}" profile list\` shows the ones it has (${PROFILE_LIST_COMMAND}).`;

  if (action === 'list' || action === undefined) {
    if (rest.length) return fail(`profile list takes no arguments.\n${PROFILE_USAGE}`);
    const entries = profileList(record);
    if (!entries.length) {
      write(`model profiles: none (${file}); add one with \`node "${CLI_PATH}" profile set <name> --allow <pattern,..>\``);
      return { profiles: [] };
    }
    write(`model profiles: ${entries.length} in ${file}`);
    for (const entry of entries) write(`  ${entry.name}: ${describeProfile(entry)}`);
    write(PROFILE_HIDING_NOTE);
    return { profiles: entries };
  }

  if (action === 'rm') {
    const [name, ...extra] = rest;
    if (!name || extra.length) return fail(`profile rm takes one name.\n${PROFILE_USAGE}`);
    if (!Object.hasOwn(record.profiles, name)) return fail(`profile rm: ${unknownProfile(name)}`);
    const { [name]: removed, ...profiles } = record.profiles;
    writeModelProfiles({ aliases: record.aliases, profiles }, { stateDir });
    write(`Removed the model profile \`${name}\` from ${file}. A project that still selects it gets the full model list; unselect it with \`node "${CLI_PATH}" env --write-project\` in that project.`);
    return { removed: name };
  }

  if (action === 'set') {
    const allowOption = takePatternOption(rest, '--allow');
    const denyOption = takePatternOption(allowOption.rest, '--deny');
    const [name, ...extra] = denyOption.rest;
    if (!name || extra.length) return fail(`profile set takes one name, plus optional --allow and --deny patterns.\n${PROFILE_USAGE}`);
    const nameRefusal = validateProfileName(name);
    if (nameRefusal) return fail(`profile set refused: ${nameRefusal}.`);
    const allow = allowOption.value === undefined ? null : parsePatternList(allowOption.value);
    const deny = denyOption.value === undefined ? null : parsePatternList(denyOption.value);
    for (const parsed of [allow, deny]) {
      if (parsed?.message) return fail(`profile set refused: ${parsed.message}.`);
    }
    const current = record.profiles[name] && typeof record.profiles[name] === 'object' && !Array.isArray(record.profiles[name])
      ? record.profiles[name]
      : {};
    const next = { ...current };
    if (allow) next.allow = allow.patterns;
    if (deny) next.deny = deny.patterns;
    if (!next.allow) next.allow = [];
    if (!next.deny) next.deny = [];
    if (!next.aliases || typeof next.aliases !== 'object' || Array.isArray(next.aliases)) next.aliases = {};
    writeModelProfiles({ aliases: record.aliases, profiles: { ...record.profiles, [name]: next } }, { stateDir });
    const saved = profileFor(readModelProfiles({ stateDir }), name);
    write(`Saved the model profile \`${name}\` to ${file} (${describeProfile(saved)}).`);
    write(profileSelectionHint(name));
    write(PROFILE_HIDING_NOTE);
    return { name, profile: saved };
  }

  if (action === 'alias') {
    const [name, shortcut, target, ...extra] = rest;
    if (!name || !shortcut || !target || extra.length) {
      return fail(`profile alias takes a profile name, a shortcut name, and a model id or --rm.\n${PROFILE_USAGE}`);
    }
    const entry = profileFor(record, name);
    if (!entry) return fail(`profile alias: ${unknownProfile(name)}`);
    if (target === '--rm') {
      if (!Object.hasOwn(entry.aliases, shortcut)) {
        return fail(`profile alias: the profile \`${name}\` has no shortcut named \`${shortcut}\`. \`node "${CLI_PATH}" profile list\` shows the ones it has.`);
      }
      const { [shortcut]: removed, ...aliases } = entry.aliases;
      const profiles = { ...record.profiles, [name]: { ...record.profiles[name], aliases } };
      writeModelProfiles({ aliases: record.aliases, profiles }, { stateDir });
      write(`Removed the shortcut \`${shortcut}\` (was ${removed}) from the model profile \`${name}\` in ${file}.`);
      return { profile: name, removed: shortcut, target: removed };
    }
    let advertisedIds;
    try {
      advertisedIds = await advertisedGatewayIds({ fetchModels });
    } catch (error) {
      return fail(`profile alias: the shim is not answering (${error.message}), so the target cannot be checked against the models it advertises. Run \`node "${CLI_PATH}" ensure\`, then try again.`);
    }
    const prepared = prepareAlias({ name: shortcut, target, advertisedIds, pinValues: effectivePinValues() });
    if (prepared.message) return fail(`profile alias refused: ${prepared.message}.`);
    const aliases = { ...entry.aliases, [prepared.name]: prepared.target };
    const profiles = { ...record.profiles, [name]: { ...record.profiles[name], aliases } };
    writeModelProfiles({ aliases: record.aliases, profiles }, { stateDir });
    write(`Saved the shortcut \`${prepared.name}\` -> ${prepared.target} to the model profile \`${name}\` in ${file}.`);
    if (record.aliases[prepared.name]) {
      write(`It overrides this tree's own \`${prepared.name}\` -> ${record.aliases[prepared.name]} for projects that select \`${name}\`; every other project keeps the tree shortcut.`);
    }
    write(`A project selecting \`${name}\` sees it as \`${aliasPickerId(prepared.name, prepared.advertisedId)}\` in a new Claude Code session.`);
    return { profile: name, name: prepared.name, target: prepared.target };
  }

  return fail(PROFILE_USAGE);
}

async function syncGatewayWiring() {
  await refreshDetectedPins();
  const current = wiredMode();
  if (!current?.scope) return;
  const env = readSettingsForWrite(settingsPath(current.scope)).env || {};
  const expected = envBlockFor(current.mode);
  if (Object.entries(expected).some(([key, value]) => env[key] !== value)) {
    writeEnv(current.scope, false, { mode: current.mode, quiet: true });
    // SQ-175: a non-default account tree wired before per-account ports still
    // points at the shared legacy port, i.e. at another account's shim. Say so:
    // sessions already running keep that URL until Claude Code restarts.
    if (env.ANTHROPIC_BASE_URL === LEGACY_DEFAULT_BASE_URL && expected.ANTHROPIC_BASE_URL !== LEGACY_DEFAULT_BASE_URL) {
      log(`model-gateway: moved ${current.scope} wiring from the shared legacy port (${LEGACY_DEFAULT_BASE_URL}) to this account's own gateway (${expected.ANTHROPIC_BASE_URL}). Restart Claude Code.`);
    }
  }
}

async function envCommand() {
  for (const retired of ['--mode', '--show-mode']) {
    if (flag(retired)) {
      die(`env ${retired} was removed. Use env --write-project for this project, env --write-user for a shared fallback, or env --remove to unwire this project.`, 2);
    }
  }

  const reconcile = flag('--reconcile');
  const remove = flag('--remove');
  const writeProject = flag('--write-project');
  const writeUser = flag('--write-user');
  if (writeProject && writeUser) die('env accepts either --write-project or --write-user, not both', 2);
  if (reconcile && !writeUser) die('env --reconcile only applies to --write-user', 2);
  // SQ-537: the profile header belongs to ONE project, so it is written only by
  // the project-scoped write. --remove and a re-wire without --profile both
  // remove our line instead (writeEnv), which is how a project unselects.
  const profileIndex = args.indexOf('--profile');
  const profile = profileIndex >= 0 ? args[profileIndex + 1] : null;
  if (profileIndex >= 0) {
    if (remove) die(`env --remove removes this project's profile selection; it takes no --profile. To change the selection: node "${CLI_PATH}" env --write-project --profile <name>.`, 2);
    if (!writeProject) die('env --profile only applies to --write-project: the profile header selects models for one project, and a user-scoped write would select it for every project.', 2);
    if (!profile || profile.startsWith('--')) die(`env --profile takes a profile name. \`node "${CLI_PATH}" profile list\` shows this tree's profiles.`, 2);
    const record = readModelProfiles();
    if (!profileFor(record, profile)) {
      die(`env --profile refused: this tree has no model profile named \`${profile}\` (${modelProfilesPath()}). \`node "${CLI_PATH}" profile list\` shows the ones it has; \`node "${CLI_PATH}" profile set ${profile}\` creates it.`, 2);
    }
  }
  if (!writeProject && !writeUser && !remove) {
    log('add this to the "env" block of this project\'s .claude/settings.local.json:');
    log(JSON.stringify({ env: envBlockFor('default') }, null, 2));
    log('\nor use /model-gateway:model-gateway to run its env --write-project command');
    log('\nProject wiring is the default: this local block keeps this project and its executor worktrees routed after restart.');
    log('Use env --write-user only when you deliberately want the same fallback URL in every project.');
    log('RC-compatibility mode (restores /remote-control) is opt-in and automatic once you add the');
    log('hosts entry yourself; see the RC-compatibility mode section of the README.');
    return;
  }

  const scope = writeUser ? 'user' : 'project';
  recordProjectWiring();
  if (!remove) await refreshDetectedPins({ force: true });
  // explicit: this is the named command SQ-307's notice points at, so it is the
  // one path that may replace a base URL pointing at someone else's gateway.
  writeEnv(scope, remove, { explicit: true, profile, mode: remove ? 'default' : (await resolveIntendedMode()).mode });
  retireWiringModeConfig();
  if (remove || !writeUser) return;

  const targetBaseUrl = readSettingsForWrite(settingsPath('user')).env?.ANTHROPIC_BASE_URL;
  const result = reconcileRegisteredProjectWirings(targetBaseUrl, { confirm: reconcile });
  if (!result.conflicting.length) return;
  log(`${result.conflicting.length} recorded project-local wiring ${result.conflicting.length === 1 ? 'entry overrides' : 'entries override'} the user-scoped URL:`);
  for (const wiring of result.conflicting) log(`  ${wiring.file}`);
  if (reconcile) log(`removed model-gateway-owned wiring from ${result.reconciled.length} project${result.reconciled.length === 1 ? '' : 's'}`);
  else log('project files were not changed. To confirm cleanup, invoke env --write-user --reconcile for the model-gateway-owned entries shown above.');
}

// SQ-307. The one fact every caller has to state when it declines to wire, and
// the one caller-independent half of that line, so the two notices cannot drift.
function foreignBaseUrlSentence(foreign) {
  return `ANTHROPIC_BASE_URL in ${foreign.file} is ${foreign.value}, which is not a model-gateway endpoint`;
}

// mode only matters when writing (not removing); quiet suppresses this
// function's own logging so a caller doing an automatic mode switch can print
// its own single, more specific line instead. explicit marks a write the user
// asked for by name (env --write-project / --write-user), which is the only
// thing allowed to replace a base URL this plugin does not own.
function writeEnv(scope, remove, { mode = 'default', quiet = false, explicit = false, profile } = {}) {
  // SQ-307: setup reads a project pointed at a different gateway as simply "not
  // wired" and used to overwrite it here, silently. Removing only ever deletes
  // keys this plugin owns, so it stays safe; an unasked-for write does not.
  // Refusing must come before migrateLegacyProjectSettings, which would
  // otherwise move gateway keys around inside a project left untouched.
  const foreign = remove || explicit ? null : foreignBaseUrlForWrite(scope);
  if (foreign) {
    const target = settingsPath(scope);
    if (!quiet) {
      const untouched = path.resolve(target) === path.resolve(foreign.file) ? target : `${target} and ${foreign.file}`;
      log(`model-gateway: left ${untouched} unchanged: ${foreignBaseUrlSentence(foreign)}. Run \`node "${CLI_PATH}" env --write-project\` to replace it with this project's gateway wiring.`);
    }
    return { changed: false, file: target, foreign };
  }
  // Runs for the user scope too: a committed project settings.json carrying
  // gateway keys outranks ~/.claude/settings.json and would shadow this write.
  const migration = remove ? null : migrateLegacyProjectSettings();
  const effectiveMode = migration?.mode || mode;
  const file = settingsPath(scope);
  if (remove && !fs.existsSync(file)) {
    if (scope === 'project') recordProjectWiring();
    return { changed: false, file };
  }
  const settings = readSettingsForWrite(file);
  const original = JSON.stringify(settings);
  settings.env = settings.env || {};
  delete settings.env.ANTHROPIC_UNIX_SOCKET;
  if (remove) {
    const ownedPins = ownedPinValues();
    if (ourBaseUrls().includes(settings.env.ANTHROPIC_BASE_URL)) delete settings.env.ANTHROPIC_BASE_URL;
    for (const [k, v] of Object.entries({ ...gatewayEnvBlock(), ...LEGACY_ENV_BLOCK })) {
      const ours = ownedPins[k] ? ownedPins[k].has(String(settings.env[k])) : String(settings.env[k]) === String(v);
      if (ours) delete settings.env[k];
    }
    // SQ-537: ANTHROPIC_CUSTOM_HEADERS is the user's key as well, so unwiring
    // takes our one `x-model-gateway-profile` line out of it and leaves every
    // other line alone, deleting the key only when nothing else is in it.
    stripGatewayProfileHeader(settings.env);
    if (!Object.keys(settings.env).length) delete settings.env;
  } else {
    Object.assign(settings.env, envBlockFor(effectiveMode));
    // A write with --profile selects it; a re-wire without one unselects,
    // which is how a project goes back to the full roster. Either way only our
    // line is touched.
    // `profile` undefined means "leave the selection alone": every automatic
    // re-wire (syncGatewayWiring, syncCompatMode, setup) passes nothing, and a
    // project must not lose its profile to a background mode sync.
    if (scope === 'project' && profile !== undefined) setGatewayProfileHeader(settings.env, profile);
    for (const [k, v] of Object.entries(LEGACY_ENV_BLOCK)) {
      if (String(settings.env[k]) === String(v)) delete settings.env[k];
    }
    cleanLegacyGatewayModelCache();
  }
  if (remove && JSON.stringify(settings) === original) {
    if (scope === 'project') recordProjectWiring();
    return { changed: false, file };
  }
  writeSettings(file, settings);
  const verified = readSettingsForWrite(file);
  const expected = remove ? undefined : envBlockFor(effectiveMode).ANTHROPIC_BASE_URL;
  if (verified.env?.ANTHROPIC_BASE_URL !== expected) throw new Error(`Could not verify gateway settings in ${file}`);
  if (scope === 'project') recordProjectWiring();
  if (quiet) return { changed: true, file };
  log(`${remove ? 'removed from' : 'written to'} ${file}`);
  if (!remove) {
    log('new Claude Code sessions now use this wiring. Restart Claude Code, then open /model to see the Codex rows.');
    if (profile) {
      log(`this project selects the model profile \`${profile}\` (${MODEL_PROFILE_HEADER} in ANTHROPIC_CUSTOM_HEADERS, merged with any header of your own). Its /model list shows that profile's models and shortcuts; a model it hides still routes when its id is typed.`);
    }
  }
  return { changed: true, file };
}

// Called once per session (from `ensure`, after the shim is confirmed
// running) to keep the wired env in sync with the hosts file: promotes to
// compat mode when the entry appears and the shim actually bound :80, reverts
// to default the moment either condition stops holding (entry removed, or
// the port became unavailable). Exactly one log line when something changes;
// silent otherwise. Never touches settings this plugin didn't wire itself.
async function syncCompatMode() {
  const current = wiredMode();
  if (!current?.scope) return;
  const { mode, compat } = await resolveIntendedMode();
  if (mode === current.mode) return;
  writeEnv(current.scope, false, { mode, quiet: true });
  if (mode === 'compat') {
    log(`model-gateway: hosts entry mapping ${COMPAT_HOST} to loopback detected (${compat.hostsLine}); switched to RC-compatibility mode (http://${COMPAT_HOST} via 127.0.0.1:${COMPAT_PORT}). Restart Claude Code to enable /remote-control.`);
  } else {
    const why = compat.hostsDetected
      ? `127.0.0.1:${COMPAT_PORT} is unavailable${compat.reason ? ` (${compat.reason})` : ''}`
      : `the hosts entry mapping ${COMPAT_HOST} to loopback was removed`;
    log(`model-gateway: reverted to default gateway mode (${why}). Restart Claude Code.`);
  }
}

// ------------------------------------------------------------------ doctor

function configuredAutoCompactWindow() {
  const candidates = [{ source: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', value: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW }];
  for (const source of ['project-local', 'project-shared', 'user']) {
    const scope = source === 'project-local' ? 'project' : source;
    try {
      const value = JSON.parse(fs.readFileSync(settingsPath(scope), 'utf8')).autoCompactWindow;
      candidates.push({ source: `settings ${source}`, value });
    } catch {}
  }
  for (const candidate of candidates) {
    const window = Number(candidate.value);
    if (Number.isInteger(window) && window > 0) return { source: candidate.source, window };
  }
  return null;
}

function windowValue(value) {
  return Number.isFinite(value) ? String(value) : 'upstream-managed';
}

function evidenceDate(measurement) {
  const date = String(measurement || '').match(/\b\d{4}-\d{2}-\d{2}\b/);
  if (date) return date[0];
  return String(measurement || '').startsWith('unmeasured') ? 'unmeasured' : 'upstream-managed';
}

function nativeModelPolicyIds() {
  return [...new Set([
    ...Object.values(effectivePins()).map((pin) => pin.value),
    'claude-haiku-4-5',
  ])];
}

function modelWindowPolicyRow(id, pickerId = gatewayClientModelId(id)) {
  const policy = resolveGatewayModelPolicy(id);
  if (!policy) return null;
  const clientWindow = pickerId.endsWith('[1m]') ? 1000000 : CODEX_UNKNOWN_MODEL_WINDOW;
  const autoCompact = configuredAutoCompactWindow();
  const sentryPolicy = effectiveCodexSentryPolicy(policy);
  return {
    backend: policy.backend,
    backendId: policy.backend === 'anthropic' ? id.replace(/\[1m\]$/, '') : policy.backendId,
    pickerId,
    backendWindow: policy.backendWindow,
    advertisedWindow: gatewayAdvertisedWindow(id),
    clientWindow,
    clientCompactPoint: Math.min(autoCompact?.window ?? clientWindow, clientWindow) - 33000,
    sentry: policy.sentry,
    sentryTrigger: sentryPolicy ? `${sentryPolicy.compactTrigger} (${sentryPolicy.source})` : 'none',
    evidenceDate: evidenceDate(policy.measurement),
  };
}

function policyGatewayModelIds(liveIds = []) {
  if (liveIds.length) {
    return [...new Set(liveIds.filter((id) => {
      const backend = resolveGatewayModelPolicy(id)?.backend;
      return backend === 'codex' || backend === 'grok' || backend === 'antigravity' || backend === 'copilot';
    }))];
  }
  // Template-only default rows ('default', 'geminiDefault') have no concrete
  // pickerAlias and are never advertised by the shim, so they stay out of the
  // policy table and the expected live-id set.
  return Object.values(MODEL_WINDOW_POLICY)
    .filter((policy) => policy.pickerAlias && policy.backend !== 'anthropic')
    .map((policy) => policy.backendId);
}

function modelWindowPolicyRows(liveIds = []) {
  const gatewayRows = policyGatewayModelIds(liveIds).map((id) => modelWindowPolicyRow(id));
  const nativeRows = nativeModelPolicyIds().map((id) => modelWindowPolicyRow(id, id));
  return [...gatewayRows, ...nativeRows].filter(Boolean);
}

function expectedShimModelIds(liveIds = []) {
  const policyIds = modelWindowPolicyRows(liveIds)
    .filter((row) => row.backend !== 'anthropic')
    .map((row) => row.pickerId);
  // SQ-536: the shim also advertises one row per user-named shortcut whose
  // target is live. A shortcut has no policy row of its own -- it borrows its
  // target's window -- so without this every shortcut would come back as an
  // "extra" live id and fail an otherwise healthy doctor. The live list already
  // holds those shortcut rows, so they are filtered out of the target lookup:
  // only a real gateway row can be a target, and a hand-edited file chaining
  // one shortcut onto another must not be reported as advertised when the shim
  // (which resolves targets against its roster, not its response) refuses it.
  return [...policyIds, ...aliasModelIds(liveIds.filter((id) => modelCatalogDetails(id) != null))];
}

function modelIdDifference(liveIds) {
  const live = new Set(liveIds);
  const expected = new Set(expectedShimModelIds(liveIds));
  return {
    missing: [...expected].filter((id) => !live.has(id)),
    extra: [...live].filter((id) => !expected.has(id)),
  };
}

function reportModelWindowPolicy(liveIds = []) {
  const autoCompact = configuredAutoCompactWindow();
  log(`model window policy: ${autoCompact
    ? `auto-compact cap ${autoCompact.window} (${autoCompact.source})`
    : 'no auto-compact cap configured'}`);
  log('backend id | picker/client id | backend window | advertised window | client window | client compact point | sentry | effective trigger | evidence date');
  for (const row of modelWindowPolicyRows(liveIds)) {
    log([
      row.backendId,
      row.pickerId,
      windowValue(row.backendWindow),
      windowValue(row.advertisedWindow),
      row.clientWindow,
      row.clientCompactPoint,
      row.sentry,
      row.sentryTrigger,
      row.evidenceDate,
    ].join(' | '));
  }
}

async function reportLiveShimModelPolicy() {
  let liveIds;
  try {
    liveIds = (await fetchShimModels()).map((model) => model.id);
  } catch (error) {
    log(`live shim model ids: unavailable (${error.message})`);
    reportModelWindowPolicy();
    return false;
  }
  reportModelWindowPolicy(liveIds);
  const { missing, extra } = modelIdDifference(liveIds);
  if (!missing.length && !extra.length) {
    log('live shim model ids: PASS (match the installed policy)');
    return true;
  }
  console.error(`model-gateway: FAIL: live shim model ids differ from policy; missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}. Restart the shim through the normal ensure/setup path, then restart Claude Code sessions so the picker re-discovers.`);
  process.exitCode = 1;
  return false;
}

// SQ-536: doctor's one shortcut line. `liveModels` is the /v1/models list
// doctor already fetched, so nothing is fetched twice; without it the targets
// are listed unchecked rather than silently reported as fine. A shortcut whose
// target has left the roster is flagged, because `/model <name>` is refused
// from then on and the picker row is gone with no other explanation.
function reportModelShortcuts(liveModels, { stateDir = STATE } = {}) {
  const profile = readModelProfiles({ stateDir });
  const file = modelProfilesPath(stateDir);
  if (profile.reason && profile.reason !== 'missing') {
    log(`model shortcuts: ${file} was not read (${profile.reason}); this tree advertises no shortcuts until that is fixed`);
    return;
  }
  const names = Object.entries(profile.aliases);
  if (!names.length) {
    log(`model shortcuts: none (${file})`);
    return;
  }
  if (!Array.isArray(liveModels)) {
    log(`model shortcuts: ${names.length} in ${file}, targets unchecked (the live model list is unavailable): ${names.map(([name, target]) => `${name} -> ${target}`).join(', ')}`);
    return;
  }
  // The shortcut rows the shim already serves are filtered out: a target is a
  // real gateway row, never another shortcut.
  const advertisedIds = liveModels
    .map((model) => model?.id)
    .filter((id) => typeof id === 'string' && modelCatalogDetails(id) != null);
  const rows = aliasTargetReport(profile.aliases, advertisedIds);
  const missing = rows.filter((row) => !row.advertised);
  log(`model shortcuts: ${rows.length} in ${file}: ${rows.map(({ name, target }) => `${name} -> ${target}`).join(', ')}`);
  if (!missing.length) return;
  const one = missing.length === 1;
  console.error(`model-gateway: WARNING: ${one ? '1 model shortcut points' : `${missing.length} model shortcuts point`} at a model this gateway no longer advertises (${missing.map(({ name, target }) => `${name} -> ${target}`).join(', ')}), so \`/model <name>\` is refused for ${one ? 'it' : 'them'}. Repoint ${one ? 'it' : 'each one'} with \`node "${CLI_PATH}" alias set <name> <model-id>\` or drop it with \`alias rm <name>\`.`);
}

// SQ-537: doctor's model-profile block. It answers two questions a user cannot
// answer from the picker: which profile each wired project selects, and whether
// that name still exists (an unknown one is NOT an error for the shim -- it
// serves the full roster -- so this report is the only place it surfaces).
function modelProfileReportLines(record, selections, { file, cachePath = GATEWAY_MODELS_CACHE, cliPath = CLI_PATH } = {}) {
  const lines = [];
  const warnings = [];
  if (record.reason && record.reason !== 'missing') {
    return { lines: [`model profiles: ${file} was not read (${record.reason}); every project gets the full model list until that is fixed`], warnings };
  }
  const entries = profileList(record);
  lines.push(entries.length
    ? `model profiles: ${entries.length} in ${file}: ${entries.map((entry) => `${entry.name} (${describeProfile(entry)})`).join('; ')}`
    : `model profiles: none (${file}); every project gets this tree's full model list`);
  for (const selection of selections) {
    const known = Boolean(profileFor(record, selection.profile));
    lines.push(`model profiles: ${selection.label} selects \`${selection.profile}\`${known ? '' : ' (UNKNOWN)'} (${MODEL_PROFILE_HEADER} in ${selection.file})`);
    if (!known) {
      warnings.push(`model-gateway: WARNING: ${selection.label} selects the model profile \`${selection.profile}\`, which this tree does not define (${file}), so its sessions get the full model list. Create it with \`node "${cliPath}" profile set ${selection.profile}\`, or clear the selection with \`node "${cliPath}" env --write-project\` in that project.`);
    }
  }
  if (entries.length) {
    lines.push('model profiles: a profile hides rows from /model; an id it hides still routes when it is typed, so it is a shorter picker, not a security boundary.');
    lines.push(`model profiles: under an OAuth login the /model picker reads the tree-wide discovery cache (${cachePath}), which carries this tree's whole roster and its shortcuts and is never filtered per project; the per-project filter applies to the live GET /v1/models answer.`);
  }
  return { lines, warnings };
}

// Every project whose settings name a profile: this one first, then each
// recorded wired project, so a selection made somewhere else is still visible.
function modelProfileSelections({ audit } = {}) {
  const selections = [];
  const here = process.cwd();
  const local = projectSelectedProfile(here);
  if (local) selections.push({ label: 'this project', file: local.file, profile: local.profile });
  for (const wiring of audit?.wired || []) {
    if (path.resolve(wiring.project) === path.resolve(here)) continue;
    const selection = projectSelectedProfile(wiring.project);
    if (selection) selections.push({ label: wiring.project, file: selection.file, profile: selection.profile });
  }
  return selections;
}

function reportModelProfiles({ stateDir = STATE, audit = projectWiringAudit() } = {}) {
  const record = readModelProfiles({ stateDir });
  const { lines, warnings } = modelProfileReportLines(record, modelProfileSelections({ audit }), { file: modelProfilesPath(stateDir) });
  for (const line of lines) log(line);
  for (const warning of warnings) console.error(warning);
}

async function doctor({
  readiness: suppliedReadiness = null,
  enablement = gatewayPluginEnablement(),
  pruneWiredProjects = flag('--prune-wired-projects'),
  // Test seams for the Copilot seat lookup; production uses the real fetch.
  copilotFetch,
  copilotHosts,
} = {}) {
  recordedGatewayPids();
  const readiness = suppliedReadiness || await getCodexReadiness();
  for (const line of codexAccountReportLines({ check: readiness.checks.codexAccount })) log(line);
  try {
    grokBackend.readGrokAuth();
    log(`grok auth: present (${grokBackend.readGrokVersion()})`);
  } catch (error) {
    log(`grok auth: ${error.message}`);
  }
  try {
    log(await copilotDoctorLine({ fetchImpl: copilotFetch, hosts: copilotHosts }));
  } catch (error) {
    log(`copilot: unavailable (${copilotErrorCode(error)}): ${error.message}`);
  }
  const status = await statusReport({ readiness });
  const servingVersion = readiness.checks.servingVersion;
  log(`serving shim version: ${servingVersion || 'unavailable'}`);
  log(`lifecycle evidence: ${lifecycleLogPath()}`);
  const observedExit = latestObservedLifecycleExit();
  if (observedExit) {
    const identity = observedExit.child || { component: observedExit.component, pid: observedExit.pid };
    const exitCode = Object.hasOwn(observedExit, 'exitCode') ? observedExit.exitCode : 'unavailable';
    log(`lifecycle exit evidence: observed ${identity.component} PID ${identity.pid}; exit code ${exitCode}; signal ${observedExit.signal || 'none'}`);
  } else {
    log('lifecycle exit evidence: no observed exit record. A force-killed supervisor or OS termination may leave no final record.');
  }
  const hookWaitCutShort = latestHookWaitCutShort();
  if (hookWaitCutShort) {
    log(`lifecycle startup evidence: SessionStart started the supervisor and stopped waiting after ${QUIET_STARTUP_WAIT_MS / 1000}s; it kept starting in the background (${hookWaitCutShort.at}).`);
  }
  log('model fallback diagnostic: if dispatch and served models appear different, reproduce in a throwaway session with CLAUDE_CODE_NO_MODEL_FALLBACK=true; unset it afterwards. It turns silent fallback into a thrown error identifying the call site, while normal operation should keep graceful fallback for transient 5xx errors.');
  if (readiness.checks.shimRunning && !readiness.checks.servingVersionMatches) {
    log(`model-gateway: VERSION MISMATCH: CLI ${PLUGIN_VERSION}, serving shim ${servingVersion}. Run node "${resolveNewestInstalledCliPath()}" ensure to replace the stale supervisor.`);
  }
  const catalog = readCatalog();
  let liveModels = null;
  if (readiness.checks.shimRunning) {
    try { liveModels = await fetchShimModels(); } catch { /* no comparison without a live list */ }
  }
  log(catalog && Array.isArray(catalog.models)
    ? `catalog: ${catalog.models.length} models at ${CATALOG_PATH} (writtenBy: ${catalog.writtenBy || 'unknown'})${catalogDriftNote(catalog, liveModels)}`
    : 'catalog: not written yet');
  await reportGatewayDiscoveryCache({ fetched: liveModels });
  reportModelShortcuts(liveModels);
  reportModelProfiles();
  for (const [alias, pin] of Object.entries(effectivePins())) {
    log(`Claude ${alias} pin: ${pin.value}${pin.override ? ` (overridden; shipped default: ${pin.default})` : ' (default)'}`);
  }
  await reportLiveShimModelPolicy();
  const activeScope = selectedWiringScope();
  const effective = effectiveBaseUrl();
  const modeFor = (base) => (base === COMPAT_BASE_URL ? 'compat' : base === DEFAULT_BASE_URL || base === LEGACY_DEFAULT_BASE_URL ? 'default' : null);
  const labelFor = {
    env: 'process env',
    'project-local': 'project settings.local.json',
    'project-shared': 'project settings.json',
    user: 'user settings.json',
  };
  const scopeFor = { 'project-local': 'project', 'project-shared': 'project', user: 'user' };
  const effectiveWired = ourBaseUrls().includes(effective.value);
  const effectiveLocation = effective.source
    ? `${labelFor[effective.source]}${effective.file ? ` (${effective.file})` : ''}`
    : 'none';
  log(`wiring: effective ${effectiveLocation}${effectiveWired ? ' [model-gateway]' : ''}`);
  log('default wiring target: this project\'s .claude/settings.local.json');
  for (const source of ['env', 'project-local', 'project-shared', 'user']) {
    const scope = scopeFor[source];
    const file = source === 'env' ? null : settingsPath(source === 'project-local' ? 'project' : source);
    let base = source === 'env' ? process.env.ANTHROPIC_BASE_URL : null;
    if (file) {
      try { base = JSON.parse(fs.readFileSync(file, 'utf8')).env?.ANTHROPIC_BASE_URL; } catch {}
    }
    const wired = ourBaseUrls().includes(base);
    const mode = modeFor(base);
    const tags = [source === effective.source ? ' [effective]' : '', scope === activeScope ? ' [default write target]' : ''].join('');
    const modeLabel = mode === 'compat' ? ' [RC-compatibility mode]' : mode === 'default' ? ' [default mode]' : '';
    log(`${labelFor[source]}: ${wired ? 'wired' + modeLabel : 'not wired'}${file ? ` (${file})` : ''}${tags}`);
  }
  if (effective.source === 'project-local' && effective.shadowed.some(({ source }) => source === 'user')) {
    log('wiring precedence: project settings.local.json wins over user settings.json.');
  }
  if (!enablement.enabled) {
    log(`plugin: ${enablement.pluginId} is disabled in ${enablement.file}; Claude Code starts no gateway for this tree.`);
  }
  if (!effectiveWired && !enablement.enabled) {
    // SQ-345: suggesting `env --write-project` to a disabled tree would wire it
    // into the very ECONNREFUSED this report exists to catch.
    log('wiring: not configured, as expected while the plugin is disabled');
  } else if (!effectiveWired) {
    console.error('model-gateway: ERROR: wiring is not configured. Run /model-gateway:model-gateway, then use its env --write-project command and restart Claude Code.');
    process.exitCode = 1;
  }
  // SQ-345: other projects wired through this gateway break silently when it is
  // disabled or down. Report them, and the registry's stale entries; change
  // nothing unless --prune-wired-projects was given.
  reportProjectWiring({ enablement, shimRunning: Boolean(readiness.checks.shimRunning), pruneWiredProjects });
  const effectiveMode = modeFor(effective.value);
  const shadowedMode = effective.shadowed.find((definition) => {
    const mode = modeFor(definition.value);
    return mode && mode !== effectiveMode;
  });
  if (effectiveMode && shadowedMode) {
    const shadowedLocation = shadowedMode.file || 'process env ANTHROPIC_BASE_URL';
    const effectiveLocation = effective.file || 'process env ANTHROPIC_BASE_URL';
    const resolution = effective.source === 'project-local'
      ? `Project settings.local.json wins. Make the modes agree with env --write-project or remove ANTHROPIC_BASE_URL from ${shadowedLocation}.`
      : effective.source === 'env'
        ? `Process env wins. Update or remove its ANTHROPIC_BASE_URL before changing settings.`
        : `The highest-precedence setting wins. Make the modes agree with env --write-project or remove ANTHROPIC_BASE_URL from ${shadowedLocation}.`;
    console.error(`model-gateway: ERROR: effective ${effectiveLocation} uses ${effectiveMode} mode, but shadowed ${shadowedLocation} uses ${modeFor(shadowedMode.value)} mode. ${resolution} Restart Claude Code.`);
    process.exitCode = 1;
  }
  const scope = installScope();
  if (scope === 'project-only') {
    log('install scope: project (expected for project-local wiring)');
  } else if (scope === 'user') {
    log('install scope: user (shared installation)');
  }
  if (!status.ok) process.exitCode = 1;
}

// ------------------------------------------------------------ model catalog
//
// sidequest (same marketplace) auto-discovers Codex models by reading this
// file: $CLAUDE_CONFIG_DIR/model-gateway/catalog.json. Shape is a frozen contract
// (see plugins/sidequest/lib/discovery.js) — don't change it casually.

// ----------------------------------------------------------- codex account
//
// US-9: the Codex login a tree uses is decided by one file,
// $STATE/codex-account.json, written only by `codex-account set`. Nothing pins
// automatically and nothing falls back: not CODEX_HOME, not ~/.codex, not
// ~/.config/claude-code-proxy. These are the doctor lines and the two subcommands.

// Doctor's account lines. `check` is readiness.checks.codexAccount (the pin
// plus the identity check against the live auth.json); the pin is re-read on
// its own so a tree whose login no longer matches still shows what it is
// pinned to.
function codexAccountReportLines({ check, readPin = () => readCodexAccount(), setCommand = codexAccountSetCommand() } = {}) {
  const lines = [];
  let pin = null;
  let pinError = null;
  try { pin = readPin(); } catch (error) { pinError = error; }
  if (pin) {
    lines.push(`codex account: pinned to ${pin.email}, Codex home ${pin.codexHome}`);
  } else {
    lines.push(`codex account: NOT PINNED: ${pinError?.message || 'the pin could not be read'}`);
    lines.push(`codex account: pin this tree with \`${setCommand}\` (after \`CODEX_HOME=<that dir> codex login\` with the account this tree should use)`);
  }
  if (check?.ok) {
    lines.push(`codex login: ${path.join(check.codexHome, 'auth.json')} is the pinned identity (${check.email})`);
  } else if (pin) {
    lines.push(`codex login: REFUSED (${check?.state || 'unavailable'}): ${check?.message || 'the login could not be checked'}`);
  }
  return lines;
}

function codexAccountUsage() {
  return `usage: model-gateway.js codex-account set --codex-home <dir> | codex-account show\n  for this tree: ${codexAccountSetCommand()}`;
}

// `codex-account set --codex-home <dir>` pins the login in <dir>/auth.json to
// this tree; `codex-account show` prints the pin and whether the live login
// still matches it. `set` refuses ~/.codex (physically), an auth.json without
// both an account id and an id_token email, and an internally inconsistent one.
async function codexAccountCommand({
  argv = args,
  statePath = STATE,
  pin = pinCodexAccount,
  verify = verifyCodexAccount,
  readPin = readCodexAccount,
  write = log,
  fail = die,
} = {}) {
  const [action, ...rest] = argv;
  if (action === 'set') {
    const index = rest.indexOf('--codex-home');
    const inline = rest.find((value) => value.startsWith('--codex-home='));
    const codexHome = inline ? inline.slice('--codex-home='.length) : (index >= 0 ? rest[index + 1] : null);
    if (!codexHome || codexHome.startsWith('--')) return fail(`codex-account set needs --codex-home <dir>.\n${codexAccountUsage()}`);
    let pinned;
    try {
      pinned = pin({ statePath, codexHome });
    } catch (error) {
      return fail(`codex-account set refused: ${error.message}`);
    }
    write(`codex account pinned for this tree: ${pinned.email}, Codex home ${path.resolve(codexHome)}`);
    write(`pin file: ${path.join(statePath, 'codex-account.json')}. Codex requests from this tree now use only that login; run \`node "${CLI_PATH}" ensure\` (or wait up to a minute) for the model list to refresh.`);
    return { pinned };
  }
  if (action === 'show') {
    let account;
    try {
      account = readPin(statePath);
    } catch (error) {
      write(`codex account: not pinned: ${error.message}`);
      write(`for this tree: ${codexAccountSetCommand()}`);
      process.exitCode = 1;
      return { account: null };
    }
    write(`codex account: ${account.email}`);
    write(`codex home: ${account.codexHome}`);
    try {
      verify(statePath);
      write('live login: matches the pin');
    } catch (error) {
      write(`live login: REFUSED (${error instanceof CodexAccountError ? error.code : 'unavailable'}): ${error.message}`);
      process.exitCode = 1;
    }
    return { account };
  }
  return fail(codexAccountUsage());
}

// --------------------------------------------------------- copilot account
//
// US-11 contract section E. The GitHub account a tree uses for Copilot is the
// pin copilot-auth writes at $STATE/copilot-account.json, and only
// `copilot-account login` writes it (a device flow the user completes in a
// browser). Nothing here prints a GitHub token, a token prefix or the Copilot
// bearer: lines name the GitHub login, the host and file paths only. doctor
// reads the pin and the token file and at most exchanges the saved token for
// the seat; it never starts a device flow.
//
// These command strings match the ones copilot-auth's own error messages tell
// the user to run, so the advice and the CLI cannot drift apart.
const COPILOT_LOGIN_COMMAND = 'model-gateway copilot-account login';
const COPILOT_REPLACE_COMMAND = `${COPILOT_LOGIN_COMMAND} --replace`;
const COPILOT_REFRESH_COMMAND = 'model-gateway copilot-models refresh';
// doctor and show look the seat up online; a dead network must cost seconds,
// not copilot-auth's 30s per-request ceiling. The models fetch has no ceiling
// of its own, so the CLI gives it one.
const COPILOT_SEAT_LOOKUP_TIMEOUT_MS = 8000;
const COPILOT_MODELS_TIMEOUT_MS = 30000;

function copilotAccountUsage() {
  return `usage: model-gateway.js copilot-account login [--replace] | copilot-account show [--offline] | copilot-account logout`;
}

function copilotModelsUsage() {
  return 'usage: model-gateway.js copilot-models refresh';
}

// globalThis.fetch with a deadline. Only ever wraps the real fetch for the
// real GitHub hosts: copilot-auth refuses its test-only hosts override unless
// a test injects its own fetchImpl, and nothing here passes hosts by default.
function copilotFetchWithTimeout(ms, base = globalThis.fetch) {
  return (url, init = {}) => {
    const deadline = AbortSignal.timeout(ms);
    return base(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
  };
}

function copilotErrorCode(error) {
  return typeof error?.code === 'string' && error.code ? error.code : 'unavailable';
}

// Fetches the pinned account's /models into copilot-models.json through a
// fresh, identity-checked session. Returns counts for the caller to print.
async function refreshCopilotModelList({ stateDir, fetchImpl, hosts }) {
  const session = await getCopilotSession({ stateDir, fetchImpl, hosts });
  const record = await refreshCopilotModels({
    stateDir,
    session,
    fetchImpl: fetchImpl || copilotFetchWithTimeout(COPILOT_MODELS_TIMEOUT_MS),
  });
  const listed = listCopilotModels({ stateDir });
  const hidden = hiddenCopilotModels({ stateDir });
  return { githubLogin: session.githubLogin, listed: listed.length, hidden, total: record.models.length, path: record.path };
}

// catalog.json is written from the running shim's /v1/models, so it can only
// be refreshed while the shim is up; otherwise the next ensure writes it.
async function refreshCatalogAfterCopilot({ healthy = shimHealthy, write = writeCatalog } = {}) {
  if (!(await healthy())) {
    return `catalog: not refreshed (the shim is not running); \`node "${CLI_PATH}" ensure\` starts it and rewrites ${CATALOG_PATH}`;
  }
  try {
    const catalog = await write();
    return `catalog: refreshed, ${Array.isArray(catalog?.models) ? catalog.models.length : 0} models at ${CATALOG_PATH}`;
  } catch (error) {
    return `catalog: refresh failed: ${error.message}`;
  }
}

// One models refresh plus one catalog refresh, reported as lines. ok:false
// when the models refresh failed (the catalog is then left alone).
async function copilotModelsRefreshLines({ stateDir, fetchImpl, hosts, refreshCatalog }) {
  let result;
  try {
    result = await refreshCopilotModelList({ stateDir, fetchImpl, hosts });
  } catch (error) {
    return {
      ok: false,
      lines: [`copilot models: refresh failed (${copilotErrorCode(error)}): ${error.message}`],
    };
  }
  // SQ-521: rows under the window floor are cached and still route when typed,
  // but are named here because /model will not show them.
  const hiddenNote = describeHiddenCopilotModels(result.hidden);
  const lines = [`copilot models: ${result.listed} listed for ${result.githubLogin} (${result.total} in ${result.path}; rows awaiting a Copilot policy opt-in are kept but not listed${hiddenNote ? `; ${hiddenNote}` : ''})`];
  lines.push(await refreshCatalog());
  return { ok: true, lines };
}

// What login prints when it refuses. pinned_to_other_account names the pinned
// login and the one that signed in (copilot-auth's message does), never a token.
function copilotLoginRefusal(error) {
  const code = copilotErrorCode(error);
  if (code === 'pinned_to_other_account') {
    // copilot-auth's messages already name `--replace`; say it only if one stops.
    const replaceHint = error.message.includes('--replace')
      ? ''
      : ` Without --replace the pin is never changed; \`${COPILOT_REPLACE_COMMAND}\` re-pins this tree to the account you sign in with.`;
    return `copilot-account login refused (pinned_to_other_account): ${error.message}${replaceHint}`;
  }
  return `copilot-account login failed (${code}): ${error.message}`;
}

// `copilot-account login [--replace]` runs the device flow and pins the
// account that signed in, then refreshes the model list and the catalog;
// `show` prints the pin, whether a token is saved and (online) the seat;
// `logout` removes this tree's token and pin. fetchImpl, hosts and sleep are
// test seams; production passes none of them.
async function copilotAccountCommand({
  argv = args,
  stateDir = STATE,
  fetchImpl,
  hosts,
  sleep,
  write = log,
  fail = die,
  setExitCode = (code) => { process.exitCode = code; },
  refreshCatalog = refreshCatalogAfterCopilot,
} = {}) {
  const [action, ...rest] = argv;
  if (action === 'login') {
    const unknown = rest.filter((value) => value !== '--replace');
    if (unknown.length) return fail(`copilot-account login does not take ${unknown.join(' ')}.\n${copilotAccountUsage()}`);
    let pinned;
    try {
      pinned = await loginCopilotAccount({
        stateDir,
        fetchImpl,
        hosts,
        sleep,
        replace: rest.includes('--replace'),
        onDeviceCode: ({ verificationUri, userCode }) => write(`Open ${verificationUri} and enter ${userCode}`),
      });
    } catch (error) {
      return fail(copilotLoginRefusal(error));
    }
    write(`Pinned this tree to GitHub account ${pinned.githubLogin}`);
    write(`pin file: ${copilotAccountPath(stateDir)}; GitHub token saved to ${copilotTokenPath(stateDir)} (never printed). Copilot requests from this tree use only that account.`);
    const refreshed = await copilotModelsRefreshLines({ stateDir, fetchImpl, hosts, refreshCatalog });
    for (const line of refreshed.lines) write(line);
    if (!refreshed.ok) {
      write(`The account is pinned, but its model list was not fetched. Fix the cause above, then run \`${COPILOT_REFRESH_COMMAND}\`.`);
      setExitCode(1);
    }
    return { pinned, modelsRefreshed: refreshed.ok };
  }
  if (action === 'show') {
    const unknown = rest.filter((value) => value !== '--offline');
    if (unknown.length) return fail(`copilot-account show does not take ${unknown.join(' ')}.\n${copilotAccountUsage()}`);
    let account;
    try {
      account = await showCopilotAccount({ stateDir });
    } catch (error) {
      write(`copilot account: not pinned: ${error.message}`);
      setExitCode(1);
      return { account: null };
    }
    if (!account.pinned) {
      write('copilot account: not pinned');
      write(`for this tree: ${COPILOT_LOGIN_COMMAND}`);
      setExitCode(1);
      return { account };
    }
    write(`copilot account: ${account.githubLogin}`);
    write(`host: ${account.host}`);
    write(`github token: ${account.token}${account.token === 'present' ? ` (${copilotTokenPath(stateDir)}; never printed)` : ''}`);
    write(`pin file: ${copilotAccountPath(stateDir)}`);
    if (account.token !== 'present') {
      write(`sign in again as ${account.githubLogin}: ${COPILOT_LOGIN_COMMAND}`);
      setExitCode(1);
      return { account };
    }
    if (rest.includes('--offline')) return { account };
    try {
      const online = await showCopilotAccount({ stateDir, fetchImpl: fetchImpl || copilotFetchWithTimeout(COPILOT_SEAT_LOOKUP_TIMEOUT_MS), hosts });
      account = online;
      const note = {
        none: ' (this account has no Copilot seat the gateway can use)',
        unknown: ' (the Copilot token exchange failed; try again, or run doctor)',
      }[online.seat] || '';
      write(`seat: ${online.seat || 'unknown'}${note}`);
      if (online.seat === 'none' || online.seat === 'unknown') setExitCode(1);
    } catch (error) {
      write(`seat: REFUSED (${copilotErrorCode(error)}): ${error.message}`);
      setExitCode(1);
    }
    return { account };
  }
  if (action === 'logout') {
    if (rest.length) return fail(`copilot-account logout takes no arguments.\n${copilotAccountUsage()}`);
    const { tokenRemoved, pinRemoved } = logoutCopilotAccount({ stateDir });
    const removed = [tokenRemoved && 'GitHub token', pinRemoved && 'account pin'].filter(Boolean);
    write(removed.length
      ? `Removed this tree's Copilot ${removed.join(' and ')}. Copilot models are unavailable here until \`${COPILOT_LOGIN_COMMAND}\`.`
      : 'copilot account: nothing to remove; this tree had no Copilot token or pin.');
    return { tokenRemoved, pinRemoved };
  }
  return fail(copilotAccountUsage());
}

// `copilot-models refresh`: re-fetch the pinned account's model list, then
// the catalog.
async function copilotModelsCommand({
  argv = args,
  stateDir = STATE,
  fetchImpl,
  hosts,
  write = log,
  fail = die,
  refreshCatalog = refreshCatalogAfterCopilot,
} = {}) {
  if (argv.length !== 1 || argv[0] !== 'refresh') return fail(copilotModelsUsage());
  const refreshed = await copilotModelsRefreshLines({ stateDir, fetchImpl, hosts, refreshCatalog });
  if (!refreshed.ok) return fail(refreshed.lines.join('\n'));
  for (const line of refreshed.lines) write(line);
  return { refreshed: true };
}

// doctor's one Copilot line. Offline checks first (pin, token, cache owner);
// only a tree with a pin and a saved token is looked up online, for the seat,
// and that lookup exchanges the saved token: it never starts a device flow.
async function copilotDoctorLine({ stateDir = STATE, fetchImpl, hosts } = {}) {
  let pin;
  try {
    pin = readCopilotPin({ stateDir });
  } catch (error) {
    return `copilot: not logged in (${error.message})`;
  }
  if (!pin) return 'copilot: not logged in';
  const offline = await showCopilotAccount({ stateDir });
  if (offline.token !== 'present') {
    return `copilot: not logged in (pinned to ${pin.githubLogin}, but no usable GitHub token is saved; run \`${COPILOT_LOGIN_COMMAND}\`)`;
  }
  const { state, cacheLogin } = readCopilotCache({ stateDir });
  if (state === 'pin_mismatch') {
    return `copilot: pin mismatch (cache for ${cacheLogin || 'another account'}, pinned ${pin.githubLogin}); run \`${COPILOT_REFRESH_COMMAND}\``;
  }
  let seat = 'unknown';
  try {
    const online = await showCopilotAccount({ stateDir, fetchImpl: fetchImpl || copilotFetchWithTimeout(COPILOT_SEAT_LOOKUP_TIMEOUT_MS), hosts });
    seat = online.seat || 'unknown';
  } catch (error) {
    if (error instanceof CopilotAuthError && error.code === 'identity_mismatch') return `copilot: pin mismatch (${error.message})`;
    if (error instanceof CopilotAuthError && error.code === 'not_logged_in') return `copilot: not logged in (${error.message})`;
    return `copilot: ${pin.githubLogin} (unknown), seat lookup failed (${copilotErrorCode(error)}): ${error.message}`;
  }
  const count = listCopilotModels({ stateDir }).length;
  // SQ-521: name the cached rows kept off the listing for a window smaller
  // than the client window Claude Code assumes, so a missing row is explained.
  const hiddenNote = describeHiddenCopilotModels(hiddenCopilotModels({ stateDir }));
  const hidden = hiddenNote ? `; ${hiddenNote}` : '';
  const hint = state === 'models-cache-empty' ? `; no model list cached, run \`${COPILOT_REFRESH_COMMAND}\`` : '';
  return `copilot: ${pin.githubLogin} (${seat}), ${count} models${hidden}${hint}`;
}

// What setup prints, and does instead of wiring, on a direct-mode tree whose
// Codex account is not usable. Never pins: the suggestion is a command for the
// user. Pure so tests can pin the wording.
function directSetupAccountLines(check, { setCommand = codexAccountSetCommand(), suggested = suggestedCodexHome() } = {}) {
  const lines = [`Codex account: ${check?.message || 'not usable'}`];
  if (['unpinned', 'invalid-pin', 'default-home-refused'].includes(check?.state)) {
    const home = suggested || '<dir>';
    lines.push(`next: log in with the account this tree should use (\`CODEX_HOME=${home} codex login\`), then pin it: ${setCommand}`);
    lines.push('model-gateway never pins an account by itself and never uses ~/.codex.');
  } else {
    lines.push('next: log in again with the pinned account (the line above names the Codex home), or re-pin with codex-account set; then run setup again.');
  }
  return lines;
}

function catalogSchemaVersion(catalog) {
  if (!catalog || typeof catalog !== 'object') return null;
  const version = catalog.schemaVersion ?? catalog.schema;
  return Number.isInteger(version) && version > 0 ? version : null;
}

function catalogModelIds(catalog) {
  return new Set(
    Array.isArray(catalog?.models)
      ? catalog.models.filter((model) => typeof model?.id === 'string').map((model) => model.id)
      : [],
  );
}

// SQ-522: what doctor appends to its `catalog:` line when catalog.json lacks
// rows the shim advertises to Claude Code, so sidequest dispatch (which reads
// the catalog) would not see them. Rows the catalog keeps that the shim no
// longer lists are not named: mergeSubsetCatalog keeps those on purpose.
function catalogDriftNote(catalog, liveModels, { cliPath = CLI_PATH } = {}) {
  if (!Array.isArray(catalog?.models) || !Array.isArray(liveModels)) return '';
  const listed = catalogModelIds(catalog);
  const missing = [...new Set(liveModels
    .map((model) => model?.id)
    .filter((id) => typeof id === 'string' && modelCatalogDetails(id) != null && !listed.has(id)))];
  if (!missing.length) return '';
  const shown = missing.slice(0, 5).join(', ') + (missing.length > 5 ? `, and ${missing.length - 5} more` : '');
  return `; OUT OF DATE: missing ${missing.length} model${missing.length === 1 ? '' : 's'} the shim advertises (${shown}), so sidequest dispatch cannot see them; run \`node "${cliPath}" catalog --refresh\``;
}

function mergeSubsetCatalog(existing, catalog) {
  if (catalogSchemaVersion(existing) !== CATALOG_SCHEMA_VERSION || !Array.isArray(existing.models)) return catalog;

  const existingIds = catalogModelIds(existing);
  const fetchedIds = catalogModelIds(catalog);
  const isStrictSubset = fetchedIds.size < existingIds.size && [...fetchedIds].every((id) => existingIds.has(id));
  if (!isStrictSubset) return catalog;

  // A removal-only response is indistinguishable from a stale writer. Adding a model makes the response authoritative, so intentional replacement can still remove entries.
  const preserved = existing.models.filter((model) => typeof model?.id === 'string' && !fetchedIds.has(model.id));
  const models = [...catalog.models, ...preserved];
  const providers = { ...catalog.providers };
  for (const model of preserved) {
    if (typeof model.provider === 'string' && !providers[model.provider] && existing.providers?.[model.provider]) {
      providers[model.provider] = existing.providers[model.provider];
    }
  }
  log(`catalog: preserved ${preserved.map((model) => model.id).join(', ')} from a subset write`);
  return { ...catalog, models, providers, codexReadiness: providers.codex ?? null };
}

function writeCatalogFile(catalogPath, catalog) {
  const existing = readJsonFile(catalogPath);
  const storedVersion = catalogSchemaVersion(existing);
  if (storedVersion != null && storedVersion > CATALOG_SCHEMA_VERSION) {
    throw new Error(`refusing to overwrite catalog schema ${storedVersion} at ${catalogPath}; this gateway supports schema ${CATALOG_SCHEMA_VERSION}, upgrade required`);
  }
  const nextCatalog = mergeSubsetCatalog(existing, catalog);
  try {
    writeFileAtomically(catalogPath, JSON.stringify(nextCatalog, null, 2) + '\n');
  } catch (error) {
    log(`catalog: could not replace ${catalogPath} (${error.code || error.message}); the models list stays at its previous contents`);
    throw error;
  }
  return nextCatalog;
}

// `fresh` asks the shim to re-read its rosters before answering (SQ-522);
// without it the shim may answer from a list up to a minute old.
async function fetchShimModels({ fresh = false } = {}) {
  // the shim's own refreshModels() can still be mid-flight right after
  // /healthz starts answering; retry once, short, before giving up
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetchUrl(`http://127.0.0.1:${SHIM_PORT}/v1/models${fresh ? '?refresh=1' : ''}`, { timeout: 3000 });
    if (response.status !== 200) throw new Error(`shim /v1/models returned ${response.status}`);
    const models = (JSON.parse(response.body.toString()).data || []).filter((model) => model && typeof model.id === 'string');
    if (models.length || attempt === 1) return models;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return [];
}

function discoveryCacheBaseUrl() {
  const baseUrl = effectiveBaseUrl().value;
  if (baseUrl === COMPAT_BASE_URL) return COMPAT_BASE_URL;
  return baseUrl === DEFAULT_BASE_URL ? DEFAULT_BASE_URL : null;
}

// SQ-534: every Copilot client id this process derives (the discovery cache's
// rows and their [1m] markers, catalog.json's rows) comes from the Copilot
// windows registered in THIS process. The shim registers them when it lists;
// ensure, doctor and the CLI start with an empty registry, so without this
// every copilot row falls to the 128k default and a 1M row loses its [1m].
// listCopilotModels reads the pinned login's $STATE/copilot-models.json from
// disk and registers its routable rows; it makes no network call.
function registerCopilotWindows() {
  listCopilotModels();
}

// SQ-537: the shim's /v1/models answer to the CLI already carries this tree's
// shortcut rows (no profile header, so no filtering), and those rows reach the
// picker only through this cache under an OAuth login. aliasModelIds names them
// by id so gatewayDiscoveryModels keeps exactly them and nothing else.
function treeShortcutPickerIds(models, { stateDir = STATE } = {}) {
  return aliasModelIds(models, readModelProfiles({ stateDir }));
}

function writeGatewayDiscoveryCache(models) {
  registerCopilotWindows();
  const result = syncGatewayDiscoveryCache({ models, shortcutIds: treeShortcutPickerIds(models), baseUrl: discoveryCacheBaseUrl() });
  if (result.state === 'wrote') log(`discovery cache: wrote ${result.modelCount} models`);
  else if (result.state === 'unchanged') log('discovery cache: unchanged');
  else if (result.reason === 'foreign-cache') log(`discovery cache: left alone; it belongs to ${result.foreignBaseUrl}, not this gateway`);
  return result;
}

function cacheAgeLabel(fetchedAt) {
  if (!Number.isFinite(fetchedAt)) return 'unknown age';
  return `${Math.max(0, Math.floor((Date.now() - fetchedAt) / 1000))}s old`;
}

// `fetched` is a /v1/models list doctor already has, so it is not fetched twice.
// The live list is normalized in this process, so register the Copilot windows
// first (SQ-534); otherwise a cache missing its [1m] markers compares equal to
// a live list that lost them the same way, and doctor reports "matches".
async function reportGatewayDiscoveryCache({ fetched } = {}) {
  registerCopilotWindows();
  const cache = readGatewayDiscoveryCache();
  let live = null;
  try { live = fetched || await fetchShimModels(); } catch {}
  // SQ-537: the same shortcut ids on both sides, or a cache holding a shortcut
  // row would be filtered down to a live list that kept it and doctor would
  // call a current cache stale for ever.
  const shortcutIds = treeShortcutPickerIds(live || cache?.models || []);
  const cachedModels = gatewayDiscoveryModels(cache?.models, { shortcutIds });
  const liveModels = live ? gatewayDiscoveryModels(live, { shortcutIds }) : null;
  const expectedBaseUrl = discoveryCacheBaseUrl();
  const matchesLiveList = liveModels && cache?.baseUrl === expectedBaseUrl
    && sameGatewayDiscoveryModels(cache.models, liveModels);
  const state = liveModels ? (matchesLiveList ? 'matches live list' : 'stale') : 'live list unavailable';
  log(`discovery cache: ${GATEWAY_MODELS_CACHE}; ${cache ? `${cacheAgeLabel(cache.fetchedAt)}, ${cachedModels.length} models` : 'not written, 0 models'}; ${state}`);
  if (state === 'stale' && expectedBaseUrl !== COMPAT_BASE_URL) {
    log('discovery cache: Claude Code cannot refresh this cache under OAuth login; run ensure or restart after the gateway updates it.');
  }
}

async function writeCatalog() {
  // SQ-522: the fresh list, never the shim's stale-first answer, so a
  // `copilot-models refresh` that changed the listable rows reaches
  // catalog.json now rather than at the next ensure.
  const shimModels = await fetchShimModels({ fresh: true });
  // SQ-522/SQ-534: the discovery cache and buildCatalog both re-derive each
  // row's client id (and its [1m] marker) from the Copilot windows registered
  // in THIS process, so register them before either is written.
  registerCopilotWindows();
  writeGatewayDiscoveryCache(shimModels);
  const ids = shimModels.map((model) => model.id).filter((id) => modelCatalogDetails(id) != null);
  // US-9: written even with no rows at all: an unpinned or mismatched tree
  // still tells sidequest WHY Codex is absent, through providers.codex (ready
  // false, the CodexAccountError state), instead of leaving a catalog that says
  // nothing.
  const readiness = await getCodexReadiness();
  const catalog = buildCatalog(ids, readiness, { reportProviders: ['codex'] });
  mkdirs();
  return writeCatalogFile(CATALOG_PATH, catalog);
}

function readCatalog() {
  return readJsonFile(CATALOG_PATH);
}

async function catalogCommand() {
  const jsonOut = flag('--json');
  const refresh = flag('--refresh');
  let catalog = readCatalog();
  const stale = !catalog || (Date.now() - Date.parse(catalog.updatedAt || 0) > CATALOG_STALE_MS);
  if (refresh || stale) {
    const healthy = await shimHealthy();
    if (healthy) {
      try {
        // Always written (SQ-493): with no rows, providers.codex says why.
        catalog = await writeCatalog();
      } catch (error) {
        if (refresh) throw new Error(`catalog refresh failed: ${error.message}`);
      }
    } else if (refresh) {
      die('catalog refresh failed: shim health probe did not return 200 within 3000ms; existing catalog was not refreshed');
    }
  }
  if (!catalog) die('no catalog available yet (run setup or start first)');
  if (jsonOut) process.stdout.write(JSON.stringify(catalog) + '\n');
  else log(JSON.stringify(catalog, null, 2));
}

// ---------------------------------------------------------------- the shim

function runShim() {
  mkdirs();
  const supervisorStartedAt = new Date().toISOString();
  const probeChildren = createProbeChildRegistry();
  recordGatewayLifecycle('supervisor-started', {
    component: 'supervisor',
    pid: process.pid,
    startedAt: supervisorStartedAt,
  });
  process.once('exit', (exitCode) => {
    probeChildren.stopSync();
    recordGatewayLifecycle('supervisor-exit', {
      component: 'supervisor',
      pid: process.pid,
      startedAt: supervisorStartedAt,
      exitCode,
    });
  });
  process.once('uncaughtExceptionMonitor', (error, origin) => {
    const errorType = typeof error?.name === 'string' ? error.name : 'Error';
    recordGatewayLifecycle('supervisor-uncaught-failure', {
      component: 'supervisor',
      pid: process.pid,
      startedAt: supervisorStartedAt,
      outcome: origin,
      errorType,
    });
    try { fs.writeFileSync(SHIM_FAILURE_PATH, `model-gateway: shim supervisor stopped after an uncaught ${errorType}`); } catch {}
  });
  const configuredWorkerPort = Number(process.env.CODEX_GATEWAY_WORKER_PORT || 0);
  const workerPortReportTimeoutMs = 5000;
  let workerPort = configuredWorkerPort;
  const timeout = Number(process.env.CODEX_GATEWAY_DRAIN_TIMEOUT_MS) || 30000;
  const hostsEntry = detectHostsCompat();
  const compatState = { hostsDetected: !!hostsEntry, hostsLine: hostsEntry?.line ?? null, port80Bound: false, reason: null };
  let worker = null;
  let workerScript = CLI_PATH;
  let workerPortReportTimeout = null;
  let restarting = false;
  let stopped = false;
  let main = null;
  let compatServer = null;
  let shutdownPromise = null;
  const pendingSupervisorWrites = new Set();

  function trackSupervisorWrite(write) {
    const completedWrite = write.catch(() => {});
    pendingSupervisorWrites.add(completedWrite);
    void completedWrite.finally(() => pendingSupervisorWrites.delete(completedWrite));
  }

  function closeServer(server) {
    return new Promise((resolve) => {
      if (!server) return resolve();
      try { server.close(() => resolve()); } catch { resolve(); }
    });
  }

  function waitForWorkerExit(child) {
    return new Promise((resolve) => {
      if (!child || child.exitCode != null) return resolve();
      child.once('exit', resolve);
      child.once('error', resolve);
    });
  }

  function stopSupervisor(exitCode, signal = null) {
    if (shutdownPromise) return shutdownPromise;
    stopped = true;
    shutdownPromise = (async () => {
      if (signal) {
        recordGatewayLifecycle('supervisor-stop-requested', {
          component: 'supervisor',
          pid: process.pid,
          startedAt: supervisorStartedAt,
          signal,
        });
        if (worker?.pid) {
          recordGatewayLifecycle('worker-stop-requested', {
            component: 'supervisor',
            pid: process.pid,
            child: { component: 'worker', pid: worker.pid },
            signal,
          });
        }
      }
      clearWorkerPortReportTimeout();
      const stoppingWorker = worker;
      await probeChildren.stop();
      await Promise.all([...pendingSupervisorWrites]);
      await killPidAsync(stoppingWorker?.pid, { trusted: true });
      await waitForWorkerExit(stoppingWorker);
      await Promise.all([closeServer(compatServer), closeServer(main)]);
      process.exit(exitCode);
    })();
    return shutdownPromise;
  }

  function clearWorkerPortReportTimeout() {
    if (!workerPortReportTimeout) return;
    clearTimeout(workerPortReportTimeout);
    workerPortReportTimeout = null;
  }

  function stopForMissingWorkerPort() {
    if (stopped || configuredWorkerPort || workerPort) return;
    console.error(`model-gateway: shim worker did not report its listener port within ${workerPortReportTimeoutMs}ms`);
    void stopSupervisor(1);
  }

  function startWorker() {
    if (stopped || (worker && worker.exitCode == null)) return;
    if (!configuredWorkerPort) {
      workerPort = 0;
      workerPortReportTimeout ||= setTimeout(stopForMissingWorkerPort, workerPortReportTimeoutMs);
    }
    const out = fs.openSync(path.join(LOGS, 'shim.log'), 'a');
    const child = fork(workerScript, ['serve-worker'], {
      stdio: ['ignore', out, out, 'ipc'],
      windowsHide: true,
      env: { ...process.env, CODEX_GATEWAY_WORKER_PORT: String(configuredWorkerPort) },
    });
    fs.closeSync(out);
    worker = child;
    recordGatewayLifecycle('worker-started', {
      component: 'supervisor',
      pid: process.pid,
      startedAt: supervisorStartedAt,
      child: { component: 'worker', pid: child.pid },
    });
    if (!configuredWorkerPort) {
      child.once('message', (message) => {
        const reportedPort = message?.type === 'listening' ? message.port : null;
        if (worker !== child || !Number.isInteger(reportedPort) || reportedPort < 1 || reportedPort > 65535) return;
        workerPort = reportedPort;
        clearWorkerPortReportTimeout();
      });
    }
    trackSupervisorWrite(writePidRecordAsync('shim', child.pid, { probeChildren, stillActive: () => !stopped }));
    child.unref();
    child.once('exit', (exitCode, signal) => {
      recordGatewayLifecycle('worker-exit', {
        component: 'supervisor',
        pid: process.pid,
        startedAt: supervisorStartedAt,
        child: { component: 'worker', pid: child.pid },
        exitCode,
        signal,
      });
      if (worker === child) worker = null;
      removePid('shim', child.pid);
      if (!stopped) setTimeout(startWorker, 50);
    });
  }

  function workerReady() {
    return portListening(workerPort, 100);
  }

  // `cancel` is the relay's record of its client: once the client has gone,
  // no attempt or retry is made, and the in-flight worker request is left on
  // it for the relay to destroy.
  function requestWorker(req, body, retry = 0, { timeoutMs = 0, cancel = null } = {}) {
    return new Promise((resolve, reject) => {
      if (cancel?.cancelled) return reject(Object.assign(new Error('client closed before the worker answered'), { code: 'ECLIENTCLOSED' }));
      if (!workerPort) {
        if (retry < 80 && !stopped) return setTimeout(() => requestWorker(req, body, retry + 1, { timeoutMs, cancel }).then(resolve, reject), 50);
        return reject(new Error('shim worker did not report a listener port'));
      }
      let timedOut = false;
      const upstream = http.request({
        host: '127.0.0.1', port: workerPort, method: req.method, path: req.url, headers: req.headers,
      }, (response) => resolve(response));
      if (cancel) cancel.request = upstream;
      // SQ-239: a relay with no deadline turned a stalled worker into a /healthz
      // that never answered while :PUBLIC_SHIM_PORT stayed bound. A worker that is
      // not answering is not retried here: it gets a prompt 503 instead.
      if (timeoutMs) {
        upstream.setTimeout(timeoutMs, () => {
          timedOut = true;
          upstream.destroy(Object.assign(new Error(`shim worker did not answer within ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
        });
      }
      upstream.once('error', (error) => {
        if (!cancel?.cancelled && !timedOut && retry < 80 && !stopped) return setTimeout(() => requestWorker(req, body, retry + 1, { timeoutMs, cancel }).then(resolve, reject), 50);
        reject(error);
      });
      upstream.end(body);
    });
  }

  // SQ-29/SQ-493: a client that disconnects must cancel its worker request, or
  // the worker never sees the close and the Codex request behind it runs to
  // completion. The direct Codex backend sends no headers until Codex produces
  // output, so the close usually lands while this relay is still waiting on the
  // worker (destroy the request), and otherwise mid-stream (destroy the
  // response this relay is piping).
  async function relay(req, res) {
    const cancel = { cancelled: false, request: null, response: null };
    res.once('close', () => {
      if (res.writableFinished) return;
      cancel.cancelled = true;
      cancel.response?.destroy();
      cancel.request?.destroy();
    });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const isHealth = req.url.split('?')[0] === '/healthz';
    try {
      const upstream = await requestWorker(req, body, 0, { timeoutMs: isHealth ? HEALTH_RELAY_TIMEOUT_MS : 0, cancel });
      cancel.response = upstream;
      if (cancel.cancelled) return upstream.destroy();
      if (isHealth) {
        const response = [];
        upstream.on('data', (chunk) => response.push(chunk));
        upstream.once('end', () => {
          const health = JSON.parse(Buffer.concat(response).toString());
          health.supervisorVersion = PLUGIN_VERSION;
          health.supervisorPid = process.pid;
          health.supervised = true;
          health.compat = { ...compatState };
          res.writeHead(upstream.statusCode || 502, upstream.headers);
          res.end(JSON.stringify(health));
        });
        return;
      }
      res.writeHead(upstream.statusCode || 502, upstream.headers);
      upstream.pipe(res);
    } catch {
      if (cancel.cancelled) return;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'model-gateway is restarting; retry this request shortly' } }));
    }
  }

  async function restartWorker(script) {
    if (script && path.isAbsolute(script) && canReplaceInstalledCliPath(workerScript, script)) workerScript = script;
    const current = worker;
    recordGatewayLifecycle('restart-worker-requested', {
      component: 'supervisor',
      pid: process.pid,
      ...(current?.pid ? { child: { component: 'worker', pid: current.pid } } : {}),
      outcome: current ? 'drain' : 'start',
    });
    restarting = true;
    if (!current) {
      restarting = false;
      startWorker();
      return;
    }
    try { await postJson(`http://127.0.0.1:${workerPort}/drain`, { timeout }, timeout + 1000); } catch {}
    setTimeout(() => {
      if (worker === current && current.exitCode == null) {
        console.error(`model-gateway: shim drain timed out after ${Math.ceil(timeout / 1000)}s; force-stopping it.`);
        recordGatewayLifecycle('restart-worker-stop-requested', {
          component: 'supervisor',
          pid: process.pid,
          child: { component: 'worker', pid: current.pid },
          signal: 'SIGTERM',
          outcome: 'drain-timeout',
        });
        void killPidAsync(current.pid, { probeChildren });
      }
    }, timeout);
    current.once('exit', () => {
      restarting = false;
      startWorker();
    });
  }

  function handle(req, res) {
    const pathOnly = req.url.split('?')[0];
    if (req.method === 'POST' && pathOnly === '/restart') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        let script;
        try { script = JSON.parse(Buffer.concat(chunks).toString()).script; } catch {}
        restartWorker(script);
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, restarting: true }));
      });
      return;
    }
    return relay(req, res);
  }

  function listen(port, host, callback) {
    const server = http.createServer(handle);
    server.requestTimeout = 0;
    server.headersTimeout = 120000;
    server.keepAliveTimeout = 75000;
    server.listen(port, host, callback);
    return server;
  }

  main = listen(PUBLIC_SHIM_PORT, '127.0.0.1', () => {
    const publicShimPort = main.address().port;
    try { fs.rmSync(SHIM_FAILURE_PATH); } catch {}
    console.log(`model-gateway shim supervisor listening on 127.0.0.1:${publicShimPort}`);
    startWorker();
    // SQ-239: the relay to the worker pools keep-alive sockets in the global agent;
    // drop the idle ones after a sleep or suspend, and leave a lifecycle record so a
    // post-wake incident can be lined up against the gap.
    createWakeDetector({
      onWake: ({ gapMs }) => {
        const dropped = dropPooledSockets([http.globalAgent]);
        console.error(`${new Date().toISOString()} model-gateway: supervisor resumed after a ${Math.round(gapMs / 1000)}s gap (sleep or suspend); dropped ${dropped} pooled idle socket${dropped === 1 ? '' : 's'}`);
        recordGatewayLifecycle('supervisor-resumed', { component: 'supervisor', pid: process.pid, gapMs });
      },
    });
  });
  main.once('error', (error) => {
    void (async () => {
      const owner = error.code === 'EADDRINUSE' ? await processOwningPortAsync(PUBLIC_SHIM_PORT, { probeChildren }) : null;
      const remedy = owner
        ? `PID ${owner} owns 127.0.0.1:${PUBLIC_SHIM_PORT}; run node "${CLI_PATH}" stop, then node "${CLI_PATH}" ensure.`
        : `run node "${CLI_PATH}" stop, then node "${CLI_PATH}" ensure.`;
      const message = `model-gateway: shim supervisor cannot bind 127.0.0.1:${PUBLIC_SHIM_PORT}: ${error.code || error.message}; ${remedy}`;
      try { fs.writeFileSync(SHIM_FAILURE_PATH, message); } catch {}
      console.error(message);
      await stopSupervisor(1);
    })();
  });
  if (hostsEntry) {
    compatServer = listen(COMPAT_PORT, hostsEntry.ip, () => {
      compatState.port80Bound = true;
      console.log(`model-gateway RC-compatibility supervisor on ${hostsEntry.ip}:${COMPAT_PORT}`);
    });
    compatServer.once('error', (error) => {
      compatState.reason = error.code || error.message;
      console.error(`model-gateway: RC-compatibility supervisor unavailable: ${compatState.reason}`);
    });
  }
  process.once('SIGTERM', () => { void stopSupervisor(0, 'SIGTERM'); });
  process.once('SIGINT', () => { void stopSupervisor(0, 'SIGINT'); });
  if (process.connected) {
    process.once('message', (message) => {
      if (message?.type === 'fixture-shutdown') void stopSupervisor(0, 'fixture-shutdown');
    });
  }
}


function sessionStartWiringNotice({ readiness, effectiveWiring, projectWirings }) {
  if (readiness.checks.backend === 'direct' && !readiness.checks.codexAuth) {
    return `model-gateway is running but this tree has no usable Codex account, so Codex models are unavailable: ${readiness.message} Offer to pin the user's Codex login for this tree (never ~/.codex). See the model-gateway skill.`;
  }
  if (!readiness.checks.codexAuth) {
    return 'model-gateway is running but not signed in to ChatGPT. Offer to run its login (browser sign-in), then setup to finish wiring. See the model-gateway skill.';
  }
  const locallyWired = effectiveWiring.source === 'project-local' && ourBaseUrls().includes(effectiveWiring.value);
  if (locallyWired) {
    return `Claude Code is wired to model-gateway through project settings.local.json (${effectiveWiring.file}).`;
  }
  // SQ-307: telling a session pointed at another gateway to run env
  // --write-project without naming what that replaces is how the overwrite got
  // recommended in the first place. The settings file stays untouched either way.
  if (effectiveWiring.file && isForeignBaseUrl(effectiveWiring.value)) {
    return `Claude Code is not wired to model-gateway, so your ChatGPT/Codex models are missing from /model. ${foreignBaseUrlSentence(effectiveWiring)}, so model-gateway left that file alone. Run \`node "${CLI_PATH}" env --write-project\` only if the user wants this project routed through the gateway instead of ${effectiveWiring.value}.`;
  }
  const currentProjectFile = path.resolve(settingsPath('project'));
  const siblingWiring = projectWirings.find(({ file }) => path.resolve(file) !== currentProjectFile);
  if (siblingWiring) {
    return `Claude Code is not wired to model-gateway, so your ChatGPT/Codex models are missing from /model. A recorded project-local wiring exists at ${siblingWiring.file}; run \`node "${CLI_PATH}" env --write-project\` to wire this project's .claude/settings.local.json, then restart Claude Code.`;
  }
  return `Claude Code is not wired to model-gateway, so your ChatGPT/Codex models are missing from /model. Run \`node "${CLI_PATH}" env --write-project\` to wire this project's .claude/settings.local.json, then restart Claude Code.`;
}

const commands = {
  setup: () => setup(),
  login: async () => {
    // US-9: Codex uses the Codex CLI's own login in a dedicated Codex home,
    // pinned per tree. model-gateway runs no OAuth flow of its own.
    const home = suggestedCodexHome() || '<dir>';
    log(`Log in with the Codex CLI into this tree's own Codex home (never ~/.codex): \`CODEX_HOME=${home} codex login\`, then pin it: ${codexAccountSetCommand()}`);
  },
  start: async () => {
    const result = await startAll({ lifecycleOperation: 'start' });
    if (!result.ok) die(result.reason);
    await statusReport();
  },
  stop: async () => {
    // A pending recovery controller would restart what the user just stopped.
    stopProcess(RECOVERY_CONTROLLER);
    const result = await stopAll();
    if (!result.ok) {
      console.error(`model-gateway: ${result.reason}.`);
      process.exitCode = 1;
      return;
    }
    retireLegacyProxy();
    log('stopped');
  },
  ensure: async ({ lockTimeoutMs } = {}) => {
    const quiet = flag('--quiet');
    if (quiet) bufferedHookLines = [];
    // The hook path exits 0 even on a refusal state, because Claude Code reads a hook's stdout JSON only on a
    // zero exit: exiting nonzero there trades the one user-visible line for a bare "hook failed" badge, which is
    // this ticket's whole complaint (SQ-1901). A direct `ensure` still fails loudly for the updater and for a
    // person running it by hand.
    let lastOutcome = { ok: false, message: 'ensure did not complete' };
    const finish = (code, message = null) => {
      lastOutcome = { ok: code === 0, message };
      flushHookOutput();
      process.exit(quiet ? 0 : code);
    };
    // SQ-343: run by hand (or by any caller other than this plugin's own hook,
    // which Claude Code never fires for a disabled plugin), ensure used to start
    // the shim and rewrite the picker cache on a tree that turned the plugin off.
    // This returns before the lock, recovery, and every cache write.
    const enablement = gatewayPluginEnablement();
    if (!enablement.enabled) {
      const message = `model-gateway: ${enablement.pluginId} is disabled in ${enablement.file}; ensure left the gateway alone and started nothing.`;
      noticeForUser(message);
      finish(0, message);
      return;
    }
    // Cross-process serialization: only one `ensure` may decide the gateway needs
    // recovery at a time (see acquireEnsureLock above; SQ-23). A second, concurrent
    // `ensure` neither races the winner nor duplicates its work: it waits briefly and
    // reports the winner's actual outcome, or times out and exits cleanly having
    // never called startAll() itself.
    // SQ-235: the SessionStart hook is killed at its timeout. At 21:03Z ten sessions
    // started at once, the holder spent ~18s of that budget waiting on this lock, and
    // the kill landed mid-recovery. A quiet run therefore bounds both waits by what
    // is left of the hook budget, so it always exits on its own.
    const lock = await acquireEnsureLock({
      timeoutMs: lockTimeoutMs ?? (quiet ? hookBudgetRemainingMs() : startupWaitMsFor(quiet) + 8000),
    });
    if (lock.role === 'follower') {
      if (lock.outcome) {
        if (lock.outcome.message) noticeForUser(lock.outcome.message, lock.outcome.ok ? {} : { toStderr: true });
        finish(lock.outcome.ok ? 0 : 1, lock.outcome.message);
      }
      noticeForUser(`model-gateway: another ensure is already recovering the gateway${lock.timedOut ? ' and has not finished yet' : ''}; not duplicating the attempt.`, { toStderr: true });
      finish(0, null);
      return;
    }
    process.once('exit', () => releaseEnsureLock(lastOutcome));
    cleanLegacyEnvSettings();
    cleanLegacyGatewayModelCache();
    sweepOversizedLogs();
    const wired = isWired();
    const initialReadiness = await getCodexReadiness();
    // startAll()'s port-ownership resolution exists to gate lifecycle
    // *mutation* (SQ-23: never kill/replace a listener whose owner can't be
    // confirmed) and, by design, runs unconditionally before anything else
    // startAll does (see the "startup refuses before cleanup, replacement or
    // health HTTP" contract test in test/gateway-ownership.test.js) — so it
    // can't be reordered inside startAll itself. When a direct, cheap health
    // probe already shows the shim running and serving a current-or-newer
    // version, startAll has nothing to start or restart here, so there is
    // nothing for that resolution to gate. Calling it anyway just risks an
    // inconclusive ownership probe (observed on Windows CI, where process
    // inspection can time out even for a listener this exact process owns)
    // refusing to proceed and shadowing a real precondition failure below
    // (e.g. missing ChatGPT auth) behind "could not confirm the owner of the
    // port". This mirrors what startAll's own health branch would have
    // concluded (health && !shimNeedsRestart), except it doesn't require the
    // supervisor-only `supervised` flag that shimNeedsRestart also checks:
    // fetchShimHealth here can land on the internal worker port instead of
    // the public supervisor port (see CODEX_GATEWAY_WORKER_PORT), whose bare
    // health never carries that flag even when everything is fine.
    // SQ-493: never when that shim belongs to another install root. Its
    // /v1/models is another tree's (usually another account's) roster, and
    // writeCatalog would copy it into this tree's picker cache. Before SQ-493
    // the proxy-binary readiness check refused first and hid this.
    const alreadyHealthy = initialReadiness.checks.shimRunning && initialReadiness.checks.servingVersionMatches
      && !initialReadiness.checks.foreignShimOwner;
    const result = alreadyHealthy
      ? await writeCatalog().then(() => ({ ok: true, started: [] }), () => ({ ok: true, started: [] }))
      : await startAll({
        quiet,
        lifecycleOperation: 'ensure',
        ...(quiet ? { startupWaitMs: () => quietStartupWaitMsWithinHookBudget() } : {}),
      });
    // SQ-493: after any supervisor replacement above, so an old supervisor
    // cannot restart what this stops. Silent unless it removed something.
    retireLegacyProxy();
    if (!result.ok) {
      if (quiet && result.waitCutShort) {
        if (result.started?.includes('shim') || result.handedOff) {
          recordGatewayLifecycle('ensure-hook-wait-cut-short', {
            component: 'SessionStart',
            pid: process.pid,
            outcome: result.handedOff ? 'recovery-controller-owns-restart' : 'supervisor-started',
            provenance: callerProvenance(),
          });
        }
        noticeForUser('model-gateway is still starting; retry the Codex model in a few seconds', { toStderr: true });
        finish(0, 'model-gateway is still starting; retry the Codex model in a few seconds');
      }
      noticeForUser(`model-gateway could not start: ${result.reason}. Run \`node "${CLI_PATH}" doctor\` to see which part is down.`, { toStderr: true });
      finish(1, `model-gateway could not start: ${result.reason}`);
    }
    if (result.adoptedRecordedGateway) {
      // SQ-476: startAll left this state dir's healthy gateway running on the
      // port it recorded and has already warned about the mismatch. Nothing
      // listens on this caller's port, so probing or rewiring it here would only
      // report a false failure or point the shared settings at a dead port.
      finish(0, `left the healthy gateway on :${result.adoptedRecordedGateway.shimPort} running`);
    }
    const readiness = await getCodexReadiness();
    if (wired && !readiness.ready) {
      noticeForUser(readiness.message, { toStderr: true });
      finish(1, readiness.message);
    }
    const effectiveWiring = effectiveBaseUrl();
    if (!wired) {
      noticeForUser(sessionStartWiringNotice({
        readiness,
        effectiveWiring,
        projectWirings: registeredProjectWirings(),
      }));
    } else {
      // isWired() accepts a base URL exported by the shell, which is how a machine ends up routed only in the
      // terminal that exported it: background sessions and executor worktrees start unwired, and the only place
      // that said so was a per-request stderr line in the worker.
      const wiring = effectiveWiring;
      if (wiring.source === 'env' && !wiring.shadowed.some((definition) => definition.file)) {
        noticeForUser(`model-gateway wiring is shell-only: ANTHROPIC_BASE_URL comes from this terminal's environment and no settings file sets it, so sessions started anywhere else are not routed through the gateway. Run \`node "${CLI_PATH}" env --write-project\` to persist it in this project's .claude/settings.local.json.`);
      }
      await syncCompatMode();
      await syncGatewayWiring();
    }
    if (!quiet) await statusReport({ readiness });
    lastOutcome = { ok: true, message: 'ready' };
    flushHookOutput();
  },
  status: async () => { process.exitCode = (await statusReport()).ok ? 0 : 1; },
  models: async () => {
    const result = await fetchUrl(`http://127.0.0.1:${SHIM_PORT}/v1/models`, { timeout: 3000 })
      .catch(() => die('shim not running (start it first)'));
    log(JSON.stringify(JSON.parse(result.body.toString()), null, 2));
  },
  catalog: () => catalogCommand(),
  pin: () => pinCommand(),
  alias: (options) => aliasCommand(options),
  profile: (options) => profileCommand(options),
  env: () => envCommand(),
  doctor: (options) => doctor(options),
  'codex-account': (options) => codexAccountCommand(options),
  'copilot-account': (options) => copilotAccountCommand(options),
  'copilot-models': (options) => copilotModelsCommand(options),
  'wired-projects': (options) => wiredProjectsCommand(options),
  'remote-control': () => remoteControlCommand(),
  'serve-shim': () => runShim(),
  'recover-shim': async () => { await recoverShimAfterIncumbent(); },
  'serve-worker': () => runWorker(),
};

module.exports = {
  commands,
  usage: USAGE,
  parseHostsCompatEntry,
  parseHostsCompatBlock,
  addManagedHostsBlock,
  removeManagedHostsBlock,
  findConflictingHostsMappings,
  managedHostsBlock,
  detectHostsCompat,
  hostsFilePath,
  envBlockFor,
  ourBaseUrls,
  isWired,
  wiredMode,
  writeEnv,
  migrateLegacyProjectSettings,
  effectiveBaseUrl,
  writeGatewayDiscoveryCache,
  reportGatewayDiscoveryCache,
  sessionStartWiringNotice,
  disabledSetupMessage,
  gatewayPluginEnablement,
  projectWiringReportLines,
  unwireInstruction,
  startupWaitMsFor,
  startAll,
  spawnReparented,
  recoverShimAfterIncumbent,
  stopIncumbentForRecovery,
  recoveryControllerActive,
  quietStartupWaitMsWithinHookBudget,
  hookBudgetRemainingMs,
  HOOK_BUDGET_MS,
  waitForStartupReadiness,
  tryClaimEnsureLock,
  releaseEnsureLock,
  ENSURE_LOCK_PATH,
  ENSURE_RESULT_PATH,
  ENSURE_LOCK_MAX_AGE_MS,
  settingsPath,
  COMPAT_HOST,
  COMPAT_PORT,
  DEFAULT_BASE_URL,
  COMPAT_BASE_URL,
  SOCKET_PATH,
  WIRING_CONFIG_PATH,
  parseSemver,
  semverLt,
  resolveNewestInstalledCliPath,
  staleSessionReloadNotice,
  legacyProxyLeftovers,
  retireLegacyProxy,
  LEGACY_PROXY_CONFIG_DIR,
  LOG_ROTATION_CAP_BYTES,
  ROTATED_LOG_NAMES,
  rotatableLogPaths,
  rotateOversizedLog,
  sweepOversizedLogs,
  shimNeedsRestart,
  servingShimVersion,
  restartShimIfOutdated,
  supervisorRestartOutcome,
  restartSupervisorForVersionMismatch,
  stopShimWithDrain,
  PLUGIN_VERSION,
  getCodexReadiness,
  codexAccountCommand,
  codexAccountReportLines,
  copilotAccountCommand,
  copilotModelsCommand,
  copilotDoctorLine,
  aliasCommand,
  reportModelShortcuts,
  refreshCatalogAfterCopilot,
  catalogDriftNote,
  directSetupAccountLines,
  writeCatalog,
  catalogReadiness,
  getGrokReadiness,
  CATALOG_SCHEMA_VERSION,
  codexBaseFromId,
  isGatewayModelId,
  buildCatalog,
  writeCatalogFile,
  DispatchSessionRouteCache,
  dispatchModelFromRawBody,
  dispatchRouteFromMessages,
  modelWindowPolicyRows,
  expectedShimModelIds,
  modelIdDifference,
};
