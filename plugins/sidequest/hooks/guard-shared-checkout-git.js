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
var failClosedEvent = null;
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
function failClosed(error) {
  const hook = hookName();
  const reason = `sidequest: ${hook} refused this call because of board lock contention: another process holds the Sidequest board database lock, so this security guard could not finish its board check, and it refuses rather than allow the call unchecked. The call did not run. Retry the same call in a few seconds; if it keeps failing, a long-running Sidequest writer is holding the board lock.`;
  let denied = false;
  try {
    import_node_fs.default.writeSync(1, JSON.stringify({
      hookSpecificOutput: {
        hookEventName: failClosedEvent || "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason
      }
    }));
    denied = true;
  } catch (_) {
  }
  writeStderr(`${denied ? "" : `${reason}
`}sidequest: ${hook} refused this event without its board check (fail-closed, board lock busy): ${error.message}
`);
  process.exit(denied ? 0 : 2);
}
function boardBusy(error) {
  if (!(error instanceof Error)) return false;
  const code = Reflect.get(error, "code");
  const errcode = Reflect.get(error, "errcode");
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || errcode === 5 || errcode === 6) return true;
  if (/database (?:table )?is (?:locked|busy)/i.test(error.message)) return true;
  return boardBusy(Reflect.get(error, "cause"));
}
installBudget(failOpen);
deferGatewayProbes();
function deferGatewayProbes() {
  Reflect.set(globalThis, /* @__PURE__ */ Symbol.for("sidequest.defer-gateway-probes"), true);
}
function failClosedOnBoardBusy(hookEventName = "PreToolUse") {
  failClosedEvent = hookEventName;
  installBudget(failClosed);
}
function refuseWhenBoardBusy(error) {
  if (failClosedEvent && boardBusy(error)) failClosed(error);
}

// src/hooks/guard-shared-checkout-git.ts
var import_node_fs5 = __toESM(require("node:fs"));
var import_node_path6 = __toESM(require("node:path"));
var import_node_child_process = require("node:child_process");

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

// src/hooks/shared/runtime-identity.ts
var import_node_fs4 = __toESM(require("node:fs"));
var import_node_path5 = __toESM(require("node:path"));

// src/hooks/shared/paths.ts
var import_node_path2 = __toESM(require("node:path"));
function pluginRoot() {
  return process.env.CLAUDE_PLUGIN_ROOT || import_node_path2.default.join(__dirname, "..");
}
function runtimeModule(name) {
  return import_node_path2.default.join(pluginRoot(), "lib", `${name}.js`);
}

// src/hooks/shared/session-state.ts
var import_node_fs3 = __toESM(require("node:fs"));
var import_node_path4 = __toESM(require("node:path"));

// src/lib/claude-home.ts
var import_node_os = __toESM(require("node:os"));
var import_node_path3 = __toESM(require("node:path"));

// src/hooks/shared/runtime-identity.ts
function executorAgent(type) {
  if (!type) return false;
  try {
    return require(runtimeModule("exec-names")).classify(type).kind !== "unknown";
  } catch (_) {
    return /^sidequest-exec-/.test(type);
  }
}
function hookSessionId(input) {
  return stringField(input, "session_id", "sessionId") || process.env.CLAUDE_CODE_SESSION_ID || "";
}
function isolationExpectation(input, agentId, executor, includeSessionFallback = true, observedWorktree = "") {
  try {
    const store = require(runtimeModule("store"));
    const found = store.dispatchIsolationExpectation({ agentId, executor, sessionId: hookSessionId(input), observedWorktree });
    return agentId && !includeSessionFallback && found?.matchedBy === "session" ? null : found;
  } catch (error) {
    refuseWhenBoardBusy(error);
    return null;
  }
}

// src/hooks/guard-shared-checkout-git.ts
failClosedOnBoardBusy();
var MUTATING_SUBCOMMANDS = /* @__PURE__ */ new Set([
  "add",
  "am",
  "apply",
  "branch",
  "checkout",
  "cherry-pick",
  "clean",
  "commit",
  "merge",
  "mv",
  "rebase",
  "reset",
  "restore",
  "revert",
  "rm",
  "sparse-checkout",
  "stash",
  "switch",
  "tag",
  "update-ref",
  "worktree"
]);
function commandText(input) {
  const toolInput = input.tool_input;
  return isRecord(toolInput) ? String(toolInput.command || "") : "";
}
function canonicalPath(value) {
  try {
    return import_node_fs5.default.realpathSync.native(value);
  } catch (_) {
    return import_node_path6.default.resolve(value);
  }
}
function samePath(left, right) {
  const normalizedLeft = canonicalPath(left);
  const normalizedRight = canonicalPath(right);
  return process.platform === "win32" ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase() : normalizedLeft === normalizedRight;
}
var GIT_INVOCATION = /(?:^|[;&|\n]\s*|\$\(\s*)git\s+(?:-C\s+("[^"]+"|'[^']+'|\S+)\s+)?([a-z-]+)/gi;
var CD_PREFIX = /(?:^|[;&|\n]|\$\()\s*cd\s+("[^"]+"|'[^']+'|\S+)/gi;
function unquote(value) {
  return value.replace(/^["']|["']$/g, "");
}
function quotedAt(command, index) {
  let quote = "";
  for (let cursor = 0; cursor < index; cursor += 1) {
    const character = command[cursor];
    if (character === "\\") cursor += 1;
    else if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") quote = character;
  }
  return Boolean(quote);
}
function gitInvocations(command) {
  const invocations = [];
  for (const match of command.matchAll(GIT_INVOCATION)) {
    const index = match.index || 0;
    if (!match[2] || quotedAt(command, index)) continue;
    const before = command.slice(0, index);
    const cd = Array.from(before.matchAll(CD_PREFIX)).filter((entry) => !quotedAt(command, entry.index || 0)).at(-1);
    const target = match[1] ? unquote(match[1]) : cd?.[1] ? unquote(cd[1]) : ".";
    invocations.push({ target, subcommand: match[2].toLowerCase() });
  }
  return invocations;
}
function targetRoot(target, cwd) {
  const directory = import_node_path6.default.resolve(cwd || ".", target);
  try {
    return canonicalPath((0, import_node_child_process.execFileSync)("git", ["rev-parse", "--show-toplevel"], {
      cwd: directory,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim());
  } catch (_) {
    return canonicalPath(directory);
  }
}
function refusal() {
  return "sidequest: refusing a mutating git command against the shared checkout from an isolated worktree. Read-only git commands such as log, diff, show, rev-parse, and ls-files are allowed for review; make repository changes only in the assigned worktree. Passing that checkout path as an ordinary argument, such as --project <path> or git fetch <path>, is not refused.";
}
function main() {
  const input = readStdin();
  if (!input || !["Bash", "PowerShell"].includes(stringField(input, "tool_name"))) return;
  const agentId = stringField(input, "agent_id", "agentId");
  const executor = stringField(input, "agent_type", "agentType", "subagent_type");
  if (!agentId || !executorAgent(executor)) return;
  const invocations = gitInvocations(commandText(input)).filter((entry) => MUTATING_SUBCOMMANDS.has(entry.subcommand));
  if (!invocations.length) return;
  const found = isolationExpectation(input, agentId, executor, false);
  if (!found || found.sharedTree || found.terminal || !found.projectPath) return;
  const cwd = stringField(input, "cwd");
  for (const invocation of invocations) {
    if (samePath(targetRoot(invocation.target, cwd), found.projectPath)) {
      writeDeny("PreToolUse", refusal());
      return;
    }
  }
}
try {
  main();
} catch (error) {
  refuseWhenBoardBusy(error);
  process.exit(0);
}
