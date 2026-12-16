'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  gatewayCommand,
  gatewayPluginDisabled,
  gatewayUpdateCommand,
  installedPlugins,
  marketplacesFor,
  parseArgs,
  registryPath,
  runUpdate,
  updateCommand,
} = require('../bin/update-loadout.js');

// runUpdate() (outside --check) resolves the observability registry and the healed user
// settings.json through CLAUDE_CONFIG_DIR (SQ-46). A test that omits `env` no longer falls back
// to the `home` fixture it passed — it falls back to this process's REAL CLAUDE_CONFIG_DIR, which
// on a developer machine is a live account tree with real installs and a real settings.json
// (exactly the failure mode in the 2026-09-09 test-pollution incident). Every non-check runUpdate
// call below pins `env` to either a matching fixture tree or this deliberately absent path so
// healStaleStatuslines never sees real account state.
const ISOLATED_CONFIG_DIR = path.join(os.tmpdir(), `quartermaster-update-loadout-test-isolated-config-dir-${process.pid}`);

const registry = {
  version: 1,
  plugins: {
    'sidequest@loadout': [
      { scope: 'user', version: '1.0.0', gitCommitSha: 'user-sha' },
      { scope: 'project', projectPath: os.tmpdir(), version: '1.0.0', installPath: 'C:/cache/sidequest', gitCommitSha: 'project-sha' },
      { scope: 'local', projectPath: process.cwd(), version: '1.0.0', installPath: 'C:/cache/sidequest', gitCommitSha: 'local-sha' },
    ],
    'model-gateway@loadout': [
      { scope: 'user', installPath: 'C:/cache/model-gateway/0.2.0', lastUpdated: '2026-07-17T12:00:00Z', gitCommitSha: 'gateway-sha' },
    ],
    'other@another-marketplace': [{ scope: 'user', installPath: 'C:/cache/other', gitCommitSha: 'other-sha' }],
    'managed@managed-marketplace': [{ scope: 'managed', installPath: 'C:/cache/managed', gitCommitSha: 'managed-sha' }],
  },
};

function withRegistry(value, callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-updater-'));
  const file = path.join(directory, 'installed_plugins.json');
  fs.writeFileSync(file, JSON.stringify(value));
  try {
    return callback(file);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('enumerates every user, project, and local install across marketplaces', () => {
  const installs = installedPlugins(registry);
  assert.equal(installs.length, 5);
  assert.deepEqual(marketplacesFor(registry), ['another-marketplace', 'loadout', 'managed-marketplace']);
  assert.deepEqual(installs.map((install) => install.id), [
    'other@another-marketplace',
    'model-gateway@loadout',
    'sidequest@loadout',
    'sidequest@loadout',
    'sidequest@loadout',
  ]);
});

test('routes project and local updates through the recorded project directory', () => {
  const env = { CLAUDE_CONFIG_DIR: '/accounts/personal/claude', PRESERVED: 'yes' };
  const project = updateCommand({ id: 'sidequest@loadout', ...registry.plugins['sidequest@loadout'][1] }, 'claude', env);
  const local = updateCommand({ id: 'sidequest@loadout', ...registry.plugins['sidequest@loadout'][2] }, 'claude', env);
  const user = updateCommand({ id: 'sidequest@loadout', scope: 'user' }, 'claude', env);

  assert.deepEqual(project.args, ['plugin', 'update', 'sidequest@loadout', '--scope', 'project']);
  assert.equal(project.cwd, registry.plugins['sidequest@loadout'][1].projectPath);
  assert.equal(local.cwd, registry.plugins['sidequest@loadout'][2].projectPath);
  assert.equal(user.cwd, undefined);
  for (const command of [project, local, user]) {
    assert.equal(command.env.CLAUDE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR);
    assert.equal(command.env.PRESERVED, env.PRESERVED);
    assert.equal(command.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS, '60000');
  }
});

test('uses the stable model-gateway updater for upgrades and the installed command for checks', () => {
  const installs = installedPlugins(registry);
  // env deliberately has no CLAUDE_CONFIG_DIR: falls back to home, never this process's real one.
  const update = gatewayUpdateCommand('C:/Users/example', {});
  const doctor = gatewayCommand(installs, 'doctor');

  assert.deepEqual(update.args, [path.join('C:/Users/example', '.claude', 'model-gateway', 'update.js')]);
  assert.equal(doctor.args.at(-1), 'doctor');
});

test('resolves the updater under CLAUDE_CONFIG_DIR when set, distinct from the plain home directory', () => {
  const installs = installedPlugins(registry);
  const update = gatewayUpdateCommand('C:/Users/example', { CLAUDE_CONFIG_DIR: 'C:/Accounts/poindexter/claude' });

  assert.deepEqual(update.args, [path.join('C:/Accounts/poindexter/claude', 'model-gateway', 'update.js')]);
  assert.ok(installs.length > 0);
});

test('two isolated fixture homes resolve to two distinct account-scoped updater paths', () => {
  const workFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-gateway-account-work-'));
  const personalFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-gateway-account-personal-'));
  try {
    const work = gatewayUpdateCommand(workFixture, { CLAUDE_CONFIG_DIR: path.join(workFixture, '.iarx', 'claude') });
    const personal = gatewayUpdateCommand(personalFixture, { CLAUDE_CONFIG_DIR: path.join(personalFixture, '.poindexter', 'claude') });

    assert.notEqual(work.args[0], personal.args[0]);
    assert.equal(work.args[0], path.join(workFixture, '.iarx', 'claude', 'model-gateway', 'update.js'));
    assert.equal(personal.args[0], path.join(personalFixture, '.poindexter', 'claude', 'model-gateway', 'update.js'));
  } finally {
    fs.rmSync(workFixture, { recursive: true, force: true });
    fs.rmSync(personalFixture, { recursive: true, force: true });
  }
});

test('falls back to the legacy shared launcher path only when the account-scoped one has not been written yet', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-gateway-legacy-fallback-'));
  const configDir = path.join(home, 'account-config-dir');
  try {
    const legacyPath = path.join(home, '.claude', 'model-gateway', 'update.js');
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, '// legacy launcher');

    const beforeMigration = gatewayUpdateCommand(home, { CLAUDE_CONFIG_DIR: configDir });
    assert.equal(beforeMigration.args[0], legacyPath, 'falls back to the legacy path when the account-scoped launcher does not exist yet');

    const accountPath = path.join(configDir, 'model-gateway', 'update.js');
    fs.mkdirSync(path.dirname(accountPath), { recursive: true });
    fs.writeFileSync(accountPath, '// account-scoped launcher');

    const afterMigration = gatewayUpdateCommand(home, { CLAUDE_CONFIG_DIR: configDir });
    assert.equal(afterMigration.args[0], accountPath, 'prefers the account-scoped launcher once it has been written');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('dry-run scopes the update plan to Loadout and does not enumerate third-party plugins', () => withRegistry(registry, (registryFile) => {
  const calls = [];
  const lines = [];
  const result = runUpdate({
    registryFile,
    env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
    options: { claude: 'claude', dryRun: true, check: false },
    run: (command) => {
      calls.push(command);
      return { ok: true };
    },
    report: (line) => lines.push(line),
  });

  assert.equal(result.ok, true);
  // Dry-run performs no mutating command. It does make one read-only call: `uv tool list`,
  // to decide whether it would upgrade graphify, so the printed plan reflects reality
  // instead of promising an upgrade of a tool that is not installed.
  assert.deepEqual(calls.map((command) => [command.command, ...command.args].join(' ')), ['uv tool list']);
  assert.match(lines.join('\n'), /marketplace.*update.*loadout/);
  assert.doesNotMatch(lines.join('\n'), /another-marketplace|managed-marketplace|other@another-marketplace/);
  assert.match(lines.join('\n'), /Other marketplaces are managed by Claude Code auto-update — not touched\./);
  assert.ok(lines.some((line) => line.includes(`sidequest@loadout (project, ${registry.plugins['sidequest@loadout'][1].projectPath})`)));
  assert.match(lines.join('\n'), /model-gateway update/);
}));

// --- a tree that disabled model-gateway (SQ-343) ---

function disabledGatewayTree(t, { projectLocal } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-gateway-disabled-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, 'config');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'model-gateway@loadout': false } }));
  if (projectLocal !== undefined) {
    fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'model-gateway@loadout': projectLocal } }));
  }
  return { root, configDir, cwd };
}

function updateAgainst(tree, registryFile) {
  const calls = [];
  const lines = [];
  let launcherWrites = 0;
  const result = runUpdate({
    registryFile,
    home: tree.root,
    cwd: tree.cwd,
    env: { CLAUDE_CONFIG_DIR: tree.configDir },
    options: { claude: 'claude', dryRun: false, check: false },
    run: (command) => { calls.push(command); return { ok: true, stdout: '' }; },
    report: (line) => lines.push(line),
    installGatewayLauncher: () => { launcherWrites += 1; return { written: true }; },
  });
  return { result, calls, output: lines.join('\n'), launcherWrites };
}

test('reads model-gateway enablement with Claude Code precedence and only an explicit false disables', (t) => {
  const tree = disabledGatewayTree(t);
  const env = { CLAUDE_CONFIG_DIR: tree.configDir };
  assert.deepEqual(gatewayPluginDisabled({ env, home: tree.root, cwd: tree.cwd }), { source: 'user', file: path.join(tree.configDir, 'settings.json') });

  fs.writeFileSync(path.join(tree.cwd, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'model-gateway@loadout': true } }));
  assert.equal(gatewayPluginDisabled({ env, home: tree.root, cwd: tree.cwd }), null, 'project-local true outranks user false');

  fs.rmSync(path.join(tree.cwd, '.claude', 'settings.local.json'));
  fs.writeFileSync(path.join(tree.configDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'sidequest@loadout': false } }));
  assert.equal(gatewayPluginDisabled({ env, home: tree.root, cwd: tree.cwd }), null, 'a tree that never names the plugin stays enabled');
});

test('update on a tree with model-gateway disabled never runs the gateway updater or rewrites its launcher', (t) => withRegistry(registry, (registryFile) => {
  const tree = disabledGatewayTree(t);
  const { result, calls, output, launcherWrites } = updateAgainst(tree, registryFile);

  assert.equal(result.ok, true, output);
  assert.equal(launcherWrites, 0);
  assert.ok(!calls.some((command) => command.label === 'model-gateway update' || command.args.some((arg) => /model-gateway[\\/]update\.js$/.test(String(arg)))), 'the gateway updater (model-gateway setup) must not run');
  assert.ok(calls.some((command) => command.label === 'sidequest@loadout (user)' || command.args.includes('sidequest@loadout')), 'the other Loadout plugins still update');
  assert.match(output, /Gateway update skipped: model-gateway@loadout is disabled in .*settings\.json, so the updater did not run model-gateway setup and did not start the gateway/);
}));

// SQ-345: the disabled-skip path also prints the projects still wired to the
// stopped gateway, by asking the installed gateway's read-only wired-projects
// report from this run's cwd and env so it reads the same enabledPlugins.
function updateWithListing(tree, registryFile, { dryRun = false, listing }) {
  const calls = [];
  const lines = [];
  const result = runUpdate({
    registryFile,
    home: tree.root,
    cwd: tree.cwd,
    env: { CLAUDE_CONFIG_DIR: tree.configDir },
    options: { claude: 'claude', dryRun, check: false },
    run: (command) => {
      calls.push(command);
      return command.label === 'model-gateway wired-projects' ? listing : { ok: true, output: '' };
    },
    report: (line) => lines.push(line),
    installGatewayLauncher: () => ({ written: true }),
  });
  return { result, calls, output: lines.join('\n') };
}

const STALE_LISTING = 'model-gateway: WARN: 1 recorded project(s) still route ANTHROPIC_BASE_URL through this gateway, but model-gateway@loadout is disabled\nmodel-gateway: WARN:   /work/loadout: ... Unwire it: cd "/work/loadout" && node "/cli/model-gateway.js" env --remove';

test('update on a disabled tree prints the stale-wiring list from the gateway wired-projects report', (t) => withRegistry(registry, (registryFile) => {
  const tree = disabledGatewayTree(t);
  const { result, calls, output } = updateWithListing(tree, registryFile, { listing: { ok: true, output: STALE_LISTING } });

  assert.equal(result.ok, true, output);
  const listing = calls.find((command) => command.label === 'model-gateway wired-projects');
  assert.ok(listing, 'the disabled-skip path runs the read-only wired-projects report');
  assert.equal(listing.args.at(-1), 'wired-projects');
  assert.match(String(listing.args[0]), /model-gateway[\\/]0\.2\.0[\\/]bin[\\/]model-gateway\.js$/);
  assert.equal(listing.cwd, tree.cwd, 'it reads enablement from the same project the updater did');
  assert.equal(listing.env.CLAUDE_CONFIG_DIR, tree.configDir, 'and from the same account tree');
  assert.ok(output.indexOf('Gateway update skipped') < output.indexOf('env --remove'), output);
  assert.ok(output.includes('cd "/work/loadout" && node "/cli/model-gateway.js" env --remove'), output);
  const gatewayActions = calls
    .filter((command) => command.args.some((arg) => /[\\/]bin[\\/]model-gateway\.js$|model-gateway[\\/]update\.js$/.test(String(arg))))
    .map((command) => String(command.args.at(-1)));
  assert.deepEqual(gatewayActions, ['wired-projects'], 'the only gateway command run on a disabled tree is the read-only report');
}));

test('update --dry-run on a disabled tree names the wired-projects listing without running it', (t) => withRegistry(registry, (registryFile) => {
  const tree = disabledGatewayTree(t);
  const { calls, output } = updateWithListing(tree, registryFile, { dryRun: true, listing: { ok: true, output: STALE_LISTING } });

  assert.ok(!calls.some((command) => command.label === 'model-gateway wired-projects'));
  assert.match(output, /Would list projects still wired to the disabled gateway: .*model-gateway\.js" "wired-projects"/);
}));

test('an installed gateway without wired-projects falls back to pointing at doctor and does not fail the update', (t) => withRegistry(registry, (registryFile) => {
  const tree = disabledGatewayTree(t);
  const { result, output } = updateWithListing(tree, registryFile, { listing: { ok: false, output: '', error: undefined } });

  assert.equal(result.ok, true, output);
  assert.match(output, /Could not list projects still wired to the disabled gateway \(the installed model-gateway may predate wired-projects\)\. Run .*model-gateway\.js" "doctor" to see them\./);
}));

test('a project-local enable still runs the gateway updater over a user-level disable', (t) => withRegistry(registry, (registryFile) => {
  const tree = disabledGatewayTree(t, { projectLocal: true });
  const { calls, output, launcherWrites } = updateAgainst(tree, registryFile);

  assert.equal(launcherWrites, 1);
  assert.ok(calls.some((command) => command.label === 'model-gateway update'));
  assert.doesNotMatch(output, /Gateway update skipped/);
}));

// --- graphify, wired into the update run (SQ-313) ---

/** Answers the Loadout commands with ok, and `uv` from the given handler. */
function uvAwareRun(calls, uv) {
  return (command) => {
    calls.push([command.command, ...command.args].join(' '));
    if (command.command === 'uv') return uv(command);
    return { ok: true };
  };
}

const UV_LIST_WITH_GRAPHIFY = { ok: true, output: 'graphifyy v0.8.38\n- graphify\n- graphify-mcp\n' };

test('an update upgrades graphify when it is already installed', () => withRegistry(registry, (registryFile) => {
  const calls = [];
  const lines = [];
  const result = runUpdate({
    registryFile,
    env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
    options: { claude: 'claude', dryRun: false, check: false },
    run: uvAwareRun(calls, (command) => (command.args[1] === 'list'
      ? UV_LIST_WITH_GRAPHIFY
      : { ok: true, output: 'Updated graphifyy v0.8.38 -> v0.9.0' })),
    report: (line) => lines.push(line),
  });

  assert.equal(result.ok, true);
  assert.equal(result.graphify.status, 'upgraded');
  assert.ok(calls.includes('uv tool upgrade graphifyy'), 'upgrades the graphifyy distribution');
  // The upgrade's own output is surfaced in the report, like the gateway updater's.
  assert.match(lines.join('\n'), /Updated graphifyy v0\.8\.38 -> v0\.9\.0/);
}));

test('an update never installs graphify when it is absent', () => withRegistry(registry, (registryFile) => {
  const calls = [];
  const lines = [];
  const result = runUpdate({
    registryFile,
    env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
    options: { claude: 'claude', dryRun: false, check: false },
    run: uvAwareRun(calls, () => ({ ok: true, output: 'ansible-core v2.21.0\n- ansible\n' })),
    report: (line) => lines.push(line),
  });

  assert.equal(result.ok, true);
  assert.equal(result.graphify.status, 'absent');
  assert.ok(!calls.some((call) => call.includes('tool install')), 'an opt-in tool is never installed by the updater');
  assert.ok(!calls.some((call) => call.includes('tool upgrade')));
  assert.match(lines.join('\n'), /graphify: not installed \(opt-in\)/);
}));

test('a failed graphify upgrade is counted and the rest of the update still finishes', () => withRegistry(registry, (registryFile) => {
  const calls = [];
  const lines = [];
  const result = runUpdate({
    registryFile,
    env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
    options: { claude: 'claude', dryRun: false, check: false },
    run: uvAwareRun(calls, (command) => (command.args[1] === 'list'
      ? UV_LIST_WITH_GRAPHIFY
      : { ok: false, output: 'error: resolution failed', error: 'exit 1' })),
    report: (line) => lines.push(line),
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, ['graphify upgrade (graphifyy)']);
  const text = lines.join('\n');
  assert.match(text, /Completed with 1 failure\(s\): graphify upgrade \(graphifyy\)/);
  // The steps after graphify still ran, so one upstream failure does not abort the update.
  assert.match(text, /Reload required/);
}));

test('check mode reports the installed graphify version without upgrading it', () => withRegistry(registry, (registryFile) => {
  const calls = [];
  const lines = [];
  const result = runUpdate({
    registryFile,
    options: { claude: 'claude', dryRun: false, check: true },
    run: uvAwareRun(calls, (command) => (command.args[1] === 'list' ? UV_LIST_WITH_GRAPHIFY : { ok: true, output: 'graphify 0.8.38' })),
    report: (line) => lines.push(line),
  });

  assert.equal(result.graphify.status, 'checked');
  assert.equal(result.graphify.version, '0.8.38');
  assert.match(lines.join('\n'), /graphify: installed 0\.8\.38 as uv tool graphifyy/);
  assert.ok(!calls.some((call) => call.includes('tool upgrade')), '--check must not upgrade graphify');
}));

test('dry-run prints the graphify upgrade command without running it', () => withRegistry(registry, (registryFile) => {
  const calls = [];
  const lines = [];
  const result = runUpdate({
    registryFile,
    env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
    options: { claude: 'claude', dryRun: true, check: false },
    run: uvAwareRun(calls, () => UV_LIST_WITH_GRAPHIFY),
    report: (line) => lines.push(line),
  });

  assert.equal(result.graphify.status, 'dry-run');
  assert.match(lines.join('\n'), /"uv" "tool" "upgrade" "graphifyy"/);
  // Both detection calls are read-only; no `uv tool upgrade` is issued.
  assert.deepEqual(calls, ['uv tool list', 'graphify --version'], 'dry-run only detects, never upgrades');
}));

test('update and check modes touch only Loadout installs', () => withRegistry(registry, (registryFile) => {
  const updateCalls = [];
  runUpdate({
    registryFile,
    env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
    options: { claude: 'claude', dryRun: false, check: false },
    run: (command) => {
      updateCalls.push(command);
      return { ok: true };
    },
    report: () => {},
  });

  assert.ok(updateCalls.some((command) => command.args.join(' ') === 'plugin marketplace update loadout'));
  const pluginCommands = updateCalls.filter((command) => command.args[0] === 'plugin');
  assert.ok(pluginCommands.length > 0);
  for (const command of pluginCommands) {
    assert.equal(command.env.CLAUDE_CONFIG_DIR, ISOLATED_CONFIG_DIR);
    assert.equal(command.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS, '60000');
  }
  assert.equal(updateCalls.some((command) => command.args.join(' ').includes('another-marketplace') || command.args.join(' ').includes('other@')), false);

  const checkCalls = [];
  const lines = [];
  runUpdate({
    registryFile,
    options: { claude: 'claude', dryRun: false, check: true },
    run: (command) => {
      checkCalls.push(command);
      return { ok: true };
    },
    report: (line) => lines.push(line),
  });

  // Check mode runs the gateway doctor and the read-only `uv tool list` graphify probe, and
  // nothing that changes state.
  assert.equal(checkCalls.length, 2);
  assert.equal(checkCalls[0].args.at(-1), 'doctor');
  assert.equal([checkCalls[1].command, ...checkCalls[1].args].join(' '), 'uv tool list');
  assert.equal(checkCalls[0].args.join(' ').includes('another-marketplace'), false);
  assert.match(lines.join('\n'), /Other marketplaces are managed by Claude Code auto-update — not touched\./);
}));

test('legacy codex-gateway installs stop before stale updates, setup, or wiring', () => {
  const legacy = structuredClone(registry);
  delete legacy.plugins['model-gateway@loadout'];
  legacy.plugins['codex-gateway@loadout'] = [{
    scope: 'user',
    version: '0.37.0',
    installPath: 'C:/cache/codex-gateway/0.37.0',
  }];

  return withRegistry(legacy, (registryFile) => {
    const calls = [];
    const lines = [];
    const result = runUpdate({
      registryFile,
      options: { claude: 'claude', dryRun: false, check: false },
      run: (command) => {
        calls.push(command);
        return { ok: true };
      },
      report: (line) => lines.push(line),
    });

    assert.equal(result.ok, false);
    assert.equal(result.migrationRequired, true);
    assert.equal(calls.length, 0);
    assert.doesNotMatch(lines.join('\n'), /plugin update codex-gateway/);
    assert.match(lines.join('\n'), /normal updater will not run stale codex-gateway setup or wiring/);
    assert.match(lines.join('\n'), /Close every Claude Code session using Codex/);
    assert.match(lines.join('\n'), /--migrate-model-gateway --confirm-sessions-closed/);
  });
});

test('deferred migration installs model-gateway, moves owned state, verifies it, then retires codex-gateway', () => {
  const legacy = structuredClone(registry);
  delete legacy.plugins['model-gateway@loadout'];
  legacy.plugins['codex-gateway@loadout'] = [{
    scope: 'user',
    version: '0.37.0',
    installPath: 'C:/cache/codex-gateway/0.37.0',
  }];

  return withRegistry(legacy, (registryFile) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-gateway-rename-'));
    try {
      const legacyState = path.join(home, '.claude', 'codex-gateway');
      fs.mkdirSync(legacyState, { recursive: true });
      fs.writeFileSync(path.join(legacyState, 'wiring.json'), '{"mode":"local"}\n');
      const calls = [];
      const result = require('../bin/update-loadout.js').runModelGatewayMigration({
        home,
        registryFile,
        options: { claude: 'claude', dryRun: false, check: false, confirmSessionsClosed: true },
        run: (command) => {
          calls.push(command);
          if (command.args.join(' ') === 'plugin install model-gateway@loadout --scope user') {
            const next = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
            next.plugins['model-gateway@loadout'] = [{
              scope: 'user',
              installPath: 'C:/cache/model-gateway/0.39.0',
              lastUpdated: '2026-07-29T00:00:00Z',
            }];
            fs.writeFileSync(registryFile, JSON.stringify(next));
          }
          return { ok: true };
        },
        report: () => {},
      });

      assert.equal(result.ok, true);
      assert.equal(fs.existsSync(path.join(home, '.claude', 'codex-gateway')), false);
      assert.equal(fs.existsSync(path.join(home, '.claude', 'model-gateway', 'wiring.json')), true);
      assert.deepEqual(calls.map((command) => command.args.at(-1)), [
        'user', 'setup', 'ensure', 'doctor', '--reconcile', '--reconcile', '--reconcile', 'user',
      ]);
      assert.equal(calls.at(-1).args.join(' '), 'plugin uninstall codex-gateway@loadout --scope user');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test('deferred migration leaves an already-migrated install alone', () => withRegistry(registry, (registryFile) => {
  const calls = [];
  const result = require('../bin/update-loadout.js').runModelGatewayMigration({
    registryFile,
    options: { claude: 'claude', dryRun: false, check: false, confirmSessionsClosed: true },
    run: (command) => {
      calls.push(command);
      return { ok: true };
    },
    report: () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 0);
}));

test('leaves gateway wiring to the stable updater', () => withRegistry(registry, (registryFile) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-gateway-update-'));
  try {
    const calls = [];
    const result = runUpdate({
      home,
      env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
      registryFile,
      options: { claude: 'claude', dryRun: false, check: false },
      run: (command) => { calls.push(command); return { ok: true }; },
      report: () => {},
    });

    assert.equal(calls.filter((command) => command.args.includes('env')).length, 0);
    assert.ok(calls.some((command) => command.args[0] === path.join(home, '.claude', 'model-gateway', 'update.js')));
    assert.deepEqual(result.healedGatewayWiring, { mode: 'preserved-recorded-scope', results: [], failures: [] });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}));

test('documents that the stable updater preserves recorded gateway wiring scope', () => {
  const skillPath = path.join(__dirname, '..', 'skills', 'update-loadout', 'SKILL.md');
  const document = fs.readFileSync(skillPath, 'utf8');
  assert.match(document.replace(/\s+/g, ' '), /stable updater delegates to setup, which preserves per-project `\.claude\/settings\.local\.json` or user-level `~\/\.claude\/settings\.json` wiring and never escalates scope/);
  assert.doesNotMatch(document, /Gateway wiring is global now/);
});

test('skips stale project installs without blocking gateway wiring', () => {
  const stalePath = path.join(os.tmpdir(), `loadout-stale-project-${process.pid}-${Date.now()}`);
  const configured = structuredClone(registry);
  configured.plugins['sidequest@loadout'].push({
    scope: 'local',
    projectPath: stalePath,
    version: '1.0.0',
    installPath: 'C:/cache/sidequest',
    gitCommitSha: 'stale-sha',
  });

  return withRegistry(configured, (registryFile) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-stale-wiring-'));
    try {
      const calls = [];
      const lines = [];
      const result = runUpdate({
        home,
        env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
        registryFile,
        options: { claude: 'claude', dryRun: false, check: false },
        run: (command) => {
          calls.push(command);
          return { ok: true };
        },
        report: (line) => lines.push(line),
      });

      assert.equal(result.ok, true);
      assert.deepEqual(result.failures, []);
      assert.equal(result.staleInstances.length, 1);
      assert.equal(calls.some((command) => command.cwd === stalePath), false);
      assert.equal(calls.some((command) => command.args.includes('--reconcile')), false);
      assert.match(lines.join('\n'), /Skipped 1 stale project install\(s\): directory no longer exists/);
      assert.match(lines.join('\n'), /The plugin registry was left unchanged/);
      assert.doesNotMatch(lines.join('\n'), /Completed with \d+ failure/);
      const saved = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      assert.ok(saved.plugins['sidequest@loadout'].some((install) => install.projectPath === stalePath));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test('GCs only missing Sidequest agent worktree registry entries and preserves a backup', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-agent-worktree-'));
  const missingAgentWorktree = path.join(root, '.claude', 'worktrees', 'agent-gone');
  const liveAgentWorktree = path.join(root, '.claude', 'worktrees', 'agent-live');
  const missingProject = path.join(root, 'deleted-project');
  fs.mkdirSync(liveAgentWorktree, { recursive: true });

  const configured = structuredClone(registry);
  configured.plugins['sidequest@loadout'].push(
    { scope: 'local', projectPath: missingAgentWorktree, version: '1.0.0' },
    { scope: 'local', projectPath: liveAgentWorktree, version: '1.0.0' },
    { scope: 'project', projectPath: missingProject, version: '1.0.0' },
  );

  try {
    withRegistry(configured, (registryFile) => {
      const original = fs.readFileSync(registryFile, 'utf8');
      const lines = [];
      const result = runUpdate({
        registryFile,
        env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
        options: { claude: 'claude', dryRun: false, check: false },
        run: () => ({ ok: true }),
        report: (line) => lines.push(line),
      });

      const saved = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      const paths = saved.plugins['sidequest@loadout'].map((install) => install.projectPath);
      assert.equal(result.registryGc.cleaned, true);
      assert.equal(result.registryGc.entries.length, 1);
      assert.equal(paths.includes(missingAgentWorktree), false);
      assert.ok(paths.includes(liveAgentWorktree));
      assert.ok(paths.includes(missingProject));
      assert.ok(fs.existsSync(result.registryGc.backupPath));
      assert.equal(fs.readFileSync(result.registryGc.backupPath, 'utf8'), original);
      assert.match(lines.join('\n'), /Removed 1 stale Sidequest agent worktree plugin registry install/);
      assert.match(lines.join('\n'), new RegExp(`Registry backup: ${result.registryGc.backupPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.match(lines.join('\n'), /Skipped 1 stale project install\(s\): directory no longer exists/);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('check mode reports stale Sidequest agent worktree entries without changing the registry', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-agent-worktree-check-'));
  const missingAgentWorktree = path.join(root, '.claude', 'worktrees', 'agent-gone');
  const configured = structuredClone(registry);
  configured.plugins['sidequest@loadout'].push({ scope: 'local', projectPath: missingAgentWorktree, version: '1.0.0' });

  try {
    withRegistry(configured, (registryFile) => {
      const original = fs.readFileSync(registryFile, 'utf8');
      const lines = [];
      const result = runUpdate({
        registryFile,
        options: { claude: 'claude', dryRun: false, check: true },
        run: () => ({ ok: true }),
        report: (line) => lines.push(line),
      });

      assert.equal(result.registryGc.cleaned, false);
      assert.equal(result.registryGc.entries.length, 1);
      assert.equal(fs.readFileSync(registryFile, 'utf8'), original);
      assert.match(lines.join('\n'), /Found 1 stale Sidequest agent worktree plugin registry install/);
      assert.match(lines.join('\n'), /Registry cleanup was not run in check mode/);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reports invalid plugin registries and leaves them untouched', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-invalid-registry-'));
  const registryFile = path.join(directory, 'installed_plugins.json');
  fs.writeFileSync(registryFile, '{ not valid JSON');
  const lines = [];

  try {
    assert.throws(() => runUpdate({
      registryFile,
      options: { claude: 'claude', dryRun: false, check: false },
      report: (line) => lines.push(line),
    }));
    assert.equal(fs.readFileSync(registryFile, 'utf8'), '{ not valid JSON');
    assert.deepEqual(fs.readdirSync(directory), ['installed_plugins.json']);
    assert.match(lines.join('\n'), /Registry GC skipped: .*Registry was left unchanged/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('reports a stable gateway updater failure', () => withRegistry(registry, (registryFile) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-gateway-update-failure-'));
  try {
    const result = runUpdate({
      home,
      env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
      registryFile,
      options: { claude: 'claude', dryRun: false, check: false },
      run: (command) => ({ ok: command.args[0] !== path.join(home, '.claude', 'model-gateway', 'update.js') }),
      report: () => {},
    });

    assert.equal(result.ok, false);
    assert.ok(result.failures.includes('model-gateway update'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}));

test('heals stale managed status-line shim pins after updating', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-statusline-'));
  const lines = [];
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  try {
    const registryFile = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
    const settingsFile = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(registryFile), { recursive: true });
    const observabilityRoot = path.resolve(__dirname, '..', '..', 'observability');
    const configuredRegistry = structuredClone(registry);
    configuredRegistry.plugins['observability@loadout'] = [{ scope: 'user', version: '0.30.0', installPath: observabilityRoot }];
    fs.writeFileSync(registryFile, JSON.stringify(configuredRegistry));
    fs.writeFileSync(settingsFile, JSON.stringify({
      statusLine: { type: 'command', command: 'node "C:/Users/example/.claude/plugins/cache/loadout/workbench/0.20.0/bin/workbench-statusline.js"' },
    }));
    process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');

    const result = runUpdate({
      home,
      env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
      registryFile,
      options: { claude: 'claude', dryRun: false, check: false },
      run: () => ({ ok: true }),
      report: (line) => lines.push(line),
    });

    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.equal(result.healedStatuslines.length, 1);
    assert.match(lines.join('\n'), /Healed 1 stale managed status-line shim setting\(s\)\./);
    assert.equal(settings.statusLine.command, `node --no-warnings "${path.join(home, '.claude', 'workbench-statusline.js')}"`);
    assert.ok(fs.existsSync(path.join(home, '.claude', 'workbench-statusline.js')));
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('heals statuslines into the active config tree instead of the OS home', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-statusline-os-home-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-statusline-config-dir-'));
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  try {
    const registryFile = path.join(configDir, 'plugins', 'installed_plugins.json');
    const settingsFile = path.join(configDir, 'settings.json');
    const observabilityRoot = path.resolve(__dirname, '..', '..', 'observability');
    const configuredRegistry = structuredClone(registry);
    configuredRegistry.plugins['observability@loadout'] = [{ scope: 'user', version: '0.30.0', installPath: observabilityRoot }];
    fs.mkdirSync(path.dirname(registryFile), { recursive: true });
    fs.writeFileSync(registryFile, JSON.stringify(configuredRegistry));
    fs.writeFileSync(settingsFile, JSON.stringify({
      statusLine: { type: 'command', command: 'node "C:/Users/example/.claude/plugins/cache/loadout/workbench/0.20.0/bin/workbench-statusline.js"' },
    }));
    process.env.CLAUDE_CONFIG_DIR = configDir;

    runUpdate({
      home,
      env: { CLAUDE_CONFIG_DIR: configDir },
      registryFile,
      options: { claude: 'claude', dryRun: false, check: false },
      run: () => ({ ok: true }),
      report: () => {},
    });

    const shimPath = path.join(configDir, 'workbench-statusline.js');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.equal(settings.statusLine.command, `node --no-warnings "${shimPath}"`);
    assert.ok(fs.existsSync(shimPath));
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'workbench-statusline.js')));
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('continues after failures and returns every failed operation', () => withRegistry(registry, (registryFile) => {
  const failed = runUpdate({
    registryFile,
    env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
    options: { claude: 'claude', dryRun: false, check: false },
    run: () => ({ ok: false, error: 'unreachable' }),
    report: () => {},
  });

  assert.equal(failed.ok, false);
  assert.equal(failed.failures.length, 6);
  assert.match(failed.failures.join('\n'), /loadout marketplace/);
  assert.doesNotMatch(failed.failures.join('\n'), /another-marketplace|other@another-marketplace/);
  assert.match(failed.failures.join('\n'), /model-gateway update/);
}));

test('reports version transitions and gateway interruption before setup', () => withRegistry(registry, (registryFile) => {
  const configured = structuredClone(registry);
  configured.plugins['model-gateway@loadout'][0].version = '0.2.0';
  fs.writeFileSync(registryFile, JSON.stringify(configured));
  const lines = [];
  runUpdate({
    registryFile,
    env: { CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR },
    options: { claude: 'claude', dryRun: false, check: false },
    run: (command) => {
      if (command.args.join(' ') === 'plugin update model-gateway@loadout --scope user') {
        const next = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
        next.plugins['model-gateway@loadout'][0].version = '0.3.0';
        fs.writeFileSync(registryFile, JSON.stringify(next));
      }
      return { ok: true };
    },
    report: (line) => lines.push(line),
  });

  assert.match(lines.join('\n'), /model-gateway@loadout 0\.2\.0 -> 0\.3\.0/);
  // SQ-519: claude-code-proxy left model-gateway in SQ-493, so the notice describes setup, not a proxy swap.
  assert.doesNotMatch(lines.join('\n'), /swaps the proxy/);
  assert.match(lines.join('\n'), /stable updater runs model-gateway setup/);
  assert.match(lines.join('\n'), /retires a leftover claude-code-proxy that this tree's old gateway started \(leaving ~\/\.config\/claude-code-proxy alone\)/);
  assert.match(lines.join('\n'), /cannot reliably list commit subjects/);
}));

test('parses check and dry-run options and rejects the retired wiring-mode flag', () => {
  assert.deepEqual(parseArgs(['--check', '--dry-run', '--claude', 'claude-dev']), {
    check: true,
    dryRun: true,
    claude: 'claude-dev',
  });
  assert.deepEqual(parseArgs(['--migrate-model-gateway', '--confirm-sessions-closed']), {
    check: false,
    dryRun: false,
    claude: 'claude',
    migrateModelGateway: true,
    confirmSessionsClosed: true,
  });
  assert.throws(() => parseArgs(['--wiring-mode', 'global']), /--wiring-mode was removed: model gateway wiring follows the scope where it is recorded\. To change it, use \/model-gateway:model-gateway env --write-project for one project or env --write-user for machine-wide wiring\./);
});

test('skips statusline healing when the observability plugin is not installed', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-no-observability-'));
  try {
    const registryFile = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
    const settingsFile = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(registryFile), { recursive: true });
    fs.writeFileSync(registryFile, JSON.stringify(registry));
    const stale = 'node "C:/Users/example/.claude/plugins/cache/loadout/workbench/0.20.0/bin/workbench-statusline.js"';
    fs.writeFileSync(settingsFile, JSON.stringify({ statusLine: { type: 'command', command: stale } }));

    const result = runUpdate({
      home,
      env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
      registryFile,
      options: { claude: 'claude', dryRun: false, check: false },
      run: () => ({ ok: true }),
      report: () => {},
    });

    assert.deepEqual(result.healedStatuslines, []);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).statusLine.command, stale);
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'workbench-statusline.js')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// SQ-46: on multi-account machines CLAUDE_CONFIG_DIR names the real account tree while the
// os.homedir()-derived ~/.claude may resolve to a different account. registryPath must follow
// CLAUDE_CONFIG_DIR, not the machine home, or it reads (and later writes against) the wrong
// account's plugin registry. Populate BOTH trees with different contents so a resolver that
// silently fell back to the home tree would be caught reading the wrong one.
test('registryPath follows CLAUDE_CONFIG_DIR instead of the machine home tree', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-registry-fake-home-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-registry-config-dir-'));
  const originalHomedir = os.homedir;
  t.after(() => {
    os.homedir = originalHomedir;
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  os.homedir = () => fakeHome;

  const homeRegistryFile = path.join(fakeHome, '.claude', 'plugins', 'installed_plugins.json');
  const configRegistryFile = path.join(configDir, 'plugins', 'installed_plugins.json');
  fs.mkdirSync(path.dirname(homeRegistryFile), { recursive: true });
  fs.mkdirSync(path.dirname(configRegistryFile), { recursive: true });
  fs.writeFileSync(homeRegistryFile, JSON.stringify({ plugins: { 'from-home@loadout': [] } }));
  fs.writeFileSync(configRegistryFile, JSON.stringify({ plugins: { 'from-config-dir@loadout': [] } }));

  assert.equal(registryPath({ CLAUDE_CONFIG_DIR: configDir }), configRegistryFile);
  assert.equal(registryPath({}), homeRegistryFile);

  const fromConfigDir = JSON.parse(fs.readFileSync(registryPath({ CLAUDE_CONFIG_DIR: configDir }), 'utf8'));
  const fromHome = JSON.parse(fs.readFileSync(registryPath({}), 'utf8'));
  assert.deepEqual(Object.keys(fromConfigDir.plugins), ['from-config-dir@loadout']);
  assert.deepEqual(Object.keys(fromHome.plugins), ['from-home@loadout']);
});
