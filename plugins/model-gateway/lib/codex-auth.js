'use strict';

// Per-tree Codex account authority (US-9).
//
// Each account tree (work, personal) pins exactly one Codex login in
// $STATE/codex-account.json = { codexHome, accountId, email }. That file is the
// ONLY thing that decides which Codex home this tree uses: not CODEX_HOME, not
// ~/.codex, not ~/.config/claude-code-proxy. A missing pin refuses instead of
// defaulting, and every token load and refresh re-checks that the login on disk
// is still the pinned identity, so a `codex login` into the wrong account, or a
// home that another tree's login has been copied into, fails closed rather than
// silently serving the other account's requests.
//
// The bare default home (~/.codex) is refused outright, compared physically:
// it is where any unconfigured Codex CLI writes, so a login there can change
// under this tree without anyone choosing to (the 2026-09-14 iarx.conf
// rationale). A home that is a symlink to ~/.codex, or that ~/.codex links to,
// is the same directory and is refused the same way.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomically } = require('./atomic-file.js');

const CODEX_ACCOUNT_FILE = 'codex-account.json';
const CODEX_TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_REFRESH_SCOPE = 'openid profile email';
const DEFAULT_SKEW_MS = 5 * 60 * 1000;
const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth';
const OPENAI_PROFILE_CLAIM = 'https://api.openai.com/profile';
const SETUP_COMMAND = 'model-gateway codex-account set --codex-home <dir>';
// Refresh failures that mean "this refresh token is no longer the current
// one". The Codex CLI rotates the same refresh token this tree reads, so these
// are the cases where a newer token may already be on disk.
const STALE_REFRESH_CODES = new Set([
  'invalid_grant',
  'refresh_token_expired',
  'refresh_token_reused',
  'refresh_token_invalidated',
]);

class CodexAccountError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CodexAccountError';
    this.code = code;
  }
}

function defaultStatePath() {
  return require('./runtime.js').STATE;
}

function codexAccountPath(statePath = defaultStatePath()) {
  return path.join(statePath, CODEX_ACCOUNT_FILE);
}

function codexAuthPath(codexHome) {
  return path.join(codexHome, 'auth.json');
}

function codexModelsCachePath(codexHome) {
  return path.join(codexHome, 'models_cache.json');
}

function physicalPath(target) {
  const resolved = path.resolve(target);
  try { return fs.realpathSync.native(resolved); } catch {}
  // A path that does not exist yet still resolves through any existing parent
  // symlink, so `<link-to-home>/.codex` compares equal to `<home>/.codex`.
  try { return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved)); } catch {}
  return resolved;
}

function defaultCodexHome(homedir = os.homedir()) {
  return path.join(homedir, '.codex');
}

function isDefaultCodexHome(codexHome, { homedir = os.homedir() } = {}) {
  const bare = defaultCodexHome(homedir);
  if (path.resolve(codexHome) === path.resolve(bare)) return true;
  return physicalPath(codexHome) === physicalPath(bare);
}

function assertNotDefaultHome(codexHome, options = {}) {
  if (isDefaultCodexHome(codexHome, options)) {
    throw new CodexAccountError(
      'default-home-refused',
      `Codex home ${codexHome} is the default ~/.codex (physically), which any unconfigured Codex CLI writes to, so it cannot identify one account. Log in to a dedicated home with \`CODEX_HOME=<dir> codex login\` and pin that with \`${SETUP_COMMAND}\`.`,
    );
  }
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

function idTokenEmail(idToken) {
  const payload = decodeJwtPayload(idToken);
  if (!payload) return null;
  const email = typeof payload.email === 'string' && payload.email
    ? payload.email
    : payload[OPENAI_PROFILE_CLAIM]?.email;
  return typeof email === 'string' && email ? email : null;
}

function tokenAccountId(token) {
  const id = decodeJwtPayload(token)?.[OPENAI_AUTH_CLAIM]?.chatgpt_account_id;
  return typeof id === 'string' && id ? id : null;
}

function accessTokenExpiresAt(accessToken) {
  const exp = Number(decodeJwtPayload(accessToken)?.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : NaN;
}

function accessTokenExpiresSoon(accessToken, now = Date.now(), skewMs = DEFAULT_SKEW_MS) {
  const expiresAt = accessTokenExpiresAt(accessToken);
  return !Number.isFinite(expiresAt) || expiresAt <= now + skewMs;
}

function sameEmail(left, right) {
  return String(left).trim().toLowerCase() === String(right).trim().toLowerCase();
}

// User-facing identity: the email only. Account ids never appear in an error,
// doctor line or log (SQ-501); two logins with the same email but different
// ChatGPT accounts are told apart by saying so, not by printing the ids.
function describeIdentity(email) {
  return email || 'a login with no readable id_token email';
}

function loginGuidance(codexHome) {
  return `Run \`CODEX_HOME=${codexHome} codex login\` with the pinned account, or re-pin this tree with \`${SETUP_COMMAND}\`.`;
}

// The identity on disk, as the three places it is recorded say it: the
// account_id field Codex writes, the id_token's email, and the access token's
// own account claim. Any of them disagreeing with the pin refuses.
function observedIdentity(tokens) {
  return {
    accountId: typeof tokens?.account_id === 'string' && tokens.account_id ? tokens.account_id : null,
    email: idTokenEmail(tokens?.id_token),
    accessAccountId: tokenAccountId(tokens?.access_token),
  };
}

// A missing, malformed or email-less id_token is a mismatch on every load, the
// same as at pin time (SQ-501): the email is part of the pinned identity, so a
// login whose email cannot be read is not proven to be the pinned one.
function assertIdentity(account, tokens) {
  const seen = observedIdentity(tokens);
  const accountMismatch = seen.accountId !== account.accountId
    || (seen.accessAccountId !== null && seen.accessAccountId !== account.accountId);
  const emailMismatch = seen.email === null || !sameEmail(seen.email, account.email);
  if (accountMismatch || emailMismatch) {
    const sameEmailOtherAccount = !emailMismatch && accountMismatch ? ' (the same email, but a different ChatGPT account)' : '';
    throw new CodexAccountError(
      'identity-mismatch',
      `Codex login at ${account.codexHome} is ${describeIdentity(seen.email)}${sameEmailOtherAccount}, but this tree is pinned to ${describeIdentity(account.email)}. Refusing to use another account's login. ${loginGuidance(account.codexHome)}`,
    );
  }
}

// --- claude-code-proxy's login (CODEX_GATEWAY_CODEX_BACKEND=proxy) ---------
//
// The proxy keeps its own ChatGPT login (~/.config/claude-code-proxy or the
// macOS Keychain), shared by every tree on the machine, so the escape hatch is
// only safe when that login is this tree's pinned account. `claude-code-proxy
// codex auth status` is the authority for which login the proxy serves with:
// it prints `Account: <chatgpt account id>` (no email). An answer with no
// Account line, a failed or hung status, or a missing binary is unreadable,
// and unreadable refuses exactly like a mismatch: never fall back.
function parseProxyAuthStatus(output) {
  const match = /^\s*Account:\s*(\S+)\s*$/m.exec(typeof output === 'string' ? output : '');
  return match ? match[1] : null;
}

function proxyGuidance(account) {
  return `Unset CODEX_GATEWAY_CODEX_BACKEND to use the direct Codex backend with this tree's pinned login, or sign claude-code-proxy in as ${account.email} with \`model-gateway login\`.`;
}

function assertProxyLogin(account, proxyAccountId) {
  if (typeof proxyAccountId !== 'string' || !proxyAccountId) {
    throw new CodexAccountError(
      'proxy-identity-unreadable',
      `claude-code-proxy's stored ChatGPT login could not be read (\`claude-code-proxy codex auth status\` reported no account), so it cannot be checked against this tree's pinned ${describeIdentity(account.email)}. Refusing the proxy backend. ${proxyGuidance(account)}`,
    );
  }
  if (proxyAccountId !== account.accountId) {
    throw new CodexAccountError(
      'proxy-identity-mismatch',
      `claude-code-proxy's stored ChatGPT login is a different account than this tree's pinned ${describeIdentity(account.email)}. Refusing to send this tree's requests through another account's login. ${proxyGuidance(account)}`,
    );
  }
  return account;
}

function readAuthFile(codexHome) {
  const file = codexAuthPath(codexHome);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new CodexAccountError('auth-missing', `Codex auth is missing at ${file}. ${loginGuidance(codexHome)}`);
  }
  let auth;
  try { auth = JSON.parse(text); } catch {
    throw new CodexAccountError('auth-invalid', `Codex auth at ${file} is not valid JSON. ${loginGuidance(codexHome)}`);
  }
  const tokens = auth?.tokens;
  if (!tokens || typeof tokens !== 'object' || typeof tokens.access_token !== 'string' || !tokens.access_token) {
    throw new CodexAccountError('auth-invalid', `Codex auth at ${file} has no ChatGPT login tokens. ${loginGuidance(codexHome)}`);
  }
  return { file, auth, tokens };
}

// Reads auth.json and refuses unless it is the pinned identity.
function loadPinnedAuth(account) {
  const current = readAuthFile(account.codexHome);
  assertIdentity(account, current.tokens);
  return current;
}

function readCodexAccount(statePath = defaultStatePath(), { homedir = os.homedir() } = {}) {
  const file = codexAccountPath(statePath);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new CodexAccountError(
      'unpinned',
      `No Codex account is pinned for this tree (${file} is missing), so Codex models are unavailable. Run \`${SETUP_COMMAND}\` to pin one.`,
    );
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  const valid = parsed && typeof parsed === 'object'
    && typeof parsed.codexHome === 'string' && path.isAbsolute(parsed.codexHome)
    && typeof parsed.accountId === 'string' && parsed.accountId
    && typeof parsed.email === 'string' && parsed.email;
  if (!valid) {
    throw new CodexAccountError('invalid-pin', `The Codex account pin at ${file} is unreadable or incomplete. Re-pin with \`${SETUP_COMMAND}\`.`);
  }
  const account = { codexHome: parsed.codexHome, accountId: parsed.accountId, email: parsed.email };
  assertNotDefaultHome(account.codexHome, { homedir });
  return account;
}

// The pin plus the identity check, without touching the network or the token's
// expiry: what the catalog needs before it lists this tree's models. Throws the
// same CodexAccountError codes as a token load (unpinned, invalid-pin,
// default-home-refused, auth-missing, auth-invalid, identity-mismatch), so a
// tree whose login is not the pinned account advertises no Codex rows at all.
function verifyCodexAccount(statePath = defaultStatePath(), { homedir = os.homedir() } = {}) {
  const account = readCodexAccount(statePath, { homedir });
  loadPinnedAuth(account);
  return account;
}

function pinCodexAccount({ statePath = defaultStatePath(), codexHome, homedir = os.homedir() } = {}) {
  if (typeof codexHome !== 'string' || !codexHome) {
    throw new CodexAccountError('invalid-pin', `A Codex home is required: \`${SETUP_COMMAND}\`.`);
  }
  const home = path.resolve(codexHome);
  assertNotDefaultHome(home, { homedir });
  const { file, tokens } = readAuthFile(home);
  const accountId = typeof tokens.account_id === 'string' && tokens.account_id ? tokens.account_id : null;
  const email = idTokenEmail(tokens.id_token);
  if (!accountId || !email) {
    throw new CodexAccountError('auth-invalid', `Codex auth at ${file} does not record both an account id and an id_token email, so it cannot be pinned. ${loginGuidance(home)}`);
  }
  const account = { codexHome: home, accountId, email };
  // Internal consistency: the access token must belong to the same account.
  assertIdentity(account, tokens);
  fs.mkdirSync(statePath, { recursive: true });
  writeFileAtomically(codexAccountPath(statePath), JSON.stringify(account, null, 2) + '\n', { mode: 0o600 });
  return { accountId, email };
}

function requestJson(url, { method = 'GET', headers = {}, body } = {}) {
  const transport = url.startsWith('https:') ? require('node:https') : require('node:http');
  return new Promise((resolve, reject) => {
    const request = transport.request(url, { method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
        resolve({ status: response.statusCode || 0, headers: response.headers, body: parsed });
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

function refreshErrorCode(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.error === 'string') return body.error;
  if (typeof body.error?.code === 'string') return body.error.code;
  if (typeof body.code === 'string') return body.code;
  return null;
}

function usableToken(account, current, now, skewMs) {
  return accessTokenExpiresSoon(current.tokens.access_token, now, skewMs)
    ? null
    : { accessToken: current.tokens.access_token, accountId: account.accountId };
}

function refreshFailed(account, detail) {
  return new CodexAccountError(
    'refresh-failed',
    `Codex token refresh for ${describeIdentity(account.email)} failed (${detail}). ${loginGuidance(account.codexHome)}`,
  );
}

async function refreshCodexAuth({
  account,
  now = Date.now(),
  request = requestJson,
  skewMs = DEFAULT_SKEW_MS,
  homedir = os.homedir(),
} = {}) {
  assertNotDefaultHome(account.codexHome, { homedir });
  // Re-read immediately before refreshing: the Codex CLI shares this file and
  // may already have rotated the token, in which case refreshing with the old
  // refresh token would burn it (and fail as reused).
  const current = loadPinnedAuth(account);
  const already = usableToken(account, current, now, skewMs);
  if (already) return already;
  const refreshToken = current.tokens.refresh_token;
  if (typeof refreshToken !== 'string' || !refreshToken) {
    throw refreshFailed(account, 'auth.json has no refresh token');
  }

  let response;
  try {
    response = await request(CODEX_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_id: CODEX_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        scope: CODEX_REFRESH_SCOPE,
      }),
    });
  } catch (error) {
    throw refreshFailed(account, `request error: ${error?.code || error?.message || 'unknown'}`);
  }

  const ok = response && response.status >= 200 && response.status < 300
    && typeof response.body?.access_token === 'string' && response.body.access_token;
  if (!ok) {
    const code = refreshErrorCode(response?.body);
    if (code && STALE_REFRESH_CODES.has(code)) {
      // Another writer (the Codex CLI, or another tree process) may have
      // rotated the refresh token between our read and our POST. Re-read once
      // and take its token if it is current; identity is re-checked on load.
      const latest = loadPinnedAuth(account);
      const recovered = latest.tokens.refresh_token !== refreshToken || latest.tokens.access_token !== current.tokens.access_token
        ? usableToken(account, latest, now, skewMs)
        : null;
      if (recovered) return recovered;
    }
    throw refreshFailed(account, `HTTP ${response?.status ?? 'no status'}${code ? ` ${code}` : ''}`);
  }

  const body = response.body;
  const tokens = {
    ...current.tokens,
    access_token: body.access_token,
    ...(typeof body.refresh_token === 'string' && body.refresh_token ? { refresh_token: body.refresh_token } : {}),
    ...(typeof body.id_token === 'string' && body.id_token ? { id_token: body.id_token } : {}),
  };
  const refreshedAccountId = tokenAccountId(tokens.id_token);
  if (refreshedAccountId) tokens.account_id = refreshedAccountId;
  // Never write a different identity into the pinned home.
  assertIdentity(account, tokens);
  const next = { ...current.auth, tokens, last_refresh: new Date(now).toISOString() };
  writeFileAtomically(current.file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  // Check what is now on disk, not only what we meant to write.
  const written = loadPinnedAuth(account);
  return { accessToken: written.tokens.access_token, accountId: account.accountId };
}

const inflightRefreshes = new Map();

async function codexAccessToken({
  account,
  now = Date.now(),
  request = requestJson,
  skewMs = DEFAULT_SKEW_MS,
  homedir = os.homedir(),
} = {}) {
  if (!account || typeof account.codexHome !== 'string') {
    throw new CodexAccountError('unpinned', `No Codex account is pinned for this tree. Run \`${SETUP_COMMAND}\` to pin one.`);
  }
  assertNotDefaultHome(account.codexHome, { homedir });
  const current = loadPinnedAuth(account);
  const usable = usableToken(account, current, now, skewMs);
  if (usable) return usable;
  // Single-flight per auth file: concurrent requests near expiry share one
  // refresh instead of racing each other into refresh_token_reused.
  const key = physicalPath(current.file);
  let pending = inflightRefreshes.get(key);
  if (!pending) {
    pending = refreshCodexAuth({ account, now, request, skewMs, homedir })
      .finally(() => inflightRefreshes.delete(key));
    inflightRefreshes.set(key, pending);
  }
  return pending;
}

function optionalNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

function stringList(values, pick = (value) => value) {
  if (!Array.isArray(values)) return [];
  return values.map(pick).filter((value) => typeof value === 'string' && value);
}

// The models this account's Codex CLI last fetched, in the server's priority
// order. Hidden models are kept (with `visibility`) so the catalog decides what
// to advertise. A missing or unreadable cache returns [].
function codexModelsFromCache({ codexHome, homedir = os.homedir() } = {}) {
  if (typeof codexHome !== 'string' || !codexHome) return [];
  assertNotDefaultHome(codexHome, { homedir });
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(codexModelsCachePath(codexHome), 'utf8')); } catch { return []; }
  const values = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
  const models = new Map();
  values.forEach((value, index) => {
    const id = typeof value?.slug === 'string' ? value.slug : typeof value?.id === 'string' ? value.id : null;
    if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id) || models.has(id)) return;
    const model = {
      id,
      displayName: typeof value.display_name === 'string' && value.display_name ? value.display_name : id,
      contextWindow: optionalNumber(value.context_window),
      maxContextWindow: optionalNumber(value.max_context_window),
      visibility: typeof value.visibility === 'string' ? value.visibility : undefined,
      priority: Number.isFinite(Number(value.priority)) ? Number(value.priority) : undefined,
      defaultReasoningLevel: typeof value.default_reasoning_level === 'string' ? value.default_reasoning_level : undefined,
      reasoningLevels: stringList(value.supported_reasoning_levels, (level) => (typeof level === 'string' ? level : level?.effort)),
      speedTiers: stringList(value.additional_speed_tiers),
      serviceTiers: stringList(value.service_tiers, (tier) => (typeof tier === 'string' ? tier : tier?.id)),
      inputModalities: stringList(value.input_modalities),
      supportedInApi: typeof value.supported_in_api === 'boolean' ? value.supported_in_api : undefined,
      useResponsesLite: typeof value.use_responses_lite === 'boolean' ? value.use_responses_lite : undefined,
      order: index,
    };
    models.set(id, model);
  });
  return [...models.values()]
    .sort((left, right) => (left.priority ?? Infinity) - (right.priority ?? Infinity) || left.order - right.order)
    .map(({ order, ...model }) => Object.fromEntries(Object.entries(model).filter(([, value]) => value !== undefined)));
}

module.exports = {
  CODEX_ACCOUNT_FILE,
  CODEX_CLIENT_ID,
  CODEX_TOKEN_ENDPOINT,
  CodexAccountError,
  accessTokenExpiresSoon,
  assertProxyLogin,
  codexAccessToken,
  codexAccountPath,
  codexModelsFromCache,
  decodeJwtPayload,
  isDefaultCodexHome,
  parseProxyAuthStatus,
  pinCodexAccount,
  readCodexAccount,
  refreshCodexAuth,
  verifyCodexAccount,
};
