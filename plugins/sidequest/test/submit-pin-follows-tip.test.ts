'use strict';
// SQ-520: refs/sidequest/<ref> lagged the verified candidate in two ordinary ways, and submit
// refused tip_mismatch with no board route left to move it.
//   1. SQ-519: a continuation's briefing sync rebased the retained checkpoint the ref named.
//   2. SQ-500 (muximus SQ-184): the executor committed past the pinned commit and captured the
//      newest commit.
// Submit now repins the ticket ref when the candidate has a passed capture of the pinned
// command and descends from, or is a content-identical rebase of, the pinned commit.
import {
  test,
  assert,
  os,
  path,
  fs,
  execFileSync,
  store,
  recordCapture,
  runVerifyCapture,
  agentsync,
  PROJECT_DIR,
  git,
  cleanBranch,
  slug,
  addTicket,
  callMcp,
} from './_submission-fixture.js';

const commitScope = require('../lib/commit-scope.js');

const COMMAND = 'node -e "process.exit(0)"';

function claimed(title: string, by: string) {
  const t = addTicket(title, { executorVerify: COMMAND, files: ['lib/'] });
  assert.strictEqual(store.claimTicket(slug, t.ref, by, { direct: true, reason: 'The submission fixture requires a local direct claim.' }).ok, true);
  return t;
}

function writeLib(file: string, body: string) {
  fs.mkdirSync(path.join(PROJECT_DIR, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(PROJECT_DIR, 'lib', file), body);
}

async function boardCommit(ref: string, by: string, message: string) {
  const res = await callMcp('commit', { project: PROJECT_DIR, ref, by, message, worktree: PROJECT_DIR });
  assert.strictEqual(res.ok, true, res.message);
  return String(res.commit);
}

async function capture(ref: string) {
  const run = await runVerifyCapture(COMMAND, PROJECT_DIR);
  assert.strictEqual(run.status, 'passed');
  const recorded = recordCapture({ project: PROJECT_DIR, ticket: ref }, run, PROJECT_DIR);
  assert.strictEqual(recorded.ok, true, recorded.message);
  return { run, recorded };
}

// Moves the integration line (local main and origin/main) past the work's base with an
// unrelated commit, then returns to the work branch.
function advanceIntegrationLine(workBranch: string) {
  git(['checkout', '-q', '-B', 'sq520-advance', 'origin/main']);
  fs.mkdirSync(path.join(PROJECT_DIR, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(PROJECT_DIR, 'docs', `advance-${Date.now()}.md`), 'main moved on\n');
  git(['add', 'docs']);
  git(['commit', '-q', '-m', 'unrelated work lands on main']);
  const advanced = git(['rev-parse', 'HEAD']);
  git(['push', '-q', 'origin', 'HEAD:main']);
  git(['fetch', '-q', 'origin']);
  git(['branch', '-f', 'main', advanced]);
  git(['checkout', '-q', workBranch]);
  return advanced;
}

// Runs the backticked commands of a briefing sync line in order, as an executor would.
function runSyncLine(line: string) {
  const commands = [...line.matchAll(/`([^`]+)`/g)].map((match) => String(match[1])).filter((command) => command.startsWith('git '));
  const ran: Array<{ command: string; ok: boolean }> = [];
  for (const command of commands) {
    try {
      execFileSync('sh', ['-c', command], { cwd: PROJECT_DIR, stdio: 'ignore' });
      ran.push({ command, ok: true });
    } catch {
      ran.push({ command, ok: false });
      if (!command.includes('merge-base --is-ancestor')) throw new Error(`briefing sync command failed: ${command}`);
    }
  }
  return ran;
}

test('SQ-520: a retained checkpoint rebased by the continuation briefing sync submits without manual intervention', async () => {
  cleanBranch();
  const workBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const by = 'sq520-continuation';
  const t = claimed('continuation rebase moves the pin', by);
  const gitRef = `refs/sidequest/${t.ref}`;
  const oldBase = git(['rev-parse', 'HEAD']);

  // First dispatch: a checkpoint committed through the board, which pins the ticket ref.
  writeLib('sq520-checkpoint.js', 'module.exports = "checkpoint";\n');
  const checkpoint = await boardCommit(t.ref, by, `${t.ref} checkpoint`);
  assert.strictEqual(git(['rev-parse', gitRef]), checkpoint);

  // Main moves on before the continuation; its briefing sync rebases the retained checkpoint.
  const newBase = advanceIntegrationLine(workBranch);
  const sync = agentsync.ticketWorktreeSync({
    ref: t.ref,
    dispatch: {
      sharedTree: false,
      baseCommit: newBase,
      integrationTarget: { mode: 'local', branch: 'main' },
      continuation: { mode: 'retained_worktree_resume', baseCommit: oldBase, commit: checkpoint },
    },
  }, PROJECT_DIR);
  assert.match(sync, new RegExp(`git rebase --onto ${newBase} ${oldBase}`));
  assert.ok(sync.includes(`${gitRef} still names the pre-rebase checkpoint`), sync);
  assert.ok(sync.includes(`submit repins ${gitRef}`), sync);
  const ran = runSyncLine(sync);
  assert.deepStrictEqual(ran.map((step) => step.ok), [false, true, true], JSON.stringify(ran));

  const rebased = git(['rev-parse', 'HEAD']);
  assert.notStrictEqual(rebased, checkpoint, 'the rebase rewrote the checkpoint');
  assert.strictEqual(git(['rev-parse', 'HEAD~1']), newBase, 'the checkpoint sits on the new base');
  assert.strictEqual(git(['rev-parse', gitRef]), checkpoint, 'the sync itself leaves the ticket ref on the pre-rebase checkpoint');

  const { run } = await capture(t.ref);
  try {
    const res = await callMcp('submit', { project: PROJECT_DIR, ref: t.ref, by, commit: rebased, worktree: PROJECT_DIR, verify: COMMAND, body: 'SQ-520 continuation fixture: rebased checkpoint, capture passed on the rebased tip.' });
    assert.strictEqual(res.ok, true, res.message);
    assert.strictEqual(git(['rev-parse', gitRef]), rebased, 'submit repinned the ticket ref to the rebased checkpoint');
    assert.ok(String(res.advisory || '').includes(`repinned ${gitRef} from ${checkpoint} to the verified candidate ${rebased}`), JSON.stringify(res.advisory));
    assert.match(String(res.advisory || ''), /content-identical rebase of the pinned commit/);
    const submission = store.getTicket(slug, t.ref).submission;
    assert.strictEqual(submission.commit, rebased);
    assert.strictEqual(submission.verificationResult.status, 'passed');
  } finally {
    fs.rmSync(run.logPath, { force: true });
  }
});

test('SQ-520: commits made after the pin, with a passed capture on the newest, submit without manual intervention', async () => {
  cleanBranch();
  const by = 'sq520-past-the-pin';
  const t = claimed('commits past the pin move it', by);
  const gitRef = `refs/sidequest/${t.ref}`;

  writeLib('sq520-first.js', 'module.exports = 1;\n');
  const pinned = await boardCommit(t.ref, by, `${t.ref} first`);
  // The executor keeps committing in its own worktree without the board tool (muximus SQ-184).
  for (const name of ['second', 'third']) {
    writeLib(`sq520-${name}.js`, `module.exports = "${name}";\n`);
    git(['add', 'lib']);
    git(['commit', '-q', '-m', `${t.ref} ${name}`]);
  }
  const newest = git(['rev-parse', 'HEAD']);
  assert.strictEqual(git(['rev-parse', gitRef]), pinned, 'raw commits leave the pin behind');

  const { run, recorded } = await capture(t.ref);
  try {
    const stale = await callMcp('submit', { project: PROJECT_DIR, ref: t.ref, by, commit: pinned, worktree: PROJECT_DIR, verify: COMMAND, body: 'SQ-520 fixture: submitting the pinned commit, whose capture is missing.' });
    assert.strictEqual(stale.ok, false);
    assert.ok(String(stale.message).includes(`passed capture ${recorded.capture.id} of git:${newest}`), stale.message);
    assert.ok(String(stale.message).includes(`submit repins ${gitRef} to it`), stale.message);
    assert.strictEqual(store.getTicket(slug, t.ref).claim.by, by, 'a refused submit keeps the claim');

    const res = await callMcp('submit', { project: PROJECT_DIR, ref: t.ref, by, commit: newest, worktree: PROJECT_DIR, verify: COMMAND, body: 'SQ-520 fixture: commits past the pin, capture passed on the newest.' });
    assert.strictEqual(res.ok, true, res.message);
    assert.strictEqual(git(['rev-parse', gitRef]), newest, 'submit advanced the ticket ref to the captured descendant');
    assert.match(String(res.advisory || ''), /on a passed capture .*on a descendant of the pinned commit/);
    const submission = store.getTicket(slug, t.ref).submission;
    assert.strictEqual(submission.commit, newest);
    assert.strictEqual(submission.commits.length, 3, JSON.stringify(submission.commits));
  } finally {
    fs.rmSync(run.logPath, { force: true });
  }
});

test('SQ-520: a candidate without a passed capture of its own does not move the pin', async () => {
  cleanBranch();
  const by = 'sq520-uncaptured';
  const t = claimed('uncaptured descendant keeps tip_mismatch', by);
  const gitRef = `refs/sidequest/${t.ref}`;
  writeLib('sq520-pinned.js', 'module.exports = "pinned";\n');
  const pinned = await boardCommit(t.ref, by, `${t.ref} pinned`);
  writeLib('sq520-later.js', 'module.exports = "later";\n');
  git(['add', 'lib']);
  git(['commit', '-q', '-m', `${t.ref} later`]);
  const later = git(['rev-parse', 'HEAD']);
  const res = await callMcp('submit', { project: PROJECT_DIR, ref: t.ref, by, commit: later, worktree: PROJECT_DIR, verify: COMMAND, body: 'SQ-520 fixture: no capture.' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, 'tip_mismatch');
  assert.strictEqual(git(['rev-parse', gitRef]), pinned);
  assert.match(res.message, /Submit repins refs\/sidequest\/.* itself when the submitted commit has a passed capture/);
  assert.match(res.message, /git reset --soft HEAD~1/);
});

test('SQ-520: submissionRefSuccession accepts descendants and content-identical rebases only', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sq520-succession-')));
  const g = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
    g(['add', file]);
  };
  try {
    g(['init', '-q', '-b', 'main']);
    g(['config', 'user.name', 'Sidequest Test']);
    g(['config', 'user.email', 'sidequest-test@example.invalid']);
    write('shared.txt', 'one\ntwo\nthree\n');
    g(['commit', '-q', '-m', 'base']);
    const oldBase = g(['rev-parse', 'HEAD']);
    g(['checkout', '-q', '-b', 'work']);
    write('lib/work.js', 'module.exports = 1;\n');
    g(['commit', '-q', '-m', 'work']);
    const pinned = g(['rev-parse', 'HEAD']);
    write('lib/more.js', 'module.exports = 2;\n');
    g(['commit', '-q', '-m', 'more']);
    const descendant = g(['rev-parse', 'HEAD']);

    g(['checkout', '-q', 'main']);
    write('docs/other.md', 'main moved\n');
    g(['commit', '-q', '-m', 'main moved']);
    const newBase = g(['rev-parse', 'HEAD']);

    g(['checkout', '-q', '-b', 'rebased', pinned]);
    g(['rebase', '-q', '--onto', newBase, oldBase]);
    const rebased = g(['rev-parse', 'HEAD']);
    write('lib/on-top.js', 'module.exports = 3;\n');
    g(['commit', '-q', '-m', 'on top']);
    const rebasedOnTop = g(['rev-parse', 'HEAD']);

    g(['checkout', '-q', '-b', 'changed', newBase]);
    write('lib/work.js', 'module.exports = "edited during the rebase";\n');
    g(['commit', '-q', '-m', 'work, edited']);
    const changed = g(['rev-parse', 'HEAD']);

    assert.deepStrictEqual(commitScope.submissionRefSuccession(root, pinned, descendant, 'main'), { relation: 'descendant' });
    assert.deepStrictEqual(commitScope.submissionRefSuccession(root, pinned, rebased, 'main'), { relation: 'rebased' });
    assert.deepStrictEqual(commitScope.submissionRefSuccession(root, pinned, rebasedOnTop, 'main'), { relation: 'rebased' });
    assert.strictEqual(commitScope.submissionRefSuccession(root, pinned, changed, 'main'), null, 'a rewrite with changed content is not a rebase');
    assert.strictEqual(commitScope.submissionRefSuccession(root, pinned, rebased), null, 'without the integration line no rebase is inferred');
    assert.strictEqual(commitScope.submissionRefSuccession(root, pinned, newBase, 'main'), null, 'the bare new base carries none of the pinned work');
    assert.strictEqual(commitScope.submissionRefSuccession(root, pinned, pinned, 'main'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
