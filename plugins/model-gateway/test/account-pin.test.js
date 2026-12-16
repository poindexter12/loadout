'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const util = require('node:util');
const accountPin = require('../lib/account-pin.js');
const codexAuth = require('../lib/codex-auth.js');

const { AccountPinError } = accountPin;
const FAKE_TOKEN = 'gho_FAKEtokenDoNotPrint0123456789abcdef';
const FAKE_BEARER = 'tid=fake;exp=1;sku=fake;8kp=1:FAKEBEARERdonotprint';
const RUNS_AS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'account-pin-test-'));
  t.after(() => {
    // An unreadable fixture must not block cleanup.
    try { fs.chmodSync(path.join(root, 'state', 'copilot-account.json'), 0o600); } catch {}
    try { fs.chmodSync(path.join(root, 'state', 'codex-account.json'), 0o600); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, state: path.join(root, 'state') };
}

// A Copilot-shaped validator: what a provider hands readAccountPin.
function copilotPin(parsed) {
  const valid = parsed.provider === 'copilot'
    && typeof parsed.host === 'string' && parsed.host
    && typeof parsed.githubLogin === 'string' && parsed.githubLogin
    && Number.isInteger(parsed.githubUserId);
  return valid ? { provider: 'copilot', host: parsed.host, githubLogin: parsed.githubLogin, githubUserId: parsed.githubUserId, pinnedAt: parsed.pinnedAt } : null;
}

const RECORD = Object.freeze({ provider: 'copilot', host: 'github.com', githubLogin: 'alice-work', githubUserId: 1234567, pinnedAt: '2026-12-15T00:00:00.000Z' });

function pinFailure(reason) {
  return (error) => {
    assert.ok(error instanceof AccountPinError, `expected AccountPinError, got ${error}`);
    assert.equal(error.code, 'pin_invalid');
    assert.equal(error.provider, 'copilot');
    assert.equal(error.reason, reason);
    return true;
  };
}

test('accountPinPath is <stateDir>/<provider>-account.json and refuses a provider that could escape the state dir', () => {
  assert.equal(accountPin.accountPinPath('/state', 'codex'), path.join('/state', 'codex-account.json'));
  assert.equal(accountPin.accountPinPath('/state', 'copilot'), path.join('/state', 'copilot-account.json'));
  for (const provider of ['../codex', 'co/pilot', 'Codex', '', undefined, 'copilot.json']) {
    assert.throws(() => accountPin.accountPinPath('/state', provider), TypeError, `provider ${JSON.stringify(provider)}`);
  }
  assert.throws(() => accountPin.accountPinPath('', 'codex'), TypeError);
});

test('a pin round-trips through writeAccountPin and readAccountPin, owner-only and replaced atomically', (t) => {
  const { state } = sandbox(t);
  assert.equal(fs.existsSync(state), false, 'the state dir does not exist yet');

  const file = accountPin.writeAccountPin({ stateDir: state, provider: 'copilot', record: RECORD });
  assert.equal(file, path.join(state, 'copilot-account.json'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // Written exactly as given: no fields added, so each provider keeps its shape.
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(RECORD, null, 2) + '\n');
  assert.deepEqual(accountPin.readAccountPin({ stateDir: state, provider: 'copilot', validate: copilotPin }), RECORD);

  // A replacement is a rename onto a new inode, still 0600 even over a looser
  // file, with no temporary file left behind.
  fs.chmodSync(file, 0o644);
  const inodeBefore = fs.statSync(file).ino;
  const replacement = { ...RECORD, githubLogin: 'alice-renamed' };
  accountPin.writeAccountPin({ stateDir: state, provider: 'copilot', record: replacement });
  assert.notEqual(fs.statSync(file).ino, inodeBefore);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(state).filter((name) => name.endsWith('.tmp')), []);
  assert.deepEqual(accountPin.readAccountPin({ stateDir: state, provider: 'copilot', validate: copilotPin }), replacement);

  assert.throws(() => accountPin.writeAccountPin({ stateDir: state, provider: 'copilot', record: null }), TypeError);
  assert.throws(() => accountPin.writeAccountPin({ stateDir: state, provider: 'copilot', record: [RECORD] }), TypeError);
});

test('a missing pin reads as null, and a pin is never returned without a validate callback', (t) => {
  const { state } = sandbox(t);
  assert.equal(accountPin.readAccountPin({ stateDir: state, provider: 'copilot', validate: copilotPin }), null);
  fs.mkdirSync(state);
  assert.equal(accountPin.readAccountPin({ stateDir: state, provider: 'copilot', validate: copilotPin }), null);
  accountPin.writeAccountPin({ stateDir: state, provider: 'copilot', record: RECORD });
  assert.throws(() => accountPin.readAccountPin({ stateDir: state, provider: 'copilot' }), TypeError);
});

test('an invalid pin raises pin_invalid: not JSON, not an object, or rejected by the provider validate', (t) => {
  const { state } = sandbox(t);
  fs.mkdirSync(state);
  const file = path.join(state, 'copilot-account.json');
  const read = () => accountPin.readAccountPin({ stateDir: state, provider: 'copilot', validate: copilotPin });

  fs.writeFileSync(file, '{not json');
  assert.throws(read, pinFailure('malformed'));
  for (const text of ['null', '[]', '"alice"', '42']) {
    fs.writeFileSync(file, text);
    assert.throws(read, pinFailure('malformed'), `pin text ${text}`);
  }
  fs.writeFileSync(file, JSON.stringify({ ...RECORD, githubUserId: 'not-a-number' }));
  assert.throws(read, pinFailure('incomplete'));
  fs.writeFileSync(file, JSON.stringify({ provider: 'copilot' }));
  assert.throws(read, (error) => pinFailure('incomplete')(error) && error.message.includes(file));

  // A pin path that exists but cannot be read is invalid, never "no pin".
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.throws(read, pinFailure('unreadable'));
});

test('an unreadable pin file is pin_invalid, not a missing pin', { skip: RUNS_AS_ROOT && 'root reads mode-000 files' }, (t) => {
  const { state } = sandbox(t);
  const file = accountPin.writeAccountPin({ stateDir: state, provider: 'copilot', record: RECORD });
  fs.chmodSync(file, 0o000);
  assert.throws(
    () => accountPin.readAccountPin({ stateDir: state, provider: 'copilot', validate: copilotPin }),
    (error) => pinFailure('unreadable')(error) && /EACCES/.test(error.message),
  );
});

test('refusePhysicalPath refuses the forbidden dir itself, a symlink to it, and a dir it links to', (t) => {
  const { root } = sandbox(t);
  const home = path.join(root, 'home');
  const forbidden = path.join(home, '.forbidden');
  const dedicated = path.join(root, 'accounts', 'work');
  fs.mkdirSync(forbidden, { recursive: true });
  fs.mkdirSync(dedicated, { recursive: true });
  const refused = (candidate, entry = forbidden) => (error) => {
    assert.ok(error instanceof AccountPinError, `expected AccountPinError, got ${error}`);
    assert.equal(error.code, 'path_refused');
    assert.equal(error.provider, 'copilot');
    assert.equal(error.candidate, candidate);
    assert.equal(error.forbidden, entry);
    return true;
  };
  const refuse = (candidate, list = [forbidden]) => accountPin.refusePhysicalPath({ provider: 'copilot', candidate, forbidden: list });

  // The forbidden dir itself, spelled differently.
  assert.throws(() => refuse(forbidden), refused(forbidden));
  assert.throws(() => refuse(`${forbidden}/`), refused(`${forbidden}/`));
  assert.throws(() => refuse(path.join(home, 'x', '..', '.forbidden')), refused(path.join(home, 'x', '..', '.forbidden')));

  // A symlink pointing at the forbidden dir.
  const alias = path.join(root, 'alias-to-forbidden');
  fs.symlinkSync(forbidden, alias);
  assert.throws(() => refuse(alias), refused(alias));

  // A not-yet-existing path under a symlinked parent resolves through it.
  const homeAlias = path.join(root, 'home-alias');
  fs.symlinkSync(home, homeAlias);
  const missingForbidden = path.join(home, '.not-created-yet');
  const throughAlias = path.join(homeAlias, '.not-created-yet');
  assert.throws(() => refuse(throughAlias, [missingForbidden]), refused(throughAlias, missingForbidden));

  // The forbidden path is itself a symlink to an otherwise dedicated dir, so
  // that dir is physically the forbidden one.
  const linkedHome = path.join(root, 'linked-home');
  fs.mkdirSync(linkedHome);
  const linkedForbidden = path.join(linkedHome, '.forbidden');
  fs.symlinkSync(dedicated, linkedForbidden);
  assert.throws(() => refuse(dedicated, [linkedForbidden]), refused(dedicated, linkedForbidden));

  // An unrelated dir passes and comes back as its physical path.
  assert.equal(refuse(dedicated), fs.realpathSync.native(dedicated));
  assert.equal(refuse(dedicated, []), fs.realpathSync.native(dedicated));
  // No forbidden list is a caller bug, never a silent pass.
  assert.throws(() => accountPin.refusePhysicalPath({ candidate: dedicated }), TypeError);
});

test('an identity mismatch names only the shown fields and never a token, a bearer or a hidden id', () => {
  const pin = { ...RECORD, githubToken: FAKE_TOKEN, bearer: FAKE_BEARER };
  const observed = { githubLogin: 'bob-personal', githubUserId: 7654321, githubToken: `${FAKE_TOKEN}-observed`, bearer: FAKE_BEARER };
  const fields = ['githubLogin', { name: 'githubUserId', show: false }];
  assert.throws(
    () => accountPin.assertPinnedIdentity({ provider: 'copilot', pin, observed, fields }),
    (error) => {
      assert.ok(error instanceof AccountPinError, `expected AccountPinError, got ${error}`);
      assert.equal(error.code, 'identity_mismatch');
      assert.equal(error.provider, 'copilot');
      assert.deepEqual(error.mismatched, ['githubLogin', 'githubUserId']);
      assert.match(error.message, /bob-personal/);
      assert.match(error.message, /alice-work/);
      // Everything the error carries, not only its message.
      const everything = `${error.message}\n${error.stack}\n${util.inspect(error, { depth: 5 })}\n${JSON.stringify(error)}`;
      for (const secret of [FAKE_TOKEN, 'gho_', FAKE_BEARER, 'FAKEBEARER', '1234567', '7654321']) {
        assert.equal(everything.includes(secret), false, `${secret} must not appear: ${everything}`);
      }
      return true;
    },
  );
});

test('a mismatch only in a hidden field is still refused, and says which field without printing it', () => {
  const fields = ['githubLogin', { name: 'githubUserId', show: false }];
  // The same login re-registered as another GitHub user.
  assert.throws(
    () => accountPin.assertPinnedIdentity({ provider: 'copilot', pin: RECORD, observed: { githubLogin: 'alice-work', githubUserId: 999 }, fields }),
    (error) => {
      assert.equal(error.code, 'identity_mismatch');
      assert.deepEqual(error.mismatched, ['githubUserId']);
      assert.match(error.message, /differs in githubUserId/);
      assert.equal(error.message.includes('999'), false);
      assert.equal(error.message.includes('1234567'), false);
      return true;
    },
  );
});

test('assertPinnedIdentity passes a match, uses custom comparisons, and fails closed on missing values', () => {
  const fields = ['githubLogin', { name: 'githubUserId', show: false }];
  assert.equal(accountPin.assertPinnedIdentity({ provider: 'copilot', pin: RECORD, observed: { githubLogin: 'alice-work', githubUserId: 1234567 }, fields }), undefined);

  // A provider-supplied comparison (case-insensitive login).
  const caseless = [{ name: 'githubLogin', equals: (pinned, seen) => typeof seen === 'string' && seen.toLowerCase() === pinned.toLowerCase() }];
  accountPin.assertPinnedIdentity({ provider: 'copilot', pin: RECORD, observed: { githubLogin: 'Alice-Work' }, fields: caseless });

  const mismatch = (code = 'identity_mismatch') => (error) => error instanceof AccountPinError && error.code === code;
  // No observed identity at all.
  assert.throws(() => accountPin.assertPinnedIdentity({ provider: 'copilot', pin: RECORD, observed: null, fields }), mismatch());
  assert.throws(() => accountPin.assertPinnedIdentity({ provider: 'copilot', pin: RECORD, observed: {}, fields }), mismatch());
  // A pin that lacks a compared field matches nothing, even an equally empty observation.
  assert.throws(() => accountPin.assertPinnedIdentity({ provider: 'copilot', pin: { githubLogin: 'alice-work' }, observed: { githubLogin: 'alice-work' }, fields }), mismatch());
  // A non-printable shown value is described, never serialized.
  assert.throws(
    () => accountPin.assertPinnedIdentity({ provider: 'copilot', pin: RECORD, observed: { githubLogin: { token: FAKE_TOKEN } }, fields: ['githubLogin'] }),
    (error) => mismatch()(error) && /\(unprintable\)/.test(error.message) && !error.message.includes(FAKE_TOKEN),
  );

  // An identity check that compares nothing would always pass: refused.
  assert.throws(() => accountPin.assertPinnedIdentity({ provider: 'copilot', pin: RECORD, observed: RECORD, fields: [] }), TypeError);
  assert.throws(() => accountPin.assertPinnedIdentity({ provider: 'copilot', pin: RECORD, observed: RECORD }), TypeError);
  assert.throws(() => accountPin.assertPinnedIdentity({ provider: 'copilot', pin: null, observed: RECORD, fields }), TypeError);
});

// codex-auth.js is built on these mechanics; its own suites (codex-auth,
// codex-routing) pin its behavior unchanged. These cover the seams between the
// two that those suites do not reach.
test('codex-auth reads and writes its pin through account-pin, with its own codes unchanged', (t) => {
  const { root, state } = sandbox(t);
  const codexHome = path.join(root, 'accounts', 'work-codex');
  const homedir = path.join(root, 'home');
  fs.mkdirSync(codexHome, { recursive: true });
  const codexRecord = { codexHome, accountId: 'acct-work-1111', email: 'worker@example.test' };

  assert.equal(codexAuth.codexAccountPath(state), accountPin.accountPinPath(state, 'codex'));
  accountPin.writeAccountPin({ stateDir: state, provider: 'codex', record: codexRecord });
  assert.deepEqual(codexAuth.readCodexAccount(state, { homedir }), codexRecord);

  // Generic pin failures surface as the CodexAccountError codes consumers
  // (catalog, request-worker, doctor) switch on, never as AccountPinError.
  fs.writeFileSync(path.join(state, 'codex-account.json'), '[]');
  assert.throws(() => codexAuth.readCodexAccount(state, { homedir }), (error) => error instanceof codexAuth.CodexAccountError && error.code === 'invalid-pin');
  fs.rmSync(path.join(state, 'codex-account.json'));
  fs.mkdirSync(path.join(state, 'codex-account.json'));
  // Codex has always reported a pin it cannot read at all as unpinned.
  assert.throws(() => codexAuth.readCodexAccount(state, { homedir }), (error) => error instanceof codexAuth.CodexAccountError && error.code === 'unpinned');
});

test('codex-auth still reports an unreadable pin file as unpinned', { skip: RUNS_AS_ROOT && 'root reads mode-000 files' }, (t) => {
  const { root, state } = sandbox(t);
  const codexHome = path.join(root, 'accounts', 'work-codex');
  fs.mkdirSync(codexHome, { recursive: true });
  const file = accountPin.writeAccountPin({ stateDir: state, provider: 'codex', record: { codexHome, accountId: 'acct-work-1111', email: 'worker@example.test' } });
  fs.chmodSync(file, 0o000);
  assert.throws(
    () => codexAuth.readCodexAccount(state, { homedir: path.join(root, 'home') }),
    (error) => error instanceof codexAuth.CodexAccountError && error.code === 'unpinned' && error.message.includes(`${file} is missing`),
  );
});
