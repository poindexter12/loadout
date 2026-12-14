'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  HANDLERS,
  SOURCES,
  combineOutputs,
  sessionStartOutput,
  sourceOf,
} = require('../hooks/session-start.js');
const { CAPABILITY_CHARTER } = require('../hooks/session-start-nudge.js');

const ENTRYPOINT = path.join(__dirname, '..', 'hooks', 'session-start.js');
const FRESHNESS_HOOK = path.join(__dirname, '..', 'hooks', 'session-start-freshness.js');
const STARTUP_ONLY = [SOURCES.STARTUP];
const BOTH = [SOURCES.STARTUP, SOURCES.RESUME];

function recordingHandlers(calls, overrides = {}) {
  const handler = (name, sources, output) => ({
    name,
    sources,
    run: (input) => {
      calls.push(`${name}:${input.source ?? '(none)'}`);
      if (overrides[name]) return overrides[name](input);
      return output;
    },
  });
  return [
    handler('allowlist', STARTUP_ONLY, { context: 'allowlist line\n' }),
    handler('nudge', STARTUP_ONLY, { context: 'charter' }),
    handler('billing', BOTH, { context: 'billing warning' }),
    handler('freshness', BOTH, { context: 'health', systemMessage: 'reload notice' }),
  ];
}

test('startup runs every handler and combines their output into one SessionStart object', async () => {
  const calls = [];
  const output = JSON.parse(await sessionStartOutput({ source: 'startup' }, { handlers: recordingHandlers(calls) }));
  assert.deepEqual(calls, ['allowlist:startup', 'nudge:startup', 'billing:startup', 'freshness:startup']);
  assert.deepEqual(output, {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'allowlist line\n\ncharter\n\nbilling warning\n\nhealth' },
    systemMessage: 'reload notice',
  });
});

test('resume runs only the startup-or-resume handlers, as the former startup matcher kept them out', async () => {
  const calls = [];
  const output = JSON.parse(await sessionStartOutput({ source: 'resume' }, { handlers: recordingHandlers(calls) }));
  assert.deepEqual(calls, ['billing:resume', 'freshness:resume']);
  assert.equal(output.hookSpecificOutput.additionalContext, 'billing warning\n\nhealth');
  assert.equal(output.systemMessage, 'reload notice');
});

test('a payload without source is startup; clear and compact run nothing and print nothing', async () => {
  assert.equal(sourceOf({}), 'startup');
  assert.equal(sourceOf({ source: '' }), 'startup');
  const calls = [];
  await sessionStartOutput({}, { handlers: recordingHandlers(calls) });
  assert.deepEqual(calls, ['allowlist:(none)', 'nudge:(none)', 'billing:(none)', 'freshness:(none)']);
  for (const source of ['clear', 'compact']) {
    const none = [];
    assert.equal(await sessionStartOutput({ source }, { handlers: recordingHandlers(none) }), '');
    assert.deepEqual(none, []);
  }
});

test('a throwing handler loses only its own output', async () => {
  const calls = [];
  const handlers = recordingHandlers(calls, { nudge: () => { throw new Error('boom'); }, billing: async () => { throw new Error('async boom'); } });
  const output = JSON.parse(await sessionStartOutput({ source: 'startup' }, { handlers }));
  assert.equal(output.hookSpecificOutput.additionalContext, 'allowlist line\n\nhealth');
  assert.equal(output.systemMessage, 'reload notice');
});

test('past the soft deadline the remaining handlers are skipped and gathered output is still emitted', async () => {
  const calls = [];
  let clock = 0;
  const handlers = recordingHandlers(calls, { nudge: () => { clock += 6_000; return { context: 'charter' }; } });
  const output = JSON.parse(await sessionStartOutput({ source: 'startup' }, { handlers, now: () => clock, softDeadlineMs: 5_000 }));
  assert.deepEqual(calls, ['allowlist:startup', 'nudge:startup']);
  assert.equal(output.hookSpecificOutput.additionalContext, 'allowlist line\n\ncharter');
});

test('combineOutputs prints nothing when no handler has anything to say', () => {
  assert.equal(combineOutputs([null, { context: '' }, { context: '  ', systemMessage: '' }]), '');
  assert.deepEqual(JSON.parse(combineOutputs([{ systemMessage: 'only a notice' }])), { systemMessage: 'only a notice' });
});

test('the real handler table keeps every former hook and its matcher', () => {
  assert.deepEqual(
    HANDLERS.map((handler) => `${handler.name}:${handler.sources.join('|')}`),
    [
      'marketplace-freshness-cache:startup|resume',
      'auto-allowlist:startup',
      'nudge:startup',
      'billing-path-check:startup|resume',
      'freshness:startup|resume',
    ],
  );
});

// Integration: the real entrypoint, spawned as Claude Code spawns it, over an isolated config tree. PATH holds
// nothing, so billing-path-check finds no `claude` and stays silent, and a current marketplace cache keeps the
// detached refresh from starting.
function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-entrypoint-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const configDir = path.join(home, '.claude');
  const project = path.join(home, 'project');
  const pluginRoot = path.join(home, 'quartermaster');
  const marketplace = path.join(home, 'marketplace');
  const emptyBin = path.join(home, 'bin');
  for (const dir of [path.join(configDir, 'plugins'), path.join(configDir, 'loadout'), project, path.join(pluginRoot, '.claude-plugin'), path.join(marketplace, '.claude-plugin'), emptyBin]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: { 'quartermaster@loadout': [{ scope: 'project', projectPath: project, version: '0.49.0' }] },
  }));
  fs.writeFileSync(path.join(configDir, 'plugins', 'known_marketplaces.json'), JSON.stringify({
    loadout: { autoUpdate: true, lastUpdated: new Date().toISOString(), installLocation: marketplace },
  }));
  fs.writeFileSync(path.join(marketplace, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'quartermaster', version: '0.49.0' }] }));
  fs.writeFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '0.48.0' }));
  fs.writeFileSync(path.join(configDir, 'loadout', 'marketplace-freshness.json'), JSON.stringify({ checkedAt: new Date().toISOString(), manifest: { plugins: [] } }));
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: emptyBin,
    TMPDIR: home,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    CLAUDE_PROJECT_DIR: project,
    QUARTERMASTER_STATE_DIR: path.join(home, 'state'),
  };
  return { env, project };
}

function spawnHook(script, env, input) {
  const result = childProcess.spawnSync(process.execPath, ['--no-warnings', script], {
    env, input: JSON.stringify(input), encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const RELOAD_NOTICE = 'Loadout: quartermaster 0.48.0 loaded, 0.49.0 installed — /reload-plugins to pick it up.';

test('entrypoint on startup combines the startup-only charter with the freshness notice', (t) => {
  const { env, project } = fixture(t);
  const output = JSON.parse(spawnHook(ENTRYPOINT, env, { source: 'startup', cwd: project, session_id: 'entry-startup' }));
  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.ok(output.hookSpecificOutput.additionalContext.includes(CAPABILITY_CHARTER), 'startup carries the nudge charter');
  assert.equal(output.systemMessage, RELOAD_NOTICE);
});

test('entrypoint on resume skips the startup-only charter and keeps the freshness notice', (t) => {
  const { env, project } = fixture(t);
  const output = JSON.parse(spawnHook(ENTRYPOINT, env, { source: 'resume', cwd: project, session_id: 'entry-resume' }));
  assert.equal(output.hookSpecificOutput, undefined, 'resume carries no startup-only context');
  assert.equal(output.systemMessage, RELOAD_NOTICE);
});

test('entrypoint freshness output matches session-start-freshness.js run on its own', (t) => {
  const { env, project } = fixture(t);
  const input = { source: 'resume', cwd: project, session_id: 'entry-parity' };
  const standalone = spawnHook(FRESHNESS_HOOK, env, input);
  assert.ok(standalone, 'the fixture makes the standalone freshness hook speak');
  assert.deepEqual(JSON.parse(spawnHook(ENTRYPOINT, env, input)), JSON.parse(standalone));
});
