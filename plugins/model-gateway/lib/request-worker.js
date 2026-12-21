'use strict';

const { StringDecoder } = require('node:string_decoder');
const crypto = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { writeFileAtomically } = require('./atomic-file.js');
const { createGatewayUsageEmitter, recordRequestBodyHighWater } = require('./usage-observability.js');
const grokBackend = require('./grok-backend.js');
const codexBackend = require('./codex-backend.js');
const copilotBackend = require('./copilot-backend.js');
const { CodexAccountError, readCodexAccount, verifyCodexAccount } = require('./codex-auth.js');
const { CopilotAuthError, getCopilotSession, invalidateCopilotSession, readCopilotPin } = require('./copilot-auth.js');
const { readCopilotCache, resolveCopilotModel } = require('./copilot-catalog.js');
const {
  ALIAS_LIST_COMMAND, aliasModelIds, applyProfileToRoster, bareModelId, readModelProfiles,
  resolveAlias, validateProfileName,
} = require('./model-profiles.js');
const { sanitizeToolSchemas } = require('./tool-schema.js');
const { createWakeDetector, dropPooledSockets, fetchUrl, foreignShimOwner, foreignShimOwnerMessage, gatewayInstallRoot } = require('./process-supervision.js');
const { effectiveBaseUrl, wiredMode } = require('./settings-wiring.js');
const { detectHostsCompat } = require('./remote-control.js');
const { codexBaseFromId, copilotBaseFromId, ourBaseUrls } = require('./pins.js');
const {
  ANTHROPIC_UPSTREAM, ANTIGRAVITY_ENDPOINT, AUTH_HEADERS, COMPAT_HOST,
  COMPAT_PORT, DISPATCH_ROUTE_CACHE_PATH, GEMINI_PREFIX, GROK_ENDPOINT, GROK_PREFIX, LIST_DISPATCH_MODEL,
  PLUGIN_VERSION, PREFIX, PUBLIC_SHIM_PORT, REQUEST_ROUTE_LOG,
  REQUEST_ROUTE_LOG_PATH, ROUTE_TELEMETRY_ENABLED, ROUTE_TELEMETRY_TIMEOUT_MS, SHIM_PORT, SOCKET_PATH,
  MODEL_PROFILE_HEADER, MODEL_WINDOW_POLICY, STATE, syncGatewayDiscoveryCache, TRACE_HEADERS,
  codexAccountSetCommand, codexContextWindow, codexContextWindowModelId, copilotTestSessionOptions, mkdirs,
  resolveGatewayModelPolicy, resolveNewestInstalledCliPath,
} = require('./runtime.js');
// Catalog row/readiness shape is shared with commands.js — see catalog.js. The
// catalog write/read shells live only in commands.js (SQ-35).
const {
  catalogReadiness, codexCatalogRoster, copilotCatalogRoster, gatewayModel, getGrokReadiness,
} = require('./catalog.js');

// Both the boot catalog and refreshModels() gate their Grok rows on this, and
// they must call the SAME function: if the two ever disagreed the SQ-17 race
// would come back inverted — the picker would show Grok for the first seconds
// after a restart and then watch it vanish. Re-reading auth per call (rather
// than caching one boot-time answer) is deliberate: a user who runs `grok` and
// logs in mid-session gets the row on the next refresh instead of after a
// restart. Without auth every claude-grok-* request dies at readGrokAuth, so
// advertising the row unconditionally published a guaranteed-dead picker entry.
function grokIsAdvertisable() {
  return getGrokReadiness().ready;
}

// Which backend claims a model id, or null for everything else (native
// Anthropic passthrough, and the user-named shortcuts resolved just before
// this). `copilot-` sits outside the `claude-` family so no other rule can
// claim one; it is still checked first.
function gatewayProviderForId(model) {
  if (copilotBaseFromId(model)) return 'copilot';
  if (codexBaseFromId(model)) return 'codex';
  if (typeof model !== 'string') return null;
  if (model.startsWith(GROK_PREFIX)) return 'grok';
  if (model.startsWith(GEMINI_PREFIX)) return 'antigravity';
  return null;
}

const CODEX_READINESS_MESSAGES = {
  'shim-down': () => `Codex dispatch refused: the model-gateway shim is down. Run \`node "${__filename}" ensure\`, then retry. No Anthropic fallback was used.`,
  // SQ-175: a port held by another install root (usually another Claude account's
  // gateway) used to fall through to serving-version-mismatch, which prescribed an
  // `ensure` that can only refuse to stop the foreign process.
  'foreign-shim-owner': (checks) => foreignShimOwnerMessage(checks?.foreignShimOwner, PUBLIC_SHIM_PORT),
  'serving-version-mismatch': () => `Codex dispatch refused: model-gateway is serving a stale shim version. Run \`node "${resolveNewestInstalledCliPath()}" ensure\`, then retry. No Anthropic fallback was used.`,
};

// ------------------------------------------------ Codex readiness (US-9)
//
// Codex requests go straight to the ChatGPT Codex backend (claude-code-proxy was
// removed in SQ-493), so readiness checks what a request needs: this
// tree's pinned account (codex-account.json) and a load of that account's
// auth.json tokens with the identity check, through verifyCodexAccount, so a
// readiness failure carries the same CodexAccountError code (unpinned,
// invalid-pin, default-home-refused, auth-missing, auth-invalid,
// identity-mismatch) a request would be refused with. No network: an access
// token near expiry is refreshed by the next request, not by a health probe.
function codexAccountCheck({ verifyAccount = () => verifyCodexAccount() } = {}) {
  try {
    const account = verifyAccount();
    // No account id: this object is served by /healthz and printed by doctor (SQ-501).
    return { ok: true, state: 'ready', codexHome: account.codexHome, email: account.email, message: null };
  } catch (error) {
    const state = error instanceof CodexAccountError && typeof error.code === 'string' && error.code ? error.code : 'account-unavailable';
    return { ok: false, state, codexHome: null, email: null, message: error?.message || 'The pinned Codex account could not be read.' };
  }
}

// States a `codex-account set` fixes; the others (a login on disk that is
// missing, unreadable or another account) are fixed by logging in again, which
// the CodexAccountError message itself names.
const PIN_GUIDANCE_STATES = new Set(['unpinned', 'invalid-pin', 'default-home-refused']);

function codexAccountRefusal(account) {
  const pin = PIN_GUIDANCE_STATES.has(account?.state) ? ` For this tree: \`${codexAccountSetCommand()}\`.` : '';
  return `Codex dispatch refused: ${account?.message || 'The pinned Codex account could not be read.'}${pin} No Anthropic fallback was used.`;
}

const CODEX_READY_MESSAGE = (checks) => `Codex readiness confirms the pinned Codex account${checks.codexAccount?.email ? ` (${checks.codexAccount.email})` : ''} and its login on disk, the shim, and the serving version; Codex requests go directly to the ChatGPT Codex backend with that login. It does not prove a streaming request will succeed.`;

// Shared by this file and lib/commands.js, which pass their own message tables.
function codexReadinessMessage(state, checks, messages) {
  if (state === 'ready') return CODEX_READY_MESSAGE(checks);
  if (checks.codexAccount && !checks.codexAccount.ok && state === checks.codexAccount.state) {
    return codexAccountRefusal(checks.codexAccount);
  }
  return messages[state](checks);
}

async function getCodexReadiness({
  shimHealth = undefined,
  fetchHealth = fetchShimHealth,
  foreignOwner = foreignShimOwner,
  verifyAccount = undefined,
  messages = CODEX_READINESS_MESSAGES,
} = {}) {
  const health = shimHealth === undefined ? await fetchHealth() : shimHealth;
  const codexAccount = codexAccountCheck(verifyAccount ? { verifyAccount } : {});
  const shimRunning = Boolean(health?.ok);
  const servingVersion = servingShimVersion(health);
  const checks = {
    backend: 'direct',
    codexAccount,
    codexAuth: codexAccount.ok,
    shimRunning,
    servingVersion,
    installedVersion: PLUGIN_VERSION,
    servingVersionMatches: shimRunning && servingVersionIsCurrentOrNewer(servingVersion, PLUGIN_VERSION),
  };
  checks.foreignShimOwner = shimRunning
    ? foreignOwner({ health, servingVersionMatches: checks.servingVersionMatches })
    : null;
  const state = readinessState(checks);
  return {
    ready: state === 'ready',
    state,
    message: codexReadinessMessage(state, checks, messages),
    checks,
    health,
  };
}

function readinessState(checks) {
  if (checks.foreignShimOwner) return 'foreign-shim-owner';
  if (!checks.codexAccount?.ok) return checks.codexAccount?.state || 'account-unavailable';
  if (!checks.shimRunning) return 'shim-down';
  if (!checks.servingVersionMatches) return 'serving-version-mismatch';
  return 'ready';
}

async function fetchShimHealth() {
  try {
    const r = await fetchUrl(`http://127.0.0.1:${SHIM_PORT}/healthz`, { timeout: 2000 });
    return JSON.parse(r.body.toString());
  } catch { return null; }
}

function servingShimVersion(health) {
  return health?.supervisorVersion || health?.version || null;
}

function servingVersionIsCurrentOrNewer(servingVersion, installedVersion) {
  if (servingVersion === installedVersion) return true;
  const serving = String(servingVersion || '').match(/(\d+)\.(\d+)\.(\d+)/);
  const installed = String(installedVersion || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!serving || !installed) return false;
  for (let index = 1; index <= 3; index++) {
    if (serving[index] !== installed[index]) return Number(serving[index]) > Number(installed[index]);
  }
  return true;
}

const PLAN_TOOLS = ['EnterPlanMode', 'ExitPlanMode'];

const DEFAULT_GROK_MODELS = grokBackend.GROK_MODELS;

const CODEX_SENTRY_ENABLED = process.env.CODEX_GATEWAY_SENTRY !== '0';
const configuredCompactTrigger = Number(process.env.CODEX_GATEWAY_COMPACT_TRIGGER);
const CODEX_COMPACT_HEADROOM = 40000;

function effectiveCodexSentryPolicy(policy, compactTrigger = configuredCompactTrigger) {
  if (policy?.sentry !== 'codex-synthetic-413') return null;
  if (!Number.isFinite(policy.backendWindow) || policy.backendWindow <= CODEX_COMPACT_HEADROOM) {
    throw new Error(`model-gateway: invalid Codex sentry backend window for ${policy.backendId}`);
  }
  const derivedTrigger = policy.backendWindow - CODEX_COMPACT_HEADROOM;
  if (Number.isFinite(compactTrigger) && compactTrigger > 0 && compactTrigger <= derivedTrigger) {
    return { backendWindow: policy.backendWindow, compactTrigger, source: 'env' };
  }
  return { backendWindow: policy.backendWindow, compactTrigger: derivedTrigger, source: 'derived' };
}

function sentryPolicyFor(model) {
  const policy = resolveGatewayModelPolicy(model);
  const sentryPolicy = effectiveCodexSentryPolicy(policy);
  if (sentryPolicy && policy.backend !== 'codex') {
    throw new Error(`model-gateway: non-Codex model ${policy.backendId} cannot use the Codex sentry`);
  }
  return sentryPolicy;
}

function assertAnthropicPassthroughSentryIsDisabled(model) {
  const policy = resolveGatewayModelPolicy(model);
  if (policy?.backend === 'anthropic' && policy.sentry !== 'none') {
    throw new Error(`model-gateway: Anthropic passthrough model ${policy.backendId} must not use the Codex sentry`);
  }
}
const configuredSseHeartbeatSeconds = Number(process.env.CODEX_GATEWAY_SSE_HEARTBEAT_S);
const SSE_HEARTBEAT_MS = Number.isFinite(configuredSseHeartbeatSeconds) && configuredSseHeartbeatSeconds >= 0
  ? configuredSseHeartbeatSeconds * 1000
  : 20000;
// SQ-21: a bare Node socket error reaching the client is indistinguishable
// between "a local upstream is mid-restart and this recovers itself" and "it
// is dead, go fix it." Transient codes get wording that says wait;
// everything else gets a concrete next step. This file has no visibility
// into the caller's own retry budget (that lives in Claude Code's client, out
// of scope here), so we do not fabricate an
// attempt number — only classify and point at the right command.
const TRANSIENT_UPSTREAM_CONNECT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE']);

function upstreamConnectErrorMessage(e, url) {
  const code = e && e.code;
  const isLocal = !!url && ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  // Only a 127.0.0.1/localhost target is a component this plugin supervises
  // and can point a user at `model-gateway status`/`doctor` for. An external
  // origin (Anthropic passthrough, antigravity) is named by its origin
  // instead — calling it "the local gateway proxy" would be wrong.
  const component = isLocal ? 'the local gateway proxy' : `the upstream at ${url.origin}`;
  if (code && TRANSIENT_UPSTREAM_CONNECT_CODES.has(code)) {
    return `model-gateway: ${component} is temporarily unreachable (${code}). `
      + 'This usually happens for a few seconds while the supervisor restarts it; recovery is automatic and '
      + 'this request will be retried. If it does not recover within a minute, run `model-gateway status` '
      + '(or `model-gateway doctor` for a full diagnosis).';
  }
  return `model-gateway: ${component} failed${code ? ` (${code})` : ''}: ${e && e.message}. `
    + 'This does not look like a transient restart. Run `model-gateway status` to check its health, '
    + 'or `model-gateway doctor` for a full diagnosis.';
}

const ROUTE_MARKER_RE = /\[(sidequest-route) model=([a-z0-9][a-z0-9.-]{0,63})(?: effort=(low|medium|high|xhigh|max))?\]/g;
// Cheap byte prefilter so the id-direct codex route (SQ-299) only pays for a
// structured message scan when the body could carry a marker at all. Every
// ordinary picker request for a published id skips it.
const ROUTE_MARKER_PROBE = 'sidequest-route';
const configuredDispatchCacheTtlMs = Number(process.env.CODEX_GATEWAY_DISPATCH_CACHE_TTL_MS);
const DISPATCH_CACHE_TTL_MS = Number.isFinite(configuredDispatchCacheTtlMs) && configuredDispatchCacheTtlMs > 0
  ? configuredDispatchCacheTtlMs
  : 4 * 60 * 60 * 1000;
const configuredDispatchCacheMaxSessions = Number(process.env.CODEX_GATEWAY_DISPATCH_CACHE_MAX_SESSIONS);
const DISPATCH_CACHE_MAX_SESSIONS = Number.isInteger(configuredDispatchCacheMaxSessions) && configuredDispatchCacheMaxSessions > 0
  ? configuredDispatchCacheMaxSessions
  : 500;

class DispatchSessionRouteCache {
  constructor({
    ttlMs = DISPATCH_CACHE_TTL_MS,
    maxSessions = DISPATCH_CACHE_MAX_SESSIONS,
    now = Date.now,
    cachePath = null,
  } = {}) {
    this.ttlMs = ttlMs;
    this.maxSessions = maxSessions;
    this.now = now;
    this.cachePath = cachePath;
    this.routes = new Map();
    this.load();
  }

  get(requestIdentity) {
    if (!requestIdentity) return null;
    const entry = this.routes.get(requestIdentity);
    if (!entry) return null;
    const now = this.now();
    if (now - entry.lastUsedAt >= this.ttlMs) {
      this.routes.delete(requestIdentity);
      this.persist();
      return null;
    }
    entry.lastUsedAt = now;
    this.routes.delete(requestIdentity);
    this.routes.set(requestIdentity, entry);
    this.persist();
    return { model: entry.model, effort: entry.effort };
  }

  set(requestIdentity, route) {
    if (!requestIdentity || !route || !validDispatchRoute(route)) return;
    const now = this.now();
    this.prune(now);
    this.routes.delete(requestIdentity);
    this.routes.set(requestIdentity, { model: route.model, effort: route.effort, lastUsedAt: now });
    this.prune(now);
    this.persist();
  }

  load() {
    if (!this.cachePath) return;
    try {
      const stored = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      if (!stored || stored.version !== 1 || !Array.isArray(stored.routes)) return;
      for (const entry of stored.routes) {
        const [key, route] = Array.isArray(entry) ? entry : [];
        if (typeof key !== 'string' || !Number.isFinite(route?.lastUsedAt) || !validDispatchRoute(route)) continue;
        this.routes.set(key, { model: route.model, effort: route.effort, lastUsedAt: route.lastUsedAt });
      }
      this.prune(this.now());
      this.persist();
    } catch {}
  }

  prune(now) {
    for (const [key, entry] of this.routes) {
      if (now - entry.lastUsedAt >= this.ttlMs) this.routes.delete(key);
    }
    while (this.routes.size > this.maxSessions) this.routes.delete(this.routes.keys().next().value);
  }

  persist() {
    if (!this.cachePath) return;
    try {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
      writeFileAtomically(this.cachePath, JSON.stringify({ version: 1, routes: [...this.routes] }) + '\n', { mode: 0o600 });
    } catch {}
  }
}

function validDispatchRoute(route) {
  return typeof route?.model === 'string'
    && /^[a-z0-9][a-z0-9.-]{0,63}$/.test(route.model)
    && (route.effort == null || ['low', 'medium', 'high', 'xhigh', 'max'].includes(route.effort));
}

function sessionIdFromMetadata(metadata) {
  const userId = metadata && typeof metadata.user_id === 'string' ? metadata.user_id : null;
  if (!userId) return null;
  try {
    const parsed = JSON.parse(userId);
    return safeMetadataId(parsed && parsed.session_id);
  } catch {}
  const marker = '_session_';
  const markerIndex = userId.lastIndexOf(marker);
  return markerIndex >= 0 ? safeMetadataId(userId.slice(markerIndex + marker.length)) : null;
}

function dispatchRequestIdentity(req, payload) {
  const headerSessionId = safeMetadataId(requestHeader(req, 'x-claude-code-session-id'));
  const sessionId = headerSessionId || sessionIdFromMetadata(payload && payload.metadata);
  if (!sessionId) return null;
  const agentId = safeMetadataId(requestHeader(req, 'x-claude-code-agent-id'));
  const parentAgentId = safeMetadataId(requestHeader(req, 'x-claude-code-parent-agent-id'));
  return {
    key: !agentId && parentAgentId ? null : JSON.stringify([sessionId, agentId]),
    parentKey: agentId && parentAgentId && agentId !== parentAgentId
      ? JSON.stringify([sessionId, parentAgentId])
      : null,
    sessionId,
    agentId,
    parentAgentId,
    sessionSource: headerSessionId ? 'header' : 'metadata',
  };
}

// SQ-537. The model profile this request's project selected, or null. The only
// thing Claude Code sends that identifies a project is the project's own
// ANTHROPIC_CUSTOM_HEADERS, so this header is read exactly where the
// x-claude-code-* headers above are, on both /v1/models and /v1/messages.
// A value this tree could not have written (bad shape) is treated as absent:
// a profile only ever makes the answer shorter, so failing open is the safe
// direction and doctor is the place that says a name is unknown.
function requestProfileName(req) {
  const raw = requestHeader(req, MODEL_PROFILE_HEADER);
  const name = typeof raw === 'string' ? raw.trim() : '';
  return name && !validateProfileName(name) ? name : null;
}

function routeMarkersInText(text, markers = []) {
  const matcher = new RegExp(ROUTE_MARKER_RE);
  let match;
  while ((match = matcher.exec(text))) markers.push({ model: match[2], effort: match[3] || null });
  return markers;
}

function onlyRoute(markers) {
  return markers.length === 1 ? markers[0] : null;
}

function dispatchRouteFromRawBody(raw) {
  return onlyRoute(routeMarkersInText(String(raw)));
}

function dispatchModelFromRawBody(raw) {
  const route = dispatchRouteFromRawBody(raw);
  return route ? route.model : null;
}

// The legitimate marker lives in the dispatch briefing, so only user-authored
// text counts. tool_result blocks can echo marker-shaped text from a fixture,
// log, or diff and must not influence the next request's route (SQ-375).
function dispatchRouteMarkersFromMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const markers = [];
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    const content = message.content;
    if (typeof content === 'string') {
      routeMarkersInText(content, markers);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        routeMarkersInText(block.text, markers);
      }
    }
  }
  return markers;
}

function dispatchRouteFromMessages(messages) {
  return onlyRoute(dispatchRouteMarkersFromMessages(messages));
}

// dns.resolve4()/resolve6() query DNS directly and, unlike dns.lookup() (what
// http/https use by default), never consult the OS hosts file. That's exactly
// why this exists: RC-compatibility mode only works because the user's hosts
// file maps COMPAT_HOST to loopback, but that same mapping would make the
// shim's own "everything else -> real Anthropic" forward resolve right back
// to itself if it used the default resolver — infinite self-forwarding. A
// factory (not a module singleton) so tests can inject fake resolvers and get
// an isolated cache. On resolution failure this errors closed rather than
// falling back to dns.lookup(), which would silently recreate the recursion.
function createHostsBypassResolver({ resolve4, resolve6, ttlMs = 5 * 60 * 1000 } = {}) {
  const doResolve4 = resolve4 || dns.promises.resolve4;
  const doResolve6 = resolve6 || dns.promises.resolve6;
  let cache = { at: 0, value: null };
  async function resolve(hostname) {
    const now = Date.now();
    if (cache.value && now - cache.at < ttlMs) return cache.value;
    let result = null;
    try {
      const addrs = await doResolve4(hostname);
      if (addrs && addrs.length) result = { address: addrs[0], family: 4 };
    } catch { /* try AAAA below */ }
    if (!result) {
      try {
        const addrs = await doResolve6(hostname);
        if (addrs && addrs.length) result = { address: addrs[0], family: 6 };
      } catch { /* both failed */ }
    }
    if (result) { cache = { at: now, value: result }; return result; }
    return cache.value || null; // serve stale on a transient DNS blip rather than recurse
  }
  function lookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const all = options?.all === true;
    resolve(hostname).then(
      (r) => (r
        // Node 22's connection auto-selection asks custom lookups for
        // `all: true` and requires an array of { address, family } records.
        // Returning the legacy scalar shape in that mode makes Node treat
        // the first character of the address as a record, then fail with
        // `Invalid IP address: undefined`. Older callers still require the
        // three-argument callback shape.
        ? (all ? callback(null, [r]) : callback(null, r.address, r.family))
        : callback(new Error(`model-gateway: could not resolve ${hostname} via DNS to bypass the hosts compatibility entry`))),
      callback,
    );
  }
  return { lookup, resolve };
}

function loopbackTelemetryEndpoint() {
  if (!ROUTE_TELEMETRY_ENABLED) return null;
  const explicit = process.env.CODEX_GATEWAY_TELEMETRY_ENDPOINT;
  if (explicit === '0') return null;
  let raw = explicit || process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  let appendTracesPath = false;
  if (!raw && process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    raw = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    appendTracesPath = true;
  }
  if (!raw) raw = 'http://127.0.0.1:4318/v1/traces';
  try {
    const endpoint = new URL(raw);
    const hostname = endpoint.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const loopback = hostname === 'localhost' || hostname === '::1' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
    if (!loopback || !['http:', 'https:'].includes(endpoint.protocol)) return null;
    if (hostname === 'localhost') endpoint.hostname = '127.0.0.1';
    if (appendTracesPath) endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/v1/traces`;
    endpoint.search = '';
    endpoint.hash = '';
    return endpoint;
  } catch {
    return null;
  }
}

function parseIncomingTraceparent(headers) {
  if (!ROUTE_TELEMETRY_ENABLED) return null;
  const value = headers.traceparent;
  if (typeof value !== 'string') return null;
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-[0-9a-f-]+)?$/.exec(value.trim());
  if (!match || match[1] === 'ff' || (match[1] === '00' && match[5])) return null;
  if (/^0{32}$/.test(match[2]) || /^0{16}$/.test(match[3])) return null;
  return { traceId: match[2], parentSpanId: match[3], flags: parseInt(match[4], 16) };
}

function safeMetadataId(value, maxLength = 128) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength) return null;
  return /^[a-zA-Z0-9][a-zA-Z0-9._:/\[\]-]*$/.test(value) ? value : null;
}

function otlpAttribute(key, value) {
  if (value == null) return null;
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return { key, value: { intValue: String(value) } };
    return { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: String(value) } };
}

function postRouteSpan(endpoint, span) {
  if (!endpoint) return;
  try {
    const body = JSON.stringify({
      resourceSpans: [{
        resource: { attributes: [otlpAttribute('service.name', 'model-gateway')] },
        scopeSpans: [{
          scope: { name: 'loadout.codex-gateway' },
          spans: [span],
        }],
      }],
    });
    const client = endpoint.protocol === 'https:' ? https : http;
    const telemetryReq = client.request(endpoint, {
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, (telemetryRes) => telemetryRes.resume());
    telemetryReq.on('socket', (socket) => socket.unref());
    telemetryReq.on('error', () => {});
    telemetryReq.setTimeout(ROUTE_TELEMETRY_TIMEOUT_MS, () => telemetryReq.destroy());
    telemetryReq.end(body);
  } catch {}
}

function routeStatus(statusCode, override) {
  if (override) return override;
  if (!Number.isInteger(statusCode)) return 'upstream_error';
  if (statusCode >= 500) return 'server_error';
  if (statusCode >= 400) return 'client_error';
  return 'ok';
}

function buildRouteTelemetry(req) {
  const endpoint = loopbackTelemetryEndpoint();
  if (!endpoint) return { setRoute() {}, finish() {} };
  const incoming = parseIncomingTraceparent(req.headers);
  const traceId = incoming?.traceId || crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  const parentSpanId = incoming?.parentSpanId || null;
  const routeId = crypto.randomUUID();
  const sessionId = safeMetadataId(requestHeader(req, 'x-claude-code-session-id'));
  const startedAt = BigInt(Date.now()) * 1000000n;
  const started = process.hrtime.bigint();
  let route = {};
  let finished = false;
  return {
    setRoute(nextRoute) {
      route = { ...nextRoute };
    },
    finish(statusCode, statusOverride = null) {
      if (finished) return;
      finished = true;
      try {
        const elapsed = process.hrtime.bigint() - started;
        const durationMs = Number(elapsed) / 1000000;
        const status = routeStatus(statusCode, statusOverride);
        const attributes = [
          otlpAttribute('source', 'codex-gateway'),
          otlpAttribute('source_event_id', routeId),
          otlpAttribute('source_schema', '1'),
          otlpAttribute('event_name', 'codex_gateway.route'),
          otlpAttribute('route_id', routeId),
          otlpAttribute('trace_id', traceId),
          otlpAttribute('span_id', spanId),
          otlpAttribute('parent_span_id', parentSpanId),
          otlpAttribute('trace_linked', !!incoming),
          otlpAttribute('session_id', sessionId),
          otlpAttribute('selected_model', safeMetadataId(route.selectedModel)),
          otlpAttribute('effective_model', safeMetadataId(route.effectiveModel)),
          otlpAttribute('backend', ['codex', 'anthropic'].includes(route.backend) ? route.backend : null),
          otlpAttribute('effort', ['low', 'medium', 'high', 'xhigh', 'max'].includes(route.effort) ? route.effort : null),
          otlpAttribute('fallback', route.fallback === true),
          otlpAttribute('via', ['direct', 'dispatch', 'dispatch-cached'].includes(route.via) ? route.via : null),
          otlpAttribute('status', status),
          otlpAttribute('status_code', Number.isInteger(statusCode) ? statusCode : null),
          otlpAttribute('duration_ms', durationMs),
        ].filter(Boolean);
        const endedAt = startedAt + elapsed;
        postRouteSpan(endpoint, {
          traceId,
          spanId,
          ...(parentSpanId ? { parentSpanId } : {}),
          ...(incoming ? { flags: incoming.flags } : {}),
          name: 'codex-gateway.route',
          kind: 2,
          startTimeUnixNano: startedAt.toString(),
          endTimeUnixNano: endedAt.toString(),
          attributes,
          events: [{ timeUnixNano: endedAt.toString(), name: 'codex-gateway.route', attributes }],
          status: { code: status === 'ok' ? 1 : 2 },
        });
      } catch {}
    },
  };
}

// elapsedMs() is the request's age since its headers arrived, whether or not
// OTLP route telemetry is enabled: the Codex route-log entry (SQ-514) records
// it as latencyMs.
function createRouteTelemetry(req) {
  const arrived = process.hrtime.bigint();
  const elapsedMs = () => Math.round(Number(process.hrtime.bigint() - arrived) / 1000000);
  try {
    return { ...buildRouteTelemetry(req), elapsedMs };
  } catch {
    return { setRoute() {}, finish() {}, elapsedMs };
  }
}

function requestHeader(req, name) {
  const value = req.headers[name];
  return typeof value === 'string' ? value : null;
}

// Best-effort liveness probe for a unix socket file: connect and see what
// happens. ECONNREFUSED means the listening end is gone (the file outlived
// its process) -- anything else (a real accept, a timeout, a permission
// error) is treated as "someone might still be home" and must not be
// second-guessed here.
function probeUnixSocketLive(socketPath, { timeoutMs = 300 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect(socketPath);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish('live'));
    socket.once('timeout', () => finish('unknown'));
    socket.once('error', (error) => finish(error.code === 'ECONNREFUSED' ? 'stale' : 'unknown'));
  });
}

// SIGTERM during the concurrent-`ensure` race (see commands.js) -- and any
// other unclean worker death -- kills this process before it can unlink its
// own ANTHROPIC_UNIX_SOCKET file. Node's listen() never removes an existing
// path for you, so the next boot hits EADDRINUSE forever on a file nothing is
// behind, and silently keeps running on TCP only. Before binding, decide
// whether the file is an orphan (safe to remove) or a live peer's socket
// (must NOT be touched -- stealing a healthy peer's socket out from under it
// is worse than the noisy bind failure this is fixing). When the probe is
// inconclusive, the conservative choice is to leave the file alone and let
// listen() fail and report why.
async function reclaimStaleUnixSocket(socketPath) {
  let stat;
  try {
    stat = fs.statSync(socketPath);
  } catch {
    return 'absent';
  }
  if (!stat.isSocket()) return 'not-a-socket'; // not ours to clean up; let listen() fail loudly
  const liveness = await probeUnixSocketLive(socketPath);
  if (liveness === 'live') {
    console.log(`model-gateway: ANTHROPIC_UNIX_SOCKET ${socketPath} is already being served by a live peer; leaving it in place and staying on TCP only for this process.`);
    return 'live';
  }
  if (liveness === 'stale') {
    try {
      fs.unlinkSync(socketPath);
      console.log(`model-gateway: removed a stale ANTHROPIC_UNIX_SOCKET file at ${socketPath} (no live peer answered; likely left behind by an unclean shutdown)`);
      return 'removed';
    } catch (error) {
      if (error.code === 'ENOENT') return 'absent';
      console.error(`model-gateway: found a stale ANTHROPIC_UNIX_SOCKET file at ${socketPath} but could not remove it: ${error.code || error.message}`);
      return 'unknown';
    }
  }
  return 'unknown'; // inconclusive -- when in doubt, do not unlink
}

// The route log's directory creation used to sit inside the per-request write:
// every logged request paid three mkdirSync calls to create directories that
// already existed. The directory is created once, on the first write of a
// worker's life, and only again if a write proves it has gone away — the one
// case the per-request mkdirs was really covering (a user or a test removing
// the logs directory under a live worker).
function createRequestRouteLogWriter({
  logPath = REQUEST_ROUTE_LOG_PATH,
  makeDirectories = mkdirs,
  appendFile = fs.appendFileSync,
  report = console.error,
} = {}) {
  let directoryReady = false;
  const ensureDirectory = () => {
    makeDirectories();
    directoryReady = true;
  };
  const append = (entry) => appendFile(logPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  return function writeRequestRouteEntry(entry) {
    try {
      if (!directoryReady) ensureDirectory();
      append(entry);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') {
        try {
          ensureDirectory();
          append(entry);
          return true;
        } catch (retryError) {
          report(`model-gateway: could not write request route log: ${retryError.code || retryError.message}`);
          return false;
        }
      }
      report(`model-gateway: could not write request route log: ${error.code || error.message}`);
      return false;
    }
  };
}

function runWorker() {
  process.once('disconnect', () => process.exit(0));
  const writeRequestRouteEntry = createRequestRouteLogWriter();
  let modelCache = {
    at: 0,
    // gatewayModel takes (id, backend); a bare .map(gatewayModel) would pass
    // the array index as the backend and null out every boot-catalog row.
    // refreshModels() is fired unawaited below while /healthz already answers
    // ok, so this catalog is what a picker sees for the first seconds after a
    // boot or restart. It carries every statically-known row for that reason:
    // omitting the Grok defaults hid claude-grok-*[1m] from that window.
    // Antigravity stays out — its roster is live-only (see refreshModels).
    // The Grok rows are gated on grokIsAdvertisable() here and in
    // refreshModels() alike, so this window and the steady state agree.
    // The Codex rows are the pinned account's own roster from the start
    // (codexCatalogRoster reads local files only): an unpinned tree advertises
    // no Codex rows even for a moment. The Copilot rows (US-11) likewise come
    // only from the pinned GitHub login's copilot-models.json.
    data: [
      ...[...codexCatalogRoster().ids, ...(LIST_DISPATCH_MODEL ? ['auto'] : [])].map((id) => gatewayModel(id)),
      ...(grokIsAdvertisable() ? DEFAULT_GROK_MODELS.map((model) => gatewayModel(model.id, 'grok')) : []),
      ...copilotCatalogRoster().ids.map((id) => gatewayModel(id, 'copilot')),
    ].filter(Boolean),
  };
  const counters = { models: 0, codex: 0, grok: 0, gemini: 0, copilot: 0, anthropic: 0 };
  const dispatchRoutes = new DispatchSessionRouteCache({ cachePath: DISPATCH_ROUTE_CACHE_PATH });
  const usageEmitter = createGatewayUsageEmitter();
  const settingsWiring = wiredMode();
  if (ourBaseUrls().includes(process.env.ANTHROPIC_BASE_URL) && !settingsWiring) {
    console.error('model-gateway: ANTHROPIC_BASE_URL is shell-only; wire it through local .claude/settings.local.json or global settings so background sessions stay metered');
  }
  const sentrySessions = new Map();
  const sentryModels = new Map();
  // hostsDetected drives the DNS-bypass decision below regardless of whether
  // this process itself managed to bind the compat port; the OS hosts file is
  // machine-wide and would misdirect the passthrough forward either way.
  const compatState = { hostsDetected: false, hostsLine: null, port80Bound: false, reason: null };
  const servers = new Set();
  let draining = false;
  let activeRequests = 0;
  const anthropicBypass = createHostsBypassResolver();

  function beginDrain() {
    let remaining = servers.size;
    if (remaining === 0) return process.exit(0);
    for (const server of servers) {
      server.close(() => {
        remaining -= 1;
        if (remaining === 0) process.exit(0);
      });
      server.closeIdleConnections?.();
    }
  }

  function trackInFlight(res) {
    activeRequests += 1;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      activeRequests -= 1;
      if (draining && activeRequests === 0) {
        for (const server of servers) server.closeAllConnections?.();
      }
    };
    res.once('finish', finish);
    res.once('close', finish);
  }

  function requestSessionId(req) {
    const sessionId = req.headers['x-claude-code-session-id'];
    return typeof sessionId === 'string' && sessionId ? sessionId : null;
  }

  // A local audit trail for which model went where. This is intentionally a
  // small, fixed schema, never a dump of the request: prompts, messages, tools,
  // auth, and arbitrary headers are all excluded. Keep only Claude Code's safe
  // session/agent correlation values and whether the session came from its
  // canonical header or metadata fallback.
  function requestRouteLog(req, backend, model, pathOnly, via = null, effort = null, identity = null, markersLength = null, inheritedFromAgentId = null) {
    if (!REQUEST_ROUTE_LOG) return;
    writeRequestRouteEntry(requestRouteEntry(req, backend, model, pathOnly, via, effort, identity, markersLength, inheritedFromAgentId));
  }

  function requestRouteEntry(req, backend, model, pathOnly, via = null, effort = null, identity = null, markersLength = null, inheritedFromAgentId = null) {
    const sessionId = identity?.sessionId || requestSessionId(req);
    const entry = {
      at: new Date().toISOString(),
      backend,
      model: typeof model === 'string' ? model : null,
      path: pathOnly,
      ...(via ? { via } : {}),
      ...(effort ? { effort } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(identity?.agentId ? { agentId: identity.agentId } : {}),
      ...(identity?.parentAgentId ? { parentAgentId: identity.parentAgentId } : {}),
      ...(inheritedFromAgentId ? { inheritedFromAgentId } : {}),
      ...(identity?.sessionSource ? { sessionSource: identity.sessionSource } : {}),
      ...(Number.isInteger(markersLength) ? { markersLength } : {}),
    };
    return entry;
  }

  // SQ-514: a routed Codex request is route-logged once its outcome is known,
  // so the audit trail says which model and which account served it. The entry
  // is the usual one (its `at` is still the request's arrival) plus `status`
  // (the HTTP status the client got, 499 when the client went away first),
  // `latencyMs` (request arrival to that outcome) and `accountEmail` (the
  // pinned Codex account's email, once forwardCodexDirect has read the pin).
  // Never the account id and never a token. It is written from the route's
  // telemetry finish(), which every Codex outcome calls exactly once, and
  // codex-backend calls it before ending the response, so the entry is on disk
  // before the client sees the last byte. A path that never reaches finish()
  // (a throw the routing catch turns into a 500) still gets its entry when the
  // response closes, with the status the client was sent.
  function codexRouteLog(req, res, routeTelemetry, entryArgs) {
    let accountEmail = null;
    let written = false;
    const entry = REQUEST_ROUTE_LOG ? requestRouteEntry(req, ...entryArgs) : null;
    const write = (statusCode) => {
      if (!entry || written) return;
      written = true;
      const latencyMs = routeTelemetry.elapsedMs?.();
      writeRequestRouteEntry({
        ...entry,
        ...(Number.isInteger(statusCode) ? { status: statusCode } : {}),
        ...(Number.isInteger(latencyMs) ? { latencyMs } : {}),
        ...(accountEmail ? { accountEmail } : {}),
      });
    };
    if (entry) res.once('close', () => write(res.headersSent ? res.statusCode : 499));
    const telemetry = {
      ...routeTelemetry,
      setRoute: (route) => routeTelemetry.setRoute(route),
      finish(statusCode, statusOverride = null) {
        write(statusCode);
        return routeTelemetry.finish(statusCode, statusOverride);
      },
    };
    return {
      telemetry,
      setAccount(account) {
        accountEmail = typeof account?.email === 'string' && account.email ? account.email : null;
      },
    };
  }

  function codexSessionId(req) {
    return CODEX_SENTRY_ENABLED ? requestSessionId(req) : null;
  }

  function sentryModel(model) {
    const modelId = codexContextWindowModelId(model);
    let state = sentryModels.get(modelId);
    if (!state) {
      const sentryPolicy = sentryPolicyFor(model);
      if (!sentryPolicy) throw new Error(`model-gateway: no Codex sentry policy for ${modelId}`);
      state = { ...sentryPolicy, observedCeiling: null };
      sentryModels.set(modelId, state);
    }
    return state;
  }

  function sentrySession(sessionId, model) {
    if (!sessionId) return null;
    let session = sentrySessions.get(sessionId);
    if (!session) {
      session = new Map();
      sentrySessions.set(sessionId, session);
    }
    const modelId = codexContextWindowModelId(model);
    let state = session.get(modelId);
    if (!state) {
      state = { usage: 0, fired: false };
      session.set(modelId, state);
    }
    return state;
  }

  function recordSentryUsage(sessionId, event, model) {
    if (!sessionId || event.type !== 'message_delta' || !event.usage) return;
    const usage = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
      .reduce((total, field) => total + (Number.isFinite(event.usage[field]) ? event.usage[field] : 0), 0);
    if (usage <= 0) return;
    const state = sentrySession(sessionId, model);
    state.usage = usage;
    const compactTrigger = sentryModel(model).compactTrigger;
    const lowWatermark = compactTrigger - Math.min(CODEX_COMPACT_HEADROOM, compactTrigger * 0.25);
    if (usage < lowWatermark) state.fired = false;
  }

  function contextOverflowBody(actualTokens, maxTokens, prefix) {
    return JSON.stringify({
      type: 'error',
      error: {
        type: 'request_too_large',
        message: `${prefix} (${actualTokens} tokens > ${maxTokens} tokens)`,
      },
    });
  }

  // onFire(413) runs after the headers are written and before the body ends,
  // so the caller's telemetry and route-log entry land before the client
  // sees the response complete.
  function fireContextSentry(res, sessionId, model, onFire = null) {
    if (!sentryPolicyFor(model)) return false;
    const state = sentrySession(sessionId, model);
    const compactTrigger = sentryModel(model).compactTrigger;
    if (!state || state.fired || state.usage <= compactTrigger) return false;
    state.fired = true;
    const body = contextOverflowBody(state.usage, compactTrigger,
      'Prompt is too long for the Codex context window; compact and retry.');
    res.writeHead(413, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    onFire?.(413);
    res.end(body);
    return true;
  }

  function noteGenuineOverflow(sessionId, model) {
    const state = sentrySession(sessionId, model);
    const usage = state?.usage || 0;
    if (state) state.fired = true;
    const modelState = sentryModel(model);
    if (modelState.source === 'derived' && usage > CODEX_COMPACT_HEADROOM) {
      modelState.observedCeiling = modelState.observedCeiling == null
        ? usage
        : Math.min(modelState.observedCeiling, usage);
      modelState.compactTrigger = Math.max(1, modelState.observedCeiling - CODEX_COMPACT_HEADROOM);
    }
    return usage;
  }

  function logAdvertisedSentryPolicies() {
    for (const policy of Object.values(MODEL_WINDOW_POLICY)) {
      const sentryPolicy = effectiveCodexSentryPolicy(policy);
      if (!sentryPolicy) {
        console.log(`model-gateway: sentry policy id=${policy.backendId} backendWindow=${policy.backendWindow} sentry=none`);
        continue;
      }
      console.log(`model-gateway: sentry policy id=${policy.backendId} backendWindow=${policy.backendWindow} sentry=${policy.sentry} effectiveTrigger=${sentryPolicy.compactTrigger} source=${sentryPolicy.source}`);
    }
  }

  async function refreshModels({ logSentryPolicies = false } = {}) {
    // US-9: the pinned account's models_cache.json and nothing else. An
    // unpinned or mismatched tree lists no Codex rows, and there is no
    // fallback list.
    const ids = codexCatalogRoster().ids;
    // No Grok CLI auth means every claude-grok-* request would fail at
    // readGrokAuth, so the whole roster is withheld — the live cache included,
    // since a stale models_cache.json outlives the login that filled it.
    const grokModels = grokBackend.grokModelsFromCache();
    const advertisedGrokModels = grokIsAdvertisable()
      ? (grokModels.length ? grokModels : DEFAULT_GROK_MODELS)
      : [];
    // Antigravity rows come from its live catalog only: advertising a gemini id
    // while its proxy is down would 502 every request for it, and there is no
    // useful static default because its roster tracks the Antigravity app.
    let geminiIds = [];
    try {
      const r = await fetchUrl(`${ANTIGRAVITY_ENDPOINT}/v1/models`, { timeout: 2000 });
      if (r.status === 200) {
        geminiIds = (JSON.parse(r.body.toString()).data || [])
          .map((m) => m.id)
          .filter((id) => typeof id === 'string' && /^gemini-/.test(id));
      }
    } catch { /* antigravity proxy down; advertise none */ }
    // US-11: the pinned GitHub login's listable copilot-models.json rows, and
    // nothing for an unpinned tree or a cache another login fetched.
    const copilotIds = copilotCatalogRoster().ids;
    modelCache = {
      at: Date.now(),
      data: [
        ...[...ids.filter((id) => id !== 'auto'), ...(LIST_DISPATCH_MODEL ? ['auto'] : [])]
          .map((id) => gatewayModel(id))
          .filter(Boolean),
        ...advertisedGrokModels
          .filter((model) => resolveGatewayModelPolicy(model.id)?.backend === 'grok')
          .map((model) => gatewayModel(model.id, 'grok')),
        ...geminiIds
          .map((id) => gatewayModel(id, 'antigravity'))
          .filter(Boolean),
        ...copilotIds
          .map((id) => gatewayModel(id, 'copilot'))
          .filter(Boolean),
      ],
    };
    if (logSentryPolicies) logAdvertisedSentryPolicies();
    try {
      // SQ-537: under an OAuth login Claude Code's /model picker reads this
      // pre-seeded cache rather than asking /v1/models, so the shortcut rows go
      // in too or they never reach the picker. The cache is ONE FILE PER TREE,
      // so it carries the tree-level roster and the tree-level shortcuts and is
      // never filtered by a project's profile.
      const treeProfiles = readModelProfiles({ stateDir: STATE });
      syncGatewayDiscoveryCache({
        models: applyProfileToRoster(modelCache.data, treeProfiles),
        shortcutIds: aliasModelIds(modelCache.data, treeProfiles),
        baseUrl: effectiveBaseUrl().value || null,
      });
    } catch (error) {
      console.error(`model-gateway: could not update discovery cache (${error.code || error.message})`);
    }
  }
  refreshModels({ logSentryPolicies: true });

  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });
  // SQ-239: see createWakeDetector. Idle upstream sockets pooled before a sleep are
  // dropped on wake.
  createWakeDetector({
    onWake: ({ gapMs }) => {
      const dropped = dropPooledSockets([httpAgent, httpsAgent, http.globalAgent, https.globalAgent, ...codexBackend.upstreamAgents(), ...copilotBackend.upstreamAgents()]);
      console.error(`${new Date().toISOString()} model-gateway: worker resumed after a ${Math.round(gapMs / 1000)}s gap (sleep or suspend); dropped ${dropped} pooled idle socket${dropped === 1 ? '' : 's'}`);
    },
  });

  function filterPlanToolBlock(block) {
    return block && block.type === 'tool_use' && PLAN_TOOLS.includes(block.name);
  }

  function renderCodexToolReferences(content, referencedTools) {
    if (!Array.isArray(content)) return content;
    return content.map((block) => {
      if (!block || typeof block !== 'object') return block;
      if (block.type === 'tool_reference' && typeof block.tool_name === 'string') {
        referencedTools.add(block.tool_name);
        return { type: 'text', text: `Tool reference: ${block.tool_name}` };
      }
      if (block.type !== 'tool_result' || !Array.isArray(block.content)) return block;
      return { ...block, content: renderCodexToolReferences(block.content, referencedTools) };
    });
  }

  function resolveCodexDeferredTools(request) {
    const referencedTools = new Set();
    if (Array.isArray(request.messages)) {
      request.messages = request.messages.map((message) => {
        if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return message;
        return { ...message, content: renderCodexToolReferences(message.content, referencedTools) };
      });
    }
    if (!Array.isArray(request.tools)) return;
    request.tools = request.tools.flatMap((tool) => {
      if (!tool || typeof tool !== 'object') return [tool];
      if (tool.defer_loading === true && !referencedTools.has(tool.name)) return [];
      if (!Object.prototype.hasOwnProperty.call(tool, 'defer_loading')) return [tool];
      const loadedTool = { ...tool };
      delete loadedTool.defer_loading;
      return [loadedTool];
    });
  }

  function rewriteResponseModel(value, advertisedModel) {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      for (const item of value) rewriteResponseModel(item, advertisedModel);
      return value;
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === 'model' && typeof item === 'string' && (item.startsWith('gpt-') || item.startsWith('gemini-'))) value[key] = advertisedModel;
      else rewriteResponseModel(item, advertisedModel);
    }
    return value;
  }

  function rewriteCodexJson(body, advertisedModel, filterPlanTools) {
    let parsed;
    try { parsed = JSON.parse(body.toString()); } catch { return body; }
    rewriteResponseModel(parsed, advertisedModel);
    if (filterPlanTools && Array.isArray(parsed.content)) {
      const content = parsed.content.filter((block) => !filterPlanToolBlock(block));
      if (content.length !== parsed.content.length) {
        parsed.content = content;
        if (parsed.stop_reason === 'tool_use' && !content.some((block) => block && block.type === 'tool_use')) {
          parsed.stop_reason = 'end_turn';
        }
      }
    }
    return Buffer.from(JSON.stringify(parsed));
  }

  function createCodexSseTransformer(write, observe, advertisedModel, filterPlanTools) {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const dropped = new Set();
    let droppedCount = 0;
    let keptToolUse = false;

    function transformFrame(frame, separator) {
      const lines = frame.split(/\r?\n/);
      const dataLine = lines.findIndex((line) => line.startsWith('data:'));
      if (dataLine < 0) return write(frame + separator);
      const raw = lines[dataLine].slice(5).trimStart();
      if (!raw || raw === '[DONE]') return write(frame + separator);
      let event;
      try { event = JSON.parse(raw); } catch { return write(frame + separator); }
      if (observe) observe(event);
      rewriteResponseModel(event, advertisedModel);

      const originalIndex = Number.isInteger(event.index) ? event.index : null;
      if (filterPlanTools && event.type === 'content_block_start' && originalIndex != null) {
        if (filterPlanToolBlock(event.content_block)) {
          dropped.add(originalIndex);
          droppedCount++;
          return;
        }
        if (event.content_block && event.content_block.type === 'tool_use') keptToolUse = true;
      }
      if (filterPlanTools && originalIndex != null && dropped.has(originalIndex)) return;
      if (filterPlanTools && originalIndex != null) event.index = originalIndex - droppedCount;
      if (filterPlanTools && event.type === 'message_delta' && event.delta && event.delta.stop_reason === 'tool_use'
          && droppedCount > 0 && !keptToolUse) {
        event.delta.stop_reason = 'end_turn';
      }
      lines[dataLine] = `data: ${JSON.stringify(event)}`;
      write(lines.join('\n') + separator);
    }

    return {
      write(chunk) {
        pending += decoder.write(chunk);
        for (;;) {
          const match = /\r?\n\r?\n/.exec(pending);
          if (!match) break;
          const frame = pending.slice(0, match.index);
          const separator = match[0];
          pending = pending.slice(match.index + separator.length);
          transformFrame(frame, separator);
        }
      },
      end() {
        pending += decoder.end();
        if (pending) transformFrame(pending, '');
      },
    };
  }

  function createSseEventObserver(observe, maxPendingBytes = 4 * 1024 * 1024, onOverflow = null) {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let overflowed = false;

    function inspectFrame(frame) {
      const dataLine = frame.split(/\r?\n/).find((line) => line.startsWith('data:'));
      if (!dataLine) return;
      const raw = dataLine.slice(5).trimStart();
      if (!raw || raw === '[DONE]') return;
      try { observe(JSON.parse(raw)); } catch { /* pass malformed upstream data through untouched */ }
    }

    function overflowIfNeeded() {
      if (Buffer.byteLength(pending) <= maxPendingBytes) return false;
      pending = '';
      overflowed = true;
      try { onOverflow?.(); } catch {}
      return true;
    }

    return {
      write(chunk) {
        if (overflowed) return;
        pending += decoder.write(chunk);
        if (overflowIfNeeded()) return;
        for (;;) {
          const match = /\r?\n\r?\n/.exec(pending);
          if (!match) break;
          inspectFrame(pending.slice(0, match.index));
          pending = pending.slice(match.index + match[0].length);
        }
      },
      end() {
        if (overflowed) return;
        pending += decoder.end();
        if (!overflowIfNeeded() && pending) inspectFrame(pending);
      },
    };
  }

  function observeSse(upRes, observer, contentEncoding, onChunk, onDecodeFailure, onEnd = () => {}) {
    const decompressor = {
      br: zlib.createBrotliDecompress,
      deflate: zlib.createInflate,
      gzip: zlib.createGunzip,
    }[String(contentEncoding || '').toLowerCase().trim()];
    if (!decompressor) {
      upRes.on('data', (chunk) => {
        onChunk(chunk);
        observer.write(chunk);
      });
      upRes.on('end', () => {
        observer.end();
        onEnd();
      });
      return;
    }
    const decoded = decompressor();
    upRes.on('data', onChunk);
    decoded.on('data', (chunk) => observer.write(chunk));
    decoded.on('end', () => {
      observer.end();
      onEnd();
    });
    decoded.on('error', () => {
      onDecodeFailure();
      onEnd();
    });
    upRes.pipe(decoded);
  }

  function keepSseAlive(upRes, clientRes) {
    if (!SSE_HEARTBEAT_MS) return;
    let timer = null;
    let stopped = false;
    const stop = () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const arm = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (clientRes.destroyed || !clientRes.writable) return stop();
        clientRes.write(': ping\n\n');
        arm();
      }, SSE_HEARTBEAT_MS);
    };
    upRes.on('data', arm);
    upRes.once('end', stop);
    upRes.once('error', stop);
    upRes.once('aborted', stop);
    clientRes.once('close', stop);
    arm();
  }

  function forward(clientReq, clientRes, target, body, extraHeaderDrop = [], filterPlanTools = false, advertisedModel = null, routeTelemetry = null, usageCapture = null) {
    const url = new URL(clientReq.url, target);
    let finishUsage = () => usageCapture?.finish();
    if (usageCapture) clientRes.once('finish', () => finishUsage());
    const isHttps = url.protocol === 'https:';
    const headers = { ...clientReq.headers };
    for (const h of ['host', 'connection', 'content-length', 'keep-alive', ...TRACE_HEADERS, ...extraHeaderDrop]) delete headers[h];
    if (body != null) headers['content-length'] = Buffer.byteLength(body);
    const reqOptions = {
      method: clientReq.method,
      headers,
      agent: isHttps ? httpsAgent : httpAgent,
    };
    // Only the real-Anthropic passthrough target can recurse into this shim
    // (the antigravity target is always a bare 127.0.0.1 address, never affected).
    if (compatState.hostsDetected && url.hostname.toLowerCase() === COMPAT_HOST) {
      reqOptions.lookup = anthropicBypass.lookup;
    }
    let upRes;
    const upReq = (isHttps ? https : http).request(url, reqOptions, (response) => {
      upRes = response;
      const resHeaders = { ...upRes.headers };
      for (const h of ['transfer-encoding', 'connection', 'keep-alive']) delete resHeaders[h];
      usageCapture?.setResponse(upRes.statusCode, upRes.headers);
      upRes.once('end', () => routeTelemetry?.finish(upRes.statusCode));
      upRes.once('aborted', () => routeTelemetry?.finish(upRes.statusCode, 'upstream_aborted'));
      upRes.once('error', () => routeTelemetry?.finish(upRes.statusCode, 'upstream_error'));
      if (advertisedModel && upRes.statusCode >= 400) {
        const chunks = [];
        upRes.on('data', (chunk) => {
          usageCapture?.noteResponseBytes(chunk.length);
          chunks.push(chunk);
        });
        upRes.on('error', () => clientRes.destroy());
        upRes.on('aborted', () => clientRes.destroy());
        upRes.on('end', () => {
          const rewritten = rewriteCodexJson(Buffer.concat(chunks), advertisedModel, false);
          resHeaders['content-length'] = rewritten.length;
          clientRes.writeHead(upRes.statusCode, resHeaders);
          clientRes.end(rewritten);
        });
        return;
      }
      if (advertisedModel && upRes.statusCode >= 200 && upRes.statusCode < 300) {
        const contentType = String(upRes.headers['content-type'] || '').toLowerCase();
        delete resHeaders['content-length'];
        if (contentType.includes('text/event-stream')) {
          clientRes.writeHead(upRes.statusCode, resHeaders);
          keepSseAlive(upRes, clientRes);
          const observeEvent = usageCapture ? (event) => usageCapture.observeEvent(event) : null;
          const filter = createCodexSseTransformer((chunk) => clientRes.write(chunk), observeEvent, advertisedModel, filterPlanTools);
          upRes.on('data', (chunk) => {
            usageCapture?.noteResponseBytes(chunk.length);
            filter.write(chunk);
          });
          upRes.on('end', () => { filter.end(); clientRes.end(); });
          upRes.on('error', () => clientRes.destroy());
          upRes.on('aborted', () => clientRes.destroy());
          return;
        }
        const chunks = [];
        upRes.on('data', (chunk) => chunks.push(chunk));
        upRes.on('error', () => clientRes.destroy());
        upRes.on('aborted', () => clientRes.destroy());
        upRes.on('end', () => {
          const upstreamBody = Buffer.concat(chunks);
          usageCapture?.observeJson(upstreamBody);
          const filtered = rewriteCodexJson(upstreamBody, advertisedModel, filterPlanTools);
          resHeaders['content-length'] = filtered.length;
          clientRes.writeHead(upRes.statusCode, resHeaders);
          clientRes.end(filtered);
        });
        return;
      }
      const contentType = String(upRes.headers['content-type'] || '').toLowerCase();
      const successful = upRes.statusCode >= 200 && upRes.statusCode < 300;
      clientRes.writeHead(upRes.statusCode, resHeaders);
      if (successful && contentType.includes('text/event-stream')) {
        if (usageCapture) {
          const observer = createSseEventObserver(
            (event) => usageCapture.observeEvent(event),
            usageEmitter.maxResponseBytes,
            () => usageCapture?.markOverflow(),
          );
          let clientFinished = false;
          let observationFinished = false;
          const completeUsage = () => {
            observationFinished = true;
            if (clientFinished) usageCapture?.finish();
          };
          finishUsage = () => {
            clientFinished = true;
            if (observationFinished) usageCapture?.finish();
          };
          observeSse(
            upRes,
            observer,
            upRes.headers['content-encoding'],
            (chunk) => usageCapture?.noteResponseBytes(chunk.length),
            () => usageCapture?.markOverflow(),
            completeUsage,
          );
        }
      } else if (successful && usageCapture) {
        upRes.on('data', (chunk) => usageCapture.observeChunk(chunk));
      } else if (usageCapture) {
        upRes.on('data', (chunk) => usageCapture.noteResponseBytes(chunk.length));
      }
      upRes.pipe(clientRes); // never buffer successful SSE: Claude Code needs the stream live
    });
    clientRes.once('close', () => {
      if (clientRes.writableFinished) return;
      upRes?.destroy();
      upReq.destroy();
    });
    upReq.setTimeout(3600000, () => upReq.destroy(new Error('upstream timeout')));
    upReq.on('error', (e) => {
      routeTelemetry?.finish(502, 'upstream_error');
      if (clientRes.headersSent) return clientRes.destroy();
      clientRes.writeHead(502, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: upstreamConnectErrorMessage(e, url) },
      }));
    });
    if (body != null) upReq.end(body);
    else clientReq.pipe(upReq);
  }

  async function forwardGrok(clientReq, clientRes, payload, model, advertisedModel, routeTelemetry, usageCapture) {
    let token;
    try {
      token = await grokBackend.grokAccessToken();
    } catch (error) {
      const body = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `model-gateway: ${error.message}` } });
      routeTelemetry?.finish(401, 'authentication_error');
      clientRes.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      clientRes.end(body);
      return;
    }
    const upstreamPayload = grokBackend.translateRequest(payload, model);
    const body = JSON.stringify(upstreamPayload);
    const target = new URL(GROK_ENDPOINT);
    const transport = target.protocol === 'https:' ? https : http;
    let upstream;
    const request = transport.request(target, {
      method: 'POST',
      headers: { ...grokBackend.grokHeaders(token, model), 'content-length': Buffer.byteLength(body) },
      agent: target.protocol === 'https:' ? httpsAgent : httpAgent,
    }, (response) => {
      upstream = response;
      const responseHeaders = { ...upstream.headers };
      for (const header of ['transfer-encoding', 'connection', 'keep-alive']) delete responseHeaders[header];
      const streamed = String(upstream.headers['content-type'] || '').toLowerCase().includes('text/event-stream');
      usageCapture?.setResponse(upstream.statusCode, upstream.headers);
      upstream.once('end', () => routeTelemetry?.finish(upstream.statusCode));
      upstream.once('error', () => routeTelemetry?.finish(upstream.statusCode, 'upstream_error'));
      if (upstream.statusCode === 426) {
        const chunks = [];
        upstream.on('data', (chunk) => chunks.push(chunk));
        upstream.on('end', () => {
          const message = 'model-gateway: Grok CLI version header is outdated. Update the grok CLI, then retry.';
          const errorBody = JSON.stringify({ type: 'error', error: { type: 'api_error', message } });
          clientRes.writeHead(426, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(errorBody) });
          clientRes.end(errorBody);
        });
        return;
      }
      if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
        const chunks = [];
        upstream.on('data', (chunk) => chunks.push(chunk));
        upstream.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
          // SQ-524: a context overflow comes back as a 413 "prompt is too
          // long" so Claude Code compacts and retries; Grok has no sentry.
          const failure = grokBackend.grokUpstreamError(upstream.statusCode, parsed, model);
          const errorBody = JSON.stringify(failure.body);
          clientRes.writeHead(failure.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(errorBody) });
          clientRes.end(errorBody);
        });
        return;
      }
      delete responseHeaders['content-length'];
      if (streamed) {
        clientRes.writeHead(upstream.statusCode, { ...responseHeaders, 'content-type': 'text/event-stream' });
        const decoder = new StringDecoder('utf8');
        let pending = '';
        const transformer = grokBackend.createGrokSseTransformer((frame) => clientRes.write(frame), advertisedModel);
        const consume = (chunk) => {
          usageCapture?.noteResponseBytes(chunk.length);
          pending += decoder.write(chunk);
          for (;;) {
            const match = /\r?\n\r?\n/.exec(pending);
            if (!match) break;
            const frame = pending.slice(0, match.index);
            pending = pending.slice(match.index + match[0].length);
            const data = frame.split(/\r?\n/).find((line) => line.startsWith('data:'))?.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const event = JSON.parse(data);
              transformer.event(event);
              if (event?.response?.usage) usageCapture?.observeEvent({ type: 'message_delta', usage: grokBackend.anthropicUsage(event.response.usage) });
            } catch {}
          }
        };
        upstream.on('data', consume);
        upstream.on('end', () => { pending += decoder.end(); transformer.end(); clientRes.end(); });
        upstream.on('error', () => clientRes.destroy());
        return;
      }
      const chunks = [];
      upstream.on('data', (chunk) => { usageCapture?.noteResponseBytes(chunk.length); chunks.push(chunk); });
      upstream.on('end', () => {
        let response;
        try { response = JSON.parse(Buffer.concat(chunks).toString()); } catch { response = null; }
        const translated = grokBackend.translateResponse(response, advertisedModel);
        const translatedBody = Buffer.from(JSON.stringify(translated));
        usageCapture?.observeJson(translatedBody);
        clientRes.writeHead(upstream.statusCode, { ...responseHeaders, 'content-type': 'application/json', 'content-length': translatedBody.length });
        clientRes.end(translatedBody);
      });
      upstream.on('error', () => clientRes.destroy());
    });
    clientRes.once('close', () => {
      if (clientRes.writableFinished) return;
      upstream?.destroy();
      request.destroy();
    });
    request.setTimeout(3600000, () => request.destroy(new Error('Grok upstream timeout')));
    request.on('error', (error) => {
      routeTelemetry?.finish(502, 'upstream_error');
      if (clientRes.headersSent) return clientRes.destroy();
      const errorBody = JSON.stringify({ type: 'error', error: { type: 'api_error', message: `model-gateway: Grok upstream failed: ${error.message}` } });
      clientRes.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(errorBody) });
      clientRes.end(errorBody);
    });
    request.end(body);
  }


  // A successfully parsed Messages body must select exactly one route. Parsing
  // failures remain eligible for byte-identical Anthropic passthrough, but a
  // failure after parsing is a gateway fault, never a credential-bearing fallback.
  function forwardAnthropicPassthrough(req, res, pathOnly, raw, parsedPayload, requestedModel, requestedEffort, routeTelemetry) {
      assertAnthropicPassthroughSentryIsDisabled(requestedModel);
      counters.anthropic++;
      requestRouteLog(req, 'anthropic', requestedModel, pathOnly);
      routeTelemetry.setRoute({
        selectedModel: requestedModel,
        effectiveModel: requestedModel,
        backend: 'anthropic',
        effort: requestedEffort,
        fallback: false,
        via: 'direct',
      });
      const requestBodyBytes = raw?.length || 0;
      recordRequestBodyHighWater(requestSessionId(req), requestBodyBytes);
      const usageCapture = pathOnly === '/v1/messages' && usageEmitter.enabled && parsedPayload
        ? usageEmitter.start({
          payload: parsedPayload,
          requestBodyBytes,
          requestHeaders: req.headers,
          route: {
            requestedModel,
            effectiveModel: requestedModel,
            backend: 'anthropic',
            effort: requestedEffort,
            via: 'direct',
          },
        })
        : null;
      return forward(req, res, ANTHROPIC_UPSTREAM, raw, [], false, null, routeTelemetry, usageCapture);
  }

  // US-9 direct backend: a Codex request goes to the ChatGPT Codex backend with
  // this tree's pinned login (lib/codex-backend.js), never to Anthropic. The caller has already applied the Codex request
  // preprocessing (deferred tools, plan-tool filtering, schema sanitising) and
  // the context sentry. Only two paths exist for a Codex model here:
  // /v1/messages, and /v1/messages/count_tokens, which Codex has no endpoint for
  // and which is answered locally (codexBackend.estimateInputTokens: UTF-8 bytes
  // / 3 plus a flat 2000 per image, deliberately high).
  function forwardCodexDirect({ req, res, pathOnly, parsed, advertisedModel, sessionId, routeTelemetry, usageCapture, onAccount = null }) {
    const writeJson = (status, payload, label) => {
      const body = JSON.stringify(payload);
      routeTelemetry.finish(status, label);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (pathOnly === '/v1/messages/count_tokens') {
      return writeJson(200, { input_tokens: codexBackend.estimateInputTokens(parsed) });
    }
    if (pathOnly !== '/v1/messages') {
      return writeJson(404, {
        type: 'error',
        error: { type: 'not_found_error', message: `model-gateway: ${pathOnly} is not served for Codex models; the direct Codex backend answers only /v1/messages and /v1/messages/count_tokens. No Anthropic fallback was used.` },
      }, 'not_found_error');
    }
    if (usageCapture) res.once('finish', () => usageCapture.finish());
    let account;
    try {
      account = readCodexAccount();
    } catch (error) {
      // Unpinned or unreadable pin: refuse before any token read or upstream
      // call. There is deliberately no fallback to Anthropic.
      const refusal = codexAccountRefusal({
        state: error instanceof CodexAccountError ? error.code : 'account-unavailable',
        message: error?.message,
      });
      return writeJson(401, { type: 'error', error: { type: 'authentication_error', message: `model-gateway: ${refusal}` } }, 'authentication_error');
    }
    // The pin names the account this request will use; its email (never its
    // id) goes into the route-log entry (SQ-514).
    onAccount?.(account);
    const sentryModelId = parsed.model;
    const observeSentry = Boolean(sessionId) && Boolean(sentryPolicyFor(sentryModelId));
    const observer = usageCapture || observeSentry
      ? {
        setResponse: (status, headers) => usageCapture?.setResponse(status, headers),
        observeEvent: (event) => {
          if (observeSentry) recordSentryUsage(sessionId, event, sentryModelId);
          usageCapture?.observeEvent(event);
        },
        observeJson: (body) => usageCapture?.observeJson(body),
        noteResponseBytes: (bytes) => usageCapture?.noteResponseBytes(bytes),
      }
      : null;
    const overflowBody = CODEX_SENTRY_ENABLED
      ? () => contextOverflowBody(noteGenuineOverflow(sessionId, sentryModelId) || codexContextWindow(sentryModelId) + 1,
        codexContextWindow(sentryModelId), 'Input exceeds the model context window; compact and retry.')
      : null;
    return codexBackend.forwardCodex(req, res, {
      payload: parsed,
      model: parsed.model,
      account,
      sessionId: requestSessionId(req),
      advertisedModel,
      routeTelemetry,
      usageCapture: observer,
      overflowBody,
    }).catch((error) => {
      console.error(`model-gateway: direct Codex request failed inside the gateway: ${error?.message || error}`);
      if (res.headersSent) return res.destroy();
      return writeJson(502, { type: 'error', error: { type: 'api_error', message: 'model-gateway: the direct Codex request failed inside the gateway; no Anthropic fallback was used.' } }, 'api_error');
    });
  }

  // Why a `copilot-*` id did not resolve, from the pinned login's
  // copilot-models.json. The catalog's own pin reader only explains here; the
  // auth decision was readCopilotPin's.
  function copilotModelRefusal(gatewayId, upstreamId, pin) {
    const { cache, state, cacheLogin } = readCopilotCache({ stateDir: STATE });
    const row = cache?.models.find((model) => model.id === upstreamId);
    if (row && row.policyState && row.policyState !== 'enabled') {
      return copilotBackend.policyDisabledRefusal({ upstreamId, githubLogin: pin.githubLogin, policyState: row.policyState });
    }
    if (state === 'pin_mismatch') {
      return {
        status: 404,
        type: 'not_found_error',
        message: `model-gateway: copilot-models.json was fetched for ${cacheLogin || 'another GitHub login'}, but this tree is pinned to ${pin.githubLogin}, so ${gatewayId} does not resolve. Run \`model-gateway copilot-models refresh\`. No Anthropic fallback was used.`,
      };
    }
    return {
      status: 404,
      type: 'not_found_error',
      message: `model-gateway: ${upstreamId} is not a model the GitHub Copilot seat of ${pin.githubLogin} offers (per copilot-models.json). Run \`model-gateway copilot-models refresh\` to update the list. No Anthropic fallback was used.`,
    };
  }

  // copilot-auth log entries name the login, never a token; the cache hit on
  // every request is left out.
  function copilotLog(entry) {
    if (entry?.event === 'copilot.session.cached') return;
    console.log(`model-gateway: ${JSON.stringify(entry)}`);
  }

  // US-11 direct backend: a `copilot-*` request goes to this tree's pinned
  // GitHub Copilot seat (lib/copilot-backend.js), never to Anthropic. Only
  // /v1/messages is forwarded; /v1/messages/count_tokens is estimated locally,
  // as for Codex. Order: the pin (copilot-auth's readCopilotPin, never the
  // catalog's looser reader), then the model from the pinned login's
  // copilot-models.json (a policy-gated row is refused here, before any network
  // call), then getCopilotSession, which re-checks the pinned identity before
  // every token exchange. Each refusal names the command that fixes it.
  async function forwardCopilotDirect({ req, res, pathOnly, raw, parsed, advertisedModel, upstreamBase, effort, routeTelemetry }) {
    const writeJson = (status, payload, label) => {
      const body = JSON.stringify(payload);
      routeTelemetry.finish(status, label);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    const refuse = ({ status, type, message, code = null }) => (
      writeJson(status, { type: 'error', error: { type, message, ...(code ? { code } : {}) } }, type)
    );
    if (pathOnly === '/v1/messages/count_tokens') {
      return writeJson(200, { input_tokens: codexBackend.estimateInputTokens(parsed) });
    }
    if (pathOnly !== '/v1/messages') {
      return refuse({
        status: 404,
        type: 'not_found_error',
        message: `model-gateway: ${pathOnly} is not served for Copilot models; the Copilot backend answers only /v1/messages and /v1/messages/count_tokens. No Anthropic fallback was used.`,
      });
    }
    let sessionOptions;
    try {
      sessionOptions = { stateDir: STATE, log: copilotLog, ...copilotTestSessionOptions() };
    } catch (error) {
      return refuse({ status: 500, type: 'api_error', message: `model-gateway: ${error.message}; no Copilot or Anthropic request was made.` });
    }
    let pin;
    try {
      pin = readCopilotPin({ stateDir: STATE });
    } catch (error) {
      return refuse(copilotBackend.copilotAuthRefusal(error));
    }
    if (!pin) {
      return refuse(copilotBackend.copilotAuthRefusal(new CopilotAuthError(
        'not_pinned',
        `No GitHub Copilot account is pinned for this tree, so ${advertisedModel} is unavailable. Run \`model-gateway copilot-account login\` to sign in and pin one.`,
      )));
    }
    const resolved = resolveCopilotModel(parsed.model, { stateDir: STATE });
    if (!resolved) return refuse(copilotModelRefusal(advertisedModel, upstreamBase, pin));
    let session;
    try {
      session = await getCopilotSession(sessionOptions);
    } catch (error) {
      return refuse(copilotBackend.copilotAuthRefusal(error));
    }
    if (resolved.endpoint !== 'messages') {
      // The translated endpoints get the Codex preprocessing: deferred tools
      // resolved, plan-mode tools hidden from a non-Claude model (escape
      // hatch CODEX_GATEWAY_KEEP_PLAN_TOOLS=1). The native messages endpoint
      // gets the client's body untouched apart from the model.
      resolveCodexDeferredTools(parsed);
      if (Array.isArray(parsed.tools) && process.env.CODEX_GATEWAY_KEEP_PLAN_TOOLS !== '1') {
        parsed.tools = parsed.tools.filter((t) => !PLAN_TOOLS.includes(t && t.name));
      }
    }
    counters.copilot++;
    requestRouteLog(req, 'copilot', resolved.upstreamId, pathOnly, 'direct', effort);
    const requestBodyBytes = raw?.length || 0;
    recordRequestBodyHighWater(requestSessionId(req), requestBodyBytes);
    const usageCapture = usageEmitter.enabled
      ? usageEmitter.start({
        payload: parsed,
        requestBodyBytes,
        requestHeaders: req.headers,
        route: { requestedModel: advertisedModel, effectiveModel: resolved.upstreamId, backend: 'copilot', effort, via: 'direct' },
      })
      : null;
    if (usageCapture) res.once('finish', () => usageCapture.finish());
    return copilotBackend.forwardCopilot({
      anthropicRequest: parsed,
      res,
      resolved,
      session,
      log: copilotLog,
      refreshSession: async () => {
        invalidateCopilotSession({ stateDir: STATE });
        return getCopilotSession(sessionOptions);
      },
      clientHeaders: req.headers,
      advertisedModel,
      routeTelemetry,
      usageCapture,
    });
  }

  // SQ-536: the shortcut a request's model field names, or null when it names
  // none. `advertisedId` is the target's own row id (its `[1m]` marker
  // included), or null when the target has left the roster. A real gateway id
  // always wins: `alias set` refuses a name that shadows an advertised id, but
  // the file is one a user can edit and a model published later could collide,
  // and an advertised row must never be captured by a shortcut.
  // SQ-537: resolved against the request's own profile, so a profile shortcut
  // beats a tree shortcut of the same name. The profile never hides a model
  // from this path -- only from the list.
  function resolveModelShortcut(model, profile) {
    const bare = bareModelId(model);
    if (!bare || gatewayProviderForId(bare)) return null;
    const resolved = resolveAlias(bare, readModelProfiles({ stateDir: STATE }), { profile });
    if (!resolved) return null;
    const row = modelCache.data.find((candidate) => bareModelId(candidate.id) === resolved.target);
    return { ...resolved, advertisedId: row ? row.id : null };
  }

  // A shortcut whose target this tree no longer advertises. Refused by name,
  // never passed through to Anthropic: the user asked for one specific model
  // under their own name for it, and that model is gone.
  function refuseUnresolvedShortcut(req, res, pathOnly, shortcut, effort, routeTelemetry) {
    const message = `model-gateway: the model shortcut \`${shortcut.name}\` points at ${shortcut.target}, which this gateway no longer advertises, so it does not resolve. Run \`${ALIAS_LIST_COMMAND}\` to see this tree's shortcuts, then point it at a model \`model-gateway models\` lists. No Anthropic fallback was used.`;
    routeTelemetry.setRoute({
      selectedModel: shortcut.name,
      effectiveModel: null,
      backend: 'alias',
      effort,
      fallback: false,
      via: 'alias',
    });
    routeTelemetry.finish(404, 'not_found_error');
    requestRouteLog(req, 'alias', shortcut.name, pathOnly, 'alias-unresolved', effort);
    const body = JSON.stringify({ type: 'error', error: { type: 'not_found_error', message } });
    res.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    return res.end(body);
  }

  function routeParsedPayload(req, res, pathOnly, raw, parsedPayload, requestedModel, requestedEffort, routeTelemetry) {
    const routingTable = {
      codex: {
        forward: (requestedBase) => {
          const parsed = parsedPayload;
            const advertisedModel = parsed.model;
            let dispatchRoute = null;
            let dispatchVia = null;
            let dispatchIdentity = null;
            let dispatchMarkersLength = null;
            let dispatchInheritedFromAgentId = null;
            if (requestedBase === 'auto') {
              const markers = dispatchRouteMarkersFromMessages(parsed.messages);
              dispatchMarkersLength = markers.length;
              dispatchIdentity = dispatchRequestIdentity(req, parsed);
              if (markers.length === 1) {
                dispatchRoute = markers[0];
                dispatchRoutes.set(dispatchIdentity?.key, dispatchRoute);
                dispatchVia = 'dispatch';
              } else if (markers.length === 0) {
                dispatchRoute = dispatchRoutes.get(dispatchIdentity?.key);
                if (dispatchRoute) {
                  dispatchVia = 'dispatch-cached';
                } else {
                  dispatchRoute = dispatchRoutes.get(dispatchIdentity?.parentKey);
                  if (dispatchRoute) {
                    dispatchRoutes.set(dispatchIdentity?.key, dispatchRoute);
                    dispatchInheritedFromAgentId = dispatchIdentity.parentAgentId;
                    dispatchVia = 'dispatch-inherited';
                  }
                }
              }
              if (!dispatchRoute) {
                const body = JSON.stringify({
                  type: 'error',
                  error: {
                    type: 'invalid_request_error',
                    message: 'model-gateway: dispatch model requires exactly one [sidequest-route model=...] marker in the conversation; redispatch the ticket',
                  },
                });
                routeTelemetry.setRoute({
                  selectedModel: advertisedModel,
                  effectiveModel: null,
                  backend: 'codex',
                  effort: null,
                  fallback: false,
                  via: 'dispatch',
                });
                routeTelemetry.finish(400, 'invalid_route');
                requestRouteLog(req, 'codex', advertisedModel, pathOnly, 'dispatch-unbound', null, dispatchIdentity, dispatchMarkersLength);
                res.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
                return res.end(body);
              }
            } else if (raw && raw.includes(ROUTE_MARKER_PROBE)) {
              // SQ-299: a request for a real published codex id is a first-class
              // dispatch on its own. No marker is required and reasoning effort
              // rides `output_config.effort` on the body, which is the shape the
              // grok direct route already honours (grok-backend.js:213). Absent
              // means "upstream default", never an error, so there is nothing to
              // do for the marker-free case -- the id resolves the model below
              // and the body's effort is forwarded untouched.
              //
              // Sidequest still emits the marker and will until its own
              // follow-up lands, so both carriages have to coexist through that
              // window. When a marker is present it wins on effort, so a
              // mixed-version pair cannot change effort silently. The id, not
              // the marker, still picks the model: the marker deliberately
              // carries a STRIPPED id (sidequest routing.ts dispatchModelFor
              // drops the claude-/claude-codex- prefix and the [1m] suffix), so
              // it is only trusted here when it names this same resolved base.
              const markers = dispatchRouteMarkersFromMessages(parsed.messages);
              dispatchMarkersLength = markers.length;
              if (markers.length === 1 && markers[0].model === requestedBase) {
                dispatchRoute = { model: requestedBase, effort: markers[0].effort };
                dispatchIdentity = dispatchRequestIdentity(req, parsed);
                dispatchVia = 'dispatch';
              }
            }
            // Accept legacy typed ids from pre-0.4.2 sessions even though new
            // discovery rows are unsuffixed.
            parsed.model = dispatchRoute ? dispatchRoute.model : requestedBase;
            if (dispatchRoute && dispatchRoute.effort) {
              parsed.output_config = { ...(parsed.output_config || {}), effort: dispatchRoute.effort };
            }
            resolveCodexDeferredTools(parsed);
            // Non-Claude models call the plan-mode tools spuriously, and an
            // approved ExitPlanMode downgrades the session's permission mode
            // to acceptEdits instead of restoring it (anthropics/claude-code
            // #39973). Hide those tools from Codex models; Claude models are
            // untouched. Escape hatch: CODEX_GATEWAY_KEEP_PLAN_TOOLS=1.
            const keepPlanTools = process.env.CODEX_GATEWAY_KEEP_PLAN_TOOLS === '1';
            if (Array.isArray(parsed.tools) && !keepPlanTools) {
              parsed.tools = parsed.tools.filter((t) => !PLAN_TOOLS.includes(t && t.name));
            }
            parsed.tools = sanitizeToolSchemas(parsed.tools);
            counters.codex++;
            const effectiveEffort = typeof parsed.output_config?.effort === 'string' ? parsed.output_config.effort : requestedEffort;
            const codexLog = codexRouteLog(req, res, routeTelemetry, [
              'codex', parsed.model, pathOnly, dispatchVia, effectiveEffort,
              dispatchIdentity, dispatchMarkersLength, dispatchInheritedFromAgentId,
            ]);
            const codexTelemetry = codexLog.telemetry;
            codexTelemetry.setRoute({
              selectedModel: advertisedModel,
              effectiveModel: parsed.model,
              backend: 'codex',
              effort: effectiveEffort,
              fallback: false,
              via: dispatchVia || 'direct',
            });
            const requestBodySessionId = requestSessionId(req);
            const sessionId = codexSessionId(req);
            if (pathOnly === '/v1/messages' && fireContextSentry(res, sessionId, parsed.model, (status) => codexTelemetry.finish(status))) {
              return;
            }
            const forwardedBody = JSON.stringify(parsed);
            recordRequestBodyHighWater(requestBodySessionId, Buffer.byteLength(forwardedBody));
            const usageCapture = pathOnly === '/v1/messages' && usageEmitter.enabled
              ? usageEmitter.start({
                payload: parsed,
                requestBodyBytes: Buffer.byteLength(forwardedBody),
                requestHeaders: req.headers,
                route: {
                  requestedModel: advertisedModel,
                  effectiveModel: parsed.model,
                  backend: 'codex',
                  effort: effectiveEffort,
                  via: dispatchVia || 'direct',
                },
              })
              : null;
            return forwardCodexDirect({
              req, res, pathOnly, parsed, advertisedModel, sessionId, routeTelemetry: codexTelemetry, usageCapture, onAccount: codexLog.setAccount,
            });
        },
      },
      grok: {
        forward: () => {
          const parsed = parsedPayload;
            const advertisedModel = parsed.model;
            const pickerId = parsed.model.slice(GROK_PREFIX.length).replace(/\[1m\]$/, '');
            const cachedGrokModels = grokBackend.grokModelIdsFromCache();
            const model = grokBackend.grokModelFromPicker(pickerId, cachedGrokModels.length ? cachedGrokModels : DEFAULT_GROK_MODELS);
            const effort = typeof parsed.output_config?.effort === 'string' ? parsed.output_config.effort : null;
            counters.grok = (counters.grok || 0) + 1;
            requestRouteLog(req, 'grok', model, pathOnly, 'direct', effort);
            routeTelemetry.setRoute({
              selectedModel: advertisedModel,
              effectiveModel: model,
              backend: 'grok',
              effort,
              fallback: false,
              via: 'direct',
            });
            recordRequestBodyHighWater(requestSessionId(req), raw.length);
            const usageCapture = usageEmitter.enabled
              ? usageEmitter.start({
                payload: parsed,
                requestBodyBytes: raw.length,
                requestHeaders: req.headers,
                route: { requestedModel: advertisedModel, effectiveModel: model, backend: 'grok', effort, via: 'direct' },
              })
              : null;
            return forwardGrok(req, res, parsed, model, advertisedModel, routeTelemetry, usageCapture);
        },
      },
      antigravity: {
        forward: () => {
          const parsed = parsedPayload;
            const advertisedModel = parsed.model;
            // antigravity-claude-proxy speaks Anthropic Messages natively, so
            // this is the Codex forwarding shape (un-prefix, strip claude.ai
            // auth headers) with no translation layer.
            parsed.model = parsed.model.slice(PREFIX.length).replace(/\[1m\]$/, '');
            const keepPlanTools = process.env.CODEX_GATEWAY_KEEP_PLAN_TOOLS === '1';
            if (Array.isArray(parsed.tools) && !keepPlanTools) {
              parsed.tools = parsed.tools.filter((t) => !PLAN_TOOLS.includes(t && t.name));
            }
            const effort = typeof parsed.output_config?.effort === 'string' ? parsed.output_config.effort : null;
            counters.gemini = (counters.gemini || 0) + 1;
            requestRouteLog(req, 'antigravity', parsed.model, pathOnly, 'direct', effort);
            routeTelemetry.setRoute({
              selectedModel: advertisedModel,
              effectiveModel: parsed.model,
              backend: 'antigravity',
              effort,
              fallback: false,
              via: 'direct',
            });
            const forwardedBody = JSON.stringify(parsed);
            recordRequestBodyHighWater(requestSessionId(req), Buffer.byteLength(forwardedBody));
            const usageCapture = usageEmitter.enabled
              ? usageEmitter.start({
                payload: parsed,
                requestBodyBytes: Buffer.byteLength(forwardedBody),
                requestHeaders: req.headers,
                route: { requestedModel: advertisedModel, effectiveModel: parsed.model, backend: 'antigravity', effort, via: 'direct' },
              })
              : null;
            // claude.ai credentials never leave this machine toward the proxy
            return forward(req, res, ANTIGRAVITY_ENDPOINT,
              forwardedBody, AUTH_HEADERS, !keepPlanTools, advertisedModel, routeTelemetry, usageCapture);
        },
      },
      copilot: {
        forward: () => {
          const parsed = parsedPayload;
          const advertisedModel = parsed.model;
          const upstreamBase = copilotBaseFromId(parsed.model);
          const effort = typeof parsed.output_config?.effort === 'string' ? parsed.output_config.effort : null;
          routeTelemetry.setRoute({
            selectedModel: advertisedModel,
            effectiveModel: upstreamBase,
            backend: 'copilot',
            effort,
            fallback: false,
            via: 'direct',
          });
          return forwardCopilotDirect({ req, res, pathOnly, raw, parsed, advertisedModel, upstreamBase, effort, routeTelemetry }).catch((error) => {
            console.error(`model-gateway: Copilot request failed inside the gateway: ${error?.message || error}`);
            if (res.headersSent) return res.destroy();
            routeTelemetry.finish(502, 'api_error');
            const body = JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'model-gateway: the Copilot request failed inside the gateway; no Anthropic fallback was used.' } });
            res.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
            return res.end(body);
          });
        },
      },
    };
    // SQ-536: a user-named shortcut resolves HERE, at the same point a gateway
    // id does and before any backend rule reads the model. `[1m]` is
    // client-side only (`--model fast[1m]` arrives as model `fast` plus the
    // context-1m beta header), so the lookup is by the bare name. Past this
    // line the request carries the real target, so routing, usage logs,
    // budgets, window policy and every refusal name the model, not the
    // shortcut.
    const shortcut = resolveModelShortcut(parsedPayload.model, requestProfileName(req));
    if (shortcut && !shortcut.advertisedId) {
      return refuseUnresolvedShortcut(req, res, pathOnly, shortcut, requestedEffort, routeTelemetry);
    }
    if (shortcut) parsedPayload.model = shortcut.advertisedId;
    const requestedBase = codexBaseFromId(parsedPayload.model);
    const provider = gatewayProviderForId(parsedPayload.model);
    const route = provider ? routingTable[provider] : null;
    if (!route) {
      return forwardAnthropicPassthrough(req, res, pathOnly, raw, parsedPayload, requestedModel, requestedEffort, routeTelemetry);
    }
    return route.forward(requestedBase);
  }

  function failParsedRoute(req, res, pathOnly, parsedPayload, requestedModel, requestedEffort, routeTelemetry, error) {
    const failure = {
      event: 'model_gateway_routing_failure',
      path: pathOnly,
      provider: typeof parsedPayload?.model === 'string' ? parsedPayload.model : null,
      error: error?.code || error?.name || 'Error',
      message: error?.message || String(error),
    };
    console.error(JSON.stringify(failure));
    routeTelemetry.setRoute({
      selectedModel: requestedModel,
      effectiveModel: null,
      backend: 'routing_error',
      effort: requestedEffort,
      fallback: false,
      via: 'error',
    });
    routeTelemetry.finish(500, 'routing_error');
    const body = JSON.stringify({
      type: 'error',
      error: { type: 'api_error', message: 'model-gateway: could not route the parsed request; no Anthropic fallback was used' },
    });
    res.writeHead(500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    return res.end(body);
  }

  function handleRequest(req, res) {
    const pathOnly = req.url.split('?')[0];

    if (req.method === 'POST' && pathOnly === '/drain') {
      draining = true;
      res.once('finish', () => setImmediate(beginDrain));
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, draining, activeRequests }));
      return;
    }

    if (draining && pathOnly !== '/healthz') {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'model-gateway shim is restarting; retry this request shortly' } }));
    }

    if (pathOnly !== '/healthz') trackInFlight(res);

    if (pathOnly === '/healthz') {
      const health = {
        ok: true,
        version: PLUGIN_VERSION,
        // Identity (SQ-175): which account tree and install this shim serves, so a
        // caller probing its own port can tell its gateway from another account's.
        stateDir: STATE,
        installRoot: gatewayInstallRoot(),
        models: modelCache.data.length,
        served: counters,
        draining,
        activeRequests,
        compat: { ...compatState },
        usage: {
          enabled: usageEmitter.enabled,
          endpoint: usageEmitter.endpoint,
          maxResponseBytes: usageEmitter.maxResponseBytes,
          settingsLevelBaseUrl: !!settingsWiring,
        },
      };
      getCodexReadiness({ shimHealth: health }).then((readiness) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...health, codexReadiness: catalogReadiness(readiness) }));
      }).catch((error) => {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: error.message }));
      });
      return;
    }

    if (req.method === 'GET' && pathOnly === '/v1/models') {
      counters.models++;
      const serve = () => {
        // SQ-536: the user's shortcut rows are added as the response is built,
        // from a stat-checked read of model-profiles.json, so `alias set` shows
        // up without restarting the shim. modelCache itself stays the roster
        // the backends actually serve, which is what catalog.json is built from
        // (board routes pin slugs, so a shortcut must never become one).
        // SQ-537: the filtering is per RESPONSE, from this request's own
        // profile header, for the same reason -- one cache per tree, one answer
        // per project. No header, or a name this tree does not define, serves
        // the full roster.
        const data = applyProfileToRoster(
          modelCache.data,
          readModelProfiles({ stateDir: STATE }),
          { profile: requestProfileName(req) },
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data, has_more: false }));
      };
      // SQ-522: `?refresh=1` re-reads the rosters before answering. The CLI's
      // catalog writer asks for it: a stale answer right after
      // `copilot-models refresh` left catalog.json short of rows the shim
      // advertised a minute later. Claude Code's own fetch stays stale-first.
      if (/(?:^|&)refresh=1(?:&|$)/.test(req.url.split('?')[1] || '')) {
        refreshModels().catch(() => { /* serve whatever is cached */ }).then(serve);
        return;
      }
      if (Date.now() - modelCache.at > 60000) refreshModels(); // serve stale, refresh behind
      return serve();
    }

    if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }

    // buffer the body so we can route on the model field; forward original
    // bytes untouched on the Anthropic path (prompt caching keys on them)
    const routeTelemetry = createRouteTelemetry(req);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = chunks.length ? Buffer.concat(chunks) : null;
      const isMessagesRequest = raw && pathOnly.startsWith('/v1/messages');
      let parsedPayload = null;
      if (isMessagesRequest) {
        try { parsedPayload = JSON.parse(raw.toString()); } catch { /* unparseable bodies pass through untouched */ }
      }
      const requestedModel = typeof parsedPayload?.model === 'string' ? parsedPayload.model : null;
      const requestedEffort = typeof parsedPayload?.output_config?.effort === 'string' ? parsedPayload.output_config.effort : null;
      if (parsedPayload) {
        try {
          return routeParsedPayload(req, res, pathOnly, raw, parsedPayload, requestedModel, requestedEffort, routeTelemetry);
        } catch (error) {
          return failParsedRoute(req, res, pathOnly, parsedPayload, requestedModel, requestedEffort, routeTelemetry, error);
        }
      }
      return forwardAnthropicPassthrough(req, res, pathOnly, raw, null, requestedModel, requestedEffort, routeTelemetry);
    });
  }

  function makeServer() {
    const server = http.createServer(handleRequest);
    server.requestTimeout = 0;
    server.headersTimeout = 120000;
    server.keepAliveTimeout = 75000;
    return server;
  }

  const mainServer = makeServer();
  servers.add(mainServer);
  mainServer.listen(SHIM_PORT, '127.0.0.1', () => {
    const shimPort = mainServer.address().port;
    process.send?.({ type: 'listening', port: shimPort });
    console.log(`model-gateway shim listening on 127.0.0.1:${shimPort} (default transport; anthropic ${ANTHROPIC_UPSTREAM})`);
  });

  // Secondary transport: TCP above is what default wiring actually points
  // ANTHROPIC_BASE_URL at, so a failure here is a degraded-but-running state,
  // never a fatal one. reclaimStaleUnixSocket() runs first so a leftover file
  // from an unclean shutdown doesn't permanently blind this listener behind a
  // bogus EADDRINUSE (see the SIGTERM/ensure-race note on that function).
  const socketServer = makeServer();
  servers.add(socketServer);
  socketServer.once('error', (error) => {
    servers.delete(socketServer);
    console.error(`model-gateway: DEGRADED -- could not bind ANTHROPIC_UNIX_SOCKET ${SOCKET_PATH} (${error.code || error.message}). The unix-socket transport is unavailable for this process; continuing on TCP only at 127.0.0.1:${SHIM_PORT}, which is the default transport anyway.`);
  });
  reclaimStaleUnixSocket(SOCKET_PATH).finally(() => {
    if (draining || !servers.has(socketServer) || socketServer.listening) return;
    socketServer.listen(SOCKET_PATH, () => {
      console.log(`model-gateway shim also listening on ANTHROPIC_UNIX_SOCKET ${SOCKET_PATH} (secondary transport; TCP 127.0.0.1:${SHIM_PORT} remains the default)`);
    });
  });

  // RC-compatibility: only attempted when the user has added the exact hosts
  // entry themselves (never written by this plugin). A second, independent
  // listener bound to whichever loopback address that entry named, on
  // COMPAT_PORT (80 by default) — same handler, same routing. If the bind
  // fails (no permission, or something else already owns the port) this logs
  // why and simply doesn't add the listener; the main port above keeps
  // running normally and model-gateway stays in default mode this session.
  const hostsEntry = detectHostsCompat();
  compatState.hostsDetected = !!hostsEntry;
  compatState.hostsLine = hostsEntry ? hostsEntry.line : null;
  if (hostsEntry && !process.env.CODEX_GATEWAY_WORKER_PORT) {
    const compatServer = makeServer();
    servers.add(compatServer);
    compatServer.once('error', (e) => {
      servers.delete(compatServer);
      compatState.port80Bound = false;
      compatState.reason = e.code || e.message;
      console.error(`model-gateway: hosts RC-compatibility entry found (${hostsEntry.line}) but could not bind ${hostsEntry.ip}:${COMPAT_PORT}: ${e.code || e.message}. Staying on default gateway mode this session.`);
    });
    compatServer.listen(COMPAT_PORT, hostsEntry.ip, () => {
      compatState.port80Bound = true;
      console.log(`model-gateway RC-compatibility listener on ${hostsEntry.ip}:${COMPAT_PORT} (hosts: ${hostsEntry.line})`);
    });
  }
}

module.exports = {
  createHostsBypassResolver, createRequestRouteLogWriter, effectiveCodexSentryPolicy, gatewayModel, getCodexReadiness, runWorker,
  probeUnixSocketLive, reclaimStaleUnixSocket,
  upstreamConnectErrorMessage,
  // Shared with lib/commands.js, which imports these instead of keeping copies (SQ-35).
  DispatchSessionRouteCache, dispatchModelFromRawBody, dispatchRouteFromMessages, fetchShimHealth,
  servingShimVersion, readinessState,
  codexAccountCheck, codexAccountRefusal, codexReadinessMessage,
};
