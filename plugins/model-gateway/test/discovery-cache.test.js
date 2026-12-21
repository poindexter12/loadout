'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { gatewayTestEnvironment, seedCodexAccount, spawnGatewayProcess, spawnGatewayProcessSync, startGateway } = require('./support.js');

const RUNTIME = path.join(__dirname, '..', 'lib', 'runtime.js');
const CLI = path.join(__dirname, '..', 'bin', 'model-gateway.js');
const runtime = require(RUNTIME);

function cachePath() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-discovery-cache-'));
  return path.join(directory, 'cache', 'gateway-models.json');
}

function shimModels() {
  return [
    { id: 'claude-gpt-6-astra', display_name: 'GPT-6 Astra (Codex)', type: 'model' },
    { id: 'anthropic-custom', display_name: 'Anthropic Custom', description: 'removed' },
    { id: 'gpt-6-astra', display_name: 'Filtered out' },
  ];
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function waitUntil(check, message) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
}

function runGatewayCommand(testContext, command, environment, isolatedOverrides) {
  return new Promise((resolve) => {
    const child = spawnGatewayProcess(testContext, process.execPath, [CLI, command], {
      cwd: environment.HOME,
      env: environment,
      isolatedOverrides,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

// Pins the fixture Codex account with a models_cache.json listing only
// gpt-6-astra, so the shim's Codex rows are exactly that model's tiers.
function pinAstraOnly(environment) {
  const codexHome = seedCodexAccount(environment);
  const cacheFile = path.join(codexHome, 'models_cache.json');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  cache.models = cache.models.filter((model) => model.slug === 'gpt-6-astra');
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
}

function seedGrokAuth(environment) {
  fs.mkdirSync(environment.CODEX_GATEWAY_GROK_HOME, { recursive: true });
  fs.writeFileSync(path.join(environment.CODEX_GATEWAY_GROK_HOME, 'auth.json'), JSON.stringify({
    'https://auth.x.ai::openid': { key: 'test-grok-key', expires_at: Date.now() + 3600000 },
  }));
}

// SQ-37: CODEX_GATEWAY_PORT is left at the environment default ('0') here so
// the shim binds without a pre-reserved number to race against. runtime.js's
// DEFAULT_BASE_URL is a static, require-time constant computed straight from
// the literal CODEX_GATEWAY_PORT string, never corrected to the real
// OS-assigned port, so ANTHROPIC_BASE_URL must be pinned to the SAME literal
// 'http://127.0.0.1:0' placeholder for effectiveBaseUrl() === DEFAULT_BASE_URL
// to hold inside that process -- otherwise syncGatewayDiscoveryCache() skips
// the write as "gateway-not-wired". Both sides being the same fixed string is
// what keeps this self-consistent without needing to know the real port in
// advance.
function discoveryEnvironment(testContext, baseUrl) {
  return gatewayTestEnvironment(testContext, {
    ANTHROPIC_BASE_URL: baseUrl,
    CODEX_GATEWAY_REQUEST_LOG: '0',
  });
}

// SQ-37: once the shim above has reported the real port it bound (there is no
// gap for another process to steal the number, since this reads it back
// after the bind already happened rather than reserving it beforehand), a
// later command that must target that exact already-running shim needs the
// shared environment corrected to match: the literal port ensure/stop probe
// over HTTP, and the ANTHROPIC_BASE_URL placeholder so that process's own
// wiring stays self-consistent too. CODEX_GATEWAY_WORKER_PORT is dropped
// rather than left at the environment's '0' default: lib/commands.js and
// lib/process-supervision.js both compute
// `Number(CODEX_GATEWAY_WORKER_PORT || PUBLIC_SHIM_PORT)`, and the string
// '0' is truthy, so leaving it in place would freeze that health-probe port
// at 0 instead of falling back to the real supervisor port -- an existing
// env-fallback quirk, not something this test-only change fixes in lib/.
function pinDiscoveredShim(environment, shimPort) {
  environment.CODEX_GATEWAY_PORT = String(shimPort);
  environment.ANTHROPIC_BASE_URL = `http://127.0.0.1:${shimPort}`;
  delete environment.CODEX_GATEWAY_WORKER_PORT;
}

test('writes Claude Code discovery cache schema from the shim model list', () => {
  const file = cachePath();
  const result = runtime.syncGatewayDiscoveryCache({
    cachePath: file,
    models: shimModels(),
    now: () => 1786455666039,
  });

  assert.deepEqual(result, { state: 'wrote', cachePath: file, modelCount: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    baseUrl: runtime.DEFAULT_BASE_URL,
    fetchedAt: 1786455666039,
    models: [
      { id: 'claude-gpt-6-astra[1m]', display_name: 'GPT-6 Astra (Codex)' },
      { id: 'anthropic-custom', display_name: 'Anthropic Custom' },
    ],
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('does not rewrite an unchanged discovery cache', () => {
  const file = cachePath();
  runtime.syncGatewayDiscoveryCache({ cachePath: file, models: shimModels(), now: () => 100 });
  const before = fs.statSync(file).mtimeMs;

  const result = runtime.syncGatewayDiscoveryCache({ cachePath: file, models: shimModels(), now: () => 200 });

  assert.deepEqual(result, { state: 'unchanged', cachePath: file, modelCount: 2 });
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test('leaves a foreign discovery cache alone when its model list is current', () => {
  const file = cachePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = JSON.stringify({
    baseUrl: 'http://other-gateway.example',
    fetchedAt: 1,
    models: [
      { id: 'claude-gpt-6-astra[1m]', display_name: 'GPT-6 Astra (Codex)' },
      { id: 'anthropic-custom', display_name: 'Anthropic Custom' },
    ],
  });
  fs.writeFileSync(file, original);

  const result = runtime.syncGatewayDiscoveryCache({ cachePath: file, models: shimModels() });

  assert.deepEqual(result, { state: 'unchanged', cachePath: file, modelCount: 2 });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('never replaces a discovery cache that belongs to another gateway (SQ-343)', () => {
  const file = cachePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = JSON.stringify({
    baseUrl: 'http://127.0.0.1:4001',
    fetchedAt: 1,
    models: [{ id: 'claude-relay-only', display_name: 'Relay Only' }],
  });
  fs.writeFileSync(file, original);

  const result = runtime.syncGatewayDiscoveryCache({ cachePath: file, models: shimModels() });

  assert.deepEqual(result, { state: 'skipped', reason: 'foreign-cache', cachePath: file, modelCount: 0, foreignBaseUrl: 'http://127.0.0.1:4001' });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('still refreshes a stale cache this gateway wrote under its legacy base URL', () => {
  const file = cachePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ baseUrl: runtime.LEGACY_DEFAULT_BASE_URL, fetchedAt: 1, models: [] }));

  const result = runtime.syncGatewayDiscoveryCache({ cachePath: file, models: shimModels(), now: () => 2 });

  assert.equal(result.state, 'wrote');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).baseUrl, runtime.DEFAULT_BASE_URL);
});

test('does not touch the discovery cache in RC-compatibility mode', () => {
  const file = cachePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'keep-this-cache');

  const result = runtime.syncGatewayDiscoveryCache({
    baseUrl: runtime.COMPAT_BASE_URL,
    cachePath: file,
    models: shimModels(),
  });

  assert.deepEqual(result, { state: 'skipped', reason: 'rc-compatibility', cachePath: file, modelCount: 0 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep-this-cache');
});

test('uses CLAUDE_CONFIG_DIR for the discovery cache', (testContext) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-discovery-config-home-'));
  const configDirectory = path.join(home, 'custom-claude-config');
  testContext.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = spawnGatewayProcessSync(process.execPath, ['-e', [
    `const runtime = require(${JSON.stringify(RUNTIME)});`,
    "runtime.syncGatewayDiscoveryCache({ models: [{ id: 'claude-gpt-6-astra', display_name: 'GPT-6 Astra (Codex)' }] });",
  ].join('')], {
    encoding: 'utf8',
    env: { HOME: home, USERPROFILE: home },
    isolatedOverrides: {
      CLAUDE_CONFIG_DIR: configDirectory,
      CODEX_GATEWAY_PORT: '27321',
    },
  });

  assert.equal(result.status, 0, result.stderr);
  const cache = JSON.parse(fs.readFileSync(path.join(configDirectory, 'cache', 'gateway-models.json'), 'utf8'));
  assert.equal(cache.baseUrl, 'http://127.0.0.1:27321');
  assert.equal(typeof cache.fetchedAt, 'number');
  assert.deepEqual(cache.models, [{ id: 'claude-gpt-6-astra[1m]', display_name: 'GPT-6 Astra (Codex)' }]);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'cache', 'gateway-models.json')), false);
});

test('refreshModels writes the configured gateway discovery cache', async (testContext) => {
  const baseUrl = 'http://127.0.0.1:0';
  const environment = discoveryEnvironment(testContext, baseUrl);
  pinAstraOnly(environment);
  const cache = path.join(environment.CLAUDE_CONFIG_DIR, 'cache', 'gateway-models.json');
  // SQ-19 withholds the Grok rows unless Grok CLI auth is present, and the
  // fixture home has none. Seeding it keeps this test's subject (what
  // refreshModels writes into the cache) covering every backend instead of
  // silently narrowing to Codex. readGrokAuth wants a `https://auth.x.ai::`
  // entry with a non-empty `key`; less than that reads as auth-invalid.
  seedGrokAuth(environment);

  await startGateway(testContext, 'serve-shim', environment);
  testContext.after(() => assert.equal(
    fs.existsSync(environment.HOME),
    false,
    'fixture teardown removes the home after the supervisor and worker exit',
  ));

  await waitUntil(() => fs.existsSync(cache), 'refreshModels did not write the discovery cache');

  const discoveryCache = JSON.parse(fs.readFileSync(cache, 'utf8'));
  assert.equal(discoveryCache.baseUrl, baseUrl);
  assert.deepEqual(discoveryCache.models.map((model) => model.id), [
    'claude-gpt-6-astra[1m]',
    'claude-gpt-6-astra-fast[1m]',
    'claude-gpt-6-astra-ultrafast[1m]',
    'claude-grok-4.5',
  ]);
  assert.deepEqual(discoveryCache.models[0], { id: 'claude-gpt-6-astra[1m]', display_name: 'GPT-6-astra (Codex)' });
});

// SQ-493: the precondition ensure reports is the unpinned Codex account (it
// was claude-code-proxy's ChatGPT sign-in).
test('ensure writes the discovery cache before reporting an unpinned Codex account', async (testContext) => {
  const baseUrl = 'http://127.0.0.1:0';
  const environment = discoveryEnvironment(testContext, baseUrl);
  const cache = path.join(environment.CLAUDE_CONFIG_DIR, 'cache', 'gateway-models.json');
  seedGrokAuth(environment);
  const shim = await startGateway(testContext, 'serve-shim', environment, { codexAccount: false });

  await waitUntil(() => fs.existsSync(cache), 'initial refresh did not write the discovery cache');
  fs.rmSync(cache);

  pinDiscoveredShim(environment, shim.port);

  const result = await runGatewayCommand(testContext, 'ensure', environment);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /No Codex account is pinned for this tree/);
  // SQ-23's regression guard, kept from the simulated-Windows test SQ-36
  // retired: the missing-auth precondition must be what surfaces, never the
  // ownership gate's "could not confirm the owner" refusal firing ahead of it.
  // See the note below this test for why that ordering was ever at risk.
  assert.doesNotMatch(result.stderr, /could not confirm the owner/);
  await waitUntil(() => fs.existsSync(cache), 'ensure did not write the discovery cache');
  assert.match(result.stdout, /discovery cache: (?:wrote \d+ models?|unchanged)/);

  const stopped = await runGatewayCommand(testContext, 'stop', environment);
  assert.equal(stopped.status, 0, stopped.stderr);
});

// Why the doesNotMatch assertion above exists. SQ-23 gated startAll()'s
// lifecycle mutations on confirming who owns the shim's public port. That
// confirmation can itself come back unconfirmable (process inspection times
// out or fails), and unpatched `ensure` called startAll() unconditionally, so
// the ownership refusal ("could not confirm the owner...") fired *before*
// ensure ever reached the missing-auth precondition (now the unpinned Codex account), masking the real,
// unrelated failure. The fix (lib/commands.js `ensure`) skips startAll()
// entirely when a direct, cheap health probe already shows the shim running on
// the current version -- nothing to start or restart, so there is nothing for
// the ownership gate to arbitrate.
//
// A Windows CI runner is where this was first seen, and SQ-36 retired the
// simulated-Windows child that used to reproduce it in a second test here.
// Nothing about the bug is Windows-specific -- the simulation's only purpose
// was to make discovery probes fail, by running them as netstat/PowerShell
// commands absent on this host, and any host whose process inspection
// overruns the probe budget reaches the same "unknown owner" state. So the
// guard moved onto the real-platform test above rather than being deleted
// with the simulation. Note it is a one-way guard: it proves the refusal does
// not pre-empt the auth error, and it is load-sensitive in the other
// direction, because a host slow enough to make ownership unconfirmable will
// fail this test on the status assertion first.

// SQ-534: ensure, doctor and the CLI write and compare the discovery cache in
// their own process, whose Copilot window registry starts empty. Each case
// runs a fresh child (CLAUDE_CONFIG_DIR, STATE and DEFAULT_BASE_URL are
// require-time constants) over a temp home whose $STATE holds a pinned login
// and a seeded copilot-models.json. Nothing reaches GitHub or Copilot: the
// window registration reads that file, and the live list is passed in.
const SQ534_PORT = '27334';
const SQ534_BASE_URL = `http://127.0.0.1:${SQ534_PORT}`;
const SQ534_LOGIN = { githubLogin: 'sq534-octo', githubUserId: 5340 };

function sq534Home(testContext) {
  const { writeAccountPin } = require('../lib/account-pin.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-discovery-sq534-'));
  testContext.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, '.claude', 'model-gateway');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeAccountPin({
    stateDir,
    provider: 'copilot',
    record: { provider: 'copilot', host: 'github.com', ...SQ534_LOGIN, pinnedAt: '2026-12-19T00:00:00.000Z' },
  });
  const row = (id, name, contextWindow) => ({
    id, name, vendor: 'Fixture', endpoints: ['chat'], contextWindow, maxOutput: 16000, tools: true, vision: false, policyState: 'enabled',
  });
  fs.writeFileSync(path.join(stateDir, 'copilot-models.json'), `${JSON.stringify({
    fetchedAt: Date.now(),
    githubLogin: SQ534_LOGIN.githubLogin,
    models: [
      row('gemini-2.5-pro', 'Gemini 2.5 Pro', 1000000),
      row('gpt-5.2', 'GPT-5.2', 400000),
      row('grok-code-fast-1', 'Grok Code Fast 1', 264000),
    ],
  }, null, 2)}\n`, { mode: 0o600 });
  return { home, cache: path.join(home, '.claude', 'cache', 'gateway-models.json') };
}

// The /v1/models list a shim with those windows registered serves: the 1M row
// carries [1m], the 400k and 264k rows do not (SQ-523), and the Codex and
// native Anthropic rows are whatever the shim says.
const SQ534_LIVE = [
  { id: 'claude-gpt-6-astra[1m]', display_name: 'GPT-6-astra (Codex)' },
  { id: 'claude-opus-5[1m]', display_name: 'Claude Opus 5' },
  { id: 'copilot-gemini-2.5-pro[1m]', display_name: 'Copilot · Gemini 2.5 Pro' },
  { id: 'copilot-gpt-5.2', display_name: 'Copilot · GPT-5.2' },
  { id: 'copilot-grok-code-fast-1', display_name: 'Copilot · Grok Code Fast 1' },
];

function sq534Run(home, body) {
  const commandsPath = path.join(__dirname, '..', 'lib', 'commands.js');
  const result = spawnGatewayProcessSync(process.execPath, ['-e', [
    `const commands = require(${JSON.stringify(commandsPath)});`,
    `const live = ${JSON.stringify(SQ534_LIVE)};`,
    `(async () => { ${body} })().catch((error) => { console.error(error.stack); process.exit(1); });`,
  ].join('\n')], {
    encoding: 'utf8',
    env: { HOME: home, USERPROFILE: home },
    isolatedOverrides: {
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CODEX_GATEWAY_PORT: SQ534_PORT,
      ANTHROPIC_BASE_URL: SQ534_BASE_URL,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('SQ-534: the discovery cache keeps each Copilot row\'s [1m] marker from the seeded window, and non-Copilot ids byte for byte', (testContext) => {
  const { home, cache } = sq534Home(testContext);
  const stdout = sq534Run(home, 'commands.writeGatewayDiscoveryCache(live);');
  assert.match(stdout, /discovery cache: wrote 5 models/);
  const written = JSON.parse(fs.readFileSync(cache, 'utf8'));
  assert.equal(written.baseUrl, SQ534_BASE_URL);
  // Every row as the live list has it: copilot-gemini-2.5-pro (1M window)
  // keeps [1m]; copilot-gpt-5.2 (400k) and copilot-grok-code-fast-1 (264k)
  // stay plain; the Codex and native rows are untouched.
  assert.deepEqual(written.models, SQ534_LIVE);
});

test('SQ-534: a Copilot row between 264k and 400k is written without [1m] even when the list it came from carried one', (testContext) => {
  const { home, cache } = sq534Home(testContext);
  // A list (an older shim's) that marked the 264k and 400k rows [1m]: the
  // cache re-derives the marker from the registered window and drops it.
  sq534Run(home, [
    'commands.writeGatewayDiscoveryCache(live.map((model) => (',
    "  /^copilot-(gpt-5\\.2|grok-code-fast-1)$/.test(model.id) ? { ...model, id: `${model.id}[1m]` } : model",
    ')));',
  ].join('\n'));
  const ids = JSON.parse(fs.readFileSync(cache, 'utf8')).models.map((model) => model.id);
  assert.ok(ids.includes('copilot-gpt-5.2'), ids.join(', '));
  assert.ok(ids.includes('copilot-grok-code-fast-1'), ids.join(', '));
  assert.ok(ids.includes('copilot-gemini-2.5-pro[1m]'), ids.join(', '));
  assert.equal(ids.some((id) => /^copilot-(gpt-5\.2|grok-code-fast-1)\[1m\]$/.test(id)), false, ids.join(', '));
});

test('SQ-534: doctor reports "matches live list" for a cache that agrees and "stale" for one missing a Copilot [1m]', (testContext) => {
  const { home, cache } = sq534Home(testContext);
  const matches = sq534Run(home, [
    'commands.writeGatewayDiscoveryCache(live);',
    'await commands.reportGatewayDiscoveryCache({ fetched: live });',
  ].join('\n'));
  assert.match(matches, /discovery cache: .*gateway-models\.json; \d+s old, 5 models; matches live list/);

  // The cache an empty-registry write left behind (the pre-SQ-534 bug): the
  // 1M row without its [1m]. doctor must call it stale, not "matches".
  fs.writeFileSync(cache, `${JSON.stringify({
    baseUrl: SQ534_BASE_URL,
    fetchedAt: Date.now(),
    models: SQ534_LIVE.map((model) => (
      model.id === 'copilot-gemini-2.5-pro[1m]' ? { ...model, id: 'copilot-gemini-2.5-pro' } : model
    )),
  }, null, 2)}\n`);
  const stale = sq534Run(home, 'await commands.reportGatewayDiscoveryCache({ fetched: live });');
  assert.match(stale, /discovery cache: .*gateway-models\.json; \d+s old, 5 models; stale/);
  assert.doesNotMatch(stale, /matches live list/);
});

// -------------------------------------------------- SQ-537 shortcut rows in the picker cache
//
// The id filter above is what keeps this cache to rows Claude Code will route;
// a shortcut name passes none of its tests, so until now a shortcut reached
// GET /v1/models and never the OAuth picker, which reads this file. The widening
// is by ID, for the shortcut rows the shim is advertising, and nothing else.

test('SQ-537: a shortcut row named by id reaches the picker cache, verbatim, and nothing else gets in', () => {
  const file = cachePath();
  const models = [
    ...shimModels(),
    // What applyProfileToRoster appends: the shortcut's picker id, already
    // carrying (or not carrying) its target's [1m] marker.
    { id: 'fast[1m]', display_name: 'fast → GPT-6 Astra (Codex)' },
    // A name the id filter would otherwise drop outright: this is the case the
    // widening exists for.
    { id: 'quick', display_name: 'quick → Copilot · GPT-5.2' },
  ];

  const result = runtime.syncGatewayDiscoveryCache({
    cachePath: file,
    models,
    shortcutIds: ['fast[1m]', 'quick'],
    now: () => 1,
  });

  assert.equal(result.state, 'wrote');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).models, [
    { id: 'claude-gpt-6-astra[1m]', display_name: 'GPT-6 Astra (Codex)' },
    { id: 'anthropic-custom', display_name: 'Anthropic Custom' },
    { id: 'fast[1m]', display_name: 'fast → GPT-6 Astra (Codex)' },
    { id: 'quick', display_name: 'quick → Copilot · GPT-5.2' },
  ]);

  // Without the id list the same rows are filtered exactly as before: the
  // widening covers advertised shortcuts, never an arbitrary id. `gpt-6-astra`
  // is dropped in every case.
  assert.deepEqual(runtime.gatewayDiscoveryModels(models).map((model) => model.id), [
    'claude-gpt-6-astra[1m]', 'anthropic-custom',
  ]);
  assert.deepEqual(runtime.gatewayDiscoveryModels(models, { shortcutIds: ['fast[1m]'] }).map((model) => model.id), [
    'claude-gpt-6-astra[1m]', 'anthropic-custom', 'fast[1m]',
  ], 'a row the list does not name keeps the old treatment');
  assert.deepEqual(runtime.gatewayDiscoveryModels(models, { shortcutIds: ['gpt-6-astra'] }).map((model) => model.id), [
    'claude-gpt-6-astra[1m]', 'anthropic-custom', 'gpt-6-astra',
  ], 'the list is what widens the filter, so it must name only ids the shim advertises');
});

test('SQ-537: the running shim seeds the picker cache with this tree\'s shortcuts, unfiltered by any profile', async (testContext) => {
  const baseUrl = 'http://127.0.0.1:0';
  const environment = discoveryEnvironment(testContext, baseUrl);
  pinAstraOnly(environment);
  const state = path.join(environment.CLAUDE_CONFIG_DIR, 'model-gateway');
  fs.mkdirSync(state, { recursive: true });
  // A tree shortcut and a profile that hides its target: the cache is one file
  // per tree, so it carries the tree roster and the tree shortcut either way.
  fs.writeFileSync(path.join(state, 'model-profiles.json'), JSON.stringify({
    aliases: { fast: 'claude-gpt-6-astra' },
    profiles: { lean: { allow: ['nothing-*'] } },
  }), { mode: 0o600 });
  const cache = path.join(environment.CLAUDE_CONFIG_DIR, 'cache', 'gateway-models.json');

  await startGateway(testContext, 'serve-shim', environment);
  await waitUntil(() => fs.existsSync(cache), 'refreshModels did not write the discovery cache');

  const ids = JSON.parse(fs.readFileSync(cache, 'utf8')).models.map((model) => model.id);
  assert.ok(ids.includes('claude-gpt-6-astra[1m]'), `${ids}`);
  assert.ok(ids.includes('fast[1m]'), `the shortcut reaches the picker cache, with its target's marker: ${ids}`);
});
