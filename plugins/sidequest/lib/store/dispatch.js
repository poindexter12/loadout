"use strict";
const { canonicalPreparedDispatchExecutor } = require("../prepared-dispatch.js");
const { forcedClaimReleaseGuidance } = require("../refusal-guidance.js");
const { classifyVerificationKind, verificationRequirement } = require("../kernel/verification.js");
const { resolveSuite } = require("../suite-resolver.js");
const { defaultHostSleep } = require("../host-sleep.js");
const { FILESYSTEM_SNAPSHOT_SOURCE, withPrecomputedFilesystemSnapshot } = require("../source-revision-capability.js");
const { reviewCandidateFromSubmission, sameReviewCandidate, reviewRelationFor, reviewRelationOutcome } = require("../kernel/review-binding");
const { normalizeTicketBaseRef } = require("./tickets.js");
function unscopedWriteCannotAutoApprove(ticket, options) {
  const { dispatchReadOnly, normalizeFiles, autoApproveScope } = options;
  return !dispatchReadOnly(ticket) && !normalizeFiles(ticket?.files).length && (!Array.isArray(autoApproveScope) || !autoApproveScope.length);
}
function unscopedWriteRefusal(ref) {
  return `prepare dispatch: ${ref} has no declared file scope for write work. Add files, or pass allowUnscoped:true to explicitly accept that the executor can block on its first write and end without a submission.`;
}
function namedSuiteForTicket(ticket, projectPath) {
  const directories = new Set(
    (Array.isArray(ticket?.files) ? ticket.files : []).map((file) => /^plugins\/([^/]+)(?:\/|$)/.exec(String(file || "").replace(/\\/g, "/"))?.[1]).filter(Boolean)
  );
  if (!projectPath || directories.size !== 1) return null;
  const name = [...directories][0];
  const resolved = resolveSuite(projectPath, { name, dir: `plugins/${name}` });
  return resolved ? { name: resolved.plugin, cwd: resolved.cwd, setup: resolved.setup, command: resolved.command } : null;
}
function preparedVerificationRequirement(ticket, projectPath) {
  const recorded = String(ticket?.executorVerify || "").trim();
  const declaredKind = String(ticket?.executorVerifyKind || "command").trim().toLowerCase();
  const artifact = String(ticket?.executorAttestationArtifact || "").trim();
  const suite = recorded ? null : namedSuiteForTicket(ticket, projectPath);
  const attestation = declaredKind === "attestation" && Boolean(artifact);
  const legacyWithoutVerifier = !recorded && !suite && !attestation;
  const kind = legacyWithoutVerifier ? "custom" : classifyVerificationKind(recorded, declaredKind);
  return verificationRequirement({
    kind,
    evidence: legacyWithoutVerifier ? "legacy project verifier was not recorded" : recorded || artifact || void 0,
    command: ["suite", "command"].includes(kind) ? recorded || void 0 : void 0,
    artifact: ticket?.executorAttestationArtifact,
    suite
  });
}
function verificationDerivation(ticket, requirement) {
  const recorded = String(ticket?.executorVerify || "").trim();
  const command = String(requirement?.command || "").trim();
  if (recorded || !command) return null;
  const declaredKind = String(ticket?.executorVerifyKind || "").trim().toLowerCase();
  return Object.freeze({
    reason: "the ticket records no executorVerify of its own",
    declaredKind: declaredKind || null,
    kind: requirement.kind,
    command,
    ...requirement?.suite?.name ? { suite: requirement.suite.name } : {}
  });
}
function verificationDerivationWarning(ref, derivation) {
  if (!derivation) return null;
  return `${String(ref || "this ticket")}: the executor verify requirement was DERIVED, not taken from the ticket, because ${derivation.reason}. Pinned ${derivation.kind} command: ${JSON.stringify(derivation.command)}${derivation.suite ? ` (named suite ${derivation.suite})` : ""}. The executor must run exactly this to submit; re-pin it with update({ref, verify}) if it is not the gate you intended.`;
}
function pinnedVerifierNotice(ticket) {
  const state = ticket && ticket.dispatch && typeof ticket.dispatch === "object" ? ticket.dispatch : null;
  const requirement = state?.verificationRequirement;
  const command = String(requirement?.command || "").trim();
  if (!command) return null;
  const source = state?.verificationDerivation ? "DERIVED by the board, not taken from the ticket" : "the ticket's own executorVerify";
  return `${String(ticket?.ref || "this ticket")}: dispatch pinned the ${requirement.kind} verifier ${JSON.stringify(command)} (${source}). The executor must run exactly this through the capture wrapper to submit; re-pin it with update({ref, verify}) now if it is not the gate you intended.`;
}
function requirementsMatch(left, right) {
  return JSON.stringify(left || null) === JSON.stringify(right || null);
}
function createDispatch(dependencies) {
  const { ARTIFACT_BASELINE_MAX_PATHS, SHARED_TREE_ARTIFACT_MARKER, assertDispatchTransport, assertSidequestInstall, checkSidequestInstall, prepareAttempt, transitionAttempt, attemptDiagnostic, ensurePythonIoEncoding, localAheadOfUpstreamWarning, availableRoute, boardConfig, claimIdleMs, claimReclaimable, claimVerification, classifyDispatchFailure, terminalAgentFailure, commitScope, crypto, database, db, dispatchReadOnly, dispatchBaselineForProject, dispatchVerifyCommandError, dispatchRouteRefusal, dispatchRouteState, effectiveScope, execFileSync, execProjection, fs, getCategory, getStory, homeRoot, integrationTarget, integrationTargetCommit, legacyCategoryForComplexity, listProjects, listTickets, nonRepoExternalOutput, normalizeArtifactRoots, normalizeFiles, normalizeRoute, normalizeWorktreeIsolation, path, hasOriginRemote, pendingSubmission, agentWorktreePath, agentWorktreeCandidates, resolvedAgentWorktree, reclaimUnclaimedDispatchWorktree, preparedDispatchTtlMs, putTicket, readMeta, releaseTerminalClaim, resolveCategoryFallback, resolveCategoryRoute, resolveTicketRoute, resolveExec, stableExecutorName, staleWorktreeCwdWarning, storyExecutionContract, ticketCategory, ticketStorageRow, transaction, withTicketFileLock, withTicketLock, withTicketLocks, normalizeCategoryId, projectRoutingEnabled, routingDisabledMessage, getTicket, dispatchLaunchName, nextDispatchLaunchSeq, spawnDescription, claudeQuotaFailure, canonicalPath, checkoutInstanceIdentity, checkoutLayout, createWorktreeLease, worktreeResumeDecision, isCanonicalRegisteredWorktree } = dependencies;
  function syncLiveDispatchVerification(slug, ticket, amendment) {
    const state = dispatchState(ticket);
    if (!state || state.terminalAt) return null;
    const previousRequirement = state.verificationRequirement || state.lifecycleAttempt?.verificationRequirement || ticket.lifecycleAttempt?.verificationRequirement;
    const nextRequirement = preparedVerificationRequirement(ticket, String(readMeta(slug)?.path || ""));
    if (requirementsMatch(previousRequirement, nextRequirement)) return null;
    state.verificationRequirement = nextRequirement;
    const nextDerivation = verificationDerivation(ticket, nextRequirement);
    if (nextDerivation) state.verificationDerivation = nextDerivation;
    else delete state.verificationDerivation;
    const attempt = state.lifecycleAttempt || ticket.lifecycleAttempt;
    if (attempt) {
      const refreshedAttempt = Object.freeze({ ...attempt, verificationRequirement: nextRequirement });
      state.lifecycleAttempt = refreshedAttempt;
      ticket.lifecycleAttempt = refreshedAttempt;
    }
    const record = Object.freeze({
      at: (/* @__PURE__ */ new Date()).toISOString(),
      by: String(amendment?.by || "").trim() || null,
      oldCommand: String(previousRequirement?.command || "").trim() || null,
      newCommand: String(nextRequirement.command || "").trim() || null
    });
    ticket.verificationAmendments = [...Array.isArray(ticket.verificationAmendments) ? ticket.verificationAmendments : [], record].slice(-20);
    state.verificationAmendments = [...Array.isArray(state.verificationAmendments) ? state.verificationAmendments : [], record].slice(-10);
    return record;
  }
  const DISPATCH_TOKEN_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
  const DISPATCH_TOKEN_CHARS = 32;
  const DISPATCH_TOKEN_GROUP_SIZE = 4;
  function normalizeDispatchToken(token) {
    return String(token || "").replace(/[\s-]/g, "").toLowerCase();
  }
  function dispatchTokenMatches(expected, received) {
    const expectedToken = normalizeDispatchToken(expected);
    const receivedToken = normalizeDispatchToken(received);
    if (!expectedToken || expectedToken.length !== receivedToken.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expectedToken), Buffer.from(receivedToken));
  }
  function mintDispatchToken() {
    let token = "";
    while (token.length < DISPATCH_TOKEN_CHARS) {
      for (const byte of crypto.randomBytes(DISPATCH_TOKEN_CHARS)) {
        if (byte >= 248) continue;
        token += DISPATCH_TOKEN_ALPHABET[byte % DISPATCH_TOKEN_ALPHABET.length];
        if (token.length === DISPATCH_TOKEN_CHARS) break;
      }
    }
    return token.match(new RegExp(`.{1,${DISPATCH_TOKEN_GROUP_SIZE}}`, "g"))?.join("-") || token;
  }
  function dispatchTokenPrefix(token) {
    return token ? String(token).slice(0, 12) : null;
  }
  function dispatchTokenFile(ticket) {
    return typeof ticket?.dispatch?.tokenFile === "string" ? ticket.dispatch.tokenFile : null;
  }
  function newDispatchTokenFile() {
    return path.join(homeRoot(), "dispatch-tokens", `${crypto.randomUUID()}.token`);
  }
  function ticketEvidenceDirectory(slug, ref, projectPath) {
    const safeSlug = String(slug || "project").replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeRef = String(ref || "ticket").replace(/[^a-zA-Z0-9._-]/g, "_");
    const directory = path.resolve(homeRoot(), "projects", safeSlug, "verification", safeRef);
    const repository = String(projectPath || "").trim();
    if (!repository) return directory;
    const relative = path.relative(path.resolve(repository), directory);
    const insideRepository = relative === "" || !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
    return insideRepository ? path.join(path.dirname(path.resolve(repository)), ".sidequest-verification", safeSlug, safeRef) : directory;
  }
  function writeDispatchTokenFile(ticket) {
    const file = dispatchTokenFile(ticket);
    if (!file) throw new Error("dispatch token file is unavailable");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 448 });
    fs.writeFileSync(file, `${ticket.dispatchNonce}
`, { encoding: "utf8", mode: 384 });
    return file;
  }
  function stageDispatchToken(file, nonce) {
    if (!file) throw new Error("dispatch token file is unavailable");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 448 });
    const staged = `${file}.${crypto.randomUUID()}.staging`;
    fs.writeFileSync(staged, `${nonce}
`, { encoding: "utf8", mode: 384 });
    return {
      publish: () => {
        fs.renameSync(staged, file);
        return file;
      },
      discard: () => {
        try {
          fs.unlinkSync(staged);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
    };
  }
  function removeDispatchTokenFile(ticket) {
    const file = dispatchTokenFile(ticket);
    if (!file) return;
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  function readDispatchTokenFile(file) {
    const tokenFile = String(file || "").trim();
    if (!tokenFile) return { status: "missing", file: null, code: null };
    let raw;
    try {
      raw = fs.readFileSync(tokenFile, "utf8");
    } catch (error) {
      const code = error?.code || null;
      return code === "ENOENT" || code === "ENOTDIR" ? { status: "missing", file: tokenFile, code } : { status: "unreadable", file: tokenFile, code };
    }
    const token = raw.trim();
    if (!token) return { status: "empty", file: tokenFile, code: null };
    if (/[\r\n]/.test(token)) return { status: "malformed", file: tokenFile, code: null };
    return { status: "ok", file: tokenFile, token };
  }
  function dispatchTokenFromFile(file) {
    const outcome = readDispatchTokenFile(file);
    return outcome.status === "ok" ? outcome.token : null;
  }
  function dispatchTokenForRequest(token, tokenFile) {
    return token == null || token === "" ? dispatchTokenFromFile(tokenFile) : token;
  }
  function briefingTokenRefusal(ticket, state, outcome) {
    const ref = ticket.ref;
    const file = outcome.file;
    const currentFile = typeof state?.tokenFile === "string" && state.tokenFile ? state.tokenFile : null;
    const superseded = !!(file && currentFile && path.resolve(file) !== path.resolve(currentFile));
    const supersededNext = `${ref}'s current dispatch uses a different token file, so a later dispatch superseded this launch. Retrying will not help and this launch must not ask for another dispatch: stop without claiming and report the superseded launch to the orchestrator, which holds ${ref}'s current dispatch.`;
    const redispatchNext = `Retrying this briefing will not help: a fresh redispatch of ${ref} is needed.`;
    const base = { ok: false, tokenFile: file, ...outcome.code ? { code: outcome.code } : {} };
    if (outcome.status === "missing") {
      const what = file ? `dispatch token file ${file} does not exist.` : "no dispatch token or token file was supplied.";
      return { ...base, reason: "token_file_missing", message: `${what} ${superseded ? supersededNext : redispatchNext}` };
    }
    if (outcome.status === "unreadable") {
      return {
        ...base,
        reason: "token_file_unreadable",
        message: `dispatch token file ${file} exists but could not be read (${outcome.code || "unknown error"}). No redispatch is needed yet: restore read access to that exact path, then re-run the exact briefing command from this executor prompt.`
      };
    }
    if (outcome.status === "empty" || outcome.status === "malformed") {
      const what = outcome.status === "empty" ? "is empty" : "is malformed: it holds more than one line";
      return {
        ...base,
        reason: "token_file_invalid",
        detail: outcome.status,
        message: `dispatch token file ${file} ${what}, so it carries no redeemable token. ${superseded ? supersededNext : redispatchNext}`
      };
    }
    const source = file ? `the token in ${file}` : "the supplied dispatch token";
    return {
      ...base,
      reason: "token_mismatch",
      message: `${source} does not match ${ref}'s current dispatch. ${superseded ? supersededNext : `The credential was altered or overwritten. ${redispatchNext}`}`
    };
  }
  function dispatchState(ticket) {
    return ticket && ticket.dispatch && typeof ticket.dispatch === "object" ? ticket.dispatch : null;
  }
  function reviewTargetStoredState(slug, ticket) {
    const target = ticket?.reviewTarget;
    if (!target) return null;
    const refuse = (code, message, next) => ({
      refusal: { code, reason: `prepare dispatch: ${ticket.ref} ${message}`, next }
    });
    const rebind = `Rebind or remove ${ticket.ref}'s reviewTarget through update, or close it if the review is no longer wanted.`;
    if (String(ticketCategory(ticket) || "").trim().toLowerCase() !== "review-audit") {
      return refuse("review_target_category", "carries a reviewTarget outside category review-audit.", rebind);
    }
    if (!target.ticketId || !target.ref || !target.candidate?.source || !target.candidate.value) {
      return refuse("review_target_incomplete", "has an incomplete reviewTarget; rebind it through add or update.", rebind);
    }
    const sourceTicket = getTicket(slug, target.ticketId);
    if (!sourceTicket || sourceTicket.ref !== target.ref) {
      return refuse("review_target_unresolved", `reviewTarget ${target.ref} no longer resolves to its source ticket.`, rebind);
    }
    if (sourceTicket.claim?.by) {
      return refuse(
        "review_source_claimed",
        `reviewTarget ${sourceTicket.ref} is live-claimed by ${sourceTicket.claim.by}.`,
        `Wait for ${sourceTicket.ref}'s claim to end with a terminal submission, then dispatch this review.`
      );
    }
    const submission = sourceTicket.submission;
    const sourceDispatch = dispatchState(sourceTicket);
    const terminal = Boolean(
      sourceDispatch?.terminalAt && sourceDispatch.outcome === "submitted" || sourceTicket.lifecycleAttempt?.state === "submitted"
    );
    if (!terminal || !submission || submission.integratedAt) {
      return refuse(
        "review_source_not_pending",
        `reviewTarget ${sourceTicket.ref} is not a pending terminal submission.`,
        `${sourceTicket.ref} has no pending candidate for this review to judge; close ${ticket.ref}, or bind a fresh review to ${sourceTicket.ref}'s next submission.`
      );
    }
    const candidate = reviewCandidateFromSubmission(submission);
    if (!sameReviewCandidate(candidate, target.candidate)) {
      return refuse(
        "review_candidate_mismatch",
        `reviewTarget ${sourceTicket.ref} no longer matches its exact submitted candidate.`,
        `Close ${ticket.ref} and bind a fresh review to ${sourceTicket.ref}'s current candidate.`
      );
    }
    const relation = reviewRelationFor(sourceTicket, listTickets(slug), (idOrRef) => getTicket(slug, idOrRef));
    if (!relation || relation.conflict || relation.reviewTicket?.id !== ticket.id) {
      return refuse(
        "review_not_authoritative",
        `is not the sole authoritative review bound to ${sourceTicket.ref}.`,
        `Dispatch the authoritative review bound to ${sourceTicket.ref} instead, and close ${ticket.ref}.`
      );
    }
    if (reviewRelationOutcome(relation) === "rejected") {
      return refuse(
        "candidate_rejected",
        "candidate was permanently rejected; repair needs fresh ticket, attempt, candidate, and review identities.",
        `This review cannot run again. File a fresh repair ticket for ${sourceTicket.ref}'s defect, then bind a fresh review to that repair's candidate; close ${ticket.ref}.`
      );
    }
    return { sourceTicket, submission, candidate };
  }
  function reviewDispatchTarget(slug, ticket) {
    const stored = reviewTargetStoredState(slug, ticket);
    if (!stored) return null;
    if (stored.refusal) throw new Error(stored.refusal.reason);
    const { sourceTicket, submission, candidate } = stored;
    if (candidate.source === "git") {
      let resolved = "";
      try {
        resolved = execFileSync("git", ["rev-parse", "--verify", `${candidate.value}^{commit}`], {
          cwd: String(readMeta(slug)?.path || "").trim(),
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"]
        }).trim().toLowerCase();
      } catch (_) {
        throw new Error(`prepare dispatch: ${ticket.ref} candidate commit ${candidate.value} is unavailable in this checkout.`);
      }
      if (resolved !== candidate.value) {
        throw new Error(`prepare dispatch: ${ticket.ref} candidate must be the full immutable commit ${resolved}.`);
      }
    }
    return { sourceTicket, submission, candidate };
  }
  function executorClaimDispatchRefusal(slug, sessionId) {
    const callerSessionId = String(sessionId || "").trim();
    if (!callerSessionId) return null;
    for (const ticket of listTickets(slug)) {
      const state = dispatchState(ticket);
      const dispatchingSessionId = String(state?.preparedBy?.sessionId || "").trim();
      if (!ticket?.claim?.by || !state || state.terminalAt || state.sessionId !== callerSessionId || dispatchingSessionId === callerSessionId || claimReclaimable(ticket)) continue;
      return `dispatch: refused while you hold ${ticket.ref}. Executors cannot dispatch child tickets. Record the follow-up on ${ticket.ref}; the orchestration session must dispatch it.`;
    }
    return null;
  }
  function gitCheckoutRoot(cwd) {
    try {
      const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      return root ? canonicalPath(root) : null;
    } catch (_) {
      return null;
    }
  }
  function sharedTreeForeignRuntimeRoot(projectPath, runtimeCwd) {
    const project = String(projectPath || "").trim();
    const runtime = String(runtimeCwd || "").trim();
    if (!project || !runtime || !fs.existsSync(project) || !fs.existsSync(runtime)) return null;
    const projectRoot = gitCheckoutRoot(project);
    if (projectRoot) {
      const runtimeRoot = gitCheckoutRoot(runtime);
      return runtimeRoot === projectRoot ? null : runtimeRoot || canonicalPath(runtime);
    }
    const relative = path.relative(canonicalPath(project), canonicalPath(runtime));
    return !relative || !relative.startsWith("..") && !path.isAbsolute(relative) ? null : canonicalPath(runtime);
  }
  function sharedTreeRuntimeRefusal(ticket, projectPath, runtimeCwd, worktreeIsolation = true) {
    if (!runtimeCwd) return null;
    if (staleWorktreeCwdWarning(runtimeCwd, projectPath, true)) {
      return `prepare dispatch: refused ${ticket.ref}; sharedTree:true requires the spawning runtime to be rooted in the declared project checkout. This runtime is an isolated linked worktree. Record the follow-up on the owning ticket; the orchestration session must dispatch it.`;
    }
    const foreignRoot = sharedTreeForeignRuntimeRoot(projectPath, runtimeCwd);
    if (!foreignRoot) return null;
    const remedy = worktreeIsolation ? `Dispatch it without sharedTree so the board provisions an isolated worktree of ${projectPath}, or dispatch it from a session rooted in ${projectPath}.` : `Worktree isolation is disabled on this board, so every dispatch runs in the shared tree; dispatch it from a session rooted in ${projectPath}.`;
    return `prepare dispatch: refused ${ticket.ref}; sharedTree:true requires the spawning runtime to be rooted in the declared project checkout ${projectPath}, but this runtime is rooted in ${foreignRoot}. A shared-tree spawn carries no isolation and no cwd, so the executor would inherit ${foreignRoot} and fail its worktree preflight. ${remedy}`;
  }
  function namedDispatchCheckout(ticket, projectPath, worktree, sharedTree = false) {
    const requested = String(worktree || "").trim();
    const project = String(projectPath || "").trim();
    const refused = `prepare dispatch: refused ${ticket.ref}; worktree "${requested}"`;
    if (!path.isAbsolute(requested)) throw new Error(`${refused} must be an absolute path to the checkout of ${project}.`);
    if (!fs.existsSync(requested)) throw new Error(`${refused} does not exist. Pass the absolute path of ${project}, or omit worktree.`);
    let paths = null;
    try {
      const repository = canonicalPath(gitOutput(project, ["rev-parse", "--show-toplevel"]));
      const named = canonicalPath(gitOutput(requested, ["rev-parse", "--show-toplevel"]));
      paths = {
        repository,
        worktree: named,
        commonGitDirectory: gitDirectory(named, gitOutput(named, ["rev-parse", "--git-common-dir"])),
        repositoryGitDirectory: gitDirectory(repository, gitOutput(repository, ["rev-parse", "--git-common-dir"]))
      };
    } catch (_) {
      paths = null;
    }
    if (!paths) {
      const canonicalProject = project && fs.existsSync(project) ? canonicalPath(project) : project;
      if (!project || gitCheckoutRoot(project) || canonicalPath(requested) !== canonicalProject) {
        throw new Error(`${refused} is not a Git checkout of the registered project ${project}. Pass the absolute path of ${project}, or omit worktree.`);
      }
      return canonicalProject;
    }
    if (paths.commonGitDirectory !== paths.repositoryGitDirectory) {
      throw new Error(`${refused} is not a checkout of the registered project ${project}; it resolves to ${paths.worktree}, another repository. Pass the absolute path of ${project}, or dispatch the ticket on the board that owns ${paths.worktree}.`);
    }
    if (paths.worktree !== paths.repository) {
      const remedy = sharedTree ? `sharedTree:true binds the shared checkout ${paths.repository}; pass worktree:"${paths.repository}", or omit sharedTree so the board provisions an isolated worktree.` : `An ordinary dispatch provisions its own isolated worktree; omit worktree, or resume a live claim in ${paths.worktree} with claimHolder, recoveryEvidence and worktree.`;
      throw new Error(`${refused} is a linked worktree of ${project} (${paths.worktree}), not its shared checkout ${paths.repository}. ${remedy}`);
    }
    return paths.repository;
  }
  function dispatchPreparationAttribution(opts) {
    return {
      sessionId: opts?.sessionId ? String(opts.sessionId) : null,
      surface: String(opts?.source || opts?.transport || "store")
    };
  }
  function sharedTreeArtifactRequested(ticket) {
    return String(ticket && ticket.description || "").split(/\r?\n/).some((line) => line.trim() === SHARED_TREE_ARTIFACT_MARKER);
  }
  function categoryArtifactRoot(category, scope) {
    const normalizedScope = commitScope.scopedPaths([scope]);
    if (normalizedScope.length !== 1 || !commitScope.validateRelativeScopes(normalizedScope).ok) return null;
    const roots = normalizeArtifactRoots(category && category.artifactRoots);
    return roots.find((root) => commitScope.isInScope(normalizedScope[0], [root])) || null;
  }
  function sharedTreeArtifactMode(ticket) {
    const state = dispatchState(ticket);
    return Boolean(state && state.sharedTree === true && state.artifactMode === true && typeof state.artifactRoot === "string" && state.artifactRoot && typeof state.artifactScope === "string" && state.artifactScope);
  }
  function dirtyPathKey(file) {
    const normalized = String(file || "").replace(/\\/g, "/");
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  }
  function artifactPathIdentity(root, file) {
    const absolute = path.resolve(root, file);
    let stat;
    try {
      stat = fs.lstatSync(absolute, { bigint: true });
    } catch (error) {
      if (error && error.code === "ENOENT") return "missing";
      throw error;
    }
    let kind = "other";
    if (stat.isFile()) kind = "file";
    else if (stat.isSymbolicLink()) kind = "symlink";
    else if (stat.isDirectory()) kind = "directory";
    let content = null;
    if (kind === "file" || kind === "symlink") {
      content = execFileSync("git", ["hash-object", "--no-filters", "--", file], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true
      }).trim();
    }
    return [kind, stat.mode, stat.size, stat.dev, stat.ino, content].map((value) => String(value == null ? "" : value)).join(":");
  }
  class DirtyBaselinePathCapError extends Error {
    pathCount;
    constructor(pathCount) {
      super(`artifact dirty baseline has ${pathCount} paths, over the ${ARTIFACT_BASELINE_MAX_PATHS}-path cap`);
      this.name = "DirtyBaselinePathCapError";
      this.pathCount = pathCount;
    }
  }
  function artifactIndexStates(root, files) {
    const indexStates = /* @__PURE__ */ new Map();
    const uniqueFiles = Array.from(new Set(files));
    const batchSize = 250;
    for (let offset = 0; offset < uniqueFiles.length; offset += batchSize) {
      const output = execFileSync("git", ["ls-files", "--stage", "-z", "--", ...uniqueFiles.slice(offset, offset + batchSize)], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true
      });
      for (const entry of output.split("\0")) {
        if (!entry) continue;
        const separator = entry.indexOf("	");
        if (separator < 0) continue;
        const file = entry.slice(separator + 1).replace(/\\/g, "/");
        const key = dirtyPathKey(file);
        indexStates.set(key, `${indexStates.get(key) || ""}${entry}\0`);
      }
    }
    return indexStates;
  }
  function artifactWorkingState(slug, options) {
    const meta = readMeta(slug);
    if (!meta || !meta.path) throw new Error("the board project path is unavailable");
    const output = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd: meta.path,
      encoding: "utf8",
      windowsHide: true
    });
    const raw = output.split("\0");
    const states = [];
    for (let index = 0; index < raw.length; index++) {
      const entry = raw[index];
      if (!entry) continue;
      const status = entry.slice(0, 2);
      const file = entry.slice(3).replace(/\\/g, "/");
      if (file) states.push({ file, status });
      if (status.includes("R") || status.includes("C")) {
        const previous = raw[++index];
        if (previous) states.push({ file: previous.replace(/\\/g, "/"), status: `${status}:source` });
      }
    }
    if (options?.allowLarge !== true && states.length > ARTIFACT_BASELINE_MAX_PATHS) {
      throw new DirtyBaselinePathCapError(states.length);
    }
    const indexStates = artifactIndexStates(meta.path, states.map((entry) => entry.file));
    return states.map((entry) => {
      const identity = crypto.createHash("sha256").update(JSON.stringify({
        status: entry.status,
        index: indexStates.get(dirtyPathKey(entry.file)) || "",
        worktree: artifactPathIdentity(meta.path, entry.file)
      })).digest("hex");
      return { path: entry.file, identity };
    }).sort((left, right) => left.path.localeCompare(right.path));
  }
  function captureDirtyBaseline(slug) {
    try {
      return { baseline: artifactWorkingState(slug), warning: null };
    } catch (error) {
      if (error instanceof DirtyBaselinePathCapError) {
        return {
          baseline: null,
          warning: `dirty baseline has ${error.pathCount} paths, over the ${ARTIFACT_BASELINE_MAX_PATHS}-path cap; no inherited-path exemption for this dispatch`
        };
      }
      const detail = String(error?.stderr || error?.message || error).trim();
      return {
        baseline: null,
        warning: `dirty baseline could not be recorded: ${detail}; no inherited-path exemption for this dispatch`
      };
    }
  }
  function postDispatchWorkingState(slug, state) {
    const baselineEntries = Array.isArray(state?.dirtyBaseline) ? state.dirtyBaseline : Array.isArray(state?.workingTreeDirtyBaseline) ? state.workingTreeDirtyBaseline : null;
    if (!baselineEntries) {
      return {
        working: commitScope.workingPaths(readMeta(slug)?.path || ""),
        preExisting: [],
        baselineRecorded: false
      };
    }
    const baselineByPath = new Map(baselineEntries.map((entry) => [dirtyPathKey(entry.path), entry]));
    const currentEntries = artifactWorkingState(slug, { allowLarge: true });
    const currentByPath = new Map(currentEntries.map((entry) => [dirtyPathKey(entry.path), entry]));
    const working = /* @__PURE__ */ new Set();
    const preExisting = /* @__PURE__ */ new Set();
    for (const entry of baselineEntries) {
      const currentEntry = currentByPath.get(dirtyPathKey(entry.path));
      if (currentEntry?.identity === entry.identity) preExisting.add(entry.path);
      else working.add(entry.path);
    }
    for (const entry of currentEntries) {
      const baselineEntry = baselineByPath.get(dirtyPathKey(entry.path));
      if (!baselineEntry || baselineEntry.identity !== entry.identity) working.add(entry.path);
    }
    return {
      working: Array.from(working).sort(),
      preExisting: Array.from(preExisting).sort(),
      baselineRecorded: true
    };
  }
  function captureArtifactBaseline(slug, scope) {
    const meta = readMeta(slug);
    if (!meta || !meta.path) throw new Error("prepare dispatch: shared-tree artifact mode requires a board project path.");
    const resolution = commitScope.validateScopeResolution(meta.path, [scope], { inspectDescendants: true });
    if (!resolution.ok) {
      const rejected = (resolution.indirect && resolution.indirect.length ? resolution.indirect : resolution.outside).join(", ");
      throw new Error(`prepare dispatch: artifact scope must be a direct path inside the board project: ${rejected}`);
    }
    try {
      return artifactWorkingState(slug);
    } catch (error) {
      const detail = error && error.message ? ` ${error.message}` : "";
      throw new Error(`prepare dispatch: shared-tree artifact mode requires a readable Git working tree.${detail}`);
    }
  }
  function artifactScopeCheck(slug, ticket, state) {
    if (!Array.isArray(state.artifactDirtyBaseline) || state.artifactDirtyBaseline.some((entry) => !entry || typeof entry.path !== "string" || typeof entry.identity !== "string")) {
      return {
        ok: false,
        reason: "artifact_baseline_missing",
        message: `${ticket.ref} has no content-aware dispatch-time dirty baseline. Release it and dispatch again before closing the artifact.`
      };
    }
    const approvedRoot = categoryArtifactRoot({ artifactRoots: [state.artifactRoot] }, state.artifactScope);
    if (!approvedRoot) {
      return {
        ok: false,
        reason: "artifact_scope_violation",
        message: `${ticket.ref} artifact scope is outside its dispatch-time approved root. Release it and dispatch again.`
      };
    }
    const meta = readMeta(slug);
    const resolution = meta && meta.path ? commitScope.validateScopeResolution(meta.path, [state.artifactScope], { inspectDescendants: true }) : { ok: false, reason: "scope_unavailable", indirect: [] };
    if (!resolution.ok) {
      const indirection = resolution.reason === "filesystem_indirection";
      return {
        ok: false,
        reason: indirection ? "artifact_scope_indirection" : "artifact_scope_unavailable",
        message: indirection ? `${ticket.ref} artifact scope contains filesystem indirection: ${resolution.indirect.join(", ")}. Replace it with direct in-project paths or release the ticket.` : `${ticket.ref} cannot resolve the shared-tree artifact scope directly inside the project. Release it and dispatch again.`,
        ...indirection ? { indirectPaths: resolution.indirect } : {}
      };
    }
    let current;
    try {
      current = artifactWorkingState(slug);
    } catch (_) {
      return {
        ok: false,
        reason: "artifact_scope_unavailable",
        message: `${ticket.ref} cannot verify the shared-tree artifact scope. Release it and dispatch again from a readable Git working tree.`
      };
    }
    const baseline = new Map(state.artifactDirtyBaseline.map((entry) => [dirtyPathKey(entry.path), entry]));
    const currentByPath = new Map(current.map((entry) => [dirtyPathKey(entry.path), entry]));
    const changed = /* @__PURE__ */ new Set();
    for (const entry of state.artifactDirtyBaseline) {
      if (commitScope.isInScope(entry.path, [state.artifactScope])) continue;
      const now = currentByPath.get(dirtyPathKey(entry.path));
      if (!now || now.identity !== entry.identity) changed.add(entry.path);
    }
    for (const entry of current) {
      if (!baseline.has(dirtyPathKey(entry.path)) && !commitScope.isInScope(entry.path, [state.artifactScope])) changed.add(entry.path);
    }
    const outside = Array.from(changed).sort();
    if (!outside.length) return { ok: true };
    return {
      ok: false,
      reason: "artifact_scope_violation",
      message: `${ticket.ref} changed paths outside artifact scope ${state.artifactScope}: ${outside.join(", ")}. Revert those changes or release the ticket instead of closing it.`,
      unscopedPaths: outside
    };
  }
  function activeDispatchRoute(ticket) {
    const state = dispatchState(ticket);
    if (!state || state.terminalAt || !ticket.dispatchNonce) return null;
    return normalizeRoute(state.route);
  }
  function rederiveUnlaunchedPreparedRoute(ticket, project) {
    const state = dispatchState(ticket);
    if (!state || state.recovery || state.terminalAt || state.outcome !== "prepared" || state.launchedAt || state.boundAt || state.claimedAt || !ticket.dispatchNonce) return;
    let requestedCategory = ticketCategory(ticket);
    if (requestedCategory == null && ticket.complexity != null) requestedCategory = legacyCategoryForComplexity(ticket.complexity);
    let category = requestedCategory == null ? null : getCategory(requestedCategory, { project });
    if (!category || !category.enabled) category = getCategory("general", { project });
    if (!category) return;
    const resolved = resolveTicketRoute(ticket, category);
    ticket.model = resolved.model;
    ticket.effort = resolved.effort;
    ticket.exec = execProjection(resolved.exec);
  }
  function stampDispatchEvent(ticket, source, now) {
    ticket.lastEventType = "dispatch";
    ticket.lastEventSource = source || "store";
    ticket.updatedAt = now || (/* @__PURE__ */ new Date()).toISOString();
  }
  function pulseDispatchState(state) {
    if (!state) return null;
    if (state.terminalAt) return state.outcome || "terminal";
    if (state.claimedAt) return "claimed";
    if (state.boundAt) return "bound";
    if (state.launchedAt) return "launched";
    return state.outcome || "prepared";
  }
  const PRE_RUNTIME_DISPATCH_OUTCOMES = /* @__PURE__ */ new Set(["prepared", "launched"]);
  function supersedableUnboundAttempt(ticket, state) {
    return Boolean(
      state && PRE_RUNTIME_DISPATCH_OUTCOMES.has(state.outcome) && !state.terminalAt && !state.boundAt && !state.agentId && !state.claimedAt && !(ticket?.claim && ticket.claim.by) && !ticket?.checkpoint && ticket?.dispatchNonce
    );
  }
  function strandedBoundAttempt(ticket, state) {
    if (!state || !ticket?.dispatchNonce || !PRE_RUNTIME_DISPATCH_OUTCOMES.has(state.outcome)) return false;
    if (state.terminalAt || state.claimedAt || ticket.claim?.by || ticket.checkpoint) return false;
    if (state.worktreeBindingSource === "worktree-create" && state.worktree && !state.worktreeCreationCompletedAt) return true;
    const boundMs = Date.parse(state.boundAt);
    return Number.isFinite(boundMs) && Date.now() - boundMs >= claimIdleMs();
  }
  function hostTaskFailureRuntime(state, taskId) {
    const id = String(taskId || "").trim();
    if (!id) return null;
    if (String(state?.agentId || "").trim() === id) return "agentId";
    if (String(state?.agentName || "").trim() === id) return "agentName";
    return null;
  }
  function hostTaskFailureRetirableAttempt(ticket, state, taskId) {
    if (!state || !ticket?.dispatchNonce || !PRE_RUNTIME_DISPATCH_OUTCOMES.has(state.outcome)) return false;
    if (state.terminalAt || state.claimedAt || ticket.claim?.by || ticket.checkpoint) return false;
    return Boolean(hostTaskFailureRuntime(state, taskId));
  }
  function evidenceRetirableAttempt(ticket, state, taskId) {
    return supersedableUnboundAttempt(ticket, state) || strandedBoundAttempt(ticket, state) || hostTaskFailureRetirableAttempt(ticket, state, taskId);
  }
  function describeMinutes(ms) {
    const minutes = Math.max(1, Math.round(ms / 6e4));
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  function boundRuntimeBlocker(state, taskId) {
    if (state?.worktreeBindingSource === "worktree-create" && state.worktree && !state.worktreeCreationCompletedAt) {
      return "bound by WorktreeCreate without a completed checkout identity and is immediately retirable on recovery evidence";
    }
    const mismatch = String(taskId || "").trim() ? ", and the recoveryTaskId passed names no runtime this attempt ever bound, so it is evidence about some other launch" : "";
    const boundMs = Date.parse(state?.boundAt);
    if (!Number.isFinite(boundMs)) return `bound to a runtime${mismatch}`;
    const waited = Date.now() - boundMs;
    return `bound to a runtime ${describeMinutes(waited)} ago and still unclaimed, which becomes retirable on evidence in ${describeMinutes(claimIdleMs() - waited)} unless its terminal hook fires first${mismatch}`;
  }
  function evidenceSupersessionBlocker(ticket, state, taskId) {
    if (!state || !ticket?.dispatchNonce) return "not an active attempt";
    if (state.terminalAt) return `already terminal (${state.outcome || "terminal"})`;
    if (ticket.claim?.by) return `claimed by ${ticket.claim.by}`;
    if (state.claimedAt) return "claimed";
    if (ticket.checkpoint) return "checkpointed";
    if (state.boundAt || state.agentId) return boundRuntimeBlocker(state, taskId);
    return `in unrecognized state ${pulseDispatchState(state)}`;
  }
  function retirePreparedCompatibilityStaleAttempt(slug, ticket, source = "tokened-claim-refusal") {
    const state = dispatchState(ticket);
    if (!state || state.terminalAt || !ticket?.dispatchNonce) return ticket;
    const previousStatus = ticket.status;
    setDispatchTerminal(ticket, "failed", source, {
      slug,
      failureShape: "prepared_compatibility_stale"
    });
    ticket.dispatchNonce = null;
    ticket.dispatchExecutor = null;
    if (!ticket.submission) ticket.status = "todo";
    if (ticket.status !== previousStatus) ticket.statusTransition = { from: previousStatus, to: ticket.status, at: (/* @__PURE__ */ new Date()).toISOString() };
    stampDispatchEvent(ticket, source);
    putTicket(slug, ticket);
    return ticket;
  }
  function preparedCompatibilityHasProvenMismatch(state, currentInstall) {
    return currentInstall.ok === true && (currentInstall.installPath !== state.preparedCompatibility.pluginInstall || currentInstall.identity !== state.preparedCompatibility.identity);
  }
  function supersedeUnboundAttempt(slug, idOrRef, opts) {
    const evidence = String(opts?.evidence || "").trim();
    const taskId = String(opts?.taskId || "").trim();
    if (!evidence) return { ok: false, reason: "recovery_evidence_required", message: "Superseding an unbound dispatch attempt requires observed failure evidence." };
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      const state = dispatchState(ticket);
      if (!evidenceRetirableAttempt(ticket, state, taskId)) {
        const nothingInFlight = !ticket?.claim?.by && (!ticket?.dispatchNonce || !state || Boolean(state.terminalAt));
        const tail = nothingInFlight ? ` No recovery is needed: nothing is in flight on ${ticket?.ref || idOrRef}, so dispatch it again without recoveryEvidence.` : ticket?.claim?.by && hostTaskFailureRuntime(state, taskId) ? ` ${forcedClaimReleaseGuidance(String(ticket?.ref || idOrRef), ticket.claim.by)}` : " Anything past that waits for its own terminal record.";
        return {
          ok: false,
          reason: "unclaimed_launch_not_supersedable",
          ticket,
          message: `${ticket?.ref || idOrRef} cannot be superseded on recovery evidence because its dispatch is ${evidenceSupersessionBlocker(ticket, state, taskId)}. Evidence retires an attempt whose runtime is gone: one that minted a token and never reached a runtime, one bound and unclaimed past the claim-idle backstop, or one whose own bound runtime is the failed task in a host task-failure notification, passed as recoveryTaskId.${tail}`
        };
      }
      const failureShape = strandedBoundAttempt(ticket, state) ? "stranded_bound_launch_superseded" : supersedableUnboundAttempt(ticket, state) ? "unclaimed_launch_superseded" : "host_task_failure_superseded";
      setDispatchTerminal(ticket, "failed", opts?.source || "control-plane-unclaimed-launch-supersession", {
        slug,
        failureShape
      });
      const attempt = state.attempts?.at(-1);
      if (attempt) {
        attempt.recoveryEvidence = evidence;
        if (hostTaskFailureRuntime(state, taskId)) attempt.recoveryTaskId = taskId;
      }
      ticket.dispatchNonce = null;
      ticket.dispatchExecutor = null;
      const previousStatus = ticket.status;
      if (!ticket.submission) ticket.status = "todo";
      if (ticket.status !== previousStatus) ticket.statusTransition = { from: previousStatus, to: ticket.status, at: (/* @__PURE__ */ new Date()).toISOString() };
      stampDispatchEvent(ticket, opts?.source || "control-plane-unclaimed-launch-supersession");
      putTicket(slug, ticket);
      return { ok: true, ticket };
    });
  }
  function isolatedDispatchWorktreeMissing(state) {
    const worktree = String(state?.worktree || "").trim();
    return state?.sharedTree === false && Boolean(worktree) && !fs.existsSync(worktree);
  }
  function isolatedDispatchWithMissingWorktree(agentName) {
    const target = String(agentName || "").trim();
    if (!target) return null;
    for (const project of listProjects({ all: true })) {
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (!state || state.agentName !== target || !isolatedDispatchWorktreeMissing(state)) continue;
        return { slug: project.slug, id: ticket.id, ref: ticket.ref, worktree: state.worktree };
      }
    }
    return null;
  }
  function terminalDispatchTarget(agentName) {
    const target = String(agentName || "").trim();
    if (!target) return null;
    let terminal = null;
    for (const project of listProjects({ all: true })) {
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (!state || state.agentName !== target || !state.terminalAt || state.outcome !== "died" && ticket.claim?.by) continue;
        terminal = { slug: project.slug, id: ticket.id, ref: ticket.ref, outcome: state.outcome, terminalAt: state.terminalAt };
      }
    }
    return terminal;
  }
  function terminalDispatchForIdle(identity) {
    const sessionId = String(identity?.sessionId || "").trim();
    const agentId = String(identity?.agentId || "").trim();
    const agentName = String(identity?.agentName || "").trim();
    const executor = String(identity?.executor || "").trim();
    if (!agentId && !agentName) return null;
    const candidates = [];
    for (const project of listProjects({ all: true })) {
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (!state || !state.terminalAt || ticket.claim?.by) continue;
        const byId = Boolean(agentId && state.agentId && String(state.agentId) === agentId);
        const byName = Boolean(agentName && state.agentName && String(state.agentName) === agentName);
        if (!byId && !byName) continue;
        candidates.push({
          byId,
          corroboration: (sessionId && String(state.sessionId || "") === sessionId ? 1 : 0) + (executor && String(state.executor || "") === executor ? 1 : 0),
          match: { slug: project.slug, id: ticket.id, ref: ticket.ref, outcome: state.outcome, terminalAt: state.terminalAt }
        });
      }
    }
    const sole = soleIdleCandidate(candidates);
    return sole ? sole.match : null;
  }
  function soleIdleCandidate(candidates) {
    if (candidates.length < 2) return candidates[0] || null;
    for (const pool of [candidates.filter((candidate) => candidate.byId), candidates]) {
      if (!pool.length) continue;
      if (pool.length === 1) return pool[0];
      const best = pool.reduce((top, candidate) => Math.max(top, candidate.corroboration), 0);
      const narrowed = pool.filter((candidate) => candidate.corroboration === best);
      if (narrowed.length === 1) return narrowed[0];
    }
    return null;
  }
  function appendDispatchAttempt(state, outcome, source, failureShape, at, commit, release) {
    const route = state && state.route && typeof state.route === "object" ? state.route : {};
    const attempts = Array.isArray(state.attempts) ? state.attempts.slice() : [];
    const terminalSource = source || "store";
    attempts.push({
      route: normalizeRoute(route),
      executor: state.executor || null,
      sessionId: state.sessionId || null,
      agentId: state.agentId || null,
      agentName: state.agentName || null,
      tokenPrefix: state.tokenPrefix || null,
      preparedAt: state.preparedAt || null,
      launchedAt: state.launchedAt || null,
      boundAt: state.boundAt || null,
      claimedAt: state.claimedAt || null,
      sharedTree: state.sharedTree === true,
      outcome,
      failureShape,
      source: terminalSource,
      terminalAt: at,
      terminalSource,
      ...commit ? { commit } : {},
      ...release?.kind ? { release } : {}
    });
    state.attempts = attempts.slice(-8);
  }
  function attemptCommit(ticket, opts) {
    return opts?.commit || ticket?.checkpoint?.commit || ticket?.submission?.commit || null;
  }
  function captureTerminalWorktreeRevision(slug, state, at) {
    if (!slug || state?.sharedTree !== false || !state.worktree || !state.worktreeGitDirectory || !state.worktreeCommonGitDirectory) return;
    const facts = immutableWorktreeFacts(slug, state.worktree);
    if (!facts || facts.worktree !== canonicalPath(state.worktree) || facts.gitDirectory !== canonicalPath(state.worktreeGitDirectory) || facts.commonGitDirectory !== canonicalPath(state.worktreeCommonGitDirectory) || facts.checkoutInstance !== String(state.worktreeCheckoutInstance || "")) return;
    state.terminalWorktreeRevision = facts.revision;
    state.terminalWorktreeObservedAt = at;
  }
  function sameRevision(left, right) {
    const first = String(left || "").trim().toLowerCase();
    const second = String(right || "").trim().toLowerCase();
    if (first.length < 7 || second.length < 7) return false;
    return first.startsWith(second) || second.startsWith(first);
  }
  function reviewCandidateTreeRefusal(slug, ticket) {
    const state = dispatchState(ticket);
    if (state?.reviewTarget?.candidate?.source !== "git") return null;
    const candidate = String(state.baseCommit || "").trim();
    if (!candidate) return null;
    const worktree = String(state.worktree || "").trim();
    const observed = worktree ? immutableWorktreeFacts(slug, worktree)?.revision : null;
    if (!observed) {
      return {
        ok: false,
        reason: "review_tree_unobservable",
        message: `${ticket.ref} reviews candidate ${candidate} and its checkout cannot be read, so nothing can show the verdict was formed on that commit. Do not close it: comment what you verified and release ${ticket.ref} with kind \`technical_blocker\` so the orchestrator dispatches the review again into a readable isolated checkout.`
      };
    }
    if (sameRevision(observed, candidate)) return null;
    return {
      ok: false,
      reason: "review_tree_mismatch",
      message: `${ticket.ref} cannot close: its checkout is on ${observed} rather than the candidate ${candidate}, so this verdict is about a different tree. A review ENDS on its candidate. Run \`git -C ${worktree} checkout --detach ${candidate}\`, re-run the declared verify there, then close. Comparing against the integration branch never needs HEAD to move: use \`git diff ${candidate}...main\` or \`git show\`.`
    };
  }
  const CONTEXT_EXHAUSTION_REASON = /\bcontext(?:\s+window)?\s+exhaust(?:ion|ed)\b/i;
  function contextExhaustionRelease(release) {
    if (!release || release.kind === "oracle") return false;
    return CONTEXT_EXHAUSTION_REASON.test(String(release.reason || ""));
  }
  function setDispatchTerminal(ticket, outcome, source, opts) {
    const state = dispatchState(ticket);
    if (!state) return;
    const at = (/* @__PURE__ */ new Date()).toISOString();
    captureTerminalWorktreeRevision(opts?.slug, state, at);
    const release = opts?.releaseKind ? {
      kind: opts.releaseKind,
      reason: opts.releaseReason || null,
      evidence: opts.releaseEvidence || null
    } : null;
    const attemptStart = state.claimedAt || state.boundAt || state.launchedAt || state.preparedAt || null;
    const hostSleep = opts?.hostSleep || defaultHostSleep();
    const failureShape = contextExhaustionRelease(release) ? "context_exhaustion" : opts?.failureShape || release?.kind || classifyDispatchFailure(opts?.error, {
      hostSleptDuring: () => Boolean(attemptStart) && hostSleep.sleptDuring(attemptStart, at)
    });
    state.outcome = outcome;
    state.failureShape = failureShape;
    state.terminalAt = at;
    state.terminalSource = source || "store";
    appendDispatchAttempt(state, outcome, source, failureShape, at, attemptCommit(ticket, opts), release);
    delete state.supersededTokens;
  }
  function appendReworkEvent(ticket, kind, details) {
    const dispatch = dispatchState(ticket);
    const route = dispatch && dispatch.route && typeof dispatch.route === "object" ? dispatch.route : {};
    const at = details.at || (/* @__PURE__ */ new Date()).toISOString();
    if (!Array.isArray(ticket.reworkEvents)) ticket.reworkEvents = [];
    ticket.reworkEvents.push({
      kind,
      at,
      source: details.source || "store",
      by: details.by || null,
      fromStatus: details.fromStatus || null,
      toStatus: details.toStatus || null,
      attempt: dispatch ? {
        agentId: dispatch.agentId || null,
        agentName: dispatch.agentName || null,
        route: { model: route.model || null, effort: route.effort || null },
        preparedAt: dispatch.preparedAt || null,
        launchedAt: dispatch.launchedAt || null,
        boundAt: dispatch.boundAt || null,
        claimedAt: dispatch.claimedAt || null,
        terminalAt: dispatch.terminalAt || at,
        outcome: dispatch.outcome || null
      } : null
    });
  }
  function dispatchTokenDigest(token) {
    return crypto.createHash("sha256").update(normalizeDispatchToken(token)).digest("hex");
  }
  function isSupersededDispatchToken(ticket, token) {
    const state = dispatchState(ticket);
    if (!state || !token || dispatchTokenMatches(ticket.dispatchNonce, token)) return false;
    return Array.isArray(state.supersededTokens) && state.supersededTokens.some((entry) => entry.digest === dispatchTokenDigest(token));
  }
  function routingPolicyAffectsTicket(ticket, categoryIds) {
    if (ticket?.route != null) return false;
    if (!Array.isArray(categoryIds) || !categoryIds.length) return true;
    const affected = new Set(categoryIds.map(normalizeCategoryId));
    if (affected.has("general")) return true;
    let category = ticketCategory(ticket);
    if (category == null && ticket && ticket.complexity != null) category = legacyCategoryForComplexity(ticket.complexity);
    return category != null && affected.has(normalizeCategoryId(category));
  }
  function refreshPreparedDispatches(handle, projects, categoryIds, options) {
    const projectList = Array.from(new Set((projects || []).filter(Boolean)));
    const refreshed = { superseded: 0, stamped: 0 };
    if (!projectList.length) return refreshed;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    for (const project of projectList) {
      for (const row of handle.prepare("SELECT data FROM tickets WHERE project = ?").all(project)) {
        let ticket;
        try {
          ticket = JSON.parse(row.data);
        } catch (_) {
          continue;
        }
        if (!routingPolicyAffectsTicket(ticket, categoryIds)) continue;
        const state = dispatchState(ticket);
        if (!state || state.terminalAt || !ticket.dispatchNonce) continue;
        const active = Boolean(state.launchedAt || state.boundAt || state.claimedAt || ticket.claim && ticket.claim.by || options?.preservePrepared);
        if (active) {
          state.policyChangedAt = now;
          stampDispatchEvent(ticket, "routing-policy", now);
          db.putRow(handle, "tickets", ticketStorageRow(project, ticket));
          refreshed.stamped += 1;
          continue;
        }
        if (state.outcome !== "prepared") continue;
        const supersededTokens = Array.isArray(state.supersededTokens) ? state.supersededTokens.slice() : [];
        supersededTokens.push({
          digest: dispatchTokenDigest(ticket.dispatchNonce),
          tokenPrefix: dispatchTokenPrefix(ticket.dispatchNonce),
          at: now
        });
        state.supersededTokens = supersededTokens.slice(-8);
        const attempts = Array.isArray(state.attempts) ? state.attempts.slice() : [];
        attempts.push({
          route: normalizeRoute(state.route),
          executor: state.executor || canonicalPreparedDispatchExecutor(ticket),
          tokenPrefix: state.tokenPrefix || dispatchTokenPrefix(ticket.dispatchNonce),
          preparedAt: state.preparedAt || null,
          launchedAt: null,
          outcome: "policy-changed",
          terminalAt: now,
          terminalSource: "routing-policy"
        });
        state.attempts = attempts.slice(-8);
        state.outcome = "policy-changed";
        state.terminalAt = now;
        state.terminalSource = "routing-policy";
        state.policyChangedAt = now;
        delete state.executor;
        delete ticket.dispatchNonce;
        delete ticket.dispatchExecutor;
        stampDispatchEvent(ticket, "routing-policy", now);
        db.putRow(handle, "tickets", ticketStorageRow(project, ticket));
        refreshed.superseded += 1;
      }
    }
    return refreshed;
  }
  function expiredPreparedDispatch(state, now) {
    if (!state || state.outcome !== "prepared" || state.terminalAt || state.launchedAt || state.boundAt || state.claimedAt) return false;
    const preparedAt = Date.parse(state.preparedAt);
    return Number.isFinite(preparedAt) && now - preparedAt > preparedDispatchTtlMs();
  }
  function storedDispatchRefusal(slug, ticket) {
    if (!ticket || !slug || !projectRoutingEnabled(slug)) return null;
    const ref = ticket.ref;
    if (unscopedWriteCannotAutoApprove(ticket, { dispatchReadOnly, normalizeFiles, autoApproveScope: boardConfig(slug)?.autoApproveScope })) {
      return {
        code: "no_declared_scope",
        reason: unscopedWriteRefusal(ref),
        next: `Declare the files ${ref} writes (update ${ref} files), or dispatch with allowUnscoped:true to accept an unscoped run.`,
        override: "allowUnscoped"
      };
    }
    const repeatFailure = repeatNoCommitDispatchError(ticket, dispatchState(ticket));
    if (repeatFailure) {
      return {
        code: "repeat_no_commit_failure",
        reason: repeatFailure,
        next: `Read ${ref}'s recorded release reasons and correct or split the ticket, then dispatch with allowRepeatFailure:true when a repeat is intentional.`,
        override: "allowRepeatFailure"
      };
    }
    const review = reviewTargetStoredState(slug, ticket);
    if (review?.refusal) return review.refusal;
    return null;
  }
  const DISPATCH_PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };
  function dispatchPriorityRank(priority) {
    const key = String(priority || "").toLowerCase();
    return Object.prototype.hasOwnProperty.call(DISPATCH_PRIORITY_RANK, key) ? DISPATCH_PRIORITY_RANK[key] ?? 9 : 9;
  }
  function dispatchInFlight(state, now = Date.now()) {
    return Boolean(state && state.outcome && !state.terminalAt && !expiredPreparedDispatch(state, now));
  }
  function higherPriorityReadyWork(ticket, readySet, now = Date.now()) {
    if (!ticket) return [];
    const rank = dispatchPriorityRank(ticket.priority);
    return (Array.isArray(readySet) ? readySet : []).filter((candidate) => candidate && candidate.id !== ticket.id && candidate.ref !== ticket.ref).filter((candidate) => dispatchPriorityRank(candidate.priority) < rank).filter((candidate) => candidate.status !== "awaiting-oracle" && candidate.status !== "awaiting-user").filter((candidate) => !dispatchInFlight(dispatchState(candidate), now)).sort((left, right) => dispatchPriorityRank(left.priority) - dispatchPriorityRank(right.priority) || String(left.createdAt).localeCompare(String(right.createdAt))).map((candidate) => ({ ref: candidate.ref, priority: candidate.priority }));
  }
  function dispatchPriorityBypass(ticket, readySet, now = Date.now()) {
    if (dispatchState(ticket)?.priorityOverride) return [];
    return higherPriorityReadyWork(ticket, readySet, now);
  }
  const PRIORITY_NOTICE_REF_LIMIT = 8;
  function priorityBypassNotice(ticket, readySet, now = Date.now()) {
    const waiting = dispatchPriorityBypass(ticket, readySet, now);
    if (!waiting.length) return null;
    const listed = waiting.slice(0, PRIORITY_NOTICE_REF_LIMIT).map((item) => `${item.ref} (${item.priority})`).join(", ");
    const more = waiting.length > PRIORITY_NOTICE_REF_LIMIT ? `, and ${waiting.length - PRIORITY_NOTICE_REF_LIMIT} more` : "";
    return `dispatch priority: ${String(ticket?.ref || "this ticket")} is ${String(ticket?.priority || "unprioritized")} priority, but unblocked ready work at a higher priority is waiting undispatched: ${listed}${more}. The board hands work out urgent, then high, then normal, then low; dispatch those first. When this ticket is the right call anyway (the user named it, or a listed ticket is blocked in practice), pass priorityOverride with that reason on the dispatch so the board records it.`;
  }
  function recentNoCommitAttemptSelection(state) {
    const attempts = Array.isArray(state?.attempts) ? state.attempts : [];
    const recent = [];
    const rounds = /* @__PURE__ */ new Set();
    let skippedUnbound = 0;
    for (let index = attempts.length - 1; index >= 0; index -= 1) {
      const attempt = attempts[index];
      if (!attempt?.terminalAt || attempt.release?.kind === "handback" || attempt.release?.kind === "oracle") continue;
      const round = String(attempt.preparedAt || attempt.tokenPrefix || attempt.terminalAt);
      if (rounds.has(round)) continue;
      rounds.add(round);
      if (attempt.boundAt == null && attempt.claimedAt == null) {
        skippedUnbound += 1;
        continue;
      }
      recent.unshift(attempt);
      if (recent.length === 2) break;
    }
    return {
      attempts: recent.length === 2 && recent.every((attempt) => attempt.outcome !== "submitted" && !attempt.commit) ? recent : [],
      skippedUnbound
    };
  }
  function recentNoCommitAttempts(state) {
    return recentNoCommitAttemptSelection(state).attempts;
  }
  function skippedUnboundNoCommitAttempts(state) {
    return recentNoCommitAttemptSelection(state).skippedUnbound >= 2;
  }
  function recordedAttemptSummary(attempt) {
    const kind = attempt?.release?.kind || attempt?.outcome || "unknown";
    const at = attempt?.terminalAt || "unknown time";
    return `${kind} at ${at}`;
  }
  function repeatNoCommitDispatchError(ticket, state) {
    const attempts = recentNoCommitAttempts(state);
    if (attempts.length !== 2) return null;
    const recordedAttempts = attempts.map(recordedAttemptSummary).join("; ");
    const worktreeFailures = attempts.every((attempt) => attempt.sharedTree === false && attempt.failureShape === "worktree_environment");
    if (worktreeFailures) {
      return `prepare dispatch: ${ticket.ref} has two isolated no-commit dispatches (${recordedAttempts}) that failed to find the app or service. Check for repository bind mounts or unavailable paths, then choose a shared-tree fallback with \`dispatch ${ticket.ref} --shared-tree\` (or MCP \`sharedTree:true\`): its spawn omits \`isolation\`, so the harness validator does not run. Run one shared-tree executor at a time. Pass allowRepeatFailure:true to override this block; the override is recorded.`;
    }
    if (attempts.some((attempt) => attempt.failureShape === "context_exhaustion")) {
      return `prepare dispatch: ${ticket.ref} has two prior terminal no-commit dispatches (${recordedAttempts}), and at least one ran out of executor context. A redispatch on the same briefing and route will start just as full. Check the briefing's Launch budget line and the ticket's comment history first, split or narrow the ticket if it is genuinely too large for one executor, then dispatch with allowRepeatFailure:true when a repeat is intentional.`;
    }
    const repeatedContradictions = attempts.every((attempt) => attempt.release?.kind === "contradiction");
    if (repeatedContradictions) {
      return `prepare dispatch: ${ticket.ref} has two contradiction releases (${recordedAttempts}). The ticket premise is likely wrong, not the executor environment. Measure the claim, then rewrite the ticket before dispatching again; pass allowRepeatFailure:true only when a repeat is intentional.`;
    }
    return `prepare dispatch: ${ticket.ref} has two prior terminal no-commit dispatches (${recordedAttempts}). Review the recorded release reasons, correct the ticket when they show a contradiction, then dispatch with allowRepeatFailure:true when a repeat is intentional.`;
  }
  function sharedTreeExecutionGuidance(readonly) {
    return readonly ? "Read-only executor: keep project files unchanged and close with done; do not commit or submit." : "Executor must scoped-commit immediately.";
  }
  function worktreeIsolationWarning(slug, readonly = false) {
    const guidance = sharedTreeExecutionGuidance(readonly);
    const meta = readMeta(slug);
    if (!meta || !meta.path) {
      return `Worktree isolation unavailable: board project path is unavailable; spawning in shared tree. ${guidance}`;
    }
    if (!fs.existsSync(meta.path)) {
      return `Worktree isolation unavailable: project path does not exist; spawning in shared tree. ${guidance}`;
    }
    try {
      const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: meta.path,
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      if (inside !== "true") {
        return `Worktree isolation unavailable: project is not a Git work tree; spawning in shared tree. ${guidance}`;
      }
    } catch (error) {
      const reason = error && error.code === "ENOENT" ? "Git is not available" : "project is not a Git work tree";
      return `Worktree isolation unavailable: ${reason}; spawning in shared tree. ${guidance}`;
    }
    try {
      execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
        cwd: meta.path,
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore"]
      });
      return null;
    } catch (_) {
      return `Worktree isolation unavailable: repo has no commits or HEAD cannot be resolved; spawning in shared tree. ${guidance}`;
    }
  }
  function nativeGitPath(value) {
    const input = String(value || "").trim();
    const gitBashPath = process.platform === "win32" ? /^\/([a-zA-Z])(?=\/|$)/.exec(input) : null;
    return gitBashPath ? `${gitBashPath[1]}:${input.slice(2)}` : input;
  }
  function gitOutput(root, args) {
    return execFileSync("git", args || [], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  }
  function resolveTicketBaseRef(projectPath, ticketRef, baseRef) {
    const candidates = [baseRef];
    if (!baseRef.startsWith("refs/")) candidates.push(`refs/remotes/origin/${baseRef}`);
    for (const candidate of candidates) {
      try {
        const commit = gitOutput(projectPath, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
        if (/^[0-9a-f]{40,64}$/.test(commit)) return commit;
      } catch (_) {
      }
    }
    throw new Error(`prepare dispatch: ${ticketRef} names base ref "${baseRef}", which does not resolve to a commit in ${projectPath} (tried ${candidates.join(", ")}). The worktree will not silently start from the integration target instead. Fetch the branch into the project checkout first, name it exactly (for example origin/<branch> or a commit hash), or clear the ticket's baseRef to fork the integration target.`);
  }
  function registeredWorktrees(repository) {
    return gitOutput(repository, ["worktree", "list", "--porcelain"]).split(/\r?\n\r?\n/).map((entry) => /^worktree\s+(.+)$/m.exec(entry)?.[1]).filter((worktree) => Boolean(worktree)).map((worktree) => canonicalPath(worktree));
  }
  function gitFailureEvidence(error) {
    return String(error?.stderr || error?.message || error || "unknown Git error").replace(/\s+/g, " ").trim().slice(0, 1e3);
  }
  function continuationFallback(reason, worktree, details) {
    return {
      reason: String(reason || "unavailable"),
      ...worktree ? { sourceWorktree: String(worktree) } : {},
      ...details && typeof details === "object" ? details : {}
    };
  }
  function gitDirectory(repository, directory) {
    const value = nativeGitPath(directory);
    return canonicalPath(path.isAbsolute(value) ? value : path.resolve(String(repository || ""), value));
  }
  function layoutWorktreePaths(projectPath, supplied) {
    const worktree = checkoutLayout(supplied);
    const project = checkoutLayout(projectPath);
    if (!worktree?.revision || !project) return null;
    return {
      repository: canonicalPath(project.root),
      worktree: canonicalPath(worktree.root),
      gitDirectoryPath: canonicalPath(worktree.gitDirectory),
      commonGitDirectory: canonicalPath(worktree.commonGitDirectory),
      repositoryGitDirectory: canonicalPath(project.commonGitDirectory),
      revision: worktree.revision
    };
  }
  function gitWorktreePaths(projectPath, supplied) {
    const repository = canonicalPath(gitOutput(projectPath, ["rev-parse", "--show-toplevel"]));
    const worktree = canonicalPath(gitOutput(supplied, ["rev-parse", "--show-toplevel"]));
    return {
      repository,
      worktree,
      gitDirectoryPath: gitDirectory(worktree, gitOutput(worktree, ["rev-parse", "--git-dir"])),
      commonGitDirectory: gitDirectory(worktree, gitOutput(worktree, ["rev-parse", "--git-common-dir"])),
      repositoryGitDirectory: gitDirectory(repository, gitOutput(repository, ["rev-parse", "--git-common-dir"])),
      revision: gitOutput(worktree, ["rev-parse", "--verify", "HEAD^{commit}"])
    };
  }
  function immutableWorktreeFacts(slug, candidate) {
    const projectPath = String(readMeta(slug)?.path || "").trim();
    const supplied = String(candidate || "").trim();
    if (!projectPath || !supplied) return null;
    try {
      const paths = layoutWorktreePaths(projectPath, supplied) || gitWorktreePaths(projectPath, supplied);
      const { repository, worktree, gitDirectoryPath, commonGitDirectory, repositoryGitDirectory, revision } = paths;
      const checkoutInstance = checkoutInstanceIdentity(gitDirectoryPath);
      if (commonGitDirectory !== repositoryGitDirectory || gitDirectoryPath === commonGitDirectory || !checkoutInstance) return null;
      return { repository, worktree, gitDirectory: gitDirectoryPath, commonGitDirectory, checkoutInstance, revision };
    } catch (_) {
      return null;
    }
  }
  function boundIsolatedWorktree(state) {
    return Boolean(state?.worktree && ["worktree-create", "live-claim-recovery"].includes(state.worktreeBindingSource));
  }
  function completedWorktreeCreationFacts(state) {
    if (!state?.worktreeCreationCompletedAt || !state.worktree || !state.worktreeGitDirectory || !state.worktreeCommonGitDirectory || !state.worktreeCheckoutInstance || !state.worktreeObservedRevision) return null;
    return {
      worktree: canonicalPath(state.worktree),
      gitDirectory: canonicalPath(state.worktreeGitDirectory),
      commonGitDirectory: canonicalPath(state.worktreeCommonGitDirectory),
      checkoutInstance: String(state.worktreeCheckoutInstance),
      revision: String(state.worktreeObservedRevision)
    };
  }
  function boundIsolatedCheckoutFacts(state) {
    if (!state || state.sharedTree !== false) return null;
    const source = String(state.worktreeBindingSource || "");
    if (source === "worktree-create") return completedWorktreeCreationFacts(state);
    if (!["continuation", "live-claim-recovery"].includes(source)) return null;
    if (!state.worktree || !state.worktreeGitDirectory || !state.worktreeCommonGitDirectory || !state.worktreeCheckoutInstance || !state.worktreeObservedRevision) return null;
    return {
      worktree: canonicalPath(state.worktree),
      gitDirectory: canonicalPath(state.worktreeGitDirectory),
      commonGitDirectory: canonicalPath(state.worktreeCommonGitDirectory),
      checkoutInstance: String(state.worktreeCheckoutInstance),
      revision: String(state.worktreeObservedRevision)
    };
  }
  function reportsRegisteredProjectCheckout(slug, worktree) {
    const projectPath = String(readMeta(slug)?.path || "").trim();
    const reportedWorktree = String(worktree || "").trim();
    return Boolean(projectPath && reportedWorktree && canonicalPath(projectPath) === canonicalPath(reportedWorktree));
  }
  function inheritedReleasedContinuation(state) {
    if (!state?.terminalAt || state.sharedTree !== false || state.worktreeBindingSource !== "continuation") return null;
    if (state.boundAt || state.agentId || state.claimedAt) return null;
    const continuation = state.continuation;
    if (!continuation || typeof continuation !== "object" || !continuation.sourceWorktree || !continuation.lease) return null;
    if (!["dirty_worktree_resume", "retained_worktree_resume"].includes(continuation.mode)) return null;
    return continuation;
  }
  function retainedWorktreeContinuationState(slug, ticket, state) {
    const attempts = Array.isArray(state?.attempts) ? state.attempts : [];
    const inherited = inheritedReleasedContinuation(state);
    const inheritedAttempt = inherited ? attempts.slice().reverse().find((candidate) => candidate?.terminalAt && candidate.terminalAt === inherited.releasedAt) || {
      release: inherited.releaseKind ? { kind: inherited.releaseKind } : null,
      ...inherited.releaseKind === "checkpoint" && inherited.commit ? { commit: inherited.commit } : {}
    } : null;
    const attempt = inheritedAttempt || attempts[attempts.length - 1] || null;
    const checkpointCommit = String(attempt?.commit || "").trim();
    const checkpointedTerminalFailure = Boolean(state?.terminalAt && checkpointCommit && ["failed", "died"].includes(state.outcome));
    if (!state || !inherited && !checkpointedTerminalFailure && state.outcome !== "released" || !state.terminalAt || state.sharedTree !== false) return null;
    const crossBound = crossBoundTerminalLease(ticket, state);
    if (crossBound) {
      return {
        fallback: continuationFallback("worktree_lease_cross_bound", crossBound.leased || state.worktree, {
          cause: `the claim refused this lease as ${crossBound.reason}${crossBound.observed ? `; its executor was running in ${crossBound.observed}` : ""}`
        })
      };
    }
    const releasedAt = inherited ? String(inherited.releasedAt || state.terminalAt) : state.terminalAt;
    const recordedWorktree = String(state.worktree || inherited?.sourceWorktree || "").trim();
    if (!recordedWorktree || !fs.existsSync(recordedWorktree)) {
      return { fallback: continuationFallback("released_worktree_missing", recordedWorktree) };
    }
    let worktree = recordedWorktree;
    try {
      const inheritedLease = inherited ? inherited.lease : null;
      const recordedGitDirectory = String(state.worktreeGitDirectory || inheritedLease?.boundGitDirectory || "").trim();
      const recordedCommonGitDirectory = String(state.worktreeCommonGitDirectory || inheritedLease?.boundCommonGitDirectory || "").trim();
      const recordedCheckoutInstance = String(state.worktreeCheckoutInstance || inheritedLease?.boundCheckoutInstance || "").trim();
      const recordedRevision = String(inheritedLease ? inheritedLease.boundRevision || "" : state.terminalWorktreeRevision || "").trim();
      const recordedBaseCommit = String(inherited ? inherited.baseCommit || inheritedLease?.dispatchBaseline || "" : state.baseCommit || "").trim();
      const recordedIdentity = inheritedLease?.identity?.status === "bound" && inheritedLease.identity.agentId ? { status: "bound", agentId: String(inheritedLease.identity.agentId) } : state.agentId ? { status: "bound", agentId: String(state.agentId) } : { status: "unknown" };
      const worktreeFacts = immutableWorktreeFacts(slug, recordedWorktree);
      if (!worktreeFacts || !recordedGitDirectory || !recordedCommonGitDirectory || !recordedCheckoutInstance || !recordedRevision) {
        return { fallback: continuationFallback("released_worktree_identity_unavailable", recordedWorktree) };
      }
      worktree = worktreeFacts.worktree;
      const observedRevision = worktreeFacts.revision;
      const leaseFacts = {
        repository: worktreeFacts.repository,
        gitDirectory: worktreeFacts.gitDirectory,
        commonGitDirectory: worktreeFacts.commonGitDirectory,
        dispatchRef: String(ticket?.ref || "") || null,
        dispatchBaseline: recordedBaseCommit || null,
        observedRevision,
        observedWorktree: worktree,
        boundRevision: recordedRevision,
        boundWorktree: recordedWorktree,
        boundGitDirectory: recordedGitDirectory,
        boundCommonGitDirectory: recordedCommonGitDirectory,
        boundCheckoutInstance: recordedCheckoutInstance,
        identity: recordedIdentity,
        phase: "terminal",
        locked: false,
        liveness: {
          status: "terminal",
          evidence: "released at " + releasedAt + (inherited ? `; unbound continuation attempt ${state.outcome} at ${state.terminalAt}` : "")
        },
        provisioning: "host"
      };
      const lease = createWorktreeLease(leaseFacts);
      if (!isCanonicalRegisteredWorktree(lease, registeredWorktrees(worktreeFacts.repository))) {
        return { fallback: continuationFallback("released_worktree_is_not_registered", worktree) };
      }
      const resume = worktreeResumeDecision(lease);
      if (!resume.allowed) {
        return { fallback: continuationFallback("released_worktree_lease_refused", worktree, { cause: resume.reason }) };
      }
      const baseCommit = gitOutput(worktree, ["rev-parse", "--verify", recordedBaseCommit + "^{commit}"]);
      const commits = gitOutput(worktree, ["rev-list", "--reverse", baseCommit + ".." + observedRevision, "--"]).split(/\r?\n/).filter(Boolean);
      let sourceBranch = null;
      try {
        sourceBranch = gitOutput(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]) || null;
      } catch (_) {
      }
      if (gitOutput(worktree, ["status", "--porcelain"])) {
        if (!commits.length) {
          return {
            continuation: {
              mode: "dirty_worktree_resume",
              ticketRef: ticket.ref,
              sourceWorktree: worktree,
              sourceBranch,
              baseCommit,
              commit: observedRevision,
              clean: false,
              releasedAt,
              releaseKind: inherited?.releaseKind || attempt?.release?.kind || "release",
              lease: leaseFacts
            }
          };
        }
        return { fallback: continuationFallback("released_worktree_is_dirty", worktree, { sourceBranch, commit: observedRevision, commits }) };
      }
      if (!checkpointCommit && !["handback", "oracle"].includes(attempt?.release?.kind)) {
        return { fallback: continuationFallback("release_has_no_checkpoint_or_handback", worktree) };
      }
      if (checkpointCommit && checkpointCommit !== observedRevision) {
        return { fallback: continuationFallback("checkpoint_is_not_worktree_head", worktree) };
      }
      if (!commits.length) return { fallback: continuationFallback("released_worktree_has_no_committed_progress", worktree) };
      if (commits.length > 128) return { fallback: continuationFallback("released_worktree_commit_range_is_too_large", worktree) };
      return {
        continuation: {
          mode: "retained_worktree_resume",
          ticketRef: ticket.ref,
          sourceWorktree: worktree,
          sourceBranch,
          baseCommit,
          commit: observedRevision,
          commits,
          clean: true,
          releasedAt,
          releaseKind: inherited?.releaseKind || attempt?.release?.kind || (checkpointCommit ? "checkpoint" : "handback"),
          lease: leaseFacts
        }
      };
    } catch (error) {
      return { fallback: continuationFallback("released_worktree_git_state_is_unreadable", worktree, { cause: gitFailureEvidence(error) }) };
    }
  }
  function releaseFragmentOnlyCheckpoint(projectPath, ticket, checkpointCommit, baseCommit) {
    const repository = String(projectPath || "").trim();
    const commit = String(checkpointCommit || "").trim();
    const baseline = String(baseCommit || "").trim();
    const ticketRef = String(ticket?.ref || "").trim();
    if (!repository || !commit || !baseline || !ticketRef) return false;
    try {
      gitOutput(repository, ["merge-base", "--is-ancestor", baseline + "^{commit}", commit + "^{commit}"]);
      const changedPaths = gitOutput(repository, ["diff", "--name-only", baseline + "^{commit}", commit + "^{commit}", "--"]).split(/\r?\n/).map((changedPath) => changedPath.replace(/\\/g, "/").trim()).filter(Boolean);
      return changedPaths.length === 1 && changedPaths[0] === `.release/unreleased/${ticketRef}.md`;
    } catch (_) {
      return false;
    }
  }
  function crossBoundTerminalLease(ticket, state) {
    if (!state?.claimWorktreeRefusal || state.sharedTree !== false || !state.terminalAt) return null;
    if (state.claimedAt || ticket?.claim?.by || state.worktreeOccupancyProvenAt) return null;
    const refusal = state.claimWorktreeRefusal;
    return { reason: String(refusal.reason || "worktree_cross_bind"), leased: refusal.leased || null, observed: refusal.observed || null };
  }
  function unclaimedWorktreeRecoveryFacts(projectPath, ticket, state) {
    const checkpointCommit = String(ticket?.checkpoint?.commit || ticket?.submission?.commit || "").trim();
    if (!checkpointCommit || !releaseFragmentOnlyCheckpoint(projectPath, ticket, checkpointCommit, state?.baseCommit)) {
      return { state, checkpointCommit: checkpointCommit || null };
    }
    const worktree = String(state?.worktree || "").trim();
    if (!worktree || !fs.existsSync(worktree)) return { state, checkpointCommit: null };
    try {
      const checkpointRevision = gitOutput(projectPath, ["rev-parse", "--verify", checkpointCommit + "^{commit}"]);
      const worktreeRevision = gitOutput(worktree, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (checkpointRevision === worktreeRevision) {
        return { state: Object.assign({}, state, { baseCommit: checkpointRevision }), checkpointCommit: null };
      }
    } catch (_) {
    }
    return { state, checkpointCommit: null };
  }
  const DISPATCH_PLAN_MAX_ATTEMPTS = 3;
  const STALE_DISPATCH_PLAN = /* @__PURE__ */ Symbol("sidequest.staleDispatchPlan");
  function dispatchPlanKeys(slug, ticket) {
    const ticketIds = [String(ticket?.id)];
    const reviewTargetId = ticket?.reviewTarget?.ticketId;
    if (reviewTargetId) ticketIds.push(String(reviewTargetId));
    return {
      slug: String(slug || ""),
      ticketIds,
      storyIds: ticket?.storyId ? [String(ticket.storyId)] : []
    };
  }
  function dispatchPlanBoardStamp(keys) {
    const handle = database();
    const hash = crypto.createHash("sha256");
    for (const id of keys.ticketIds) {
      const row = db.selectRow(handle, "SELECT data FROM tickets WHERE project = ? AND id = ?", [keys.slug, id]);
      hash.update(`ticket\0${id}\0${row ? String(row.data) : ""}\0`);
    }
    for (const id of keys.storyIds) {
      const row = db.selectRow(handle, "SELECT data FROM stories WHERE project = ? AND id = ?", [keys.slug, id]);
      hash.update(`story\0${id}\0${row ? String(row.data) : ""}\0`);
    }
    const project = db.selectRow(handle, "SELECT data FROM projects WHERE slug = ?", [keys.slug]);
    hash.update(`project\0${project ? String(project.data) : ""}\0`);
    return hash.digest("hex");
  }
  function dispatchRepositoryStamp(projectPath) {
    const root = String(projectPath || "").trim();
    if (!root) return "no-project-path";
    const parts = [];
    const stampStat = (label, target) => {
      try {
        const stat = fs.lstatSync(target, { bigint: true });
        parts.push(`${label}=${stat.mtimeNs}:${stat.size}:${stat.ino}`);
      } catch (error) {
        parts.push(`${label}=${error?.code || "unreadable"}`);
      }
    };
    const readSmall = (label, target) => {
      let value;
      try {
        value = fs.readFileSync(target, "utf8").trim();
      } catch (error) {
        value = `<${error?.code || "unreadable"}>`;
      }
      parts.push(`${label}=${value}`);
      return value;
    };
    try {
      const stat = fs.lstatSync(root, { bigint: true });
      parts.push(`root=${stat.ino}:${stat.dev}:${stat.mode}`);
    } catch (error) {
      parts.push(`root=${error?.code || "unreadable"}`);
    }
    const dotGit = path.join(root, ".git");
    let gitDir = dotGit;
    try {
      if (fs.lstatSync(dotGit).isFile()) {
        const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1]?.trim();
        if (pointer) gitDir = path.resolve(root, pointer);
      }
    } catch (error) {
      parts.push(`gitdir=${error?.code || "absent"}`);
    }
    const head = readSmall("head", path.join(gitDir, "HEAD"));
    const symbolic = /^ref:\s*(.+)$/.exec(head)?.[1]?.trim();
    if (symbolic && !symbolic.split("/").includes("..")) {
      readSmall("ref", path.join(gitDir, symbolic));
    }
    stampStat("packedrefs", path.join(gitDir, "packed-refs"));
    stampStat("fetchhead", path.join(gitDir, "FETCH_HEAD"));
    return parts.join("\0");
  }
  function stampDifference(before, after) {
    const stampLabel = (part) => part.slice(0, part.indexOf("="));
    const beforeParts = new Map(before.split("\0").map((part) => [stampLabel(part), part]));
    const changed = [];
    for (const part of after.split("\0")) {
      if (beforeParts.get(stampLabel(part)) !== part) changed.push(stampLabel(part));
    }
    return changed.length ? changed.join(", ") : "nothing identifiable";
  }
  function withPrecomputedProjectSnapshot(slug, projectPath, operation) {
    const root = String(projectPath || "").trim();
    if (!root || readMeta(slug)?.sourceRevisionAdapter !== FILESYSTEM_SNAPSHOT_SOURCE) return operation();
    return withPrecomputedFilesystemSnapshot(root, operation);
  }
  function prepareDispatch(slug, idOrRef, opts) {
    opts = opts || {};
    if (!projectRoutingEnabled(slug)) throw new Error(routingDisabledMessage(idOrRef));
    const projectPath = readMeta(slug)?.path;
    const found = getTicket(slug, idOrRef);
    if (!found) throw new Error(`prepare dispatch: no ticket "${idOrRef}".`);
    const executorClaimRefusal = executorClaimDispatchRefusal(slug, opts.sessionId);
    if (executorClaimRefusal) throw new Error(executorClaimRefusal);
    const initialNoDeclaredFileScope = unscopedWriteCannotAutoApprove(found, {
      dispatchReadOnly,
      normalizeFiles,
      autoApproveScope: boardConfig(slug)?.autoApproveScope
    });
    if (initialNoDeclaredFileScope && opts.allowUnscoped !== true) {
      throw new Error(unscopedWriteRefusal(found.ref));
    }
    const verifyError = dispatchVerifyCommandError(found, projectPath);
    if (verifyError) throw new Error(verifyError);
    const priorityOverride = String(opts.priorityOverride ?? "").trim();
    const installCheck = projectPath ? assertSidequestInstall(projectPath) : null;
    const preparedPluginInstall = installCheck?.installPath || null;
    const preparedPluginIdentity = installCheck?.identity || null;
    if (opts.recoveryEvidence) {
      const superseded = supersedeUnboundAttempt(slug, found.id, {
        evidence: opts.recoveryEvidence,
        taskId: opts.recoveryTaskId,
        source: opts.source || opts.transport || "dispatch"
      });
      if (!superseded.ok) throw new Error(`prepare dispatch: ${superseded.message || `${found.ref} has no unbound dispatch attempt to supersede (${superseded.reason}).`}`);
    }
    assertDispatchTransport(opts.transport, { allowUnverifiedTransport: !!opts.allowUnverifiedTransport });
    const pythonIoEncoding = projectPath ? ensurePythonIoEncoding(projectPath) : { written: false };
    let stagedToken = null;
    const planDispatch = () => {
      const t = getTicket(slug, found.id);
      if (!t) throw new Error(`prepare dispatch: no ticket "${idOrRef}".`);
      const current = dispatchState(t);
      if (pendingSubmission(t)) {
        const candidate = String(t.submission.commit || t.submission.sourceRevision?.value || "").trim();
        throw new Error(`prepare dispatch: ${t.ref} has a pending submission${candidate ? ` (${candidate})` : ""} waiting on integration, so it is parked for the publish transaction rather than for another executor. Integrate it (\`sidequest integrate ${t.ref} --by <who>\`), send it back for repair and dispatch the replacement (\`sidequest rework ${t.ref} --by ${t.submission.by || "<candidate-owner>"} --review <review-ticket-or-evidence> --reason "what needs repair"\`), or close it as abandoned (\`sidequest groom-close ${t.ref} --abandon-submission --reason "<evidence it never landed>"\`).`);
      }
      if (t.status === "awaiting-user") {
        const qids = (Array.isArray(t.park?.qids) ? t.park.qids : []).filter(Boolean);
        const filed = t.park?.origin === "filing" ? " was filed with needsInput and" : "";
        const named = qids.length ? ` (${qids.join(", ")})` : "";
        const answerFirst = qids.length ? `answer ${qids.join(", ")} first` : "answer each open question first";
        throw new Error(`prepare dispatch: awaiting_user: ${t.ref}${filed} is parked (${t.park?.mode || "released"}) on open questions to the user${named}, so it is not dispatchable. Ask the user, then ${answerFirst} (pulse({ref:"${t.ref}"}) shows it) with answer({ref:"${t.ref}", question:"<qid>", text:"..."}), or answer({ref:"${t.ref}", decline:true}) to let the executor ask at runtime; the last answer unparks it, and a released park then dispatches with the decisions packet.`);
      }
      if (current?.terminalAt && current.sharedTree === false && !current.claimedAt && !(t.claim && t.claim.by)) {
        const recoveryFacts = unclaimedWorktreeRecoveryFacts(projectPath, t, current);
        const recovery2 = reclaimUnclaimedDispatchWorktree(projectPath, recoveryFacts.state, {
          checkpointCommit: recoveryFacts.checkpointCommit
        });
        if (recovery2 && recovery2.reclaimed === false && recovery2.discardable !== true) {
          const retainedContinuation = retainedWorktreeContinuationState(slug, t, current);
          const crossBound = crossBoundTerminalLease(t, current);
          if (!retainedContinuation?.continuation && !crossBound) {
            const checkpointCommit = String(t.checkpoint?.commit || "").trim();
            const checkpointRecovery = checkpointCommit ? ` Restore ${current.worktree} to checkpoint ${checkpointCommit}, then dispatch again; the board will resume that retained checkout without creating another.` : "";
            const resumeRefusal = retainedContinuation?.fallback?.reason ? ` The retained checkout cannot resume: ${retainedContinuation.fallback.reason}${retainedContinuation.fallback.cause ? ` (${typeof retainedContinuation.fallback.cause === "string" ? retainedContinuation.fallback.cause : JSON.stringify(retainedContinuation.fallback.cause)})` : ""}.` : "";
            throw new Error(`prepare dispatch: ${t.ref} cannot retry because ${recovery2.message || `immutable recovery fact ${recovery2.reason || "is unreadable"}`}${resumeRefusal}${checkpointRecovery}`);
          }
        }
      }
      const activeRuntimeAttempt = current && !current.terminalAt && !(t.claim && t.claim.by) && Boolean(t.dispatchNonce) && Boolean(current.launchedAt || current.boundAt);
      if (activeRuntimeAttempt) {
        const evidenceCall = `so the orchestrator can supersede it in one call: \`sidequest dispatch ${t.ref} --recovery-evidence "<observed failed-claim evidence>"\`.`;
        const taskIdCall = ` If the host already reported that task failed, retire it now with the failed task id: \`sidequest dispatch ${t.ref} --recovery-evidence "<host task-failure error>" --recovery-task-id ${current?.agentId || current?.agentName || "<failed task id>"}\` (MCP \`recoveryTaskId\`).`;
        let recovery2 = ` Wait for that executor's terminal hook, then dispatch once from the returned todo state; do not mint a replacement token while it is still winding down. It is ${evidenceSupersessionBlocker(t, current)}.`;
        if (supersedableUnboundAttempt(t, current)) recovery2 = ` It is unbound and unclaimed, ${evidenceCall}`;
        else if (strandedBoundAttempt(t, current)) recovery2 = ` It bound a runtime and never claimed, and a claim is a bound runtime's first action, so that runtime is gone: ${evidenceCall}`;
        else if (hostTaskFailureRetirableAttempt(t, current, current?.agentId) || hostTaskFailureRetirableAttempt(t, current, current?.agentName)) recovery2 += taskIdCall;
        throw new Error(`prepare dispatch: ${t.ref} already has a live dispatch attempt (${pulseDispatchState(current)}).${recovery2}`);
      }
      const repeatFailure = repeatNoCommitDispatchError(t, current);
      const unboundAttemptsSkipped = skippedUnboundNoCommitAttempts(current);
      if (repeatFailure && opts.allowRepeatFailure !== true) throw new Error(repeatFailure);
      const releasedContinuation = retainedWorktreeContinuationState(slug, t, current);
      if (t.claim && t.claim.by && !claimReclaimable(t)) {
        throw new Error(`prepare dispatch: ${t.ref} has a live claim by ${t.claim.by}. Release it (\`sidequest release ${t.ref} --by ${t.claim.by}\`) before dispatching again.`);
      }
      rederiveUnlaunchedPreparedRoute(t, slug);
      const policyCategory = getCategory(ticketCategory(t), { project: slug });
      const resolvedPolicy = resolveTicketRoute(t, policyCategory);
      if (!current?.recovery && resolvedPolicy) {
        t.model = resolvedPolicy.model;
        t.effort = resolvedPolicy.effort;
        t.exec = execProjection(resolvedPolicy.exec);
      }
      if (resolvedPolicy?.refusal) throw new Error(resolvedPolicy.refusal);
      const currentRoute = activeDispatchRoute(t);
      if (current && current.recovery && current.outcome === "prepared" && t.dispatchNonce && canonicalPreparedDispatchExecutor(t)) {
        if (opts.sessionId) current.sessionId = String(opts.sessionId);
        if (!current.launchSeq) current.launchSeq = 1;
        if (!current.launchName) {
          const route = current.route || { model: t.model, effort: t.effort };
          current.launchName = dispatchLaunchName(t.ref, t.title, resolveExec(route.model, route.effort), route.effort, current.launchSeq);
        }
        return {
          commit: () => {
            putTicket(slug, t);
            return {
              ok: true,
              ticket: t,
              token: t.dispatchNonce,
              reused: true,
              recovery: current.recovery
            };
          }
        };
      }
      if (current && current.recovery && !current.terminalAt && !currentRoute) {
        const replacement = resolveCategoryFallback(t.category, current.recovery.failedModel);
        if (!replacement) throw new Error(`prepare dispatch: no fallback remains available for ${current.recovery.failedModel}.`);
        t.model = replacement.model;
        t.effort = replacement.effort;
        t.exec = execProjection(replacement.exec);
        current.recovery = Object.assign({}, current.recovery, {
          fallbackSource: replacement.source,
          model: replacement.model,
          effort: replacement.effort
        });
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const backend = availableRoute(t.model);
      if (backend && backend.backend === "claude" && (t.effort == null || String(t.effort).trim() === "")) {
        t.effort = "low";
        t.exec = execProjection(resolveExec(t.model, t.effort));
      }
      const refusal = dispatchRouteRefusal({ model: t.model, effort: t.effort });
      if (refusal) throw new Error(refusal);
      const preparedExec = resolveExec(t.model, t.effort);
      if (!preparedExec) throw new Error(`prepare dispatch: ${t.ref} has no executable route.`);
      const noDeclaredFileScope = unscopedWriteCannotAutoApprove(t, {
        dispatchReadOnly,
        normalizeFiles,
        autoApproveScope: boardConfig(slug)?.autoApproveScope
      });
      if (noDeclaredFileScope && opts.allowUnscoped !== true) {
        throw new Error(unscopedWriteRefusal(t.ref));
      }
      const substituted = !current?.recovery && resolvedPolicy?.fallbackReason || null;
      const substitutionCause = substituted && Array.isArray(resolvedPolicy?.warnings) ? resolvedPolicy.warnings.map((warning) => String(warning || "").trim()).filter(Boolean) : [];
      const fallbackReason = substituted ? [substituted, ...substitutionCause].join(" ") : null;
      const recovery = current && current.recovery && activeDispatchRoute(t) ? current.recovery : null;
      const attempts = current && Array.isArray(current.attempts) ? current.attempts.slice() : [];
      const supersededTokens = current && Array.isArray(current.supersededTokens) ? current.supersededTokens.slice() : [];
      if (current && !current.terminalAt && t.dispatchNonce) {
        if (current.outcome === "prepared" && current.sharedTree === false) {
          reclaimUnclaimedDispatchWorktree(projectPath, current);
        }
        supersededTokens.push({
          digest: dispatchTokenDigest(t.dispatchNonce),
          tokenPrefix: dispatchTokenPrefix(t.dispatchNonce),
          at: now
        });
      }
      const priorTokenFile = dispatchTokenFile(t);
      const releasedBinding = (current?.outcome === "released" || inheritedReleasedContinuation(current)) && Array.isArray(current.declaredFiles) && current.declaredFiles.length ? current.declaredFiles.slice() : null;
      const effectiveFiles = releasedBinding ? Array.from(/* @__PURE__ */ new Set([...releasedBinding, ...effectiveScope(slug, t)])) : effectiveScope(slug, t);
      const readonly = dispatchReadOnly(t);
      const requestedSharedTree = opts.sharedTree === true || !Object.hasOwn(opts, "sharedTree") && Boolean(current?.sharedTree);
      const explicitIsolation = Object.hasOwn(opts, "sharedTree") && opts.sharedTree === false;
      const worktreeIsolation = normalizeWorktreeIsolation(readMeta(slug)?.worktreeIsolation);
      const reviewTargetState = reviewDispatchTarget(slug, t);
      if (reviewTargetState && opts.sharedTree === true) {
        throw new Error(`prepare dispatch: ${t.ref} reviews candidate ${reviewTargetState.candidate.value} and requires an isolated immutable checkout.`);
      }
      let sharedTree = reviewTargetState ? false : worktreeIsolation ? requestedSharedTree : true;
      const nonRepoOutput = nonRepoExternalOutput(t, effectiveFiles);
      const worktreeWarning = !worktreeIsolation && explicitIsolation ? `Board worktree isolation is disabled; explicit sharedTree:false was overridden. Spawning in shared tree. ${sharedTreeExecutionGuidance(readonly)}` : !sharedTree && (readonly || effectiveFiles.length) ? worktreeIsolationWarning(slug, readonly) : null;
      if (reviewTargetState && worktreeWarning) {
        throw new Error(`prepare dispatch: ${t.ref} cannot pin the immutable candidate checkout. ${worktreeWarning}`);
      }
      if (worktreeWarning) sharedTree = true;
      if (t.workingTreeDelivery === true && !sharedTree) {
        throw new Error(`prepare dispatch: ${t.ref} declares a working-tree deliverable and must run in the shared checkout. Re-dispatch with sharedTree:true.`);
      }
      const namedBaseRef = reviewTargetState ? null : normalizeTicketBaseRef(t.baseRef);
      if (namedBaseRef && (sharedTree || nonRepoOutput)) {
        throw new Error(`prepare dispatch: ${t.ref} names base ref "${namedBaseRef}", and only an isolated worktree can start from a named base; this dispatch would run ${nonRepoOutput ? "without a repository checkout" : "in the shared checkout, which holds whatever is checked out there"}. Re-dispatch with sharedTree:false on a board with worktree isolation enabled, or clear the ticket's baseRef.`);
      }
      const namedBaseCommit = namedBaseRef ? resolveTicketBaseRef(String(projectPath || ""), t.ref, namedBaseRef) : null;
      const namedCheckout = opts.worktree != null && String(opts.worktree).trim() ? namedDispatchCheckout(t, projectPath, opts.worktree, sharedTree) : null;
      const runtimeRefusal = sharedTree ? sharedTreeRuntimeRefusal(t, projectPath, namedCheckout || opts.runtimeCwd, Boolean(worktreeIsolation)) : null;
      if (runtimeRefusal) throw new Error(runtimeRefusal);
      t.dispatchNonce = mintDispatchToken();
      const category = getCategory(ticketCategory(t), { project: slug });
      const artifactRoot = sharedTree && effectiveFiles.length === 1 && sharedTreeArtifactRequested(t) ? categoryArtifactRoot(category, effectiveFiles[0]) : null;
      const artifactMode = Boolean(artifactRoot);
      const workingTreeDelivery = sharedTree && t.workingTreeDelivery === true && effectiveFiles.length > 0;
      const declaredFiles = artifactMode ? effectiveFiles : commitScope.ticketCommitScope(effectiveFiles, t.files, t.ref);
      const artifactScope = artifactMode ? effectiveFiles[0] : null;
      const artifactDirtyBaseline = artifactMode ? captureArtifactBaseline(slug, artifactScope) : null;
      const dirtyBaselineCapture = sharedTree && !artifactMode ? captureDirtyBaseline(slug) : null;
      const workingTreeDirtyBaseline = workingTreeDelivery ? dirtyBaselineCapture?.baseline || null : null;
      t.dispatchExecutor = stableExecutorName(t, artifactMode || workingTreeDelivery);
      const launchSeq = nextDispatchLaunchSeq(current);
      const story = t.storyId ? getStory(slug, t.storyId) : null;
      const contract = storyExecutionContract(story);
      const storyLogRevision = Number(story?.logRevision) || 0;
      t.storyLogSeenSeq = storyLogRevision;
      const contractDrift = t.storyContractDrift || null;
      const configuredIntegrationMode = String(readMeta(slug)?.integrationMode || "auto").trim().toLowerCase();
      const configuredWorktreeBase = boardConfig(slug)?.worktreeBase || "auto";
      const explicitIntegrationTarget = opts.integrationBranch != null || opts.integrationMode != null;
      const isolatedRepositoryDispatch = !sharedTree && !nonRepoOutput;
      const remoteIntegrationTarget = () => {
        try {
          return integrationTarget(slug, { mode: "remote" });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`${message} The configured worktreeBase is "${configuredWorktreeBase}"; use --worktree-base local-main to dispatch from the local integration branch.`);
        }
      };
      const automaticWorktreeBase = isolatedRepositoryDispatch && !explicitIntegrationTarget && configuredIntegrationMode === "auto" ? configuredWorktreeBase === "local-main" ? integrationTarget(slug, { mode: "local" }) : configuredWorktreeBase === "origin-main" ? hasOriginRemote(readMeta(slug)?.path || "") ? remoteIntegrationTarget() : null : (() => {
        const projectPath2 = readMeta(slug)?.path || "";
        if (!hasOriginRemote(projectPath2)) return null;
        let localTarget;
        try {
          localTarget = integrationTarget(slug, { mode: "local" });
        } catch (_) {
          return remoteIntegrationTarget();
        }
        return localAheadOfUpstreamWarning(projectPath2, localTarget.branch) ? localTarget : remoteIntegrationTarget();
      })() : null;
      const useIntegrationTarget = explicitIntegrationTarget || isolatedRepositoryDispatch && configuredIntegrationMode !== "auto" || Boolean(automaticWorktreeBase);
      const integrationTargetState = explicitIntegrationTarget ? integrationTarget(slug, {
        ...opts.integrationBranch != null ? { branch: opts.integrationBranch } : {},
        ...opts.integrationMode != null ? { mode: opts.integrationMode } : {}
      }) : automaticWorktreeBase || (useIntegrationTarget ? integrationTarget(slug) : null);
      const localAheadWarning = !sharedTree && integrationTargetState ? localAheadOfUpstreamWarning(
        readMeta(slug)?.path || "",
        integrationTargetState.branch,
        integrationTargetState.mode === "local" ? `local ${integrationTargetState.branch}` : integrationTargetState.upstream
      ) : null;
      delete t.storyContractDrift;
      const verificationRequirement2 = preparedVerificationRequirement(t, String(readMeta(slug)?.path || ""));
      const derivedVerification = verificationDerivation(t, verificationRequirement2);
      const evidenceDirectory = ticketEvidenceDirectory(slug, t.ref, projectPath);
      fs.mkdirSync(evidenceDirectory, { recursive: true, mode: 448 });
      const baseCommit = reviewTargetState?.candidate.source === "git" ? reviewTargetState.candidate.value : namedBaseCommit ? namedBaseCommit : integrationTargetState ? integrationTargetCommit(readMeta(slug)?.path || "", integrationTargetState) : commitScope.headCommit(readMeta(slug)?.path || "");
      const plannedTokenFile = newDispatchTokenFile();
      const planStagedToken = stageDispatchToken(plannedTokenFile, t.dispatchNonce);
      stagedToken = planStagedToken;
      return {
        commit: () => {
          const dispatchBaseline = dispatchBaselineForProject(slug, t, now, baseCommit, nonRepoOutput);
          t.dispatch = {
            lifecycleAttempt: prepareAttempt(
              dispatchBaseline,
              Object.freeze({ actor: dispatchPreparationAttribution(opts), operation: "prepare", sessionId: opts.sessionId ? String(opts.sessionId) : null }),
              preparedPluginInstall && preparedPluginIdentity ? Object.freeze({ pluginInstall: preparedPluginInstall, identity: preparedPluginIdentity }) : void 0,
              verificationRequirement2
            ),
            verificationRequirement: verificationRequirement2,
            ...derivedVerification ? { verificationDerivation: derivedVerification } : {},
            evidenceDirectory,
            sessionId: opts.sessionId ? String(opts.sessionId) : null,
            preparedBy: dispatchPreparationAttribution(opts),
            ...preparedPluginInstall && preparedPluginIdentity ? { preparedCompatibility: { pluginInstall: preparedPluginInstall, identity: preparedPluginIdentity } } : {},
            sharedTree,
            ...namedCheckout ? { spawnCheckout: namedCheckout } : {},
            ...worktreeWarning ? { worktreeWarning } : {},
            ...pythonIoEncoding.written ? { pythonIoEncoding } : {},
            ...opts.dispatchSkew ? { dispatchSkew: opts.dispatchSkew } : {},
            ...priorityOverride ? { priorityOverride: { reason: priorityOverride, at: now } } : {},
            declaredFiles,
            ...!sharedTree && releasedContinuation?.continuation ? {
              continuation: releasedContinuation.continuation,
              worktree: releasedContinuation.continuation.sourceWorktree,
              worktreeGitDirectory: releasedContinuation.continuation.lease.boundGitDirectory,
              worktreeCommonGitDirectory: releasedContinuation.continuation.lease.boundCommonGitDirectory,
              worktreeCheckoutInstance: releasedContinuation.continuation.lease.boundCheckoutInstance,
              worktreeObservedRevision: releasedContinuation.continuation.lease.boundRevision,
              worktreeBindingSource: "continuation"
            } : {},
            ...releasedContinuation?.fallback ? { continuationFallback: releasedContinuation.fallback } : {},
            ...sharedTree && releasedContinuation?.continuation ? { continuationFallback: continuationFallback("continuation_checkpoint_requires_isolated_worktree", releasedContinuation.continuation.sourceWorktree) } : {},
            // Record the integration target commit so an isolated executor can bring
            // its harness-created worktree forward before changing it.
            baseCommit,
            ...namedBaseRef && namedBaseCommit ? { baseRef: { ref: namedBaseRef, commit: namedBaseCommit } } : {},
            ...reviewTargetState ? { reviewTarget: t.reviewTarget } : {},
            ...integrationTargetState ? { integrationTarget: integrationTargetState } : {},
            ...localAheadWarning ? { localAheadWarning } : {},
            readonly,
            ...noDeclaredFileScope ? {
              unscopedOverride: {
                at: now,
                source: opts.source || opts.transport || "store"
              }
            } : {},
            ...nonRepoOutput ? { nonRepoOutput: true } : {},
            artifactMode,
            artifactRoot,
            artifactScope,
            ...artifactMode ? { artifactDirtyBaseline } : {},
            ...dirtyBaselineCapture?.warning ? { dirtyBaselineWarning: dirtyBaselineCapture.warning } : {},
            ...workingTreeDelivery ? { workingTreeDelivery: true, workingTreeDirtyBaseline } : {},
            ...sharedTree ? { dirtyBaseline: artifactDirtyBaseline || dirtyBaselineCapture?.baseline || null } : {},
            tokenPrefix: dispatchTokenPrefix(t.dispatchNonce),
            tokenFile: plannedTokenFile,
            executor: t.dispatchExecutor,
            description: spawnDescription(t, preparedExec),
            launchSeq,
            launchName: dispatchLaunchName(t.ref, t.title, preparedExec, t.effort, launchSeq),
            route: dispatchRouteState(t.model, t.effort, preparedExec),
            ...repeatFailure ? {
              repeatFailureOverride: {
                at: now,
                source: opts.source || opts.transport || "store",
                priorAttempts: recentNoCommitAttempts(current).length
              }
            } : {},
            ...unboundAttemptsSkipped ? { unboundAttemptsSkipped: true } : {},
            ...fallbackReason ? { fallbackReason } : {},
            storyContract: contract,
            storyLogRevision,
            ...contractDrift ? { storyContractDrift: Object.assign({}, contractDrift, { rebasedAt: now }) } : {},
            preparedAt: now,
            launchedAt: null,
            boundAt: null,
            claimedAt: null,
            terminalAt: null,
            outcome: "prepared",
            ...attempts.length ? { attempts } : {},
            ...supersededTokens.length ? { supersededTokens: supersededTokens.slice(-8) } : {},
            ...recovery ? { recovery } : {}
          };
          t.lifecycleAttempt = t.dispatch.lifecycleAttempt;
          if (priorTokenFile) {
            try {
              fs.unlinkSync(priorTokenFile);
            } catch (error) {
              if (error?.code !== "ENOENT") throw error;
            }
          }
          planStagedToken.publish();
          stampDispatchEvent(t, "dispatch", now);
          putTicket(slug, t);
          const warnings = [
            localAheadWarning?.message,
            dirtyBaselineCapture?.warning,
            verificationDerivationWarning(t.ref, derivedVerification)
          ].filter(Boolean);
          return { ok: true, ticket: t, token: t.dispatchNonce, recovery, ...warnings.length ? { warnings } : {} };
        }
      };
    };
    const prepared = withTicketFileLock(slug, found.id, () => {
      for (let attempt = 1; ; attempt += 1) {
        const planKeys = dispatchPlanKeys(slug, getTicket(slug, found.id) || found);
        const boardStamp = dispatchPlanBoardStamp(planKeys);
        const repositoryStamp = dispatchRepositoryStamp(projectPath);
        let staleReason = null;
        stagedToken = null;
        const committed = withPrecomputedProjectSnapshot(slug, projectPath, () => {
          dispatchPlanObserver?.({ phase: "plan", slug, id: found.id, ref: found.ref, attempt });
          const planned = planDispatch();
          try {
            return transaction(() => {
              const boardNow = dispatchPlanBoardStamp(planKeys);
              if (boardNow !== boardStamp) {
                staleReason = "the board rows it read were rewritten";
                return STALE_DISPATCH_PLAN;
              }
              const repositoryNow = dispatchRepositoryStamp(projectPath);
              if (repositoryNow !== repositoryStamp) {
                staleReason = `the repository moved (${stampDifference(repositoryStamp, repositoryNow)})`;
                return STALE_DISPATCH_PLAN;
              }
              return planned.commit();
            });
          } finally {
            stagedToken?.discard();
          }
        });
        if (committed !== STALE_DISPATCH_PLAN) {
          dispatchPlanObserver?.({ phase: "stored", slug, id: found.id, ref: found.ref, attempt });
          return committed;
        }
        if (attempt >= DISPATCH_PLAN_MAX_ATTEMPTS) {
          throw new Error(`prepare dispatch: ${found.ref} was planned ${DISPATCH_PLAN_MAX_ATTEMPTS} times and each plan went stale before it could be stored, the last because ${staleReason}. Nothing was written. Let the concurrent work settle, then dispatch again.`);
        }
      }
    });
    return prepared;
  }
  let dispatchPlanObserver = null;
  function setDispatchPlanObserver(observer) {
    const previous = dispatchPlanObserver;
    dispatchPlanObserver = typeof observer === "function" ? observer : null;
    return previous;
  }
  function readDispatchBriefing(slug, idOrRef, token, tokenFile) {
    const ticket = getTicket(slug, idOrRef);
    if (!ticket) return { ok: false, reason: "not_found" };
    const state = dispatchState(ticket);
    if (!state || !ticket.dispatchNonce) {
      return {
        ok: false,
        reason: "no_dispatch",
        message: `${ticket.ref} has no prepared dispatch, so there is no briefing to redeem. A fresh dispatch of ${ticket.ref} is needed.`
      };
    }
    if (state.terminalAt) return { ok: false, reason: "stale" };
    const outcome = token == null || token === "" ? readDispatchTokenFile(tokenFile) : { status: "ok", file: null, token };
    if (outcome.status !== "ok") return briefingTokenRefusal(ticket, state, outcome);
    const receivedToken = outcome.token;
    if (!dispatchTokenMatches(ticket.dispatchNonce, receivedToken)) {
      return briefingTokenRefusal(ticket, state, { status: "mismatch", file: outcome.file });
    }
    return { ok: true, ticket, token: receivedToken };
  }
  function recoverLiveClaimDispatch(slug, idOrRef, opts) {
    const by = String(opts?.by || "").trim();
    const executor = String(opts?.executor || "").trim();
    const worktree = String(opts?.worktree || "").trim();
    const evidence = String(opts?.recoveryEvidence || "").trim();
    const sessionId = String(opts?.sessionId || "").trim();
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    if (!by || !executor || !worktree || !evidence || !sessionId) {
      return { ok: false, reason: "missing_recovery_facts", message: "Live-claim recovery requires claimHolder, executor, worktree, recoveryEvidence, and a connected session." };
    }
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      const state = dispatchState(ticket);
      if (!ticket?.claim?.by || ticket.claim.by !== by) {
        return { ok: false, reason: "not_claim_holder", ticket, message: `${ticket?.ref || idOrRef} is not live-claimed by ${by}.` };
      }
      if (!state || state.terminalAt || state.sharedTree !== false || state.outcome !== "claimed") {
        return { ok: false, reason: "dispatch_unavailable", ticket, message: `${ticket.ref} does not have a live isolated claimed dispatch to recover.` };
      }
      if (state.executor !== executor || ticket.claim.runtime?.executor && ticket.claim.runtime.executor !== executor) {
        return { ok: false, reason: "executor_mismatch", ticket, message: `${ticket.ref} requires executor ${state.executor || "(unavailable)"}, not ${executor}.` };
      }
      const facts = immutableWorktreeFacts(slug, worktree);
      if (!facts) {
        return { ok: false, reason: "invalid_worktree", ticket, message: `${ticket.ref} recovery requires a linked worktree from this board project.` };
      }
      if (state.worktree && canonicalPath(state.worktree) !== facts.worktree) {
        return { ok: false, reason: "worktree_mismatch", ticket, message: `${ticket.ref} is bound to a different worktree and cannot be rebound.` };
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      state.sessionId = sessionId;
      state.agentId = null;
      state.worktree = facts.worktree;
      state.worktreeGitDirectory = facts.gitDirectory;
      state.worktreeCommonGitDirectory = facts.commonGitDirectory;
      state.worktreeCheckoutInstance = facts.checkoutInstance;
      state.worktreeObservedRevision = facts.revision;
      state.worktreeBindingSource = "live-claim-recovery";
      state.worktreeBoundAt = now;
      state.resumedAt = now;
      state.liveClaimRecovery = { at: now, by, executor, evidence };
      ticket.dispatchNonce = mintDispatchToken();
      state.tokenPrefix = dispatchTokenPrefix(ticket.dispatchNonce);
      writeDispatchTokenFile(ticket);
      syncClaimRuntimeIdentity(ticket, state);
      stampDispatchEvent(ticket, "live-claim-recovery", now);
      putTicket(slug, ticket);
      return {
        ok: true,
        ticket,
        token: ticket.dispatchNonce,
        recovery: { kind: "live_claim_resume", at: now, worktree: facts.worktree }
      };
    });
  }
  function recordDispatchLaunch(slug, idOrRef, opts) {
    opts = opts || {};
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const t = getTicket(slug, found.id);
      if (!t || !t.dispatchNonce || !dispatchTokenMatches(t.dispatchNonce, dispatchTokenForRequest(opts.token, opts.tokenFile)) || opts.executor !== canonicalPreparedDispatchExecutor(t)) {
        return { ok: false, reason: "not_prepared" };
      }
      const state = dispatchState(t);
      if (!state) return { ok: false, reason: "missing_state" };
      if (state.preparedCompatibility?.pluginInstall) {
        const currentInstall = checkSidequestInstall(readMeta(slug)?.path || "");
        if (preparedCompatibilityHasProvenMismatch(state, currentInstall)) {
          const retired = retirePreparedCompatibilityStaleAttempt(slug, t, "tokened-launch-refusal");
          return {
            ok: false,
            reason: "prepared_compatibility_stale",
            ticket: retired,
            message: `${t.ref}'s prepared dispatch was retired because its Sidequest install snapshot is stale. Stop this launch; the orchestrator can dispatch a fresh token.`
          };
        }
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      state.sessionId = opts.sessionId ? String(opts.sessionId) : state.sessionId || null;
      state.agentName = opts.agentName ? String(opts.agentName) : state.agentName || null;
      state.launchedAt = state.launchedAt || now;
      state.outcome = "launched";
      const lifecycle = t.lifecycleAttempt || state.lifecycleAttempt;
      const launchedAttempt = lifecycle?.state === "prepared" ? transitionAttempt(lifecycle, "launch") : lifecycle;
      if (launchedAttempt) {
        if (attemptDiagnostic(launchedAttempt)) return { ok: false, reason: "invalid_lifecycle" };
        t.lifecycleAttempt = launchedAttempt;
        state.lifecycleAttempt = launchedAttempt;
      }
      stampDispatchEvent(t, opts.source || "dispatch", now);
      putTicket(slug, t);
      return { ok: true, ticket: t };
    });
  }
  function terminalRuntimeMatches(state, claim, opts) {
    const sessionId = String(opts?.sessionId || "").trim();
    const executor = String(opts?.executor || "").trim();
    const taskName = String(opts?.taskName || "").trim();
    if (!sessionId || !executor || !taskName) return false;
    if (state?.sessionId !== sessionId || state?.executor !== executor || state?.agentName !== taskName) return false;
    const runtime = claim?.runtime;
    if (runtime && (runtime.sessionId !== sessionId || runtime.executor !== executor || runtime.agentName !== taskName)) return false;
    const agentId = String(opts?.agentId || "").trim();
    const agentName = String(opts?.agentName || "").trim();
    if (agentId && state.agentId && state.agentId !== agentId) return false;
    if (agentName && state.agentName && state.agentName !== agentName) return false;
    return true;
  }
  function claimSnapshot(claim) {
    if (!claim?.by || !claim?.at) return null;
    return { by: claim.by, at: claim.at };
  }
  function recordDispatchAgentFailure(slug, idOrRef, opts) {
    opts = opts || {};
    const failureShape = terminalAgentFailure(opts.error);
    if (!failureShape) return { ok: false, reason: "unrecognized_failure" };
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    const recorded = withTicketLock(slug, found.id, () => {
      const t = getTicket(slug, found.id);
      if (!t || !t.dispatchNonce || !dispatchTokenMatches(t.dispatchNonce, dispatchTokenForRequest(opts.token, opts.tokenFile)) || opts.executor !== canonicalPreparedDispatchExecutor(t)) {
        return { ok: false, reason: "not_prepared" };
      }
      const state = dispatchState(t);
      if (!state || !["launched", "claimed"].includes(state.outcome) || state.terminalAt) {
        return { ok: false, reason: "not_launched" };
      }
      if (!terminalRuntimeMatches(state, t.claim, opts)) return { ok: false, reason: "runtime_mismatch", ticket: t };
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const claim = claimSnapshot(t.claim);
      setDispatchTerminal(t, claim ? "died" : "failed", opts.source || "agent-terminal-failure", {
        slug,
        error: opts.error,
        failureShape
      });
      if (!claim) {
        t.dispatchNonce = null;
        t.dispatchExecutor = null;
      }
      stampDispatchEvent(t, opts.source || "agent-terminal-failure", now);
      putTicket(slug, t);
      return { ok: true, ticket: t, claim, dispatchBindingCleared: !claim };
    });
    if (!recorded?.ok || !recorded.claim || typeof releaseTerminalClaim !== "function") return recorded;
    const released = releaseTerminalClaim(slug, found.id, recorded.claim, opts.source || "agent-terminal-failure");
    return Object.assign({}, recorded, { claimReleased: Boolean(released?.ok), ticket: released?.ticket || recorded.ticket });
  }
  function recoverDispatchQuotaFailure(slug, idOrRef, opts) {
    opts = opts || {};
    const failure = claudeQuotaFailure(opts.error);
    if (!failure) return { ok: false, reason: "unrecognized_failure" };
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    return withTicketLock(slug, found.id, () => {
      const t = getTicket(slug, found.id);
      if (!t || !t.dispatchNonce || !dispatchTokenMatches(t.dispatchNonce, dispatchTokenForRequest(opts.token, opts.tokenFile)) || opts.executor !== canonicalPreparedDispatchExecutor(t)) {
        return { ok: false, reason: "not_prepared" };
      }
      if (t.claim && t.claim.by) return { ok: false, reason: "claimed" };
      const state = dispatchState(t);
      if (!state || state.outcome !== "launched" || state.terminalAt) return { ok: false, reason: "not_launched" };
      const failedRoute = normalizeRoute(state.route) || normalizeRoute({ model: t.model, effort: t.effort });
      const failedExec = failedRoute && resolveExec(failedRoute.model, failedRoute.effort);
      if (!failedExec || failedExec.backend !== "claude" || failedExec.runsModel !== failure.model) {
        return { ok: false, reason: "signature_route_mismatch" };
      }
      const fallback = resolveCategoryFallback(t.category, failedExec.runsModel);
      if (!fallback) return { ok: false, reason: "no_fallback" };
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const failedAttempt = {
        route: { model: failedExec.runsModel, effort: failedRoute.effort },
        executor: state.executor || canonicalPreparedDispatchExecutor(t),
        tokenPrefix: state.tokenPrefix || dispatchTokenPrefix(t.dispatchNonce),
        preparedAt: state.preparedAt || null,
        launchedAt: state.launchedAt || null,
        outcome: "quota_exhausted",
        failureShape: classifyDispatchFailure(opts.error),
        terminalAt: now,
        terminalSource: opts.source || "agent-launch-failure",
        failure: { kind: "claude_quota_exhausted", signature: failure.signature }
      };
      const attempts = (Array.isArray(state.attempts) ? state.attempts : []).concat(failedAttempt).slice(-8);
      const supersededTokens = (Array.isArray(state.supersededTokens) ? state.supersededTokens : []).concat({
        digest: dispatchTokenDigest(t.dispatchNonce),
        tokenPrefix: dispatchTokenPrefix(t.dispatchNonce),
        at: now
      }).slice(-8);
      const recovery = {
        kind: "claude_quota_exhausted",
        failedModel: failedExec.runsModel,
        failedEffort: failedRoute.effort,
        fallbackSource: fallback.source,
        model: fallback.model,
        effort: fallback.effort,
        signature: failure.signature,
        at: now
      };
      removeDispatchTokenFile(t);
      t.dispatchNonce = mintDispatchToken();
      t.dispatchExecutor = fallback.exec.agent;
      t.model = fallback.model;
      t.effort = fallback.effort;
      t.exec = execProjection(fallback.exec);
      const launchSeq = nextDispatchLaunchSeq(state);
      t.dispatch = {
        sessionId: opts.sessionId ? String(opts.sessionId) : state.sessionId || null,
        preparedBy: dispatchPreparationAttribution(opts),
        sharedTree: state.sharedTree === true,
        declaredFiles: Array.isArray(state.declaredFiles) ? state.declaredFiles.slice() : effectiveScope(slug, t),
        artifactMode: state.artifactMode === true,
        artifactRoot: state.artifactRoot || null,
        artifactScope: state.artifactScope || null,
        ...Array.isArray(state.artifactDirtyBaseline) ? { artifactDirtyBaseline: state.artifactDirtyBaseline.slice() } : {},
        tokenPrefix: dispatchTokenPrefix(t.dispatchNonce),
        tokenFile: newDispatchTokenFile(),
        executor: t.dispatchExecutor,
        description: spawnDescription(t, fallback.exec),
        launchSeq,
        launchName: dispatchLaunchName(t.ref, t.title, fallback.exec, fallback.effort, launchSeq),
        route: dispatchRouteState(fallback.model, fallback.effort, fallback.exec),
        storyContract: state.storyContract || storyExecutionContract(t.storyId ? getStory(slug, t.storyId) : null),
        ...state.storyContractDrift ? { storyContractDrift: state.storyContractDrift } : {},
        ...state.priorityOverride ? { priorityOverride: state.priorityOverride } : {},
        preparedAt: now,
        launchedAt: null,
        boundAt: null,
        claimedAt: null,
        terminalAt: null,
        outcome: "prepared",
        attempts,
        supersededTokens,
        recovery
      };
      writeDispatchTokenFile(t);
      stampDispatchEvent(t, opts.source || "agent-launch-failure", now);
      putTicket(slug, t);
      return { ok: true, ticket: t, token: t.dispatchNonce, recovery };
    });
  }
  function worktreeNamedAgentId(worktree) {
    const name = String(worktree || "").trim().split(/[\\/]+/).filter(Boolean).pop() || "";
    const match = /^agent-([0-9a-z]+)$/i.exec(name);
    return match ? match[1] : null;
  }
  function dispatchCreationCandidate(state, sessionId) {
    return Boolean(state && state.sessionId === sessionId && state.sharedTree === false && state.outcome === "launched" && !state.terminalAt && !state.worktree && !state.continuation?.sourceWorktree);
  }
  function bindDispatchWorktreeCreation(slug, sessionId, worktree) {
    const normalizedSessionId = String(sessionId || "").trim();
    const target = String(worktree || "").trim();
    const meta = readMeta(slug);
    if (!normalizedSessionId || !target || !meta?.path) return { ok: false, reason: "missing_binding_facts" };
    const repository = canonicalPath(meta.path);
    const boundWorktree = canonicalPath(target);
    for (const candidate of listTickets(slug)) {
      const state = dispatchState(candidate);
      if (!state || state.sessionId !== normalizedSessionId || state.sharedTree !== false || state.outcome !== "launched" || state.terminalAt || state.worktreeBindingSource !== "worktree-create" || !state.worktree || canonicalPath(state.worktree) !== boundWorktree) continue;
      const baseline = String(state.baseCommit || "").trim();
      if (baseline) return {
        ok: true,
        ref: candidate.ref,
        baseline,
        repository,
        worktree: boundWorktree,
        creationCompleted: Boolean(state.worktreeCreationCompletedAt),
        expectedGitDirectory: state.worktreeGitDirectory || null,
        expectedCommonGitDirectory: state.worktreeCommonGitDirectory || null,
        expectedCheckoutInstance: state.worktreeCheckoutInstance || null,
        expectedRevision: state.worktreeObservedRevision || null
      };
    }
    const busy = [];
    for (const candidate of listTickets(slug)) {
      if (!dispatchCreationCandidate(dispatchState(candidate), normalizedSessionId)) continue;
      const result = withTicketLock(slug, candidate.id, () => {
        const ticket = getTicket(slug, candidate.id);
        const state = dispatchState(ticket);
        if (!dispatchCreationCandidate(state, normalizedSessionId)) return { ok: false, reason: "already_bound" };
        const baseline = String(state.baseCommit || "").trim();
        if (!baseline) return { ok: false, reason: "baseline_unavailable" };
        state.worktree = boundWorktree;
        state.worktreeBindingSource = "worktree-create";
        state.worktreeNamedAgentId = worktreeNamedAgentId(boundWorktree);
        state.worktreeBoundAt = (/* @__PURE__ */ new Date()).toISOString();
        stampDispatchEvent(ticket, "worktree-create-binding", state.worktreeBoundAt);
        putTicket(slug, ticket);
        return { ok: true, ref: ticket.ref, baseline, repository, worktree: boundWorktree };
      });
      if (result?.ok) return result;
      if (result?.reason === "busy") busy.push(candidate.ref);
    }
    if (busy.length) {
      return {
        ok: false,
        reason: "dispatch_binding_busy",
        detail: `${busy.join(", ")} launched for this session, but another Sidequest process held its ticket lock past the wait, so the binding timed out. Retry the same spawn; the dispatch is still launched and unbound`
      };
    }
    const detail = worktreeCreationMissDetail(slug, normalizedSessionId);
    return detail ? { ok: false, reason: "dispatch_binding_unavailable", detail } : { ok: false, reason: "dispatch_binding_unavailable" };
  }
  function worktreeCreationMissDetail(slug, sessionId) {
    const notes = [];
    for (const candidate of listTickets(slug)) {
      const state = dispatchState(candidate);
      if (!state || state.terminalAt || state.sharedTree !== false) continue;
      const owner = String(state.sessionId || state.preparedBy?.sessionId || "");
      if (owner !== sessionId) continue;
      if (state.outcome === "prepared") {
        notes.push(`${candidate.ref} is still prepared: the Agent PreToolUse hook never recorded its launch (it timed out, was killed, or refused), so re-run dispatch for ${candidate.ref} and spawn the returned spec`);
      } else if (state.outcome === "launched" && state.worktree) {
        notes.push(`${candidate.ref} is already bound to another worktree (${state.worktree})`);
      }
      if (notes.length >= 3) break;
    }
    return notes.join("; ");
  }
  function dispatchWorktreeCreationBoards(sessionId, excludeSlug, worktreeFor) {
    const normalizedSessionId = String(sessionId || "").trim();
    if (!normalizedSessionId) return [];
    const excluded = String(excludeSlug || "").trim();
    const resumed = [];
    const pending = [];
    for (const project of listProjects({ all: true })) {
      if (!project?.slug || project.slug === excluded) continue;
      const meta = readMeta(project.slug);
      if (!meta?.path) continue;
      const repository = canonicalPath(meta.path);
      const target = typeof worktreeFor === "function" ? canonicalPath(worktreeFor(repository)) : null;
      let unbound = false;
      let reentered = false;
      for (const candidate of listTickets(project.slug)) {
        const state = dispatchState(candidate);
        if (dispatchCreationCandidate(state, normalizedSessionId)) unbound = true;
        else if (target && state && state.sessionId === normalizedSessionId && state.sharedTree === false && state.outcome === "launched" && !state.terminalAt && state.worktreeBindingSource === "worktree-create" && state.worktree && canonicalPath(state.worktree) === target) reentered = true;
      }
      if (reentered) resumed.push({ slug: project.slug, repository });
      else if (unbound) pending.push({ slug: project.slug, repository });
    }
    return resumed.length ? resumed : pending;
  }
  function completeDispatchWorktreeCreation(slug, sessionId, worktree) {
    const normalizedSessionId = String(sessionId || "").trim();
    const target = String(worktree || "").trim();
    if (!normalizedSessionId || !target) return { ok: false, reason: "missing_binding_facts" };
    const boundWorktree = canonicalPath(target);
    for (const candidate of listTickets(slug)) {
      const state = dispatchState(candidate);
      if (!state || state.sessionId !== normalizedSessionId || state.sharedTree !== false || state.outcome !== "launched" || state.terminalAt || state.worktreeBindingSource !== "worktree-create" || !state.worktree || canonicalPath(state.worktree) !== boundWorktree) continue;
      return withTicketLock(slug, candidate.id, () => {
        const ticket = getTicket(slug, candidate.id);
        const current = dispatchState(ticket);
        if (!current || current.sessionId !== normalizedSessionId || current.sharedTree !== false || current.outcome !== "launched" || current.terminalAt || current.worktreeBindingSource !== "worktree-create" || !current.worktree || canonicalPath(current.worktree) !== boundWorktree) {
          return { ok: false, reason: "dispatch_binding_unavailable" };
        }
        const facts = immutableWorktreeFacts(slug, boundWorktree);
        if (!facts) return { ok: false, reason: "invalid_worktree_binding" };
        const baseline = String(current.baseCommit || "").trim();
        if (!baseline || facts.revision !== baseline) return { ok: false, reason: "worktree_revision_mismatch" };
        if (current.worktreeCreationCompletedAt) {
          const unchanged = canonicalPath(String(current.worktreeGitDirectory || "")) === facts.gitDirectory && canonicalPath(String(current.worktreeCommonGitDirectory || "")) === facts.commonGitDirectory && String(current.worktreeCheckoutInstance || "") === facts.checkoutInstance && String(current.worktreeObservedRevision || "") === facts.revision;
          return unchanged ? { ok: true, alreadyCompleted: true } : { ok: false, reason: "worktree_identity_mismatch" };
        }
        current.worktreeGitDirectory = facts.gitDirectory;
        current.worktreeCommonGitDirectory = facts.commonGitDirectory;
        current.worktreeCheckoutInstance = facts.checkoutInstance;
        current.worktreeObservedRevision = facts.revision;
        current.worktreeCreationCompletedAt = (/* @__PURE__ */ new Date()).toISOString();
        stampDispatchEvent(ticket, "worktree-create-complete", current.worktreeCreationCompletedAt);
        putTicket(slug, ticket);
        return { ok: true, alreadyCompleted: false };
      });
    }
    return { ok: false, reason: "dispatch_binding_unavailable" };
  }
  function recordDispatchWorktreeProvisioningFailure(slug, sessionId, worktree, failure) {
    const normalizedSessionId = String(sessionId || "").trim();
    const target = String(worktree || "").trim();
    const command = String(failure?.command || "").trim();
    const reason = String(failure?.reason || "").trim();
    if (!normalizedSessionId || !target || !command || !reason) return { ok: false, reason: "missing_provisioning_failure_facts" };
    const boundWorktree = canonicalPath(target);
    for (const candidate of listTickets(slug)) {
      const state = dispatchState(candidate);
      if (!state || state.sessionId !== normalizedSessionId || state.sharedTree !== false || state.outcome !== "launched" || state.terminalAt || state.worktreeBindingSource !== "worktree-create" || !state.worktree || canonicalPath(state.worktree) !== boundWorktree) continue;
      return withTicketLock(slug, candidate.id, () => {
        const ticket = getTicket(slug, candidate.id);
        const current = dispatchState(ticket);
        if (!current || current.sessionId !== normalizedSessionId || current.sharedTree !== false || current.outcome !== "launched" || current.terminalAt || current.worktreeBindingSource !== "worktree-create" || !current.worktree || canonicalPath(current.worktree) !== boundWorktree || !current.worktreeCreationCompletedAt) {
          return { ok: false, reason: "dispatch_binding_unavailable" };
        }
        current.worktreeProvisioningFailure = {
          command,
          reason,
          stderrTail: String(failure?.stderrTail || "").trim().slice(-1e3),
          at: (/* @__PURE__ */ new Date()).toISOString()
        };
        stampDispatchEvent(ticket, "worktree-setup-incomplete", current.worktreeProvisioningFailure.at);
        putTicket(slug, ticket);
        return { ok: true };
      });
    }
    return { ok: false, reason: "dispatch_binding_unavailable" };
  }
  function recoverDispatchWorktreeCreation(slug, sessionId, worktree, error) {
    const normalizedSessionId = String(sessionId || "").trim();
    const target = String(worktree || "").trim();
    const meta = readMeta(slug);
    if (!normalizedSessionId || !target || !meta?.path) return { ok: false, reason: "missing_binding_facts" };
    const boundWorktree = canonicalPath(target);
    const matches = listTickets(slug).filter((candidate) => {
      const state = dispatchState(candidate);
      return Boolean(state && state.sessionId === normalizedSessionId && state.sharedTree === false && state.outcome === "launched" && !state.terminalAt && state.worktreeBindingSource === "worktree-create" && state.worktree && canonicalPath(state.worktree) === boundWorktree);
    });
    if (matches.length !== 1) return { ok: false, reason: matches.length ? "ambiguous_binding" : "dispatch_binding_unavailable" };
    const terminal = withTicketLock(slug, matches[0].id, () => {
      const ticket = getTicket(slug, matches[0].id);
      const state = dispatchState(ticket);
      if (!state || state.sessionId !== normalizedSessionId || state.sharedTree !== false || state.outcome !== "launched" || state.terminalAt || state.worktreeBindingSource !== "worktree-create" || !state.worktree || canonicalPath(state.worktree) !== boundWorktree) {
        return { ok: false, reason: "dispatch_binding_unavailable" };
      }
      const facts = immutableWorktreeFacts(slug, boundWorktree);
      const baseline = String(state.baseCommit || "").trim();
      if (!state.worktreeCreationCompletedAt && facts && baseline && facts.revision === baseline) {
        state.worktreeGitDirectory = facts.gitDirectory;
        state.worktreeCommonGitDirectory = facts.commonGitDirectory;
        state.worktreeCheckoutInstance = facts.checkoutInstance;
        state.worktreeObservedRevision = facts.revision;
        state.worktreeCreationCompletedAt = (/* @__PURE__ */ new Date()).toISOString();
      }
      setDispatchTerminal(ticket, "failed", "worktree-create-recovery", {
        slug,
        error,
        failureShape: "worktree_create_failed"
      });
      ticket.dispatchNonce = null;
      ticket.dispatchExecutor = null;
      stampDispatchEvent(ticket, "worktree-create-recovery");
      putTicket(slug, ticket);
      return { ok: true, ticket };
    });
    if (!terminal?.ok) return terminal;
    const cleanup = reclaimUnclaimedDispatchWorktree(meta.path, dispatchState(terminal.ticket));
    return { ok: true, ticket: terminal.ticket, cleanup };
  }
  function uncreatedWorktreeCreationAttempt(ticket, state, sessionId, worktree) {
    if (!state || !ticket?.dispatchNonce) return false;
    if (state.sessionId !== sessionId || state.sharedTree !== false) return false;
    if (state.outcome !== "launched" || state.terminalAt) return false;
    if (state.worktreeBindingSource !== "worktree-create" || !state.worktree) return false;
    if (state.worktreeCreationCompletedAt) return false;
    if (state.claimedAt || ticket.claim?.by || ticket.checkpoint) return false;
    return !worktree || canonicalPath(state.worktree) === worktree;
  }
  function rollbackDispatchWorktreeCreation(sessionId, opts) {
    const normalizedSessionId = String(sessionId || "").trim();
    if (!normalizedSessionId) return { ok: false, reason: "missing_binding_facts" };
    const target = String(opts?.worktree || "").trim();
    const boundWorktree = target ? canonicalPath(target) : null;
    const matches = [];
    for (const project of listProjects({ all: true })) {
      if (!project?.slug) continue;
      for (const candidate of listTickets(project.slug)) {
        if (!uncreatedWorktreeCreationAttempt(candidate, dispatchState(candidate), normalizedSessionId, boundWorktree)) continue;
        matches.push({ slug: project.slug, id: candidate.id });
      }
    }
    if (matches.length !== 1) return { ok: false, reason: matches.length ? "ambiguous_binding" : "dispatch_binding_unavailable" };
    const match = matches[0];
    return withTicketLock(match.slug, match.id, () => {
      const ticket = getTicket(match.slug, match.id);
      const state = dispatchState(ticket);
      if (!uncreatedWorktreeCreationAttempt(ticket, state, normalizedSessionId, boundWorktree)) return { ok: false, reason: "dispatch_binding_unavailable" };
      const staleWorktree = String(state.worktree || "");
      setDispatchTerminal(ticket, "failed", "worktree-create-rollback", {
        slug: match.slug,
        error: opts?.error,
        failureShape: "worktree_create_failed"
      });
      ticket.dispatchNonce = null;
      ticket.dispatchExecutor = null;
      stampDispatchEvent(ticket, "worktree-create-rollback");
      putTicket(match.slug, ticket);
      return { ok: true, ref: ticket.ref, slug: match.slug, worktree: staleWorktree };
    });
  }
  function recordSanctionedCommit(slug, idOrRef, opts) {
    const by = String(opts?.by || "").trim();
    const commit = String(opts?.commit || "").trim().toLowerCase();
    const found = getTicket(slug, idOrRef);
    if (!found) return { ok: false, reason: "not_found" };
    if (!by || !commit) return { ok: false, reason: "missing_sanctioned_commit_facts" };
    return withTicketLock(slug, found.id, () => {
      const ticket = getTicket(slug, found.id);
      const state = dispatchState(ticket);
      if (!state) return { ok: false, reason: "no_dispatch", ticket };
      if (ticket.claim?.by !== by) return { ok: false, reason: "not_owner", ticket };
      const recorded = Array.isArray(state.sanctionedCommits) ? state.sanctionedCommits.map(String) : [];
      if (!recorded.includes(commit)) recorded.push(commit);
      state.sanctionedCommits = recorded;
      putTicket(slug, ticket);
      return { ok: true, ticket, sanctionedCommits: recorded };
    });
  }
  function sanctionedRevisionsForLiveClaim(ticket, state) {
    if (!ticket?.claim?.by || !Array.isArray(state?.sanctionedCommits)) return [];
    return state.sanctionedCommits.map((commit) => String(commit).toLowerCase());
  }
  function worktreeIdentityKey(worktree) {
    const normalized = canonicalPath(String(worktree || "")).replace(/\\/g, "/");
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  }
  function dispatchesForObservedWorktree(candidates, observedWorktree) {
    if (candidates.length <= 1 || !observedWorktree) return candidates;
    const observed = worktreeIdentityKey(observedWorktree);
    return candidates.filter((candidate) => {
      if (!candidate.worktree) return false;
      const expected = worktreeIdentityKey(candidate.worktree);
      return observed === expected || observed.startsWith(`${expected}/`);
    });
  }
  function dispatchIsolationExpectation(identity) {
    const sessionId = String(identity?.sessionId || "").trim();
    const executor = String(identity?.executor || "").trim();
    const agentId = String(identity?.agentId || "").trim();
    const observedWorktree = String(identity?.observedWorktree || "").trim();
    if (!agentId && !(sessionId && executor)) return null;
    const byAgent = [];
    const bySession = [];
    for (const project of listProjects({ all: true })) {
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (!state) continue;
        const terminalWithoutClaim = Boolean(state.terminalAt && !(ticket.claim && ticket.claim.by));
        const candidate = {
          ref: ticket.ref,
          project: project.slug,
          projectPath: readMeta(project.slug)?.path || null,
          sharedTree: state.sharedTree !== false,
          terminal: terminalWithoutClaim,
          // Which terminal outcome ended the attempt, and whose candidate is pending, so the write guard can
          // tell a submitted executor (ticket still doing, repair through rework) from a released one (SQ-463).
          terminalOutcome: state.terminalAt && state.outcome ? String(state.outcome) : null,
          submissionOwner: ticket.submission?.by ? String(ticket.submission.by) : null,
          agentId: state.agentId ? String(state.agentId) : null,
          worktree: state.worktree ? String(state.worktree) : null,
          worktreeGitDirectory: state.worktreeGitDirectory ? String(state.worktreeGitDirectory) : null,
          worktreeCommonGitDirectory: state.worktreeCommonGitDirectory ? String(state.worktreeCommonGitDirectory) : null,
          worktreeCheckoutInstance: state.worktreeCheckoutInstance ? String(state.worktreeCheckoutInstance) : null,
          worktreeObservedRevision: state.worktreeObservedRevision ? String(state.worktreeObservedRevision) : null,
          worktreeBindingSource: state.worktreeBindingSource ? String(state.worktreeBindingSource) : null,
          baseCommit: state.baseCommit ? String(state.baseCommit) : null,
          sanctionedRevisions: sanctionedRevisionsForLiveClaim(ticket, state),
          claimHeld: Boolean(ticket.claim && ticket.claim.by),
          phase: state.terminalAt ? "terminal" : state.outcome === "claimed" ? "claimed" : "bound",
          externalWorktrees: Array.isArray(ticket.externalWorktrees) ? ticket.externalWorktrees.map(String) : []
        };
        if (agentId && candidate.agentId === agentId) byAgent.push(candidate);
        else if (!terminalWithoutClaim && sessionId && executor && state.sessionId === sessionId && state.executor === executor && ["launched", "claimed"].includes(state.outcome)) {
          bySession.push(candidate);
        }
      }
    }
    const agentMatches = dispatchesForObservedWorktree(byAgent, observedWorktree);
    const sessionMatches = dispatchesForObservedWorktree(bySession, observedWorktree);
    const matchedByAgentIdentity = agentMatches.length === 1;
    const matched = matchedByAgentIdentity ? agentMatches : sessionMatches.length === 1 ? sessionMatches : [];
    if (!matched.length) return null;
    const expectation = matched[0];
    return {
      ref: expectation.ref,
      project: expectation.project,
      projectPath: expectation.projectPath,
      sharedTree: matched.some((candidate) => candidate.sharedTree),
      terminal: matched.some((candidate) => candidate.terminal),
      terminalOutcome: expectation.terminalOutcome,
      submissionOwner: expectation.submissionOwner,
      matchedBy: matchedByAgentIdentity ? "agent" : "session",
      identityBound: Boolean(agentId && expectation.agentId === agentId),
      dispatchBaseline: expectation.baseCommit,
      sanctionedRevisions: expectation.sanctionedRevisions,
      claimHeld: expectation.claimHeld,
      phase: expectation.phase,
      expectedWorktree: expectation.worktree,
      expectedGitDirectory: expectation.worktreeGitDirectory,
      expectedCommonGitDirectory: expectation.worktreeCommonGitDirectory,
      expectedCheckoutInstance: expectation.worktreeCheckoutInstance,
      expectedRevision: expectation.worktreeObservedRevision,
      worktreeBindingSource: expectation.worktreeBindingSource,
      externalWorktrees: expectation.externalWorktrees
    };
  }
  function dispatchIdentityDiagnosis(identity) {
    const sessionId = String(identity?.sessionId || "").trim();
    const executor = String(identity?.executor || "").trim();
    const agentId = String(identity?.agentId || "").trim();
    const observedWorktree = String(identity?.observedWorktree || "").trim();
    const observed = observedWorktree ? worktreeIdentityKey(observedWorktree) : "";
    const counts = { live: 0, session: 0, sessionExecutor: 0, agent: 0, worktree: 0 };
    for (const project of listProjects({ all: true })) {
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (!state || state.terminalAt && !ticket.claim?.by || !["launched", "claimed"].includes(state.outcome)) continue;
        counts.live += 1;
        if (sessionId && state.sessionId === sessionId) {
          counts.session += 1;
          if (executor && state.executor === executor) counts.sessionExecutor += 1;
        }
        if (agentId && state.agentId && String(state.agentId) === agentId) counts.agent += 1;
        if (observed && state.worktree && worktreeIdentityKey(state.worktree) === observed) counts.worktree += 1;
      }
    }
    return counts;
  }
  function dispatchUnboundClaim(identity) {
    const sessionId = String(identity?.sessionId || "").trim();
    const executor = String(identity?.executor || "").trim();
    const observedWorktree = String(identity?.observedWorktree || "").trim();
    const agentName = String(identity?.agentName || "").trim();
    if (!sessionId || !executor) return null;
    const matches = [];
    for (const project of listProjects({ all: true })) {
      const projectPath = readMeta(project.slug)?.path || null;
      if (observedWorktree && (!projectPath || worktreeIdentityKey(projectPath) !== worktreeIdentityKey(observedWorktree))) continue;
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (!state || state.sharedTree !== true || state.sessionId !== sessionId || state.executor !== executor || state.agentId || !ticket.claim?.by || state.terminalAt || state.outcome !== "claimed") continue;
        if (agentName && state.agentName && state.agentName !== agentName) continue;
        matches.push({ ref: ticket.ref, project: project.slug });
      }
    }
    return matches.length === 1 ? matches[0] : null;
  }
  function dispatchWorkspace(slug, ticket) {
    const state = dispatchState(ticket);
    const projectPath = readMeta(slug)?.path || null;
    if (!state || !projectPath) return null;
    const baseCommit = String(state.baseCommit || "").trim() || null;
    if (state.sharedTree !== false) return baseCommit ? { root: projectPath, base: baseCommit } : null;
    const agentId = String(state.agentId || "").trim();
    if (!agentId) return null;
    const root = String(state.worktree || "").trim();
    if (!root || !fs.existsSync(root)) return null;
    let base = baseCommit;
    if (!base) {
      try {
        base = integrationTarget(slug)?.upstream || null;
      } catch (_) {
        base = null;
      }
    }
    return base ? { root, base } : null;
  }
  function dispatchDelta(slug, ticket) {
    const state = dispatchState(ticket);
    const projectPath = readMeta(slug)?.path || null;
    const sharedTreeWithoutCommit = state && state.sharedTree !== false && projectPath ? { root: projectPath, base: null } : null;
    const workspace = dispatchWorkspace(slug, ticket) || sharedTreeWithoutCommit;
    if (!workspace) return { ok: false, reason: "workspace_unavailable" };
    try {
      const workingState = state?.sharedTree !== false ? postDispatchWorkingState(slug, state) : { working: commitScope.workingPaths(workspace.root), preExisting: [], baselineRecorded: false };
      let head = null;
      try {
        head = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
          cwd: workspace.root,
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"]
        }).trim();
      } catch (error) {
        if (workspace.base) throw error;
      }
      let commits = [];
      if (head && workspace.base) {
        const base = execFileSync("git", ["rev-parse", "--verify", `${workspace.base}^{commit}`], {
          cwd: workspace.root,
          encoding: "utf8",
          windowsHide: true
        }).trim();
        commits = base === head ? [] : execFileSync("git", ["rev-list", `${base}..${head}`], {
          cwd: workspace.root,
          encoding: "utf8",
          windowsHide: true
        }).trim().split(/\r?\n/).filter(Boolean);
      } else if (head) {
        commits = execFileSync("git", ["rev-list", "--reverse", head], {
          cwd: workspace.root,
          encoding: "utf8",
          windowsHide: true
        }).trim().split(/\r?\n/).filter(Boolean);
      }
      const committed = commits.length ? commitScope.rangePaths(workspace.root, commits) : [];
      return { ok: true, workspace, ...workingState, committed };
    } catch (error) {
      return { ok: false, reason: "git_error", message: error?.message || String(error) };
    }
  }
  function activeSharedTreeClaim(identity) {
    const agentId = String(identity?.agentId || "").trim();
    const executor = String(identity?.executor || "").trim();
    if (!agentId || !executor) return null;
    const matches = [];
    for (const project of listProjects({ all: true })) {
      const projectPath = readMeta(project.slug)?.path || null;
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (!state || state.sharedTree !== true || state.terminalAt || !ticket.claim?.by) continue;
        if (String(state.agentId || "") !== agentId || String(state.executor || "") !== executor) continue;
        matches.push({ ref: ticket.ref, project: project.slug, projectPath });
      }
    }
    return matches.length === 1 ? matches[0] : null;
  }
  function dispatchIdentityAmbiguous(matches, agentName) {
    return matches.length > 1 && (!agentName || matches.some((match) => match.sharedTree === false) || new Set(matches.map((match) => match.slug)).size > 1);
  }
  function dispatchCanBindRuntimeIdentity(state, sessionId, executor, agentId, agentName) {
    if (!state || state.sessionId !== sessionId || state.executor !== executor || !["launched", "claimed"].includes(state.outcome)) return false;
    if (agentName && state.agentName && state.agentName !== agentName) return false;
    if (agentId) return !state.agentId || state.agentId === agentId;
    return Boolean(agentName && state.agentName === agentName);
  }
  function syncClaimRuntimeIdentity(ticket, state) {
    const runtime = ticket?.claim?.runtime;
    if (!runtime || runtime.sessionId !== state?.sessionId || runtime.executor !== state?.executor) return;
    ticket.claim.runtime = {
      sessionId: state.sessionId || null,
      executor: state.executor || null,
      agentId: state.agentId || null,
      agentName: state.agentName || null
    };
  }
  function recordDispatchRuntimeIdentity(slug, state, agentId, agentName, now, worktreeFacts) {
    if (state.sharedTree === false && !state.continuation?.sourceWorktree && worktreeFacts && (!boundIsolatedWorktree(state) || canonicalPath(state.worktree) !== worktreeFacts.worktree)) return false;
    if (state.sharedTree === false && !state.continuation?.sourceWorktree && worktreeFacts && state.worktreeCreationCompletedAt && (canonicalPath(String(state.worktreeGitDirectory || "")) !== worktreeFacts.gitDirectory || canonicalPath(String(state.worktreeCommonGitDirectory || "")) !== worktreeFacts.commonGitDirectory || String(state.worktreeCheckoutInstance || "") !== worktreeFacts.checkoutInstance || String(state.worktreeObservedRevision || "") !== worktreeFacts.revision)) return false;
    if (state.sharedTree === false && state.continuation?.sourceWorktree && worktreeFacts && (canonicalPath(String(state.worktree || "")) !== worktreeFacts.worktree || canonicalPath(String(state.worktreeGitDirectory || "")) !== worktreeFacts.gitDirectory || canonicalPath(String(state.worktreeCommonGitDirectory || "")) !== worktreeFacts.commonGitDirectory || String(state.worktreeCheckoutInstance || "") !== worktreeFacts.checkoutInstance)) return false;
    if (agentId) state.agentId = agentId;
    if (agentName) state.agentName = agentName;
    if (state.sharedTree === false && !state.continuation?.sourceWorktree && worktreeFacts) {
      state.worktree = worktreeFacts.worktree;
      state.worktreeGitDirectory = worktreeFacts.gitDirectory;
      state.worktreeCommonGitDirectory = worktreeFacts.commonGitDirectory;
      state.worktreeCheckoutInstance = worktreeFacts.checkoutInstance;
      state.worktreeObservedRevision = worktreeFacts.revision;
      state.worktreeBoundAt = state.worktreeBoundAt || now || (/* @__PURE__ */ new Date()).toISOString();
    }
    state.boundAt = state.boundAt || now || (/* @__PURE__ */ new Date()).toISOString();
    return true;
  }
  function bindDispatchClaimToken(state, attempt, sessionId, executor, now) {
    const normalizedSessionId = String(sessionId || "").trim();
    const normalizedExecutor = String(executor || "").trim();
    if (!state || !normalizedSessionId || !normalizedExecutor || !["prepared", "launched"].includes(attempt?.state)) return null;
    const boundAttempt = transitionAttempt(attempt, attempt.state === "prepared" ? "bind_claim_token" : "bind");
    if (attemptDiagnostic(boundAttempt)) return null;
    state.sessionId = normalizedSessionId;
    state.executor = normalizedExecutor;
    state.boundAt = state.boundAt || now || (/* @__PURE__ */ new Date()).toISOString();
    state.bindSource = "claim_token";
    return boundAttempt;
  }
  function unclaimedCreationReservation(ticket, state, sessionId) {
    return Boolean(state && state.sessionId === sessionId && state.sharedTree === false && !state.terminalAt && !state.continuation?.sourceWorktree && state.worktreeBindingSource === "worktree-create" && state.worktree && !state.agentId && !state.claimedAt && !ticket?.claim?.by);
  }
  function applyExchangedCreationBinding(state, facts, otherRef, now) {
    const from = canonicalPath(state.worktree);
    state.worktree = facts.worktree;
    state.worktreeNamedAgentId = worktreeNamedAgentId(facts.worktree);
    state.worktreeGitDirectory = facts.gitDirectory;
    state.worktreeCommonGitDirectory = facts.commonGitDirectory;
    state.worktreeCheckoutInstance = facts.checkoutInstance;
    state.worktreeObservedRevision = facts.revision;
    state.worktreeBoundAt = now;
    state.worktreeBindingExchange = { at: now, from, with: otherRef, reason: "creation_order" };
  }
  function exchangeCrossedCreationBinding(slug, ticketId, sessionId, reportedWorktree) {
    const reported = canonicalPath(String(reportedWorktree || "").trim());
    const target = getTicket(slug, ticketId);
    const targetState = dispatchState(target);
    if (!reported || !unclaimedCreationReservation(target, targetState, sessionId)) return null;
    const held = canonicalPath(targetState.worktree);
    if (held === reported) return null;
    const holder = listTickets(slug).find((candidate) => candidate.id !== target.id && unclaimedCreationReservation(candidate, dispatchState(candidate), sessionId) && canonicalPath(dispatchState(candidate).worktree) === reported);
    if (!holder) return null;
    const baseline = String(targetState.baseCommit || "").trim();
    if (!baseline || baseline !== String(dispatchState(holder).baseCommit || "").trim()) return null;
    const reportedFacts = immutableWorktreeFacts(slug, reported);
    const heldFacts = immutableWorktreeFacts(slug, held);
    if (!reportedFacts || !heldFacts || reportedFacts.revision !== baseline || heldFacts.revision !== baseline) return null;
    const [firstId, secondId] = [target.id, holder.id].sort();
    const factsFor = /* @__PURE__ */ new Map([[target.id, reportedFacts], [holder.id, heldFacts]]);
    const refFor = /* @__PURE__ */ new Map([[target.id, holder.ref], [holder.id, target.ref]]);
    return withTicketLocks(slug, [firstId, secondId], () => {
      const now = (/* @__PURE__ */ new Date()).toISOString();
      for (const id of [firstId, secondId]) {
        const ticket = getTicket(slug, id);
        const state = dispatchState(ticket);
        if (!unclaimedCreationReservation(ticket, state, sessionId)) return null;
        const facts = factsFor.get(id);
        if (!facts || canonicalPath(state.worktree) === facts.worktree) return null;
        applyExchangedCreationBinding(state, facts, refFor.get(id), now);
        stampDispatchEvent(ticket, "worktree-create-exchange", now);
        putTicket(slug, ticket);
      }
      return { ok: true, exchangedWith: holder.ref };
    });
  }
  function provenLeaseOccupancy(state, worktree) {
    const candidate = String(worktree || "").trim();
    if (!state?.worktreeOccupancyProvenAt || !state.worktree || !candidate) return false;
    return canonicalPath(state.worktree) === canonicalPath(candidate);
  }
  function recordProvenLeaseOccupancy(state, agentId, now) {
    if (!state || state.sharedTree !== false || !state.worktree) return;
    state.worktreeOccupancyProvenAt = now || (/* @__PURE__ */ new Date()).toISOString();
    state.worktreeOccupancyProvenBy = String(agentId || "").trim() || null;
  }
  function claimLeaseExchangeable(state, sessionId) {
    return Boolean(state && state.sessionId === sessionId && state.sharedTree === false && !state.terminalAt && !state.continuation?.sourceWorktree && state.worktreeBindingSource === "worktree-create" && state.worktree);
  }
  function exchangeClaimedCreationBinding(slug, ticketId, opts) {
    const sessionId = String(opts?.sessionId || "").trim();
    const agentId = String(opts?.agentId || "").trim();
    const reported = canonicalPath(String(opts?.reported || "").trim());
    const target = getTicket(slug, ticketId);
    const targetState = dispatchState(target);
    if (!reported || !sessionId || !claimLeaseExchangeable(targetState, sessionId)) {
      return { ok: false, reason: "lease_not_exchangeable" };
    }
    const boundAgent = String(targetState.agentId || "").trim();
    if (boundAgent && agentId && boundAgent !== agentId) return { ok: false, reason: "runtime_identity_mismatch" };
    const held = canonicalPath(targetState.worktree);
    if (held === reported) return { ok: true, exchanged: false };
    if (provenLeaseOccupancy(targetState, held)) return { ok: false, reason: "lease_occupancy_proven" };
    const holder = listTickets(slug).find((candidate) => candidate.id !== target.id && claimLeaseExchangeable(dispatchState(candidate), sessionId) && canonicalPath(dispatchState(candidate).worktree) === reported);
    if (!holder) return { ok: false, reason: "no_crossed_reservation" };
    const holderState = dispatchState(holder);
    if (provenLeaseOccupancy(holderState, reported)) return { ok: false, reason: "holder_occupancy_proven", holder: holder.ref };
    const baseline = String(targetState.baseCommit || "").trim();
    if (!baseline || baseline !== String(holderState.baseCommit || "").trim()) {
      return { ok: false, reason: "baseline_mismatch", holder: holder.ref };
    }
    const reportedFacts = immutableWorktreeFacts(slug, reported);
    const heldFacts = immutableWorktreeFacts(slug, held);
    if (!reportedFacts || !heldFacts) return { ok: false, reason: "checkout_facts_unreadable", holder: holder.ref };
    if (reportedFacts.revision !== baseline || heldFacts.revision !== baseline) {
      return { ok: false, reason: "checkout_moved_off_baseline", holder: holder.ref };
    }
    const [firstId, secondId] = [target.id, holder.id].sort();
    const factsFor = /* @__PURE__ */ new Map([[target.id, reportedFacts], [holder.id, heldFacts]]);
    const refFor = /* @__PURE__ */ new Map([[target.id, holder.ref], [holder.id, target.ref]]);
    const exchanged = withTicketLocks(slug, [firstId, secondId], () => {
      const now = (/* @__PURE__ */ new Date()).toISOString();
      for (const id of [firstId, secondId]) {
        const ticket = getTicket(slug, id);
        const state = dispatchState(ticket);
        if (!claimLeaseExchangeable(state, sessionId)) return null;
        const facts = factsFor.get(id);
        if (!facts || canonicalPath(state.worktree) === facts.worktree) return null;
        if (provenLeaseOccupancy(state, canonicalPath(state.worktree))) return null;
        applyExchangedCreationBinding(state, facts, refFor.get(id), now);
        stampDispatchEvent(ticket, "worktree-claim-exchange", now);
        putTicket(slug, ticket);
      }
      return { ok: true, exchanged: true, holder: holder.ref };
    });
    return exchanged || { ok: false, reason: "exchange_lost_race", holder: holder.ref };
  }
  function claimWorktreeReconciliation(slug, ticketId, opts) {
    const ticket = getTicket(slug, ticketId);
    const state = dispatchState(ticket);
    if (!ticket || !state || state.sharedTree !== false || state.terminalAt) return { ok: true, facts: null };
    if (state.continuation?.sourceWorktree) return { ok: true, facts: null };
    const observedCheckout = String(opts?.observedCheckout || "").trim();
    const observed = String(opts?.observedWorktree || "").trim();
    if (!observed && !observedCheckout) return { ok: true, facts: null };
    const leased = boundIsolatedWorktree(state) ? canonicalPath(state.worktree) : null;
    if (!observed) {
      return { ok: false, reason: "worktree_isolation_lost", leased, observed: canonicalPath(observedCheckout) };
    }
    const reported = canonicalPath(observed);
    if (provenLeaseOccupancy(state, reported)) return { ok: true, facts: null, proven: true };
    if (!leased) return { ok: false, reason: "worktree_lease_unbound", leased: null, observed: reported };
    let exchangedWith = null;
    if (leased !== reported) {
      const exchange = exchangeClaimedCreationBinding(slug, ticket.id, {
        sessionId: opts?.sessionId,
        agentId: opts?.agentId,
        reported
      });
      if (!exchange.ok) {
        return {
          ok: false,
          reason: "worktree_cross_bind",
          leased,
          observed: reported,
          detail: exchange.reason,
          holder: exchange.holder || null,
          // The harness names a checkout after the agent it made it for, so the OBSERVED path says which
          // runtime owns the tree this executor is standing in. That is the fact that separates the two shapes
          // of this defect: the same agent id means a crossed lease, a different one means this runtime is
          // standing in a sibling's checkout, and the holder ref says which ticket that sibling holds.
          observedAgentId: worktreeNamedAgentId(reported)
        };
      }
      exchangedWith = exchange.holder || null;
    }
    const facts = immutableWorktreeFacts(slug, reported);
    if (!facts) return { ok: false, reason: "invalid_worktree_binding", leased, observed: reported };
    return { ok: true, facts, observed: reported, exchangedWith };
  }
  function recordClaimWorktreeRefusal(ticket, state, agentId, refusal, now) {
    if (!state || !refusal || refusal.ok) return;
    state.claimWorktreeRefusal = {
      reason: String(refusal.reason || "worktree_cross_bind"),
      leased: refusal.leased || null,
      observed: refusal.observed || null,
      detail: refusal.detail || null,
      holder: refusal.holder || null,
      observedAgentId: refusal.observedAgentId || null,
      leasedAgentId: refusal.leasedAgentId || null,
      agentId: String(agentId || "").trim() || null,
      at: now || (/* @__PURE__ */ new Date()).toISOString()
    };
    stampDispatchEvent(ticket, "claim-worktree-refusal", state.claimWorktreeRefusal.at);
  }
  function clearClaimWorktreeRefusal(state) {
    if (state?.claimWorktreeRefusal) delete state.claimWorktreeRefusal;
  }
  function claimWorktreeRefusalText(ref, refusal) {
    const observed = refusal?.observed || "a checkout it did not report";
    const leased = refusal?.leased || null;
    const release = `Release this attempt now with kind technical_blocker quoting this refusal, then stop; this dispatch cannot be retried in place and the orchestrator must re-dispatch ${ref}, spawning worktree-isolated executors one Agent call per response.`;
    if (refusal?.reason === "worktree_isolation_lost") {
      return `claim: refused ${ref}; it was dispatched into an isolated worktree${leased ? ` (${leased})` : ""} but its executor is running in the shared checkout ${observed}, where no dispatched write is allowed. ${release}`;
    }
    if (refusal?.reason === "worktree_lease_unbound") {
      return `claim: refused ${ref}; it was dispatched into an isolated worktree but the board holds no write lease for one, so every write would be refused wherever this executor stands (${observed}). ${release}`;
    }
    if (refusal?.reason === "invalid_worktree_binding") {
      return `claim: refused ${ref}; the checkout its executor reports (${observed}) is not a readable linked worktree of this repository, so no write lease can be bound to it. ${release}`;
    }
    const detail = refusal?.detail ? ` (${refusal.detail}${refusal.holder ? `, held by ${refusal.holder}` : ""})` : "";
    const owner = refusal?.observedAgentId ? `, the checkout of agent ${refusal.observedAgentId}` : "";
    return `claim: refused ${ref}; its write lease points at ${leased || "another checkout"} while its executor is running in ${observed}${owner}, and the lease could not be moved${detail}. Writes to the leased checkout are refused by the worktree guard and writes to this one by the lease guard, so this attempt can do nothing. ${release}`;
  }
  function claimWorktreeLeaseRefusal(ticket, state) {
    const refusal = state?.claimWorktreeRefusal;
    if (!refusal || state.sharedTree !== false || state.terminalAt) return null;
    const observed = String(refusal.observed || "").trim();
    if (observed && boundIsolatedWorktree(state) && canonicalPath(state.worktree) === canonicalPath(observed)) return null;
    return { reason: String(refusal.reason || "worktree_cross_bind"), message: claimWorktreeRefusalText(ticket?.ref, refusal) };
  }
  function bindDispatchAgent(sessionId, executor, agentId, agentName, worktree) {
    const normalizedSessionId = String(sessionId || "").trim();
    const normalizedExecutor = String(executor || "").trim();
    const normalizedAgentId = String(agentId || "").trim();
    const normalizedAgentName = String(agentName || "").trim();
    const normalizedWorktree = String(worktree || "").trim();
    if (!normalizedSessionId || !normalizedExecutor || !normalizedAgentId && !normalizedAgentName) {
      return { ok: false, reason: "missing_identity" };
    }
    let matches = [];
    const unclaimedCreationReservations = [];
    for (const project of listProjects({ all: true })) {
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (state?.executor === normalizedExecutor && unclaimedCreationReservation(ticket, state, normalizedSessionId)) {
          unclaimedCreationReservations.push({ slug: project.slug, id: ticket.id, sharedTree: state.sharedTree, state });
        }
        if (!dispatchCanBindRuntimeIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName)) continue;
        matches.push({ slug: project.slug, id: ticket.id, sharedTree: state.sharedTree, state });
      }
    }
    if (!matches.length && normalizedAgentId && normalizedWorktree && unclaimedCreationReservations.length === 1) {
      const reservation = unclaimedCreationReservations[0];
      const completed = completedWorktreeCreationFacts(reservation.state);
      if (completed && canonicalPath(completed.worktree) === canonicalPath(normalizedWorktree)) {
        matches = [Object.assign({}, reservation, { checkoutIdentityOverride: true })];
      }
    }
    if (normalizedWorktree) {
      const boundWorktreeMatches = matches.filter((match) => {
        const bound = boundIsolatedCheckoutFacts(match.state);
        return Boolean(bound && bound.worktree === canonicalPath(normalizedWorktree));
      });
      if (boundWorktreeMatches.length) matches = boundWorktreeMatches;
    }
    if (normalizedAgentId && !normalizedAgentName) {
      matches = matches.filter((match) => {
        if (String(match.state.agentId || "") === normalizedAgentId) return true;
        const bound = boundIsolatedCheckoutFacts(match.state);
        return Boolean(normalizedWorktree && bound && bound.worktree === canonicalPath(normalizedWorktree));
      });
    }
    if (!matches.length || dispatchIdentityAmbiguous(matches, normalizedAgentName)) {
      return { ok: false, reason: matches.length ? "ambiguous" : "not_found" };
    }
    const tickets = [];
    for (const match of matches) {
      const reportsParentCheckout = match.sharedTree === false && normalizedWorktree && reportsRegisteredProjectCheckout(match.slug, normalizedWorktree);
      if (match.sharedTree === false && normalizedWorktree && !reportsParentCheckout && !match.state.continuation?.sourceWorktree) {
        exchangeCrossedCreationBinding(match.slug, match.id, normalizedSessionId, normalizedWorktree);
      }
      const result = withTicketLock(match.slug, match.id, () => {
        const t = getTicket(match.slug, match.id);
        const state = dispatchState(t);
        const completedReservation = completedWorktreeCreationFacts(state);
        const checkoutIdentityOverride = Boolean(match.checkoutIdentityOverride && unclaimedCreationReservation(t, state, normalizedSessionId) && completedReservation && canonicalPath(completedReservation.worktree) === canonicalPath(normalizedWorktree));
        if (!checkoutIdentityOverride && !dispatchCanBindRuntimeIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName)) {
          return { ok: false };
        }
        if (state.sharedTree === false && normalizedWorktree && !state.continuation?.sourceWorktree && !boundIsolatedWorktree(state)) {
          return { ok: false, reason: "worktree_binding_unavailable" };
        }
        const completedTargetFacts = reportsParentCheckout ? completedWorktreeCreationFacts(state) : null;
        const worktreeFacts = reportsParentCheckout ? completedTargetFacts ? immutableWorktreeFacts(match.slug, completedTargetFacts.worktree) : null : state.sharedTree === false && normalizedWorktree ? immutableWorktreeFacts(match.slug, normalizedWorktree) : null;
        if (reportsParentCheckout && !completedTargetFacts) {
          return { ok: false, reason: "worktree_binding_unavailable" };
        }
        if (state.sharedTree === false && normalizedWorktree && !state.continuation?.sourceWorktree && !worktreeFacts) {
          return { ok: false, reason: "invalid_worktree_binding" };
        }
        const now = (/* @__PURE__ */ new Date()).toISOString();
        if (!recordDispatchRuntimeIdentity(match.slug, state, normalizedAgentId, normalizedAgentName, now, worktreeFacts)) {
          return { ok: false, reason: "worktree_binding_mismatch" };
        }
        const lifecycle = t.lifecycleAttempt || state.lifecycleAttempt;
        const launchedAttempt = lifecycle?.state === "prepared" ? transitionAttempt(lifecycle, "launch") : lifecycle;
        const boundAttempt = launchedAttempt?.state === "launched" ? transitionAttempt(launchedAttempt, "bind") : launchedAttempt;
        if (boundAttempt) {
          if (attemptDiagnostic(boundAttempt)) return { ok: false };
          t.lifecycleAttempt = boundAttempt;
          state.lifecycleAttempt = boundAttempt;
        }
        syncClaimRuntimeIdentity(t, state);
        stampDispatchEvent(t, "subagent-start", now);
        putTicket(match.slug, t);
        return { ok: true, ticket: t };
      });
      if (!result || !result.ok) return { ok: false, reason: result?.reason || "not_found" };
      tickets.push(result.ticket);
    }
    return { ok: true, ticket: tickets[0], tickets };
  }
  function dispatchMatchesStopIdentity(state, sessionId, executor, agentId, agentName) {
    if (!state || state.sessionId !== sessionId || state.executor !== executor) return false;
    if (state.bindSource === "claim_token" && !state.agentId) return true;
    if (agentName && state.agentName !== agentName) return false;
    if (!agentId) return agentName ? state.agentName === agentName : true;
    if (state.agentId) return state.agentId === agentId;
    return Boolean(agentName && state.agentName === agentName);
  }
  function terminalAttemptMatchesStopIdentity(state, sessionId, executor, agentId, agentName) {
    const attempts = Array.isArray(state?.attempts) ? state.attempts : [];
    return attempts.find((attempt) => {
      if (!attempt?.terminalAt || attempt.sessionId !== sessionId || attempt.executor !== executor) return false;
      if (agentName && attempt.agentName !== agentName) return false;
      if (!agentId) return Boolean(agentName && attempt.agentName === agentName);
      if (attempt.agentId) return attempt.agentId === agentId;
      return Boolean(agentName && attempt.agentName === agentName);
    }) || null;
  }
  function markDispatchStopped(sessionId, executor, agentId, agentName) {
    const normalizedSessionId = String(sessionId || "").trim();
    const normalizedExecutor = String(executor || "").trim();
    const normalizedAgentId = String(agentId || "").trim();
    const normalizedAgentName = String(agentName || "").trim();
    if (!normalizedSessionId || !normalizedExecutor) return { ok: false, reason: "missing_identity" };
    const matches = [];
    const terminalAttempts = [];
    for (const project of listProjects({ all: true })) {
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        const terminalAttempt = ticket.claim?.by ? null : terminalAttemptMatchesStopIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName);
        if (terminalAttempt) terminalAttempts.push({ ref: ticket.ref, outcome: terminalAttempt.outcome, agentName: terminalAttempt.agentName });
        if (!dispatchMatchesStopIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName)) continue;
        const active = state.outcome === "prepared" || state.outcome === "launched" || state.outcome === "claimed";
        if (active || state.terminalAt) matches.push({ slug: project.slug, id: ticket.id, sharedTree: state.sharedTree });
      }
    }
    if (!matches.length && terminalAttempts.length === 1) {
      return { ok: true, stopped: false, tickets: [], terminalAttempts };
    }
    if (!matches.length || dispatchIdentityAmbiguous(matches, normalizedAgentName)) {
      return { ok: false, reason: matches.length ? "ambiguous" : "not_found" };
    }
    const tickets = [];
    let stopped = false;
    for (const match of matches) {
      let unsentPark = null;
      const result = withTicketLock(match.slug, match.id, () => {
        const t = getTicket(match.slug, match.id);
        const state = dispatchState(t);
        const active = Boolean(state && ["prepared", "launched", "claimed"].includes(state.outcome));
        if (!state || !active && !state.terminalAt || !dispatchMatchesStopIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName)) {
          return { ok: false, reason: "not_found" };
        }
        const now = (/* @__PURE__ */ new Date()).toISOString();
        if (normalizedAgentId || normalizedAgentName) {
          recordDispatchRuntimeIdentity(match.slug, state, normalizedAgentId, normalizedAgentName, now);
        }
        if (active && state.outcome === "launched" && !(t.claim && t.claim.by)) {
          setDispatchTerminal(t, "failed", "subagent-stop", { slug: match.slug, failureShape: "stopped_before_claim" });
          t.dispatchNonce = null;
          t.dispatchExecutor = null;
          stopped = true;
        } else if (active) {
          state.turnEndedAt = now;
          const park = typeof dependencies.parkHeldOnTurnEnd === "function" ? dependencies.parkHeldOnTurnEnd(match.slug, t, now) : false;
          if (park === "detach") unsentPark = { ...t.claim };
        }
        stampDispatchEvent(t, "subagent-stop", now);
        putTicket(match.slug, t);
        return { ok: true, ticket: t, stopped, turnEnded: active };
      });
      if (!result || !result.ok) return { ok: false, reason: "not_found" };
      stopped = stopped || result.stopped;
      if (unsentPark && typeof dependencies.detachUnsentPark === "function") {
        const detached = dependencies.detachUnsentPark(match.slug, match.id, unsentPark);
        if (detached && detached.ok && detached.ticket) result.ticket = detached.ticket;
      }
      tickets.push(result.ticket);
    }
    return { ok: true, ticket: tickets[0], tickets, stopped };
  }
  function reconcileLaunchedDispatches(sessionId, opts) {
    const reconciled = [];
    if (!sessionId) return { ok: true, reconciled };
    const source = opts && opts.source ? String(opts.source) : "session-start";
    for (const project of listProjects({ all: true })) {
      for (const ticket of listTickets(project.slug)) {
        const state = dispatchState(ticket);
        if (!state || state.sessionId !== String(sessionId) || state.outcome !== "launched" || state.boundAt || ticket.claim && ticket.claim.by) continue;
        const res = withTicketLock(project.slug, ticket.id, () => {
          const t = getTicket(project.slug, ticket.id);
          const current = dispatchState(t);
          if (!current || current.sessionId !== String(sessionId) || current.outcome !== "launched" || current.boundAt || t.claim && t.claim.by) {
            return { ok: false };
          }
          setDispatchTerminal(t, "failed", source, { slug: project.slug });
          t.dispatchNonce = null;
          t.dispatchExecutor = null;
          stampDispatchEvent(t, source);
          putTicket(project.slug, t);
          return { ok: true, ticket: t };
        });
        if (res && res.ok) reconciled.push(res.ticket.ref);
      }
    }
    return { ok: true, reconciled };
  }
  return {
    dispatchTokenPrefix,
    dispatchState,
    executorClaimDispatchRefusal,
    sharedTreeRuntimeRefusal,
    sharedTreeArtifactRequested,
    categoryArtifactRoot,
    sharedTreeArtifactMode,
    dirtyPathKey,
    artifactPathIdentity,
    artifactWorkingState,
    captureArtifactBaseline,
    artifactScopeCheck,
    activeDispatchRoute,
    rederiveUnlaunchedPreparedRoute,
    stampDispatchEvent,
    pulseDispatchState,
    supersedableUnboundAttempt,
    retirePreparedCompatibilityStaleAttempt,
    preparedCompatibilityHasProvenMismatch,
    supersedeUnboundAttempt,
    isolatedDispatchWorktreeMissing,
    isolatedDispatchWithMissingWorktree,
    terminalDispatchTarget,
    terminalDispatchForIdle,
    soleIdleCandidate,
    reviewCandidateTreeRefusal,
    setDispatchTerminal,
    appendReworkEvent,
    dispatchTokenDigest,
    dispatchTokenMatches,
    dispatchTokenForRequest,
    isSupersededDispatchToken,
    routingPolicyAffectsTicket,
    refreshPreparedDispatches,
    expiredPreparedDispatch,
    worktreeIsolationWarning,
    prepareDispatch,
    setDispatchPlanObserver,
    syncLiveDispatchVerification,
    // SQ-348: store.dispatchWarnings and the dispatch result read these with the board's ready list.
    higherPriorityReadyWork,
    // SQ-394: ready, claimNext, and higherPriorityReady share dispatch's stored-state refusal.
    storedDispatchRefusal,
    dispatchPriorityBypass,
    priorityBypassNotice,
    readDispatchBriefing,
    recoverLiveClaimDispatch,
    recordDispatchLaunch,
    recordDispatchAgentFailure,
    recoverDispatchQuotaFailure,
    bindDispatchWorktreeCreation,
    dispatchWorktreeCreationBoards,
    completeDispatchWorktreeCreation,
    recordDispatchWorktreeProvisioningFailure,
    recoverDispatchWorktreeCreation,
    rollbackDispatchWorktreeCreation,
    dispatchIdentityDiagnosis,
    dispatchIsolationExpectation,
    dispatchUnboundClaim,
    recordSanctionedCommit,
    dispatchWorkspace,
    dispatchDelta,
    // The commit gate needs the same baseline comparison dispatchDelta makes, to tell
    // the paths this executor changed from the dirt it inherited (SQ-276).
    postDispatchWorkingState,
    activeSharedTreeClaim,
    dispatchIdentityAmbiguous,
    dispatchCanBindRuntimeIdentity,
    recordDispatchRuntimeIdentity,
    // SQ-324: the claim is the only token-backed pairing of a ticket with the checkout its runtime stands
    // in, so it owns lease reconciliation and the refusal a lease that cannot be reconciled must raise.
    claimWorktreeReconciliation,
    recordProvenLeaseOccupancy,
    recordClaimWorktreeRefusal,
    clearClaimWorktreeRefusal,
    claimWorktreeLeaseRefusal,
    bindDispatchClaimToken,
    bindDispatchAgent,
    dispatchMatchesStopIdentity,
    markDispatchStopped,
    reconcileLaunchedDispatches,
    // The read-only briefing preview (SQ-356) must report the SAME board-owned evidence directory a
    // real dispatch records, so it reuses this rather than recomputing the path.
    ticketEvidenceDirectory
  };
}
module.exports = { createDispatch, unscopedWriteCannotAutoApprove, preparedVerificationRequirement, pinnedVerifierNotice };
