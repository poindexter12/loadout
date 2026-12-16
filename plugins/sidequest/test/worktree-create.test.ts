import './_temp-cleanup.js';
import './_sidequest-install-fixture.js';
import './_hook-runtime.js';
'use strict';

// SQ-498. Spawning the exact spec dispatch returned failed in WorktreeCreate with
// `worktree lease refused creation: dispatch_binding_unavailable`, intermittently and then on every spawn
// while the board was contended. The refused attempts were left `prepared` with no terminal record, so the
// Agent PreToolUse hook had never recorded their launch: its ticket-lock wait (up to 30s) outlived Claude
// Code's 10s hook deadline, a `busy` (or any other non-ok) launch record was ignored, and a killed or
// ignoring hook let the spawn through. WorktreeCreate binds only a launched dispatch, so it found nothing and
// said "unavailable", and its own busy ticket lock read the same way.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SIDEQUEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-worktree-create-home-'));
process.env.SIDEQUEST_HOME = SIDEQUEST_HOME;

const store = require('../lib/store.js');
const agentsync = require('../lib/agentsync.js');
const worktrees = require('../lib/worktrees.js');

const HOOKS = path.join(__dirname, '..', 'hooks');
const WORKTREE_CREATE = path.join(HOOKS, 'worktree-create.js');
const FORCE_BYPASS = path.join(HOOKS, 'force-exec-bypass.js');

function initRepo(prefix: string) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Sidequest Test']);
  git(['config', 'user.email', 'sidequest-test@example.invalid']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'worktree-create fixture\n');
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  return repo;
}

const PROJECT = initRepo('sq-worktree-create-project-');
const { slug } = store.ensureProject(PROJECT);
const CATEGORY = 'sq498-isolated-edit';
store.setCategory({ id: CATEGORY, name: CATEGORY, route: { model: 'sonnet', effort: 'medium' }, fallback: null, enabled: true });

let seq = 0;
function preparedTicket(title: string) {
  const sessionId = `sq498-session-${++seq}`;
  const ticket = store.createTicket(slug, { title, category: CATEGORY, files: ['README.md'], source: 'test' });
  const prepared = store.prepareDispatch(slug, ticket.ref, { sessionId });
  assert.equal(prepared.ticket.dispatch.sharedTree, false, 'the fixture dispatch must be isolated, so WorktreeCreate owns its checkout');
  return { ticket, prepared, sessionId };
}

// A ticket file lock held by a live owner: this test process, which the hook child sees as alive.
function holdTicketLock(ticketId: string) {
  const lockPath = store.ticketLockPath(slug, ticketId);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'sq498-held-by-test' }));
  return () => fs.rmSync(lockPath, { force: true });
}

function runWorktreeCreate(sessionId: string, name: string, env: Record<string, string> = {}) {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [WORKTREE_CREATE], {
    input: JSON.stringify({ hook_event_name: 'WorktreeCreate', name, session_id: sessionId, cwd: PROJECT }),
    encoding: 'utf8',
    env: { ...process.env, SIDEQUEST_HOME, ...env },
    windowsHide: true,
    timeout: 60_000,
  });
  return { ...result, elapsedMs: Date.now() - startedAt };
}

test('SQ-498: PreToolUse refuses a dispatch spawn whose launch it could not record, inside the 10s hook deadline', () => {
  const { ticket, prepared, sessionId } = preparedTicket('launch record under a held ticket lock');
  const spawn = {
    subagent_type: prepared.ticket.dispatchExecutor,
    name: prepared.ticket.dispatch.launchName,
    description: prepared.ticket.dispatch.description,
    prompt: agentsync.renderDispatchStub(prepared.ticket, PROJECT),
  };
  const release = holdTicketLock(prepared.ticket.id);
  let result;
  const startedAt = Date.now();
  try {
    result = spawnSync(process.execPath, [FORCE_BYPASS], {
      input: JSON.stringify({ session_id: sessionId, tool_name: 'Agent', tool_input: spawn, cwd: PROJECT }),
      encoding: 'utf8',
      env: { ...process.env, SIDEQUEST_HOME },
      windowsHide: true,
      timeout: 60_000,
    });
  } finally {
    release();
  }
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.status, 0, `the hook must answer, not crash: ${result.stderr}`);
  const output = result.stdout.trim() ? JSON.parse(result.stdout) : null;
  assert.equal(
    output?.hookSpecificOutput?.permissionDecision,
    'deny',
    `an unrecorded launch must not spawn: it would only reach WorktreeCreate's dispatch_binding_unavailable. Hook output: ${result.stdout} ${result.stderr}`,
  );
  assert.match(output.hookSpecificOutput.permissionDecisionReason, new RegExp(`${ticket.ref}'s launch could not be recorded \\(busy\\)`));
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /retry this same spawn/);
  assert.ok(elapsedMs < 9_000, `the refusal took ${elapsedMs}ms; Claude Code kills a 10s hook, and a killed PreToolUse hook allows the spawn`);
  const after = store.getTicket(slug, ticket.ref);
  assert.equal(after.dispatch.outcome, 'prepared', 'the refused spawn leaves the dispatch prepared for a retry');
  assert.ok(!after.dispatch.launchedAt);

  // With the lock free, the very same spawn records its launch and is allowed.
  const retry = JSON.parse(execFileSync(process.execPath, [FORCE_BYPASS], {
    input: JSON.stringify({ session_id: sessionId, tool_name: 'Agent', tool_input: spawn, cwd: PROJECT }),
    encoding: 'utf8',
    env: { ...process.env, SIDEQUEST_HOME },
  }));
  assert.equal(retry.hookSpecificOutput.permissionDecision, undefined, JSON.stringify(retry));
  assert.equal(store.getTicket(slug, ticket.ref).dispatch.outcome, 'launched');
});

test('SQ-498: WorktreeCreate names a dispatch whose launch was never recorded instead of a bare dispatch_binding_unavailable', () => {
  const { ticket, sessionId } = preparedTicket('prepared but never launched');
  const refusal = runWorktreeCreate(sessionId, 'sq498-unlaunched');
  assert.notEqual(refusal.status, 0, 'there is still nothing launched to bind');
  assert.match(refusal.stderr, /worktree lease refused creation: dispatch_binding_unavailable/);
  assert.ok(
    refusal.stderr.includes(`${ticket.ref} is still prepared: the Agent PreToolUse hook never recorded its launch`),
    `the refusal must say which dispatch it found and why it could not bind, which is the orchestrator's only interface here: ${refusal.stderr}`,
  );
  assert.equal(store.getTicket(slug, ticket.ref).dispatch.outcome, 'prepared');
});

test('SQ-498: WorktreeCreate reports a held ticket lock as dispatch_binding_busy and binds the same spawn on retry', () => {
  const { ticket, prepared, sessionId } = preparedTicket('launched binding under a held ticket lock');
  assert.equal(store.recordDispatchLaunch(slug, ticket.ref, {
    token: prepared.token,
    executor: prepared.ticket.dispatchExecutor,
    sessionId,
    agentName: 'sq498-busy-agent',
  }).ok, true);
  // An 8s hook deadline gives the binding a 2s lock wait, which keeps this test short; production keeps 30s.
  const env = { SIDEQUEST_WORKTREE_CREATE_HOOK_TIMEOUT_MS: '8000' };
  const release = holdTicketLock(prepared.ticket.id);
  let refusal;
  try {
    refusal = runWorktreeCreate(sessionId, 'sq498-busy', env);
  } finally {
    release();
  }
  assert.notEqual(refusal.status, 0);
  assert.match(refusal.stderr, /worktree lease refused creation: dispatch_binding_busy/, `a held lock is not an unavailable binding: ${refusal.stderr}`);
  assert.doesNotMatch(refusal.stderr, /dispatch_binding_unavailable/);
  assert.ok(refusal.stderr.includes(`${ticket.ref} launched for this session`), refusal.stderr);
  assert.ok(refusal.elapsedMs < 7_000, `the busy refusal took ${refusal.elapsedMs}ms against an 8s hook deadline`);
  const unbound = store.getTicket(slug, ticket.ref).dispatch;
  assert.equal(unbound.outcome, 'launched', 'a busy refusal neither binds nor rolls back the launched dispatch');
  assert.ok(!unbound.worktree && !unbound.terminalAt);

  const retry = runWorktreeCreate(sessionId, 'sq498-busy-retry', env);
  assert.equal(retry.status, 0, `the retried spawn binds the still-launched dispatch: ${retry.stderr}`);
  const bound = store.getTicket(slug, ticket.ref).dispatch;
  assert.equal(bound.worktreeBindingSource, 'worktree-create');
  assert.equal(fs.realpathSync(retry.stdout.trim()), fs.realpathSync(worktrees.namedWorktreePath(PROJECT, 'sq498-busy-retry')));
});
