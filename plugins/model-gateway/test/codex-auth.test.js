'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const codexAuth = require('../lib/codex-auth.js');

const FIXTURES = path.join(__dirname, 'fixtures', 'codex');
const NOW = Date.parse('2026-12-14T12:00:00Z');
const PINNED = { accountId: 'acct-work-1111', email: 'worker@example.test' };
const OTHER = { accountId: 'acct-personal-2222', email: 'personal@example.test' };

// Unsigned JWT-shaped tokens: the module only decodes payloads.
function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`;
}

function idToken({ email, accountId }) {
  return jwt({ email, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } });
}

function accessToken({ accountId, exp, tag }) {
  return jwt({ exp: Math.floor(exp / 1000), tag, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } });
}

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-auth-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homedir = path.join(root, 'home');
  const state = path.join(root, 'state');
  const codexHome = path.join(root, 'accounts', 'work-codex');
  fs.mkdirSync(path.join(homedir, '.codex'), { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  return { root, homedir, state, codexHome };
}

function writeAuth(codexHome, { identity = PINNED, exp, tag = 'a', refreshToken = 'rt-1', extra = {} } = {}) {
  const auth = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken(identity),
      access_token: accessToken({ accountId: identity.accountId, exp, tag }),
      refresh_token: refreshToken,
      account_id: identity.accountId,
    },
    last_refresh: '2026-12-01T00:00:00Z',
    ...extra,
  };
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify(auth, null, 2));
  return auth;
}

function readAuthJson(codexHome) {
  return JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8'));
}

function pinned(codexHome) {
  return { codexHome, ...PINNED };
}

function recordingRequest(respond) {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return respond(url, options, calls.length);
  };
  return { calls, request };
}

function refusesWith(code, pattern) {
  return (error) => {
    assert.ok(error instanceof codexAuth.CodexAccountError, `expected CodexAccountError, got ${error}`);
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  };
}

test('an unpinned tree refuses with the setup command instead of defaulting to any Codex home', (t) => {
  const { state, homedir, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 3600_000 });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  assert.throws(() => codexAuth.readCodexAccount(state, { homedir }), refusesWith('unpinned', /model-gateway codex-account set --codex-home/));
});

test('an incomplete or relative pin refuses as invalid-pin', (t) => {
  const { state, homedir } = sandbox(t);
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'codex-account.json'), JSON.stringify({ codexHome: 'relative/codex', accountId: 'a', email: 'e@x' }));
  assert.throws(() => codexAuth.readCodexAccount(state, { homedir }), refusesWith('invalid-pin'));
  fs.writeFileSync(path.join(state, 'codex-account.json'), '{not json');
  assert.throws(() => codexAuth.readCodexAccount(state, { homedir }), refusesWith('invalid-pin'));
});

test('pinning reads the login, writes codex-account.json, and reads back without consulting CODEX_HOME', (t) => {
  const { state, homedir, codexHome, root } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 3600_000 });
  const decoy = path.join(root, 'decoy');
  fs.mkdirSync(decoy);
  writeAuth(decoy, { identity: OTHER, exp: NOW + 3600_000 });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = decoy;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });

  assert.deepEqual(codexAuth.pinCodexAccount({ statePath: state, codexHome, homedir }), PINNED);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'codex-account.json'), 'utf8')), pinned(codexHome));
  assert.deepEqual(codexAuth.readCodexAccount(state, { homedir }), pinned(codexHome));
});

test('pinning refuses a login with no id_token email', (t) => {
  const { state, homedir, codexHome } = sandbox(t);
  const auth = writeAuth(codexHome, { exp: NOW + 3600_000 });
  delete auth.tokens.id_token;
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify(auth));
  assert.throws(() => codexAuth.pinCodexAccount({ statePath: state, codexHome, homedir }), refusesWith('auth-invalid'));
  assert.equal(fs.existsSync(path.join(state, 'codex-account.json')), false);
});

test('the bare default ~/.codex is refused for pinning and for use, including through symlinks', async (t) => {
  const { state, homedir, root, codexHome } = sandbox(t);
  const bare = path.join(homedir, '.codex');
  writeAuth(bare, { exp: NOW + 3600_000 });

  // Pinning the bare default home.
  assert.throws(() => codexAuth.pinCodexAccount({ statePath: state, codexHome: bare, homedir }), refusesWith('default-home-refused'));
  // Pinning a symlink that points at it.
  const alias = path.join(root, 'alias-to-default');
  fs.symlinkSync(bare, alias);
  assert.throws(() => codexAuth.pinCodexAccount({ statePath: state, codexHome: alias, homedir }), refusesWith('default-home-refused'));
  assert.equal(fs.existsSync(path.join(state, 'codex-account.json')), false, 'nothing may be pinned');

  // A pin file written by hand that names the alias is refused on read and on use.
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'codex-account.json'), JSON.stringify({ codexHome: alias, ...PINNED }));
  assert.throws(() => codexAuth.readCodexAccount(state, { homedir }), refusesWith('default-home-refused'));
  const { calls, request } = recordingRequest(() => assert.fail('no refresh may run'));
  await assert.rejects(codexAuth.codexAccessToken({ account: pinned(alias), now: NOW, request, homedir }), refusesWith('default-home-refused'));
  assert.throws(() => codexAuth.codexModelsFromCache({ codexHome: alias, homedir }), refusesWith('default-home-refused'));
  assert.equal(calls.length, 0);

  // ~/.codex linked TO a dedicated home makes that home the default physically.
  const linkedHome = path.join(root, 'linked-home');
  fs.mkdirSync(linkedHome);
  fs.symlinkSync(codexHome, path.join(linkedHome, '.codex'));
  writeAuth(codexHome, { exp: NOW + 3600_000 });
  assert.throws(() => codexAuth.pinCodexAccount({ statePath: state, codexHome, homedir: linkedHome }), refusesWith('default-home-refused'));
});

test('a fresh token is returned without any refresh request', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  const auth = writeAuth(codexHome, { exp: NOW + 3600_000 });
  const { calls, request } = recordingRequest(() => assert.fail('no refresh may run'));
  const result = await codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir });
  assert.deepEqual(result, { accessToken: auth.tokens.access_token, accountId: PINNED.accountId });
  assert.equal(calls.length, 0);
});

test('identity mismatch on load refuses, naming both identities and never a token', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  const auth = writeAuth(codexHome, { identity: OTHER, exp: NOW + 3600_000 });
  const { calls, request } = recordingRequest(() => assert.fail('no refresh may run'));
  await assert.rejects(
    codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir }),
    (error) => {
      refusesWith('identity-mismatch')(error);
      assert.match(error.message, /personal@example\.test/);
      assert.match(error.message, /worker@example\.test/);
      assert.equal(error.message.includes(auth.tokens.access_token), false);
      assert.equal(error.message.includes(auth.tokens.id_token), false);
      assert.equal(error.message.includes(auth.tokens.refresh_token), false);
      return true;
    },
  );
  assert.equal(calls.length, 0);

  // Same account id, different id_token email: still refused.
  writeAuth(codexHome, { identity: { accountId: PINNED.accountId, email: OTHER.email }, exp: NOW + 3600_000 });
  await assert.rejects(codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir }), refusesWith('identity-mismatch', /personal@example\.test/));
});

// SQ-501 finding 2: after pinning, a removed, malformed or email-less id_token
// was accepted while the account-id claims still matched. An unreadable email
// is a mismatch on every load, the same as at pin time.
test('after pinning, a missing, malformed or email-less id_token is an identity mismatch on every load', async (t) => {
  const { homedir, state, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 3600_000 });
  codexAuth.pinCodexAccount({ statePath: state, codexHome, homedir });
  const { calls, request } = recordingRequest(() => assert.fail('no refresh may run'));
  const variants = {
    removed: (tokens) => { delete tokens.id_token; },
    empty: (tokens) => { tokens.id_token = ''; },
    malformed: (tokens) => { tokens.id_token = 'not-a-jwt'; },
    'undecodable payload': (tokens) => { tokens.id_token = 'aGVhZGVy.%%%.sig'; },
    'no email claim': (tokens) => { tokens.id_token = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: PINNED.accountId } }); },
  };
  for (const [name, mutate] of Object.entries(variants)) {
    writeAuth(codexHome, { exp: NOW + 3600_000 });
    const current = readAuthJson(codexHome);
    mutate(current.tokens);
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify(current));
    assert.equal(current.tokens.account_id, PINNED.accountId, 'the account-id claims still match the pin');
    await assert.rejects(
      codexAuth.codexAccessToken({ account: codexAuth.readCodexAccount(state, { homedir }), now: NOW, request, homedir }),
      refusesWith('identity-mismatch', /a login with no readable id_token email, but this tree is pinned to worker@example\.test/),
      `id_token ${name} must refuse on load`,
    );
    assert.throws(() => codexAuth.verifyCodexAccount(state, { homedir }), refusesWith('identity-mismatch'), `verifyCodexAccount: id_token ${name}`);
  }
  assert.equal(calls.length, 0);
});

// SQ-501 finding 3: identity errors name emails only, never account ids.
test('identity, refresh and proxy refusals name emails and never an account id', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  const noIds = (error) => {
    assert.equal(error.message.includes(PINNED.accountId), false, `no pinned account id: ${error.message}`);
    assert.equal(error.message.includes(OTHER.accountId), false, `no observed account id: ${error.message}`);
    assert.doesNotMatch(error.message, /\(account /);
    return true;
  };
  const { request } = recordingRequest(() => assert.fail('no refresh may run'));

  writeAuth(codexHome, { identity: OTHER, exp: NOW + 3600_000 });
  await assert.rejects(codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir }),
    (error) => refusesWith('identity-mismatch', /personal@example\.test.*worker@example\.test/)(error) && noIds(error));

  // Same email, another ChatGPT account (e.g. a personal plan and a team seat
  // under one address): told apart in words, not by printing the ids.
  writeAuth(codexHome, { identity: { accountId: OTHER.accountId, email: PINNED.email }, exp: NOW + 3600_000 });
  await assert.rejects(codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir }),
    (error) => refusesWith('identity-mismatch', /the same email, but a different ChatGPT account/)(error) && noIds(error));

  writeAuth(codexHome, { exp: NOW - 1000 });
  const failing = recordingRequest(() => ({ status: 500, body: { error: 'server_error' } }));
  await assert.rejects(codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request: failing.request, homedir }),
    (error) => refusesWith('refresh-failed', /worker@example\.test/)(error) && noIds(error));

  assert.throws(() => codexAuth.assertProxyLogin(pinned(codexHome), OTHER.accountId),
    (error) => refusesWith('proxy-identity-mismatch', /worker@example\.test/)(error) && noIds(error));
  assert.throws(() => codexAuth.assertProxyLogin(pinned(codexHome), null),
    (error) => refusesWith('proxy-identity-unreadable', /worker@example\.test/)(error) && noIds(error));
});

// SQ-501 finding 1 (shared surface): claude-code-proxy's `codex auth status`
// prints `Account: <id>`; that id must be the pinned account.
test('claude-code-proxy auth status parsing and the proxy login check', (t) => {
  const { codexHome } = sandbox(t);
  const status = `Account: ${PINNED.accountId}\nExpires: 2026-12-15T00:00:00.000Z (in 3600s)\nStorage: /home/u/.config/claude-code-proxy/codex/auth.json\n`;
  assert.equal(codexAuth.parseProxyAuthStatus(status), PINNED.accountId);
  assert.equal(codexAuth.parseProxyAuthStatus('Not authenticated\n'), null);
  assert.equal(codexAuth.parseProxyAuthStatus(''), null);
  assert.equal(codexAuth.parseProxyAuthStatus(undefined), null);
  assert.equal(codexAuth.parseProxyAuthStatus('Account:\n'), null, 'an empty Account line is unreadable');
  assert.deepEqual(codexAuth.assertProxyLogin(pinned(codexHome), PINNED.accountId), pinned(codexHome));
  assert.throws(() => codexAuth.assertProxyLogin(pinned(codexHome), OTHER.accountId),
    refusesWith('proxy-identity-mismatch', /Unset CODEX_GATEWAY_CODEX_BACKEND/));
  for (const unreadable of [null, undefined, '']) {
    assert.throws(() => codexAuth.assertProxyLogin(pinned(codexHome), unreadable),
      refusesWith('proxy-identity-unreadable', /could not be read.*Refusing the proxy backend/));
  }
});

test('refresh near expiry posts the refresh grant and writes auth.json atomically, preserving other fields', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 60_000, extra: { custom_field: { keep: true } } });
  const authFile = path.join(codexHome, 'auth.json');
  const inodeBefore = fs.statSync(authFile).ino;
  const newAccess = accessToken({ accountId: PINNED.accountId, exp: NOW + 3600_000, tag: 'refreshed' });
  const newId = idToken(PINNED);
  const { calls, request } = recordingRequest(() => ({ status: 200, body: { access_token: newAccess, refresh_token: 'rt-2', id_token: newId, expires_in: 3600 } }));

  const result = await codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir });
  assert.deepEqual(result, { accessToken: newAccess, accountId: PINNED.accountId });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://auth.openai.com/oauth/token');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].body.grant_type, 'refresh_token');
  assert.equal(calls[0].body.client_id, 'app_EMoamEEZ73f0CkXaXp7hrann');
  assert.equal(calls[0].body.refresh_token, 'rt-1');

  const written = readAuthJson(codexHome);
  assert.equal(written.tokens.access_token, newAccess);
  assert.equal(written.tokens.refresh_token, 'rt-2');
  assert.equal(written.tokens.id_token, newId);
  assert.equal(written.tokens.account_id, PINNED.accountId);
  assert.equal(written.auth_mode, 'chatgpt');
  assert.equal(written.OPENAI_API_KEY, null);
  assert.deepEqual(written.custom_field, { keep: true });
  assert.equal(written.last_refresh, new Date(NOW).toISOString());
  // Atomic replace: a new inode by rename, owner-only mode, no temp file left behind.
  assert.notEqual(fs.statSync(authFile).ino, inodeBefore);
  assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(codexHome).filter((name) => name.endsWith('.tmp')), []);
});

test('identity mismatch after refresh refuses and leaves auth.json untouched', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 60_000 });
  const before = fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8');
  const { calls, request } = recordingRequest(() => ({
    status: 200,
    body: {
      access_token: accessToken({ accountId: OTHER.accountId, exp: NOW + 3600_000, tag: 'foreign' }),
      refresh_token: 'rt-foreign',
      id_token: idToken(OTHER),
    },
  }));
  await assert.rejects(
    codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir }),
    refusesWith('identity-mismatch', /personal@example\.test.*worker@example\.test/s),
  );
  assert.equal(calls.length, 1);
  assert.equal(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8'), before);
});

test('rotation race: a token already rotated on disk is used without a refresh request', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  // The caller saw an expiring token, but by the time the refresh runs the
  // Codex CLI has already rotated auth.json.
  writeAuth(codexHome, { exp: NOW + 3600_000, tag: 'rotated-by-cli', refreshToken: 'rt-cli' });
  const rotated = readAuthJson(codexHome).tokens.access_token;
  const { calls, request } = recordingRequest(() => assert.fail('a rotated token must not be refreshed again'));
  const result = await codexAuth.refreshCodexAuth({ account: pinned(codexHome), now: NOW, request, homedir });
  assert.deepEqual(result, { accessToken: rotated, accountId: PINNED.accountId });
  assert.equal(calls.length, 0);
  assert.equal(readAuthJson(codexHome).tokens.refresh_token, 'rt-cli');
});

test('invalid_grant with a newer login on disk recovers with that token', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 60_000, refreshToken: 'rt-old' });
  let newer;
  const { calls, request } = recordingRequest(() => {
    // Another writer rotated the refresh token while our POST was in flight.
    newer = writeAuth(codexHome, { exp: NOW + 3600_000, tag: 'other-writer', refreshToken: 'rt-new' });
    return { status: 400, body: { error: 'invalid_grant' } };
  });
  const result = await codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.refresh_token, 'rt-old');
  assert.deepEqual(result, { accessToken: newer.tokens.access_token, accountId: PINNED.accountId });
});

test('invalid_grant recovery still checks identity on the newer file', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 60_000, refreshToken: 'rt-old' });
  const { request } = recordingRequest(() => {
    writeAuth(codexHome, { identity: OTHER, exp: NOW + 3600_000, refreshToken: 'rt-foreign' });
    return { status: 400, body: { error: 'invalid_grant' } };
  });
  await assert.rejects(codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir }), refusesWith('identity-mismatch'));
});

test('invalid_grant with nothing newer on disk refuses with codex login guidance for the pinned home', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 60_000 });
  const { calls, request } = recordingRequest(() => ({ status: 400, body: { error: 'invalid_grant' } }));
  await assert.rejects(
    codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir }),
    refusesWith('refresh-failed', new RegExp(`CODEX_HOME=${codexHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} codex login`)),
  );
  assert.equal(calls.length, 1);
});

test('a network error during refresh refuses as refresh-failed', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 60_000 });
  const request = async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  await assert.rejects(codexAuth.codexAccessToken({ account: pinned(codexHome), now: NOW, request, homedir }), refusesWith('refresh-failed', /ECONNRESET/));
});

test('concurrent refreshes in one process share a single request', async (t) => {
  const { homedir, codexHome } = sandbox(t);
  writeAuth(codexHome, { exp: NOW + 60_000 });
  const newAccess = accessToken({ accountId: PINNED.accountId, exp: NOW + 3600_000, tag: 'single' });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { calls, request } = recordingRequest(async () => {
    await gate;
    return { status: 200, body: { access_token: newAccess, refresh_token: 'rt-2', id_token: idToken(PINNED) } };
  });
  const account = pinned(codexHome);
  const pending = [1, 2, 3].map(() => codexAuth.codexAccessToken({ account, now: NOW, request, homedir }));
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await Promise.all(pending);
  assert.equal(calls.length, 1);
  for (const result of results) assert.equal(result.accessToken, newAccess);
});

test('models come from the pinned home models_cache.json in priority order', (t) => {
  const { homedir } = sandbox(t);
  const models = codexAuth.codexModelsFromCache({ codexHome: FIXTURES, homedir });
  assert.deepEqual(models.map((model) => model.id), ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-reserve', 'gpt-5.6-luna']);
  const [astra, sol, reserve] = models;
  assert.equal(astra.displayName, 'GPT-6.3-Astra');
  assert.equal(astra.contextWindow, 272000);
  assert.equal(astra.maxContextWindow, 872000);
  assert.deepEqual(astra.serviceTiers, ['priority']);
  assert.deepEqual(astra.speedTiers, ['fast']);
  assert.ok(astra.reasoningLevels.includes('high'));
  assert.deepEqual(astra.inputModalities, ['text', 'image', 'audio']);
  assert.equal(sol.contextWindow, 500000);
  assert.equal(reserve.visibility, 'hide');
});

test('a missing models cache yields no models', (t) => {
  const { homedir, codexHome } = sandbox(t);
  assert.deepEqual(codexAuth.codexModelsFromCache({ codexHome, homedir }), []);
});
