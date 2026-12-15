'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const gateway = require(path.join(__dirname, '..', 'bin', 'model-gateway.js'));

test('quiet ensure stops waiting inside its hook budget when the proxy never answers', async () => {
  let now = 0;
  const timeout = gateway.startupWaitMsFor(true);
  const result = await gateway.waitForStartupReadiness({
    timeout,
    proxyAnswers: async () => false,
    shimReady: async () => false,
    shimFailureExists: () => false,
    now: () => now,
    pause: async (milliseconds) => { now += milliseconds; },
  });

  assert.equal(timeout, 12000);
  // SQ-63 added probeReason so a startup timeout can say WHY /v1/models never
  // answered. A probe injected as a bare boolean has no reason to report, so it
  // stays null here — the exact shape is still asserted, not loosened.
  assert.deepEqual(result, { ok: false, timedOut: true, probeReason: null });
  assert.equal(now, timeout);
});

// SQ-235 (2026-09-29 21:03Z): ten SessionStart hooks started together, the ensure
// that won recovery had already spent ~18s waiting on the ensure lock, then began
// a 12s startup wait -- and Claude Code killed the hook at its 30s timeout with
// recovery half done. Every wait a quiet ensure makes is now cut to what is left.
// SQ-483: ensure no longer runs as its own SessionStart hook; it runs in the hook's
// detached child, which nothing kills. Its quiet run still bounds itself by the
// same 30s the hook used to be given, so a detached ensure always exits on its own.
const ENSURE_SELF_BOUND_MS = 30000;

test('quiet ensure bounds its lock and startup waits by what is left of the SessionStart hook timeout', () => {
  const ensureHook = { timeout: ENSURE_SELF_BOUND_MS / 1000 };
  assert.ok(gateway.HOOK_BUDGET_MS < ensureHook.timeout * 1000, 'the budget ends before the detached ensure\'s self-imposed bound');

  assert.equal(gateway.quietStartupWaitMsWithinHookBudget({ elapsedMs: 0 }), 12000, 'a fresh hook keeps the full quiet wait');
  assert.equal(gateway.quietStartupWaitMsWithinHookBudget({ elapsedMs: 20000 }), gateway.HOOK_BUDGET_MS - 20000);
  assert.equal(gateway.quietStartupWaitMsWithinHookBudget({ elapsedMs: 29000 }), 1000, 'an exhausted budget still takes one readiness look');

  // The 21:03Z holder: lock acquired ~18s in, recovery then needs probes, a stop and a wait.
  const lockWait = gateway.hookBudgetRemainingMs({ elapsedMs: 0 });
  const worstCaseAfterLock = 3 * 2000 + 3000 + gateway.quietStartupWaitMsWithinHookBudget({ elapsedMs: lockWait + 9000 });
  assert.ok(lockWait + worstCaseAfterLock < ensureHook.timeout * 1000, `lock ${lockWait}ms + recovery ${worstCaseAfterLock}ms must finish inside the hook timeout`);
});

test('a current wired shim lets login leave its listener alone', () => {
  const currentHealth = { proxyRecovery: true, supervisorVersion: gateway.PLUGIN_VERSION };

  assert.match(gateway.loginSuccessMessage({ wired: true, health: currentHealth }), /next request/);
  assert.doesNotMatch(gateway.loginSuccessMessage({ wired: true, health: currentHealth }), /setup/);
  assert.match(gateway.loginSuccessMessage({ wired: false, health: currentHealth }), /setup/);
});

// ---------------------------------------------------------------------------
// SQ-483 (story US-10): one SessionStart node process. The hook replays recorded
// gateway status and hands the breadcrumb write and ensure to one detached child.

const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { spawnGatewayProcessSync } = require('./support.js');

const HOOK_SCRIPT = path.join(__dirname, '..', 'hooks', 'session-start.js');
const sessionStart = () => require(HOOK_SCRIPT);

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-session-start-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const state = path.join(directory, 'config', 'model-gateway');
  const project = path.join(directory, 'project');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  return { directory, state, project };
}

function fakeSpawn() {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = { unrefCalled: false, unref() { this.unrefCalled = true; }, on() { return this; } };
    calls.push({ command, args, options, child });
    return child;
  };
  return { calls, spawn };
}

test('SessionStart registers exactly one node entrypoint and no direct ensure or registry-writer hook', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.deepEqual(Object.keys(hooks), ['SessionStart']);
  const commands = hooks.SessionStart.flatMap((entry) => entry.hooks.map((hook) => hook.command));
  assert.deepEqual(commands, ['node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.js"']);
  assert.equal(hooks.SessionStart[0].matcher, undefined, 'fires on every source, as the two hooks it replaces did');
});

test('the SessionStart hook starts one detached, stdio-ignored, unref\'d child and runs ensure nowhere on its own path', (t) => {
  const { state, project } = scratch(t);
  const { calls, spawn } = fakeSpawn();
  const writes = [];
  const result = sessionStart().runSessionStart({ state, projectDir: project, spawn, write: (text) => writes.push(text) });

  assert.equal(result.spawned, true);
  assert.equal(calls.length, 1);
  const [{ command, args, options, child }] = calls;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [HOOK_SCRIPT, '--detached-child']);
  assert.equal(options.detached, true);
  assert.equal(options.stdio, 'ignore');
  assert.equal(options.cwd, project);
  assert.equal(child.unrefCalled, true);
  assert.deepEqual(writes, [], 'nothing recorded yet means nothing on stdout');
  assert.deepEqual(fs.readdirSync(state), [], 'the synchronous path writes no state');
});

test('single flight: a live, recent ensure lock suppresses the child; a dead or stale one does not', (t) => {
  const { state, project } = scratch(t);
  const lock = path.join(state, 'ensure.lock');
  const run = () => {
    const { calls, spawn } = fakeSpawn();
    sessionStart().runSessionStart({ state, projectDir: project, spawn, write: () => {} });
    return calls.length;
  };

  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  assert.equal(run(), 0, 'a live holder is already running ensure for this account');

  const old = (Date.now() - sessionStart().ENSURE_LOCK_FRESH_MS - 5000) / 1000;
  fs.utimesSync(lock, old, old);
  assert.equal(run(), 1, 'a lock past the quiet budget is not trusted');

  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: new Date().toISOString() }));
  assert.equal(run(), 1, 'a dead holder is ensure\'s to reclaim, not a reason to skip');
});

test('recorded project context is replayed; ensure.lastResult.json covers a project with no record', (t) => {
  const { directory, state, project } = scratch(t);
  const hook = sessionStart();
  const lastResult = path.join(state, 'ensure.lastResult.json');
  const output = (projectDir = project) => hook.sessionStartOutput({ state, projectDir });

  assert.deepEqual(output(), {}, 'no record and no ensure result: silent');

  fs.writeFileSync(lastResult, JSON.stringify({ ok: true, message: 'ready', at: '2026-12-14T10:00:00.000Z' }));
  assert.deepEqual(output(), {}, 'a healthy last ensure says nothing');

  fs.writeFileSync(lastResult, JSON.stringify({ ok: true, message: 'model-gateway is installed but not set up.', at: '2026-12-14T10:00:00.000Z' }));
  assert.match(output().hookSpecificOutput.additionalContext, /Offer to run its setup/);
  assert.equal(output().systemMessage, undefined);

  fs.writeFileSync(lastResult, JSON.stringify({ ok: false, message: 'model-gateway could not start: proxy exited', at: '2026-12-14T10:00:00.000Z' }));
  assert.equal(output().systemMessage, 'model-gateway could not start: proxy exited', 'the gateway-down warning still reaches the user');
  assert.equal(output().hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(output().hookSpecificOutput.additionalContext, /could not start: proxy exited/);

  const recordedText = 'Claude Code is not wired to model-gateway, so your ChatGPT/Codex models are missing from /model.';
  fs.mkdirSync(path.dirname(hook.contextPath(state, project)), { recursive: true });
  fs.writeFileSync(hook.contextPath(state, project), JSON.stringify({
    schemaVersion: hook.CONTEXT_SCHEMA_VERSION,
    project,
    at: '2026-12-14T11:00:00.000Z',
    output: { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: recordedText }, systemMessage: recordedText },
  }));
  const replayed = output();
  assert.match(replayed.hookSpecificOutput.additionalContext, /as of 2026-12-14T11:00:00\.000Z/);
  assert.ok(replayed.hookSpecificOutput.additionalContext.includes(recordedText));
  assert.doesNotMatch(replayed.hookSpecificOutput.additionalContext, /proxy exited/, 'a failure older than the project record is superseded');
  assert.equal(replayed.systemMessage, recordedText);

  fs.writeFileSync(lastResult, JSON.stringify({ ok: false, message: 'model-gateway could not start: port taken', at: '2026-12-14T12:00:00.000Z' }));
  assert.match(output().hookSpecificOutput.additionalContext, /port taken/, 'a failure after the record is still reported');

  const other = path.join(directory, 'other-project');
  assert.doesNotMatch(JSON.stringify(output(other)), /not wired/, 'one project\'s wiring notice never reaches another');
});

test('the hook entrypoint replays recorded context on stdout and exits 0 without spawning while ensure is in flight', (t) => {
  const { directory, state, project } = scratch(t);
  const hook = sessionStart();
  fs.writeFileSync(path.join(state, 'ensure.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(state, 'ensure.lastResult.json'), JSON.stringify({ ok: false, message: 'model-gateway is still starting; retry the Codex model in a few seconds', at: new Date().toISOString() }));

  const run = spawnSync(process.execPath, [HOOK_SCRIPT], {
    cwd: project,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, HOME: directory, CLAUDE_CONFIG_DIR: path.dirname(state), MODEL_GATEWAY_CLAUDE_HOME: '' },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.deepEqual(JSON.parse(run.stdout).systemMessage, 'model-gateway is still starting; retry the Codex model in a few seconds');
  assert.equal(fs.existsSync(path.dirname(hook.contextPath(state, project))), false, 'no child ran');
});

test('the detached child writes the registry breadcrumb and records ensure\'s session context for its project', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-session-child-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'project');
  fs.mkdirSync(project, { recursive: true });

  const run = spawnGatewayProcessSync(process.execPath, [HOOK_SCRIPT, '--detached-child'], {
    cwd: project,
    encoding: 'utf8',
    timeout: 60000,
    env: { HOME: home, USERPROFILE: home },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '', 'the child never writes ensure\'s hook JSON to its own stdout');

  const breadcrumb = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'toolshed', 'registry', 'model-gateway.json'), 'utf8'));
  assert.equal(breadcrumb.name, 'model-gateway');

  const hook = sessionStart();
  const state = path.join(home, '.claude', 'model-gateway');
  const record = JSON.parse(fs.readFileSync(hook.contextPath(state, project), 'utf8'));
  assert.equal(record.schemaVersion, hook.CONTEXT_SCHEMA_VERSION);
  assert.equal(record.project, fs.realpathSync(project));
  assert.match(record.output.hookSpecificOutput.additionalContext, /installed but not set up\. Offer to run its setup/);

  // The next SessionStart in this project replays exactly that.
  const replayed = hook.sessionStartOutput({ state, projectDir: project });
  assert.ok(replayed.hookSpecificOutput.additionalContext.includes(record.output.hookSpecificOutput.additionalContext));
  assert.equal(fs.existsSync(path.join(state, 'ensure.lock')), false, 'ensure released its own lock');
});
