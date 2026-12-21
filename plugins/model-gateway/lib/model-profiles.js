'use strict';

// -------------------------------------------------- custom model shortcuts
//
// SQ-536. A user names an advertised gateway model and then uses that name in
// Claude Code (`/model fast`, `--model fast`). The names are this tree's own,
// in $STATE/model-profiles.json:
//
//   { "aliases": { "fast": "claude-gpt-6-astra" }, "profiles": {} }
//
// SQ-537 fills `profiles` in: a named allow/deny filter over the advertised
// roster, with shortcuts of its own, that one project selects by sending
// `x-model-gateway-profile: <name>`.
//
//   { "profiles": { "web": { "allow": ["copilot-*"], "deny": ["*grok*"],
//                            "aliases": { "fast": "copilot-gpt-5.2" } } } }
//
// The filter HIDES ROWS and nothing more: a hidden id typed by hand still
// routes, exactly as the window-floor rows of SQ-521 do. It is a shorter
// picker, not a security boundary, and the request path never refuses a model
// because a profile omits it.
//
// Like the rest of $STATE the file is per account tree, it is read only as this
// tree's own regular file (never through a symlink, so another tree's shortcuts
// can never be pointed at this one), and it is replaced atomically, owner-only.
//
// The target is stored in its BARE form -- the advertised id with a trailing
// `[1m]` removed -- because `[1m]` is a client-side window marker, not part of
// the model's identity. Whether a shortcut is advertised AS `<name>[1m]` is
// decided per response from the target's own row, so a model that gains or
// loses the marker takes its shortcuts with it.

const fs = require('node:fs');
const path = require('node:path');
const { readOwnFile } = require('./account-pin.js');
const { writeFileAtomically } = require('./atomic-file.js');
const { DISPATCH_MODEL_ID, MODEL_PROFILE_HEADER, STATE } = require('./runtime.js');

const MODEL_PROFILES_FILE = 'model-profiles.json';
const ALIAS_LIST_COMMAND = 'model-gateway alias list';
const PROFILE_LIST_COMMAND = 'model-gateway profile list';
// A filter pattern is a simple `*` glob over the BARE advertised id. No
// brackets: `[1m]` is stripped before matching, so a pattern never has to spell
// the window marker and `copilot-*` covers a row whether or not it carries one.
const PROFILE_PATTERN_RE = /^[a-z0-9*][a-z0-9.*_-]{0,63}$/;
// No `+`: Claude Code strips it in its own window lookup, so `fast+` would
// never arrive here as itself. No brackets (they are the `[1m]` marker's), no
// whitespace, no uppercase: the id travels through settings files, shell
// arguments and a JSON key.
const ALIAS_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
// Claude Code resolves these client-side, against its own model table, so a
// request for one never reaches the gateway at all. A shortcut named after one
// would look saved and silently do nothing.
const CLAUDE_CODE_BUILT_IN_ALIASES = Object.freeze([
  'opus', 'sonnet', 'haiku', 'fable', 'best', 'default', 'opusplan',
]);

// mtime+size per file, so /v1/models can re-read on every response without
// paying for a parse each time. A rename (writeFileAtomically) changes both, so
// `alias set` is visible to the running shim without a restart.
const cachedRecords = new Map();

function modelProfilesPath(stateDir = STATE) {
  return path.join(stateDir, MODEL_PROFILES_FILE);
}

// The advertised id without its client-side window marker. The marker is
// matched case-insensitively because it is typed by hand as often as it is
// copied from the picker.
function bareModelId(id) {
  return typeof id === 'string' ? id.replace(/\[1m\]$/i, '') : '';
}

function emptyRecord(file, reason = null) {
  return { path: file, aliases: {}, profiles: {}, reason };
}

// Why this name cannot be a shortcut, or null. `advertisedIds` is the roster
// the shim is serving now and `pinValues` this tree's effective Claude pins
// (pins.js effectivePins()); pass both so the refusal can name the collision.
function validateAliasName(name, { advertisedIds = [], pinValues = [] } = {}) {
  if (typeof name !== 'string' || !name) return 'a shortcut name is required';
  if (!ALIAS_NAME_RE.test(name)) {
    return `\`${name}\` is not a usable shortcut name: use 1 to 32 characters matching ${ALIAS_NAME_RE.source} (lower-case letters, digits, dot, underscore or hyphen, starting with a letter or digit). A \`+\`, a bracket or whitespace cannot be used: Claude Code strips \`+\` in its own window lookup, and brackets belong to the \`[1m]\` window marker`;
  }
  if (CLAUDE_CODE_BUILT_IN_ALIASES.includes(name)) {
    return `\`${name}\` is one of Claude Code's own model names (${CLAUDE_CODE_BUILT_IN_ALIASES.join(', ')}). Claude Code resolves those client-side, so a request for \`${name}\` would never reach the gateway and the shortcut would silently do nothing`;
  }
  if (bareModelId(DISPATCH_MODEL_ID) === name) {
    return `\`${name}\` is the Sidequest dispatch model id; a shortcut may not shadow it`;
  }
  const collision = advertisedIds.find((id) => bareModelId(id) === name);
  if (collision) {
    return `\`${name}\` is already an advertised gateway model (${collision}); a shortcut may not shadow a real model id`;
  }
  // SQ-537. A pinned Claude model (ANTHROPIC_DEFAULT_*_MODEL) is what Claude
  // Code asks for when the user picks opus/sonnet/fable, and the gateway passes
  // it through to Anthropic. It is usually NOT in the advertised roster, so the
  // check above misses it, and a shortcut of that name would capture every
  // pinned-model request on the shortcut's target instead.
  const pinned = pinValues.find((value) => bareModelId(value) === name);
  if (pinned) {
    return `\`${name}\` is one of this tree's effective Claude pins (${pinned}); a shortcut may not shadow a pinned model id, or every request for that pin would be rerouted`;
  }
  return null;
}

// The target's bare form, or a refusal naming what is advertised. Only a model
// the shim advertises right now can be named: a shortcut to a row this tree
// does not serve is a request that would be refused the moment it is used.
function validateAliasTarget(target, { advertisedIds = [] } = {}) {
  if (typeof target !== 'string' || !target.trim()) return { message: 'a target model id is required' };
  const bare = bareModelId(target.trim());
  const match = advertisedIds.find((id) => bareModelId(id) === bare);
  if (!match) {
    return {
      message: `\`${target}\` is not a model this gateway advertises. Pick one of the ids \`model-gateway models\` lists (a trailing \`[1m]\` is optional; it is stored without one)`,
    };
  }
  return { target: bare, advertisedId: match };
}

// One `alias set` argument pair, validated together: {name, target} or
// {message}. Both checks run against the same roster, so a name that collides
// with a model and a target that does not exist are never reported as the same
// kind of mistake.
function prepareAlias({ name, target, advertisedIds = [], pinValues = [] } = {}) {
  const nameRefusal = validateAliasName(name, { advertisedIds, pinValues });
  if (nameRefusal) return { message: nameRefusal };
  const resolvedTarget = validateAliasTarget(target, { advertisedIds });
  if (resolvedTarget.message) return { message: resolvedTarget.message };
  return { name, target: resolvedTarget.target, advertisedId: resolvedTarget.advertisedId };
}

// An alias entry read back from disk is validated exactly as `alias set`
// validates it, minus the roster checks (the roster is not known at read time,
// and a target that has since left it is reported per request instead of
// silently dropped). An entry that could never have been written by this
// version -- a built-in name, a bad shape, a non-string target -- is dropped:
// the file is this tree's own, but it is still a file a user can edit.
function normalizeAliases(raw) {
  const aliases = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return aliases;
  for (const [name, target] of Object.entries(raw)) {
    if (validateAliasName(name)) continue;
    const bare = typeof target === 'string' ? bareModelId(target.trim()) : '';
    if (!bare) continue;
    aliases[name] = bare;
  }
  return aliases;
}

// -------------------------------------------------- per-project profiles

// Why this name cannot be a profile, or null. A profile name travels in a
// request header and a settings file, so it takes the shortcut name's shape.
// It does NOT take the shortcut name's collisions: a profile is never a model
// id, so `opus` or an advertised id is a perfectly good profile name.
function validateProfileName(name) {
  if (typeof name !== 'string' || !name) return 'a profile name is required';
  if (!ALIAS_NAME_RE.test(name)) {
    return `\`${name}\` is not a usable profile name: use 1 to 32 characters matching ${ALIAS_NAME_RE.source} (lower-case letters, digits, dot, underscore or hyphen, starting with a letter or digit). The name travels in the \`${MODEL_PROFILE_HEADER}\` request header and in a settings file, so whitespace and brackets cannot be used`;
  }
  return null;
}

function validateProfilePattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return 'a pattern is required';
  if (!PROFILE_PATTERN_RE.test(pattern.trim())) {
    return `\`${pattern}\` is not a usable model pattern: use \`*\` globs over bare model ids, matching ${PROFILE_PATTERN_RE.source} (a trailing \`[1m]\` is stripped before matching, so it is never written in a pattern)`;
  }
  return null;
}

function normalizePatterns(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((pattern) => typeof pattern === 'string' && !validateProfilePattern(pattern))
    .map((pattern) => pattern.trim());
}

// One profile, normalized, or null when this tree does not define it. Reading
// through this (rather than into record.profiles) is what keeps a profile block
// a later version wrote from being interpreted here, and keeps an unknown or
// unusable name indistinguishable from an absent one: both mean "no filter".
function profileFor(record, name) {
  if (typeof name !== 'string' || validateProfileName(name)) return null;
  const raw = record?.profiles?.[name];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    name,
    allow: normalizePatterns(raw.allow),
    deny: normalizePatterns(raw.deny),
    aliases: normalizeAliases(raw.aliases),
  };
}

// Every profile this tree defines, normalized, in name order.
function profileList(record = readModelProfiles()) {
  const raw = record?.profiles;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw).sort().flatMap((name) => {
    const entry = profileFor(record, name);
    return entry ? [entry] : [];
  });
}

function patternToRegExp(pattern) {
  const literal = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${literal}$`, 'i');
}

// Does this pattern cover this advertised id? Matching is over the bare id, so
// `copilot-gpt-5.2` and `copilot-gpt-5.2[1m]` are the same row to a pattern.
function matchesModelPattern(pattern, id) {
  if (typeof pattern !== 'string' || !pattern) return false;
  return patternToRegExp(pattern.trim()).test(bareModelId(id));
}

// Whether a profile lists this row. deny wins over allow, and an empty or
// missing allow means everything, so a profile that only denies is the short
// way to drop one family.
function profileShowsModel(entry, id) {
  if (!entry) return true;
  if (entry.deny.some((pattern) => matchesModelPattern(pattern, id))) return false;
  if (!entry.allow.length) return true;
  return entry.allow.some((pattern) => matchesModelPattern(pattern, id));
}

// The shortcuts a request carrying `profile` resolves against: this tree's,
// with that profile's own on top. A profile shortcut of the same name wins --
// naming a model for one project is the point of having a profile at all.
function effectiveAliases(record = readModelProfiles(), profileName = null) {
  const entry = profileName ? profileFor(record, profileName) : null;
  return { ...(record?.aliases || {}), ...(entry ? entry.aliases : {}) };
}

function loadModelProfiles(file) {
  const read = readOwnFile(file);
  if (read.reason === 'symlinked') {
    return emptyRecord(file, 'symlinked');
  }
  if (read.reason) return emptyRecord(file, read.reason === 'missing' ? 'missing' : 'unreadable');
  let parsed;
  try { parsed = JSON.parse(read.text); } catch { return emptyRecord(file, 'malformed'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyRecord(file, 'malformed');
  return {
    path: file,
    aliases: normalizeAliases(parsed.aliases),
    // SQ-537's half of the file. Kept verbatim so a write from this version
    // cannot drop a profile a later version wrote.
    profiles: parsed.profiles && typeof parsed.profiles === 'object' && !Array.isArray(parsed.profiles)
      ? parsed.profiles
      : {},
    reason: null,
  };
}

// This tree's shortcuts. Cheap enough to call per /v1/models response: it stats
// the file and re-parses only when it changed.
function readModelProfiles({ stateDir = STATE } = {}) {
  const file = modelProfilesPath(stateDir);
  let stat = null;
  // lstat, not stat: a symlink here is refused by loadModelProfiles, and the
  // cache key must describe the link rather than whatever it points at.
  try { stat = fs.lstatSync(file); } catch { stat = null; }
  if (!stat) {
    cachedRecords.delete(file);
    return emptyRecord(file, 'missing');
  }
  const cached = cachedRecords.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.record;
  const record = loadModelProfiles(file);
  cachedRecords.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, record });
  return record;
}

// Replaces the file, keeping `profiles` as it was read. 0600 and atomic, like
// every other $STATE record.
function writeModelProfiles({ aliases = {}, profiles = {} }, { stateDir = STATE } = {}) {
  const file = modelProfilesPath(stateDir);
  fs.mkdirSync(stateDir, { recursive: true });
  const record = { aliases, profiles };
  writeFileAtomically(file, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  cachedRecords.delete(file);
  return { path: file, ...record };
}

// The model a shortcut names, by its BARE name, or null when the name is not a
// shortcut of this tree. Claude Code sends `--model fast[1m]` as model `fast`
// plus the context-1m beta header, so the bare name is the only form a request
// can arrive under; a caller holding a suffixed id strips it with bareModelId
// first.
function resolveAlias(name, record = readModelProfiles(), { profile = null } = {}) {
  const bare = bareModelId(name);
  if (!bare) return null;
  const target = effectiveAliases(record, profile)[bare];
  return target ? { name: bare, target } : null;
}

// The advertised id each shortcut points at, by bare id, for a roster given as
// rows or as plain ids. A shortcut whose target has left the roster is absent
// from the result: it is not advertised, and a request for it is refused.
function aliasAdvertisedTargets(advertised, profile = readModelProfiles()) {
  const ids = (Array.isArray(advertised) ? advertised : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
    .filter((id) => typeof id === 'string' && id);
  const byBare = new Map(ids.map((id) => [bareModelId(id), id]));
  return Object.entries(profile?.aliases || {}).flatMap(([name, target]) => {
    const advertisedId = byBare.get(target);
    return advertisedId ? [{ name, target, advertisedId }] : [];
  });
}

// The picker id a shortcut is advertised under: `<name>[1m]` when the target's
// own row carries the marker, otherwise `<name>`. Deriving it from the row
// rather than re-deciding it keeps one rule (longContextAliasAllowed, in
// runtime.js) for both.
function aliasPickerId(name, advertisedId) {
  return /\[1m\]$/i.test(advertisedId) ? `${name}[1m]` : name;
}

// The shortcut ids a roster of advertised ids implies. doctor's live-id
// comparison expects these alongside the policy rows.
function aliasModelIds(advertised, profile = readModelProfiles()) {
  return aliasAdvertisedTargets(advertised, profile)
    .map(({ name, advertisedId }) => aliasPickerId(name, advertisedId));
}

// The /v1/models roster one caller is served: the gateway's own rows, then one
// row per shortcut whose target is advertised. Each shortcut row borrows its
// target's window, so Claude Code sizes a session on `fast` exactly as it sizes
// one on the model `fast` names.
//
// With no selected profile (the CLI, and any session whose project never wired
// one) that is all this does: nothing is reordered or hidden. With one, the
// gateway's rows are filtered to what that profile lists -- but its shortcut
// rows are NOT: a shortcut is an explicit choice someone made for this project,
// so it stays listed even when the filter hides the model it points at, and it
// keeps that model's window either way. Nothing is hidden from the request
// path; a hidden id typed by hand still routes.
function applyProfileToRoster(rows, record = readModelProfiles(), { profile = null } = {}) {
  const roster = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row.id === 'string');
  const entry = profile ? profileFor(record, profile) : null;
  const byBare = new Map(roster.map((row) => [bareModelId(row.id), row]));
  const aliases = effectiveAliases(record, profile);
  const aliasRows = aliasAdvertisedTargets(roster, { aliases }).map(({ name, advertisedId }) => {
    const row = byBare.get(bareModelId(advertisedId));
    return {
      id: aliasPickerId(name, advertisedId),
      display_name: `${name} → ${row.display_name}`,
      type: 'model',
      max_input_tokens: row.max_input_tokens,
    };
  });
  const visible = entry ? roster.filter((row) => profileShowsModel(entry, row.id)) : roster;
  return [...visible, ...aliasRows];
}

module.exports = {
  ALIAS_LIST_COMMAND,
  ALIAS_NAME_RE,
  CLAUDE_CODE_BUILT_IN_ALIASES,
  MODEL_PROFILES_FILE,
  PROFILE_LIST_COMMAND,
  PROFILE_PATTERN_RE,
  aliasAdvertisedTargets,
  aliasModelIds,
  aliasPickerId,
  applyProfileToRoster,
  bareModelId,
  effectiveAliases,
  matchesModelPattern,
  modelProfilesPath,
  prepareAlias,
  profileFor,
  profileList,
  profileShowsModel,
  readModelProfiles,
  resolveAlias,
  validateAliasName,
  validateAliasTarget,
  validateProfileName,
  validateProfilePattern,
  writeModelProfiles,
};
