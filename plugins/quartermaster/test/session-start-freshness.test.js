'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  CACHE_MAX_AGE_MS,
  audit,
  boardMappings,
  cachedSourceFreshness,
  createDebouncer,
  emitWarning,
  finding,
  findingText,
  gatewayFreshness,
  gitHead,
  sourceFreshness,
  userActionNotice,
} = require('../hooks/session-start-freshness.js');
const {
  DOCTOR_TIMEOUT_MS,
  GATEWAY_CHECK_TTL_MS,
  MAX_DIAGNOSTIC_LENGTH,
  cachedGatewayCheck,
  gatewayCacheKey,
  gatewayCacheName,
  localGatewayCheck,
  parseGatewayDoctorOutput,
} = require('../lib/gateway-health.js');
const { entryFile, lockFile, readEntry, writeEntry } = require('../lib/probe-cache.js');

const now = Date.parse('2026-07-17T12:00:00Z');

// audit() falls back to os.homedir() when no home is given, so a fixture without one reads the
// developer's own ~/.claude/settings.json and passes or fails by whose machine it runs on.
const absentHome = path.join(os.tmpdir(), `quartermaster-freshness-absent-home-${process.pid}`);

function fixture(overrides = {}) {
  return {
    home: absentHome,
    now,
    registry: {
      plugins: {
        'sidequest@loadout': [{ scope: 'project', projectPath: 'C:/work/one', version: '1.0.0' }],
        'plugin@other-marketplace': [{ scope: 'user', version: '1.0.0' }],
      },
    },
    marketplaces: {
      'loadout': { autoUpdate: true, lastUpdated: new Date(now).toISOString() },
      'other-marketplace': { autoUpdate: true, lastUpdated: new Date(now).toISOString() },
    },
    manifestFor: (name) => ({
      plugins: name === 'loadout'
        ? [{ name: 'sidequest', version: '1.0.0' }]
        : [{ name: 'plugin', version: '1.0.0' }],
    }),
    checkGateway: () => ({ available: true }),
    versions: { node: '22.5.0', claude: '2.1.0' },
    boards: [],
    ...overrides,
  };
}

test('enumerates every board and maps it to its Sidequest project install', () => {
  const result = audit(fixture({
    boards: [
      { name: 'One', path: 'C:/work/one' },
      { name: 'Two', path: 'C:/work/two' },
    ],
  }));

  assert.deepEqual(result.mappings, [
    { name: 'One', path: 'C:/work/one', status: 'installed' },
    { name: 'Two', path: 'C:/work/two', status: 'missing' },
  ]);
  assert.match(findingText(result.problems).join('\n'), /Sidequest board Two has no Sidequest install/);
});

test('maps a Sidequest board through an existing project alias', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-freshness-'));
  const project = path.join(directory, 'project');
  const alias = path.join(directory, 'project-alias');
  fs.mkdirSync(project);
  fs.symlinkSync(project, alias, 'junction');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const result = audit(fixture({
    registry: { plugins: { 'sidequest@loadout': [{ scope: 'project', projectPath: project, version: '1.0.0' }] } },
    boards: [{ name: 'Alias', path: alias }],
  }));

  assert.equal(result.mappings[0].status, 'installed');
});

test('keeps other projects out of the SessionStart health context', () => {
  const result = audit(fixture({
    currentProject: 'C:/work/one/subdirectory',
    boards: [
      { name: 'One', path: 'C:/work/one' },
      { name: 'Two', path: 'C:/work/two' },
    ],
  }));

  assert.deepEqual(result.projectProblems, []);
  assert.match(findingText(result.problems).join('\n'), /Sidequest board Two has no Sidequest install/);
});

test('reports stale Sidequest worktree processes but ignores live worktrees', { skip: process.platform !== 'win32' && 'worktree root derivation uses host path semantics; the feature is win32-gated' }, () => {
  const project = 'C:/work/current';
  const stalePath = 'C:\\sidequest\\worktrees\\current-3e4fa2ae\\agent-stale';
  const livePath = 'C:\\sidequest\\worktrees\\current-3e4fa2ae\\agent-live';
  const result = audit(fixture({
    currentProject: project,
    platform: 'win32',
    sidequestHome: 'C:/sidequest',
    listProcesses: () => [
      { pid: 101, startTime: '2026-08-13T09:00:00Z', command: `node "${stalePath}\\gate.js"` },
      { pid: 102, startTime: '2026-08-13T09:01:00Z', command: `node "${livePath}\\server.js"` },
    ],
    existsSync: (pathname) => pathname !== stalePath,
  }));

  assert.deepEqual(result.staleProcesses, [
    { pid: 101, startTime: '2026-08-13T09:00:00Z', stalePath },
  ]);
});

test('reports freshness problems for the current project', () => {
  const result = audit(fixture({
    currentProject: 'C:/work/one',
    manifestFor: (name) => ({
      plugins: name === 'loadout'
        ? [{ name: 'sidequest', version: '1.1.0' }]
        : [{ name: 'plugin', version: '1.0.0' }],
    }),
  }));

  assert.deepEqual(result.projectProblems, [finding('sidequest@loadout 1.0.0 is behind cached 1.1.0')]);
});
test('reports Loadout freshness while ignoring foreign installs', () => {
  const input = fixture({
    registry: {
      plugins: {
        'sidequest@loadout': [{ scope: 'user', version: '1.0.0' }],
        'missing@other-marketplace': [{ scope: 'user', version: '1.0.0' }],
      },
    },
    manifestFor: (name) => ({
      plugins: name === 'loadout'
        ? [{ name: 'sidequest', version: '1.1.0' }]
        : [{ name: 'different', version: '1.0.0' }],
    }),
  });

  const result = audit(input);
  assert.match(findingText(result.problems).join('\n'), /sidequest@loadout 1.0.0 is behind cached 1.1.0/);
  assert.doesNotMatch(findingText(result.problems).join('\n'), /other-marketplace/);
});

test('ignores stale foreign marketplaces while reporting stale Loadout freshness', () => {
  const result = audit(fixture({
    registry: {
      plugins: {
        'sidequest@loadout': [{ scope: 'user', version: '1.0.0' }],
        'foo@contractify': [{ scope: 'user', version: '1.0.0' }],
      },
    },
    marketplaces: {
      'loadout': { autoUpdate: true, lastUpdated: new Date(now - CACHE_MAX_AGE_MS - 1).toISOString() },
      contractify: { autoUpdate: false, lastUpdated: new Date(now - CACHE_MAX_AGE_MS - 1).toISOString() },
    },
  }));

  const problems = findingText(result.problems).join('\n');
  assert.match(problems, /loadout marketplace cache is stale, installed freshness is unknown/);
  assert.doesNotMatch(problems, /contractify/);
});

test('compares rolling plugins against only their cached source path', () => {
  const calls = [];
  const freshness = sourceFreshness(
    { gitCommitSha: 'installed-sha' },
    { source: './plugins/rolling' },
    { installLocation: 'C:/cache/marketplace' },
    (args) => {
      calls.push(args);
      return { status: 0 };
    },
  );

  assert.equal(freshness, 'fresh');
  assert.deepEqual(calls, [
    ['-C', 'C:/cache/marketplace', 'merge-base', '--is-ancestor', 'installed-sha', 'HEAD'],
    ['-C', 'C:/cache/marketplace', 'diff', '--quiet', 'installed-sha..HEAD', '--', 'plugins/rolling'],
  ]);
});

test('does not call an unrelated cached git history stale', () => {
  const freshness = sourceFreshness(
    { gitCommitSha: 'unrelated-sha' },
    { source: './plugins/rolling' },
    { installLocation: 'C:/cache/marketplace' },
    () => ({ status: 1 }),
  );

  assert.equal(freshness, 'unknown');
});

test('does not flag rolling Loadout plugins that match their cached source', () => {
  const result = audit(fixture({
    registry: {
      plugins: {
        'rolling@loadout': [{ scope: 'user', gitCommitSha: 'installed-sha' }],
      },
    },
    manifestFor: () => ({ plugins: [{ name: 'rolling', source: './plugins/rolling' }] }),
    gitFreshness: () => 'fresh',
  }));

  assert.deepEqual(result.problems, []);
});

test('reports rolling plugin freshness as unknown when local git cannot prove it', () => {
  const result = audit(fixture({
    registry: {
      plugins: {
        'rolling@loadout': [{ scope: 'user', gitCommitSha: 'installed-sha' }],
      },
    },
    manifestFor: () => ({ plugins: [{ name: 'rolling', source: './plugins/rolling' }] }),
    gitFreshness: () => 'unknown',
  }));

  assert.match(findingText(result.problems).join('\n'), /rolling@loadout freshness is unknown/);
});

test('reports stale marketplace caches without claiming remote freshness', () => {
  const result = audit(fixture({
    marketplaces: {
      'loadout': { autoUpdate: true, lastUpdated: new Date(now - CACHE_MAX_AGE_MS - 1).toISOString() },
      'other-marketplace': { autoUpdate: true, lastUpdated: new Date(now).toISOString() },
    },
    manifestFor: (name) => ({ plugins: [{ name: name === 'loadout' ? 'sidequest' : 'plugin', version: '9.0.0' }] }),
  }));

  assert.match(findingText(result.problems).join('\n'), /loadout marketplace cache is stale, installed freshness is unknown/);
  assert.doesNotMatch(findingText(result.problems).join('\n'), /sidequest@loadout.*behind/);
});

// SQ-518: model-gateway 0.57.0 removed claude-code-proxy (SQ-493). A check that still carries proxy fields (a cache
// entry or a proxy-era doctor) raises no proxy finding: no version floor, no missing-version, no proxy-down.
test('SQ-518: proxy fields on a gateway check raise no proxy finding', () => {
  for (const proxyFields of [
    { proxyVersion: '0.1.13', minProxyVersion: '0.1.14' },
    { proxyVersion: undefined },
    { proxyVersion: '0.1.33', proxy: false },
  ]) {
    const result = audit(fixture({
      registry: {
        plugins: {
          'model-gateway@loadout': [{ scope: 'user', version: '1.0.0', installPath: 'C:/gateway' }],
        },
      },
      manifestFor: () => ({ plugins: [{ name: 'model-gateway', version: '1.0.0' }] }),
      checkGateway: () => ({ available: true, auth: true, shim: true, ...proxyFields }),
    }));

    assert.doesNotMatch(findingText(result.problems).join('\n'), /model-gateway/, JSON.stringify(proxyFields));
  }
});

test('stays silent for a healthy fleet', () => {
  const result = audit(fixture());
  assert.deepEqual(result.problems, []);
  assert.equal(emitWarning(result.problems), '');
});

// SQ-46: on multi-account machines CLAUDE_CONFIG_DIR names the real account tree while the
// os.homedir()-derived ~/.claude may resolve to a different account. audit() must read the plugin
// registry and known marketplaces from CLAUDE_CONFIG_DIR, not the home tree. Populate BOTH trees
// with different contents so a resolver that silently fell back to home would be caught reading
// the wrong one; os.homedir() itself is stubbed rather than pointed at the real machine home so
// this never touches (or risks corrupting) a real account's settings.
test('audit reads the plugin registry and known marketplaces from CLAUDE_CONFIG_DIR, not the home tree', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-audit-fake-home-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-audit-config-dir-'));
  const originalHomedir = os.homedir;
  t.after(() => {
    os.homedir = originalHomedir;
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  os.homedir = () => fakeHome;

  // pluginInstances() only picks up `@loadout` ids, so both trees register the marketplace as
  // "loadout" and differ by plugin name and by whether that marketplace is registered at all —
  // that keeps the "wrong tree" case observable even though the marketplace key can't differ.
  fs.mkdirSync(path.join(fakeHome, '.claude', 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: { 'from-home@loadout': [{ scope: 'user', version: '1.0.0' }] },
  }));
  fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: { 'from-config-dir@loadout': [{ scope: 'user', version: '1.0.0' }] },
  }));
  fs.writeFileSync(path.join(fakeHome, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({}));
  fs.writeFileSync(path.join(configDir, 'plugins', 'known_marketplaces.json'), JSON.stringify({
    'loadout': { autoUpdate: true, lastUpdated: new Date(now).toISOString() },
  }));

  const options = fixture({ env: { CLAUDE_CONFIG_DIR: configDir } });
  delete options.home;
  delete options.registry;
  delete options.marketplaces;
  const result = audit(options);

  assert.deepEqual(result.instances.map((instance) => instance.id), ['from-config-dir@loadout']);
  const problems = findingText(result.problems).join('\n');
  assert.doesNotMatch(problems, /loadout marketplace is not registered locally/);
  assert.match(problems, /from-config-dir@loadout freshness is unknown because it is missing from its cached marketplace manifest/);
  assert.doesNotMatch(problems, /from-home@loadout/);
});

test('collapses multiple problems into one actionable warning', () => {
  const message = emitWarning([
    'one', 'two', 'three', 'four', 'five', 'six',
  ].map((text) => finding(text)), createDebouncer(new Set()));

  assert.match(message, /^Loadout local health: /);
  assert.match(message, /\+1 more/);
  assert.match(message, /Run \/update-loadout/);
  assert.equal(message.split('\n').length, 1);
});

test('debounces the same state but reports a changed state', () => {
  const debouncer = createDebouncer(new Set());
  assert.match(emitWarning([finding('stale cache')], debouncer), /stale cache/);
  assert.equal(emitWarning([finding('stale cache')], debouncer), '');
  assert.match(emitWarning([finding('stale cache'), finding('proxy down')], debouncer), /proxy down/);
});

const hookPath = path.join(__dirname, '..', 'hooks', 'session-start-freshness.js');

function seedSidequestBoards(home, boards) {
  const { DatabaseSync } = require('node:sqlite');
  const directory = path.join(home, '.claude', 'sidequest');
  fs.mkdirSync(directory, { recursive: true });
  const database = new DatabaseSync(path.join(directory, 'sidequest.db'));
  database.exec('CREATE TABLE projects (slug TEXT PRIMARY KEY, data TEXT)');
  for (const board of boards) {
    database.prepare('INSERT INTO projects (slug, data) VALUES (?, ?)').run(board.name, JSON.stringify(board));
  }
  database.close();
}

function hookOutput({ registry, manifest, loadedVersion, marketplaces = {}, input = {}, boards = [] }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-freshness-'));
  const cache = path.join(home, 'marketplace');
  const pluginRoot = path.join(home, 'quartermaster');
  try {
    if (boards.length) seedSidequestBoards(home, boards);
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(cache, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), registry);
    fs.writeFileSync(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({
      'loadout': {
        autoUpdate: true,
        lastUpdated: new Date().toISOString(),
        installLocation: cache,
      },
      ...marketplaces,
    }));
    fs.writeFileSync(path.join(cache, '.claude-plugin', 'marketplace.json'), manifest);
    fs.writeFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: loadedVersion }));
    const output = childProcess.execFileSync(process.execPath, [hookPath], {
      encoding: 'utf8',
      // audit() prefers CLAUDE_CONFIG_DIR over the HOME-derived tree (SQ-46). Spreading
      // process.env would otherwise leak this executor's own real CLAUDE_CONFIG_DIR into the
      // subprocess, so it has to be pinned to the fixture tree alongside HOME/USERPROFILE.
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_PLUGIN_ROOT: pluginRoot },
      input: JSON.stringify(input),
      timeout: 10_000,
    });
    return output ? JSON.parse(output) : null;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function hookFixture(plugins, versions) {
  return {
    registry: JSON.stringify({ plugins }),
    manifest: JSON.stringify({
      plugins: Object.entries(versions).map(([name, version]) => ({ name, version })),
    }),
  };
}

test('writes a reload notice to SessionStart hook stdout for the current project', () => {
  const output = hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '0.49.0' }],
    }, { quartermaster: '0.49.0' }),
    loadedVersion: '0.48.0',
    input: { cwd: 'C:/work/current' },
  });

  assert.equal(output.systemMessage, 'Loadout: quartermaster 0.48.0 loaded, 0.49.0 installed — /reload-plugins to pick it up.');
  assert.equal(output.hookSpecificOutput, undefined);
});

test('SQ-1900: a finding the user has to fix reaches the user, not only the model', () => {
  const output = hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '0.49.0' }],
    }, { quartermaster: '0.49.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: 'C:/work/current' },
    boards: [{ name: 'current', path: 'C:/work/current' }],
  });

  assert.equal(
    output.systemMessage,
    'Loadout needs you: Sidequest board current has no Sidequest install — ask me for the Loadout health report.',
  );
  assert.match(output.hookSpecificOutput.additionalContext, /Sidequest board current has no Sidequest install/);
});

test('SQ-1900: a healthy project says nothing to the user at all', () => {
  const output = hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '0.49.0' }],
      'sidequest@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '2.42.0' }],
    }, { quartermaster: '0.49.0', sidequest: '2.42.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: 'C:/work/current' },
    boards: [{ name: 'current', path: 'C:/work/current' }],
  });

  assert.equal(output, null, 'a session start with nothing wrong emits no systemMessage and no context');
});

test('writes cached update availability to SessionStart hook stdout for the current project', () => {
  const output = hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '0.49.0' }],
      'sidequest@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '2.41.0' }],
    }, { quartermaster: '0.50.0', sidequest: '2.42.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: 'C:/work/current' },
  });

  assert.equal(output.systemMessage, 'Loadout update available (cached): quartermaster 0.49.0 → 0.50.0 — /update-loadout, then /reload-plugins.');
});

test('keeps third-party freshness and other projects out of SessionStart output', () => {
  const output = hookOutput({
    registry: JSON.stringify({
      plugins: {
        'plugin@other-marketplace': [{ scope: 'user', version: '1.0.0' }],
      },
    }),
    manifest: JSON.stringify({ plugins: [] }),
    loadedVersion: '0.49.0',
    marketplaces: {
      'other-marketplace': {
        autoUpdate: false,
        lastUpdated: new Date().toISOString(),
      },
    },
    input: { cwd: 'C:/work/current' },
  });

  assert.equal(output, null);
});

test('keeps another project cached update out of every SessionStart output', () => {
  const output = hookOutput({
    ...hookFixture({
      'sidequest@loadout': [{ scope: 'project', projectPath: 'C:/work/other', version: '1.0.0' }],
    }, { sidequest: '1.1.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: 'C:/work/current' },
  });

  assert.equal(output, null);
});

test('keeps another project reload notice out of every SessionStart output', () => {
  const output = hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: 'C:/work/other', version: '0.50.0' }],
    }, { quartermaster: '0.50.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: 'C:/work/current' },
  });

  assert.equal(output, null);
});

test('emits no SessionStart output without a usable current project', () => {
  const output = hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '0.50.0' }],
      'sidequest@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '1.0.0' }],
    }, { quartermaster: '0.50.0', sidequest: '1.1.0' }),
    loadedVersion: '0.49.0',
  });

  assert.equal(output, null);
});

test('writes a project-scoped health warning to SessionStart context', () => {
  const output = hookOutput({
    ...hookFixture({
      'sidequest@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '1.0.0' }],
    }, { sidequest: '1.1.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: 'C:/work/current/subdirectory' },
  });

  assert.equal(output.hookSpecificOutput.additionalContext, 'Loadout project health: sidequest@loadout 1.0.0 is behind cached 1.1.0.');
  assert.equal(output.systemMessage, 'Loadout update available (cached): sidequest 1.0.0 → 1.1.0 — /update-loadout, then /reload-plugins.');
});

test('emits no SessionStart message when every version is current', () => {
  const output = hookOutput({
    ...hookFixture({ 'quartermaster@loadout': [{ scope: 'user', version: '0.49.0' }] }, { quartermaster: '0.49.0' }),
    loadedVersion: '0.49.0',
  });

  assert.equal(output, null);
});

test('fails open without a SessionStart message for malformed local state', () => {
  const output = hookOutput({
    registry: '{malformed',
    manifest: '{malformed',
    loadedVersion: '0.49.0',
  });

  assert.equal(output, null);
});

test('limits update notices to one plugin', () => {
  const output = hookOutput({
    ...hookFixture({
      'alpha@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '1.0.0' }],
      'beta@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '1.0.0' }],
      'gamma@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '1.0.0' }],
      'omega@loadout': [{ scope: 'project', projectPath: 'C:/work/current', version: '1.0.0' }],
    }, { alpha: '1.1.0', beta: '1.1.0', gamma: '1.1.0', omega: '1.1.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: 'C:/work/current' },
  });

  assert.equal(output.systemMessage, 'Loadout update available (cached): alpha 1.0.0 → 1.1.0 — /update-loadout, then /reload-plugins.');
});

test('hooks.json registers the freshness hooks and nothing observability owns', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  const commandsFor = (event) => (hooks[event] || []).flatMap((group) => group.hooks.map((h) => h.command)).join(' ');
  // SQ-480: the freshness, billing-path and marketplace-cache handlers run inside the one SessionStart entrypoint.
  assert.ok(commandsFor('SessionStart').includes('session-start.js'));
  const entrypoint = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'session-start.js'), 'utf8');
  for (const handler of ['session-start-freshness.js', 'billing-path-check.js', 'marketplace-freshness-cache.js']) {
    assert.ok(entrypoint.includes(`require('./${handler}')`), `session-start.js runs ${handler}`);
  }
  assert.ok(commandsFor('UserPromptSubmit').includes('user-prompt-freshness.js'));
  const all = Object.keys(hooks).map(commandsFor).join(' ');
  assert.ok(!all.includes('observability'), 'observability hooks belong to the observability plugin');
  assert.ok(!all.includes('request-body-preflight'), 'the request-body preflight belongs to the observability plugin');
});

// A model-gateway 0.57.0 doctor report, shaped line for line on lib/commands.js doctor() and statusReport(): no
// claude-code-proxy, no `version:` or `codex auth:` line; the Codex login is the `codex account:`/`codex login:` pair,
// and the opt-in `copilot:` line is present.
const DOCTOR_0_57_HEALTHY = [
  'codex account: pinned to someone@example.com, Codex home /home/user/.poindexter/codex',
  'codex login: /home/user/.poindexter/codex/auth.json is the pinned identity (someone@example.com)',
  'grok auth: present (0.2.112)',
  'copilot: someone (individual), 12 models',
  "codex backend: ChatGPT Codex backend with this tree's pinned login",
  'models advertised to Claude Code: 19',
  'shim (model router) on :18764: running (serving 0.57.0)',
  'Codex readiness: ready',
  'serving shim version: 0.57.0',
  'catalog: 19 models at /home/user/.claude/model-gateway/catalog.json (writtenBy: model-gateway 0.57.0)',
  'wiring: effective project settings.local.json (/work/.claude/settings.local.json) [model-gateway]',
].join('\n');

function gatewayAudit(check) {
  return audit(fixture({
    registry: {
      plugins: {
        'model-gateway@loadout': [{ scope: 'user', version: '1.0.0', installPath: 'C:/gateway' }],
      },
    },
    manifestFor: () => ({ plugins: [{ name: 'model-gateway', version: '1.0.0' }] }),
    checkGateway: () => check,
  }));
}

test('SQ-518: parses a model-gateway 0.57.0 doctor report, which has no proxy lines, as healthy', () => {
  assert.deepEqual(parseGatewayDoctorOutput(DOCTOR_0_57_HEALTHY), { available: true, auth: true, shim: true });
});

test('SQ-518: a model-gateway 0.57.0 doctor report produces no gateway findings from the audit', () => {
  const result = gatewayAudit(parseGatewayDoctorOutput(DOCTOR_0_57_HEALTHY));
  assert.deepEqual(findingText(result.problems).filter((text) => /model-gateway/.test(text)), []);
});

test('SQ-518: the copilot line is tolerated whatever it says, and Copilot is not required', () => {
  const withoutCopilot = DOCTOR_0_57_HEALTHY.split('\n').filter((line) => !line.startsWith('copilot:')).join('\n');
  for (const output of [
    withoutCopilot,
    DOCTOR_0_57_HEALTHY.replace(/^copilot: .*$/m, 'copilot: not logged in'),
    DOCTOR_0_57_HEALTHY.replace(/^copilot: .*$/m, 'copilot: unavailable (ECONNREFUSED): fetch failed'),
  ]) {
    assert.deepEqual(parseGatewayDoctorOutput(output), { available: true, auth: true, shim: true });
    assert.deepEqual(findingText(gatewayAudit(parseGatewayDoctorOutput(output)).problems).filter((text) => /model-gateway/.test(text)), []);
  }
});

test('SQ-518: an unpinned or refused Codex login is reported as not authenticated', () => {
  const unpinned = DOCTOR_0_57_HEALTHY
    .replace(/^codex account: .*$/m, 'codex account: NOT PINNED: this tree has no pinned Codex account\ncodex account: pin this tree with `model-gateway codex-account set --codex-home <dir>`')
    .replace(/^codex login: .*$\n/m, '');
  const refused = DOCTOR_0_57_HEALTHY
    .replace(/^codex login: .*$/m, 'codex login: REFUSED (identity-mismatch): the login is a different account than the pinned someone@example.com');

  for (const output of [unpinned, refused]) {
    assert.equal(parseGatewayDoctorOutput(output).auth, false);
    assert.ok(findingText(gatewayAudit(parseGatewayDoctorOutput(output)).problems).includes('model-gateway is not authenticated'));
  }
});

test('SQ-518: a doctor report with no Codex login line at all is not called unauthenticated', () => {
  const output = DOCTOR_0_57_HEALTHY.split('\n').filter((line) => !/^codex (account|login):/.test(line)).join('\n');
  assert.deepEqual(parseGatewayDoctorOutput(output), { available: true, shim: true });
  assert.deepEqual(findingText(gatewayAudit(parseGatewayDoctorOutput(output)).problems).filter((text) => /model-gateway/.test(text)), []);
});

test('SQ-518: a down router is still a finding', () => {
  const down = DOCTOR_0_57_HEALTHY.replace(/^shim \(model router\).*$/m, 'shim (model router) on :18764: DOWN');
  assert.equal(parseGatewayDoctorOutput(down).shim, false);
  assert.ok(findingText(gatewayAudit(parseGatewayDoctorOutput(down)).problems).includes('model-gateway router is down'));
});

test('SQ-518: a proxy-era doctor report (before 0.57.0) is still read, and its proxy lines decide nothing', () => {
  const healthy = [
    'binary: C:/Users/user/.claude/model-gateway/bin/claude-code-proxy.exe',
    'version: claude-code-proxy 0.1.33',
    'codex auth: authenticated',
    'grok auth: present (0.2.112)',
    'proxy (claude-code-proxy) on :18765: answering /v1/models',
    'models advertised to Claude Code: 19',
    'shim (model router) on :18764: running (serving 0.48.6)',
    'serving shim version: 0.48.6',
  ].join('\n');
  assert.deepEqual(parseGatewayDoctorOutput(healthy), { available: true, auth: true, shim: true });
  assert.deepEqual(findingText(gatewayAudit(parseGatewayDoctorOutput(healthy)).problems).filter((text) => /model-gateway/.test(text)), []);

  // A proxy-era direct-backend tree printed no proxy lines at all; a DOWN or unversioned proxy is not judged either.
  for (const output of [
    healthy.split('\n').filter((line) => !/claude-code-proxy/.test(line)).join('\n'),
    healthy.replace('answering /v1/models', 'DOWN').replace('version: claude-code-proxy 0.1.33', 'version: '),
  ]) {
    assert.deepEqual(findingText(gatewayAudit(parseGatewayDoctorOutput(output)).problems).filter((text) => /model-gateway/.test(text)), []);
  }

  const down = [
    'version: claude-code-proxy 0.1.33',
    'codex auth: MISSING',
    'proxy (claude-code-proxy) on :18765: DOWN',
    'shim (model router) on :18764: DOWN',
  ].join('\n');
  const parsed = parseGatewayDoctorOutput(down);
  assert.equal(parsed.auth, false);
  assert.equal(parsed.shim, false);
  assert.equal('proxy' in parsed, false);
  assert.equal('proxyVersion' in parsed, false);
});

test('preserves gateway checker failure causes with bounded diagnostics', () => {
  const gateway = { installPath: 'C:/gateway' };
  const healthyDoctor = DOCTOR_0_57_HEALTHY;
  const check = (result) => localGatewayCheck(gateway, {
    existsSync: () => true,
    runDoctor: () => result,
  });

  assert.deepEqual(localGatewayCheck(gateway, { existsSync: () => false }), {
    available: false,
    state: 'missing-checker',
    diagnostic: 'checker script is missing',
  });
  assert.deepEqual(check({ error: { code: 'ETIMEDOUT' } }), {
    available: false,
    state: 'timeout',
    diagnostic: `timed out after ${DOCTOR_TIMEOUT_MS / 1000}s`,
  });
  assert.deepEqual(check({ error: { code: 'ENOENT' } }), {
    available: false,
    state: 'spawn-error',
    diagnostic: 'could not start (ENOENT)',
  });
  assert.deepEqual(check({ status: 0, stdout: '', stderr: '' }), {
    available: false,
    state: 'empty-output',
    diagnostic: 'returned no diagnostic output',
  });
  assert.deepEqual(check({ status: 0, stdout: healthyDoctor }), {
    available: true,
    state: 'healthy',
    auth: true,
    shim: true,
  });

  const nonzero = check({ status: 1, stdout: `model-gateway: ERROR: wiring is not configured ${'x'.repeat(MAX_DIAGNOSTIC_LENGTH * 2)}` });
  assert.equal(nonzero.available, false);
  assert.equal(nonzero.state, 'doctor-exit');
  assert.match(nonzero.diagnostic, /^exited with status 1: model-gateway: ERROR: wiring is not configured/);
  assert.ok(nonzero.diagnostic.length <= `exited with status 1: `.length + MAX_DIAGNOSTIC_LENGTH);

  const problems = gatewayFreshness([{ id: 'model-gateway@loadout', ...gateway }], () => nonzero);
  assert.match(findingText(problems).join('\n'), /model-gateway doctor exited with status 1: model-gateway: ERROR: wiring is not configured/);
  assert.match(userActionNotice(problems), /model-gateway doctor exited with status 1: model-gateway: ERROR: wiring is not configured/);
  assert.doesNotMatch(findingText(problems).join('\n'), /local health check is unavailable/);

  // An unpinned tree makes doctor exit nonzero; the diagnostic names the pin, not the first line it happened to print.
  const unpinned = check({ status: 1, stdout: 'codex account: NOT PINNED: this tree has no pinned Codex account\ngrok auth: present (0.2.112)' });
  assert.match(unpinned.diagnostic, /^exited with status 1: codex account: NOT PINNED/);
  const refused = check({ status: 1, stdout: 'codex account: pinned to someone@example.com, Codex home /h\ncodex login: REFUSED (identity-mismatch): different account' });
  assert.match(refused.diagnostic, /^exited with status 1: codex login: REFUSED/);
});

// The phrasings parseGatewayDoctorOutput reads, pinned against the model-gateway source this checkout ships. A
// rewording there fails here, loudly, instead of every session start going quiet or raising a false alarm.
test('the doctor phrasings the audit parses still exist in model-gateway', () => {
  const commandsSource = fs.readFileSync(
    path.join(__dirname, '..', '..', 'model-gateway', 'lib', 'commands.js'),
    'utf8',
  );
  assert.match(commandsSource, /`shim \(model router\) on :\$\{SHIM_PORT\}: \$\{checks\.shimRunning \? `running/,
    'model-gateway reworded the healthy shim line; update parseGatewayDoctorOutput in lib/gateway-health.js');
  assert.match(commandsSource, /`codex login: \$\{[^\n]*\} is the pinned identity \(/,
    'model-gateway reworded the healthy codex login line; update CODEX_LOGIN_OK in lib/gateway-health.js');
  assert.match(commandsSource, /`codex account: NOT PINNED: /,
    'model-gateway reworded the unpinned codex account line; update CODEX_LOGIN_REFUSED in lib/gateway-health.js');
  assert.match(commandsSource, /`codex login: REFUSED \(/,
    'model-gateway reworded the refused codex login line; update CODEX_LOGIN_REFUSED in lib/gateway-health.js');
  // The fixture above is only evidence if it matches what doctor prints today.
  assert.match(commandsSource, /`codex account: pinned to \$\{pin\.email\}, Codex home \$\{pin\.codexHome\}`/,
    'model-gateway reworded the pinned codex account line; update DOCTOR_0_57_HEALTHY in this file');
  assert.match(commandsSource, /return `copilot: \$\{pin\.githubLogin\} \(\$\{seat\}\), \$\{count\} models/,
    'model-gateway reworded the copilot line; update DOCTOR_0_57_HEALTHY in this file');
  assert.doesNotMatch(commandsSource, /`codex auth: /,
    'model-gateway prints a codex auth line again; decide whether parseGatewayDoctorOutput should read it');
});

// A real directory, because the detector reads the filesystem: an injected existsSync would also decide the
// stale-worktree sweep, and the fake project paths every other test uses are exactly what keeps this quiet there.
function mappedProject(t, { withMap = true } = {}) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-mapped-project-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  if (withMap) fs.mkdirSync(path.join(project, '.claude', '.codebase-info'), { recursive: true });
  return project;
}

test('SQ-2209: a codebase map with no codebase-mapper install reaches the user', (t) => {
  const project = mappedProject(t);
  const output = hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: project, version: '0.49.0' }],
    }, { quartermaster: '0.49.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: project },
  });

  assert.match(output.systemMessage, /this project has a codebase map but no codebase-mapper install/);
  assert.match(output.hookSpecificOutput.additionalContext, /nothing maintains it/);
});

test('SQ-2209: a user-scope codebase-mapper is named as such, and a project install says nothing', (t) => {
  const project = mappedProject(t);
  const fixture = (instances) => hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: project, version: '0.49.0' }],
      'codebase-mapper@loadout': instances,
    }, { quartermaster: '0.49.0', 'codebase-mapper': '2.15.5' }),
    loadedVersion: '0.49.0',
    input: { cwd: project },
  });

  assert.match(
    fixture([{ scope: 'user', version: '2.15.5' }]).systemMessage,
    /no project\/local codebase-mapper install/,
  );
  assert.equal(fixture([{ scope: 'project', projectPath: project, version: '2.15.5' }]), null);
});

function enablePlugins(directory, file, enabledPlugins) {
  fs.mkdirSync(path.join(directory, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(directory, '.claude', file), JSON.stringify({ enabledPlugins }));
}

test('SQ-2237: project settings without a codebase-mapper install report a dead flag', (t) => {
  const project = mappedProject(t);
  enablePlugins(project, 'settings.json', { 'codebase-mapper@loadout': true });
  const output = (mapperInstances = []) => hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: project, version: '0.49.0' }],
      'codebase-mapper@loadout': mapperInstances,
    }, { quartermaster: '0.49.0', 'codebase-mapper': '2.15.5' }),
    loadedVersion: '0.49.0',
    input: { cwd: project },
  });

  assert.match(output().systemMessage, /codebase-mapper enabled in .claude\/settings.json but no matching project install/);
  assert.match(output().hookSpecificOutput.additionalContext, /hooks are not running/);
  assert.match(output().hookSpecificOutput.additionalContext, /install codebase-mapper at project scope or remove the dead enabledPlugins entry/);
  assert.equal(output([{ scope: 'project', projectPath: project, version: '2.15.5' }]), null);

  enablePlugins(project, 'settings.local.json', { 'codebase-mapper@loadout': false });
  assert.match(output().systemMessage, /this project has a codebase map but no codebase-mapper install/);
  assert.doesNotMatch(output().systemMessage, /hooks are not running/);
});

test('SQ-2237: user settings without a user codebase-mapper install report a dead flag', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-settings-home-'));
  const project = mappedProject(t);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  enablePlugins(home, 'settings.json', { 'codebase-mapper@loadout': true });
  const result = (mapperInstances) => audit(fixture({
    home,
    currentProject: project,
    registry: { plugins: { 'codebase-mapper@loadout': mapperInstances } },
  }));

  assert.match(findingText(result([]).projectProblems).join('\n'), /enabled in ~\/\.claude\/settings.json but no matching user install/);
  assert.match(findingText(result([]).projectProblems).join('\n'), /hooks are not running/);
  assert.doesNotMatch(findingText(result([{ scope: 'user', version: '2.15.5' }]).projectProblems).join('\n'), /hooks are not running/);
  assert.match(findingText(result([{ scope: 'user', version: '2.15.5' }]).projectProblems).join('\n'), /no project\/local codebase-mapper install/);
});

test('SQ-2211: a Loadout marketplace declaration with auto-update on is not reported as off', (t) => {
  const project = mappedProject(t, { withMap: false });
  const output = () => hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: project, version: '0.49.0' }],
    }, { quartermaster: '0.49.0' }),
    marketplaces: { 'loadout': { lastUpdated: new Date().toISOString() } },
    loadedVersion: '0.49.0',
    input: { cwd: project },
  });

  assert.match(output().systemMessage, /loadout auto-update is off/);

  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({
    extraKnownMarketplaces: { 'loadout': { autoUpdate: true } },
  }));
  // A later layer that names the marketplace without a flag must not read as a disable.
  fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({
    extraKnownMarketplaces: { 'loadout': { source: { source: 'github', repo: 'poindexter12/loadout' } } },
  }));
  assert.doesNotMatch(output().systemMessage, /loadout auto-update is off/);
});

test('SQ-2237: settings-only Sidequest enablement reports a board dead flag', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-settings-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-settings-board-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  enablePlugins(project, 'settings.local.json', { 'sidequest@loadout': true });

  const board = { name: 'current', path: project };
  const enabledWithoutInstall = boardMappings([board], [], home);
  assert.equal(enabledWithoutInstall.mappings[0].status, 'missing');
  assert.match(findingText(enabledWithoutInstall.problems).join('\n'), /Sidequest enabled in .claude\/settings.local.json but no matching project install/);
  assert.match(findingText(enabledWithoutInstall.problems).join('\n'), /hooks are not running/);
  assert.match(findingText(enabledWithoutInstall.problems).join('\n'), /install Sidequest at project scope or remove the dead enabledPlugins entry/);

  const enabledAndInstalled = boardMappings([board], [{ id: 'sidequest@loadout', scope: 'project', projectPath: project }], home);
  assert.deepEqual(enabledAndInstalled.problems, []);
  assert.equal(enabledAndInstalled.mappings[0].status, 'installed');

  enablePlugins(home, 'settings.json', { 'sidequest@loadout': true });
  const otherBoard = { name: 'other', path: path.join(home, 'board-without-settings') };
  const userEnabledWithoutInstall = boardMappings([otherBoard], [], home);
  assert.match(findingText(userEnabledWithoutInstall.problems).join('\n'), /enabled in ~\/\.claude\/settings.json but no matching user install/);
  assert.match(findingText(userEnabledWithoutInstall.problems).join('\n'), /hooks are not running/);

  const userEnabledAndInstalled = boardMappings([otherBoard], [{ id: 'sidequest@loadout', scope: 'user' }], home);
  assert.equal(userEnabledAndInstalled.mappings[0].status, 'user-only');
  assert.deepEqual(findingText(userEnabledAndInstalled.problems), ['Sidequest board other has no project/local Sidequest install']);
});

test('SQ-2449: archived Sidequest boards are excluded from audit findings', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-archived-board-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const liveBoard = { name: 'live', path: path.join(home, 'live-board') };
  const archivedBoard = {
    name: 'archived',
    path: path.join(home, 'archived-board'),
    archivedAt: '2026-08-31T00:00:00.000Z',
  };
  seedSidequestBoards(home, [liveBoard, archivedBoard]);

  const options = fixture({ home });
  delete options.boards;
  const result = audit(options);
  const problems = findingText(result.problems).join('\n');

  assert.deepEqual(result.mappings, [{ name: liveBoard.name, path: liveBoard.path, status: 'missing' }]);
  assert.match(problems, /Sidequest board live has no Sidequest install/);
  assert.doesNotMatch(problems, /archived/);
});

// SQ-472: every `model-gateway.js doctor` spawn costs 1-2s of live HTTP probes under a 3s timeout, and the
// SessionStart hook ran it twice: once for the global half of audit(), which only the loadout-doctor skill reads,
// and again for the current project's half. A project-scope gateway installed at projectPath=$HOME covers every
// cwd, so both runs hit the same install and the hook blew its 7s budget. The fake doctor below appends one line
// per spawn, naming which install it ran for, so the count is the real number of processes the hook started.
const HEALTHY_DOCTOR = DOCTOR_0_57_HEALTHY;

function fakeGatewayInstall(root, label, log) {
  const installPath = path.join(root, label);
  fs.mkdirSync(path.join(installPath, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(installPath, 'bin', 'model-gateway.js'), [
    "'use strict';",
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${label}\n`)});`,
    `process.stdout.write(${JSON.stringify(`${HEALTHY_DOCTOR}\n`)});`,
  ].join('\n'));
  return installPath;
}

function hookDoctorSpawns(t, installsFor, runs = 1) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-doctor-spawns-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const log = path.join(home, 'doctor-spawns.log');
  const plugins = path.join(home, '.claude', 'plugins');
  fs.mkdirSync(plugins, { recursive: true });
  const installs = installsFor({ home, install: (label) => fakeGatewayInstall(home, label, log) });
  fs.writeFileSync(path.join(plugins, 'installed_plugins.json'), JSON.stringify({ plugins: { 'model-gateway@loadout': installs } }));
  fs.writeFileSync(path.join(plugins, 'known_marketplaces.json'), '{}');
  for (let run = 0; run < runs; run += 1) {
    childProcess.execFileSync(process.execPath, [hookPath], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_PLUGIN_ROOT: '' },
      input: JSON.stringify({ cwd: home }),
      timeout: 20_000,
    });
  }
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
}

test('SQ-472: the SessionStart hook spawns doctor once when the global and project gateway installs are the same', (t) => {
  const spawns = hookDoctorSpawns(t, ({ home, install }) => [
    { scope: 'project', projectPath: home, installPath: install('shared'), version: '1.0.0' },
  ]);

  assert.deepEqual(spawns, ['shared']);
});

test('SQ-472: the SessionStart hook spawns doctor only for the project gateway when a separate user install exists', (t) => {
  const spawns = hookDoctorSpawns(t, ({ home, install }) => [
    { scope: 'user', installPath: install('user'), version: '1.0.0' },
    { scope: 'project', projectPath: home, installPath: install('project'), version: '1.0.0' },
  ]);

  assert.deepEqual(spawns, ['project']);
});

test('SQ-472: the SessionStart hook spawns no doctor when the gateway install does not cover the current project', (t) => {
  const spawns = hookDoctorSpawns(t, ({ install }) => [
    { scope: 'user', installPath: install('user'), version: '1.0.0' },
  ]);

  assert.deepEqual(spawns, []);
});

test('SQ-472: the full audit checks a gateway install shared by the global and project scopes once and reports it in both', () => {
  const checked = [];
  const result = audit(fixture({
    currentProject: 'C:/work/one/sub',
    registry: { plugins: { 'model-gateway@loadout': [{ scope: 'project', projectPath: 'C:/work/one', installPath: 'C:/gw', version: '1.0.0' }] } },
    checkGateway: (gateway) => {
      checked.push(gateway.installPath);
      return { available: true, auth: false, shim: true };
    },
  }));

  assert.deepEqual(checked, ['C:/gw']);
  assert.ok(findingText(result.problems).includes('model-gateway is not authenticated'));
  assert.ok(findingText(result.projectProblems).includes('model-gateway is not authenticated'));
});

test('SQ-472: the full audit still checks distinct global and project gateway installs separately', () => {
  const checked = [];
  const result = audit(fixture({
    currentProject: 'C:/work/one',
    registry: {
      plugins: {
        'model-gateway@loadout': [
          { scope: 'user', installPath: 'C:/gw-user', version: '1.0.0' },
          { scope: 'project', projectPath: 'C:/work/one', installPath: 'C:/gw-project', version: '1.0.0' },
        ],
      },
    },
    manifestFor: () => ({ plugins: [{ name: 'model-gateway', version: '1.0.0' }] }),
    checkGateway: (gateway) => {
      checked.push(gateway.installPath);
      return gateway.installPath === 'C:/gw-user'
        ? { available: true, auth: false, shim: true }
        : { available: true, auth: true, shim: false };
    },
  }));

  assert.deepEqual(checked, ['C:/gw-user', 'C:/gw-project']);
  assert.deepEqual(findingText(result.problems), ['model-gateway is not authenticated']);
  assert.deepEqual(findingText(result.projectProblems), ['model-gateway router is down']);
});

test('SQ-472: hook-mode audit computes only the project half', () => {
  let versionsRead = false;
  const checked = [];
  const options = fixture({
    currentProject: 'C:/work/one',
    projectOnly: true,
    registry: {
      plugins: {
        'sidequest@loadout': [{ scope: 'user', version: '1.0.0' }],
        'model-gateway@loadout': [
          { scope: 'user', installPath: 'C:/gw-user', version: '1.0.0' },
          { scope: 'project', projectPath: 'C:/work/one', installPath: 'C:/gw-project', version: '1.0.0' },
        ],
      },
    },
    manifestFor: () => ({ plugins: [{ name: 'sidequest', version: '1.1.0' }] }),
    checkGateway: (gateway) => {
      checked.push(gateway.installPath);
      return { available: true, auth: true, shim: true };
    },
    boards: [{ name: 'Elsewhere', path: 'C:/work/two' }],
  });
  Object.defineProperty(options, 'versions', { get() { versionsRead = true; return { node: '22.5.0', claude: '2.1.0' }; } });
  const result = audit(options);

  assert.deepEqual(checked, ['C:/gw-project']);
  assert.equal(versionsRead, false);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.mappings, []);
  assert.deepEqual(result.updates, []);
  assert.equal(result.projectInstances.length, 1);
});

test('SQ-2209: a project without a codebase map is not asked to install a mapper', (t) => {
  const project = mappedProject(t, { withMap: false });

  assert.equal(hookOutput({
    ...hookFixture({
      'quartermaster@loadout': [{ scope: 'project', projectPath: project, version: '0.49.0' }],
    }, { quartermaster: '0.49.0' }),
    loadedVersion: '0.49.0',
    input: { cwd: project },
  }), null);
});

// SQ-481: the SessionStart hook reads its doctor and git probes through the probe cache. A fresh entry spawns
// nothing, a stale entry is served while one detached child refreshes it, and a changed key runs live.
function probeCacheDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-probe-cache-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function gatewayCacheFixture(t) {
  const directory = probeCacheDirectory(t);
  const installPath = path.join(directory, 'install');
  fs.mkdirSync(path.join(installPath, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(installPath, 'bin', 'model-gateway.js'), '');
  const checks = [];
  const spawned = [];
  const healthy = { state: 'healthy', available: true, auth: true, shim: true };
  return {
    directory: path.join(directory, 'cache'),
    gateway: { installPath, version: '1.0.0' },
    checks,
    spawned,
    healthy,
    options(overrides = {}) {
      return {
        directory: path.join(directory, 'cache'),
        check: (gateway) => { checks.push(gateway.installPath); return healthy; },
        spawn: (command, args, spawnOptions) => { spawned.push({ command, args, spawnOptions }); return { unref() {} }; },
        ...overrides,
      };
    },
  };
}

test('SQ-481: the SessionStart hook spawns no doctor on a warm start', (t) => {
  const spawns = hookDoctorSpawns(t, ({ home, install }) => [
    { scope: 'project', projectPath: home, installPath: install('shared'), version: '1.0.0' },
  ], 2);

  assert.deepEqual(spawns, ['shared'], 'the cold start runs doctor once and the warm start runs none');
});

test('SQ-481: a fresh gateway cache hit spawns nothing', (t) => {
  const cache = gatewayCacheFixture(t);
  assert.deepEqual(cachedGatewayCheck(cache.gateway, cache.options()), cache.healthy);
  assert.equal(cache.checks.length, 1, 'the cold start runs doctor live');

  assert.deepEqual(cachedGatewayCheck(cache.gateway, cache.options()), cache.healthy);
  assert.equal(cache.checks.length, 1, 'the warm start must not run doctor');
  assert.deepEqual(cache.spawned, [], 'the warm start must not schedule a refresh');
});

// SQ-518: the proxy-era parser read model-gateway 0.57.0's doctor as `auth: false`, and its entry is keyed only on
// the gateway install. A fresh entry under that old key must not be served as an unauthenticated gateway.
test('SQ-518: a fresh gateway entry written by the proxy-era parser is a miss and runs doctor live', (t) => {
  const cache = gatewayCacheFixture(t);
  const name = gatewayCacheName(cache.gateway);
  const legacyKey = JSON.stringify([path.resolve(cache.gateway.installPath), cache.gateway.version]);
  assert.notEqual(gatewayCacheKey(cache.gateway), legacyKey);
  writeEntry(cache.directory, name, legacyKey, { state: 'healthy', available: true, auth: false, proxy: false, shim: true }, Date.now());

  assert.deepEqual(cachedGatewayCheck(cache.gateway, cache.options()), cache.healthy);
  assert.equal(cache.checks.length, 1, 'the old entry must not be served');
});

test('SQ-481: a stale gateway entry is served at once and schedules exactly one detached refresh', (t) => {
  const cache = gatewayCacheFixture(t);
  const now = Date.now();
  const cached = { ...cache.healthy, auth: false };
  writeEntry(cache.directory, gatewayCacheName(cache.gateway), gatewayCacheKey(cache.gateway), cached, now - GATEWAY_CHECK_TTL_MS - 1);

  assert.deepEqual(cachedGatewayCheck(cache.gateway, cache.options({ now })), cached);
  assert.equal(cache.checks.length, 0, 'a stale hit must not block on doctor');
  assert.equal(cache.spawned.length, 1);
  const [refresh] = cache.spawned;
  assert.equal(refresh.command, process.execPath);
  assert.match(refresh.args[0], /probe-cache\.js$/);
  assert.deepEqual(
    { detached: refresh.spawnOptions.detached, stdio: refresh.spawnOptions.stdio },
    { detached: true, stdio: 'ignore' },
  );

  assert.deepEqual(cachedGatewayCheck(cache.gateway, cache.options({ now })), cached);
  assert.equal(cache.spawned.length, 1, 'single-flight: the lock holds off a second refresh');
});

test('SQ-481: a failed doctor answer is never fresh, so it is served and refreshed rather than pinned', (t) => {
  const cache = gatewayCacheFixture(t);
  const failed = { available: false, state: 'timeout', diagnostic: 'timed out after 3s' };
  const options = cache.options({ check: (gateway) => { cache.checks.push(gateway.installPath); return failed; } });
  assert.deepEqual(cachedGatewayCheck(cache.gateway, options), failed);
  assert.deepEqual(cachedGatewayCheck(cache.gateway, options), failed);
  assert.equal(cache.checks.length, 1);
  assert.equal(cache.spawned.length, 1);
});

test('SQ-481: a doctor that answered "broken" is cached like a healthy answer, so a broken install stops re-running it', (t) => {
  const cache = gatewayCacheFixture(t);
  const broken = { available: false, state: 'doctor-exit', diagnostic: 'exited with status 1: binary: MISSING (run setup)' };
  const options = cache.options({ check: (gateway) => { cache.checks.push(gateway.installPath); return broken; } });
  assert.deepEqual(cachedGatewayCheck(cache.gateway, options), broken);
  assert.deepEqual(cachedGatewayCheck(cache.gateway, options), broken);
  assert.equal(cache.checks.length, 1);
  assert.deepEqual(cache.spawned, [], 'a fresh broken answer schedules no refresh');
});

test('SQ-481: a new gateway install version is a miss and runs doctor live', (t) => {
  const cache = gatewayCacheFixture(t);
  cachedGatewayCheck(cache.gateway, cache.options());
  cachedGatewayCheck({ ...cache.gateway, version: '1.1.0' }, cache.options());
  assert.equal(cache.checks.length, 2);
  assert.deepEqual(cache.spawned, []);
});

test('SQ-481: a missing gateway checker is decided live and never cached', (t) => {
  const cache = gatewayCacheFixture(t);
  fs.rmSync(path.join(cache.gateway.installPath, 'bin', 'model-gateway.js'));
  const result = cachedGatewayCheck(cache.gateway, cache.options({ check: localGatewayCheck }));
  assert.equal(result.state, 'missing-checker');
  assert.equal(fs.existsSync(entryFile(cache.directory, gatewayCacheName(cache.gateway))), false);
});

test('SQ-481: the detached refresh child runs doctor, rewrites the entry, and releases its lock', async (t) => {
  const cache = gatewayCacheFixture(t);
  const log = path.join(cache.directory, '..', 'doctor.log');
  const installPath = fakeGatewayInstall(path.join(cache.directory, '..'), 'real', log);
  const gateway = { installPath, version: '1.0.0' };
  const name = gatewayCacheName(gateway);
  writeEntry(cache.directory, name, gatewayCacheKey(gateway), { state: 'timeout', available: false }, Date.now() - 1);

  const served = cachedGatewayCheck(gateway, { directory: cache.directory });
  assert.equal(served.state, 'timeout', 'the stale answer is what this start sees');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && (readEntry(cache.directory, name)?.value?.state !== 'healthy' || fs.existsSync(lockFile(cache.directory, name)))) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(readEntry(cache.directory, name)?.value?.state, 'healthy');
  assert.deepEqual(readEntry(cache.directory, name)?.value, { state: 'healthy', available: true, auth: true, shim: true });
  assert.equal(fs.existsSync(lockFile(cache.directory, name)), false);
  assert.deepEqual(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean), ['real']);
});

function fakeCheckout(t, { packed = false } = {}) {
  const repository = probeCacheDirectory(t);
  const head = 'a'.repeat(40);
  fs.mkdirSync(path.join(repository, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  if (packed) fs.writeFileSync(path.join(repository, '.git', 'packed-refs'), `# pack-refs with: peeled\n${head} refs/heads/main\n`);
  else fs.writeFileSync(path.join(repository, '.git', 'refs', 'heads', 'main'), `${head}\n`);
  return { repository, head, move(sha) { fs.writeFileSync(path.join(repository, '.git', 'refs', 'heads', 'main'), `${sha}\n`); } };
}

test('SQ-481: gitHead resolves loose, packed, and detached HEADs from files and refuses the rest', (t) => {
  assert.equal(gitHead(fakeCheckout(t).repository), 'a'.repeat(40));
  assert.equal(gitHead(fakeCheckout(t, { packed: true }).repository), 'a'.repeat(40));
  const detached = fakeCheckout(t);
  fs.writeFileSync(path.join(detached.repository, '.git', 'HEAD'), `${'b'.repeat(40)}\n`);
  assert.equal(gitHead(detached.repository), 'b'.repeat(40));
  const unborn = fakeCheckout(t);
  fs.rmSync(path.join(unborn.repository, '.git', 'refs', 'heads', 'main'));
  assert.equal(gitHead(unborn.repository), null);
  assert.equal(gitHead(path.join(unborn.repository, 'missing')), null);
});

test('SQ-481: git freshness is cached per installed commit and checkout HEAD', (t) => {
  const checkout = fakeCheckout(t);
  const directory = path.join(probeCacheDirectory(t), 'cache');
  const calls = [];
  const runGit = (args) => { calls.push(args[2]); return { status: args[2] === 'merge-base' ? 0 : 1 }; };
  const instance = { id: 'plugin@market', gitCommitSha: 'c'.repeat(40) };
  const plugin = { name: 'plugin', source: './plugins/plugin' };
  const entry = { installLocation: checkout.repository };

  assert.equal(cachedSourceFreshness(instance, plugin, entry, { directory, runGit }), 'behind');
  assert.equal(calls.length, 2, 'the cold start runs both git probes');
  assert.equal(cachedSourceFreshness(instance, plugin, entry, { directory, runGit }), 'behind');
  assert.equal(calls.length, 2, 'the warm start must not run git');

  checkout.move('d'.repeat(40));
  assert.equal(cachedSourceFreshness(instance, plugin, entry, { directory, runGit }), 'behind');
  assert.equal(calls.length, 4, 'a moved HEAD is a miss and runs git live');
});

test('SQ-481: an errored git probe is not cached', (t) => {
  const checkout = fakeCheckout(t);
  const directory = path.join(probeCacheDirectory(t), 'cache');
  let calls = 0;
  const runGit = () => { calls += 1; return { status: null, error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) }; };
  const instance = { id: 'plugin@market', gitCommitSha: 'c'.repeat(40) };
  const plugin = { name: 'plugin', source: './plugins/plugin' };
  const entry = { installLocation: checkout.repository };

  assert.equal(cachedSourceFreshness(instance, plugin, entry, { directory, runGit }), 'unknown');
  assert.equal(cachedSourceFreshness(instance, plugin, entry, { directory, runGit }), 'unknown');
  assert.equal(calls, 2, 'each start retries git because a timeout proves nothing');
});

test('SQ-481: hook-mode audit caches doctor; the full /loadout-doctor audit keeps running it live', (t) => {
  const root = probeCacheDirectory(t);
  const log = path.join(root, 'doctor.log');
  const installPath = fakeGatewayInstall(root, 'gw', log);
  const stateDirectory = path.join(root, 'state');
  const options = (projectOnly) => fixture({
    currentProject: root,
    projectOnly,
    env: { CLAUDE_CONFIG_DIR: path.join(root, 'config'), QUARTERMASTER_STATE_DIR: stateDirectory },
    registry: { plugins: { 'model-gateway@loadout': [{ scope: 'project', projectPath: root, installPath, version: '1.0.0' }] } },
    manifestFor: () => ({ plugins: [{ name: 'model-gateway', version: '1.0.0' }] }),
    checkGateway: undefined,
  });
  const spawns = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;

  audit(options(false));
  audit(options(false));
  assert.equal(spawns(), 2, 'the full audit runs doctor live (once per install, SQ-472) on every call');
  assert.equal(fs.existsSync(path.join(stateDirectory, 'probe-cache')), false, 'and never touches the probe cache');

  audit(options(true));
  audit(options(true));
  assert.equal(spawns(), 3, 'hook mode runs doctor once, then serves the cache');
});
