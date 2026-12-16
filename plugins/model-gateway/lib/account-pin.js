'use strict';

// Provider-agnostic account pin (US-11 contract section A).
//
// Each account tree (work, personal) pins exactly one login per provider in
// $STATE/<provider>-account.json. The pin is the only thing that decides which
// account a tree may use, so the mechanics here all fail closed:
//
// - readAccountPin returns null only when no pin file exists. A pin that cannot
//   be read, is not JSON, is not an object, or that the provider's validate
//   callback rejects throws AccountPinError{code:'pin_invalid'}. A record is
//   never returned unvalidated.
// - writeAccountPin replaces the pin atomically, owner-only (0600).
// - assertPinnedIdentity compares only the fields the caller lists, and its
//   message names only the values of the listed fields it is allowed to show.
//   Nothing else on the pin or the observed identity (tokens, refresh tokens,
//   hidden ids) is ever copied into an error.
// - refusePhysicalPath refuses a candidate that is, physically, one of the
//   forbidden paths: the same path, a symlink to it, or a path a forbidden
//   symlink points at.
// - readOwnFile (and readAccountPin's noFollow option) reads a file only when
//   it is a regular file at that path, never through a symlink.
//
// Providers (codex-auth.js today) wrap these with their own identity fields
// and their own error codes and messages.

const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomically } = require('./atomic-file.js');

const PIN_MODE = 0o600;
const PROVIDER_PATTERN = /^[a-z][a-z0-9-]*$/;
// Read failures that mean "there is no pin here", as opposed to a pin that
// exists and cannot be read.
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

class AccountPinError extends Error {
  constructor(code, message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'AccountPinError';
    this.code = code;
    for (const [key, value] of Object.entries(details)) {
      if (key !== 'cause' && value !== undefined) this[key] = value;
    }
  }
}

function assertProvider(provider) {
  if (typeof provider !== 'string' || !PROVIDER_PATTERN.test(provider)) {
    throw new TypeError(`account pin provider must match ${PROVIDER_PATTERN}, got ${JSON.stringify(provider)}`);
  }
}

function assertStateDir(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) {
    throw new TypeError('account pin stateDir must be a non-empty path');
  }
}

function accountPinPath(stateDir, provider) {
  assertStateDir(stateDir);
  assertProvider(provider);
  return path.join(stateDir, `${provider}-account.json`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Reads a file only when it is a regular file of its own at that path: the
// last path component is opened with O_NOFOLLOW, so a symlink there (even one
// pointing at another tree's file) is refused instead of followed. Returns
// {text} or {reason:'missing'|'symlinked'|'unreadable', error?}. Directories
// above the file are the caller's to check. O_NONBLOCK only keeps a FIFO from
// hanging the open; anything but a regular file is then refused.
function readOwnFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return { reason: 'missing', error };
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') {
      let link = false;
      try { link = fs.lstatSync(file).isSymbolicLink(); } catch {}
      if (link) return { reason: 'symlinked', error };
    }
    return { reason: 'unreadable', error };
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return { reason: 'unreadable' };
    return { text: fs.readFileSync(fd, 'utf8') };
  } catch (error) {
    return { reason: 'unreadable', error };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// `validate(parsed)` receives the parsed pin (always a plain object) and
// returns the record to hand back, or a falsy value when the pin is not a
// usable pin for this provider. A throw from validate propagates unchanged.
// `noFollow: true` refuses a pin file that is a symlink (pin_invalid with
// reason 'symlinked'), so a tree can only be pinned by its own file. Codex
// reads without it, unchanged.
function readAccountPin({ stateDir, provider, validate, noFollow = false } = {}) {
  const file = accountPinPath(stateDir, provider);
  if (typeof validate !== 'function') {
    throw new TypeError('readAccountPin needs a validate callback; a pin is never returned unvalidated');
  }
  let text;
  if (noFollow) {
    const read = readOwnFile(file);
    if (read.reason === 'missing') return null;
    if (read.reason === 'symlinked') {
      throw new AccountPinError('pin_invalid', `The ${provider} account pin at ${file} is a symlink, not this tree's own file.`, {
        provider, file, reason: 'symlinked',
      });
    }
    if (read.reason) {
      throw new AccountPinError('pin_invalid', `The ${provider} account pin at ${file} could not be read (${read.error?.code || 'not a regular file'}).`, {
        provider, file, reason: 'unreadable', cause: read.error,
      });
    }
    text = read.text;
  } else {
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (ABSENT_CODES.has(error?.code)) return null;
      throw new AccountPinError('pin_invalid', `The ${provider} account pin at ${file} could not be read (${error?.code || 'unknown error'}).`, {
        provider, file, reason: 'unreadable', cause: error,
      });
    }
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    throw new AccountPinError('pin_invalid', `The ${provider} account pin at ${file} is not valid JSON.`, { provider, file, reason: 'malformed' });
  }
  if (!isPlainObject(parsed)) {
    throw new AccountPinError('pin_invalid', `The ${provider} account pin at ${file} is not a JSON object.`, { provider, file, reason: 'malformed' });
  }
  const record = validate(parsed);
  if (!record) {
    throw new AccountPinError('pin_invalid', `The ${provider} account pin at ${file} is incomplete.`, { provider, file, reason: 'incomplete' });
  }
  return record;
}

// Writes the record exactly as given (no fields added), so each provider keeps
// its own pin JSON shape. Returns the pin path.
function writeAccountPin({ stateDir, provider, record } = {}) {
  const file = accountPinPath(stateDir, provider);
  if (!isPlainObject(record)) {
    throw new TypeError('writeAccountPin needs a record object');
  }
  fs.mkdirSync(stateDir, { recursive: true });
  writeFileAtomically(file, JSON.stringify(record, null, 2) + '\n', { mode: PIN_MODE });
  return file;
}

function present(value) {
  return value !== undefined && value !== null && value !== '';
}

// Default comparison: the pinned value must exist and be identical. A pin that
// lacks a compared field never matches anything.
function strictlyEqual(pinned, observed) {
  return present(pinned) && pinned === observed;
}

function identityFields(fields) {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new TypeError('assertPinnedIdentity needs at least one identity field; an identity check that compares nothing would always pass');
  }
  return fields.map((field) => {
    const spec = typeof field === 'string' ? { name: field } : field;
    if (!isPlainObject(spec) || typeof spec.name !== 'string' || !spec.name) {
      throw new TypeError('each identity field is a field name or { name, equals?, show? }');
    }
    if (spec.equals !== undefined && typeof spec.equals !== 'function') {
      throw new TypeError(`identity field ${spec.name}: equals must be a function`);
    }
    return { name: spec.name, equals: spec.equals || strictlyEqual, show: spec.show !== false };
  });
}

// Only strings and finite numbers are ever printed, JSON-quoted so control
// characters cannot forge log lines. Anything else (an object, which could be
// a whole token record) is described, never serialized.
function displayValue(value) {
  if (!present(value)) return 'none';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '(unprintable)';
}

function describeIdentity(record, shown) {
  return shown.map((field) => `${field.name} ${displayValue(record[field.name])}`).join(', ');
}

// fields: an array of field names, or { name, equals(pinned, observed), show }.
// - name: the key read from both `pin` and `observed`.
// - equals: decides a match (default: pinned present and identical).
// - show: false keeps the field's values out of the message (default true).
// Only the listed fields are compared, and only the values of listed fields
// with show !== false can appear in the message. The error carries the names
// of the mismatched fields (`mismatched`), never their values.
function assertPinnedIdentity({ provider, pin, observed, fields } = {}) {
  assertProvider(provider);
  if (!isPlainObject(pin)) throw new TypeError('assertPinnedIdentity needs the pinned identity record');
  const specs = identityFields(fields);
  const seen = isPlainObject(observed) ? observed : {};
  const mismatched = specs
    .filter((field) => !field.equals(pin[field.name], seen[field.name]))
    .map((field) => field.name);
  if (mismatched.length === 0) return;
  const shown = specs.filter((field) => field.show);
  const shownMismatch = shown.some((field) => mismatched.includes(field.name));
  const subject = shown.length ? `The ${provider} login (${describeIdentity(seen, shown)})` : `The ${provider} login`;
  const pinned = shown.length ? `this tree's pinned ${provider} account (${describeIdentity(pin, shown)})` : `this tree's pinned ${provider} account`;
  const detail = shownMismatch ? '' : ` It differs in ${mismatched.join(', ')}.`;
  throw new AccountPinError(
    'identity_mismatch',
    `${subject} is not ${pinned}.${detail} Refusing to use another account's login.`,
    { provider, mismatched },
  );
}

// The physical location of a path: symlinks resolved. A path that does not
// exist yet still resolves through any existing parent symlink, so
// `<link-to-home>/.codex` compares equal to `<home>/.codex`.
function physicalPath(target) {
  const resolved = path.resolve(target);
  try { return fs.realpathSync.native(resolved); } catch {}
  try { return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved)); } catch {}
  return resolved;
}

function samePhysicalPath(left, right) {
  return path.resolve(left) === path.resolve(right) || physicalPath(left) === physicalPath(right);
}

// Throws AccountPinError{code:'path_refused'} when `candidate` is physically
// any entry of `forbidden` (equal, a symlink to it, or the target of a
// forbidden symlink). Returns the candidate's physical path otherwise.
function refusePhysicalPath({ candidate, forbidden, provider } = {}) {
  if (!Array.isArray(forbidden)) {
    throw new TypeError('refusePhysicalPath needs a forbidden path list');
  }
  for (const entry of forbidden) {
    if (samePhysicalPath(candidate, entry)) {
      throw new AccountPinError(
        'path_refused',
        `${candidate} is ${entry} (physically), which is refused.`,
        { provider, candidate, forbidden: entry },
      );
    }
  }
  return physicalPath(candidate);
}

module.exports = {
  AccountPinError,
  accountPinPath,
  assertPinnedIdentity,
  physicalPath,
  readAccountPin,
  readOwnFile,
  refusePhysicalPath,
  samePhysicalPath,
  writeAccountPin,
};
