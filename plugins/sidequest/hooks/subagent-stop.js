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

// src/hooks/subagent-stop.ts
var import_node_fs4 = __toESM(require("node:fs"));
var import_node_os2 = __toESM(require("node:os"));
var import_node_path5 = __toESM(require("node:path"));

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
function blockOnceFile(agentKey) {
  return stateDir("question-block-once", hash(agentKey));
}
function blockedOnce(agentKey) {
  return Boolean(agentKey) && mtimeMs(blockOnceFile(agentKey)) !== null;
}
function markBlockOnce(agentKey, qids) {
  if (!agentKey || !qids.length) return false;
  const file = blockOnceFile(agentKey);
  let prior = [];
  try {
    const parsed = JSON.parse(import_node_fs3.default.readFileSync(file, "utf8"));
    prior = Array.isArray(parsed.qids) ? parsed.qids.filter((qid) => typeof qid === "string") : [];
  } catch (_) {
  }
  const fresh = qids.filter((qid) => !prior.includes(qid));
  if (!fresh.length) return false;
  try {
    writeAtomic(file, JSON.stringify({ qids: [...prior, ...fresh] }));
    return true;
  } catch (_) {
    return false;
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
function questionLabel(question) {
  return `${question.ref} ${question.seq}`;
}

// src/hooks/subagent-stop.ts
function fallbackClassify(type) {
  const readOnlyDispatch = /^sidequest-exec-dispatch-readonly(?:-(low|medium|high|xhigh|max))?$/.exec(type);
  if (readOnlyDispatch) return { kind: "read_only_codex_dispatch", effort: readOnlyDispatch[1] || null };
  const readOnlyBuiltin = /^sidequest-exec-readonly-(low|medium|high|xhigh|max)$/.exec(type);
  if (readOnlyBuiltin) return { kind: "read_only_claude_builtin", effort: readOnlyBuiltin[1] || null };
  const dispatch = /^sidequest-exec-dispatch(?:-(low|medium|high|xhigh|max))?$/.exec(type);
  if (dispatch) return { kind: "codex_dispatch", effort: dispatch[1] || null };
  const builtin = /^sidequest-exec-(low|medium|high|xhigh|max)$/.exec(type);
  if (builtin) return { kind: "claude_builtin", effort: builtin[1] || null };
  if (/^sidequest-ticket-/.test(type)) return { kind: "legacy_ticket", effort: null };
  if (/^sidequest-(?:sq-|exec-)/.test(type)) return { kind: "ticket", effort: null };
  return { kind: "unknown", effort: null };
}
function classifyExecutor(type) {
  try {
    return require(runtimeModule("exec-names")).classify(type);
  } catch (_) {
    return fallbackClassify(type);
  }
}
function thresholdMs(effort) {
  const raw = process.env.SIDEQUEST_LONG_RUN_MIN;
  const configured = raw != null && raw.trim() !== "" ? Number(raw) : Number.NaN;
  const defaults = { low: 10, medium: 15, high: 25, xhigh: 40 };
  const minutes = Number.isFinite(configured) && configured > 0 ? configured : defaults[String(effort || "").trim().toLowerCase()] || 15;
  return minutes * 60 * 1e3;
}
function doneComment(ticket, by) {
  const comments = Array.isArray(ticket.comments) ? ticket.comments : [];
  return comments.slice().reverse().find(
    (comment) => comment.kind === "comment" && (!by || comment.by === by) && /\b(done|shipped|commit)\b/i.test(String(comment.body || ""))
  ) || null;
}
function commitHash(comment) {
  const match = comment && String(comment.body || "").match(/\b[0-9a-f]{7,40}\b/i);
  return match ? match[0] || null : null;
}
function compactText(value, maxLength) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}
function diedVerdict(store, claim, ticket) {
  const label = ticket?.ref || claim.ref || claim.ticketId || "a ticket";
  const activityMs = ticket ? store.claimActivityMs(ticket) : Date.parse(claim.at || "");
  const quietSince = Number.isFinite(activityMs) ? new Date(activityMs).toISOString() : "unknown";
  const checkpoint = ticket?.checkpoint;
  const checkpointLabel = checkpoint?.id ? compactText(checkpoint.id, 28) : "none";
  const commit = checkpoint?.commit ? compactText(checkpoint.commit, 12) : "none";
  const holder = ticket?.claim?.by || claim.by;
  const comment = (Array.isArray(ticket?.comments) ? ticket.comments : []).slice().reverse().find((entry) => !holder || entry.by === holder);
  const commentLabel = comment?.body ? `"${compactText(comment.body, 64)}"` : "none";
  const diedAt = ticket?.dispatch?.terminalAt || (/* @__PURE__ */ new Date()).toISOString();
  const worktree = ticket?.dispatch?.worktree ? `; worktree ${ticket.dispatch.worktree}` : "";
  return `exec DIED: ${label} at ${diedAt}; board quiet since ${quietSince}; checkpoint ${checkpointLabel}; commit ${commit}; comment ${commentLabel}${worktree}. Next: recover the worktree diff, or release + fresh dispatch.`;
}
function submissionVerdict(store, ticket) {
  const submission = ticket?.submission;
  if (!submission?.commit || submission.integratedAt) return null;
  const readiness = store.submissionReadiness(submission);
  if (!readiness.ok) {
    return `exec FINISHED with PARTIAL_SUBMISSION: ${ticket.ref} has scope-gated paths (${(readiness.unscopedPaths || []).join(", ")}); do not integrate it`;
  }
  return `exec FINISHED: ${ticket.ref} READY_FOR_INTEGRATION (${submission.commit.slice(0, 12)}); run the publish transaction (references/publishing.md). The terminal board state is authoritative; do not redispatch or investigate a contradictory task notification.`;
}
function terminalDispatchVerdict(store, tickets) {
  for (const ticket of tickets) {
    const submissionVerdictText = submissionVerdict(store, ticket);
    if (submissionVerdictText) return submissionVerdictText;
    if (ticket?.dispatch?.terminalAt && ticket.dispatch.outcome === "released") {
      return `exec FINISHED after terminal release: ${ticket.ref}. The terminal board state is authoritative; do not redispatch or investigate a contradictory task notification.`;
    }
    if (ticket?.dispatch?.terminalAt && !ticket?.claim?.by) {
      return `exec FINISHED after terminal ${ticket.dispatch.outcome || "attempt"}: ${ticket.ref}. Preserve recovery evidence before a replacement.`;
    }
    if (!ticket || ticket.status !== "done") continue;
    const comment = doneComment(ticket);
    if (!comment) continue;
    const hash2 = commitHash(comment);
    const suffix = Array.isArray(ticket.files) && ticket.files.length && !hash2 ? " done WITHOUT commit hash" : ` done${hash2 ? ` (${hash2})` : ""}`;
    return `exec FINISHED: ${ticket.ref}${suffix}; review the recorded board result. The terminal board state is authoritative; do not redispatch or investigate a contradictory task notification.`;
  }
  return null;
}
function claimQuestions(claim, filter) {
  if (!claim.slug || !claim.ref) return [];
  try {
    const ql = questionLog();
    const dir = ql.questionLogDir(claim.slug);
    if (!import_node_fs4.default.existsSync(dir)) return [];
    return ql.openQuestions(dir, { ref: claim.ref }).filter(filter);
  } catch (_) {
    return [];
  }
}
function unsentBlockingQuestions(claims) {
  const held = claims.filter((claim) => claim && claim.held && claim.status === "doing");
  return held.flatMap((claim) => claimQuestions(claim, (question) => question.asked.blocking && !question.sent.some((sent) => !sent.aid)));
}
function blockOnceReason(questions) {
  const labels = clipText(questions.map(questionLabel).join(", "), 120);
  return `sidequest: ${labels} is blocking but was never sent. Make the SendMessage that ask returned now (to "main", with its [sidequest:question] marker), or, if SendMessage is unavailable, checkpoint and release with kind "question". This stop is blocked once.`;
}
function parkVerdict(store, claims) {
  for (const claim of claims) {
    if (!claim || claim.status !== "doing") continue;
    let ticket = null;
    try {
      ticket = store.getTicket(claim.slug, claim.ticketId);
    } catch (_) {
      continue;
    }
    if (!ticket || ticket.status !== "awaiting-user") continue;
    const qids = new Set(Array.isArray(ticket.park?.qids) ? ticket.park.qids : []);
    const seqs = claimQuestions({ ...claim, ref: claim.ref || ticket.ref }, (question) => !qids.size || qids.has(question.qid)).map((question) => question.seq);
    const waits = seqs.length ? seqs.join(", ") : "its open question";
    if (ticket.park?.mode === "held") {
      return `exec PARKED: ${ticket.ref} waits on ${waits}; answer it, then make answer's SendMessage; do not re-dispatch.`;
    }
    return `exec ASKING: ${ticket.ref} released to awaiting-user on ${waits}; answer it and the ticket returns to todo for a fresh dispatch that carries the decision. Do not re-dispatch before then.`;
  }
  return null;
}
function stopVerdict(store, claims, classification, dispatchStopped, terminalTickets) {
  for (const claim of claims) {
    if (!claim || claim.status !== "done") continue;
    const ticket = store.getTicket(claim.slug, claim.ticketId);
    const comment = ticket && doneComment(ticket, claim.by);
    if (!ticket || !comment) continue;
    const hash2 = commitHash(comment);
    const suffix = Array.isArray(ticket.files) && ticket.files.length && !hash2 ? " done WITHOUT commit hash" : ` done${hash2 ? ` (${hash2})` : ""}`;
    return `exec FINISHED: ${ticket.ref}${suffix}; review the recorded board result. The terminal board state is authoritative; do not redispatch or investigate a contradictory task notification.`;
  }
  for (const claim of claims) {
    if (!claim || claim.held) continue;
    let ticket = null;
    try {
      ticket = store.getTicket(claim.slug, claim.ticketId);
    } catch (_) {
      continue;
    }
    const submissionVerdictText = ticket && submissionVerdict(store, ticket);
    if (!submissionVerdictText) continue;
    return submissionVerdictText;
  }
  const parked = parkVerdict(store, claims);
  if (parked) return parked;
  const terminal = terminalDispatchVerdict(store, terminalTickets);
  if (terminal) return terminal;
  const held = claims.find((claim) => claim && claim.held && claim.status === "doing");
  if (held) {
    let ticket = null;
    try {
      ticket = store.getTicket(held.slug, held.ticketId);
    } catch (_) {
    }
    const label = held.ref || held.ticketId || "a ticket";
    if (ticket?.dispatch?.outcome === "died" && ticket.dispatch.terminalAt) return diedVerdict(store, held, ticket);
    return `exec WAITING: ${label} ended a turn while holding its claim; it may resume. Do not re-dispatch or release it without a recorded terminal Agent failure.`;
  }
  if (dispatchStopped && classification.kind !== "unknown") {
    return `exec DIED before claiming; fresh-dispatch only after diagnosis.`;
  }
  return null;
}
function clearNearTurnCapCounter(agentId) {
  if (!agentId) return;
  const counter = import_node_path5.default.join(import_node_os2.default.tmpdir(), "sidequest-near-turn-cap", encodeURIComponent(agentId));
  try {
    import_node_fs4.default.unlinkSync(counter);
  } catch (_) {
  }
}
function main() {
  const data = readStdin();
  if (!data) return;
  const agentId = stringField(data, "agent_id", "agentId");
  const agentName = stringField(data, "agent_name", "agentName", "name");
  clearNearTurnCapCounter(agentId);
  const agentType = stringField(data, "agent_type", "agentType");
  const classification = classifyExecutor(agentType);
  if (agentType && classification.kind === "unknown" || !agentId && !agentName) return;
  const sessionId = stringField(data, "session_id", "sessionId") || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || "";
  if (!sessionId) return;
  let store;
  try {
    store = require(runtimeModule("store"));
  } catch (_) {
    return;
  }
  let claims;
  try {
    claims = store.sessionClaims(sessionId, {
      agentId: agentId || null,
      agentName: agentName || null,
      executor: agentType || null
    });
  } catch (_) {
    return;
  }
  if (!Array.isArray(claims)) return;
  const agentKey = agentId || agentName;
  if (data.stop_hook_active) {
    if (!blockedOnce(agentKey)) return;
  } else {
    const unsent = unsentBlockingQuestions(claims);
    if (unsent.length && markBlockOnce(agentKey, unsent.map((question) => question.qid))) {
      writeJson({ decision: "block", reason: blockOnceReason(unsent) });
      return;
    }
  }
  let dispatchStopped = false;
  let terminalTickets = [];
  let terminalAttempts = [];
  try {
    const result = store.markDispatchStopped(sessionId, agentType, agentId || null, agentName || null);
    dispatchStopped = Boolean(result.ok && result.stopped !== false);
    terminalTickets = Array.isArray(result.tickets) ? result.tickets : [];
    terminalAttempts = Array.isArray(result.terminalAttempts) ? result.terminalAttempts : [];
  } catch (_) {
  }
  let verdict;
  try {
    const terminalAttempt = terminalAttempts[0];
    verdict = terminalAttempt ? `exec FINISHED after superseded terminal ${terminalAttempt.outcome || "attempt"}: ${terminalAttempt.ref}. Preserve recovery evidence before a replacement.` : stopVerdict(store, claims, classification, dispatchStopped, terminalTickets);
  } catch (_) {
    return;
  }
  if (verdict) {
    writeContext("SubagentStop", verdict);
    return;
  }
  if (!claims.length) return;
  const now = Date.now();
  let worst = null;
  for (const claim of claims) {
    if (!claim || !claim.held || claim.status === "done") continue;
    const started = claim.at ? Date.parse(claim.at) : Number.NaN;
    if (!Number.isFinite(started)) continue;
    let ticket = null;
    if (!claim.effort) {
      try {
        ticket = store.getTicket(claim.slug, claim.ticketId);
      } catch (_) {
      }
    }
    const cutoff = thresholdMs(claim.effort || ticket?.effort);
    const elapsed = now - started;
    if (elapsed <= cutoff) continue;
    if (!worst || elapsed > worst.elapsed) {
      worst = { elapsed, cutoff, ref: claim.ref, ticketId: claim.ticketId, slug: claim.slug, at: claim.at };
    }
  }
  if (!worst || !store.markLongRunFlagged(sessionId, worst.slug, worst.ticketId, worst.at)) return;
  const minutes = Math.max(1, Math.round(worst.elapsed / 6e4));
  const label = worst.ref || worst.ticketId || "a claimed ticket";
  const budgetMinutes = Math.round(worst.cutoff / 6e4);
  writeContext(
    "SubagentStop",
    `⚠️ sidequest: the executor for ${label} held its claim ~${minutes}m (over the ${budgetMinutes}m long-run mark). Was that ticket really atomic, or should it have been split? Check its diff/report before trusting the result.`
  );
}
try {
  main();
} catch (_) {
  process.exit(0);
}
