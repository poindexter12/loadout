'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  AUTH_STATUS_TTL_MS,
  authCacheKey,
  authCacheName,
  buildWarning,
  detectBillingPath,
  parseAuthStatus,
} = require('../hooks/billing-path-check.js');
const { lockFile, readEntry, writeEntry } = require('../lib/probe-cache.js');

function temporaryDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-billing-path-'));
}

function authStatusResult(status) {
  return { status: 0, stdout: JSON.stringify(status) };
}

test('subscription auth stays silent', (t) => {
  const cacheDirectory = temporaryDirectory();
  t.after(() => fs.rmSync(cacheDirectory, { recursive: true, force: true }));
  let calls = 0;
  const output = buildWarning({ session_id: 'session-subscription' }, {
    environment: {},
    cacheDirectory,
    spawnSync() {
      calls += 1;
      return authStatusResult({ authMethod: 'claude.ai', subscriptionType: 'max' });
    },
  });
  assert.equal(output, '');
  assert.equal(calls, 1);
});

test('API-key auth warns exactly once when a subscription is configured', (t) => {
  const directory = temporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const calls = [];
  const options = {
    environment: { ANTHROPIC_API_KEY: 'private-credential', PATH: process.env.PATH },
    warningStateDirectory: directory,
    cacheDirectory: path.join(directory, 'probe-cache'),
    spawnSync(command, args, spawnOptions) {
      calls.push({ command, args, hasApiKey: Object.hasOwn(spawnOptions.env, 'ANTHROPIC_API_KEY') });
      if (spawnOptions.env.ANTHROPIC_API_KEY) {
        return authStatusResult({ authMethod: 'claude.ai', apiKeySource: 'ANTHROPIC_API_KEY', subscriptionType: null });
      }
      return authStatusResult({ authMethod: 'claude.ai', subscriptionType: 'max' });
    },
  };

  const first = buildWarning({ session_id: 'session-leak' }, options);
  const second = buildWarning({ session_id: 'session-leak' }, options);
  assert.match(first, /PAY-PER-TOKEN BILLING ACTIVE/);
  assert.match(first, /Max subscription/);
  assert.doesNotMatch(first, /private-credential/);
  assert.equal(second, '');
  assert.deepEqual(calls.slice(0, 2).map((call) => call.hasApiKey), [true, false]);
  assert.deepEqual(calls[0].args, ['auth', 'status', '--json']);
});

test('API-key auth without a configured subscription stays silent', () => {
  const subscription = detectBillingPath({
    environment: { ANTHROPIC_API_KEY: 'private-credential' },
    cacheDirectory: false,
    spawnSync(command, args, spawnOptions) {
      return authStatusResult(spawnOptions.env.ANTHROPIC_API_KEY
        ? { apiKeySource: 'ANTHROPIC_API_KEY', subscriptionType: null }
        : { subscriptionType: null });
    },
  });
  assert.equal(subscription, null);
});

test('auth status parser keeps mode metadata only', () => {
  assert.deepEqual(parseAuthStatus(JSON.stringify({
    authMethod: 'claude.ai',
    apiKeySource: 'ANTHROPIC_API_KEY',
    subscriptionType: 'max',
    email: 'private@example.test',
    token: 'private-token',
  })), { apiKeyActive: true, subscriptionType: 'max' });
});

// SQ-481: `claude auth status` boots the whole CLI on every start and resume. The hook now reads it through the
// probe cache: a fresh entry spawns nothing, a stale entry is served while one detached child refreshes it, and a
// change in the auth environment the hook can see is a miss that runs live.
function cacheFixture(t, environment = {}) {
  const root = temporaryDirectory();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDirectory = path.join(root, 'config');
  fs.mkdirSync(configDirectory, { recursive: true });
  const env = { CLAUDE_CONFIG_DIR: configDirectory, ...environment };
  const syncCalls = [];
  const spawned = [];
  return {
    cacheDirectory: path.join(root, 'probe-cache'),
    configDirectory,
    env,
    syncCalls,
    spawned,
    options(overrides = {}) {
      return {
        environment: env,
        cacheDirectory: path.join(root, 'probe-cache'),
        warningStateDirectory: path.join(root, 'warnings'),
        spawnSync(command, args, spawnOptions) {
          syncCalls.push({ hasApiKey: Object.hasOwn(spawnOptions.env, 'ANTHROPIC_API_KEY') });
          return authStatusResult(spawnOptions.env.ANTHROPIC_API_KEY
            ? { apiKeySource: 'ANTHROPIC_API_KEY', subscriptionType: null }
            : { authMethod: 'claude.ai', subscriptionType: 'max' });
        },
        spawn(command, args, spawnOptions) {
          spawned.push({ command, args, spawnOptions });
          return { unref() {} };
        },
        ...overrides,
      };
    },
  };
}

test('SQ-481: a fresh auth-status cache hit spawns no subprocess at all', (t) => {
  const cache = cacheFixture(t);
  assert.equal(detectBillingPath(cache.options()), null);
  assert.equal(cache.syncCalls.length, 1, 'the cold start runs auth status live once');

  assert.equal(detectBillingPath(cache.options()), null);
  assert.equal(cache.syncCalls.length, 1, 'the warm start must not run auth status');
  assert.deepEqual(cache.spawned, [], 'the warm start must not schedule a refresh');
});

test('SQ-481: a fresh cache answers the API-key warning without running auth status', (t) => {
  const cache = cacheFixture(t, { ANTHROPIC_API_KEY: 'private-credential' });
  const first = buildWarning({ session_id: 'cache-a' }, cache.options());
  assert.match(first, /Max subscription/);
  assert.deepEqual(cache.syncCalls.map((call) => call.hasApiKey), [true, false]);

  const second = buildWarning({ session_id: 'cache-b' }, cache.options());
  assert.match(second, /PAY-PER-TOKEN BILLING ACTIVE/);
  assert.equal(cache.syncCalls.length, 2, 'both auth-status answers came from cache');
  assert.deepEqual(cache.spawned, []);
  for (const file of fs.readdirSync(cache.cacheDirectory)) {
    assert.doesNotMatch(fs.readFileSync(path.join(cache.cacheDirectory, file), 'utf8'), /private-credential/);
  }
});

test('SQ-481: a stale auth-status entry is served at once and schedules exactly one detached refresh', (t) => {
  const cache = cacheFixture(t);
  const now = Date.now();
  const name = authCacheName('claude', cache.env);
  const key = authCacheKey('claude', cache.env);
  writeEntry(cache.cacheDirectory, name, key, { apiKeyActive: true, subscriptionType: null }, now - AUTH_STATUS_TTL_MS - 1);

  const options = cache.options({ now, configuredStatus: { apiKeyActive: false, subscriptionType: 'pro' } });
  assert.equal(detectBillingPath(options), 'pro', 'the stale cached answer is used as-is');
  assert.equal(cache.syncCalls.length, 0, 'a stale hit must not block on auth status');
  assert.equal(cache.spawned.length, 1);
  const [refresh] = cache.spawned;
  assert.equal(refresh.command, process.execPath);
  assert.match(refresh.args[0], /probe-cache\.js$/);
  assert.deepEqual(
    { detached: refresh.spawnOptions.detached, stdio: refresh.spawnOptions.stdio },
    { detached: true, stdio: 'ignore' },
  );
  assert.ok(fs.existsSync(lockFile(cache.cacheDirectory, name)), 'the refresh holds the single-flight lock');

  assert.equal(detectBillingPath(options), 'pro');
  assert.equal(cache.spawned.length, 1, 'a second stale read while the refresh runs must not spawn another');
});

test('SQ-481: setting an API key is a cache miss, so the warning never rides a keyless answer', (t) => {
  const cache = cacheFixture(t);
  detectBillingPath(cache.options());
  assert.equal(cache.syncCalls.length, 1);

  cache.env.ANTHROPIC_API_KEY = 'private-credential';
  assert.equal(detectBillingPath(cache.options()), 'max');
  assert.deepEqual(cache.syncCalls.map((call) => call.hasApiKey), [false, true],
    'the keyed start runs live; the configured answer is the keyless entry already cached');
  assert.deepEqual(cache.spawned, []);
});

test('SQ-481: a failed auth status is never fresh: it is served silently and refreshed', (t) => {
  const cache = cacheFixture(t);
  const failing = cache.options({ spawnSync() { cache.syncCalls.push({}); return { status: 1, stdout: '' }; } });
  assert.equal(detectBillingPath(failing), null);
  assert.equal(cache.syncCalls.length, 1);
  assert.equal(readEntry(cache.cacheDirectory, authCacheName('claude', cache.env)).value, null);

  assert.equal(detectBillingPath(failing), null);
  assert.equal(cache.syncCalls.length, 1, 'the failure is served from cache, not re-run inline');
  assert.equal(cache.spawned.length, 1, 'and one background refresh is scheduled');
});

test('SQ-481: a credentials file change invalidates the auth-status key', (t) => {
  const cache = cacheFixture(t);
  const before = authCacheKey('claude', cache.env);
  const credentials = path.join(cache.configDirectory, '.credentials.json');
  fs.writeFileSync(credentials, '{}');
  const after = authCacheKey('claude', cache.env);
  assert.notEqual(before, after);
  assert.equal(authCacheName('claude', cache.env), authCacheName('claude', { ...cache.env }),
    'the entry name tracks only the environment shape');
});
