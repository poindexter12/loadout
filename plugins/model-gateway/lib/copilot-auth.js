'use strict';

// Per-tree GitHub Copilot account authority (US-11 contract section B).
//
// Each account tree (work, personal) pins exactly one GitHub login for Copilot:
//
// - $STATE/copilot-account.json is the pin, {provider:'copilot', host,
//   githubLogin, githubUserId, pinnedAt}, written through account-pin.js
//   (atomic, 0600). It decides which GitHub account this tree may use.
// - $STATE/copilot/github-token.json holds the GitHub OAuth token from the
//   device flow (atomic, 0600). It is the ONLY place the token is stored. The
//   Copilot CLI, gh, VS Code and keychain credentials are never read.
// - Both are read only as this tree's own files: a symlinked pin or token file
//   is never followed, and a $STATE/copilot that is a symlink or physically
//   lives outside $STATE is refused before any credential in it is read, so
//   one tree can never present another tree's token, even under the same
//   pinned identity.
//
// Every Copilot token exchange first asks GitHub who the saved token belongs
// to (GET https://api.{host}/user) and refuses with identity_mismatch unless
// the answer is the pinned login AND the pinned user id. A token copied from
// another tree, or a re-login into another account without re-pinning, so
// fails closed instead of spending the other account's seat.
//
// Output rule: errors, log entries and return values may name the GitHub
// login. They never carry the GitHub token, the device code, the Copilot
// bearer, or any part of them. No server-supplied text is ever copied into a
// message: only HTTP statuses, OAuth error codes from a fixed list, errno-style
// network codes, logins (charset-checked) and hosts. The session object keeps
// its bearer as a non-enumerable property, so logging or serializing a session
// does not print it; read it as `session.bearer`.
//
// Endpoint bases can be redirected only for tests, through the `hosts` option,
// and only together with an injected fetchImpl.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomically } = require('./atomic-file.js');
const {
  AccountPinError,
  accountPinPath,
  assertPinnedIdentity,
  physicalPath,
  readAccountPin,
  readOwnFile,
  writeAccountPin,
} = require('./account-pin.js');

const COPILOT_PROVIDER = 'copilot';
const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
const COPILOT_SCOPE = 'read:user';
const DEFAULT_GITHUB_HOST = 'github.com';
const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const TOKEN_DIR = 'copilot';
const TOKEN_FILE = 'github-token.json';
const TOKEN_MODE = 0o600;
const TOKEN_DIR_MODE = 0o700;

// The VS Code Copilot Chat editor identity every Copilot call presents
// (SQ-502 recon: ericc-ch/copilot-api src/lib/api-config.ts).
const VSCODE_VERSION = '1.104.3';
const COPILOT_CHAT_VERSION = '0.26.7';
const COPILOT_API_VERSION = '2025-04-01';
const COPILOT_INTEGRATION_ID = 'vscode-chat';
const COPILOT_USER_AGENT = `GitHubCopilotChat/${COPILOT_CHAT_VERSION}`;
const DEFAULT_INTENT = 'conversation-panel';

const DEFAULT_POLL_INTERVAL_S = 5;
const SLOW_DOWN_STEP_S = 5;
const DEFAULT_DEVICE_EXPIRY_S = 900;
const REQUEST_TIMEOUT_MS = 30_000;
// When the exchange response carries no usable refresh_in, refresh this long
// before the Copilot token expires.
const DEFAULT_REFRESH_LEAD_MS = 60_000;

const LOGIN_COMMAND = 'model-gateway copilot-account login';
const REPLACE_COMMAND = `${LOGIN_COMMAND} --replace`;

const COPILOT_AUTH_ERROR_CODES = Object.freeze([
  'not_pinned',
  'not_logged_in',
  'identity_mismatch',
  'pinned_to_other_account',
  'exchange_failed',
  'no_seat',
  'device_flow_expired',
  'device_flow_denied',
]);
const SEATS = new Set(['individual', 'business', 'enterprise']);
// OAuth / device-flow error codes that may be named in a message. Anything
// else a server sends is described, never echoed.
const KNOWN_OAUTH_ERRORS = new Set([
  'authorization_pending', 'slow_down', 'expired_token', 'access_denied',
  'unsupported_grant_type', 'incorrect_client_credentials', 'incorrect_device_code',
  'device_flow_disabled', 'unauthorized_client', 'invalid_request', 'invalid_client',
  'invalid_grant', 'invalid_scope',
]);
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);
// GitHub logins, including enterprise-managed `handle_shortcode` logins. The
// charset check also keeps control characters and quotes out of messages.
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const GHE_TENANT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/;
// A token goes into an HTTP header, so it must be visible ASCII.
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;
const INTENT_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const NETWORK_CODE = /^(?:E[A-Z0-9]{2,20}|UND_ERR_[A-Z_]{1,30})$/;

class CopilotAuthError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CopilotAuthError';
    this.code = code;
    this.provider = COPILOT_PROVIDER;
    for (const [key, value] of Object.entries(details)) {
      if (value !== undefined) this[key] = value;
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validLogin(value) {
  return typeof value === 'string' && GITHUB_LOGIN.test(value);
}

function validUserId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validToken(value) {
  return typeof value === 'string' && HEADER_SAFE_TOKEN.test(value);
}

// github.com, or a GHE.com data-residency tenant (<tenant>.ghe.com). GitHub
// Enterprise Server is a non-goal: its API is not at api.{host}.
function normalizeHost(host) {
  if (typeof host !== 'string') return null;
  const value = host.trim().toLowerCase();
  return value === DEFAULT_GITHUB_HOST || GHE_TENANT_HOST.test(value) ? value : null;
}

function requireHost(host) {
  const normalized = normalizeHost(host);
  if (!normalized) {
    throw new TypeError(`Copilot host must be github.com or a <tenant>.ghe.com data-residency host (GitHub Enterprise Server is not supported), got ${JSON.stringify(String(host))}`);
  }
  return normalized;
}

function requireStateDir(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) {
    throw new TypeError('copilot-auth needs the tree\'s gateway state dir (stateDir)');
  }
  return path.resolve(stateDir);
}

function requireNow(now) {
  if (!Number.isFinite(now)) throw new TypeError('now must be a finite epoch-milliseconds number');
  return now;
}

function copilotAccountPath(stateDir) {
  return accountPinPath(requireStateDir(stateDir), COPILOT_PROVIDER);
}

function copilotTokenPath(stateDir) {
  return path.join(requireStateDir(stateDir), TOKEN_DIR, TOKEN_FILE);
}

function logger(log) {
  if (log === undefined || log === null) return () => {};
  if (typeof log !== 'function') throw new TypeError('log must be a function');
  // A failing log sink never breaks authentication.
  return (entry) => { try { log(Object.freeze({ ...entry })); } catch {} };
}

function fetchFor(fetchImpl) {
  if (fetchImpl === undefined || fetchImpl === null) {
    if (typeof globalThis.fetch !== 'function') throw new TypeError('no fetch implementation is available; pass fetchImpl');
    return globalThis.fetch;
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  return fetchImpl;
}

function overrideBase(value, name) {
  let url;
  try { url = new URL(value); } catch {
    throw new TypeError(`hosts.${name} must be an http(s) base URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError(`hosts.${name} must be an http(s) base URL`);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

// The real endpoint bases for a host. `hosts` ({github, api, copilotApi}) is a
// test-only override and is refused unless the caller also injected fetchImpl,
// so production code cannot be pointed at another server with the real fetch.
function resolveEndpoints(host, { hosts, fetchImpl }) {
  const endpoints = { github: `https://${host}`, api: `https://api.${host}`, copilotApi: null };
  if (hosts === undefined || hosts === null) return endpoints;
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('the hosts override is for tests only and needs an injected fetchImpl');
  }
  if (!isPlainObject(hosts)) throw new TypeError('hosts must be an object of base URLs');
  for (const [name, value] of Object.entries(hosts)) {
    if (!Object.hasOwn(endpoints, name)) throw new TypeError(`unknown hosts override ${JSON.stringify(name)}`);
    if (value !== undefined && value !== null) endpoints[name] = overrideBase(value, name);
  }
  return endpoints;
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function networkDetail(error, timeoutSignal) {
  if (timeoutSignal.aborted) return 'timeout';
  for (const code of [error?.cause?.code, error?.code]) {
    if (typeof code === 'string' && NETWORK_CODE.test(code)) return code;
  }
  return 'network error';
}

// One HTTP exchange. Never throws for an HTTP or network failure (those come
// back as {status, body, network}); only an abort through the caller's signal
// propagates, as the signal's reason. Redirects are refused so a token header
// is never replayed to another origin.
async function requestJson(doFetch, url, { method = 'GET', headers = {}, body, signal } = {}) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await doFetch(url, { method, headers, body, signal: combined, redirect: 'error' });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    return { status: 0, body: null, network: networkDetail(error, timeout) };
  }
  let text = '';
  try {
    text = await response.text();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    return { status: Number(response.status) || 0, body: null, network: networkDetail(error, timeout) };
  }
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: Number(response.status) || 0, body: parsed };
}

function ok(response) {
  return response.status >= 200 && response.status < 300;
}

function describeResponse(response, oauthError) {
  if (response.network) return response.network;
  const parts = [response.status ? `HTTP ${response.status}` : 'no response'];
  if (oauthError) parts.push(KNOWN_OAUTH_ERRORS.has(oauthError) ? oauthError : 'an unrecognized error code');
  return parts.join(' ');
}

// Headers for github.com and api.github.com calls that are not the Copilot
// token exchange: no API version header, which the REST API would validate.
function githubRequestHeaders(token) {
  const headers = {
    accept: 'application/json',
    'user-agent': COPILOT_USER_AGENT,
  };
  if (token !== undefined) headers.authorization = `token ${token}`;
  return headers;
}

// Headers for copilot_internal/v2/token: the GitHub token plus the editor
// identity Copilot expects.
function exchangeHeaders(token) {
  return {
    accept: 'application/json',
    authorization: `token ${token}`,
    'editor-version': `vscode/${VSCODE_VERSION}`,
    'editor-plugin-version': `copilot-chat/${COPILOT_CHAT_VERSION}`,
    'user-agent': COPILOT_USER_AGENT,
    'x-github-api-version': COPILOT_API_VERSION,
    'x-vscode-user-agent-library-version': 'electron-fetch',
  };
}

// ---------------------------------------------------------------------------
// Pin and token storage

function copilotPinRecord(parsed) {
  const valid = parsed.provider === COPILOT_PROVIDER
    && normalizeHost(parsed.host) === parsed.host
    && validLogin(parsed.githubLogin)
    && validUserId(parsed.githubUserId)
    && typeof parsed.pinnedAt === 'string' && parsed.pinnedAt;
  return valid
    ? { provider: COPILOT_PROVIDER, host: parsed.host, githubLogin: parsed.githubLogin, githubUserId: parsed.githubUserId, pinnedAt: parsed.pinnedAt }
    : null;
}

const PIN_PROBLEMS = {
  unreadable: 'unreadable',
  malformed: 'not a valid pin file',
  incomplete: 'incomplete',
  symlinked: 'a symlink, not this tree\'s own file (a tree is only ever pinned by its own pin file)',
};

// The pin, or null when this tree has none. A pin that exists but cannot be
// used throws not_pinned with reason
// pin_<unreadable|malformed|incomplete|symlinked>: an unusable pin names no
// account, so nothing may run under it. A symlinked pin is never followed.
function readCopilotPin({ stateDir } = {}) {
  const dir = requireStateDir(stateDir);
  try {
    return readAccountPin({ stateDir: dir, provider: COPILOT_PROVIDER, validate: copilotPinRecord, noFollow: true });
  } catch (error) {
    if (!(error instanceof AccountPinError) || error.code !== 'pin_invalid') throw error;
    const file = accountPinPath(dir, COPILOT_PROVIDER);
    throw new CopilotAuthError(
      'not_pinned',
      `The Copilot account pin at ${file} is ${PIN_PROBLEMS[error.reason] || 'unusable'}, so it names no GitHub account for this tree. Re-pin with \`${REPLACE_COMMAND}\`.`,
      { reason: `pin_${error.reason}` },
    );
  }
}

// Whether $STATE/copilot is this tree's own token store: {} when it is (or
// does not exist yet: then there is simply no token), else {reason}. A
// symlinked store, or one whose physical path is not <physical stateDir>/copilot,
// belongs to some other location (possibly another tree), so nothing in it is
// read. Checked before every credential read, like the per-tree Codex pin's
// refusal of a shared ~/.codex by physical path.
function tokenStoreProblem(dir) {
  const tokenDir = path.join(dir, TOKEN_DIR);
  let stat;
  try {
    stat = fs.lstatSync(tokenDir);
  } catch (error) {
    return ABSENT_CODES.has(error?.code) ? {} : { reason: 'store_unreadable' };
  }
  if (stat.isSymbolicLink()) return { reason: 'store_symlinked' };
  if (!stat.isDirectory()) return { reason: 'store_not_directory' };
  if (physicalPath(tokenDir) !== path.join(physicalPath(dir), TOKEN_DIR)) return { reason: 'store_foreign' };
  return {};
}

// {file, record} for a well-formed token file of this tree's own, or
// {file, record:null, reason}, where file is the path the reason is about.
// The token file itself is opened without following a symlink.
function readTokenRecord(dir) {
  const tokenDir = path.join(dir, TOKEN_DIR);
  const file = path.join(tokenDir, TOKEN_FILE);
  const store = tokenStoreProblem(dir);
  if (store.reason) return { file: tokenDir, record: null, reason: store.reason };
  const read = readOwnFile(file);
  if (read.reason) {
    return { file, record: null, reason: read.reason === 'symlinked' ? 'token_symlinked' : read.reason };
  }
  const text = read.text;
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    return { file, record: null, reason: 'malformed' };
  }
  if (!isPlainObject(parsed) || !validToken(parsed.token) || !normalizeHost(parsed.host)) {
    return { file, record: null, reason: 'malformed' };
  }
  return { file, record: { host: normalizeHost(parsed.host), token: parsed.token } };
}

// Writes $STATE/copilot/github-token.json (atomic, 0600) in a real directory
// of this tree: a $STATE/copilot that is a symlink or a file is refused, so one
// tree can never write its token into another tree's store.
function writeTokenRecord(dir, record) {
  const tokenDir = path.join(dir, TOKEN_DIR);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.mkdirSync(tokenDir, { mode: TOKEN_DIR_MODE });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  if (tokenStoreProblem(dir).reason) {
    throw new Error(`Refusing to store the Copilot GitHub token: ${tokenDir} is not a plain directory of this tree (it is a symlink, a file, or resolves elsewhere).`);
  }
  const file = path.join(tokenDir, TOKEN_FILE);
  writeFileAtomically(file, JSON.stringify(record, null, 2) + '\n', { mode: TOKEN_MODE });
  return file;
}

function removeFile(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return false;
    throw error;
  }
}

function notPinned(dir) {
  return new CopilotAuthError(
    'not_pinned',
    `No GitHub Copilot account is pinned for this tree (${accountPinPath(dir, COPILOT_PROVIDER)} is missing), so Copilot models are unavailable. Run \`${LOGIN_COMMAND}\` to sign in and pin one.`,
    { reason: 'pin_missing' },
  );
}

function notLoggedIn(pin, file, reason) {
  const why = {
    missing: `no GitHub token is saved (${file} is missing)`,
    unreadable: `the saved GitHub token at ${file} cannot be read`,
    malformed: `the saved GitHub token at ${file} is not usable`,
    host_mismatch: `the saved GitHub token at ${file} was issued by another GitHub host`,
    token_rejected: 'GitHub rejected the saved GitHub token (HTTP 401); it was revoked or has expired',
    token_symlinked: `the saved GitHub token at ${file} is a symlink, not this tree's own file, so it was not read`,
    store_symlinked: `the token store ${file} is a symlink, not this tree's own directory, so no token in it was read`,
    store_foreign: `the token store ${file} resolves outside this tree's state dir, so no token in it was read`,
    store_not_directory: `the token store ${file} is not a directory`,
    store_unreadable: `the token store ${file} cannot be inspected`,
  }[reason] || 'the saved GitHub token is not usable';
  // Each tree keeps its own token store. Login refuses to write through a
  // linked or foreign store, so the user removes it first; a symlinked token
  // file is simply replaced by login's atomic write.
  const fix = typeof reason === 'string' && reason.startsWith('store_') ? `Remove ${file}, then run` : 'Run';
  return new CopilotAuthError(
    'not_logged_in',
    `This tree is pinned to GitHub login ${pin.githubLogin} on ${pin.host}, but ${why}. ${fix} \`${LOGIN_COMMAND}\` and sign in as ${pin.githubLogin}.`,
    { githubLogin: pin.githubLogin, reason },
  );
}

// ---------------------------------------------------------------------------
// GitHub identity

// GET https://api.{host}/user with the GitHub token. Returns {login, id}, or
// throws: in a session a 401 means the token is no longer valid
// (not_logged_in); anything else, and any failure during login, is
// exchange_failed.
async function fetchGithubUser({ endpoints, doFetch, token, signal, pin }) {
  const response = await requestJson(doFetch, `${endpoints.api}/user`, { headers: githubRequestHeaders(token), signal });
  if (ok(response) && isPlainObject(response.body) && validLogin(response.body.login) && validUserId(response.body.id)) {
    return { login: response.body.login, id: response.body.id };
  }
  if (pin && response.status === 401) throw notLoggedIn(pin, null, 'token_rejected');
  const detail = ok(response) ? `HTTP ${response.status}, no usable login in the response` : describeResponse(response);
  throw new CopilotAuthError(
    'exchange_failed',
    pin
      ? `Could not confirm which GitHub account the token saved for ${pin.githubLogin} on ${pin.host} belongs to (${detail}).`
      : `GitHub sign-in succeeded, but looking up the signed-in account failed (${detail}).`,
    { githubLogin: pin?.githubLogin, status: response.status || undefined },
  );
}

// Both the login AND the numeric user id must be the pinned ones. Only the
// login is ever printed; a same-login, different-id account is said in words.
const COPILOT_IDENTITY_FIELDS = Object.freeze([
  'githubLogin',
  Object.freeze({ name: 'githubUserId', show: false }),
]);

function assertIdentity(pin, user) {
  try {
    assertPinnedIdentity({
      provider: COPILOT_PROVIDER,
      pin,
      observed: { githubLogin: user.login, githubUserId: user.id },
      fields: COPILOT_IDENTITY_FIELDS,
    });
  } catch (error) {
    if (!(error instanceof AccountPinError) || error.code !== 'identity_mismatch') throw error;
    const who = error.mismatched.includes('githubLogin')
      ? `signs in as ${user.login}, but this tree is pinned to ${pin.githubLogin}`
      : `signs in as ${user.login}, but as a different GitHub account (the user id differs) from the ${pin.githubLogin} this tree pinned`;
    throw new CopilotAuthError(
      'identity_mismatch',
      `The GitHub token saved for this tree ${who} on ${pin.host}. Refusing to use another account's token. Sign in again as ${pin.githubLogin} with \`${LOGIN_COMMAND}\`, or re-pin this tree with \`${REPLACE_COMMAND}\`.`,
      { githubLogin: pin.githubLogin, mismatched: [...error.mismatched] },
    );
  }
}

// ---------------------------------------------------------------------------
// Device flow login

function deviceGrant(response) {
  const body = isPlainObject(response.body) ? response.body : {};
  const expiresIn = Number(body.expires_in);
  const interval = Number(body.interval);
  const usable = ok(response) && validToken(body.device_code)
    && typeof body.user_code === 'string' && body.user_code
    && typeof body.verification_uri === 'string' && /^https?:\/\//.test(body.verification_uri);
  if (!usable) {
    throw new CopilotAuthError(
      'exchange_failed',
      `GitHub did not start the device sign-in (${describeResponse(response, typeof body.error === 'string' ? body.error : undefined)}).`,
      { status: response.status || undefined },
    );
  }
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: body.verification_uri,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_DEVICE_EXPIRY_S,
    interval: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_POLL_INTERVAL_S,
  };
}

function deviceFlowExpired() {
  return new CopilotAuthError(
    'device_flow_expired',
    `The GitHub device code expired before it was authorized. Run \`${LOGIN_COMMAND}\` again and enter the new code.`,
  );
}

// RFC 8628: slow_down adds 5 seconds; GitHub also sends the new interval.
function slowedInterval(current, offered) {
  const next = Number(offered);
  return Number.isFinite(next) && next > current ? next : current + SLOW_DOWN_STEP_S;
}

async function runDeviceFlow({ endpoints, doFetch, onDeviceCode, signal, sleep, emit, host }) {
  const deviceHeaders = { ...githubRequestHeaders(), 'content-type': 'application/json' };
  const grant = deviceGrant(await requestJson(doFetch, `${endpoints.github}/login/device/code`, {
    method: 'POST',
    headers: deviceHeaders,
    body: JSON.stringify({ client_id: COPILOT_CLIENT_ID, scope: COPILOT_SCOPE }),
    signal,
  }));
  emit({ event: 'copilot.login.device_code', host, expiresIn: grant.expiresIn, interval: grant.interval });
  await onDeviceCode({ verificationUri: grant.verificationUri, userCode: grant.userCode, expiresIn: grant.expiresIn });

  let interval = grant.interval;
  let waitedMs = 0;
  const budgetMs = grant.expiresIn * 1000;
  for (;;) {
    // The code's lifetime, counted in waited intervals; GitHub enforces the
    // same expiry server-side with expired_token.
    if (waitedMs >= budgetMs) throw deviceFlowExpired();
    await sleep(interval * 1000, signal);
    waitedMs += interval * 1000;
    signal?.throwIfAborted();
    const response = await requestJson(doFetch, `${endpoints.github}/login/oauth/access_token`, {
      method: 'POST',
      headers: deviceHeaders,
      body: JSON.stringify({ client_id: COPILOT_CLIENT_ID, device_code: grant.deviceCode, grant_type: DEVICE_GRANT_TYPE }),
      signal,
    });
    const body = isPlainObject(response.body) ? response.body : {};
    if (ok(response) && validToken(body.access_token)) return body.access_token;
    const error = typeof body.error === 'string' ? body.error : undefined;
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') {
      interval = slowedInterval(interval, body.interval);
      emit({ event: 'copilot.login.slow_down', host, interval });
      continue;
    }
    if (error === 'expired_token') throw deviceFlowExpired();
    if (error === 'access_denied') {
      throw new CopilotAuthError('device_flow_denied', 'GitHub sign-in was denied (access_denied), so nothing was pinned or saved.');
    }
    throw new CopilotAuthError(
      'exchange_failed',
      `GitHub device sign-in failed (${describeResponse(response, error)}).`,
      { status: response.status || undefined },
    );
  }
}

// Runs the GitHub device flow, asks GitHub who signed in, then saves the token
// and pins that identity for this tree. A tree already pinned to another login
// (or another host, or an unreadable pin) refuses with pinned_to_other_account
// unless replace:true; the new token is then discarded, never saved.
async function loginCopilotAccount({
  stateDir,
  host = DEFAULT_GITHUB_HOST,
  fetchImpl,
  onDeviceCode,
  signal,
  replace = false,
  hosts,
  sleep = abortableSleep,
  log,
} = {}) {
  const dir = requireStateDir(stateDir);
  const githubHost = requireHost(host);
  const endpoints = resolveEndpoints(githubHost, { hosts, fetchImpl });
  const doFetch = fetchFor(fetchImpl);
  if (typeof onDeviceCode !== 'function') throw new TypeError('loginCopilotAccount needs onDeviceCode to show the user the sign-in code');
  if (typeof sleep !== 'function') throw new TypeError('sleep must be a function');
  if (typeof replace !== 'boolean') throw new TypeError('replace must be a boolean');
  const emit = logger(log);
  signal?.throwIfAborted();

  let existing = null;
  let existingProblem = null;
  try {
    existing = readCopilotPin({ stateDir: dir });
  } catch (error) {
    if (!(error instanceof CopilotAuthError) || error.code !== 'not_pinned') throw error;
    existingProblem = error.reason;
  }
  const pinFile = accountPinPath(dir, COPILOT_PROVIDER);
  if (!replace && existingProblem) {
    throw new CopilotAuthError(
      'pinned_to_other_account',
      `This tree already has a Copilot account pin (${pinFile}) that cannot be read, so the account signing in cannot be confirmed to be the pinned one. Re-pin with \`${REPLACE_COMMAND}\`.`,
      { reason: existingProblem },
    );
  }
  if (!replace && existing && existing.host !== githubHost) {
    throw new CopilotAuthError(
      'pinned_to_other_account',
      `This tree is pinned to GitHub login ${existing.githubLogin} on ${existing.host}, so signing in on ${githubHost} would pin another account. To move this tree to ${githubHost}, re-pin with \`${REPLACE_COMMAND}\`.`,
      { githubLogin: existing.githubLogin },
    );
  }

  const token = await runDeviceFlow({ endpoints, doFetch, onDeviceCode, signal, sleep, emit, host: githubHost });
  const user = await fetchGithubUser({ endpoints, doFetch, token, signal });
  const sameAccount = Boolean(existing) && existing.host === githubHost
    && existing.githubLogin === user.login && existing.githubUserId === user.id;
  if (!replace && existing && !sameAccount) {
    const other = existing.githubLogin === user.login
      ? `${user.login}, a different GitHub account (the user id differs) from the pinned ${existing.githubLogin}`
      : user.login;
    throw new CopilotAuthError(
      'pinned_to_other_account',
      `This tree is pinned to GitHub login ${existing.githubLogin} on ${existing.host}, but you signed in as ${other}. The new token was discarded and the pin is unchanged. To re-pin this tree to ${user.login}, run \`${REPLACE_COMMAND}\`.`,
      { githubLogin: existing.githubLogin },
    );
  }
  signal?.throwIfAborted();

  writeTokenRecord(dir, {
    host: githubHost,
    githubLogin: user.login,
    githubUserId: user.id,
    token,
    savedAt: new Date().toISOString(),
  });
  if (!sameAccount) {
    writeAccountPin({
      stateDir: dir,
      provider: COPILOT_PROVIDER,
      record: { provider: COPILOT_PROVIDER, host: githubHost, githubLogin: user.login, githubUserId: user.id, pinnedAt: new Date().toISOString() },
    });
  }
  invalidateCopilotSession({ stateDir: dir });
  emit({ event: 'copilot.login.pinned', host: githubHost, githubLogin: user.login, repinned: !sameAccount && Boolean(existing || existingProblem) });
  return { githubLogin: user.login, host: githubHost };
}

// ---------------------------------------------------------------------------
// Copilot token exchange and the per-tree session cache

// Keyed by the state dir's physical path, so two trees never share an entry
// and two spellings of one tree do. Each entry also records the pin identity
// and a fingerprint of the GitHub token it was exchanged with, and is only
// served while the current pin and token file still match it.
const sessionCache = new Map();
const inflightSessions = new Map();
const cacheGenerations = new Map();

function treeKey(dir) {
  return physicalPath(dir);
}

function tokenFingerprint(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function sameTreeIdentity(entry, identity) {
  return entry.host === identity.host
    && entry.githubLogin === identity.githubLogin
    && entry.githubUserId === identity.githubUserId
    && entry.fingerprint === identity.fingerprint;
}

function invalidateCopilotSession({ stateDir } = {}) {
  const key = treeKey(requireStateDir(stateDir));
  sessionCache.delete(key);
  cacheGenerations.set(key, (cacheGenerations.get(key) || 0) + 1);
  for (const flightKey of inflightSessions.keys()) {
    if (flightKey.startsWith(`${key}\0`)) inflightSessions.delete(flightKey);
  }
}

function hostnameOf(value) {
  if (typeof value !== 'string') return null;
  try { return new URL(value).hostname.toLowerCase(); } catch { return null; }
}

function seatFromExchange(body, host) {
  const plan = typeof body.copilot_plan === 'string' ? body.copilot_plan.toLowerCase() : '';
  if (SEATS.has(plan)) return plan;
  // Only a trusted endpoint says anything about the seat.
  const apiHost = hostnameOf(trustedCopilotBase(body.endpoints?.api, host));
  if (apiHost === 'api.githubcopilot.com' || apiHost === 'api.individual.githubcopilot.com') return 'individual';
  if (apiHost === 'api.business.githubcopilot.com') return 'business';
  if (apiHost === 'api.enterprise.githubcopilot.com') return 'enterprise';
  const sku = typeof body.sku === 'string' ? body.sku.toLowerCase() : '';
  if (sku.includes('enterprise')) return 'enterprise';
  if (sku.includes('business')) return 'business';
  if (sku) return 'individual';
  // A GHE.com tenant is an Enterprise Cloud account.
  return host === DEFAULT_GITHUB_HOST ? 'unknown' : 'enterprise';
}

// endpoints.api is used only when it is an https Copilot API origin for this
// host; anything else falls back to the seat's well-known base, so the bearer
// is never sent to a host outside githubcopilot.com (or the GHE.com tenant).
function trustedCopilotBase(value, host) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const name = url.hostname.toLowerCase();
  const trusted = name === 'githubcopilot.com' || name.endsWith('.githubcopilot.com')
    || (host !== DEFAULT_GITHUB_HOST && name.endsWith(`.${host}`));
  return trusted ? `https://${name}${url.pathname.replace(/\/+$/, '')}` : null;
}

function copilotApiBase(body, host, seat, endpoints) {
  if (endpoints.copilotApi) return endpoints.copilotApi;
  const advertised = trustedCopilotBase(body.endpoints?.api, host);
  if (advertised) return advertised;
  if (host !== DEFAULT_GITHUB_HOST) return `https://copilot-api.${host}`;
  if (seat === 'business' || seat === 'enterprise') return `https://api.${seat}.githubcopilot.com`;
  return 'https://api.githubcopilot.com';
}

const CREDENTIAL_FAILURE = /bad credentials|requires authentication|token (?:is )?(?:invalid|expired|revoked)/i;
const SEAT_FAILURE = /copilot|seat|subscri|licen|not (?:been )?(?:enabled|authorized|granted)|no access|access (?:denied|revoked)/i;

function serverMessage(body) {
  if (!isPlainObject(body)) return '';
  return [body.message, body.error_details?.message, body.error_details?.title, body.error?.message, typeof body.error === 'string' ? body.error : '']
    .filter((value) => typeof value === 'string')
    .join(' ');
}

// 404 means no Copilot entitlement for this account unless the body blames
// the credential; 401 and 403 blame the credential unless the body says the
// account has no Copilot access. The body text is classified, never quoted.
function exchangeFailure(response, pin) {
  const text = serverMessage(response.body);
  const seatSignal = isPlainObject(response.body?.error_details) || SEAT_FAILURE.test(text);
  const credentialSignal = CREDENTIAL_FAILURE.test(text);
  let code = 'exchange_failed';
  if (response.status === 404 && !credentialSignal) code = 'no_seat';
  if ((response.status === 401 || response.status === 403) && seatSignal && !credentialSignal) code = 'no_seat';
  const detail = describeResponse(response);
  const message = code === 'no_seat'
    ? `GitHub login ${pin.githubLogin} on ${pin.host} has no Copilot seat this gateway can use (${detail}). Check the account's Copilot subscription or its organization's Copilot policy.`
    : `The Copilot token exchange for ${pin.githubLogin} on ${pin.host} failed (${detail}).`;
  return new CopilotAuthError(code, message, { githubLogin: pin.githubLogin, status: response.status || undefined });
}

async function exchangeSession({ pin, token, identity, endpoints, doFetch, now, emit }) {
  const user = await fetchGithubUser({ endpoints, doFetch, token, pin });
  assertIdentity(pin, user);
  const response = await requestJson(doFetch, `${endpoints.api}/copilot_internal/v2/token`, { headers: exchangeHeaders(token) });
  if (!ok(response)) throw exchangeFailure(response, pin);
  const body = isPlainObject(response.body) ? response.body : {};
  const expiresAtSeconds = Number(body.expires_at);
  if (!validToken(body.token) || !Number.isFinite(expiresAtSeconds) || expiresAtSeconds <= 0) {
    throw new CopilotAuthError(
      'exchange_failed',
      `The Copilot token exchange for ${pin.githubLogin} on ${pin.host} returned no usable token (HTTP ${response.status}).`,
      { githubLogin: pin.githubLogin, status: response.status },
    );
  }
  const expiresAt = expiresAtSeconds * 1000;
  if (expiresAt <= now) {
    throw new CopilotAuthError(
      'exchange_failed',
      `The Copilot token exchange for ${pin.githubLogin} on ${pin.host} returned a token that has already expired; check this machine's clock.`,
      { githubLogin: pin.githubLogin, status: response.status },
    );
  }
  const refreshIn = Number(body.refresh_in);
  const refreshAt = Number.isFinite(refreshIn) && refreshIn > 0
    ? Math.min(now + refreshIn * 1000, expiresAt)
    : Math.max(now, expiresAt - DEFAULT_REFRESH_LEAD_MS);
  const seat = seatFromExchange(body, pin.host);
  const apiBase = copilotApiBase(body, pin.host, seat, endpoints);
  if (!endpoints.copilotApi && body.endpoints?.api !== undefined && !trustedCopilotBase(body.endpoints.api, pin.host)) {
    emit({ event: 'copilot.session.untrusted_api_endpoint', host: pin.host, githubLogin: pin.githubLogin });
  }
  const entry = Object.freeze({ ...identity, bearer: body.token, apiBase, expiresAt, refreshAt, seat, fetchedAt: now });
  emit({ event: 'copilot.session.refreshed', host: pin.host, githubLogin: pin.githubLogin, seat, expiresAt, refreshAt });
  return entry;
}

// The cache entry for this tree: served while now < refreshAt and the token
// has not expired, otherwise refreshed (identity re-check, then exchange).
// Concurrent callers for one tree share one refresh.
async function sessionEntry({ stateDir, fetchImpl, now, hosts, log }) {
  const dir = requireStateDir(stateDir);
  const at = requireNow(now);
  const emit = logger(log);
  // Both refusals happen before anything touches the network.
  const pin = readCopilotPin({ stateDir: dir });
  if (!pin) throw notPinned(dir);
  const saved = readTokenRecord(dir);
  if (!saved.record) throw notLoggedIn(pin, saved.file, saved.reason);
  if (saved.record.host !== pin.host) throw notLoggedIn(pin, saved.file, 'host_mismatch');
  const endpoints = resolveEndpoints(pin.host, { hosts, fetchImpl });
  const doFetch = fetchFor(fetchImpl);

  const key = treeKey(dir);
  const identity = {
    host: pin.host,
    githubLogin: pin.githubLogin,
    githubUserId: pin.githubUserId,
    fingerprint: tokenFingerprint(saved.record.token),
  };
  const cached = sessionCache.get(key);
  if (cached && sameTreeIdentity(cached, identity) && at < cached.refreshAt && at < cached.expiresAt) {
    emit({ event: 'copilot.session.cached', host: pin.host, githubLogin: pin.githubLogin, refreshAt: cached.refreshAt });
    return cached;
  }

  const flightKey = [key, identity.host, identity.githubLogin, identity.githubUserId, identity.fingerprint].join('\0');
  let pending = inflightSessions.get(flightKey);
  if (!pending) {
    const generation = cacheGenerations.get(key) || 0;
    const current = () => (cacheGenerations.get(key) || 0) === generation;
    pending = exchangeSession({ pin, token: saved.record.token, identity, endpoints, doFetch, now: at, emit })
      .then((entry) => {
        if (current()) sessionCache.set(key, entry);
        return entry;
      }, (error) => {
        const stale = sessionCache.get(key);
        if (current() && stale && sameTreeIdentity(stale, identity)) sessionCache.delete(key);
        emit({ event: 'copilot.session.refused', host: pin.host, githubLogin: pin.githubLogin, code: error?.code });
        throw error;
      })
      .finally(() => {
        if (inflightSessions.get(flightKey) === pending) inflightSessions.delete(flightKey);
      });
    inflightSessions.set(flightKey, pending);
  }
  return pending;
}

function publicSession(entry) {
  const session = { apiBase: entry.apiBase, githubLogin: entry.githubLogin, expiresAt: entry.expiresAt };
  // Non-enumerable: logging, inspecting or JSON-serializing a session never
  // prints the bearer. Read it as session.bearer.
  Object.defineProperty(session, 'bearer', { value: entry.bearer, enumerable: false });
  return Object.freeze(session);
}

// {bearer, apiBase, githubLogin, expiresAt (epoch ms)} for this tree's pinned
// account. Refuses not_pinned / not_logged_in before any network call.
async function getCopilotSession({ stateDir, fetchImpl, now = Date.now(), hosts, log } = {}) {
  return publicSession(await sessionEntry({ stateDir, fetchImpl, now, hosts, log }));
}

// Offline unless fetchImpl is given: {pinned, githubLogin?, host?,
// token:'present'|'missing', seat?}. Always async. Online, the seat comes from
// a real (identity-checked) session: 'none' when the account has no seat,
// 'unknown' when the exchange failed; identity_mismatch and not_logged_in
// propagate. An unusable pin file throws not_pinned (with its reason).
async function showCopilotAccount({ stateDir, fetchImpl, now = Date.now(), hosts, log } = {}) {
  const dir = requireStateDir(stateDir);
  const pin = readCopilotPin({ stateDir: dir });
  const saved = readTokenRecord(dir);
  const usableToken = Boolean(saved.record) && (!pin || saved.record.host === pin.host);
  const token = usableToken ? 'present' : 'missing';
  if (!pin) return { pinned: false, token };
  const shown = { pinned: true, githubLogin: pin.githubLogin, host: pin.host, token };
  if (fetchImpl === undefined || fetchImpl === null || !usableToken) return shown;
  try {
    const entry = await sessionEntry({ stateDir: dir, fetchImpl, now, hosts, log });
    return { ...shown, seat: entry.seat };
  } catch (error) {
    if (error instanceof CopilotAuthError && error.code === 'no_seat') return { ...shown, seat: 'none' };
    if (error instanceof CopilotAuthError && error.code === 'exchange_failed') return { ...shown, seat: 'unknown' };
    throw error;
  }
}

// Removes this tree's saved GitHub token and its pin, and drops its cached
// session. Returns which of the two files existed. A $STATE/copilot that is a
// symlink is unlinked itself: the token behind it belongs to wherever the link
// points (possibly another tree) and is never deleted through the link.
function logoutCopilotAccount({ stateDir } = {}) {
  const dir = requireStateDir(stateDir);
  const store = tokenStoreProblem(dir);
  let tokenRemoved = false;
  if (store.reason === 'store_symlinked') tokenRemoved = removeFile(path.join(dir, TOKEN_DIR));
  else if (!store.reason) tokenRemoved = removeFile(path.join(dir, TOKEN_DIR, TOKEN_FILE));
  const pinRemoved = removeFile(accountPinPath(dir, COPILOT_PROVIDER));
  invalidateCopilotSession({ stateDir: dir });
  return { tokenRemoved, pinRemoved };
}

// ---------------------------------------------------------------------------
// Request headers

// The headers for a Copilot API call (VS Code Copilot Chat editor headers).
// initiator: 'user' for a fresh user turn, 'agent' when the request continues
// after an assistant or tool message. vision adds copilot-vision-request. The
// intent is sent as openai-intent and x-interaction-type. Every call gets a
// fresh x-request-id.
function copilotHeaders({ bearer, initiator = 'user', vision = false, intent = DEFAULT_INTENT } = {}) {
  if (!validToken(bearer)) throw new TypeError('copilotHeaders needs the Copilot session bearer');
  if (initiator !== 'user' && initiator !== 'agent') throw new TypeError('copilotHeaders initiator must be "user" or "agent"');
  if (typeof vision !== 'boolean') throw new TypeError('copilotHeaders vision must be a boolean');
  if (typeof intent !== 'string' || !INTENT_PATTERN.test(intent)) throw new TypeError('copilotHeaders intent must be a lowercase intent name such as conversation-panel');
  const headers = {
    authorization: `Bearer ${bearer}`,
    'content-type': 'application/json',
    'copilot-integration-id': COPILOT_INTEGRATION_ID,
    'editor-version': `vscode/${VSCODE_VERSION}`,
    'editor-plugin-version': `copilot-chat/${COPILOT_CHAT_VERSION}`,
    'user-agent': COPILOT_USER_AGENT,
    'openai-intent': intent,
    'x-interaction-type': intent,
    'x-initiator': initiator,
    'x-github-api-version': COPILOT_API_VERSION,
    'x-request-id': crypto.randomUUID(),
    'x-vscode-user-agent-library-version': 'electron-fetch',
  };
  if (vision) headers['copilot-vision-request'] = 'true';
  return headers;
}

module.exports = {
  COPILOT_API_VERSION,
  COPILOT_AUTH_ERROR_CODES,
  COPILOT_CHAT_VERSION,
  COPILOT_CLIENT_ID,
  COPILOT_INTEGRATION_ID,
  COPILOT_SCOPE,
  CopilotAuthError,
  VSCODE_VERSION,
  copilotAccountPath,
  copilotHeaders,
  copilotTokenPath,
  getCopilotSession,
  invalidateCopilotSession,
  loginCopilotAccount,
  logoutCopilotAccount,
  readCopilotPin,
  showCopilotAccount,
};
