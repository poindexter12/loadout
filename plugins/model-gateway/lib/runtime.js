'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const grokBackend = require('./grok-backend.js');
const { writeFileAtomically } = require('./atomic-file.js');

// Every gateway path hangs off the active config dir, never a hardcoded
// ~/.claude. Account trees (a work tree and a personal tree) each run their own
// gateway, so sharing one STATE dir would mean sharing one pid file, one unix
// socket, and one supervisor's view of the shim port. This
// precedence matches hooks/registry-writer.js and the installed update.js.
const CLAUDE_CONFIG_DIR = process.env.MODEL_GATEWAY_CLAUDE_HOME
  || process.env.CLAUDE_CONFIG_DIR
  || path.join(os.homedir(), '.claude');
const STATE = path.join(CLAUDE_CONFIG_DIR, 'model-gateway');
const LOGS = path.join(STATE, 'logs');
const BIN_DIR = path.join(STATE, 'bin');
const WIRING_CONFIG_PATH = path.join(STATE, 'wiring.json');
const PROJECT_WIRING_REGISTRY_PATH = path.join(STATE, 'wired-projects.json');
const SHIM_FAILURE_PATH = path.join(STATE, 'shim-supervisor-failure.txt');
// SQ-493: where a pre-SQ-493 gateway downloaded claude-code-proxy. Nothing runs
// it any more; setup/ensure/stop only retire a leftover copy and its process.
const LEGACY_PROXY_BIN = path.join(BIN_DIR, 'claude-code-proxy');
// Ports are per account tree too (SQ-175). A fixed 18764 for every
// config dir meant whichever account started first owned the listener, and the
// other account's `ensure` correctly refused to stop a foreign install root's
// supervisor -- leaving it with no gateway at all, while its sessions (wired to
// the same URL) silently used the first account's shim and ChatGPT credentials.
// A shim never serves another account's sessions.
//
// The default tree (~/.claude, compared physically so a ~/.claude symlink into
// an account tree counts as that tree) keeps the historic pair, so an existing
// single-account install is never rewired. Any other tree gets a deterministic
// even port derived from its physical path (the odd port after it was the
// claude-code-proxy port until SQ-493 and is no longer used). The env override still wins,
// and remain the remedy for the rare hash collision.
//
// "~" is both $HOME and the passwd home (SQ-476). os.homedir() reads $HOME, so a
// process that overrode HOME but inherited CLAUDE_CONFIG_DIR used to derive the
// hash pair for the very tree every other caller served on 18764, and its
// `ensure` replaced that healthy gateway on the other port. Matching either
// home only widens the legacy match: nobody's port moves unless it was already
// flipping between the two.
const LEGACY_SHIM_PORT = 18764;
const DERIVED_PORT_BASE = 20000;
const DERIVED_PORT_PAIRS = 4000; // 20000-27999: below every common ephemeral range

function physicalConfigDir(dir) {
  const resolved = path.resolve(dir);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

// os.userInfo() throws when the uid has no passwd entry (some containers).
function passwdHomeDir() {
  try { return os.userInfo().homedir || null; } catch { return null; }
}

function legacyHomeDirs() {
  return [os.homedir(), passwdHomeDir()].filter(Boolean);
}

// The hash port for a tree, ignoring the legacy match. Exposed so a caller
// holding a portless pid record can name both ports its tree may have used.
function derivedGatewayPorts(configDir = CLAUDE_CONFIG_DIR) {
  const digest = crypto.createHash('sha256').update(physicalConfigDir(configDir)).digest();
  const shim = DERIVED_PORT_BASE + 2 * (digest.readUInt32BE(0) % DERIVED_PORT_PAIRS);
  return { shim };
}

function defaultGatewayPorts(configDir = CLAUDE_CONFIG_DIR, homes = legacyHomeDirs()) {
  const physical = physicalConfigDir(configDir);
  const homeList = (Array.isArray(homes) ? homes : [homes]).filter(Boolean);
  if (homeList.some((home) => physical === physicalConfigDir(path.join(home, '.claude')))) {
    return { shim: LEGACY_SHIM_PORT };
  }
  return derivedGatewayPorts(physical);
}

const DEFAULT_GATEWAY_PORTS = defaultGatewayPorts();
const PUBLIC_SHIM_PORT = Number(process.env.CODEX_GATEWAY_PORT || DEFAULT_GATEWAY_PORTS.shim);
const SHIM_PORT = Number(process.env.CODEX_GATEWAY_WORKER_PORT || PUBLIC_SHIM_PORT);
const PREFIX = 'claude-';
const GROK_PREFIX = 'claude-grok-';
const GEMINI_PREFIX = 'claude-gemini-';
// US-11: Copilot ids are `copilot-<upstream id>`, deliberately outside the
// `claude-` PREFIX family so no Codex, Grok, Antigravity or native-Anthropic
// rule can ever claim one.
const COPILOT_PREFIX = 'copilot-';
const CODEX_FAMILY_RE = /^gpt-/;
// Local service-tier suffixes on a Codex id. `-fast` asks for the `priority`
// tier and is offered on every model; `-ultrafast` asks for `ultrafast` and is
// offered only on CODEX_ULTRAFAST_MODELS. The window policy of a suffixed id is
// its base model's, so both are stripped before a policy lookup.
const CODEX_TIER_SUFFIX_RE = /-(?:ultra)?fast$/;
// The models that offer the `ultrafast` service tier, copied from
// claude-code-proxy src/providers/codex/translate/model_allowlist.rs
// ULTRAFAST_MODELS. models_cache.json does not record the tier (every model
// lists `priority` only), so this list is the one rule for both the catalog's
// `-ultrafast` rows and the direct backend's 400 refusal (US-9).
const CODEX_ULTRAFAST_MODELS = Object.freeze(['gpt-6-astra', 'gpt-6.1-sol']);
// The tier-suffixed ids advertised next to a Codex base id, in the order the
// old claude-code-proxy roster listed them: `-fast` always, then `-ultrafast` when allowlisted.
function codexTierVariants(id) {
  return [`${id}-fast`, ...(CODEX_ULTRAFAST_MODELS.includes(id) ? [`${id}-ultrafast`] : [])];
}
// The Codex home this account tree should pin, suggested from where the config
// dir PHYSICALLY lives. agent-accounts lays each account out as
// ~/.<account>/<tool>, and some trees keep the older ~/.claude-<account> as the
// real directory with ~/.<account>/claude linking to it, so either physical
// shape names the account and suggests ~/.<account>/codex (the iarx tree, real
// at ~/.iarx/claude behind ~/.claude, suggests ~/.iarx/codex; the poindexter
// tree suggests ~/.poindexter/codex). The path as given is the fallback when
// the physical one names no account. Anything else gets no suggestion (null)
// and the caller prints a <dir> placeholder. Only ever a suggestion for the
// user to run: nothing pins it automatically, and ~/.codex is never suggested
// (the pin refuses it).
function accountFromConfigPath(home, dir) {
  const relative = path.relative(home, dir);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const parts = relative.split(path.sep);
  if (parts.length === 2 && parts[1] === 'claude' && /^\.[A-Za-z0-9][A-Za-z0-9_-]*$/.test(parts[0])) return parts[0].slice(1);
  const legacy = parts.length === 1 && parts[0].match(/^\.claude-([A-Za-z0-9][A-Za-z0-9_-]*)$/);
  return legacy ? legacy[1] : null;
}

function suggestedCodexHome({ configDir = CLAUDE_CONFIG_DIR, homedir = os.homedir() } = {}) {
  const account = accountFromConfigPath(physicalConfigDir(homedir), physicalConfigDir(configDir))
    || accountFromConfigPath(path.resolve(homedir), path.resolve(configDir));
  return account ? path.join(homedir, `.${account}`, 'codex') : null;
}
const LEGACY_CODEX_PREFIX = 'claude-codex-';
const DISPATCH_MODEL_ID = 'claude-codex-auto';
const GROK_ENDPOINT = process.env.CODEX_GATEWAY_GROK_ENDPOINT || grokBackend.GROK_ENDPOINT;
// Local antigravity-claude-proxy (Anthropic Messages-native; Google OAuth is
// its own concern). 18766 keeps it off Docker's common 8080 default.
const ANTIGRAVITY_ENDPOINT = process.env.CODEX_GATEWAY_ANTIGRAVITY_ENDPOINT || 'http://127.0.0.1:18766';
const ANTHROPIC_UPSTREAM = process.env.CODEX_GATEWAY_ANTHROPIC_UPSTREAM || 'https://api.anthropic.com';
const REQUEST_ROUTE_LOG = process.env.CODEX_GATEWAY_REQUEST_LOG !== '0';
const REQUEST_ROUTE_LOG_PATH = process.env.CODEX_GATEWAY_REQUEST_LOG_PATH || path.join(LOGS, 'request-routes.jsonl');
const LIFECYCLE_LOG_PATH = path.join(LOGS, 'lifecycle.jsonl');
const DISPATCH_ROUTE_CACHE_PATH = process.env.CODEX_GATEWAY_DISPATCH_CACHE_PATH || path.join(STATE, 'dispatch-routes.json');
const LIST_DISPATCH_MODEL = process.env.CODEX_GATEWAY_LIST_DISPATCH_MODEL === '1';
const ROUTE_TELEMETRY_ENABLED = process.env.CLAUDE_CODE_PROPAGATE_TRACEPARENT === '1';
const ROUTE_TELEMETRY_TIMEOUT_MS = 500;
const TRACE_HEADERS = ['traceparent', 'tracestate', 'baggage'];
const AUTH_HEADERS = ['authorization', 'proxy-authorization', 'x-api-key', 'cookie'];
const COMPAT_HOST = 'api.anthropic.com';
const COMPAT_PORT = Number(process.env.CODEX_GATEWAY_COMPAT_PORT || 80);
const DEFAULT_BASE_URL = `http://127.0.0.1:${PUBLIC_SHIM_PORT}`;
// Every install before SQ-175 wired this URL whatever its config dir. It stays
// recognised as the gateway's own wiring so `ensure` rewrites it to this
// account's DEFAULT_BASE_URL instead of treating it as a foreign base URL and
// leaving the account routed through another account's shim.
const LEGACY_DEFAULT_BASE_URL = `http://127.0.0.1:${LEGACY_SHIM_PORT}`;
// The socket hangs off STATE, which is already per-config-dir, so two account
// trees can never meet on one socket and share one gateway.
const SOCKET_PATH = process.env.CODEX_GATEWAY_SOCKET_PATH || path.join(STATE, 'gateway.sock');
const COMPAT_BASE_URL = `http://${COMPAT_HOST}`;
const HOSTS_BLOCK_START = '# >>> model-gateway RC compatibility >>>';
const HOSTS_BLOCK_END = '# <<< model-gateway RC compatibility <<<';
const HOSTS_BLOCK_LINE = `127.0.0.1 ${COMPAT_HOST}`;
const CODEX_UNKNOWN_MODEL_WINDOW = 200000;
const MODEL_WINDOW_POLICY = Object.freeze({
  default: Object.freeze({
    backend: 'codex',
    backendId: 'default',
    backendWindow: 920000,
    measurement: 'unmeasured default for Codex rows absent from this table',
    pickerAliasTemplate: 'claude-{backendId}[1m]',
    advertisedWindow: 920000,
    sentry: 'codex-synthetic-413',
  }),
  'gpt-5.6-sol': Object.freeze({
    backend: 'codex',
    backendId: 'gpt-5.6-sol',
    backendWindow: 920012,
    measurement: 'measured 2026-09-05: 920012 accepted; 935012 refused',
    pickerAlias: 'claude-gpt-5.6-sol[1m]',
    advertisedWindow: 920000,
    sentry: 'codex-synthetic-413',
  }),
  'gpt-5.6-terra': Object.freeze({
    backend: 'codex',
    backendId: 'gpt-5.6-terra',
    backendWindow: 920012,
    measurement: 'measured 2026-09-05: 920012 accepted; 935012 refused',
    pickerAlias: 'claude-gpt-5.6-terra[1m]',
    advertisedWindow: 920000,
    sentry: 'codex-synthetic-413',
  }),
  'gpt-5.6-luna': Object.freeze({
    backend: 'codex',
    backendId: 'gpt-5.6-luna',
    backendWindow: 920012,
    measurement: 'measured 2026-09-05: 920012 accepted; 935012 refused',
    pickerAlias: 'claude-gpt-5.6-luna[1m]',
    advertisedWindow: 920000,
    sentry: 'codex-synthetic-413',
  }),
  'gpt-6-astra': Object.freeze({
    backend: 'codex',
    backendId: 'gpt-6-astra',
    backendWindow: 920012,
    measurement: 'measured 2026-09-05: 920012 accepted; 935012 refused',
    pickerAlias: 'claude-gpt-6-astra[1m]',
    advertisedWindow: 920000,
    sentry: 'codex-synthetic-413',
  }),
  // SQ-524: no `[1m]`. That suffix gives Claude Code a 1M client window, and
  // an uncapped session compacts near 967k, past this 500k backend window,
  // with no sentry to compact it first. The plain id gets the 200k client
  // window and compacts near 167k. A saved `claude-grok-4.5[1m]` still routes
  // (the suffix is stripped), and a Grok context overflow comes back as a 413
  // "prompt is too long" so Claude Code compacts instead of failing.
  'grok-4.5': Object.freeze({
    backend: 'grok',
    backendId: 'grok-4.5',
    backendWindow: 500000,
    measurement: 'measured 2026-09-05 from grok-backend.js GROK_MODELS',
    pickerAlias: 'claude-grok-4.5',
    advertisedWindow: 500000,
    sentry: 'none',
  }),
  geminiDefault: Object.freeze({
    backend: 'antigravity',
    backendId: 'geminiDefault',
    backendWindow: 200000,
    measurement: 'unmeasured default for Antigravity gemini rows absent from this table',
    pickerAliasTemplate: 'claude-{backendId}',
    advertisedWindow: 200000,
    sentry: 'none',
  }),
  anthropic: Object.freeze({
    backend: 'anthropic',
    backendId: 'anthropic',
    backendWindow: null,
    measurement: 'upstream-managed native Anthropic passthrough',
    pickerAlias: 'claude-anthropic',
    advertisedWindow: null,
    sentry: 'none',
  }),
});
const CODEX_CONTEXT_WINDOWS = MODEL_WINDOW_POLICY;
const configuredContextWindow = Number(process.env.CODEX_GATEWAY_CONTEXT_WINDOW);

function gatewayBackendModelId(id) {
  return typeof id === 'string' ? id.replace(/\[1m\]$/, '').replace(/^claude-/, '') : '';
}

function codexContextWindowModelId(id) {
  const baseId = gatewayBackendModelId(id).replace(CODEX_TIER_SUFFIX_RE, '');
  return baseId || 'default';
}

// Per-model windows from the pinned account's models_cache.json, registered by
// the Codex catalog (lib/catalog.js codexCatalogRoster). Empty until a roster
// has been read, so lookups before then resolve to the static policy. Replaced whole on every registration: a model that left the cache
// stops overriding the default.
let codexCacheWindows = new Map();

// A cache window is preferred over MODEL_WINDOW_POLICY.default, never over a
// measured row: the default is a guess for any gpt-* id, while the cache is
// what the backend itself says about this model. max_context_window is the
// window the backend serves (context_window is only the Codex CLI's default
// working budget, 272k on 1M-class models), and the measured 5.6 rows accepted
// 920012 tokens against a cached max of 872000, so it is the conservative read.
function registerCodexCacheWindows(models) {
  const next = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    const window = Number(model?.maxContextWindow ?? model?.contextWindow);
    // The request worker's sentry compacts 40k below the backend window and
    // refuses a window at or under that, so a smaller cached value (a units
    // slip, not a real model) stays on the default instead of breaking it.
    if (typeof model?.id === 'string' && Number.isFinite(window) && window > 40000) next.set(model.id, window);
  }
  codexCacheWindows = next;
  return next.size;
}

function codexCachePolicy(policyId) {
  const window = codexCacheWindows.get(policyId);
  if (!window) return null;
  return {
    ...MODEL_WINDOW_POLICY.default,
    backendId: policyId,
    backendWindow: window,
    measurement: 'unmeasured; window from the pinned account\'s models_cache.json',
    pickerAliasTemplate: window > CODEX_UNKNOWN_MODEL_WINDOW ? 'claude-{backendId}[1m]' : 'claude-{backendId}',
    advertisedWindow: window,
  };
}

// ------------------------------------------------------------ Copilot windows
//
// US-11: per-model windows for `copilot-*` ids come from the pinned GitHub
// login's $STATE/copilot-models.json, registered by lib/copilot-catalog.js
// whenever it lists that cache (every row a request may route to, which
// includes rows hidden from the listing by the window floor below, and nothing
// at all when the cache belongs to another login). Like the Codex map it is replaced whole on
// every registration, so a model that left the cache stops overriding the
// default. Kept outside MODEL_WINDOW_POLICY on purpose: that table is the
// static, measured set the startup policy log and context-window tests walk.
const COPILOT_DEFAULT_WINDOW = 128000;
// SQ-521: the smallest backend window a `copilot-*` row may have and still be
// advertised. Claude Code sizes its context from the id alone: an id without
// `[1m]` gets a 200000-token client window and auto-compacts about 33k below
// it, and there is no per-model window or compact point the gateway can send
// (autoCompactWindow and CLAUDE_CODE_AUTO_COMPACT_WINDOW are global, and the
// synthetic-413 sentry is Codex-only). A row whose backend window is smaller
// than that client window (gpt-3.5-turbo at 16k, gpt-4o at 128k) would
// overflow upstream before Claude Code compacted, so lib/copilot-catalog.js
// keeps it in the cache but does not list it. A row with no recorded window
// would fall to COPILOT_DEFAULT_WINDOW, which is below this floor too.
const COPILOT_ADVERTISED_WINDOW_FLOOR = CODEX_UNKNOWN_MODEL_WINDOW;
// SQ-523: the client window Claude Code gives an id ending in `[1m]`. It
// auto-compacts about 33k below it unless an explicit autoCompactWindow caps it
// lower. A `copilot-*` row gets `[1m]` only when its backend window is at least
// this big. A 264k or 400k row with `[1m]` would let a session without a
// compact cap grow past the real window, and Copilot has no synthetic-413
// sentry to compact it first. Such a row keeps the plain id and its 200000
// client window, which compacts at about 167k, below every listed row's
// backend window (the floor above hides anything smaller). Codex rows keep the
// `> 200000` rule: their sentry compacts 40k below the backend window. SQ-524
// applies the same rule to every other gateway row (see longContextAliasAllowed).
const CLIENT_LONG_CONTEXT_WINDOW = 1000000;

// SQ-524: whether a gateway row may carry the `[1m]` picker alias. Only a row
// whose backend has the synthetic-413 sentry (Codex) can take a 1M client
// window over a smaller backend window, because the sentry compacts it first.
// Any other row needs a backend window of at least the 1M client window, or
// an uncapped session would grow past the real window before Claude Code
// compacts. Every row also needs more than the 200k unknown-model window.
function longContextAliasAllowed(policy, window = policy?.advertisedWindow) {
  if (!policy || !(window > CODEX_UNKNOWN_MODEL_WINDOW)) return false;
  return policy.sentry === 'codex-synthetic-413' || window >= CLIENT_LONG_CONTEXT_WINDOW;
}
let copilotCacheModels = new Map();

function registerCopilotCacheModels(models) {
  const next = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model?.id !== 'string' || !model.id) continue;
    const contextWindow = Number(model.contextWindow);
    const maxOutput = Number(model.maxOutput);
    next.set(model.id, {
      name: typeof model.name === 'string' && model.name ? model.name : null,
      contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : null,
      maxOutput: Number.isFinite(maxOutput) && maxOutput > 0 ? maxOutput : null,
    });
  }
  copilotCacheModels = next;
  return next.size;
}

function copilotCachedModel(upstreamId) {
  return copilotCacheModels.get(upstreamId) || null;
}

function copilotPolicy(id) {
  const upstreamId = id.replace(/\[1m\]$/, '').slice(COPILOT_PREFIX.length);
  if (!upstreamId) return null;
  const cached = copilotCacheModels.get(upstreamId);
  const window = cached?.contextWindow || COPILOT_DEFAULT_WINDOW;
  return {
    backend: 'copilot',
    backendId: upstreamId,
    backendWindow: window,
    measurement: cached?.contextWindow
      ? 'unmeasured; window from the pinned GitHub login\'s copilot-models.json'
      : 'unmeasured default for Copilot rows absent from copilot-models.json',
    pickerAlias: window >= CLIENT_LONG_CONTEXT_WINDOW
      ? `${COPILOT_PREFIX}${upstreamId}[1m]`
      : `${COPILOT_PREFIX}${upstreamId}`,
    advertisedWindow: window,
    maxOutput: cached?.maxOutput ?? null,
    sentry: 'none',
  };
}

// ------------------------------------------------------------ Copilot test hosts
//
// Tests only. CODEX_GATEWAY_COPILOT_TEST_HOSTS, a JSON object of base URLs
// ({github, api, copilotApi}), points a spawned gateway's Copilot calls at
// listen(0) stubs. It reaches copilot-auth as that module's `hosts` option
// together with a fetch that refuses anything but loopback, so the override can
// never carry a GitHub token or a Copilot bearer off this machine, and a host
// it leaves out fails closed instead of reaching GitHub. A value that is set but
// is not such an object throws: the request worker then refuses the Copilot
// request rather than fall back to the real hosts.
const COPILOT_TEST_HOSTS_ENV = 'CODEX_GATEWAY_COPILOT_TEST_HOSTS';
const COPILOT_TEST_HOST_NAMES = new Set(['github', 'api', 'copilotApi']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isLoopbackUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { return false; }
  return (url.protocol === 'http:' || url.protocol === 'https:')
    && LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())
    && !url.username && !url.password;
}

function copilotTestSessionOptions(env = process.env) {
  const raw = env[COPILOT_TEST_HOSTS_ENV];
  if (raw === undefined || raw === '') return {};
  let hosts = null;
  try { hosts = JSON.parse(raw); } catch {}
  if (!hosts || typeof hosts !== 'object' || Array.isArray(hosts)) {
    throw new TypeError(`${COPILOT_TEST_HOSTS_ENV} must be a JSON object of loopback base URLs`);
  }
  for (const [name, value] of Object.entries(hosts)) {
    if (!COPILOT_TEST_HOST_NAMES.has(name) || !isLoopbackUrl(value)) {
      throw new TypeError(`${COPILOT_TEST_HOSTS_ENV}.${name} must be one of github, api, copilotApi, set to a loopback http(s) base URL`);
    }
  }
  const fetchImpl = (url, init) => (isLoopbackUrl(url)
    ? globalThis.fetch(url, init)
    : Promise.reject(new Error(`${COPILOT_TEST_HOSTS_ENV} confines Copilot calls to loopback`)));
  return { hosts, fetchImpl };
}

function resolveGatewayModelPolicy(id) {
  if (typeof id === 'string' && id.startsWith(COPILOT_PREFIX)) return copilotPolicy(id);
  const backendId = gatewayBackendModelId(id);
  const policyId = backendId.startsWith('gpt-') ? backendId.replace(CODEX_TIER_SUFFIX_RE, '') : backendId;
  const policy = MODEL_WINDOW_POLICY[policyId]
    || (backendId.startsWith('gpt-') ? codexCachePolicy(policyId) || MODEL_WINDOW_POLICY.default : null)
    || (backendId.startsWith('gemini-') ? MODEL_WINDOW_POLICY.geminiDefault : null)
    || (typeof id === 'string' && id.startsWith(PREFIX) && !id.startsWith(LEGACY_CODEX_PREFIX)
      ? MODEL_WINDOW_POLICY.anthropic
      : null);
  if (!policy) return null;
  const pickerAlias = policy.backendId === backendId && policy.pickerAlias
    ? policy.pickerAlias
    : policy.pickerAliasTemplate
      ? policy.pickerAliasTemplate.replace('{backendId}', backendId)
      : `${PREFIX}${backendId}[1m]`;
  return { ...policy, backendId, pickerAlias };
}

function gatewayAdvertisedWindow(id) {
  const policy = resolveGatewayModelPolicy(id);
  if (!policy) return null;
  return policy.backend === 'codex' && configuredContextWindow
    ? configuredContextWindow
    : policy.advertisedWindow;
}

function gatewayClientModelId(id) {
  const policy = resolveGatewayModelPolicy(id);
  if (!policy) return id;
  // Native Anthropic ids pass through untouched. Upstream owns their window
  // (advertisedWindow is null), and Claude Code sizes context off the [1m]
  // suffix on the id itself -- so rewriting one here stripped the suffix from
  // every pinned native model and compacted sessions at 167k instead of 967k.
  // Routing them through pickerAlias is not the fix either: the fallback
  // template appends [1m] unconditionally, which would claim a 1M window for
  // 200k models such as claude-haiku-4-5.
  if (policy.backend === 'anthropic') return id;
  // Copilot ids keep their own `copilot-` prefix: the `claude-` fallback below
  // would turn a 128k Copilot row into an id no Copilot rule recognises.
  if (policy.backend === 'copilot') return policy.pickerAlias;
  return longContextAliasAllowed(policy, gatewayAdvertisedWindow(id))
    ? policy.pickerAlias
    : `${PREFIX}${policy.backendId}`;
}

function codexContextWindow(id) {
  return gatewayAdvertisedWindow(id) || MODEL_WINDOW_POLICY.default.advertisedWindow;
}

function codexClientModelId(id) {
  return gatewayClientModelId(id);
}

const STATIC_ENV_BLOCK = {
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
  ENABLE_TOOL_SEARCH: 'true',
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000',
};
// SQ-537. How a project tells the shim which model profile it selected. Claude
// Code sends ANTHROPIC_CUSTOM_HEADERS on both `GET /v1/models` and
// `POST /v1/messages`, which is the only channel that identifies a project: it
// sends nothing native that does, and ANTHROPIC_BASE_URL cannot carry it (some
// 25 call sites compare that URL by exact equality, and a prefixed one trips
// SQ-307's foreign-URL guard). The env key is the user's too, one
// `Name: value` per line, so only our own line is ever written or removed.
const MODEL_PROFILE_HEADER = 'x-model-gateway-profile';
const CUSTOM_HEADERS_ENV = 'ANTHROPIC_CUSTOM_HEADERS';
const PIN_ALIASES = {
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
};
const KNOWN_GOOD_PINS = {
  opus: 'claude-opus-5[1m]',
  sonnet: 'claude-sonnet-5[1m]',
  fable: 'claude-fable-5-1[1m]',
};
const PIN_OVERRIDE_PATH = path.join(STATE, 'pins.json');
const PIN_CACHE_PATH = path.join(STATE, 'detected-pins.json');
const PIN_CACHE_TTL_MS = Number(process.env.CODEX_GATEWAY_PIN_CACHE_TTL_MS) || 24 * 60 * 60 * 1000;
const PIN_PROBE_TIMEOUT_MS = Number(process.env.CODEX_GATEWAY_PIN_PROBE_TIMEOUT_MS) || 5000;
const CLAUDE_BIN = process.env.CODEX_GATEWAY_CLAUDE_BIN || 'claude';
const LEGACY_ENV_BLOCK = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '950000' };
const GATEWAY_MODELS_CACHE = path.join(CLAUDE_CONFIG_DIR, 'cache', 'gateway-models.json');
const CLI_PATH = path.join(__dirname, '..', 'bin', 'model-gateway.js');
// The exact pin command for this tree, for refusals and setup to print. The
// Codex home is this tree's suggestion when it has one, else a placeholder.
function codexAccountSetCommand({ cliPath = CLI_PATH, ...options } = {}) {
  return `node "${cliPath}" codex-account set --codex-home ${suggestedCodexHome(options) || '<dir>'}`;
}

// Claude Code's gateway discovery cache. The id filter is what keeps this cache
// to rows Claude Code will actually route: the picker reads it under an OAuth
// login and offers whatever it finds. Every `copilot-*` row is kept (US-11):
// its upstream id may name no Claude model (copilot-gpt-*, copilot-gemini-*),
// yet the gateway serves it like any other row.
//
// SQ-537 widens it by exactly one case: `shortcutIds` are the picker ids the
// shim is advertising for this tree's own model shortcuts (model-profiles.json,
// SQ-536). Without them a shortcut reaches GET /v1/models and never the picker.
// They are listed by id, not by pattern, so nothing else gets in, and their ids
// are kept verbatim -- the shim already decided each row's picker id (and its
// `[1m]` marker) from the target's row, and re-deriving one here would rewrite
// a shortcut that happens to look like a `claude-` model id.
function gatewayDiscoveryModels(models, { shortcutIds = [] } = {}) {
  if (!Array.isArray(models)) return [];
  const shortcuts = new Set(shortcutIds);
  return models.flatMap((model) => {
    if (!model || typeof model.id !== 'string') return [];
    const shortcut = shortcuts.has(model.id);
    if (!shortcut && !/(claude|anthropic)/i.test(model.id) && !model.id.startsWith(COPILOT_PREFIX)) return [];
    const entry = { id: shortcut ? model.id : gatewayClientModelId(model.id) };
    if (typeof model.display_name === 'string') entry.display_name = model.display_name;
    return [entry];
  });
}

function readGatewayDiscoveryCache(cachePath = GATEWAY_MODELS_CACHE) {
  try { return JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch { return null; }
}

function sameGatewayDiscoveryModels(left, right) {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  return left.every((model, index) => (
    model?.id === right[index].id && model?.display_name === right[index].display_name
  ));
}

function syncGatewayDiscoveryCache({ models, shortcutIds = [], baseUrl = DEFAULT_BASE_URL, cachePath = GATEWAY_MODELS_CACHE, now = Date.now } = {}) {
  if (baseUrl === COMPAT_BASE_URL) return { state: 'skipped', reason: 'rc-compatibility', cachePath, modelCount: 0 };
  if (baseUrl !== DEFAULT_BASE_URL) return { state: 'skipped', reason: 'gateway-not-wired', cachePath, modelCount: 0 };

  const gatewayModels = gatewayDiscoveryModels(models, { shortcutIds });
  const existing = readGatewayDiscoveryCache(cachePath);
  if (existing && sameGatewayDiscoveryModels(existing.models, gatewayModels)) {
    return { state: 'unchanged', cachePath, modelCount: gatewayModels.length };
  }
  // SQ-343: the cache is one file per config dir, but wiring is per project. A
  // run from a project still wired to this gateway once replaced an account's
  // cache that belonged to another gateway (a relay on :4001), and that
  // gateway's rows vanished from /model. Never overwrite a cache whose baseUrl
  // is not one of this gateway's.
  if (existing && typeof existing.baseUrl === 'string'
    && ![DEFAULT_BASE_URL, LEGACY_DEFAULT_BASE_URL, COMPAT_BASE_URL].includes(existing.baseUrl)) {
    return { state: 'skipped', reason: 'foreign-cache', cachePath, modelCount: 0, foreignBaseUrl: existing.baseUrl };
  }

  const cache = { baseUrl, fetchedAt: now(), models: gatewayModels };
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  writeFileAtomically(cachePath, JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(cachePath, 0o600); } catch {}
  return { state: 'wrote', cachePath, modelCount: gatewayModels.length };
}

function parseVersionDirectory(version) {
  const match = String(version).match(/^(\d+)\.(\d+)\.(\d+)$/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function versionIsOlder(left, right) {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] < right[index];
  }
  return false;
}

function parseInstalledCliVersion(cliPath) {
  const pluginRoot = path.dirname(path.dirname(cliPath));
  return parseVersionDirectory(path.basename(pluginRoot));
}

function canReplaceInstalledCliPath(currentCliPath, candidateCliPath) {
  const currentVersion = parseInstalledCliVersion(currentCliPath);
  const candidateVersion = parseInstalledCliVersion(candidateCliPath);
  if (!candidateVersion) return !currentVersion;
  return !currentVersion || !versionIsOlder(candidateVersion, currentVersion);
}

function resolveNewestInstalledCliPath({ cliPath = CLI_PATH, readDirectory = fs.readdirSync, pathExists = fs.existsSync } = {}) {
  const pluginRoot = path.dirname(path.dirname(cliPath));
  const pluginCacheRoot = path.dirname(pluginRoot);
  const candidates = [cliPath];
  try {
    for (const entry of readDirectory(pluginCacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const siblingCliPath = path.join(pluginCacheRoot, entry.name, 'bin', 'model-gateway.js');
      if (pathExists(siblingCliPath)) candidates.push(siblingCliPath);
    }
  } catch {}

  return candidates.reduce((newestCliPath, candidateCliPath) => (
    canReplaceInstalledCliPath(newestCliPath, candidateCliPath) ? candidateCliPath : newestCliPath
  ));
}

function readPluginVersion() {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8'));
    return typeof version === 'string' ? version : null;
  } catch { return null; }
}

const PLUGIN_VERSION = readPluginVersion();

function mkdirs() {
  for (const directory of [STATE, LOGS]) fs.mkdirSync(directory, { recursive: true });
}

module.exports = {
  ANTHROPIC_UPSTREAM, AUTH_HEADERS, BIN_DIR, CLAUDE_BIN, CODEX_CONTEXT_WINDOWS,
  CODEX_FAMILY_RE, CODEX_UNKNOWN_MODEL_WINDOW, COMPAT_BASE_URL, COMPAT_HOST, COMPAT_PORT,
  DEFAULT_BASE_URL, DEFAULT_GATEWAY_PORTS, LEGACY_DEFAULT_BASE_URL, LEGACY_PROXY_BIN, LEGACY_SHIM_PORT, MODEL_WINDOW_POLICY,
  defaultGatewayPorts, derivedGatewayPorts, legacyHomeDirs, passwdHomeDir, physicalConfigDir,
  ANTIGRAVITY_ENDPOINT, DISPATCH_MODEL_ID, DISPATCH_ROUTE_CACHE_PATH, GATEWAY_MODELS_CACHE, GEMINI_PREFIX, GROK_ENDPOINT, GROK_PREFIX,
  HOSTS_BLOCK_END, HOSTS_BLOCK_LINE, HOSTS_BLOCK_START, KNOWN_GOOD_PINS, LEGACY_CODEX_PREFIX,
  CUSTOM_HEADERS_ENV, MODEL_PROFILE_HEADER,
  LEGACY_ENV_BLOCK, LIST_DISPATCH_MODEL, LOGS, PIN_ALIASES, PIN_CACHE_PATH,
  PIN_CACHE_TTL_MS, PIN_OVERRIDE_PATH, PIN_PROBE_TIMEOUT_MS, PLUGIN_VERSION, PREFIX,
  PUBLIC_SHIM_PORT, REQUEST_ROUTE_LOG, REQUEST_ROUTE_LOG_PATH, LIFECYCLE_LOG_PATH,
  PROJECT_WIRING_REGISTRY_PATH, ROUTE_TELEMETRY_ENABLED, ROUTE_TELEMETRY_TIMEOUT_MS, SHIM_FAILURE_PATH, SHIM_PORT, SOCKET_PATH, STATE,
  STATIC_ENV_BLOCK, TRACE_HEADERS, WIRING_CONFIG_PATH, CLI_PATH, CLAUDE_CONFIG_DIR, mkdirs,
  CODEX_TIER_SUFFIX_RE, CODEX_ULTRAFAST_MODELS, codexTierVariants, registerCodexCacheWindows,
  CLIENT_LONG_CONTEXT_WINDOW, COPILOT_ADVERTISED_WINDOW_FLOOR, COPILOT_DEFAULT_WINDOW, COPILOT_PREFIX, COPILOT_TEST_HOSTS_ENV, copilotCachedModel, copilotTestSessionOptions,
  registerCopilotCacheModels, longContextAliasAllowed,
  codexAccountSetCommand, suggestedCodexHome,
  canReplaceInstalledCliPath, codexClientModelId, codexContextWindow, codexContextWindowModelId,
  gatewayAdvertisedWindow, gatewayBackendModelId, gatewayClientModelId, gatewayDiscoveryModels,
  readGatewayDiscoveryCache, resolveGatewayModelPolicy, resolveNewestInstalledCliPath,
  sameGatewayDiscoveryModels, syncGatewayDiscoveryCache,
};
