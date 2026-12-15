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
function refuseWhenBoardBusy(error) {
  if (failClosedEvent && boardBusy(error)) failClosed(error);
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

// src/hooks/shared/paths.ts
var import_node_path2 = __toESM(require("node:path"));
function pluginRoot() {
  return process.env.CLAUDE_PLUGIN_ROOT || import_node_path2.default.join(__dirname, "..");
}
function runtimeModule(name) {
  return import_node_path2.default.join(pluginRoot(), "lib", `${name}.js`);
}

// src/hooks/shared/runtime-identity.ts
var import_node_fs4 = __toESM(require("node:fs"));
var import_node_path5 = __toESM(require("node:path"));

// src/hooks/shared/session-state.ts
var import_node_fs3 = __toESM(require("node:fs"));
var import_node_path4 = __toESM(require("node:path"));

// src/lib/claude-home.ts
var import_node_os = __toESM(require("node:os"));
var import_node_path3 = __toESM(require("node:path"));

// src/hooks/shared/runtime-identity.ts
function canonicalPath(value) {
  const kernel = require(runtimeModule("kernel/worktree"));
  return kernel.canonicalPath(value);
}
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
function enclosingCheckout(start) {
  let directory = canonicalPath(start);
  for (; ; ) {
    const gitEntry = import_node_path5.default.join(directory, ".git");
    let stats = null;
    try {
      stats = import_node_fs4.default.statSync(gitEntry);
    } catch (_) {
      stats = null;
    }
    if (stats) return { root: directory, linked: stats.isFile() };
    const parent = import_node_path5.default.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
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
function bindObservedRuntimeIdentity(input, agentId, executor, worktree) {
  try {
    const store = require(runtimeModule("store"));
    const sessionId = hookSessionId(input);
    if (!sessionId) return;
    store.bindDispatchAgent(
      sessionId,
      executor,
      agentId,
      stringField(input, "agent_name", "agentName", "name") || null,
      worktree
    );
  } catch (error) {
    refuseWhenBoardBusy(error);
  }
}

// src/hooks/bind-runtime-identity.ts
var CLAIM_TOOL = /^mcp__(?:plugin_sidequest_board|sidequest)__claim$/;
function bindClaimRuntimeIdentity(input, agentId, executor) {
  if (!CLAIM_TOOL.test(stringField(input, "tool_name")) || !isRecord(input.tool_input)) return false;
  const toolInput = input.tool_input;
  const ref = String(toolInput.ref || "").trim();
  const cwd = stringField(input, "cwd");
  const sessionId = stringField(input, "session_id", "sessionId");
  if (!agentId || !sessionId || !executorAgent(executor) || !ref || String(toolInput.executor || "").trim() !== executor) return true;
  try {
    const store = require(runtimeModule("store"));
    const project = String(toolInput.project || "").trim() || store.sessionProjectRoot();
    const found = store.findProject(project);
    if (found.ok && found.slug) {
      const checkout = cwd ? enclosingCheckout(cwd) : null;
      store.bindClaimRuntimeIdentity(found.slug, ref, {
        token: toolInput.token,
        tokenFile: toolInput.tokenFile,
        executor,
        effort: toolInput.effort,
        agentId,
        sessionId,
        observedWorktree: checkout?.linked ? checkout.root : null,
        observedCheckout: checkout?.root || null
      });
    }
  } catch (_) {
  }
  return true;
}
function main() {
  const input = readStdin();
  if (!input) return;
  const agentId = stringField(input, "agent_id", "agentId");
  const executor = stringField(input, "agent_type", "agentType", "subagent_type");
  if (bindClaimRuntimeIdentity(input, agentId, executor)) return;
  if (!agentId || !executorAgent(executor)) return;
  const cwd = stringField(input, "cwd");
  if (!cwd) return;
  const checkout = enclosingCheckout(cwd);
  if (!checkout?.linked) return;
  const found = isolationExpectation(input, agentId, executor, true, checkout.root);
  if (found?.terminal || found?.identityBound) return;
  bindObservedRuntimeIdentity(input, agentId, executor, checkout.root);
}
try {
  main();
} catch (_) {
  process.exit(0);
}
