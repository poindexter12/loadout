'use strict';

// US-11 / SQ-506: the `copilot-*` rows come from the PINNED GitHub login's
// $STATE/copilot-models.json, fetched from `{apiBase}/models` with an injected
// session and fetchImpl. Everything runs in-process against temp state dirs:
// no network, no gateway ports, no real ~/.iarx or ~/.poindexter.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

delete process.env.CODEX_GATEWAY_CONTEXT_WINDOW;

const { writeAccountPin } = require('../lib/account-pin.js');
const {
  CopilotCatalogError, chooseCopilotEndpoint, copilotModelsPath, describeHiddenCopilotModels, hiddenCopilotModels,
  listCopilotModels, readCopilotCache, refreshCopilotModels, resolveCopilotModel,
} = require('../lib/copilot-catalog.js');
const { buildCatalog, copilotCatalogRoster, gatewayModel, modelCatalogDetails } = require('../lib/catalog.js');
const { copilotBaseFromId, codexBaseFromId } = require('../lib/pins.js');
const {
  COPILOT_ADVERTISED_WINDOW_FLOOR, COPILOT_DEFAULT_WINDOW, MODEL_WINDOW_POLICY, gatewayAdvertisedWindow, gatewayClientModelId,
  registerCopilotCacheModels, resolveGatewayModelPolicy,
} = require('../lib/runtime.js');

const BEARER = 'tid=copilot-secret-bearer-do-not-leak';
const WORK = { githubLogin: 'work-octo', githubUserId: 1111 };
const PERSONAL = { githubLogin: 'home-octo', githubUserId: 2222 };

// The /models fixture: Claude (advertises messages + chat), a Claude that
// advertises chat only, gpt-5.x and gemini with no endpoint metadata, a gpt-4
// chat model at 128k (under the SQ-521 window floor, so cached and routable but
// not listed), an embeddings row and a policy-disabled row.
const MODELS_RESPONSE = {
  object: 'list',
  data: [
    {
      id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', vendor: 'Anthropic', object: 'model',
      supported_endpoints: ['/v1/messages', '/chat/completions'],
      capabilities: {
        family: 'claude-sonnet-4.5', type: 'chat',
        limits: { max_context_window_tokens: 200000, max_output_tokens: 16000, max_prompt_tokens: 128000, vision: { max_prompt_images: 5 } },
        supports: { tool_calls: true, parallel_tool_calls: true },
      },
      policy: { state: 'enabled', terms: 'Enable access to the latest Claude Sonnet model.' },
    },
    {
      id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', vendor: 'Anthropic',
      supported_endpoints: ['/chat/completions'],
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 200000, max_output_tokens: 8192 }, supports: { tool_calls: true } },
    },
    {
      id: 'gpt-5.2', name: 'GPT-5.2', vendor: 'Azure OpenAI',
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 400000, max_output_tokens: 128000 }, supports: { tool_calls: true, vision: true } },
      policy: { state: 'enabled' },
    },
    {
      id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', vendor: 'Google',
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 200000, max_output_tokens: 64000 }, supports: { tool_calls: true } },
    },
    {
      id: 'gpt-4.1', name: 'GPT-4.1', vendor: 'Azure OpenAI',
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 128000, max_output_tokens: 16384 }, supports: { tool_calls: true } },
    },
    {
      id: 'text-embedding-3-small', name: 'Embedding V3 small', vendor: 'Azure OpenAI',
      capabilities: { type: 'embeddings', limits: { max_inputs: 512 }, supports: { dimensions: true } },
    },
    {
      id: 'claude-opus-4.1', name: 'Claude Opus 4.1', vendor: 'Anthropic',
      supported_endpoints: ['/v1/messages'],
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 200000, max_output_tokens: 32000 }, supports: { tool_calls: true } },
      policy: { state: 'disabled', terms: 'Enable access to Claude Opus 4.1.' },
    },
  ],
};

function tree(t, { pin = WORK } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-catalog-test-'));
  t.after(() => {
    registerCopilotCacheModels([]);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  if (pin) pinTo(stateDir, pin);
  return stateDir;
}

function pinTo(stateDir, identity) {
  writeAccountPin({
    stateDir,
    provider: 'copilot',
    record: { provider: 'copilot', host: 'github.com', ...identity, pinnedAt: '2026-12-15T00:00:00.000Z' },
  });
}

function session(identity = WORK) {
  return { bearer: BEARER, apiBase: 'https://api.business.githubcopilot.test/', githubLogin: identity.githubLogin, expiresAt: 0 };
}

function stubFetch(body = MODELS_RESPONSE, status = 200) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, fetchImpl };
}

const headers = ({ bearer }) => ({ authorization: `Bearer ${bearer}`, 'copilot-integration-id': 'vscode-chat' });

async function refreshed(t, options = {}) {
  const stateDir = tree(t, options);
  const stub = stubFetch();
  const result = await refreshCopilotModels({ stateDir, session: session(), fetchImpl: stub.fetchImpl, now: () => 1765843200000, headers });
  return { stateDir, stub, result };
}

test('pins.copilotBaseFromId: copilot-<x> is x, everything else is null', () => {
  assert.equal(copilotBaseFromId('copilot-claude-sonnet-4.5'), 'claude-sonnet-4.5');
  assert.equal(copilotBaseFromId('copilot-gpt-5.2[1m]'), 'gpt-5.2');
  assert.equal(copilotBaseFromId('copilot-'), null);
  assert.equal(copilotBaseFromId('claude-gpt-5.2'), null);
  assert.equal(copilotBaseFromId('claude-copilot-gpt-5.2'), null);
  assert.equal(copilotBaseFromId(undefined), null);
  // The Codex rule never claims a Copilot id.
  assert.equal(codexBaseFromId('copilot-gpt-5.2'), null);
});

test('refresh fetches {apiBase}/models with the injected headers and caches mapped chat rows for the pinned login', async (t) => {
  const { stateDir, stub, result } = await refreshed(t);
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, 'https://api.business.githubcopilot.test/models');
  assert.equal(stub.calls[0].init.headers.authorization, `Bearer ${BEARER}`);

  const file = copilotModelsPath(stateDir);
  assert.equal(result.path, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('copilot-secret-bearer'), 'the bearer must never reach the cache');
  const cache = JSON.parse(text);
  assert.equal(cache.githubLogin, 'work-octo');
  assert.equal(cache.fetchedAt, 1765843200000);
  // The embeddings row is skipped entirely; the policy-disabled row is kept.
  assert.deepEqual(cache.models.map((model) => model.id), [
    'claude-sonnet-4.5', 'claude-haiku-4.5', 'gpt-5.2', 'gemini-2.5-pro', 'gpt-4.1', 'claude-opus-4.1',
  ]);
  assert.deepEqual(cache.models[0], {
    id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', vendor: 'Anthropic',
    endpoints: ['messages', 'chat'], contextWindow: 200000, maxOutput: 16000,
    tools: true, vision: true, policyState: 'enabled',
  });
  const byId = Object.fromEntries(cache.models.map((model) => [model.id, model]));
  assert.equal(byId['gpt-5.2'].vision, true);
  assert.deepEqual(byId['gpt-5.2'].endpoints, []);
  assert.equal(byId['gemini-2.5-pro'].policyState, null);
  assert.equal(byId['gemini-2.5-pro'].vision, false);
  assert.equal(byId['claude-opus-4.1'].policyState, 'disabled');
});

test('without injected headers, refresh still sends the bearer and the vscode-chat integration id', async (t) => {
  const stateDir = tree(t);
  const stub = stubFetch();
  await refreshCopilotModels({ stateDir, session: session(), fetchImpl: stub.fetchImpl });
  const sent = Object.fromEntries(Object.entries(stub.calls[0].init.headers).map(([key, value]) => [key.toLowerCase(), value]));
  assert.equal(sent.authorization, `Bearer ${BEARER}`);
  assert.equal(sent['copilot-integration-id'], 'vscode-chat');
  assert.equal(listCopilotModels({ stateDir }).length, 4);
});

test('policy-disabled rows stay cached but never list or resolve', async (t) => {
  const { stateDir } = await refreshed(t);
  const listed = listCopilotModels({ stateDir }).map((model) => model.id);
  assert.deepEqual(listed, ['claude-sonnet-4.5', 'claude-haiku-4.5', 'gpt-5.2', 'gemini-2.5-pro']);
  assert.equal(resolveCopilotModel('copilot-claude-opus-4.1', { stateDir }), null);
  assert.equal(resolveCopilotModel('copilot-text-embedding-3-small', { stateDir }), null);
  // The full cache still explains the refusal.
  const { cache } = readCopilotCache({ stateDir });
  assert.equal(cache.models.find((model) => model.id === 'claude-opus-4.1').policyState, 'disabled');
});

test('endpoint resolution: advertised endpoints first, then the family fallback', async (t) => {
  const { stateDir } = await refreshed(t);
  // Advertised messages + chat: the family's own endpoint wins among them.
  assert.deepEqual(resolveCopilotModel('copilot-claude-sonnet-4.5', { stateDir }), {
    upstreamId: 'claude-sonnet-4.5', endpoint: 'messages', contextWindow: 200000, maxOutput: 16000, vision: true, tools: true,
  });
  // Advertised chat only overrides the claude family's messages.
  assert.equal(resolveCopilotModel('copilot-claude-haiku-4.5', { stateDir }).endpoint, 'chat');
  // Nothing advertised: the family rule.
  assert.equal(resolveCopilotModel('copilot-gpt-5.2[1m]', { stateDir }).endpoint, 'responses');
  assert.equal(resolveCopilotModel('copilot-gemini-2.5-pro', { stateDir }).endpoint, 'responses');
  assert.equal(resolveCopilotModel('copilot-gpt-4.1', { stateDir }).endpoint, 'chat');
  assert.equal(resolveCopilotModel('claude-gpt-5.2', { stateDir }), null);
  assert.equal(resolveCopilotModel('copilot-not-in-cache', { stateDir }), null);

  // The family table on its own.
  assert.equal(chooseCopilotEndpoint('claude-opus-4.5'), 'messages');
  for (const id of ['gpt-5', 'gpt-5-mini', 'gpt-6.1', 'gpt-4.1-codex', 'grok-code-fast-1', 'gemini-3-pro', 'mai-code-1']) {
    assert.equal(chooseCopilotEndpoint(id), 'responses', id);
  }
  for (const id of ['gpt-4o', 'gpt-4.1', 'o3-mini', 'some-new-model']) assert.equal(chooseCopilotEndpoint(id), 'chat', id);
  // An advertised set without the family's endpoint picks the richest advertised one.
  assert.equal(chooseCopilotEndpoint('gpt-4o', ['responses']), 'responses');
  assert.equal(chooseCopilotEndpoint('gpt-5.2', ['chat']), 'chat');
});

test('a cache fetched by another login lists nothing and resolves nothing', async (t) => {
  const { stateDir } = await refreshed(t);
  assert.equal(listCopilotModels({ stateDir }).length, 4);
  // The tree is re-pinned to a different account; the old cache stays on disk.
  pinTo(stateDir, PERSONAL);
  assert.deepEqual(listCopilotModels({ stateDir }), []);
  assert.equal(resolveCopilotModel('copilot-claude-sonnet-4.5', { stateDir }), null);
  const roster = copilotCatalogRoster({ stateDir });
  assert.deepEqual(roster.ids, []);
  assert.equal(roster.readiness.ready, false);
  assert.equal(roster.readiness.state, 'pin_mismatch');
  // And its windows are withdrawn from the runtime policy.
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-5.2').backendWindow, COPILOT_DEFAULT_WINDOW);
});

test('no pin, or an unreadable pin, lists nothing', async (t) => {
  const { stateDir } = await refreshed(t);
  fs.writeFileSync(path.join(stateDir, 'copilot-account.json'), '{not json');
  assert.deepEqual(listCopilotModels({ stateDir }), []);
  fs.rmSync(path.join(stateDir, 'copilot-account.json'));
  assert.deepEqual(listCopilotModels({ stateDir }), []);
  assert.equal(copilotCatalogRoster({ stateDir }).readiness.state, 'not_pinned');
});

// SQ-517: the catalog reads the pin with copilot-auth's strict reader, so it
// lists exactly when the request path would accept the pin.
test('a pin missing its numeric user id lists and resolves nothing, and the readiness says why', async (t) => {
  const { stateDir } = await refreshed(t);
  assert.equal(listCopilotModels({ stateDir }).length, 4);
  // The same login as the cache, but no githubUserId: copilot-auth refuses it.
  fs.writeFileSync(path.join(stateDir, 'copilot-account.json'), JSON.stringify({ provider: 'copilot', host: 'github.com', githubLogin: 'work-octo', pinnedAt: 'x' }));
  assert.deepEqual(listCopilotModels({ stateDir }), []);
  assert.equal(resolveCopilotModel('copilot-claude-sonnet-4.5', { stateDir }), null);
  assert.equal(readCopilotCache({ stateDir }).cache, null);
  const roster = copilotCatalogRoster({ stateDir });
  assert.deepEqual(roster.ids, []);
  assert.equal(roster.readiness.ready, false);
  assert.equal(roster.readiness.state, 'not_pinned');
  assert.equal(roster.readiness.reason, 'pin_incomplete');
  assert.match(roster.readiness.message, /copilot-account\.json is incomplete/);
  assert.match(roster.readiness.message, /copilot-account login --replace/);
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-5.2').backendWindow, COPILOT_DEFAULT_WINDOW);
  // Nor can a refresh write a cache under it.
  const stub = stubFetch();
  await assert.rejects(
    refreshCopilotModels({ stateDir, session: session(), fetchImpl: stub.fetchImpl, headers }),
    (error) => error instanceof CopilotCatalogError && error.code === 'not_pinned' && error.reason === 'pin_incomplete',
  );
  assert.equal(stub.calls.length, 0);
});

test('a copilot-models.json that is a symlink to another tree\'s cache is refused, not followed', async (t) => {
  // Tree B fetched a cache for the same login; tree A, pinned the same, links to it.
  const { stateDir: treeB } = await refreshed(t);
  const treeA = tree(t);
  fs.symlinkSync(copilotModelsPath(treeB), copilotModelsPath(treeA));
  assert.deepEqual(listCopilotModels({ stateDir: treeA }), []);
  assert.equal(resolveCopilotModel('copilot-claude-sonnet-4.5', { stateDir: treeA }), null);
  const { cache, state, reason } = readCopilotCache({ stateDir: treeA });
  assert.equal(cache, null);
  assert.equal(state, 'models-cache-empty');
  assert.equal(reason, 'models_cache_symlinked');
  const roster = copilotCatalogRoster({ stateDir: treeA });
  assert.deepEqual(roster.ids, []);
  assert.equal(roster.readiness.ready, false);
  assert.equal(roster.readiness.reason, 'models_cache_symlinked');
  assert.ok(roster.readiness.message.includes(copilotModelsPath(treeA)), roster.readiness.message);
  assert.match(roster.readiness.message, /is a symlink, not this tree's own model cache/);
  // Tree B still lists its own cache.
  assert.equal(listCopilotModels({ stateDir: treeB }).length, 4);
  // A refresh in tree A replaces the link with its own file and leaves B's alone.
  const before = fs.readFileSync(copilotModelsPath(treeB), 'utf8');
  await refreshCopilotModels({ stateDir: treeA, session: session(), fetchImpl: stubFetch({ data: [MODELS_RESPONSE.data[2]] }).fetchImpl, headers });
  assert.equal(fs.lstatSync(copilotModelsPath(treeA)).isSymbolicLink(), false);
  assert.deepEqual(listCopilotModels({ stateDir: treeA }).map((model) => model.id), ['gpt-5.2']);
  assert.equal(fs.readFileSync(copilotModelsPath(treeB), 'utf8'), before);
});

test('refresh refuses a session for another login, an unpinned tree, and an upstream error, without leaking the bearer', async (t) => {
  const { stateDir } = await refreshed(t);
  const before = fs.readFileSync(copilotModelsPath(stateDir), 'utf8');
  const other = stubFetch();
  await assert.rejects(
    refreshCopilotModels({ stateDir, session: session(PERSONAL), fetchImpl: other.fetchImpl, headers }),
    (error) => error instanceof CopilotCatalogError && error.code === 'identity_mismatch' && !error.message.includes('secret'),
  );
  assert.equal(other.calls.length, 0);
  assert.equal(fs.readFileSync(copilotModelsPath(stateDir), 'utf8'), before);

  const unpinned = tree(t, { pin: null });
  await assert.rejects(
    refreshCopilotModels({ stateDir: unpinned, session: session(), fetchImpl: stubFetch().fetchImpl, headers }),
    { code: 'not_pinned' },
  );
  assert.equal(fs.existsSync(copilotModelsPath(unpinned)), false);

  const denied = stubFetch({ message: `bad token ${BEARER}` }, 401);
  await assert.rejects(
    refreshCopilotModels({ stateDir, session: session(), fetchImpl: denied.fetchImpl, headers }),
    (error) => error.code === 'models_fetch_failed' && error.status === 401 && !error.message.includes('secret'),
  );
  await assert.rejects(
    refreshCopilotModels({ stateDir, session: session(), fetchImpl: stubFetch({ models: [] }).fetchImpl, headers }),
    { code: 'models_malformed' },
  );
  await assert.rejects(
    refreshCopilotModels({ stateDir, session: { apiBase: 'https://x.test', githubLogin: 'work-octo' }, fetchImpl: stubFetch().fetchImpl, headers }),
    { code: 'invalid_session' },
  );
  assert.equal(fs.readFileSync(copilotModelsPath(stateDir), 'utf8'), before);
});

test('runtime policy resolution recognizes copilot- and takes windows from the cache', async (t) => {
  const { stateDir } = await refreshed(t);
  listCopilotModels({ stateDir });
  const sonnet = resolveGatewayModelPolicy('copilot-claude-sonnet-4.5');
  assert.equal(sonnet.backend, 'copilot');
  assert.equal(sonnet.backendId, 'claude-sonnet-4.5');
  assert.equal(sonnet.backendWindow, 200000);
  assert.equal(sonnet.advertisedWindow, 200000);
  assert.equal(sonnet.maxOutput, 16000);
  assert.equal(sonnet.sentry, 'none');
  assert.equal(gatewayClientModelId('copilot-claude-sonnet-4.5'), 'copilot-claude-sonnet-4.5');
  // SQ-523: a 400k window stays on the plain id (Claude Code's 200000 client
  // window); only a 1M window earns [1m]. A [1m] id saved earlier resolves the same.
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-5.2').backendWindow, 400000);
  assert.equal(gatewayClientModelId('copilot-gpt-5.2'), 'copilot-gpt-5.2');
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-5.2[1m]').maxOutput, 128000);
  assert.equal(gatewayAdvertisedWindow('copilot-gpt-5.2'), 400000);
  // A copilot id absent from the cache is still Copilot's, on the default window.
  const unknown = resolveGatewayModelPolicy('copilot-brand-new');
  assert.equal(unknown.backend, 'copilot');
  assert.equal(unknown.backendWindow, COPILOT_DEFAULT_WINDOW);
  assert.equal(unknown.maxOutput, null);
  assert.match(unknown.measurement, /^unmeasured default/);
  // The policy-disabled row is not listed, so it contributes no window.
  assert.equal(resolveGatewayModelPolicy('copilot-claude-opus-4.1').backendWindow, COPILOT_DEFAULT_WINDOW);
  // Existing policies are untouched.
  assert.deepEqual(resolveGatewayModelPolicy('gpt-5.2'), { ...MODEL_WINDOW_POLICY.default, backendId: 'gpt-5.2', pickerAlias: 'claude-gpt-5.2[1m]' });
  assert.equal(resolveGatewayModelPolicy('claude-grok-4.5[1m]').backend, 'grok');
  assert.equal(resolveGatewayModelPolicy('claude-opus-5[1m]').backend, 'anthropic');
  assert.equal(Object.values(MODEL_WINDOW_POLICY).some((policy) => policy.backend === 'copilot'), false);
});

test('catalog emits copilot rows next to unchanged Codex and Grok rows', async (t) => {
  const { stateDir } = await refreshed(t);
  const roster = copilotCatalogRoster({ stateDir });
  assert.equal(roster.readiness.ready, true);
  assert.match(roster.readiness.message, /work-octo/);
  assert.deepEqual(roster.ids, [
    'copilot-claude-sonnet-4.5', 'copilot-claude-haiku-4.5', 'copilot-gpt-5.2', 'copilot-gemini-2.5-pro',
  ]);

  const copilotShimRows = roster.ids.map((id) => gatewayModel(id, 'copilot'));
  assert.deepEqual(copilotShimRows[0], {
    id: 'copilot-claude-sonnet-4.5', display_name: 'Copilot · Claude Sonnet 4.5', type: 'model', max_input_tokens: 200000,
  });
  assert.equal(copilotShimRows[2].id, 'copilot-gpt-5.2');
  // A copilot id is never served as another backend's row, nor vice versa.
  assert.equal(gatewayModel('copilot-gpt-5.2', 'codex'), null);
  assert.equal(gatewayModel('gpt-5.2', 'copilot'), null);

  const existingIds = [
    gatewayModel('gpt-6-astra').id, gatewayModel('gpt-6-astra-fast').id, gatewayModel('gpt-5.6-luna').id,
    gatewayModel('grok-4.5', 'grok').id,
  ];
  const readiness = { codex: { ready: true, state: 'ready', message: 'codex ok' }, grok: { ready: true, state: 'ready', message: 'grok ok' } };
  const without = buildCatalog(existingIds, readiness, { reportProviders: ['codex'] });
  const withCopilot = buildCatalog([...existingIds, ...copilotShimRows.map((row) => row.id)], { ...readiness, copilot: roster.readiness }, { reportProviders: ['codex'] });

  const existing = withCopilot.models.filter((row) => row.provider !== 'copilot');
  assert.deepEqual(existing, without.models);
  assert.deepEqual(existing.map((row) => row.provider), ['codex', 'codex', 'codex', 'grok']);
  assert.deepEqual(withCopilot.providers.codex, without.providers.codex);
  assert.deepEqual(withCopilot.providers.grok, without.providers.grok);

  const copilotRows = withCopilot.models.filter((row) => row.provider === 'copilot');
  assert.deepEqual(copilotRows[0], { slug: 'copilot-claude-sonnet-4-5', id: 'copilot-claude-sonnet-4.5', label: 'Copilot · Claude Sonnet 4.5', provider: 'copilot' });
  assert.deepEqual(copilotRows.map((row) => row.label), [
    'Copilot · Claude Sonnet 4.5', 'Copilot · Claude Haiku 4.5', 'Copilot · GPT-5.2', 'Copilot · Gemini 2.5 Pro',
  ]);
  assert.equal(copilotRows[2].id, 'copilot-gpt-5.2');
  assert.equal(withCopilot.providers.copilot.ready, true);
  assert.deepEqual(modelCatalogDetails('copilot-gpt-5.2[1m]'), { provider: 'copilot', base: 'gpt-5.2', label: 'Copilot · GPT-5.2' });
  // Codex/Grok ids still classify exactly as before.
  assert.equal(modelCatalogDetails('claude-gpt-6-astra[1m]').provider, 'codex');
  assert.equal(modelCatalogDetails('claude-grok-4.5[1m]').provider, 'grok');
});

// SQ-521: Claude Code gives an id without `[1m]` a 200000-token client window
// and compacts about 33k below it, with no per-model override. A seat row whose
// backend window is smaller would overflow upstream before Claude Code
// compacted, so it is cached (with a reason) and routable when typed, but never
// advertised. The 400k row, and every Codex and Grok row, is unchanged.
const SMALL_WINDOW_SEAT = {
  object: 'list',
  data: [
    {
      id: 'gpt-3.5-turbo', name: 'GPT 3.5 Turbo', vendor: 'Azure OpenAI',
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 16384, max_output_tokens: 4096 }, supports: { tool_calls: true } },
    },
    {
      id: 'gpt-4o', name: 'GPT-4o', vendor: 'Azure OpenAI',
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 128000, max_output_tokens: 4096 }, supports: { tool_calls: true, vision: true } },
    },
    {
      id: 'gpt-5.4', name: 'GPT-5.4', vendor: 'OpenAI', supported_endpoints: ['/responses'],
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 400000, max_output_tokens: 128000 }, supports: { tool_calls: true, vision: true } },
    },
    {
      id: 'claude-sonnet-5', name: 'Claude Sonnet 5', vendor: 'Anthropic', supported_endpoints: ['/v1/messages'],
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 200000, max_output_tokens: 32000 }, supports: { tool_calls: true } },
    },
    {
      id: 'mystery-model', name: 'Mystery', vendor: 'Unknown',
      capabilities: { type: 'chat', limits: {}, supports: { tool_calls: true } },
    },
  ],
};

async function smallWindowSeat(t, data = SMALL_WINDOW_SEAT) {
  const stateDir = tree(t);
  await refreshCopilotModels({ stateDir, session: session(), fetchImpl: stubFetch(data).fetchImpl, headers });
  return stateDir;
}

test('SQ-521: seat rows under the 200k client window are cached with a reason but not advertised; the 400k row is unchanged', async (t) => {
  const stateDir = await smallWindowSeat(t);
  assert.equal(COPILOT_ADVERTISED_WINDOW_FLOOR, 200000);

  // Every row stays in the cache file.
  const onDisk = JSON.parse(fs.readFileSync(copilotModelsPath(stateDir), 'utf8'));
  assert.deepEqual(onDisk.models.map((model) => model.id), ['gpt-3.5-turbo', 'gpt-4o', 'gpt-5.4', 'claude-sonnet-5', 'mystery-model']);
  // ...and the cache read gives the reason each one is not listed.
  const reasons = Object.fromEntries(readCopilotCache({ stateDir }).cache.models.map((model) => [model.id, model.hiddenReason]));
  assert.deepEqual(reasons, {
    'gpt-3.5-turbo': 'window_below_floor',
    'gpt-4o': 'window_below_floor',
    'gpt-5.4': null,
    'claude-sonnet-5': null,
    'mystery-model': 'window_unknown',
  });

  // Not advertised: the listing, the roster ids, and the shim's /v1/models rows.
  assert.deepEqual(listCopilotModels({ stateDir }).map((model) => model.id), ['gpt-5.4', 'claude-sonnet-5']);
  assert.deepEqual(hiddenCopilotModels({ stateDir }).map((model) => [model.id, model.hiddenReason]), [
    ['gpt-3.5-turbo', 'window_below_floor'], ['gpt-4o', 'window_below_floor'], ['mystery-model', 'window_unknown'],
  ]);
  const roster = copilotCatalogRoster({ stateDir });
  assert.deepEqual(roster.ids, ['copilot-gpt-5.4', 'copilot-claude-sonnet-5']);
  assert.deepEqual(roster.hidden.map((model) => model.id), ['gpt-3.5-turbo', 'gpt-4o', 'mystery-model']);
  assert.equal(roster.readiness.ready, true);
  assert.ok(roster.readiness.message.includes(
    'Not listed: 3 hidden (context window under the 200000-token client window): gpt-3.5-turbo (16384), gpt-4o (128000), mystery-model (window unknown).',
  ), roster.readiness.message);

  // The 400k row keeps its own window; since SQ-523 it has no [1m] alias.
  const shimRows = roster.ids.map((id) => gatewayModel(id, 'copilot'));
  assert.deepEqual(shimRows, [
    { id: 'copilot-gpt-5.4', display_name: 'Copilot · GPT-5.4', type: 'model', max_input_tokens: 400000 },
    { id: 'copilot-claude-sonnet-5', display_name: 'Copilot · Claude Sonnet 5', type: 'model', max_input_tokens: 200000 },
  ]);
  assert.equal(gatewayClientModelId('copilot-gpt-5.4'), 'copilot-gpt-5.4');
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-5.4[1m]').backendWindow, 400000);

  // A hidden id typed by hand still routes, on its own window, never the default.
  assert.deepEqual(resolveCopilotModel('copilot-gpt-3.5-turbo', { stateDir }), {
    upstreamId: 'gpt-3.5-turbo', endpoint: 'chat', contextWindow: 16384, maxOutput: 4096, vision: false, tools: true,
  });
  assert.equal(resolveCopilotModel('copilot-gpt-4o', { stateDir }).contextWindow, 128000);
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-3.5-turbo').backendWindow, 16384);
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-4o').backendWindow, 128000);

  assert.equal(describeHiddenCopilotModels([]), '');
});

test('SQ-521: Codex and Grok catalog rows are byte-identical with or without a small-window Copilot seat', async (t) => {
  // Codex and Grok rows first, with no Copilot rows registered at all.
  registerCopilotCacheModels([]);
  const existingIds = [
    gatewayModel('gpt-6-astra').id, gatewayModel('gpt-6-astra-fast').id, gatewayModel('gpt-5.6-luna').id,
    gatewayModel('grok-4.5', 'grok').id,
  ];
  const existingShimRows = JSON.stringify([gatewayModel('gpt-6-astra'), gatewayModel('gpt-5.6-luna'), gatewayModel('grok-4.5', 'grok')]);
  const readiness = { codex: { ready: true, state: 'ready', message: 'codex ok' }, grok: { ready: true, state: 'ready', message: 'grok ok' } };
  const without = buildCatalog(existingIds, readiness, { reportProviders: ['codex'] });
  // Then the small-window seat is fetched and listed.
  const stateDir = await smallWindowSeat(t);
  const roster = copilotCatalogRoster({ stateDir });
  const copilotIds = roster.ids.map((id) => gatewayModel(id, 'copilot').id);
  const withCopilot = buildCatalog([...existingIds, ...copilotIds], { ...readiness, copilot: roster.readiness }, { reportProviders: ['codex'] });

  assert.equal(
    JSON.stringify(withCopilot.models.filter((row) => row.provider !== 'copilot')),
    JSON.stringify(without.models),
  );
  assert.equal(JSON.stringify(withCopilot.providers.codex), JSON.stringify(without.providers.codex));
  assert.equal(JSON.stringify(withCopilot.providers.grok), JSON.stringify(without.providers.grok));
  assert.equal(
    JSON.stringify([gatewayModel('gpt-6-astra'), gatewayModel('gpt-5.6-luna'), gatewayModel('grok-4.5', 'grok')]),
    existingShimRows,
  );
  assert.deepEqual(withCopilot.models.filter((row) => row.provider === 'copilot').map((row) => row.id), ['copilot-gpt-5.4', 'copilot-claude-sonnet-5']);
});

test('SQ-521: a seat whose every usable row is under the floor lists nothing and says why, without a refresh hint', async (t) => {
  const stateDir = await smallWindowSeat(t, { data: SMALL_WINDOW_SEAT.data.slice(0, 2) });
  assert.deepEqual(listCopilotModels({ stateDir }), []);
  const roster = copilotCatalogRoster({ stateDir });
  assert.deepEqual(roster.ids, []);
  assert.equal(roster.readiness.ready, false);
  assert.equal(roster.readiness.state, 'models-cache-empty');
  assert.equal(roster.readiness.reason, 'models_below_window_floor');
  assert.equal(
    roster.readiness.message,
    'The pinned Copilot account (work-octo) lists no models: 2 hidden (context window under the 200000-token client window): gpt-3.5-turbo (16384), gpt-4o (128000). Claude Code would overflow them before it auto-compacts.',
  );
});

// SQ-522: catalog.json (what sidequest dispatch reads) must list every Copilot
// row the shim advertises to Claude Code. The live check showed doctor's
// `models advertised to Claude Code: 39` and `copilot: ..., 39 models` next to
// `catalog: 36 models`. Cause: writeCatalog builds catalog.json from the
// running shim's /v1/models, which serves its in-memory list stale for up to
// 60s and only refreshes behind the response. A `copilot-models refresh` (or
// login) that changes the listable rows, here three opted-in policy rows, then
// rewrote catalog.json from the pre-refresh list. The fixture seat below is a
// spawned shim in a sandbox home with a pin and copilot-models.json only:
// listing needs no network, and nothing reaches GitHub or Copilot.
const SQ522_ACCOUNT = { githubLogin: 'catalog-octo', githubUserId: 5222 };
function sq522Seat({ optedIn }) {
  const row = (id, name, contextWindow, gated) => ({
    id, name, vendor: 'Fixture', endpoints: ['chat'], contextWindow, maxOutput: 16000, tools: true, vision: false,
    policyState: gated && !optedIn ? 'disabled' : 'enabled',
  });
  return [
    row('claude-sonnet-4.5', 'Claude Sonnet 4.5', 200000, false),
    row('gpt-5.2', 'GPT-5.2', 400000, false),
    row('gemini-2.5-pro', 'Gemini 2.5 Pro', 1000000, false),
    row('claude-opus-4.1', 'Claude Opus 4.1', 200000, true),
    row('gpt-5.2-codex', 'GPT-5.2-Codex', 400000, true),
    row('grok-code-fast-1', 'Grok Code Fast 1', 256000, true),
  ];
}

function sq522Write(stateDir, models) {
  fs.writeFileSync(
    path.join(stateDir, 'copilot-models.json'),
    `${JSON.stringify({ fetchedAt: Date.now(), githubLogin: SQ522_ACCOUNT.githubLogin, models }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

function sq522Get(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = require('node:http').get({ host: '127.0.0.1', port, path: pathname, timeout: 5000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error(`GET ${pathname} timed out`)));
    req.on('error', reject);
  });
}

function sq522Cli(environment, port, argv) {
  return new Promise((resolve, reject) => {
    const child = require('node:child_process').spawn(
      process.execPath,
      [path.join(__dirname, '..', 'bin', 'model-gateway.js'), ...argv],
      { env: { ...environment, CODEX_GATEWAY_PORT: String(port), CODEX_GATEWAY_WORKER_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

test('SQ-522: catalog.json lists every Copilot row the shim advertises after the seat\'s listable rows change', async (t) => {
  const { gatewayTestEnvironment, startGateway } = require('./support.js');
  const environment = gatewayTestEnvironment(t);
  const stateDir = path.join(environment.HOME, '.claude', 'model-gateway');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  pinTo(stateDir, SQ522_ACCOUNT);
  sq522Write(stateDir, sq522Seat({ optedIn: false }));
  t.after(() => registerCopilotCacheModels([]));

  const { port } = await startGateway(t, 'serve-shim', environment, { codexAccount: false });
  // Let the shim's boot refresh finish, so its list is the pre-opt-in one.
  const copilotRows = (body) => JSON.parse(body).data.map((row) => row.id).filter((id) => id.startsWith('copilot-')).sort();
  const before = ['copilot-claude-sonnet-4.5', 'copilot-gemini-2.5-pro[1m]', 'copilot-gpt-5.2'];
  const deadline = Date.now() + 10000;
  let served;
  do {
    await new Promise((resolve) => setTimeout(resolve, 200));
    served = copilotRows((await sq522Get(port, '/v1/models')).body);
  } while (JSON.stringify(served) !== JSON.stringify(before) && Date.now() < deadline);
  assert.deepEqual(served, before);
  await new Promise((resolve) => setTimeout(resolve, 300));

  // The three policy rows are opted in, as `copilot-models refresh` writes it.
  sq522Write(stateDir, sq522Seat({ optedIn: true }));
  const expected = [
    'copilot-claude-opus-4.1', 'copilot-claude-sonnet-4.5', 'copilot-gemini-2.5-pro[1m]',
    'copilot-gpt-5.2', 'copilot-gpt-5.2-codex', 'copilot-grok-code-fast-1',
  ];
  // doctor's `copilot: <login> (<seat>), N models` count.
  assert.equal(listCopilotModels({ stateDir }).length, expected.length);

  const written = await sq522Cli(environment, port, ['catalog', '--refresh', '--json']);
  assert.equal(written.code, 0, written.stderr);
  const catalog = JSON.parse(written.stdout.trim().split('\n').pop());
  const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'catalog.json'), 'utf8'));
  const catalogRows = (doc) => doc.models.filter((row) => row.provider === 'copilot').map((row) => row.id).sort();
  // The catalog carries all six ids, [1m] markers included, and the shim
  // advertises the same six, so dispatch sees exactly what Claude Code sees.
  assert.deepEqual(catalogRows(onDisk), expected);
  assert.deepEqual(catalogRows(catalog), expected);
  const advertised = copilotRows((await sq522Get(port, '/v1/models')).body);
  assert.deepEqual(advertised, catalogRows(onDisk));
  assert.equal(JSON.parse((await sq522Get(port, '/healthz')).body).models, onDisk.models.length);
  assert.equal(
    onDisk.models.find((row) => row.id === 'copilot-gpt-5.2-codex')?.label,
    'Copilot · GPT-5.2-Codex',
  );
});

test('SQ-522: doctor names the advertised rows catalog.json is missing, and says nothing when they agree', () => {
  const { catalogDriftNote } = require('../lib/commands.js');
  const catalog = { models: [{ id: 'copilot-claude-sonnet-4.5' }, { id: 'copilot-gpt-5.2' }, { id: 'copilot-retired-row' }] };
  const live = [
    { id: 'copilot-claude-sonnet-4.5' }, { id: 'copilot-gpt-5.2[1m]' }, { id: 'copilot-claude-opus-4.1' },
    // The dispatch row and native Anthropic ids never go in catalog.json.
    { id: 'claude-codex-auto' }, { id: 'claude-opus-5[1m]' },
  ];
  assert.equal(
    catalogDriftNote(catalog, live, { cliPath: '/cli.js' }),
    '; OUT OF DATE: missing 2 models the shim advertises (copilot-gpt-5.2[1m], copilot-claude-opus-4.1), so sidequest dispatch cannot see them; run `node "/cli.js" catalog --refresh`',
  );
  // A row the catalog keeps after the shim dropped it is mergeSubsetCatalog's
  // deliberate preservation, not drift.
  assert.equal(catalogDriftNote(catalog, live.slice(0, 1)), '');
  assert.equal(catalogDriftNote(catalog, null), '');
  assert.equal(catalogDriftNote(null, live), '');
});
