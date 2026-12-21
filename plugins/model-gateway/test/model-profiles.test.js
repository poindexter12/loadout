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
  aliasModelIds, aliasPickerId, applyProfileToRoster, bareModelId, effectiveAliases, matchesModelPattern,
  modelProfilesPath, prepareAlias, profileFor, profileList, profileShowsModel,
  readModelProfiles, resolveAlias, validateAliasName, validateAliasTarget, validateProfileName,
  validateProfilePattern, writeModelProfiles,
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

// -------------------------------------------------- SQ-537 per-project profiles

const GROK_ROW = Object.freeze({ id: 'claude-grok-4.5', display_name: 'Grok 4.5', type: 'model', max_input_tokens: 256000 });
const FULL_ROSTER = Object.freeze([...ROSTER, GROK_ROW]);

test('a shortcut name may not shadow one of this tree\'s effective Claude pins', () => {
  const pinValues = ['claude-opus-5[1m]', 'claude-sonnet-5[1m]', 'claude-fable-5-1[1m]'];
  // The pins are native Anthropic ids the gateway passes through, so they are
  // not in the advertised roster and only this rule catches them.
  assert.equal(ADVERTISED.includes('claude-opus-5'), false);
  const refusal = validateAliasName('claude-opus-5', { advertisedIds: ADVERTISED, pinValues });
  assert.match(refusal, /effective Claude pins \(claude-opus-5\[1m\]\)/, refusal);
  assert.match(refusal, /rerouted/, refusal);
  assert.equal(validateAliasName('claude-opus-5', { advertisedIds: ADVERTISED }), null, 'the rule is about the pins it was given');
  assert.equal(validateAliasName('fast', { advertisedIds: ADVERTISED, pinValues }), null);
  assert.match(prepareAlias({ name: 'claude-sonnet-5', target: 'copilot-gpt-5.2', advertisedIds: ADVERTISED, pinValues }).message, /effective Claude pins/);
});

test('a profile name takes the shortcut shape but none of its collisions, and a pattern is a bare-id glob', () => {
  assert.equal(validateProfileName('web'), null);
  assert.equal(validateProfileName('opus'), null, 'a profile is never a model id, so a built-in model name is fine');
  assert.equal(validateProfileName('copilot-gpt-5.2'), null);
  for (const bad of ['', 'Web', 'two words', 'web+', 'web[1m]', '-web', 'w'.repeat(33)]) {
    assert.match(String(validateProfileName(bad)), /profile name/, JSON.stringify(bad));
  }
  assert.match(validateProfileName('Web'), /x-model-gateway-profile/, 'the refusal names the header the value travels in');

  assert.equal(validateProfilePattern('copilot-*'), null);
  assert.equal(validateProfilePattern('*'), null);
  assert.equal(validateProfilePattern('claude-gpt-6-astra'), null);
  for (const bad of ['', '  ', 'copilot *', 'copilot-*[1m]', 'Copilot-*']) {
    assert.ok(validateProfilePattern(bad), JSON.stringify(bad));
  }
  assert.match(validateProfilePattern('copilot-*[1m]'), /stripped before matching/);
});

test('patterns are simple globs over the bare id, so the [1m] marker never has to be written', () => {
  assert.equal(matchesModelPattern('copilot-*', 'copilot-gpt-5.2'), true);
  assert.equal(matchesModelPattern('copilot-*', 'claude-gpt-6-astra[1m]'), false);
  assert.equal(matchesModelPattern('claude-gpt-6-astra', 'claude-gpt-6-astra[1m]'), true, 'the marker is stripped before matching');
  assert.equal(matchesModelPattern('*astra*', 'claude-gpt-6-astra[1m]'), true);
  assert.equal(matchesModelPattern('*', 'anything'), true);
  // A dot is a literal, not "any character": `copilot-gpt-5.2` must not match a
  // pattern written for a different model.
  assert.equal(matchesModelPattern('copilot-gpt-5.2', 'copilot-gpt-562'), false);
  assert.equal(matchesModelPattern('', 'copilot-gpt-5.2'), false);
});

test('deny wins over allow, and an empty or missing allow means everything', () => {
  const record = {
    aliases: {},
    profiles: {
      web: { allow: ['copilot-*'], deny: ['copilot-gpt-*'] },
      'deny-only': { deny: ['*grok*'] },
      empty: {},
      broken: ['copilot-*'],
    },
  };
  const web = profileFor(record, 'web');
  assert.deepEqual([web.allow, web.deny, web.aliases], [['copilot-*'], ['copilot-gpt-*'], {}]);
  assert.equal(profileShowsModel(web, 'copilot-claude-sonnet-4.5'), true);
  assert.equal(profileShowsModel(web, 'copilot-gpt-5.2'), false, 'deny wins over allow');
  assert.equal(profileShowsModel(web, 'claude-grok-4.5'), false, 'an allow list hides everything it does not name');

  const denyOnly = profileFor(record, 'deny-only');
  assert.equal(profileShowsModel(denyOnly, 'copilot-gpt-5.2'), true, 'no allow means everything');
  assert.equal(profileShowsModel(denyOnly, 'claude-grok-4.5'), false);

  assert.equal(profileShowsModel(profileFor(record, 'empty'), 'claude-grok-4.5'), true);
  assert.equal(profileShowsModel(null, 'claude-grok-4.5'), true, 'no profile, no filtering');
  assert.equal(profileFor(record, 'broken'), null, 'a profile that is not an object is not a profile');
  assert.equal(profileFor(record, 'missing'), null);
  assert.equal(profileFor(record, 'Web'), null, 'an unusable name can never name a profile');
  assert.deepEqual(profileList(record).map(({ name }) => name), ['deny-only', 'empty', 'web']);
  assert.deepEqual(profileList({ aliases: {}, profiles: null }), []);
});

test('a profile shortcut overrides a tree shortcut of the same name, for that profile only', (t) => {
  const dir = stateDir(t);
  writeRaw(dir, {
    aliases: { fast: 'claude-gpt-6-astra', big: 'copilot-gpt-5.2' },
    profiles: { web: { aliases: { fast: 'claude-grok-4.5', opus: 'copilot-gpt-5.2' } } },
  });
  const record = readModelProfiles({ stateDir: dir });

  assert.deepEqual(effectiveAliases(record), { fast: 'claude-gpt-6-astra', big: 'copilot-gpt-5.2' });
  assert.deepEqual(effectiveAliases(record, 'web'), { fast: 'claude-grok-4.5', big: 'copilot-gpt-5.2' }, 'a built-in name in a profile is dropped exactly as it is at tree level');
  assert.deepEqual(effectiveAliases(record, 'missing'), record.aliases, 'an unknown profile adds nothing');

  assert.deepEqual(resolveAlias('fast', record), { name: 'fast', target: 'claude-gpt-6-astra' });
  assert.deepEqual(resolveAlias('fast', record, { profile: 'web' }), { name: 'fast', target: 'claude-grok-4.5' });
  assert.deepEqual(resolveAlias('fast[1m]', record, { profile: 'web' }), { name: 'fast', target: 'claude-grok-4.5' });
  assert.deepEqual(resolveAlias('big', record, { profile: 'web' }), { name: 'big', target: 'copilot-gpt-5.2' }, 'a tree shortcut the profile does not override still resolves');
  assert.deepEqual(resolveAlias('fast', record, { profile: 'missing' }), { name: 'fast', target: 'claude-gpt-6-astra' });
});

test('a selected profile filters the roster, keeps its shortcut rows, and an unknown name serves everything', () => {
  const record = {
    aliases: { fast: 'claude-gpt-6-astra' },
    profiles: {
      web: { allow: ['copilot-*'], aliases: { hidden: 'claude-gpt-6-astra' } },
      nogrok: { deny: ['*grok*'] },
    },
  };

  const web = applyProfileToRoster(FULL_ROSTER, record, { profile: 'web' });
  assert.deepEqual(web.filter((row) => row.type === 'model' && !row.display_name.includes('→')).map((row) => row.id), ['copilot-gpt-5.2'], `allow hides the rest: ${web.map((row) => row.id)}`);
  // Both shortcuts survive the filter: the tree's `fast` and the profile's
  // `hidden`, each pointing at a row the filter removed. An alias is an
  // explicit choice, so it is still offered, with its target's own window.
  const byId = new Map(web.map((row) => [row.id, row]));
  assert.deepEqual(byId.get('fast[1m]'), { id: 'fast[1m]', display_name: 'fast → GPT-6-astra (Codex)', type: 'model', max_input_tokens: 920000 });
  assert.deepEqual(byId.get('hidden[1m]'), { id: 'hidden[1m]', display_name: 'hidden → GPT-6-astra (Codex)', type: 'model', max_input_tokens: 920000 });

  const nogrok = applyProfileToRoster(FULL_ROSTER, record, { profile: 'nogrok' });
  assert.deepEqual(nogrok.map((row) => row.id), ['claude-gpt-6-astra[1m]', 'copilot-gpt-5.2', 'fast[1m]']);

  // No header and an unknown name are the same answer: today's full roster.
  const full = applyProfileToRoster(FULL_ROSTER, record);
  assert.deepEqual(applyProfileToRoster(FULL_ROSTER, record, { profile: 'nope' }), full);
  assert.deepEqual(applyProfileToRoster(FULL_ROSTER, record, { profile: 'Nope' }), full);
  assert.deepEqual(full.map((row) => row.id), ['claude-gpt-6-astra[1m]', 'copilot-gpt-5.2', 'claude-grok-4.5', 'fast[1m]']);
});
