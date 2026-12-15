#!/usr/bin/env node
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// src/hooks/shared/sqlite-budget.ts
var import_node_fs = __toESM(require("node:fs"));
var import_node_path = __toESM(require("node:path"));
var SQLITE_BUSY_POLICY_KEY = /* @__PURE__ */ Symbol.for("sidequest.sqlite-busy-policy");
var HOOK_SQLITE_BUSY_TIMEOUT_MS = 1500;
function hookName() {
  return import_node_path.default.basename(process.argv[1] || "hook", ".js");
}
var TICKET_LOCK_WAIT_POLICY_KEY = /* @__PURE__ */ Symbol.for("sidequest.ticket-lock-wait-policy");
var HOOK_TICKET_LOCK_WAIT_MS = 4e3;
Reflect.set(globalThis, TICKET_LOCK_WAIT_POLICY_KEY, Object.freeze({ label: "hook", waitMs: HOOK_TICKET_LOCK_WAIT_MS }));
function installBudget(onExhausted) {
  Reflect.set(globalThis, SQLITE_BUSY_POLICY_KEY, Object.freeze({
    label: "hook",
    timeoutMs: HOOK_SQLITE_BUSY_TIMEOUT_MS,
    attempts: 1,
    onExhausted
  }));
}
function writeStderr(text) {
  try {
    import_node_fs.default.writeSync(2, text);
  } catch (_) {
  }
}
function failOpen(error) {
  writeStderr(`sidequest: ${hookName()} allowed this event without its board check (fail-open, board lock busy): ${error.message}
`);
  process.exit(0);
}
installBudget(failOpen);
deferGatewayProbes();
function deferGatewayProbes() {
  Reflect.set(globalThis, /* @__PURE__ */ Symbol.for("sidequest.defer-gateway-probes"), true);
}

// src/hooks/session-start.ts
var import_node_fs11 = __toESM(require("node:fs"));
var import_node_path12 = __toESM(require("node:path"));

// src/hooks/shared/input.ts
var import_node_fs2 = __toESM(require("node:fs"));

// src/lib/exec-names.ts
var EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
var CLAUDE_PREFIX = "sidequest-exec-";
var READ_ONLY_CLAUDE_PREFIX = "sidequest-exec-readonly-";
var DIAGNOSTIC_PROBE_NAME = "sidequest-diagnostic-probe";
var DISPATCH_NAME = "sidequest-exec-dispatch";
var READ_ONLY_DISPATCH_NAME = "sidequest-exec-dispatch-readonly";
function stableClaudeName(effort) {
  return `${CLAUDE_PREFIX}${effort}`;
}
function stableReadOnlyClaudeName(effort) {
  return `${READ_ONLY_CLAUDE_PREFIX}${effort}`;
}
var BUNDLED_AGENT_NAMES = /* @__PURE__ */ new Set([
  DISPATCH_NAME,
  READ_ONLY_DISPATCH_NAME,
  DIAGNOSTIC_PROBE_NAME,
  ...EFFORTS.map(stableClaudeName),
  ...EFFORTS.map(stableReadOnlyClaudeName)
]);
var PLUGIN_NAMESPACE = "sidequest:";
function canonicalExecutorName(name) {
  if (!name.startsWith(PLUGIN_NAMESPACE)) return name;
  const unqualifiedName = name.slice(PLUGIN_NAMESPACE.length);
  return BUNDLED_AGENT_NAMES.has(unqualifiedName) ? unqualifiedName : name;
}

// src/hooks/shared/input.ts
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function readStdin() {
  try {
    const raw = import_node_fs2.default.readFileSync(0, "utf8");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    for (const field of ["agent_type", "agentType", "subagent_type"]) {
      const executor = parsed[field];
      if (typeof executor === "string") parsed[field] = canonicalExecutorName(executor);
    }
    return parsed;
  } catch (_) {
    return null;
  }
}
function stringField(input, ...names) {
  for (const name of names) {
    const value = input[name];
    if (value != null) return String(value);
  }
  return "";
}
function isSubagent(input) {
  return ["agent_id", "agentId", "agent_type", "agentType"].some((name) => {
    const identity = String(input[name] || "").trim().toLowerCase();
    return identity && identity !== "main" && identity !== "main-thread";
  });
}

// src/hooks/shared/output.ts
var import_node_crypto = __toESM(require("node:crypto"));
var CONTEXT_BUDGETS = Object.freeze({
  SessionStart: 4 * 1024,
  UserPromptSubmit: 1024,
  PreToolUse: 768,
  PreCompact: 1500,
  PostCompact: 1500,
  SubagentStart: 512,
  SubagentStop: 512,
  Stop: 512,
  PostToolUseFailure: 512,
  TeammateIdle: 512
});
function byteLength(value) {
  return Buffer.byteLength(value, "utf8");
}
function contextBudget(hookEventName) {
  return CONTEXT_BUDGETS[hookEventName] || 512;
}
function stableWatermark(value) {
  return import_node_crypto.default.createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}
function truncateUtf8(value, maxBytes) {
  if (byteLength(value) <= maxBytes) return value;
  let truncated = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    truncated += character;
    bytes += characterBytes;
  }
  return truncated;
}
function projectedText(hookEventName, value) {
  const budget = contextBudget(hookEventName);
  if (byteLength(value) <= budget) return value;
  const watermark = stableWatermark(value);
  const omission = `
[sidequest v1 id=${hookEventName} revision=${watermark}; content omitted (${budget}B budget). Full state: mcp__plugin_sidequest_board__comments({ref:"<ticket-ref>"}).]`;
  return `${truncateUtf8(value, Math.max(0, budget - byteLength(omission)))}${omission}`;
}
function writeJson(value) {
  process.stdout.write(JSON.stringify(value));
}
function writeContext(hookEventName, additionalContext, initialUserMessage = "") {
  writeJson({
    hookSpecificOutput: {
      hookEventName,
      additionalContext: projectedText(hookEventName, additionalContext),
      ...initialUserMessage ? { initialUserMessage } : {}
    }
  });
}

// src/hooks/shared/paths.ts
var import_node_path2 = __toESM(require("node:path"));
function pluginRoot() {
  return process.env.CLAUDE_PLUGIN_ROOT || import_node_path2.default.join(__dirname, "..");
}
function runtimeModule(name) {
  return import_node_path2.default.join(pluginRoot(), "lib", `${name}.js`);
}

// src/hooks/shared/compaction.ts
var import_node_fs3 = __toESM(require("node:fs"));
var import_node_os2 = __toESM(require("node:os"));
var import_node_path4 = __toESM(require("node:path"));

// src/lib/claude-home.ts
var import_node_os = __toESM(require("node:os"));
var import_node_path3 = __toESM(require("node:path"));
function resolveClaudeHome(explicit) {
  return explicit || process.env.SIDEQUEST_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || import_node_path3.default.join(import_node_os.default.homedir(), ".claude");
}
function resolveSidequestHome(env = process.env) {
  const explicit = String(env.SIDEQUEST_HOME || "").trim();
  if (explicit) return import_node_path3.default.resolve(explicit);
  const configDir = String(env.CLAUDE_CONFIG_DIR || "").trim();
  return import_node_path3.default.join(configDir ? import_node_path3.default.resolve(configDir) : import_node_path3.default.join(import_node_os.default.homedir(), ".claude"), "sidequest");
}

// src/hooks/shared/compaction.ts
var TRANSCRIPT_BYTES_THRESHOLD = 3 * 1024 * 1024;
function disabledValue(value) {
  return ["0", "false", "no", "off"].includes(String(value || "").trim().toLowerCase());
}
function compactionSuggestionsEnabled() {
  return !disabledValue(process.env.SIDEQUEST_COMPACTION_SUGGESTIONS);
}
function isPrimarySession(input) {
  return !isSubagent(input);
}
function stateDirectory() {
  const home = resolveSidequestHome();
  return import_node_path4.default.join(home, "compaction-suggestions");
}
function stateFile(sessionId3) {
  return import_node_path4.default.join(stateDirectory(), `${encodeURIComponent(sessionId3)}.json`);
}
function transcriptBytes(transcriptPath) {
  try {
    return import_node_fs3.default.statSync(String(transcriptPath || "")).size;
  } catch (_) {
    return 0;
  }
}
function writeState(sessionId3, state) {
  try {
    import_node_fs3.default.mkdirSync(stateDirectory(), { recursive: true });
    import_node_fs3.default.writeFileSync(stateFile(sessionId3), JSON.stringify(state));
    return true;
  } catch (_) {
    return false;
  }
}
function initializeCompactionState(sessionId3, transcriptPath) {
  if (!sessionId3 || !compactionSuggestionsEnabled()) return;
  const file = stateFile(sessionId3);
  if (import_node_fs3.default.existsSync(file)) return;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  writeState(sessionId3, { resetAt: now, ticketBaselineAt: now, transcriptBytes: transcriptBytes(transcriptPath) });
}
function replacementMarkerHome() {
  const sidequestHome = String(process.env.SIDEQUEST_HOME || "").trim();
  if (sidequestHome) return sidequestHome;
  const configDir = String(process.env.CLAUDE_CONFIG_DIR || "").trim();
  return import_node_path4.default.join(configDir || import_node_path4.default.join(import_node_os2.default.homedir(), ".claude"), "sidequest");
}
function replacementMarkerFile(sessionId3) {
  return import_node_path4.default.join(replacementMarkerHome(), "replacement-compactions", `${encodeURIComponent(sessionId3)}.json`);
}
function isReplacementCompaction(sessionId3) {
  if (!sessionId3) return false;
  const REPLACEMENT_MARKER_MAX_AGE_MS = 2 * 60 * 1e3;
  try {
    const stat2 = import_node_fs3.default.statSync(replacementMarkerFile(sessionId3));
    return Date.now() - stat2.mtimeMs <= REPLACEMENT_MARKER_MAX_AGE_MS;
  } catch (_) {
    return false;
  }
}

// src/hooks/shared/sweep-handoff.ts
var import_node_child_process = require("node:child_process");
var import_node_crypto2 = __toESM(require("node:crypto"));
var import_node_fs4 = __toESM(require("node:fs"));
var import_node_path5 = __toESM(require("node:path"));
var DEFERRAL_NOTICE = "sidequest: worktree sweep exceeded its SessionStart budget and is still running in the background.";
var EMPTY_SWEEP_PROGRESS = { planned: 0, removed: 0, keptByReason: {}, considered: 0, total: 0 };
var HANDOFF_FAILED_NOTICE = "sidequest: worktree sweep could not run, so stale agent worktrees were not collected this session.";
function deadlineMs() {
  const value = String(process.env.SIDEQUEST_SWEEP_DEADLINE_MS ?? "").trim();
  if (!value) return null;
  const raw = Number(value);
  return Number.isFinite(raw) && raw >= 0 ? raw : null;
}
function stateDirectory2() {
  const home = resolveSidequestHome();
  return import_node_path5.default.join(home, "sweep-reports");
}
function reportFile(cwd) {
  const key = import_node_crypto2.default.createHash("sha1").update(import_node_path5.default.resolve(cwd || ".")).digest("hex").slice(0, 16);
  return import_node_path5.default.join(stateDirectory2(), `${key}.json`);
}
function progressFile(cwd) {
  return reportFile(cwd).replace(/\.json$/, ".progress.json");
}
function normalizedProgress(value) {
  if (!value || typeof value !== "object") return EMPTY_SWEEP_PROGRESS;
  const record = value;
  const count = (candidate) => Number.isFinite(Number(candidate)) && Number(candidate) >= 0 ? Math.floor(Number(candidate)) : 0;
  const keptByReason = Object.fromEntries(Object.entries(record.keptByReason || {}).map(([reason, amount]) => [reason, count(amount)]).filter(([, amount]) => amount > 0));
  return {
    planned: count(record.planned),
    removed: count(record.removed),
    keptByReason,
    considered: count(record.considered),
    total: count(record.total)
  };
}
function writeSweepProgress(cwd, progress) {
  try {
    import_node_fs4.default.mkdirSync(stateDirectory2(), { recursive: true });
    import_node_fs4.default.writeFileSync(progressFile(cwd), JSON.stringify(normalizedProgress(progress)));
  } catch (_) {
  }
}
function readSweepProgress(cwd) {
  try {
    return normalizedProgress(JSON.parse(import_node_fs4.default.readFileSync(progressFile(cwd), "utf8")));
  } catch (_) {
    return EMPTY_SWEEP_PROGRESS;
  }
}
function clearSweepProgress(cwd) {
  try {
    import_node_fs4.default.rmSync(progressFile(cwd), { force: true });
  } catch (_) {
  }
}
function deferralNotice(cwd, progress, budgetMs = deadlineMs() ?? 0) {
  const kept = Object.values(progress.keptByReason).reduce((total, count) => total + count, 0);
  const reasons = Object.entries(progress.keptByReason).map(([reason, count]) => `${reason} ${count}`).join(", ") || "none";
  const command = `node "${pluginRoot()}/bin/sidequest.js" worktrees sweep --yes --project "${import_node_path5.default.resolve(cwd || ".")}"`;
  return `${DEFERRAL_NOTICE} Progress at the ${budgetMs}ms budget, not a final result: assessed ${progress.considered} of ${progress.total} candidate worktrees, planned ${progress.planned}, removed ${progress.removed}, skipped ${kept} (${reasons}). The detached sweep keeps running and reports on the next session start. Finish it sooner with ${command}.`;
}
function drainReport(cwd) {
  const file = reportFile(cwd);
  let raw;
  try {
    raw = import_node_fs4.default.readFileSync(file, "utf8");
  } catch (_) {
    return null;
  }
  import_node_fs4.default.rmSync(file, { force: true });
  clearSweepProgress(cwd);
  try {
    const parsed = JSON.parse(raw);
    const notices = parsed?.notices;
    return Array.isArray(notices) ? notices.map((notice) => String(notice)).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}
function sweepCwd(data) {
  return stringField(data, "cwd", "project_dir", "projectDir") || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}
function spawnSweepWorker(data, cwd, options) {
  return (0, import_node_child_process.spawn)(process.execPath, [
    import_node_path5.default.join(pluginRoot(), "hooks", "sweep-worktrees.js"),
    "--cwd",
    cwd,
    "--session",
    options.sessionId,
    // SQ-220: the child decides from these whether this start is a host restart, the only
    // start that may retire this session's unbound launches.
    "--source",
    stringField(data, "source"),
    "--subagent",
    isSubagent(data) ? "1" : "0"
  ], { detached: true, stdio: "ignore", windowsHide: true, ...options.env ? { env: options.env } : {} });
}
function carriedFile(cwd) {
  return reportFile(cwd).replace(/\.json$/, ".carried.json");
}
function readNotices(file) {
  try {
    const parsed = JSON.parse(import_node_fs4.default.readFileSync(file, "utf8"));
    const notices = parsed?.notices;
    return Array.isArray(notices) ? notices.map((notice) => String(notice)).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}
function drainCarried(cwd) {
  const file = carriedFile(cwd);
  if (!import_node_fs4.default.existsSync(file)) return [];
  const notices = readNotices(file);
  try {
    import_node_fs4.default.rmSync(file, { force: true });
  } catch (_) {
  }
  return notices;
}
function startSweepWorker(data) {
  const cwd = sweepCwd(data);
  const carried = [...drainCarried(cwd), ...drainReport(cwd) || []];
  writeSweepProgress(cwd, EMPTY_SWEEP_PROGRESS);
  try {
    return { carried, child: spawnSweepWorker(data, cwd, { sessionId: stringField(data, "session_id", "sessionId") }) };
  } catch (_) {
    clearSweepProgress(cwd);
    return { carried, child: null };
  }
}
function startSweep(data) {
  const { carried, child } = startSweepWorker(data);
  if (!child) return [...carried, HANDOFF_FAILED_NOTICE];
  child.once("error", () => {
  });
  child.unref();
  return carried;
}
async function runSweep(data) {
  const budget = deadlineMs();
  if (budget === null) return startSweep(data);
  const cwd = sweepCwd(data);
  const { carried, child } = startSweepWorker(data);
  if (!child) return [...carried, HANDOFF_FAILED_NOTICE];
  const outcome = await new Promise((resolve) => {
    if (budget === 0) return resolve("deferred");
    const timer = setTimeout(() => resolve("deferred"), budget);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve("exited");
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve("failed");
    });
  });
  if (outcome === "failed") {
    clearSweepProgress(cwd);
    return [...carried, HANDOFF_FAILED_NOTICE];
  }
  if (outcome === "deferred") {
    child.unref();
    return [...carried, deferralNotice(cwd, readSweepProgress(cwd), budget)];
  }
  const report = drainReport(cwd);
  return report === null ? [...carried, HANDOFF_FAILED_NOTICE] : [...carried, ...report];
}

// src/hooks/shared/audit-handoff.ts
var import_node_child_process2 = require("node:child_process");
var import_node_crypto3 = __toESM(require("node:crypto"));
var import_node_fs5 = __toESM(require("node:fs"));
var import_node_path6 = __toESM(require("node:path"));
var DEFAULT_AUDIT_DEADLINE_MS = 2500;
var AUDIT_DEFERRAL_NOTICE = "sidequest: audit report exceeded its SessionStart budget and is still running in the background.";
var AUDIT_FAILED_NOTICE = "sidequest: audit report could not run; run `sidequest audit` for detail.";
function auditDeadlineMs() {
  const raw = Number(process.env.SIDEQUEST_AUDIT_DEADLINE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_AUDIT_DEADLINE_MS;
}
function stateDirectory3() {
  const home = resolveSidequestHome();
  return import_node_path6.default.join(home, "audit-reports");
}
function auditReportFile(cwd) {
  const key = import_node_crypto3.default.createHash("sha1").update(import_node_path6.default.resolve(cwd || ".")).digest("hex").slice(0, 16);
  return import_node_path6.default.join(stateDirectory3(), `${key}.json`);
}
var AUDIT_REPORT_FRESH_MS = 10 * 60 * 1e3;
function readAuditHandoffReport(cwd) {
  try {
    const parsed = JSON.parse(import_node_fs5.default.readFileSync(auditReportFile(cwd), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      summary: String(parsed.summary || ""),
      finishedAt: typeof parsed.finishedAt === "string" ? parsed.finishedAt : "",
      surfacedAt: typeof parsed.surfacedAt === "string" ? parsed.surfacedAt : ""
    };
  } catch (_) {
    return null;
  }
}
function markSurfaced(cwd, report) {
  if (report.surfacedAt) return;
  try {
    import_node_fs5.default.writeFileSync(auditReportFile(cwd), JSON.stringify({ ...report, surfacedAt: (/* @__PURE__ */ new Date()).toISOString() }));
  } catch (_) {
  }
}
function auditReportFresh(report, now = Date.now()) {
  const finished = report && report.finishedAt ? Date.parse(report.finishedAt) : NaN;
  return Number.isFinite(finished) && now - finished >= 0 && now - finished <= AUDIT_REPORT_FRESH_MS;
}
function drainAuditHandoffReport(cwd) {
  const report = readAuditHandoffReport(cwd);
  if (!report || report.surfacedAt) return null;
  markSurfaced(cwd, report);
  return report.summary;
}
function auditCwd(data) {
  return stringField(data, "cwd", "project_dir", "projectDir") || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}
async function runAuditHandoff(data) {
  const cwd = auditCwd(data);
  const source = stringField(data, "source");
  if (source === "resume" || source === "compact") {
    const stored = readAuditHandoffReport(cwd);
    if (stored && auditReportFresh(stored)) {
      markSurfaced(cwd, stored);
      return stored.summary ? [stored.summary] : [];
    }
  }
  const carried = drainAuditHandoffReport(cwd);
  const notices = carried ? [carried] : [];
  let child;
  try {
    child = (0, import_node_child_process2.spawn)(process.execPath, [
      import_node_path6.default.join(pluginRoot(), "hooks", "audit-report.js"),
      "--cwd",
      cwd
    ], { detached: true, stdio: "ignore", windowsHide: true });
  } catch (_) {
    return [...notices, AUDIT_FAILED_NOTICE];
  }
  const budget = auditDeadlineMs();
  const outcome = await new Promise((resolve) => {
    if (budget === 0) return resolve("deferred");
    const timer = setTimeout(() => resolve("deferred"), budget);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve("exited");
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve("failed");
    });
  });
  if (outcome === "failed") return [...notices, AUDIT_FAILED_NOTICE];
  if (outcome === "deferred") {
    child.unref();
    return [...notices, `${AUDIT_DEFERRAL_NOTICE} Progress at the ${budget}ms budget; the detached report will be surfaced on the next session start.`];
  }
  const summary = drainAuditHandoffReport(cwd);
  return summary ? [...notices, summary] : notices;
}

// src/hooks/shared/worktree-sweep.ts
var import_node_child_process3 = require("node:child_process");
var import_node_fs6 = __toESM(require("node:fs"));
var import_promises = require("node:fs/promises");
var import_node_path7 = __toESM(require("node:path"));
var DEFAULT_NOT_INTEGRATED_SALVAGE_AGE_HOURS = 7 * 24;
function stateFile2() {
  const home = resolveSidequestHome();
  return import_node_path7.default.join(home, "worktree-sweep-sessions.json");
}
function readState() {
  try {
    return JSON.parse(import_node_fs6.default.readFileSync(stateFile2(), "utf8"));
  } catch (_) {
    return {};
  }
}
function writeState2(state) {
  try {
    import_node_fs6.default.mkdirSync(import_node_path7.default.dirname(stateFile2()), { recursive: true });
    import_node_fs6.default.writeFileSync(stateFile2(), JSON.stringify(state), "utf8");
  } catch (_) {
  }
}
function sessionId(data) {
  return stringField(data, "session_id", "sessionId") || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || "";
}
function sessionWorktreePath(start) {
  const resolved = import_node_path7.default.resolve(start);
  let candidate = resolved;
  for (; ; ) {
    try {
      if (import_node_fs6.default.existsSync(import_node_path7.default.join(candidate, ".git"))) return candidate;
    } catch (_) {
      return resolved;
    }
    const parent = import_node_path7.default.dirname(candidate);
    if (parent === candidate) return resolved;
    candidate = parent;
  }
}
function currentProject(data, store) {
  const start = stringField(data, "cwd", "project_dir", "projectDir") || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const currentPath = store.nearestRepoRoot(start);
  const found = store.findProject(currentPath);
  return {
    project: found.ok && found.slug && found.meta?.path ? { slug: found.slug, path: found.meta.path } : null,
    sessionPath: sessionWorktreePath(start)
  };
}
function registerSweepSession(data) {
  const id = sessionId(data);
  if (!id) return;
  try {
    const store = require(runtimeModule("store"));
    const { project, sessionPath } = currentProject(data, store);
    if (!project) return;
    const state = readState();
    state.sessions = state.sessions || {};
    state.sessions[id] = sessionPath;
    writeState2(state);
  } catch (_) {
  }
}

// src/hooks/shared/registry-breadcrumb.ts
var import_node_child_process4 = require("node:child_process");
var import_node_crypto4 = __toESM(require("node:crypto"));
var import_node_fs7 = __toESM(require("node:fs"));
var import_node_os3 = __toESM(require("node:os"));
var import_node_path8 = __toESM(require("node:path"));
var SCHEMA_VERSION = 1;
var WRITER_LOCK_STALE_MS = 30 * 1e3;
function registryHome() {
  const override = String(process.env.SIDEQUEST_REGISTRY_HOME || "").trim();
  return override || import_node_os3.default.homedir();
}
function pluginVersion(root) {
  const parsed = JSON.parse(import_node_fs7.default.readFileSync(import_node_path8.default.join(root, ".claude-plugin", "plugin.json"), "utf8"));
  if (!parsed || typeof parsed !== "object" || !("version" in parsed)) throw new Error("plugin manifest has no version");
  return String(parsed.version);
}
function registryPath(home = registryHome()) {
  return import_node_path8.default.join(home, ".claude", "toolshed", "registry", "sidequest.json");
}
function writerLockPath(home = registryHome()) {
  return import_node_path8.default.join(import_node_path8.default.dirname(registryPath(home)), ".sidequest.writer.lock");
}
function futureSchema(file) {
  try {
    const value = JSON.parse(import_node_fs7.default.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || !("schemaVersion" in value)) return false;
    const schemaVersion = value.schemaVersion;
    return Number.isInteger(schemaVersion) && Number(schemaVersion) > SCHEMA_VERSION;
  } catch (_) {
    return false;
  }
}
function serialized(value) {
  return JSON.stringify(value, null, 2) + "\n";
}
function breadcrumb(root, version) {
  return {
    schemaVersion: SCHEMA_VERSION,
    name: "sidequest",
    version,
    root,
    capabilities: ["tickets", "dashboard"]
  };
}
function breadcrumbCurrent(options = {}) {
  const root = options.root || pluginRoot();
  const file = registryPath(options.home || registryHome());
  const version = options.version || pluginVersion(root);
  try {
    if (import_node_fs7.default.readFileSync(file, "utf8") === serialized(breadcrumb(root, version))) return true;
  } catch (_) {
    return false;
  }
  return futureSchema(file);
}
function acquireWriterLock(lockFile) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      import_node_fs7.default.mkdirSync(import_node_path8.default.dirname(lockFile), { recursive: true });
      import_node_fs7.default.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if (!error || error.code !== "EEXIST") return false;
      try {
        if (Date.now() - import_node_fs7.default.statSync(lockFile).mtimeMs <= WRITER_LOCK_STALE_MS) return false;
        import_node_fs7.default.rmSync(lockFile, { force: true });
      } catch (_) {
        return false;
      }
    }
  }
  return false;
}
function ensureBreadcrumbDetached(options = {}) {
  const root = options.root || pluginRoot();
  const home = options.home || registryHome();
  try {
    if (breadcrumbCurrent({ ...options, root, home })) return "current";
  } catch (_) {
    return "failed";
  }
  const lockFile = writerLockPath(home);
  if (!acquireWriterLock(lockFile)) return "in-flight";
  try {
    const child = (0, import_node_child_process4.spawn)(process.execPath, [import_node_path8.default.join(root, "hooks", "registry-writer.js"), "--lock", lockFile], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, SIDEQUEST_REGISTRY_HOME: home }
    });
    child.on("error", () => {
      try {
        import_node_fs7.default.rmSync(lockFile, { force: true });
      } catch (_) {
      }
    });
    child.unref();
    return "spawned";
  } catch (_) {
    try {
      import_node_fs7.default.rmSync(lockFile, { force: true });
    } catch (_2) {
    }
    return "failed";
  }
}

// src/hooks/shared/questions.ts
var import_node_crypto5 = __toESM(require("node:crypto"));
var import_node_fs8 = __toESM(require("node:fs"));
var import_node_path9 = __toESM(require("node:path"));
var ORPHAN_AFTER_MS = 10 * 60 * 1e3;
var MARKER_RETENTION_MS = 7 * 24 * 60 * 60 * 1e3;
function questionLog() {
  return require(runtimeModule("store/question-log"));
}
function hash(value) {
  return import_node_crypto5.default.createHash("sha256").update(value).digest("hex");
}
function stateDir(...parts) {
  return import_node_path9.default.join(resolveSidequestHome(), "hook-state", ...parts);
}
function seenFile(qid) {
  return stateDir("question-seen", qid);
}
function sessionEndedFile(sessionId3) {
  return stateDir("question-session-ended", hash(sessionId3));
}
function mtimeMs(file) {
  try {
    return import_node_fs8.default.statSync(file).mtimeMs;
  } catch (_) {
    return null;
  }
}
function projectSlugFor(start, store) {
  try {
    let project = store.findProject(store.nearestRepoRoot(start));
    if (!project.ok || !project.slug) project = store.findProject(start);
    return project.ok && project.slug ? project.slug : null;
  } catch (_) {
    return null;
  }
}
function routedTo(question, sessionId3, now) {
  const owner = question.asked.ownerSession;
  if (!owner || owner === sessionId3) return true;
  if (mtimeMs(sessionEndedFile(owner)) !== null) return true;
  const lastSeen = mtimeMs(seenFile(question.qid)) ?? Date.parse(question.asked.at);
  return Number.isFinite(lastSeen) && now - lastSeen >= ORPHAN_AFTER_MS;
}
function routedOpenQuestions(slug, sessionId3, now = Date.now()) {
  const ql = questionLog();
  const dir = ql.questionLogDir(slug);
  if (!import_node_fs8.default.existsSync(dir)) return [];
  return ql.openQuestions(dir).filter((question) => routedTo(question, sessionId3, now));
}
function byteLength2(value) {
  return Buffer.byteLength(value, "utf8");
}
function clipText(value, maxBytes) {
  const flat = String(value || "").replace(/\s+/g, " ").trim();
  if (byteLength2(flat) <= maxBytes) return flat;
  let clipped = "";
  for (const character of flat) {
    if (byteLength2(clipped + character) > Math.max(0, maxBytes - byteLength2("…"))) break;
    clipped += character;
  }
  return `${clipped.trimEnd()}…`;
}
function questionLabel(question) {
  return `${question.ref} ${question.seq}`;
}
function questionSummaryLine(questions, maxBytes = 400) {
  if (!questions.length) return "";
  const shown = questions.slice(0, 6).map(questionLabel).join(", ");
  const extra = questions.length > 6 ? ` (+${questions.length - 6} more)` : "";
  const line = `Sidequest: ${questions.length} open question${questions.length === 1 ? "" : "s"} need${questions.length === 1 ? "s" : ""} the user: ${shown}${extra}. Read each with pulse({ref}), ask with AskUserQuestion, then answer({ref,question,text}).`;
  return clipText(line, maxBytes);
}

// src/hooks/diagnostic-worktree-warning.ts
var import_node_fs9 = __toESM(require("node:fs"));
var import_node_path10 = __toESM(require("node:path"));
var ENDED_RUN_WINDOW_MS = 2 * 60 * 60 * 1e3;
function gitDirectory(entry) {
  try {
    if (import_node_fs9.default.statSync(entry).isDirectory()) return entry;
    const linkedGitDirectory = /^gitdir:\s*(.+)$/m.exec(import_node_fs9.default.readFileSync(entry, "utf8"))?.[1];
    return linkedGitDirectory ? import_node_path10.default.resolve(import_node_path10.default.dirname(entry), linkedGitDirectory.trim()) : null;
  } catch (_) {
    return null;
  }
}
function checkoutLocation(start) {
  let current = import_node_path10.default.resolve(start);
  for (; ; ) {
    const found = gitDirectory(import_node_path10.default.join(current, ".git"));
    if (found) {
      if (import_node_path10.default.basename(found) === ".git") return { checkoutRoot: current, projectRoot: current };
      const commonGitDirectory = import_node_path10.default.resolve(found, "..", "..");
      if (import_node_path10.default.basename(commonGitDirectory) === ".git") return { checkoutRoot: current, projectRoot: import_node_path10.default.dirname(commonGitDirectory) };
      return null;
    }
    const parent = import_node_path10.default.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
function comparablePath(value) {
  try {
    const lease = require(runtimeModule("kernel/worktree"));
    return lease.canonicalPath(value);
  } catch (_) {
    const resolved = import_node_path10.default.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
}
function agentWorktreeRoots(projectRoot) {
  try {
    const worktrees = require(runtimeModule("worktrees"));
    return worktrees.agentWorktreeRoots(projectRoot);
  } catch (_) {
    return [import_node_path10.default.join(projectRoot, ".claude", "worktrees")];
  }
}
function endedRecently(dispatch, now) {
  const at = Date.parse(String(dispatch.terminalAt || dispatch.launchedAt || dispatch.preparedAt || ""));
  return Number.isFinite(at) && now - at <= ENDED_RUN_WINDOW_MS;
}
function lifecycleOf(store, ticket, dispatch, now) {
  if (!dispatch.terminalAt) return ticket.claim?.by && !store.claimReclaimable(ticket, now) ? "live" : "ended";
  return store.pendingSubmission(ticket) ? "candidate" : "ended";
}
function boardWorktrees(projectRoot, now) {
  try {
    const store = require(runtimeModule("store"));
    const project = store.findProject(projectRoot);
    if (!project.ok || !project.slug) return [];
    return store.listTickets(project.slug).flatMap((ticket) => {
      const dispatch = ticket.dispatch;
      const worktree = String(dispatch?.worktree || "").trim();
      if (!dispatch || !worktree || dispatch.sharedTree !== false) return [];
      const lifecycle = lifecycleOf(store, ticket, dispatch, now);
      if (lifecycle === "ended" && !endedRecently(dispatch, now)) return [];
      return [{ worktree, ref: String(ticket.ref || ""), lifecycle, onDisk: import_node_fs9.default.existsSync(worktree) }];
    });
  } catch (_) {
    return [];
  }
}
function unclaimedWorktreeDirectories(roots) {
  return roots.flatMap((root) => {
    try {
      return import_node_fs9.default.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.startsWith("agent-")).map((entry) => ({ worktree: import_node_path10.default.join(root, entry.name), ref: "", lifecycle: "ended", onDisk: true }));
    } catch (_) {
      return [];
    }
  });
}
function foreignWorktrees(location, roots, now) {
  const own = comparablePath(location.checkoutRoot);
  const byPath = /* @__PURE__ */ new Map();
  for (const candidate of [...boardWorktrees(location.projectRoot, now), ...unclaimedWorktreeDirectories(roots)]) {
    const key = comparablePath(candidate.worktree);
    if (key === own || byPath.has(key)) continue;
    byPath.set(key, candidate);
  }
  return [...byPath.values()];
}
function refList(worktrees) {
  const refs = worktrees.map((entry) => entry.ref).filter(Boolean).sort();
  return refs.length ? refs.join(", ") : "an unnamed dispatch";
}
function warningFor(worktrees, roots) {
  const live = worktrees.filter((entry) => entry.lifecycle === "live");
  const candidates = worktrees.filter((entry) => entry.lifecycle === "candidate");
  const gone = worktrees.filter((entry) => !entry.onDisk);
  const sentences = [
    `sidequest: ${worktrees.length} foreign agent worktree${worktrees.length === 1 ? "" : "s"} in play, and Claude Code delivers their LSP diagnostics into YOUR context because that registry is keyed per session, not per agent.`
  ];
  if (gone.length) sentences.push(`${gone.length} of those ${gone.length === 1 ? "paths is" : "paths are"} already gone from disk, and a diagnostic naming a path that no longer exists is always false.`);
  if (live.length) sentences.push(`${live.length} hold${live.length === 1 ? "s" : ""} a live claim (${refList(live)}): errors there are expected mid-refactor state and never outrank that executor's own verify.`);
  if (candidates.length) sentences.push(`Actionable exception: ${refList(candidates)} hold${candidates.length === 1 ? "s" : ""} a candidate awaiting integration, so a diagnostic in that worktree outweighs an executor's \`verify passed\` and is worth reading before you integrate.`);
  sentences.push("Keep error-severity diagnostics in your own files actionable.");
  sentences.push(`Nothing under ${roots.join(" or ")} is yours.`);
  return sentences.join(" ");
}
function diagnosticWorktreeWarning(input, now = Date.now()) {
  const start = stringField(input, "cwd", "project_dir", "projectDir") || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const location = checkoutLocation(start);
  if (!location) return "";
  const roots = agentWorktreeRoots(location.projectRoot);
  const worktrees = foreignWorktrees(location, roots, now);
  return worktrees.length ? warningFor(worktrees, roots) : "";
}

// src/lib/plugin-freshness.ts
var import_node_crypto6 = __toESM(require("node:crypto"));
var import_node_fs10 = __toESM(require("node:fs"));
var import_node_os4 = __toESM(require("node:os"));
var import_node_path11 = __toESM(require("node:path"));
var SIDEQUEST_PLUGIN_ID = "sidequest@loadout";
function claudeHome(options = {}) {
  return resolveClaudeHome(options.claudeHome);
}
function normalizedPath(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  return import_node_path11.default.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
function pathsOverlap(left, right) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}
function parseSemver(value) {
  const match = String(value || "").match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]+)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]+))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) return null;
  return { core: match.slice(1, 4).map(Number), prerelease: match[4] ? match[4].split(".") : [] };
}
function compareSemver(left, right) {
  const first = parseSemver(left);
  const second = parseSemver(right);
  if (!first || !second) return null;
  for (let index = 0; index < first.core.length; index += 1) {
    if (first.core[index] !== second.core[index]) return first.core[index] < second.core[index] ? -1 : 1;
  }
  if (!first.prerelease.length || !second.prerelease.length) {
    return first.prerelease.length === second.prerelease.length ? 0 : first.prerelease.length ? -1 : 1;
  }
  const length = Math.max(first.prerelease.length, second.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    if (first.prerelease[index] === void 0) return -1;
    if (second.prerelease[index] === void 0) return 1;
    if (first.prerelease[index] === second.prerelease[index]) continue;
    const firstNumber = /^\d+$/.test(first.prerelease[index]);
    const secondNumber = /^\d+$/.test(second.prerelease[index]);
    if (firstNumber && secondNumber) return Number(first.prerelease[index]) < Number(second.prerelease[index]) ? -1 : 1;
    if (firstNumber !== secondNumber) return firstNumber ? -1 : 1;
    return first.prerelease[index] < second.prerelease[index] ? -1 : 1;
  }
  return 0;
}
function registryInstalls(projectPath, options = {}) {
  let registry;
  try {
    registry = JSON.parse(import_node_fs10.default.readFileSync(import_node_path11.default.join(claudeHome(options), "plugins", "installed_plugins.json"), "utf8"));
  } catch (_) {
    return [];
  }
  const installs = registry.plugins?.[SIDEQUEST_PLUGIN_ID];
  if (!Array.isArray(installs)) return [];
  const currentPath = normalizedPath(projectPath);
  if (!currentPath) return [];
  return installs.filter((install) => {
    if (!install || typeof install !== "object") return false;
    if (install.scope === "user") return true;
    const installedProject = normalizedPath(install.projectPath);
    return installedProject !== null && pathsOverlap(currentPath, installedProject);
  });
}
function loadedPluginVersion(pluginRoot2 = process.env.CLAUDE_PLUGIN_ROOT) {
  if (!pluginRoot2) return null;
  try {
    const manifest = JSON.parse(import_node_fs10.default.readFileSync(import_node_path11.default.join(pluginRoot2, ".claude-plugin", "plugin.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch (_) {
    return null;
  }
}
function installedSidequestVersion(projectPath, options = {}) {
  const installs = registryInstalls(projectPath, options);
  const projectInstall = installs.find((install) => install.scope === "project" || install.scope === "local");
  const selected = projectInstall || installs.find((install) => install.scope === "user");
  return typeof selected?.version === "string" ? selected.version : null;
}
function sidequestReloadWarning(projectPath, options = {}) {
  const loadedVersion = loadedPluginVersion(options.pluginRoot);
  const installedVersion = installedSidequestVersion(projectPath, options);
  if (!loadedVersion || !installedVersion || compareSemver(loadedVersion, installedVersion) !== -1) return "";
  return `Sidequest: loaded ${loadedVersion}, installed ${installedVersion}. Run /reload-plugins or restart Claude Code before dispatching work.`;
}
function stateDirectory4(options = {}) {
  return options.stateDirectory || import_node_path11.default.join(import_node_os4.default.tmpdir(), "loadout", "freshness-warnings", "loaded-plugin-versions");
}
function sessionId2(input) {
  const value = input.session_id ?? input.sessionId;
  return value == null ? "" : String(value);
}
function loadedVersionStateFile(input, pluginId = SIDEQUEST_PLUGIN_ID, options = {}) {
  const id = sessionId2(input);
  if (!id) return null;
  const digest = import_node_crypto6.default.createHash("sha256").update(`${id}\0${pluginId}`).digest("hex");
  return import_node_path11.default.join(stateDirectory4(options), `${digest}.json`);
}
function reportLoadedSidequestVersion(input, options = {}) {
  const version = loadedPluginVersion(options.pluginRoot);
  const stateFile3 = loadedVersionStateFile(input, SIDEQUEST_PLUGIN_ID, options);
  if (!version || !stateFile3) return version;
  try {
    import_node_fs10.default.mkdirSync(import_node_path11.default.dirname(stateFile3), { recursive: true });
    import_node_fs10.default.writeFileSync(stateFile3, JSON.stringify({ pluginId: SIDEQUEST_PLUGIN_ID, version }));
  } catch (_) {
  }
  return version;
}

// src/hooks/session-start.ts
var MAX_SESSION_CONTEXT_BYTES = 4 * 1024;
var MAX_WORKFORCE_BYTES = 800;
var MAX_WORKFORCE_DESCRIPTION = 90;
function truncateText(value, max) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : text.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}
function workforceSection() {
  try {
    const store = require(runtimeModule("store"));
    const start = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const found = store.findProject(store.nearestRepoRoot(start));
    const project = found.ok && found.slug ? found.slug : "";
    if (!project || store.projectDispatchAdmission(project).status !== "routed") return "";
    const header = "YOUR EXECUTORS — delegate work AND investigation to them:";
    const entries = store.getCategories({ project, includeDisabled: false }).map((category) => {
      const route = store.resolveCategoryRoute(category);
      return {
        id: String(category.id || "").trim(),
        route: `(${route.model}·${route.effort})`,
        description: truncateText(category.description, MAX_WORKFORCE_DESCRIPTION),
        usable: Boolean(route.exec)
      };
    }).filter((entry) => entry.usable);
    const priority = /* @__PURE__ */ new Set(["codebase-exploration", "debugging", "spike-investigation", "source-lookup", "evidence-research", "visual-evaluation"]);
    const preferred = [...entries.filter((entry) => priority.has(entry.id)), ...entries.filter((entry) => !priority.has(entry.id))];
    const bytesFor = (lines) => Buffer.byteLength([header, ...lines].join("\n"));
    const base = preferred.map((entry) => `${entry.id} — ${entry.route}`);
    if (bytesFor(base) > MAX_WORKFORCE_BYTES) {
      const bounded = [];
      for (let index = 0; index < base.length; index += 1) {
        const line = base[index] || "";
        const truncation = `… ${base.length - index} more enabled categories.`;
        if (bytesFor([...bounded, line, truncation]) > MAX_WORKFORCE_BYTES) return [header, ...bounded, truncation].join("\n");
        bounded.push(line);
      }
    }
    const descriptions = /* @__PURE__ */ new Map();
    for (const entry of preferred) {
      if (!entry.description) continue;
      descriptions.set(entry.id, entry.description);
      const lines = preferred.map((candidate) => `${candidate.id} — ${descriptions.get(candidate.id) ? descriptions.get(candidate.id) + " " : ""}${candidate.route}`);
      if (bytesFor(lines) > MAX_WORKFORCE_BYTES) descriptions.delete(entry.id);
    }
    return [header, ...preferred.map((entry) => `${entry.id} — ${descriptions.get(entry.id) || "enabled"} ${entry.route}`)].join("\n");
  } catch (_) {
    return "";
  }
}
function truncateUtf82(value, maxBytes) {
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}
function withWorkforce(context) {
  const section = workforceSection();
  if (!section) return truncateUtf82(context, MAX_SESSION_CONTEXT_BYTES);
  const contextBytes = MAX_SESSION_CONTEXT_BYTES - Buffer.byteLength(section) - 1;
  return `${truncateUtf82(context, Math.max(0, contextBytes))}
${section}`;
}
function nudgeOff() {
  const value = String(process.env.SIDEQUEST_NUDGE || "").trim().toLowerCase();
  return value === "off" || value === "0" || value === "false" || value === "no";
}
function checkpointingGuidance(data) {
  const model = stringField(data, "model").toLowerCase();
  const tier = model.includes("haiku") ? "Haiku" : model.includes("sonnet") ? "Sonnet" : "";
  if (!tier) return "";
  return ` CHECKPOINT MODE (${tier}): proceed on cheap reversible config and route edits; ask before irreversible spend, deletion, or an incomplete-evidence judgment.`;
}
function dispatchAdmissionStatus(data) {
  try {
    const store = require(runtimeModule("store"));
    const start = stringField(data, "cwd", "project_dir", "projectDir") || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const found = store.findProject(store.nearestRepoRoot(start));
    return found.ok && found.slug ? store.projectDispatchAdmission(found.slug).status : "no-project";
  } catch (_) {
    return "no-project";
  }
}
function upstreamDefectDestination() {
  try {
    const store = require(runtimeModule("store"));
    const project = store.listProjects({ all: true }).find((candidate) => {
      const root = String(candidate.path || "").trim();
      return root && import_node_fs11.default.existsSync(import_node_path12.default.join(root, "plugins", "sidequest", ".claude-plugin", "plugin.json"));
    });
    if (project) return `Offer to file it as a ticket on the ${project.name} board on this machine (the Loadout working copy), not via the Anthropic feedback tool.`;
  } catch (_) {
  }
  return "Offer to file it as a GitHub issue on poindexter12/loadout, not via the Anthropic feedback tool. Any GitHub body, comment, reply, or closure note you author must stand alone: summarize a sanitized reproduction, relevant findings, and version with public issue, PR, commit, or release links; omit local SQ-/US- IDs, board slugs, local-only paths, and board-only references. Preserve reporter text unless authorized to edit it; do not strip diagnostic error text or hand-edit historical changelogs or generated release history.";
}
function hasMidWaveBoard(data) {
  if (process.env.SIDEQUEST_AGENT) return false;
  const source = stringField(data, "source");
  if (source !== "startup" && source !== "resume") return false;
  try {
    const store = require(runtimeModule("store"));
    const start = stringField(data, "cwd", "project_dir", "projectDir") || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const found = store.findProject(store.nearestRepoRoot(start));
    if (!found.ok || !found.slug) return false;
    return store.worktreeGcTickets().some((ticket) => ticket.project === found.slug && !ticket.archived && ticket.status !== "done" && (Boolean(ticket.submission?.commit && !ticket.submission.integratedAt) || Boolean(ticket.claimLive && ticket.dispatch && !ticket.dispatch.terminalAt)));
  } catch (_) {
    return false;
  }
}
function openQuestionLine(data, sessionId3) {
  if (process.env.SIDEQUEST_AGENT || !sessionId3 || !isPrimarySession(data)) return "";
  try {
    const store = require(runtimeModule("store"));
    const slug = projectSlugFor(stringField(data, "cwd", "project_dir", "projectDir") || process.env.CLAUDE_PROJECT_DIR || process.cwd(), store);
    return slug ? questionSummaryLine(routedOpenQuestions(slug, sessionId3), 300) : "";
  } catch (_) {
    return "";
  }
}
function emit(context, notice, initialUserMessage = "") {
  const output = notice ? `${notice}
${context}` : context;
  writeContext("SessionStart", withWorkforce(output), initialUserMessage);
}
async function main() {
  try {
    ensureBreadcrumbDetached();
  } catch (_) {
  }
  const data = readStdin();
  if (!data) return;
  const sessionId3 = stringField(data, "session_id", "sessionId") || process.env.CLAUDE_CODE_SESSION_ID || "";
  if (isPrimarySession(data)) {
    initializeCompactionState(sessionId3, data.transcript_path || data.transcriptPath);
  }
  reportLoadedSidequestVersion(data, { pluginRoot: pluginRoot() });
  const freshnessNotice = sidequestReloadWarning(stringField(data, "cwd", "project_dir", "projectDir") || process.env.CLAUDE_PROJECT_DIR || process.cwd(), { pluginRoot: pluginRoot() });
  registerSweepSession(data);
  let sweepNotices = [];
  let auditNotices = [];
  [sweepNotices, auditNotices] = await Promise.all([
    runSweep(data).catch((error) => [`sidequest: worktree sweep failed: ${error instanceof Error ? error.message : String(error)}`]),
    runAuditHandoff(data).catch(() => [])
  ]);
  const source = stringField(data, "source");
  const restartNotice = [
    openQuestionLine(data, sessionId3),
    freshnessNotice,
    source === "compact" || source === "resume" ? "" : diagnosticWorktreeWarning(data),
    ...sweepNotices,
    ...auditNotices
  ].filter(Boolean).join("\n");
  if (nudgeOff()) return;
  const cli = `node "${pluginRoot()}/bin/sidequest.js"`;
  const watch = `Arm a persistent Monitor running ${cli} watch --project <path>; ticket alerts default to dispatches prepared by this session plus unowned and terminal tickets, while failed GitHub CI runs stay project-wide. Use --all for project-wide ticket alerts. Skip it if Monitor is unavailable.`;
  const dispatchAdmission = dispatchAdmissionStatus(data);
  const boardAuthorization = dispatchAdmission === "routed" ? "Quick edits at a named or known location, one-line fixes, operational requests, and direct questions stay inline and do not load user-story. For work beyond a small task, load the user-story skill before ticketing or dispatching; do not plan it inline. A usable Sidequest project route authorizes the ROUTE, not the MANDATE: wanted work goes to a ticket and a dispatched executor, not inline, and you need not ask. Before filing, name who asked and what breaks if nobody does it; if you only noticed it, report it and file nothing. For independent per-item work, shard implementation and read-only investigation tickets, then dispatch each wave concurrently; isolated-worktree overlap is an integration concern, while sequential dependencies or a shared design decision stay together. Ask before work beyond the approved scope unless explicit standing permission covers it." : "Sidequest has no usable project route here, so substantive work may stay inline. The first Board MCP call auto-registers this project; then use board_config to enable a category with an available executor before asking for board dispatch.";
  const inlineBoundary = dispatchAdmission === "routed" ? "" : "Specific one-file or one-prompt asks stay inline unless dependency or risk warrants dispatch; say why. Ask before work beyond the approved scope unless explicit standing permission covers it.";
  const fanoutGuidance = dispatchAdmission === "routed" ? "" : "For independent per-item work, shard implementation and read-only investigation tickets, then dispatch each wave concurrently; isolated-worktree overlap is an integration concern, while sequential dependencies or a shared design decision stay together.";
  const upstreamDefects = `If Sidequest itself misbehaves (a refusal contradicting observed state, a dead retrieval handle, a guard loop, a reproducible tool error), report it to the user with the reproducing evidence as an upstream defect; never encode a workaround into project rules, hooks, or memory, and mark any unavoidable stopgap temporary, naming the defect it awaits. ${upstreamDefectDestination()}`;
  const checkpoint = checkpointingGuidance(data);
  const recovery = "Context is UTF-8 bounded. Omitted details name a typed board retrieval call.";
  const initialUserMessage = hasMidWaveBoard(data) ? "/sidequest:sidequest" : "";
  if (source === "compact" || source === "resume") {
    if (source === "compact" && isReplacementCompaction(sessionId3)) {
      emit(
        "sidequest: history retained across a replacement compaction; prior board/session context is already in the transcript.",
        restartNotice,
        initialUserMessage
      );
      return;
    }
    emit(
      `=== sidequest (active — context restored) ===
${recovery}
ROLE: ORCHESTRATOR. ${checkpoint}${checkpoint ? " " : ""}${boardAuthorization} ${watch} ${inlineBoundary} ${fanoutGuidance} ${upstreamDefects} Dispatch executors with the returned spawn unchanged. Ticket and dispatch before multi-file investigation. never TaskOutput. Reconnect Board MCP, re-dispatch, and spawn the exact returned executor before recovering lifecycle work. Use pulse/changes for liveness; a restored window replays background-task reminders that can name already-finished agents, so believe the board over them and do not investigate. Never TaskStop an executor: a finished one has already stopped, and its dispatch name is a SendMessage address, not a TaskStop task id. Keep live claims, retained continuations, and integration candidates steerable. If a board path refuses verified work, deliver it yourself through groomClose with deliveryCommit and record the refusal evidence. Board MCP is the lifecycle authority; no Sidequest CLI or raw Agent fallback.`,
      restartNotice,
      initialUserMessage
    );
    return;
  }
  emit(
    `=== sidequest (active) ===
${recovery}
ROLE: ORCHESTRATOR. ${checkpoint}${checkpoint ? " " : ""}${boardAuthorization} ${watch} ${inlineBoundary} ${fanoutGuidance} ${upstreamDefects} Substantive multi-file changes and investigations need tickets, then dispatch and the returned executor. Operational requests can run inline. Use board MCP tools first. Tiny lookups use Read, Glob, Grep, or WebFetch. Do not use TaskOutput. One diagnose-first retry; two failures need evidence and user escalation. Never TaskStop an executor: a finished one has already stopped, and its dispatch name is a SendMessage address, not a TaskStop task id. Keep live claims, retained continuations, and integration candidates steerable. When a board path refuses verified work, deliver it yourself through groomClose with deliveryCommit and record the refusal evidence. Workers own claimed work and report conflicts, verification, and cleanup.`,
    restartNotice,
    initialUserMessage
  );
}
main().catch((error) => {
  console.error(`sidequest: session-start failed: ${error instanceof Error ? error.message : String(error)}`);
});
