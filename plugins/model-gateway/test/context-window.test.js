'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { codexSse, gatewayTestEnvironment, startCodexStub, startCountingProxy, startGateway, spawnGatewayProcess, spawnGatewayProcessSync } = require('./support.js');

const CLI = path.join(__dirname, '..', 'bin', 'model-gateway.js');
const COMMANDS = path.join(__dirname, '..', 'lib', 'commands.js');
const WORKER = path.join(__dirname, '..', 'lib', 'request-worker.js');
const PINS = path.join(__dirname, '..', 'lib', 'pins.js');
const RUNTIME = path.join(__dirname, '..', 'lib', 'runtime.js');

// Neutralize a machine-set override so the default-window assertions are
// deterministic; the override test sets it explicitly in its own child env.
delete process.env.CODEX_GATEWAY_CONTEXT_WINDOW;
delete process.env.CODEX_GATEWAY_COMPACT_TRIGGER;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function waitForListeningPort(child) {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const timeout = setTimeout(() => reject(new Error(`model-gateway did not report a listening port: ${buffered}`)), 5000);
    const finish = (callback) => {
      clearTimeout(timeout);
      child.stdout.off('data', onData);
      callback();
    };
    const onData = (chunk) => {
      buffered += chunk;
      const match = buffered.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (match) finish(() => resolve(Number(match[1])));
    };
    child.stdout.on('data', onData);
    child.once('error', (error) => finish(() => reject(error)));
    child.once('exit', (code, signal) => finish(() => reject(new Error(`model-gateway exited before reporting a listening port (${code ?? signal}): ${buffered}`))));
  });
}

function request(port, method, pathname, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname,
      headers: { ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}), ...extraHeaders } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function requestStream(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function waitForShim(port) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const response = await request(port, 'GET', '/healthz');
      if (response.status === 200) return;
    } catch { /* still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('shim did not start');
}

async function waitForStartupPolicyLines(output, expectedCount) {
  const deadline = Date.now() + 5000;
  let lines = [];
  while (Date.now() < deadline) {
    lines = output.text.split(/\r?\n/).filter((line) => line.startsWith('model-gateway: sentry policy '));
    if (lines.length >= expectedCount) return lines;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return lines;
}

function doctorWithStubShim(modelIds) {
  const script = `
    const http = require('node:http');
    const modelIds = ${JSON.stringify(modelIds)};
    const readiness = {
      ready: true,
      checks: {
        proxyBinary: false,
        proxyModels: true,
        codexAuth: true,
        shimRunning: true,
        servingVersion: 'test',
        servingVersionMatches: true,
      },
      health: { models: modelIds.length, proxyRecovery: true },
    };
    const server = http.createServer((request, response) => {
      if (request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: modelIds.map((id) => ({ id })) }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      process.env.CODEX_GATEWAY_PORT = String(port);
      process.env.CODEX_GATEWAY_WORKER_PORT = String(port);
      process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + port;
      require(${JSON.stringify(COMMANDS)}).commands.doctor({ readiness }).finally(() => server.close());
    });
  `;
  return spawnGatewayProcessSync(process.execPath, ['-e', script], { encoding: 'utf8' });
}

// SQ-493: Codex requests go straight to the Codex backend; `codexEndpoint` is
// a startCodexStub URL (or null for the closed default). support.js pins a
// fixture Codex account for every shim.
async function spawnShim(t, codexEndpoint, extraEnv = {}) {
  const { port } = await startGateway(t, 'serve-shim', {
    ...(codexEndpoint ? { CODEX_GATEWAY_CODEX_ENDPOINT: codexEndpoint } : {}),
    CODEX_GATEWAY_REQUEST_LOG: '0',
    ...extraEnv,
  });
  return port;
}

// A Responses usage block: `total` input tokens, `cached` of them cache reads.
// The direct backend reports input_tokens = total - cached and
// cache_read_input_tokens = cached, so the sentry sees `total`.
function codexUsage(total, cached = 0) {
  return { input_tokens: total, input_tokens_details: { cached_tokens: cached }, output_tokens: 1 };
}

function sendUsage(res, total, cached = 0) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(codexSse({ model: 'gpt-5.6-sol', usage: codexUsage(total, cached) }));
}

// What the Codex backend streams when the input is over the model's window.
const CODEX_OVERFLOW_SSE = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex', 'sq477', 'stream-overflow.sse'), 'utf8');

function sendOverflow(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(CODEX_OVERFLOW_SSE);
}

// Streamed, as Claude Code sends a Codex turn: the sentry reads usage from the
// streamed message_delta.
const codexBody = JSON.stringify({
  model: 'claude-gpt-5.6-sol',
  max_tokens: 1,
  stream: true,
  messages: [{ role: 'user', content: 'test' }],
});

const sentrySessionHeaders = { 'x-claude-code-session-id': 'sentry-test-session' };

test('Codex discovery advertises client 1M aliases and forwards backend base ids', async (t) => {
  const codex = await startCodexStub(t);

  // SQ-19 withholds the Grok rows unless Grok CLI auth is present, and the
  // fixture home has none. This test is about the `[1m]` alias contract holding
  // across BACKENDS, so seed auth rather than drop the Grok half of it.
  // readGrokAuth wants a `https://auth.x.ai::` entry with a non-empty `key`.
  const environment = gatewayTestEnvironment(t, {
    ...process.env,
    CODEX_GATEWAY_PORT: '0',
    CODEX_GATEWAY_CODEX_ENDPOINT: codex.url,
    CODEX_GATEWAY_REQUEST_LOG: '0',
  });
  fs.mkdirSync(environment.CODEX_GATEWAY_GROK_HOME, { recursive: true });
  fs.writeFileSync(path.join(environment.CODEX_GATEWAY_GROK_HOME, 'auth.json'), JSON.stringify({
    'https://auth.x.ai::openid': { key: 'test-grok-key', expires_at: Date.now() + 3600000 },
  }));

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: environment,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForShim(shimPort);

  // The rows come from the pinned fixture login's models_cache.json.
  const models = JSON.parse((await request(shimPort, 'GET', '/v1/models')).body);
  const codexModels = Object.fromEntries(models.data.filter(({ id }) => id.startsWith('claude-gpt-'))
    .map(({ id, max_input_tokens }) => [id, max_input_tokens]));
  assert.equal(codexModels['claude-gpt-5.6-sol[1m]'], 920000);
  assert.equal(codexModels['claude-gpt-5.6-luna[1m]'], 920000);
  assert.equal(codexModels['claude-gpt-6-astra[1m]'], 920000);
  assert.ok(models.data.some(({ id }) => id === 'claude-grok-4.5'));
  const { resolveGatewayModelPolicy, longContextAliasAllowed } = require(RUNTIME);
  assert.equal(models.data.every(({ id }) => (
    id.endsWith('[1m]') === longContextAliasAllowed(resolveGatewayModelPolicy(id))
  )), true);

  await request(shimPort, 'POST', '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-sol[1m]',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'legacy session' }],
  }));
  assert.equal(codex.calls.length, 1);
  assert.equal(JSON.parse(codex.calls[0].body).model, 'gpt-5.6-sol');
});
test('window policy marks measured rows and advertises unmeasured Codex defaults', () => {
  const { gatewayModel } = require(WORKER);
  const { MODEL_WINDOW_POLICY, gatewayClientModelId, resolveGatewayModelPolicy } = require(RUNTIME);

  for (const policy of Object.values(MODEL_WINDOW_POLICY)) {
    // Template-only default rows ('default', 'geminiDefault') carry a
    // pickerAliasTemplate instead of a concrete pickerAlias; the rendered
    // alias must still mark [1m] exactly when the window exceeds 200k and
    // either a synthetic-413 sentry guards it or the backend window covers
    // the 1M client window [1m] gives (SQ-524).
    const alias = policy.pickerAlias ?? policy.pickerAliasTemplate.replace('{backendId}', policy.backendId);
    assert.equal(alias.endsWith('[1m]'), policy.backendWindow > 200000
      && (policy.sentry === 'codex-synthetic-413' || policy.backendWindow >= 1000000), policy.backendId);
  }
  assert.equal(MODEL_WINDOW_POLICY['grok-4.5'].pickerAlias, 'claude-grok-4.5');
  assert.match(MODEL_WINDOW_POLICY.default.measurement, /^unmeasured/);
  assert.deepEqual(resolveGatewayModelPolicy('gpt-5.2'), {
    ...MODEL_WINDOW_POLICY.default,
    backendId: 'gpt-5.2',
    pickerAlias: 'claude-gpt-5.2[1m]',
  });
  assert.equal(gatewayClientModelId('gpt-5.2'), 'claude-gpt-5.2[1m]');
  assert.match(MODEL_WINDOW_POLICY.geminiDefault.measurement, /^unmeasured/);
  assert.deepEqual(resolveGatewayModelPolicy('claude-gemini-3-pro'), {
    ...MODEL_WINDOW_POLICY.geminiDefault,
    backendId: 'gemini-3-pro',
    pickerAlias: 'claude-gemini-3-pro',
  });
  assert.equal(gatewayClientModelId('gemini-3-pro'), 'claude-gemini-3-pro');
  assert.equal(gatewayModel('gemini-3-pro', 'antigravity').max_input_tokens, 200000);
  assert.equal(resolveGatewayModelPolicy('claude-opus-4-8[1m]').sentry, 'none');
  assert.equal(gatewayModel('gpt-6-astra-fast', 'codex').max_input_tokens, 920000);
});

// Regression: gatewayClientModelId rewrote native Anthropic ids and dropped the
// [1m] suffix from every one of them -- the anthropic row advertises null, and
// `null > 200000` is false, so it fell through to the un-suffixed branch. Claude
// Code sizes context off that suffix, so sessions compacted at 167k, not 967k.
// The suffix is also load-bearing downward: a 200k native model must not gain
// one, which is why these ids pass through rather than take the picker alias.
test('native Anthropic model ids pass through with their window suffix intact', () => {
  const { gatewayClientModelId, gatewayDiscoveryModels } = require(RUNTIME);

  assert.equal(gatewayClientModelId('claude-opus-5[1m]'), 'claude-opus-5[1m]');
  assert.equal(gatewayClientModelId('claude-sonnet-5[1m]'), 'claude-sonnet-5[1m]');
  assert.equal(gatewayClientModelId('claude-haiku-4-5'), 'claude-haiku-4-5');
  // Gateway-backed rows still resolve to their picker alias.
  assert.equal(gatewayClientModelId('claude-gpt-6-astra[1m]'), 'claude-gpt-6-astra[1m]');

  assert.deepEqual(
    gatewayDiscoveryModels([
      { id: 'claude-opus-5[1m]' },
      { id: 'claude-haiku-4-5' },
    ]).map(({ id }) => id),
    ['claude-opus-5[1m]', 'claude-haiku-4-5'],
  );
});

test('Codex sentry derives a headroom-preserving trigger for each policy row', () => {
  const { effectiveCodexSentryPolicy } = require(WORKER);
  const { resolveGatewayModelPolicy } = require(RUNTIME);
  const policy = resolveGatewayModelPolicy('gpt-5.2');

  assert.deepEqual(effectiveCodexSentryPolicy(policy, 320000), {
    backendWindow: 920000,
    compactTrigger: 320000,
    source: 'env',
  });
  assert.deepEqual(effectiveCodexSentryPolicy(policy, Number.NaN), {
    backendWindow: 920000,
    compactTrigger: 880000,
    source: 'derived',
  });
  assert.deepEqual(effectiveCodexSentryPolicy({
    backend: 'codex',
    backendId: 'gpt-test-300k',
    backendWindow: 300000,
    sentry: 'codex-synthetic-413',
  }, 320000), {
    backendWindow: 300000,
    compactTrigger: 260000,
    source: 'derived',
  });
});

test('Codex sentry logs a startup policy line for every advertised model row', async (t) => {
  const output = { text: '' };
  const child = spawnGatewayProcess(t, process.execPath, ['-e', `require(${JSON.stringify(WORKER)}).runWorker()`], {
    env: {
      CODEX_GATEWAY_REQUEST_LOG: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const shimPort = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`worker did not listen: ${output.text}`)), 5000);
    const receiveOutput = (chunk) => {
      output.text += chunk;
      const match = output.text.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      resolve(Number(match[1]));
    };
    child.stdout.on('data', receiveOutput);
    child.stderr.on('data', receiveOutput);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      reject(new Error(`worker exited before listening (${code ?? signal}): ${output.text}`));
    });
  });
  await waitForShim(shimPort);

  const { MODEL_WINDOW_POLICY } = require(RUNTIME);
  const startupPolicyLines = await waitForStartupPolicyLines(output, Object.values(MODEL_WINDOW_POLICY).length);
  for (const policy of Object.values(MODEL_WINDOW_POLICY)) {
    const matchingLines = startupPolicyLines.filter((line) => line.includes(`id=${policy.backendId} `));
    assert.equal(matchingLines.length, 1, `expected one startup sentry policy line for ${policy.backendId}, got ${matchingLines.length}`);
    if (policy.sentry === 'none') {
      assert.match(matchingLines[0], new RegExp(`sentry policy id=${policy.backendId} backendWindow=${policy.backendWindow} sentry=none$`));
      continue;
    }
    assert.match(matchingLines[0], new RegExp(`sentry policy id=${policy.backendId} backendWindow=${policy.backendWindow} sentry=${policy.sentry} effectiveTrigger=\\d+ source=(env|derived)$`));
  }
});


test('CODEX_GATEWAY_CONTEXT_WINDOW overrides the advertised max_input_tokens', async (t) => {
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_CONTEXT_WINDOW: '200000',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForShim(shimPort);

  const models = JSON.parse((await request(shimPort, 'GET', '/v1/models')).body);
  const codexModels = models.data.filter(({ id }) => id.startsWith('claude-gpt-'));
  assert.ok(codexModels.some(({ id }) => id === 'claude-gpt-5.6-sol'), 'the pinned cache rows are listed');
  assert.equal(codexModels.every(({ max_input_tokens }) => max_input_tokens === 200000), true);
  assert.equal(codexModels.every(({ id }) => !id.endsWith('[1m]')), true);
});

test('default request route logging records Fable metadata but never prompt data', async (t) => {
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-routes-')), 'routes.jsonl');
  const anthropic = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());

  const testEnv = { ...process.env };
  delete testEnv.CODEX_GATEWAY_REQUEST_LOG;
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...testEnv,
      CODEX_GATEWAY_PORT: '0',
      // Unserved on purpose: these requests never reach the proxy, and ':0' would be retargeted to port 80 (SQ-346).
      CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
      CODEX_GATEWAY_REQUEST_LOG_PATH: logFile,
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForShim(shimPort);

  const sentinel = 'DO-NOT-LOG-this-private-prompt';
  await request(shimPort, 'POST', '/v1/messages', JSON.stringify({
    model: 'claude-fable-5', max_tokens: 1, messages: [{ role: 'user', content: sentinel }],
  }), { 'x-claude-code-session-id': 'session-safe-id' });

  const logged = fs.readFileSync(logFile, 'utf8');
  assert.equal(logged.includes(sentinel), false);
  const entries = logged.trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries, [{
    at: entries[0].at,
    backend: 'anthropic',
    model: 'claude-fable-5',
    path: '/v1/messages',
    sessionId: 'session-safe-id',
  }]);
});

test('CODEX_GATEWAY_REQUEST_LOG=0 disables request route logging', async (t) => {
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-routes-disabled-')), 'routes.jsonl');
  const anthropic = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_REQUEST_LOG_PATH: logFile,
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForShim(shimPort);

  const response = await request(shimPort, 'POST', '/v1/messages', JSON.stringify({
    model: 'claude-fable-5', max_tokens: 1, messages: [{ role: 'user', content: 'disabled logging' }],
  }));
  assert.equal(response.status, 200);
  assert.equal(fs.existsSync(logFile), false);
});


test('Codex sentry counts cached input toward its trigger, and stays open at the trigger', async (t) => {
  // 99 = 49 uncached + 50 cache reads: at or under the 100 trigger, so open.
  const codex = await startCodexStub(t, (req, res) => sendUsage(res, 99, 50));
  const shimPort = await spawnShim(t, codex.url, { CODEX_GATEWAY_COMPACT_TRIGGER: '100' });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal(codex.calls.length, 2);
});
test('Codex sentry returns one client-distinguishable context-overflow 413', async (t) => {
  // 101 = 51 uncached + 50 cache reads: the cache reads are what tip it over.
  const codex = await startCodexStub(t, (req, res) => sendUsage(res, 101, 50));
  const shimPort = await spawnShim(t, codex.url, { CODEX_GATEWAY_COMPACT_TRIGGER: '100' });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  const overflow = await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders);
  assert.equal(overflow.status, 413);
  const error = JSON.parse(overflow.body).error;
  assert.equal(error.type, 'request_too_large');
  assert.match(error.message, /^Prompt is too long for the Codex context window; compact and retry\. \(101 tokens > 100 tokens\)$/);
  assert.equal(codex.calls.length, 1);
});
test('Codex sentry latch lets compaction through and rearms below its low watermark', async (t) => {
  const usages = [101, 20, 101];
  const codex = await startCodexStub(t, (req, res) => sendUsage(res, usages[Math.min(codex.calls.length - 1, usages.length - 1)]));
  const shimPort = await spawnShim(t, codex.url, { CODEX_GATEWAY_COMPACT_TRIGGER: '100' });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 413);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 413);
  assert.equal(codex.calls.length, 3);
});
test('CODEX_GATEWAY_SENTRY=0 disables usage gating and genuine-413 rewriting', async (t) => {
  const codex = await startCodexStub(t, (req, res) => (codex.calls.length === 1 ? sendUsage(res, 101) : sendOverflow(res)));
  const shimPort = await spawnShim(t, codex.url, {
    CODEX_GATEWAY_COMPACT_TRIGGER: '100',
    CODEX_GATEWAY_SENTRY: '0',
  });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  const response = await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders);
  assert.equal(response.status, 413);
  const error = JSON.parse(response.body).error;
  assert.equal(error.type, 'request_too_large');
  // The backend's own overflow text, not the sentry's "(N tokens > M tokens)".
  assert.match(error.message, /\(Codex: Your input exceeds the context window of this model/);
  assert.doesNotMatch(error.message, /tokens > \d+ tokens/);
  assert.equal(codex.calls.length, 2);
});
test('Codex sentry never gates or rewrites Claude passthrough requests', async (t) => {
  let forwarded = 0;
  const forwardedBodies = [];
  const anthropic = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      forwarded++;
      forwardedBodies.push(Buffer.concat(chunks).toString());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());
  const shimPort = await spawnShim(t, 0, {
    CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
    CODEX_GATEWAY_COMPACT_TRIGGER: '1',
  });
  const claudeBody = JSON.stringify({ model: 'claude-opus-4-8[1m]', messages: [] });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', claudeBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', claudeBody, sentrySessionHeaders)).status, 200);
  assert.equal(forwarded, 2);
  assert.deepEqual(forwardedBodies, [claudeBody, claudeBody]);
});

test('genuine no-numbers 413 gets usage numbers appended', async (t) => {
  const codex = await startCodexStub(t, (req, res) => (codex.calls.length === 1 ? sendUsage(res, 366000, 5000) : sendOverflow(res)));
  const shimPort = await spawnShim(t, codex.url, { CODEX_GATEWAY_COMPACT_TRIGGER: '369000' });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  const response = await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders);
  assert.equal(response.status, 413);
  const parsed = JSON.parse(response.body);
  assert.equal(parsed.type, 'error');
  assert.equal(parsed.error.type, 'request_too_large');
  assert.match(parsed.error.message, /366000 tokens > 920000 tokens/);
});
test('a genuine overflow lowers only the model that received it', async (t) => {
  let astraRequests = 0;
  const codex = await startCodexStub(t, (req, res, body) => {
    const { model } = JSON.parse(body);
    if (model === 'gpt-5.6-sol' && codex.calls.length === 2) return sendOverflow(res);
    return sendUsage(res, model === 'gpt-6-astra' && ++astraRequests === 1 ? 10 : 100000);
  });
  const shimPort = await spawnShim(t, codex.url);
  const astraBody = JSON.stringify({
    model: 'claude-gpt-6-astra',
    max_tokens: 1,
    stream: true,
    messages: [{ role: 'user', content: 'test' }],
  });

  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', codexBody, sentrySessionHeaders)).status, 413);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', astraBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', astraBody, sentrySessionHeaders)).status, 200);
  assert.equal((await request(shimPort, 'POST', '/v1/messages', astraBody, sentrySessionHeaders)).status, 200);
  assert.equal(codex.calls.length, 5);
});
test('Antigravity responses strip hallucinated plan-mode tools from JSON and SSE', async (t) => {
  let useSse = false;
  const proxy = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }] }));
    }
    if (!useSse) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        model: 'gpt-5.6-sol',
        type: 'message',
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'keep' },
          { type: 'tool_use', id: 'plan', name: 'ExitPlanMode', input: {} },
        ],
      }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      { type: 'message_start', message: { id: 'm1', model: 'gpt-5.6-sol' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'keep' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'plan', name: 'EnterPlanMode', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'bash', name: 'Bash', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"pwd"}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ];
    const payload = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
      .replace('keep', 'keep 🎵');
    const encoded = Buffer.from(payload);
    const split = encoded.indexOf(Buffer.from('🎵')) + 2;
    res.write(encoded.subarray(0, split));
    res.end(encoded.subarray(split));
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: { ...process.env, CODEX_GATEWAY_PORT: '0', CODEX_GATEWAY_ANTIGRAVITY_ENDPOINT: `http://127.0.0.1:${proxyPort}`, CODEX_GATEWAY_REQUEST_LOG: '0' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForShim(shimPort);

  const body = JSON.stringify({ model: 'claude-gemini-3-pro', max_tokens: 1, messages: [] });
  const jsonResponse = await request(shimPort, 'POST', '/v1/messages', body);
  const json = JSON.parse(jsonResponse.body);
  assert.equal(json.model, 'claude-gemini-3-pro');
  assert.deepEqual(json.content, [{ type: 'text', text: 'keep' }]);
  assert.equal(json.stop_reason, 'end_turn');

  useSse = true;
  const sseResponse = await request(shimPort, 'POST', '/v1/messages', body, { accept: 'text/event-stream' });
  assert.equal(sseResponse.body.includes('EnterPlanMode'), false);
  assert.equal(sseResponse.body.includes('keep 🎵'), true);
  assert.equal(sseResponse.body.includes('"name":"Bash"'), true);
  const data = sseResponse.body.split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
  const start = data.find((event) => event.type === 'message_start');
  assert.equal(start.message.model, 'claude-gemini-3-pro');
  const bashStart = data.find((event) => event.type === 'content_block_start' && event.content_block?.name === 'Bash');
  assert.equal(bashStart.index, 1);
  assert.equal(data.find((event) => event.type === 'content_block_delta' && event.delta?.partial_json)?.index, 1);
});

// Runs `ensure --quiet` for `home` with its gateway port held by a plain HTTP
// listener that is no gateway: ensure does its SessionStart cleanup, cannot
// confirm the listener as its own, and starts nothing. Never 18764/18765.
async function ensureWithHeldPort(t, home) {
  const holder = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const port = String(await listen(holder));
  t.after(() => new Promise((resolve) => holder.close(resolve)));
  return spawnGatewayProcessSync(process.execPath, [CLI, 'ensure', '--quiet'], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    isolatedOverrides: { CODEX_GATEWAY_PORT: port, CODEX_GATEWAY_WORKER_PORT: port },
    encoding: 'utf8',
  });
}

test('SessionStart cleanup migrates an already-wired install', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-home-'));
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(path.join(claudeDir, 'cache'), { recursive: true });
  const settingsPath = path.join(claudeDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18764',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '950000',
      USER_SETTING: 'keep-me',
    },
  }));
  const gatewayCache = path.join(claudeDir, 'cache', 'gateway-models.json');
  fs.writeFileSync(gatewayCache, JSON.stringify({
    baseUrl: 'http://127.0.0.1:18764',
    models: [{ id: 'claude-gpt-5.6-sol[1m]' }],
  }));

  const run = await ensureWithHeldPort(t, home);
  assert.match(run.stdout, /could not confirm the owner|different install root/, 'ensure refused the held port after its cleanup');

  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18764');
  assert.equal(settings.env.USER_SETTING, 'keep-me');
  const migratedCache = JSON.parse(fs.readFileSync(gatewayCache, 'utf8'));
  assert.equal(migratedCache.baseUrl, 'http://127.0.0.1:18764');
  assert.equal(migratedCache.models[0].id, 'claude-gpt-5.6-sol');
});

test('SessionStart cleanup leaves unrelated gateway caches alone', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-other-cache-'));
  const cacheDir = path.join(home, '.claude', 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const gatewayCache = path.join(cacheDir, 'gateway-models.json');
  const original = JSON.stringify({
    baseUrl: 'http://other-gateway.example',
    models: [null, { id: 'claude-gpt-5.6-sol[1m]' }],
  });
  fs.writeFileSync(gatewayCache, original);

  await ensureWithHeldPort(t, home);

  assert.equal(fs.readFileSync(gatewayCache, 'utf8'), original);
});

test('env wiring preserves Claude 1M aliases and removes the unsafe global threshold', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-env-'));
  // Isolated home plus an unrunnable probe: wiring writes pin state under
  // ~/.claude, and the assertions below are about the shipped defaults, not
  // whatever a locally installed Claude CLI happens to report.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-env-home-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_CLAUDE_BIN: missingClaude(home) };
  const isolatedOverrides = { CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_WORKER_PORT: '18764' };
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '920000' } }));
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18764',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '950000',
      USER_SETTING: 'keep-me',
    },
  }));

  const result = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], {
    cwd,
    env,
    isolatedOverrides,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);

  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const legacy = JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-5[1m]');
  assert.equal(settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5[1m]');
  // Fable is a 1M Claude model too; pin it so a gateway session gets its full
  // window instead of Claude Code's 200k gateway default.
  assert.equal(settings.env.ANTHROPIC_DEFAULT_FABLE_MODEL, 'claude-fable-5-1[1m]');
  assert.equal(settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '64000');
  assert.equal(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  assert.equal(settings.env.ENABLE_TOOL_SEARCH, 'true');
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18764');
  assert.equal(legacy.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(legacy.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.equal(legacy.env.USER_SETTING, 'keep-me');

  const removed = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user', '--remove'], { cwd, env, isolatedOverrides, encoding: 'utf8' });
  assert.equal(removed.status, 0, removed.stderr);
  const after = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(after.env?.ANTHROPIC_DEFAULT_FABLE_MODEL, undefined);
  assert.equal(after.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined);
  assert.equal(after.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  assert.equal(after.env?.ENABLE_TOOL_SEARCH, undefined);
  assert.equal(legacy.env?.USER_SETTING, 'keep-me');
});

// Pin detection shells out to whatever `claude` is on PATH, so any test that
// asserts on detected pins has to bring its own. Machines with the real CLI
// installed and CI runners without one otherwise disagree about whether a
// detection cache exists at all.
function installFakeClaude(home) {
  const bin = path.join(home, 'bin');
  const fake = path.join(bin, 'fake-claude.js');
  const command = path.join(bin, 'claude');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(fake, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const net = require('node:net');",
    "const args = process.argv.slice(2);",
    "if (args.includes('--version')) { console.log('fake-claude 1.0.0'); process.exit(0); }",
    "const alias = args[args.indexOf('--model') + 1];",
    "let input = '';",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  const attemptFile = process.env.FAKE_CLAUDE_ATTEMPT_FILE;",
    "  const aliasAttemptFile = attemptFile && `${attemptFile}.${alias}`;",
    "  let attempt = 1;",
    "  if (aliasAttemptFile) {",
    "    attempt = fs.existsSync(aliasAttemptFile) ? Number(fs.readFileSync(aliasAttemptFile, 'utf8')) || 0 : 0;",
    "    attempt += 1;",
    "    fs.writeFileSync(aliasAttemptFile, String(attempt));",
    "  }",
    "  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, input, baseUrl: process.env.ANTHROPIC_BASE_URL, apiKey: process.env.ANTHROPIC_API_KEY, oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN, proxies: { http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY, all: process.env.ALL_PROXY }, trafficControls: { nonessential: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, autoUpdater: process.env.DISABLE_AUTOUPDATER, telemetry: process.env.DISABLE_TELEMETRY, errorReporting: process.env.DISABLE_ERROR_REPORTING } }) + '\\n');",
    "  if (alias === 'fable' && attempt <= Number(process.env.FAKE_CLAUDE_FABLE_FAILURES || 0)) return;",
    "  const printInit = () => console.log(JSON.stringify({ type: 'system', subtype: 'init', model: process.env[`FAKE_CLAUDE_${alias.toUpperCase()}`] || `claude-${alias}-9` }));",
    "  if (process.env.FAKE_CLAUDE_EGRESS === '1' && process.env.HTTPS_PROXY) {",
    "    const proxy = new URL(process.env.HTTPS_PROXY);",
    "    const port = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));",
    "    const socket = net.connect(port, proxy.hostname, () => {",
    "      socket.end('CONNECT api.anthropic.com:443 HTTP/1.1\\r\\nHost: api.anthropic.com:443\\r\\n\\r\\n');",
    "      printInit();",
    "    });",
    "    socket.once('error', printInit);",
    "    return;",
    "  }",
    "  printInit();",
    "});",
  ].join('\n'));
  fs.writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  fs.chmodSync(command, 0o755);
  return { bin, command, logFile: path.join(home, 'probes.jsonl') };
}

// A path that no probe can ever execute, for tests that want the shipped
// defaults regardless of what the host machine has installed.
function missingClaude(home) {
  return path.join(home, 'bin', 'claude-not-installed');
}

function runPinRefreshes(env) {
  const script = [
    `const fs = require('node:fs');`,
    `const { PIN_CACHE_PATH } = require(${JSON.stringify(RUNTIME)});`,
    `const { detectedPinDefaults, refreshDetectedPins } = require(${JSON.stringify(PINS)});`,
    '(async () => {',
    '  await refreshDetectedPins({ force: true });',
    '  console.log(JSON.stringify({ cache: JSON.parse(fs.readFileSync(PIN_CACHE_PATH, \'utf8\')), defaults: detectedPinDefaults() }));',
    '  await refreshDetectedPins();',
    '  console.log(JSON.stringify({ cache: JSON.parse(fs.readFileSync(PIN_CACHE_PATH, \'utf8\')), defaults: detectedPinDefaults() }));',
    '})().catch((error) => { console.error(error.stack); process.exitCode = 1; });',
  ].join('\n');
  const result = spawnGatewayProcessSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n').map(JSON.parse);
}

test('a failed alias does not carry a stale pin into a new Claude CLI version', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-stale-pin-home-'));
  const claude = installFakeClaude(home);
  const cachePath = path.join(home, '.claude', 'model-gateway', 'detected-pins.json');
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify({
    cliVersion: 'fake-claude 0.9.0',
    updatedAt: Date.now(),
    pins: {
      opus: 'claude-opus-8[1m]',
      sonnet: 'claude-sonnet-8[1m]',
      fable: 'claude-fable-8[1m]',
    },
  }));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    FAKE_CLAUDE_ATTEMPT_FILE: path.join(home, 'attempts.json'),
    FAKE_CLAUDE_FABLE_FAILURES: '2',
    FAKE_CLAUDE_LOG: claude.logFile,
    CODEX_GATEWAY_PIN_PROBE_TIMEOUT_MS: '30000',
    CODEX_GATEWAY_CLAUDE_BIN: claude.command,
  };
  try {
    const [afterFailedProbe, afterStaleRetry] = runPinRefreshes(env);
    assert.equal(afterFailedProbe.cache.cliVersion, 'fake-claude 1.0.0');
    assert.equal(afterFailedProbe.cache.pins.fable, 'claude-fable-8[1m]');
    assert.equal(afterFailedProbe.cache.detectedFor.fable, 'fake-claude 0.9.0');
    assert.equal(afterFailedProbe.defaults.fable, 'claude-fable-5-1[1m]');
    assert.equal(afterStaleRetry.cache.pins.fable, 'claude-fable-9[1m]');
    assert.equal(afterStaleRetry.cache.detectedFor.fable, 'fake-claude 1.0.0');
    const aliases = fs.readFileSync(claude.logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args[3]);
    assert.deepEqual([...aliases].sort(), ['fable', 'fable', 'fable', 'opus', 'sonnet'], `aliases probe in parallel, so only the multiset is stable: ${aliases.join(',')}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function probeClaudeAliasWithEnvironment(t, alias, endpoint, environment) {
  const script = `const { probeClaudeAlias } = require(${JSON.stringify(PINS)}); probeClaudeAlias(${JSON.stringify(alias)}, ${JSON.stringify(endpoint)}).then((pin) => console.log(JSON.stringify({ pin })));`;
  return new Promise((resolve) => {
    const child = spawnGatewayProcess(t, process.execPath, ['-e', script], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function probeRealClaudeFable(t, endpoint, environment) {
  return probeClaudeAliasWithEnvironment(t, 'fable', endpoint, {
    ...environment,
    CODEX_GATEWAY_CLAUDE_BIN: 'claude',
  });
}

function fakeProbeEnvironment(home, claude, proxyUrl) {
  const environment = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    FAKE_CLAUDE_LOG: claude.logFile,
    CODEX_GATEWAY_CLAUDE_BIN: claude.command,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
  };
  delete environment.NO_PROXY;
  delete environment.no_proxy;
  return environment;
}

test('the local Fable probe keeps proxy observation active for the installed Claude CLI', async (t) => {
  const version = spawnGatewayProcessSync('claude', ['--version'], { encoding: 'utf8' });
  if (version.status !== 0 || !version.stdout.trim()) return t.skip('claude --version is unavailable');
  const proxy = await startCountingProxy(t);
  const localRequests = [];
  const server = http.createServer((request, response) => {
    localRequests.push({ localAddress: request.socket.localAddress, remoteAddress: request.socket.remoteAddress });
    response.writeHead(request.method === 'HEAD' ? 204 : 404);
    response.end();
  });
  const port = await listen(server);
  const environment = {
    ...process.env,
    HTTP_PROXY: proxy.url,
    HTTPS_PROXY: proxy.url,
    ALL_PROXY: proxy.url,
  };
  delete environment.NO_PROXY;
  delete environment.no_proxy;
  try {
    const result = await probeRealClaudeFable(t, `http://127.0.0.1:${port}`, environment);
    const versionText = version.stdout.trim();
    assert.equal(result.status, 0, `Claude ${versionText}; status=${result.status}; proxy connections=${proxy.connectionCount()}; proxy targets=${proxy.targets().join(',') || '(none)'}; local requests=${localRequests.length}; stderr=${result.stderr}`);
    const { pin } = JSON.parse(result.stdout);
    const localSocketRequests = localRequests.filter(({ localAddress }) => localAddress === '127.0.0.1');
    const proxyTargets = proxy.targets();
    const observation = `Claude ${versionText}; init model=${pin}; proxy connections=${proxy.connectionCount()}; proxy targets=${proxyTargets.join(',') || '(none)'}; local requests=${localRequests.length}; local socket requests=${localSocketRequests.length}`;
    // This probe drives the developer's installed Claude CLI, so the exact
    // Fable version it reports moves with every CLI release (5-1, then 5-2,
    // ...). Assert the pin's shape, a 1M Fable id, not a version literal; the
    // shipped default is pinned by the fixture-driven tests above, which use a
    // missing or fake CLI.
    assert.match(pin, /^claude-fable-\d+(?:-\d+)*\[1m\]$/, observation);
    assert.deepEqual(proxyTargets, [], observation);
    assert.equal(proxy.connectionCount(), 0, observation);
    assert.equal(localSocketRequests.length, localRequests.length, observation);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the proxy observer sees no egress from a fake Claude probe', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-proxy-pin-home-'));
  const claude = installFakeClaude(home);
  const proxy = await startCountingProxy(t);
  const environment = fakeProbeEnvironment(home, claude, proxy.url);
  delete environment.FAKE_CLAUDE_EGRESS;
  try {
    const result = await probeClaudeAliasWithEnvironment(t, 'fable', 'http://127.0.0.1:1', environment);
    assert.equal(result.status, 0, result.stderr);
    const { pin } = JSON.parse(result.stdout);
    const observation = `fake init model=${pin}; proxy connections=${proxy.connectionCount()}; proxy targets=${proxy.targets().join(',') || '(none)'}`;
    assert.equal(pin, 'claude-fable-9[1m]', observation);
    assert.deepEqual(proxy.targets(), [], observation);
    assert.equal(proxy.connectionCount(), 0, observation);
    const [{ trafficControls }] = fs.readFileSync(claude.logFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(trafficControls, {
      nonessential: '1',
      autoUpdater: '1',
      telemetry: '1',
      errorReporting: '1',
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the proxy observer catches fake Claude egress', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-proxy-pin-home-'));
  const claude = installFakeClaude(home);
  const proxy = await startCountingProxy(t);
  const environment = { ...fakeProbeEnvironment(home, claude, proxy.url), FAKE_CLAUDE_EGRESS: '1' };
  try {
    const result = await probeClaudeAliasWithEnvironment(t, 'fable', 'http://127.0.0.1:1', environment);
    assert.equal(result.status, 0, result.stderr);
    const { pin } = JSON.parse(result.stdout);
    const observation = `fake init model=${pin}; proxy connections=${proxy.connectionCount()}; proxy targets=${proxy.targets().join(',') || '(none)'}`;
    assert.equal(pin, 'claude-fable-9[1m]', observation);
    assert.deepEqual(proxy.targets(), ['api.anthropic.com:443'], observation);
    assert.equal(proxy.connectionCount(), 1, observation);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Claude pin overrides persist outside the plugin and are applied by rewiring', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-pins-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-pins-project-'));
  const claude = installFakeClaude(home);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    FAKE_CLAUDE_LOG: claude.logFile,
    CODEX_GATEWAY_CLAUDE_BIN: claude.command,
  };
  try {
    const set = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'claude-opus-4-8[1m]'], { env, encoding: 'utf8' });
    assert.equal(set.status, 0, set.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'pins.json'), 'utf8')), {
      opus: 'claude-opus-4-8[1m]',
    });

    const wired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(wired.status, 0, wired.stderr);
    const settingsFile = path.join(home, '.claude', 'settings.json');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-4-8[1m]');

    const pins = spawnGatewayProcessSync(process.execPath, [CLI, 'pin'], { env, encoding: 'utf8' });
    assert.equal(pins.status, 0, pins.stderr);
    assert.match(pins.stdout, /opus: claude-opus-4-8\[1m\] \(overridden; shipped default: claude-opus-9\[1m\]\)/);

    const cleared = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'default'], { env, encoding: 'utf8' });
    assert.equal(cleared.status, 0, cleared.stderr);
    const rewired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(rewired.status, 0, rewired.stderr);
    const detected = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'detected-pins.json'), 'utf8'));
    assert.equal(detected.pins.opus, 'claude-opus-9[1m]');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.ANTHROPIC_DEFAULT_OPUS_MODEL, detected.pins.opus);

    const invalid = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'bad;value'], { env, encoding: 'utf8' });
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /invalid opus pin/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('rewiring without a Claude CLI wires the shipped pins and caches no detection', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-nocli-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-nocli-project-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_CLAUDE_BIN: missingClaude(home) };
  try {
    const wired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(wired.status, 0, wired.stderr);
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env;
    assert.equal(settings.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-5[1m]');
    assert.equal(settings.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5[1m]');
    assert.equal(settings.ANTHROPIC_DEFAULT_FABLE_MODEL, 'claude-fable-5-1[1m]');
    assert.equal(fs.existsSync(path.join(home, '.claude', 'model-gateway', 'detected-pins.json')), false);

    const override = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'claude-opus-4-8[1m]'], { env, encoding: 'utf8' });
    assert.equal(override.status, 0, override.stderr);
    const rewired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(rewired.status, 0, rewired.stderr);
    const afterOverride = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env;
    assert.equal(afterOverride.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-4-8[1m]');
    assert.equal(afterOverride.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-5[1m]');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('credential-free alias probes cache valid 1M defaults without replacing overrides', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-probe-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-probe-project-'));
  const { bin, command, logFile } = installFakeClaude(home);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    Path: `${bin}${path.delimiter}${process.env.Path || process.env.PATH}`,
    FAKE_CLAUDE_LOG: logFile,
    CODEX_GATEWAY_CLAUDE_BIN: command,
    ANTHROPIC_API_KEY: 'must-not-reach-probe',
    CLAUDE_CODE_OAUTH_TOKEN: 'must-not-reach-probe',
  };
  try {
    const override = spawnGatewayProcessSync(process.execPath, [CLI, 'pin', '--opus', 'claude-opus-4-8[1m]'], { cwd, env, encoding: 'utf8' });
    assert.equal(override.status, 0, override.stderr);
    const wired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], { cwd, env, encoding: 'utf8' });
    assert.equal(wired.status, 0, wired.stderr);
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env;
    assert.equal(settings.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-4-8[1m]');
    assert.equal(settings.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-9[1m]');
    assert.equal(settings.ANTHROPIC_DEFAULT_FABLE_MODEL, 'claude-fable-9[1m]');
    const cache = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'detected-pins.json'), 'utf8'));
    assert.equal(cache.pins.opus, 'claude-opus-9[1m]');
    assert.equal(cache.pins.fable, 'claude-fable-9[1m]');
    const probes = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(probes.length, 3);
    for (const probe of probes) {
      assert.deepEqual(probe.args.slice(0, 8), ['--bare', '--no-session-persistence', '--model', probe.args[3], '-p', '--output-format', 'stream-json', '--verbose']);
      assert.equal(probe.input, `/model ${probe.args[3]}\n`);
      assert.match(probe.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(probe.apiKey, undefined);
      assert.equal(probe.oauth, undefined);
    }

    const mismatched = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-user'], {
      cwd,
      env: { ...env, FAKE_CLAUDE_FABLE: 'claude-sonnet-99' },
      encoding: 'utf8',
    });
    assert.equal(mismatched.status, 0, mismatched.stderr);
    const afterMismatch = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env;
    assert.equal(afterMismatch.ANTHROPIC_DEFAULT_FABLE_MODEL, 'claude-fable-9[1m]');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('doctor describes project-local wiring as the default', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-doctor-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-doctor-project-'));
  const { ANTHROPIC_BASE_URL, CLAUDE_CODE_MAX_CONTEXT_TOKENS, ...environment } = process.env;
  try {
    const result = spawnGatewayProcessSync(process.execPath, [CLI, 'doctor'], {
      cwd,
      env: { ...environment, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
    });
    assert.match(result.stdout, /wiring: effective none/);
    assert.match(result.stdout, /gpt-6-astra \| claude-gpt-6-astra\[1m\] \| 920012 \| 920000 \| 1000000 \| 967000 \| codex-synthetic-413 \| 880012 \(derived\) \| 2026-09-05/);
    assert.doesNotMatch(result.stderr, /200000-token unknown-model default/);
    assert.match(result.stdout, /default wiring target: this project's \.claude\/settings\.local\.json/);
    assert.match(result.stdout, /Claude opus pin: claude-opus-5\[1m\] \(default\)/);
    assert.match(result.stdout, /project settings\.local\.json: not wired .*\[default write target\]/);
    assert.doesNotMatch(result.stdout, /wiring mode: local/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('doctor reports the 1M Codex resolver aliases and a lower explicit cap', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-client-window-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-client-window-project-'));
  const { ANTHROPIC_BASE_URL, CLAUDE_CODE_MAX_CONTEXT_TOKENS, ...environment } = process.env;
  const env = { ...environment, HOME: home, USERPROFILE: home, CODEX_GATEWAY_CLAUDE_BIN: missingClaude(home) };
  const isolatedOverrides = { CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_WORKER_PORT: '18764' };
  try {
    const wired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-project'], {
      cwd,
      env,
      isolatedOverrides,
      encoding: 'utf8',
    });
    assert.equal(wired.status, 0, wired.stderr);
    const settingsFile = path.join(cwd, '.claude', 'settings.local.json');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    settings.autoCompactWindow = 325000;
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    const rewired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--write-project'], {
      cwd,
      env,
      isolatedOverrides,
      encoding: 'utf8',
    });
    assert.equal(rewired.status, 0, rewired.stderr);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).autoCompactWindow, 325000);
    const result = spawnGatewayProcessSync(process.execPath, [CLI, 'doctor'], {
      cwd,
      env,
      isolatedOverrides,
      encoding: 'utf8',
    });
    assert.match(result.stdout, /model window policy: auto-compact cap 325000 \(settings project-local\)/);
    assert.match(result.stdout, /gpt-5\.6-sol \| claude-gpt-5\.6-sol\[1m\] \| 920012 \| 920000 \| 1000000 \| 292000 \| codex-synthetic-413 \| 880012 \(derived\) \| 2026-09-05/);
    assert.match(result.stdout, /gpt-6-astra \| claude-gpt-6-astra\[1m\] \| 920012 \| 920000 \| 1000000 \| 292000 \| codex-synthetic-413 \| 880012 \(derived\) \| 2026-09-05/);
    assert.doesNotMatch(result.stderr, /200000-token unknown-model default/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('doctor warns when the configured Codex window resolves to the unknown-model default', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-unknown-window-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-unknown-window-project-'));
  const { ANTHROPIC_BASE_URL, CLAUDE_CODE_MAX_CONTEXT_TOKENS, ...environment } = process.env;
  const env = {
    ...environment,
    HOME: home,
    USERPROFILE: home,
    CODEX_GATEWAY_CONTEXT_WINDOW: '200000',
    CODEX_GATEWAY_CLAUDE_BIN: missingClaude(home),
  };
  const isolatedOverrides = { CODEX_GATEWAY_PORT: '18764', CODEX_GATEWAY_WORKER_PORT: '18764' };
  try {
    const result = spawnGatewayProcessSync(process.execPath, [CLI, 'doctor'], {
      cwd,
      env,
      isolatedOverrides,
      encoding: 'utf8',
    });
    assert.match(result.stdout, /gpt-5\.6-sol \| claude-gpt-5\.6-sol \| 920012 \| 200000 \| 200000 \| 167000 \| codex-synthetic-413 \| 880012 \(derived\) \| 2026-09-05/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('doctor policy table includes gateway and native model rows', () => {
  // Native rows resolve from the active config tree's pin cache and overrides.
  // Load the module in a fixture child so a developer's gateway state cannot
  // change this assertion.
  const script = `process.stdout.write(JSON.stringify(require(${JSON.stringify(COMMANDS)}).modelWindowPolicyRows()))`;
  const result = spawnGatewayProcessSync(process.execPath, ['-e', script], {
    env: { MODEL_GATEWAY_CLAUDE_HOME: '' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout);

  assert.equal(rows.some((row) => row.backendId === 'grok-4.5' && row.pickerId === 'claude-grok-4.5'), true);
  assert.equal(rows.some((row) => row.backendId === 'claude-opus-5' && row.sentry === 'none'), true);
  assert.equal(rows.some((row) => row.backendId === 'claude-sonnet-5' && row.sentry === 'none'), true);
  assert.equal(rows.some((row) => row.backendId === 'claude-fable-5-1' && row.sentry === 'none'), true);
  assert.equal(rows.some((row) => row.backendId === 'claude-haiku-4-5' && row.sentry === 'none'), true);
});

test('doctor detects live shim ids that differ from the policy aliases', () => {
  const { expectedShimModelIds } = require(COMMANDS);
  const expectedIds = expectedShimModelIds();
  // Template-only policy rows are never advertised by the shim, so the doctor
  // must not expect them; live Antigravity rows come from its catalog only and
  // must be accepted as matching rather than flagged as extra.
  assert.equal(expectedIds.some((id) => id.includes('geminiDefault')), false);
  const matching = doctorWithStubShim([...expectedIds, 'claude-gemini-3-pro']);
  const staleIds = expectedIds.map((id) => id.replace('[1m]', ''));
  const stale = doctorWithStubShim(staleIds);
  // Rows published without [1m] (Grok since SQ-524) are the same in both sets.
  const longIds = expectedIds.filter((id) => id.endsWith('[1m]'));
  assert.ok(longIds.length > 0);

  assert.equal(matching.status, 0, matching.stderr);
  assert.match(matching.stdout, /live shim model ids: PASS \(match the installed policy\)/);
  assert.equal(stale.status, 1);
  assert.ok(stale.stderr.includes(`missing: ${longIds.join(', ')}; extra: ${longIds.map((id) => id.replace('[1m]', '')).join(', ')}`), stale.stderr);
  assert.match(stale.stderr, /Restart the shim through the normal ensure\/setup path, then restart Claude Code sessions so the picker re-discovers\./);
});

test('env with no scope flag explains project wiring and writes nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-wiring-mode-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-wiring-project-'));
  try {
    const shown = spawnGatewayProcessSync(process.execPath, [CLI, 'env'], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764' },
      encoding: 'utf8',
    });
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /Project wiring is the default/);
    assert.match(shown.stdout, /env --write-project/);
    assert.equal(fs.existsSync(path.join(cwd, '.claude', 'settings.local.json')), false);

    const retired = spawnGatewayProcessSync(process.execPath, [CLI, 'env', '--mode', 'global'], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_GATEWAY_PORT: '18764' },
      encoding: 'utf8',
    });
    assert.equal(retired.status, 2);
    assert.equal(fs.existsSync(path.join(home, '.claude', 'model-gateway', 'wiring.json')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('SessionStart nudges hand off gateway actions to the runnable skill', () => {
  const source = fs.readFileSync(COMMANDS, 'utf8');
  assert.match(source, /Run \/model-gateway:model-gateway, then use its env --write-project command/);
  assert.match(source, /shim is down[\s\S]*No Anthropic fallback was used\./);
  assert.doesNotMatch(source, /claude-code-proxy is missing/, 'SQ-493: no proxy prerequisite is reported');
  assert.doesNotMatch(source, /(?:Run|run):? env --/);
});

test('claude-* passthrough is byte-identical and never subjected to Codex window/error rewriting', async (t) => {
  // The Anthropic path returns a context-overflow-shaped 400. A claude model must
  // see it UNCHANGED (no 413 normalization, no 'prompt is too long' rewrite) and
  // the body forwarded upstream must be the exact bytes the client sent (prompt
  // caching keys on them).
  const overflowBody = JSON.stringify({ error: { message: 'input exceeds the context window of this model' } });
  let forwardedRaw;
  const anthropic = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      forwardedRaw = Buffer.concat(chunks).toString();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(overflowBody);
    });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
      CODEX_GATEWAY_REQUEST_LOG: '0',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForShim(shimPort);

  const sent = JSON.stringify({
    model: 'claude-opus-4-8[1m]',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'huge history' }],
  });
  const response = await request(shimPort, 'POST', '/v1/messages', sent);
  // forwarded bytes untouched (including the [1m] suffix on a real Claude model)
  assert.equal(forwardedRaw, sent);
  // upstream error passed through verbatim: not rewritten to 413 request_too_large
  // and not rewritten to the old 400 'prompt is too long'
  assert.equal(response.status, 400);
  assert.equal(response.body, overflowBody);
});

test('Antigravity SSE sends heartbeat comments while upstream is silent', async (t) => {
  const firstEvent = 'event: message\ndata: {"type":"message_start"}\n\n';
  const secondEvent = 'event: message\ndata: {"type":"message_stop"}\n\n';
  const proxy = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gemini-3-pro' }] }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(firstEvent);
    setTimeout(() => res.end(secondEvent), 75);
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_ANTIGRAVITY_ENDPOINT: `http://127.0.0.1:${proxyPort}`,
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_SSE_HEARTBEAT_S: '0.02',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForShim(shimPort);

  const response = await requestStream(shimPort, JSON.stringify({
    model: 'claude-gemini-3-pro',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'stream' }],
  }));
  assert.equal(response.status, 200);
  assert.equal(response.body.replace(/: ping\n\n/g, ''), firstEvent + secondEvent);
  assert.match(response.body, /: ping\n\n/);
});

test('semver helpers compare numerically, and the proxy version floor is gone (SQ-493)', () => {
  const gw = require(CLI);
  assert.equal(gw.MIN_PROXY_VERSION, undefined);
  const floor = gw.parseSemver('0.1.14');
  // string compare would read '0.1.9' as >= '0.1.14'; numeric must read it as older
  assert.equal(gw.semverLt(gw.parseSemver('0.1.9'), floor), true);
  assert.equal(gw.semverLt(gw.parseSemver('0.1.13'), floor), true);
  assert.equal(gw.semverLt(gw.parseSemver('0.1.14'), floor), false);
  assert.equal(gw.semverLt(gw.parseSemver('0.1.15'), floor), false);
  assert.equal(gw.semverLt(gw.parseSemver('v0.2.0'), floor), false);
  assert.equal(gw.parseSemver('not a version'), null);
});

// SQ-521: Claude Code sizes a gateway row's context from its id alone (200000
// without `[1m]`, compacting about 33k below), so a Copilot seat row whose
// backend window is under 200000 would overflow upstream before Claude Code
// compacted. Such rows are never advertised: they are absent from the shim's
// id list and the doctor window table, and doctor and `copilot-models refresh`
// name them. The 400k row keeps its backend window; SQ-523 dropped its `[1m]`
// alias, so its client window is 200000.
test('SQ-521: Copilot rows under the 200k client window stay out of the advertised ids and the doctor table, and doctor names them', async (t) => {
  const { writeAccountPin } = require(path.join(__dirname, '..', 'lib', 'account-pin.js'));
  const { refreshCopilotModels } = require(path.join(__dirname, '..', 'lib', 'copilot-catalog.js'));
  const { copilotCatalogRoster, gatewayModel } = require(path.join(__dirname, '..', 'lib', 'catalog.js'));
  const { copilotDoctorLine, copilotModelsCommand, modelWindowPolicyRows } = require(COMMANDS);
  const { registerCopilotCacheModels } = require(RUNTIME);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sq521-copilot-window-'));
  t.after(() => {
    registerCopilotCacheModels([]);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const identity = { login: 'window-octo', id: 5210 };
  const githubToken = 'gho_SENTINELsq521windowToken';
  writeAccountPin({
    stateDir,
    provider: 'copilot',
    record: { provider: 'copilot', host: 'github.com', githubLogin: identity.login, githubUserId: identity.id, pinnedAt: '2026-12-16T00:00:00.000Z' },
  });
  fs.mkdirSync(path.join(stateDir, 'copilot'), { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'copilot', 'github-token.json'), JSON.stringify({
    host: 'github.com', githubLogin: identity.login, githubUserId: identity.id, token: githubToken, savedAt: '2026-12-16T00:00:00.000Z',
  }), { mode: 0o600 });

  const row = (id, window) => ({
    id, name: id, vendor: 'test', capabilities: { type: 'chat', limits: { max_context_window_tokens: window, max_output_tokens: 4096 }, supports: { tool_calls: true } },
  });
  const seat = { data: [row('gpt-3.5-turbo', 16384), row('gpt-4o', 128000), row('gpt-5.4', 400000)] };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  // An in-process fake GitHub: nothing reaches github.com or githubcopilot.com.
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const credential = String((init.headers || {}).authorization || '');
    if (target.pathname === '/user') return credential === `token ${githubToken}` ? json(200, identity) : json(401, { message: 'Bad credentials' });
    if (target.pathname === '/copilot_internal/v2/token') {
      return json(200, { token: 'tid=sq521-bearer', expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_in: 1500, endpoints: { api: 'https://api.individual.githubcopilot.test' }, sku: 'monthly_subscriber' });
    }
    if (target.pathname === '/models') return json(200, seat);
    return json(404, { message: 'unexpected' });
  };

  // `copilot-models refresh` caches every row and names the hidden ones.
  const written = [];
  await copilotModelsCommand({
    argv: ['refresh'], stateDir, fetchImpl, write: (line) => written.push(line),
    fail: (message) => { throw new Error(message); }, refreshCatalog: async () => 'catalog: skipped in test',
  });
  assert.match(written[0], /^copilot models: 1 listed for window-octo \(3 in /, written.join('\n'));
  assert.ok(written[0].includes('; 2 hidden (context window under the 200000-token client window): gpt-3.5-turbo (16384), gpt-4o (128000))'), written[0]);

  // The shim advertises only the 400k row, with no [1m] alias (SQ-523).
  const liveIds = copilotCatalogRoster({ stateDir }).ids.map((id) => gatewayModel(id, 'copilot').id);
  assert.deepEqual(liveIds, ['copilot-gpt-5.4']);
  assert.deepEqual(gatewayModel('copilot-gpt-5.4', 'copilot'), {
    id: 'copilot-gpt-5.4', display_name: 'Copilot · gpt-5.4', type: 'model', max_input_tokens: 400000,
  });

  // The doctor window table never shows a Copilot row whose client window
  // exceeds its backend window below the 200k floor.
  const copilotRows = modelWindowPolicyRows(liveIds).filter((policyRow) => policyRow.backend === 'copilot');
  assert.deepEqual(copilotRows.map((policyRow) => [policyRow.backendId, policyRow.pickerId, policyRow.backendWindow]), [
    ['gpt-5.4', 'copilot-gpt-5.4', 400000],
  ]);
  for (const policyRow of copilotRows) {
    assert.ok(policyRow.clientWindow <= policyRow.backendWindow, JSON.stringify(policyRow));
  }

  // doctor's Copilot line counts the listed row and names the hidden ones.
  const line = await copilotDoctorLine({ stateDir, fetchImpl });
  assert.equal(line, 'copilot: window-octo (individual), 1 models; 2 hidden (context window under the 200000-token client window): gpt-3.5-turbo (16384), gpt-4o (128000)');
  assert.equal(line.includes(githubToken) || line.includes('sq521-bearer'), false);
});
// SQ-523: Claude Code gives an id ending in `[1m]` a 1000000-token client
// window and, with no autoCompactWindow cap, compacts about 33k below it.
// Copilot has no synthetic-413 sentry, so a 264k or 400k seat row carrying
// `[1m]` let a session grow past the real window before Claude Code compacted.
// Such rows now keep the plain id and its 200000 client window; a row at 1M
// keeps `[1m]`. Codex rows keep the `> 200000` rule behind their sentry.
test('SQ-523: Copilot seat rows under 1M never advertise a client window above their backend window; the 1M row keeps [1m]', async (t) => {
  const { writeAccountPin } = require(path.join(__dirname, '..', 'lib', 'account-pin.js'));
  const { refreshCopilotModels } = require(path.join(__dirname, '..', 'lib', 'copilot-catalog.js'));
  const { copilotCatalogRoster, gatewayModel } = require(path.join(__dirname, '..', 'lib', 'catalog.js'));
  const { modelWindowPolicyRows } = require(COMMANDS);
  const { CLIENT_LONG_CONTEXT_WINDOW, gatewayClientModelId, registerCopilotCacheModels, resolveGatewayModelPolicy } = require(RUNTIME);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sq523-copilot-window-'));
  t.after(() => {
    registerCopilotCacheModels([]);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  writeAccountPin({
    stateDir,
    provider: 'copilot',
    record: { provider: 'copilot', host: 'github.com', githubLogin: 'window-octo', githubUserId: 5230, pinnedAt: '2026-12-17T00:00:00.000Z' },
  });
  const row = (id, window) => ({
    id, name: id, vendor: 'test', capabilities: { type: 'chat', limits: { max_context_window_tokens: window, max_output_tokens: 4096 }, supports: { tool_calls: true } },
  });
  const seat = { data: [row('claude-fable-5.1', 264000), row('gpt-5.4', 400000), row('gemini-4-hydrogen', 1000000)] };
  const fetchImpl = async (url) => (new URL(url).pathname === '/models'
    ? new Response(JSON.stringify(seat), { status: 200, headers: { 'content-type': 'application/json' } })
    : new Response('{}', { status: 404 }));
  await refreshCopilotModels({
    stateDir, fetchImpl, now: Date.now(),
    session: { bearer: 'tid=sq523-bearer', apiBase: 'https://api.individual.githubcopilot.test', githubLogin: 'window-octo', expiresAt: Date.now() + 3600000 },
  });

  const liveIds = copilotCatalogRoster({ stateDir }).ids.map((id) => gatewayModel(id, 'copilot').id).sort();
  assert.deepEqual(liveIds, ['copilot-claude-fable-5.1', 'copilot-gemini-4-hydrogen[1m]', 'copilot-gpt-5.4']);
  assert.equal(CLIENT_LONG_CONTEXT_WINDOW, 1000000);
  assert.equal(gatewayClientModelId('copilot-claude-fable-5.1'), 'copilot-claude-fable-5.1');
  assert.equal(gatewayClientModelId('copilot-gpt-5.4'), 'copilot-gpt-5.4');
  assert.equal(gatewayClientModelId('copilot-gemini-4-hydrogen'), 'copilot-gemini-4-hydrogen[1m]');
  // A [1m] id the client already saved still routes to the same upstream row.
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-5.4[1m]').backendId, 'gpt-5.4');
  assert.equal(resolveGatewayModelPolicy('copilot-gpt-5.4[1m]').pickerAlias, 'copilot-gpt-5.4');

  // The doctor window table derives the client window from the id the way
  // Claude Code does: 1000000 with [1m], otherwise 200000.
  const rows = Object.fromEntries(modelWindowPolicyRows(liveIds)
    .filter((policyRow) => policyRow.backend === 'copilot')
    .map((policyRow) => [policyRow.backendId, policyRow]));
  assert.deepEqual(Object.keys(rows).sort(), ['claude-fable-5.1', 'gemini-4-hydrogen', 'gpt-5.4']);
  for (const id of ['claude-fable-5.1', 'gpt-5.4']) {
    assert.equal(rows[id].clientWindow, 200000, id);
    assert.ok(rows[id].clientWindow <= rows[id].backendWindow, JSON.stringify(rows[id]));
    // Uncapped, Claude Code compacts about 33k below the client window, which
    // is below the real window.
    assert.ok(rows[id].clientWindow - 33000 < rows[id].backendWindow, JSON.stringify(rows[id]));
  }
  assert.equal(rows['claude-fable-5.1'].backendWindow, 264000);
  assert.equal(rows['gpt-5.4'].backendWindow, 400000);
  assert.deepEqual([rows['gemini-4-hydrogen'].pickerId, rows['gemini-4-hydrogen'].clientWindow, rows['gemini-4-hydrogen'].backendWindow],
    ['copilot-gemini-4-hydrogen[1m]', 1000000, 1000000]);

  // Codex rows are unchanged: their sentry compacts below the backend window,
  // so a 400k cached Codex row still gets [1m].
  assert.equal(gatewayClientModelId('gpt-5.2'), 'claude-gpt-5.2[1m]');
});

// SQ-524: the static Grok row had the SQ-523 arithmetic. A 500k backend with
// no sentry under a [1m] id got a 1M client window, so an uncapped session
// compacted near 967k and overflowed Grok first. It now gets the plain id and
// a 200k client window that compacts below the backend window.
test('the Grok row keeps a client window it cannot overflow', () => {
  const { modelWindowPolicyRows } = require(COMMANDS);
  const { gatewayClientModelId, resolveGatewayModelPolicy, longContextAliasAllowed } = require(RUNTIME);
  assert.equal(gatewayClientModelId('claude-grok-4.5'), 'claude-grok-4.5');
  assert.equal(gatewayClientModelId('claude-grok-4.5[1m]'), 'claude-grok-4.5');
  // The pre-SQ-524 id still resolves to the same backend row.
  assert.equal(resolveGatewayModelPolicy('claude-grok-4.5[1m]').backendId, 'grok-4.5');
  assert.equal(resolveGatewayModelPolicy('claude-grok-4.5[1m]').backend, 'grok');
  assert.equal(longContextAliasAllowed(resolveGatewayModelPolicy('claude-grok-4.5')), false);
  // The rule itself: a sentry-less row needs a 1M backend for [1m]; a Codex row
  // keeps [1m] above 200k because its sentry compacts first.
  assert.equal(longContextAliasAllowed({ sentry: 'none', advertisedWindow: 1000000 }), true);
  assert.equal(longContextAliasAllowed({ sentry: 'none', advertisedWindow: 999999 }), false);
  assert.equal(longContextAliasAllowed({ sentry: 'codex-synthetic-413', advertisedWindow: 400000 }), true);
  assert.equal(longContextAliasAllowed({ sentry: 'codex-synthetic-413', advertisedWindow: 200000 }), false);

  const row = modelWindowPolicyRows().find((policyRow) => policyRow.backendId === 'grok-4.5');
  assert.equal(row.pickerId, 'claude-grok-4.5');
  assert.equal(row.clientWindow, 200000);
  assert.ok(row.clientWindow - 33000 < row.backendWindow, JSON.stringify(row));
});
