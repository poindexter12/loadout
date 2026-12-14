'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readProjectState } = require('../lib/state.js');
const { DETACHED_FLAG, stateLockFile, tallyJob } = require('../hooks/session-end-tally.js');

const HOOK = path.join(__dirname, '..', 'hooks', 'session-end-tally.js');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quartermaster-tally-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const transcript = path.join(root, 'transcript.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-12-01T00:00:00Z' })}\n`);
  const environment = { QUARTERMASTER_STATE_DIR: path.join(root, 'state') };
  const env = { ...process.env, ...environment, CLAUDE_PROJECT_DIR: project };
  return { project, transcript, environment, env };
}

function sessions(project, environment) {
  return readProjectState(project, environment).sessions.map((session) => session.sessionId).sort();
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

function holdLock(project, environment) {
  const lock = stateLockFile(project, environment);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, 'test holder\n');
  return () => fs.rmSync(lock, { force: true });
}

test('tallyJob ignores payloads with nothing to tally', (t) => {
  const { project, transcript } = fixture(t);
  assert.equal(tallyJob({ session_id: 's', cwd: project }, {}), null);
  assert.equal(tallyJob({ transcript_path: transcript, cwd: project }, {}), null);
  assert.equal(tallyJob({ transcript_path: path.join(project, 'missing.jsonl'), session_id: 's', cwd: project }, {}), null);
  assert.deepEqual(tallyJob({ transcript_path: transcript, session_id: 's', cwd: project }, {}), { transcriptPath: transcript, sessionId: 's', projectDir: project });
});

test('SessionEnd returns at once and the detached child lands the tally', async (t) => {
  const { project, transcript, environment, env } = fixture(t);
  // While another writer holds the project state lock, the hook must still return immediately, and the
  // tally must not be written behind that writer's back.
  const release = holdLock(project, environment);
  const started = Date.now();
  const result = childProcess.spawnSync(process.execPath, [HOOK], {
    env, input: JSON.stringify({ session_id: 'ended', transcript_path: transcript, cwd: project }), encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'SessionEnd writes nothing to the session');
  assert.ok(Date.now() - started < 8_000, 'the hook did not wait on the tally');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(sessions(project, environment), [], 'no tally while the lock is held');
  release();
  assert.ok(await waitFor(() => sessions(project, environment).includes('ended')), 'the detached child recorded the tally');
});

test('two sessions ending together both keep their tally', async (t) => {
  const { project, transcript, environment, env } = fixture(t);
  const ids = Array.from({ length: 6 }, (_, index) => `together-${index}`);
  const children = ids.map((sessionId) => new Promise((resolve) => {
    const child = childProcess.spawn(process.execPath, [HOOK, DETACHED_FLAG, JSON.stringify({ transcriptPath: transcript, sessionId, projectDir: project })], { env, stdio: 'ignore' });
    child.on('close', resolve);
  }));
  await Promise.all(children);
  assert.deepEqual(sessions(project, environment), ids.slice().sort());
  assert.equal(fs.existsSync(stateLockFile(project, environment)), false, 'every child released the lock');
});

test('a lock left by a dead holder is taken over once stale', async (t) => {
  const { project, transcript, environment, env } = fixture(t);
  holdLock(project, environment);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(stateLockFile(project, environment), old, old);
  const child = childProcess.spawnSync(process.execPath, [HOOK, DETACHED_FLAG, JSON.stringify({ transcriptPath: transcript, sessionId: 'after-crash', projectDir: project })], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(sessions(project, environment), ['after-crash']);
});
