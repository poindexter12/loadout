"use strict";
const { classifyVerificationKind, commandVerificationResult, verificationAccepted, verificationFailureDiagnostic, verificationOutcome, verificationRequirement, validateVerificationWaiver, verificationWaiverDiagnostic, verifyCaptureWrapperCommand } = require("../kernel/verification.js");
const { runProcessVerification } = require("../ports/process.js");
const { verificationTimeoutGuidance } = require("../refusal-guidance.js");
const { landedRemoteFromTarget, landedRemoteUnavailableMessage, proveLandedOnRemote } = require("./landed-authority.js");
const { decideSubmissionAdmission } = require("../kernel/submission");
const { isSourceRevisionAdapterFacts, sourceRevisionBaseline } = require("../source-revision-capability.js");
const { reviewCandidateFromSubmission, reviewRelationFor, reviewRelationRef, reviewRelationOutcome, reviewLockMessage, reviewProvenance } = require("../kernel/review-binding");
const { assembleWave, openWave, recordAssembledWaveGate, recordWaveDelivery } = require("../kernel/wave");
const { AWAITING_MERGE_OUTCOME, isSafeBranchName, isSafeRefComponent, validateWavePullRequest, waveBranchName } = require("../kernel/pr-delivery.js");
const { createGhPrPort, PrDeliveryUnavailableError } = require("../ports/github-pr.js");
const { isInScope, scopedPaths } = require("../scope-match");
const { parseWorktreeList, provisionWorktreeSync } = require("../worktrees.js");
const backupRefs = require("../backup-refs");
const os = require("node:os");
const PR_CONVENTIONAL_TYPES = ["feat", "fix", "perf", "refactor", "revert", "docs", "test", "build", "ci", "style", "chore"];
const PR_CONVENTIONAL_TITLE_RE = /^(feat|fix|perf|refactor|revert|docs|test|build|ci|style|chore)(?:\([^)]*\))?!?:\s*/i;
const PR_BOARD_REF_RE = /\b(?:SQ|US)-\d+\b/g;
const PR_LOCAL_PATH_RE = /(?<![\w.~/\\])(?:~|[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])+[^\s]*/g;
const PR_SUMMARY_MAX = 100;
const PR_BODY_TITLE_MAX = 200;
function githubText(value, repo) {
  let text = String(value || "").replace(/[\u0000-\u001f\u007f]+/g, " ");
  if (repo) text = text.split(repo).join("[path]");
  return text.replace(/\[path\][\\/][^\s]*/g, "[path]").replace(PR_BOARD_REF_RE, "").replace(PR_LOCAL_PATH_RE, "[path]").replace(/\(\s*[,;:]*\s*\)|\[\s*[,;:]*\s*\]/g, "").replace(/\s+([,;:.)\]])/g, "$1").replace(/\s{2,}/g, " ").replace(/^[\s,;:.\-–—]+|[\s,;:\-–—]+$/g, "").trim();
}
function clipText(value, max) {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}
function wavePullRequestText(repo, tickets) {
  const titles = tickets.map((ticket) => githubText(ticket.title, repo) || "Untitled change");
  const types = new Set(titles.map((title2) => PR_CONVENTIONAL_TITLE_RE.exec(title2)?.[1]?.toLowerCase()).filter(Boolean));
  const type = PR_CONVENTIONAL_TYPES.find((candidate) => types.has(candidate)) || "chore";
  const summaries = titles.map((title2) => title2.replace(PR_CONVENTIONAL_TITLE_RE, "").trim() || "Untitled change");
  const more = summaries.length > 1 ? ` (+${summaries.length - 1} more)` : "";
  const title = `${type}: ${clipText(summaries[0], PR_SUMMARY_MAX - more.length)}${more}`;
  const body = [
    `Wave delivery of ${titles.length} change${titles.length === 1 ? "" : "s"}:`,
    "",
    ...titles.map((entry) => `- ${clipText(entry, PR_BODY_TITLE_MAX)}`),
    "",
    "Auto-merge is enabled; the required checks gate the merge.",
    ""
  ].join("\n");
  return { title, body };
}
const GIT_SUBCOMMAND_GROUPS = /* @__PURE__ */ new Set(["worktree", "remote", "stash", "submodule", "notes"]);
function failedGitArgs(error) {
  if (Array.isArray(error?.sidequestGit?.args)) return error.sidequestGit.args.map(String);
  const argv = Array.isArray(error?.spawnargs) ? error.spawnargs.slice(1).map(String) : [];
  while (argv[0] === "-c" && argv.length > 1) argv.splice(0, 2);
  return argv;
}
function gitCommandLabel(args) {
  if (!args.length) return "git";
  const [first, second] = args;
  return GIT_SUBCOMMAND_GROUPS.has(first) && second && !second.startsWith("-") ? `git ${first} ${second}` : `git ${first}`;
}
const GIT_PROGRESS_LINE_RE = /^[A-Za-z][A-Za-z ]*:\s+\d{1,3}% \(\d+\/\d+\)/;
function stripGitProgress(text) {
  return String(text || "").split("\n").map((line) => {
    const frames = line.split("\r").filter((frame) => frame.trim());
    return (frames[frames.length - 1] || "").trim();
  }).filter((line) => line && !GIT_PROGRESS_LINE_RE.test(line)).join("\n").trim();
}
function integrationGitError(error) {
  const output = stripGitProgress(error?.stderr) || stripGitProgress(error?.stdout);
  const killedBy = typeof error?.signal === "string" && error.signal ? error.signal : "";
  const timedOut = error?.code === "ETIMEDOUT";
  if (timedOut || killedBy) {
    const label = gitCommandLabel(failedGitArgs(error));
    const budget = Number(error?.sidequestGit?.timeoutMs);
    const after = budget > 0 ? ` after ${Math.round(budget / 1e3)}s` : "";
    const cause = timedOut ? `${label} timed out${after} (killed by ${killedBy || "SIGTERM"})` : `${label} was killed by ${killedBy}`;
    return output ? `${cause}. Last git output: ${output}` : `${cause}.`;
  }
  return output || stripGitProgress(error?.message || error);
}
function pendingSubmission(t) {
  return !!(t && t.submission && (t.submission.commit || t.submission.sourceRevision) && !t.submission.integratedAt);
}
function pinnedVerificationRequirement(ticket) {
  const liveDispatch = ticket.dispatch && typeof ticket.dispatch === "object" && !ticket.dispatch.terminalAt;
  const repinned = !liveDispatch && pendingSubmission(ticket) ? ticket.submission?.verificationRequirement : null;
  if (repinned && typeof repinned === "object") return repinned;
  const pinned = ticket.dispatch?.verificationRequirement || ticket.dispatch?.lifecycleAttempt?.verificationRequirement || ticket.lifecycleAttempt?.verificationRequirement;
  if (pinned && typeof pinned === "object") return pinned;
  const legacyCommand = String(ticket.executorVerify || ticket.submission?.verify || "").trim();
  if (!legacyCommand) {
    return verificationRequirement({ kind: "custom", evidence: "legacy project verifier was not recorded" });
  }
  return verificationRequirement({
    kind: classifyVerificationKind(legacyCommand, ticket.executorVerifyKind),
    command: legacyCommand,
    evidence: legacyCommand,
    artifact: ticket.executorAttestationArtifact
  });
}
function recordedVerificationCaptures(ticket) {
  return Array.isArray(ticket?.verificationCaptures) ? ticket.verificationCaptures : [];
}
function captureWaiverOptions(ticket, by) {
  return {
    comments: Array.isArray(ticket?.comments) ? ticket.comments : [],
    excludedAuthors: [ticket?.claim?.by, by].map((author) => String(author || "").trim()).filter(Boolean)
  };
}
function waivedSubmissionCandidate(ticket, by, commit) {
  const submitter = String(by || "").trim();
  if (!ticket || !submitter || String(ticket.claim?.by || "").trim() !== submitter || pendingSubmission(ticket)) return null;
  const candidate = String(commit || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(candidate)) return null;
  const requirement = pinnedVerificationRequirement(ticket);
  if (!requirement?.command || requirement.kind === "attestation" || requirement.kind === "manual") return null;
  const verification = commandVerificationResult(requirement, requirement.command, recordedVerificationCaptures(ticket), ticket.ref, { source: "git", value: candidate }, String(ticket.dispatchNonce || ""), captureWaiverOptions(ticket, submitter));
  const result = verification?.result;
  return result?.status === "skipped" && result.waiver ? result.waiver : null;
}
function verifiedSubmissionCandidate(ticket, by, commit) {
  const submitter = String(by || "").trim();
  if (!ticket || !submitter || String(ticket.claim?.by || "").trim() !== submitter || pendingSubmission(ticket)) return null;
  const candidate = String(commit || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(candidate)) return null;
  const requirement = pinnedVerificationRequirement(ticket);
  if (!requirement?.command || requirement.kind === "attestation" || requirement.kind === "manual") return null;
  const verification = commandVerificationResult(requirement, requirement.command, recordedVerificationCaptures(ticket), ticket.ref, { source: "git", value: candidate }, String(ticket.dispatchNonce || ""));
  const result = verification?.result;
  if (result?.status !== "passed") return null;
  const capture = recordedVerificationCaptures(ticket).find((entry) => entry?.status === "passed" && entry?.ticket === ticket.ref && entry?.command === requirement.command && String(entry?.dispatchNonce || "") === String(ticket.dispatchNonce || "") && entry?.candidate?.source === "git" && String(entry?.candidate?.value || "").toLowerCase() === candidate);
  return { capture: capture?.id ? String(capture.id) : null, logPath: result.logPath || null };
}
function createSubmissions(dependencies) {
  const { EXECUTOR_VERIFY_MAX, INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES, MANUAL_VERIFY_PREFIX, acquireLock, addComment, appendReworkEvent, artifactWorkingState, autoReleasedClaimMessage, attestationErrors, boardConfig, boundedExcerptForSubmission, commitScope, completionTreeCheck, coerceStatus, createComment, crypto, dirtyPathKey, dispatchState, executionScope, ensureDir, execFileSync, fs, getTicket, integrationTarget, integrationTargetCommit, listTickets, manualVerify, normalizeDeliveryMode, normalizeIntegrationBranch, normalizeIntegrationVerifyTimeoutMs, nullableText, path, prepareComment, projectDir, putTicket, queueEventNotification, readMeta, recordedReviewPass, recordLifecycleAttempt, releaseLock, resolveDeliveryConfig, setDispatchTerminal, spawnSync, stampDispatchEvent, ticketLockPath, transaction, unregisterClaim, verifyCommandErrors, verifyCommandError, withTicketLock, transitionAttempt, attemptDiagnostic } = dependencies;
  const boundedExcerpt = boundedExcerptForSubmission;
  const SUBMISSION_COMMIT_RE = /^[0-9a-f]{7,64}$/i;
  const SUBMISSION_GITREF_MAX = 200;
  const SUBMISSION_WORKTREE_MAX = 500;
  const DEFAULT_CHECKPOINT_TTL_MIN = 60;
  const MAX_CHECKPOINT_TTL_MIN = 24 * 60;
  const CHECKPOINT_VERIFY_MAX = 4e3;
  const CHECKPOINT_VERIFY_EXCERPT_MAX = 500;
  const VERIFICATION_CAPTURE_MAX = 32;
  const REJECTION_REVIEW_MAX = 1e3;
  const REJECTION_REASON_MAX = 4e3;
  const WORKING_TREE_DELIVERY_METHODS = /* @__PURE__ */ new Set(["reset", "working-tree", "manual"]);
  const INTEGRATION_TARGET_DIRTY_PATH_LIMIT = 8;
  function sourceRevisionMetadata(revision) {
    if (!revision || typeof revision !== "object") return null;
    const source = String(revision.source || "").trim();
    const value = String(revision.value || "").trim();
    const observedAt = String(revision.observedAt || "").trim();
    if (!source || !value || !Number.isFinite(Date.parse(observedAt))) {
      throw new Error("invalid source revision metadata");
    }
    return Object.freeze({ source, value, observedAt: new Date(observedAt).toISOString() });
  }
  function changedSurfacesMetadata(surfaces) {
    if (!Array.isArray(surfaces)) return [];
    return Array.from(new Set(surfaces.map((surface) => String(surface).trim().replace(/\\/g, "/")).filter(Boolean)));
  }
  function projectCapabilityMetadata(capabilities) {
    if (!capabilities || typeof capabilities !== "object") return {};
    const metadata = {};
    for (const name of ["process", "worktree", "review"]) {
      if (typeof capabilities[name] === "boolean") metadata[name] = capabilities[name];
    }
    return metadata;
  }
  function projectUsesGit(slug) {
    const projectPath = String(readMeta(slug)?.path || "").trim();
    if (!projectPath) return true;
    let directory = path.resolve(projectPath);
    for (; ; ) {
      if (fs.existsSync(path.join(directory, ".git"))) return true;
      const parent = path.dirname(directory);
      if (parent === directory) return false;
      directory = parent;
    }
  }
  function isArtifactSubmission(submission) {
    return Boolean(submission?.sourceRevision && !submission?.commit);
  }
  function rejectionHistory(ticket) {
    return Array.isArray(ticket?.rejectedSubmissions) ? ticket.rejectedSubmissions.filter((entry) => entry) : [];
  }
  function sameSourceRevision(left, right) {
    return Boolean(
      left?.source && right?.source && left.source === right.source && left.value === right.value
    );
  }
  function replacesGitRetryCandidate(retryCheckpoint, checkpoint) {
    return retryCheckpoint?.candidate?.source === "git" && checkpoint?.candidate?.source === "git" && retryCheckpoint.candidate.value !== checkpoint.candidate.value;
  }
  function submissionRetryCheckpoint(ticket, checkpoint) {
    if (!ticket.submissionRetry || replacesGitRetryCandidate(ticket.submissionRetry, checkpoint)) {
      ticket.submissionRetry = checkpoint;
    }
    return ticket.submissionRetry;
  }
  function hasExplicitSubmissionCandidate(opts) {
    return Boolean(String(opts?.commit || "").trim());
  }
  function hydratedSubmissionOptions(opts, retryCheckpoint) {
    if (!retryCheckpoint || hasExplicitSubmissionCandidate(opts)) return opts;
    const candidate = retryCheckpoint.candidate;
    const sourceRevision = candidate?.source === "git" ? null : candidate;
    return {
      ...opts,
      sourceRevision,
      commit: sourceRevision ? null : candidate?.value,
      gitRef: retryCheckpoint.gitRef,
      worktree: retryCheckpoint.worktree,
      changedSurfaces: retryCheckpoint.changedSurfaces,
      range: retryCheckpoint.range,
      unscopedPaths: retryCheckpoint.unscopedPaths,
      projectCapabilities: retryCheckpoint.projectCapabilities,
      verify: opts.verify != null ? opts.verify : retryCheckpoint.verify,
      admissionFacts: sourceRevision ? opts.admissionFacts : opts.admissionFacts || retryCheckpoint.admissionFacts
    };
  }
  function rejectedSubmissionMatches(submission, rejected) {
    if (submission?.sourceRevision || rejected?.sourceRevision) {
      return sameSourceRevision(submission?.sourceRevision, rejected?.sourceRevision);
    }
    return Boolean(
      submission?.commit && rejected?.commit && String(submission.commit).toLowerCase() === String(rejected.commit).toLowerCase()
    );
  }
  function putTicketTransaction(slug, ticket) {
    return transaction(() => putTicket(slug, ticket));
  }
  function candidateReviewRelation(slug, ticket, tickets = listTickets(slug)) {
    return reviewRelationFor(ticket, tickets, (idOrRef) => getTicket(slug, idOrRef));
  }
  function pendingCandidateBlocksWave(slug, ticket, tickets) {
    return pendingSubmission(ticket) && reviewRelationOutcome(candidateReviewRelation(slug, ticket, tickets)) !== "rejected";
  }
  function candidateReviewLocked(slug, ticket, operation) {
    const relation = candidateReviewRelation(slug, ticket);
    if (!relation) return null;
    return {
      ok: false,
      reason: "candidate_review_locked",
      ticket,
      relation,
      message: reviewLockMessage(operation, ticket, relation)
    };
  }
  function terminalReviewFailure(ticket, relation) {
    const reviewTicket = relation.reviewTicket;
    if (relation.conflict || !reviewTicket || reviewTicket.status !== "done") {
      return `${reviewRelationRef(relation)} has not terminally completed its bound review of ${ticket.ref}`;
    }
    const target = reviewTicket.reviewTarget;
    const submitted = reviewCandidateFromSubmission(ticket.submission);
    if (target?.ticketId !== ticket.id || target?.candidate?.source !== submitted?.source || target?.candidate?.value !== submitted?.value) {
      return `${reviewRelationRef(relation)} is not the review of this exact candidate`;
    }
    const provenance = reviewProvenance(ticket, reviewTicket);
    if (provenance.reason === "source_attempt_missing") {
      return `${ticket.ref} has no terminal dispatch attempt that submitted candidate ${submitted?.value || "under review"}`;
    }
    if (provenance.reason === "review_attempt_missing") {
      return `${reviewRelationRef(relation)} has no terminal done dispatch attempt for its bound review of ${ticket.ref}`;
    }
    if (provenance.reason === "agent_identity_missing") {
      return `${reviewRelationRef(relation)} and ${ticket.ref} do not both carry a hook-bound runtime agent identity`;
    }
    if (provenance.reason === "shared_agent_identity") {
      return `${reviewRelationRef(relation)} was completed by the same runtime identity that submitted ${ticket.ref}`;
    }
    return null;
  }
  function rejectionQuarantineRef(ticket, rejectionNumber) {
    return `refs/sidequest/${ticket.ref}-rejected${rejectionNumber === 1 ? "" : `-${rejectionNumber}`}`;
  }
  function finalizePendingRejection(ticket, rejected) {
    const source = rejected.source || "mcp";
    rejected.preservationState = "preserved";
    delete rejected.preservationError;
    if (rejected.rejectionKind === "rework") {
      const previousStatus = rejected.previousStatus || ticket.status;
      if (ticket.submission && rejectedSubmissionMatches(ticket.submission, rejected)) {
        ticket.submission = null;
        ticket.status = "todo";
        ticket.statusTransition = { from: previousStatus, to: ticket.status, at: rejected.rejectedAt };
      }
      appendReworkEvent(ticket, "submission_rejected", {
        at: rejected.rejectedAt,
        by: rejected.rejectedBy,
        source,
        fromStatus: previousStatus,
        toStatus: ticket.status
      });
    } else {
      appendReworkEvent(ticket, "submission_validation_rejected", {
        at: rejected.rejectedAt,
        by: rejected.rejectedBy,
        source
      });
    }
    ticket.lastEventType = "status";
    ticket.lastEventSource = source;
    ticket.updatedAt = rejected.rejectedAt;
  }
  function preservePendingRejection(slug, ticket, rejected, root) {
    const history = rejectionHistory(ticket);
    const firstRejectionNumber = Math.max(1, history.indexOf(rejected) + 1);
    let preserved = { ok: false, reason: "quarantine_ref_exhausted" };
    for (let attempt = 0; attempt < 100; attempt += 1) {
      rejected.quarantineRef = rejectionQuarantineRef(ticket, firstRejectionNumber + attempt);
      putTicketTransaction(slug, ticket);
      preserved = commitScope.preserveCommitRef(root, rejected.commit, rejected.quarantineRef, { noOverwrite: true });
      if (preserved.ok || preserved.reason !== "git_ref_collision") break;
    }
    if (!preserved.ok) {
      rejected.preservationError = {
        reason: preserved.reason,
        ...preserved.message ? { message: preserved.message } : {}
      };
      putTicketTransaction(slug, ticket);
      return {
        ok: false,
        reason: "rejected_submission_preservation_failed",
        ticket,
        message: `Could not preserve ${rejected.commit} at ${rejected.quarantineRef}: ${preserved.reason}${preserved.message ? `: ${preserved.message}` : ""}`
      };
    }
    rejected.commit = preserved.commit;
    finalizePendingRejection(ticket, rejected);
    putTicketTransaction(slug, ticket);
    return { ok: true, ticket, rejected };
  }
  function preserveRejectedSubmission(slug, ticket, rejected, root) {
    if (!rejected.sourceRevision) {
      if (!root) {
        return {
          ok: false,
          reason: "rejected_submission_preservation_failed",
          ticket,
          message: `rework: refused ${ticket.ref}; missing project path`
        };
      }
      return preservePendingRejection(slug, ticket, rejected, root);
    }
    rejected.preservationState = "preserved";
    delete rejected.preservationError;
    delete rejected.quarantineRef;
    finalizePendingRejection(ticket, rejected);
    putTicketTransaction(slug, ticket);
    return { ok: true, ticket, rejected };
  }
  function reconcileSubmissionRejections(slug, idOrRef) {
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      if (!ticket) return { ok: false, reason: "not_found" };
      const pending = rejectionHistory(ticket).filter((entry) => entry.preservationState === "pending");
      if (!pending.length) return { ok: true, ticket, recovered: [] };
      if (pending.some((entry) => rejectedSubmissionMatches(ticket.submission, entry))) {
        const reviewLock = candidateReviewLocked(slug, ticket, "reconcile rejected submission");
        if (reviewLock) return reviewLock;
      }
      const root = String(readMeta(slug)?.path || "").trim();
      const recovered = [];
      for (const rejected of pending) {
        const result = preserveRejectedSubmission(slug, ticket, rejected, root);
        if (!result.ok) return Object.assign(result, { recovered });
        recovered.push(result.rejected);
      }
      queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
      return { ok: true, ticket, recovered };
    });
  }
  function checkpointTtlMs(ttlMinutes) {
    const minutes = ttlMinutes == null ? DEFAULT_CHECKPOINT_TTL_MIN : Number(ttlMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_CHECKPOINT_TTL_MIN) {
      throw new Error(`checkpoint TTL must be an integer from 1 to ${MAX_CHECKPOINT_TTL_MIN} minutes`);
    }
    return minutes * 60 * 1e3;
  }
  function checkpointProjection(ticket, now) {
    const checkpoint = ticket && ticket.checkpoint;
    if (!checkpoint) return null;
    const atMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const expiresMs = Date.parse(checkpoint.expiresAt);
    let state = "expired";
    if (Number.isFinite(expiresMs) && expiresMs > atMs) {
      if (pendingSubmission(ticket)) state = "submitted";
      else if (ticket.status === "done") state = "completed";
      else {
        const claim = ticket.claim;
        if (!claim || !claim.by) state = "recoverable";
        else state = claim.by === checkpoint.by ? "active" : "resumed";
      }
    }
    const verify = boundedExcerpt(String(checkpoint.verify || ""), CHECKPOINT_VERIFY_EXCERPT_MAX);
    return {
      id: checkpoint.id,
      state,
      by: checkpoint.by,
      at: checkpoint.at,
      expiresAt: checkpoint.expiresAt,
      ttlMinutes: checkpoint.ttlMinutes,
      kind: checkpoint.kind || "review",
      commit: checkpoint.commit || null,
      gitRef: checkpoint.gitRef || null,
      failure: checkpoint.failure || null,
      worktree: checkpoint.worktree || null,
      verify: verify.text,
      verifyLength: verify.length,
      verifyTruncated: verify.truncated,
      ...checkpoint.backupRef ? { backupRef: checkpoint.backupRef } : {},
      ...checkpoint.backupError ? { backupError: checkpoint.backupError } : {}
    };
  }
  function oracleProjection(ticket) {
    const oracle = ticket && ticket.oracle;
    if (ticket?.status !== "awaiting-oracle" || !oracle) return null;
    const round = Number(oracle.round);
    const at = nullableText(oracle.at);
    const candidate = nullableText(oracle.candidate);
    const deliverable = nullableText(oracle.deliverable);
    const ask = nullableText(oracle.ask);
    if (!Number.isInteger(round) || round < 1 || !at || !ask) return null;
    const summary = [
      `awaiting oracle since ${at}`,
      `round ${round}`,
      candidate ? `candidate ${candidate}` : null,
      `ask: ${ask.replace(/\s+/g, " ")}`
    ].filter(Boolean).join(", ");
    return { round, at, candidate, deliverable, ask, summary };
  }
  function checkpointCommentBody(checkpoint) {
    const candidate = [
      checkpoint.commit ? `commit ${checkpoint.commit}` : null,
      checkpoint.worktree ? `worktree ${checkpoint.worktree}` : null
    ].filter(Boolean).join(", ");
    const backup = checkpoint.backupRef ? `
Backup: ${checkpoint.backupRef}` : checkpoint.backupError ? `
Backup: not written (${checkpoint.backupError})` : "";
    return `Live review checkpoint ${checkpoint.id}
Candidate: ${candidate}
Verification: ${checkpoint.verify}${backup}
Expires: ${checkpoint.expiresAt}`;
  }
  function checkpointTicket(slug, idOrRef, by, opts) {
    opts = opts || {};
    by = String(by || "agent");
    const commit = opts.commit == null || String(opts.commit).trim() === "" ? null : String(opts.commit).trim().toLowerCase();
    if (commit && !SUBMISSION_COMMIT_RE.test(commit)) {
      throw new Error(`invalid commit "${opts.commit}": pass the verified commit's hex hash (7-64 chars)`);
    }
    const worktree = opts.worktree == null || String(opts.worktree).trim() === "" ? null : String(opts.worktree).trim();
    if (worktree && (!path.isAbsolute(worktree) || worktree.length > SUBMISSION_WORKTREE_MAX)) {
      throw new Error(`checkpoint worktree must be an absolute path no longer than ${SUBMISSION_WORKTREE_MAX} characters`);
    }
    if (!commit && !worktree) throw new Error("checkpoint requires a commit hash or absolute worktree path");
    const verify = String(opts.verify || "").trim();
    if (!verify) throw new Error("checkpoint verification evidence is required");
    if (verify.length > CHECKPOINT_VERIFY_MAX) throw new Error(`checkpoint verification evidence exceeds ${CHECKPOINT_VERIFY_MAX} characters`);
    const ttlMs = checkpointTtlMs(opts.ttlMinutes);
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const t = getTicket(slug, found.id);
      if (!t) return { ok: false, reason: "not_found" };
      if (t.status === "done") return { ok: false, reason: "done", ticket: t };
      if (pendingSubmission(t)) return { ok: false, reason: "submitted", ticket: t, submission: t.submission };
      const held = t.claim;
      if (!held || !held.by) return { ok: false, reason: "not_claimed", ticket: t };
      if (held.by !== by) return { ok: false, reason: "not_owner", ticket: t, claim: held };
      const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
      const now = new Date(nowMs).toISOString();
      const checkpoint = {
        id: `cp_${crypto.randomBytes(8).toString("hex")}`,
        by,
        at: now,
        expiresAt: new Date(nowMs + ttlMs).toISOString(),
        ttlMinutes: ttlMs / 6e4,
        kind: opts.kind === "submission_rejected" ? "submission_rejected" : "review",
        commit,
        gitRef: opts.gitRef == null ? null : String(opts.gitRef).trim().slice(0, SUBMISSION_GITREF_MAX),
        failure: opts.failure && typeof opts.failure === "object" ? {
          reason: String(opts.failure.reason || "").trim(),
          message: String(opts.failure.message || "").trim()
        } : null,
        worktree,
        verify
      };
      if (commit && checkpoint.kind === "review") {
        const backup = backupRefs.writeBackupRef(worktree || readMeta(slug)?.path, t.ref, commit, {
          now: nowMs,
          reason: `sidequest checkpoint ${t.ref} ${checkpoint.id}`
        });
        if (backup.ok) {
          checkpoint.backupRef = backup.gitRef;
        } else {
          checkpoint.backupError = `${backup.reason}: ${backup.message}`.slice(0, 500);
        }
      }
      const body = opts.commentBody == null ? checkpointCommentBody(checkpoint) : String(opts.commentBody);
      const prepared = prepareComment({ by, body, source: opts.source || "cli" });
      if (!prepared.ok) throw new Error(`checkpoint comment ${prepared.reason}`);
      const comment = createComment(prepared, now);
      if (!Array.isArray(t.comments)) t.comments = [];
      t.comments.push(comment);
      t.checkpoint = checkpoint;
      t.claim = Object.assign({}, held, { activeAt: now });
      t.lastEventType = "comment";
      t.lastEventSource = comment.source;
      t.updatedAt = now;
      putTicket(slug, t);
      queueEventNotification(slug, t, "comment", comment.source, { commentBody: comment.body });
      return { ok: true, ticket: t, checkpoint: checkpointProjection(t, nowMs), comment };
    });
  }
  function submissionUnscopedPaths(paths) {
    return Array.from(new Set((Array.isArray(paths) ? paths : []).map((value) => String(value || "").trim().replace(/\\/g, "/")).filter(Boolean)));
  }
  function inheritedDirtyPaths(slug, ticket) {
    const baseline = dispatchState(ticket)?.dirtyBaseline;
    const inherited = /* @__PURE__ */ new Map();
    if (!Array.isArray(baseline) || !baseline.length) return inherited;
    let current;
    try {
      current = artifactWorkingState(slug);
    } catch (_) {
      return inherited;
    }
    const identities = new Map(current.map((entry) => [dirtyPathKey(entry.path), entry.identity]));
    for (const entry of baseline) {
      if (!entry || typeof entry.path !== "string" || typeof entry.identity !== "string") continue;
      const key = dirtyPathKey(entry.path);
      if (identities.get(key) === entry.identity) inherited.set(key, entry.path);
    }
    return inherited;
  }
  function sharedTreeUnsubmittedWorkingPaths(ticket, range, reportedPaths, inherited) {
    if (dispatchState(ticket)?.sharedTree !== true || !range) return [];
    return reportedPaths.filter((file) => !inherited.has(dirtyPathKey(file)));
  }
  function sharedTreeWorkingPathAdvisory(inheritedPaths, unsubmittedWorkingPaths, excludedScopePaths) {
    const attributedPaths = [
      ...inheritedPaths.map((file) => `${file} (present before dispatch)`),
      ...unsubmittedWorkingPaths.map((file) => `${file} (not in submitted range)`),
      // Inside the declared scope rather than beside it, so these never reach the unscoped
      // gate — they were dropped from the dirty-scope surface instead (SQ-277).
      ...(Array.isArray(excludedScopePaths) ? excludedScopePaths : []).map((entry) => `${entry.path} (${(Array.isArray(entry.owners) ? entry.owners : []).join(", ")})`)
    ];
    if (!attributedPaths.length) return null;
    return `Shared-tree working paths excluded from this submission: ${attributedPaths.join(", ")}. Commit only your declared scope; never stash or revert foreign paths.`;
  }
  function submissionReadiness(submission) {
    const unscopedPaths = submissionUnscopedPaths(submission?.unscopedPaths);
    if (!unscopedPaths.length) return { ok: true, state: "ready", reason: null, unscopedPaths };
    return {
      ok: false,
      state: "partial",
      reason: "unscoped_paths",
      unscopedPaths,
      message: `PARTIAL: scope-gated paths remain outside this submission: ${unscopedPaths.join(", ")}.`
    };
  }
  function submissionProjection(submission) {
    if (!submission) return null;
    return Object.assign({}, submission, { readiness: submissionReadiness(submission) });
  }
  function submissionRangeMetadata(range, commit) {
    if (!range) return null;
    const base = String(range.base || "").trim().toLowerCase();
    const upstream = String(range.upstream || "").trim();
    const upstreamCommit = String(range.upstreamCommit || "").trim().toLowerCase();
    const commits = Array.isArray(range.commits) ? range.commits.map((value) => String(value).trim().toLowerCase()) : [];
    const changedPaths = Array.isArray(range.changedPaths) ? range.changedPaths.map((value) => String(value).trim().replace(/\\/g, "/")).filter(Boolean) : [];
    const integrationMode = range.integrationMode == null ? null : String(range.integrationMode).trim().toLowerCase();
    const integrationBranch = range.integrationBranch == null ? null : normalizeIntegrationBranch(range.integrationBranch);
    const noOp = range.noOp === true;
    if (!SUBMISSION_COMMIT_RE.test(base) || !upstream || !SUBMISSION_COMMIT_RE.test(upstreamCommit) || !noOp && !commits.length || noOp && commits.length || commits.some((value) => !SUBMISSION_COMMIT_RE.test(value)) || !noOp && commits[commits.length - 1] !== commit || integrationMode != null && !["local", "remote"].includes(integrationMode)) {
      throw new Error("invalid submission range metadata");
    }
    return Object.assign(
      { base, upstream, upstreamCommit, commits, changedPaths },
      noOp ? { noOp: true } : {},
      integrationMode ? { integrationMode } : {},
      integrationBranch ? { integrationBranch } : {}
    );
  }
  function submissionGitRef(ticket) {
    return `refs/sidequest/${ticket.ref}`;
  }
  function storedSubmissionGitRef(ticket) {
    const stored = String(ticket?.submission?.gitRef || "").trim();
    return stored && !commitScope.worktreeRelativeGitRef(stored) ? stored : submissionGitRef(ticket);
  }
  function tipMismatchFailure(ticket, range, projectPath) {
    const repo = String(range?.repo || projectPath || "the board repository");
    const gitRef = String(range?.gitRef || storedSubmissionGitRef(ticket));
    const checked = range?.storedGitRef ? `stored gitRef ${range.storedGitRef} names a commit only inside the executor's worktree, so the board checked ${gitRef} in its place, and ${gitRef}` : `gitRef ${gitRef}`;
    return `${ticket.ref} integration refused; tip_mismatch: ${checked} resolves to ${range?.refTip || "another commit"} in ${repo}, not the submitted commit ${range?.tip || ticket?.submission?.commit}. The board resolves that ref in its own checkout, so retargeting the integration branch does not change it.`;
  }
  const INTEGRATION_GIT_TIMEOUT_MS = 12e4;
  const INTEGRATION_WORKTREE_ADD_TIMEOUT_MS = 6e5;
  function integrationWorktreeAddTimeoutMs() {
    const override = Number(process.env.SIDEQUEST_TEST_WORKTREE_ADD_TIMEOUT_MS);
    return Number.isInteger(override) && override > 0 ? override : INTEGRATION_WORKTREE_ADD_TIMEOUT_MS;
  }
  function runRecordedGit(repo, argv, args, env, timeoutMs) {
    try {
      return execFileSync("git", argv, {
        cwd: repo,
        encoding: "utf8",
        env,
        timeout: timeoutMs,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
    } catch (error) {
      if (error && typeof error === "object") error.sidequestGit = { args, timeoutMs };
      throw error;
    }
  }
  function integrationGit(repo, args, options = {}) {
    return runRecordedGit(
      repo,
      ["-c", "core.editor=true", ...args],
      args,
      { ...process.env, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" },
      options.timeoutMs || INTEGRATION_GIT_TIMEOUT_MS
    );
  }
  function addIntegrationWorktree(repo, args) {
    return integrationGit(repo, ["worktree", "add", "--quiet", ...args], { timeoutMs: integrationWorktreeAddTimeoutMs() });
  }
  function unmergedIntegrationPaths(repo) {
    try {
      return integrationGit(repo, ["diff", "--name-only", "--diff-filter=U"]).split(/\r?\n/).filter(Boolean);
    } catch (_) {
      return [];
    }
  }
  function integrationConflictMessage(error, conflictedPaths) {
    const failure = integrationGitError(error);
    return conflictedPaths.length ? `${failure} Conflicted paths: ${conflictedPaths.join(", ")}.` : failure;
  }
  function integrationVerifyLogPath(slug, ticket) {
    const safeRef = String(ticket.ref || ticket.id || "submission").replace(/[^a-zA-Z0-9._-]/g, "_");
    const dir = String(dispatchState(ticket)?.evidenceDirectory || "").trim() || path.join(projectDir(slug), "verification", safeRef);
    ensureDir(dir);
    return path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.log`);
  }
  const CAPTURE_COMMAND_DISPLAY_MAX = 1200;
  const CAPTURE_COMMAND_DIFF_CONTEXT = 24;
  function visibleCommandText(value) {
    return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }
  function boundedCommandText(value) {
    if (value.length <= CAPTURE_COMMAND_DISPLAY_MAX) return visibleCommandText(value);
    return `${visibleCommandText(value.slice(0, CAPTURE_COMMAND_DISPLAY_MAX))} (+${value.length - CAPTURE_COMMAND_DISPLAY_MAX} more characters)`;
  }
  function firstCommandDifference(pinnedCommand, capturedCommand) {
    const limit = Math.min(pinnedCommand.length, capturedCommand.length);
    let index = 0;
    while (index < limit && pinnedCommand[index] === capturedCommand[index]) index += 1;
    return index;
  }
  function captureCommandDetails(pinnedCommand, capturedCommand) {
    const lines = [`Pinned command: ${boundedCommandText(pinnedCommand)}`, `Captured command: ${boundedCommandText(capturedCommand)}`];
    if (!pinnedCommand) {
      lines.push("No command verifier is pinned for this ticket, so no wrapper capture can match it.");
    } else if (pinnedCommand !== capturedCommand) {
      const at = firstCommandDifference(pinnedCommand, capturedCommand);
      const start = Math.max(0, at - CAPTURE_COMMAND_DIFF_CONTEXT);
      const around = (value) => `${start > 0 ? "..." : ""}${visibleCommandText(value.slice(start, at + CAPTURE_COMMAND_DIFF_CONTEXT))}${at + CAPTURE_COMMAND_DIFF_CONTEXT < value.length ? "..." : ""}`;
      lines.push(`First difference at character ${at} (pinned ${pinnedCommand.length} characters, captured ${capturedCommand.length}): pinned ${around(pinnedCommand)} vs captured ${around(capturedCommand)}`);
    }
    return lines.join("\n");
  }
  function captureCommandMismatchMessage(ticket, pinnedCommand, capturedCommand) {
    return `Verification capture for ${ticket.ref} must use its declared command pinned at dispatch. The command is matched verbatim and expected to run from the worktree root; preserve any \`cd ...\` segment in the pinned command rather than running it from a subdirectory.
${captureCommandDetails(pinnedCommand, capturedCommand)}`;
  }
  function amendedVerifierCaptureMessage(ticket, pinnedCommand, capturedCommand) {
    return `Verification capture for ${ticket.ref} used the live ticket verifier, but the verify was amended after dispatch. This dispatch still requires its pinned command.
${captureCommandDetails(pinnedCommand, capturedCommand)}
Checkpoint current work, release the claim, and re-dispatch; the recovery dispatch resumes the retained worktree and pins the amended verify. If the work is already verified by other evidence, release the claim and use orchestrator groomClose with deliveryCommit.`;
  }
  function supersededDispatchVerifier(ticket, capturedCommand) {
    const state = ticket?.dispatch;
    if (!capturedCommand || !state || typeof state !== "object" || state.terminalAt) return null;
    const trail = Array.isArray(state.verificationAmendments) ? state.verificationAmendments : [];
    for (let index = trail.length - 1; index >= 0; index -= 1) {
      if (String(trail[index]?.oldCommand || "").trim() === capturedCommand) return trail[index];
    }
    return null;
  }
  function currentWrapperInvocation(ticket, pinnedCommand, projectPath) {
    const project = String(projectPath || "").trim();
    const wrapper = pinnedCommand && project ? verifyCaptureWrapperCommand(pinnedCommand, ticket.ref, project) : "";
    return wrapper.length <= CAPTURE_COMMAND_DISPLAY_MAX ? wrapper : "";
  }
  function currentWrapperGuidance(ticket, pinnedCommand, projectPath) {
    const wrapper = currentWrapperInvocation(ticket, pinnedCommand, projectPath);
    return wrapper ? `
Run the pinned command through: ${wrapper}` : "";
  }
  function supersededVerifierCaptureMessage(ticket, pinnedCommand, capturedCommand, amendment, projectPath) {
    const by = String(amendment?.by || "").trim();
    const at = String(amendment?.at || "").trim();
    const wrapper = currentWrapperInvocation(ticket, pinnedCommand, projectPath);
    return [
      `Verification capture for ${ticket.ref} ran a verify that was amended after this dispatch was prepared${at ? ` (${at}` : ""}${by ? `${at ? ", " : " ("}by ${by}` : ""}${at || by ? ")" : ""}. The briefing or wrapper invocation you ran from predates the amendment; the board already pins the amended command for this same dispatch, so nothing needs to be released or re-dispatched.`,
      captureCommandDetails(pinnedCommand, capturedCommand),
      wrapper ? `Rerun with the current wrapper invocation: ${wrapper}` : "Rerun the verify-capture wrapper with the pinned command above, or fetch the briefing again for the current wrapper invocation."
    ].join("\n");
  }
  function captureCommandRefusal(ticket, capturedCommand, projectPath) {
    const pinnedAtDispatch = ticket.dispatch?.verificationRequirement || ticket.dispatch?.lifecycleAttempt?.verificationRequirement || ticket.lifecycleAttempt?.verificationRequirement;
    const command = String(capturedCommand || "").trim();
    const expectedCommand = String(pinnedVerificationRequirement(ticket).command || "").trim();
    if (expectedCommand && command === expectedCommand) return null;
    const liveCommand = String(ticket.executorVerify || "").trim();
    const superseded = supersededDispatchVerifier(ticket, command);
    const message = superseded && expectedCommand ? supersededVerifierCaptureMessage(ticket, expectedCommand, command, superseded, projectPath) : pinnedAtDispatch && expectedCommand && liveCommand && command === liveCommand ? amendedVerifierCaptureMessage(ticket, expectedCommand, command) : `${captureCommandMismatchMessage(ticket, expectedCommand, command)}${currentWrapperGuidance(ticket, expectedCommand, projectPath)}`;
    return { ok: false, reason: "verification_capture_command_mismatch", ticket, message, pinnedCommand: expectedCommand };
  }
  function recordVerificationCapture(slug, idOrRef, capture) {
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    if (capture?.preflight === true) {
      return captureCommandRefusal(found, capture?.command, readMeta(slug)?.path) || { ok: true, preflight: true, ticket: found, command: String(capture?.command || "").trim() };
    }
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      if (!ticket) return { ok: false, reason: "not_found" };
      const command = String(capture?.command || "").trim();
      const status = String(capture?.status || "").trim();
      const candidateSource = String(capture?.candidate?.source || "").trim();
      const candidateValue = String(capture?.candidate?.value || "").trim().toLowerCase();
      const refusal = captureCommandRefusal(ticket, command, readMeta(slug)?.path);
      if (refusal) return refusal;
      if (!["passed", "failed_suite", "toolchain_missing", "could_not_run", "timeout", "manual", "attestation", "skipped", "failed_check"].includes(status)) {
        return { ok: false, reason: "invalid_verification_capture_status", ticket, message: `Verification capture for ${ticket.ref} has an invalid status.` };
      }
      if (!candidateSource || !candidateValue) {
        return { ok: false, reason: "verification_capture_candidate_required", ticket, message: `Verification capture for ${ticket.ref} requires the candidate revision it checked.` };
      }
      const completedAt = String(capture?.completedAt || "").trim();
      if (!Number.isFinite(Date.parse(completedAt))) {
        return { ok: false, reason: "verification_capture_completion_required", ticket, message: `Verification capture for ${ticket.ref} requires a completion timestamp.` };
      }
      const verified = {
        id: String(capture?.id || crypto.randomUUID()),
        ticket: ticket.ref,
        command,
        status,
        candidate: { source: candidateSource, value: candidateValue },
        dispatchNonce: String(ticket.dispatchNonce || ""),
        completedAt: new Date(completedAt).toISOString(),
        ...capture?.worktree ? { worktree: String(capture.worktree) } : {},
        ...capture?.logPath ? { logPath: String(capture.logPath) } : {},
        ...Number.isInteger(capture?.exitCode) ? { exitCode: Number(capture.exitCode) } : {},
        ...capture?.shell ? { shell: String(capture.shell) } : {},
        ...Number.isFinite(capture?.waitedForSlotMs) ? { waitedForSlotMs: Number(capture.waitedForSlotMs) } : {},
        ...Number.isInteger(capture?.queuePosition) ? { queuePosition: Number(capture.queuePosition) } : {}
      };
      ticket.verificationCaptures = [...recordedVerificationCaptures(ticket), verified].slice(-VERIFICATION_CAPTURE_MAX);
      ticket.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      putTicket(slug, ticket);
      return { ok: true, ticket, capture: verified };
    });
  }
  function skippedVerification(requirement, waiver) {
    const validated = validateVerificationWaiver(waiver);
    if ("code" in validated) {
      return {
        kind: requirement.kind,
        status: "skipped",
        evidence: validated.message,
        command: requirement.command || null,
        failureIdentities: [validated.code]
      };
    }
    return {
      kind: requirement.kind,
      status: "skipped",
      evidence: validated.reason,
      command: requirement.command || null,
      waiver: validated,
      diagnostics: [verificationWaiverDiagnostic(validated)]
    };
  }
  function verifyDeliveredSubmission(slug, ticket, opts) {
    const requirement = pinnedVerificationRequirement(ticket);
    const submitted = ticket.submission?.verificationResult;
    if (submitted && typeof submitted === "object" && !requirement.command) return submitted;
    if (opts?.skipVerify === true) return skippedVerification(requirement, opts.verificationWaiver);
    if (requirement.kind === "attestation" || isArtifactSubmission(ticket.submission)) {
      return {
        kind: "attestation",
        status: "attestation",
        artifact: ticket.submission?.sourceRevision?.value || requirement.artifact || null,
        evidence: String(ticket.submission?.verify || "").trim()
      };
    }
    if (requirement.kind === "manual") {
      return { kind: "manual", status: "manual", evidence: String(ticket.submission?.verify || requirement.evidenceContract), command: requirement.command || null };
    }
    if (!requirement.command) {
      return {
        kind: requirement.kind,
        status: "could_not_run",
        evidence: "The prepared verification requirement has no executable command.",
        command: null,
        failureIdentities: ["could_not_run:missing-command"]
      };
    }
    const validationError = verifyCommandError(requirement.command);
    if (validationError) {
      return {
        kind: requirement.kind,
        status: "could_not_run",
        evidence: validationError,
        command: requirement.command,
        failureIdentities: ["could_not_run:invalid-command"]
      };
    }
    const timeoutMilliseconds = normalizeIntegrationVerifyTimeoutMs(boardConfig(slug)?.integrationVerifyTimeoutMs);
    return phasedIntegrationVerification(String(opts?.verifyPhase || "merged-tree"), opts, requirement, {
      cwd: opts?.cwd || readMeta(slug)?.path,
      timeoutMilliseconds,
      logPath: integrationVerifyLogPath(slug, ticket),
      outputTailBytes: INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES
    });
  }
  function verificationRepinHint(ticket, verify) {
    if (verify?.status !== "timeout") return "";
    return ` To narrow it, re-pin the pending submission's verify with update({ref:"${ticket.ref}", verify:"<narrower command>"}) from the orchestrator; the next integrate or groomClose verification then runs the re-pinned command (the update response names it), not the verify recorded at submit.`;
  }
  function verificationFailureComment(verify, ticket) {
    const hint = verificationRepinHint(ticket, verify).trim();
    return [
      `Integration verification returned ${verify.status}.`,
      verify.command ? `Command: ${verify.command}` : null,
      verify.logPath ? `Log: ${verify.logPath}` : null,
      hint || null,
      Array.isArray(verify.failureIdentities) && verify.failureIdentities.length ? `Failures: ${verify.failureIdentities.join(", ")}` : null,
      verify.outputTail ? `Output tail:
${verify.outputTail}` : null
    ].filter(Boolean).join("\n");
  }
  function verifyIntegration(slug, idOrRef, opts) {
    const ticket = getTicket(slug, idOrRef);
    if (!ticket || !ticket.submission?.integration || ticket.submission.integration.outcome !== "delivered") {
      return { ok: false, reason: "delivery_required", ticket };
    }
    const verify = ticket.submission.integration?.verify || verifyDeliveredSubmission(slug, ticket, opts);
    const accepted = verificationAccepted(verify);
    const stored = updateSubmissionIntegration(slug, ticket.id, { verify, outcome: accepted ? "verified" : verificationOutcome(verify) });
    if (!stored.ok) return stored;
    if (accepted) return { ok: true, ticket: stored.ticket, verify };
    const comment = addComment(slug, ticket.id, { by: String(opts?.by || "orchestrator"), source: "integration", body: verificationFailureComment(verify, ticket) });
    return { ok: false, reason: verificationOutcome(verify), ticket: comment.ticket || stored.ticket, verify };
  }
  function changedIntegrationPaths(repo, submission) {
    if (Array.isArray(submission.changedPaths) && submission.changedPaths.length) return submission.changedPaths.slice();
    return integrationGit(repo, ["diff", "--name-only", submission.base, submission.commit]).split(/\r?\n/).filter(Boolean);
  }
  function validateIntegrationSubmission(slug, idOrRef, opts) {
    const ticket = getTicket(slug, idOrRef);
    if (!ticket) return { ok: false, reason: "not_found" };
    if (!pendingSubmission(ticket)) {
      return { ok: false, reason: "submission_required", ticket, message: `${ticket.ref} has no submission to integrate.` };
    }
    const candidateReview = candidateReviewRelation(slug, ticket);
    if (candidateReview) {
      if (reviewRelationOutcome(candidateReview) === "rejected") {
        return {
          ok: false,
          reason: "candidate_rejected",
          ticket,
          message: `${ticket.ref} candidate was rejected by ${reviewRelationRef(candidateReview)}. Integration is permanently blocked; repair needs fresh ticket, attempt, candidate, and review identities.`
        };
      }
      const reviewFailure = terminalReviewFailure(ticket, candidateReview);
      if (reviewFailure) {
        return { ok: false, reason: "candidate_review_required", ticket, message: `${ticket.ref} integration refused; ${reviewFailure}.` };
      }
    }
    const requiredVerification = pinnedVerificationRequirement(ticket);
    if (requiredVerification.command && !isArtifactSubmission(ticket.submission)) {
      const recordedVerify = String(ticket.submission?.verify || "").trim();
      const verifyError = verifyCommandErrors(recordedVerify)[0];
      if (verifyError) {
        return {
          ok: false,
          reason: "invalid_submission_verify",
          ticket,
          message: `${ticket.ref} integration refused; submission record verify ${JSON.stringify(boundedExcerpt(recordedVerify, 500).text)} is invalid: ${verifyError} This check reads the executor's submission.verify record; update({verify}) re-pins which command integration runs but does not rewrite that record. Re-submit with one runnable command or \`manual: <what you checked>\`.`
        };
      }
    }
    const readiness = submissionReadiness(ticket.submission);
    if (!readiness.ok) {
      return {
        ok: false,
        reason: readiness.reason,
        ticket,
        submissionReadiness: readiness,
        message: `${ticket.ref} integration refused; ${readiness.message}`
      };
    }
    const project = readMeta(slug);
    let integrationBranch;
    try {
      integrationBranch = String(integrationTarget(slug)?.branch || "").trim() || void 0;
    } catch {
      integrationBranch = void 0;
    }
    let scopeValidation = isArtifactSubmission(ticket.submission) ? { ok: true, changedPaths: ticket.submission.changedPaths || [] } : commitScope.validateStoredSubmissionRange(project?.path, ticket.submission, ticket.ref, integrationBranch);
    if (!scopeValidation.ok && opts?.deliveryInteractionCommit && scopeValidation.reason === "reconciled_path_diverged") {
      scopeValidation = Object.assign({}, scopeValidation, { ok: true, reviewedMergedTreeInteraction: true });
    }
    if (!scopeValidation.ok) {
      const outside = Array.isArray(scopeValidation.outside) ? scopeValidation.outside : [];
      if (scopeValidation.reason === "expected_upstream_diverged") {
        const targetBranch = integrationBranch || scopeValidation.upstream || "the configured target";
        return {
          ok: false,
          reason: scopeValidation.reason,
          outside,
          ticket,
          scopeValidation,
          message: `${ticket.ref} integration refused; recorded expected upstream ${scopeValidation.upstreamCommit} is no longer reachable from target branch ${targetBranch}. Rework and submit a fresh candidate against current main, or when the work is verified, have the orchestrator record delivery through groomClose with deliveryCommit.`
        };
      }
      const behindRemote = Array.isArray(scopeValidation.behindRemote) ? scopeValidation.behindRemote : [];
      if (scopeValidation.reason === "base_not_reachable" && behindRemote.length) {
        const localBranch = String(scopeValidation.integrationBranch || integrationBranch || "the integration branch");
        return {
          ok: false,
          reason: scopeValidation.reason,
          outside,
          ticket,
          scopeValidation,
          message: `${ticket.ref} integration refused; base_not_reachable: local ${localBranch} is behind ${behindRemote.join(", ")}, which already holds submission base ${scopeValidation.base}. Fast-forward local ${localBranch} to ${behindRemote[0]} (from the worktree that has it checked out when a fetch into it refuses), then call integrate again with the same refs. Do not rework or recreate the candidate.`
        };
      }
      const scopeFailure = scopeValidation.message || (scopeValidation.reason === "missing_scope_snapshot" ? `${ticket.ref} submission has no admitted scope snapshot.` : scopeValidation.reason === "tip_mismatch" ? tipMismatchFailure(ticket, scopeValidation, project?.path) : outside.length ? `${ticket.ref} integration refused; submitted range changes paths outside its admitted scope: ${outside.join(", ")}.` : `${ticket.ref} integration refused; submitted range validation failed: ${scopeValidation.reason || "unknown"}.`);
      return {
        ok: false,
        reason: scopeValidation.reason,
        outside,
        ticket,
        scopeValidation,
        message: `${scopeFailure} Preserve this candidate with rework and submit a fresh candidate against the admitted scope, or close it with supersede_submission after an integrated reviewed replacement.`
      };
    }
    if (opts?.requireAssembledWave) {
      const waveGate = assembledWaveForDelivery(slug, ticket);
      if (!waveGate.ok) return Object.assign({ ticket }, waveGate);
    }
    if (opts?.requireDeliveredWave && ticket.submission?.wave?.delivery?.state !== "delivered") {
      return {
        ok: false,
        reason: "assembled_wave_delivery_required",
        ticket,
        message: `${ticket.ref} requires recorded delivery from its passing assembled wave before integration closure.`
      };
    }
    return { ok: true, ticket, scopeValidation };
  }
  function reconciledDeliveryWave(slug, ticket, revision, verification) {
    const baseline = ticket.submission?.baseline || sourceRevisionBaseline(ticket);
    return {
      id: `reconciled-${ticket.ref}-${crypto.randomBytes(6).toString("hex")}`,
      baseline,
      participants: [ticket.ref],
      dependencies: {},
      declaredSurfaces: executionScope(slug, ticket),
      state: "gate_passed",
      gate: { verification, state: "gate_passed" },
      delivery: { state: "delivered", revision, verification }
    };
  }
  function updateSubmissionIntegration(slug, id, patch, submissionPatch) {
    return withTicketLock(slug, id, () => {
      const ticket = getTicket(slug, id);
      if (!ticket || !ticket.submission) return { ok: false, reason: "submission_required", ticket };
      ticket.submission.integration = Object.assign({}, ticket.submission.integration || {}, patch);
      if (submissionPatch) Object.assign(ticket.submission, submissionPatch);
      ticket.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      putTicket(slug, ticket);
      queueEventNotification(slug, ticket, "status", "integration");
      return { ok: true, ticket };
    });
  }
  function timedIntegrationVerification(requirement, options) {
    const started = Date.now();
    const result = runProcessVerification(requirement, options);
    return Object.freeze(Object.assign({}, result, { durationMs: Date.now() - started }));
  }
  function reportVerificationPhase(opts, event) {
    const report = opts?.onVerifyPhase;
    if (typeof report !== "function") return;
    try {
      report(event);
    } catch (_) {
    }
  }
  function phasedIntegrationVerification(phase, opts, requirement, options) {
    reportVerificationPhase(opts, { phase, state: "started", command: requirement?.command || null });
    const verification = timedIntegrationVerification(requirement, options);
    reportVerificationPhase(opts, {
      phase,
      state: "finished",
      command: requirement?.command || null,
      status: verification?.status || null,
      durationMs: verification?.durationMs ?? null
    });
    return verification;
  }
  function withVerificationTimeoutGuidance(slug, message, verify) {
    const guidance = verificationTimeoutGuidance(verify, boardConfig(slug)?.integrationVerifyTimeoutMaxMs);
    if (!guidance) return message;
    return message ? `${message} ${guidance}` : guidance;
  }
  function integrationFailure(slug, ticket, patch) {
    if (patch?.verify?.status === "timeout") patch = Object.assign({}, patch, { message: withVerificationTimeoutGuidance(slug, patch.message, patch.verify) });
    updateSubmissionIntegration(slug, ticket.id, Object.assign({ outcome: "failed", completedAt: (/* @__PURE__ */ new Date()).toISOString() }, patch));
    return Object.assign({ ok: false, ticket: getTicket(slug, ticket.id) }, patch);
  }
  function deliveryRecordFailure(ticket, delivery, error) {
    const detail = error?.message || String(error || "unknown board write error");
    return {
      ok: false,
      reason: "delivery_record_failed",
      ticket,
      delivery,
      message: `Delivered ${delivery.commit} to ${delivery.targetBranch} at ${delivery.resultingHead}; board record failed: ${detail}`
    };
  }
  function integrationTargetCheckoutState(repo) {
    return integrationGit(repo, ["status", "--porcelain=v2", "--untracked-files=all"]).split(/\r?\n/).filter(Boolean);
  }
  function integrationTargetCheckoutPath(entry) {
    if (/^[?!] /.test(entry)) return entry.slice(2);
    const fieldsBeforePath = entry.startsWith("1 ") ? 8 : entry.startsWith("2 ") ? 9 : entry.startsWith("u ") ? 10 : 0;
    return fieldsBeforePath ? entry.split(" ", fieldsBeforePath + 1)[fieldsBeforePath]?.split("	")[0] || entry : entry;
  }
  function integrationTargetDirtyMessage(mode, checkoutState) {
    const paths = checkoutState.slice(0, INTEGRATION_TARGET_DIRTY_PATH_LIMIT).map(integrationTargetCheckoutPath);
    const remaining = checkoutState.length - paths.length;
    return `${mode} refused; integration target has pending checkout state: ${paths.join(", ")}${remaining > 0 ? `, and ${remaining} more` : ""}.`;
  }
  function integrationOperationResidue(repo) {
    return ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].filter((reference) => {
      const operationPath = integrationGit(repo, ["rev-parse", "--git-path", reference]);
      return fs.existsSync(operationPath);
    });
  }
  function restoreCleanIntegrationCheckout(repo, before) {
    integrationGit(repo, ["reset", "--merge", before]);
    const resultingHead = integrationGit(repo, ["rev-parse", "HEAD"]);
    const checkoutState = integrationTargetCheckoutState(repo);
    const operationResidue = integrationOperationResidue(repo);
    if (resultingHead !== before || checkoutState.length || operationResidue.length) {
      throw new Error(`Expected clean checkout at ${before}; HEAD is ${resultingHead}, status has ${checkoutState.length} entries, operation residue: ${operationResidue.join(", ") || "none"}.`);
    }
  }
  function deliveryResultIsReachable(repo, deliveryHead, currentHead) {
    try {
      integrationGit(repo, ["merge-base", "--is-ancestor", deliveryHead, currentHead]);
      return true;
    } catch (error) {
      if (error?.status === 1) return false;
      throw error;
    }
  }
  function rejectedPostMergeRollbackMessage(repo, before, deliveryHead, targetBranch, currentHead) {
    if (deliveryResultIsReachable(repo, deliveryHead, currentHead)) {
      return `Automatic rollback refused: ${targetBranch} STILL CONTAINS the delivered merge ${deliveryHead} at ${currentHead}, so Sidequest will not discard commits after it. Manual recovery: inspect ${targetBranch}, then reset it to the recorded pre-merge head ${before} only when that is safe.`;
    }
    return `Automatic rollback refused: ${targetBranch} no longer contains the delivered merge ${deliveryHead}; it now points at ${currentHead}. Manual recovery: inspect ${targetBranch} and recover it from the recorded pre-merge head ${before}.`;
  }
  function restorePostMergeVerificationCheckout(repo, before, deliveryHead, targetBranch, mode) {
    const currentBranch = integrationGit(repo, ["branch", "--show-current"]);
    const currentHead = integrationGit(repo, ["rev-parse", "HEAD"]);
    const branchHead = integrationGit(repo, ["rev-parse", "--verify", `refs/heads/${targetBranch}^{commit}`]);
    const mergeBase = mode === "merge" ? integrationGit(repo, ["rev-parse", `${deliveryHead}^1`]) : before;
    if (currentBranch !== targetBranch || currentHead !== deliveryHead || branchHead !== deliveryHead || mergeBase !== before) {
      throw new Error(rejectedPostMergeRollbackMessage(repo, before, deliveryHead, targetBranch, currentHead));
    }
    integrationGit(repo, ["reset", "--hard", before]);
    const resultingHead = integrationGit(repo, ["rev-parse", "HEAD"]);
    const checkoutState = integrationTargetCheckoutState(repo);
    const operationResidue = integrationOperationResidue(repo);
    if (resultingHead !== before || checkoutState.length || operationResidue.length) {
      throw new Error(`Expected clean hard-reset checkout at ${before}; HEAD is ${resultingHead}, status has ${checkoutState.length} entries, operation residue: ${operationResidue.join(", ") || "none"}.`);
    }
    return { strategy: "hard-reset-delivery-head", before, deliveryHead, targetBranch };
  }
  function resolveDeliveryCheckout(projectPath, branch) {
    const wanted = `refs/heads/${branch}`;
    let listing;
    try {
      listing = integrationGit(projectPath, ["worktree", "list", "--porcelain"]);
    } catch (_) {
      return projectPath;
    }
    for (const block of listing.split(/\r?\n\r?\n/)) {
      const lines = block.split(/\r?\n/);
      const worktree = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      const checkedOut = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
      if (!worktree || checkedOut !== wanted || lines.includes("bare")) continue;
      if (lines.some((line) => line === "prunable" || line.startsWith("prunable ")) || !fs.existsSync(worktree)) continue;
      try {
        if (fs.realpathSync(worktree) === fs.realpathSync(projectPath)) return projectPath;
      } catch (_) {
        continue;
      }
      return worktree;
    }
    return projectPath;
  }
  function deliveryLockPath(repo) {
    return path.resolve(repo, integrationGit(repo, ["rev-parse", "--git-common-dir"]), "sidequest-delivery.lock");
  }
  function deliveryInProgress(ticket) {
    return {
      ok: false,
      reason: "delivery_in_progress",
      ticket,
      message: `Integration is already delivering another submission into this checkout. Retry ${ticket.ref} after that delivery finishes.`
    };
  }
  function postMergeVerificationFailure(slug, ticket, verify, repo, mode, before, deliveryHead, targetBranch) {
    const verificationMessage = `${ticket.ref} verification returned ${verify.status} after ${mode} delivery: ${verify.command || `verification ${verify.status}`}. Log: ${verify.logPath || "not created"}.${verificationRepinHint(ticket, verify)}`;
    try {
      const rollback = restorePostMergeVerificationCheckout(repo, before, deliveryHead, targetBranch, mode);
      return integrationFailure(slug, ticket, {
        reason: `${verificationOutcome(verify)}_post_merge`,
        before,
        deliveryHead,
        rollback,
        verify,
        message: `${verificationMessage} Sidequest rolled back delivery ${deliveryHead} to the recorded pre-merge head ${before} after verification changed tracked files.`
      });
    } catch (error) {
      return integrationFailure(slug, ticket, {
        reason: `${verificationOutcome(verify)}_post_merge_rollback_failed`,
        before,
        deliveryHead,
        rollback: { strategy: "refused", before, deliveryHead, targetBranch },
        verify,
        message: `${verificationMessage} Rollback failed: ${integrationGitError(error)}`
      });
    }
  }
  function submissionUsesGit(ticket) {
    return !isArtifactSubmission(ticket?.submission) || ticket.submission.projectCapabilities?.git !== false;
  }
  function integrateArtifactSubmission(slug, ticket, opts) {
    const submission = ticket.submission;
    const capabilities = submission.projectCapabilities || {};
    const changedPaths = changedIntegrationPaths("", submission);
    const verify = verifyDeliveredSubmission(slug, ticket, opts);
    if (capabilities.process === false && verify.status !== "attestation") {
      return integrationFailure(slug, ticket, {
        reason: "artifact_attestation_required",
        verify,
        message: `${ticket.ref} requires attestation or review evidence for integration without process capability.`
      });
    }
    if (!verificationAccepted(verify)) {
      return integrationFailure(slug, ticket, {
        reason: `${verificationOutcome(verify)}_delivery`,
        verify,
        message: `${ticket.ref} delivery verification returned ${verify.status}.`
      });
    }
    const delivery = recordTicketWaveDelivery(slug, ticket, submission.sourceRevision, verify);
    if (!delivery.ok) return integrationFailure(slug, ticket, { reason: delivery.reason, verify, message: delivery.message });
    const integratedAt = (/* @__PURE__ */ new Date()).toISOString();
    const integration = {
      mode: "source-revision",
      sourceRevision: submission.sourceRevision,
      changedPaths,
      deliveredFiles: changedPaths,
      verify,
      outcome: "delivered",
      recordedAt: integratedAt,
      deliveredAt: integratedAt,
      verifiedAt: integratedAt
    };
    const recorded = updateSubmissionIntegration(slug, ticket.id, integration);
    return recorded.ok ? { ok: true, ticket: recorded.ticket, integration: recorded.ticket.submission.integration } : recorded;
  }
  function patchIdForCommit(repo, commit) {
    const parent = integrationGit(repo, ["rev-parse", `${commit}^`]);
    return patchIdForDiff(repo, parent, commit);
  }
  function patchIdForDiff(repo, from, commit) {
    const patch = execFileSync("git", ["diff", "--no-ext-diff", "--unified=0", from, commit], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const result = spawnSync("git", ["patch-id", "--stable"], {
      cwd: repo,
      encoding: "utf8",
      input: patch,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    if (result?.status !== 0) throw new Error(String(result?.stderr || result?.error?.message || "could not calculate patch identity"));
    const patchId = String(result.stdout || "").trim().split(/\s+/)[0] || "";
    if (!/^[0-9a-f]{40}$/i.test(patchId)) throw new Error(`could not calculate a content identity for ${commit}`);
    return patchId.toLowerCase();
  }
  function deliveryContainsSubmittedContent(repo, submission, deliveryCommit) {
    const candidate = String(submission.commit || "").toLowerCase();
    try {
      integrationGit(repo, ["merge-base", "--is-ancestor", candidate, deliveryCommit]);
      return { ok: true, evidence: "candidate_ancestor" };
    } catch (error) {
      if (error?.status !== 1) throw error;
    }
    const commonBase = integrationGit(repo, ["merge-base", candidate, deliveryCommit]);
    const deliveredCommits = integrationGit(repo, ["rev-list", "--reverse", `${commonBase}..${deliveryCommit}`]).split(/\r?\n/).filter(Boolean);
    const deliveredPatchIds = new Set(deliveredCommits.map((commit) => patchIdForCommit(repo, commit)));
    const candidateCommits = Array.isArray(submission.commits) && submission.commits.length ? submission.commits : [candidate];
    const missing = candidateCommits.filter((commit) => !deliveredPatchIds.has(patchIdForCommit(repo, String(commit))));
    if (!missing.length) return { ok: true, evidence: "equivalent_patches" };
    if (squashedCandidateContentPreserved(repo, String(candidateCommits[0]), candidate, deliveryCommit)) {
      return { ok: true, evidence: "squashed_candidate_content" };
    }
    return { ok: false, missing };
  }
  function objectAtPath(repo, revision, file) {
    try {
      return integrationGit(repo, ["rev-parse", "--verify", "--quiet", `${revision}:${file}`]).toLowerCase() || null;
    } catch (_) {
      return null;
    }
  }
  function squashedCandidateContentPreserved(repo, firstCommit, candidate, deliveryCommit) {
    const base = resolveCommitOrNull(repo, `${firstCommit}^`);
    if (!base) return false;
    if (!isAncestorCommit(repo, base, deliveryCommit)) return false;
    const paths = integrationGit(repo, ["diff", "--name-only", base, candidate]).split(/\r?\n/).filter(Boolean);
    if (!paths.length) return false;
    return paths.every((file) => objectAtPath(repo, candidate, file) === objectAtPath(repo, deliveryCommit, file));
  }
  function resolveCommitOrNull(repo, revision) {
    try {
      return integrationGit(repo, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]).toLowerCase() || null;
    } catch (_) {
      return null;
    }
  }
  function isAncestorCommit(repo, ancestor, descendant) {
    try {
      integrationGit(repo, ["merge-base", "--is-ancestor", ancestor, descendant]);
      return true;
    } catch (error) {
      if (error?.status === 1) return false;
      throw error;
    }
  }
  const RELEASE_FRAGMENT_DIR = ".release/unreleased/";
  function releaseFragmentOnlyAncestors(repo, captures, submitted) {
    const target = String(submitted || "").trim().toLowerCase();
    if (!repo || !SUBMISSION_COMMIT_RE.test(target)) return [];
    const carried = [];
    const seen = /* @__PURE__ */ new Set();
    for (const capture of captures) {
      if (capture?.candidate?.source !== "git") continue;
      const value = String(capture.candidate.value || "").trim().toLowerCase();
      if (!SUBMISSION_COMMIT_RE.test(value) || value === target || seen.has(value)) continue;
      seen.add(value);
      try {
        if (!isAncestorCommit(repo, value, target)) continue;
        const changed = integrationGit(repo, ["diff", "--name-only", "--no-renames", "-z", value, target]).split("\0").filter(Boolean);
        if (changed.length && changed.every((file) => file.startsWith(RELEASE_FRAGMENT_DIR) && file.length > RELEASE_FRAGMENT_DIR.length)) carried.push(value);
      } catch (_) {
        continue;
      }
    }
    return carried;
  }
  function captureCarryRepo(slug, opts) {
    const worktree = String(opts?.worktree || "").trim();
    if (worktree && path.isAbsolute(worktree) && fs.existsSync(worktree)) return worktree;
    const projectPath = String(readMeta(slug)?.path || "").trim();
    return projectPath && fs.existsSync(projectPath) ? projectPath : null;
  }
  function reviewedCandidateDescendant(repo, ticket, requestedInteraction) {
    const interaction = String(requestedInteraction || "").trim();
    if (!interaction || !SUBMISSION_COMMIT_RE.test(interaction)) return { applicable: false };
    const candidate = String(ticket.submission?.commit || "").toLowerCase();
    const interactionCommit = resolveCommitOrNull(repo, interaction);
    if (!candidate || !interactionCommit || interactionCommit === candidate) return { applicable: false, interactionCommit };
    if (!isAncestorCommit(repo, candidate, interactionCommit)) return { applicable: false, interactionCommit };
    const paths = integrationGit(repo, ["diff", "--name-only", candidate, interactionCommit]).split(/\r?\n/).filter(Boolean);
    if (!paths.length) {
      return {
        applicable: true,
        ok: false,
        reason: "delivery_interaction_required",
        message: `${ticket.ref} reviewed descendant ${interactionCommit} does not change the pinned candidate ${candidate}.`
      };
    }
    const submittedPaths = changedIntegrationPaths(repo, ticket.submission);
    const unrelatedPaths = paths.filter((file) => !isInScope(file, submittedPaths));
    if (unrelatedPaths.length) {
      return {
        applicable: true,
        ok: false,
        reason: "delivery_interaction_outside_candidate",
        unrelatedPaths,
        message: `${ticket.ref} reviewed descendant ${interactionCommit} changes paths outside the submitted candidate: ${unrelatedPaths.join(", ")}. Record that work through its own reviewed delivery.`
      };
    }
    return { applicable: true, ok: true, interaction: { commit: interactionCommit, paths } };
  }
  function deliveryContainsReviewedDescendant(repo, submission, interactionCommit, deliveryCommit) {
    if (isAncestorCommit(repo, interactionCommit, deliveryCommit)) return { ok: true, evidence: "candidate_ancestor" };
    const candidate = String(submission.commit || "").toLowerCase();
    const commonBase = integrationGit(repo, ["merge-base", interactionCommit, deliveryCommit]);
    const deliveredCommits = integrationGit(repo, ["rev-list", "--reverse", `${commonBase}..${deliveryCommit}`]).split(/\r?\n/).filter(Boolean);
    const deliveredPatchIds = new Set(deliveredCommits.map((commit) => patchIdForCommit(repo, commit)));
    const candidateCommits = Array.isArray(submission.commits) && submission.commits.length ? submission.commits.map(String) : [candidate];
    const reviewCommits = integrationGit(repo, ["rev-list", "--reverse", `${candidate}..${interactionCommit}`]).split(/\r?\n/).filter(Boolean);
    const reviewedCommits = [...candidateCommits, ...reviewCommits];
    if (reviewedCommits.every((commit) => deliveredPatchIds.has(patchIdForCommit(repo, commit)))) {
      return { ok: true, evidence: "equivalent_patches" };
    }
    if (deliveredPatchIds.has(patchIdForDiff(repo, commonBase, interactionCommit))) {
      return { ok: true, evidence: "equivalent_patches" };
    }
    return { ok: false, missing: [interactionCommit] };
  }
  function reviewedMergedTreeInteraction(repo, ticket, sourceCommit, resultingHead, requestedInteraction) {
    const interaction = String(requestedInteraction || "").trim();
    if (!interaction) return { ok: true, interaction: null };
    if (!SUBMISSION_COMMIT_RE.test(interaction)) {
      return {
        ok: false,
        reason: "delivery_interaction_required",
        message: `${ticket.ref} reviewed interaction delivery requires a commit hash for deliveryInteractionCommit.`
      };
    }
    const interactionCommit = integrationGit(repo, ["rev-parse", "--verify", `${interaction}^{commit}`]).toLowerCase();
    if (interactionCommit === sourceCommit) {
      return {
        ok: false,
        reason: "delivery_interaction_required",
        message: `${ticket.ref} reviewed interaction delivery requires a commit after source ${sourceCommit}.`
      };
    }
    for (const [commit, label] of [[sourceCommit, "source"], [interactionCommit, "interaction"]]) {
      try {
        integrationGit(repo, ["merge-base", "--is-ancestor", commit, resultingHead]);
      } catch (error) {
        if (error?.status === 1) {
          return {
            ok: false,
            reason: "delivery_interaction_not_reachable",
            message: `${ticket.ref} reviewed interaction delivery requires its ${label} commit ${commit} to be reachable from ${resultingHead}.`
          };
        }
        throw error;
      }
    }
    try {
      integrationGit(repo, ["merge-base", "--is-ancestor", sourceCommit, interactionCommit]);
    } catch (error) {
      if (error?.status === 1) {
        return {
          ok: false,
          reason: "delivery_interaction_not_descendant",
          message: `${ticket.ref} reviewed interaction ${interactionCommit} must descend from delivered source ${sourceCommit}.`
        };
      }
      throw error;
    }
    const interactionPaths = integrationGit(repo, ["diff", "--name-only", sourceCommit, interactionCommit]).split(/\r?\n/).filter(Boolean);
    if (!interactionPaths.length) {
      return {
        ok: false,
        reason: "delivery_interaction_required",
        message: `${ticket.ref} reviewed interaction ${interactionCommit} did not change the delivered source tree.`
      };
    }
    const submittedPaths = changedIntegrationPaths(repo, ticket.submission);
    const unrelatedPaths = interactionPaths.filter((file) => !isInScope(file, submittedPaths));
    if (unrelatedPaths.length) {
      return {
        ok: false,
        reason: "delivery_interaction_outside_candidate",
        unrelatedPaths,
        message: `${ticket.ref} reviewed interaction ${interactionCommit} changes paths outside the submitted candidate: ${unrelatedPaths.join(", ")}. Record that work through its own reviewed delivery.`
      };
    }
    return { ok: true, interaction: { commit: interactionCommit, paths: interactionPaths } };
  }
  function pinnedCandidateMatches(repo, ticket, candidate) {
    try {
      const pinnedCommit = integrationGit(repo, ["rev-parse", "--verify", `${submissionGitRef(ticket)}^{commit}`]).toLowerCase();
      return pinnedCommit === candidate;
    } catch (_) {
      return false;
    }
  }
  function workingTreeContainsSubmittedContent(repo, submission, candidate, extraPaths = []) {
    const missing = [];
    for (const file of Array.from(/* @__PURE__ */ new Set([...changedIntegrationPaths(repo, submission), ...extraPaths]))) {
      let candidateContents;
      try {
        candidateContents = execFileSync("git", ["show", `${candidate}:${file}`], {
          cwd: repo,
          encoding: "buffer",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch (error) {
        if (error?.status !== 128) throw error;
        candidateContents = null;
      }
      const workingPath = path.join(repo, file);
      const workingContents = fs.existsSync(workingPath) ? fs.readFileSync(workingPath) : null;
      if (candidateContents === null ? workingContents !== null : workingContents === null || !candidateContents.equals(workingContents)) {
        missing.push(file);
      }
    }
    return missing.length ? { ok: false, missing } : { ok: true, evidence: "working_tree_matches_candidate" };
  }
  function landedCommitWithContent(repo, submission, contentCommit, head, extraPaths = []) {
    const candidate = String(submission.commit || "").toLowerCase();
    let forkPoint;
    try {
      forkPoint = integrationGit(repo, ["merge-base", candidate, head]).toLowerCase();
    } catch (error) {
      if (error?.status === 1) return null;
      throw error;
    }
    if (!forkPoint) return null;
    const paths = Array.from(/* @__PURE__ */ new Set([...changedIntegrationPaths(repo, submission), ...extraPaths]));
    if (!paths.length || paths.some((file) => /[\r\n]/.test(file))) return null;
    const expected = paths.map((file) => objectAtPath(repo, contentCommit, file));
    if (paths.every((file, index) => objectAtPath(repo, forkPoint, file) === expected[index])) return null;
    const history = integrationGit(repo, ["rev-list", "--first-parent", "--reverse", head, `^${forkPoint}`]).split(/\r?\n/).filter(Boolean);
    if (!history.length) return null;
    const lines = history.flatMap((commit) => paths.map((file) => `${commit}:${file}`));
    const objects = execFileSync("git", ["cat-file", "--batch-check=%(objectname)"], {
      cwd: repo,
      encoding: "utf8",
      input: `${lines.join("\n")}
`,
      timeout: 12e4,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024
    }).split(/\r?\n/).slice(0, lines.length).map((line) => {
      const object = line.trim().toLowerCase();
      return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(object) ? object : null;
    });
    for (let index = 0; index < history.length; index += 1) {
      const offset = index * paths.length;
      if (expected.every((object, pathIndex) => objects[offset + pathIndex] === object)) return history[index].toLowerCase();
    }
    return null;
  }
  function forgeSquashOfCandidate(repo, submission, contentCommit, squashCommit, extraPaths = []) {
    const paths = Array.from(/* @__PURE__ */ new Set([...changedIntegrationPaths(repo, submission), ...extraPaths]));
    if (!paths.length) return null;
    const parent = resolveCommitOrNull(repo, `${squashCommit}^1`);
    if (!parent) return null;
    if (isAncestorCommit(repo, squashCommit, contentCommit)) return null;
    const touched = integrationGit(repo, ["diff", "--name-only", "--no-renames", parent, squashCommit]).split(/\r?\n/).filter(Boolean);
    if (!touched.length || touched.some((file) => !paths.includes(file))) return null;
    let mergedTree;
    try {
      mergedTree = String(integrationGit(repo, ["merge-tree", "--write-tree", "--no-messages", parent, contentCommit]).split(/\r?\n/)[0] || "").trim();
    } catch (error) {
      if (error?.status === 1) return null;
      throw error;
    }
    if (!mergedTree) return null;
    const mergedPaths = [];
    for (const file of paths) {
      const merged = objectAtPath(repo, mergedTree, file);
      if (merged !== objectAtPath(repo, squashCommit, file)) return null;
      if (merged !== objectAtPath(repo, contentCommit, file)) mergedPaths.push(file);
    }
    return { landingCommit: squashCommit.toLowerCase(), parent: parent.toLowerCase(), mergedPaths: mergedPaths.sort() };
  }
  function firstParentSinceFork(repo, submission, head) {
    const candidate = String(submission.commit || "").toLowerCase();
    let forkPoint;
    try {
      forkPoint = integrationGit(repo, ["merge-base", candidate, head]).toLowerCase();
    } catch (error) {
      if (error?.status === 1) return [];
      throw error;
    }
    if (!forkPoint) return [];
    return integrationGit(repo, ["rev-list", "--first-parent", "--reverse", head, `^${forkPoint}`]).split(/\r?\n/).filter(Boolean).map((commit) => commit.toLowerCase());
  }
  function forgeSquashDelivery(repo, submission, contentCommit, deliveryCommit, head, extraPaths = []) {
    if (!firstParentSinceFork(repo, submission, head).includes(deliveryCommit.toLowerCase())) return null;
    return forgeSquashOfCandidate(repo, submission, contentCommit, deliveryCommit, extraPaths);
  }
  function forgeSquashOnHistory(repo, submission, contentCommit, head, extraPaths = []) {
    for (const commit of firstParentSinceFork(repo, submission, head)) {
      const found = forgeSquashOfCandidate(repo, submission, contentCommit, commit, extraPaths);
      if (found) return found;
    }
    return null;
  }
  function workingTreeDeliveryPaths(repo) {
    const tracked = integrationGit(repo, ["diff", "--name-only", "HEAD"]).split(/\r?\n/).filter(Boolean);
    const untracked = integrationGit(repo, ["ls-files", "--others", "--exclude-standard"]).split(/\r?\n/).filter(Boolean);
    return Array.from(/* @__PURE__ */ new Set([...tracked, ...untracked]));
  }
  function workingTreeDeliveryMethod(value) {
    const method = String(value || "").trim();
    return WORKING_TREE_DELIVERY_METHODS.has(method) ? method : null;
  }
  function integrationWorktreeForBranch(repo, branch) {
    let listing;
    try {
      listing = integrationGit(repo, ["worktree", "list", "--porcelain"]);
    } catch (_) {
      return null;
    }
    const targetRef = `refs/heads/${branch}`;
    const live = parseWorktreeList(listing).find((entry) => entry.branch === targetRef && !entry.prunable && !entry.locked);
    return live ? live.worktree : null;
  }
  function targetBranchMergedIntoHead(repo, branch, deliveryCommit, head) {
    const candidates = [deliveryCommit];
    try {
      candidates.push(integrationGit(repo, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]).toLowerCase());
    } catch (_) {
    }
    return candidates.some((commit) => {
      try {
        integrationGit(repo, ["merge-base", "--is-ancestor", commit, head]);
        return true;
      } catch (error) {
        if (error?.status === 1) return false;
        throw error;
      }
    });
  }
  function verifyInScratchWorktree(slug, repo, commit, run) {
    const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "sq-delivery-verify-"));
    try {
      addIntegrationWorktree(repo, ["--detach", "--force", scratch, commit]);
      const config = boardConfig(slug) || {};
      let setupFailure;
      try {
        setupFailure = provisionWorktreeSync(repo, scratch, config, { setupTimeoutMs: normalizeIntegrationVerifyTimeoutMs(config.integrationVerifyTimeoutMs) });
      } catch (error) {
        return { provisioningProblem: `could not provision the verification checkout: ${error?.message || error}.` };
      }
      if (setupFailure) {
        const { command, reason, stderrTail } = setupFailure;
        return { provisioningProblem: `verification checkout setup ${JSON.stringify(command)} ${reason}.${stderrTail ? ` ${stderrTail}` : ""} Fix the configured worktreeSetup and retry.` };
      }
      return run(scratch);
    } finally {
      try {
        integrationGit(repo, ["worktree", "remove", "--force", scratch]);
      } catch (_) {
      }
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch (_) {
      }
      try {
        integrationGit(repo, ["worktree", "prune"]);
      } catch (_) {
      }
    }
  }
  const ATTESTED_DELIVERY_METHOD = "attested";
  const EQUIVALENCE_DIFF_MAX_BUFFER = 64 * 1024 * 1024;
  function normalizeLandingCommits(value) {
    const list = Array.isArray(value) ? value : value == null || value === "" ? [] : [value];
    return Array.from(new Set(list.map((entry) => String(entry || "").trim()).filter(Boolean)));
  }
  function candidateCommitList(submission) {
    const candidate = String(submission.commit || "").toLowerCase();
    return (Array.isArray(submission.commits) && submission.commits.length ? submission.commits : [candidate]).map((commit) => String(commit).toLowerCase());
  }
  function equivalenceDiff(repo, args) {
    return execFileSync("git", ["diff", "--no-ext-diff", "--no-color", "--binary", "--full-index", ...args], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: EQUIVALENCE_DIFF_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"]
    });
  }
  function verbatimPatchId(repo, from, to) {
    const patch = equivalenceDiff(repo, ["--unified=0", from, to]);
    if (!patch.trim()) return null;
    const result = spawnSync("git", ["patch-id", "--verbatim"], {
      cwd: repo,
      encoding: "utf8",
      input: patch,
      windowsHide: true,
      maxBuffer: EQUIVALENCE_DIFF_MAX_BUFFER,
      stdio: ["pipe", "pipe", "pipe"]
    });
    if (result?.status !== 0) throw new Error(String(result?.stderr || result?.error?.message || "could not calculate patch identity"));
    const patchId = String(result.stdout || "").trim().split(/\s+/)[0] || "";
    return /^[0-9a-f]{40}$/i.test(patchId) ? patchId.toLowerCase() : null;
  }
  function commitVerbatimPatchId(repo, commit) {
    return verbatimPatchId(repo, `${commit}^`, commit);
  }
  function landedCommitsTouching(repo, from, head, paths, max = 0) {
    const args = ["rev-list", "--no-merges", ...max > 0 ? [`--max-count=${max}`] : [], `${from}..${head}`, "--", ...paths];
    return integrationGit(repo, args).split(/\r?\n/).filter(Boolean).map((commit) => commit.toLowerCase());
  }
  function landedPathHistory(repo, submission, landedHead) {
    try {
      const candidate = resolveCommitOrNull(repo, String(submission.commit || ""));
      const paths = changedIntegrationPaths(repo, submission);
      if (!candidate || !paths.length) return [];
      const base = integrationGit(repo, ["merge-base", candidate, landedHead]);
      return landedCommitsTouching(repo, base, landedHead, paths, 5);
    } catch (_) {
      return [];
    }
  }
  function equivalentDeliveryHint(landed, where) {
    if (!landed.length) {
      return ` No commit on ${where} since the candidate's fork point touches its changed paths, so nothing shows this work landed; abandon the submission only once that is confirmed.`;
    }
    return ` Commits ${landed.join(", ")} on ${where} touch the candidate's changed paths. If the work landed there by rebase, cherry-pick, or fold, name the commits carrying it as landingCommits: the board accepts them when every candidate patch is on the target (patch_equivalent, found without naming) or the candidate's diff reverse-applies on the newest named commit and not on the oldest one's parent (landed_diff_equivalent). When neither proves it, deliveryMethod "attested" with those landingCommits and a reason records an attested, not verified, delivery. Abandon the submission only when the work never landed.`;
  }
  function groomCloseEquivalenceHint(landed, where) {
    if (!landed.length) return "";
    return ` Commits ${landed.join(", ")} on ${where} touch the candidate's changed paths. If its work already landed there by rebase, cherry-pick, or fold, integrate cannot prove that; close the ticket with groomClose, which accepts proven-equivalent landings through landingCommits, or deliveryMethod "attested" as the last resort.`;
  }
  function newestLandingCommit(repo, landing) {
    return landing.find((commit) => landing.every((other) => other === commit || isAncestorCommit(repo, other, commit))) || null;
  }
  function oldestLandingCommit(repo, landing) {
    return landing.find((commit) => landing.every((other) => other === commit || isAncestorCommit(repo, commit, other))) || null;
  }
  function patchEquivalentLanding(repo, submission, candidate, landedHead, paths) {
    let base;
    try {
      base = integrationGit(repo, ["merge-base", candidate, landedHead]);
    } catch (error) {
      if (error?.status === 1) return null;
      throw error;
    }
    const byPatch = /* @__PURE__ */ new Map();
    for (const commit of landedCommitsTouching(repo, base, landedHead, paths)) {
      const patchId = commitVerbatimPatchId(repo, commit);
      if (patchId && !byPatch.has(patchId)) byPatch.set(patchId, commit);
    }
    const matches = [];
    for (const commit of candidateCommitList(submission)) {
      const patchId = commitVerbatimPatchId(repo, commit);
      if (!patchId) continue;
      const landed = byPatch.get(patchId);
      if (!landed) return null;
      matches.push({ candidate: commit, landed });
    }
    return matches.length ? matches : null;
  }
  function revertedLanding(repo, landing, landedHead, paths) {
    for (const commit of landing) {
      const reversePatchId = verbatimPatchId(repo, commit, `${commit}^`);
      if (!reversePatchId) continue;
      const revert = landedCommitsTouching(repo, commit, landedHead, paths).find((later) => commitVerbatimPatchId(repo, later) === reversePatchId);
      if (revert) return { landing: commit, revert };
    }
    return null;
  }
  function reverseAppliesAt(repo, commit, patch) {
    const indexPath = path.resolve(repo, integrationGit(repo, ["rev-parse", "--git-path", `sidequest-landed-diff-${crypto.randomBytes(6).toString("hex")}.index`]));
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    try {
      execFileSync("git", ["read-tree", commit], { cwd: repo, env, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const result = spawnSync("git", ["apply", "--cached", "--check", "--reverse", "-"], {
        cwd: repo,
        env,
        encoding: "utf8",
        input: patch,
        windowsHide: true,
        maxBuffer: EQUIVALENCE_DIFF_MAX_BUFFER,
        stdio: ["pipe", "pipe", "pipe"]
      });
      return result?.status === 0;
    } finally {
      try {
        fs.rmSync(indexPath, { force: true });
      } catch (_) {
      }
    }
  }
  function newestFirstLandingCommits(repo, landing) {
    return landing.slice().sort((left, right) => {
      if (left === right) return 0;
      if (isAncestorCommit(repo, left, right)) return 1;
      if (isAncestorCommit(repo, right, left)) return -1;
      return 0;
    });
  }
  function landedDiffEquivalent(repo, submission, candidate, landing, paths) {
    const oldest = oldestLandingCommit(repo, landing);
    if (!oldest) return null;
    const base = resolveCommitOrNull(repo, String(submission.base || "")) || resolveCommitOrNull(repo, `${candidateCommitList(submission)[0]}^`);
    if (!base) return null;
    const oldestParent = resolveCommitOrNull(repo, `${oldest}^`);
    const ordered = newestFirstLandingCommits(repo, landing);
    for (const context of [3, 1]) {
      const patch = equivalenceDiff(repo, [`--unified=${context}`, base, candidate, "--", ...paths]);
      if (!patch.trim()) return null;
      const carrier = ordered.find((commit) => reverseAppliesAt(repo, commit, patch));
      if (!carrier) continue;
      if (oldestParent && reverseAppliesAt(repo, oldestParent, patch)) return null;
      return { landingCommit: carrier, context };
    }
    return null;
  }
  function equivalentLandedDelivery(repo, ticket, opts) {
    const submission = ticket.submission;
    const refusal = (reason, message, extra = {}) => ({ refusal: { ok: false, reason, ...extra, message: `${ticket.ref} reconciliation refused: ${message}` } });
    const candidate = resolveCommitOrNull(repo, String(submission.commit || ""));
    const paths = changedIntegrationPaths(repo, submission);
    if (!candidate || !paths.length) return opts.attested ? refusal("delivery_content_missing", "the pinned candidate has no changed paths to attest.") : { ok: false };
    const named = [];
    for (const requested of opts.landingCommits) {
      if (!SUBMISSION_COMMIT_RE.test(requested)) return refusal("landing_commit_invalid", `landingCommits entry ${JSON.stringify(requested)} is not a commit hash.`);
      const resolved = resolveCommitOrNull(repo, requested);
      if (!resolved) return refusal("landing_commit_unknown", `landing commit ${requested} does not exist in ${repo}.`);
      named.push(resolved);
    }
    const landing = named.length ? Array.from(/* @__PURE__ */ new Set([...named, ...opts.reachable ? [opts.deliveryCommit] : []])) : [];
    if (opts.attested && !landing.length) {
      return refusal("landing_commits_required", "an attested delivery must name the landing commits on the target that carry this work as landingCommits.");
    }
    const unreachable = landing.filter((commit) => !isAncestorCommit(repo, commit, opts.landedHead));
    if (unreachable.length) {
      return refusal("landing_commit_not_reachable", `landing commit ${unreachable.join(", ")} is not reachable from ${opts.where}. Only commits on the target's landed history can carry a delivery; a commit present only on this machine is not a landing.`, { landingCommits: unreachable });
    }
    if (named.length || opts.attested) {
      const related = landing.filter((commit) => deliveredCommitPaths(repo, commit).some((file) => paths.includes(file)));
      if (!related.length) {
        return refusal("landing_commits_unrelated", `landing commits ${landing.join(", ")} touch none of the candidate's changed paths (${paths.join(", ")}), so they cannot carry this work.`, { landingCommits: landing });
      }
    }
    const revertRefusal = (reverted2) => refusal("delivery_reverted", `landing commit ${reverted2.landing} was reverted by ${reverted2.revert} on ${opts.where}, so the work is no longer delivered there.`, { landingCommit: reverted2.landing, revertCommit: reverted2.revert });
    const patches = patchEquivalentLanding(repo, submission, candidate, opts.landedHead, paths);
    if (patches) {
      const landed = Array.from(new Set(patches.map((match) => match.landed)));
      const reverted2 = revertedLanding(repo, landed, opts.landedHead, paths);
      if (reverted2) return revertRefusal(reverted2);
      const newest = newestLandingCommit(repo, landed);
      return { ok: true, kind: "patch-equivalent", evidence: "patch_equivalent", landingCommit: newest || landed[0], verifyCommit: newest || opts.landedHead, landingCommits: landed, equivalentPatches: patches };
    }
    if (!landing.length) return { ok: false };
    const reverted = revertedLanding(repo, landing, opts.landedHead, paths);
    if (reverted) return revertRefusal(reverted);
    const diff = landedDiffEquivalent(repo, submission, candidate, landing, paths);
    if (diff) {
      return { ok: true, kind: "landed-diff-equivalent", evidence: "landed_diff_equivalent", landingCommit: diff.landingCommit, verifyCommit: diff.landingCommit, landingCommits: landing, diffContext: diff.context };
    }
    if (opts.attested) {
      const newest = newestLandingCommit(repo, landing);
      return { ok: true, kind: "attested", evidence: "attested", attested: true, landingCommit: newest || landing[0], verifyCommit: newest || opts.landedHead, landingCommits: landing };
    }
    return { ok: false };
  }
  function recordDeliveredSubmission(slug, idOrRef, opts) {
    opts = opts || {};
    const preflight = validateIntegrationSubmission(slug, idOrRef, { deliveryInteractionCommit: opts.deliveryInteractionCommit });
    if (!preflight.ok) return preflight;
    const preflightTicket = preflight.ticket;
    if (opts.skipVerify === true) return { ok: false, reason: "delivery_verify_required", ticket: preflightTicket, message: `${preflightTicket.ref} reconciliation requires a passing merged-tree verification; skipVerify is not allowed.` };
    const ticket = preflightTicket;
    if (!submissionUsesGit(ticket)) return { ok: false, reason: "git_delivery_required", ticket, message: `${ticket.ref} has no Git candidate to reconcile.` };
    const reason = String(opts.reason || "").trim();
    const requestedCommit = String(opts.deliveryCommit || "").trim();
    if (!reason) return { ok: false, reason: "evidence_required", ticket, message: `${ticket.ref} reconciliation requires delivery evidence.` };
    if (!SUBMISSION_COMMIT_RE.test(requestedCommit)) return { ok: false, reason: "delivery_commit_required", ticket, message: `${ticket.ref} reconciliation requires the delivery commit hash.` };
    let repo = String(readMeta(slug)?.path || "").trim();
    const target = opts.target;
    if (!repo || !target?.branch) return { ok: false, reason: "integration_target_unavailable", ticket };
    try {
      let currentBranch = integrationGit(repo, ["branch", "--show-current"]);
      if (currentBranch !== target.branch) {
        const worktreePath = integrationWorktreeForBranch(repo, target.branch);
        if (worktreePath) {
          repo = worktreePath;
          currentBranch = target.branch;
        }
      }
      const deliveryCommit = integrationGit(repo, ["rev-parse", "--verify", `${requestedCommit}^{commit}`]).toLowerCase();
      const resultingHead = integrationGit(repo, ["rev-parse", "HEAD"]).toLowerCase();
      const landedRemote = landedRemoteFromTarget(target);
      const checkoutCarriesTarget = currentBranch === target.branch || targetBranchMergedIntoHead(repo, target.branch, deliveryCommit, resultingHead);
      const checkoutRefusal = { ok: false, reason: "branch_not_checked_out", ticket, message: `${target.branch} must be checked out before recording an external delivery; currently on ${currentBranch || "detached HEAD"}.` };
      if (!checkoutCarriesTarget && !landedRemote) return checkoutRefusal;
      let reachable = true;
      let landedHead = resultingHead;
      let landedTip = null;
      let deliveryRevision;
      if (landedRemote) {
        const proof = proveLandedOnRemote({ repo, remote: landedRemote.remote, branch: landedRemote.branch, commit: deliveryCommit });
        if (!proof.ok) {
          return {
            ok: false,
            reason: "landed_remote_unavailable",
            ticket,
            remote: proof.remote,
            branch: proof.branch,
            message: landedRemoteUnavailableMessage(ticket.ref, proof.remote, proof.branch, proof.detail)
          };
        }
        if (!proof.tip) {
          return {
            ok: false,
            reason: "delivery_not_reachable",
            ticket,
            remote: proof.remote,
            branch: proof.branch,
            message: `${ticket.ref} reconciliation refused: remote ${proof.remote} advertises no refs/heads/${proof.branch}, so delivery commit ${deliveryCommit} cannot be on it. Landedness is decided only by the remote's live advertisement; there is no local fallback.`
          };
        }
        reachable = proof.landed;
        landedTip = proof.tip;
        landedHead = proof.tip;
        deliveryRevision = { source: proof.source, value: proof.tip, observedAt: proof.observedAt };
      } else {
        deliveryRevision = { source: `git:${target.upstream || target.branch}`, value: resultingHead, observedAt: (/* @__PURE__ */ new Date()).toISOString() };
        try {
          integrationGit(repo, ["merge-base", "--is-ancestor", deliveryCommit, resultingHead]);
        } catch (error) {
          if (error?.status === 1) reachable = false;
          else throw error;
        }
      }
      const requestedDeliveryMethod = String(opts.deliveryMethod || "").trim();
      const equivalentLanding = opts.equivalentLanding === true;
      const attestedDelivery = equivalentLanding && requestedDeliveryMethod === ATTESTED_DELIVERY_METHOD;
      const deliveryMethod = attestedDelivery ? null : workingTreeDeliveryMethod(opts.deliveryMethod);
      if (requestedDeliveryMethod && !deliveryMethod && !attestedDelivery) {
        return {
          ok: false,
          reason: "invalid_delivery_method",
          ticket,
          message: `${ticket.ref} reconciliation refused: deliveryMethod must be reset, working-tree, ${equivalentLanding ? "manual, or attested" : "or manual"}.`
        };
      }
      const requestedLandingCommits = normalizeLandingCommits(opts.landingCommits);
      if (requestedLandingCommits.length && !equivalentLanding) {
        return {
          ok: false,
          reason: "landing_commits_unsupported",
          ticket,
          message: `${ticket.ref} reconciliation refused: landingCommits are accepted only by groomClose, which closes a ticket whose work already landed; integrate proves its delivery commit exactly.`
        };
      }
      const landingCommits = equivalentLanding ? requestedLandingCommits : [];
      const landedWhere = landedRemote ? `${landedRemote.remote}/${landedRemote.branch}` : target.branch;
      const equivalenceHint = () => {
        const landed = landedPathHistory(repo, ticket.submission, landedHead);
        return equivalentLanding ? equivalentDeliveryHint(landed, landedWhere) : groomCloseEquivalenceHint(landed, landedWhere);
      };
      const workingTreeDelivery = deliveryMethod !== null && !reachable;
      const equivalenceOnly = equivalentLanding && !reachable && !workingTreeDelivery && (deliveryCommit === resolveCommitOrNull(repo, String(ticket.submission.commit || "")) || pinnedCandidateMatches(repo, ticket, deliveryCommit));
      const notReachableRefusal = () => {
        const where = landedRemote ? `the live ${landedRemote.remote}/${landedRemote.branch} tip ${landedTip} that remote ${landedRemote.remote} advertised just now. Landedness is decided only by that advertisement; local refs, the checkout, and other local branches are not consulted, so a commit present only on this machine is refused` : target.branch;
        return {
          ok: false,
          reason: "delivery_not_reachable",
          ticket,
          ...landedRemote ? { remote: landedRemote.remote, branch: landedRemote.branch, remoteTip: landedTip } : {},
          message: `${ticket.ref} reconciliation refused: delivery commit ${deliveryCommit} is not reachable from ${where}. Record a reset, working-tree, or manual delivery with this pinned candidate and deliveryMethod; its content must be present in the integration working tree, or have landed on the target's first-parent history, exactly or as a clean forge squash of the candidate onto that commit's parent.${equivalenceHint()}`
        };
      };
      if (!reachable && !workingTreeDelivery && !equivalenceOnly) return notReachableRefusal();
      if (workingTreeDelivery && !pinnedCandidateMatches(repo, ticket, deliveryCommit)) {
        return {
          ok: false,
          reason: "delivery_not_pinned",
          ticket,
          message: `${ticket.ref} reconciliation refused: non-reachable delivery must name its immutable ${submissionGitRef(ticket)} candidate, not ${deliveryCommit}.`
        };
      }
      const workingTreeContent = (commit, extraPaths = []) => checkoutCarriesTarget ? workingTreeContainsSubmittedContent(repo, ticket.submission, commit, extraPaths) : { ok: false, missing: Array.from(/* @__PURE__ */ new Set([...changedIntegrationPaths(repo, ticket.submission), ...extraPaths])) };
      let content = equivalenceOnly ? { ok: false, missing: changedIntegrationPaths(repo, ticket.submission) } : workingTreeDelivery && !reachable ? workingTreeContent(deliveryCommit) : deliveryContainsSubmittedContent(repo, ticket.submission, deliveryCommit);
      let descendant = null;
      let landingCommit = null;
      let forgeSquash = null;
      let equivalent = null;
      if (!content.ok && workingTreeDelivery) {
        landingCommit = landedCommitWithContent(repo, ticket.submission, deliveryCommit, landedHead);
        if (landingCommit) content = { ok: true, evidence: "landed_candidate_content" };
      }
      if (!content.ok && !equivalenceOnly) {
        const pinnedCandidate = workingTreeDelivery ? deliveryCommit : resolveCommitOrNull(repo, String(ticket.submission.commit || ""));
        forgeSquash = !pinnedCandidate ? null : workingTreeDelivery ? forgeSquashOnHistory(repo, ticket.submission, pinnedCandidate, landedHead) : forgeSquashDelivery(repo, ticket.submission, pinnedCandidate, deliveryCommit, landedHead);
        if (forgeSquash) {
          if (workingTreeDelivery) landingCommit = forgeSquash.landingCommit;
          content = { ok: true, evidence: "forge_squash_merge" };
        }
      }
      const equivalenceApplies = equivalentLanding && !String(opts.deliveryInteractionCommit || "").trim();
      if (!content.ok && equivalenceApplies) {
        const landed = equivalentLandedDelivery(repo, ticket, {
          landingCommits,
          reachable,
          deliveryCommit,
          landedHead,
          where: landedWhere,
          attested: attestedDelivery
        });
        if (landed.refusal) return Object.assign({ ticket }, landed.refusal);
        if (landed.ok) {
          equivalent = landed;
          landingCommit = landed.verifyCommit;
          content = { ok: true, evidence: landed.evidence };
        }
      }
      if (!content.ok && equivalenceApplies && (landingCommits.length || attestedDelivery)) {
        return {
          ok: false,
          reason: "landed_equivalence_unproven",
          ticket,
          landingCommits,
          message: `${ticket.ref} reconciliation refused: neither ${deliveryCommit} nor landing commits ${landingCommits.join(", ") || "(none)"} prove the candidate's content on ${landedWhere}; its patches are not all on the landed history and its diff is not present in the named landing commits. Name the commits that carried the work, or record deliveryMethod "attested" with them when the work landed in a form the board cannot prove.`
        };
      }
      if (!content.ok && equivalenceOnly) return notReachableRefusal();
      if (!content.ok) {
        const candidate = String(ticket.submission.commit || "").toLowerCase();
        const reviewed = reviewedCandidateDescendant(repo, ticket, opts.deliveryInteractionCommit);
        if (!reviewed.applicable && workingTreeDelivery && !checkoutCarriesTarget) return checkoutRefusal;
        if (!reviewed.applicable) {
          const requested = String(opts.deliveryInteractionCommit || "").trim();
          const hint = requested ? ` deliveryInteractionCommit ${reviewed.interactionCommit || requested} is not a descendant of pinned candidate ${candidate}, so it cannot stand in for the candidate content; name the reviewed commit made on top of ${candidate}.` : ` If the delivery carries a reviewed fix committed on top of the pinned candidate (for example a squash of candidate plus review fix), name that reviewed descendant of ${candidate} as deliveryInteractionCommit; it may change submitted paths only, and the delivery is then checked against its content.${workingTreeDelivery && !equivalenceApplies ? "" : equivalenceHint()}`;
          const missingWhere = workingTreeDelivery ? `neither the integration working tree nor any commit on ${landedWhere} holds pinned candidate ${deliveryCommit}'s content` : `${deliveryCommit} does not preserve the submitted candidate content`;
          return {
            ok: false,
            reason: "delivery_content_missing",
            ticket,
            missingCommits: content.missing,
            message: `${ticket.ref} reconciliation refused: ${missingWhere} for ${content.missing.join(", ")}.${hint}`
          };
        }
        if (!reviewed.ok) {
          const { applicable: _applicable, ...refusal } = reviewed;
          return Object.assign({ ticket }, refusal);
        }
        descendant = reviewed.interaction;
        content = workingTreeDelivery ? workingTreeContent(descendant.commit, descendant.paths) : deliveryContainsReviewedDescendant(repo, ticket.submission, descendant.commit, deliveryCommit);
        if (!content.ok && workingTreeDelivery) {
          landingCommit = landedCommitWithContent(repo, ticket.submission, descendant.commit, landedHead, descendant.paths);
          if (landingCommit) content = { ok: true, evidence: "landed_candidate_content" };
        }
        if (!content.ok && workingTreeDelivery && !checkoutCarriesTarget) return checkoutRefusal;
        if (!content.ok) {
          return {
            ok: false,
            reason: "delivery_content_missing",
            ticket,
            missingCommits: content.missing,
            message: `${ticket.ref} reconciliation refused: ${workingTreeDelivery ? "the integration working tree" : deliveryCommit} does not preserve the content of reviewed descendant ${descendant.commit} of pinned candidate ${candidate} for ${content.missing.join(", ")}.`
          };
        }
      }
      const interaction = workingTreeDelivery || descendant || equivalent ? { ok: true, interaction: null } : reviewedMergedTreeInteraction(repo, ticket, deliveryCommit, landedHead, opts.deliveryInteractionCommit);
      if (!interaction.ok) return Object.assign({ ticket }, interaction);
      const contentFromWorkingTree = workingTreeDelivery && !landingCommit;
      if (contentFromWorkingTree && landedRemote) {
        deliveryRevision = { source: `git-checkout:${target.branch}`, value: resultingHead, observedAt: deliveryRevision.observedAt };
      }
      const verify = contentFromWorkingTree ? verifyDeliveredSubmission(slug, ticket) : verifyInScratchWorktree(slug, repo, landingCommit || deliveryCommit, (cwd) => verifyDeliveredSubmission(slug, ticket, { cwd }));
      if (verify?.provisioningProblem) {
        return {
          ok: false,
          reason: "recorded_delivery_environment_problem",
          ticket,
          message: `${ticket.ref} merged-tree verification for recorded delivery ${deliveryCommit} ${verify.provisioningProblem} No verifier ran, nothing was recorded, and the delivery was not judged; fix board_config worktreeDependencyPaths or worktreeSetup and retry.`
        };
      }
      if (!verificationAccepted(verify)) {
        return integrationFailure(slug, ticket, {
          reason: `${verificationOutcome(verify)}_recorded_delivery`,
          verify,
          message: `${ticket.ref} merged-tree verification returned ${verify.status} for recorded delivery ${deliveryCommit}: ${verify.command || `verification ${verify.status}`}. Log: ${verify.logPath || "not created"}.${verificationRepinHint(ticket, verify)}`
        });
      }
      const deliveredFiles = equivalent ? Array.from(new Set(equivalent.landingCommits.flatMap((commit) => deliveredCommitPaths(repo, commit)))) : landingCommit ? Array.from(/* @__PURE__ */ new Set([...deliveredCommitPaths(repo, landingCommit), ...descendant ? descendant.paths : []])) : workingTreeDelivery ? workingTreeDeliveryPaths(repo) : interaction.interaction || descendant ? Array.from(/* @__PURE__ */ new Set([...deliveredCommitPaths(repo, deliveryCommit), ...(interaction.interaction || descendant).paths])) : deliveredCommitPaths(repo, deliveryCommit);
      const deliveryIdentity = {
        kind: equivalent ? equivalent.kind : descendant ? "reviewed-candidate-descendant" : interaction.interaction ? "reviewed-merged-tree-interaction" : forgeSquash ? "forge-squash" : landingCommit ? "landed-candidate-content" : workingTreeDelivery ? "pinned-working-tree" : "reachable-commit",
        pinnedRef: submissionGitRef(ticket),
        candidate: ticket.submission.commit,
        sourceRevision: deliveryRevision,
        ...interaction.interaction ? { sourceCommit: deliveryCommit, interaction: interaction.interaction } : {},
        ...descendant ? { sourceCommit: deliveryCommit, interaction: descendant } : {},
        ...workingTreeDelivery ? { method: deliveryMethod } : {},
        ...landingCommit ? { landingCommit } : {},
        ...forgeSquash ? { forgeSquash } : {},
        ...equivalent ? {
          evidence: equivalent.evidence,
          landingCommits: equivalent.landingCommits,
          ...equivalent.equivalentPatches ? { equivalentPatches: equivalent.equivalentPatches } : {},
          ...equivalent.diffContext ? { diffContext: equivalent.diffContext } : {},
          ...equivalent.attested ? { method: ATTESTED_DELIVERY_METHOD, attestation: reason } : {}
        } : {}
      };
      const attestedOutcome = Boolean(equivalent?.attested);
      const recordedHead = checkoutCarriesTarget ? resultingHead : landedHead;
      const recorded = updateSubmissionIntegration(slug, ticket.id, {
        mode: interaction.interaction || descendant && (!workingTreeDelivery || landingCommit) ? "recorded-reviewed-interaction" : workingTreeDelivery && !landingCommit ? "recorded-working-tree" : "recorded",
        pinnedRef: submissionGitRef(ticket),
        pinnedCommit: ticket.submission.commit,
        deliveryCommit,
        resultingHead: recordedHead,
        contentCommit: landingCommit || (workingTreeDelivery ? deliveryCommit : recordedHead),
        deliveryRevision,
        deliveryIdentity,
        targetBranch: target.branch,
        targetUpstream: target.upstream,
        ...frozenTargetEvidence(target),
        changedPaths: changedIntegrationPaths(repo, ticket.submission),
        deliveredFiles,
        verify,
        evidence: reason,
        contentEvidence: descendant ? `${content.evidence}:reviewed_candidate_descendant` : interaction.interaction ? `${content.evidence}:reviewed_merged_tree_interaction` : content.evidence,
        ...equivalent ? { landingCommits: equivalent.landingCommits } : {},
        outcome: attestedOutcome ? ATTESTED_DELIVERY_METHOD : "verified",
        recordedAt: (/* @__PURE__ */ new Date()).toISOString(),
        deliveredAt: (/* @__PURE__ */ new Date()).toISOString(),
        ...attestedOutcome ? { attestedAt: (/* @__PURE__ */ new Date()).toISOString(), attestation: reason, verifiedAt: void 0 } : { verifiedAt: (/* @__PURE__ */ new Date()).toISOString() }
      }, { wave: reconciledDeliveryWave(slug, ticket, deliveryRevision, verify) });
      return recorded.ok ? { ok: true, ticket: recorded.ticket, integration: recorded.ticket.submission.integration } : recorded;
    } catch (error) {
      return { ok: false, reason: "delivery_evidence_unavailable", ticket, message: `${ticket.ref} reconciliation refused because delivery evidence could not be inspected: ${integrationGitError(error)}` };
    }
  }
  function frozenTargetEvidence(target) {
    return {
      ...target?.frozenTarget ? { frozenTarget: target.frozenTarget, targetFallback: target.fallback } : {},
      ...target?.unavailable ? { targetUnavailable: target.unavailable } : {}
    };
  }
  function candidateLandedOnTarget(repo, target, commit) {
    const landedRemote = landedRemoteFromTarget(target);
    if (landedRemote) {
      const proof = proveLandedOnRemote({ repo, remote: landedRemote.remote, branch: landedRemote.branch, commit });
      if (!proof.ok) return { unavailable: true, remote: proof.remote, branch: proof.branch, detail: proof.detail };
      return { unavailable: false, landed: proof.landed, head: proof.tip, source: proof.source, observedAt: proof.observedAt };
    }
    const head = resolveCommitOrNull(repo, `refs/heads/${target.branch}`);
    const source = `git:${target.upstream || target.branch}`;
    const observedAt = (/* @__PURE__ */ new Date()).toISOString();
    if (!head) return { unavailable: false, landed: false, head: null, source, observedAt };
    return { unavailable: false, landed: isAncestorCommit(repo, commit, head), head: head.toLowerCase(), source, observedAt };
  }
  function abandonRemoteUnavailableMessage(ref, remote, branch, detail) {
    return `${ref} abandonment refused: remote ${remote} could not be contacted to read the live refs/heads/${branch} tip (${detail}), so whether the candidate landed is unknown. Landedness is decided only by the remote's live advertisement; there is no local fallback, so refs/remotes/${remote}/${branch}, the checkout's HEAD, and local branches are never consulted, and nothing was recorded. Restore network access to ${remote} and abandon the submission again.`;
  }
  function recordAlreadyLandedSubmission(slug, found, target, candidate, reason, repo, landed) {
    const resultingHead = landed?.head || integrationGit(repo, ["rev-parse", `refs/heads/${target.branch}`]).toLowerCase();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const deliveryRevision = {
      source: landed?.source || `git:${target.upstream || target.branch}`,
      value: resultingHead,
      observedAt: landed?.observedAt || now
    };
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      if (!ticket?.submission || !pendingSubmission(ticket)) return { ok: false, reason: "submission_required", ticket };
      if (String(ticket.submission.commit || "").trim().toLowerCase() !== candidate) {
        return { ok: false, reason: "submission_changed", ticket, message: `${ticket.ref} changed candidates while landed delivery evidence was being recorded.` };
      }
      const changedPaths = changedIntegrationPaths(repo, ticket.submission);
      ticket.submission.integration = Object.assign({}, ticket.submission.integration || {}, {
        mode: "already-landed",
        outcome: "delivered",
        pinnedRef: submissionGitRef(ticket),
        pinnedCommit: candidate,
        deliveryCommit: candidate,
        resultingHead,
        contentCommit: candidate,
        deliveryRevision,
        deliveryIdentity: {
          kind: "already-landed-candidate",
          pinnedRef: submissionGitRef(ticket),
          candidate,
          sourceRevision: deliveryRevision
        },
        targetBranch: target.branch,
        targetUpstream: target.upstream,
        ...frozenTargetEvidence(target),
        changedPaths,
        deliveredFiles: changedPaths,
        evidence: reason,
        contentEvidence: "candidate_ancestor",
        recordedAt: now,
        deliveredAt: now
      });
      ticket.submission.integratedAt = now;
      ticket.updatedAt = now;
      putTicket(slug, ticket);
      queueEventNotification(slug, ticket, "status", "integration");
      return { ok: true, ticket, integration: ticket.submission.integration };
    });
  }
  function recordAbandonedSubmission(slug, idOrRef, opts) {
    opts = opts || {};
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    const reason = String(opts.reason || "").trim();
    if (!reason) return { ok: false, reason: "evidence_required", ticket: found, message: `${found.ref} abandonment requires evidence that the candidate never landed.` };
    if (!pendingSubmission(found)) return { ok: false, reason: "submission_required", ticket: found, message: `${found.ref} has no pending submission to abandon.` };
    const target = opts.target;
    const repo = String(readMeta(slug)?.path || "").trim();
    if (!repo || !target?.branch) return { ok: false, reason: "integration_target_unavailable", ticket: found };
    const candidate = String(found.submission?.commit || "").trim();
    let candidateState = "unresolvable";
    let candidateStateSource = null;
    let landedCandidate = null;
    let landed = null;
    let remoteUnavailable = null;
    if (submissionUsesGit(found) && candidate) {
      let resolved = null;
      try {
        resolved = integrationGit(repo, ["rev-parse", "--verify", `${candidate}^{commit}`]).toLowerCase();
      } catch (_) {
        candidateState = "unresolvable";
      }
      if (resolved && target.unavailable) {
        candidateState = "unmeasured";
      } else if (resolved) {
        try {
          const measured = candidateLandedOnTarget(repo, target, resolved);
          if (measured.unavailable) {
            remoteUnavailable = { remote: measured.remote, branch: measured.branch, detail: measured.detail };
          } else {
            landed = measured;
            candidateStateSource = measured.source;
            if (measured.landed && measured.head) landedCandidate = resolved;
            else candidateState = "unreachable";
          }
        } catch (_) {
          candidateState = "unresolvable";
        }
      }
    }
    if (remoteUnavailable) {
      return {
        ok: false,
        reason: "landed_remote_unavailable",
        ticket: found,
        remote: remoteUnavailable.remote,
        branch: remoteUnavailable.branch,
        message: abandonRemoteUnavailableMessage(found.ref, remoteUnavailable.remote, remoteUnavailable.branch, remoteUnavailable.detail)
      };
    }
    if (landedCandidate) {
      try {
        return recordAlreadyLandedSubmission(slug, found, target, landedCandidate, reason, repo, landed);
      } catch (error) {
        return { ok: false, reason: "delivery_evidence_unavailable", ticket: found, message: `${found.ref} landed delivery evidence could not be recorded: ${integrationGitError(error)}` };
      }
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      if (!ticket?.submission) return { ok: false, reason: "submission_required", ticket };
      ticket.submission.integration = Object.assign({}, ticket.submission.integration || {}, {
        mode: "abandoned",
        outcome: "abandoned",
        pinnedRef: submissionGitRef(ticket),
        pinnedCommit: candidate || null,
        candidateState,
        ...candidateStateSource ? { candidateStateSource } : {},
        targetBranch: target.branch,
        targetUpstream: target.upstream,
        ...frozenTargetEvidence(target),
        evidence: reason,
        abandonedAt: now,
        completedAt: now
      });
      ticket.submission.integratedAt = now;
      ticket.updatedAt = now;
      putTicket(slug, ticket);
      queueEventNotification(slug, ticket, "status", "integration");
      return { ok: true, ticket, integration: ticket.submission.integration };
    });
  }
  function integrateSubmission(slug, idOrRef, opts) {
    opts = opts || {};
    const preflight = validateIntegrationSubmission(slug, idOrRef);
    if (!preflight.ok) return preflight;
    const ticket = preflight.ticket;
    if (!submissionUsesGit(ticket)) {
      const assembled = ensureSingletonAssembledWave(slug, idOrRef, opts);
      if (!assembled.ok) return assembled;
      const admitted = validateIntegrationSubmission(slug, idOrRef, { requireAssembledWave: true });
      return admitted.ok ? integrateArtifactSubmission(slug, admitted.ticket, opts) : admitted;
    }
    const channel = deliveryChannelFor(slug);
    if (channel.mode === "pr") return integrateSubmissionPr(slug, [ticket.ref], channel, opts);
    const project = readMeta(slug);
    const repo = project?.path;
    const target = opts.target;
    if (!repo || !target || !target.branch) return { ok: false, reason: "integration_target_unavailable", ticket };
    let lock;
    try {
      lock = deliveryLockPath(repo);
    } catch (error) {
      return { ok: false, reason: "integration_target_unavailable", ticket, message: integrationGitError(error) };
    }
    const lockLease = acquireLock(lock, { wait: false });
    if (!lockLease) return deliveryInProgress(ticket);
    try {
      lockLease.refresh();
      return integrateSubmissionUnlocked(slug, idOrRef, opts);
    } finally {
      lockLease.refresh();
      releaseLock(lock, lockLease);
    }
  }
  function exactAssembledWave(slug, refs) {
    const participantRefs = Array.from(new Set((Array.isArray(refs) ? refs : [refs]).map((ref) => String(ref || "").trim()).filter(Boolean)));
    if (!participantRefs.length) return { ok: false, reason: "wave_participants_required", message: "Delivery requires one or more assembled participant refs." };
    for (const ref of participantRefs) {
      const admission = validateIntegrationSubmission(slug, ref);
      if (!admission.ok) {
        return {
          ok: false,
          reason: String(admission.reason || "submission_required"),
          ...admission.message ? { message: admission.message } : {}
        };
      }
    }
    const tickets = participantRefs.map((ref) => getTicket(slug, ref));
    const wave = tickets[0]?.submission.wave;
    const expectedParticipants = Array.isArray(wave?.participants) ? wave.participants.slice().sort() : [];
    const requestedParticipants = participantRefs.slice().sort();
    if (!wave || wave.gate?.state !== "gate_passed" || expectedParticipants.length !== requestedParticipants.length || expectedParticipants.some((ref, index) => ref !== requestedParticipants[index]) || tickets.some((ticket) => ticket.submission.wave?.id !== wave.id || ticket.submission.wave?.gate?.state !== "gate_passed")) {
      return {
        ok: false,
        reason: "assembled_wave_gate_required",
        tickets,
        message: "Delivery requires the exact participant set from one passing assembled wave."
      };
    }
    return { ok: true, tickets, wave, participantRefs };
  }
  function integrateSubmissionWave(slug, refs, opts) {
    opts = opts || {};
    const assembled = exactAssembledWave(slug, refs);
    if (!assembled.ok) return assembled;
    const firstTicket = assembled.tickets[0];
    if (!firstTicket) return { ok: false, reason: "wave_participants_required", message: "Delivery requires one or more assembled participant refs." };
    if (assembled.tickets.length === 1) return integrateSubmission(slug, firstTicket.ref, opts);
    if (assembled.tickets.some((ticket) => !submissionUsesGit(ticket))) {
      if (assembled.tickets.some(submissionUsesGit)) {
        return { ok: false, reason: "wave_project_kind_mismatch", tickets: assembled.tickets, message: "A wave cannot deliver Git and non-Git candidates through one adapter." };
      }
      const revision = sourceRevisionMetadata(opts.deliveryRevision);
      if (!revision) {
        return { ok: false, reason: "wave_delivery_revision_required", tickets: assembled.tickets, message: `Wave ${assembled.wave.id} delivery requires the immutable resulting source revision.` };
      }
      const verification = opts.deliveryVerification;
      if (!verificationAccepted(verification)) {
        return { ok: false, reason: "wave_delivery_verification_required", tickets: assembled.tickets, message: `Wave ${assembled.wave.id} delivery requires accepted immutable verification evidence for ${revision.source}:${revision.value}.` };
      }
      const delivered = recordSubmissionWaveDelivery(slug, assembled.participantRefs, revision, verification);
      if (!delivered.ok) return delivered;
      const deliveredAt = (/* @__PURE__ */ new Date()).toISOString();
      const integrations = assembled.tickets.map((ticket) => updateSubmissionIntegration(slug, ticket.id, {
        mode: "source-revision",
        outcome: "verified",
        sourceRevision: revision,
        deliveredAt,
        verifiedAt: deliveredAt,
        deliveredFiles: ticket.submission.changedPaths || [],
        verify: verification
      }));
      const failedIntegration = integrations.find((integration) => !integration.ok);
      if (failedIntegration) return failedIntegration;
      return {
        ok: true,
        tickets: integrations.map((integration) => integration.ticket),
        wave: delivered.delivery,
        integration: { mode: "source-revision", sourceRevision: revision, verify: verification, participants: assembled.participantRefs }
      };
    }
    const channel = deliveryChannelFor(slug);
    if (channel.mode === "pr") return integrateSubmissionPr(slug, assembled.participantRefs, channel, opts);
    const project = readMeta(slug);
    const target = opts.target;
    if (!project?.path || !target?.branch) return { ok: false, reason: "integration_target_unavailable", tickets: assembled.tickets };
    const repo = resolveDeliveryCheckout(project.path, target.branch);
    let lock;
    try {
      lock = deliveryLockPath(repo);
    } catch (error) {
      return { ok: false, reason: "integration_target_unavailable", tickets: assembled.tickets, message: integrationGitError(error) };
    }
    const lockLease = acquireLock(lock, { wait: false });
    if (!lockLease) return deliveryInProgress(assembled.tickets[0]);
    try {
      lockLease.refresh();
      const checkoutState = integrationTargetCheckoutState(repo);
      if (checkoutState.length) {
        return {
          ok: false,
          reason: "integration_target_dirty",
          tickets: assembled.tickets,
          checkoutState,
          message: integrationTargetDirtyMessage(normalizeDeliveryMode(opts.mode), checkoutState)
        };
      }
      const mode = normalizeDeliveryMode(opts.mode);
      const currentBranch = integrationGit(repo, ["branch", "--show-current"]);
      if (currentBranch !== target.branch) {
        return { ok: false, reason: "branch_not_checked_out", tickets: assembled.tickets, message: `${target.branch} must be checked out before wave delivery; currently on ${currentBranch || "detached HEAD"}.` };
      }
      const candidates = [];
      for (const ticket of assembled.tickets) {
        const submission = ticket.submission;
        const gitRef = storedSubmissionGitRef(ticket);
        const pinnedCommit = integrationGit(repo, ["rev-parse", "--verify", `${gitRef}^{commit}`]).toLowerCase();
        if (pinnedCommit !== String(submission.commit).toLowerCase()) {
          return { ok: false, reason: "pinned_ref_mismatch", ticket, tickets: assembled.tickets, message: `${gitRef} points to ${pinnedCommit}, not submitted ${submission.commit}.` };
        }
        candidates.push({ ticket, submission, gitRef, pinnedCommit, changedPaths: changedIntegrationPaths(repo, submission) });
      }
      const before = integrationGit(repo, ["rev-parse", "HEAD"]);
      try {
        for (const candidate of candidates) {
          if (candidate.submission.noOp) continue;
          if (mode === "merge") {
            integrationGit(repo, ["merge", "--no-ff", "--no-edit", candidate.pinnedCommit]);
            continue;
          }
          const commits = Array.isArray(candidate.submission.commits) && candidate.submission.commits.length ? candidate.submission.commits : [candidate.submission.commit];
          for (const commit of commits) integrationGit(repo, ["cherry-pick", ...mode === "apply" ? ["--no-commit"] : [], commit]);
        }
      } catch (error) {
        const conflictedPaths = unmergedIntegrationPaths(repo);
        const message = integrationConflictMessage(error, conflictedPaths);
        try {
          restoreCleanIntegrationCheckout(repo, before);
        } catch (rollbackError) {
          return { ok: false, reason: "wave_delivery_rollback_failed", tickets: assembled.tickets, before, conflictedPaths, message: `${message} Rollback failed: ${integrationGitError(rollbackError)}` };
        }
        return { ok: false, reason: "wave_delivery_failed", tickets: assembled.tickets, before, conflictedPaths, message };
      }
      const resultingHead = integrationGit(repo, ["rev-parse", "HEAD"]);
      const verification = verifyDeliveredWave(slug, assembled.tickets, { ...opts, cwd: repo });
      if (!verificationAccepted(verification)) {
        try {
          restoreCleanIntegrationCheckout(repo, before);
        } catch (rollbackError) {
          return { ok: false, reason: `${verificationOutcome(verification)}_wave_delivery_rollback_failed`, tickets: assembled.tickets, before, verify: verification, message: `Wave ${assembled.wave.id} verification failed and rollback failed: ${integrationGitError(rollbackError)}` };
        }
        return { ok: false, reason: `${verificationOutcome(verification)}_wave_delivery`, tickets: assembled.tickets, before, verify: verification, message: withVerificationTimeoutGuidance(slug, `Wave ${assembled.wave.id} delivery verification returned ${verification.status}.`, verification) };
      }
      const delivered = recordSubmissionWaveDelivery(slug, assembled.participantRefs, { source: "git", value: resultingHead, observedAt: (/* @__PURE__ */ new Date()).toISOString() }, verification);
      if (!delivered.ok) return delivered;
      const deliveredAt = (/* @__PURE__ */ new Date()).toISOString();
      const integrations = candidates.map((candidate) => updateSubmissionIntegration(slug, candidate.ticket.id, {
        mode,
        targetBranch: target.branch,
        targetUpstream: target.upstream,
        pinnedRef: candidate.gitRef,
        pinnedCommit: candidate.pinnedCommit,
        changedPaths: candidate.changedPaths,
        outcome: "verified",
        deliveredAt,
        verifiedAt: deliveredAt,
        resultingHead,
        deliveredFiles: candidate.changedPaths,
        dirtyFiles: mode === "apply" ? candidate.changedPaths : [],
        verify: verification
      }));
      const failedIntegration = integrations.find((integration) => !integration.ok);
      if (failedIntegration) return failedIntegration;
      return {
        ok: true,
        tickets: integrations.map((integration) => integration.ticket),
        wave: delivered.delivery,
        integration: {
          mode,
          targetBranch: target.branch,
          targetUpstream: target.upstream,
          resultingHead,
          pinnedCommits: candidates.map((candidate) => candidate.pinnedCommit),
          participants: assembled.participantRefs,
          verify: verification
        }
      };
    } catch (error) {
      return { ok: false, reason: "wave_delivery_error", tickets: assembled.tickets, message: integrationGitError(error) };
    } finally {
      lockLease.refresh();
      releaseLock(lock, lockLease);
    }
  }
  let gitHubPrPort = null;
  function setGitHubPrPort(port) {
    const previous = gitHubPrPort;
    gitHubPrPort = port || null;
    return previous;
  }
  function deliveryChannelFor(slug) {
    try {
      return resolveDeliveryConfig(slug) || { mode: "local" };
    } catch (error) {
      let requested = false;
      try {
        requested = readMeta(slug)?.deliveryChannel?.mode === "pr";
      } catch (_) {
        requested = false;
      }
      return { mode: requested ? "pr" : "local", invalid: error?.message || String(error) };
    }
  }
  function prDeliveryUnavailable(cause, extra = {}) {
    const text = String(cause || "unknown failure").replace(/\s+/g, " ").trim();
    return Object.assign({ ok: false, reason: "pr_delivery_unavailable", cause: text, message: `PR delivery unavailable: ${text}` }, extra);
  }
  function prPortFailureCause(error) {
    if (error instanceof PrDeliveryUnavailableError || typeof error?.cause === "string") return String(error.cause);
    return String(error?.message || error || "gh failed");
  }
  function remoteGit(repo, args) {
    return runRecordedGit(repo, args, args, { ...process.env, GIT_TERMINAL_PROMPT: "0" }, INTEGRATION_GIT_TIMEOUT_MS);
  }
  const PR_RECONCILE_FAILURES = /* @__PURE__ */ new Set(["wave_ci_failed", "wave_pr_closed_unmerged"]);
  const PR_MERGED_STATE = "merged";
  function isWavesPr(pr, waveId) {
    const branch = waveBranchName(waveId);
    return typeof branch === "string" && !!pr && pr.branch === branch;
  }
  function holdsWavePr(ticket) {
    const integration = ticket?.submission?.integration;
    if (!pendingSubmission(ticket) || !integration?.pr) return false;
    if (!isWavesPr(integration.pr, ticket.submission.wave?.id)) return false;
    if (integration.outcome === AWAITING_MERGE_OUTCOME) return true;
    return integration.outcome === "failed" ? PR_RECONCILE_FAILURES.has(integration.reason) : integration.mode === "pr" && (integration.outcome === "delivered" || integration.outcome === "verified");
  }
  function awaitingMergeResult(slug, waveId, participants, pr, message, extra = {}) {
    const current = participants.map((ref) => getTicket(slug, ref));
    return {
      ok: true,
      state: AWAITING_MERGE_OUTCOME,
      existing: true,
      waveId,
      participants,
      pr,
      tickets: current,
      ...current.length === 1 ? { ticket: current[0] } : {},
      ...extra,
      message
    };
  }
  function existingWavePr(slug, refs) {
    const tickets = refs.map((ref) => getTicket(slug, ref)).filter(Boolean);
    const holder = tickets.find(holdsWavePr);
    if (!holder) return null;
    const waveId = String(holder.submission.wave?.id || "");
    const pr = readWavePr(slug, waveId) || { ...holder.submission.integration.pr };
    const participants = waveRecordRefs(holder);
    if (!waveId || !sameRefs(participants, refs.slice().sort())) {
      return {
        ok: false,
        reason: "assembled_wave_delivery_required",
        ticket: holder,
        tickets,
        waveId,
        pr,
        message: `${holder.ref} holds PR #${pr.number} (${pr.url}) for wave ${waveId}; integrate that wave's exact participant set (${participants.join(", ")}).`
      };
    }
    return { ok: true, waveId, participants, pr, holder };
  }
  function writeWaveIntegration(slug, participants, patch, wavePatch) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    return transaction(() => {
      for (const ref of participants) {
        const ticket = getTicket(slug, ref);
        if (!pendingSubmission(ticket)) continue;
        ticket.submission.integration = patch(Object.assign({}, ticket.submission.integration || {}), ticket);
        if (wavePatch && ticket.submission.wave) wavePatch(ticket.submission.wave);
        ticket.updatedAt = now;
        putTicket(slug, ticket);
        queueEventNotification(slug, ticket, "status", "integration");
      }
      return participants.map((ref) => getTicket(slug, ref));
    });
  }
  const RECONCILE_CLEARED_FIELDS = ["reason", "failingChecks", "completedAt", "message", "verify"];
  function withoutReconcileFailure(integration) {
    const next = Object.assign({}, integration);
    for (const key of RECONCILE_CLEARED_FIELDS) delete next[key];
    return next;
  }
  function commitReachableFrom(repo, commit, ref) {
    try {
      integrationGit(repo, ["merge-base", "--is-ancestor", commit, ref]);
      return true;
    } catch (_) {
      return false;
    }
  }
  const FULL_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  async function reconcileWavePr(slug, requested, channel, opts) {
    const repo = String(readMeta(slug)?.path || "");
    const firstTicket = getTicket(slug, requested[0]);
    if (!repo) return { ok: false, reason: "integration_target_unavailable", ticket: firstTicket };
    let lock;
    try {
      lock = deliveryLockPath(repo);
    } catch (error) {
      return { ok: false, reason: "integration_target_unavailable", ticket: firstTicket, message: integrationGitError(error) };
    }
    const lockLease = acquireLock(lock, { wait: false });
    if (!lockLease) return deliveryInProgress(firstTicket);
    try {
      lockLease.refresh();
      return await reconcileWavePrLocked(slug, requested, channel, opts, repo, lockLease);
    } finally {
      lockLease.refresh();
      releaseLock(lock, lockLease);
    }
  }
  async function reconcileWavePrLocked(slug, requested, channel, opts, repo, lockLease) {
    const found = existingWavePr(slug, requested);
    if (!found) {
      return { ok: false, reason: "submission_required", ticket: getTicket(slug, requested[0]), message: `${requested.join(", ")} no longer hold a pending wave PR; a concurrent integrate already reconciled it.` };
    }
    if (!found.ok) return found;
    const { waveId, participants, pr } = found;
    const current = participants.map((ref) => getTicket(slug, ref));
    const scope = Object.assign({ waveId, participants, pr, ticket: current[0] }, current.length === 1 ? {} : { tickets: current });
    if (channel.invalid) return prDeliveryUnavailable(`the board deliveryChannel cannot be resolved: ${channel.invalid}`, scope);
    const remote = String(channel.remote || "");
    const target = String(pr.base || channel.target || "");
    if (!isSafeRefComponent(remote)) return prDeliveryUnavailable(`remote ${JSON.stringify(remote)} is not a safe remote name.`, scope);
    if (!isSafeBranchName(target)) return prDeliveryUnavailable(`target ${JSON.stringify(target)} is not a safe branch name.`, scope);
    const port = opts.prPort || gitHubPrPort || createGhPrPort();
    let status;
    try {
      status = await port.viewPr({ cwd: repo, number: Number(pr.number) });
    } catch (error) {
      return prDeliveryUnavailable(`gh pr view failed for PR #${pr.number}: ${prPortFailureCause(error)}. Wave ${waveId} keeps its recorded PR state; nothing was recorded.`, scope);
    }
    lockLease.refresh();
    if (!status || Number(status.number) !== Number(pr.number)) {
      return prDeliveryUnavailable(`gh pr view for PR #${pr.number} returned ${status ? `PR #${status.number}` : "no PR"}; nothing was recorded.`, scope);
    }
    const observedAt = (/* @__PURE__ */ new Date()).toISOString();
    const failingChecks = Array.isArray(status.failingChecks) ? status.failingChecks.map((name) => String(name)).filter(Boolean) : [];
    const recordedMerge = current.some((ticket) => ticket.submission.integration?.mode === "pr" && ticket.submission.integration?.outcome !== "failed" && ticket.submission.integration?.outcome !== AWAITING_MERGE_OUTCOME);
    if (recordedMerge && status.state !== "MERGED") {
      return prDeliveryUnavailable(`the board recorded the merge of PR #${pr.number}, but GitHub now reports it ${status.state}; nothing was recorded.`, scope);
    }
    if (status.state === "MERGED") {
      return reconcileMergedWavePr(slug, repo, lockLease, { waveId, participants, pr, status, remote, target, observedAt, failingChecks, scope });
    }
    if (status.state === "CLOSED") {
      const closedPr = Object.assign({}, pr, { state: "CLOSED", observedAt });
      const tickets = writeWaveIntegration(slug, participants, (integration) => Object.assign(integration, {
        outcome: "failed",
        reason: "wave_pr_closed_unmerged",
        pr: closedPr,
        completedAt: observedAt
      }));
      return Object.assign({}, scope, {
        ok: false,
        reason: "wave_pr_closed_unmerged",
        pr: closedPr,
        ticket: tickets[0],
        ...tickets.length === 1 ? {} : { tickets },
        message: `PR #${pr.number} (${pr.url}) for wave ${waveId} was closed without merging; nothing was delivered. ${participants.join(", ")} stay pending. To deliver them again, assemble a new wave (integrate with wave, then integrate): it opens a new PR on its own branch, and PR #${pr.number} stays with wave ${waveId}. Rework only a participant whose candidate caused the close; accepted candidates need no rework. Reopening PR #${pr.number} helps only if its branch still holds what should land; integrate then re-reads it.`
      });
    }
    if (status.checks === "failure") {
      const named = failingChecks.length ? failingChecks.join(", ") : "an unnamed check";
      const verification = Object.freeze({
        kind: "suite",
        status: "failed_check",
        evidence: `PR #${pr.number} (${pr.url}) required checks failed: ${named}.`,
        failureIdentities: Object.freeze(failingChecks.slice())
      });
      const gate = recordSubmissionWaveDelivery(slug, participants, { source: "git", value: String(status.headSha || pr.headSha), observedAt }, verification);
      const failedPr = Object.assign({}, pr, { checks: "failure", failingChecks, observedHeadSha: status.headSha, observedAt });
      const tickets = writeWaveIntegration(slug, participants, (integration) => Object.assign(integration, {
        outcome: "failed",
        reason: "wave_ci_failed",
        failingChecks,
        pr: failedPr,
        verify: verification,
        completedAt: observedAt
      }));
      return Object.assign({}, scope, {
        ok: false,
        reason: "wave_ci_failed",
        pr: failedPr,
        failingChecks,
        verify: verification,
        ...gate.delivery ? { wave: gate.delivery } : {},
        ticket: tickets[0],
        ...tickets.length === 1 ? {} : { tickets },
        message: `Wave ${waveId} failed its CI gate on PR #${pr.number} (${pr.url}); failing checks: ${named}. Recorded the gate failure; ${participants.join(", ")} stay pending: rework them with a fixed candidate or close them with supersede_submission after an integrated replacement. If the checks are re-run, integrate re-reads the PR.`
      });
    }
    const failed = current.filter((ticket) => ticket.submission.integration?.outcome !== AWAITING_MERGE_OUTCOME);
    if (failed.length) {
      const { observedHeadSha: _staleHead, ...openPr } = pr;
      writeWaveIntegration(slug, participants, (integration) => Object.assign(withoutReconcileFailure(integration), {
        outcome: AWAITING_MERGE_OUTCOME,
        pr: Object.assign({}, openPr, { state: "OPEN", checks: status.checks, failingChecks: [], observedAt })
      }), (wave) => {
        if (wave.delivery?.state !== "delivered") {
          delete wave.delivery;
          wave.state = wave.gate?.state || wave.state;
        }
      });
      const restored = readWavePr(slug, waveId) || pr;
      return awaitingMergeResult(slug, waveId, participants, restored, `Wave ${waveId} is awaiting merge of PR #${pr.number} (${pr.url}) again; checks are ${status.checks}. No new PR was opened.`, { checks: status.checks });
    }
    return awaitingMergeResult(slug, waveId, participants, pr, `Wave ${waveId} is already awaiting merge of PR #${pr.number} (${pr.url}); checks are ${status.checks}. No new PR was opened.`, { checks: status.checks });
  }
  function reconcileMergedWavePr(slug, repo, lockLease, input) {
    const { waveId, participants, pr, status, remote, target, observedAt, failingChecks, scope } = input;
    const mergeCommit = String(status.mergeCommit || "").trim().toLowerCase();
    if (!FULL_COMMIT_RE.test(mergeCommit)) {
      return prDeliveryUnavailable(`gh reported PR #${pr.number} merged without a usable merge commit (${JSON.stringify(status.mergeCommit)}); nothing was recorded.`, scope);
    }
    const trackingRef = `refs/remotes/${remote}/${target}`;
    try {
      remoteGit(repo, ["remote", "get-url", remote]);
      remoteGit(repo, ["fetch", "--no-tags", remote, `+refs/heads/${target}:${trackingRef}`]);
    } catch (error) {
      return prDeliveryUnavailable(`cannot fetch ${remote}/${target} to confirm the merge of PR #${pr.number}: ${integrationGitError(error)}. Nothing was recorded.`, scope);
    }
    lockLease.refresh();
    if (!commitReachableFrom(repo, mergeCommit, trackingRef)) {
      return Object.assign({}, scope, {
        ok: false,
        reason: "wave_merge_unreachable",
        mergeCommit,
        message: `GitHub reports PR #${pr.number} (${pr.url}) merged as ${mergeCommit}, but that commit is not reachable from ${remote}/${target} after a fetch; nothing was recorded. Confirm where the PR merged, then integrate again.`
      });
    }
    const upstream = `${remote}/${target}`;
    const checksNote = status.checks === "failure" && failingChecks.length ? ` Checks failing at merge (not required by the merge gate): ${failingChecks.join(", ")}.` : "";
    const verification = Object.freeze({
      kind: "suite",
      status: "passed",
      evidence: `PR #${pr.number} (${pr.url}) merged into ${upstream} as ${mergeCommit}; its required checks gated the merge.${checksNote}`
    });
    const delivered = recordSubmissionWaveDelivery(slug, participants, { source: "git", value: mergeCommit, observedAt }, verification);
    if (!delivered.ok) {
      return Object.assign({}, scope, {
        ok: false,
        reason: delivered.reason || "wave_delivery_failed",
        message: `PR #${pr.number} merged as ${mergeCommit}, but wave ${waveId} delivery could not be recorded: ${delivered.message || delivered.reason || delivered.delivery?.state}.`
      });
    }
    const mergedPr = Object.assign({}, pr, {
      state: "MERGED",
      mergeCommit,
      mergedHeadSha: status.headSha,
      checks: status.checks,
      failingChecks,
      observedAt
    });
    const singleton = participants.length === 1;
    const tickets = writeWaveIntegration(slug, participants, (integration, ticket) => Object.assign(withoutReconcileFailure(integration), {
      mode: "pr",
      outcome: singleton ? "delivered" : "verified",
      targetBranch: target,
      targetUpstream: upstream,
      pinnedRef: storedSubmissionGitRef(ticket),
      pinnedCommit: String(ticket.submission.commit || "").toLowerCase(),
      ...Array.isArray(ticket.submission.changedPaths) ? { changedPaths: ticket.submission.changedPaths.slice() } : {},
      deliveredAt: observedAt,
      ...singleton ? {} : { verifiedAt: observedAt },
      resultingHead: mergeCommit,
      deliveryCommit: mergeCommit,
      evidence: pr.url,
      verify: verification,
      pr: mergedPr
    }));
    const pinnedCommits = tickets.map((ticket) => ticket.submission.integration.pinnedCommit);
    return {
      ok: true,
      state: PR_MERGED_STATE,
      waveId,
      participants,
      pr: mergedPr,
      tickets,
      ...singleton ? { ticket: tickets[0] } : {},
      wave: delivered.delivery,
      integration: {
        mode: "pr",
        targetBranch: target,
        targetUpstream: upstream,
        resultingHead: mergeCommit,
        deliveryCommit: mergeCommit,
        evidence: pr.url,
        pr: mergedPr,
        participants,
        pinnedCommits,
        ...singleton ? { pinnedRef: tickets[0].submission.integration.pinnedRef, pinnedCommit: pinnedCommits[0] } : {},
        verify: verification
      },
      message: `PR #${pr.number} (${pr.url}) merged as ${mergeCommit} on ${upstream}; wave ${waveId} is delivered and ${participants.join(", ")} close through integration.`
    };
  }
  function buildPrWave(repo, base, candidates) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "sidequest-wave-"));
    const worktree = path.join(parent, "wave");
    let added = false;
    try {
      addIntegrationWorktree(repo, ["--detach", worktree, base]);
      added = true;
      for (const candidate of candidates) {
        if (candidate.submission.noOp) continue;
        try {
          integrationGit(worktree, ["merge", "--no-ff", "--no-edit", candidate.pinnedCommit]);
        } catch (error) {
          const conflictedPaths = unmergedIntegrationPaths(worktree);
          return { ok: false, conflict: true, candidate, conflictedPaths, message: integrationConflictMessage(error, conflictedPaths) };
        }
      }
      return { ok: true, headSha: integrationGit(worktree, ["rev-parse", "HEAD"]).toLowerCase() };
    } catch (error) {
      return { ok: false, conflict: false, conflictedPaths: [], message: integrationGitError(error) };
    } finally {
      try {
        integrationGit(repo, ["worktree", "remove", "--force", ...added ? [] : ["--force"], worktree]);
      } catch (_) {
      }
      try {
        fs.rmSync(parent, { recursive: true, force: true });
      } catch (_) {
      }
      try {
        integrationGit(repo, ["worktree", "prune"]);
      } catch (_) {
      }
    }
  }
  function withdrawWaveBranch(repo, remote, branch, headSha) {
    try {
      remoteGit(repo, ["push", `--force-with-lease=refs/heads/${branch}:${headSha}`, remote, `:refs/heads/${branch}`]);
      return { withdrawn: true, note: ` The pushed branch ${branch} was deleted from ${remote}.` };
    } catch (error) {
      return { withdrawn: false, note: ` The pushed branch ${branch} is still on ${remote} (delete failed: ${integrationGitError(error)}); delete it before retrying.` };
    }
  }
  function writeWavePrOpening(slug, waveId, opening) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    return transaction(() => {
      const checked = awaitingMergeParticipants(slug, waveId, { number: 0 });
      if (!checked.ok) return checked;
      for (const ticket of checked.tickets) {
        ticket.submission.wave.prOpening = { ...opening };
        ticket.updatedAt = now;
        putTicket(slug, ticket);
      }
      return { ok: true };
    });
  }
  function clearWavePrOpening(slug, waveId) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    transaction(() => {
      for (const ticket of listTickets(slug)) {
        if (ticket?.submission?.wave?.id !== waveId || !ticket.submission.wave.prOpening) continue;
        delete ticket.submission.wave.prOpening;
        ticket.updatedAt = now;
        putTicket(slug, ticket);
      }
    });
  }
  function recordedWavePrOpening(tickets, waveId, branch, remote, base) {
    const openings = tickets.map((ticket) => ticket?.submission?.wave?.prOpening || null);
    const first = openings[0];
    if (!first || first.waveId !== waveId || first.branch !== branch || first.remote !== remote || first.base !== base) return null;
    if (!FULL_COMMIT_RE.test(String(first.headSha || ""))) return null;
    if (first.pr && !(Number.isSafeInteger(Number(first.pr.number)) && Number(first.pr.number) > 0)) return null;
    const key = JSON.stringify(first);
    return openings.every((opening) => opening && JSON.stringify(opening) === key) ? first : null;
  }
  function remoteBranchHead(listing, branch) {
    for (const line of String(listing || "").split("\n")) {
      const [sha, ref] = line.trim().split(/\s+/);
      if (ref === `refs/heads/${branch}`) return String(sha || "").toLowerCase();
    }
    return "";
  }
  async function adoptWavePrOpening(slug, repo, lockLease, port, ctx) {
    const { waveId, opening, scope, requested, channel, opts } = ctx;
    const pr = {
      number: Number(opening.pr.number),
      url: String(opening.pr.url || ""),
      branch: opening.branch,
      headSha: opening.headSha,
      base: opening.base,
      openedAt: String(opening.pr.openedAt || opening.startedAt || (/* @__PURE__ */ new Date()).toISOString())
    };
    const adoptScope = Object.assign({}, scope, { pr: { number: pr.number, url: pr.url } });
    const kept = `The board keeps its record of the interrupted open of wave ${waveId}, so the next integrate tries to adopt PR #${pr.number} again; to start over instead, close that PR and delete ${pr.branch}.`;
    let status;
    try {
      status = await port.viewPr({ cwd: repo, number: pr.number });
    } catch (error) {
      return prDeliveryUnavailable(`gh pr view failed for PR #${pr.number} (${pr.url}), opened by an interrupted integrate of wave ${waveId}: ${prPortFailureCause(error)}. Nothing was recorded. ${kept}`, adoptScope);
    }
    lockLease.refresh();
    const observedHead = String(status?.headSha || "").toLowerCase();
    if (!status || Number(status.number) !== pr.number || observedHead !== pr.headSha) {
      const seen = status ? `PR #${status.number} at head ${observedHead || "unknown"}` : "no PR";
      return prDeliveryUnavailable(`PR #${pr.number} does not match the interrupted open of wave ${waveId}: GitHub reports ${seen}, the board recorded head ${pr.headSha}. Nothing was recorded and the PR was not adopted. Close any PR from ${pr.branch} and delete that branch, then retry.`, adoptScope);
    }
    if (status.state === "OPEN") {
      try {
        await port.enableAutoMerge({ cwd: repo, number: pr.number });
      } catch (error) {
        return prDeliveryUnavailable(`gh pr merge --auto failed re-arming PR #${pr.number} (${pr.url}), opened by an interrupted integrate of wave ${waveId}: ${prPortFailureCause(error)}. Nothing was recorded. ${kept}`, adoptScope);
      }
      lockLease.refresh();
    }
    const marked = markWaveAwaitingMerge(slug, waveId, pr);
    if (!marked.ok) return Object.assign({}, marked, adoptScope);
    const reconciled = await reconcileWavePrLocked(slug, requested, channel, opts, repo, lockLease);
    const note = `Adopted PR #${pr.number} (${pr.url}), opened for wave ${waveId} by an integrate that stopped before recording it${status.state === "OPEN" ? ", and re-armed its auto-merge" : ""}.`;
    return Object.assign({}, reconciled, { adopted: true, message: `${note} ${reconciled.message || reconciled.reason || ""}`.trim() });
  }
  async function integrateSubmissionPr(slug, refs, channel, opts) {
    opts = opts || {};
    const requested = Array.from(new Set(refs.map((ref) => String(ref || "").trim()).filter(Boolean)));
    if (!requested.length) return { ok: false, reason: "wave_participants_required", message: "Delivery requires one or more assembled participant refs." };
    const existing = existingWavePr(slug, requested);
    if (existing) return existing.ok ? reconcileWavePr(slug, requested, channel, opts) : existing;
    const firstTicket = getTicket(slug, requested[0]);
    if (channel.invalid) return prDeliveryUnavailable(`the board deliveryChannel cannot be resolved: ${channel.invalid}`, { ticket: firstTicket });
    const remote = String(channel.remote || "");
    const target = String(channel.target || "");
    if (!isSafeRefComponent(remote)) return prDeliveryUnavailable(`remote ${JSON.stringify(remote)} is not a safe remote name.`, { ticket: firstTicket });
    if (!isSafeBranchName(target)) return prDeliveryUnavailable(`target ${JSON.stringify(target)} is not a safe branch name.`, { ticket: firstTicket });
    let tickets;
    let wave;
    if (requested.length > 1) {
      const assembled = exactAssembledWave(slug, requested);
      if (!assembled.ok) return assembled;
      tickets = assembled.tickets;
      wave = assembled.wave;
    } else {
      const assembled = ensureSingletonAssembledWave(slug, requested[0], opts);
      if (!assembled.ok) return assembled;
      const admitted = validateIntegrationSubmission(slug, requested[0], { requireAssembledWave: true });
      if (!admitted.ok) return admitted;
      tickets = [admitted.ticket];
      wave = admitted.ticket.submission.wave;
    }
    const singleton = tickets.length === 1;
    const branch = waveBranchName(wave?.id);
    const scope = singleton ? { ticket: tickets[0] } : { ticket: tickets[0], tickets };
    if (typeof branch !== "string") return Object.assign({ ok: false, reason: branch.code, message: branch.message }, scope);
    Object.assign(scope, { waveId: wave.id, branch });
    const markable = awaitingMergeParticipants(slug, wave.id, { number: 0 });
    if (!markable.ok) return Object.assign({}, markable, scope);
    const repo = String(readMeta(slug)?.path || "");
    if (!repo) return Object.assign({ ok: false, reason: "integration_target_unavailable" }, scope);
    let lock;
    try {
      lock = deliveryLockPath(repo);
    } catch (error) {
      return Object.assign({ ok: false, reason: "integration_target_unavailable", message: integrationGitError(error) }, scope);
    }
    const lockLease = acquireLock(lock, { wait: false });
    if (!lockLease) return deliveryInProgress(tickets[0]);
    try {
      lockLease.refresh();
      const raced = existingWavePr(slug, requested);
      if (raced) {
        return raced.ok ? awaitingMergeResult(slug, raced.waveId, raced.participants, raced.pr, `Wave ${raced.waveId} is already awaiting merge of PR #${raced.pr.number} (${raced.pr.url}); no new PR was opened.`) : raced;
      }
      const candidates = [];
      for (const ticket of tickets) {
        const submission = ticket.submission;
        const gitRef = storedSubmissionGitRef(ticket);
        let pinnedCommit;
        try {
          pinnedCommit = integrationGit(repo, ["rev-parse", "--verify", `${gitRef}^{commit}`]).toLowerCase();
        } catch (error) {
          return Object.assign({}, scope, { ok: false, reason: "pinned_ref_missing", ticket, message: `${gitRef} is unavailable: ${integrationGitError(error)}` });
        }
        if (pinnedCommit !== String(submission.commit).toLowerCase()) {
          return Object.assign({}, scope, { ok: false, reason: "pinned_ref_mismatch", ticket, message: `${gitRef} points to ${pinnedCommit}, not submitted ${submission.commit}.` });
        }
        candidates.push({ ticket, submission, gitRef, pinnedCommit });
      }
      try {
        remoteGit(repo, ["remote", "get-url", remote]);
      } catch (error) {
        return prDeliveryUnavailable(`remote ${remote} is not configured: ${integrationGitError(error)}`, scope);
      }
      const port = opts.prPort || gitHubPrPort || createGhPrPort();
      const recorded = recordedWavePrOpening(tickets, wave.id, branch, remote, target);
      if (recorded?.pr) {
        return await adoptWavePrOpening(slug, repo, lockLease, port, { waveId: wave.id, opening: recorded, scope, requested, channel, opts });
      }
      let base;
      let resumed = null;
      try {
        remoteGit(repo, ["fetch", "--no-tags", remote, `+refs/heads/${target}:refs/remotes/${remote}/${target}`]);
        lockLease.refresh();
        base = integrationGit(repo, ["rev-parse", "--verify", `refs/remotes/${remote}/${target}^{commit}`]).toLowerCase();
        const branchOnRemote = remoteGit(repo, ["ls-remote", "--heads", remote, `refs/heads/${branch}`]);
        lockLease.refresh();
        if (branchOnRemote) {
          const remoteHead = remoteBranchHead(branchOnRemote, branch);
          if (!recorded || remoteHead !== recorded.headSha) {
            const at = remoteHead ? ` at ${remoteHead}` : "";
            const record2 = recorded ? ` (the interrupted open this board recorded pushed ${recorded.headSha})` : "";
            return prDeliveryUnavailable(`branch ${branch} already exists on ${remote}${at} and no board record holds its PR${record2}; integrate never force-pushes. Close any PR from that branch and delete it, then retry.`, scope);
          }
          resumed = recorded;
        }
      } catch (error) {
        return prDeliveryUnavailable(`cannot read ${remote}/${target}: ${integrationGitError(error)}`, scope);
      }
      let headSha;
      let opening;
      if (resumed) {
        headSha = resumed.headSha;
        opening = resumed;
      } else {
        const built = buildPrWave(repo, base, candidates);
        lockLease.refresh();
        if (!built.ok) {
          if (!built.conflict) {
            return Object.assign({}, scope, {
              ok: false,
              reason: "wave_delivery_error",
              message: `Wave ${wave.id} could not be built in its temporary worktree: ${built.message} Nothing was pushed, no PR was opened, and no ticket changed.`
            });
          }
          if (singleton) {
            return integrationFailure(slug, tickets[0], {
              reason: "merge_failed",
              conflictedPaths: built.conflictedPaths,
              message: `${built.message} If the conflict is resolved and delivered outside this integration attempt, record that exact delivery with integrate deliveryCommit and reason; it still requires the bound review and a passing merged-tree gate.`,
              before: base,
              waveId: wave.id,
              branch
            });
          }
          return Object.assign({}, scope, { ok: false, reason: "wave_delivery_failed", before: base, conflictedPaths: built.conflictedPaths, message: built.message });
        }
        headSha = built.headSha;
        if (headSha === base) {
          return prDeliveryUnavailable(`wave ${wave.id} adds no commits over ${remote}/${target}, so there is nothing to open a PR for. If its candidates already landed, record that delivery with integrate deliveryCommit.`, scope);
        }
        opening = { waveId: wave.id, branch, remote, base: target, headSha, startedAt: (/* @__PURE__ */ new Date()).toISOString() };
        const intent = writeWavePrOpening(slug, wave.id, opening);
        if (!intent.ok) return Object.assign({}, intent, scope);
        try {
          remoteGit(repo, ["push", remote, `${headSha}:refs/heads/${branch}`]);
        } catch (error) {
          return prDeliveryUnavailable(`push of ${branch} to ${remote} failed: ${integrationGitError(error)}`, scope);
        }
        lockLease.refresh();
      }
      const withdraw = () => {
        const withdrawal = withdrawWaveBranch(repo, remote, branch, headSha);
        if (withdrawal.withdrawn) clearWavePrOpening(slug, wave.id);
        return withdrawal;
      };
      const text = wavePullRequestText(repo, tickets);
      let created;
      try {
        created = await port.createPr({ cwd: repo, head: branch, base: target, title: text.title, body: text.body });
      } catch (error) {
        const withdrawal = withdraw();
        return prDeliveryUnavailable(`gh pr create failed: ${prPortFailureCause(error)}.${withdrawal.note}`, scope);
      }
      lockLease.refresh();
      const pr = { number: Number(created?.number), url: String(created?.url || ""), branch, headSha, base: target, openedAt: (/* @__PURE__ */ new Date()).toISOString() };
      const opened = { number: pr.number, url: pr.url };
      const record = validateWavePullRequest(wave.id, pr);
      if ("code" in record) {
        const withdrawal = withdraw();
        return prDeliveryUnavailable(`gh pr create returned an unusable PR (${record.message}).${withdrawal.note}`, Object.assign({}, scope, { pr: opened }));
      }
      const noted = writeWavePrOpening(slug, wave.id, Object.assign({}, opening, { pr: { number: pr.number, url: pr.url, openedAt: pr.openedAt } }));
      if (!noted.ok) {
        const withdrawal = withdraw();
        const orphan = withdrawal.withdrawn ? ` PR #${pr.number} closed with its branch.` : ` PR #${pr.number} (${pr.url}) is open without auto-merge and the board did not record it; close it before retrying.`;
        return Object.assign({}, noted, scope, { pr: opened, message: `${noted.message || noted.reason}${withdrawal.note}${orphan}` });
      }
      try {
        await port.enableAutoMerge({ cwd: repo, number: pr.number });
      } catch (error) {
        const withdrawal = withdraw();
        const orphan = withdrawal.withdrawn ? ` PR #${pr.number} closed with its branch.` : ` PR #${pr.number} (${pr.url}) is open without auto-merge; the board kept its record of this open, so the next integrate adopts the PR and retries auto-merge. To start over instead, close the PR and delete ${branch}.`;
        return prDeliveryUnavailable(`gh pr merge --auto failed for PR #${pr.number}: ${prPortFailureCause(error)}.${withdrawal.note}${orphan}`, Object.assign({}, scope, { pr: opened }));
      }
      lockLease.refresh();
      const marked = markWaveAwaitingMerge(slug, wave.id, pr);
      if (!marked.ok) {
        const withdrawal = withdraw();
        const orphan = withdrawal.withdrawn ? ` PR #${pr.number} closed with its branch.` : ` PR #${pr.number} (${pr.url}) is open with auto-merge enabled and the board did not record it; disable auto-merge or close it before retrying.`;
        return Object.assign({}, marked, scope, { pr: opened, message: `${marked.message || marked.reason}${withdrawal.note}${orphan}` });
      }
      const participants = marked.participants;
      const current = participants.map((ref) => getTicket(slug, ref));
      return {
        ok: true,
        state: AWAITING_MERGE_OUTCOME,
        waveId: wave.id,
        participants,
        pr: marked.pr,
        tickets: current,
        ...singleton ? { ticket: current[0] } : {},
        ...resumed ? { resumed: true } : {},
        message: `${resumed ? `Resumed an interrupted integrate of wave ${wave.id} from its already-pushed branch ${branch}. ` : ""}Opened PR #${pr.number} (${pr.url}) for wave ${wave.id} with auto-merge; ${participants.join(", ")} stay doing until the merge is reconciled by integrate.`
      };
    } finally {
      lockLease.refresh();
      releaseLock(lock, lockLease);
    }
  }
  function integrateSubmissionUnlocked(slug, idOrRef, opts) {
    opts = opts || {};
    const preflight = validateIntegrationSubmission(slug, idOrRef);
    if (!preflight.ok) return preflight;
    let ticket = preflight.ticket;
    const project = readMeta(slug);
    const mode = normalizeDeliveryMode(opts.mode);
    const target = opts.target;
    if (!project?.path || !target || !target.branch) return { ok: false, reason: "integration_target_unavailable", ticket };
    const repo = resolveDeliveryCheckout(project.path, target.branch);
    const verifyOpts = { ...opts, cwd: opts.cwd || repo };
    let checkoutState;
    try {
      checkoutState = integrationTargetCheckoutState(repo);
    } catch (error) {
      return { ok: false, reason: "integration_target_unavailable", ticket, message: integrationGitError(error) };
    }
    if (checkoutState.length) {
      return {
        ok: false,
        reason: "integration_target_dirty",
        ticket,
        checkoutState,
        message: integrationTargetDirtyMessage(mode, checkoutState)
      };
    }
    const assembled = ensureSingletonAssembledWave(slug, idOrRef, opts);
    if (!assembled.ok) return assembled;
    const admitted = validateIntegrationSubmission(slug, idOrRef, { requireAssembledWave: true });
    if (!admitted.ok) return admitted;
    ticket = admitted.ticket;
    const submission = ticket.submission;
    const gitRef = storedSubmissionGitRef(ticket);
    let pinnedCommit;
    let changedPaths;
    let delivered = null;
    try {
      pinnedCommit = integrationGit(repo, ["rev-parse", "--verify", `${gitRef}^{commit}`]).toLowerCase();
      if (pinnedCommit !== String(submission.commit).toLowerCase()) {
        return { ok: false, reason: "pinned_ref_mismatch", ticket, message: `${gitRef} points to ${pinnedCommit}, not submitted ${submission.commit}.` };
      }
      changedPaths = changedIntegrationPaths(repo, submission);
    } catch (error) {
      return { ok: false, reason: "pinned_ref_missing", ticket, message: `${gitRef} is unavailable: ${integrationGitError(error)}` };
    }
    const recorded = updateSubmissionIntegration(slug, ticket.id, {
      mode,
      targetBranch: target.branch,
      targetUpstream: target.upstream,
      pinnedRef: gitRef,
      pinnedCommit,
      changedPaths,
      recordedAt: (/* @__PURE__ */ new Date()).toISOString(),
      outcome: "pending"
    });
    if (!recorded.ok) return recorded;
    try {
      const currentBranch = integrationGit(repo, ["branch", "--show-current"]);
      if (currentBranch !== target.branch) {
        return integrationFailure(slug, ticket, { reason: "branch_not_checked_out", message: `${target.branch} must be checked out before integration; currently on ${currentBranch || "detached HEAD"}.` });
      }
      if ("scopeValidation" in admitted && admitted.scopeValidation?.reconciled) {
        const resultingHead2 = integrationGit(repo, ["rev-parse", "HEAD"]);
        const verify2 = verifyDeliveredSubmission(slug, ticket, verifyOpts);
        const acceptedVerify2 = verificationAccepted(verify2);
        if (!acceptedVerify2) {
          return integrationFailure(slug, ticket, {
            reason: `${verificationOutcome(verify2)}_existing_delivery`,
            verify: verify2,
            message: `${ticket.ref} is already on ${target.branch}, but verification returned ${verify2.status}: ${verify2.command || `verification ${verify2.status}`}. Log: ${verify2.logPath || "not created"}.${verificationRepinHint(ticket, verify2)}`
          });
        }
        delivered = { commit: pinnedCommit, targetBranch: target.branch, resultingHead: resultingHead2 };
        const waveDelivery2 = recordTicketWaveDelivery(slug, ticket, { source: "git", value: resultingHead2, observedAt: (/* @__PURE__ */ new Date()).toISOString() }, verify2);
        if (!waveDelivery2.ok) return integrationFailure(slug, ticket, { reason: waveDelivery2.reason, verify: verify2, message: waveDelivery2.message });
        const result2 = updateSubmissionIntegration(slug, ticket.id, {
          outcome: "delivered",
          deliveredAt: (/* @__PURE__ */ new Date()).toISOString(),
          resultingHead: resultingHead2,
          verify: verify2,
          reconciled: true,
          deliveredFiles: changedPaths,
          ignoredDirtyPaths: []
        });
        return result2.ok ? { ok: true, ticket: result2.ticket, integration: result2.ticket.submission.integration } : deliveryRecordFailure(ticket, delivered, result2);
      }
      const before = integrationGit(repo, ["rev-parse", "HEAD"]);
      const commits = Array.isArray(submission.commits) && submission.commits.length ? submission.commits : [submission.commit];
      if (!submission.noOp && mode === "merge") {
        try {
          integrationGit(repo, ["merge", "--no-ff", "--no-edit", pinnedCommit]);
        } catch (error) {
          const conflictedPaths = unmergedIntegrationPaths(repo);
          const message = integrationConflictMessage(error, conflictedPaths);
          try {
            restoreCleanIntegrationCheckout(repo, before);
          } catch (rollbackError) {
            return integrationFailure(slug, ticket, {
              reason: "merge_failed_rollback_failed",
              conflictedPaths,
              before,
              message: `${message} Rollback failed: ${integrationGitError(rollbackError)}`
            });
          }
          return integrationFailure(slug, ticket, { reason: "merge_failed", conflictedPaths, message: `${message} If the conflict is resolved and delivered outside this integration attempt, record that exact delivery with integrate deliveryCommit and reason; it still requires the bound review and a passing merged-tree gate.`, before });
        }
      } else if (!submission.noOp) {
        for (const commit of commits) {
          try {
            integrationGit(repo, ["cherry-pick", ...mode === "apply" ? ["--no-commit"] : [], commit]);
          } catch (error) {
            const conflictedPaths = unmergedIntegrationPaths(repo);
            const message = integrationConflictMessage(error, conflictedPaths);
            try {
              restoreCleanIntegrationCheckout(repo, before);
            } catch (rollbackError) {
              return integrationFailure(slug, ticket, {
                reason: `${mode}_failed_rollback_failed`,
                failedCommit: commit,
                before,
                conflictedPaths,
                message: `${message} Rollback failed: ${integrationGitError(rollbackError)}`
              });
            }
            return integrationFailure(slug, ticket, {
              reason: `${mode}_failed`,
              failedCommit: commit,
              before,
              conflictedPaths,
              message: `${message} If the conflict is resolved and delivered outside this integration attempt, record that exact delivery with integrate deliveryCommit and reason; it still requires the bound review and a passing merged-tree gate.`
            });
          }
        }
      }
      const resultingHead = integrationGit(repo, ["rev-parse", "HEAD"]);
      const deliveredFiles = mode === "apply" ? Array.from(/* @__PURE__ */ new Set([
        ...integrationGit(repo, ["diff", "--name-only"]).split(/\r?\n/).filter(Boolean),
        ...integrationGit(repo, ["diff", "--cached", "--name-only"]).split(/\r?\n/).filter(Boolean)
      ])) : changedPaths;
      const verify = verifyDeliveredSubmission(slug, ticket, verifyOpts);
      const acceptedVerify = verificationAccepted(verify);
      if (!acceptedVerify) return postMergeVerificationFailure(slug, ticket, verify, repo, mode, before, resultingHead, target.branch);
      delivered = { commit: pinnedCommit, targetBranch: target.branch, resultingHead };
      const waveDelivery = recordTicketWaveDelivery(slug, ticket, { source: "git", value: resultingHead, observedAt: (/* @__PURE__ */ new Date()).toISOString() }, verify);
      if (!waveDelivery.ok) return postMergeVerificationFailure(slug, ticket, verify, repo, mode, before, resultingHead, target.branch);
      const result = updateSubmissionIntegration(slug, ticket.id, {
        outcome: "delivered",
        deliveredAt: (/* @__PURE__ */ new Date()).toISOString(),
        resultingHead,
        verify,
        dirtyFiles: mode === "apply" ? deliveredFiles : [],
        deliveredFiles,
        ignoredDirtyPaths: []
      });
      return result.ok ? { ok: true, ticket: result.ticket, integration: result.ticket.submission.integration } : deliveryRecordFailure(ticket, delivered, result);
    } catch (error) {
      if (delivered) return deliveryRecordFailure(ticket, delivered, error);
      return integrationFailure(slug, ticket, { reason: "integration_error", message: integrationGitError(error) });
    }
  }
  function sharedTreeDescendantPaths(slug, ticket, range, admittedScope) {
    const candidate = Array.isArray(range?.commits) ? range.commits[range.commits.length - 1] : null;
    if (dispatchState(ticket)?.sharedTree !== true || !candidate || !range?.upstreamCommit || !admittedScope.length) {
      return { ok: true, paths: [] };
    }
    let root;
    try {
      root = commitScope.repoRoot(String(readMeta(slug)?.path || ""));
    } catch (error) {
      return { ok: false, message: error?.message || String(error) };
    }
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", candidate, range.upstreamCommit], { cwd: root, encoding: "utf8", windowsHide: true });
    } catch (error) {
      if (error?.status === 1) return { ok: true, paths: [] };
      return { ok: false, message: error?.message || String(error) };
    }
    try {
      const paths = String(execFileSync("git", ["diff", "--name-only", `${candidate}..${range.upstreamCommit}`, "--", ...admittedScope], { cwd: root, encoding: "utf8", windowsHide: true })).split(/\r?\n/).map((file) => file.trim()).filter(Boolean);
      return { ok: true, paths: Array.from(new Set(paths)) };
    } catch (error) {
      return { ok: false, message: error?.message || String(error) };
    }
  }
  function withExpectedCommandDetail(verification) {
    if (verification?.diagnostic?.code !== "executor_verify_mismatch") return verification;
    const expected = String(verification.expectedEvidence ?? "");
    const detail = expected ? ` Expected command: ${JSON.stringify(expected)}.` : ` Expected command: "" -- the pinned requirement carries no command, so no captured evidence can match it. Re-pin this ticket's verify with update({ref, verify}) before resubmitting.`;
    return Object.assign({}, verification, {
      diagnostic: Object.assign({}, verification.diagnostic, {
        message: `${verification.diagnostic.message}${detail}`
      })
    });
  }
  function submissionVerificationResult(ticket, sourceRevision, verify, candidateCommit, by, repo) {
    const requirement = pinnedVerificationRequirement(ticket);
    const captureOptions = () => ({
      ...captureWaiverOptions(ticket, by),
      carriedCandidates: releaseFragmentOnlyAncestors(repo || null, recordedVerificationCaptures(ticket), String(candidateCommit || ""))
    });
    const evidence = String(verify || "").trim();
    if (requirement.kind === "attestation" || sourceRevision != null) {
      const artifact = sourceRevision ? sourceRevision.value : requirement.artifact;
      const error2 = attestationErrors(evidence, artifact)[0];
      const result2 = error2 ? { kind: "attestation", status: "failed_check", evidence: error2, failureIdentities: ["attestation:evidence-contract"] } : { kind: "attestation", status: "attestation", evidence };
      return { result: result2, expectedEvidence: null, ...error2 ? { diagnostic: { code: "invalid_verify", message: error2, retryable: true } } : {} };
    }
    if (requirement.kind === "manual") {
      const error2 = evidence ? null : "manual verification requires evidence from the prepared verifier contract";
      const result2 = error2 ? { kind: "manual", status: "failed_check", evidence: error2, failureIdentities: ["manual:evidence-required"] } : { kind: "manual", status: "manual", evidence, command: requirement.command || null };
      return { result: result2, expectedEvidence: null, ...error2 ? { diagnostic: { code: "invalid_verify", message: error2, retryable: true } } : {} };
    }
    if (requirement.kind === "custom" && requirement.evidenceContract === "legacy project verifier was not recorded" && evidence) {
      const error2 = verifyCommandError(evidence);
      if (error2) {
        return {
          result: { kind: "custom", status: "failed_check", evidence: error2, failureIdentities: ["custom:invalid-fallback"] },
          expectedEvidence: null,
          diagnostic: { code: "invalid_verify", message: error2, retryable: true }
        };
      }
      if (manualVerify(evidence)) return { result: { kind: "custom", status: "manual", evidence }, expectedEvidence: null };
    }
    if (requirement.command && evidence !== requirement.command) {
      return commandVerificationResult(requirement, evidence, recordedVerificationCaptures(ticket), ticket.ref, {
        source: "git",
        value: String(candidateCommit || "").trim().toLowerCase()
      }, String(ticket.dispatchNonce || ""), captureOptions());
    }
    if (requirement.command) {
      const error2 = verifyCommandError(requirement.command);
      if (error2) {
        return {
          result: { kind: requirement.kind, status: "could_not_run", evidence: error2, command: requirement.command, failureIdentities: ["could_not_run:invalid-command"] },
          expectedEvidence: requirement.command,
          diagnostic: { code: "invalid_verify", message: error2, retryable: true }
        };
      }
      return commandVerificationResult(requirement, evidence, recordedVerificationCaptures(ticket), ticket.ref, {
        source: "git",
        value: String(candidateCommit || "").trim().toLowerCase()
      }, String(ticket.dispatchNonce || ""), captureOptions());
    }
    if (requirement.kind === "custom" && requirement.evidenceContract === "legacy project verifier was not recorded" && !evidence) {
      return { result: { kind: "custom", status: "passed", evidence: requirement.evidenceContract }, expectedEvidence: null };
    }
    const error = evidence ? null : `required ${requirement.kind} verification evidence is missing`;
    const result = error ? { kind: requirement.kind, status: "failed_check", evidence: error, failureIdentities: [`${requirement.kind}:evidence-required`] } : { kind: requirement.kind, status: "passed", evidence };
    return { result, expectedEvidence: null, ...error ? { diagnostic: { code: "invalid_verify", message: error, retryable: true } } : {} };
  }
  function submissionAdmissionDecision(slug, ticket, by, opts, sourceRevision, pinnedBaseline, range, verify, changedSurfaces) {
    const adapterFacts = opts.admissionFacts || {};
    const sourceRevisionFacts = sourceRevision && isSourceRevisionAdapterFacts(opts.admissionFacts) ? opts.admissionFacts : null;
    const sourceRevisionResolution = sourceRevisionFacts?.baseline || null;
    const verification = withExpectedCommandDetail(submissionVerificationResult(ticket, sourceRevision, verify, opts.commit, by, captureCarryRepo(slug, opts)));
    const completion = sourceRevision ? { ok: true } : completionTreeCheck(slug, ticket, { explicitNoOp: range?.noOp === true });
    const admitted = adapterFacts.admittedScope || executionScope(slug, ticket);
    const scope = adapterFacts.scope || commitScope.ticketCommitScope(admitted, ticket.files, ticket.ref);
    const descendantPaths = sourceRevision ? { ok: true, paths: [] } : sharedTreeDescendantPaths(slug, ticket, range, scope);
    const staleDescendantPaths = descendantPaths.ok && Array.isArray(descendantPaths.paths) ? descendantPaths.paths : [];
    const submittedSurfaces = sourceRevision ? changedSurfaces : range?.changedPaths || [];
    const inherited = inheritedDirtyPaths(slug, ticket);
    const reportedPaths = submissionUnscopedPaths(opts.unscopedPaths);
    const inheritedPaths = reportedPaths.filter((file) => inherited.has(dirtyPathKey(file)));
    const unsubmittedWorkingPaths = sharedTreeUnsubmittedWorkingPaths(ticket, range, reportedPaths, inherited);
    const excludedWorkingPaths = new Set([...inheritedPaths, ...unsubmittedWorkingPaths].map(dirtyPathKey));
    const gatedPaths = reportedPaths.filter((file) => !excludedWorkingPaths.has(dirtyPathKey(file)));
    const readiness = submissionReadiness({ unscopedPaths: gatedPaths });
    const rejected = rejectionHistory(ticket);
    const rejectedSource = sourceRevision && rejected.find((entry) => sameSourceRevision(entry.sourceRevision, sourceRevision));
    const submittedCommits = range?.commits?.length ? range.commits : [String(opts.commit || "").trim().toLowerCase()];
    const rejectedCommit = !sourceRevision && rejected.map((entry) => String(entry?.commit || "").trim().toLowerCase()).find((candidate) => candidate && submittedCommits.some((submittedCommit) => candidate === submittedCommit || candidate.startsWith(submittedCommit) || submittedCommit.startsWith(candidate)));
    const duplicate = adapterFacts.duplicate || (rejectedSource ? { identity: `${sourceRevision.source}:${sourceRevision.value}`, diagnostic: { code: "rejected_submission_reused", message: `submit: refused ${ticket.ref}; source revision ${sourceRevision.source}:${sourceRevision.value} was previously rejected. Submit a different immutable revision.`, retryable: false } } : rejectedCommit ? { identity: rejectedCommit, diagnostic: { code: "rejected_submission_reused", message: `submit: refused ${ticket.ref}; admitted range contains previously rejected commit ${rejectedCommit}. Create and verify a range without any rejected commit before submitting.`, retryable: false } } : { identity: null });
    const decision = decideSubmissionAdmission({
      ticket,
      authority: {
        authority: { actor: by, operation: "submit" },
        claimOwner: String(ticket.claim?.by || "").trim() || null,
        submittedOwner: String(ticket.submission?.by || "").trim() || null,
        ...ticket.claim || !ticket.claimRelease ? {} : {
          claimReleaseDiagnostic: {
            code: "not_claimed",
            message: autoReleasedClaimMessage(ticket.ref, ticket.claimRelease),
            retryable: true
          }
        },
        terminal: ticket.status === "done",
        allowSubmittedOwner: opts.force === true
      },
      completion: { complete: completion.ok, ...completion.ok ? {} : { diagnostic: { code: completion.reason, message: completion.message, retryable: true } } },
      verification,
      candidate: sourceRevision || { source: "git", value: String(opts.commit || "").trim().toLowerCase(), observedAt: (/* @__PURE__ */ new Date()).toISOString() },
      baseline: sourceRevision ? {
        candidateExists: sourceRevisionResolution?.candidateExists ?? null,
        containsCandidate: sourceRevisionResolution?.containsCandidate ?? null,
        ...sourceRevisionFacts ? {
          candidate: sourceRevisionFacts.candidate,
          dispatchBaseline: sourceRevisionFacts.dispatchBaseline
        } : {}
      } : adapterFacts.baseline || { candidateExists: true, containsCandidate: true },
      sourceBaseline: sourceRevision ? pinnedBaseline : null,
      surfaces: { declared: scope, admitted: scope, changed: submittedSurfaces, pending: adapterFacts.surfaces?.pending || [], ...adapterFacts.surfaces || {} },
      duplicate,
      requirements: [
        ...adapterFacts.requirements || [],
        ...descendantPaths.ok ? staleDescendantPaths.length ? [{
          code: "stale_shared_tree_candidate",
          message: `submit: refused ${ticket.ref}; newer shared-tree commits changed this candidate's admitted paths: ${staleDescendantPaths.join(", ")}. Commit and verify a replacement candidate against the current integration tip before submitting.`,
          retryable: true
        }] : [] : [{
          code: "shared_tree_candidate_history_unavailable",
          message: `submit: could not inspect newer shared-tree commits for ${ticket.ref}: ${descendantPaths.message}. Preserve the candidate and retry after Git history is available.`,
          retryable: true
        }],
        ...readiness.ok ? [] : [{ code: readiness.reason, message: `submit: refused ${ticket.ref}; ${readiness.message} Request scope only for work this ticket owns. Commit only approved scope; never stash, revert, or include foreign paths.`, retryable: true }]
      ]
    });
    return { decision, verification, admittedScope: admitted, inheritedPaths, unsubmittedWorkingPaths, gatedPaths, excludedScopePaths: Array.isArray(adapterFacts.excludedScopePaths) ? adapterFacts.excludedScopePaths : [] };
  }
  function submitTicket(slug, idOrRef, by, opts) {
    opts = opts || {};
    by = String(by || "agent");
    const submissionComment = opts.submissionComment ? prepareComment(opts.submissionComment) : null;
    if (submissionComment && !submissionComment.ok) throw new Error(`submission comment ${submissionComment.reason}`);
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const t = getTicket(slug, found.id);
      if (!t) return { ok: false, reason: "not_found" };
      const reviewLock = candidateReviewLocked(slug, t, "submit");
      if (reviewLock) return reviewLock;
      const retryCheckpoint = t.submissionRetry || null;
      const submissionOptions = hydratedSubmissionOptions(opts, retryCheckpoint);
      const commit = String(submissionOptions.commit || "").trim().toLowerCase();
      const sourceRevision = sourceRevisionMetadata(submissionOptions.sourceRevision);
      if (sourceRevision && commit) {
        throw new Error("submit exactly one of commit or source revision");
      }
      const changedSurfaces = changedSurfacesMetadata(submissionOptions.changedSurfaces);
      const reportedProjectCapabilities = projectCapabilityMetadata(submissionOptions.projectCapabilities);
      const projectCapabilities = sourceRevision ? Object.freeze({ ...reportedProjectCapabilities, git: projectUsesGit(slug) }) : Object.freeze({ ...reportedProjectCapabilities });
      if (!sourceRevision && !SUBMISSION_COMMIT_RE.test(commit)) {
        throw new Error(`invalid commit "${submissionOptions.commit}" — pass the verified commit's hex hash (7-64 chars) or a source revision`);
      }
      if (sourceRevision && !changedSurfaces.length) {
        throw new Error("source revision submissions require changed surfaces");
      }
      if (sourceRevision && projectCapabilities.git) {
        throw new Error("source revision submissions require a project outside Git");
      }
      const gitRef = submissionOptions.gitRef != null && String(submissionOptions.gitRef).trim() ? String(submissionOptions.gitRef).trim().slice(0, SUBMISSION_GITREF_MAX) : null;
      const verify = submissionOptions.verify != null && String(submissionOptions.verify).trim() ? String(submissionOptions.verify).trim().slice(0, EXECUTOR_VERIFY_MAX) : null;
      const worktree = submissionOptions.worktree != null && String(submissionOptions.worktree).trim() ? String(submissionOptions.worktree).trim().slice(0, SUBMISSION_WORKTREE_MAX) : null;
      const range = sourceRevision ? null : submissionRangeMetadata(submissionOptions.range, commit);
      const pinnedBaseline = sourceRevisionBaseline(t);
      const resolvedSourceRevisionFacts = sourceRevision ? isSourceRevisionAdapterFacts(submissionOptions.admissionFacts) ? submissionOptions.admissionFacts : null : submissionOptions.admissionFacts;
      const admissionOptions = sourceRevision ? { ...submissionOptions, admissionFacts: resolvedSourceRevisionFacts } : submissionOptions;
      const admission = submissionAdmissionDecision(slug, t, by, admissionOptions, sourceRevision, pinnedBaseline, range, verify, changedSurfaces);
      if (!admission.decision.ok) {
        const [primary] = admission.decision.diagnostics;
        const decisionForeignWorkingPaths = admission.decision.outsideAdmittedSurfaces;
        const retry = admission.decision.retryable ? submissionRetryCheckpoint(t, {
          at: (/* @__PURE__ */ new Date()).toISOString(),
          by,
          candidate: sourceRevision || { source: "git", value: commit, observedAt: (/* @__PURE__ */ new Date()).toISOString() },
          gitRef,
          worktree,
          verify,
          changedSurfaces: sourceRevision ? changedSurfaces : range?.changedPaths || [],
          range,
          unscopedPaths: submissionOptions.unscopedPaths || [],
          projectCapabilities,
          ...pinnedBaseline ? { baseline: pinnedBaseline } : {},
          admissionFacts: sourceRevision ? null : admissionOptions.admissionFacts || null,
          diagnostics: admission.decision.diagnostics,
          foreignWorkingPaths: decisionForeignWorkingPaths
        }) : null;
        if (retry) putTicket(slug, t);
        const foreignWorkingPaths = retry?.foreignWorkingPaths || decisionForeignWorkingPaths;
        return {
          ok: false,
          reason: primary.code,
          ticket: t,
          message: primary.message,
          failures: admission.decision.diagnostics,
          retryable: admission.decision.retryable,
          ...retry ? { retry } : {},
          ...foreignWorkingPaths.length ? { outside: foreignWorkingPaths, foreignWorkingPaths } : {}
        };
      }
      const pendingRejections = rejectionHistory(t).filter((entry) => entry.preservationState === "pending");
      if (pendingRejections.length) {
        const rejectionRoot = String(readMeta(slug)?.path || "").trim();
        for (const pendingRejection of pendingRejections) {
          const recovered = preserveRejectedSubmission(slug, t, pendingRejection, rejectionRoot);
          if (!recovered.ok) return recovered;
        }
      }
      const rejectedSubmission = rejectionHistory(t).find((entry) => entry && !entry.supersededAt) || null;
      const { admittedScope, verification: submissionVerification, inheritedPaths, unsubmittedWorkingPaths, gatedPaths, excludedScopePaths } = admission;
      const workingPathAdvisory = sharedTreeWorkingPathAdvisory(inheritedPaths, unsubmittedWorkingPaths, excludedScopePaths);
      const submittedAt = (/* @__PURE__ */ new Date()).toISOString();
      let comment = null;
      delete t.submissionRetry;
      if (submissionComment) {
        if (!Array.isArray(t.comments)) t.comments = [];
        comment = createComment(submissionComment, submittedAt);
        t.comments.push(comment);
      }
      t.submission = Object.assign({
        by,
        at: submittedAt,
        ...sourceRevision ? { sourceRevision, changedPaths: changedSurfaces, projectCapabilities } : { commit, gitRef: gitRef || submissionGitRef(t) },
        commentId: comment ? comment.id : null,
        verify,
        verificationResult: submissionVerification.result,
        worktree,
        admittedScope,
        ...pinnedBaseline ? { baseline: pinnedBaseline } : {},
        unscopedPaths: gatedPaths,
        ...rejectedSubmission ? { supersedesRejectedSubmission: rejectedSubmission.commit } : {},
        ...inheritedPaths.length ? { inheritedPaths } : {},
        ...unsubmittedWorkingPaths.length ? { unsubmittedWorkingPaths } : {},
        ...excludedScopePaths.length ? { excludedScopePaths } : {},
        integratedAt: null
      }, range || {});
      if (rejectedSubmission) {
        rejectedSubmission.supersededAt = submittedAt;
        rejectedSubmission.supersededBy = sourceRevision ? { sourceRevision } : { commit, gitRef: t.submission.gitRef };
      }
      const dispatch = dispatchState(t);
      const lifecycle = t.lifecycleAttempt;
      const workingAttempt = lifecycle?.state === "claimed" ? transitionAttempt(lifecycle, "start_work") : lifecycle;
      const verifiedAttempt = workingAttempt?.state === "working" ? transitionAttempt(workingAttempt, "verify") : workingAttempt;
      const submittedAttempt = verifiedAttempt?.state === "verified" ? transitionAttempt(verifiedAttempt, "submit") : verifiedAttempt;
      const lifecycleDiagnostic = submittedAttempt ? attemptDiagnostic(submittedAttempt) : null;
      if (lifecycleDiagnostic) return { ok: false, reason: lifecycleDiagnostic.code, ticket: t, message: lifecycleDiagnostic.message };
      if (submittedAttempt) recordLifecycleAttempt(t, submittedAttempt);
      const previousStatus = t.status;
      t.claim = null;
      setDispatchTerminal(t, "submitted", opts.source || "cli", { failureShape: "unknown" });
      t.dispatchNonce = null;
      t.dispatchExecutor = null;
      t.status = "doing";
      if (t.status !== previousStatus) t.statusTransition = { from: previousStatus, to: t.status, at: submittedAt };
      if (dispatch) stampDispatchEvent(t, opts.source || "cli", submittedAt);
      else {
        t.lastEventType = "status";
        t.lastEventSource = opts.source ? String(opts.source) : "cli";
        t.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      }
      putTicket(slug, t);
      if (opts.sessionId) unregisterClaim(opts.sessionId, slug, t.id);
      queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
      if (comment) queueEventNotification(slug, t, "comment", comment.source, { commentBody: comment.body });
      const advisories = [submissionComment?.advisory, workingPathAdvisory].filter(Boolean);
      return { ok: true, ticket: t, comment, ...advisories.length ? { advisory: advisories.join(" ") } : {} };
    });
  }
  function workingTreeVerification(ticket, candidate) {
    const requirement = pinnedVerificationRequirement(ticket);
    if (!requirement.command) {
      return {
        ok: false,
        reason: "working_tree_verification_capture_required",
        message: `${ticket.ref} working-tree delivery requires a command verifier and a completed verify-capture against the final working-tree state.`
      };
    }
    const verification = commandVerificationResult(requirement, requirement.command, recordedVerificationCaptures(ticket), ticket.ref, candidate, String(ticket.dispatchNonce || ""), captureWaiverOptions(ticket));
    if (!verification.diagnostic) return { ok: true, verification: verification.result };
    return { ok: false, reason: verification.diagnostic.code, message: verification.diagnostic.message, verification: verification.result };
  }
  function normalizedReplacementEvidence(replacements) {
    const entries = Array.isArray(replacements) ? replacements : [];
    const evidence = /* @__PURE__ */ new Map();
    for (const entry of entries) {
      const path2 = String(entry?.path || "").trim().replace(/\\/g, "/");
      const reviewedBy = String(entry?.reviewedBy || "").trim();
      const reason = String(entry?.reason || "").trim();
      if (!path2 || !reviewedBy || !reason) {
        throw new Error("each reviewed replacement requires path, reviewedBy, and reason");
      }
      if (evidence.has(path2)) throw new Error(`duplicate reviewed replacement for ${path2}`);
      evidence.set(path2, { path: path2, reviewedBy, reason });
    }
    return evidence;
  }
  function submissionChangedPaths(repo, submission) {
    if (Array.isArray(submission?.changedPaths) && submission.changedPaths.length) {
      return submission.changedPaths.map((entry) => String(entry).trim().replace(/\\/g, "/")).filter(Boolean);
    }
    return integrationGit(repo, ["diff", "--name-only", submission.base, submission.commit]).split(/\r?\n/).filter(Boolean);
  }
  function pathsWithDifferentContent(repo, sourceCommit, deliveredHead, paths) {
    const divergent = [];
    for (const file of paths) {
      try {
        integrationGit(repo, ["diff", "--quiet", sourceCommit, deliveredHead, "--", file]);
      } catch (error) {
        if (error?.status === 1) divergent.push(file);
        else throw error;
      }
    }
    return divergent;
  }
  function deliveredCommitPaths(repo, deliveredCommit) {
    const facts = integrationGit(repo, ["rev-list", "--parents", "-n", "1", deliveredCommit]).split(/\s+/).filter(Boolean);
    if (!facts.length || facts[0].toLowerCase() !== deliveredCommit) throw new Error("delivery commit facts are unavailable");
    const firstParent = facts[1];
    const args = firstParent ? ["diff", "--name-only", firstParent, deliveredCommit] : ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", deliveredCommit];
    return integrationGit(repo, args).split(/\r?\n/).filter(Boolean);
  }
  function completedRepairDelivery(repo, repair) {
    const delivery = repair.completion?.delivery;
    const commit = String(delivery?.commit || "").trim();
    const resultingHead = String(delivery?.integrationRevision?.value || "").trim();
    if (!SUBMISSION_COMMIT_RE.test(commit) || !SUBMISSION_COMMIT_RE.test(resultingHead) || !recordedReviewPass(repair)) return null;
    try {
      const deliveredCommit = integrationGit(repo, ["rev-parse", "--verify", `${commit}^{commit}`]).toLowerCase();
      const deliveredHead = integrationGit(repo, ["rev-parse", "--verify", `${resultingHead}^{commit}`]).toLowerCase();
      integrationGit(repo, ["merge-base", "--is-ancestor", deliveredCommit, deliveredHead]);
      return {
        commit: deliveredCommit,
        resultingHead: deliveredHead,
        deliveredAt: repair.completion.at || null,
        deliveredFiles: deliveredCommitPaths(repo, deliveredCommit)
      };
    } catch (_) {
      return null;
    }
  }
  function integratedRepairTicket(slug, source, repairRef) {
    const repair = getTicket(slug, repairRef);
    if (!repair) return { ok: false, reason: "repair_not_found", message: `No repair ticket ${repairRef}.` };
    if (repair.id === source.id) return { ok: false, reason: "repair_self_reference", message: `${source.ref} cannot supersede its own submission.` };
    const integration = repair.submission?.integration;
    if (repair.status === "done" && repair.submission?.integratedAt && integration?.resultingHead && ["delivered", "verified"].includes(integration.outcome)) {
      return { ok: true, repair, integration };
    }
    const repo = readMeta(slug)?.path;
    const delivery = repo && repair.status === "done" ? completedRepairDelivery(repo, repair) : null;
    if (delivery) return { ok: true, repair, integration: Object.assign({ outcome: "delivered" }, delivery) };
    return {
      ok: false,
      reason: "repair_not_integrated",
      message: `${repair.ref} must be done with a reviewed recorded delivery before it can supersede ${source.ref}. Integrate and close ${repair.ref} first.`
    };
  }
  function closeSubmissionAsSuperseded(slug, idOrRef, opts) {
    opts = opts || {};
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    const by = String(opts.by || "").trim();
    const repairRef = String(opts.supersededBy || "").trim();
    const reason = String(opts.reason || "").trim();
    if (!by) return { ok: false, reason: "identity_required", message: "Submission supersession requires a control-plane identity." };
    if (!repairRef) return { ok: false, reason: "repair_required", message: `${found.ref} needs supersededBy: the later integrated repair ticket ref.` };
    if (!reason) return { ok: false, reason: "evidence_required", message: `${found.ref} needs a concise evidence record explaining why the repair range replaces this submission.` };
    let replacements;
    try {
      replacements = normalizedReplacementEvidence(opts.reviewedReplacements);
    } catch (error) {
      return { ok: false, reason: "invalid_replacements", message: String(error?.message || error) };
    }
    return withTicketLock(slug, found.id, () => {
      const source = getTicket(slug, found.id);
      if (!source) return { ok: false, reason: "not_found" };
      const existing = source.submission?.supersededBy;
      if (existing && source.status === "done") {
        if (String(existing.ref || "").toUpperCase() === repairRef.toUpperCase()) return { ok: true, idempotent: true, ticket: source, supersededBy: existing };
        return { ok: false, reason: "already_superseded", ticket: source, message: `${source.ref} was already superseded by ${existing.ref}.` };
      }
      if (!pendingSubmission(source)) {
        return { ok: false, reason: "submission_required", ticket: source, message: `${source.ref} has no pending submission to supersede.` };
      }
      const candidateReview = candidateReviewRelation(slug, source);
      if (candidateReview && reviewRelationOutcome(candidateReview) !== "rejected") {
        return candidateReviewLocked(slug, source, "supersede");
      }
      const repaired = integratedRepairTicket(slug, source, repairRef);
      if (!repaired.ok) return Object.assign({ ticket: source }, repaired);
      const repo = readMeta(slug)?.path;
      if (!repo) return { ok: false, reason: "project_unavailable", ticket: source };
      let changedPaths;
      const contentCommit = String(repaired.integration.contentCommit || repaired.integration.resultingHead || "").trim();
      try {
        integrationGit(repo, ["rev-parse", "--verify", `${source.submission.commit}^{commit}`]);
        integrationGit(repo, ["rev-parse", "--verify", `${contentCommit}^{commit}`]);
        changedPaths = submissionChangedPaths(repo, source.submission);
      } catch (error) {
        return {
          ok: false,
          reason: "lineage_unavailable",
          ticket: source,
          message: `${source.ref} supersession refused because its submitted range or ${repaired.repair.ref}'s delivered head cannot be inspected: ${integrationGitError(error)}`
        };
      }
      const deliveredFiles = Array.isArray(repaired.integration.deliveredFiles) ? repaired.integration.deliveredFiles.map((entry) => String(entry).trim().replace(/\\/g, "/")).filter(Boolean) : [];
      const delivered = new Set(deliveredFiles);
      const missingPaths = changedPaths.filter((file) => !delivered.has(file));
      const unreviewedMissingPaths = missingPaths.filter((file) => !replacements.has(file));
      if (unreviewedMissingPaths.length) {
        return {
          ok: false,
          reason: "lineage_paths_missing",
          ticket: source,
          missingPaths: unreviewedMissingPaths,
          message: `${source.ref} supersession refused: ${repaired.repair.ref}'s recorded delivery omits submitted paths without reviewed retirement evidence: ${unreviewedMissingPaths.join(", ")}. Supply reviewedReplacements entries with path, reviewedBy, and reason for every intentionally retired path, or integrate a repair that delivers the full path lineage.`
        };
      }
      let divergentPaths;
      try {
        divergentPaths = pathsWithDifferentContent(repo, source.submission.commit, contentCommit, changedPaths);
      } catch (error) {
        return {
          ok: false,
          reason: "lineage_unavailable",
          ticket: source,
          message: `${source.ref} supersession refused while comparing delivered content: ${integrationGitError(error)}`
        };
      }
      const unreviewed = divergentPaths.filter((file) => !replacements.has(file));
      if (unreviewed.length) {
        return {
          ok: false,
          reason: "lineage_content_diverged",
          ticket: source,
          divergentPaths: unreviewed,
          message: `${source.ref} supersession refused: delivered content differs for ${unreviewed.join(", ")}. Supply reviewedReplacements entries with path, reviewedBy, and reason for every intentional replacement.`
        };
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const reviewedReplacementPaths = new Set(missingPaths.concat(divergentPaths));
      const reviewedReplacements = changedPaths.filter((file) => reviewedReplacementPaths.has(file)).map((file) => replacements.get(file));
      const supersededBy = {
        ref: repaired.repair.ref,
        commit: repaired.repair.submission?.commit || repaired.integration.commit,
        resultingHead: repaired.integration.resultingHead,
        deliveredAt: repaired.integration.deliveredAt || repaired.repair.submission?.integratedAt,
        closedAt: now,
        changedPaths,
        reviewedReplacements,
        reason
      };
      const commentPreparation = prepareComment({ by, body: reason, kind: "comment", source: opts.source || "control-plane-supersession" });
      if (!commentPreparation.ok) throw new Error(`supersession comment ${commentPreparation.reason}`);
      const comment = createComment(commentPreparation, now);
      if (!Array.isArray(source.comments)) source.comments = [];
      source.comments.push(comment);
      source.claim = null;
      source.submission = Object.assign({}, source.submission, {
        integratedAt: now,
        supersededBy,
        integration: Object.assign({}, source.submission.integration || {}, { outcome: "superseded", supersededAt: now, supersededBy })
      });
      const previousStatus = source.status;
      source.status = "done";
      source.statusTransition = { from: previousStatus, to: "done", at: now };
      source.completion = {
        key: [source.id, now, by, "done"].join(":"),
        by,
        state: "done",
        claimAt: null,
        at: now,
        commentId: comment.id,
        authority: "control-plane",
        purpose: "submission-supersession",
        supersededBy
      };
      setDispatchTerminal(source, "done", opts.source || "control-plane-supersession", { failureShape: "superseded_submission" });
      source.dispatchNonce = null;
      source.dispatchExecutor = null;
      stampDispatchEvent(source, opts.source || "control-plane-supersession", now);
      putTicket(slug, source);
      queueEventNotification(slug, source, source.lastEventType, source.lastEventSource);
      queueEventNotification(slug, source, "comment", comment.source, { commentBody: comment.body });
      return { ok: true, ticket: source, supersededBy, comment };
    });
  }
  function rejectionLengthFailure(operation, review, reason) {
    const over = review.length > REJECTION_REVIEW_MAX ? { field: "review", length: review.length, max: REJECTION_REVIEW_MAX } : reason.length > REJECTION_REASON_MAX ? { field: "reason", length: reason.length, max: REJECTION_REASON_MAX } : null;
    if (!over) return null;
    return `${operation}: ${over.field} is ${over.length} characters, over its ${over.max}-character limit (review max ${REJECTION_REVIEW_MAX}, reason max ${REJECTION_REASON_MAX}). Post the long evidence as a ticket comment and pass a short ${over.field} that names that comment's id.`;
  }
  const CANDIDATE_OWNER_OPERATIONS = {
    rework: { verb: "reject an unbound candidate", next: 'Retry rework with by:"{owner}", then dispatch the repair.' },
    clear: { verb: "clear a pending submission", next: 'Retry the clear with by:"{owner}", or use rework with by:"{owner}" to bounce an unbound candidate for repair.' },
    reject: { verb: "reject an unbound candidate", next: 'Retry the rejection with by:"{owner}", then dispatch the repair.' }
  };
  function candidateOwnerRefusal(ref, operation, owner) {
    const shape = CANDIDATE_OWNER_OPERATIONS[operation];
    if (!shape) return null;
    return `${operation} on ${ref} refused: only the candidate owner may ${shape.verb}; its submission belongs to "${owner}". ${shape.next.split("{owner}").join(owner)}`;
  }
  function submissionOwnershipFailure(ticket, by, opts) {
    opts = opts || {};
    const operation = String(opts.operation || "");
    if (ticket.status === "done") return { ok: false, reason: "done", ticket };
    const held = ticket.claim;
    const claimOwner = String(held?.by || "").trim();
    const submissionOwner = String(ticket.submission?.by || "").trim();
    const owner = claimOwner || submissionOwner;
    if (!owner) {
      return {
        ok: false,
        reason: "not_claimed",
        ticket,
        ...ticket.claimRelease ? { claimRelease: ticket.claimRelease, message: autoReleasedClaimMessage(ticket.ref, ticket.claimRelease) } : { message: `${ticket.ref} has no claim to release.` }
      };
    }
    if (owner !== by) {
      const ownerRefusal = !claimOwner ? candidateOwnerRefusal(ticket.ref, operation, submissionOwner) : null;
      return {
        ok: false,
        reason: "not_owner",
        ticket,
        ...held ? { claim: held } : {},
        ...submissionOwner ? { candidateOwner: submissionOwner } : {},
        ...!claimOwner ? { message: ownerRefusal || `${ticket.ref} has no claim to release. Its pending submission belongs to "${submissionOwner}".` } : {}
      };
    }
    if (!claimOwner && opts.allowSubmittedOwner !== true) {
      return {
        ok: false,
        reason: "not_claimed",
        ticket,
        ...ticket.claimRelease ? { claimRelease: ticket.claimRelease, message: autoReleasedClaimMessage(ticket.ref, ticket.claimRelease) } : { message: `${ticket.ref} has no claim to release.` }
      };
    }
    return null;
  }
  function recordSubmissionRejection(slug, idOrRef, opts) {
    opts = opts || {};
    const by = String(opts.by || "").trim();
    const review = String(opts.review || "").trim();
    const reason = String(opts.reason || "").trim();
    const commit = String(opts.commit || "").trim().toLowerCase();
    const root = String(opts.root || "").trim();
    if (!by || !review || !reason || !SUBMISSION_COMMIT_RE.test(commit) || !root) {
      throw new Error("rejected submission requires by, review, reason, commit, and worktree root");
    }
    const lengthFailure = rejectionLengthFailure("rejected submission", review, reason);
    if (lengthFailure) throw new Error(lengthFailure);
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      if (!ticket) return { ok: false, reason: "not_found" };
      const reviewLock = candidateReviewLocked(slug, ticket, "reject submission");
      if (reviewLock) return reviewLock;
      if (ticket.status === "done") return { ok: false, reason: "done", ticket };
      const ownershipFailure = submissionOwnershipFailure(ticket, by, { allowSubmittedOwner: true, operation: "reject" });
      if (ownershipFailure) return ownershipFailure;
      const history = rejectionHistory(ticket);
      const existing = history.find((entry) => entry.validation === true && entry.commit === commit && entry.reason === reason && entry.review === review);
      if (existing) {
        if (existing.preservationState !== "pending") return { ok: true, ticket, rejected: existing };
        return preservePendingRejection(slug, ticket, existing, root);
      }
      const rejected = {
        commit,
        rejectedAt: (/* @__PURE__ */ new Date()).toISOString(),
        rejectedBy: by,
        review,
        reason,
        quarantineRef: rejectionQuarantineRef(ticket, history.length + 1),
        validation: true,
        rejectionKind: "validation",
        preservationState: "pending",
        source: opts.source || "mcp"
      };
      if (!Array.isArray(ticket.rejectedSubmissions)) ticket.rejectedSubmissions = [];
      ticket.rejectedSubmissions.push(rejected);
      ticket.updatedAt = rejected.rejectedAt;
      putTicketTransaction(slug, ticket);
      const preserved = preservePendingRejection(slug, ticket, rejected, root);
      if (!preserved.ok) {
        ticket.rejectedSubmissions = ticket.rejectedSubmissions.filter((entry) => entry !== rejected);
        if (!ticket.rejectedSubmissions.length) delete ticket.rejectedSubmissions;
        try {
          putTicketTransaction(slug, ticket);
        } catch (_) {
          return preserved;
        }
        return Object.assign({}, preserved, { ticket });
      }
      queueEventNotification(slug, ticket, "status", rejected.source);
      return preserved;
    });
  }
  function reworkSubmission(slug, idOrRef, opts) {
    opts = opts || {};
    const by = String(opts.by || "").trim();
    const review = String(opts.review || "").trim();
    const reason = String(opts.reason || "").trim();
    if (!by) throw new Error("rework requires by: the candidate owner (submission.by), not the reviewer");
    if (!review) throw new Error('rework: "review" is required.');
    if (!reason) throw new Error("rework requires the review rejection reason");
    const lengthFailure = rejectionLengthFailure("rework", review, reason);
    if (lengthFailure) throw new Error(lengthFailure);
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      if (!ticket) return { ok: false, reason: "not_found" };
      const reviewLock = candidateReviewLocked(slug, ticket, "rework");
      if (reviewLock) return reviewLock;
      const retryCheckpoint = ticket.submissionRetry || null;
      if (!pendingSubmission(ticket) && !retryCheckpoint) {
        return { ok: false, reason: "submission_required", ticket, message: `${ticket.ref} has no pending submission or retry candidate to reject for rework.` };
      }
      const ownershipFailure = submissionOwnershipFailure(ticket, by, { allowSubmittedOwner: true, operation: "rework" });
      if (ownershipFailure) return ownershipFailure;
      const history = rejectionHistory(ticket);
      const source = opts.source || "cli";
      const root = String(readMeta(slug)?.path || "").trim();
      if (retryCheckpoint && !pendingSubmission(ticket)) {
        const candidate = retryCheckpoint.candidate;
        const rejectedCandidate = candidate.source === "git" ? {
          commit: candidate.value,
          gitRef: retryCheckpoint.gitRef,
          worktree: retryCheckpoint.worktree,
          verify: retryCheckpoint.verify,
          changedPaths: retryCheckpoint.changedSurfaces,
          ...retryCheckpoint.range || {}
        } : {
          sourceRevision: candidate,
          changedPaths: retryCheckpoint.changedSurfaces,
          projectCapabilities: retryCheckpoint.projectCapabilities,
          verify: retryCheckpoint.verify
        };
        const rejected2 = Object.assign({}, rejectedCandidate, {
          rejectedAt: (/* @__PURE__ */ new Date()).toISOString(),
          rejectedBy: by,
          review,
          reason,
          ...candidate.source === "git" ? { quarantineRef: rejectionQuarantineRef(ticket, history.length + 1) } : {},
          rejectionKind: "rework",
          preservationState: "pending",
          previousStatus: ticket.status,
          source
        });
        if (!Array.isArray(ticket.rejectedSubmissions)) ticket.rejectedSubmissions = [];
        ticket.rejectedSubmissions.push(rejected2);
        ticket.updatedAt = rejected2.rejectedAt;
        putTicketTransaction(slug, ticket);
        const preserved2 = preserveRejectedSubmission(slug, ticket, rejected2, root);
        if (!preserved2.ok) return preserved2;
        delete ticket.submissionRetry;
        putTicketTransaction(slug, ticket);
        queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
        return { ok: true, ticket, rejected: rejected2 };
      }
      const pendingRejection = history.find((entry) => entry.rejectionKind === "rework" && entry.preservationState === "pending" && rejectedSubmissionMatches(ticket.submission, entry));
      if (pendingRejection) {
        const recovered = preserveRejectedSubmission(slug, ticket, pendingRejection, root);
        if (recovered.ok) queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
        return recovered;
      }
      const rejected = Object.assign({}, ticket.submission, {
        rejectedAt: (/* @__PURE__ */ new Date()).toISOString(),
        rejectedBy: by,
        review,
        reason,
        ...ticket.submission.sourceRevision ? {} : { quarantineRef: rejectionQuarantineRef(ticket, history.length + 1) },
        rejectionKind: "rework",
        preservationState: "pending",
        previousStatus: ticket.status,
        source
      });
      if (!Array.isArray(ticket.rejectedSubmissions)) ticket.rejectedSubmissions = [];
      ticket.rejectedSubmissions.push(rejected);
      ticket.updatedAt = rejected.rejectedAt;
      putTicketTransaction(slug, ticket);
      const preserved = preserveRejectedSubmission(slug, ticket, rejected, root);
      if (!preserved.ok) {
        ticket.rejectedSubmissions = ticket.rejectedSubmissions.filter((entry) => entry !== rejected);
        if (!ticket.rejectedSubmissions.length) delete ticket.rejectedSubmissions;
        try {
          putTicketTransaction(slug, ticket);
        } catch (_) {
          return preserved;
        }
        return Object.assign({}, preserved, {
          ticket,
          message: `rework: refused ${ticket.ref}; ${preserved.message || preserved.reason}`
        });
      }
      queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
      return preserved;
    });
  }
  function clearSubmission(slug, idOrRef, opts) {
    opts = opts || {};
    const by = String(opts.by || "").trim();
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      if (!ticket) return { ok: false, reason: "not_found" };
      if (!ticket.submission) return { ok: false, reason: "no_submission", ticket };
      const reviewLock = candidateReviewLocked(slug, ticket, "clear submission");
      if (reviewLock) return reviewLock;
      const ownershipFailure = submissionOwnershipFailure(ticket, by, { allowSubmittedOwner: true, operation: "clear" });
      if (ownershipFailure) return ownershipFailure;
      const cleared = ticket.submission;
      const previousStatus = ticket.status;
      const now = (/* @__PURE__ */ new Date()).toISOString();
      ticket.submission = null;
      if (opts.status) ticket.status = coerceStatus(opts.status, ticket.status);
      if (ticket.status !== previousStatus) ticket.statusTransition = { from: previousStatus, to: ticket.status, at: now };
      appendReworkEvent(ticket, "submission_cleared", {
        at: now,
        source: opts.source || "cli",
        fromStatus: previousStatus,
        toStatus: ticket.status
      });
      ticket.lastEventType = "status";
      ticket.lastEventSource = opts.source ? String(opts.source) : "cli";
      ticket.updatedAt = now;
      putTicket(slug, ticket);
      queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
      return { ok: true, ticket, cleared };
    });
  }
  function submissionIncludesCandidate(submission, candidate) {
    const commit = String(candidate?.commit || "").trim().toLowerCase();
    if (!commit) return false;
    return [submission?.commit, ...Array.isArray(submission?.commits) ? submission.commits : []].map((entry) => String(entry || "").trim().toLowerCase()).includes(commit);
  }
  function submissionWasRecordedAfter(sibling, participant) {
    const siblingAt = String(sibling?.submission?.at || "").trim();
    const participantAt = String(participant?.submission?.at || "").trim();
    return Boolean(siblingAt && participantAt) && siblingAt >= participantAt;
  }
  function waveScopeConflicts(slug, tickets) {
    const participantRefs = new Set(tickets.map((ticket) => ticket.ref));
    const boardTickets = listTickets(slug);
    const conflicts = [];
    for (const participant of tickets) {
      const participantChanges = scopedPaths(participant.submission?.changedPaths);
      for (const sibling of boardTickets) {
        if (sibling.archived || sibling.status === "done" || participantRefs.has(sibling.ref) || !pendingCandidateBlocksWave(slug, sibling, boardTickets)) continue;
        if (!submissionWasRecordedAfter(sibling, participant)) continue;
        if (submissionIncludesCandidate(participant.submission, sibling.submission) || submissionIncludesCandidate(sibling.submission, participant.submission)) continue;
        const siblingDeclaredScope = scopedPaths(sibling.files);
        const surfaces = participantChanges.filter((surface) => isInScope(surface, siblingDeclaredScope) || siblingDeclaredScope.some((siblingSurface) => isInScope(siblingSurface, [surface])));
        if (surfaces.length) conflicts.push({ participant: participant.ref, sibling: sibling.ref, surfaces });
      }
    }
    return conflicts;
  }
  function omittedPendingSubmissionOverlaps(slug, tickets) {
    if (tickets.length !== 1) return [];
    const [participant] = tickets;
    const participantScope = scopedPaths(participant.files);
    const boardTickets = listTickets(slug);
    return boardTickets.filter((sibling) => sibling.ref !== participant.ref && !sibling.archived && sibling.status !== "done" && pendingCandidateBlocksWave(slug, sibling, boardTickets)).map((sibling) => {
      const surfaces = scopedPaths(sibling.submission?.changedPaths).filter((surface) => isInScope(surface, participantScope) || participantScope.some((participantSurface) => isInScope(participantSurface, [surface])));
      return surfaces.length ? { ref: sibling.ref, surfaces } : null;
    }).filter((overlap) => overlap !== null);
  }
  function verificationRequirementIdentity(requirement) {
    return JSON.stringify({ kind: requirement.kind, command: requirement.command || null, evidenceContract: requirement.evidenceContract, artifact: requirement.artifact || null });
  }
  function waveVerificationRequirement(tickets) {
    const pinned = tickets.map((ticket) => ({ ref: ticket.ref, requirement: pinnedVerificationRequirement(ticket) }));
    const first = pinned[0]?.requirement;
    if (!first) return { ok: false, reason: "wave_verification_required", message: "Wave assembly requires a pinned project verification requirement." };
    const identity = verificationRequirementIdentity(first);
    if (pinned.every((entry) => verificationRequirementIdentity(entry.requirement) === identity)) {
      return { ok: true, requirement: first, components: [{ requirement: first, participants: pinned.map((entry) => entry.ref) }] };
    }
    const commandless = pinned.filter((entry) => !String(entry.requirement.command || "").trim());
    if (commandless.length) {
      const named = commandless.map((entry) => `${entry.ref} pins ${entry.requirement.kind} evidence with no runnable command`).join("; ");
      return {
        ok: false,
        reason: "wave_verifier_mismatch",
        message: `Wave assembly cannot form one gate for these participants: ${named}, and the other participants pin a different verifier. A wave runs every participant's pinned command in sequence, so differing commands never block it, but evidence the board cannot run must be identical across the wave. Re-pin each listed participant to a runnable command with update({ref, verify:"<runnable command>", verifyKind:"command"}) (verifyKind is required, or a manual pin stays manual); a pending candidate is re-pinned in place, with no rework or redispatch, and the next gate runs the new command. Then assemble the same refs again. Do not split overlapping candidates to get around this: candidate_overlap requires them in one wave.`
      };
    }
    const components = [];
    for (const entry of pinned) {
      const command = String(entry.requirement.command).trim();
      const existing = components.find((component) => String(component.requirement.command).trim() === command);
      if (existing) existing.participants.push(entry.ref);
      else components.push({ requirement: entry.requirement, participants: [entry.ref] });
    }
    const [only] = components;
    if (components.length === 1 && only) return { ok: true, requirement: only.requirement, components };
    const union = Object.freeze({
      kind: "command",
      command: components.map((component) => String(component.requirement.command).trim()).join(" && "),
      evidenceContract: `each of ${components.length} distinct participant verifiers passes, run in sequence`
    });
    return { ok: true, requirement: union, components };
  }
  function sequencedWaveVerification(components, run) {
    const results = [];
    for (const [index, component] of components.entries()) {
      const result = run(component, index);
      const summary = Object.freeze({
        participants: component.participants.slice(),
        command: result?.command || component.requirement.command || null,
        status: result?.status || null,
        evidence: String(result?.evidence || ""),
        logPath: result?.logPath || null,
        exitCode: result?.exitCode ?? null,
        durationMs: result?.durationMs ?? null
      });
      results.push(summary);
      if (!verificationAccepted(result)) {
        const unrun = components.length - index - 1;
        return Object.freeze(Object.assign({}, result, {
          evidence: `Wave gate verifier ${index + 1} of ${components.length}, pinned by ${component.participants.join(", ")}, returned ${result?.status}${unrun ? `; ${unrun} later participant verifier${unrun === 1 ? " was" : "s were"} not run` : ""}. ${String(result?.evidence || "").trim()}`.trim(),
          components: Object.freeze(results.slice())
        }));
      }
    }
    const last = results[results.length - 1];
    const status = results.find((entry) => entry.status !== "passed")?.status || "passed";
    return Object.freeze({
      kind: "command",
      status,
      command: results.map((entry) => entry.command).join(" && "),
      evidence: `Wave gate ran ${results.length} distinct participant verifiers in sequence and every one was accepted: ${results.map((entry) => `${entry.participants.join(", ")}: ${entry.command} (${entry.status})`).join("; ")}.`,
      logPath: last?.logPath || null,
      exitCode: 0,
      durationMs: results.reduce((total, entry) => total + (Number(entry.durationMs) || 0), 0),
      components: Object.freeze(results.slice())
    });
  }
  function verifyDeliveredWave(slug, tickets, opts) {
    const [first] = tickets;
    const requirement = waveVerificationRequirement(tickets);
    if (!requirement.ok || requirement.components.length < 2) return verifyDeliveredSubmission(slug, first, opts);
    if (opts?.skipVerify === true) return skippedVerification(requirement.requirement, opts.verificationWaiver);
    const owners = new Map(tickets.map((ticket) => [ticket.ref, ticket]));
    return sequencedWaveVerification(requirement.components, (component) => verifyDeliveredSubmission(slug, owners.get(component.participants[0]) || first, opts));
  }
  function candidatePatchesLanded(worktree, commit) {
    try {
      const lines = integrationGit(worktree, ["cherry", "HEAD", commit]).split(/\r?\n/).filter(Boolean);
      return !lines.some((line) => line.startsWith("+"));
    } catch (_) {
      return false;
    }
  }
  function assembledWaveGateTree(slug, tickets, baseline, waveId, setupTimeoutMs) {
    const noTree = { ok: true, cwd: null, tree: null, cleanup: () => {
    } };
    const baselineCommit = baseline?.revision?.source === "git" ? String(baseline.revision.value || "").trim() : "";
    if (!baselineCommit || tickets.some((ticket) => !submissionUsesGit(ticket))) return noTree;
    const repo = String(readMeta(slug)?.path || "").trim();
    if (!repo) return noTree;
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "sidequest-wave-gate-"));
    const worktree = path.join(parent, "wave");
    let added = false;
    const cleanup = () => {
      try {
        integrationGit(repo, ["worktree", "remove", "--force", ...added ? [] : ["--force"], worktree]);
      } catch (_) {
      }
      try {
        fs.rmSync(parent, { recursive: true, force: true });
      } catch (_) {
      }
      try {
        integrationGit(repo, ["worktree", "prune"]);
      } catch (_) {
      }
    };
    const refuse = (result) => {
      cleanup();
      return result;
    };
    try {
      addIntegrationWorktree(repo, ["--detach", worktree, baselineCommit]);
      added = true;
    } catch (error) {
      return refuse({
        ok: false,
        reason: "assembled_wave_tree_unavailable",
        message: `Wave ${waveId} could not build its gate tree at baseline ${baselineCommit}: ${integrationGitError(error)} No verifier ran and no candidate was rejected; retry once the baseline resolves in ${repo}.`
      });
    }
    const participants = [];
    for (const ticket of tickets) {
      const commit = String(ticket.submission?.commit || "").trim().toLowerCase();
      if (ticket.submission?.noOp || !commit) continue;
      if (candidatePatchesLanded(worktree, commit)) {
        participants.push({ ref: ticket.ref, commit, landed: true });
        continue;
      }
      try {
        integrationGit(worktree, ["merge", "--no-ff", "--no-edit", commit]);
      } catch (error) {
        const conflictedPaths = unmergedIntegrationPaths(worktree);
        return refuse({
          ok: false,
          reason: conflictedPaths.length ? "assembled_wave_conflict" : "assembled_wave_tree_unavailable",
          participant: ticket.ref,
          conflictedPaths,
          message: `Wave ${waveId} could not assemble its gate tree: merging ${ticket.ref} (${commit}) onto baseline ${baselineCommit}${participants.length ? ` after ${participants.map((entry) => entry.ref).join(", ")}` : ""} failed. ${integrationConflictMessage(error, conflictedPaths)} No verifier ran and every candidate stays parked; rebase ${ticket.ref} onto the other participants' changes and resubmit it, or assemble it in a separate wave.`
        });
      }
      participants.push({ ref: ticket.ref, commit });
    }
    let setupFailure;
    try {
      setupFailure = provisionWorktreeSync(repo, worktree, boardConfig(slug) || {}, { setupTimeoutMs });
    } catch (error) {
      return refuse({ ok: false, reason: "assembled_wave_environment_problem", message: `Wave ${waveId} could not provision its gate tree: ${error?.message || error}. No verifier ran and no candidate was rejected.` });
    }
    if (setupFailure) {
      const { command, reason, stderrTail } = setupFailure;
      return refuse({ ok: false, reason: "assembled_wave_environment_problem", message: `Wave ${waveId} gate tree setup ${JSON.stringify(command)} ${reason}.${stderrTail ? ` ${stderrTail}` : ""} No verifier ran and no candidate was rejected; fix the configured worktreeSetup and retry.` });
    }
    const treeHead = integrationGit(worktree, ["rev-parse", "HEAD"]).toLowerCase();
    return {
      ok: true,
      cwd: worktree,
      tree: Object.freeze({ baseline: baselineCommit, head: treeHead, participants: Object.freeze(participants.map((entry) => Object.freeze(entry))) }),
      cleanup
    };
  }
  function assembledTreeNote(tree) {
    if (!tree?.head) return "";
    const refs = Array.isArray(tree.participants) ? tree.participants.map((entry) => entry.ref).join(", ") : "";
    return ` The gate ran on assembled tree ${tree.head}: baseline ${tree.baseline}${refs ? ` plus ${refs}` : ""}.`;
  }
  function authoritativeWaveVerification(slug, tickets, waveId, supplied, opts, baseline) {
    const requirement = waveVerificationRequirement(tickets);
    if (!requirement.ok) return requirement;
    if (opts?.skipVerify === true) return { ok: true, verification: skippedVerification(requirement.requirement, opts.verificationWaiver) };
    if (requirement.requirement.command) {
      const timeoutMilliseconds = normalizeIntegrationVerifyTimeoutMs(boardConfig(slug)?.integrationVerifyTimeoutMs);
      const gateTree = assembledWaveGateTree(slug, tickets, baseline, waveId, timeoutMilliseconds);
      if (!gateTree.ok) return gateTree;
      try {
        const cwd = gateTree.cwd || readMeta(slug)?.path;
        const runComponent = (componentRequirement, logRef) => phasedIntegrationVerification("candidate", opts, componentRequirement, {
          cwd,
          timeoutMilliseconds,
          logPath: integrationVerifyLogPath(slug, { ref: logRef }),
          outputTailBytes: INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES
        });
        const verification = requirement.components.length > 1 ? sequencedWaveVerification(requirement.components, (component, index) => runComponent(component.requirement, `${waveId}-verifier-${index + 1}`)) : runComponent(requirement.requirement, waveId);
        return {
          ok: true,
          verification: gateTree.tree ? Object.freeze(Object.assign({}, verification, { assembledTree: gateTree.tree })) : verification
        };
      } finally {
        gateTree.cleanup();
      }
    }
    if (!supplied || typeof supplied !== "object" || String(supplied.kind || "") !== requirement.requirement.kind) {
      return {
        ok: false,
        reason: "wave_verification_required",
        message: `Wave ${waveId} requires recorded ${requirement.requirement.kind} gate evidence from the project-defined verifier before delivery.`
      };
    }
    return { ok: true, verification: supplied };
  }
  function assembledWaveForDelivery(slug, ticket) {
    const wave = ticket?.submission?.wave;
    if (!wave?.gate || wave.gate.state !== "gate_passed") {
      return {
        ok: false,
        reason: "assembled_wave_gate_required",
        message: `${ticket?.ref || "Submission"} requires a passing assembled-wave gate before delivery. Assemble its submitted candidate and run the project-defined gate first.`
      };
    }
    const participants = Array.isArray(wave.participants) ? wave.participants : [];
    if (participants.length !== 1 || participants[0] !== ticket.ref) {
      return {
        ok: false,
        reason: "assembled_wave_delivery_required",
        message: `${ticket.ref} belongs to wave ${wave.id}; delivery must consume that exact assembled participant set rather than integrate one candidate separately.`
      };
    }
    return { ok: true, wave };
  }
  function ensureSingletonAssembledWave(slug, idOrRef, opts) {
    const ticket = getTicket(slug, idOrRef);
    if (!ticket) return { ok: false, reason: "not_found" };
    if (opts?.skipVerify === true) {
      const waiver = validateVerificationWaiver(opts.verificationWaiver);
      if ("code" in waiver) return { ok: false, reason: waiver.code, message: waiver.message, ticket };
    }
    const existing = ticket.submission?.wave;
    const retryWithWaiver = existing?.gate?.state === "gate_failed" && opts?.skipVerify === true;
    if (retryWithWaiver) {
      const assembled2 = assembleSubmissionWave(slug, [ticket.ref], {
        waveId: `delivery-${ticket.ref}-${crypto.randomBytes(6).toString("hex")}`,
        verification: ticket.submission?.verificationResult,
        skipVerify: true,
        verificationWaiver: opts.verificationWaiver,
        target: opts.target,
        onVerifyPhase: opts?.onVerifyPhase
      });
      if (!assembled2.ok) return assembled2;
      return assembledWaveForDelivery(slug, getTicket(slug, ticket.id));
    }
    const admitted = assembledWaveForDelivery(slug, ticket);
    if (admitted.ok) return admitted;
    if (existing && existing.state !== "invalidated") return admitted;
    const assembled = assembleSubmissionWave(slug, [ticket.ref], {
      waveId: `delivery-${ticket.ref}-${crypto.randomBytes(6).toString("hex")}`,
      verification: ticket.submission?.verificationResult,
      skipVerify: opts?.skipVerify === true,
      verificationWaiver: opts?.verificationWaiver,
      target: opts?.target,
      onVerifyPhase: opts?.onVerifyPhase
    });
    if (!assembled.ok) return assembled;
    return assembledWaveForDelivery(slug, getTicket(slug, ticket.id));
  }
  function recordTicketWaveDelivery(slug, ticket, revision, verification) {
    const delivery = recordSubmissionWaveDelivery(slug, [ticket.ref], revision, verification);
    if (!delivery.ok) return delivery;
    return { ok: true, delivery: delivery.delivery };
  }
  function submissionWaveCandidate(ticket) {
    const submission = ticket?.submission;
    if (!submission) return null;
    const revision = submission.sourceRevision || (submission.commit ? { source: "git", value: String(submission.commit).trim().toLowerCase(), observedAt: String(submission.at || (/* @__PURE__ */ new Date()).toISOString()) } : null);
    const baseline = submission.baseline || sourceRevisionBaseline(ticket);
    if (!revision || !baseline || !submission.verificationResult) return null;
    return {
      ref: ticket.ref,
      baseline,
      // SQ-385: the candidate's own pinned revision travels with the candidate so
      // baseline admission can judge the history it actually sits on, not only
      // the baseline its dispatch recorded.
      revision,
      surfaces: Array.isArray(submission.changedPaths) ? submission.changedPaths : [],
      verification: submission.verificationResult
    };
  }
  function currentIntegrationWaveBaseline(slug, fallback, targetOverride) {
    if (fallback?.revision?.source !== "git") return fallback;
    const projectPath = String(readMeta(slug)?.path || "").trim();
    const target = targetOverride || integrationTarget(slug);
    const commit = waveTargetCommit(slug, projectPath, target);
    return Object.freeze({
      revision: Object.freeze({ source: "git", value: commit, observedAt: (/* @__PURE__ */ new Date()).toISOString() }),
      purpose: "wave"
    });
  }
  function waveTargetCommit(slug, projectPath, target) {
    const upstreamCommit = integrationTargetCommit(projectPath, target);
    if (target?.mode !== "remote" || !target?.branch || deliveryChannelFor(slug).mode === "pr") return upstreamCommit;
    const git = (args) => execFileSync("git", args, { cwd: projectPath, encoding: "utf8", windowsHide: true, stdio: "pipe" }).trim();
    try {
      const localCommit = git(["rev-parse", "--verify", `refs/heads/${target.branch}^{commit}`]);
      if (localCommit === upstreamCommit) return upstreamCommit;
      git(["merge-base", "--is-ancestor", upstreamCommit, localCommit]);
      return localCommit;
    } catch (_) {
      return upstreamCommit;
    }
  }
  function gitQuiet(projectPath, args) {
    if (!projectPath) return null;
    try {
      return execFileSync("git", args, { cwd: projectPath, encoding: "utf8", windowsHide: true, stdio: "pipe" }).trim();
    } catch (_) {
      return null;
    }
  }
  function gitCommitExists(projectPath, value) {
    return Boolean(value) && gitQuiet(projectPath, ["rev-parse", "--verify", "--quiet", `${value}^{commit}`]) !== null;
  }
  function gitContains(projectPath, ancestor, descendant) {
    return gitQuiet(projectPath, ["merge-base", "--is-ancestor", ancestor, descendant]) !== null;
  }
  function candidateRealBaseOnTarget(projectPath, baselineValue, candidateCommit, targetValue) {
    if (!gitCommitExists(projectPath, baselineValue) || !gitCommitExists(projectPath, candidateCommit)) return null;
    if (gitContains(projectPath, baselineValue, candidateCommit)) return null;
    const realBase = gitQuiet(projectPath, ["merge-base", candidateCommit, targetValue]);
    if (!realBase || !gitContains(projectPath, realBase, targetValue)) return null;
    return realBase;
  }
  function candidateBaselineAdmission(slug, candidate, waveBaseline) {
    const candidateRevision = candidate?.baseline?.revision;
    const waveRevision = waveBaseline?.revision;
    if (!candidateRevision || !waveRevision || candidateRevision.source !== waveRevision.source) return { compatible: false };
    if (candidateRevision.value === waveRevision.value) return { compatible: true };
    if (candidateRevision.source !== "git") return { compatible: false };
    const projectPath = String(readMeta(slug)?.path || "").trim();
    if (gitContains(projectPath, candidateRevision.value, waveRevision.value)) return { compatible: true };
    const candidateCommit = candidate?.revision?.source === "git" ? String(candidate.revision.value || "").trim() : "";
    const realBase = candidateRealBaseOnTarget(projectPath, candidateRevision.value, candidateCommit, waveRevision.value);
    if (!realBase) return { compatible: false };
    const at = (/* @__PURE__ */ new Date()).toISOString();
    return {
      compatible: true,
      rebaseline: Object.freeze({
        revision: Object.freeze({ source: "git", value: realBase, observedAt: at }),
        purpose: "dispatch",
        rebaselinedFrom: Object.freeze({ revision: Object.freeze({ ...candidateRevision }), reason: "baseline_unreachable_from_target", at })
      })
    };
  }
  function waveCandidatesForBaseline(slug, candidates, waveBaseline) {
    return candidates.map((candidate) => {
      const admission = candidateBaselineAdmission(slug, candidate, waveBaseline);
      return Object.freeze({
        ...candidate,
        baselineCompatible: admission.compatible,
        ...admission.rebaseline ? { baselineRebaseline: admission.rebaseline } : {}
      });
    });
  }
  function assembleSubmissionWave(slug, refs, opts) {
    const participantRefs = Array.from(new Set((Array.isArray(refs) ? refs : [refs]).map((ref) => String(ref || "").trim()).filter(Boolean)));
    if (!participantRefs.length) return { ok: false, reason: "wave_participants_required", message: "Wave assembly requires one or more submitted participant refs." };
    const tickets = participantRefs.map((ref) => getTicket(slug, ref));
    if (tickets.some((ticket) => !ticket)) return { ok: false, reason: "not_found" };
    if (tickets.some((ticket) => !pendingSubmission(ticket))) {
      return { ok: false, reason: "submitted_candidates_required", message: "Wave assembly requires every participant to have a submitted candidate." };
    }
    const waveId = String(opts?.waveId || `wave-${crypto.randomBytes(8).toString("hex")}`);
    const dependencies2 = opts?.dependencies && typeof opts.dependencies === "object" ? opts.dependencies : {};
    const candidates = tickets.map(submissionWaveCandidate);
    if (candidates.some((candidate) => !candidate)) {
      return { ok: false, reason: "wave_baseline_required", message: "Every submitted candidate must retain its dispatch baseline, changed surfaces, and verifier evidence before wave assembly." };
    }
    const waveCandidates = candidates.filter((candidate) => candidate !== null);
    const scopeConflicts = waveScopeConflicts(slug, tickets);
    if (scopeConflicts.length) {
      return {
        ok: false,
        reason: "candidate_overlap",
        conflicts: scopeConflicts,
        message: `Wave assembly paused because submitted candidates overlap: ${scopeConflicts.map((conflict) => `${conflict.participant} and ${conflict.sibling} (${conflict.surfaces.join(", ")})`).join("; ")}. These refs each hold a pending candidate that remains eligible for delivery, not merely a live declared scope; review-rejected candidates stay parked without blocking the wave. Assemble the named candidates in one wave so the delivery merge can check their actual content: integrate({ref:"<every named ref, comma-separated>", wave:{}}). Differing pinned verify commands do not block that wave, because its gate runs each participant's pinned command in sequence, so do not rework or re-pin them first. Otherwise resolve one candidate (deliver or supersede it) before assembling a singleton.`
      };
    }
    const firstCandidate = waveCandidates[0];
    if (!firstCandidate) return { ok: false, reason: "wave_baseline_required", message: "Wave assembly requires a candidate baseline." };
    const omittedPendingOverlaps = omittedPendingSubmissionOverlaps(slug, tickets);
    const opened = openWave({
      baseline: currentIntegrationWaveBaseline(slug, firstCandidate.baseline, opts?.target),
      participants: tickets.map((ticket) => ({
        ref: ticket.ref,
        dependencies: Array.isArray(dependencies2[ticket.ref]) ? dependencies2[ticket.ref] : [],
        declaredSurfaces: executionScope(slug, ticket)
      }))
    });
    if ("code" in opened) return { ok: false, reason: opened.code, message: opened.message };
    const admittedCandidates = waveCandidatesForBaseline(slug, waveCandidates, opened.baseline);
    const decision = assembleWave(opened, admittedCandidates);
    if (!decision.ok) {
      const causes = decision.invalidated.map((entry) => `${entry.ref} ${entry.reason}: ${entry.message}`).join(" ");
      return {
        ok: false,
        reason: "wave_invalidated",
        message: `Wave ${waveId} could not assemble at the current integration target ${opened.baseline.revision.source}:${opened.baseline.revision.value}. ${causes} Submitted candidates remain parked with their existing verification evidence.`,
        invalidated: decision.invalidated,
        wave: { id: waveId, baseline: opened.baseline }
      };
    }
    const verification = authoritativeWaveVerification(slug, tickets, waveId, opts?.verification, opts, opened.baseline);
    if (!verification.ok || !("verification" in verification)) return verification;
    const gate = recordAssembledWaveGate(decision.assembly, verification.verification);
    transaction(() => {
      for (const ticket of tickets) {
        const current = getTicket(slug, ticket.id);
        if (!current?.submission) continue;
        const rebaseline = admittedCandidates.find((entry) => entry.ref === current.ref)?.baselineRebaseline;
        if (rebaseline) current.submission.baseline = rebaseline;
        current.submission.wave = {
          id: waveId,
          baseline: opened.baseline,
          participants: participantRefs,
          dependencies: dependencies2,
          declaredSurfaces: opened.declaredSurfaces,
          state: gate?.state || "assembled",
          ...gate ? { gate: { verification: gate.verification, state: gate.state } } : {}
        };
        const assembledAttempt = transitionAttempt(current.lifecycleAttempt, "assemble");
        if (!attemptDiagnostic(assembledAttempt)) recordLifecycleAttempt(current, assembledAttempt);
        current.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
        putTicket(slug, current);
        queueEventNotification(slug, current, "status", "wave");
      }
    });
    if (gate.state === "gate_failed") {
      const wave = { id: waveId, baseline: opened.baseline, participants: participantRefs };
      if (gate.verification.status === "toolchain_missing") {
        const worktreeSetup = String(boardConfig(slug)?.worktreeSetup || "").trim();
        const setupEvidence = worktreeSetup ? `Configured worktree setup ${JSON.stringify(worktreeSetup)} should provide that command before the gate runs.` : "No worktree setup is configured to provide the missing command or dependencies; board_config worktreeSetup or worktreeDependencyPaths can provision them for every worktree.";
        return {
          ok: false,
          reason: "assembled_wave_environment_problem",
          message: `Wave ${waveId} gate could not run because its verification environment is incomplete. ${gate.verification.evidence} ${setupEvidence} Provision the gate environment and retry; no candidate was rejected.`,
          wave,
          assembly: decision.assembly,
          gate
        };
      }
      return {
        ok: false,
        reason: "assembled_wave_gate_failed",
        message: gate.verification?.status === "timeout" ? withVerificationTimeoutGuidance(slug, `Wave ${waveId} gate returned timeout.`, gate.verification) : `Wave ${waveId} gate returned ${gate.verification.status}.${Array.isArray(gate.verification.components) ? ` ${gate.verification.evidence}` : ""}${assembledTreeNote(gate.verification.assembledTree)} Refresh and reverify its candidates before delivery.`,
        wave,
        assembly: decision.assembly,
        gate
      };
    }
    return {
      ok: true,
      wave: { id: waveId, baseline: opened.baseline, participants: participantRefs },
      assembly: decision.assembly,
      gate,
      ...omittedPendingOverlaps.length ? { omittedPendingOverlaps } : {}
    };
  }
  function recordSubmissionWaveDelivery(slug, refs, revision, verification) {
    const participantRefs = Array.from(new Set((Array.isArray(refs) ? refs : [refs]).map((ref) => String(ref || "").trim()).filter(Boolean)));
    if (!participantRefs.length) return { ok: false, reason: "wave_participants_required", message: "Delivery requires the exact assembled participant refs." };
    const tickets = participantRefs.map((ref) => getTicket(slug, ref));
    if (tickets.some((ticket) => !ticket?.submission?.wave)) {
      return { ok: false, reason: "assembled_wave_gate_required", message: "Delivery requires every exact participant to retain a passing assembled-wave gate." };
    }
    const waveState = tickets[0].submission.wave;
    const expectedParticipants = Array.isArray(waveState.participants) ? waveState.participants.slice().sort() : [];
    if (expectedParticipants.length !== participantRefs.length || expectedParticipants.some((ref, index) => ref !== participantRefs.slice().sort()[index]) || tickets.some((ticket) => ticket.submission.wave.id !== waveState.id || ticket.submission.wave.gate?.state !== "gate_passed")) {
      return { ok: false, reason: "assembled_wave_gate_required", message: "Delivery requires the exact participant set from one passing assembled wave." };
    }
    const opened = openWave({
      baseline: waveState.baseline,
      participants: tickets.map((ticket) => ({
        ref: ticket.ref,
        dependencies: Array.isArray(waveState.dependencies?.[ticket.ref]) ? waveState.dependencies[ticket.ref] : [],
        declaredSurfaces: executionScope(slug, ticket)
      }))
    });
    if ("code" in opened) return { ok: false, reason: opened.code, message: opened.message };
    const candidates = tickets.map(submissionWaveCandidate);
    if (candidates.some((candidate) => !candidate)) return { ok: false, reason: "wave_candidate_required", message: "Delivery requires the immutable candidates that passed assembly." };
    const assembly = { wave: opened, candidates, state: "assembled" };
    const delivery = recordWaveDelivery({ assembly, verification: waveState.gate.verification, state: "gate_passed" }, revision, verification);
    if ("code" in delivery) return { ok: false, reason: delivery.code, message: delivery.message };
    transaction(() => {
      for (const ticket of tickets) {
        const current = getTicket(slug, ticket.id);
        if (!current?.submission?.wave) continue;
        current.submission.wave.delivery = delivery;
        current.submission.wave.state = delivery.state;
        current.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
        putTicket(slug, current);
        queueEventNotification(slug, current, "status", "wave");
      }
    });
    return { ok: delivery.state === "delivered", delivery };
  }
  const AWAITING_MERGE_PRIOR_OUTCOMES = /* @__PURE__ */ new Set([void 0, null, "", "pending", "failed", AWAITING_MERGE_OUTCOME]);
  function waveRecordRefs(ticket) {
    const refs = ticket?.submission?.wave?.participants;
    return Array.isArray(refs) ? refs.map((ref) => String(ref || "").trim()).filter(Boolean).sort() : [];
  }
  function byTicketRef(a, b) {
    const left = String(a?.ref);
    const right = String(b?.ref);
    return left < right ? -1 : left > right ? 1 : 0;
  }
  function sameRefs(left, right) {
    return left.length === right.length && left.every((ref, index) => ref === right[index]);
  }
  function awaitingMergeParticipants(slug, waveId, pr) {
    const members = listTickets(slug).filter((ticket) => ticket?.submission?.wave?.id === waveId);
    if (!members.length) {
      return { ok: false, reason: "wave_not_found", message: `No submission belongs to wave ${waveId}. Assemble the wave before recording its PR.` };
    }
    const participants = waveRecordRefs(members[0]);
    const memberRefs = members.map((ticket) => String(ticket.ref)).sort();
    if (!participants.length || !sameRefs(participants, memberRefs) || members.some((ticket) => !sameRefs(waveRecordRefs(ticket), participants))) {
      return {
        ok: false,
        reason: "wave_participants_changed",
        message: `Wave ${waveId} no longer holds its assembled participant set (recorded ${participants.join(", ") || "none"}; still in the wave ${memberRefs.join(", ")}). Reassemble the wave before recording a PR.`,
        participants,
        members: memberRefs
      };
    }
    const tickets = members.slice().sort(byTicketRef);
    const notPending = tickets.filter((ticket) => !pendingSubmission(ticket)).map((ticket) => ticket.ref);
    if (notPending.length) {
      return { ok: false, reason: "wave_participant_not_pending", message: `Wave ${waveId} participant(s) ${notPending.join(", ")} no longer hold a pending submission; a PR cannot be recorded for them.`, refs: notPending };
    }
    for (const ticket of tickets) {
      const integration = ticket.submission.integration || {};
      if (!AWAITING_MERGE_PRIOR_OUTCOMES.has(integration.outcome) || integration.deliveredAt || integration.resultingHead) {
        return { ok: false, reason: "wave_integration_settled", message: `${ticket.ref} already records integration outcome ${JSON.stringify(integration.outcome || "delivered")}; wave ${waveId} cannot move to awaiting-merge.`, ref: ticket.ref };
      }
      if (integration.outcome === AWAITING_MERGE_OUTCOME && isWavesPr(integration.pr, waveId) && integration.pr.number !== pr.number) {
        return { ok: false, reason: "wave_pr_mismatch", message: `Wave ${waveId} is already awaiting PR #${integration.pr.number}; refusing to record PR #${pr.number} over it.`, pr: integration.pr };
      }
    }
    return { ok: true, tickets };
  }
  function markWaveAwaitingMerge(slug, waveId, pr) {
    const id = typeof waveId === "string" ? waveId.trim() : "";
    const record = validateWavePullRequest(id, pr);
    if ("code" in record) return { ok: false, reason: record.code, message: record.message };
    const now = (/* @__PURE__ */ new Date()).toISOString();
    return transaction(() => {
      const checked = awaitingMergeParticipants(slug, id, record);
      if (!checked.ok) return checked;
      const tickets = checked.tickets;
      for (const ticket of tickets) {
        const previous = ticket.submission.integration || {};
        const earlierWave = !!previous.pr && !isWavesPr(previous.pr, id);
        const kept = earlierWave ? withoutReconcileFailure(previous) : previous;
        const awaitingMergeAt = !earlierWave && previous.outcome === AWAITING_MERGE_OUTCOME && previous.awaitingMergeAt ? previous.awaitingMergeAt : now;
        ticket.submission.integration = Object.assign({}, kept, { outcome: AWAITING_MERGE_OUTCOME, pr: { ...record }, awaitingMergeAt });
        if (ticket.submission.wave) delete ticket.submission.wave.prOpening;
        ticket.updatedAt = now;
        putTicket(slug, ticket);
        queueEventNotification(slug, ticket, "status", "integration");
      }
      return { ok: true, waveId: id, participants: tickets.map((ticket) => ticket.ref), pr: { ...record } };
    });
  }
  function findAwaitingMergeWaves(slug) {
    const waves = /* @__PURE__ */ new Map();
    const tickets = listTickets(slug).filter((ticket) => pendingSubmission(ticket) && ticket.submission.integration?.outcome === AWAITING_MERGE_OUTCOME && isWavesPr(ticket.submission.integration.pr, ticket.submission.wave?.id)).sort(byTicketRef);
    for (const ticket of tickets) {
      const waveId = String(ticket.submission.wave.id);
      const wave = waves.get(waveId) || { waveId, participants: [], pr: ticket.submission.integration.pr || null };
      wave.participants.push(ticket.ref);
      waves.set(waveId, wave);
    }
    return Array.from(waves.values()).sort((a, b) => String(a.pr?.openedAt || "").localeCompare(String(b.pr?.openedAt || "")) || a.waveId.localeCompare(b.waveId));
  }
  function readWavePr(slug, waveId) {
    const id = typeof waveId === "string" ? waveId.trim() : "";
    if (!id) return null;
    const holders = listTickets(slug).filter((ticket) => ticket?.submission?.wave?.id === id && isWavesPr(ticket.submission.integration?.pr, id)).sort((a, b) => Number(pendingSubmission(b)) - Number(pendingSubmission(a)) || byTicketRef(a, b));
    return holders.length ? { ...holders[0].submission.integration.pr } : null;
  }
  function submissionsPayload(slug) {
    const tickets = listTickets(slug).filter((t) => !t.archived && t.status !== "done" && pendingSubmission(t)).sort((a, b) => String(a.submission.at).localeCompare(String(b.submission.at))).map((t) => ({
      ref: t.ref,
      title: t.title,
      status: t.status,
      files: Array.isArray(t.files) ? t.files : [],
      executorVerify: t.executorVerify || null,
      submission: submissionProjection(t.submission)
    }));
    return { tickets, count: tickets.length, delivery: boardConfig(slug)?.delivery || "merge" };
  }
  return { DEFAULT_CHECKPOINT_TTL_MIN, MAX_CHECKPOINT_TTL_MIN, REJECTION_REVIEW_MAX, REJECTION_REASON_MAX, checkpointTtlMs, checkpointProjection, oracleProjection, checkpointTicket, submissionReadiness, submissionProjection, pendingSubmission, submissionUsesGit, workingTreeVerification, verifyIntegration, validateIntegrationSubmission, recordDeliveredSubmission, recordAbandonedSubmission, integrateSubmission, integrateSubmissionWave, closeSubmissionAsSuperseded, submissionOwnershipFailure, submitTicket, recordVerificationCapture, recordSubmissionRejection, reconcileSubmissionRejections, reworkSubmission, clearSubmission, assembleSubmissionWave, recordSubmissionWaveDelivery, markWaveAwaitingMerge, findAwaitingMergeWaves, readWavePr, setGitHubPrPort, submissionsPayload };
}
module.exports = { createSubmissions, githubText, wavePullRequestText, integrationGitError, waivedSubmissionCandidate, verifiedSubmissionCandidate };
