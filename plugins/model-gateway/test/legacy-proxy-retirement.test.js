'use strict';

// SQ-493: model-gateway no longer runs claude-code-proxy. A tree updated from a
// proxy-era gateway may still have one running, its binary under $STATE/bin,
// and its state and log files. setup (which the updater runs), ensure and stop
// retire them. The safety rules under test:
//   - the process is ours only by its pid record plus this tree's own binary
//     path, never by port: another tool's claude-code-proxy (muximus runs its
//     own pinned one on 127.0.0.1:18765) is never signalled;
//   - ~/.config/claude-code-proxy is claude-code-proxy's own login, which
//     another tool may still use, so it is left alone and the output says so.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnGatewayProcessSync } = require('./support.js');

const gateway = require('../lib/commands.js');

const LIB = path.join(__dirname, '..', 'lib');

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-legacy-proxy-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function touch(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
}

function legacyTree(t, { otherBinary = false } = {}) {
  const root = temporaryDirectory(t);
  const state = path.join(root, 'state');
  const binDir = path.join(state, 'bin');
  const logs = path.join(state, 'logs');
  const leftovers = [
    path.join(binDir, 'claude-code-proxy'),
    path.join(binDir, 'claude-code-proxy.old-1.4.0-1700000000000'),
    path.join(binDir, 'stage-1700000000000'),
    path.join(state, 'proxy-serving-version.txt'),
    path.join(state, 'codex-upstream-blocked.json'),
    path.join(logs, 'proxy.log'),
    path.join(logs, 'proxy.log.1'),
  ];
  for (const file of leftovers) touch(file);
  const kept = [path.join(logs, 'shim.log'), path.join(state, 'codex-account.json')];
  if (otherBinary) kept.push(path.join(binDir, 'some-other-tool'));
  for (const file of kept) touch(file);
  const configDir = path.join(root, 'config', 'claude-code-proxy');
  touch(path.join(configDir, 'auth.json'));
  return { root, state, binDir, logs, leftovers, kept, configDir };
}

test('legacyProxyLeftovers finds the proxy binary, its predecessors, stage dirs and proxy-only state, and nothing else', (t) => {
  const tree = legacyTree(t, { otherBinary: true });
  const found = gateway.legacyProxyLeftovers({ binDir: tree.binDir, state: tree.state, logs: tree.logs });
  assert.deepEqual([...found].sort(), [...tree.leftovers].sort());
});

test('retireLegacyProxy removes every leftover, drops the emptied bin dir, and leaves ~/.config/claude-code-proxy alone', (t) => {
  const tree = legacyTree(t);
  const lines = [];
  const result = gateway.retireLegacyProxy({
    retireProcess: () => ({ pid: 4242, stopped: true, running: true }),
    leftovers: () => gateway.legacyProxyLeftovers({ binDir: tree.binDir, state: tree.state, logs: tree.logs }),
    configDir: tree.configDir,
    binDir: tree.binDir,
    report: (line) => lines.push(line),
  });

  for (const file of tree.leftovers) assert.equal(fs.existsSync(file), false, `${file} survived`);
  for (const file of tree.kept) assert.equal(fs.existsSync(file), true, `${file} was removed`);
  assert.equal(fs.existsSync(tree.binDir), false, 'a bin dir that only held the proxy is removed');
  assert.equal(fs.existsSync(path.join(tree.configDir, 'auth.json')), true, 'claude-code-proxy login must be left alone');
  assert.equal(result.configLeft, tree.configDir);
  assert.equal(result.removed.length, tree.leftovers.length);

  const output = lines.join('\n');
  assert.match(output, /stopped the claude-code-proxy this tree's old gateway started \(PID 4242\)/);
  assert.match(output, new RegExp(`removed ${tree.leftovers.length} claude-code-proxy leftovers`));
  assert.match(output, /left .*claude-code-proxy alone: it is claude-code-proxy's own login, not model-gateway's/);
});

test('retireLegacyProxy keeps a bin dir that holds anything besides the proxy', (t) => {
  const tree = legacyTree(t, { otherBinary: true });
  gateway.retireLegacyProxy({
    retireProcess: () => null,
    leftovers: () => gateway.legacyProxyLeftovers({ binDir: tree.binDir, state: tree.state, logs: tree.logs }),
    configDir: tree.configDir,
    binDir: tree.binDir,
    report: () => {},
  });
  assert.equal(fs.existsSync(path.join(tree.binDir, 'some-other-tool')), true);
  assert.equal(fs.existsSync(path.join(tree.binDir, 'claude-code-proxy')), false);
});

test('retireLegacyProxy is silent with nothing to retire, and setup\'s announce still names the ~/.config dir it left', (t) => {
  const root = temporaryDirectory(t);
  const configDir = path.join(root, 'claude-code-proxy');
  touch(path.join(configDir, 'auth.json'));
  const quiet = [];
  gateway.retireLegacyProxy({ retireProcess: () => null, leftovers: () => [], configDir, binDir: path.join(root, 'bin'), report: (line) => quiet.push(line) });
  assert.deepEqual(quiet, [], 'ensure and stop say nothing when there was nothing to retire');

  const announced = [];
  gateway.retireLegacyProxy({ announce: true, retireProcess: () => null, leftovers: () => [], configDir, binDir: path.join(root, 'bin'), report: (line) => announced.push(line) });
  assert.equal(announced.length, 1);
  assert.match(announced[0], /left .*claude-code-proxy alone/);
  assert.equal(fs.existsSync(configDir), true);

  const absent = [];
  gateway.retireLegacyProxy({ announce: true, retireProcess: () => null, leftovers: () => [], configDir: path.join(root, 'missing'), binDir: path.join(root, 'bin'), report: (line) => absent.push(line) });
  assert.deepEqual(absent, [], 'no note about a config dir that does not exist');
});

test('a foreign claude-code-proxy whose pid sits in the proxy record is never signalled', (t) => {
  // retireLegacyProxyProcess reads the pid record from this tree's state dir,
  // so it runs in a child with an isolated home. Each case writes the record,
  // calls it with an injected process table and kill, and reports the outcome.
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const runtime = require(${JSON.stringify(path.join(LIB, 'runtime.js'))});
    const supervision = require(${JSON.stringify(path.join(LIB, 'process-supervision.js'))});
    const ours = runtime.LEGACY_PROXY_BIN + ' --port 18765';
    const cases = {
      ours: { record: { pid: 4242, command: ours, startedAt: 'Mon' }, process: { pid: 4242, command: ours, startedAt: 'Mon' } },
      // A record with no identity (pre-identity records) still needs our binary.
      legacyRecord: { record: null, process: { pid: 4242, command: ours } },
      // muximus: same tool, same port, different binary.
      foreignBinary: { record: { pid: 4242, command: ours, startedAt: 'Mon' }, process: { pid: 4242, command: '/opt/muximus/bin/claude-code-proxy --port 18765', startedAt: 'Tue' } },
      // The pid was reused by something else entirely.
      reused: { record: { pid: 4242, command: ours, startedAt: 'Mon' }, process: { pid: 4242, command: '/usr/bin/vim notes.txt', startedAt: 'Tue' } },
      gone: { record: { pid: 4242, command: ours, startedAt: 'Mon' }, process: null },
      none: null,
    };
    const results = {};
    fs.mkdirSync(runtime.STATE, { recursive: true });
    for (const [name, spec] of Object.entries(cases)) {
      const pidFile = path.join(runtime.STATE, 'proxy.pid');
      const recordFile = path.join(runtime.STATE, 'proxy.pid.json');
      if (spec) {
        fs.writeFileSync(pidFile, '4242');
        if (spec.record) fs.writeFileSync(recordFile, JSON.stringify(spec.record));
        else fs.rmSync(recordFile, { force: true });
      }
      const killed = [];
      const inspected = [];
      const result = supervision.retireLegacyProxyProcess({
        inspect: (pid) => { inspected.push(pid); return spec?.process || null; },
        kill: (pid) => killed.push(pid),
      });
      results[name] = { result, killed, inspected, recordLeft: fs.existsSync(pidFile) || fs.existsSync(recordFile) };
    }
    process.stdout.write(JSON.stringify(results));
  `;
  const run = spawnGatewayProcessSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const results = JSON.parse(run.stdout);

  assert.deepEqual(results.ours.killed, [4242]);
  assert.equal(results.ours.result.stopped, true);
  assert.deepEqual(results.legacyRecord.killed, [4242]);

  for (const name of ['foreignBinary', 'reused']) {
    assert.deepEqual(results[name].killed, [], `${name}: a process that is not this tree's proxy binary was signalled`);
    assert.equal(results[name].result.stopped, false);
    assert.equal(results[name].result.running, true);
  }
  assert.deepEqual(results.gone.killed, []);
  assert.equal(results.gone.result.running, false);

  assert.equal(results.none.result, null);
  assert.deepEqual(results.none.inspected, [], 'with no record there is nothing to inspect, and no port is consulted');

  for (const [name, outcome] of Object.entries(results)) assert.equal(outcome.recordLeft, false, `${name}: the proxy pid record survived`);
});
