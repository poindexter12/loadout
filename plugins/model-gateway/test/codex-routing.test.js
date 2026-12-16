'use strict';

// SQ-489 (US-9 wave 3): the request worker's Codex route. A spawned shim
// (supervisor + worker, ephemeral ports only, never :18764/:18765) in a
// sandboxed home, with every upstream it could reach replaced by a counting
// stub on an ephemeral port: the Codex backend (CODEX_GATEWAY_CODEX_ENDPOINT)
// and Anthropic (CODEX_GATEWAY_ANTHROPIC_UPSTREAM). A third stub stands where
// claude-code-proxy used to listen (SQ-493 removed it), told to the shim
// through the retired CODEX_GATEWAY_PROXY_PORT, so a lingering proxy path
// fails loudly. Each test asserts which of them was hit.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { gatewayTestEnvironment, startGateway } = require('./support.js');
const codex = require('../lib/codex-backend.js');

const FIXTURES = path.join(__dirname, 'fixtures', 'codex');
const SSE = fs.readFileSync(path.join(FIXTURES, 'sq477', 'stream-reasoning-text-tool.sse'), 'utf8');
const PINNED = { accountId: 'acct-work-1111', email: 'worker@example.test' };
const OTHER = { accountId: 'acct-personal-2222', email: 'personal@example.test' };
const MODEL = 'claude-gpt-6.3-astra';

function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`;
}

// A dedicated Codex home (never ~/.codex) holding `login`'s auth.json and the
// catalog fixture's models_cache.json, and this tree's pin when `pin` is set.
function codexTree(home, { login = PINNED, pin = PINNED } = {}) {
  const codexHome = path.join(home, '.work', 'codex');
  fs.mkdirSync(codexHome, { recursive: true });
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: login.accountId } };
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt({ email: login.email, ...claim }),
      access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, ...claim }),
      refresh_token: 'rt-1',
      account_id: login.accountId,
    },
  }));
  fs.copyFileSync(path.join(FIXTURES, 'catalog', 'models_cache.json'), path.join(codexHome, 'models_cache.json'));
  if (pin) {
    const state = path.join(home, '.claude', 'model-gateway');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'codex-account.json'), JSON.stringify({ codexHome, ...pin }));
  }
  return codexHome;
}

// A stub upstream that records every request and answers with `respond`.
async function stub(t, respond) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      respond(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return { port: server.address().port, url: `http://127.0.0.1:${server.address().port}`, calls };
}

async function upstreams(t) {
  const codexBackend = await stub(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(SSE);
  });
  // Where claude-code-proxy used to listen. It must never be contacted.
  const proxy = await stub(t, (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-terra' }] }));
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'msg_proxy', type: 'message', role: 'assistant', model: 'gpt-6-astra', content: [{ type: 'text', text: 'from proxy' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const anthropic = await stub(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: 999999 }));
  });
  return { codexBackend, proxy, anthropic };
}

async function shim(t, { backend = null, login, pin, prepare } = {}) {
  // `backend` sets the retired CODEX_GATEWAY_CODEX_BACKEND switch; SQ-493 made the shim ignore it.
  const stubs = await upstreams(t);
  const environment = gatewayTestEnvironment(t, { CODEX_GATEWAY_REQUEST_LOG: '0' }, {
    CODEX_GATEWAY_CODEX_BACKEND: backend,
    CODEX_GATEWAY_CODEX_ENDPOINT: `${stubs.codexBackend.url}/backend-api/codex/responses`,
    CODEX_GATEWAY_PROXY_PORT: String(stubs.proxy.port),
    CODEX_GATEWAY_ANTHROPIC_UPSTREAM: stubs.anthropic.url,
  });
  const home = environment.HOME;
  const codexHome = codexTree(home, { login, pin });
  if (prepare) prepare({ home, codexHome });
  // This suite arranges the pin itself.
  const { port } = await startGateway(t, 'serve-shim', environment, { codexAccount: false });
  return { port, home, codexHome, ...stubs };
}

function request(port, method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const encoded = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      headers: {
        ...(encoded ? { 'content-type': 'application/json', 'content-length': encoded.length } : {}),
        'x-claude-code-session-id': 'session-routing-1',
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(encoded);
  });
}

const messages = (extra = {}) => ({
  model: MODEL,
  max_tokens: 64,
  stream: true,
  messages: [{ role: 'user', content: 'weather in Paris?' }],
  ...extra,
});

test('a Codex request goes to the Codex backend with the pinned login, never to the old proxy or Anthropic', async (t) => {
  const gateway = await shim(t);
  const foreign = codex.encodeReasoningSignature({ id: 'rs_personal', encryptedContent: 'ENC_PERSONAL_ACCOUNT' }, { accountId: OTHER.accountId });
  const response = await request(gateway.port, 'POST', '/v1/messages', messages({
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'p', signature: foreign }, { type: 'text', text: 'hello' }] },
      { role: 'user', content: 'weather in Paris?' },
    ],
  }));

  assert.equal(response.status, 200, response.body);
  assert.match(response.headers['content-type'], /text\/event-stream/);
  assert.match(response.body, /event: message_stop/);
  assert.equal(gateway.codexBackend.calls.length, 1);
  const call = gateway.codexBackend.calls[0];
  assert.equal(call.url, '/backend-api/codex/responses');
  assert.equal(call.headers['chatgpt-account-id'], PINNED.accountId, 'the pinned account, not CODEX_HOME or ~/.codex');
  assert.match(call.headers.authorization, /^Bearer /);
  const sent = JSON.parse(call.body);
  assert.equal(sent.model, 'gpt-6.3-astra');
  assert.equal(call.body.includes('ENC_PERSONAL_ACCOUNT'), false, 'another account\'s reasoning never leaves the gateway');
  assert.equal(gateway.proxy.calls.length, 0, 'claude-code-proxy is neither required nor contacted');
  assert.equal(gateway.anthropic.calls.length, 0);

  const models = JSON.parse((await request(gateway.port, 'GET', '/v1/models')).body).data.map((model) => model.id);
  assert.ok(models.some((id) => id.startsWith('claude-gpt-6.3-astra')), `the pinned account's models_cache.json is listed: ${models}`);
  assert.ok(models.some((id) => id.startsWith('claude-gpt-6.1-sol-ultrafast')), 'the allowlisted ultrafast variant is listed');
  assert.equal(models.some((id) => id.startsWith('claude-gpt-5.6-terra')), false, 'no proxy DEFAULT_MODELS fallback rows');

  const health = JSON.parse((await request(gateway.port, 'GET', '/healthz')).body);
  assert.equal('codexBackend' in health, false, 'SQ-493: there is no backend switch to report');
  assert.equal(health.codexReadiness.state, 'ready', health.codexReadiness.message);
  assert.equal('proxyModels' in health.codexReadiness.checks, false, 'readiness does not probe a proxy');
  assert.match(health.codexReadiness.message, /worker@example\.test/);
});

// SQ-493: the escape hatch is gone. A tree still exporting the old switch
// keeps using its own pinned login on the direct backend; nothing reaches the
// old proxy port, and the healthz/readiness surfaces no longer mention it.
test('a stale CODEX_GATEWAY_CODEX_BACKEND=proxy is ignored: the request still goes direct with the pinned login', async (t) => {
  const gateway = await shim(t, { backend: 'proxy' });
  const response = await request(gateway.port, 'POST', '/v1/messages', messages({ stream: false }));

  assert.equal(response.status, 200, response.body);
  assert.equal(gateway.codexBackend.calls.length, 1, 'served by the direct backend');
  assert.equal(gateway.codexBackend.calls[0].headers['chatgpt-account-id'], PINNED.accountId);
  assert.equal(gateway.proxy.calls.length, 0, 'the old proxy port is never contacted');
  assert.equal(gateway.anthropic.calls.length, 0);
  const health = JSON.parse((await request(gateway.port, 'GET', '/healthz')).body);
  assert.equal('codexBackend' in health, false);
  assert.equal(health.codexReadiness.state, 'ready', health.codexReadiness.message);
  assert.doesNotMatch(JSON.stringify(health), /claude-code-proxy is not answering|proxy-down|binary-missing/);
});

test('a stale CODEX_GATEWAY_CODEX_BACKEND=proxy on an unpinned tree refuses like any unpinned tree, with no proxy fallback', async (t) => {
  const gateway = await shim(t, { backend: 'proxy', pin: null });
  const response = await request(gateway.port, 'POST', '/v1/messages', messages({ stream: false }));
  assert.equal(response.status, 401, response.body);
  const error = JSON.parse(response.body).error;
  assert.equal(error.type, 'authentication_error');
  assert.match(error.message, /No Codex account is pinned for this tree/);
  assert.doesNotMatch(error.message, /CODEX_GATEWAY_CODEX_BACKEND|claude-code-proxy/);
  assert.equal(gateway.proxy.calls.length, 0, 'never forwarded to the old proxy port');
  assert.equal(gateway.codexBackend.calls.length, 0);
  assert.equal(gateway.anthropic.calls.length, 0);
});

test('an unpinned tree refuses Codex with the exact pin command, and falls back to nothing', async (t) => {
  const gateway = await shim(t, { pin: null });
  const response = await request(gateway.port, 'POST', '/v1/messages', messages());

  assert.equal(response.status, 401, response.body);
  const error = JSON.parse(response.body).error;
  assert.equal(error.type, 'authentication_error');
  assert.match(error.message, /No Codex account is pinned for this tree/);
  assert.match(error.message, /codex-account set --codex-home/);
  assert.match(error.message, /No Anthropic fallback was used/);
  assert.doesNotMatch(error.message, /claude-code-proxy/);
  assert.equal(gateway.codexBackend.calls.length, 0);
  assert.equal(gateway.proxy.calls.length, 0, 'no proxy fallback');
  assert.equal(gateway.anthropic.calls.length, 0, 'no Anthropic fallback');

  const models = JSON.parse((await request(gateway.port, 'GET', '/v1/models')).body).data.map((model) => model.id);
  assert.equal(models.some((id) => id.startsWith('claude-gpt-')), false, `an unpinned tree advertises no Codex rows: ${models}`);
  const health = JSON.parse((await request(gateway.port, 'GET', '/healthz')).body);
  assert.equal(health.codexReadiness.ready, false);
  assert.equal(health.codexReadiness.state, 'unpinned');
  assert.match(health.codexReadiness.message, /codex-account set --codex-home/);
  assert.doesNotMatch(health.codexReadiness.message, /claude-code-proxy/, 'no proxy is involved in readiness');
});

test('a login on disk that is not the pinned account is refused before Codex is called', async (t) => {
  const gateway = await shim(t, { login: OTHER, pin: PINNED });
  const response = await request(gateway.port, 'POST', '/v1/messages', messages());

  assert.equal(response.status, 401, response.body);
  const error = JSON.parse(response.body).error;
  assert.equal(error.type, 'authentication_error');
  assert.match(error.message, /Refusing to use another account's login/);
  assert.ok(error.message.includes(OTHER.email) && error.message.includes(PINNED.email), 'names both identities');
  assert.equal(error.message.includes(OTHER.accountId) || error.message.includes(PINNED.accountId), false, `emails only, no account ids: ${error.message}`);
  assert.equal(gateway.codexBackend.calls.length, 0);
  assert.equal(gateway.proxy.calls.length, 0);
  assert.equal(gateway.anthropic.calls.length, 0);
  const health = JSON.parse((await request(gateway.port, 'GET', '/healthz')).body);
  assert.equal(health.codexReadiness.state, 'identity-mismatch');
  assert.equal(JSON.stringify(health).includes(PINNED.accountId) || JSON.stringify(health).includes(OTHER.accountId), false, '/healthz carries no account id');
});

test('count_tokens for a Codex model is estimated locally and never forwarded', async (t) => {
  const gateway = await shim(t);
  const body = messages({ stream: undefined, messages: [{ role: 'user', content: 'x'.repeat(3000) }] });
  const response = await request(gateway.port, 'POST', '/v1/messages/count_tokens', body);

  assert.equal(response.status, 200, response.body);
  const counted = JSON.parse(response.body);
  assert.ok(Number.isInteger(counted.input_tokens) && counted.input_tokens >= 1000, `errs high: ${response.body}`);
  assert.notEqual(counted.input_tokens, 999999, 'not Anthropic\'s answer');
  assert.equal(gateway.codexBackend.calls.length, 0);
  assert.equal(gateway.proxy.calls.length, 0);
  assert.equal(gateway.anthropic.calls.length, 0, 'a Codex request is never sent to Anthropic');

  const unpinned = await shim(t, { pin: null });
  const local = await request(unpinned.port, 'POST', '/v1/messages/count_tokens', body);
  assert.equal(local.status, 200, 'counting needs no login');
  assert.equal(unpinned.anthropic.calls.length, 0);
});
