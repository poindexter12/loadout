import './_temp-cleanup.js';
import './_sidequest-install-fixture.js';
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// SQ-213: a ';' inside the target or assertion field of a
// [sidequest:negative-control] marker broke the whole-line match (the gate
// used `[^;]+` for those fields), so a target or assertion naming a quoted
// test like `parses "a;b"` was rejected as malformed/missing evidence even
// though the marker reported a genuine non-zero failure. The fix makes the
// field regex tolerant of ';' inside target/assertion by matching the
// remainder up to the LAST "; assertion=" and the LAST "; " before the
// trailing "<command> failed=<n>", which is the real field boundary for the
// documented single-line format.

const SIDEQUEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-negative-control-marker-home-'));
const PROJECT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-negative-control-marker-project-'));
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
fs.writeFileSync(path.join(PROJECT_DIR, 'lib', 'fixture.js'), 'module.exports = 1;\n');
fs.writeFileSync(path.join(PROJECT_DIR, 'test', 'fixture.test.js'), 'module.exports = 1;\n');
git(['add', '.']);
git(['commit', '-m', 'base']);

const { slug } = store.ensureProject(PROJECT_DIR);
const codingNormal = store.getCategory('coding.normal');
store.setCategory(Object.assign({}, codingNormal, { route: { model: 'sonnet', effort: 'medium' }, fallback: null }));

function createClaimedMixedChangeTicket(by: string, files: string[] = ['lib/fixture.js', 'test/fixture.test.js']) {
  const ticket = store.createTicket(slug, {
    title: 'negative control marker fixture',
    description: 'Where: negative-control marker fixture. Contract: accept a target or assertion field containing a semicolon. Verify: inspect completion.',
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
  fs.writeFileSync(path.join(PROJECT_DIR, 'lib', 'fixture.js'), 'module.exports = 2;\n');
  return ticket;
}

function resetFixtureTree() {
  git(['checkout', '--', 'lib/fixture.js', 'test/fixture.test.js']);
}

// Written as `${fixtureTestDefinition}(...)` rather than the literal word
// "test(" so these fixture-authoring lines are never mistaken by
// diff-based test-name extraction for a real `test(...)` definition in
// this file.
const fixtureTestDefinition = 'test';

test('negative control marker whose target contains a semicolon is accepted', () => {
  const matchingTestName = 'parses "a;b" without truncating the target field';
  const by = 'sq-213-target-semicolon';
  const ticket = createClaimedMixedChangeTicket(by);
  fs.writeFileSync(path.join(PROJECT_DIR, 'test', 'fixture.test.js'), `${fixtureTestDefinition}('${matchingTestName}', () => {});\n`);

  const control = [
    `[sidequest:negative-control] target=lib/fixture.js:1 parses "a;b" branch; assertion=${matchingTestName}; npm run test:files test/fixture.test.js failed=1`,
    `[sidequest:negative-control-test] failed ${matchingTestName}`,
  ].join('\n');
  const recorded = store.addComment(slug, ticket.ref, { by, body: control, source: 'mcp' });
  assert.equal(recorded.ok, true, recorded.message);

  const completion = store.addComment(slug, ticket.ref, {
    by,
    body: '[sidequest:verify-complete] passed: fixture verification passed.',
    source: 'mcp',
  });
  assert.equal(completion.ok, true, completion.message);
});

test('negative control marker whose assertion contains a semicolon is accepted', () => {
  resetFixtureTree();
  const matchingTestName = 'reports "x;y" as the failing assertion';
  const by = 'sq-213-assertion-semicolon';
  const ticket = createClaimedMixedChangeTicket(by);
  fs.writeFileSync(path.join(PROJECT_DIR, 'test', 'fixture.test.js'), `${fixtureTestDefinition}('${matchingTestName}', () => {});\n`);

  const control = [
    `[sidequest:negative-control] target=lib/fixture.js:1; assertion=${matchingTestName} expects "x;y"; npm run test:files test/fixture.test.js failed=1`,
    `[sidequest:negative-control-test] failed ${matchingTestName}`,
  ].join('\n');
  const recorded = store.addComment(slug, ticket.ref, { by, body: control, source: 'mcp' });
  assert.equal(recorded.ok, true, recorded.message);

  const completion = store.addComment(slug, ticket.ref, {
    by,
    body: '[sidequest:verify-complete] passed: fixture verification passed.',
    source: 'mcp',
  });
  assert.equal(completion.ok, true, completion.message);
});

test('negative control marker still requires both target and assertion fields', () => {
  resetFixtureTree();
  const matchingTestName = 'still needs a target and an assertion';
  const by = 'sq-213-missing-fields';
  const ticket = createClaimedMixedChangeTicket(by);
  fs.writeFileSync(path.join(PROJECT_DIR, 'test', 'fixture.test.js'), `${fixtureTestDefinition}('${matchingTestName}', () => {});\n`);

  const control = `[sidequest:negative-control] target=; assertion=; npm run test:files test/fixture.test.js failed=1`;
  assert.equal(store.addComment(slug, ticket.ref, { by, body: control, source: 'mcp' }).ok, true);

  const refusal = store.addComment(slug, ticket.ref, {
    by,
    body: '[sidequest:verify-complete] passed: fixture verification passed.',
    source: 'mcp',
  });
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_evidence_required', refusal.message);
});

// SQ-497: a test generated in a loop is named by a template literal, so the
// source holds `renders the ${entry.label} body (${entry.capture})` while
// node --test prints each concrete expansion. The gate accepted only the raw
// template; an executor reporting the runtime name it actually saw failing
// was refused as having left the test unreported.
const loopFixtureSource = [
  "const entries = [{ label: 'json', capture: 'chat.json' }, { label: 'sse', capture: 'stream.sse' }];",
  'for (const entry of entries) {',
  `  ${fixtureTestDefinition}(\`renders the \${entry.label} body byte for byte (\${entry.capture})\`, () => {});`,
  '}',
  '',
].join('\n');

function completeWithControl(by: string, body: string) {
  const ticket = createClaimedMixedChangeTicket(by);
  fs.writeFileSync(path.join(PROJECT_DIR, 'test', 'fixture.test.js'), loopFixtureSource);
  const recorded = store.addComment(slug, ticket.ref, { by, body, source: 'mcp' });
  assert.equal(recorded.ok, true, recorded.message);
  return store.addComment(slug, ticket.ref, {
    by,
    body: '[sidequest:verify-complete] passed: fixture verification passed.',
    source: 'mcp',
  });
}

test('negative control accepts the runtime name of a loop-generated template-literal test', () => {
  resetFixtureTree();
  const completion = completeWithControl('sq-497-template-runtime-name', [
    '[sidequest:negative-control] target=lib/fixture.js:1; assertion=renders the json body byte for byte; npm run test:files test/fixture.test.js failed=2',
    '[sidequest:negative-control-test] failed renders the json body byte for byte (chat.json)',
  ].join('\n'));
  assert.equal(completion.ok, true, completion.message);
});

test('negative control still accepts the raw template name of a loop-generated test', () => {
  resetFixtureTree();
  const completion = completeWithControl('sq-497-template-raw-name', [
    '[sidequest:negative-control] target=lib/fixture.js:1; assertion=renders the json body byte for byte; npm run test:files test/fixture.test.js failed=2',
    '[sidequest:negative-control-test] failed renders the ${entry.label} body byte for byte (${entry.capture})',
  ].join('\n'));
  assert.equal(completion.ok, true, completion.message);
});

test('negative control refuses a runtime name that does not fit the template', () => {
  resetFixtureTree();
  const refusal = completeWithControl('sq-497-template-wrong-name', [
    '[sidequest:negative-control] target=lib/fixture.js:1; assertion=renders the json body byte for byte; npm run test:files test/fixture.test.js failed=2',
    '[sidequest:negative-control-test] failed parses the json header (chat.json)',
  ].join('\n'));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_test_required', refusal.message);
  assert.match(refusal.message, /\$\{\.\.\.\} placeholder/);
});

// SQ-497: a marker missing the ';' before assertion= was refused with a
// generic "must name the broken target and the assertion" message that never
// said which separator or field was wrong.
test('a marker missing the semicolon before assertion= is refused naming that separator', () => {
  resetFixtureTree();
  const refusal = completeWithControl('sq-497-missing-target-semicolon', [
    '[sidequest:negative-control] target=lib/fixture.js:1 assertion=renders the json body byte for byte; npm run test:files test/fixture.test.js failed=2',
    '[sidequest:negative-control-test] failed renders the json body byte for byte (chat.json)',
  ].join('\n'));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_evidence_required', refusal.message);
  assert.match(refusal.message, /a ";" must separate the target field from assertion=/);
  assert.doesNotMatch(refusal.message, /assertion= field is missing/);
});

test('a marker missing the semicolon after the assertion is refused naming that separator', () => {
  resetFixtureTree();
  const refusal = completeWithControl('sq-497-missing-assertion-semicolon', [
    '[sidequest:negative-control] target=lib/fixture.js:1; assertion=renders the json body npm run test:files test/fixture.test.js failed=2',
    '[sidequest:negative-control-test] failed renders the json body byte for byte (chat.json)',
  ].join('\n'));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_evidence_required', refusal.message);
  assert.match(refusal.message, /a ";" must separate the assertion field from <command> failed=<n>/);
});

test('a marker with no assertion= field is refused naming the missing field', () => {
  resetFixtureTree();
  const refusal = completeWithControl('sq-497-missing-assertion-field', [
    '[sidequest:negative-control] target=lib/fixture.js:1; npm run test:files test/fixture.test.js failed=2',
    '[sidequest:negative-control-test] failed renders the json body byte for byte (chat.json)',
  ].join('\n'));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_evidence_required', refusal.message);
  assert.match(refusal.message, /the assertion= field is missing/);
});

test('a marker with a non-numeric failure count is refused naming the count', () => {
  resetFixtureTree();
  const refusal = completeWithControl('sq-497-bad-count', [
    '[sidequest:negative-control] target=lib/fixture.js:1; assertion=renders the json body; npm run test:files test/fixture.test.js failed=two',
    '[sidequest:negative-control-test] failed renders the json body byte for byte (chat.json)',
  ].join('\n'));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, 'negative_control_required', refusal.message);
  assert.match(refusal.message, /failed= must be followed by a whole number, got "failed=two"/);
  assert.doesNotMatch(refusal.message, /target= field is missing/);
});
