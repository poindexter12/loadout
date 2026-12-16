'use strict';

// US-11 contract section E (SQ-508): `copilot-account login|show|logout`,
// `copilot-models refresh`, the usage text and the policy table's provider
// filter. Every command runs in a child process against a sandbox HOME and
// CLAUDE_CONFIG_DIR, with a scripted fake GitHub injected as fetchImpl: nothing
// here reaches github.com or githubcopilot.com, or reads a real ~/.iarx,
// ~/.poindexter or ~/.config/github-copilot. Every secret carries SENTINEL so
// one substring check over stdout and stderr finds any leak.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnGatewayProcessSync } = require('./support.js');

const COMMANDS = path.join(__dirname, '..', 'lib', 'commands.js');
const J = JSON.stringify;

const MARKER = 'SENTINEL';
const TOKEN_ALICE = 'gho_SENTINELaliceGithubToken0001';
const TOKEN_BOB = 'gho_SENTINELbobGithubToken0001';
const BEARER = 'tid=SENTINEL-copilot-bearer;exp=1;sku=monthly_subscriber;8kp=1:0123abcd';
const ALICE = Object.freeze({ login: 'alice-work', id: 1001 });
const BOB = Object.freeze({ login: 'bob-personal', id: 2002 });
const USER_CODE = 'WDJB-MJHT';
const VERIFICATION_URI = 'https://github.com/login/device';

const MODELS = [
  {
    id: 'claude-sonnet-4.5',
    name: 'Claude Sonnet 4.5',
    vendor: 'Anthropic',
    supported_endpoints: ['/v1/messages'],
    capabilities: { type: 'chat', limits: { max_context_window_tokens: 200000, max_output_tokens: 32000 }, supports: { tool_calls: true } },
  },
  {
    id: 'gpt-5',
    name: 'GPT-5',
    vendor: 'OpenAI',
    policy: { state: 'enabled' },
    capabilities: { type: 'chat', limits: { max_context_window_tokens: 400000, max_output_tokens: 128000 }, supports: { tool_calls: true } },
  },
  {
    id: 'gemini-3-pro',
    name: 'Gemini 3 Pro',
    vendor: 'Google',
    policy: { state: 'disabled' },
    capabilities: { type: 'chat', limits: { max_context_window_tokens: 1000000 } },
  },
];

// The fake GitHub the child process loads. It answers the device flow, /user
// (by GitHub token), the Copilot token exchange and /models (only for the
// exchanged bearer), and records every call's host and path to callsFile.
const FAKE_GITHUB_SOURCE = `'use strict';
const fs = require('node:fs');
module.exports = function fakeGitHub(scenarioFile, callsFile) {
  const scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
  const polls = [...(scenario.polls || [])];
  const calls = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  return async (url, init = {}) => {
    const target = new URL(url);
    const method = init.method || 'GET';
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    calls.push({ host: target.host, pathname: target.pathname, method });
    fs.writeFileSync(callsFile, JSON.stringify(calls));
    const credential = (headers.authorization || '').replace(/^(?:token|Bearer) /, '');
    if (method === 'POST' && target.pathname === '/login/device/code') return json(200, scenario.deviceCode);
    if (method === 'POST' && target.pathname === '/login/oauth/access_token') {
      const next = polls.shift();
      return next ? json(200, next) : json(400, { error: 'expired_token' });
    }
    if (target.pathname === '/user') {
      const user = scenario.users[credential];
      return user ? json(200, { ...user, name: 'Test User' }) : json(401, { message: 'Bad credentials' });
    }
    if (target.pathname === '/copilot_internal/v2/token') return json(scenario.exchange.status || 200, scenario.exchange.body);
    if (target.pathname === '/models') {
      return credential === scenario.exchange.body.token ? json(200, { data: scenario.models }) : json(401, { message: 'bad bearer' });
    }
    return json(404, { message: 'unexpected ' + target.pathname });
  };
};
`;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-copilot-commands-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const configDir = path.join(home, '.claude');
  const project = path.join(root, 'project');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const fakeFile = path.join(root, 'fake-github.js');
  fs.writeFileSync(fakeFile, FAKE_GITHUB_SOURCE);
  const state = path.join(configDir, 'model-gateway');
  return {
    root,
    home,
    configDir,
    project,
    state,
    fakeFile,
    scenarioFile: path.join(root, 'scenario.json'),
    callsFile: path.join(root, 'calls.json'),
    pinFile: path.join(state, 'copilot-account.json'),
    tokenFile: path.join(state, 'copilot', 'github-token.json'),
    modelsFile: path.join(state, 'copilot-models.json'),
    outputs: [],
  };
}

function scenario({ users = { [TOKEN_ALICE]: ALICE }, polls = [], exchange, models = MODELS } = {}) {
  return {
    users,
    polls,
    models,
    deviceCode: { device_code: 'dc_SENTINELdeviceCode0001', user_code: USER_CODE, verification_uri: VERIFICATION_URI, expires_in: 900, interval: 5 },
    exchange: exchange || {
      body: {
        token: BEARER,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_in: 1500,
        endpoints: { api: 'https://api.individual.githubcopilot.com' },
        sku: 'monthly_subscriber',
      },
    },
  };
}

// Runs commands[name]({argv, fetchImpl}) in a child with the sandbox as HOME
// and CLAUDE_CONFIG_DIR. The shim port is closed (9), so the catalog refresh
// takes its "shim not running" branch.
function run(tree, name, argv, world = scenario()) {
  writeJson(tree.scenarioFile, world);
  fs.rmSync(tree.callsFile, { force: true });
  const script = [
    `const fetchImpl = require(${J(tree.fakeFile)})(${J(tree.scenarioFile)}, ${J(tree.callsFile)});`,
    `const { commands } = require(${J(COMMANDS)});`,
    `Promise.resolve(commands[${J(name)}]({ argv: ${J(argv)}, fetchImpl, sleep: async () => {} }))`,
    `  .catch((error) => { console.error('model-gateway: ' + error.message); process.exit(1); });`,
  ].join('\n');
  const { ANTHROPIC_BASE_URL, ...environment } = process.env;
  const result = spawnGatewayProcessSync(process.execPath, ['-e', script], {
    cwd: tree.project,
    encoding: 'utf8',
    timeout: 20000,
    isolatedOverrides: { CODEX_GATEWAY_PORT: '9', CODEX_GATEWAY_WORKER_PORT: '9', CLAUDE_CONFIG_DIR: tree.configDir },
    env: { ...environment, HOME: tree.home, USERPROFILE: tree.home },
  });
  assert.ifError(result.error);
  const calls = fs.existsSync(tree.callsFile) ? JSON.parse(fs.readFileSync(tree.callsFile, 'utf8')) : [];
  const output = `${result.stdout}${result.stderr}`;
  tree.outputs.push(output);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, output, calls, paths: calls.map((call) => call.pathname) };
}

function assertNoSecret(tree) {
  for (const output of tree.outputs) {
    assert.equal(output.includes(MARKER), false, `a token, token prefix or bearer reached stdout/stderr:\n${output}`);
  }
}

function loginPolls(token) {
  return [{ error: 'authorization_pending' }, { access_token: token, token_type: 'bearer', scope: 'read:user' }];
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('copilot-account login prints the device code, pins the account, saves the token 0600 and refreshes the models', (t) => {
  const tree = sandbox(t);
  const login = run(tree, 'copilot-account', ['login'], scenario({ polls: loginPolls(TOKEN_ALICE) }));

  assert.equal(login.code, 0, login.output);
  assert.ok(login.stdout.includes(`Open ${VERIFICATION_URI} and enter ${USER_CODE}\n`), login.output);
  assert.ok(login.stdout.includes('Pinned this tree to GitHub account alice-work\n'), login.output);
  assert.ok(login.output.indexOf('Open ') < login.output.indexOf('Pinned this tree'), 'the code is shown before the pin is reported');
  assert.match(login.stdout, /copilot models: 2 listed for alice-work \(3 in /, 'the policy-disabled row is cached but not listed');
  assert.match(login.stdout, /catalog: not refreshed \(the shim is not running\)/);
  assert.deepEqual(login.paths, ['/login/device/code', '/login/oauth/access_token', '/login/oauth/access_token', '/user', '/user', '/copilot_internal/v2/token', '/models']);

  const pin = readJson(tree.pinFile);
  assert.equal(pin.provider, 'copilot');
  assert.equal(pin.githubLogin, ALICE.login);
  assert.equal(pin.githubUserId, ALICE.id);
  assert.equal(fs.statSync(tree.tokenFile).mode & 0o777, 0o600);
  assert.equal(readJson(tree.tokenFile).token, TOKEN_ALICE);
  const cache = readJson(tree.modelsFile);
  assert.equal(cache.githubLogin, ALICE.login);
  assert.deepEqual(cache.models.map((model) => model.id), ['claude-sonnet-4.5', 'gpt-5', 'gemini-3-pro']);
  assertNoSecret(tree);
});

test('copilot-account show prints login, host, token presence and the seat, never the token; --offline makes no call', (t) => {
  const tree = sandbox(t);
  assert.equal(run(tree, 'copilot-account', ['login'], scenario({ polls: loginPolls(TOKEN_ALICE) })).code, 0);

  const shown = run(tree, 'copilot-account', ['show']);
  assert.equal(shown.code, 0, shown.output);
  assert.ok(shown.stdout.includes('copilot account: alice-work\n'), shown.output);
  assert.ok(shown.stdout.includes('host: github.com\n'), shown.output);
  assert.ok(shown.stdout.includes(`github token: present (${tree.tokenFile}; never printed)`), shown.output);
  assert.ok(shown.stdout.includes(`pin file: ${tree.pinFile}`), shown.output);
  assert.ok(shown.stdout.includes('seat: individual\n'), shown.output);
  assert.deepEqual(shown.paths, ['/user', '/copilot_internal/v2/token']);
  assert.equal(shown.paths.includes('/login/device/code'), false, 'show never starts a device flow');

  const offline = run(tree, 'copilot-account', ['show', '--offline']);
  assert.equal(offline.code, 0, offline.output);
  assert.ok(offline.stdout.includes('copilot account: alice-work\n'), offline.output);
  assert.doesNotMatch(offline.stdout, /^seat:/m);
  assert.deepEqual(offline.calls, [], '--offline touches no network');

  // The saved token now signs in as someone else: show refuses, naming logins only.
  const drifted = run(tree, 'copilot-account', ['show'], scenario({ users: { [TOKEN_ALICE]: BOB } }));
  assert.notEqual(drifted.code, 0);
  assert.match(drifted.stdout, /seat: REFUSED \(identity_mismatch\): .*bob-personal.*alice-work/);

  const noSeat = run(tree, 'copilot-account', ['show'], scenario({ exchange: { status: 404, body: { message: 'Not Found' } } }));
  assert.notEqual(noSeat.code, 0);
  assert.match(noSeat.stdout, /seat: none \(this account has no Copilot seat the gateway can use\)/);
  assertNoSecret(tree);
});

test('copilot-account login refuses another account without --replace, naming both logins, and --replace re-pins', (t) => {
  const tree = sandbox(t);
  assert.equal(run(tree, 'copilot-account', ['login'], scenario({ polls: loginPolls(TOKEN_ALICE) })).code, 0);
  const tokenBefore = fs.readFileSync(tree.tokenFile, 'utf8');
  const pinBefore = fs.readFileSync(tree.pinFile, 'utf8');

  const bobWorld = scenario({ users: { [TOKEN_ALICE]: ALICE, [TOKEN_BOB]: BOB }, polls: loginPolls(TOKEN_BOB) });
  const refused = run(tree, 'copilot-account', ['login'], bobWorld);
  assert.notEqual(refused.code, 0, refused.output);
  assert.match(refused.stderr, /copilot-account login refused \(pinned_to_other_account\): .*alice-work.*bob-personal/);
  assert.ok(refused.stderr.includes('model-gateway copilot-account login --replace'), refused.output);
  assert.equal(fs.readFileSync(tree.pinFile, 'utf8'), pinBefore, 'the pin is unchanged');
  assert.equal(fs.readFileSync(tree.tokenFile, 'utf8'), tokenBefore, 'the other account\'s token is discarded');
  assert.equal(refused.paths.includes('/models'), false, 'no models refresh after a refusal');

  const replaced = run(tree, 'copilot-account', ['login', '--replace'], bobWorld);
  assert.equal(replaced.code, 0, replaced.output);
  assert.ok(replaced.stdout.includes('Pinned this tree to GitHub account bob-personal\n'), replaced.output);
  assert.equal(readJson(tree.pinFile).githubLogin, BOB.login);
  assert.equal(readJson(tree.modelsFile).githubLogin, BOB.login, 'the model cache now belongs to the new pin');
  assertNoSecret(tree);
});

test('copilot-account login reports a denied device flow and pins nothing; unknown flags are refused', (t) => {
  const tree = sandbox(t);
  const denied = run(tree, 'copilot-account', ['login'], scenario({ polls: [{ error: 'access_denied' }] }));
  assert.notEqual(denied.code, 0);
  assert.match(denied.stderr, /copilot-account login failed \(device_flow_denied\)/);
  assert.equal(fs.existsSync(tree.pinFile), false);
  assert.equal(fs.existsSync(tree.tokenFile), false);

  const bogus = run(tree, 'copilot-account', ['login', '--force']);
  assert.notEqual(bogus.code, 0);
  assert.match(bogus.stderr, /copilot-account login does not take --force/);
  assert.deepEqual(bogus.calls, [], 'a refused flag starts no device flow');

  const unknownAction = run(tree, 'copilot-account', ['whoami']);
  assert.notEqual(unknownAction.code, 0);
  assert.match(unknownAction.stderr, /usage: model-gateway\.js copilot-account login \[--replace\] \| copilot-account show \[--offline\] \| copilot-account logout/);
  assertNoSecret(tree);
});

test('copilot-models refresh re-fetches the pinned account\'s list and refuses an unpinned tree without a network call', (t) => {
  const tree = sandbox(t);
  const unpinned = run(tree, 'copilot-models', ['refresh']);
  assert.notEqual(unpinned.code, 0);
  assert.match(unpinned.stderr, /copilot models: refresh failed \(not_pinned\): .*model-gateway copilot-account login/);
  assert.deepEqual(unpinned.calls, []);

  assert.equal(run(tree, 'copilot-account', ['login'], scenario({ polls: loginPolls(TOKEN_ALICE) })).code, 0);
  const refreshed = run(tree, 'copilot-models', ['refresh'], scenario({ models: MODELS.slice(0, 1) }));
  assert.equal(refreshed.code, 0, refreshed.output);
  assert.match(refreshed.stdout, /copilot models: 1 listed for alice-work \(1 in /);
  assert.match(refreshed.stdout, /catalog: not refreshed \(the shim is not running\)/);
  assert.deepEqual(refreshed.paths, ['/user', '/copilot_internal/v2/token', '/models']);
  assert.deepEqual(readJson(tree.modelsFile).models.map((model) => model.id), ['claude-sonnet-4.5']);

  const failed = run(tree, 'copilot-models', ['refresh'], scenario({ exchange: { status: 500, body: { message: 'boom' } } }));
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /copilot models: refresh failed \(exchange_failed\)/);

  const usage = run(tree, 'copilot-models', ['list']);
  assert.notEqual(usage.code, 0);
  assert.match(usage.stderr, /usage: model-gateway\.js copilot-models refresh/);
  assertNoSecret(tree);
});

test('copilot-account logout removes this tree\'s token and pin; show then reports not pinned', (t) => {
  const tree = sandbox(t);
  assert.equal(run(tree, 'copilot-account', ['login'], scenario({ polls: loginPolls(TOKEN_ALICE) })).code, 0);

  const out = run(tree, 'copilot-account', ['logout']);
  assert.equal(out.code, 0, out.output);
  assert.match(out.stdout, /Removed this tree's Copilot GitHub token and account pin\./);
  assert.equal(fs.existsSync(tree.tokenFile), false);
  assert.equal(fs.existsSync(tree.pinFile), false);
  assert.deepEqual(out.calls, []);

  const again = run(tree, 'copilot-account', ['logout']);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /nothing to remove/);

  const shown = run(tree, 'copilot-account', ['show']);
  assert.notEqual(shown.code, 0);
  assert.ok(shown.stdout.includes('copilot account: not pinned\n'), shown.output);
  assert.ok(shown.stdout.includes('for this tree: model-gateway copilot-account login'), shown.output);
  assert.deepEqual(shown.calls, []);
  assertNoSecret(tree);
});

// The usage text is agent-facing, and copilot-auth's own refusals tell the
// user to run `model-gateway copilot-account login [--replace]`: the CLI must
// expose exactly that. The policy table (modelWindowPolicyRows) keeps live
// copilot-* ids alongside Codex and Grok.
test('usage names the copilot commands and the policy table keeps live copilot ids', (t) => {
  const tree = sandbox(t);
  const script = [
    `const c = require(${J(COMMANDS)});`,
    `const rows = c.modelWindowPolicyRows(['copilot-gpt-5', 'copilot-claude-sonnet-4.5', 'gpt-6-astra', 'not-a-gateway-model']);`,
    `process.stdout.write(JSON.stringify({ usage: c.usage, rows: rows.map((row) => [row.backend, row.backendId]) }));`,
  ].join('\n');
  const { ANTHROPIC_BASE_URL, ...environment } = process.env;
  const result = spawnGatewayProcessSync(process.execPath, ['-e', script], {
    cwd: tree.project,
    encoding: 'utf8',
    timeout: 20000,
    isolatedOverrides: { CODEX_GATEWAY_PORT: '9', CODEX_GATEWAY_WORKER_PORT: '9', CLAUDE_CONFIG_DIR: tree.configDir },
    env: { ...environment, HOME: tree.home, USERPROFILE: tree.home },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { usage, rows } = JSON.parse(result.stdout);
  assert.ok(usage.includes('copilot-account login [--replace] | copilot-account show [--offline] | copilot-account logout'), usage);
  assert.ok(usage.includes('copilot-models refresh'), usage);
  assert.match(usage, /Copilot backend:/);
  assert.ok(rows.some(([backend, id]) => backend === 'copilot' && id === 'gpt-5'), JSON.stringify(rows));
  assert.ok(rows.some(([backend, id]) => backend === 'copilot' && id === 'claude-sonnet-4.5'), JSON.stringify(rows));
});
