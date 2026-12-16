'use strict';

// SQ-63: the gateway's HTTP probes used to end in `catch { return false; }`,
// collapsing a timeout, an ECONNREFUSED and a mid-body reset into one
// indistinguishable `false`. These tests pin that fetchUrl's failures carry
// those discriminations through describeFetchFailure, and the probe-record
// helpers the shim's health patience reads. (SQ-493 removed the claude-code-proxy
// /v1/models probe and its recovery loop these tests also used to cover.)
//
// This file's env must be isolated BEFORE ../lib/commands.js is first required: its
// constants are computed once at module load from CLAUDE_CONFIG_DIR, and readiness
// still touches the real STATE directory. Node's test runner gives each test file its
// own process, so this never reaches a real ~/.claude (see the model-gateway test
// pollution incident in project memory).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-probe-diagnostics-'));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.env.CLAUDE_CONFIG_DIR = path.join(isolatedHome, '.claude');
process.env.CODEX_GATEWAY_PORT = '0';
process.env.CODEX_GATEWAY_WORKER_PORT = '0';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');
const {
  describeFetchFailure, fetchUrl, postJson, probeFailureReason, probeSucceeded,
} = require('../lib/process-supervision.js');

test.after(() => { fs.rmSync(isolatedHome, { recursive: true, force: true }); });

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// A port that is bound but whose listener never answers: the fixture keeps the port
// held for the whole test rather than freeing a number something else could claim.
async function silentListener(t) {
  const held = [];
  const server = net.createServer((socket) => held.push(socket));
  const port = await listen(server);
  t.after(() => new Promise((resolve) => {
    for (const socket of held) socket.destroy();
    server.close(resolve);
  }));
  return port;
}

async function closedPort(t) {
  const server = net.createServer(() => {});
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  t.after(() => {});
  return port;
}

async function fetchFailure(url, options) {
  try {
    await fetchUrl(url, options);
  } catch (error) {
    return error;
  }
  assert.fail(`${url} answered`);
}

test('a refused connection is named, not reported as a bare false', async (t) => {
  const port = await closedPort(t);
  const error = await fetchFailure(`http://127.0.0.1:${port}/healthz`, { timeout: 500 });

  assert.equal(error.code, 'ECONNREFUSED', 'the error code is the discriminator the old catch discarded');
  assert.match(describeFetchFailure(error), /ECONNREFUSED/);
  assert.match(describeFetchFailure(error), /before any response headers/, 'a refused connection never reached the response');
});

test('a timeout is named with the budget it ran out of', async (t) => {
  const port = await silentListener(t);
  const error = await fetchFailure(`http://127.0.0.1:${port}/healthz`, { timeout: 120 });

  assert.equal(error.code, 'ETIMEDOUT', 'a timeout must be machine-distinguishable from a reset or a refusal');
  assert.match(describeFetchFailure(error), /no answer within 120ms/, 'the reason names the budget, so a marginal timeout is visible as one');
  assert.ok(error.elapsedMs >= 100, `the failure reports how long it waited (got ${error.elapsedMs}ms)`);
});

test('a failure after the response headers is told apart from one before them', async (t) => {
  // The headers have to actually reach the client before the socket dies, or this
  // fixture just reproduces the pre-response case the refused test already covers.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '64' });
    res.flushHeaders();
    res.write('{"data":', () => setTimeout(() => res.socket.destroy(), 20));
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const error = await fetchFailure(`http://127.0.0.1:${port}/healthz`, { timeout: 2000 });

  assert.match(
    describeFetchFailure(error),
    /reading the response body/,
    'a 200 whose body never arrived is a different root cause from a connection that was refused',
  );
});

// A reset on a socket that came out of the keep-alive pool is the one failure mode an
// external prober cannot reproduce, so the annotation has to survive into the reason
// text for it to ever be diagnosable from a log file.
test('the failure description reports a reused keep-alive socket', () => {
  const error = Object.assign(new Error('socket hang up'), {
    code: 'ECONNRESET', reusedSocket: true, elapsedMs: 4, phase: 'before any response headers',
  });

  assert.match(describeFetchFailure(error), /ECONNRESET/);
  assert.match(describeFetchFailure(error), /on a reused keep-alive socket/);
  assert.match(describeFetchFailure(error), /after 4ms/);
});

test('probeSucceeded and probeFailureReason read both the detail record and the legacy boolean', () => {
  assert.equal(probeSucceeded(true), true);
  assert.equal(probeSucceeded(false), false);
  assert.equal(probeSucceeded({ ok: true }), true);
  assert.equal(probeSucceeded({ ok: false, reason: 'ECONNREFUSED' }), false, 'a failure record must never read as truthy');
  assert.equal(probeFailureReason({ ok: false, reason: 'ECONNREFUSED' }), 'ECONNREFUSED');
  assert.equal(probeFailureReason(false), null);
});

test('fetchUrl refuses an explicit port 0 rather than falling back to the default port', async () => {
  await assert.rejects(
    fetchUrl('http://127.0.0.1:0/v1/models', { timeout: 500 }),
    (error) => {
      assert.equal(error.code, 'EADDRNOTAVAIL');
      assert.equal(error.unassignedPort, true);
      assert.match(error.message, /no port assigned/);
      assert.equal(error.phase, 'before any response headers', 'the failure is still annotated for probeFailureReason');
      return true;
    },
  );
});

test('postJson refuses an explicit port 0 so a drain request never reaches a stranger', async () => {
  await assert.rejects(
    postJson('http://127.0.0.1:0/drain', { drain: true }, 500),
    (error) => {
      assert.equal(error.code, 'EADDRNOTAVAIL');
      return true;
    },
  );
});

test('a real port still reaches the server it names', async (t) => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"data":[]}');
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  assert.equal((await fetchUrl(`http://127.0.0.1:${port}/v1/models`, { timeout: 2000 })).status, 200, 'the port-0 guard must not reject a legitimate port');
});
