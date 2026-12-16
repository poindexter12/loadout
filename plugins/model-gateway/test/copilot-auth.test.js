'use strict';

// copilot-auth (US-11 contract section B). Every network call goes through an
// injected fetchImpl (a scripted fake GitHub) or an in-process listen(0) HTTP
// stub; nothing here reaches github.com or githubcopilot.com, and every state
// dir is a fresh temp dir, never a real ~/.iarx or ~/.poindexter tree.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const util = require('node:util');
const copilotAuth = require('../lib/copilot-auth.js');

const { CopilotAuthError } = copilotAuth;

const T0 = Date.UTC(2027, 0, 15, 12, 0, 0);
// Every secret in this file carries this marker, so one substring check finds
// any of them in an error, a log entry or a file.
const MARKER = 'SENTINEL';
const TOKEN_ALICE = 'gho_SENTINELaliceGithubToken0001';
const TOKEN_ALICE_2 = 'gho_SENTINELaliceGithubToken0002';
const TOKEN_BOB = 'gho_SENTINELbobGithubToken0001';
const TOKEN_OTHER_ID = 'gho_SENTINELaliceLookalike0001';
const DEVICE_CODE = 'dc_SENTINELdeviceCode0001';
const ALICE = Object.freeze({ login: 'alice-work', id: 1001 });
const BOB = Object.freeze({ login: 'bob-personal', id: 2002 });
const ALICE_LOOKALIKE = Object.freeze({ login: 'alice-work', id: 7777 });

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-auth-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, state: path.join(root, 'state') };
}

function json(status, body) {
  return new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function bearerFor(login, n) {
  return `tid=SENTINEL-${login}-${n};exp=1;sku=monthly_subscriber;8kp=1:0123abcd`;
}

function copilotTokenBody(login, n, now, extra = {}) {
  return {
    token: bearerFor(login, n),
    expires_at: Math.floor(now / 1000) + 1800,
    refresh_in: 1500,
    endpoints: { api: 'https://api.individual.githubcopilot.com' },
    sku: 'monthly_subscriber',
    ...extra,
  };
}

// A scripted GitHub. users maps a GitHub token to the account /user reports
// for it (or a function returning a Response); polls is the queue of device
// token poll responses (bodies, or functions returning a Response); exchange,
// when set, answers copilot_internal/v2/token.
function fakeGitHub({ host = 'github.com', users = {}, polls = [], exchange = null, deviceCode = {} } = {}) {
  const fake = {
    now: T0,
    calls: [],
    users: { ...users },
    polls: [...polls],
    exchange,
    exchanged: 0,
    deviceCode: { device_code: DEVICE_CODE, user_code: 'WDJB-MJHT', verification_uri: `https://${host}/login/device`, expires_in: 900, interval: 5, ...deviceCode },
  };
  fake.count = (pathname) => fake.calls.filter((call) => call.pathname === pathname).length;
  fake.fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const method = init.method || 'GET';
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([key, value]) => [key.toLowerCase(), value]));
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    fake.calls.push({ origin: target.origin, pathname: target.pathname, method, headers, body, redirect: init.redirect, signal: init.signal });
    const token = typeof headers.authorization === 'string' ? headers.authorization.replace(/^token /, '') : null;
    if (target.origin === `https://${host}` && method === 'POST' && target.pathname === '/login/device/code') {
      return json(200, fake.deviceCode);
    }
    if (target.origin === `https://${host}` && method === 'POST' && target.pathname === '/login/oauth/access_token') {
      const next = fake.polls.shift();
      if (!next) throw new Error('fake GitHub: no scripted poll response left');
      return typeof next === 'function' ? next() : json(200, next);
    }
    if (target.origin === `https://api.${host}` && method === 'GET' && target.pathname === '/user') {
      const user = fake.users[token];
      if (typeof user === 'function') return user();
      return user ? json(200, { login: user.login, id: user.id, name: 'Test User' }) : json(401, { message: 'Bad credentials' });
    }
    if (target.origin === `https://api.${host}` && method === 'GET' && target.pathname === '/copilot_internal/v2/token') {
      fake.exchanged += 1;
      const user = fake.users[token];
      if (fake.exchange) return fake.exchange({ token, user, n: fake.exchanged, now: fake.now });
      if (!user || typeof user === 'function') return json(401, { message: 'Bad credentials' });
      return json(200, copilotTokenBody(user.login, fake.exchanged, fake.now));
    }
    throw new Error(`fake GitHub: unexpected ${method} ${target.origin}${target.pathname}`);
  };
  return fake;
}

async function loginAs(fake, state, token, options = {}) {
  fake.polls.push({ access_token: token, token_type: 'bearer', scope: 'read:user' });
  const waits = [];
  const result = await copilotAuth.loginCopilotAccount({
    stateDir: state,
    fetchImpl: fake.fetchImpl,
    onDeviceCode: () => {},
    sleep: async (ms) => { waits.push(ms); },
    ...options,
  });
  return { result, waits };
}

function session(fake, state, now = T0, extra = {}) {
  return copilotAuth.getCopilotSession({ stateDir: state, fetchImpl: fake.fetchImpl, now, ...extra });
}

function authError(code, check = () => {}) {
  return (error) => {
    assert.ok(error instanceof CopilotAuthError, `expected CopilotAuthError ${code}, got ${error && error.stack}`);
    assert.equal(error.code, code, error.message);
    assert.equal(error.provider, 'copilot');
    assert.ok(copilotAuth.COPILOT_AUTH_ERROR_CODES.includes(error.code));
    check(error);
    return true;
  };
}

const pinPath = (state) => path.join(state, 'copilot-account.json');
const tokenPath = (state) => path.join(state, 'copilot', 'github-token.json');
const mode = (file) => fs.statSync(file).mode & 0o777;
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function filesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

test('the device flow asks for a code with the shared client id, polls at its interval, then pins the signed-in identity and saves the token 0600', async (t) => {
  const { state } = sandbox(t);
  const fake = fakeGitHub({
    users: { [TOKEN_ALICE]: ALICE },
    polls: [{ error: 'authorization_pending' }, { error: 'authorization_pending' }, { access_token: TOKEN_ALICE, token_type: 'bearer', scope: 'read:user' }],
  });
  const shown = [];
  const waits = [];
  const result = await copilotAuth.loginCopilotAccount({
    stateDir: state,
    fetchImpl: fake.fetchImpl,
    onDeviceCode: (info) => shown.push(info),
    sleep: async (ms) => { waits.push(ms); },
  });

  assert.deepEqual(result, { githubLogin: 'alice-work', host: 'github.com' });
  assert.deepEqual(shown, [{ verificationUri: 'https://github.com/login/device', userCode: 'WDJB-MJHT', expiresIn: 900 }]);
  assert.deepEqual(waits, [5000, 5000, 5000], 'one interval before each poll');

  const [codeCall, ...afterCode] = fake.calls;
  assert.equal(`${codeCall.origin}${codeCall.pathname}`, 'https://github.com/login/device/code');
  assert.deepEqual(codeCall.body, { client_id: 'Iv1.b507a08c87ecfe98', scope: 'read:user' });
  const polls = afterCode.filter((call) => call.pathname === '/login/oauth/access_token');
  assert.equal(polls.length, 3);
  for (const poll of polls) {
    assert.equal(poll.origin, 'https://github.com');
    assert.deepEqual(poll.body, { client_id: 'Iv1.b507a08c87ecfe98', device_code: DEVICE_CODE, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
  }
  const userCall = fake.calls.find((call) => call.pathname === '/user');
  assert.equal(userCall.origin, 'https://api.github.com');
  assert.equal(userCall.headers.authorization, `token ${TOKEN_ALICE}`);
  assert.equal(fake.count('/copilot_internal/v2/token'), 0, 'login pins; it does not exchange');
  assert.ok(fake.calls.every((call) => call.redirect === 'error'), 'no request follows a redirect with a token on it');

  // The pin: exactly the contract shape, owner-only.
  assert.equal(mode(pinPath(state)), 0o600);
  const pin = readJson(pinPath(state));
  assert.deepEqual(Object.keys(pin).sort(), ['githubLogin', 'githubUserId', 'host', 'pinnedAt', 'provider']);
  assert.deepEqual({ ...pin, pinnedAt: undefined }, { provider: 'copilot', host: 'github.com', githubLogin: 'alice-work', githubUserId: 1001, pinnedAt: undefined });
  assert.ok(!Number.isNaN(Date.parse(pin.pinnedAt)));
  assert.equal(copilotAuth.copilotAccountPath(state), pinPath(state));

  // The token: only in $STATE/copilot/github-token.json, 0600, in a 0700 dir.
  assert.equal(copilotAuth.copilotTokenPath(state), tokenPath(state));
  assert.equal(mode(tokenPath(state)), 0o600);
  assert.equal(mode(path.dirname(tokenPath(state))), 0o700);
  assert.equal(readJson(tokenPath(state)).token, TOKEN_ALICE);
  const holding = filesUnder(state).filter((file) => fs.readFileSync(file, 'utf8').includes(MARKER));
  assert.deepEqual(holding, [tokenPath(state)], 'the GitHub token is stored in the token file and nowhere else');
  assert.deepEqual(filesUnder(state).filter((file) => file.endsWith('.tmp')), []);
});

test('slow_down lengthens the poll interval to the one GitHub sends, or by five seconds when it sends none', async (t) => {
  const { state } = sandbox(t);
  const fake = fakeGitHub({
    users: { [TOKEN_ALICE]: ALICE },
    polls: [
      { error: 'authorization_pending' },
      { error: 'slow_down', interval: 10 },
      { error: 'authorization_pending' },
      { error: 'slow_down' },
      { access_token: TOKEN_ALICE, token_type: 'bearer', scope: 'read:user' },
    ],
  });
  const waits = [];
  const logs = [];
  await copilotAuth.loginCopilotAccount({
    stateDir: state,
    fetchImpl: fake.fetchImpl,
    onDeviceCode: () => {},
    sleep: async (ms) => { waits.push(ms); },
    log: (entry) => logs.push(entry),
  });
  assert.deepEqual(waits, [5000, 5000, 10000, 10000, 15000]);
  assert.deepEqual(logs.filter((entry) => entry.event === 'copilot.login.slow_down').map((entry) => entry.interval), [10, 15]);
});

test('an expired device code refuses device_flow_expired and saves nothing', async (t) => {
  const { root } = sandbox(t);

  // GitHub says so.
  const serverSide = path.join(root, 'server-side');
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE }, polls: [{ error: 'authorization_pending' }, { error: 'expired_token' }] });
  await assert.rejects(
    copilotAuth.loginCopilotAccount({ stateDir: serverSide, fetchImpl: fake.fetchImpl, onDeviceCode: () => {}, sleep: async () => {} }),
    authError('device_flow_expired'),
  );
  assert.equal(fake.count('/user'), 0);
  assert.deepEqual(filesUnder(serverSide), []);

  // The code's own lifetime runs out while GitHub still says pending: no
  // poll past expires_in.
  const localSide = path.join(root, 'local-side');
  const pending = fakeGitHub({ deviceCode: { expires_in: 10, interval: 5 }, polls: [{ error: 'authorization_pending' }, { error: 'authorization_pending' }] });
  const waits = [];
  await assert.rejects(
    copilotAuth.loginCopilotAccount({ stateDir: localSide, fetchImpl: pending.fetchImpl, onDeviceCode: () => {}, sleep: async (ms) => { waits.push(ms); } }),
    authError('device_flow_expired'),
  );
  assert.deepEqual(waits, [5000, 5000]);
  assert.equal(pending.count('/login/oauth/access_token'), 2);
  assert.deepEqual(filesUnder(localSide), []);
});

test('a denied sign-in refuses device_flow_denied and saves nothing', async (t) => {
  const { state } = sandbox(t);
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE }, polls: [{ error: 'authorization_pending' }, { error: 'access_denied' }] });
  await assert.rejects(
    copilotAuth.loginCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, onDeviceCode: () => {}, sleep: async () => {} }),
    authError('device_flow_denied'),
  );
  assert.equal(fake.count('/user'), 0);
  assert.deepEqual(filesUnder(state), []);
});

test('login is abortable: an abort while waiting to poll rejects with the abort and saves nothing', async (t) => {
  const { root } = sandbox(t);
  const state = path.join(root, 'waiting');
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE }, polls: [{ access_token: TOKEN_ALICE }] });
  const controller = new AbortController();
  // The real (default) sleep: 5 s interval, aborted 10 ms in.
  await assert.rejects(
    copilotAuth.loginCopilotAccount({
      stateDir: state,
      fetchImpl: fake.fetchImpl,
      signal: controller.signal,
      onDeviceCode: () => { setTimeout(() => controller.abort(), 10); },
    }),
    (error) => error?.name === 'AbortError',
  );
  assert.equal(fake.count('/login/oauth/access_token'), 0);
  assert.deepEqual(filesUnder(state), []);

  // Already aborted: nothing is requested at all.
  const early = fakeGitHub();
  await assert.rejects(
    copilotAuth.loginCopilotAccount({ stateDir: path.join(root, 'early'), fetchImpl: early.fetchImpl, signal: AbortSignal.abort(), onDeviceCode: () => {} }),
    (error) => error?.name === 'AbortError',
  );
  assert.equal(early.calls.length, 0);
});

test('device flow and /user failures during login are exchange_failed and save nothing', async (t) => {
  const { root } = sandbox(t);
  const cases = [
    ['device code refused', { deviceCode: { device_code: undefined, error: 'device_flow_disabled' } }, /device_flow_disabled/],
    ['unknown poll error', { polls: [{ error: 'incorrect_client_credentials' }] }, /incorrect_client_credentials/],
    ['poll HTTP 500', { polls: [() => json(500, { message: 'oops' })] }, /HTTP 500/],
    ['/user rejects the new token', { polls: [{ access_token: TOKEN_ALICE }] }, /HTTP 401/],
    ['/user returns no login', { polls: [{ access_token: TOKEN_ALICE }], users: { [TOKEN_ALICE]: () => json(200, { id: 1001 }) } }, /no usable login/],
  ];
  for (const [name, options, pattern] of cases) {
    const state = path.join(root, name.replace(/\W+/g, '-'));
    const fake = fakeGitHub(options);
    await assert.rejects(
      copilotAuth.loginCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, onDeviceCode: () => {}, sleep: async () => {} }),
      authError('exchange_failed', (error) => assert.match(error.message, pattern, name)),
      name,
    );
    assert.deepEqual(filesUnder(state), [], name);
  }
});

test('signing in again as the pinned account replaces the token, keeps the pin, and the next session uses the new token', async (t) => {
  const { state } = sandbox(t);
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE, [TOKEN_ALICE_2]: ALICE } });
  await loginAs(fake, state, TOKEN_ALICE);
  const pinBefore = fs.readFileSync(pinPath(state), 'utf8');
  const first = await session(fake, state, T0);
  assert.equal(first.bearer, bearerFor('alice-work', 1));

  const { result } = await loginAs(fake, state, TOKEN_ALICE_2);
  assert.deepEqual(result, { githubLogin: 'alice-work', host: 'github.com' });
  assert.equal(fs.readFileSync(pinPath(state), 'utf8'), pinBefore, 'the same account keeps its pin (and pinnedAt)');
  assert.equal(readJson(tokenPath(state)).token, TOKEN_ALICE_2);
  assert.equal(mode(tokenPath(state)), 0o600);

  // Well inside the first session's refresh_in, yet not served from cache:
  // that session was exchanged with the replaced token.
  const second = await session(fake, state, T0 + 1000);
  assert.equal(fake.exchanged, 2);
  assert.equal(second.bearer, bearerFor('alice-work', 2));
  const lastExchange = fake.calls.filter((call) => call.pathname === '/copilot_internal/v2/token').at(-1);
  assert.equal(lastExchange.headers.authorization, `token ${TOKEN_ALICE_2}`);
});

test('signing in as another account refuses pinned_to_other_account unless replace, and never saves the other token', async (t) => {
  const { root } = sandbox(t);
  const state = path.join(root, 'tree');
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE, [TOKEN_BOB]: BOB, [TOKEN_OTHER_ID]: ALICE_LOOKALIKE } });
  await loginAs(fake, state, TOKEN_ALICE);
  const pinBefore = fs.readFileSync(pinPath(state), 'utf8');

  await assert.rejects(loginAs(fake, state, TOKEN_BOB), authError('pinned_to_other_account', (error) => {
    assert.match(error.message, /pinned to GitHub login alice-work on github\.com, but you signed in as bob-personal/);
    assert.match(error.message, /--replace/);
    assert.equal(error.githubLogin, 'alice-work');
  }));
  assert.equal(fs.readFileSync(pinPath(state), 'utf8'), pinBefore);
  assert.equal(readJson(tokenPath(state)).token, TOKEN_ALICE, 'the other account\'s token is discarded');

  // The same login with a different user id is another account too.
  await assert.rejects(loginAs(fake, state, TOKEN_OTHER_ID), authError('pinned_to_other_account', (error) => {
    assert.match(error.message, /user id differs/);
    assert.doesNotMatch(error.message, /7777|1001/, 'user ids are never printed');
  }));
  assert.equal(readJson(tokenPath(state)).token, TOKEN_ALICE);

  // replace:true re-pins.
  const { result } = await loginAs(fake, state, TOKEN_BOB, { replace: true });
  assert.deepEqual(result, { githubLogin: 'bob-personal', host: 'github.com' });
  assert.deepEqual({ ...readJson(pinPath(state)), pinnedAt: undefined }, { provider: 'copilot', host: 'github.com', githubLogin: 'bob-personal', githubUserId: 2002, pinnedAt: undefined });
  assert.equal(mode(pinPath(state)), 0o600);
  assert.equal(readJson(tokenPath(state)).token, TOKEN_BOB);

  // Another host is another account: refused before the user is asked to sign in.
  const callsBefore = fake.calls.length;
  await assert.rejects(
    copilotAuth.loginCopilotAccount({ stateDir: state, host: 'acme.ghe.com', fetchImpl: fake.fetchImpl, onDeviceCode: () => {}, sleep: async () => {} }),
    authError('pinned_to_other_account', (error) => assert.match(error.message, /bob-personal on github\.com/)),
  );
  assert.equal(fake.calls.length, callsBefore);

  // An unreadable pin cannot be confirmed to be the same account.
  fs.writeFileSync(pinPath(state), '{not json');
  await assert.rejects(
    copilotAuth.loginCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, onDeviceCode: () => {}, sleep: async () => {} }),
    authError('pinned_to_other_account', (error) => assert.equal(error.reason, 'pin_malformed')),
  );
  assert.equal(fake.calls.length, callsBefore);
  await loginAs(fake, state, TOKEN_ALICE, { replace: true });
  assert.equal(readJson(pinPath(state)).githubLogin, 'alice-work');
});

test('each refresh re-checks the pinned login and user id, and a mismatch refuses identity_mismatch without exchanging', async (t) => {
  const { root } = sandbox(t);

  // The login behind the saved token changed.
  const changed = path.join(root, 'login-changed');
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(fake, changed, TOKEN_ALICE);
  await session(fake, changed, T0);
  fake.users[TOKEN_ALICE] = BOB;
  await session(fake, changed, T0 + 1000);
  assert.equal(fake.count('/user'), 2, 'inside refresh_in the cached session is served without a lookup');
  await assert.rejects(session(fake, changed, T0 + 1500 * 1000), authError('identity_mismatch', (error) => {
    assert.match(error.message, /signs in as bob-personal, but this tree is pinned to alice-work on github\.com/);
    assert.deepEqual(error.mismatched, ['githubLogin', 'githubUserId']);
    assert.equal(error.githubLogin, 'alice-work');
  }));
  assert.equal(fake.exchanged, 1, 'no Copilot token is exchanged for the wrong account');
  // The refused session is gone: an earlier `now` does not bring it back.
  await assert.rejects(session(fake, changed, T0 + 2000), authError('identity_mismatch'));
  assert.equal(fake.exchanged, 1);

  // The same user id under a new login (a rename) is refused too: the pin is
  // the login AND the id.
  const renamed = path.join(root, 'login-renamed');
  const rename = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(rename, renamed, TOKEN_ALICE);
  rename.users[TOKEN_ALICE] = { login: 'alice-renamed', id: ALICE.id };
  await assert.rejects(session(rename, renamed, T0), authError('identity_mismatch', (error) => {
    assert.deepEqual(error.mismatched, ['githubLogin']);
    assert.match(error.message, /signs in as alice-renamed, but this tree is pinned to alice-work/);
  }));
  assert.equal(rename.exchanged, 0);

  // Same login, different GitHub account (user id).
  const lookalike = path.join(root, 'same-login-other-id');
  const other = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(other, lookalike, TOKEN_ALICE);
  other.users[TOKEN_ALICE] = ALICE_LOOKALIKE;
  await assert.rejects(session(other, lookalike, T0), authError('identity_mismatch', (error) => {
    assert.deepEqual(error.mismatched, ['githubUserId']);
    assert.match(error.message, /signs in as alice-work, but as a different GitHub account \(the user id differs\)/);
    assert.doesNotMatch(error.message, /7777|1001/);
  }));
  assert.equal(other.exchanged, 0);
});

test('two trees in one process never share a session, and a token copied between trees is refused', async (t) => {
  const { root } = sandbox(t);
  const work = path.join(root, 'work-state');
  const personal = path.join(root, 'personal-state');
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE, [TOKEN_BOB]: BOB } });
  await loginAs(fake, work, TOKEN_ALICE);
  await loginAs(fake, personal, TOKEN_BOB);

  const workSession = await session(fake, work, T0);
  assert.equal(workSession.githubLogin, 'alice-work');
  assert.equal(workSession.bearer, bearerFor('alice-work', 1));
  // The work tree's session is warm; the personal tree still does its own
  // identity check and exchange with its own token.
  const personalSession = await session(fake, personal, T0);
  assert.equal(personalSession.githubLogin, 'bob-personal');
  assert.equal(personalSession.bearer, bearerFor('bob-personal', 2));
  const exchanges = fake.calls.filter((call) => call.pathname === '/copilot_internal/v2/token');
  assert.deepEqual(exchanges.map((call) => call.headers.authorization), [`token ${TOKEN_ALICE}`, `token ${TOKEN_BOB}`]);

  // Both now cached, each its own.
  assert.equal((await session(fake, work, T0 + 1)).bearer, workSession.bearer);
  assert.equal((await session(fake, personal, T0 + 1)).bearer, personalSession.bearer);
  assert.equal(fake.exchanged, 2);

  // Dropping one tree's session leaves the other's alone.
  copilotAuth.invalidateCopilotSession({ stateDir: work });
  assert.equal((await session(fake, personal, T0 + 2)).bearer, personalSession.bearer);
  assert.equal(fake.exchanged, 2);
  assert.equal((await session(fake, work, T0 + 2)).bearer, bearerFor('alice-work', 3));

  // Concurrent first sessions for two fresh trees stay apart.
  const third = path.join(root, 'third');
  const fourth = path.join(root, 'fourth');
  await loginAs(fake, third, TOKEN_ALICE);
  await loginAs(fake, fourth, TOKEN_BOB);
  const [thirdSession, fourthSession] = await Promise.all([session(fake, third, T0), session(fake, fourth, T0)]);
  assert.equal(thirdSession.githubLogin, 'alice-work');
  assert.equal(fourthSession.githubLogin, 'bob-personal');
  assert.notEqual(thirdSession.bearer, fourthSession.bearer);

  // The work tree's token copied into the personal tree (pinned to bob) is
  // refused there, while the work tree keeps working.
  fs.copyFileSync(tokenPath(work), tokenPath(personal));
  await assert.rejects(session(fake, personal, T0 + 3), authError('identity_mismatch', (error) => {
    assert.match(error.message, /signs in as alice-work, but this tree is pinned to bob-personal/);
  }));
  assert.equal((await session(fake, work, T0 + 3)).githubLogin, 'alice-work');
});

test('a session is cached until refresh_in, refreshed (with an identity check) from then on, and shared by concurrent callers', async (t) => {
  const { root } = sandbox(t);
  const state = path.join(root, 'tree');
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(fake, state, TOKEN_ALICE);

  const first = await session(fake, state, T0);
  assert.equal(first.githubLogin, 'alice-work');
  assert.equal(first.apiBase, 'https://api.individual.githubcopilot.com');
  assert.equal(first.expiresAt, (Math.floor(T0 / 1000) + 1800) * 1000);
  assert.equal(fake.count('/user'), 2, 'one lookup at login, one before the exchange');
  assert.equal(fake.exchanged, 1);

  const justBefore = await session(fake, state, T0 + 1500 * 1000 - 1);
  assert.equal(justBefore.bearer, first.bearer);
  assert.equal(fake.count('/user'), 2);
  assert.equal(fake.exchanged, 1);

  fake.now = T0 + 1500 * 1000;
  const refreshed = await session(fake, state, fake.now);
  assert.equal(refreshed.bearer, bearerFor('alice-work', 2));
  assert.equal(refreshed.expiresAt, (Math.floor(fake.now / 1000) + 1800) * 1000);
  assert.equal(fake.count('/user'), 3, 'the refresh re-checked the identity');
  assert.equal(fake.exchanged, 2);

  // A token that expires before its refresh_in is refreshed at expiry.
  const shortLived = path.join(root, 'short-lived');
  const short = fakeGitHub({
    users: { [TOKEN_ALICE]: ALICE },
    exchange: ({ user, n, now }) => json(200, copilotTokenBody(user.login, n, now, { expires_at: Math.floor(now / 1000) + 60, refresh_in: 3000 })),
  });
  await loginAs(short, shortLived, TOKEN_ALICE);
  await session(short, shortLived, T0);
  await session(short, shortLived, T0 + 59 * 1000);
  assert.equal(short.exchanged, 1);
  short.now = T0 + 60 * 1000;
  await session(short, shortLived, short.now);
  assert.equal(short.exchanged, 2);

  // Concurrent callers for one tree share one lookup and one exchange.
  const busy = path.join(root, 'busy');
  const shared = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(shared, busy, TOKEN_ALICE);
  const sessions = await Promise.all([session(shared, busy, T0), session(shared, busy, T0), session(shared, busy, T0)]);
  assert.equal(shared.exchanged, 1);
  assert.equal(shared.count('/user'), 2);
  assert.ok(sessions.every((each) => each.bearer === sessions[0].bearer));
});

test('not_pinned and not_logged_in refuse before any network call', async (t) => {
  const { root } = sandbox(t);
  const offline = { fetchImpl: async () => { throw new Error('no network call was expected'); } };

  const empty = path.join(root, 'empty');
  await assert.rejects(copilotAuth.getCopilotSession({ stateDir: empty, now: T0, ...offline }), authError('not_pinned', (error) => {
    assert.equal(error.reason, 'pin_missing');
    assert.match(error.message, /model-gateway copilot-account login/);
  }));

  const state = path.join(root, 'tree');
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(fake, state, TOKEN_ALICE);
  fs.rmSync(tokenPath(state));
  await assert.rejects(copilotAuth.getCopilotSession({ stateDir: state, now: T0, ...offline }), authError('not_logged_in', (error) => {
    assert.equal(error.reason, 'missing');
    assert.equal(error.githubLogin, 'alice-work');
    assert.match(error.message, /pinned to GitHub login alice-work on github\.com/);
  }));

  fs.mkdirSync(path.dirname(tokenPath(state)), { recursive: true });
  fs.writeFileSync(tokenPath(state), JSON.stringify({ host: 'github.com' }));
  await assert.rejects(copilotAuth.getCopilotSession({ stateDir: state, now: T0, ...offline }), authError('not_logged_in', (error) => assert.equal(error.reason, 'malformed')));

  fs.writeFileSync(tokenPath(state), JSON.stringify({ host: 'acme.ghe.com', token: TOKEN_ALICE }));
  await assert.rejects(copilotAuth.getCopilotSession({ stateDir: state, now: T0, ...offline }), authError('not_logged_in', (error) => assert.equal(error.reason, 'host_mismatch')));

  for (const [text, reason] of [['{not json', 'pin_malformed'], [JSON.stringify({ provider: 'copilot', host: 'github.com', githubLogin: 'alice-work' }), 'pin_incomplete']]) {
    fs.writeFileSync(pinPath(state), text);
    await assert.rejects(copilotAuth.getCopilotSession({ stateDir: state, now: T0, ...offline }), authError('not_pinned', (error) => assert.equal(error.reason, reason)));
  }

  // A token GitHub no longer accepts: not logged in, found by the lookup.
  const revoked = path.join(root, 'revoked');
  const gone = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(gone, revoked, TOKEN_ALICE);
  delete gone.users[TOKEN_ALICE];
  await assert.rejects(session(gone, revoked, T0), authError('not_logged_in', (error) => assert.equal(error.reason, 'token_rejected')));
  assert.equal(gone.exchanged, 0);
});

// SQ-517: two trees pinned to the SAME login and user id. Tree B holds its own
// token; tree A's credentials point at B's through a symlink. The identity
// check alone cannot tell them apart, so the read itself must refuse.
async function twinTrees(t) {
  const { root } = sandbox(t);
  const treeA = path.join(root, 'state-A');
  const treeB = path.join(root, 'state-B');
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE, [TOKEN_ALICE_2]: ALICE } });
  await loginAs(fake, treeA, TOKEN_ALICE);
  await loginAs(fake, treeB, TOKEN_ALICE_2);
  assert.deepEqual(readJson(pinPath(treeA)).githubUserId, readJson(pinPath(treeB)).githubUserId);
  return { fake, treeA, treeB };
}

function assertNoSecret(error) {
  assert.ok(!error.message.includes(MARKER), `a secret leaked into: ${error.message}`);
  assert.ok(!util.inspect(error).includes(MARKER), 'a secret leaked into the inspected error');
}

test('a $STATE/copilot that is a symlink to another tree (same pinned identity) is refused before any fetch, and logout unlinks only the link', async (t) => {
  const { fake, treeA, treeB } = await twinTrees(t);
  const storeA = path.join(treeA, 'copilot');
  fs.rmSync(storeA, { recursive: true });
  fs.symlinkSync(path.join(treeB, 'copilot'), storeA, 'dir');
  const before = fake.calls.length;

  await assert.rejects(session(fake, treeA, T0), authError('not_logged_in', (error) => {
    assert.equal(error.reason, 'store_symlinked');
    assert.ok(error.message.includes(storeA), error.message);
    assert.match(error.message, /is a symlink, not this tree's own directory/);
    assertNoSecret(error);
  }));
  assert.equal(fake.calls.length, before, 'no /user lookup or token exchange may run with the other tree\'s token');
  assert.equal(fake.exchanged, 0);
  assert.deepEqual(await copilotAuth.showCopilotAccount({ stateDir: treeA }), { pinned: true, githubLogin: 'alice-work', host: 'github.com', token: 'missing' });

  // Login refuses to write its token through the link.
  await assert.rejects(loginAs(fake, treeA, TOKEN_ALICE), /not a plain directory of this tree/);
  assert.equal(readJson(tokenPath(treeB)).token, TOKEN_ALICE_2);

  // Logout removes tree A's link, never tree B's token behind it.
  assert.deepEqual(copilotAuth.logoutCopilotAccount({ stateDir: treeA }), { tokenRemoved: true, pinRemoved: true });
  assert.equal(fs.existsSync(storeA), false);
  assert.equal(readJson(tokenPath(treeB)).token, TOKEN_ALICE_2);
  assert.equal((await session(fake, treeB, T0)).githubLogin, 'alice-work');
  const exchanges = fake.calls.filter((call) => call.pathname === '/copilot_internal/v2/token');
  assert.deepEqual(exchanges.map((call) => call.headers.authorization), [`token ${TOKEN_ALICE_2}`]);
});

test('a symlinked token file or pin file is refused, not followed, before any fetch', async (t) => {
  const { fake, treeA, treeB } = await twinTrees(t);
  fs.rmSync(tokenPath(treeA));
  fs.symlinkSync(tokenPath(treeB), tokenPath(treeA));
  const before = fake.calls.length;

  await assert.rejects(session(fake, treeA, T0), authError('not_logged_in', (error) => {
    assert.equal(error.reason, 'token_symlinked');
    assert.ok(error.message.includes(tokenPath(treeA)), error.message);
    assert.match(error.message, /is a symlink, not this tree's own file/);
    assertNoSecret(error);
  }));
  assert.equal(fake.calls.length, before);
  assert.equal((await copilotAuth.showCopilotAccount({ stateDir: treeA })).token, 'missing');

  // Logging in again replaces the link with tree A's own file; B is untouched.
  await loginAs(fake, treeA, TOKEN_ALICE);
  assert.equal(fs.lstatSync(tokenPath(treeA)).isSymbolicLink(), false);
  assert.equal(readJson(tokenPath(treeA)).token, TOKEN_ALICE);
  assert.equal(readJson(tokenPath(treeB)).token, TOKEN_ALICE_2);

  // A pin that is a symlink to another tree's pin names no account here.
  fs.rmSync(pinPath(treeA));
  fs.symlinkSync(pinPath(treeB), pinPath(treeA));
  const pinned = fake.calls.length;
  assert.throws(() => copilotAuth.readCopilotPin({ stateDir: treeA }), authError('not_pinned', (error) => {
    assert.equal(error.reason, 'pin_symlinked');
    assert.ok(error.message.includes(pinPath(treeA)), error.message);
    assert.match(error.message, /a symlink, not this tree's own file/);
  }));
  await assert.rejects(session(fake, treeA, T0 + 1), authError('not_pinned', (error) => assert.equal(error.reason, 'pin_symlinked')));
  assert.equal(fake.calls.length, pinned);
});

test('the token exchange maps 401/404 to no_seat or exchange_failed by status and body', async (t) => {
  const { state } = sandbox(t);
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(fake, state, TOKEN_ALICE);
  const cases = [
    [404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' }, 'no_seat'],
    [404, { message: 'Bad credentials' }, 'exchange_failed'],
    [401, { message: 'Bad credentials' }, 'exchange_failed'],
    [401, {}, 'exchange_failed'],
    [401, { error_details: { title: 'Copilot access', message: 'You do not have access to GitHub Copilot.' } }, 'no_seat'],
    [403, { message: 'Resource not accessible by integration' }, 'exchange_failed'],
    [403, { message: 'GitHub Copilot is not enabled for this account' }, 'no_seat'],
    [429, { message: 'API rate limit exceeded' }, 'exchange_failed'],
    [500, null, 'exchange_failed'],
    [200, { expires_at: Math.floor(T0 / 1000) + 1800 }, 'exchange_failed'],
    [200, { token: bearerFor('alice-work', 0), expires_at: Math.floor(T0 / 1000) - 10 }, 'exchange_failed'],
  ];
  for (const [status, body, code] of cases) {
    fake.exchange = () => json(status, body);
    await assert.rejects(session(fake, state, T0), authError(code, (error) => {
      assert.match(error.message, new RegExp(`HTTP ${status}|already expired`));
      assert.match(error.message, /alice-work on github\.com/);
      assert.equal(error.githubLogin, 'alice-work');
    }), `HTTP ${status} ${JSON.stringify(body)}`);
  }

  fake.exchange = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
  await assert.rejects(session(fake, state, T0), authError('exchange_failed', (error) => assert.match(error.message, /ECONNRESET/)));
});

test('apiBase comes from endpoints.api, falls back to the seat\'s base, and never uses an untrusted endpoint', async (t) => {
  const { state } = sandbox(t);
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(fake, state, TOKEN_ALICE);
  const cases = [
    [{ endpoints: { api: 'https://api.business.githubcopilot.com/' } }, 'https://api.business.githubcopilot.com', 'business'],
    [{ endpoints: undefined, sku: 'copilot_for_business_seat' }, 'https://api.business.githubcopilot.com', 'business'],
    [{ endpoints: undefined, sku: 'copilot_enterprise_seat' }, 'https://api.enterprise.githubcopilot.com', 'enterprise'],
    [{ endpoints: undefined, sku: 'monthly_subscriber' }, 'https://api.githubcopilot.com', 'individual'],
    [{ endpoints: { api: 'https://copilot.example.com' }, sku: 'monthly_subscriber' }, 'https://api.githubcopilot.com', 'individual'],
    [{ endpoints: { api: 'http://api.githubcopilot.com' }, sku: 'copilot_enterprise_seat' }, 'https://api.enterprise.githubcopilot.com', 'enterprise'],
    [{ endpoints: { api: 'https://api.githubcopilot.com.example.net' }, sku: 'monthly_subscriber' }, 'https://api.githubcopilot.com', 'individual'],
  ];
  for (const [extra, apiBase, seat] of cases) {
    copilotAuth.invalidateCopilotSession({ stateDir: state });
    fake.exchange = ({ user, n, now }) => json(200, copilotTokenBody(user.login, n, now, extra));
    const logs = [];
    const current = await session(fake, state, T0, { log: (entry) => logs.push(entry) });
    assert.equal(current.apiBase, apiBase, JSON.stringify(extra));
    assert.equal((await copilotAuth.showCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0 })).seat, seat, JSON.stringify(extra));
    const untrusted = typeof extra.endpoints?.api === 'string' && apiBase !== extra.endpoints.api.replace(/\/$/, '');
    assert.equal(logs.some((entry) => entry.event === 'copilot.session.untrusted_api_endpoint'), untrusted, JSON.stringify(extra));
  }
});

test('showCopilotAccount is offline unless fetchImpl is given, and then reports the seat', async (t) => {
  const { root } = sandbox(t);
  const state = path.join(root, 'tree');
  assert.deepEqual(await copilotAuth.showCopilotAccount({ stateDir: state }), { pinned: false, token: 'missing' });

  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(fake, state, TOKEN_ALICE);
  const callsAfterLogin = fake.calls.length;
  assert.deepEqual(await copilotAuth.showCopilotAccount({ stateDir: state }), { pinned: true, githubLogin: 'alice-work', host: 'github.com', token: 'present' });
  assert.equal(fake.calls.length, callsAfterLogin, 'offline show makes no request');

  assert.deepEqual(
    await copilotAuth.showCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0 }),
    { pinned: true, githubLogin: 'alice-work', host: 'github.com', token: 'present', seat: 'individual' },
  );

  copilotAuth.invalidateCopilotSession({ stateDir: state });
  fake.exchange = () => json(404, { message: 'Not Found' });
  assert.equal((await copilotAuth.showCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0 })).seat, 'none');
  fake.exchange = () => json(502, {});
  assert.equal((await copilotAuth.showCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0 })).seat, 'unknown');

  fake.exchange = null;
  fake.users[TOKEN_ALICE] = BOB;
  await assert.rejects(copilotAuth.showCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0 }), authError('identity_mismatch'));

  fs.rmSync(tokenPath(state));
  const before = fake.calls.length;
  assert.deepEqual(
    await copilotAuth.showCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0 }),
    { pinned: true, githubLogin: 'alice-work', host: 'github.com', token: 'missing' },
  );
  assert.equal(fake.calls.length, before);

  fs.writeFileSync(pinPath(state), '[]');
  await assert.rejects(copilotAuth.showCopilotAccount({ stateDir: state }), authError('not_pinned', (error) => assert.equal(error.reason, 'pin_malformed')));
});

test('logout removes the token and the pin and drops the cached session', async (t) => {
  const { state } = sandbox(t);
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE } });
  await loginAs(fake, state, TOKEN_ALICE);
  await session(fake, state, T0);

  assert.deepEqual(copilotAuth.logoutCopilotAccount({ stateDir: state }), { tokenRemoved: true, pinRemoved: true });
  assert.equal(fs.existsSync(tokenPath(state)), false);
  assert.equal(fs.existsSync(pinPath(state)), false);
  const before = fake.calls.length;
  await assert.rejects(session(fake, state, T0 + 1), authError('not_pinned'));
  assert.equal(fake.calls.length, before);
  assert.deepEqual(copilotAuth.logoutCopilotAccount({ stateDir: state }), { tokenRemoved: false, pinRemoved: false });
});

test('copilotHeaders are the VS Code Copilot Chat editor headers with a fresh request id', () => {
  const bearer = 'tid=example;exp=1:abc';
  const headers = copilotAuth.copilotHeaders({ bearer, initiator: 'user', vision: false, intent: 'conversation-panel' });
  assert.equal(headers.authorization, `Bearer ${bearer}`);
  assert.equal(headers['copilot-integration-id'], 'vscode-chat');
  assert.match(headers['editor-version'], /^vscode\/\d+\.\d+\.\d+$/);
  assert.match(headers['editor-plugin-version'], /^copilot-chat\/\d+\.\d+\.\d+$/);
  assert.match(headers['user-agent'], /^GitHubCopilotChat\/\d+\.\d+\.\d+$/);
  assert.equal(headers['openai-intent'], 'conversation-panel');
  assert.equal(headers['x-initiator'], 'user');
  assert.match(headers['x-github-api-version'], /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(headers['content-type'], 'application/json');
  assert.equal('copilot-vision-request' in headers, false);
  assert.match(headers['x-request-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const agent = copilotAuth.copilotHeaders({ bearer, initiator: 'agent', vision: true, intent: 'messages-proxy' });
  assert.equal(agent['x-initiator'], 'agent');
  assert.equal(agent['copilot-vision-request'], 'true');
  assert.equal(agent['openai-intent'], 'messages-proxy');
  assert.equal(agent['x-interaction-type'], 'messages-proxy');
  assert.notEqual(agent['x-request-id'], headers['x-request-id']);
  assert.equal(copilotAuth.copilotHeaders({ bearer })['x-initiator'], 'user');

  assert.throws(() => copilotAuth.copilotHeaders({ initiator: 'user' }), TypeError);
  assert.throws(() => copilotAuth.copilotHeaders({ bearer: 'a\nb' }), TypeError);
  assert.throws(() => copilotAuth.copilotHeaders({ bearer, initiator: 'system' }), TypeError);
  assert.throws(() => copilotAuth.copilotHeaders({ bearer, vision: 'yes' }), TypeError);
  assert.throws(() => copilotAuth.copilotHeaders({ bearer, intent: 'Bad Intent\r\n' }), TypeError);
});

test('only github.com or a ghe.com tenant is accepted, and the hosts override needs an injected fetchImpl', async (t) => {
  const { root } = sandbox(t);
  for (const host of ['github.example.com', 'api.github.com', 'ghe.com', 'evil.com/x.ghe.com', '']) {
    await assert.rejects(
      copilotAuth.loginCopilotAccount({ stateDir: path.join(root, 'bad'), host, fetchImpl: async () => { throw new Error('unexpected request'); }, onDeviceCode: () => {} }),
      TypeError,
      host,
    );
  }
  await assert.rejects(
    copilotAuth.loginCopilotAccount({ stateDir: path.join(root, 'bad'), hosts: { github: 'http://127.0.0.1:1' }, onDeviceCode: () => {} }),
    /hosts override is for tests only/,
  );
  await assert.rejects(copilotAuth.loginCopilotAccount({ host: 'github.com', onDeviceCode: () => {} }), TypeError, 'stateDir is required');
  assert.deepEqual(filesUnder(path.join(root, 'bad')), []);

  // A GHE.com data-residency tenant: its own api host and Copilot API base.
  const tenant = path.join(root, 'tenant');
  const fake = fakeGitHub({
    host: 'acme.ghe.com',
    users: { [TOKEN_ALICE]: ALICE },
    exchange: ({ user, n, now }) => json(200, copilotTokenBody(user.login, n, now, { endpoints: undefined, sku: undefined })),
  });
  const { result } = await loginAs(fake, tenant, TOKEN_ALICE, { host: 'Acme.GHE.com' });
  assert.deepEqual(result, { githubLogin: 'alice-work', host: 'acme.ghe.com' });
  assert.equal(readJson(pinPath(tenant)).host, 'acme.ghe.com');
  const current = await session(fake, tenant, T0);
  assert.equal(current.apiBase, 'https://copilot-api.acme.ghe.com');
  assert.ok(fake.calls.filter((call) => call.pathname === '/user').every((call) => call.origin === 'https://api.acme.ghe.com'));
  assert.equal((await copilotAuth.showCopilotAccount({ stateDir: tenant, fetchImpl: fake.fetchImpl, now: T0 })).seat, 'enterprise');
});

test('end to end over HTTP: a listen(0) GitHub stub drives login and the exchange through the real fetch', async (t) => {
  const { state } = sandbox(t);
  const requests = [];
  let polls = 0;
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: text ? JSON.parse(text) : undefined });
      const send = (status, body) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      const token = String(request.headers.authorization || '').replace(/^token /, '');
      if (request.method === 'POST' && request.url === '/login/device/code') {
        return send(200, { device_code: DEVICE_CODE, user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
      }
      if (request.method === 'POST' && request.url === '/login/oauth/access_token') {
        polls += 1;
        return send(200, polls === 1 ? { error: 'authorization_pending' } : { access_token: TOKEN_ALICE, token_type: 'bearer', scope: 'read:user' });
      }
      if (request.method === 'GET' && request.url === '/user') {
        return token === TOKEN_ALICE ? send(200, { login: ALICE.login, id: ALICE.id }) : send(401, { message: 'Bad credentials' });
      }
      if (request.method === 'GET' && request.url === '/copilot_internal/v2/token') {
        return token === TOKEN_ALICE ? send(200, copilotTokenBody(ALICE.login, 1, Date.now())) : send(401, { message: 'Bad credentials' });
      }
      return send(404, { message: 'Not Found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const hosts = { github: base, api: base, copilotApi: `${base}/copilot` };

  const result = await copilotAuth.loginCopilotAccount({
    stateDir: state,
    fetchImpl: globalThis.fetch,
    hosts,
    onDeviceCode: () => {},
    sleep: async () => {},
  });
  assert.deepEqual(result, { githubLogin: 'alice-work', host: 'github.com' });
  const current = await copilotAuth.getCopilotSession({ stateDir: state, fetchImpl: globalThis.fetch, hosts });
  assert.equal(current.bearer, bearerFor('alice-work', 1));
  assert.equal(current.apiBase, `${base}/copilot`);

  assert.deepEqual(requests.map((each) => `${each.method} ${each.url}`), [
    'POST /login/device/code',
    'POST /login/oauth/access_token',
    'POST /login/oauth/access_token',
    'GET /user',
    'GET /user',
    'GET /copilot_internal/v2/token',
  ]);
  assert.equal(requests[0].headers['content-type'], 'application/json');
  assert.equal(requests[0].headers.accept, 'application/json');
  assert.deepEqual(requests[0].body, { client_id: 'Iv1.b507a08c87ecfe98', scope: 'read:user' });
  assert.equal(requests[0].headers.authorization, undefined, 'the device flow carries no token');
  assert.equal(requests[3].headers.authorization, `token ${TOKEN_ALICE}`);
  const exchange = requests[5];
  assert.equal(exchange.headers.authorization, `token ${TOKEN_ALICE}`);
  assert.match(exchange.headers['editor-version'], /^vscode\//);
  assert.match(exchange.headers['editor-plugin-version'], /^copilot-chat\//);
  assert.match(exchange.headers['user-agent'], /^GitHubCopilotChat\//);
  assert.ok(exchange.headers['x-github-api-version']);
});

test('no GitHub token, device code or Copilot bearer ever appears in a thrown error or a log entry', async (t) => {
  const { root } = sandbox(t);
  const errors = [];
  const logs = [];
  const log = (entry) => logs.push(entry);
  const capture = async (promise) => {
    try { return await promise; } catch (error) { errors.push(error); return undefined; }
  };
  let tree = 0;
  const fresh = () => path.join(root, `tree-${tree += 1}`);
  const echo = (status) => () => json(status, { message: `Bad token ${TOKEN_ALICE} / ${bearerFor('alice-work', 9)}`, error: TOKEN_ALICE, error_details: { message: DEVICE_CODE } });
  const login = (fake, stateDir, options = {}) => copilotAuth.loginCopilotAccount({ stateDir, fetchImpl: fake.fetchImpl, onDeviceCode: () => {}, sleep: async () => {}, log, ...options });

  // Login failures, including servers that echo secrets back.
  for (const polls of [[{ error: 'access_denied' }], [{ error: 'expired_token' }], [{ error: TOKEN_ALICE }], [echo(500)], [{ error: `slow_down ${DEVICE_CODE}` }]]) {
    await capture(login(fakeGitHub({ polls }), fresh()));
  }
  await capture(login(fakeGitHub({ deviceCode: { device_code: undefined, error: TOKEN_ALICE } }), fresh()));
  await capture(login(fakeGitHub({ polls: [{ access_token: TOKEN_ALICE }], users: { [TOKEN_ALICE]: echo(401) } }), fresh()));
  await capture(login(fakeGitHub({ polls: [{ access_token: TOKEN_ALICE }], users: { [TOKEN_ALICE]: echo(500) } }), fresh()));
  const network = { fetchImpl: async () => { throw Object.assign(new Error(`connect failed for ${TOKEN_ALICE}`), { code: TOKEN_ALICE, cause: { code: TOKEN_ALICE } }); } };
  await capture(login(network, fresh()));

  // A successful login, then every session failure on that tree.
  const state = fresh();
  const fake = fakeGitHub({ users: { [TOKEN_ALICE]: ALICE, [TOKEN_BOB]: BOB } });
  fake.polls.push({ access_token: TOKEN_ALICE });
  await capture(login(fake, state));
  fake.polls.push({ access_token: TOKEN_BOB });
  await capture(login(fake, state));
  const ok = await copilotAuth.getCopilotSession({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0, log });
  assert.equal(ok.bearer, bearerFor('alice-work', 1), 'the bearer is readable where it is needed');
  for (const view of [util.inspect(ok, { depth: Infinity }), JSON.stringify(ok), String(Object.keys(ok))]) {
    assert.ok(!view.includes(MARKER) && !view.includes('tid='), `a session view leaked the bearer: ${view}`);
  }
  for (const exchange of [echo(404), echo(401), echo(403), echo(500), () => { throw Object.assign(new Error(`reset ${TOKEN_ALICE}`), { code: TOKEN_ALICE }); }]) {
    copilotAuth.invalidateCopilotSession({ stateDir: state });
    fake.exchange = exchange;
    await capture(copilotAuth.getCopilotSession({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0, log }));
  }
  fake.exchange = null;
  copilotAuth.invalidateCopilotSession({ stateDir: state });
  fake.users[TOKEN_ALICE] = BOB;
  await capture(copilotAuth.getCopilotSession({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0, log }));
  await capture(copilotAuth.showCopilotAccount({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0, log }));
  fake.users[TOKEN_ALICE] = echo(401);
  await capture(copilotAuth.getCopilotSession({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0, log }));
  fs.rmSync(tokenPath(state));
  await capture(copilotAuth.getCopilotSession({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0, log }));
  copilotAuth.logoutCopilotAccount({ stateDir: state });
  await capture(copilotAuth.getCopilotSession({ stateDir: state, fetchImpl: fake.fetchImpl, now: T0, log }));

  const codes = new Set(errors.map((error) => error.code));
  for (const code of copilotAuth.COPILOT_AUTH_ERROR_CODES) {
    assert.ok(codes.has(code), `the sweep exercised ${code}`);
  }
  assert.ok(logs.length >= 5, 'the sweep produced log entries');
  const views = [
    ...errors.flatMap((error) => [error.message, String(error), error.stack, util.inspect(error, { depth: Infinity, showHidden: true }), JSON.stringify(error)]),
    ...logs.flatMap((entry) => [JSON.stringify(entry), util.inspect(entry, { depth: Infinity, showHidden: true })]),
  ];
  for (const view of views) {
    assert.equal(typeof view, 'string');
    for (const secret of [MARKER, 'gho_', 'tid=']) {
      assert.ok(!view.includes(secret), `leaked ${secret}: ${view.slice(0, 200).replace(new RegExp(MARKER, 'g'), '<marker>')}`);
    }
  }
});
