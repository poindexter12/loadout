#!/usr/bin/env node
'use strict';

// The model-gateway plugin's only SessionStart hook (SQ-483, story US-10).
//
// It used to register two hooks, `registry-writer.js` and `model-gateway.js
// ensure --quiet`, so every session start paid two node boots on the critical
// path, and ensure held the session for its probes and any recovery (up to the
// 25 s quiet budget). Now the hook returns at once: the breadcrumb write and
// ensure run together, in-process, in ONE detached child (detached, stdio
// ignored, unref'd), so neither can hold or write into the session.
//
// ensure does produce context the session needs (not set up, not signed in,
// unwired, could not start, still starting). That text is project-specific
// (it reads the project's settings), so the child records exactly what ensure
// would have printed into a per-project file under the account's model-gateway
// state dir, and the next SessionStart in that project emits it, labelled with
// when it was checked. For a project with no record yet, the synchronous path
// falls back to ensure.lastResult.json, which ensure itself writes, and reports
// a failed or not-set-up outcome. A record written by another plugin version, or
// older than an edit to the project's or the config dir's settings files, is
// stale (SQ-533): it is not replayed, a one-line "changed since the last check"
// notice stands in for it, and it counts as missing for the ensure.lastResult
// fallback. Nothing on the synchronous path probes a port
// or starts a process other than the detached child.
//
// Single flight reuses ensure's own lock (state/ensure.lock): while a live,
// recent holder is recovering, no further child is spawned. Concurrent children
// that still slip through become ensure followers, exactly as two concurrent
// hooks did before. There is no second lock.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const CHILD_FLAG = '--detached-child';
const CONTEXT_SCHEMA_VERSION = 1;
// ensure's quiet run bounds itself by HOOK_BUDGET_MS (25 s, lib/commands.js);
// a lock younger than this belongs to a run that can still be working.
const ENSURE_LOCK_FRESH_MS = 30000;

// Same precedence as lib/runtime.js STATE and registry-writer.js activeConfigDir.
function stateDir(env = process.env, home = os.homedir()) {
  return path.join(env.MODEL_GATEWAY_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'model-gateway');
}

// A symlinked path and its target are one project (macOS /var is /private/var,
// and process.cwd() reports the resolved form).
function canonicalProject(projectDir) {
  try { return fs.realpathSync(projectDir); } catch { return path.resolve(projectDir); }
}

function projectKey(projectDir) {
  return crypto.createHash('sha256').update(canonicalProject(projectDir)).digest('hex').slice(0, 16);
}

function contextPath(state, projectDir) {
  return path.join(state, 'session-context', `${projectKey(projectDir)}.json`);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeAtomically(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch {}
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// True while ensure.lock names a live holder and is young enough that its run
// is still inside its own budget. A dead or stale holder is ensure's to reclaim.
function ensureInFlight(state, now = Date.now()) {
  const file = path.join(state, 'ensure.lock');
  let stat;
  try { stat = fs.statSync(file); } catch { return false; }
  if (now - stat.mtimeMs > ENSURE_LOCK_FRESH_MS) return false;
  return isPidAlive(readJson(file)?.pid);
}

// A recorded ensure outcome the session should hear about even with no project
// record: a failure, or the account-wide "installed but not set up" state.
function lastResultNotice(lastResult) {
  if (!lastResult || typeof lastResult.message !== 'string' || !lastResult.message) return null;
  if (lastResult.ok === false) return lastResult.message;
  if (/installed but not set up/.test(lastResult.message)) {
    return 'model-gateway is installed but not set up. Offer to run its setup (one command; needs a ChatGPT browser sign-in) to put the user\'s ChatGPT/Codex models in the /model picker. See the model-gateway skill.';
  }
  return null;
}

// The version of the plugin this hook ships in. The detached child stamps it
// into the record, and the hook drops a record another version wrote (SQ-533).
const PLUGIN_MANIFEST = path.join(__dirname, '..', '.claude-plugin', 'plugin.json');
let cachedPluginVersion;
function pluginVersion() {
  if (cachedPluginVersion === undefined) {
    const version = readJson(PLUGIN_MANIFEST)?.version;
    cachedPluginVersion = typeof version === 'string' && version ? version : null;
  }
  return cachedPluginVersion;
}

// The settings files whose edits can change what ensure reports for a project.
// configDir is the tree stateDir() lives in.
function wiringSettingsFiles(projectDir, configDir) {
  return [
    path.join(projectDir, '.claude', 'settings.local.json'),
    path.join(projectDir, '.claude', 'settings.json'),
    path.join(configDir, 'settings.json'),
  ];
}

// SQ-533: a record is only as current as its inputs. It is stale when the
// plugin version that wrote it is missing or differs from this one, when its
// timestamp is unreadable, or when a wiring settings file was modified after it
// was taken. mtimes only: nothing is parsed, and a missing file is no change.
const STALE_RECORD_NOTICE = 'model-gateway: settings or the plugin changed since the last status check; a fresh check is running in the background (model-gateway doctor shows the current state).';
function recordIsStale(record, { projectDir, configDir, version = pluginVersion() }) {
  if (!record.pluginVersion || record.pluginVersion !== version) return true;
  const recordedAt = Date.parse(record.at);
  if (!Number.isFinite(recordedAt)) return true;
  return wiringSettingsFiles(projectDir, configDir).some((file) => {
    let stat;
    try { stat = fs.statSync(file); } catch { return false; }
    // record.at has millisecond precision; a write in that same millisecond is
    // one the record already saw.
    return Math.floor(stat.mtimeMs) > recordedAt;
  });
}

// Builds the hook's stdout object from recorded state only. Never probes.
function sessionStartOutput({
  state = stateDir(),
  projectDir = process.cwd(),
  configDir = path.dirname(state),
  version = pluginVersion(),
} = {}) {
  const stored = readJson(contextPath(state, projectDir));
  const lastResult = readJson(path.join(state, 'ensure.lastResult.json'));
  const lines = [];
  let systemMessage = null;

  const valid = stored && stored.schemaVersion === CONTEXT_SCHEMA_VERSION && stored.output && typeof stored.output === 'object';
  const stale = Boolean(valid) && recordIsStale(stored, { projectDir, configDir, version });
  // A stale record is treated exactly like a missing one from here on.
  const record = valid && !stale ? stored : null;
  const recorded = record ? record.output : null;
  const recordedContext = recorded?.hookSpecificOutput?.additionalContext;
  if (typeof recordedContext === 'string' && recordedContext) {
    lines.push(`model-gateway status as of ${record.at} (rechecking in the background):`, recordedContext);
  }
  if (typeof recorded?.systemMessage === 'string' && recorded.systemMessage) systemMessage = recorded.systemMessage;
  if (stale) {
    const old = stored.output;
    const hadText = (typeof old.hookSpecificOutput?.additionalContext === 'string' && old.hookSpecificOutput.additionalContext)
      || (typeof old.systemMessage === 'string' && old.systemMessage);
    if (hadText) lines.push(STALE_RECORD_NOTICE);
  }

  // ensure.lastResult.json is account-wide. Report it when this project has no
  // current record, or when it failed after this project's record was taken.
  const notice = lastResultNotice(lastResult);
  const newer = !record || !(Date.parse(record.at) >= Date.parse(lastResult?.at));
  if (notice && newer && !lines.some((line) => line.includes(notice))) {
    lines.push(lastResult.at ? `model-gateway last ensure (${lastResult.at}): ${notice}` : notice);
    if (lastResult.ok === false && !systemMessage) systemMessage = notice;
  }

  const output = {};
  if (lines.length) output.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: lines.join('\n') };
  if (systemMessage) output.systemMessage = systemMessage;
  return output;
}

function spawnDetachedChild({ spawn = childProcess.spawn, projectDir = process.cwd(), env = process.env } = {}) {
  const child = spawn(process.execPath, [__filename, CHILD_FLAG], {
    cwd: projectDir,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  // An async spawn failure (ENOENT, EAGAIN) must not become an uncaught error.
  if (typeof child?.on === 'function') child.on('error', () => {});
  if (typeof child?.unref === 'function') child.unref();
  return child;
}

// The synchronous hook: emit recorded context, start at most one detached child.
function runSessionStart({
  state = stateDir(),
  projectDir = process.cwd(),
  spawn = childProcess.spawn,
  now = Date.now(),
  write = (text) => process.stdout.write(text),
} = {}) {
  let spawned = false;
  try {
    if (!ensureInFlight(state, now)) {
      spawnDetachedChild({ spawn, projectDir });
      spawned = true;
    }
  } catch {}
  let output = {};
  try { output = sessionStartOutput({ state, projectDir }); } catch {}
  if (Object.keys(output).length) write(JSON.stringify(output));
  return { spawned, output };
}

// The detached child: breadcrumb, then ensure --quiet in this process, recording
// the hook JSON ensure writes to stdout as this project's session context.
function runDetachedChild({ state = stateDir(), projectDir = process.cwd() } = {}) {
  try { require('./registry-writer.js').writeBreadcrumb(); } catch {}

  let captured = '';
  process.stdout.write = (chunk, encoding, callback) => {
    captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8');
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') done();
    return true;
  };
  // ensure ends through process.exit on most paths, so the record is written
  // from the exit handler, which runs for both an exit and a drained loop.
  process.once('exit', () => {
    let output = {};
    try { output = captured.trim() ? JSON.parse(captured) : {}; } catch { output = {}; }
    try {
      writeAtomically(contextPath(state, projectDir), {
        schemaVersion: CONTEXT_SCHEMA_VERSION,
        pluginVersion: pluginVersion(),
        project: canonicalProject(projectDir),
        at: new Date().toISOString(),
        output,
      });
    } catch {}
  });

  // lib/commands.js reads its command and flags from argv at load time.
  process.argv = [process.execPath, path.join(__dirname, '..', 'bin', 'model-gateway.js'), 'ensure', '--quiet'];
  const { commands } = require('../lib/commands.js');
  return Promise.resolve(commands.ensure()).catch(() => {});
}

if (require.main === module) {
  if (process.argv.includes(CHILD_FLAG)) runDetachedChild();
  else runSessionStart();
}

module.exports = {
  CHILD_FLAG,
  CONTEXT_SCHEMA_VERSION,
  ENSURE_LOCK_FRESH_MS,
  contextPath,
  ensureInFlight,
  lastResultNotice,
  pluginVersion,
  recordIsStale,
  runDetachedChild,
  STALE_RECORD_NOTICE,
  runSessionStart,
  sessionStartOutput,
  spawnDetachedChild,
  stateDir,
};
