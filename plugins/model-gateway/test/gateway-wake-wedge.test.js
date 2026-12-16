'use strict';

// SQ-239: the post-sleep /healthz wedge. The shim stayed bound to its port while
// /healthz stopped answering. Three causes:
//   1. the worker's /healthz spawnSync'd `claude-code-proxy codex auth status`
//      (Keychain-backed), blocking the worker's whole event loop per probe --
//      gone with claude-code-proxy (SQ-493): readiness reads the pinned Codex
//      login from disk;
//   2. probes rode pooled keep-alive sockets that were dead or about to be retired;
//   3. the supervisor relayed /healthz to its worker with no deadline.
// 2 and 3 are covered here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { gatewayTestEnvironment, startGateway } = require('./support.js');
const { createWakeDetector, dropPooledSockets, fetchUrl } = require('../lib/process-supervision.js');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function timedRequest(port, method, pathname, { timeout = 20000 } = {}) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), ms: Date.now() - startedAt }));
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`${method} ${pathname} did not answer within ${timeout}ms`)));
    req.once('error', reject);
    req.end();
  });
}

test('wake detector fires once per suspend gap and never on an on-time tick', () => {
  let wall = 1_000_000;
  let mono = 50_000;
  const wakes = [];
  let scheduled = null;
  const detector = createWakeDetector({
    intervalMs: 5000,
    thresholdMs: 15000,
    wallNow: () => wall,
    monotonicNow: () => mono,
    schedule: (callback) => { scheduled = callback; return { unref() {} }; },
    cancel: () => { scheduled = null; },
    onWake: (event) => wakes.push(event),
  });
  assert.equal(typeof scheduled, 'function', 'the detector arms its interval');

  wall += 5000; mono += 5000;
  assert.equal(detector.check(), null, 'an on-time tick is not a wake');
  wall += 12000; mono += 12000;
  assert.equal(detector.check(), null, 'event-loop lag under the threshold is not a wake');

  // macOS sleep: the wall clock jumps, the monotonic clock does not.
  wall += 3_600_000; mono += 5000;
  assert.equal(detector.check(), 3_595_000);
  // SIGSTOP/SIGCONT: both clocks advance by the stop.
  wall += 65000; mono += 65000;
  assert.equal(detector.check(), 60000);
  assert.deepEqual(wakes, [{ gapMs: 3_595_000 }, { gapMs: 60000 }]);

  wall += 5000; mono += 5000;
  assert.equal(detector.check(), null, 'the tick after a wake is measured from the wake, not from before it');
  detector.stop();
  assert.equal(scheduled, null);
});

test('wake detector swallows an onWake failure so the interval keeps running', () => {
  let wall = 0;
  const detector = createWakeDetector({
    wallNow: () => wall,
    monotonicNow: () => 0,
    schedule: () => ({ unref() {} }),
    cancel: () => {},
    onWake: () => { throw new Error('boom'); },
  });
  wall += 60000;
  assert.equal(detector.check(), 55000);
});

test('dropPooledSockets destroys idle keep-alive sockets so the next request opens a fresh connection', async (t) => {
  let connections = 0;
  const server = http.createServer((req, res) => res.end('ok'));
  server.on('connection', () => { connections += 1; });
  const port = await listen(server);
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => { agent.destroy(); server.closeAllConnections?.(); server.close(); });
  const get = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, agent }, (res) => { res.resume(); res.once('end', resolve); }).once('error', reject);
  });

  await get();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(Object.values(agent.freeSockets).flat().length, 1, 'the first request left one pooled idle socket');
  await get();
  assert.equal(connections, 1, 'without a drop the agent reuses the pooled socket');

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dropPooledSockets([agent, null, {}]), 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(Object.values(agent.freeSockets).flat().length, 0);
  await get();
  assert.equal(connections, 2, 'after the drop the next request opens a fresh connection');
});

test('fetchUrl probes never ride a pooled keep-alive socket', async (t) => {
  let connections = 0;
  const server = http.createServer((req, res) => res.end('{"ok":true}'));
  server.on('connection', () => { connections += 1; });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections?.(); server.close(); });

  for (let index = 0; index < 3; index += 1) {
    const response = await fetchUrl(`http://127.0.0.1:${port}/healthz`, { timeout: 2000 });
    assert.equal(response.status, 200);
  }
  assert.equal(connections, 3, 'each probe opened its own connection');
  assert.equal(Object.values(http.globalAgent.freeSockets).flat().length, 0, 'no probe socket was left in the global pool');
});

test('supervisor answers /healthz with 503 when its worker is stopped, and recovers on resume', { timeout: 30000 }, async (t) => {
  const environment = gatewayTestEnvironment(t);
  const home = environment.HOME;
  const { port: shimPort } = await startGateway(t, 'serve-shim', environment, {
    isolatedOverrides: { CODEX_GATEWAY_REQUEST_LOG: '0' },
  });
  const workerPid = Number(fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'shim.pid'), 'utf8'));
  assert.ok(workerPid > 0);

  // The SQ-239 repro: suspend the worker the way a sleep does, then probe.
  process.kill(workerPid, 'SIGSTOP');
  let resumed = false;
  const resume = () => { if (!resumed) { resumed = true; try { process.kill(workerPid, 'SIGCONT'); } catch {} } };
  t.after(resume);

  const wedged = await timedRequest(shimPort, 'GET', '/healthz', { timeout: 15000 });
  assert.equal(wedged.status, 503, 'the supervisor answers for a worker that cannot');
  assert.ok(wedged.ms < 9000, `/healthz answered in ${wedged.ms}ms instead of hanging`);

  resume();
  const deadline = Date.now() + 10000;
  let recovered = null;
  while (Date.now() < deadline) {
    const attempt = await timedRequest(shimPort, 'GET', '/healthz', { timeout: 7000 }).catch(() => null);
    if (attempt?.status === 200) { recovered = attempt; break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(recovered, '/healthz answers 200 again once the worker resumes');
  assert.equal(JSON.parse(recovered.body).ok, true);
});
