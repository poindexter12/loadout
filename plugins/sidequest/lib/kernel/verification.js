"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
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
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var verification_exports = {};
__export(verification_exports, {
  AUTHORITY_COMMENT_MARKERS: () => AUTHORITY_COMMENT_MARKERS,
  CAPTURE_WAIVER_GATE: () => CAPTURE_WAIVER_GATE,
  CAPTURE_WAIVER_MARKER: () => CAPTURE_WAIVER_MARKER,
  LOAD_ONLY_CAPTURE_STATUSES: () => LOAD_ONLY_CAPTURE_STATUSES,
  VERIFICATION_KINDS: () => VERIFICATION_KINDS,
  VERIFICATION_STATUSES: () => VERIFICATION_STATUSES,
  authorityCommentAuthorMessage: () => authorityCommentAuthorMessage,
  authorityCommentMarkers: () => authorityCommentMarkers,
  captureFailureSignature: () => captureFailureSignature,
  captureVerificationResult: () => captureVerificationResult,
  captureWaiverBinding: () => captureWaiverBinding,
  captureWaiverMarkers: () => captureWaiverMarkers,
  classifyVerificationKind: () => classifyVerificationKind,
  commandVerificationResult: () => commandVerificationResult,
  validateVerificationWaiver: () => validateVerificationWaiver,
  validationDiagnostic: () => validationDiagnostic,
  verificationAccepted: () => verificationAccepted,
  verificationFailureDiagnostic: () => verificationFailureDiagnostic,
  verificationOutcome: () => verificationOutcome,
  verificationRequirement: () => verificationRequirement,
  verificationWaiverDiagnostic: () => verificationWaiverDiagnostic,
  verifyCaptureWrapperCommand: () => verifyCaptureWrapperCommand
});
module.exports = __toCommonJS(verification_exports);
var import_node_path = __toESM(require("node:path"));
const VERIFICATION_KINDS = ["suite", "command", "document", "link", "schema", "manual", "attestation", "review", "custom"];
const VERIFICATION_STATUSES = ["passed", "failed_suite", "toolchain_missing", "could_not_run", "timeout", "manual", "attestation", "skipped", "failed_check"];
function nonEmpty(value) {
  return String(value || "").trim();
}
function requiredKind(value) {
  return VERIFICATION_KINDS.includes(value) ? value : "custom";
}
function classifyVerificationKind(verify, declaredKind) {
  if (/^manual:\s+/i.test(nonEmpty(verify))) return "manual";
  return requiredKind(nonEmpty(declaredKind || "command").toLowerCase());
}
function suiteFrom(input) {
  if (!input.suite) return void 0;
  const name = nonEmpty(input.suite.name);
  const cwd = nonEmpty(input.suite.cwd);
  const command = nonEmpty(input.suite.command);
  return name && cwd && command ? Object.freeze({ name, cwd, setup: input.suite.setup || null, command }) : void 0;
}
function suiteCommand(suite) {
  return `cd ${suite.cwd} && ${[suite.setup, suite.command].filter(Boolean).join(" && ")}`;
}
function validationDiagnostic(code, message) {
  return Object.freeze({ code, message, actionable: true });
}
function verificationRequirement(input) {
  const kind = classifyVerificationKind(input.evidence || input.command, input.kind);
  const evidence = nonEmpty(input.evidence);
  const command = nonEmpty(input.command || (kind === "command" ? evidence : ""));
  const suite = suiteFrom(input);
  if (kind === "attestation") {
    const artifact = nonEmpty(input.artifact);
    return Object.freeze({ kind, artifact, evidenceContract: `attestation evidence for ${artifact}` });
  }
  if (kind === "review") return Object.freeze({ kind, evidenceContract: evidence || "independent review findings" });
  if (kind === "manual") return Object.freeze({ kind, evidenceContract: evidence.replace(/^manual:\s*/i, "") || "manual verification evidence" });
  if (kind === "suite" || !command && suite) {
    if (!suite) return Object.freeze({ kind: "suite", ...command ? { command } : {}, evidenceContract: evidence || "named suite output" });
    return Object.freeze({ kind: "suite", suite, command: suiteCommand(suite), evidenceContract: `suite ${suite.name} output` });
  }
  if (["document", "link", "schema", "custom"].includes(kind)) {
    return Object.freeze({ kind, evidenceContract: evidence || `${kind} verification evidence` });
  }
  return Object.freeze({ kind: "command", command: command || void 0, evidenceContract: command || "command output" });
}
function verificationWaiverDiagnostic(waiver) {
  return validationDiagnostic("verification_waived", `Verification gate ${waiver.affectedGate} waived by ${waiver.authority}: ${waiver.reason}`);
}
function validateVerificationWaiver(value, now = /* @__PURE__ */ new Date()) {
  if (!value || typeof value !== "object") return validationDiagnostic("verification_waiver_required", "Skipping required verification requires a human waiver with authority, reason, affectedGate, and bounded scope or expiry.");
  const waiver = value;
  const authority = nonEmpty(waiver.authority);
  const reason = nonEmpty(waiver.reason);
  const affectedGate = nonEmpty(waiver.affectedGate);
  const scope = nonEmpty(waiver.scope);
  const expiresAt = nonEmpty(waiver.expiresAt);
  if (!authority || !reason || !affectedGate || !scope && !expiresAt) {
    return validationDiagnostic("verification_waiver_incomplete", "A verification waiver requires authority, reason, affectedGate, and either scope or expiresAt.");
  }
  if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= now.getTime())) {
    return validationDiagnostic("verification_waiver_expired", "A verification waiver expiry must be a future ISO timestamp.");
  }
  return Object.freeze({ authority, reason, affectedGate, ...scope ? { scope } : {}, ...expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {} });
}
function verificationAccepted(result) {
  if (result.status === "passed" || result.status === "manual" || result.status === "attestation") return true;
  if (result.status !== "skipped") return false;
  return !("code" in validateVerificationWaiver(result.waiver));
}
function verificationOutcome(result) {
  return verificationAccepted(result) ? "verified" : `verification_${String(result.status).replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`;
}
function verificationFailureDiagnostic(result) {
  if (verificationAccepted(result)) return null;
  const identities = result.failureIdentities?.length ? ` Failures: ${result.failureIdentities.join(", ")}.` : "";
  return validationDiagnostic(`verification_${String(result.status).replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`, `Required ${result.kind} verification returned ${result.status}.${identities}`);
}
const CAPTURE_WAIVER_MARKER = "[sidequest:capture-waiver]";
const CAPTURE_WAIVER_GATE = "verification_capture_required";
const LOAD_ONLY_CAPTURE_STATUSES = Object.freeze(["timeout", "failed_suite"]);
const CAPTURE_WAIVER_REASON_MIN = 20;
const CAPTURE_WAIVER_LINE = /^\[sidequest:capture-waiver\]\s+capture=(\S+)\s+signature=(\S+)\s+authority=([^;]+);\s*(.*)$/i;
function captureFailureSignature(capture) {
  return capture.exitCode == null ? String(capture.status) : `${capture.status}:exit-${capture.exitCode}`;
}
const AUTHORITY_COMMENT_MARKERS = Object.freeze([CAPTURE_WAIVER_MARKER]);
function authorityCommentMarkers(body) {
  const lines = String(body || "").split(/\r?\n/).map((line) => line.trim().toLowerCase());
  return Object.freeze(AUTHORITY_COMMENT_MARKERS.filter(
    (marker) => lines.some((line) => line.startsWith(marker.toLowerCase()))
  ));
}
function authorityCommentAuthorMessage(markers) {
  const named = (markers.length ? markers : AUTHORITY_COMMENT_MARKERS).join(" / ");
  return `A ${named} comment is judged by its recorded author, and a comment posted without "by" is attributed to whoever holds the claim — who is forbidden from waiving its own capture. Nothing was recorded. Repost it with by:"<your control-plane identity>", the same identity integrate, verdict and done require; the "authority=" field inside the body never overrides the recorded author.`;
}
function captureWaiverMarkers(comments = []) {
  const markers = [];
  const malformed = [];
  for (const comment of comments) {
    const by = String(comment?.by || "").trim();
    for (const rawLine of String(comment?.body || "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.toLowerCase().startsWith(CAPTURE_WAIVER_MARKER)) continue;
      const match = line.match(CAPTURE_WAIVER_LINE);
      const reason = String(match?.[4] || "").trim();
      if (!match || reason.length < CAPTURE_WAIVER_REASON_MIN) {
        malformed.push(`malformed waiver by ${by || "<unknown>"} (needs capture=, signature=, authority=, and a reason of at least ${CAPTURE_WAIVER_REASON_MIN} characters after ";")`);
        continue;
      }
      markers.push(Object.freeze({ captureId: String(match[1]), signature: String(match[2]), authority: String(match[3]).trim(), reason, by }));
    }
  }
  return { markers, malformed };
}
function captureWaiverBinding(input) {
  const { markers, malformed } = captureWaiverMarkers([input.comment]);
  if (!markers.length) {
    if (!malformed.length) return null;
    return Object.freeze({
      capture: null,
      author: String(input.comment?.by || "").trim() || null,
      authorEligible: false,
      captureKnown: false,
      candidate: null,
      candidateMatchesPinned: null,
      binds: false,
      note: `This waiver cannot bind: ${malformed[malformed.length - 1]}. Nothing waives the capture gate until a well-formed line is posted.`
    });
  }
  const marker = markers[markers.length - 1];
  const claimHolder = String(input.claimHolder || "").trim();
  const nonce = String(input.dispatchNonce || "").trim();
  const pinned = String(input.pinnedCandidate || "").trim().toLowerCase();
  const recorded = (input.captures || []).find((capture) => capture && capture.id === marker.captureId) || null;
  const candidate = String(recorded?.candidate?.value || "").trim().toLowerCase() || null;
  const authorEligible = Boolean(marker.by) && marker.by !== claimHolder;
  const waivableStatus = Boolean(recorded) && LOAD_ONLY_CAPTURE_STATUSES.includes(recorded.status);
  const sameAttempt = Boolean(recorded) && (!nonce || String(recorded.dispatchNonce || "") === nonce);
  const signatureMatches = Boolean(recorded) && marker.signature === captureFailureSignature(recorded);
  const captureKnown = waivableStatus && sameAttempt && signatureMatches;
  const candidateMatchesPinned = !candidate || !pinned ? null : candidate === pinned;
  const problems = [];
  if (!authorEligible) {
    problems.push(marker.by ? `its recorded author ${marker.by} holds the claim, and the claim holder or submitter cannot waive its own capture` : "it has no recorded author");
  }
  if (!recorded) problems.push(`capture ${marker.captureId} is not recorded on this ticket`);
  else if (!waivableStatus) problems.push(`capture ${marker.captureId} is ${recorded.status}, and only a ${LOAD_ONLY_CAPTURE_STATUSES.join(" or ")} capture can be waived`);
  else if (!sameAttempt) problems.push(`capture ${marker.captureId} belongs to an earlier dispatch attempt, not ${nonce}`);
  else if (!signatureMatches) problems.push(`signature ${marker.signature} does not match the recorded ${captureFailureSignature(recorded)}`);
  if (candidateMatchesPinned === false) problems.push(`capture ${marker.captureId} checked candidate ${candidate}, and the live pinned candidate is ${pinned}`);
  const binds = problems.length === 0;
  const note = binds ? `This waiver binds capture ${marker.captureId} (${captureFailureSignature(recorded)}) of candidate ${candidate || "<unrecorded>"}. It stops binding the moment that candidate changes, so an amended or re-created commit needs a fresh passing capture or a fresh waiver.` : `This waiver cannot bind as posted: ${problems.join("; ")}. It is recorded as thread evidence, and submit will refuse the capture gate until each of those is fixed.`;
  return Object.freeze({
    capture: marker.captureId,
    author: marker.by || null,
    authorEligible,
    captureKnown,
    candidate,
    candidateMatchesPinned,
    binds,
    note
  });
}
function captureWaiverGuidance(ticket, eligible, rejected) {
  const latest = eligible[eligible.length - 1];
  const capture = latest ? latest.id : "<id>";
  const signature = latest ? captureFailureSignature(latest) : "<status[:exit-N]>";
  return [
    " If captures fail only from host load (a timeout at the capture budget, or a port or process race while other suites run) and reruns keep failing, do not hand-edit refs/sidequest or retarget the submission.",
    ` Keep the claim, comment the capture id, failure signature, and log evidence, and ask the orchestrator to post "${CAPTURE_WAIVER_MARKER} capture=${capture} signature=${signature} authority=<who>; <reason and evidence>" on ${ticket}, then resubmit this same candidate.`,
    latest ? ` The latest waivable capture is ${capture} (${signature}).` : " No timeout or failed_suite capture of this candidate, command, and dispatch attempt is recorded yet, so there is nothing to waive.",
    " A waiver binds one timeout or failed_suite capture of this candidate, command, and dispatch attempt; the claim holder or submitter cannot author it; integration verification still runs.",
    ` The orchestrator must pass by:"<its own identity>" on that comment call: an executor subagent shares its orchestrator's session, so a waiver posted without "by" is recorded as the claim holder and is refused at write time, and the "authority=" field in the body never overrides the recorded author. The comment ack reports whether the waiver binds, which capture it names, and whether that capture's candidate is still the live one.`,
    rejected.length ? ` Ignored capture waivers: ${rejected.join("; ")}.` : ""
  ].join("");
}
function verifyCaptureScriptPath() {
  return import_node_path.default.join(__dirname, "..", "verify-capture.js");
}
function verifyCaptureWrapperCommand(command, ticketRef, project) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return "";
  const encoded = Buffer.from(trimmed, "utf8").toString("base64");
  const ref = String(ticketRef || "").trim();
  const proj = String(project || "").trim();
  const target = ref && proj ? ` --project ${JSON.stringify(proj)} --ticket ${JSON.stringify(ref)}` : "";
  return `node ${JSON.stringify(verifyCaptureScriptPath())} --base64 ${encoded}${target}`;
}
function verifyCaptureRecoveryGuidance(command, ticketRef, project) {
  const wrapper = verifyCaptureWrapperCommand(command, ticketRef, project);
  if (!wrapper) return "";
  const proj = String(project || "").trim();
  const ref = String(ticketRef || "").trim();
  const bindingNote = proj ? "" : ` Bind it to this ticket and attempt by adding --project ${JSON.stringify("<the absolute repo path this ticket is dispatched against>")} --ticket ${JSON.stringify(ref)}.`;
  return ` Recover the wrapper invocation yourself: ${wrapper}${bindingNote}`;
}
function commandVerificationResult(requirement, evidence, captures, ticket, candidate, dispatchNonce, waiverOptions = {}, project) {
  const command = requirement.command || "";
  if (evidence !== command) {
    const message = "verification must match the declared executor verify command and the prepared command verifier; executors cannot replace the required command.";
    return Object.freeze({
      result: Object.freeze({ kind: requirement.kind, status: "failed_check", evidence: message, command, failureIdentities: Object.freeze(["verification:evidence-mismatch"]) }),
      expectedEvidence: command,
      diagnostic: Object.freeze({ code: "executor_verify_mismatch", message, retryable: true })
    });
  }
  const carried = new Set((waiverOptions.carriedCandidates || []).map((value) => String(value || "").trim().toLowerCase()).filter(Boolean));
  const sameCandidate = (capture) => capture.candidate.source === candidate.source && (capture.candidate.value === candidate.value || candidate.source === "git" && carried.has(String(capture.candidate.value || "").toLowerCase()));
  const sameIdentity = (capture) => capture.ticket === ticket && capture.command === command && sameCandidate(capture) && capture.dispatchNonce === dispatchNonce;
  const completedCapture = captures.find((capture) => sameIdentity(capture) && capture.status === "passed");
  if (!completedCapture) {
    const eligible = captures.filter((capture) => sameIdentity(capture) && LOAD_ONLY_CAPTURE_STATUSES.includes(capture.status));
    const excluded = new Set((waiverOptions.excludedAuthors || []).map((author) => String(author || "").trim()).filter(Boolean));
    const { markers, malformed } = captureWaiverMarkers(waiverOptions.comments);
    const rejected = [...malformed];
    for (const marker of markers.slice().reverse()) {
      const waived = eligible.find((capture) => capture.id === marker.captureId);
      if (!marker.by || excluded.has(marker.by)) {
        rejected.push(`capture ${marker.captureId} waiver by ${marker.by || "<unknown>"} (the claim holder or submitter cannot waive its own capture)`);
      } else if (!waived) {
        rejected.push(`capture ${marker.captureId} waiver by ${marker.by} (not a timeout or failed_suite capture of this candidate, command, and dispatch attempt)`);
      } else if (marker.signature !== captureFailureSignature(waived)) {
        rejected.push(`capture ${marker.captureId} waiver by ${marker.by} (signature ${marker.signature} does not match the recorded ${captureFailureSignature(waived)})`);
      } else {
        const signature = captureFailureSignature(waived);
        const waiver = Object.freeze({
          authority: marker.authority,
          reason: marker.reason,
          affectedGate: CAPTURE_WAIVER_GATE,
          scope: `load-only capture ${waived.id} (${signature}) of ${candidate.source}:${candidate.value}, dispatch attempt ${dispatchNonce || "<none>"}, waived by ${marker.by}`
        });
        return Object.freeze({
          result: Object.freeze({
            kind: requirement.kind,
            status: "skipped",
            evidence: command,
            // admission matches evidence to the pinned command; the reason lives in waiver
            command,
            logPath: waived.logPath || null,
            exitCode: waived.exitCode ?? null,
            waiver,
            diagnostics: Object.freeze([verificationWaiverDiagnostic(waiver)])
          }),
          expectedEvidence: command
        });
      }
    }
    const passedElsewhere = captures.filter((capture) => capture.ticket === ticket && capture.command === command && capture.dispatchNonce === dispatchNonce && capture.status === "passed" && capture.candidate.source === candidate.source && capture.candidate.value !== candidate.value);
    const latestPassed = passedElsewhere[passedElsewhere.length - 1];
    const passedElsewhereGuidance = latestPassed ? ` This dispatch attempt already holds passed capture ${latestPassed.id} of ${latestPassed.candidate.source}:${latestPassed.candidate.value}. If that commit is your final candidate, submit it instead: submit repins refs/sidequest/${ticket} to it when it descends from the pinned commit or is a content-identical rebase of it.` : "";
    const message = `No completed passed verification capture exists for ${ticket}, dispatch attempt ${dispatchNonce || "<none>"}, ${candidate.source}:${candidate.value}, and declared command ${JSON.stringify(command)}.${passedElsewhereGuidance} Run ${JSON.stringify(command)} through the dispatched verify-capture wrapper again after finalizing that candidate, then resubmit. An earlier capture carries forward only when that capture's commit is an ancestor of the candidate and the diff between them touches nothing outside .release/unreleased/, so commit the release fragment as its own commit after a green capture rather than with other changes.${verifyCaptureRecoveryGuidance(command, ticket, project)}${captureWaiverGuidance(ticket, eligible, rejected)}`;
    return Object.freeze({
      result: Object.freeze({ kind: requirement.kind, status: "failed_check", evidence: message, command, failureIdentities: Object.freeze(["verification:capture-required"]) }),
      expectedEvidence: null,
      diagnostic: Object.freeze({ code: "verification_capture_required", message, retryable: true })
    });
  }
  return Object.freeze({
    result: Object.freeze({
      kind: requirement.kind,
      status: "passed",
      evidence: command,
      command,
      logPath: completedCapture.logPath || null,
      exitCode: completedCapture.exitCode ?? null
    }),
    expectedEvidence: command
  });
}
function captureVerificationResult(requirement, capture) {
  if (capture.status === "passed") {
    return Object.freeze({ kind: requirement.kind, status: "passed", evidence: requirement.evidenceContract, command: capture.command || requirement.command || null, logPath: capture.logPath || null });
  }
  const status = capture.status === "failed_suite" ? "failed_suite" : capture.status === "timeout" ? "timeout" : capture.status === "toolchain_missing" ? "toolchain_missing" : "could_not_run";
  const identity = capture.exitCode == null ? status : `${status}:exit-${capture.exitCode}`;
  return Object.freeze({ kind: requirement.kind, status, evidence: String(capture.reason || ""), command: capture.command || requirement.command || null, logPath: capture.logPath || null, failureIdentities: Object.freeze([identity]) });
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  AUTHORITY_COMMENT_MARKERS,
  CAPTURE_WAIVER_GATE,
  CAPTURE_WAIVER_MARKER,
  LOAD_ONLY_CAPTURE_STATUSES,
  VERIFICATION_KINDS,
  VERIFICATION_STATUSES,
  authorityCommentAuthorMessage,
  authorityCommentMarkers,
  captureFailureSignature,
  captureVerificationResult,
  captureWaiverBinding,
  captureWaiverMarkers,
  classifyVerificationKind,
  commandVerificationResult,
  validateVerificationWaiver,
  validationDiagnostic,
  verificationAccepted,
  verificationFailureDiagnostic,
  verificationOutcome,
  verificationRequirement,
  verificationWaiverDiagnostic,
  verifyCaptureWrapperCommand
});
