'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { codexSse, gatewayTestEnvironment, startCodexStub, startGateway, spawnGatewayProcess } = require('./support.js');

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

// Readiness runs in a child with this test's isolated home, so it reads the
// pinned Codex account (or its absence) from that home exactly as the CLI does.
function runReadiness(t, environment, options, { codexAccount = true } = {}) {
  const script = `
    const gateway = require(${JSON.stringify(CLI)});
    const options = JSON.parse(process.argv[1]);
    const health = options.version === null ? null : { ok: true, version: options.version };
    gateway.getCodexReadiness({ shimHealth: health, foreignOwner: () => null })
      .then((readiness) => process.stdout.write(JSON.stringify(readiness)))
      .catch((error) => { console.error(error); process.exit(1); });
  `;
  return new Promise((resolve, reject) => {
    const child = spawnGatewayProcess(t, process.execPath, ['-e', script, JSON.stringify(options)], {
      env: environment,
      codexAccount,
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
  const unpinnedEnvironment = gatewayTestEnvironment(t);
  const unpinned = await runReadiness(t, unpinnedEnvironment, { version: gateway.PLUGIN_VERSION }, { codexAccount: false });
  assert.equal(unpinned.state, 'unpinned');
  assert.match(unpinned.message, /codex-account set --codex-home/);
  assert.doesNotMatch(unpinned.message, /claude-code-proxy/);

  const environment = gatewayTestEnvironment(t);
  const home = environment.HOME;
  const shimDown = await runReadiness(t, environment, { version: null });
  assert.equal(shimDown.state, 'shim-down');

  const staleShim = await runReadiness(t, environment, { version: '0.0.0' });
  assert.equal(staleShim.state, 'serving-version-mismatch');

  const newerShim = await runReadiness(t, environment, { version: '99.0.0' });
  assert.equal(newerShim.state, 'ready', newerShim.message);
  assert.equal(newerShim.checks.backend, 'direct');
  for (const retired of ['binaryPresent', 'proxyModels', 'proxyRunning']) {
    assert.equal(Object.hasOwn(newerShim.checks, retired), false, `readiness still reports ${retired}`);
  }
  t.after(() => assert.equal(
    fs.existsSync(home),
    false,
    'fixture teardown removes the home after the supervisor and worker exit',
  ));
});

// The proxy era kept a sticky "upstream-blocked" marker after an OpenAI 429
// until a later request succeeded. The direct backend reports each Codex
// failure on its own response and keeps no such state: health stays ready.
test('a Codex 429 is returned to the caller and leaves shim readiness untouched', async (t) => {
  let messages = 0;
  const codex = await startCodexStub(t, (req, res) => {
    messages += 1;
    if (messages === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' });
      return res.end(JSON.stringify({ error: { message: 'Codex rate limit' } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(codexSse());
  });
  // SQ-37: CODEX_GATEWAY_PORT stays at the environment default ('0'), so the
  // supervisor binds without a pre-reserved number to race against; the real
  // OS-assigned port is read back below from startGateway(), which parses it
  // out of the supervisor's own "listening on 127.0.0.1:<port>" stdout line.
  const environment = gatewayTestEnvironment(t, { CODEX_GATEWAY_REQUEST_LOG: '0', CODEX_GATEWAY_CODEX_ENDPOINT: codex.url });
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

  const payload = { model: 'claude-gpt-5.6-terra', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 };
  const throttled = await request(shimPort, 'POST', '/v1/messages', payload);
  assert.equal(throttled.status, 429);
  assert.equal(JSON.parse(throttled.body).error.type, 'rate_limit_error');
  const afterThrottle = JSON.parse((await request(shimPort, 'GET', '/healthz')).body);
  assert.equal(afterThrottle.codexReadiness.state, 'ready', afterThrottle.codexReadiness.message);
  assert.equal(Object.hasOwn(afterThrottle.codexReadiness, 'upstreamBlocked'), false);

  assert.equal((await request(shimPort, 'POST', '/v1/messages', payload)).status, 200);
  assert.equal(messages, 2);
});

test('catalog carries provider readiness metadata for external consumers', () => {
  const readiness = {
    ready: false,
    state: 'unpinned',
    message: 'pin an account',
    checks: { codexAuth: false },
  };
  const catalog = gateway.buildCatalog(['claude-gpt-5.6-terra'], readiness);
  assert.deepEqual(catalog.providers.codex, {
    ready: false,
    state: 'unpinned',
    message: 'pin an account',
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

// ---------------------------------------------------------------- US-9 direct mode
//
// SQ-489/SQ-493: readiness checks the pinned account and its login on disk
// (verifyCodexAccount), and a failure reports the CodexAccountError state with
// the exact pin command.

const { CodexAccountError } = require('../lib/codex-auth.js');
const worker = require('../lib/request-worker.js');

const PINNED_ACCOUNT = { codexHome: '/accounts/work/codex', accountId: 'acct-work-1111', email: 'worker@example.test' };
const refuse = (code, message) => () => { throw new CodexAccountError(code, message); };

for (const [label, getCodexReadiness] of [['CLI', gateway.getCodexReadiness], ['worker', worker.getCodexReadiness]]) {
  test(`direct-mode readiness (${label}) checks the pinned account`, async () => {
    const common = {
      shimHealth: { ok: true, supervisorVersion: gateway.PLUGIN_VERSION },
      foreignOwner: () => null,
    };

    const ready = await getCodexReadiness({ ...common, verifyAccount: () => PINNED_ACCOUNT });
    assert.equal(ready.state, 'ready', ready.message);
    assert.equal(ready.ready, true);
    assert.equal(ready.checks.backend, 'direct');
    assert.equal(ready.checks.codexAuth, true);
    assert.equal(ready.checks.codexAccount.email, PINNED_ACCOUNT.email);
    assert.match(ready.message, /pinned Codex account \(worker@example\.test\)/);
    assert.doesNotMatch(ready.message, /claude-code-proxy/);

    const unpinned = await getCodexReadiness({ ...common, verifyAccount: refuse('unpinned', 'No Codex account is pinned for this tree (x is missing), so Codex models are unavailable.') });
    assert.equal(unpinned.ready, false);
    assert.equal(unpinned.state, 'unpinned');
    assert.match(unpinned.message, /^Codex dispatch refused: No Codex account is pinned/);
    assert.match(unpinned.message, /For this tree: `node ".*model-gateway\.js" codex-account set --codex-home \S+`/);
    assert.match(unpinned.message, /No Anthropic fallback was used\./);
    assert.doesNotMatch(unpinned.message, /not answering on \/v1\/models|ChatGPT sign-in is required/);

    const mismatch = await getCodexReadiness({ ...common, verifyAccount: refuse('identity-mismatch', 'Codex login at /a is other@example.test (account acct-2), but this tree is pinned to worker@example.test (account acct-1). Refusing to use another account\'s login.') });
    assert.equal(mismatch.state, 'identity-mismatch');
    assert.match(mismatch.message, /Refusing to use another account's login/);
    assert.doesNotMatch(mismatch.message, /codex-account set --codex-home \S+`\./, 'a login problem is fixed by logging in, so no pin command is prescribed');

    const shimDown = await getCodexReadiness({ ...common, shimHealth: null, verifyAccount: () => PINNED_ACCOUNT });
    assert.equal(shimDown.state, 'shim-down');

  });
}

test('the direct catalog carries providers.codex even when the tree advertises no Codex rows', () => {
  const readiness = { ready: false, state: 'unpinned', message: 'Codex dispatch refused: No Codex account is pinned.' };
  const catalog = gateway.buildCatalog([], readiness, { reportProviders: ['codex'] });
  assert.deepEqual(catalog.models, []);
  assert.deepEqual(catalog.providers.codex, { ready: false, state: 'unpinned', message: readiness.message });
});
