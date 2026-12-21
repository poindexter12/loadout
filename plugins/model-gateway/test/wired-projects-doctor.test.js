'use strict';

// SQ-345: doctor (and the read-only `wired-projects` report update-loadout runs)
// must name every recorded project still wired to a gateway that is disabled or
// not listening, print each one's exact project-scoped env --remove command,
// report stale wired-projects.json entries, and change nothing unless
// --prune-wired-projects is given.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnGatewayProcessSync } = require('./support.js');

const CLI = path.join(__dirname, '..', 'bin', 'model-gateway.js');
const COMMANDS = path.join(__dirname, '..', 'lib', 'commands.js');
// CODEX_GATEWAY_PORT=9 below makes this the gateway's own base URL.
const BASE_URL = 'http://127.0.0.1:9';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-wired-projects-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(home, '.claude', 'model-gateway');
  return { root, home, project, state, registry: path.join(state, 'wired-projects.json') };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function disable(home) {
  writeJson(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'model-gateway@loadout': false } });
}

function wiredProject(root, name, { file = 'settings.local.json', value = BASE_URL } = {}) {
  const directory = path.join(root, name);
  writeJson(path.join(directory, '.claude', file), { env: { ANTHROPIC_BASE_URL: value } });
  return directory;
}

function spawn(home, project, args) {
  const { ANTHROPIC_BASE_URL, ...environment } = process.env;
  const result = spawnGatewayProcessSync(process.execPath, args, {
    cwd: project,
    encoding: 'utf8',
    timeout: 20000,
    isolatedOverrides: { CODEX_GATEWAY_PORT: '9', CODEX_GATEWAY_WORKER_PORT: '9', CODEX_GATEWAY_PROXY_PORT: '9' },
    env: { ...environment, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '9', CODEX_GATEWAY_PROXY_PORT: '9' },
  });
  assert.ifError(result.error);
  return { code: result.status, output: result.stdout + result.stderr };
}

// doctor with the readiness probe supplied, so the shim's state is the test's
// choice rather than whatever happens to listen on this machine.
function runDoctor(home, project, { shimRunning = true, prune = false } = {}) {
  const readiness = {
    ready: shimRunning,
    state: shimRunning ? 'ready' : 'shim-down',
    checks: { backend: 'direct', codexAuth: true, shimRunning, servingVersion: 'test', servingVersionMatches: true },
  };
  return spawn(home, project, ['-e', `require(${JSON.stringify(COMMANDS)}).commands.doctor({ readiness: ${JSON.stringify(readiness)}, pruneWiredProjects: ${prune} })`]);
}

function removeCommand(project) {
  return `cd "${project}" && node "${CLI}" env --remove`;
}

test('doctor WARNs about a recorded project wired to the shim port while the plugin is disabled, with its env --remove command', (t) => {
  const { root, home, project, registry } = fixture(t);
  disable(home);
  const wired = wiredProject(root, 'wired');
  writeJson(registry, { projects: [wired] });
  const registryBefore = fs.readFileSync(registry, 'utf8');
  const settingsBefore = fs.readFileSync(path.join(wired, '.claude', 'settings.local.json'), 'utf8');

  const { output } = runDoctor(home, project, { shimRunning: true });

  assert.match(output, /model-gateway: WARN: 1 recorded project\(s\) still route ANTHROPIC_BASE_URL through this gateway, but model-gateway@loadout is disabled in .*settings\.json/);
  const warn = output.split('\n').find((line) => line.includes(removeCommand(wired)));
  assert.ok(warn, `expected the exact env --remove command for ${wired}:\n${output}`);
  assert.match(warn, /^model-gateway: WARN: /);
  assert.ok(warn.includes(`ANTHROPIC_BASE_URL=${BASE_URL}`), warn);
  assert.equal(fs.readFileSync(registry, 'utf8'), registryBefore, 'doctor must not rewrite the registry');
  assert.equal(fs.readFileSync(path.join(wired, '.claude', 'settings.local.json'), 'utf8'), settingsBefore, 'doctor must not unwire anything itself');
});

test('doctor WARNs about wired projects when the plugin is enabled but the shim is not listening', (t) => {
  const { root, home, project, registry } = fixture(t);
  const wired = wiredProject(root, 'wired');
  writeJson(registry, { projects: [wired] });

  const { output } = runDoctor(home, project, { shimRunning: false });

  assert.match(output, /WARN: 1 recorded project\(s\) still route ANTHROPIC_BASE_URL through this gateway, but the gateway shim is not listening on :9/);
  assert.doesNotMatch(output, /is disabled in/);
  assert.ok(output.includes(removeCommand(wired)), output);
});

test('doctor stays quiet about wired projects when the plugin is enabled and the shim is listening', (t) => {
  const { root, home, project, registry } = fixture(t);
  const wired = wiredProject(root, 'wired');
  writeJson(registry, { projects: [wired] });

  const { output } = runDoctor(home, project, { shimRunning: true });

  assert.match(output, /wired projects: 1 recorded project\(s\) route through this gateway, which is enabled and listening/);
  assert.doesNotMatch(output, /WARN/);
  assert.doesNotMatch(output, /env --remove/);
});

test('doctor reports stale registry entries and prunes them only for --prune-wired-projects', (t) => {
  const { root, home, project, registry } = fixture(t);
  disable(home);
  const wired = wiredProject(root, 'wired');
  const gone = path.join(root, 'gone');
  const relay = wiredProject(root, 'relay', { value: 'http://127.0.0.1:4001' });
  writeJson(registry, { projects: [wired, gone, relay, 'relative/path', wired] });
  const registryBefore = fs.readFileSync(registry, 'utf8');

  const reported = runDoctor(home, project);

  assert.match(reported.output, /wired projects: .*wired-projects\.json has 4 stale entries:/);
  assert.ok(reported.output.includes(`${gone}: the project directory no longer exists`), reported.output);
  assert.ok(reported.output.includes(`${relay}: its settings no longer point at this gateway (ANTHROPIC_BASE_URL=http://127.0.0.1:4001)`), reported.output);
  assert.ok(reported.output.includes('"relative/path": not an absolute project path'), reported.output);
  assert.ok(reported.output.includes(`${wired}: recorded more than once`), reported.output);
  assert.match(reported.output, /doctor --prune-wired-projects` to drop them/);
  assert.equal(fs.readFileSync(registry, 'utf8'), registryBefore, 'without the flag the registry is untouched');

  const pruned = runDoctor(home, project, { prune: true });

  assert.match(pruned.output, /wired projects: pruned 4 stale entries from .*wired-projects\.json/);
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')).projects, [wired]);
  assert.ok(fs.existsSync(path.join(relay, '.claude', 'settings.local.json')), 'pruning never touches project settings');
  assert.ok(pruned.output.includes(removeCommand(wired)), 'the still-wired project keeps its WARN after pruning');
});

test('wiring in a committed settings.json gets a delete-by-hand instruction, not an env --remove that would miss it', (t) => {
  const { root, home, project, registry } = fixture(t);
  disable(home);
  const shared = wiredProject(root, 'shared', { file: 'settings.json' });
  writeJson(registry, { projects: [shared] });

  const { output } = runDoctor(home, project);

  const warn = output.split('\n').find((line) => line.includes(path.join(shared, '.claude', 'settings.json')));
  assert.ok(warn, output);
  assert.match(warn, /^model-gateway: WARN: .*delete ANTHROPIC_BASE_URL from that committed settings\.json by hand/);
  assert.ok(!output.includes(removeCommand(shared)), output);
});

test('doctor on a disabled, unwired tree does not tell the user to wire it', (t) => {
  const { home, project } = fixture(t);
  disable(home);

  const { output } = runDoctor(home, project);

  assert.match(output, /plugin: model-gateway@loadout is disabled in .*settings\.json/);
  assert.match(output, /wiring: not configured, as expected while the plugin is disabled/);
  assert.doesNotMatch(output, /ERROR: wiring is not configured/);
  assert.match(output, /wired projects: none recorded in /);
});

test('the wired-projects subcommand prints the same WARN list and starts nothing', (t) => {
  const { root, home, project, registry, state } = fixture(t);
  disable(home);
  const wired = wiredProject(root, 'wired');
  writeJson(registry, { projects: [wired] });
  const registryBefore = fs.readFileSync(registry, 'utf8');

  const { code, output } = spawn(home, project, [CLI, 'wired-projects']);

  assert.equal(code, 0, output);
  assert.match(output, /model-gateway: WARN: 1 recorded project\(s\) still route ANTHROPIC_BASE_URL through this gateway, but model-gateway@loadout is disabled/);
  assert.ok(output.includes(removeCommand(wired)), output);
  assert.equal(fs.readFileSync(registry, 'utf8'), registryBefore);
  assert.equal(fs.existsSync(path.join(state, 'bin')), false, 'wired-projects must not set anything up');
});

// ------------------------------------------------- US-9 codex account (SQ-489)
//
// doctor shows the pinned Codex home and email and whether the live auth.json
// is still that identity, and reports no proxy at all (SQ-493 removed it);
// `codex-account set|show` pin and show it; nothing pins by itself. These run
// with an account-shaped config dir, ~/.iarx/claude.

const WORK = { accountId: 'acct-work-1111', email: 'worker@example.test' };
const PERSONAL = { accountId: 'acct-personal-2222', email: 'personal@example.test' };

function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`;
}

function writeLogin(codexHome, identity) {
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: identity.accountId } };
  writeJson(path.join(codexHome, 'auth.json'), {
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt({ email: identity.email, ...claim }),
      access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, ...claim }),
      refresh_token: 'rt-1',
      account_id: identity.accountId,
    },
  });
}

function accountTree(t) {
  const base = fixture(t);
  const configDir = path.join(base.home, '.iarx', 'claude');
  fs.mkdirSync(configDir, { recursive: true });
  const state = path.join(configDir, 'model-gateway');
  return { ...base, configDir, state, pinFile: path.join(state, 'codex-account.json'), workHome: path.join(base.home, '.iarx', 'codex') };
}

function spawnDirect(tree, args) {
  const { ANTHROPIC_BASE_URL, ...environment } = process.env;
  const result = spawnGatewayProcessSync(process.execPath, args, {
    cwd: tree.project,
    encoding: 'utf8',
    timeout: 20000,
    isolatedOverrides: {
      CODEX_GATEWAY_PORT: '9', CODEX_GATEWAY_WORKER_PORT: '9',
      CLAUDE_CONFIG_DIR: tree.configDir,
    },
    env: { ...environment, HOME: tree.home, USERPROFILE: tree.home },
  });
  assert.ifError(result.error);
  return { code: result.status, output: result.stdout + result.stderr };
}

test('doctor shows the pinned Codex home and email, verifies the live login, and reports no proxy', (t) => {
  const tree = accountTree(t);
  writeLogin(tree.workHome, WORK);
  writeJson(tree.pinFile, { codexHome: tree.workHome, ...WORK });

  const { output } = spawnDirect(tree, ['-e', `require(${JSON.stringify(COMMANDS)}).commands.doctor()`]);

  assert.match(output, /codex backend: ChatGPT Codex backend with this tree's pinned login/);
  assert.ok(output.includes(`codex account: pinned to ${WORK.email}, Codex home ${tree.workHome}`), output);
  assert.equal(output.includes(WORK.accountId), false, 'doctor names the email, never the account id');
  assert.ok(output.includes(`codex login: ${path.join(tree.workHome, 'auth.json')} is the pinned identity (${WORK.email})`), output);
  assert.doesNotMatch(output, /claude-code-proxy/, 'doctor no longer mentions the proxy');
  assert.doesNotMatch(output, /^binary: /m);
  assert.doesNotMatch(output, /proxy-down/);
  assert.match(output, /Codex readiness: shim-down/, 'with the account fine, only the stopped shim blocks Codex');
});

test('direct-mode doctor refuses a live login that is another account, naming both', (t) => {
  const tree = accountTree(t);
  writeLogin(tree.workHome, PERSONAL);
  writeJson(tree.pinFile, { codexHome: tree.workHome, ...WORK });

  const { output } = spawnDirect(tree, ['-e', `require(${JSON.stringify(COMMANDS)}).commands.doctor()`]);

  assert.ok(output.includes(`codex account: pinned to ${WORK.email}`), output);
  assert.match(output, /codex login: REFUSED \(identity-mismatch\): .*personal@example\.test.*worker@example\.test.*Refusing to use another account's login/);
  assert.match(output, /Codex readiness: identity-mismatch/);
});

test('direct-mode doctor on an unpinned tree prints this tree\'s exact pin command and pins nothing', (t) => {
  const tree = accountTree(t);
  writeLogin(tree.workHome, WORK);

  const { output } = spawnDirect(tree, ['-e', `require(${JSON.stringify(COMMANDS)}).commands.doctor()`]);

  assert.match(output, /codex account: NOT PINNED: No Codex account is pinned for this tree/);
  assert.ok(output.includes(`codex-account set --codex-home ${tree.workHome}`), `the iarx tree suggests ~/.iarx/codex:\n${output}`);
  assert.match(output, /Codex readiness: unpinned/);
  assert.equal(fs.existsSync(tree.pinFile), false, 'doctor never pins automatically');
});

test('codex-account set pins a dedicated Codex home, show reports it, and ~/.codex is refused', (t) => {
  const tree = accountTree(t);
  const bare = path.join(tree.home, '.codex');
  writeLogin(bare, WORK);
  writeLogin(tree.workHome, WORK);

  const refused = spawnDirect(tree, [CLI, 'codex-account', 'set', '--codex-home', bare]);
  assert.notEqual(refused.code, 0, refused.output);
  assert.match(refused.output, /codex-account set refused: .*is the default ~\/\.codex/);
  assert.equal(fs.existsSync(tree.pinFile), false);

  const missing = spawnDirect(tree, [CLI, 'codex-account', 'set']);
  assert.notEqual(missing.code, 0);
  assert.match(missing.output, /needs --codex-home <dir>/);

  const pinned = spawnDirect(tree, [CLI, 'codex-account', 'set', '--codex-home', tree.workHome]);
  assert.equal(pinned.code, 0, pinned.output);
  assert.ok(pinned.output.includes(`codex account pinned for this tree: ${WORK.email}, Codex home ${tree.workHome}`), pinned.output);
  assert.equal(pinned.output.includes(WORK.accountId), false, 'set names the email, never the account id');
  assert.deepEqual(JSON.parse(fs.readFileSync(tree.pinFile, 'utf8')), { codexHome: tree.workHome, ...WORK });

  const shown = spawnDirect(tree, [CLI, 'codex-account', 'show']);
  assert.equal(shown.code, 0, shown.output);
  assert.ok(shown.output.includes(`codex account: ${WORK.email}\n`), shown.output);
  assert.equal(shown.output.includes(WORK.accountId), false, 'show names the email, never the account id');
  assert.ok(shown.output.includes(`codex home: ${tree.workHome}`), shown.output);
  assert.match(shown.output, /live login: matches the pin/);

  writeLogin(tree.workHome, PERSONAL);
  const drifted = spawnDirect(tree, [CLI, 'codex-account', 'show']);
  assert.notEqual(drifted.code, 0);
  assert.match(drifted.output, /live login: REFUSED \(identity-mismatch\)/);
});

test('setup\'s direct-mode guidance names this tree\'s Codex home and pin command, and says nothing pins by itself', () => {
  const { directSetupAccountLines } = require(COMMANDS);
  const lines = directSetupAccountLines(
    { ok: false, state: 'unpinned', message: 'No Codex account is pinned for this tree.' },
    { setCommand: 'node "/x/bin/model-gateway.js" codex-account set --codex-home /home/u/.iarx/codex', suggested: '/home/u/.iarx/codex' },
  ).join('\n');
  assert.match(lines, /CODEX_HOME=\/home\/u\/\.iarx\/codex codex login/);
  assert.match(lines, /codex-account set --codex-home \/home\/u\/\.iarx\/codex/);
  assert.match(lines, /never pins an account by itself and never uses ~\/\.codex/);
});

test('the suggested Codex home follows the tree\'s physical config dir', (t) => {
  const { suggestedCodexHome } = require('../lib/runtime.js');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-tree-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.iarx', 'claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-poindexter'), { recursive: true });
  fs.mkdirSync(path.join(home, '.poindexter'), { recursive: true });
  fs.symlinkSync(path.join(home, '.iarx', 'claude'), path.join(home, '.claude'));
  fs.symlinkSync(path.join(home, '.claude-poindexter'), path.join(home, '.poindexter', 'claude'));
  fs.mkdirSync(path.join(home, 'plain'), { recursive: true });

  assert.equal(suggestedCodexHome({ configDir: path.join(home, '.claude'), homedir: home }), path.join(home, '.iarx', 'codex'), 'the iarx tree behind ~/.claude');
  assert.equal(suggestedCodexHome({ configDir: path.join(home, '.poindexter', 'claude'), homedir: home }), path.join(home, '.poindexter', 'codex'), 'the poindexter tree, real at ~/.claude-poindexter');
  assert.equal(suggestedCodexHome({ configDir: path.join(home, 'plain'), homedir: home }), null, 'no account in the path, no suggestion');
});

// ------------------------------------------------ US-11 copilot line (SQ-508)
//
// doctor prints one Copilot line: `copilot: <login> (<seat>), N models`,
// `copilot: not logged in`, or `copilot: pin mismatch (...)`. It reads the pin,
// the token file and the model cache, and only for a pinned tree with a saved
// token exchanges that token for the seat. It never starts a device flow, and
// it never prints the token. The fake GitHub below is injected as
// copilotFetch; nothing reaches github.com.

const COPILOT_TOKEN = 'gho_SENTINELdoctorGithubToken01';
const COPILOT_BEARER = 'tid=SENTINEL-doctor-bearer;exp=1';
const COPILOT_ALICE = { login: 'alice-work', id: 1001 };

function copilotTree(t, { pin = true, token = true, cacheLogin = COPILOT_ALICE.login } = {}) {
  const tree = accountTree(t);
  if (pin) {
    writeJson(path.join(tree.state, 'copilot-account.json'), {
      provider: 'copilot', host: 'github.com', githubLogin: COPILOT_ALICE.login, githubUserId: COPILOT_ALICE.id, pinnedAt: '2026-12-16T00:00:00.000Z',
    });
  }
  if (token) {
    writeJson(path.join(tree.state, 'copilot', 'github-token.json'), {
      host: 'github.com', githubLogin: COPILOT_ALICE.login, githubUserId: COPILOT_ALICE.id, token: COPILOT_TOKEN, savedAt: '2026-12-16T00:00:00.000Z',
    });
  }
  if (cacheLogin) {
    const row = (id) => ({ id, name: id, vendor: null, endpoints: [], contextWindow: 200000, maxOutput: 32000, tools: true, vision: false, policyState: null });
    writeJson(path.join(tree.state, 'copilot-models.json'), {
      fetchedAt: Date.now(), githubLogin: cacheLogin, models: [row('claude-sonnet-4.5'), row('gpt-5'), { ...row('gemini-3-pro'), policyState: 'disabled' }],
    });
  }
  return { ...tree, callsFile: path.join(tree.root, 'copilot-calls.json') };
}

// doctor() with a scripted GitHub as copilotFetch, recording every path it hits.
function copilotDoctor(tree) {
  const exchange = { token: COPILOT_BEARER, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_in: 1500, endpoints: { api: 'https://api.individual.githubcopilot.com' }, sku: 'monthly_subscriber' };
  const script = [
    'const fs = require("node:fs");',
    'const calls = [];',
    'const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });',
    'const copilotFetch = async (url, init = {}) => {',
    '  const target = new URL(url);',
    `  calls.push(target.pathname); fs.writeFileSync(${JSON.stringify(tree.callsFile)}, JSON.stringify(calls));`,
    '  const credential = String((init.headers || {}).authorization || "").replace(/^token /, "");',
    `  if (target.pathname === "/user") return credential === ${JSON.stringify(COPILOT_TOKEN)} ? json(200, ${JSON.stringify(COPILOT_ALICE)}) : json(401, { message: "Bad credentials" });`,
    `  if (target.pathname === "/copilot_internal/v2/token") return json(200, ${JSON.stringify(exchange)});`,
    '  return json(404, { message: "unexpected" });',
    '};',
    `require(${JSON.stringify(COMMANDS)}).commands.doctor({ copilotFetch });`,
  ].join('\n');
  const result = spawnDirect(tree, ['-e', script]);
  const calls = fs.existsSync(tree.callsFile) ? JSON.parse(fs.readFileSync(tree.callsFile, 'utf8')) : [];
  return { ...result, calls };
}

test('doctor prints `copilot: <login> (<seat>), N models` for a pinned, logged-in tree and never prints the token', (t) => {
  const tree = copilotTree(t);
  const { output, calls } = copilotDoctor(tree);
  assert.match(output, /^copilot: alice-work \(individual\), 2 models$/m, output);
  assert.deepEqual(calls, ['/user', '/copilot_internal/v2/token'], 'doctor exchanges the saved token for the seat and nothing else');
  assert.equal(output.includes('SENTINEL'), false, 'no GitHub token or Copilot bearer in doctor output');
});

test('doctor says `copilot: not logged in` or `copilot: pin mismatch` without starting a device flow', (t) => {
  const unpinned = copilotDoctor(copilotTree(t, { pin: false, token: false, cacheLogin: null }));
  assert.match(unpinned.output, /^copilot: not logged in$/m, unpinned.output);
  assert.deepEqual(unpinned.calls, [], 'an unpinned tree makes no network call at all');

  const noToken = copilotDoctor(copilotTree(t, { token: false }));
  assert.match(noToken.output, /^copilot: not logged in \(pinned to alice-work, but no usable GitHub token is saved; run `model-gateway copilot-account login`\)$/m, noToken.output);
  assert.deepEqual(noToken.calls, []);

  const mismatch = copilotDoctor(copilotTree(t, { cacheLogin: 'bob-personal' }));
  assert.match(mismatch.output, /^copilot: pin mismatch \(cache for bob-personal, pinned alice-work\); run `model-gateway copilot-models refresh`$/m, mismatch.output);
  assert.deepEqual(mismatch.calls, []);

  for (const { output, calls } of [unpinned, noToken, mismatch]) {
    assert.equal(calls.includes('/login/device/code'), false, 'doctor never starts a device flow');
    assert.equal(output.includes('SENTINEL'), false);
  }
});

// -------------------------------------------------- SQ-537 per-project profiles
//
// A project selects a model profile through a header, and an unknown name is NOT
// an error the shim can report (it serves the full roster), so doctor is the
// only place it surfaces. doctor also has to say the two things a user cannot
// see from the picker: that the filter hides rows only, and that the OAuth
// picker list comes from the tree-wide cache.

function writeProfiles(home, profiles) {
  writeJson(path.join(home, '.claude', 'model-gateway', 'model-profiles.json'), { aliases: {}, profiles });
}

function selectProfile(project, profile, { extraHeader = null } = {}) {
  const file = path.join(project, '.claude', 'settings.local.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  settings.env = settings.env || {};
  settings.env.ANTHROPIC_CUSTOM_HEADERS = [extraHeader, `x-model-gateway-profile: ${profile}`].filter(Boolean).join('\n');
  writeJson(file, settings);
}

test('doctor names every profile this tree defines and the one this project selects', (t) => {
  const { home, project } = fixture(t);
  writeProfiles(home, { web: { allow: ['copilot-*'], deny: ['*grok*'], aliases: { fast: 'copilot-gpt-5.2' } } });
  writeJson(path.join(project, '.claude', 'settings.local.json'), { env: { ANTHROPIC_BASE_URL: BASE_URL } });
  selectProfile(project, 'web', { extraHeader: 'X-Corp-Trace: keep-me' });

  const { output } = runDoctor(home, project);

  assert.match(output, /model profiles: 1 in .*model-profiles\.json: web \(allow: copilot-\*; deny: \*grok\*; shortcuts: fast -> copilot-gpt-5\.2\)/);
  assert.match(output, /model profiles: this project selects `web` \(x-model-gateway-profile in .*settings\.local\.json\)/);
  assert.match(output, /model profiles: a profile hides rows from \/model; an id it hides still routes when it is typed/);
  assert.match(output, /under an OAuth login the \/model picker reads the tree-wide discovery cache .*never filtered per project/);
  assert.doesNotMatch(output, /UNKNOWN/);
});

test('doctor WARNs about a wired project that selects a profile this tree does not define', (t) => {
  const { root, home, project, registry } = fixture(t);
  writeProfiles(home, { web: {} });
  const wired = wiredProject(root, 'wired');
  selectProfile(wired, 'retired');
  writeJson(registry, { projects: [wired] });
  writeJson(path.join(project, '.claude', 'settings.local.json'), { env: { ANTHROPIC_BASE_URL: BASE_URL } });

  const { output } = runDoctor(home, project);

  assert.ok(output.includes(`model profiles: ${wired} selects \`retired\` (UNKNOWN)`), output);
  assert.match(output, /model-gateway: WARNING: .* selects the model profile `retired`, which this tree does not define/);
  assert.match(output, /so its sessions get the full model list/);
  assert.match(output, /profile set retired/);
  assert.match(output, /env --write-project/);
});

test('doctor reports no profiles when the tree has none', (t) => {
  const { home, project } = fixture(t);
  writeJson(path.join(project, '.claude', 'settings.local.json'), { env: { ANTHROPIC_BASE_URL: BASE_URL } });

  const { output } = runDoctor(home, project);

  assert.match(output, /model profiles: none \(.*model-profiles\.json\); every project gets this tree's full model list/);
});
