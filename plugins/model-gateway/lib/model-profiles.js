'use strict';

// -------------------------------------------------- custom model shortcuts
//
// SQ-536. A user names an advertised gateway model and then uses that name in
// Claude Code (`/model fast`, `--model fast`). The names are this tree's own,
// in $STATE/model-profiles.json:
//
//   { "aliases": { "fast": "claude-gpt-6-astra" }, "profiles": {} }
//
// `profiles` is reserved for SQ-537 (per-project selection). This module reads
// it and carries it through every write untouched; nothing here interprets it.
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
const { DISPATCH_MODEL_ID, STATE } = require('./runtime.js');

const MODEL_PROFILES_FILE = 'model-profiles.json';
const ALIAS_LIST_COMMAND = 'model-gateway alias list';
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
// the shim is serving now; pass it so the refusal can name the collision.
function validateAliasName(name, { advertisedIds = [] } = {}) {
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
function prepareAlias({ name, target, advertisedIds = [] } = {}) {
  const nameRefusal = validateAliasName(name, { advertisedIds });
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
function resolveAlias(name, profile = readModelProfiles()) {
  const bare = bareModelId(name);
  if (!bare) return null;
  const target = profile?.aliases?.[bare];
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

// The /v1/models roster with one row per shortcut whose target is advertised,
// appended. With no selected profile (every tree today, until SQ-537) that is
// all this does: the rows the gateway serves are untouched and nothing is
// reordered or hidden. Each shortcut row borrows its target's window, so
// Claude Code sizes a session on `fast` exactly as it sizes one on the model
// `fast` names.
function applyProfileToRoster(rows, profile = readModelProfiles()) {
  const roster = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row.id === 'string');
  const byBare = new Map(roster.map((row) => [bareModelId(row.id), row]));
  const aliasRows = aliasAdvertisedTargets(roster, profile).map(({ name, advertisedId }) => {
    const row = byBare.get(bareModelId(advertisedId));
    return {
      id: aliasPickerId(name, advertisedId),
      display_name: `${name} → ${row.display_name}`,
      type: 'model',
      max_input_tokens: row.max_input_tokens,
    };
  });
  return [...roster, ...aliasRows];
}

module.exports = {
  ALIAS_LIST_COMMAND,
  ALIAS_NAME_RE,
  CLAUDE_CODE_BUILT_IN_ALIASES,
  MODEL_PROFILES_FILE,
  aliasAdvertisedTargets,
  aliasModelIds,
  aliasPickerId,
  applyProfileToRoster,
  bareModelId,
  modelProfilesPath,
  prepareAlias,
  readModelProfiles,
  resolveAlias,
  validateAliasName,
  validateAliasTarget,
  writeModelProfiles,
};
