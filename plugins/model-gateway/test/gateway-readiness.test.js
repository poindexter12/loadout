'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { gatewayTestEnvironment, startGateway, spawnGatewayProcess } = require('./support.js');

const CLI = path.join(__dirname, '..', 'bin', 'model-gateway.js');
const gateway = require(CLI);

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const encoded = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      headers: encoded ? { 'content-type': 'application/json', 'content-length': encoded.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(encoded);
  });
}

async function waitForHealth(port) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const response = await request(port, 'GET', '/healthz');
      if (response.status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`shim on ${port} did not become healthy`);
}

function runReadiness(t, environment, proxyPort, options) {
  const script = `
    const gateway = require(${JSON.stringify(CLI)});
    const options = JSON.parse(process.argv[1]);
    const health = { ok: true, version: options.version };
    (async () => {
      if (options.block) gateway.setUpstreamBlocked({ statusCode: 429, evidence: 'headers:x-openai-request-id' });
      const before = await gateway.getCodexReadiness({
        binaryPresent: options.binary,
        authStatus: () => options.auth,
        shimHealth: health,
      });
      const afterHealthCheck = await gateway.getCodexReadiness({
        binaryPresent: options.binary,
        authStatus: () => options.auth,
        shimHealth: health,
      });
      if (options.success) gateway.noteCodexRequestSuccess();
      const afterSuccess = await gateway.getCodexReadiness({
        binaryPresent: options.binary,
        authStatus: () => options.auth,
        shimHealth: health,
      });
      process.stdout.write(JSON.stringify({ before, afterHealthCheck, afterSuccess }));
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  return new Promise((resolve, reject) => {
    const child = spawnGatewayProcess(t, process.execPath, ['-e', script, JSON.stringify(options)], {
      env: environment,
      isolatedOverrides: {
        CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`readiness child exited ${code}: ${stderr}`)));
  });
}

test('readiness reports each local failure state from an isolated home', async (t) => {
  const environment = gatewayTestEnvironment(t);
  const home = environment.HOME;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [] }));
    res.statusCode = 404;
    res.end();
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  // SQ-37: proxyModelsAnswering() (lib/commands.js) treats ANY fetch failure
  // -- refused, reset, or timed out -- as "proxy-down", so a server that
  // stays bound for the whole test and destroys every incoming connection
  // proves the same thing a freed, hopefully-still-unclaimed port number
  // used to, without ever releasing the port for something else on the
  // machine to grab in between.
  const downProxy = net.createServer((socket) => socket.destroy());
  const downProxyPort = await listen(downProxy);
  t.after(() => new Promise((resolve) => downProxy.close(resolve)));

  const missing = await runReadiness(t, environment, proxyPort, { binary: false, auth: false, version: gateway.PLUGIN_VERSION });
  assert.equal(missing.before.state, 'binary-missing');
  assert.match(missing.before.message, /claude-code-proxy is missing/);

  const proxyDown = await runReadiness(t, environment, downProxyPort, { binary: true, auth: true, version: gateway.PLUGIN_VERSION });
  assert.equal(proxyDown.before.state, 'proxy-down');

  const authMissing = await runReadiness(t, environment, proxyPort, { binary: true, auth: false, version: gateway.PLUGIN_VERSION });
  assert.equal(authMissing.before.state, 'auth-missing');
  assert.match(authMissing.before.message, /~\/.config\/claude-code-proxy\//);

  const staleShim = await runReadiness(t, environment, proxyPort, { binary: true, auth: true, version: '0.0.0' });
  assert.equal(staleShim.before.state, 'serving-version-mismatch');

  const newerShim = await runReadiness(t, environment, proxyPort, { binary: true, auth: true, version: '99.0.0' });
  assert.equal(newerShim.before.state, 'ready');
  t.after(() => assert.equal(
    fs.existsSync(home),
    false,
    'fixture teardown removes the home after the supervisor and worker exit',
  ));
});

test('upstream-blocked survives a health check and clears on a successful Codex request', async (t) => {
  const environment = gatewayTestEnvironment(t);
  const home = environment.HOME;
  const proxy = http.createServer((req, res) => res.end(JSON.stringify({ data: [] })));
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const result = await runReadiness(t, environment, proxyPort, {
    binary: true,
    auth: true,
    version: gateway.PLUGIN_VERSION,
    block: true,
    success: true,
  });
  t.after(() => assert.equal(
    fs.existsSync(home),
    false,
    'fixture teardown removes the home after the supervisor and worker exit',
  ));

  assert.equal(result.before.state, 'upstream-blocked');
  assert.equal(result.afterHealthCheck.state, 'upstream-blocked');
  assert.equal(result.afterSuccess.state, 'ready');
});

test('shim health retains an OpenAI rejection until a successful proxied request', async (t) => {
  let messages = 0;
  const proxy = http.createServer((req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-terra' }] }));
    messages += 1;
    if (messages === 1) {
      res.writeHead(429, { 'x-openai-request-id': 'req_test' });
      return res.end(JSON.stringify({ error: { message: 'OpenAI rate limit' } }));
    }
    return res.end(JSON.stringify({ type: 'message', model: 'gpt-5.6-terra', content: [] }));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  // SQ-37: CODEX_GATEWAY_PORT stays at the environment default ('0'), so the
  // supervisor binds without a pre-reserved number to race against; the real
  // OS-assigned port is read back below from startGateway(), which parses it
  // out of the supervisor's own "listening on 127.0.0.1:<port>" stdout line.
  const environment = gatewayTestEnvironment(t, { CODEX_GATEWAY_REQUEST_LOG: '0' }, {
    CODEX_GATEWAY_PROXY_PORT: String(proxyPort),
  });
  const home = environment.HOME;
  const { port: shimPort } = await startGateway(t, 'serve-shim', environment);
  t.after(() => assert.equal(
    fs.existsSync(home),
    false,
    'fixture teardown removes the home after the supervisor and worker exit',
  ));

  const workerLog = fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'logs', 'shim.log'), 'utf8');
  const workerPort = Number(workerLog.match(/model-gateway shim listening on 127\.0\.0\.1:(\d+)/)[1]);
  assert.notEqual(workerPort, shimPort);

  const payload = { model: 'claude-gpt-5.6-terra', messages: [], max_tokens: 1 };
  assert.equal((await request(shimPort, 'POST', '/v1/messages', payload)).status, 429);
  const blockedHealth = JSON.parse((await request(shimPort, 'GET', '/healthz')).body);
  assert.equal(blockedHealth.codexReadiness.upstreamBlocked.state, 'upstream-blocked');

  assert.equal((await request(shimPort, 'POST', '/v1/messages', payload)).status, 200);
  const recoveredHealth = JSON.parse((await request(shimPort, 'GET', '/healthz')).body);
  assert.equal(recoveredHealth.codexReadiness.upstreamBlocked, null);
});

test('catalog carries provider readiness metadata for external consumers', () => {
  const readiness = {
    ready: false,
    state: 'auth-missing',
    message: 'sign in',
    checks: { codexAuth: false },
    upstreamBlocked: null,
  };
  const catalog = gateway.buildCatalog(['claude-gpt-5.6-terra'], readiness);
  assert.deepEqual(catalog.providers.codex, {
    ready: false,
    state: 'auth-missing',
    message: 'sign in',
  });
  assert.deepEqual(catalog.codexReadiness, catalog.providers.codex);
});

test('Grok readiness reports its CLI auth state', () => {
  assert.deepEqual(gateway.getGrokReadiness({ readAuth: () => {} }), {
    ready: true,
    state: 'ready',
    message: 'Grok CLI auth is present.',
  });
  assert.deepEqual(gateway.getGrokReadiness({
    readAuth: () => { throw new Error('Grok CLI auth is missing. Run `grok` and log in again.'); },
  }), {
    ready: false,
    state: 'auth-missing',
    message: 'Grok CLI auth is missing. Run `grok` and log in again.',
  });
});

test('upstream blocking only accepts explicit OpenAI evidence', () => {
  assert.equal(gateway.hasOpenAiRejectionEvidence(403, { 'x-openai-request-id': 'req_1' }, ''), true);
  assert.equal(gateway.hasOpenAiRejectionEvidence(429, {}, 'OpenAI rejected this request'), true);
  assert.equal(gateway.hasOpenAiRejectionEvidence(403, {}, 'forbidden'), false);
  assert.equal(gateway.hasOpenAiRejectionEvidence(500, { 'x-openai-request-id': 'req_1' }, ''), false);
});

// ---------------------------------------------------------------- US-9 direct mode
//
// SQ-489: with the direct Codex backend (the default), readiness never needs
// claude-code-proxy. It checks the pinned account and its login on disk
// (verifyCodexAccount), and a failure reports the CodexAccountError state with
// the exact pin command instead of any proxy-down guidance.

const { CodexAccountError } = require('../lib/codex-auth.js');
const worker = require('../lib/request-worker.js');

function proxyProbeSpy() {
  const spy = { calls: 0 };
  spy.probe = async () => { spy.calls += 1; return { ok: false, reason: 'ECONNREFUSED' }; };
  spy.auth = () => { spy.calls += 1; return false; };
  return spy;
}

const PINNED_ACCOUNT = { codexHome: '/accounts/work/codex', accountId: 'acct-work-1111', email: 'worker@example.test' };
const refuse = (code, message) => () => { throw new CodexAccountError(code, message); };

for (const [label, getCodexReadiness] of [['CLI', gateway.getCodexReadiness], ['worker', worker.getCodexReadiness]]) {
  test(`direct-mode readiness (${label}) checks the pinned account, never the proxy`, async () => {
    const spy = proxyProbeSpy();
    const common = {
      backend: 'direct',
      binaryPresent: false,
      probeProxyModels: spy.probe,
      authStatus: spy.auth,
      shimHealth: { ok: true, supervisorVersion: gateway.PLUGIN_VERSION },
      foreignOwner: () => null,
    };

    const ready = await getCodexReadiness({ ...common, verifyAccount: () => PINNED_ACCOUNT });
    assert.equal(ready.state, 'ready', ready.message);
    assert.equal(ready.ready, true);
    assert.equal(ready.checks.backend, 'direct');
    assert.equal(ready.checks.codexAuth, true);
    assert.equal(ready.checks.codexAccount.email, PINNED_ACCOUNT.email);
    assert.equal(ready.checks.proxyModels, null);
    assert.match(ready.message, /pinned Codex account \(worker@example\.test\)/);
    assert.match(ready.message, /no claude-code-proxy involved/);

    const unpinned = await getCodexReadiness({ ...common, verifyAccount: refuse('unpinned', 'No Codex account is pinned for this tree (x is missing), so Codex models are unavailable.') });
    assert.equal(unpinned.ready, false);
    assert.equal(unpinned.state, 'unpinned');
    assert.match(unpinned.message, /^Codex dispatch refused: No Codex account is pinned/);
    assert.match(unpinned.message, /For this tree: `node ".*model-gateway\.js" codex-account set --codex-home \S+`/);
    assert.match(unpinned.message, /No claude-code-proxy or Anthropic fallback was used\./);
    assert.doesNotMatch(unpinned.message, /not answering on \/v1\/models|ChatGPT sign-in is required/);

    const mismatch = await getCodexReadiness({ ...common, verifyAccount: refuse('identity-mismatch', 'Codex login at /a is other@example.test (account acct-2), but this tree is pinned to worker@example.test (account acct-1). Refusing to use another account\'s login.') });
    assert.equal(mismatch.state, 'identity-mismatch');
    assert.match(mismatch.message, /Refusing to use another account's login/);
    assert.doesNotMatch(mismatch.message, /codex-account set --codex-home \S+`\./, 'a login problem is fixed by logging in, so no pin command is prescribed');

    const shimDown = await getCodexReadiness({ ...common, shimHealth: null, verifyAccount: () => PINNED_ACCOUNT });
    assert.equal(shimDown.state, 'shim-down');

    assert.equal(spy.calls, 0, 'neither the proxy /v1/models probe nor the proxy auth check ran');
  });
}

test('direct-mode readiness ignores a proxy-era upstream-blocked marker it can never clear', async (t) => {
  const environment = gatewayTestEnvironment(t);
  const script = `
    const gateway = require(${JSON.stringify(CLI)});
    gateway.setUpstreamBlocked({ statusCode: 429, evidence: 'headers:x-openai-request-id' });
    gateway.getCodexReadiness({
      backend: 'direct',
      shimHealth: { ok: true, supervisorVersion: gateway.PLUGIN_VERSION },
      foreignOwner: () => null,
      verifyAccount: () => (${JSON.stringify(PINNED_ACCOUNT)}),
    }).then((readiness) => process.stdout.write(JSON.stringify(readiness)));
  `;
  const readiness = await new Promise((resolve, reject) => {
    const child = spawnGatewayProcess(t, process.execPath, ['-e', script], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`exit ${code}: ${stderr}`)));
  });
  assert.equal(readiness.state, 'ready');
  assert.equal(readiness.upstreamBlocked, null);
});

test('proxy-mode guidance says the proxy is only there because of the switch', async () => {
  const down = await gateway.getCodexReadiness({
    backend: 'proxy', binaryPresent: true, probeProxyModels: async () => false, authStatus: () => true, shimHealth: { ok: true },
  });
  assert.equal(down.state, 'proxy-down');
  assert.equal(down.checks.backend, 'proxy');
  assert.match(down.message, /CODEX_GATEWAY_CODEX_BACKEND=proxy; unset it to use the direct Codex backend, which needs no proxy/);
});

test('the direct catalog carries providers.codex even when the tree advertises no Codex rows', () => {
  const readiness = { ready: false, state: 'unpinned', message: 'Codex dispatch refused: No Codex account is pinned.' };
  const catalog = gateway.buildCatalog([], readiness, { reportProviders: ['codex'] });
  assert.deepEqual(catalog.models, []);
  assert.deepEqual(catalog.providers.codex, { ready: false, state: 'unpinned', message: readiness.message });
});
