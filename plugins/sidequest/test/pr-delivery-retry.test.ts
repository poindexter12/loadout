import './_temp-cleanup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// SQ-528: a failed `gh pr create` must not leak into a later delivery attempt.
// Production builds a fresh gh port per integrate, but every one shares the
// module's default gh executor, so the fake executor here is shared across
// attempts the same way. Each attempt must run `gh pr create` with the current
// wave's branch and report that attempt's own error, never the first one's.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-pr-retry-home-'));
process.env.SIDEQUEST_HOME = home;

const store = require('../lib/store.js');
const commitScope = require('../lib/commit-scope.js');
const { createGhPrPort } = require('../lib/ports/github-pr.js');

const MANUAL_VERIFY = 'manual: fixture gate recorded';

function git(args: string[], cwd: string) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeBoard(label: string) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `sq-pr-retry-${label}-`));
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Sidequest Test'], repo);
  git(['config', 'user.email', 'sidequest-test@example.invalid'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git(['add', 'README.md'], repo);
  git(['commit', '-m', 'base'], repo);
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), `sq-pr-retry-remote-${label}-`));
  git(['init', '--bare', '-b', 'main'], remote);
  git(['remote', 'add', 'origin', remote], repo);
  git(['push', 'origin', 'main'], repo);
  const slug = store.ensureProject(repo).slug as string;
  assert.equal(store.setBoardConfig(slug, { deliveryChannel: { mode: 'pr' } }).ok, true);
  return { repo, remote, slug, base: git(['rev-parse', 'HEAD'], repo) };
}

type Board = ReturnType<typeof makeBoard>;

function submitCandidate(board: Board, file: string) {
  const ticket = store.createTicket(board.slug, { title: `candidate ${file}`, files: [file], executorVerifyKind: 'manual', executorVerify: MANUAL_VERIFY });
  git(['checkout', '--detach', board.base], board.repo);
  fs.writeFileSync(path.join(board.repo, file), `${file}\n`);
  git(['add', file], board.repo);
  git(['commit', '-m', `candidate ${file}`], board.repo);
  const commit = git(['rev-parse', 'HEAD'], board.repo);
  git(['checkout', 'main'], board.repo);
  const gitRef = `refs/sidequest/${ticket.ref}`;
  git(['update-ref', gitRef, commit], board.repo);
  const target = store.integrationTarget(board.slug);
  const range = commitScope.submissionRange(board.repo, { commit, gitRef, upstream: target.upstream, integrationBranch: target.branch });
  assert.equal(range.ok, true, JSON.stringify(range));
  assert.equal(store.claimTicket(board.slug, ticket.ref, 'worker', { direct: true }).ok, true);
  const submitted = store.submitTicket(board.slug, ticket.ref, 'worker', { commit, gitRef, range, verify: MANUAL_VERIFY, source: 'test' });
  assert.equal(submitted.ok, true, submitted.message || submitted.reason);
  return { ref: ticket.ref as string, commit };
}

function assemble(board: Board, refs: string[], waveId: string) {
  const wave = store.assembleSubmissionWave(board.slug, refs, { waveId, verification: store.getTicket(board.slug, refs[0]).submission.verificationResult });
  assert.equal(wave.ok, true, wave.message || wave.reason);
  return wave;
}

function remoteBranch(board: Board, branch: string) {
  return git(['ls-remote', '--heads', board.remote, `refs/heads/${branch}`], board.repo);
}

// A gh failure shaped like execFileSync's: the message carries the full
// command line (so the --head branch) and gh's stderr (the request id).
function ghFailure(arguments_: string[], requestId: string, at: string) {
  const stderr = `GraphQL: Something went wrong while executing your query. This may be the result of a timeout, or it could be a GitHub bug. Please include \`${requestId}\` when reporting this issue. (createPullRequest) HTTP 500 at ${at}`;
  return Object.assign(new Error(`Command failed: gh ${arguments_.join(' ')}\n${stderr}`), { status: 1, stderr });
}

type Outcome = { fail: { requestId: string; at: string } } | { number: number };

// One gh executor for every attempt, scripted per `gh pr create` call.
function scriptedGh(script: Outcome[]) {
  const creates: string[][] = [];
  const merges: string[][] = [];
  const exec = ((program: string, arguments_: string[]) => {
    assert.equal(program, 'gh');
    if (arguments_[0] === 'pr' && arguments_[1] === 'create') {
      creates.push(arguments_);
      const outcome = script.shift();
      if (!outcome) throw new Error('unexpected extra gh pr create');
      if ('fail' in outcome) throw ghFailure(arguments_, outcome.fail.requestId, outcome.fail.at);
      return `https://github.com/example/repo/pull/${outcome.number}\n`;
    }
    if (arguments_[0] === 'pr' && arguments_[1] === 'merge') {
      merges.push(arguments_);
      return '';
    }
    throw new Error(`unexpected gh ${arguments_.join(' ')}`);
  }) as ((program: string, arguments_: string[]) => unknown) & { lastError?: string };
  const head = (call: string[]) => call[call.indexOf('--head') + 1];
  return { exec, creates, merges, head };
}

// Mirror production: a fresh port per integrate over the shared executor.
function integrate(board: Board, ref: string, exec: unknown) {
  return store.integrateSubmission(board.slug, ref, { target: store.integrationTarget(board.slug), prPort: createGhPrPort(exec) });
}

const FIRST = { requestId: 'EB59:1E275E:DC7FBA:E9A502:6B2407C2', at: '2026-12-17T16:03:17Z' };
const SECOND = { requestId: 'F00D:2A2A2A:0BADC0:FFEE11:6B2407FF', at: '2026-12-17T16:04:41Z' };

test('SQ-528: a retry after a failed gh pr create uses the current wave branch and opens the PR', async () => {
  const board = makeBoard('once');
  const candidate = submitCandidate(board, 'alpha.txt');
  const gh = scriptedGh([{ fail: FIRST }, { number: 148 }]);

  assemble(board, [candidate.ref], 'wave-retry-a');
  const failed = await integrate(board, candidate.ref, gh.exec);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'pr_delivery_unavailable');
  assert.match(failed.cause, new RegExp(FIRST.requestId));
  assert.match(failed.cause, /--head sidequest\/wave\/wave-retry-a\b/);
  assert.equal(remoteBranch(board, 'sidequest/wave/wave-retry-a'), '', 'the failed attempt withdrew its branch');

  // A fresh wave, then integrate: gh runs again against the new branch.
  assemble(board, [candidate.ref], 'wave-retry-b');
  const retried = await integrate(board, candidate.ref, gh.exec);
  assert.equal(gh.creates.length, 2, 'the retry ran gh pr create again');
  assert.equal(gh.head(gh.creates[1]!), 'sidequest/wave/wave-retry-b', 'the retry used the current wave branch');
  assert.equal(retried.ok, true, retried.message || retried.reason);
  assert.equal(retried.state, 'awaiting-merge');
  assert.equal(retried.pr.number, 148);
  assert.equal(retried.pr.branch, 'sidequest/wave/wave-retry-b');
  assert.equal(gh.merges.length, 1);
});

test('SQ-528: each failed delivery attempt reports its own gh error, not the first attempt\'s', async () => {
  const board = makeBoard('twice');
  const candidate = submitCandidate(board, 'beta.txt');
  const gh = scriptedGh([{ fail: FIRST }, { fail: SECOND }, { fail: SECOND }, { number: 149 }]);

  assemble(board, [candidate.ref], 'wave-stale-a');
  const first = await integrate(board, candidate.ref, gh.exec);
  assert.equal(first.reason, 'pr_delivery_unavailable');
  assert.match(first.cause, new RegExp(FIRST.requestId));

  // A plain re-call of integrate on the same wave reports this attempt's error.
  const recalled = await integrate(board, candidate.ref, gh.exec);
  assert.equal(recalled.reason, 'pr_delivery_unavailable');
  assert.equal(gh.head(gh.creates[1]!), 'sidequest/wave/wave-stale-a');
  assert.match(recalled.cause, new RegExp(SECOND.requestId), 'the re-call reports its own request id');
  assert.match(recalled.cause, new RegExp(SECOND.at));
  assert.doesNotMatch(recalled.cause, new RegExp(FIRST.requestId), 'no replay of the first attempt\'s request id');
  assert.doesNotMatch(recalled.cause, new RegExp(FIRST.at), 'no replay of the first attempt\'s timestamp');

  // A fresh wave: the error names the new branch, never the deleted old one.
  assemble(board, [candidate.ref], 'wave-stale-b');
  const reassembled = await integrate(board, candidate.ref, gh.exec);
  assert.equal(reassembled.reason, 'pr_delivery_unavailable');
  assert.equal(gh.head(gh.creates[2]!), 'sidequest/wave/wave-stale-b');
  assert.match(reassembled.cause, /--head sidequest\/wave\/wave-stale-b\b/, 'the cause names the current wave branch');
  assert.doesNotMatch(reassembled.cause, /wave-stale-a/, 'no replay of the stale head branch');
  assert.doesNotMatch(reassembled.message, /wave-stale-a/, 'the message names only the current wave');

  // GitHub recovers: the next attempt opens the PR on the current branch.
  const opened = await integrate(board, candidate.ref, gh.exec);
  assert.equal(opened.ok, true, opened.message || opened.reason);
  assert.equal(opened.pr.number, 149);
  assert.equal(opened.pr.branch, 'sidequest/wave/wave-stale-b');
  assert.equal(gh.head(gh.creates[3]!), 'sidequest/wave/wave-stale-b');
});

test('SQ-528: the gh port reports each failure\'s own cause on a shared executor', async () => {
  const gh = scriptedGh([{ fail: FIRST }, { fail: SECOND }]);
  const pr = { cwd: '/repo', base: 'main', title: 't', body: 'b' };
  await assert.rejects(createGhPrPort(gh.exec).createPr({ ...pr, head: 'sidequest/wave/one' }), (error: any) => {
    assert.match(error.cause, new RegExp(FIRST.requestId));
    assert.match(error.cause, /--head sidequest\/wave\/one\b/);
    return true;
  });
  await assert.rejects(createGhPrPort(gh.exec).createPr({ ...pr, head: 'sidequest/wave/two' }), (error: any) => {
    assert.match(error.cause, new RegExp(SECOND.requestId));
    assert.match(error.cause, /--head sidequest\/wave\/two\b/);
    assert.doesNotMatch(error.cause, /sidequest\/wave\/one|EB59/);
    return true;
  });
});
