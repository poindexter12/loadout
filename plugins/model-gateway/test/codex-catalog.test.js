'use strict';

// US-9 / SQ-488: in direct mode the Codex rows on the shim's /v1/models and in
// catalog.json come from the PINNED account's models_cache.json, never from the
// proxy roster, models.json or DEFAULT_MODELS. Everything here runs in-process
// against a temp state dir and temp Codex homes: no network, no gateway ports.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

delete process.env.CODEX_GATEWAY_CONTEXT_WINDOW;
delete process.env.CODEX_GATEWAY_CODEX_BACKEND;

const { CATALOG_SCHEMA_VERSION, buildCatalog, codexCatalogRoster, gatewayModel } = require('../lib/catalog.js');
const {
  CODEX_ULTRAFAST_MODELS, MODEL_WINDOW_POLICY, codexBackendMode, codexContextWindowModelId,
  registerCodexCacheWindows, resolveGatewayModelPolicy,
} = require('../lib/runtime.js');

const CATALOG_CACHE = path.join(__dirname, 'fixtures', 'codex', 'catalog', 'models_cache.json');
const PINNED = { accountId: 'acct-work-1111', email: 'worker@example.test' };
const OTHER = { accountId: 'acct-personal-2222', email: 'personal@example.test' };

function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`;
}

function writeAuth(codexHome, identity) {
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: identity.accountId } };
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt({ email: identity.email, ...claim }),
      access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, ...claim }),
      refresh_token: 'rt-1',
      account_id: identity.accountId,
    },
  }));
}

// A tree with its own state dir and a dedicated Codex home holding the catalog
// fixture cache. `pin` writes codex-account.json for PINNED unless false.
function tree(t, { login = PINNED, pin = true, cache = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-catalog-test-'));
  t.after(() => {
    registerCodexCacheWindows([]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homedir = path.join(root, 'home');
  const statePath = path.join(root, 'state');
  const codexHome = path.join(root, 'accounts', 'work-codex');
  fs.mkdirSync(path.join(homedir, '.codex'), { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(statePath, { recursive: true });
  if (login) writeAuth(codexHome, login);
  if (cache) fs.copyFileSync(CATALOG_CACHE, path.join(codexHome, 'models_cache.json'));
  if (pin) {
    fs.writeFileSync(path.join(statePath, 'codex-account.json'), JSON.stringify({ codexHome, ...PINNED }));
  }
  return { root, homedir, statePath, codexHome };
}

// The catalog exactly as the shim -> CLI path builds it: bare roster ids become
// shim /v1/models rows via gatewayModel, and the catalog is built from those ids.
function catalogFor(roster, extraIds = []) {
  const shimRows = roster.ids.map((id) => gatewayModel(id)).filter(Boolean);
  return {
    shimRows,
    catalog: buildCatalog([...shimRows.map((row) => row.id), ...extraIds], { codex: roster.readiness }, { reportProviders: ['codex'] }),
  };
}

const EXPECTED_IDS = [
  'gpt-6.3-astra', 'gpt-6.3-astra-fast',
  'gpt-reserve', 'gpt-reserve-fast',
  'gpt-6.1-sol', 'gpt-6.1-sol-fast', 'gpt-6.1-sol-ultrafast',
  'gpt-6-astra', 'gpt-6-astra-fast', 'gpt-6-astra-ultrafast',
  'gpt-5.6-sol', 'gpt-5.6-sol-fast',
  'gpt-5.6-luna', 'gpt-5.6-luna-fast',
  'gpt-7-nova', 'gpt-7-nova-fast',
];

test('the switch defaults to direct and only an explicit proxy selects the proxy roster', () => {
  assert.equal(codexBackendMode({}), 'direct');
  assert.equal(codexBackendMode({ CODEX_GATEWAY_CODEX_BACKEND: 'direct' }), 'direct');
  assert.equal(codexBackendMode({ CODEX_GATEWAY_CODEX_BACKEND: ' Proxy ' }), 'proxy');
  assert.equal(codexBackendMode({ CODEX_GATEWAY_CODEX_BACKEND: 'bogus' }), 'direct');
  assert.deepEqual([...CODEX_ULTRAFAST_MODELS], ['gpt-6-astra', 'gpt-6.1-sol']);
});

test('direct roster lists the pinned cache in priority order with -fast and allowlisted -ultrafast rows', (t) => {
  const { homedir, statePath } = tree(t);
  const roster = codexCatalogRoster({ mode: 'direct', statePath, homedir });
  assert.equal(roster.mode, 'direct');
  // gpt-6.3-astra is in no static table: it is listed because the cache has it.
  // Hidden models (gpt-5.6-sol, gpt-reserve) are listed in priority order like
  // any other: "hide" is the Codex CLI picker's concern, not the gateway's. The
  // non-gpt codex-auto-review stays out; -ultrafast appears only on the two
  // allowlisted models.
  assert.deepEqual(roster.ids, EXPECTED_IDS);
  assert.deepEqual(roster.readiness.ready, true);
  assert.equal(roster.readiness.state, 'ready');
  assert.match(roster.readiness.message, /worker@example\.test/);
});

test('direct catalog rows keep the frozen shape and existing ids keep their slugs byte for byte', (t) => {
  const { homedir, statePath } = tree(t);
  const { shimRows, catalog } = catalogFor(codexCatalogRoster({ mode: 'direct', statePath, homedir }));
  assert.equal(catalog.schemaVersion, CATALOG_SCHEMA_VERSION);
  assert.equal(CATALOG_SCHEMA_VERSION, 4);
  for (const row of catalog.models) assert.deepEqual(Object.keys(row), ['slug', 'id', 'label', 'provider']);
  const bySlug = Object.fromEntries(catalog.models.map((row) => [row.slug, row]));
  // Ids the proxy roster already advertised: their slugs are pinned by the
  // board's route tables and must not move.
  assert.deepEqual(bySlug['codex-gpt-6-astra'], { slug: 'codex-gpt-6-astra', id: 'claude-gpt-6-astra[1m]', label: 'GPT-6 Astra', provider: 'codex' });
  assert.deepEqual(bySlug['codex-gpt-6-astra-fast'], { slug: 'codex-gpt-6-astra-fast', id: 'claude-gpt-6-astra-fast[1m]', label: 'GPT-6 Astra Fast', provider: 'codex' });
  assert.deepEqual(bySlug['codex-gpt-6-astra-ultrafast'], { slug: 'codex-gpt-6-astra-ultrafast', id: 'claude-gpt-6-astra-ultrafast[1m]', label: 'GPT-6 Astra Ultrafast', provider: 'codex' });
  assert.deepEqual(bySlug['codex-gpt-5-6-luna'], { slug: 'codex-gpt-5-6-luna', id: 'claude-gpt-5.6-luna[1m]', label: 'GPT-5.6 Luna', provider: 'codex' });
  assert.deepEqual(bySlug['codex-gpt-5-6-luna-fast'], { slug: 'codex-gpt-5-6-luna-fast', id: 'claude-gpt-5.6-luna-fast[1m]', label: 'GPT-5.6 Luna Fast', provider: 'codex' });
  // The new cache-only model gets a row of the same shape.
  assert.deepEqual(bySlug['codex-gpt-6-3-astra'], { slug: 'codex-gpt-6-3-astra', id: 'claude-gpt-6.3-astra[1m]', label: 'GPT-6.3 Astra', provider: 'codex' });
  assert.equal(catalog.models.length, EXPECTED_IDS.length);

  // The same existing ids through the proxy-roster path slug identically.
  const proxyCatalog = buildCatalog(['gpt-6-astra', 'gpt-6-astra-fast', 'gpt-6-astra-ultrafast', 'gpt-5.6-luna', 'gpt-5.6-luna-fast']
    .map((id) => gatewayModel(id).id));
  for (const row of proxyCatalog.models) assert.deepEqual(bySlug[row.slug], row);

  assert.deepEqual(catalog.providers.codex, { ready: true, state: 'ready', message: catalog.providers.codex.message });
  assert.deepEqual(catalog.codexReadiness, catalog.providers.codex);
  assert.equal(shimRows.find((row) => row.id === 'claude-gpt-6.3-astra[1m]').display_name, 'GPT-6.3-astra (Codex)');
});

test('a cache-hidden gpt model keeps its routed slug and id', (t) => {
  const { homedir, statePath, codexHome } = tree(t);
  const cache = JSON.parse(fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8'));
  // Precondition: the fixture really marks it hidden, so this test cannot pass vacuously.
  assert.equal(cache.models.find((model) => model.slug === 'gpt-5.6-sol').visibility, 'hide');
  const roster = codexCatalogRoster({ mode: 'direct', statePath, homedir });
  assert.ok(roster.ids.includes('gpt-5.6-sol'));
  assert.ok(roster.ids.includes('gpt-5.6-sol-fast'));
  // Not allowlisted for -ultrafast, hidden or not.
  assert.ok(!roster.ids.includes('gpt-5.6-sol-ultrafast'));
  const { catalog } = catalogFor(roster);
  const row = catalog.models.find((entry) => entry.slug === 'codex-gpt-5-6-sol');
  // The board's route table pins this slug; at cutover it must still resolve.
  assert.deepEqual(row, { slug: 'codex-gpt-5-6-sol', id: 'claude-gpt-5.6-sol[1m]', label: row && row.label, provider: 'codex' });
  assert.equal(row.id, 'claude-gpt-5.6-sol[1m]');
  // Same row the proxy-roster path would have produced for that id.
  const proxyRow = buildCatalog([gatewayModel('gpt-5.6-sol').id]).models[0];
  assert.deepEqual(row, proxyRow);
});

test('a cached context window beats the unmeasured default but never a measured row', (t) => {
  const { homedir, statePath } = tree(t);
  assert.equal(gatewayModel('gpt-6.3-astra').max_input_tokens, MODEL_WINDOW_POLICY.default.advertisedWindow);
  codexCatalogRoster({ mode: 'direct', statePath, homedir });
  // max_context_window when the cache has it, else context_window.
  assert.equal(gatewayModel('gpt-6.3-astra').max_input_tokens, 872000);
  assert.equal(gatewayModel('gpt-6.3-astra-fast').max_input_tokens, 872000);
  assert.equal(gatewayModel('gpt-6.1-sol-ultrafast').max_input_tokens, 500000);
  const policy = resolveGatewayModelPolicy('claude-gpt-6.3-astra[1m]');
  assert.equal(policy.backendWindow, 872000);
  assert.equal(policy.backendId, 'gpt-6.3-astra');
  assert.equal(policy.sentry, 'codex-synthetic-413');
  assert.match(policy.measurement, /models_cache\.json/);
  // Measured rows keep their measured window; a model with no cached window
  // stays on the default.
  assert.equal(gatewayModel('gpt-6-astra').max_input_tokens, MODEL_WINDOW_POLICY['gpt-6-astra'].advertisedWindow);
  assert.equal(gatewayModel('gpt-7-nova').max_input_tokens, MODEL_WINDOW_POLICY.default.advertisedWindow);
  // -ultrafast resolves to its base model's policy, like -fast.
  assert.match(resolveGatewayModelPolicy('gpt-6-astra-ultrafast').measurement, /^measured/);
  assert.equal(codexContextWindowModelId('claude-gpt-6-astra-ultrafast[1m]'), 'gpt-6-astra');
});

test('an unpinned tree advertises no Codex rows and its readiness says why', (t) => {
  const { homedir, statePath } = tree(t, { pin: false });
  // Windows registered by an earlier good roster must not survive the failure.
  registerCodexCacheWindows([{ id: 'gpt-6.3-astra', maxContextWindow: 500000 }]);
  const roster = codexCatalogRoster({ mode: 'direct', statePath, homedir });
  assert.deepEqual(roster.ids, []);
  assert.equal(roster.readiness.ready, false);
  assert.equal(roster.readiness.state, 'unpinned');
  assert.match(roster.readiness.message, /codex-account set/);
  assert.equal(gatewayModel('gpt-6.3-astra').max_input_tokens, MODEL_WINDOW_POLICY.default.advertisedWindow);

  // Other providers still list; Codex has no rows but keeps its reason.
  const { catalog } = catalogFor(roster, ['claude-grok-4.5[1m]']);
  assert.deepEqual(catalog.models.map((row) => row.provider), ['grok']);
  assert.deepEqual(catalog.providers.codex, { ready: false, state: 'unpinned', message: roster.readiness.message });
  assert.deepEqual(catalog.codexReadiness, catalog.providers.codex);
});

test('a login that is not the pinned account advertises nothing from its cache', (t) => {
  const { homedir, statePath } = tree(t, { login: OTHER });
  const roster = codexCatalogRoster({ mode: 'direct', statePath, homedir });
  assert.deepEqual(roster.ids, []);
  assert.equal(roster.readiness.state, 'identity-mismatch');
  assert.match(roster.readiness.message, /personal@example\.test/);
  assert.match(roster.readiness.message, /worker@example\.test/);
  const { catalog } = catalogFor(roster);
  assert.deepEqual(catalog.models, []);
  assert.equal(catalog.providers.codex.state, 'identity-mismatch');
});

test('a pin on the default ~/.codex and a missing login both refuse with their codes', (t) => {
  const missing = tree(t, { login: null });
  assert.equal(codexCatalogRoster({ mode: 'direct', statePath: missing.statePath, homedir: missing.homedir }).readiness.state, 'auth-missing');

  const bare = tree(t);
  const defaultHome = path.join(bare.homedir, '.codex');
  writeAuth(defaultHome, PINNED);
  fs.copyFileSync(CATALOG_CACHE, path.join(defaultHome, 'models_cache.json'));
  fs.writeFileSync(path.join(bare.statePath, 'codex-account.json'), JSON.stringify({ codexHome: defaultHome, ...PINNED }));
  const roster = codexCatalogRoster({ mode: 'direct', statePath: bare.statePath, homedir: bare.homedir });
  assert.deepEqual(roster.ids, []);
  assert.equal(roster.readiness.state, 'default-home-refused');
});

test('a pinned account with no cached models lists nothing rather than falling back', (t) => {
  const { homedir, statePath, codexHome } = tree(t, { cache: false });
  const roster = codexCatalogRoster({ mode: 'direct', statePath, homedir });
  assert.deepEqual(roster.ids, []);
  assert.equal(roster.readiness.ready, false);
  assert.equal(roster.readiness.state, 'models-cache-empty');
  assert.ok(roster.readiness.message.includes(path.join(codexHome, 'models_cache.json')));
});

test('proxy mode keeps the proxy roster: no account read, no cache windows', (t) => {
  const { homedir, statePath } = tree(t);
  let reads = 0;
  const roster = codexCatalogRoster({
    mode: 'proxy',
    statePath,
    homedir,
    verifyAccount: () => { reads += 1; throw new Error('must not be read'); },
    readModels: () => { reads += 1; return []; },
  });
  assert.equal(roster, null);
  assert.equal(reads, 0);
  assert.equal(gatewayModel('gpt-6.3-astra').max_input_tokens, MODEL_WINDOW_POLICY.default.advertisedWindow);
  // Without reportProviders the catalog is exactly today's: no rows, no provider.
  const catalog = buildCatalog([]);
  assert.deepEqual(catalog.providers, {});
  assert.equal(catalog.codexReadiness, null);
});
