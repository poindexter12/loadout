import './_temp-cleanup.js';
import './_sidequest-install-fixture.js';
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// SQ-496, observed on SQ-494: a test-only fix had to add its
// .release/unreleased/<REF>.md fragment, and that fragment alone then counted
// as the non-test side of the change, so completion demanded a negative
// control that nothing could run (no test reads a release fragment). The
// executor's waiver "[sidequest:negative-control] waived: <reason>" was then
// refused as malformed, because only whitespace was accepted after "waived".

const SIDEQUEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-negative-control-fragment-home-'));
const PROJECT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-negative-control-fragment-project-'));
process.env.SIDEQUEST_HOME = SIDEQUEST_HOME;
process.env.CLAUDE_PROJECT_DIR = PROJECT_DIR;

const store = require('../lib/store.js');

function git(arguments_: string[]) {
  return execFileSync('git', arguments_, { cwd: PROJECT_DIR, encoding: 'utf8', windowsHide: true }).trim();
}

git(['init', '-b', 'main']);
git(['config', 'user.name', 'Sidequest Test']);
git(['config', 'user.email', 'sidequest-test@example.invalid']);
fs.mkdirSync(path.join(PROJECT_DIR, 'lib'), { recursive: true });
fs.mkdirSync(path.join(PROJECT_DIR, 'test'), { recursive: true });
fs.mkdirSync(path.join(PROJECT_DIR, '.release', 'unreleased'), { recursive: true });
fs.writeFileSync(path.join(PROJECT_DIR, 'lib', 'fixture.js'), 'module.exports = 1;\n');
fs.writeFileSync(path.join(PROJECT_DIR, 'test', 'fixture.test.js'), 'module.exports = 1;\n');
fs.writeFileSync(path.join(PROJECT_DIR, '.release', 'unreleased', '.gitkeep'), '');
git(['add', '.']);
git(['commit', '-m', 'base']);

const { slug } = store.ensureProject(PROJECT_DIR);
const codingNormal = store.getCategory('coding.normal');
store.setCategory(Object.assign({}, codingNormal, { route: { model: 'sonnet', effort: 'medium' }, fallback: null }));

// Spelled through a variable so diff-based test-name extraction never reads
// these fixture-authoring lines as a real test definition in this file.
const fixtureTestDefinition = 'test';
const VERIFY_COMPLETE = '[sidequest:verify-complete] passed: fixture verification passed.';

function resetFixtureTree() {
  git(['checkout', '--', 'lib/fixture.js', 'test/fixture.test.js']);
  git(['clean', '-fdq', '--', '.release/unreleased']);
}

function claimedTicket(by: string, files: string[]) {
  const ticket = store.createTicket(slug, {
    title: 'negative control fragment fixture',
    description: 'Where: negative-control fragment fixture. Contract: a release fragment is not the non-test side of a change. Verify: inspect completion.',
    category: 'coding.normal',
    files,
    source: 'test',
  });
  const prepared = store.prepareDispatch(slug, ticket.ref, { sharedTree: true, sessionId: `${ticket.ref}-session` });
  assert.equal(store.recordDispatchLaunch(slug, ticket.ref, {
    token: prepared.token,
    executor: prepared.ticket.dispatchExecutor,
    sessionId: `${ticket.ref}-session`,
    agentName: prepared.ticket.dispatch.launchName,
    source: 'test',
  }).ok, true);
  assert.equal(store.claimTicket(slug, ticket.ref, by, {
    token: prepared.token,
    executor: prepared.ticket.dispatchExecutor,
    sessionId: `${ticket.ref}-session`,
    source: 'test',
  }).ok, true);
  return ticket;
}

function writeTestAndFragment(ref: string) {
  fs.writeFileSync(path.join(PROJECT_DIR, 'test', 'fixture.test.js'), `${fixtureTestDefinition}('asserts the fixture value', () => {});\n`);
  fs.writeFileSync(path.join(PROJECT_DIR, '.release', 'unreleased', `${ref}.md`), '---\nsidequest: patch\n---\n\nTest-only fix.\n');
}

test('a test-only change whose only non-test file is its release fragment needs no negative control', () => {
  resetFixtureTree();
  const by = 'sq-496-fragment-only';
  const ticket = claimedTicket(by, ['test/fixture.test.js']);
  writeTestAndFragment(ticket.ref);

  const completion = store.addComment(slug, ticket.ref, { by, body: VERIFY_COMPLETE, source: 'mcp' });
  assert.equal(completion.ok, true, completion.message);
});

test('a release fragment beside a real code change still demands a negative control', () => {
  resetFixtureTree();
  const by = 'sq-496-fragment-plus-code';
  const ticket = claimedTicket(by, ['lib/fixture.js', 'test/fixture.test.js']);
  writeTestAndFragment(ticket.ref);
  fs.writeFileSync(path.join(PROJECT_DIR, 'lib', 'fixture.js'), 'module.exports = 2;\n');

  const refusal = store.addComment(slug, ticket.ref, { by, body: VERIFY_COMPLETE, source: 'mcp' });
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_required', refusal.message);
  assert.match(refusal.message, /release fragments under \.release\/unreleased\/ do not count as non-test/);
  assert.match(refusal.message, /"waived: <reason>" is accepted too/);
});

function completeWithWaiver(by: string, waiver: string) {
  const ticket = claimedTicket(by, ['lib/fixture.js', 'test/fixture.test.js']);
  fs.writeFileSync(path.join(PROJECT_DIR, 'lib', 'fixture.js'), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(PROJECT_DIR, 'test', 'fixture.test.js'), `${fixtureTestDefinition}('asserts the fixture value', () => {});\n`);
  const recorded = store.addComment(slug, ticket.ref, { by, body: waiver, source: 'mcp' });
  assert.equal(recorded.ok, true, recorded.message);
  return store.addComment(slug, ticket.ref, { by, body: VERIFY_COMPLETE, source: 'mcp' });
}

test('a waiver written as "waived: <reason>" is accepted', () => {
  resetFixtureTree();
  const completion = completeWithWaiver('sq-496-waiver-colon', '[sidequest:negative-control] waived: the non-test change is a refactor that no test can tell apart from the base');
  assert.equal(completion.ok, true, completion.message);
});

test('a waiver written as "waived <reason>" is still accepted', () => {
  resetFixtureTree();
  const completion = completeWithWaiver('sq-496-waiver-space', '[sidequest:negative-control] waived the non-test change is a refactor that no test can tell apart from the base');
  assert.equal(completion.ok, true, completion.message);
});

test('a "waived:" waiver with a short reason is refused as too short, not malformed', () => {
  resetFixtureTree();
  const refusal = completeWithWaiver('sq-496-waiver-colon-short', '[sidequest:negative-control] waived: refactor');
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_waiver_too_short', refusal.message);
});

test('a word merely starting with "waived" is not a waiver', () => {
  resetFixtureTree();
  const refusal = completeWithWaiver('sq-496-waiver-glued', '[sidequest:negative-control] waivedthe non-test change is a refactor that no test can tell apart');
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_required', refusal.message);
});
