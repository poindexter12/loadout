'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { normalizeObservation } = require('../lib/observability/ingest.js');
const { drainHookSpool } = require('../lib/observability/hook-spool.js');
const { openObservabilityStore } = require('../lib/observability/store.js');
const { canonicalPath } = require('../lib/observability/path-identity.js');
const {
  ENSURE_NOTICE,
  LAUNCH_STAMP,
  LAUNCH_STAMP_STALE_MS,
  buildObservation,
  claimLaunchStamp,
  handle,
  launchEnsureDetached,
  projectMetadata,
  repositoryRoot,
  spool,
  takeEnsureNotice,
  EVENT_MAP,
} = require('../hooks/observability.js');
const { buildStatuslineObservations } = require('../bin/statusline.js');

const NOW = new Date('2026-07-19T10:00:00.000Z');

function accept(observation) {
  const result = normalizeObservation(observation);
  assert.equal(result.accepted, true, `${observation && observation.event_name} rejected: ${JSON.stringify(result.rejectedFields)}`);
}

test('every mapped hook event yields an acceptable canonical observation', () => {
  const payloads = {
    SessionStart: { hook_event_name: 'SessionStart', session_id: 'session-1', source: 'resume', permission_mode: 'default', effort: { level: 'high' } },
    SessionEnd: { hook_event_name: 'SessionEnd', session_id: 'session-1', reason: 'logout' },
    UserPromptSubmit: { hook_event_name: 'UserPromptSubmit', session_id: 'session-1', prompt_id: 'prompt-9', permission_mode: 'acceptEdits' },
    PreToolUse: { hook_event_name: 'PreToolUse', session_id: 'session-1', tool_name: 'Bash', tool_use_id: 'toolu_1', permission_mode: 'default' },
    PostToolUse: { hook_event_name: 'PostToolUse', session_id: 'session-1', tool_name: 'mcp__plugin_sidequest_board__list', tool_use_id: 'toolu_2', status: 'ok' },
    Stop: { hook_event_name: 'Stop', session_id: 'session-1', reason: 'end_turn' },
    SubagentStop: { hook_event_name: 'SubagentStop', session_id: 'session-1', agent_id: 'agent-a', agent_type: 'sidequest-exec-dispatch-high', model: 'gpt-5.6-sol', status: 'completed' },
  };
  for (const [event, payload] of Object.entries(payloads)) {
    const observation = buildObservation({ ...payload, cwd: 'C:\\dev\\eigenwise-public\\loadout' }, NOW);
    assert.equal(observation.event_name, EVENT_MAP[event]);
    assert.equal(observation.attributes.project_name, 'loadout');
    assert.match(observation.project_id, /^[0-9a-f]{64}$/);
    if (event === 'SessionStart') assert.equal(observation.attributes.effort, 'high');
    accept(observation);
  }
});

test('every mapped hook event ingests without schema drops', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-hook-schema-'));
  const store = openObservabilityStore(path.join(dir, 'observability.db'), { outboxEnabled: false });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const payloads = [
    { hook_event_name: 'SessionStart', session_id: 'session-1', permission_mode: 'default', effort: 'medium' },
    { hook_event_name: 'SessionEnd', session_id: 'session-1', reason: 'logout' },
    { hook_event_name: 'UserPromptSubmit', session_id: 'session-1', permission_mode: 'acceptEdits' },
    { hook_event_name: 'PreToolUse', session_id: 'session-1', tool_name: 'mcp__server__read', permission_mode: 'default' },
    { hook_event_name: 'PostToolUse', session_id: 'session-1', tool_name: 'mcp__server__read', status: 'ok' },
    { hook_event_name: 'Stop', session_id: 'session-1', reason: 'end_turn' },
    { hook_event_name: 'SubagentStart', session_id: 'session-1', agent_type: 'worker', model: 'claude-test', effort: 'high' },
    { hook_event_name: 'SubagentStop', session_id: 'session-1', agent_type: 'worker', model: 'claude-test', effort: 'high', status: 'completed' },
    { hook_event_name: 'TaskCompleted', session_id: 'session-1', task_status: 'completed' },
  ];
  for (const payload of payloads) store.ingest(buildObservation(payload, NOW));
  assert.equal(store.database.prepare("SELECT COUNT(*) AS count FROM observation WHERE event_name = 'schema_drop'").get().count, 0);
});
test('session start emits the project basename and cwd hash, never the path itself', () => {
  const cwd = 'C:\\dev\\eigenwise-public\\loadout';
  const observation = buildObservation({
    hook_event_name: 'SessionStart', session_id: 'session-1', source: 'startup', cwd,
  }, NOW);
  assert.equal(observation.attributes.project_name, 'loadout');
  assert.match(observation.project_id, /^[0-9a-f]{64}$/);
  const serialized = JSON.stringify(observation);
  assert.equal(serialized.includes('eigenwise-public'), false, 'full path leaked into the observation');
  assert.equal(serialized.includes('C:\\\\dev'), false, 'path prefix leaked into the observation');
  accept(observation);

  const nameless = buildObservation({ hook_event_name: 'SessionStart', session_id: 'session-1', source: 'startup' }, NOW);
  assert.equal(nameless.attributes.project_name, undefined);
  assert.equal(nameless.project_id, undefined);
});

test('post-tool observations re-announce their project after an observer restart', () => {
  const observation = buildObservation({
    hook_event_name: 'PostToolUse',
    session_id: 'session-1',
    tool_name: 'Bash',
    cwd: 'C:\\dev\\eigenwise-public\\loadout',
  }, NOW);
  assert.equal(observation.attributes.project_name, 'loadout');
  assert.match(observation.project_id, /^[0-9a-f]{64}$/);
  accept(observation);
});

function temporaryTree(t, name) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-repo-identity-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, name);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

test('every working directory inside one repository reports as that repository', (t) => {
  const root = temporaryTree(t, 'sample-repo');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const nested = path.join(root, 'apps', 'gui');
  fs.mkdirSync(nested, { recursive: true });

  const alias = path.join(path.dirname(root), `${path.basename(root)}-alias`);
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.rmSync(alias, { recursive: true, force: true }));

  assert.equal(repositoryRoot(nested), root);
  assert.deepEqual(projectMetadata(nested), projectMetadata(root));
  assert.deepEqual(projectMetadata(alias), projectMetadata(root));
  assert.equal(projectMetadata(nested).project_name, 'sample-repo');
  assert.equal(projectMetadata(root).project_id, sha256(canonicalPath(root)));
});

test('canonical paths preserve missing segments after resolving their existing ancestor', (t) => {
  const root = temporaryTree(t, 'path-identity');
  fs.mkdirSync(root, { recursive: true });
  const alias = path.join(path.dirname(root), `${path.basename(root)}-alias`);
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.rmSync(alias, { recursive: true, force: true }));

  assert.equal(
    canonicalPath(path.join(alias, 'missing', 'child')),
    canonicalPath(path.join(root, 'missing', 'child')),
  );
  assert.equal(
    canonicalPath(path.join(root, 'Missing', 'Child'), 'win32'),
    canonicalPath(path.join(root, 'missing', 'child'), 'win32'),
  );
});

test('a linked worktree or submodule reports as its main worktree, never as agent-<hash>', (t) => {
  const root = temporaryTree(t, 'sample-repo');
  const gitDir = path.join(root, '.git');
  const worktreeGitDir = path.join(gitDir, 'worktrees', 'agent-ab53c815804ab49dd');
  fs.mkdirSync(worktreeGitDir, { recursive: true });
  fs.writeFileSync(path.join(worktreeGitDir, 'commondir'), '../..\n');
  const worktree = path.join(root, '.claude', 'worktrees', 'agent-ab53c815804ab49dd');
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${worktreeGitDir.replaceAll('\\', '/')}\n`);

  assert.deepEqual(projectMetadata(worktree), projectMetadata(root));
  assert.deepEqual(projectMetadata(path.join(worktree, 'plugins', 'workbench')), projectMetadata(root));

  const submodule = path.join(root, 'vendor', 'shared');
  fs.mkdirSync(path.join(gitDir, 'modules', 'shared'), { recursive: true });
  fs.mkdirSync(submodule, { recursive: true });
  fs.writeFileSync(path.join(submodule, '.git'), 'gitdir: ../../.git/modules/shared\n');
  assert.deepEqual(projectMetadata(submodule), projectMetadata(root));
});

test('project identity falls back to the directory itself outside a readable repository', (t) => {
  const loose = temporaryTree(t, 'loose-project');
  fs.mkdirSync(loose, { recursive: true });
  assert.equal(repositoryRoot(loose), null);
  assert.deepEqual(projectMetadata(loose), { project_id: sha256(canonicalPath(loose)), project_name: 'loose-project' });

  const broken = temporaryTree(t, 'broken-repo');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, '.git'), 'this is not a gitdir pointer\n');
  assert.deepEqual(projectMetadata(broken), { project_id: sha256(canonicalPath(broken)), project_name: 'broken-repo' });

  assert.equal(repositoryRoot(path.join(broken, 'never', 'created')), null);
  assert.deepEqual(projectMetadata(''), {});
  assert.deepEqual(projectMetadata(undefined), {});
});

test('tool facets classify native vs MCP tools without capturing arguments', () => {
  const mcp = buildObservation({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'mcp__plugin_sidequest_board__list', tool_input: { secret: 'x' } }, NOW);
  assert.equal(mcp.attributes.is_mcp, true);
  assert.equal(mcp.attributes.mcp_server, 'plugin_sidequest_board');
  assert.equal(mcp.attributes.mcp_tool, 'list');
  const native = buildObservation({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Bash' }, NOW);
  assert.equal(native.attributes.is_mcp, false);
  assert.equal(native.attributes.tool_kind, 'native');
});

test('SendMessage observations retain recipient and source tool-use ID without retaining message text', () => {
  const observation = buildObservation({
    hook_event_name: 'PostToolUse',
    session_id: 'session-1',
    tool_name: 'SendMessage',
    tool_use_id: 'toolu-message-1',
    tool_input: { recipient: 'main', message: 'private milestone details' },
    status: 'ok',
  }, NOW);
  assert.equal(observation.attributes.recipient, 'main');
  assert.equal(observation.tool_use_id, 'toolu-message-1');
  assert.equal(JSON.stringify(observation).includes('private milestone details'), false);
  accept(observation);
});

test('PostToolUse measures serialized input and result sizes without retaining content', () => {
  const toolInput = { command: 'printf héllo' };
  const toolResponse = { stdout: 'private result', exitCode: 0 };
  const observation = buildObservation({
    hook_event_name: 'PostToolUse',
    session_id: 'session-1',
    tool_name: 'mcp__plugin_sidequest_board__list',
    tool_input: toolInput,
    tool_response: toolResponse,
    duration_ms: 12,
  }, NOW);
  const measurements = Object.fromEntries(observation.measurements.map((measurement) => [measurement.name, measurement]));
  const inputBytes = Buffer.byteLength(JSON.stringify(toolInput), 'utf8');
  const resultBytes = Buffer.byteLength(JSON.stringify(toolResponse), 'utf8');

  assert.equal(measurements.tool_input_bytes.value, inputBytes);
  assert.equal(measurements.tool_input_bytes.quality, 'exact_client');
  assert.equal(measurements.tool_input_tokens_estimate.value, inputBytes / 4);
  assert.equal(measurements.tool_input_tokens_estimate.quality, 'estimate');
  assert.equal(measurements.tool_result_bytes.value, resultBytes);
  assert.equal(measurements.tool_result_tokens_estimate.value, resultBytes / 4);
  assert.equal(measurements.tool_result_tokens_estimate.quality, 'estimate');
  assert.equal(measurements.duration_ms.value, 12);
  assert.equal(JSON.stringify(observation).includes('private result'), false);
  accept(observation);
});

test('session end records exact recharge-weighted result bytes by tool', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-recharge-rollup-'));
  const store = openObservabilityStore(path.join(directory, 'observability.db'), { outboxEnabled: false });
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const sessionId = 'session-recharge';
  const at = (seconds) => new Date(NOW.getTime() + (seconds * 1000));
  const ingest = (payload, seconds) => store.ingest(buildObservation({
    ...payload,
    session_id: sessionId,
    cwd: 'C:\\dev\\eigenwise-public\\loadout',
  }, at(seconds)));

  const bashResult = 'alpha';
  const readResult = 'beta';
  ingest({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: bashResult }, 1);
  ingest({ hook_event_name: 'Stop', reason: 'end_turn' }, 2);
  ingest({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: readResult }, 3);
  ingest({ hook_event_name: 'Stop', reason: 'end_turn' }, 4);
  const ended = ingest({ hook_event_name: 'SessionEnd', reason: 'logout' }, 5);

  assert.equal(ended.recharge_rollup_event_ids.length, 3);
  const rollups = store.database.prepare(`
    SELECT o.attributes_json, m.name, m.value
    FROM observation AS o
    JOIN measurement AS m ON m.event_id = o.event_id
    WHERE o.event_name = 'workbench.recharge_rollup'
    ORDER BY json_extract(o.attributes_json, '$.tool_name'), m.name
  `).all();
  const values = Object.fromEntries(rollups.map((row) => [
    `${JSON.parse(row.attributes_json).tool_name}:${row.name}`,
    row.value,
  ]));
  const bashBytes = Buffer.byteLength(JSON.stringify(bashResult), 'utf8');
  const readBytes = Buffer.byteLength(JSON.stringify(readResult), 'utf8');

  assert.equal(values['all:assistant_turns'], 2);
  assert.equal(values['Bash:tool_result_bytes'], bashBytes);
  assert.equal(values['Bash:recharge_weighted_tool_result_bytes'], bashBytes * 2);
  assert.equal(values['Read:tool_result_bytes'], readBytes);
  assert.equal(values['Read:recharge_weighted_tool_result_bytes'], readBytes);
});

test('recharge rollup searches later turns through the session event index', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-recharge-query-plan-'));
  const store = openObservabilityStore(path.join(directory, 'observability.db'), { outboxEnabled: false });
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const plan = store.database.prepare(`
    EXPLAIN QUERY PLAN
    SELECT SUM(result.value * (
      SELECT COUNT(*)
      FROM observation AS later_turn
      WHERE later_turn.session_id = tool.session_id
        AND later_turn.event_name = 'hook.stop'
        AND later_turn.observed_at >= tool.observed_at
    ))
    FROM observation AS tool
    JOIN measurement AS result ON result.event_id = tool.event_id
    WHERE tool.session_id = ?
      AND tool.event_name = 'hook.post_tool_use'
      AND result.name = 'tool_result_bytes'
  `).all('session-recharge');

  assert.equal(
    plan.some((row) => row.detail.includes('SEARCH later_turn USING COVERING INDEX observation_session_event_idx')),
    true,
    JSON.stringify(plan),
  );
});

test('hook observations never carry prompt, tool payloads, cwd, or transcript paths', () => {
  const observation = buildObservation({
    hook_event_name: 'PostToolUse',
    session_id: 'session-1',
    tool_name: 'Bash',
    tool_input: { command: 'cat /etc/passwd' },
    tool_response: 'root:x:0:0',
    prompt: 'DO NOT LEAK PROMPT',
    cwd: '/home/kenny/secret',
    transcript_path: '/home/kenny/.claude/transcript.jsonl',
  }, NOW);
  const serialized = JSON.stringify(observation);
  for (const secret of ['passwd', 'root:x', 'DO NOT LEAK', '/home/kenny', 'transcript']) {
    assert.equal(serialized.includes(secret), false, `leaked: ${secret}`);
  }
});

test('unknown hook events are ignored', () => {
  assert.equal(buildObservation({ hook_event_name: 'Notification', session_id: 's' }, NOW), null);
});

test('spool appends JSON lines and truncates rather than growing unbounded', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-hooks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spoolPath = path.join(dir, 'nested', 'spool.jsonl');
  const observation = buildObservation({ hook_event_name: 'Stop', session_id: 's', reason: 'end_turn' }, NOW);
  assert.equal(spool(spoolPath, observation), true);
  assert.equal(spool(spoolPath, observation), true);
  const lines = fs.readFileSync(spoolPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).event_name, 'hook.stop');
  // Fail-open on an unwritable path (a file used as a directory component).
  const filePath = path.join(dir, 'blocker');
  fs.writeFileSync(filePath, 'x');
  assert.equal(spool(path.join(filePath, 'child.jsonl'), observation), false);
});

test('Stop hook flushes once, stays silent on re-entry, and fails open', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-stop-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hook = path.join(__dirname, '..', 'hooks', 'observability.js');
  const spoolPath = path.join(dir, 'hook-spool.jsonl');
  // The spool is pinned below, but the hook still resolves a default data dir
  // for everything else it touches; pin that at the fixture too (SQ-3).
  const env = { ...process.env, OBSERVABILITY_HOOK_SPOOL: spoolPath, OBSERVABILITY_HOME: path.join(dir, 'observability') };
  const input = { hook_event_name: 'Stop', session_id: 'stop-session', cwd: dir, stop_hook_active: false };

  assert.equal(childProcess.execFileSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8', env,
  }), '');
  assert.equal(fs.readFileSync(spoolPath, 'utf8').trim().split('\n').length, 1);
  assert.equal(childProcess.execFileSync(process.execPath, [hook], {
    input: JSON.stringify({ ...input, stop_hook_active: true }), encoding: 'utf8', env,
  }), '');
  assert.equal(fs.readFileSync(spoolPath, 'utf8').trim().split('\n').length, 1);

  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  assert.equal(childProcess.execFileSync(process.execPath, [hook], {
    input: JSON.stringify({ ...input, session_id: 'failed-stop' }),
    encoding: 'utf8',
    env: { ...env, OBSERVABILITY_HOOK_SPOOL: path.join(blocker, 'child.jsonl') },
  }), '');
  const manifest = require('../hooks/hooks.json');
  assert.match(manifest.description, /without emitting model context/);
  assert.match(manifest.description, /affecting Claude's batched Stop continuation/);
  assert.match(manifest.description, /stays silent on stop_hook_active re-entry/);
});

test('hook spool drains into the observer store and replays idempotently', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-hook-drain-'));
  const spoolPath = path.join(dir, 'hook-spool.jsonl');
  const store = openObservabilityStore(path.join(dir, 'observability.db'), { outboxEnabled: false });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const observation = buildObservation({
    hook_event_name: 'PostToolUse', session_id: 'session-1', tool_name: 'mcp__sidequest__list',
    tool_use_id: 'tool-1', status: 'ok', duration_ms: 42,
  }, NOW);
  spool(spoolPath, observation);
  spool(spoolPath, observation);
  fs.appendFileSync(spoolPath, '{malformed}\n');

  const projectId = 'a'.repeat(64);
  const result = await drainHookSpool({ spoolPath, store, projectId, batchSize: 1 });
  assert.deepEqual(result, { drained: 1, duplicates: 1, rejected: 0, malformed: 1, droppedBytes: 0 });
  assert.equal(fs.existsSync(spoolPath), false);
  const [tool] = store.queryView('tool_calls');
  assert.equal(tool.mcp_server, 'sidequest');
  assert.equal(tool.mcp_tool, 'list');
  assert.equal(tool.duration_ms, 42);
  assert.equal(store.database.prepare('SELECT project_id FROM observation').get().project_id, projectId);
});

test('hook wake signals annotate only the first subsequent orchestrator request', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-wake-'));
  const store = openObservabilityStore(path.join(dir, 'observability.db'), { outboxEnabled: false });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const gateway = (id, at) => ({
    source: 'codex_gateway',
    source_event_id: id,
    source_schema: 'gateway-usage-v1',
    observed_at: at,
    event_name: 'gateway.token.usage',
    session_id: 'session-1',
    request_id: 'request-' + id,
    attributes: { agent_role: 'orchestrator', model: 'gpt-5.6-terra' },
  });

  const stop = buildObservation({
    hook_event_name: 'SubagentStop',
    session_id: 'session-1',
    agent_id: 'agent-worker',
  }, new Date('2026-07-19T10:00:00.000Z'));
  const first = gateway('wake-after-stop', '2026-07-19T10:00:01.000Z');
  const second = gateway('ordinary-request', '2026-07-19T10:00:02.000Z');
  store.ingestBatch([stop, first, second]);

  const sent = buildObservation({
    hook_event_name: 'PostToolUse',
    session_id: 'session-1',
    tool_name: 'SendMessage',
    tool_use_id: 'toolu-message-main',
    tool_input: { to: 'main', message: 'private handoff' },
  }, new Date('2026-07-19T10:00:03.000Z'));
  const afterMessage = gateway('wake-after-message', '2026-07-19T10:00:04.000Z');
  store.ingestBatch([sent, afterMessage]);

  const byRequest = Object.fromEntries(store.database.prepare(
    "SELECT request_id, attributes_json FROM observation WHERE event_name = 'gateway.token.usage'",
  ).all().map((row) => [row.request_id, JSON.parse(row.attributes_json)]));
  assert.equal(byRequest['request-wake-after-stop'].wake_reason, 'subagent_stop');
  assert.equal(byRequest['request-ordinary-request'].wake_reason, undefined);
  assert.equal(byRequest['request-wake-after-message'].wake_reason, 'teammate_message');
});

test('statusline emits acceptable context + rate-limit snapshots and marks missing usage unavailable', () => {
  const full = buildStatuslineObservations({
    session_id: 'session-1',
    model: { id: 'claude-opus-4-8' },
    context: { used_tokens: 42000, window_tokens: 1000000 },
    cost: { total_cost_usd: 0.5, total_duration_ms: 120000 },
    rate_limit: { percent: 12, reset_ms: 3600000 },
    rate_limits: {
      five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
      seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
    },
  }, NOW);
  for (const observation of full) accept(observation);
  const snapshot = full.find((o) => o.event_name === 'statusline.context_snapshot');
  assert.equal(snapshot.measurements.find((m) => m.name === 'context_tokens').value, 42000);
  const rate = full.find((o) => o.event_name === 'statusline.rate_limit');
  assert.equal(rate.measurements.find((m) => m.name === 'rate_limit_reset_ms').value, 3600000);
  assert.equal(rate.measurements.find((m) => m.name === 'rate_limit_five_hour_used_percent').value, 23.5);
  assert.equal(rate.measurements.find((m) => m.name === 'rate_limit_five_hour_reset_at_ms').value, 1738425600000);
  assert.equal(rate.measurements.find((m) => m.name === 'rate_limit_seven_day_used_percent').value, 41.2);
  assert.equal(rate.measurements.find((m) => m.name === 'rate_limit_seven_day_reset_at_ms').value, 1738857600000);

  // Before the first response / after a compact: usage is unavailable (null), never zero.
  const empty = buildStatuslineObservations({ session_id: 'session-1', model: { id: 'claude-opus-4-8' }, context: {} }, NOW);
  for (const observation of empty) accept(observation);
  const emptySnapshot = empty.find((o) => o.event_name === 'statusline.context_snapshot');
  const ctx = emptySnapshot.measurements.find((m) => m.name === 'context_tokens');
  assert.equal(ctx.value, null);
  assert.equal(ctx.quality, 'unavailable');
});


test('hooks.json runs one node entrypoint per lifecycle event, with no separate ensure hook (SQ-482)', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  const commandsFor = (event) => (hooks[event] || []).flatMap((group) => group.hooks.map((h) => h.command));
  for (const event of ['SessionStart', 'SessionEnd']) {
    const commands = commandsFor(event);
    assert.equal(commands.length, 1, `${event} launches exactly one node process`);
    assert.ok(commands[0].includes('/hooks/observability.js'), `${event} runs the observability entrypoint`);
    assert.equal(hooks[event][0].matcher, undefined, `${event} sees every source; the ensure branches on it in-process`);
  }
  assert.ok(!JSON.stringify(hooks).includes('ensure.js'), 'ensure runs from the SessionStart entrypoint, never as its own hook');
  assert.ok(commandsFor('PreToolUse').join(' ').includes('request-body-preflight.js'));
  for (const event of ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop']) {
    assert.ok(commandsFor(event).join(' ').includes('observability.js'), `observability missing on ${event}`);
  }
  for (const [eventName, hookGroups] of Object.entries(hooks)) {
    for (const hookGroup of hookGroups) {
      for (const configuredHook of hookGroup.hooks) {
        assert.equal(configuredHook.timeout, 10, `${eventName} local hook budget`);
      }
    }
  }
});

function hookHome(t, { consented = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-hook-detach-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A disabled config is "present" to the hook's one-stat consent check but makes the real
  // ensure.js child bail before it touches any port, so no test can reach a live observer.
  if (consented) fs.writeFileSync(path.join(dir, 'observability.json'), JSON.stringify({ observability: { enabled: false } }));
  return dir;
}

function recordingSpawn() {
  const calls = [];
  const spawn = (command, args, options) => {
    const call = { command, args, options, unrefs: 0 };
    calls.push(call);
    return { on() {}, unref() { call.unrefs += 1; } };
  };
  return { calls, spawn };
}

function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    if (predicate()) return true;
    Atomics.wait(cell, 0, 0, 25);
  }
  return predicate();
}

test('SessionStart startup and resume hand the ensure to one detached child; clear and compact do not (SQ-482)', (t) => {
  for (const source of ['startup', 'resume']) {
    const dataDir = hookHome(t);
    const { calls, spawn } = recordingSpawn();
    assert.equal(launchEnsureDetached({ hook_event_name: 'SessionStart', source }, { dataDir, spawn }), true);
    assert.equal(calls.length, 1);
    const [{ command, args, options, unrefs }] = calls;
    assert.equal(command, process.execPath);
    assert.ok(args[1].endsWith(path.join('lib', 'observability', 'ensure.js')));
    assert.deepEqual(args.slice(2, 4), ['--background', '--stamp']);
    assert.equal(args[4], path.join(dataDir, LAUNCH_STAMP));
    assert.equal(args[5], '--nonce');
    assert.equal(JSON.parse(fs.readFileSync(args[4], 'utf8')).nonce, args[6]);
    assert.equal(options.detached, true);
    assert.equal(options.stdio, 'ignore');
    assert.equal(options.env.OBSERVABILITY_HOME, dataDir);
    assert.equal(unrefs, 1);
  }
  for (const source of ['clear', 'compact', undefined]) {
    const dataDir = hookHome(t);
    const { calls, spawn } = recordingSpawn();
    assert.equal(launchEnsureDetached({ hook_event_name: 'SessionStart', source }, { dataDir, spawn }), false);
    assert.equal(calls.length, 0, `${source} does not ensure the observer`);
  }
});

test('SessionStart skips the ensure child entirely when telemetry was never set up (SQ-482)', (t) => {
  const dataDir = hookHome(t, { consented: false });
  const { calls, spawn } = recordingSpawn();
  assert.equal(launchEnsureDetached({ hook_event_name: 'SessionStart', source: 'startup' }, { dataDir, spawn }), false);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(path.join(dataDir, LAUNCH_STAMP)), false);
});

test('concurrent session starts launch one ensure child; a stale stamp is taken over (SQ-482)', (t) => {
  const dataDir = hookHome(t);
  const { calls, spawn } = recordingSpawn();
  assert.equal(launchEnsureDetached({ source: 'startup' }, { dataDir, spawn }), true);
  assert.equal(launchEnsureDetached({ source: 'resume' }, { dataDir, spawn }), false, 'single flight while the stamp is fresh');
  assert.equal(calls.length, 1);

  const stampPath = path.join(dataDir, LAUNCH_STAMP);
  const staleSeconds = (Date.now() - LAUNCH_STAMP_STALE_MS - 1000) / 1000;
  fs.utimesSync(stampPath, staleSeconds, staleSeconds);
  const claim = claimLaunchStamp(dataDir);
  assert.ok(claim, 'a dead child does not block the ensure forever');
  assert.equal(JSON.parse(fs.readFileSync(stampPath, 'utf8')).nonce, claim.nonce);
});

test('a failed ensure spawn releases the stamp so the next session start retries (SQ-482)', (t) => {
  const dataDir = hookHome(t);
  const spawn = () => { throw new Error('EAGAIN'); };
  assert.equal(launchEnsureDetached({ source: 'startup' }, { dataDir, spawn }), false);
  assert.equal(fs.existsSync(path.join(dataDir, LAUNCH_STAMP)), false);
});

test('SessionStart shows a parked ensure notice once as a systemMessage and still spools (SQ-482)', (t) => {
  const dataDir = hookHome(t);
  const spoolPath = path.join(dataDir, 'hook-spool.jsonl');
  const previous = process.env.OBSERVABILITY_HOOK_SPOOL;
  process.env.OBSERVABILITY_HOOK_SPOOL = spoolPath;
  t.after(() => { if (previous === undefined) delete process.env.OBSERVABILITY_HOOK_SPOOL; else process.env.OBSERVABILITY_HOOK_SPOOL = previous; });
  fs.writeFileSync(path.join(dataDir, ENSURE_NOTICE), JSON.stringify({ at: 'x', message: 'Observability: replaced it.' }));
  const { spawn } = recordingSpawn();
  const payload = { hook_event_name: 'SessionStart', source: 'clear', session_id: 'notice-session', cwd: dataDir };

  assert.deepEqual(handle(payload, { dataDir, spawn }), { systemMessage: 'Observability: replaced it.' });
  assert.equal(handle(payload, { dataDir, spawn }), null, 'two sessions never both show one notice');
  assert.equal(takeEnsureNotice(dataDir), null);
  assert.deepEqual(fs.readdirSync(dataDir).filter((name) => name.includes('taken')), []);
  assert.equal(fs.readFileSync(spoolPath, 'utf8').trim().split('\n').length, 2, 'SessionStart still spools synchronously');
});

test('SessionEnd defers its spool to a detached child and spools synchronously only if that spawn fails (SQ-482)', (t) => {
  const dataDir = hookHome(t);
  const spoolPath = path.join(dataDir, 'hook-spool.jsonl');
  const previous = process.env.OBSERVABILITY_HOOK_SPOOL;
  process.env.OBSERVABILITY_HOOK_SPOOL = spoolPath;
  t.after(() => { if (previous === undefined) delete process.env.OBSERVABILITY_HOOK_SPOOL; else process.env.OBSERVABILITY_HOOK_SPOOL = previous; });
  const payload = {
    hook_event_name: 'SessionEnd', session_id: 'end-1', cwd: dataDir, reason: 'prompt_input_exit',
    transcript_path: '/private/transcript.jsonl', prompt: 'never forwarded',
  };
  const { calls, spawn } = recordingSpawn();

  assert.equal(handle(payload, { dataDir, spawn, now: NOW }), null);
  assert.equal(fs.existsSync(spoolPath), false, 'the hook itself writes nothing');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(1), [path.join(__dirname, '..', 'hooks', 'observability.js'), '--deferred']);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.stdio, 'ignore');
  assert.equal(calls[0].unrefs, 1);
  const deferred = JSON.parse(calls[0].options.env.OBSERVABILITY_HOOK_DEFERRED);
  assert.equal(deferred.observedAt, NOW.toISOString());
  assert.equal(deferred.payload.reason, 'prompt_input_exit');
  assert.equal(deferred.payload.transcript_path, undefined);
  assert.equal(deferred.payload.prompt, undefined);

  assert.equal(handle(payload, { dataDir, spawn() { throw new Error('EAGAIN'); }, now: NOW }), null);
  const [line] = fs.readFileSync(spoolPath, 'utf8').trim().split('\n').map((entry) => JSON.parse(entry));
  assert.equal(line.event_name, 'hook.session_end');
  assert.equal(line.attributes.end_reason, 'prompt_input_exit');
});

test('two sessions ending together both land in the spool after their hooks return (SQ-482)', (t) => {
  const dataDir = hookHome(t, { consented: false });
  const hook = path.join(__dirname, '..', 'hooks', 'observability.js');
  const spoolPath = path.join(dataDir, 'hook-spool.jsonl');
  const env = { ...process.env, OBSERVABILITY_HOOK_SPOOL: spoolPath, OBSERVABILITY_HOME: dataDir };
  const run = (sessionId) => childProcess.spawn(process.execPath, [hook], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const ends = ['end-a', 'end-b'].map((sessionId) => {
    const child = run(sessionId);
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stdin.end(JSON.stringify({ hook_event_name: 'SessionEnd', session_id: sessionId, cwd: dataDir, reason: 'other' }));
    return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout })));
  });
  return Promise.all(ends).then((results) => {
    for (const result of results) assert.deepEqual(result, { code: 0, stdout: '' });
    assert.ok(waitFor(() => fs.existsSync(spoolPath) && fs.readFileSync(spoolPath, 'utf8').trim().split('\n').length === 2),
      'both detached children spool their session end');
    const sessions = fs.readFileSync(spoolPath, 'utf8').trim().split('\n').map((entry) => JSON.parse(entry).session_id).sort();
    assert.deepEqual(sessions, ['end-a', 'end-b']);
  });
});

test('the SessionStart hook process returns before its detached ensure child finishes, and the child releases the stamp (SQ-482)', (t) => {
  const dataDir = hookHome(t);
  const hook = path.join(__dirname, '..', 'hooks', 'observability.js');
  const env = { ...process.env, OBSERVABILITY_HOOK_SPOOL: path.join(dataDir, 'hook-spool.jsonl'), OBSERVABILITY_HOME: dataDir };
  const stdout = childProcess.execFileSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'start-1', cwd: dataDir }),
    encoding: 'utf8', env,
  });
  assert.equal(stdout, '');
  assert.equal(fs.readFileSync(path.join(dataDir, 'hook-spool.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.ok(waitFor(() => !fs.existsSync(path.join(dataDir, LAUNCH_STAMP))), 'the real ensure.js --background child ran and released its stamp');
});
