'use strict';

// ------------------------------------------------------------ Copilot catalog
//
// US-11 contract section C. The `copilot-*` rows this tree advertises are the
// models its PINNED GitHub login last fetched from `{apiBase}/models` into
// $STATE/copilot-models.json. The cache records the login that fetched it, and
// a cache whose login differs from $STATE/copilot-account.json lists nothing:
// rows another account's seat vouched for are never this tree's rows. There is
// no fallback list.
//
// The session ({bearer, apiBase, githubLogin}) is injected, normally from
// copilot-auth's getCopilotSession, which has already confirmed the identity.
// Nothing here reads, logs or persists the bearer.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readAccountPin } = require('./account-pin.js');
const { writeFileAtomically } = require('./atomic-file.js');
const { copilotBaseFromId } = require('./pins.js');
const { STATE, registerCopilotCacheModels } = require('./runtime.js');

const COPILOT_PROVIDER = 'copilot';
const COPILOT_MODELS_FILE = 'copilot-models.json';
const COPILOT_ENDPOINTS = Object.freeze(['messages', 'responses', 'chat']);
// Upstream ids become part of a gateway model id and a catalog slug, so only a
// conservative id shape is accepted.
const UPSTREAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

class CopilotCatalogError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CopilotCatalogError';
    this.code = code;
    Object.assign(this, details);
  }
}

function copilotModelsPath(stateDir = STATE) {
  return path.join(stateDir, COPILOT_MODELS_FILE);
}

// Advertised endpoint metadata (opencode reads `supported_endpoints`) names
// paths; the gateway names wire formats.
function normalizeEndpoint(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().replace(/^\/+/, '').replace(/^v1\//, '');
  if (key === 'messages') return 'messages';
  if (key === 'responses') return 'responses';
  if (key === 'chat/completions' || key === 'chat') return 'chat';
  return null;
}

function advertisedEndpoints(row) {
  const raw = row?.supported_endpoints ?? row?.capabilities?.supported_endpoints ?? row?.endpoints;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(normalizeEndpoint).filter(Boolean))];
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function advertisesVision(row) {
  const supports = row?.capabilities?.supports;
  const limits = row?.capabilities?.limits;
  return supports?.vision === true || (limits?.vision != null && typeof limits.vision === 'object');
}

// One `/models` row to one cache row, or null for rows the gateway cannot use:
// a malformed id, or a non-chat type (embeddings and the like).
function mapCopilotModel(row) {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !UPSTREAM_ID_RE.test(row.id)) return null;
  const type = row.capabilities?.type;
  if (type != null && type !== 'chat') return null;
  const limits = row.capabilities?.limits || {};
  const state = row.policy?.state;
  return {
    id: row.id,
    name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.id,
    vendor: typeof row.vendor === 'string' ? row.vendor : null,
    endpoints: advertisedEndpoints(row),
    contextWindow: positiveNumber(limits.max_context_window_tokens),
    maxOutput: positiveNumber(limits.max_output_tokens),
    tools: row.capabilities?.supports?.tool_calls === true,
    vision: advertisesVision(row),
    policyState: typeof state === 'string' && state ? state : null,
  };
}

// policy.state absent or `enabled` is usable; anything else (`disabled`,
// `unconfigured`) needs the seat's opt-in first, so the row stays in the cache
// with its policyState but is never listed.
function isListable(model) {
  return model.policyState == null || model.policyState === 'enabled';
}

function nowMs(now) {
  if (typeof now === 'function') return Number(now());
  if (now instanceof Date) return now.getTime();
  return Number.isFinite(Number(now)) && now != null ? Number(now) : Date.now();
}

// copilot-auth's copilotHeaders when it is installed, else the minimal editor
// header set Copilot requires on every call. Only a missing copilot-auth module
// falls back; any other load failure is a real defect and surfaces.
function defaultHeaders({ bearer }) {
  let copilotHeaders = null;
  try {
    ({ copilotHeaders } = require('./copilot-auth.js'));
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND' || !String(error.message).includes('copilot-auth')) throw error;
  }
  if (typeof copilotHeaders === 'function') {
    return copilotHeaders({ bearer, initiator: 'user', vision: false, intent: 'model-access' });
  }
  return {
    authorization: `Bearer ${bearer}`,
    accept: 'application/json',
    'copilot-integration-id': 'vscode-chat',
    'editor-version': 'vscode/1.99.0',
    'editor-plugin-version': 'copilot-chat/0.26.0',
    'user-agent': 'GitHubCopilotChat/0.26.0',
    'openai-intent': 'model-access',
    'x-github-api-version': '2025-04-01',
    'x-request-id': crypto.randomUUID(),
  };
}

function assertSession(session) {
  const ok = session && typeof session === 'object'
    && typeof session.bearer === 'string' && session.bearer
    && typeof session.apiBase === 'string' && /^https?:\/\//.test(session.apiBase)
    && typeof session.githubLogin === 'string' && session.githubLogin;
  if (!ok) {
    throw new CopilotCatalogError('invalid_session', 'A Copilot session with a bearer, an apiBase and a githubLogin is required to refresh the Copilot model list.');
  }
}

async function refreshCopilotModels({
  stateDir = STATE,
  session,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  headers = defaultHeaders,
  signal,
} = {}) {
  assertSession(session);
  if (typeof fetchImpl !== 'function') throw new TypeError('refreshCopilotModels needs a fetchImpl');
  // A cache is only ever written for this tree's pinned login, so a session
  // for any other account cannot overwrite (or seed) this tree's roster.
  const pin = readCopilotPin({ stateDir });
  if (!pin) {
    throw new CopilotCatalogError('not_pinned', 'No Copilot account is pinned for this tree, so its model list cannot be refreshed.');
  }
  if (pin.githubLogin !== session.githubLogin) {
    throw new CopilotCatalogError('identity_mismatch', `This tree is pinned to the Copilot account ${pin.githubLogin}; a session for ${session.githubLogin} cannot refresh its model list.`, { githubLogin: session.githubLogin });
  }
  const url = `${session.apiBase.replace(/\/+$/, '')}/models`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: headers({ bearer: session.bearer, githubLogin: session.githubLogin }),
      signal,
    });
  } catch (error) {
    // The cause's message is not echoed: it is the transport's, and the
    // contract bars anything that could carry the bearer from errors.
    throw new CopilotCatalogError('models_fetch_failed', `Copilot /models for ${session.githubLogin} could not be reached (${error?.code || error?.name || 'network error'}).`, { githubLogin: session.githubLogin });
  }
  if (!response || !response.ok) {
    const status = response?.status ?? 0;
    throw new CopilotCatalogError('models_fetch_failed', `Copilot /models for ${session.githubLogin} answered HTTP ${status}.`, { status, githubLogin: session.githubLogin });
  }
  let body;
  try { body = await response.json(); } catch { body = null; }
  if (!body || !Array.isArray(body.data)) {
    throw new CopilotCatalogError('models_malformed', `Copilot /models for ${session.githubLogin} did not return a data array.`, { githubLogin: session.githubLogin });
  }
  const seen = new Set();
  const models = [];
  for (const row of body.data) {
    const model = mapCopilotModel(row);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  const record = { fetchedAt: nowMs(now), githubLogin: session.githubLogin, models };
  fs.mkdirSync(stateDir, { recursive: true });
  const file = copilotModelsPath(stateDir);
  writeFileAtomically(file, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  // Re-list through the pin check so the runtime windows match what lists.
  listCopilotModels({ stateDir });
  return { path: file, ...record };
}

function validCopilotPin(record) {
  return typeof record?.githubLogin === 'string' && record.githubLogin ? record : null;
}

// The pinned login, or null when there is no usable pin. An unreadable or
// malformed pin is "no pin" here, never "any login": it fails closed.
function readCopilotPin({ stateDir = STATE } = {}) {
  try {
    return readAccountPin({ stateDir, provider: COPILOT_PROVIDER, validate: validCopilotPin });
  } catch {
    return null;
  }
}

function readRawCache(stateDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(copilotModelsPath(stateDir), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.models)) return null;
    return parsed;
  } catch { return null; }
}

// The whole cache (listable or not, policyState included), but only when it
// belongs to the pinned login; otherwise null with the reason. For callers that
// must explain a refusal (a policy-disabled model, a stale cache) rather than
// just list.
function readCopilotCache({ stateDir = STATE } = {}) {
  const pin = readCopilotPin({ stateDir });
  if (!pin) return { cache: null, state: 'not_pinned', pin: null };
  const raw = readRawCache(stateDir);
  if (!raw) return { cache: null, state: 'models-cache-empty', pin };
  if (raw.githubLogin !== pin.githubLogin) return { cache: null, state: 'pin_mismatch', pin, cacheLogin: typeof raw.githubLogin === 'string' ? raw.githubLogin : null };
  const models = raw.models
    .filter((model) => model && typeof model.id === 'string' && UPSTREAM_ID_RE.test(model.id))
    .map((model) => ({
      ...model,
      endpoints: Array.isArray(model.endpoints) ? model.endpoints.filter((e) => COPILOT_ENDPOINTS.includes(e)) : [],
      policyState: typeof model.policyState === 'string' && model.policyState ? model.policyState : null,
    }));
  return { cache: { fetchedAt: raw.fetchedAt, githubLogin: raw.githubLogin, models }, state: 'ready', pin };
}

function listCopilotModels({ stateDir = STATE } = {}) {
  const { cache } = readCopilotCache({ stateDir });
  const listed = cache ? cache.models.filter(isListable) : [];
  registerCopilotCacheModels(listed);
  return listed;
}

function gptMajor(id) {
  const match = /^gpt-(\d+)/.exec(id);
  return match ? Number(match[1]) : null;
}

// The family rule, used only when the model advertises no endpoint.
function familyEndpoint(upstreamId) {
  const id = upstreamId.toLowerCase();
  if (id.startsWith('claude-')) return 'messages';
  const major = gptMajor(id);
  if ((major != null && major >= 5) || id.includes('codex') || id.startsWith('grok-')
    || id.startsWith('gemini-') || id.startsWith('mai-code-')) return 'responses';
  return 'chat';
}

// Advertised endpoints first: the family's preferred endpoint when the model
// advertises it, else the richest advertised one (messages keeps thinking and
// anthropic-beta intact, then responses, then chat). Only a model advertising
// nothing falls back to the family rule.
function chooseCopilotEndpoint(upstreamId, endpoints = []) {
  const advertised = (Array.isArray(endpoints) ? endpoints : []).filter((e) => COPILOT_ENDPOINTS.includes(e));
  const family = familyEndpoint(upstreamId);
  if (!advertised.length) return family;
  if (advertised.includes(family)) return family;
  return COPILOT_ENDPOINTS.find((endpoint) => advertised.includes(endpoint));
}

function resolveCopilotModel(gatewayId, { stateDir = STATE } = {}) {
  const upstreamId = copilotBaseFromId(gatewayId);
  if (!upstreamId) return null;
  const model = listCopilotModels({ stateDir }).find((entry) => entry.id === upstreamId);
  if (!model) return null;
  return {
    upstreamId,
    endpoint: chooseCopilotEndpoint(upstreamId, model.endpoints),
    contextWindow: model.contextWindow ?? null,
    maxOutput: model.maxOutput ?? null,
    vision: model.vision === true,
    tools: model.tools === true,
  };
}

module.exports = {
  COPILOT_ENDPOINTS,
  COPILOT_MODELS_FILE,
  CopilotCatalogError,
  chooseCopilotEndpoint,
  copilotModelsPath,
  familyEndpoint,
  listCopilotModels,
  mapCopilotModel,
  readCopilotCache,
  readCopilotPin,
  refreshCopilotModels,
  resolveCopilotModel,
};
