'use strict';
// SQ-137: one topic shard of the former hooks.test.ts, split so the runner can spread its tests
// across workers. Shared setup and helpers live in ./_hooks-fixture.ts; the tests are moved unchanged.
import {
  test,
  assert,
  os,
  fs,
  path,
  crypto,
  execFileSync,
  spawn,
  store,
  worktrees,
  BOARD_PATH,
  slug,
  FORCE_BYPASS,
  REPEATED_COMMAND_WARN,
  INLINE_WORK_NUDGE,
  GUARD_TASK_OUTPUT,
  GUARD_SHARED_CHECKOUT_GIT,
  RETIRED_SCOUT,
  runHookOutput,
  runHook,
  windowsShortPath,
  gitFixture,
  completeCheckoutCreation,
  fixtureTicket,
  addStopTicket,
  fixtureState,
  HOOKS,
  GUARD_PEER,
} from './_hooks-fixture.js';

// SQ-128/SQ-227: the guard must key on git as the INVOCATION, never on `git` or the project path as a
// substring. The fixture checkout deliberately sits under a `Code/github.com/...` path so every allowed
// case below passes the real shared-checkout path as an ordinary argument: a substring matcher would
// resolve it to the shared checkout and refuse.
test('shared-checkout git guard: a checkout path used as an argument is allowed while git targets in it are refused', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-shared-checkout-'));
  const projectPath = path.join(sandbox, 'Code', 'github.com', 'poindexter12', 'loadout');
  fs.mkdirSync(projectPath, { recursive: true });
  gitFixture(['init', '-b', 'main', '--quiet'], projectPath);
  gitFixture(['config', 'user.email', 'sidequest@example.invalid'], projectPath);
  gitFixture(['config', 'user.name', 'Sidequest Tests'], projectPath);
  fs.writeFileSync(path.join(projectPath, 'fixture.txt'), 'fixture\n');
  gitFixture(['add', '.'], projectPath);
  gitFixture(['commit', '--quiet', '-m', 'fixture'], projectPath);

  const projectSlug = store.ensureProject(projectPath).slug;
  const ticket = addStopTicket('shared checkout git guard', undefined, projectSlug);
  const sessionId = `shared-checkout-${++fixtureState.sqSeq}`;
  const prepared = store.prepareDispatch(projectSlug, ticket.ref, { allowUnscoped: true, sessionId, sharedTree: false });
  const agentId = `shared-checkout-agent-${fixtureState.sqSeq}`;
  const agentName = `shared-checkout-parent-${fixtureState.sqSeq}`;
  assert.equal(store.recordDispatchLaunch(projectSlug, ticket.ref, {
    sessionId,
    token: prepared.token,
    executor: prepared.ticket.dispatchExecutor,
    agentName,
  }).ok, true);
  const assignedWorktree = worktrees.namedWorktreePath(projectPath, agentId);
  assert.equal(store.bindDispatchWorktreeCreation(projectSlug, sessionId, assignedWorktree).ok, true);
  gitFixture(['worktree', 'add', '--detach', assignedWorktree], projectPath);
  completeCheckoutCreation(projectSlug, sessionId, assignedWorktree);
  assert.equal(store.bindDispatchAgent(sessionId, prepared.ticket.dispatchExecutor, agentId, agentName, assignedWorktree).ok, true);
  assert.equal(store.claimTicket(projectSlug, ticket.ref, 'shared-checkout-parent', {
    sessionId,
    token: prepared.token,
    executor: prepared.ticket.dispatchExecutor,
  }).ok, true);

  try {
    const payload = {
      session_id: sessionId,
      agent_type: prepared.ticket.dispatchExecutor,
      agent_id: agentId,
      agent_name: agentName,
      tool_name: 'Bash',
      cwd: assignedWorktree,
    };
    const run = (command: string) => runHookOutput(GUARD_SHARED_CHECKOUT_GIT, { ...payload, tool_input: { command } });
    // Every case is recorded rather than asserted one at a time: a false refusal and a missed refusal are
    // different defects, and stopping at the first one hides whichever cases come after it.
    const wrong: string[] = [];

    for (const [label, command] of [
      // The original SQ-128 report: the exact --project form the briefing tells executors to use.
      ['--project argument', `node ${path.join(sandbox, 'sidequest-launcher.js')} verify ${ticket.ref} --project ${projectPath}`],
      // SQ-227: a scratchpad path encodes `github` for every repo under ~/Code/github.com/.
      ['github scratchpad path', `ls ${path.join(sandbox, 'claude-503', '-Users-joese-Code-github-com-poindexter12-loadout')}`],
      // SQ-227: an install path containing `github` (aqua-github-copilot-cli).
      ['github install path', `ls ${path.join(sandbox, 'installs', 'aqua-github-copilot-cli')} ${projectPath}`],
      // Read-only git against the shared checkout stays available for review.
      ['read-only git -C', `git -C ${projectPath} log --oneline -1`],
      // The briefing's own sync step passes the shared checkout to a non-mutating git subcommand.
      ['git fetch argument', `git fetch ${projectPath} main`],
      // A command-looking string inside a quoted argument is text, not an invocation.
      ['quoted pseudo-command', `node note.js --message "cleanup; git -C ${projectPath} reset --hard"`],
      // Mutating git in the executor's own worktree is the whole point of the dispatch.
      ['own worktree commit', 'git commit -m scoped'],
      ['own worktree update-ref', `git update-ref refs/sidequest/${ticket.ref} HEAD`],
    ] as const) {
      if (run(command) !== null) wrong.push(`falsely refused - ${label}: ${command}`);
    }

    for (const [label, command] of [
      ['git -C the shared checkout', `git -C ${projectPath} commit -m forbidden`],
      ['cd into the shared checkout', `cd ${projectPath} && git reset --hard`],
      ['cd with an intervening command', `cd ${projectPath} && echo staged && git commit -m forbidden`],
      ['a later invocation after a read-only one', `cd ${projectPath} && git status --short && git clean -fd`],
    ] as const) {
      const blocked = run(command);
      const reason = String(blocked?.hookSpecificOutput?.permissionDecisionReason || '');
      if (blocked?.hookSpecificOutput?.permissionDecision !== 'deny') wrong.push(`not refused - ${label}: ${command}`);
      else if (!/refusing a mutating git command against the shared checkout/.test(reason)
        || !/ordinary argument, such as --project <path> or git fetch <path>, is not refused/.test(reason)) {
        wrong.push(`inaccurate refusal text - ${label}: ${reason}`);
      }
    }
    assert.deepEqual(wrong, [], `shared-checkout git guard misjudged ${wrong.length} case(s):\n${wrong.join('\n')}`);
  } finally {
    gitFixture(['worktree', 'remove', '--force', assignedWorktree], projectPath);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('pre-tool hook: an unbound helper can restore only one declared file to HEAD', () => {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-helper-revert-'));
  fs.mkdirSync(path.join(projectPath, 'lib'));
  const allowedPath = path.join(projectPath, 'lib', 'allowed.js');
  const outsidePath = path.join(projectPath, 'lib', 'outside.js');
  const committedContent = 'export const guard = true;\n';
  fs.writeFileSync(allowedPath, committedContent);
  fs.writeFileSync(outsidePath, committedContent);
  gitFixture(['init', '-b', 'main', '--quiet'], projectPath);
  gitFixture(['config', 'user.email', 'sidequest@example.invalid'], projectPath);
  gitFixture(['config', 'user.name', 'Sidequest Tests'], projectPath);
  gitFixture(['add', 'lib/allowed.js', 'lib/outside.js'], projectPath);
  gitFixture(['commit', '--quiet', '-m', 'fixture'], projectPath);
  fs.writeFileSync(allowedPath, 'export const guard = false;\n');
  fs.writeFileSync(outsidePath, 'export const guard = false;\n');

  const project = store.ensureProject(projectPath).slug;
  const parent = store.createTicket(project, { title: 'revert owner', category: 'debugging', files: ['lib/allowed.js'], source: 'cli' });
  const sibling = store.createTicket(project, { title: 'revert sibling', category: 'debugging', files: ['lib/sibling.js'], source: 'cli' });
  const sessionId = `helper-revert-${++fixtureState.sqSeq}`;
  for (const [ticket, agentName] of [[parent, 'revert-owner'], [sibling, 'revert-sibling']] as const) {
    const prepared = store.prepareDispatch(project, ticket.ref, { allowUnscoped: true, sessionId, sharedTree: true });
    assert.equal(store.recordDispatchLaunch(project, ticket.ref, {
      sessionId, token: prepared.token, executor: prepared.ticket.dispatchExecutor, agentName,
    }).ok, true);
    assert.equal(store.bindDispatchAgent(sessionId, prepared.ticket.dispatchExecutor, `${agentName}-id`, agentName).ok, true);
    assert.equal(store.claimTicket(project, ticket.ref, `${agentName}-claim`, {
      sessionId, token: prepared.token, executor: prepared.ticket.dispatchExecutor,
    }).ok, true);
  }

  const unbound = {
    session_id: sessionId,
    agent_id: `unbound-helper-${fixtureState.sqSeq}`,
    agent_type: 'general-purpose',
    cwd: projectPath,
    tool_name: 'Write',
    tool_input: { file_path: allowedPath, content: committedContent },
  };
  const editRestore = runHookOutput(FORCE_BYPASS, {
    ...unbound,
    tool_name: 'Edit',
    tool_input: { file_path: allowedPath, old_string: 'export const guard = false;\n', new_string: committedContent },
  });
  assert.equal(editRestore, null);
  assert.equal(runHookOutput(FORCE_BYPASS, unbound), null);
  assert.deepEqual(Buffer.from(unbound.tool_input.content), execFileSync('git', ['show', 'HEAD:lib/allowed.js'], { cwd: projectPath }));

  const smuggled = runHookOutput(FORCE_BYPASS, {
    ...unbound,
    tool_input: { file_path: allowedPath, content: 'export const guard = "smuggled";\n' },
  });
  assert.equal(smuggled.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(smuggled.hookSpecificOutput.permissionDecisionReason, /No active ticket is bound to acting agent/);

  if (process.platform === 'win32') {
    const aliasProjectPath = windowsShortPath(projectPath);
    if (aliasProjectPath.toLowerCase() !== projectPath.toLowerCase()) {
      const aliasAllowed = runHookOutput(FORCE_BYPASS, {
        ...unbound,
        tool_input: { file_path: path.join(aliasProjectPath, 'lib', 'allowed.js'), content: committedContent },
      });
      assert.equal(aliasAllowed, null);

      const aliasOutside = runHookOutput(FORCE_BYPASS, {
        ...unbound,
        tool_input: { file_path: path.join(aliasProjectPath, 'lib', 'outside.js'), content: committedContent },
      });
      assert.equal(aliasOutside.hookSpecificOutput.permissionDecision, 'deny');
      assert.match(aliasOutside.hookSpecificOutput.permissionDecisionReason, /No active ticket is bound to acting agent/);
    }
  }
});

test('pre-tool hook: ordinary subagents without a dispatch stay outside the helper scope guard', () => {
  const out = runHookOutput(FORCE_BYPASS, {
    session_id: `ordinary-${++fixtureState.sqSeq}`,
    agent_id: `ordinary-helper-${fixtureState.sqSeq}`,
    agent_type: 'general-purpose',
    tool_name: 'Write',
    tool_input: { file_path: path.join(BOARD_PATH, 'outside.js') },
  });
  assert.equal(out, null);
});

test('pre-tool hook: an unregistered project backgrounds a third-party agent instead of denying it', () => {
  // dispatchAdmission returns 'no-project' for any cwd with no registered board, which is every
  // project before its first Board MCP call. SQ-402: ordinary agents are no longer refused anywhere,
  // so a plugin agent such as sg:spec-interviewer runs here exactly as it does on a routed board.
  const tool_input = { subagent_type: 'sg:spec-interviewer', isolation: 'worktree', mode: 'acceptEdits', prompt: 'Interview me about the spec.' };
  const unregistered = runHookOutput(FORCE_BYPASS, {
    cwd: path.join(os.tmpdir(), 'sq-hooks-fixtures', 'never-registered'),
    tool_name: 'Agent',
    tool_input,
  }, { CLAUDE_PROJECT_DIR: '' });
  assert.equal(unregistered.hookSpecificOutput.permissionDecision, undefined, 'ordinary agents are not denied');
  assert.deepEqual(unregistered.hookSpecificOutput.updatedInput, { ...tool_input, run_in_background: true },
    'only run_in_background changes: mode, isolation and the absent model are left alone');

  const routed = runHookOutput(FORCE_BYPASS, { cwd: BOARD_PATH, tool_name: 'Agent', tool_input });
  assert.equal(routed.hookSpecificOutput.permissionDecision, undefined);
  assert.deepEqual(routed.hookSpecificOutput.updatedInput, { ...tool_input, run_in_background: true });
});

test('pre-tool hook: an ordinary agent carrying a Sidequest marker or briefing is denied', () => {
  for (const prompt of [
    ` \n\t[${RETIRED_SCOUT}]\nImplement the change.`,
    'Implement SQ-402.\n[sidequest-route model=opus effort=high]',
  ]) {
    const marked = runHookOutput(FORCE_BYPASS, {
      cwd: BOARD_PATH,
      tool_name: 'Agent',
      tool_input: { subagent_type: 'implementation-agent', isolation: 'worktree', prompt },
    });
    const reason = marked.hookSpecificOutput.permissionDecisionReason;
    assert.equal(marked.hookSpecificOutput.permissionDecision, 'deny', prompt);
    assert.match(reason, /not a Sidequest executor but carries a dispatch briefing or \[sidequest-\.\.\.\] marker/);
    assert.match(reason, /exact executor dispatch returned/);
  }
});

test('pre-tool hook: Sidequest-named agent types keep the exact-executor deny', () => {
  for (const subagent_type of ['sidequest:sidequest-exec-bogus', 'other:sidequest-exec-high']) {
    const out = runHookOutput(FORCE_BYPASS, {
      cwd: BOARD_PATH, tool_name: 'Agent', tool_input: { subagent_type, prompt: 'Quick lookup.' },
    });
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', subagent_type);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /Sidequest/, subagent_type);
  }
});

test('pre-tool hook: the foreground list passes listed types through, project replacing user', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-foreground-'));
  const userHome = path.join(root, 'user-claude');
  const project = path.join(root, 'project');
  fs.mkdirSync(userHome, { recursive: true });
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  const writeJson = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value));
  const spawnType = (subagent_type: string) => runHookOutput(FORCE_BYPASS, {
    cwd: project, tool_name: 'Agent', tool_input: { subagent_type, prompt: 'Interview me.' },
  }, { CLAUDE_PROJECT_DIR: project, CLAUDE_CONFIG_DIR: userHome, SIDEQUEST_CLAUDE_HOME: '' });
  try {
    writeJson(path.join(userHome, 'settings.json'), { sidequest: { foregroundAgents: ['sg:spec-interviewer'] } });
    assert.equal(spawnType('sg:spec-interviewer'), null, 'a user-listed type passes through untouched');
    assert.equal(spawnType('other:agent').hookSpecificOutput.updatedInput.run_in_background, true);

    writeJson(path.join(project, '.claude', 'settings.json'), { sidequest: { foregroundAgents: ['other:agent'] } });
    assert.equal(spawnType('other:agent'), null, 'the project list applies');
    assert.equal(spawnType('sg:spec-interviewer').hookSpecificOutput.updatedInput.run_in_background, true,
      'the project list replaces the user list rather than merging with it');

    writeJson(path.join(project, '.claude', 'settings.local.json'), { sidequest: { foregroundAgents: [] } });
    assert.equal(spawnType('other:agent').hookSpecificOutput.updatedInput.run_in_background, true,
      'an explicit empty local list overrides the shared project list');
    assert.equal(spawnType('statusline-setup'), null, 'built-in harness utilities stay foreground regardless');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pre-tool hook keeps builtin models and rejects an unprepared dispatch executor', () => {
  const dispatch = runHookOutput(FORCE_BYPASS, {
    tool_name: 'Agent',
    tool_input: {
      subagent_type: 'sidequest-exec-dispatch', model: 'fable', name: 'sq210-dispatch',
      prompt: 'work SQ-210\n[sidequest-route model=codex-gpt-5-6-terra effort=high]',
    },
  });
  assert.equal(dispatch.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(dispatch.hookSpecificOutput.permissionDecisionReason, /requires the exact prepared FIRST action briefing command/);

  const builtIn = runHookOutput(FORCE_BYPASS, {
    tool_name: 'Agent',
    tool_input: { subagent_type: 'sidequest-exec-high', model: 'opus', name: 'sq210-builtin' },
  });
  assert.equal(builtIn.hookSpecificOutput.updatedInput.model, 'opus');
  assert.equal(builtIn.hookSpecificOutput.updatedInput.mode, 'bypassPermissions');

  const haiku = runHookOutput(FORCE_BYPASS, {
    tool_name: 'Agent',
    tool_input: { subagent_type: 'sidequest-exec-medium', model: 'haiku', name: 'sq210-haiku' },
  });
  assert.equal(haiku.hookSpecificOutput.updatedInput.model, 'haiku');
  assert.equal(haiku.hookSpecificOutput.updatedInput.mode, 'bypassPermissions');

  for (const subagent_type of ['sidequest-native-sq-210-gpt-5-6-terra', 'sidequest-ticket-sq-584-haiku-b37fffcb']) {
    const out = runHookOutput(FORCE_BYPASS, { tool_name: 'Agent', tool_input: { subagent_type, prompt: 'work SQ-210' } });
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /unknown Sidequest agent type|invalid or retired/);
  }
});

test('pre-tool hook: malformed input fails soft', () => {
  const out = execFileSync(process.execPath, [FORCE_BYPASS], {
    input: '{"tool_input":',
    encoding: 'utf8',
    env: process.env,
  });
  assert.strictEqual(out, '');
});

test('task-output guard: blocks Sidequest native task identities and dispatched names', () => {
  const reason = 'native Agent results arrive automatically. Use pulse <ref> / changes --since for liveness. Never TaskStop an executor; it ends on its own.';
  const direct = runHookOutput(GUARD_TASK_OUTPUT, {
    tool_name: 'TaskOutput', tool_input: { task_id: 'sidequest-exec-dispatch@session-abc' },
  });
  assert.equal(direct.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(direct.hookSpecificOutput.permissionDecisionReason, new RegExp(reason.replace(/[<>]/g, '\\$&')));

  const ticket = fixtureTicket('task-output mapped launch', 'sonnet', 'high');
  const sessionId = `task-output-${Date.now()}`;
  const agentName = 'friendly-launch-name';
  const agentId = 'native-task@session-sidequest-guard';
  const prepared = store.prepareDispatch(slug, ticket.ref, { allowUnscoped: true, sessionId });
  assert.equal(store.recordDispatchLaunch(slug, ticket.ref, {
    sessionId, token: prepared.token, executor: prepared.ticket.dispatchExecutor, agentName,
  }).ok, true);
  assert.equal(store.bindDispatchAgent(sessionId, prepared.ticket.dispatchExecutor, agentId, agentName).ok, true);

  for (const tool_input of [{ task_id: agentName }, { id: agentId }]) {
    const out = runHookOutput(GUARD_TASK_OUTPUT, { session_id: sessionId, tool_name: 'TaskOutput', tool_input });
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  }
});

test('task-output guard: leaves background task IDs and malformed unrelated input alone', () => {
  for (const tool_input of [
    { task_id: 'build-123' },
    { id: 'unrelated-SQ-439-process' },
    { task_id: {} },
  ]) {
    assert.strictEqual(runHookOutput(GUARD_TASK_OUTPUT, { tool_name: 'TaskOutput', tool_input }), null);
  }
});

test('task-output guard: executor identity variants bypass the main-thread guard', () => {
  for (const identity of [
    { agent_id: 'executor' }, { agentId: 'executor' }, { agent_type: 'sidequest-exec-high' }, { agentType: 'sidequest-exec-high' },
  ]) {
    assert.strictEqual(runHookOutput(GUARD_TASK_OUTPUT, {
      tool_name: 'TaskOutput', ...identity, tool_input: { task_id: 'sidequest-exec-dispatch@session-abc' },
    }), null);
  }
});

test('pre-tool repeated-command hook ignores main-thread and unrelated subagent calls', () => {
  assert.equal(runHookOutput(REPEATED_COMMAND_WARN, { tool_name: 'Bash', agent_id: 'main-thread', tool_input: { command: 'npm test' } }), null);
  assert.equal(runHookOutput(REPEATED_COMMAND_WARN, { tool_name: 'Bash', agent_type: 'explore', agent_id: 'other-agent', tool_input: { command: 'npm test' } }), null);
});

// SQ-390: the hook's counter lives in a host-global directory, `<os.tmpdir()>/sidequest-repeated-
// command-warn/<encodeURIComponent(agent_id)>`, that nothing ever clears. Keying it by
// `Date.now()` made these tests depend on no other process on the host having used the same
// millisecond: a key that is neither unique nor private, so a counter that already held two hits
// made the first call warn (main-push run 41333570717). Every repeated-command test now takes a
// random identity AND its own tmpdir, so the hook's store starts empty however dirty the host is.
function repeatedCommandFixture(prefix: string) {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-repeated-command-'));
  return {
    agentId: `${prefix}-${crypto.randomUUID()}`,
    env: { TMPDIR: stateDirectory, TMP: stateDirectory, TEMP: stateDirectory },
  };
}

// The host store that the hook falls back to when nothing redirects its tmpdir. Only the
// regression test below writes here, to prove the redirect holds.
const repeatedCommandHostStateDir = path.join(os.tmpdir(), 'sidequest-repeated-command-warn');

test('pre-tool repeated-command hook counts per agent in its own state directory however dirty the host store is', () => {
  const { agentId, env } = repeatedCommandFixture('repeated-command-contaminated');
  const payload = { tool_name: 'Bash', agent_type: 'sidequest-exec-high', agent_id: agentId, tool_input: { command: 'npm run test' } };
  // Exactly the state CI must have held: two prior hits for this key, no warning issued yet.
  fs.mkdirSync(repeatedCommandHostStateDir, { recursive: true });
  const contaminated = path.join(repeatedCommandHostStateDir, encodeURIComponent(agentId));
  fs.writeFileSync(contaminated, JSON.stringify({ command: 'npm run test', count: 2, lastWarning: 0 }));
  try {
    // Without the redirect the hook reads that file, counts 3, and warns on the first call.
    assert.equal(runHookOutput(REPEATED_COMMAND_WARN, payload, env), null);
    assert.equal(runHookOutput(REPEATED_COMMAND_WARN, payload, env), null);
    assert.match(runHook(REPEATED_COMMAND_WARN, payload, env), /you have run this exact command 3 times/);
  } finally {
    fs.rmSync(contaminated, { force: true });
  }
});

test('pre-tool repeated-command hook warns on the third repeat and every fifth after', () => {
  const { agentId, env } = repeatedCommandFixture('repeated-command');
  const payload = { tool_name: 'Bash', agent_type: 'sidequest-exec-high', agent_id: agentId, tool_input: { command: 'npm   run\n test' } };
  assert.equal(runHookOutput(REPEATED_COMMAND_WARN, payload, env), null);
  assert.equal(runHookOutput(REPEATED_COMMAND_WARN, { ...payload, tool_input: { command: 'npm run test' } }, env), null);
  const third = runHook(REPEATED_COMMAND_WARN, payload, env);
  assert.equal(third, 'sidequest: you have run this exact command 3 times; if you are waiting on something, run it with run_in_background and let the completion notification wake you — polling burns ~14s and ~60k tokens per call');
  for (let i = 0; i < 4; i += 1) assert.equal(runHookOutput(REPEATED_COMMAND_WARN, payload, env), null);
  assert.match(runHook(REPEATED_COMMAND_WARN, payload, env), /you have run this exact command 3 times/);
  assert.equal(runHookOutput(REPEATED_COMMAND_WARN, { ...payload, tool_input: { command: 'npm run typecheck' } }, env), null);
  assert.equal(runHookOutput(REPEATED_COMMAND_WARN, { ...payload, tool_input: { command: 'npm run typecheck' } }, env), null);
  assert.match(runHook(REPEATED_COMMAND_WARN, { ...payload, tool_input: { command: 'npm run typecheck' } }, env), /you have run this exact command 3 times/);
});

test('pre-tool repeated-command hook warns for PowerShell commands', () => {
  const { agentId, env } = repeatedCommandFixture('repeated-command-powershell');
  const payload = { tool_name: 'PowerShell', agent_type: 'sidequest-exec-high', agent_id: agentId, tool_input: { command: 'npm test' } };
  assert.equal(runHookOutput(REPEATED_COMMAND_WARN, payload, env), null);
  assert.equal(runHookOutput(REPEATED_COMMAND_WARN, payload, env), null);
  assert.match(runHook(REPEATED_COMMAND_WARN, payload, env), /polling burns ~14s and ~60k tokens per call/);
});

test('pre-tool inline-work hook makes board dispatch the default for solo work', () => {
  const session_id = `inline-solo-${Date.now()}`;
  const output = runHookOutput(INLINE_WORK_NUDGE, {
    session_id, cwd: BOARD_PATH, tool_name: 'Write', tool_input: {},
  });
  assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(output.hookSpecificOutput.additionalContext, output.systemMessage, 'the nudge must reach the model, not only the terminal');
  assert.match(output.systemMessage, /^sidequest: 0 reads \/ 1 commands this session, no board interaction\./);
  assert.match(output.systemMessage, /Multi-file work defaults to board dispatch\./);
  assert.match(output.systemMessage, /offer dispatch, or name why inline serves the user better than an executor/i);
  assert.ok(Buffer.byteLength(output.systemMessage, 'utf8') <= 768, 'the PreToolUse nudge must fit its context budget');
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
    session_id, cwd: BOARD_PATH, tool_name: 'Write', tool_input: {},
  }), null);
});

test('pre-tool inline-work hook nudges prolonged investigations with live counts', () => {
  const session_id = `inline-investigation-${Date.now()}`;
  const payload = { session_id, cwd: BOARD_PATH, tool_name: 'Read', tool_input: {} };
  for (let readActions = 1; readActions < 8; readActions += 1) assert.equal(runHookOutput(INLINE_WORK_NUDGE, payload), null);
  const firstInvestigationNudge = runHookOutput(INLINE_WORK_NUDGE, payload);
  assert.match(firstInvestigationNudge.systemMessage, /^sidequest: 8 reads \/ 0 commands this session, no board interaction\./);
  assert.ok(Buffer.byteLength(firstInvestigationNudge.systemMessage, 'utf8') <= 768, 'the PreToolUse investigation nudge must fit its context budget');
  for (let readActions = 9; readActions < 24; readActions += 1) assert.equal(runHookOutput(INLINE_WORK_NUDGE, payload), null);
  const escalation = runHookOutput(INLINE_WORK_NUDGE, payload);
  assert.match(escalation.systemMessage, /^sidequest: 24 reads \/ 0 commands this session, no board interaction\. You have continued after an earlier reminder\./);
  assert.ok(Buffer.byteLength(escalation.systemMessage, 'utf8') <= 768, 'the repeated PreToolUse nudge must fit its context budget');
});

test('pre-tool inline-work hook escalates substantive work at widening intervals', () => {
  const session_id = `inline-escalation-${Date.now()}`;
  const payload = { session_id, cwd: BOARD_PATH, tool_name: 'Write', tool_input: {} };
  assert.match(runHookOutput(INLINE_WORK_NUDGE, payload).systemMessage, /1 commands this session/);
  for (let substantiveActions = 2; substantiveActions < 4; substantiveActions += 1) assert.equal(runHookOutput(INLINE_WORK_NUDGE, payload), null);
  assert.match(runHookOutput(INLINE_WORK_NUDGE, payload).systemMessage, /0 reads \/ 4 commands this session/);
  for (let substantiveActions = 5; substantiveActions < 12; substantiveActions += 1) assert.equal(runHookOutput(INLINE_WORK_NUDGE, payload), null);
  assert.match(runHookOutput(INLINE_WORK_NUDGE, payload).systemMessage, /0 reads \/ 12 commands this session/);
  for (let substantiveActions = 13; substantiveActions < 36; substantiveActions += 1) assert.equal(runHookOutput(INLINE_WORK_NUDGE, payload), null);
  assert.match(runHookOutput(INLINE_WORK_NUDGE, payload).systemMessage, /0 reads \/ 36 commands this session/);
});

test('pre-tool inline-work hook nudges the second native Agent spawn at widening intervals', () => {
  const session_id = `inline-native-agent-${Date.now()}`;
  const payload = { session_id, cwd: BOARD_PATH, tool_name: 'Agent', tool_input: { subagent_type: 'Explore' } };
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, payload), null);
  const secondNativeAgentNudge = runHookOutput(INLINE_WORK_NUDGE, payload);
  assert.ok(secondNativeAgentNudge, 'the second native Agent spawn must nudge');
  assert.match(secondNativeAgentNudge.systemMessage, /^sidequest: 2 native subagents this session;/);
  assert.match(secondNativeAgentNudge.systemMessage, /native Explore\/general-purpose inherits the session model/);
  assert.match(secondNativeAgentNudge.systemMessage, /codebase-exploration, research, spike-investigation/);
  assert.ok(Buffer.byteLength(secondNativeAgentNudge.systemMessage, 'utf8') <= 768, 'the native Agent nudge must fit its context budget');
  for (let nativeAgentSpawns = 3; nativeAgentSpawns < 6; nativeAgentSpawns += 1) assert.equal(runHookOutput(INLINE_WORK_NUDGE, payload), null);
  assert.match(runHookOutput(INLINE_WORK_NUDGE, payload).systemMessage, /^sidequest: 6 native subagents this session;/);
});

test('pre-tool inline-work hook treats Sidequest executor spawns as board interaction', () => {
  const session_id = `inline-sidequest-agent-${Date.now()}`;
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
    session_id, cwd: BOARD_PATH, tool_name: 'Agent', tool_input: { subagent_type: 'sidequest-exec-readonly-medium' },
  }), null);
  for (let readActions = 0; readActions < 8; readActions += 1) {
    assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
      session_id, cwd: BOARD_PATH, tool_name: 'Read', tool_input: {},
    }), null);
  }
  for (let substantiveActions = 0; substantiveActions < 4; substantiveActions += 1) {
    assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
      session_id, cwd: BOARD_PATH, tool_name: 'Write', tool_input: {},
    }), null);
  }
  const nativePayload = { session_id, cwd: BOARD_PATH, tool_name: 'Agent', tool_input: { subagent_type: 'Explore' } };
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, nativePayload), null);
  const nativeAgentNudge = runHookOutput(INLINE_WORK_NUDGE, nativePayload);
  assert.ok(nativeAgentNudge, 'native spawns after a Sidequest executor spawn must still nudge');
  assert.match(nativeAgentNudge.systemMessage, /^sidequest: 2 native subagents this session;/);
});

test('pre-tool inline-work hook nudges native Agent spawns after board interaction', () => {
  const session_id = `inline-native-after-board-${Date.now()}`;
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
    session_id, cwd: BOARD_PATH, tool_name: 'mcp__plugin_sidequest_board__claim', tool_input: {},
  }), null);
  const payload = { session_id, cwd: BOARD_PATH, tool_name: 'Agent', tool_input: {} };
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, payload), null);
  const nativeAgentNudge = runHookOutput(INLINE_WORK_NUDGE, payload);
  assert.ok(nativeAgentNudge, 'native Agent spawns must nudge even after a board interaction');
  assert.match(nativeAgentNudge.systemMessage, /^sidequest: 2 native subagents this session;/);
});

test('pre-tool inline-work hook keeps bounded transcript lookups inline-safe', () => {
  const output = runHookOutput(INLINE_WORK_NUDGE, {
    session_id: `inline-transcript-${Date.now()}`,
    cwd: BOARD_PATH,
    prompt: 'Find the session transcript entry for this claim.',
    tool_name: 'Bash',
    tool_input: { command: 'node -p "process.argv.slice(1, 2)[0]" transcript --limit 1' },
  });
  assert.equal(output, null);
});

test('pre-tool inline-work hook records activity without injecting repeat reminders after board interaction', () => {
  const session_id = `inline-advisory-${Date.now()}`;
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
    session_id, cwd: BOARD_PATH, tool_name: 'mcp__plugin_sidequest_board__claim', tool_input: {},
  }), null);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
      session_id, cwd: BOARD_PATH, tool_name: i % 2 ? 'Read' : 'Write', tool_input: {},
    }), null);
  }
});

test('pre-tool inline-work nudge stays quiet after a board interaction', () => {
  const session_id = `inline-board-${Date.now()}`;
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
    session_id, cwd: BOARD_PATH, tool_name: 'mcp__plugin_sidequest_board__claim', tool_input: {},
  }), null);
  for (let i = 0; i < 12; i += 1) {
    assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
      session_id, cwd: BOARD_PATH, tool_name: 'Read', tool_input: {},
    }), null);
  }
  const cliSession = `inline-cli-${Date.now()}`;
  assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
    session_id: cliSession, cwd: BOARD_PATH, tool_name: 'Bash',
    tool_input: { command: 'node "C:/plugins/sidequest/bin/sidequest.js" list' },
  }), null);
  for (let i = 0; i < 12; i += 1) {
    assert.equal(runHookOutput(INLINE_WORK_NUDGE, {
      session_id: cliSession, cwd: BOARD_PATH, tool_name: 'Glob', tool_input: {},
    }), null);
  }
});

test('pre-tool inline-work nudge ignores subagent identity variants and routing-disabled boards', () => {
  for (const identity of [
    { agent_id: 'executor' }, { agentId: 'executor' }, { agent_type: 'sidequest-exec-high' }, { agentType: 'sidequest-exec-high' },
  ]) {
    const subagent = { session_id: `inline-subagent-${Date.now()}`, cwd: BOARD_PATH, ...identity, tool_name: 'Read', tool_input: {} };
    for (let i = 0; i < 12; i += 1) assert.equal(runHookOutput(INLINE_WORK_NUDGE, subagent), null);
  }

  store.setProjectRouting(slug, 'disabled');
  try {
    const disabled = { session_id: `inline-disabled-${Date.now()}`, cwd: BOARD_PATH, tool_name: 'Read', tool_input: {} };
    for (let i = 0; i < 12; i += 1) assert.equal(runHookOutput(INLINE_WORK_NUDGE, disabled), null);
  } finally {
    store.setProjectRouting(slug, 'enabled');
  }
});

// US-8 Q6: only the orchestrating session answers a question, and a sidequest marker must name a real
// question on the board. Each fixture is its own project, so its questions route nowhere else.
const questionLog = require('../lib/store/question-log.js');
const GUARD_ANSWER = path.join(HOOKS, 'guard-answer-caller.js');
const STAMP_SENT = path.join(HOOKS, 'stamp-sent-message.js');
const BIND_RUNTIME_IDENTITY_HOOK = path.join(HOOKS, 'bind-runtime-identity.js');

function guardQuestionFixture(label: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sq-q6-guard-${label}-`));
  const projectSlug = store.ensureProject(dir).slug;
  const qdir = questionLog.questionLogDir(projectSlug);
  const ticket = addStopTicket(`Q6 guard ${label} fixture`, {}, projectSlug);
  const asked = questionLog.askQuestion(qdir, {
    ref: ticket.ref,
    ticketId: ticket.id,
    header: 'Schema',
    text: 'Which schema should the migration target?',
    blocking: true,
    ownerSession: `q6-guard-${label}-owner`,
  });
  assert.strictEqual(asked.ok, true, asked.message);
  const questionMarker = `[sidequest:question ${ticket.ref} ${asked.seq} qid=${asked.qid} blocking=y reply-to=q6-exec]`;
  return { dir, projectSlug, qdir, ticket, asked, questionMarker };
}

function denyReason(output: any): string | null {
  if (output?.hookSpecificOutput?.permissionDecision !== 'deny') return null;
  return String(output.hookSpecificOutput.permissionDecisionReason || '');
}

test('US-8 Q6: answer is refused from any subagent agent_id and allowed for the orchestrating session', () => {
  const answerInput = { ref: 'SQ-1', text: 'Use the v2 schema' };
  for (const toolName of ['mcp__plugin_sidequest_board__answer', 'mcp__sidequest__answer']) {
    const refused = denyReason(runHookOutput(GUARD_ANSWER, {
      tool_name: toolName,
      agent_id: 'q6-executor-agent',
      agent_type: 'sidequest-exec-xhigh',
      tool_input: answerInput,
    }));
    assert.ok(refused, `${toolName} from a subagent is denied`);
    assert.match(refused!, /an executor cannot answer its own or a sibling's question/);
  }
  // `claude --agent <name>` gives the main thread an agent_type but never an agent_id.
  assert.strictEqual(runHookOutput(GUARD_ANSWER, {
    tool_name: 'mcp__plugin_sidequest_board__answer',
    agent_type: 'orchestrator',
    tool_input: answerInput,
  }), null, 'the orchestrating session may answer');
  assert.strictEqual(runHookOutput(GUARD_ANSWER, {
    tool_name: 'mcp__plugin_sidequest_board__ask',
    agent_id: 'q6-executor-agent',
    tool_input: answerInput,
  }), null, 'other board tools are untouched');
});

// SQ-440: the guard is only as strong as the hooks.json matcher that routes calls to it. A matcher naming
// one namespace let a directly registered board server (`mcp__sidequest__*`) reach `answer` unguarded.
// Claude Code reads a matcher of only letters, digits, `_` and `|` as exact names, anything else as a
// regex; the regex is anchored here so the check can only be stricter than the runtime.
function hookMatcherMatches(matcher: string, toolName: string): boolean {
  if (matcher === '' || matcher === '*') return true;
  if (/^[A-Za-z0-9_|]+$/.test(matcher)) return matcher.split('|').includes(toolName);
  return new RegExp(`^(?:${matcher})$`).test(toolName);
}

test('SQ-440: every tool name the answer guard denies is routed to it by its hooks.json matcher', () => {
  const config = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8'));
  const entries = config.hooks.PreToolUse.filter((entry: any) =>
    entry.hooks.some((hook: any) => String(hook.command).includes('/hooks/guard-answer-caller.js')));
  assert.equal(entries.length, 1, 'exactly one PreToolUse entry runs guard-answer-caller.js');
  const matcher = String(entries[0].matcher);

  // The board server's own name (src/lib/mcp.ts SERVER_NAME) and the plugin's `board` server key.
  const candidates = ['plugin_sidequest_board', 'sidequest'].flatMap((ns) =>
    ['answer', 'ask', 'claim'].map((tool) => `mcp__${ns}__${tool}`));
  const handled = candidates.filter((toolName) => denyReason(runHookOutput(GUARD_ANSWER, {
    tool_name: toolName,
    agent_id: 'sq-440-executor-agent',
    tool_input: { ref: 'SQ-1', text: 'self answer' },
  })));
  assert.deepStrictEqual(handled, ['mcp__plugin_sidequest_board__answer', 'mcp__sidequest__answer'],
    'the guard denies answer under both registrations and nothing else');
  for (const toolName of handled) {
    assert.ok(hookMatcherMatches(matcher, toolName), `hooks.json matcher "${matcher}" routes ${toolName} to the answer guard`);
  }
  for (const toolName of candidates.filter((name) => !handled.includes(name))) {
    assert.ok(!hookMatcherMatches(matcher, toolName), `hooks.json matcher "${matcher}" does not spawn the guard for ${toolName}`);
  }
});

// SQ-441: the SQ-440 agreement check, generalised to a script wired under several PreToolUse entries.
// Returns how many entries would spawn `script` for `toolName`; 0 means the guard never sees the call.
function preToolUseRoutes(script: string, toolName: string): number {
  const config = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8'));
  return config.hooks.PreToolUse.filter((entry: any) =>
    entry.hooks.some((hook: any) => String(hook.command).includes(`/hooks/${script}`))
    && hookMatcherMatches(String(entry.matcher), toolName)).length;
}

const BOARD_NAMESPACES = ['plugin_sidequest_board', 'sidequest'];

test('SQ-441: force-exec-bypass denies subagent closeout update and force remove under both board registrations, and hooks.json routes each one to it exactly once', () => {
  const subagent = { agent_id: 'sq-441-closeout-child', agent_type: 'general-purpose' };
  const probe = { ref: 'SQ-1', project: 'p', force: true, status: 'todo' };
  const candidates = [...BOARD_NAMESPACES, 'other_server'].flatMap((ns) =>
    ['update', 'remove', 'claim', 'comment'].map((tool) => `mcp__${ns}__${tool}`));
  const handled = candidates.filter((toolName) => denyReason(runHookOutput(FORCE_BYPASS, {
    ...subagent, tool_name: toolName, tool_input: probe,
  })));
  assert.deepStrictEqual(handled, [
    'mcp__plugin_sidequest_board__update', 'mcp__plugin_sidequest_board__remove',
    'mcp__sidequest__update', 'mcp__sidequest__remove',
  ], 'the guard denies update and force remove under both registrations and nothing else');

  for (const ns of BOARD_NAMESPACES) {
    const removed = denyReason(runHookOutput(FORCE_BYPASS, {
      ...subagent, tool_name: `mcp__${ns}__remove`, tool_input: { ref: 'SQ-1', force: true },
    }));
    assert.match(String(removed), /subagents cannot force-remove/, `${ns} force remove is the remove branch`);
    assert.equal(runHookOutput(FORCE_BYPASS, {
      ...subagent, tool_name: `mcp__${ns}__remove`, tool_input: { ref: 'SQ-1' },
    }), null, `${ns} remove without force reaches the handler`);
    assert.equal(runHookOutput(FORCE_BYPASS, {
      tool_name: `mcp__${ns}__remove`, tool_input: { ref: 'SQ-1', force: true },
    }), null, `${ns} force remove from the main thread reaches the handler`);
    const updated = denyReason(runHookOutput(FORCE_BYPASS, {
      ...subagent, tool_name: `mcp__${ns}__update`, tool_input: { ref: 'SQ-1', files: ['x'] },
    }));
    assert.match(String(updated), /subagents cannot update closeout fields/, `${ns} closeout update is the update branch`);
  }

  // A deny branch is dead unless hooks.json spawns the guard for that tool. SQ-441 found remove unrouted.
  for (const toolName of [...handled, 'mcp__plugin_sidequest_board__dispatch', 'mcp__sidequest__dispatch']) {
    assert.equal(preToolUseRoutes('force-exec-bypass.js', toolName), 1,
      `hooks.json routes ${toolName} to force-exec-bypass exactly once`);
  }
  for (const toolName of candidates.filter((name) => !handled.includes(name))) {
    assert.equal(preToolUseRoutes('force-exec-bypass.js', toolName), 0, `hooks.json does not spawn force-exec-bypass for ${toolName}`);
  }
});

function sq441DispatchedProject(label: string) {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), `sq-441-${label}-`));
  fs.writeFileSync(path.join(projectPath, 'README.md'), 'fixture\n');
  gitFixture(['init', '-b', 'main', '--quiet'], projectPath);
  gitFixture(['config', 'user.email', 'sidequest@example.invalid'], projectPath);
  gitFixture(['config', 'user.name', 'Sidequest Tests'], projectPath);
  gitFixture(['add', 'README.md'], projectPath);
  gitFixture(['commit', '--quiet', '-m', 'fixture'], projectPath);
  const project = store.ensureProject(projectPath).slug;
  const ticket = store.createTicket(project, { title: `SQ-441 ${label} fixture`, category: 'debugging', files: ['README.md'], source: 'cli' });
  const sessionId = `sq-441-${label}-${++fixtureState.sqSeq}`;
  const prepared = store.prepareDispatch(project, ticket.ref, { allowUnscoped: true, sessionId, sharedTree: true });
  const executor = prepared.ticket.dispatchExecutor;
  const agentName = `sq-441-${label}-worker`;
  assert.equal(store.recordDispatchLaunch(project, ticket.ref, { sessionId, token: prepared.token, executor, agentName }).ok, true);
  return { projectPath, project, ticket, sessionId, prepared, executor, agentName };
}

test('SQ-441: the own-ticket dispatch guard refuses an executor dispatching its own ticket under both board registrations', () => {
  const fx = sq441DispatchedProject('dispatch');
  const agentId = `${fx.agentName}-id`;
  assert.equal(store.bindDispatchAgent(fx.sessionId, fx.executor, agentId, fx.agentName).ok, true);
  for (const ns of BOARD_NAMESPACES) {
    const refused = denyReason(runHookOutput(FORCE_BYPASS, {
      session_id: fx.sessionId,
      agent_id: agentId,
      agent_type: fx.executor,
      cwd: fx.projectPath,
      tool_name: `mcp__${ns}__dispatch`,
      tool_input: { ref: fx.ticket.ref, project: fx.projectPath },
    }));
    assert.match(String(refused), new RegExp(`refusing to dispatch ${fx.ticket.ref} from its active executor`),
      `mcp__${ns}__dispatch of the executor's own ticket is refused`);
  }
});

test('SQ-441: the claim hook binds runtime identity for a directly registered board server, and hooks.json routes every board tool to it', () => {
  const fx = sq441DispatchedProject('claim');
  const agentId = 'sq-441-claim-direct-agent';
  assert.equal(runHook(BIND_RUNTIME_IDENTITY_HOOK, {
    session_id: fx.sessionId,
    agent_id: agentId,
    agent_type: fx.executor,
    cwd: fx.projectPath,
    tool_name: 'mcp__sidequest__claim',
    tool_input: {
      ref: fx.ticket.ref,
      project: fx.projectPath,
      by: fx.agentName,
      executor: fx.executor,
      tokenFile: fx.prepared.ticket.dispatch.tokenFile,
    },
  }), '');
  assert.equal(store.getTicket(fx.project, fx.ticket.ref).dispatch.agentId, agentId,
    'mcp__sidequest__claim binds the observed agent exactly as the plugin-namespace claim does');

  for (const ns of BOARD_NAMESPACES) {
    for (const tool of ['claim', 'comment', 'submit', 'done']) {
      assert.equal(preToolUseRoutes('bind-runtime-identity.js', `mcp__${ns}__${tool}`), 1,
        `hooks.json routes mcp__${ns}__${tool} to bind-runtime-identity exactly once`);
    }
  }
  for (const toolName of ['mcp__other_server__claim', 'mcp__sidequest_other__claim', 'Bash']) {
    assert.equal(preToolUseRoutes('bind-runtime-identity.js', toolName), 0, `hooks.json does not spawn bind-runtime-identity for ${toolName}`);
  }
});

test('US-8 Q6: guard-peer-message refuses a marker naming no question and any answer marker sent by an executor', () => {
  const fx = guardQuestionFixture('peer');
  const send = (message: string, extra: Record<string, unknown> = {}) => runHookOutput(GUARD_PEER, {
    tool_name: 'SendMessage',
    cwd: fx.dir,
    tool_input: { to: 'main', message },
    ...extra,
  });

  assert.strictEqual(send(`${fx.questionMarker} Which schema?`, { agent_id: 'q6-exec-agent' }), null,
    'an executor may send the question marker ask returned');

  const forged = denyReason(send(`[sidequest:question ${fx.ticket.ref} Q9 qid=q_zzzzzzzz_abcdef blocking=y reply-to=q6-exec] made up`,
    { agent_id: 'q6-exec-agent' }));
  assert.ok(forged, 'a marker whose qid is unknown to the board is denied');
  assert.match(forged!, /names no question on this board/);

  const answered = questionLog.answerQuestion(fx.qdir, { ref: fx.ticket.ref, question: fx.asked.qid, text: 'Use v2' });
  assert.strictEqual(answered.ok, true, answered.message);
  const answerMarker = `[sidequest:answer ${fx.ticket.ref} ${answered.seq} qid=${answered.qid} aid=${answered.aid}]`;
  const selfAnswer = denyReason(send(`${answerMarker} Use v2`, { agent_id: 'q6-exec-agent' }));
  assert.ok(selfAnswer, 'an executor sending an answer marker is denied');
  assert.match(selfAnswer!, /executor cannot send an answer marker/);

  assert.strictEqual(runHookOutput(GUARD_PEER, {
    tool_name: 'SendMessage',
    cwd: fx.dir,
    tool_input: { to: 'q6-exec', message: `${answerMarker} Use v2` },
  }), null, 'the orchestrating session may send the answer marker answer returned');
});

test('US-8 Q6: the sent stamper records an answer SendMessage by aid and ignores unmarked messages', () => {
  const fx = guardQuestionFixture('stamp');
  const answered = questionLog.answerQuestion(fx.qdir, { ref: fx.ticket.ref, question: fx.asked.qid, text: 'Use v2' });
  assert.strictEqual(answered.ok, true, answered.message);
  const stamp = (message: string) => runHookOutput(STAMP_SENT, {
    tool_name: 'SendMessage',
    session_id: 'q6-guard-stamp-owner',
    cwd: fx.dir,
    tool_input: { to: 'q6-exec', message },
  });

  assert.strictEqual(stamp('plain steering, no marker'), null, 'the stamper writes no hook output');
  assert.deepStrictEqual(questionLog.findQuestion(fx.qdir, fx.asked.qid).sent, [], 'an unmarked message stamps nothing');

  stamp(`[sidequest:answer ${fx.ticket.ref} ${answered.seq} qid=${answered.qid} aid=${answered.aid}] Use v2`);
  const sent = questionLog.findQuestion(fx.qdir, fx.asked.qid).sent;
  assert.deepStrictEqual(sent.map((record: any) => [record.to, record.aid]), [['q6-exec', answered.aid]],
    'the answer SendMessage is stamped against its aid and recipient');
});

export {};
