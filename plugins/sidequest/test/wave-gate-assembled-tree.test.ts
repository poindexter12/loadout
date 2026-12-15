'use strict';
// SQ-495: the wave gate ran each participant's pinned verifier in the board's shared checkout at
// whatever HEAD it happened to be on (multi-participant waves) or in the candidate's own stale
// worktree (singleton waves), never on the assembled wave. Observed three ways in production:
//   - wave-a61bc509: the shared checkout sat on an older local branch, so a verifier read stale
//     plugin files that the reported baseline had already replaced;
//   - wave-da02a75f: a participant's verifier ran without its sibling participant's change to the
//     same file;
//   - wave-10998eb6: a participant's verifier could not find the test file that participant added.
// A singleton never saw the target's newer commits either. The gate must run on a tree built from
// the reported baseline plus every participant candidate, and record which tree that was.
import {
  test,
  assert,
  fs,
  os,
  path,
  store,
  commitScope,
  git,
  head,
  commitFile,
} from './_integration-advance-fixture.js';

const SHARED_BASE = ['shared line 1', 'shared line 2', 'shared line 3', 'shared line 4', 'shared line 5', 'shared line 6', 'shared line 7', 'shared line 8', 'shared line 9', ''].join('\n');

// A verifier is a node script outside the repo that checks the tree it runs in (its cwd), records
// what it saw, and fails loudly naming every expectation the tree did not meet.
function writeVerifier(dir: string, name: string, expectations: { present?: string[]; absent?: string[]; contains?: Array<[string, string]> }) {
  const script = path.join(dir, `${name}.js`);
  const observed = path.join(dir, `${name}.observed.json`);
  fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const expectations = ${JSON.stringify(expectations)};
const failures = [];
for (const file of expectations.present || []) if (!fs.existsSync(file)) failures.push('missing ' + file);
for (const file of expectations.absent || []) if (fs.existsSync(file)) failures.push('unexpected ' + file);
for (const [file, text] of expectations.contains || []) {
  const body = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!body.includes(text)) failures.push(file + ' lacks ' + JSON.stringify(text));
}
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ cwd: process.cwd(), failures }));
if (failures.length) { console.error('SQ-495 verifier ${name}: ' + failures.join('; ')); process.exit(1); }
`);
  return {
    command: `"${process.execPath}" "${script}"`,
    observed: () => (fs.existsSync(observed) ? JSON.parse(fs.readFileSync(observed, 'utf8')) : null),
  };
}

function submitCandidate(slug: string, repo: string, opts: { name: string; files: string[]; edit: (worktree: string) => void; verify: string }) {
  const worktree = path.join(repo, '.claude', 'worktrees', `agent-${opts.name}`);
  git(['worktree', 'add', '-b', `worktree-agent-${opts.name}`, worktree, 'main'], repo);
  opts.edit(worktree);
  git(['add', '-A'], worktree);
  git(['commit', '-m', `candidate ${opts.name}`], worktree);
  const commit = head(worktree);
  const ticket = store.createTicket(slug, {
    title: `SQ-495 ${opts.name} candidate`,
    category: 'codebase-exploration',
    description: `Candidate ${opts.name} for the assembled wave gate fixture.`,
    files: opts.files,
  });
  const gitRef = `refs/sidequest/${ticket.ref}`;
  git(['update-ref', gitRef, commit], worktree);
  const target = store.integrationTarget(slug);
  const range = commitScope.submissionRange(worktree, { commit, gitRef, upstream: target.upstream, integrationBranch: target.branch });
  assert.equal(range.ok, true, JSON.stringify(range));
  assert.equal(store.claimTicket(slug, ticket.ref, `sq495-${opts.name}-worker`, { direct: true, reason: 'The SQ-495 wave gate fixture requires a local direct claim.' }).ok, true);
  const submitted = store.submitTicket(slug, ticket.ref, `sq495-${opts.name}-worker`, { commit, gitRef, range, worktree, verify: opts.verify });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  return { ref: ticket.ref, commit, worktree };
}

// The shared checkout ends up on a divergent local branch, and main advances past the base every
// candidate was dispatched from, exactly the two drifts the production reports describe.
function makeDivergedRepo(label: string) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `sq495-${label}-`));
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Sidequest Test'], repo);
  git(['config', 'user.email', 'sidequest-test@example.invalid'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'SQ-495 fixture\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.claude/*\n');
  fs.writeFileSync(path.join(repo, 'shared.txt'), SHARED_BASE);
  fs.writeFileSync(path.join(repo, 'version.txt'), 'version 0.9.0\n');
  git(['add', '.'], repo);
  git(['commit', '-m', 'base'], repo);
  const dispatchBase = head(repo);
  return { repo, dispatchBase };
}

function advanceMainAndDivergeCheckout(repo: string) {
  // main moves on after dispatch: the reported wave baseline carries this fix.
  fs.writeFileSync(path.join(repo, 'version.txt'), 'version 0.9.1\n');
  git(['add', 'version.txt'], repo);
  commitFile(repo, 'main-fix.txt', 'fix landed on main after dispatch\n');
  const baseline = head(repo);
  // The shared checkout then sits on an older local branch that main's fix never reached.
  git(['checkout', '-q', '-b', 'stale-local-branch', `${baseline}~1`], repo);
  commitFile(repo, 'stale-only.txt', 'only on the stale local branch\n');
  return { baseline, staleHead: head(repo) };
}

test('SQ-495: a multi-participant wave gate runs every verifier on the baseline plus all participants, not the shared checkout HEAD', () => {
  const { repo } = makeDivergedRepo('multi');
  const { slug } = store.ensureProject(repo);
  store.setBoardConfig(slug, { integrationMode: 'local', integrationBranch: 'main' });
  const verifiers = fs.mkdtempSync(path.join(os.tmpdir(), 'sq495-verifiers-'));

  // alpha adds its own new test file and edits the top of shared.txt; beta edits the bottom of the
  // same file. Each verifier demands its own new file, its sibling's change, and main's newer fix,
  // and refuses the stale branch's file.
  const common = { present: ['main-fix.txt'], absent: ['stale-only.txt'], contains: [['version.txt', '0.9.1'] as [string, string]] };
  const alphaVerifier = writeVerifier(verifiers, 'alpha', {
    present: [...common.present, 'alpha-new.test.txt'],
    absent: common.absent,
    contains: [...common.contains, ['shared.txt', 'beta edit']],
  });
  const betaVerifier = writeVerifier(verifiers, 'beta', {
    present: [...common.present, 'alpha-new.test.txt'],
    absent: common.absent,
    contains: [...common.contains, ['shared.txt', 'alpha edit'], ['shared.txt', 'beta edit']],
  });
  const alpha = submitCandidate(slug, repo, {
    name: 'alpha',
    files: ['shared.txt', 'alpha-new.test.txt'],
    verify: alphaVerifier.command,
    edit: (worktree) => {
      fs.writeFileSync(path.join(worktree, 'alpha-new.test.txt'), 'alpha added this test\n');
      fs.writeFileSync(path.join(worktree, 'shared.txt'), SHARED_BASE.replace('shared line 1', 'shared line 1 alpha edit'));
    },
  });
  const beta = submitCandidate(slug, repo, {
    name: 'beta',
    files: ['shared.txt'],
    verify: betaVerifier.command,
    edit: (worktree) => {
      fs.writeFileSync(path.join(worktree, 'shared.txt'), SHARED_BASE.replace('shared line 9', 'shared line 9 beta edit'));
    },
  });
  const { baseline, staleHead } = advanceMainAndDivergeCheckout(repo);

  const assembled = store.assembleSubmissionWave(slug, [alpha.ref, beta.ref]);

  assert.equal(assembled.ok, true, `${assembled.reason}: ${assembled.message} alpha saw ${JSON.stringify(alphaVerifier.observed())} beta saw ${JSON.stringify(betaVerifier.observed())}`);
  assert.equal(assembled.wave.baseline.revision.value, baseline, 'the wave reports the advanced main as its baseline');
  assert.equal(assembled.gate.state, 'gate_passed');
  assert.deepEqual(assembled.gate.verification.components.map((entry: any) => entry.participants), [[alpha.ref], [beta.ref]]);
  for (const observed of [alphaVerifier.observed(), betaVerifier.observed()]) {
    assert.deepEqual(observed.failures, []);
    assert.notEqual(observed.cwd, fs.realpathSync(repo), 'the gate never runs in the shared checkout');
  }

  // The gate records the tree it actually tested: the reported baseline plus each participant.
  const tested = assembled.gate.verification.assembledTree;
  assert.ok(tested, 'the gate verification records the assembled tree it ran on');
  assert.equal(tested.baseline, baseline);
  assert.deepEqual(tested.participants.map((entry: any) => [entry.ref, entry.commit]), [[alpha.ref, alpha.commit], [beta.ref, beta.commit]]);
  for (const ancestor of [baseline, alpha.commit, beta.commit]) {
    assert.equal(git(['merge-base', '--is-ancestor', ancestor, tested.head], repo), '', `${ancestor} is in the tested tree`);
  }
  assert.equal(store.getTicket(slug, alpha.ref).submission.wave.gate.verification.assembledTree.head, tested.head, 'the tested tree is persisted with the gate');

  // The gate left the shared checkout exactly where it was and cleaned up its scratch tree.
  assert.equal(head(repo), staleHead);
  assert.equal(git(['branch', '--show-current'], repo), 'stale-local-branch');
  assert.equal(git(['status', '--porcelain'], repo), '');
  assert.ok(!fs.existsSync(alphaVerifier.observed().cwd), 'the assembled gate tree is removed after the gate');
  assert.doesNotMatch(git(['worktree', 'list', '--porcelain'], repo), new RegExp(path.basename(path.dirname(alphaVerifier.observed().cwd))));
});

test('SQ-495: a singleton wave gate runs on the reported baseline plus the candidate, not the candidate worktree', () => {
  const { repo } = makeDivergedRepo('singleton');
  const { slug } = store.ensureProject(repo);
  store.setBoardConfig(slug, { integrationMode: 'local', integrationBranch: 'main' });
  const verifiers = fs.mkdtempSync(path.join(os.tmpdir(), 'sq495-verifiers-'));
  const verifier = writeVerifier(verifiers, 'solo', {
    present: ['main-fix.txt', 'solo.txt'],
    absent: ['stale-only.txt'],
    contains: [['version.txt', '0.9.1']],
  });
  const solo = submitCandidate(slug, repo, {
    name: 'solo',
    files: ['solo.txt'],
    verify: verifier.command,
    edit: (worktree) => fs.writeFileSync(path.join(worktree, 'solo.txt'), 'solo candidate\n'),
  });
  const { baseline } = advanceMainAndDivergeCheckout(repo);

  const assembled = store.assembleSubmissionWave(slug, [solo.ref]);

  assert.equal(assembled.ok, true, `${assembled.reason}: ${assembled.message} solo saw ${JSON.stringify(verifier.observed())}`);
  assert.equal(assembled.gate.state, 'gate_passed');
  assert.deepEqual(verifier.observed().failures, []);
  assert.notEqual(verifier.observed().cwd, fs.realpathSync(solo.worktree), 'the gate never runs in the candidate worktree');
  assert.equal(assembled.gate.verification.assembledTree.baseline, baseline);
  assert.deepEqual(assembled.gate.verification.assembledTree.participants.map((entry: any) => entry.ref), [solo.ref]);
});

test('SQ-495: participants that conflict on the assembled tree refuse the gate with the conflicting paths and keep their candidates', () => {
  const { repo } = makeDivergedRepo('conflict');
  const { slug } = store.ensureProject(repo);
  store.setBoardConfig(slug, { integrationMode: 'local', integrationBranch: 'main' });
  const verifiers = fs.mkdtempSync(path.join(os.tmpdir(), 'sq495-verifiers-'));
  const verifier = writeVerifier(verifiers, 'never', { present: [] });
  const first = submitCandidate(slug, repo, {
    name: 'first',
    files: ['shared.txt'],
    verify: verifier.command,
    edit: (worktree) => fs.writeFileSync(path.join(worktree, 'shared.txt'), SHARED_BASE.replace('shared line 5', 'first rewrite of line 5')),
  });
  const second = submitCandidate(slug, repo, {
    name: 'second',
    files: ['shared.txt'],
    verify: verifier.command,
    edit: (worktree) => fs.writeFileSync(path.join(worktree, 'shared.txt'), SHARED_BASE.replace('shared line 5', 'second rewrite of line 5')),
  });

  const assembled = store.assembleSubmissionWave(slug, [first.ref, second.ref]);

  assert.equal(assembled.ok, false);
  assert.equal(assembled.reason, 'assembled_wave_conflict');
  assert.deepEqual(assembled.conflictedPaths, ['shared.txt']);
  assert.match(assembled.message, new RegExp(second.ref));
  assert.equal(verifier.observed(), null, 'no verifier runs on a tree that could not be assembled');
  for (const ref of [first.ref, second.ref]) {
    const stored = store.getTicket(slug, ref);
    assert.equal(stored.submission.commit, ref === first.ref ? first.commit : second.commit);
    assert.equal(stored.submission.wave, undefined, 'a refused assembly records no wave on the candidate');
  }
  assert.equal(git(['status', '--porcelain'], repo), '');
});
