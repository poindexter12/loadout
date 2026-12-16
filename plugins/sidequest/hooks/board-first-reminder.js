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

// src/hooks/shared/questions.ts
var import_node_crypto2 = __toESM(require("node:crypto"));
var import_node_fs3 = __toESM(require("node:fs"));
var import_node_path4 = __toESM(require("node:path"));

// src/lib/claude-home.ts
var import_node_os = __toESM(require("node:os"));
var import_node_path3 = __toESM(require("node:path"));
function resolveSidequestHome(env = process.env) {
  const explicit = String(env.SIDEQUEST_HOME || "").trim();
  if (explicit) return import_node_path3.default.resolve(explicit);
  const configDir = String(env.CLAUDE_CONFIG_DIR || "").trim();
  return import_node_path3.default.join(configDir ? import_node_path3.default.resolve(configDir) : import_node_path3.default.join(import_node_os.default.homedir(), ".claude"), "sidequest");
}

// src/hooks/shared/questions.ts
var ORPHAN_AFTER_MS = 10 * 60 * 1e3;
var MARKER_RETENTION_MS = 7 * 24 * 60 * 60 * 1e3;
function questionLog() {
  return require(runtimeModule("store/question-log"));
}
function hash(value) {
  return import_node_crypto2.default.createHash("sha256").update(value).digest("hex");
}
function stateDir(...parts) {
  return import_node_path4.default.join(resolveSidequestHome(), "hook-state", ...parts);
}
function suppressionFile(sessionId) {
  return stateDir(`question-surfaced-${hash(sessionId)}.json`);
}
function seenFile(qid) {
  return stateDir("question-seen", qid);
}
function sessionEndedFile(sessionId) {
  return stateDir("question-session-ended", hash(sessionId));
}
function writeAtomic(file, contents) {
  import_node_fs3.default.mkdirSync(import_node_path4.default.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  import_node_fs3.default.writeFileSync(temp, contents);
  import_node_fs3.default.renameSync(temp, file);
}
function mtimeMs(file) {
  try {
    return import_node_fs3.default.statSync(file).mtimeMs;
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
function surfacedQids(sessionId) {
  try {
    const parsed = JSON.parse(import_node_fs3.default.readFileSync(suppressionFile(sessionId), "utf8"));
    return new Set(Array.isArray(parsed.qids) ? parsed.qids.filter((qid) => typeof qid === "string") : []);
  } catch (_) {
    return /* @__PURE__ */ new Set();
  }
}
function markSurfaced(sessionId, qids) {
  if (!sessionId || !qids.length) return;
  const ql = questionLog();
  try {
    const merged = surfacedQids(sessionId);
    for (const qid of qids) merged.add(qid);
    writeAtomic(suppressionFile(sessionId), JSON.stringify({ qids: [...merged] }));
  } catch (_) {
  }
  for (const qid of qids) {
    if (!ql.isQuestionId(qid)) continue;
    try {
      writeAtomic(seenFile(qid), (/* @__PURE__ */ new Date()).toISOString());
    } catch (_) {
    }
  }
}
function routedTo(question, sessionId, now) {
  const owner = question.asked.ownerSession;
  if (!owner || owner === sessionId) return true;
  if (mtimeMs(sessionEndedFile(owner)) !== null) return true;
  const lastSeen = mtimeMs(seenFile(question.qid)) ?? Date.parse(question.asked.at);
  return Number.isFinite(lastSeen) && now - lastSeen >= ORPHAN_AFTER_MS;
}
function routedOpenQuestions(slug, sessionId, now = Date.now()) {
  const ql = questionLog();
  const dir = ql.questionLogDir(slug);
  if (!import_node_fs3.default.existsSync(dir)) return [];
  return ql.openQuestions(dir).filter((question) => routedTo(question, sessionId, now));
}
function unsurfacedQuestions(slug, sessionId, now = Date.now()) {
  const surfaced = surfacedQids(sessionId);
  return routedOpenQuestions(slug, sessionId, now).filter((question) => !surfaced.has(question.qid));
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
function answerCall(question) {
  return `answer({ref:"${question.ref}",question:"${question.qid}",text:…})`;
}
function withClippedText(prefix, text, suffix, maxBytes) {
  return `${prefix}${clipText(text, maxBytes - byteLength2(prefix) - byteLength2(suffix))}${suffix}`;
}
function promptQuestionRelay(questions, maxBytes = 1024) {
  const [first, ...rest] = questions;
  if (!first) return "";
  const header = first.asked.header ? `${first.asked.header}: ` : "";
  const others = rest.length ? ` Also open: ${rest.slice(0, 4).map(questionLabel).join(", ")}${rest.length > 4 ? ` (+${rest.length - 4} more)` : ""}.` : "";
  const prefix = `Sidequest: ${questionLabel(first)} needs the user (qid ${first.qid}${first.asked.blocking ? ", blocking" : ""}). ${header}`;
  const suffix = `. Ask the user with AskUserQuestion, then ${answerCall(first)}; never answer it yourself.${others}`;
  return withClippedText(prefix, first.asked.text, suffix, maxBytes);
}

// src/hooks/shared/session-state.ts
var import_node_fs4 = __toESM(require("node:fs"));
var import_node_path5 = __toESM(require("node:path"));
function sessionStateFile(prefix, sessionId) {
  const home = resolveSidequestHome();
  return import_node_path5.default.join(home, "tmp", "state", `${prefix}-${encodeURIComponent(sessionId)}.json`);
}
function readSessionState(file) {
  try {
    const parsed = JSON.parse(import_node_fs4.default.readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}
function writeSessionState(file, state) {
  import_node_fs4.default.mkdirSync(import_node_path5.default.dirname(file), { recursive: true });
  import_node_fs4.default.writeFileSync(file, JSON.stringify(state));
}

// src/hooks/board-first-reminder.ts
var AUTOMATION_TAG = /^<(?:agent-message|local-command(?:-caveat)?|task-notification|task-progress|task-result)\b/i;
function boardFor(input) {
  const store = require(runtimeModule("store"));
  const start = stringField(input, "cwd") || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const found = store.findProject(store.nearestRepoRoot(start));
  if (!found.ok || !found.slug || store.projectDispatchAdmission(found.slug).status !== "routed") return null;
  return found.slug;
}
function questionRelay(input, sessionId) {
  try {
    const store = require(runtimeModule("store"));
    const slug = projectSlugFor(stringField(input, "cwd") || process.env.CLAUDE_PROJECT_DIR || process.cwd(), store);
    if (!slug) return "";
    const pending = unsurfacedQuestions(slug, sessionId).reverse();
    const newest = pending[0];
    if (!newest) return "";
    const relay = promptQuestionRelay(pending);
    if (relay) markSurfaced(sessionId, [newest.qid]);
    return relay;
  } catch (_) {
    return "";
  }
}
function main() {
  const input = readStdin();
  if (!input || isSubagent(input)) return;
  const id = stringField(input, "session_id", "sessionId").trim();
  if (!id) return;
  const relay = questionRelay(input, id);
  if (relay) {
    writeContext("UserPromptSubmit", relay);
    return;
  }
  const prompt = stringField(input, "prompt").trim();
  if (!id || !prompt || AUTOMATION_TAG.test(prompt)) return;
  const file = sessionStateFile("board-first", id);
  const state = readSessionState(file);
  if (state.reminded || !boardFor(input)) return;
  state.reminded = true;
  writeSessionState(file, state);
  writeContext("UserPromptSubmit", "sidequest: gather enough read-only evidence, using Explore only for a quick sweep (it inherits the session model; deep or fan-out investigation is a codebase-exploration spike), then write precise tickets and route implementation by default. Use informed inline judgment when it fits.");
}
try {
  main();
} catch (_) {
  process.exit(0);
}
