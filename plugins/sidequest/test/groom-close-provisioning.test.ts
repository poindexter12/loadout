import './_temp-cleanup.js';
'use strict';
/**
 * SQ-529: groomClose verifies a recorded delivery in a detached scratch checkout at the delivery
 * commit. That checkout was a bare `git worktree add`: it skipped the board's
 * worktreeDependencyPaths and worktreeSetup, which dispatch worktrees and the wave gate tree both
 * honor, so a verify that runs package scripts refused toolchain_missing (SQ-527, delivered as
 * PR #148, could not close). These tests are red on that base:
 *   1. worktreeDependencyPaths: the linked node_modules is present and the verify passes.
 *   2. worktreeSetup: the setup command runs in the scratch checkout before the verify.
 *   3. A provisioning failure refuses as an environment problem, runs no verifier and records
 *      nothing against the submission (the base ran the verify and recorded a failure).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SIDEQUEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-groom-close-provisioning-home-'));
process.env.SIDEQUEST_HOME = SIDEQUEST_HOME;

const store = require('../lib/store.js');
const { makeLandedFixture, landDelivery, pushDelivery } = require('./_landed-delivery-fixture.js');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

// The verify runs an npm script in pkg/, whose manifest declares a dependency. Without an
// installed pkg/node_modules the dependency preflight refuses toolchain_missing before running
// anything; with it, the script requires the dependency and passes.
const PACKAGE_VERIFY = 'cd pkg && npm test';
const FAKE_DEP_SOURCE = "module.exports = 'installed';\n";

function addPackage(fixture: any) {
  git(fixture.repo, ['checkout', '-f', 'main']);
  fs.mkdirSync(path.join(fixture.repo, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(fixture.repo, 'pkg', 'package.json'), `${JSON.stringify({
    name: 'sq-529-fixture',
    private: true,
    dependencies: { 'fake-dep': '1.0.0' },
    scripts: { test: "node -e \"process.exit(require('fake-dep') === 'installed' ? 0 : 1)\"" },
  }, null, 2)}\n`);
  fs.appendFileSync(path.join(fixture.repo, '.gitignore'), 'node_modules/\n');
  git(fixture.repo, ['add', '.gitignore', 'pkg/package.json']);
  git(fixture.repo, ['commit', '-m', 'add package that needs installed dependencies']);
  pushDelivery(fixture, git(fixture.repo, ['rev-parse', 'HEAD']));
}

function installFakeDep(root: string) {
  const dir = path.join(root, 'pkg', 'node_modules', 'fake-dep');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), FAKE_DEP_SOURCE);
}

function deliveredFixture(label: string) {
  const fixture = makeLandedFixture(label, PACKAGE_VERIFY);
  addPackage(fixture);
  const delivery = landDelivery(fixture);
  pushDelivery(fixture, delivery);
  return { fixture, delivery };
}

function groomClose(fixture: any, delivery: string) {
  return store.completeTicketAsControlPlane(fixture.slug, fixture.ticketRef, {
    purpose: 'delivery',
    by: 'groomer',
    reason: 'hand-delivered through a merged PR',
    deliveryCommit: delivery,
    deliveryMethod: 'manual',
  });
}

test('SQ-529: groomClose provisions worktreeDependencyPaths in the recorded-delivery checkout, so the verify passes', () => {
  const { fixture, delivery } = deliveredFixture('dependency-paths');
  installFakeDep(fixture.repo);
  store.setBoardConfig(fixture.slug, { worktreeDependencyPaths: [{ path: 'pkg/node_modules', mode: 'link' }] });

  const closed = groomClose(fixture, delivery);

  assert.strictEqual(closed.ok, true, JSON.stringify({ reason: closed.reason, message: closed.message }));
  const ticket = store.getTicket(fixture.slug, fixture.ticketRef);
  assert.strictEqual(ticket.status, 'done');
  assert.strictEqual(ticket.submission.integration.deliveryCommit, delivery);
  assert.strictEqual(ticket.submission.integration.verify.status, 'passed', 'the verify ran against the linked dependencies');
});

test('SQ-529: groomClose runs worktreeSetup in the recorded-delivery checkout before the verify', () => {
  const { fixture, delivery } = deliveredFixture('worktree-setup');
  const setup = `"${process.execPath}" -e "const fs=require('fs');fs.mkdirSync('pkg/node_modules/fake-dep',{recursive:true});fs.writeFileSync('pkg/node_modules/fake-dep/index.js',${JSON.stringify(FAKE_DEP_SOURCE).replace(/"/g, '\\"')})"`;
  store.setBoardConfig(fixture.slug, { worktreeSetup: setup });

  const closed = groomClose(fixture, delivery);

  assert.strictEqual(closed.ok, true, JSON.stringify({ reason: closed.reason, message: closed.message }));
  const ticket = store.getTicket(fixture.slug, fixture.ticketRef);
  assert.strictEqual(ticket.status, 'done');
  assert.strictEqual(ticket.submission.integration.verify.status, 'passed', 'the setup installed what the verify needs');
  assert.strictEqual(fs.existsSync(path.join(fixture.repo, 'pkg', 'node_modules')), false, 'the setup ran in the scratch checkout, never the user checkout');
});

test('SQ-529: a failed worktreeSetup refuses the recorded delivery as an environment problem without running or recording a verify', () => {
  const { fixture, delivery } = deliveredFixture('setup-fails');
  store.setBoardConfig(fixture.slug, { worktreeSetup: 'exit 7' });

  const refused = groomClose(fixture, delivery);

  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.reason, 'recorded_delivery_environment_problem');
  assert.match(refused.message, /verification checkout setup "exit 7" exited with status 7/);
  assert.match(refused.message, /No verifier ran/);
  const ticket = store.getTicket(fixture.slug, fixture.ticketRef);
  assert.notStrictEqual(ticket.status, 'done');
  assert.strictEqual(ticket.submission.integration, undefined, 'an environment problem records no failed integration against the candidate');
});

test('SQ-529: a configured dependency path missing from the repository refuses as an environment problem', () => {
  const { fixture, delivery } = deliveredFixture('dependency-missing');
  store.setBoardConfig(fixture.slug, { worktreeDependencyPaths: [{ path: 'pkg/node_modules', mode: 'link' }] });

  const refused = groomClose(fixture, delivery);

  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.reason, 'recorded_delivery_environment_problem');
  assert.match(refused.message, /configured worktree dependency path does not exist: pkg\/node_modules/);
  assert.notStrictEqual(store.getTicket(fixture.slug, fixture.ticketRef).status, 'done');
});
