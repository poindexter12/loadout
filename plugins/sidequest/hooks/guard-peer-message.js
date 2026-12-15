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
function writeDeny(hookEventName, permissionDecisionReason) {
  writeJson({
    hookSpecificOutput: {
      hookEventName,
      permissionDecision: "deny",
      permissionDecisionReason: projectedText(hookEventName, permissionDecisionReason)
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

// src/hooks/shared/questions.ts
var ORPHAN_AFTER_MS = 10 * 60 * 1e3;
var MARKER_RETENTION_MS = 7 * 24 * 60 * 60 * 1e3;
function questionLog() {
  return require(runtimeModule("store/question-log"));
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
function messageMarkers(message) {
  const text = typeof message === "string" ? message : message == null ? "" : JSON.stringify(message);
  if (!text.includes("[sidequest:")) return [];
  const log = questionLog();
  const markers = [];
  for (const match of text.matchAll(/\[sidequest:(question|answer)\b([^\]]*)\]/g)) {
    const fields = match[2] ?? "";
    const field = (name) => {
      const found = new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(fields);
      return found?.[1] ?? null;
    };
    const qid = field("qid");
    const aid = field("aid");
    markers.push({
      kind: match[1],
      raw: match[0],
      qid: qid && log.isQuestionId(qid) ? qid : null,
      aid: aid && log.isAnswerId(aid) ? aid : null
    });
  }
  return markers;
}

// src/hooks/guard-peer-message.ts
function isolatedDispatchWithMissingWorktree(agentName) {
  try {
    const store = require(runtimeModule("store"));
    return store.isolatedDispatchWithMissingWorktree(agentName);
  } catch (_) {
    return null;
  }
}
function terminalDispatchTarget(agentName) {
  try {
    const store = require(runtimeModule("store"));
    return store.terminalDispatchTarget(agentName);
  } catch (_) {
    return null;
  }
}
function markerRefusal(input, message) {
  const markers = messageMarkers(message);
  if (!markers.length) return null;
  if (stringField(input, "agent_id", "agentId") && markers.some((marker) => marker.kind === "answer")) {
    return "sidequest: an executor cannot send an answer marker. Only the orchestrating session answers a question, through answer, and an executor can never answer its own or a sibling's question.";
  }
  let dir;
  let log;
  try {
    const store = require(runtimeModule("store"));
    const slug = projectSlugFor(stringField(input, "cwd") || process.env.CLAUDE_PROJECT_DIR || process.cwd(), store);
    if (!slug) return null;
    log = questionLog();
    dir = log.questionLogDir(slug);
  } catch (_) {
    return null;
  }
  for (const marker of markers) {
    if (marker.qid && log.findQuestion(dir, marker.qid)) continue;
    return `sidequest: ${clipText(marker.raw, 120)} names no question on this board. Send the exact SendMessage that ask or answer returned; never write a sidequest marker by hand.`;
  }
  return null;
}
function main() {
  const input = readStdin();
  if (!input || stringField(input, "tool_name") !== "SendMessage" || !isRecord(input.tool_input)) return;
  const toRaw = input.tool_input.to;
  const to = String(toRaw == null ? "" : toRaw).trim();
  const refusal = markerRefusal(input, input.tool_input.message);
  if (refusal) {
    writeDeny("PreToolUse", refusal);
    return;
  }
  const terminal = terminalDispatchTarget(to);
  if (terminal) {
    writeDeny(
      "PreToolUse",
      `sidequest: ${terminal.ref} is terminal (${terminal.outcome}) and executor "${to}" is closed. File a follow-up ticket for changes, or redispatch the existing ticket when it was released without a pending submission.`
    );
    return;
  }
  const missing = isolatedDispatchWithMissingWorktree(to);
  if (missing) {
    writeDeny(
      "PreToolUse",
      `sidequest: ${missing.ref} is worktree-isolated but its recorded worktree is gone. Do not resume this executor because it could write to the shared checkout. Redispatch the ticket instead.`
    );
  }
}
try {
  main();
} catch (_) {
  process.exit(0);
}
