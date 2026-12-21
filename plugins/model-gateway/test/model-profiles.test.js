'use strict';

// SQ-536: lib/model-profiles.js, the file reader, the `alias set` name and
// target rules, the resolver and the roster projection. Every case runs against
// a temp state dir created here; nothing reads a real ~/.claude, ~/.iarx,
// ~/.poindexter, ~/.codex or any Copilot token file, and nothing makes a
// network call.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const profiles = require('../lib/model-profiles.js');

const {
  aliasModelIds, aliasPickerId, applyProfileToRoster, bareModelId, modelProfilesPath, prepareAlias,
  readModelProfiles, resolveAlias, validateAliasName, validateAliasTarget, writeModelProfiles,
} = profiles;

// What the shim advertises in these tests: a Codex row with the `[1m]` marker,
// a 400k Copilot row without it, and a Grok row.
const ADVERTISED = Object.freeze([
  'claude-gpt-6-astra[1m]',
  'copilot-gpt-5.2',
  'claude-grok-4.5',
]);

const ROSTER = Object.freeze([
  Object.freeze({ id: 'claude-gpt-6-astra[1m]', display_name: 'GPT-6-astra (Codex)', type: 'model', max_input_tokens: 920000 }),
  Object.freeze({ id: 'copilot-gpt-5.2', display_name: 'Copilot · GPT-5.2', type: 'model', max_input_tokens: 400000 }),
]);

function stateDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-profiles-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRaw(dir, contents) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(modelProfilesPath(dir), typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2));
}

test('a tree with no shortcut file has no shortcuts and reports why', (t) => {
  const dir = stateDir(t);
  const record = readModelProfiles({ stateDir: dir });
  assert.deepEqual(record.aliases, {});
  assert.deepEqual(record.profiles, {});
  assert.equal(record.reason, 'missing');
  assert.equal(record.path, path.join(dir, 'model-profiles.json'));
  assert.equal(resolveAlias('fast', record), null);
  assert.deepEqual(applyProfileToRoster(ROSTER, record), [...ROSTER], 'no shortcuts, no change to the roster');
});

test('reading keeps SQ-537\'s profiles block, stores targets bare, and drops entries alias set would have refused', (t) => {
  const dir = stateDir(t);
  writeRaw(dir, {
    aliases: {
      fast: 'claude-gpt-6-astra[1m]',
      big: '  copilot-gpt-5.2  ',
      opus: 'claude-gpt-6-astra',
      'Fast': 'claude-gpt-6-astra',
      'has space': 'claude-gpt-6-astra',
      'plus+': 'claude-gpt-6-astra',
      empty: '',
      numeric: 42,
    },
    profiles: { web: { aliases: { fast: 'claude-grok-4.5' } } },
  });

  const record = readModelProfiles({ stateDir: dir });
  assert.deepEqual(record.aliases, { fast: 'claude-gpt-6-astra', big: 'copilot-gpt-5.2' }, 'the [1m] marker is not part of the stored target');
  assert.equal(record.reason, null);
  // SQ-537 owns `profiles`; this version carries it verbatim and never reads
  // into it, so a later version's data cannot be dropped by a write from here.
  assert.deepEqual(record.profiles, { web: { aliases: { fast: 'claude-grok-4.5' } } });
  assert.equal(resolveAlias('opus', record), null, 'a Claude Code built-in name never becomes a shortcut, even if the file says so');
  assert.equal(resolveAlias('Fast', record), null);
});

test('the file is never read through a symlink, and a broken file is reported rather than treated as empty', (t) => {
  const dir = stateDir(t);
  const otherTree = stateDir(t);
  writeRaw(otherTree, { aliases: { fast: 'claude-gpt-6-astra' }, profiles: {} });
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(modelProfilesPath(otherTree), modelProfilesPath(dir));

  const linked = readModelProfiles({ stateDir: dir });
  assert.equal(linked.reason, 'symlinked', 'another tree\'s shortcuts are never adopted through a link');
  assert.deepEqual(linked.aliases, {});

  const broken = stateDir(t);
  writeRaw(broken, '{ not json');
  assert.equal(readModelProfiles({ stateDir: broken }).reason, 'malformed');

  const arrayFile = stateDir(t);
  writeRaw(arrayFile, ['fast']);
  assert.equal(readModelProfiles({ stateDir: arrayFile }).reason, 'malformed');
});

// The shim re-reads this file on every /v1/models response, so the read is
// stat-gated. The gate has to notice a change, or `alias set` would need a shim
// restart, which is the whole point of reading it per response.
test('a changed file is re-read without a restart, including a same-size change', (t) => {
  const dir = stateDir(t);
  writeRaw(dir, { aliases: { fast: 'claude-gpt-6-astra' }, profiles: {} });
  assert.deepEqual(readModelProfiles({ stateDir: dir }).aliases, { fast: 'claude-gpt-6-astra' });

  writeRaw(dir, { aliases: { fast: 'claude-gpt-6-astra', big: 'copilot-gpt-5.2' }, profiles: {} });
  assert.deepEqual(readModelProfiles({ stateDir: dir }).aliases, { fast: 'claude-gpt-6-astra', big: 'copilot-gpt-5.2' });

  // Same byte count, later mtime: the stat gate must key on both.
  writeRaw(dir, { aliases: { fast: 'claude-gpt-6-astra', bug: 'copilot-gpt-5.2' }, profiles: {} });
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(modelProfilesPath(dir), later, later);
  assert.deepEqual(readModelProfiles({ stateDir: dir }).aliases, { fast: 'claude-gpt-6-astra', bug: 'copilot-gpt-5.2' });

  fs.rmSync(modelProfilesPath(dir));
  assert.deepEqual(readModelProfiles({ stateDir: dir }).aliases, {}, 'a deleted file does not leave stale shortcuts cached');
});

test('writeModelProfiles replaces the file owner-only and keeps the profiles block', (t) => {
  const dir = stateDir(t);
  writeRaw(dir, { aliases: {}, profiles: { web: { note: 'SQ-537' } } });
  const before = readModelProfiles({ stateDir: dir });

  writeModelProfiles({ aliases: { fast: 'claude-gpt-6-astra' }, profiles: before.profiles }, { stateDir: dir });

  const file = modelProfilesPath(dir);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved, { aliases: { fast: 'claude-gpt-6-astra' }, profiles: { web: { note: 'SQ-537' } } });
  assert.deepEqual(readModelProfiles({ stateDir: dir }).aliases, { fast: 'claude-gpt-6-astra' });
  assert.equal(fs.readdirSync(dir).filter((entry) => entry.endsWith('.tmp')).length, 0, 'the atomic write leaves no temporary file behind');
});

test('a shortcut name must be usable, must not be one Claude Code resolves itself, and must not shadow a real model', () => {
  assert.equal(validateAliasName('fast', { advertisedIds: ADVERTISED }), null);
  assert.equal(validateAliasName('gpt5.2_fast-2', { advertisedIds: ADVERTISED }), null);
  assert.equal(validateAliasName('9', { advertisedIds: ADVERTISED }), null);

  for (const builtIn of ['opus', 'sonnet', 'haiku', 'fable', 'best', 'default', 'opusplan']) {
    const refusal = validateAliasName(builtIn, { advertisedIds: ADVERTISED });
    assert.match(refusal, /Claude Code/, `${builtIn}: ${refusal}`);
    assert.match(refusal, /never reach the gateway/, `${builtIn} refusal says why: ${refusal}`);
  }

  // The shape rules, each with the reason in the message.
  for (const bad of ['fast+', 'fast[1m]', 'two words', 'Fast', '-lead', '.lead', '', 'f'.repeat(33)]) {
    assert.match(String(validateAliasName(bad, { advertisedIds: ADVERTISED })), /shortcut name/, `${JSON.stringify(bad)} is refused`);
  }
  assert.equal(validateAliasName('f'.repeat(32), { advertisedIds: ADVERTISED }), null, '32 characters is the limit, not 31');

  assert.match(validateAliasName('claude-gpt-6-astra', { advertisedIds: ADVERTISED }), /already an advertised gateway model \(claude-gpt-6-astra\[1m\]\)/);
  assert.match(validateAliasName('copilot-gpt-5.2', { advertisedIds: ADVERTISED }), /already an advertised gateway model/);
  assert.match(validateAliasName('claude-codex-auto', { advertisedIds: ADVERTISED }), /dispatch model id/);
  assert.equal(validateAliasName('claude-gpt-6-astra', { advertisedIds: [] }), null, 'the collision rule is about what is advertised now');
});

test('a shortcut target must be advertised now, and is stored without its window marker', () => {
  assert.deepEqual(validateAliasTarget('claude-gpt-6-astra[1m]', { advertisedIds: ADVERTISED }), {
    target: 'claude-gpt-6-astra',
    advertisedId: 'claude-gpt-6-astra[1m]',
  });
  assert.deepEqual(validateAliasTarget('  claude-gpt-6-astra[1M]  ', { advertisedIds: ADVERTISED }).target, 'claude-gpt-6-astra', 'the marker is stripped case-insensitively');
  assert.deepEqual(validateAliasTarget('copilot-gpt-5.2', { advertisedIds: ADVERTISED }), {
    target: 'copilot-gpt-5.2',
    advertisedId: 'copilot-gpt-5.2',
  });
  assert.match(validateAliasTarget('claude-gpt-9', { advertisedIds: ADVERTISED }).message, /not a model this gateway advertises/);
  assert.match(validateAliasTarget('', { advertisedIds: ADVERTISED }).message, /target model id is required/);

  assert.deepEqual(prepareAlias({ name: 'fast', target: 'claude-gpt-6-astra[1m]', advertisedIds: ADVERTISED }), {
    name: 'fast',
    target: 'claude-gpt-6-astra',
    advertisedId: 'claude-gpt-6-astra[1m]',
  });
  assert.match(prepareAlias({ name: 'opus', target: 'claude-gpt-9', advertisedIds: ADVERTISED }).message, /Claude Code/, 'the name is judged before the target');
  assert.match(prepareAlias({ name: 'fast', target: 'claude-gpt-9', advertisedIds: ADVERTISED }).message, /not a model this gateway advertises/);
});

// Claude Code strips `[1m]` client-side: `--model fast[1m]` arrives as model
// `fast` plus the context-1m beta header. The resolver therefore keys on the
// bare name, and tolerates a suffixed id from any other client.
test('resolveAlias keys on the bare name', (t) => {
  const dir = stateDir(t);
  writeModelProfiles({ aliases: { fast: 'claude-gpt-6-astra' }, profiles: {} }, { stateDir: dir });
  const record = readModelProfiles({ stateDir: dir });

  assert.deepEqual(resolveAlias('fast', record), { name: 'fast', target: 'claude-gpt-6-astra' });
  assert.deepEqual(resolveAlias('fast[1m]', record), { name: 'fast', target: 'claude-gpt-6-astra' });
  assert.deepEqual(resolveAlias('fast[1M]', record), { name: 'fast', target: 'claude-gpt-6-astra' });
  assert.equal(resolveAlias('slow', record), null);
  assert.equal(resolveAlias('', record), null);
  assert.equal(resolveAlias(undefined, record), null);
  assert.equal(bareModelId('copilot-gpt-5.2[1m]'), 'copilot-gpt-5.2');
});

test('the roster gains one row per shortcut, borrowing the target\'s window and its [1m] marker', () => {
  const profile = { aliases: { fast: 'claude-gpt-6-astra', big: 'copilot-gpt-5.2', gone: 'claude-gpt-9' } };
  const rows = applyProfileToRoster(ROSTER, profile);

  assert.deepEqual(rows.slice(0, 2), [...ROSTER], 'the gateway\'s own rows are untouched and come first');
  assert.deepEqual(rows.slice(2), [
    // The target row carries `[1m]`, so the shortcut does too: one rule
    // (longContextAliasAllowed), applied once, to the target.
    { id: 'fast[1m]', display_name: 'fast → GPT-6-astra (Codex)', type: 'model', max_input_tokens: 920000 },
    // A 400k Copilot row has no marker, so neither does its shortcut.
    { id: 'big', display_name: 'big → Copilot · GPT-5.2', type: 'model', max_input_tokens: 400000 },
  ]);
  assert.equal(rows.some((row) => row.id.startsWith('gone')), false, 'a shortcut whose target is not advertised is not listed');

  assert.deepEqual(aliasPickerId('fast', 'claude-gpt-6-astra[1m]'), 'fast[1m]');
  assert.deepEqual(aliasPickerId('big', 'copilot-gpt-5.2'), 'big');
  assert.deepEqual(aliasModelIds(ADVERTISED, profile), ['fast[1m]', 'big']);
  assert.deepEqual(aliasModelIds(ROSTER, profile), ['fast[1m]', 'big'], 'rows and bare ids are both accepted');
  assert.deepEqual(aliasModelIds(ADVERTISED, { aliases: {} }), []);
  assert.deepEqual(applyProfileToRoster(ROSTER, { aliases: {} }), [...ROSTER]);
  assert.deepEqual(applyProfileToRoster(null, profile), [], 'no roster, no rows');
});
