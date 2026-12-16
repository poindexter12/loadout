'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { codexSse, gatewayTestEnvironment, spawnGatewayProcess, spawnGatewayProcessSync, startCodexStub } = require('./support.js');

// getGrokReadiness() calls readGrokAuth(), which wants a `https://auth.x.ai::`
// entry carrying a non-empty `key`; anything less reads as auth-invalid. The
// fixture home already points CODEX_GATEWAY_GROK_HOME at a temp dir that does
// NOT exist, so "auth absent" is simply not calling this.
function seedGrokAuth(environment) {
  const directory = environment.CODEX_GATEWAY_GROK_HOME;
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'auth.json'), JSON.stringify({
    'https://auth.x.ai::openid': { key: 'test-grok-key', expires_at: Date.now() + 3600000 },
  }));
  return environment;
}

const CLI = path.join(__dirname, '..', 'bin', 'model-gateway.js');
const gw = require(CLI);

// SQ-37: a real HTTP test double (the mock Codex/Anthropic proxy, or the mock
// shim below) binds its own ephemeral port directly and reports the OS-assigned
// value from its own listen callback -- no separate reservation, so no gap for
// another process to steal the number.
// SQ-493: a Codex stub (Responses API) recording each translated request body.
// Effort arrives as reasoning.effort; model is the bare Codex id.
function recordingCodex(forwarded) {
  return (req, res, body) => {
    forwarded.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(codexSse({ model: 'gpt-5.6-terra' }));
  };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// 'serve-shim' is the supervisor (lib/commands.js runShim()): it binds
// CODEX_GATEWAY_PORT itself and forks a separate worker child over its own
// internal IPC channel, so a process.send from that worker never reaches this
// test (it is only the supervisor's parent, not the worker's). What IS visible
// here is the supervisor's own real bind, logged with the actual OS-assigned
// port (`main.address().port`, never the literal '0' the env passed in) as
// `model-gateway shim supervisor listening on 127.0.0.1:<port>` -- the same
// stdout text support.js's startGateway() already parses. Reading it here
// replaces the old bind/close/reuse freePort() reservation, which raced
// against whatever else on the machine grabbed the freed port before the
// supervisor itself got to bind it -- the CI flake this ticket retires.
function waitForListeningPort(child) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`model-gateway did not report a listening port: ${buffered}`)), 5000);
    let buffered = '';
    const onData = (chunk) => {
      buffered += chunk;
      const match = buffered.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      child.stdout.off('data', onData);
      resolve(Number(match[1]));
    };
    child.stdout.on('data', onData);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      reject(new Error(`model-gateway exited before reporting a listening port (${code ?? signal}): ${buffered}`));
    });
  });
}

function request(port, pathname, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: body ? 'POST' : 'GET',
      path: pathname,
      headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function waitForHealthz(port) {
  const deadline = Date.now() + 5000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await request(port, '/healthz');
      if (response.status === 200) return;
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw lastError || new Error('shim did not become healthy');
}

test('dispatch model stays routable when omitted from the default model listing', async (t) => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-dispatch-'));
  const routeLog = path.join(logDir, 'routes.jsonl');
  const forwarded = [];
  const codex = await startCodexStub(t, recordingCodex(forwarded));

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_CODEX_ENDPOINT: codex.url,
      CODEX_GATEWAY_REQUEST_LOG_PATH: routeLog,
      CODEX_GATEWAY_SENTRY: '0',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForHealthz(shimPort);

  const models = JSON.parse((await request(shimPort, '/v1/models')).body).data;
  assert.ok(models.every((model) => model.id !== 'claude-codex-auto'));

  const v2Response = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-codex-auto',
    messages: [{ role: 'user', content: '[sidequest-route model=gpt-5.6-terra effort=xhigh] dispatch ticket' }],
    output_config: { preserve: true },
  }));
  assert.equal(v2Response.status, 200);
  assert.equal(forwarded[0].model, 'gpt-5.6-terra');
  assert.equal(forwarded[0].reasoning.effort, 'xhigh');
  assert.equal(JSON.parse(v2Response.body).model, 'claude-codex-auto');

  const v1Response = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-codex-auto',
    messages: [{ role: 'user', content: '[sidequest-route model=gpt-5.6-terra] legacy briefing' }],
  }));
  assert.equal(v1Response.status, 200);
  assert.equal(forwarded[1].model, 'gpt-5.6-terra');
  assert.equal(forwarded[1].reasoning?.effort, undefined, 'no effort invented');

  const invalidEffortResponse = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-codex-auto',
    messages: [{ role: 'user', content: '[sidequest-route model=gpt-5.6-terra effort=high] valid [sidequest-route model=gpt-5.6-sol effort=invalid] ignored' }],
  }));
  assert.equal(invalidEffortResponse.status, 200);
  assert.equal(forwarded[2].model, 'gpt-5.6-terra');
  assert.equal(forwarded[2].reasoning.effort, 'high');

  const routes = fs.readFileSync(routeLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual({ backend: routes[0].backend, model: routes[0].model, via: routes[0].via, effort: routes[0].effort }, {
    backend: 'codex', model: 'gpt-5.6-terra', via: 'dispatch', effort: 'xhigh',
  });
});

// SQ-299: a request for a real published codex id is a dispatch in its own
// right. Effort rides `output_config.effort` on the body (the shape the grok
// direct route already honours), so a relay serving Sidequest executors no
// longer has to implement the private marker grammar. The marker keeps working
// and keeps winning on effort while Sidequest still emits it.
test('a directly-requested published codex id dispatches on output_config.effort with no route marker', async (t) => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-id-direct-'));
  const routeLog = path.join(logDir, 'routes.jsonl');
  const forwarded = [];
  const codex = await startCodexStub(t, recordingCodex(forwarded));
  t.after(() => fs.rmSync(logDir, { recursive: true, force: true }));

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_CODEX_ENDPOINT: codex.url,
      CODEX_GATEWAY_REQUEST_LOG_PATH: routeLog,
      CODEX_GATEWAY_SENTRY: '0',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForHealthz(shimPort);

  // 1. The published id verbatim, [1m] included, carrying effort on the body and
  // no marker anywhere. This is the carriage SQ-298 settled on.
  const bodyEffort = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-terra[1m]',
    messages: [{ role: 'user', content: 'work the ticket' }],
    output_config: { preserve: true, effort: 'high' },
  }));
  assert.equal(bodyEffort.status, 200);
  assert.equal(forwarded[0].model, 'gpt-5.6-terra');
  assert.equal(forwarded[0].reasoning.effort, 'high');

  // 2. Effort above the upstream ladder is forwarded verbatim, exactly as the
  // marker path forwards it. Nothing in this repo models a codex accepted set,
  // so the two carriages must not disagree (see the SQ-299 handback note).
  const xhigh = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-terra',
    messages: [{ role: 'user', content: 'work the ticket' }],
    output_config: { effort: 'xhigh' },
  }));
  assert.equal(xhigh.status, 200);
  assert.equal(forwarded[1].reasoning.effort, 'xhigh');

  // 3. Absent effort means "upstream default", not an error, and nothing is
  // invented onto the body.
  const noEffort = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-terra[1m]',
    messages: [{ role: 'user', content: 'work the ticket' }],
  }));
  assert.equal(noEffort.status, 200);
  assert.equal(forwarded[2].model, 'gpt-5.6-terra');
  assert.equal(forwarded[2].reasoning?.effort, undefined, 'nothing invented onto the body');

  // 4. Both carriages present and disagreeing: the marker wins, so a
  // mixed-version Sidequest/model-gateway pair cannot change effort silently.
  // The marker carries the STRIPPED id while the request carries the published
  // one, which is why the two strings differ here.
  const bothCarriages = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-terra[1m]',
    messages: [{ role: 'user', content: '[sidequest-route model=gpt-5.6-terra effort=low] work the ticket' }],
    output_config: { effort: 'high' },
  }));
  assert.equal(bothCarriages.status, 200);
  assert.equal(forwarded[3].model, 'gpt-5.6-terra');
  assert.equal(forwarded[3].reasoning.effort, 'low');

  // 5. A marker for a different model never overrides the requested id's own
  // effort — the id, not the marker, picks the model on this path.
  const foreignMarker = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-terra[1m]',
    messages: [{ role: 'user', content: '[sidequest-route model=gpt-5.6-sol effort=low] work the ticket' }],
    output_config: { effort: 'high' },
  }));
  assert.equal(foreignMarker.status, 200);
  assert.equal(forwarded[4].model, 'gpt-5.6-terra');
  assert.equal(forwarded[4].reasoning.effort, 'high');

  // 6. Marker trouble that 400s the virtual `auto` id must never 400 a real id:
  // duplicate markers, and a marker echoed only through a tool_result block.
  const duplicateMarkers = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-terra[1m]',
    messages: [{ role: 'user', content: '[sidequest-route model=gpt-5.6-terra effort=low] [sidequest-route model=gpt-5.6-terra effort=low] work' }],
    output_config: { effort: 'high' },
  }));
  assert.equal(duplicateMarkers.status, 200);
  assert.equal(forwarded[5].reasoning.effort, 'high');

  const toolResultMarker = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-gpt-5.6-terra[1m]',
    messages: [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: 'leftover diff: [sidequest-route model=gpt-5.6-terra effort=low]' },
    ] }],
    output_config: { effort: 'high' },
  }));
  assert.equal(toolResultMarker.status, 200);
  assert.equal(forwarded[6].reasoning.effort, 'high');

  const routes = fs.readFileSync(routeLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    routes.map(({ backend, model, via, effort, markersLength }) => ({ backend, model, via, effort, markersLength })),
    [
      // An unmarked published id is an ordinary direct row (this log omits `via`
      // and `markersLength` entirely for it), never a dispatch row it cannot prove.
      { backend: 'codex', model: 'gpt-5.6-terra', via: undefined, effort: 'high', markersLength: undefined },
      { backend: 'codex', model: 'gpt-5.6-terra', via: undefined, effort: 'xhigh', markersLength: undefined },
      { backend: 'codex', model: 'gpt-5.6-terra', via: undefined, effort: undefined, markersLength: undefined },
      // a resolved marker alongside the published id stays an attributable dispatch row
      { backend: 'codex', model: 'gpt-5.6-terra', via: 'dispatch', effort: 'low', markersLength: 1 },
      { backend: 'codex', model: 'gpt-5.6-terra', via: undefined, effort: 'high', markersLength: 1 },
      { backend: 'codex', model: 'gpt-5.6-terra', via: undefined, effort: 'high', markersLength: 2 },
      { backend: 'codex', model: 'gpt-5.6-terra', via: undefined, effort: 'high', markersLength: 0 },
    ],
  );
});

test('dispatch model is listed with the explicit rollback flag and stays routable', async (t) => {
  const forwarded = [];
  const codex = await startCodexStub(t, recordingCodex(forwarded));

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_CODEX_ENDPOINT: codex.url,
      CODEX_GATEWAY_LIST_DISPATCH_MODEL: '1',
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_SENTRY: '0',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForHealthz(shimPort);

  const models = JSON.parse((await request(shimPort, '/v1/models')).body).data;
  assert.ok(models.some((model) => model.id === 'claude-codex-auto' && model.display_name === 'Sidequest Dispatch (Codex)'));

  const response = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-codex-auto',
    messages: [{ role: 'user', content: '[sidequest-route model=gpt-5.6-terra effort=medium] dispatch ticket' }],
  }));
  assert.equal(response.status, 200);
  assert.equal(forwarded[0].model, 'gpt-5.6-terra');
  assert.equal(forwarded[0].reasoning.effort, 'medium');
});

test('dispatch model rejects missing and malformed route markers', async (t) => {
  // No Codex request is ever sent on this test's rejection path, so the
  // endpoint stays at the closed environment default.
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_SENTRY: '0',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForHealthz(shimPort);

  const retiredMarker = `[${['switch', 'board-route'].join('')} model=gpt-5.6-terra]`;
  for (const content of [
    'no route marker',
    '[sidequest-route model=GPT-5.6-terra]',
    retiredMarker,
    '[sidequest-route model=gpt-5.6-terra] [sidequest-route model=gpt-5.6-terra]',
  ]) {
    const response = await request(shimPort, '/v1/messages', JSON.stringify({
      model: 'claude-codex-auto', messages: [{ role: 'user', content }],
    }));
    assert.equal(response.status, 400);
    assert.deepEqual(JSON.parse(response.body), {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'model-gateway: dispatch model requires exactly one [sidequest-route model=...] marker in the conversation; redispatch the ticket',
      },
    });
  }
});

test('dispatchRouteFromMessages scans only user-authored text blocks', () => {
  // Canonical marker in a plain-string user message resolves.
  assert.deepEqual(
    gw.dispatchRouteFromMessages([
      { role: 'user', content: '[sidequest-route model=gpt-5.6-terra effort=high] work the ticket' },
    ]),
    { model: 'gpt-5.6-terra', effort: 'high' },
  );

  // Briefing marker in a type:"text" block resolves.
  assert.deepEqual(
    gw.dispatchRouteFromMessages([
      { role: 'user', content: [{ type: 'text', text: '[sidequest-route model=gpt-5.6-sol]' }] },
    ]),
    { model: 'gpt-5.6-sol', effort: null },
  );

  // A LATER valid marker inside a tool_result block is ignored — briefing wins.
  assert.deepEqual(
    gw.dispatchRouteFromMessages([
      { role: 'user', content: '[sidequest-route model=gpt-5.6-terra] briefing' },
      { role: 'assistant', content: [{ type: 'text', text: 'reading the diff' }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'echoed [sidequest-route model=codex-gpt-5-6-terra] fixture' },
      ] },
    ]),
    { model: 'gpt-5.6-terra', effort: null },
  );

  // A tool_result whose content is a nested block array is also skipped whole.
  assert.deepEqual(
    gw.dispatchRouteFromMessages([
      { role: 'user', content: '[sidequest-route model=gpt-5.6-terra] briefing' },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: '[sidequest-route model=codex-gpt-5-6-luna]' }] },
      ] },
    ]),
    { model: 'gpt-5.6-terra', effort: null },
  );

  // A valid marker in assistant message text never counts.
  assert.equal(
    gw.dispatchRouteFromMessages([
      { role: 'assistant', content: [{ type: 'text', text: '[sidequest-route model=gpt-5.6-sol]' }] },
      { role: 'assistant', content: '[sidequest-route model=gpt-5.6-luna]' },
    ]),
    null,
  );

  // No qualifying marker anywhere (only tool_result / assistant) → null.
  assert.equal(
    gw.dispatchRouteFromMessages([
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't3', content: '[sidequest-route model=codex-gpt-5-6-terra]' },
      ] },
      { role: 'assistant', content: '[sidequest-route model=gpt-5.6-sol]' },
    ]),
    null,
  );

  // Any duplicate or conflicting qualifying marker is rejected.
  for (const messages of [
    [{ role: 'user', content: '[sidequest-route model=gpt-5.6-sol effort=low] [sidequest-route model=gpt-5.6-sol effort=low]' }],
    [
      { role: 'user', content: '[sidequest-route model=gpt-5.6-sol effort=low]' },
      { role: 'user', content: [{ type: 'text', text: '[sidequest-route model=gpt-5.6-terra effort=xhigh]' }] },
    ],
  ]) {
    assert.equal(gw.dispatchRouteFromMessages(messages), null);
  }
});

test('dispatch route ignores markers echoed through tool_result blocks end-to-end', async (t) => {
  const forwarded = [];
  const codex = await startCodexStub(t, recordingCodex(forwarded));

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_CODEX_ENDPOINT: codex.url,
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_SENTRY: '0',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForHealthz(shimPort);

  // Briefing marker wins even though a later tool_result echoes a competing
  // (invalid-upstream) marker — the SQ-375 self-hijack scenario.
  const hijackAttempt = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-codex-auto',
    messages: [
      { role: 'user', content: '[sidequest-route model=gpt-5.6-terra effort=high] work the ticket' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok, reading the diff' }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'leftover diff: [sidequest-route model=codex-gpt-5-6-terra]' },
      ] },
    ],
  }));
  assert.equal(hijackAttempt.status, 200);
  assert.equal(forwarded[0].model, 'gpt-5.6-terra');
  assert.equal(forwarded[0].reasoning.effort, 'high');

  // A marker present ONLY in a tool_result → no qualifying route → 400 redispatch.
  const toolResultOnly = await request(shimPort, '/v1/messages', JSON.stringify({
    model: 'claude-codex-auto',
    messages: [
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't2', content: '[sidequest-route model=gpt-5.6-terra]' },
      ] },
    ],
  }));
  assert.equal(toolResultOnly.status, 400);
  assert.deepEqual(JSON.parse(toolResultOnly.body), {
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: 'model-gateway: dispatch model requires exactly one [sidequest-route model=...] marker in the conversation; redispatch the ticket',
    },
  });
  assert.equal(forwarded.length, 1);
});

test('buildCatalog publishes the v4 provider-generic model contract', () => {
  const readiness = {
    codex: { ready: true, state: 'ready', message: 'Codex is ready.' },
    grok: { ready: false, state: 'auth-missing', message: 'Grok CLI auth is missing. Run `grok` and log in again.' },
  };
  const catalog = gw.buildCatalog([
    'claude-codex-auto',
    'claude-gpt-5.6-sol',
    'claude-gpt-5.6-terra',
    'claude-gpt-5.6-luna',
    'claude-gpt-5.6-sol-fast',
    'claude-gpt-5.6-terra-fast',
    'claude-gpt-5.6-luna-fast',
    'claude-grok-4.5',
    'claude-grok-build',
  ], readiness);
  assert.equal(catalog.schemaVersion, 4);
  assert.equal(catalog.source, 'model-gateway');
  assert.equal(catalog.writtenBy, JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version);
  assert.deepEqual(catalog.providers, readiness);
  assert.deepEqual(catalog.codexReadiness, catalog.providers.codex);
  assert.deepEqual(catalog.models, [
    {
      slug: 'codex-gpt-5-6-sol',
      id: 'claude-gpt-5.6-sol[1m]',
      label: 'GPT-5.6 Sol',
      provider: 'codex',
    },
    {
      slug: 'codex-gpt-5-6-terra',
      id: 'claude-gpt-5.6-terra[1m]',
      label: 'GPT-5.6 Terra',
      provider: 'codex',
    },
    {
      slug: 'codex-gpt-5-6-luna',
      id: 'claude-gpt-5.6-luna[1m]',
      label: 'GPT-5.6 Luna',
      provider: 'codex',
    },
    {
      slug: 'codex-gpt-5-6-sol-fast',
      id: 'claude-gpt-5.6-sol-fast[1m]',
      label: 'GPT-5.6 Sol Fast',
      provider: 'codex',
    },
    {
      slug: 'codex-gpt-5-6-terra-fast',
      id: 'claude-gpt-5.6-terra-fast[1m]',
      label: 'GPT-5.6 Terra Fast',
      provider: 'codex',
    },
    {
      slug: 'codex-gpt-5-6-luna-fast',
      id: 'claude-gpt-5.6-luna-fast[1m]',
      label: 'GPT-5.6 Luna Fast',
      provider: 'codex',
    },
    {
      slug: 'grok-4-5',
      id: 'claude-grok-4.5[1m]',
      label: 'Grok 4.5',
      provider: 'grok',
    },
    {
      slug: 'grok-build',
      id: 'claude-grok-build',
      label: 'Grok build',
      provider: 'grok',
    },
  ]);
});

// SQ-18: commands.js and request-worker.js each carried a private copy of the
// catalog builder, and only the worker's copy had ever learned about
// Antigravity. The CLI copy had no GEMINI_PREFIX branch at all, so every gemini
// id the shim advertised was dropped from catalog.json without a trace, and no
// test noticed because nothing exercised a gemini id through this path. Both
// files now share catalog.js, so the CLI reports the backend it has been
// serving all along — this test is the coverage that was missing.
test('buildCatalog publishes Antigravity rows and readiness the CLI copy used to drop', () => {
  const catalog = gw.buildCatalog(['claude-gpt-5.6-sol', 'claude-gemini-3-pro']);
  assert.deepEqual(catalog.models, [
    {
      slug: 'codex-gpt-5-6-sol',
      id: 'claude-gpt-5.6-sol[1m]',
      label: 'GPT-5.6 Sol',
      provider: 'codex',
    },
    {
      slug: 'antigravity-gemini-3-pro',
      id: 'claude-gemini-3-pro',
      label: 'Gemini 3-pro (Antigravity)',
      provider: 'antigravity',
    },
  ]);
  // Antigravity authenticates per-request against the added Google account, so
  // it has no local credential to probe and must NOT fall through to the
  // generic "unavailable" readiness the CLI copy used to return.
  assert.deepEqual(catalog.providers.antigravity, {
    ready: true,
    state: 'ready',
    message: 'Antigravity proxy readiness is checked per-request; run it with an added Google account.',
  });
});

// Supplied readiness still wins over the built-in Antigravity default, the same
// way it does for codex and grok.
test('buildCatalog lets supplied readiness override the Antigravity default', () => {
  const antigravity = { ready: false, state: 'auth-missing', message: 'Add a Google account to the Antigravity proxy.' };
  const catalog = gw.buildCatalog(['claude-gemini-3-pro'], { antigravity });
  assert.deepEqual(catalog.providers, { antigravity });
});

test('writeCatalogFile preserves missing models from a same-schema subset write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-subset-write-'));
  const file = path.join(dir, 'catalog.json');
  try {
    const existing = gw.buildCatalog([
      'claude-gpt-5.6-terra',
      'claude-gpt-5.6-sol',
    ]);
    const subset = gw.buildCatalog(['claude-gpt-5.6-terra']);
    fs.writeFileSync(file, JSON.stringify(existing));

    const written = gw.writeCatalogFile(file, subset);

    assert.deepEqual(written.models.map((model) => model.id), [
      'claude-gpt-5.6-terra[1m]',
      'claude-gpt-5.6-sol[1m]',
    ]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), written);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeCatalogFile preserves provider readiness for subset-retained models', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-provider-subset-write-'));
  const file = path.join(dir, 'catalog.json');
  const readiness = {
    codex: { ready: true, state: 'ready', message: 'Codex is ready.' },
    grok: { ready: false, state: 'auth-missing', message: 'Grok CLI auth is missing.' },
  };
  try {
    const existing = gw.buildCatalog(['claude-gpt-5.6-terra', 'claude-grok-4.5'], readiness);
    const subset = gw.buildCatalog(['claude-gpt-5.6-terra'], readiness);
    fs.writeFileSync(file, JSON.stringify(existing));

    const written = gw.writeCatalogFile(file, subset);

    assert.deepEqual(written.models.map((model) => model.id), ['claude-gpt-5.6-terra[1m]', 'claude-grok-4.5[1m]']);
    assert.deepEqual(written.providers, readiness);
    assert.deepEqual(written.codexReadiness, written.providers.codex);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeCatalogFile replaces a catalog when the fetched set contains a new model', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-superset-write-'));
  const file = path.join(dir, 'catalog.json');
  try {
    fs.writeFileSync(file, JSON.stringify(gw.buildCatalog(['claude-gpt-5.6-terra'])));
    const replacement = gw.buildCatalog([
      'claude-gpt-5.6-terra',
      'claude-gpt-5.6-sol',
    ]);

    const written = gw.writeCatalogFile(file, replacement);

    assert.deepEqual(written, replacement);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), replacement);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQ-244: catalog --refresh waits for a busy shim health check and rewrites the catalog', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-slow-health-'));
  const state = path.join(home, '.claude', 'model-gateway');
  fs.mkdirSync(state, { recursive: true });
  const existingCatalog = gw.buildCatalog(['claude-gpt-5.6-terra']);
  fs.writeFileSync(path.join(state, 'catalog.json'), JSON.stringify(existingCatalog));

  const shim = http.createServer((request, response) => {
    const delay = request.url === '/healthz' ? 1200 : 0;
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(request.url === '/healthz' ? '{"ok":true}' : '{"data":[{"id":"claude-gpt-5.6-terra"}]}');
    }, delay);
  });
  const port = await listen(shim);
  t.after(() => {
    shim.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const result = await new Promise((resolve) => {
    const child = spawnGatewayProcess(t, process.execPath, [CLI, 'catalog', '--refresh', '--json'], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_GATEWAY_PORT: String(port),
        CODEX_GATEWAY_WORKER_PORT: String(port),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(JSON.parse(result.stdout).updatedAt, existingCatalog.updatedAt, 'the slow health check must still lead to a catalog rewrite');
});

// Runs `catalog --refresh --json` against a stub shim that answers /healthz
// and lists no models, for a home whose catalog.json holds `existing`.
async function refreshAgainstEmptyShim(t, existing) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-empty-refresh-'));
  const state = path.join(home, '.claude', 'model-gateway');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'catalog.json'), JSON.stringify(existing));

  const shim = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    // Reports this home's state dir, so readiness treats it as this tree's own shim.
    response.end(request.url === '/healthz' ? JSON.stringify({ ok: true, stateDir: state, version: gw.PLUGIN_VERSION }) : '{"data":[]}');
  });
  const port = await listen(shim);
  t.after(() => {
    shim.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const result = await new Promise((resolve) => {
    const child = spawnGatewayProcess(t, process.execPath, [CLI, 'catalog', '--refresh', '--json'], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_GATEWAY_PORT: String(port),
        CODEX_GATEWAY_WORKER_PORT: String(port),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  return { ...result, catalogPath: path.join(state, 'catalog.json') };
}

test('SQ-244: catalog --refresh fails when the shim cannot write a catalog', async (t) => {
  const newer = { ...gw.buildCatalog(['claude-gpt-5.6-terra']), schemaVersion: 999 };
  const result = await refreshAgainstEmptyShim(t, newer);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /catalog refresh failed: refusing to overwrite catalog schema 999/);
});

// SQ-493: with the proxy gone there is no proxy roster to wait for. A shim
// listing no models still refreshes the catalog, and providers.codex says why
// Codex is absent (here: no pinned account), instead of failing the refresh.
test('catalog --refresh with no shim models records why Codex is absent', async (t) => {
  const result = await refreshAgainstEmptyShim(t, gw.buildCatalog(['claude-gpt-5.6-terra']));

  assert.equal(result.status, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  assert.equal(printed.providers.codex.ready, false);
  assert.equal(printed.providers.codex.state, 'unpinned');
  assert.deepEqual(JSON.parse(fs.readFileSync(result.catalogPath, 'utf8')).providers.codex, printed.providers.codex);
});

test('SQ-2208: catalog --refresh --json keeps stdout parseable while it logs a preserved subset', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-json-stdout-'));
  const state = path.join(home, '.claude', 'model-gateway');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'catalog.json'), JSON.stringify(gw.buildCatalog([
    'claude-gpt-5.6-terra',
    'claude-gpt-5.6-sol',
  ])));

  const shim = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(request.url === '/healthz' ? '{"ok":true}' : '{"data":[{"id":"claude-gpt-5.6-terra"}]}');
  });
  const port = await listen(shim);
  t.after(() => {
    shim.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  // Not spawnSync: this fake shim answers from the test's own event loop, which a synchronous child blocks.
  const result = await new Promise((resolve) => {
    const child = spawnGatewayProcess(t, process.execPath, [CLI, 'catalog', '--refresh', '--json'], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_GATEWAY_PORT: String(port),
        CODEX_GATEWAY_WORKER_PORT: String(port),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /catalog: preserved claude-gpt-5\.6-sol\[1m\] from a subset write/);
  assert.deepEqual(
    JSON.parse(result.stdout).models.map((model) => model.id),
    ['claude-gpt-5.6-terra[1m]', 'claude-gpt-5.6-sol[1m]'],
    'a --json invocation is a machine contract, so a human diagnostic belongs on stderr',
  );
});

test('doctor prints the catalog writer version', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-doctor-'));
  try {
    const state = path.join(home, '.claude', 'model-gateway');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'catalog.json'), JSON.stringify({
      schemaVersion: 4,
      source: 'model-gateway',
      writtenBy: '0.30.0',
      models: [],
    }));

    const result = spawnGatewayProcessSync(process.execPath, [CLI, 'doctor'], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
    });

    assert.match(result.stdout, /catalog: 0 models at .+ \(writtenBy: 0\.30\.0\)/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('writeCatalogFile refuses to replace a future schema', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-write-guard-'));
  const file = path.join(dir, 'catalog.json');
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 5, models: [] }));
  assert.throws(
    () => gw.writeCatalogFile(file, gw.buildCatalog(['claude-gpt-5.6-terra'])),
    /refusing to overwrite catalog schema 5.*supports schema 4.*upgrade required/,
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { schemaVersion: 5, models: [] });
});

// SQ-1004: the advertised ids lost their backend segment, so `claude-` is no
// longer a route discriminator — the whole Anthropic catalog shares it.
test('codexBaseFromId claims only gateway ids', () => {
  assert.equal(gw.codexBaseFromId('claude-gpt-5.6-sol'), 'gpt-5.6-sol');
  assert.equal(gw.codexBaseFromId('claude-gpt-5.6-sol[1m]'), 'gpt-5.6-sol');
  assert.equal(gw.codexBaseFromId('claude-codex-gpt-5.6-sol'), 'gpt-5.6-sol');
  assert.equal(gw.codexBaseFromId('claude-codex-auto'), 'auto');
  for (const passthrough of ['claude-opus-5', 'claude-opus-5[1m]', 'claude-sonnet-4-5', 'claude-fable-5', 'claude-haiku-4-5', 'claude-grok-4.5', 'claude-', 'gpt-5.6-sol', null]) {
    assert.equal(gw.codexBaseFromId(passthrough), null, `${passthrough} must not be claimed by the Codex route`);
  }
  assert.equal(gw.isGatewayModelId('claude-grok-4.5'), true);
  assert.equal(gw.isGatewayModelId('claude-opus-5'), false);
});

test('the shim keeps Claude ids on the Anthropic path and claims both id forms for Codex', async (t) => {
  const toCodex = [];
  const toAnthropic = [];
  const codex = await startCodexStub(t, (req, res, body) => {
    toCodex.push(JSON.parse(body).model);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(codexSse({ model: 'gpt-5.6-luna' }));
  });

  const anthropic = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      toAnthropic.push(JSON.parse(Buffer.concat(chunks).toString()).model);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ type: 'message', model: 'claude-opus-5', content: [] }));
    });
  });
  const anthropicPort = await listen(anthropic);
  t.after(() => anthropic.close());

  // SQ-19 gates the Grok rows on CLI auth, and the fixture home has none, so
  // the Grok assertion below only holds once auth is seeded. Seeding keeps this
  // test's subject (which ids the shim claims) unchanged rather than quietly
  // narrowing it to Codex.
  const environment = seedGrokAuth(gatewayTestEnvironment(t, {
    ...process.env,
    CODEX_GATEWAY_PORT: '0',
    CODEX_GATEWAY_CODEX_ENDPOINT: codex.url,
    CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
    CODEX_GATEWAY_REQUEST_LOG: '0',
    CODEX_GATEWAY_SENTRY: '0',
  }));
  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: environment,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  const shimPort = await waitForListeningPort(child);
  await waitForHealthz(shimPort);

  const models = JSON.parse((await request(shimPort, '/v1/models')).body).data.map(({ id }) => id);
  assert.ok(models.includes('claude-gpt-5.6-luna[1m]'), `advertised: ${models.join(', ')}`);
  assert.ok(models.includes('claude-grok-4.5[1m]'), `advertised: ${models.join(', ')}`);
  assert.ok(models.every((id) => id.startsWith('claude-')), 'discovery drops ids that do not start with claude');

  for (const model of ['claude-gpt-5.6-luna', 'claude-codex-gpt-5.6-luna', 'claude-opus-5[1m]', 'claude-sonnet-4-5', 'claude-haiku-4-5']) {
    const response = await request(shimPort, '/v1/messages', JSON.stringify({ model, max_tokens: 1, messages: [] }));
    assert.equal(response.status, 200, `${model} returned ${response.status}`);
  }

  assert.deepEqual(toCodex, ['gpt-5.6-luna', 'gpt-5.6-luna']);
  assert.deepEqual(toAnthropic, ['claude-opus-5[1m]', 'claude-sonnet-4-5', 'claude-haiku-4-5']);
});

// SQ-17 made the boot catalog carry the Grok defaults so the picker did not
// lose claude-grok-*[1m] for the first seconds after a restart. SQ-19 then
// gated those rows on Grok CLI auth, because without it every request for them
// dies at readGrokAuth and the picker shows a permanently dead row. The SQ-17
// assertion therefore became conditional rather than absolute: Grok is still
// advertised from the boot catalog, but only when auth is present.
//
// The matrix below is the real invariant. The boot window and the post-refresh
// steady state must reach the SAME verdict under the same readiness: if they
// disagreed, the SQ-17 race would return inverted — Grok visible for a few
// seconds after a restart and then vanishing (or the reverse).
for (const { name, seedAuth, advertised } of [
  { name: 'advertises Grok when the Grok CLI is signed in', seedAuth: true, advertised: true },
  { name: 'withholds Grok when the Grok CLI has no auth', seedAuth: false, advertised: false },
]) {
  test(`the boot catalog ${name} before the first model refresh lands`, async (t) => {
    // An Antigravity endpoint that accepts and never answers keeps
    // refreshModels() in flight for its full timeout (its live catalog is the
    // one thing the refresh awaits), so /v1/models here can only be served from
    // the boot catalog — the only window in which that catalog is observable.
    const sockets = new Set();
    const antigravity = http.createServer(() => { /* never responds */ });
    antigravity.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    const antigravityPort = await listen(antigravity);
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      antigravity.close();
    });

    const environment = gatewayTestEnvironment(t, {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_ANTIGRAVITY_ENDPOINT: `http://127.0.0.1:${antigravityPort}`,
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_SENTRY: '0',
    });
    if (seedAuth) seedGrokAuth(environment);

    const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
      env: environment,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(() => child.kill());
    const shimPort = await waitForListeningPort(child);
    await waitForHealthz(shimPort);

    const models = JSON.parse((await request(shimPort, '/v1/models')).body).data.map(({ id }) => id);
    assert.equal(models.includes('claude-grok-4.5[1m]'), advertised, `advertised: ${models.join(', ')}`);
    // The pinned account's Codex rows are in the boot catalog from the start
    // (SQ-493: there is no static Codex default any more), so their presence
    // proves this is the boot catalog and not an empty or half-built list.
    assert.ok(models.includes('claude-gpt-6.3-astra[1m]'), `advertised: ${models.join(', ')}`);
    assert.equal(models.some((id) => id.startsWith('claude-gemini-')), false, 'the refresh has not landed');
    assert.ok(models.every((id) => id.startsWith('claude-')), 'boot catalog advertises a non-claude id');
  });

  test(`the refreshed catalog ${name}`, async (t) => {
    // Antigravity's live catalog is only read by refreshModels(), never the
    // boot catalog, so its row appearing is how the assertions below can tell a
    // landed refresh from the boot catalog without racing a timer.
    const antigravity = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'gemini-3-pro' }] }));
    });
    const antigravityPort = await listen(antigravity);
    t.after(() => antigravity.close());

    const environment = gatewayTestEnvironment(t, {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_ANTIGRAVITY_ENDPOINT: `http://127.0.0.1:${antigravityPort}`,
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_SENTRY: '0',
    });
    if (seedAuth) seedGrokAuth(environment);

    const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
      env: environment,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(() => child.kill());
    const shimPort = await waitForListeningPort(child);
    await waitForHealthz(shimPort);

    let models = [];
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      models = JSON.parse((await request(shimPort, '/v1/models')).body).data.map(({ id }) => id);
      if (models.some((id) => id.startsWith('claude-gemini-3-pro'))) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(models.some((id) => id.startsWith('claude-gemini-3-pro')), `refresh never landed; advertised: ${models.join(', ')}`);
    assert.ok(models.includes('claude-gpt-6.3-astra[1m]'), `advertised: ${models.join(', ')}`);
    assert.equal(models.includes('claude-grok-4.5[1m]'), advertised, `advertised: ${models.join(', ')}`);
  });
}
