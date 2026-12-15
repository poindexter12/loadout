'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Local modules load on first use, not at startup: SessionEnd hands its event to a
// detached child without ever touching them, and every file a hook opens before it
// returns is time the session waits on under a slow filesystem (SQ-478).
const canonicalPath = (value) => require('../lib/observability/path-identity.js').canonicalPath(value);
const resolvedPath = (value) => require('../lib/observability/path-identity.js').resolvedPath(value);
const defaultDataDir = () => require('../lib/observability/data-dir.js').defaultDataDir();

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,255}$/;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const SPOOL_CAP_BYTES = 8 * 1024 * 1024;
const HARD_TIMEOUT_MS = 1500;

// SessionStart sources that ensure the observer, as the old `startup|resume` matcher did.
const ENSURE_SOURCES = new Set(['startup', 'resume']);
const ENSURE_SCRIPT = path.join(__dirname, '..', 'lib', 'observability', 'ensure.js');
const LAUNCH_STAMP = 'ensure-launch.stamp';
// A launch child normally finishes in well under a second; one still holding the stamp after a
// minute is treated as dead and its stamp is taken over.
const LAUNCH_STAMP_STALE_MS = 60_000;
const ENSURE_NOTICE = 'ensure-notice.json';
const DEFERRED_ENV = 'OBSERVABILITY_HOOK_DEFERRED';
// Only what buildObservation reads crosses into the deferred child.
const DEFERRED_KEYS = [
  'hook_event_name', 'session_id', 'cwd', 'permission_mode', 'effort', 'reason', 'end_reason',
  'stop_reason', 'prompt_id', 'promptId', 'agent_id', 'parent_agent_id', 'tool_use_id', 'task_id',
];

const EVENT_MAP = Object.freeze({
  SessionStart: 'hook.session_start',
  SessionEnd: 'hook.session_end',
  UserPromptSubmit: 'hook.user_prompt_submit',
  PreToolUse: 'hook.pre_tool_use',
  PostToolUse: 'hook.post_tool_use',
  Stop: 'hook.stop',
  SubagentStart: 'hook.subagent_start',
  SubagentStop: 'hook.subagent_stop',
  TaskCompleted: 'hook.task_completed',
});

function identifier(value) {
  return typeof value === 'string' && SAFE_IDENTIFIER.test(value) ? value : null;
}

const REPOSITORY_ROOTS = new Map();
// A hook process handles one event, but the observer, the CLIs and the tests are
// long-lived, so the memo is capped rather than allowed to grow without limit.
const REPOSITORY_ROOT_CAP = 256;

function entryStat(target) {
  return fs.statSync(target, { throwIfNoEntry: false });
}

// `.git` is a file in a linked worktree or a submodule and points at the real git
// directory under the main worktree. Following it is what keeps agent worktrees under
// .claude/worktrees/ from reporting as a project named after their own directory.
function pointedWorktreeRoot(marker) {
  const pointer = fs.readFileSync(marker, 'utf8').trim();
  if (!pointer.startsWith('gitdir:')) return null;
  const gitDir = path.resolve(path.dirname(marker), pointer.slice('gitdir:'.length).trim());
  const commonFile = path.join(gitDir, 'commondir');
  const commonStat = entryStat(commonFile);
  let candidate = commonStat && commonStat.isFile()
    ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim())
    : gitDir;
  while (path.basename(candidate) !== '.git') {
    const parent = path.dirname(candidate);
    if (parent === candidate) return null;
    candidate = parent;
  }
  const root = path.dirname(candidate);
  const rootStat = entryStat(root);
  return rootStat && rootStat.isDirectory() ? root : null;
}

function walkToRepositoryRoot(start) {
  for (let directory = start; ;) {
    const marker = path.join(directory, '.git');
    const stat = entryStat(marker);
    if (stat && stat.isDirectory()) return directory;
    if (stat && stat.isFile()) return pointedWorktreeRoot(marker);
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

// Telemetry identity is per repository: every working directory inside one repo reports
// as that repo, so a subdirectory session lands on the repo's dashboard instead of an
// unregistered project nothing filters on. Plain fs only, since this runs per hook event.
function repositoryRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return null;
  let start = null;
  let cacheKey = null;
  try {
    start = resolvedPath(cwd);
    cacheKey = canonicalPath(start);
  } catch { return null; }
  if (REPOSITORY_ROOTS.has(cacheKey)) return REPOSITORY_ROOTS.get(cacheKey);
  let root = null;
  try { root = walkToRepositoryRoot(start); } catch { root = null; }
  if (REPOSITORY_ROOTS.size >= REPOSITORY_ROOT_CAP) REPOSITORY_ROOTS.clear();
  REPOSITORY_ROOTS.set(cacheKey, root);
  return root;
}

function projectMetadata(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return {};
  const root = repositoryRoot(cwd) || resolvedPath(cwd);
  const basename = root.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  const projectName = basename.replace(/[^A-Za-z0-9_.:@-]/g, '-').slice(0, 64);
  if (!projectName || !/^[A-Za-z0-9]/.test(projectName)) return {};
  return {
    project_id: crypto.createHash('sha256').update(canonicalPath(root)).digest('hex'),
    project_name: projectName,
  };
}

function first(...values) {
  return values.find((value) => value !== undefined && value !== null);
}

function assign(target, key, value) {
  if (value !== null && value !== undefined) target[key] = value;
}

function effort(value) {
  const level = value && typeof value === 'object' ? value.level : value;
  return typeof level === 'string' && EFFORTS.has(level) ? level : null;
}

function sendMessageRecipient(payload) {
  if (payload.tool_name !== 'SendMessage' || !payload.tool_input || typeof payload.tool_input !== 'object') return null;
  return identifier(first(payload.tool_input.recipient, payload.tool_input.to));
}

function nonnegativeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function serializedSizeMeasurements(name, value) {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return [];
  const bytes = Buffer.byteLength(serialized, 'utf8');
  return [
    { name: `${name}_bytes`, value: bytes, unit: 'bytes', scope: 'attempt', quality: 'exact_client' },
    { name: `${name}_tokens_estimate`, value: bytes / 4, unit: 'tokens', scope: 'attempt', quality: 'estimate' },
  ];
}

function toolFacets(rawName) {
  const name = identifier(rawName);
  if (!name) return {};
  if (name.startsWith('mcp__')) {
    const [, server, tool] = name.split('__');
    const facets = { tool_name: name, tool_kind: 'mcp', is_mcp: true };
    assign(facets, 'mcp_server', identifier(server));
    assign(facets, 'mcp_tool', identifier(tool));
    return facets;
  }
  return { tool_name: name, tool_kind: 'native', is_mcp: false };
}

// Build a canonical, metadata-only observation from a hook payload. Prompt text,
// tool inputs/results, cwd, transcript paths, and session titles are never retained.
function buildObservation(payload, now) {
  if (!payload || typeof payload !== 'object') return null;
  const eventName = EVENT_MAP[payload.hook_event_name];
  if (!eventName) return null;

  const observedAt = (now instanceof Date ? now : new Date()).toISOString();
  const attributes = {};
  const project = projectMetadata(payload.cwd);
  assign(attributes, 'project_name', project.project_name);
  const permissionMode = identifier(payload.permission_mode);
  const effortValue = effort(payload.effort);

  if (eventName === 'hook.session_start') {
    assign(attributes, 'permission_mode', permissionMode);
    assign(attributes, 'effort', effortValue);
  } else if (eventName === 'hook.session_end' || eventName === 'hook.stop') {
    assign(attributes, 'end_reason', identifier(first(payload.reason, payload.end_reason, payload.stop_reason)));
    assign(attributes, 'permission_mode', permissionMode);
    assign(attributes, 'effort', effortValue);
  } else if (eventName === 'hook.user_prompt_submit') {
    assign(attributes, 'permission_mode', permissionMode);
    assign(attributes, 'effort', effortValue);
  } else if (eventName === 'hook.pre_tool_use') {
    Object.assign(attributes, toolFacets(payload.tool_name));
    assign(attributes, 'recipient', sendMessageRecipient(payload));
    assign(attributes, 'permission_mode', permissionMode);
  } else if (eventName === 'hook.post_tool_use') {
    Object.assign(attributes, toolFacets(payload.tool_name));
    assign(attributes, 'recipient', sendMessageRecipient(payload));
    assign(attributes, 'status', identifier(first(payload.status, payload.tool_status)));
    assign(attributes, 'error_type', identifier(payload.error_type));
    assign(attributes, 'error_code', identifier(payload.error_code));
  } else if (eventName === 'hook.subagent_start') {
    assign(attributes, 'agent_type', identifier(first(payload.agent_type, payload.subagent_type)));
    assign(attributes, 'model', identifier(payload.model));
    assign(attributes, 'effort', effortValue);
  } else if (eventName === 'hook.subagent_stop') {
    assign(attributes, 'agent_type', identifier(first(payload.agent_type, payload.subagent_type)));
    assign(attributes, 'model', identifier(payload.model));
    assign(attributes, 'effort', effortValue);
    assign(attributes, 'end_reason', identifier(first(payload.reason, payload.end_reason)));
    assign(attributes, 'status', identifier(payload.status));
  } else if (eventName === 'hook.task_completed') {
    assign(attributes, 'task_status', identifier(first(payload.task_status, payload.status)));
  }

  const observation = {
    source: 'hook',
    source_event_id: `hook_${eventName}_${observedAt}_${identifier(payload.session_id) || 'unknown'}_${identifier(first(payload.tool_use_id, payload.task_id, payload.agent_id)) || 'na'}`,
    source_schema: 'hook-v1',
    observed_at: observedAt,
    event_name: eventName,
    attributes,
  };
  assign(observation, 'project_id', project.project_id);
  assign(observation, 'session_id', identifier(payload.session_id));
  assign(observation, 'prompt_id', identifier(first(payload.prompt_id, payload.promptId)));
  assign(observation, 'agent_id', identifier(payload.agent_id));
  assign(observation, 'parent_agent_id', identifier(payload.parent_agent_id));
  assign(observation, 'tool_use_id', identifier(payload.tool_use_id));
  assign(observation, 'task_id', identifier(payload.task_id));
  const measurements = [];
  if (eventName === 'hook.post_tool_use') {
    if (Object.hasOwn(payload, 'tool_input')) {
      measurements.push(...serializedSizeMeasurements('tool_input', payload.tool_input));
    }
    if (Object.hasOwn(payload, 'tool_response')) {
      measurements.push(...serializedSizeMeasurements('tool_result', payload.tool_response));
    } else if (Object.hasOwn(payload, 'tool_result')) {
      measurements.push(...serializedSizeMeasurements('tool_result', payload.tool_result));
    }
  }
  const durationMs = nonnegativeNumber(first(payload.duration_ms, payload.durationMs));
  if (durationMs !== null && ['hook.post_tool_use', 'hook.subagent_stop'].includes(eventName)) {
    measurements.push({ name: 'duration_ms', value: durationMs, unit: 'ms', scope: 'attempt', quality: 'exact_client' });
  }
  if (measurements.length > 0) observation.measurements = measurements;
  return observation;
}

// Append one observation as a JSON line, bounded and fail-open. A spool that would
// exceed the cap is truncated rather than allowed to grow without limit.
function spool(spoolPath, observation) {
  try {
    fs.mkdirSync(path.dirname(spoolPath), { recursive: true });
    let size = 0;
    try { size = fs.statSync(spoolPath).size; } catch { size = 0; }
    const line = JSON.stringify(observation) + '\n';
    if (size + line.length > SPOOL_CAP_BYTES) {
      fs.writeFileSync(spoolPath, line, { encoding: 'utf8', mode: 0o600 });
    } else {
      fs.appendFileSync(spoolPath, line, { encoding: 'utf8', mode: 0o600 });
    }
    return true;
  } catch {
    return false;
  }
}

function defaultSpoolPath() {
  return path.join(defaultDataDir(), 'hook-spool.jsonl');
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let done = false;
    const finish = () => { if (done) return; done = true; resolve(Buffer.concat(chunks).toString('utf8')); };
    const timer = setTimeout(finish, HARD_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

// Start a node child that outlives this hook: its own process group, no stdio, unreferenced, so
// it can never write to the session's stdout or hold the hook open. Fails closed to `false`.
function spawnDetached(args, env, options = {}) {
  try {
    const child = (options.spawn || require('node:child_process').spawn)(process.execPath, ['--no-warnings', ...args], {
      detached: true,
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (typeof child.on === 'function') child.on('error', () => {});
    if (typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    return false;
  }
}

// Single flight for the ensure launch: the stamp is created exclusively, so of several sessions
// starting together exactly one spawns the launch child. The child removes the stamp when done
// (only if the nonce still matches); a stamp older than LAUNCH_STAMP_STALE_MS belongs to a dead
// child and is taken over. Two takers racing over one stale stamp can both win, which costs a
// second launch child and nothing more: ensure's own lock admits only one of them.
function claimLaunchStamp(dataDir, options = {}) {
  const stampPath = path.join(dataDir, LAUNCH_STAMP);
  const nonce = crypto.randomBytes(8).toString('hex');
  const now = options.now ?? Date.now();
  const create = () => fs.writeFileSync(stampPath, `${JSON.stringify({ pid: process.pid, nonce, at: now })}\n`, {
    encoding: 'utf8', flag: 'wx', mode: 0o600,
  });
  try {
    create();
    return { stampPath, nonce };
  } catch (error) {
    if (!error || error.code !== 'EEXIST') return null;
  }
  try {
    if (now - fs.statSync(stampPath).mtimeMs < LAUNCH_STAMP_STALE_MS) return null;
    fs.rmSync(stampPath, { force: true });
    create();
    return { stampPath, nonce };
  } catch {
    return null;
  }
}

// Hand the observer ensure to a detached `ensure.js --background` child. It produces no session
// context, so nothing about it is worth the session waiting for: not its module load (~15 s under
// the SQ-478 stall), not its port probe, not the observer start. Skipped outright when the user
// never consented, which is the common case and costs one stat.
function launchEnsureDetached(payload, options = {}) {
  if (!payload || !ENSURE_SOURCES.has(payload.source)) return false;
  const dataDir = options.dataDir || defaultDataDir();
  if (!fs.existsSync(path.join(dataDir, 'observability.json'))) return false;
  const claim = claimLaunchStamp(dataDir, options);
  if (!claim) return false;
  const launched = spawnDetached(
    [options.ensureScript || ENSURE_SCRIPT, '--background', '--stamp', claim.stampPath, '--nonce', claim.nonce],
    { ...process.env, OBSERVABILITY_HOME: dataDir },
    options,
  );
  if (!launched) fs.rmSync(claim.stampPath, { force: true });
  return launched;
}

// The detached ensure cannot reach the session that launched it, so a replacement notice it
// raises is parked in the data dir and shown by the next SessionStart. Renaming it to a private
// name first means two sessions starting together show it once, not twice.
function takeEnsureNotice(dataDir) {
  const noticePath = path.join(dataDir, ENSURE_NOTICE);
  const taken = `${noticePath}.${process.pid}.taken`;
  try {
    fs.renameSync(noticePath, taken);
  } catch {
    return null;
  }
  try {
    const notice = JSON.parse(fs.readFileSync(taken, 'utf8'));
    return typeof notice?.message === 'string' && notice.message ? notice.message : null;
  } catch {
    return null;
  } finally {
    try { fs.rmSync(taken, { force: true }); } catch {}
  }
}

function deferredPayload(payload) {
  const picked = {};
  for (const key of DEFERRED_KEYS) if (Object.hasOwn(payload, key)) picked[key] = payload[key];
  return picked;
}

// SessionEnd returns at once and spools from a detached child. The observation keeps the time the
// event fired, not the time the child ran. Every session end gets its own child and its own
// O_APPEND line, so two sessions ending together both land; a replayed line dedupes on
// source_event_id at drain.
function deferObservation(payload, options = {}) {
  const observedAt = (options.now instanceof Date ? options.now : new Date()).toISOString();
  return spawnDetached([__filename, '--deferred'], {
    ...process.env,
    [DEFERRED_ENV]: JSON.stringify({ payload: deferredPayload(payload), observedAt }),
  }, options);
}

function runDeferred() {
  try {
    const { payload, observedAt } = JSON.parse(process.env[DEFERRED_ENV] || '');
    const observation = buildObservation(payload, new Date(observedAt));
    if (observation) spool(process.env.OBSERVABILITY_HOOK_SPOOL || defaultSpoolPath(), observation);
  } catch {
    // Fail open, as the synchronous path does.
  }
}

// One node process per event, replacing the separate `ensure.js --launch` hook. SessionStart
// spools synchronously and hands the ensure to a detached child; SessionEnd hands everything to a
// detached child; every other event spools here.
function handle(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.hook_event_name === 'Stop' && payload.stop_hook_active === true) return null;
  // A child that could not be started falls through to the synchronous spool below, so the
  // session end is late rather than lost.
  if (payload.hook_event_name === 'SessionEnd' && deferObservation(payload, options)) return null;
  let output = null;
  if (payload.hook_event_name === 'SessionStart') {
    try {
      const dataDir = options.dataDir || defaultDataDir();
      launchEnsureDetached(payload, { ...options, dataDir });
      const notice = takeEnsureNotice(dataDir);
      if (notice) output = { systemMessage: notice };
    } catch {
      // Fail open: the spool below still records the start.
    }
  }
  const observation = buildObservation(payload, options.now instanceof Date ? options.now : new Date());
  if (observation) spool(process.env.OBSERVABILITY_HOOK_SPOOL || defaultSpoolPath(), observation);
  return output;
}

async function main() {
  if (process.argv.includes('--deferred')) {
    runDeferred();
    process.exit(0);
  }
  try {
    const raw = await readStdin();
    const output = handle(JSON.parse(raw));
    if (output) process.stdout.write(JSON.stringify(output));
  } catch {
    // Fail open: observability must never block Claude work.
  }
  process.exit(0);
}

if (require.main === module) main();

module.exports = {
  ENSURE_NOTICE,
  EVENT_MAP,
  LAUNCH_STAMP,
  LAUNCH_STAMP_STALE_MS,
  buildObservation,
  claimLaunchStamp,
  defaultSpoolPath,
  handle,
  launchEnsureDetached,
  projectMetadata,
  repositoryRoot,
  sendMessageRecipient,
  spool,
  takeEnsureNotice,
};
