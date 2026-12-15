'use strict';

const { canonicalPreparedDispatchExecutor } = require('../prepared-dispatch.js');
const { forcedClaimReleaseGuidance } = require('../refusal-guidance.js');
const { classifyVerificationKind, verificationRequirement } = require('../kernel/verification.js');
const { resolveSuite } = require('../suite-resolver.js');
const { defaultHostSleep } = require('../host-sleep.js');
const { FILESYSTEM_SNAPSHOT_SOURCE, withPrecomputedFilesystemSnapshot } = require('../source-revision-capability.js');
const { reviewCandidateFromSubmission, sameReviewCandidate, reviewRelationFor, reviewRelationOutcome } = require('../kernel/review-binding');
const { normalizeTicketBaseRef } = require('./tickets.js');

function unscopedWriteCannotAutoApprove(ticket?: any, options?: any) {
  const { dispatchReadOnly, normalizeFiles, autoApproveScope } = options;
  return !dispatchReadOnly(ticket)
    && !normalizeFiles(ticket?.files).length
    && (!Array.isArray(autoApproveScope) || !autoApproveScope.length);
}

// One string for the refusal and for the `ready` row that predicts it (SQ-394).
function unscopedWriteRefusal(ref?: any) {
  return `prepare dispatch: ${ref} has no declared file scope for write work. Add files, or pass allowUnscoped:true to explicitly accept that the executor can block on its first write and end without a submission.`;
}

function namedSuiteForTicket(ticket: any, projectPath: string) {
  const directories = new Set(
    (Array.isArray(ticket?.files) ? ticket.files : [])
      .map((file: unknown) => /^plugins\/([^/]+)(?:\/|$)/.exec(String(file || '').replace(/\\/g, '/'))?.[1])
      .filter(Boolean),
  );
  if (!projectPath || directories.size !== 1) return null;
  const name = [...directories][0];
  const resolved = resolveSuite(projectPath, { name, dir: `plugins/${name}` });
  return resolved
    ? { name: resolved.plugin, cwd: resolved.cwd, setup: resolved.setup, command: resolved.command }
    : null;
}

function preparedVerificationRequirement(ticket: any, projectPath: string) {
  const recorded = String(ticket?.executorVerify || '').trim();
  const declaredKind = String(ticket?.executorVerifyKind || 'command').trim().toLowerCase();
  const artifact = String(ticket?.executorAttestationArtifact || '').trim();
  // SQ-362: a ticket that records a runnable verifier of its own KEEPS it, whatever kind it
  // declares. `executorVerifyKind: 'suite'` used to resolve the plugin's named suite as well,
  // and `verificationRequirement` prefers a resolved suite over the recorded command -- so a
  // ticket whose two verify fields were both populated, mutually consistent, and correct on
  // inspection dispatched against the whole plugin suite instead, with nothing said at filing
  // time, at dispatch time, or in the briefing. Observed on SQ-324: two Opus attempts, roughly
  // two hours and ~270k tokens spent on `npm ci` plus the full suite in place of a ~54s gate,
  // and the only way to see it was to read `dispatch.verificationRequirement` afterwards.
  // Dispatch was also the ONLY surface that behaved this way: the pending-submission re-pin
  // (store/tickets.ts), the briefing's legacy fallback (agentsync.ts) and work.ts all pass the
  // recorded command through under kind `suite`, and the MCP `verifyKind` schema already
  // promises that "command and suite execute a validated command". The named suite stays the
  // fallback for a ticket that records nothing runnable of its own, which is still derived and
  // still announced by `verificationDerivation` below.
  const suite = recorded ? null : namedSuiteForTicket(ticket, projectPath);
  const attestation = declaredKind === 'attestation' && Boolean(artifact);
  const legacyWithoutVerifier = !recorded && !suite && !attestation;
  const kind = legacyWithoutVerifier ? 'custom' : classifyVerificationKind(recorded, declaredKind);
  return verificationRequirement({
    kind,
    evidence: legacyWithoutVerifier ? 'legacy project verifier was not recorded' : recorded || artifact || undefined,
    command: ['suite', 'command'].includes(kind) ? recorded || undefined : undefined,
    artifact: ticket?.executorAttestationArtifact,
    suite,
  });
}

// A ticket that records no runnable verify of its own does not dispatch without a gate:
// `verificationRequirement` falls through to a named suite (often the whole plugin suite).
// That substitution used to be invisible, so an executor could spend hours on a gate its
// ticket never asked for and still fail to match it. Record WHAT was derived and WHY, so
// the dispatch result and pulse can name it and the orchestrator can re-pin instead.
function verificationDerivation(ticket: any, requirement: any) {
  const recorded = String(ticket?.executorVerify || '').trim();
  const command = String(requirement?.command || '').trim();
  // The ticket's own command was used, or nothing was derived to report.
  if (recorded || !command) return null;
  // The stored kind cannot tell an omitted kind from an explicit `command` -- both
  // normalize to `command` -- so the reason states what IS known (no recorded command)
  // and `declaredKind` carries the stored kind for anyone who needs it.
  const declaredKind = String(ticket?.executorVerifyKind || '').trim().toLowerCase();
  return Object.freeze({
    reason: 'the ticket records no executorVerify of its own',
    declaredKind: declaredKind || null,
    kind: requirement.kind,
    command,
    ...(requirement?.suite?.name ? { suite: requirement.suite.name } : {}),
  });
}

function verificationDerivationWarning(ref: any, derivation: any) {
  if (!derivation) return null;
  return `${String(ref || 'this ticket')}: the executor verify requirement was DERIVED, not taken from the ticket, because `
    + `${derivation.reason}. Pinned ${derivation.kind} command: ${JSON.stringify(derivation.command)}`
    + `${derivation.suite ? ` (named suite ${derivation.suite})` : ''}. `
    + `The executor must run exactly this to submit; re-pin it with update({ref, verify}) if it is not the gate you intended.`;
}

// SQ-362: the precedence half of that defect is only half the cost. What made it expensive is
// that NOTHING echoed the command a dispatch had just pinned. `prepared.warnings` carries the
// derivation notice above, but neither the MCP dispatch handler nor the CLI reads that array --
// both build their output from `dispatchWarnings` -- so the gate an executor was about to be held
// to was invisible to the orchestrator until someone read the stored dispatch row by hand. This
// states it on every dispatch that pins a runnable command, derived or not. Kinds that execute
// nothing (manual, document, attestation, review, link, schema, custom) are left silent: there is
// no command to be surprised by, and a warning per dispatch would crowd the presented warning
// budget for no gain.
function pinnedVerifierNotice(ticket?: any) {
  // `dispatchState` lives inside `createDispatch`, and this has to be callable from store.ts
  // without a dependency bundle, so the same shape check is spelled out here.
  const state = ticket && ticket.dispatch && typeof ticket.dispatch === 'object' ? ticket.dispatch : null;
  const requirement = state?.verificationRequirement;
  const command = String(requirement?.command || '').trim();
  if (!command) return null;
  const source = state?.verificationDerivation
    ? 'DERIVED by the board, not taken from the ticket'
    : "the ticket's own executorVerify";
  return `${String(ticket?.ref || 'this ticket')}: dispatch pinned the ${requirement.kind} verifier ${JSON.stringify(command)} (${source}). `
    + 'The executor must run exactly this through the capture wrapper to submit; re-pin it with update({ref, verify}) now if it is not the gate you intended.';
}

function requirementsMatch(left: any, right: any) {
  return JSON.stringify(left || null) === JSON.stringify(right || null);
}

function createDispatch(dependencies: any) {
  const { ARTIFACT_BASELINE_MAX_PATHS, SHARED_TREE_ARTIFACT_MARKER, assertDispatchTransport, assertSidequestInstall, checkSidequestInstall, prepareAttempt, transitionAttempt, attemptDiagnostic, ensurePythonIoEncoding, localAheadOfUpstreamWarning, availableRoute, boardConfig, claimIdleMs, claimReclaimable, claimVerification, classifyDispatchFailure, terminalAgentFailure, commitScope, crypto, database, db, dispatchReadOnly, dispatchBaselineForProject, dispatchVerifyCommandError, dispatchRouteRefusal, dispatchRouteState, effectiveScope, execFileSync, execProjection, fs, getCategory, getStory, homeRoot, integrationTarget, integrationTargetCommit, legacyCategoryForComplexity, listProjects, listTickets, nonRepoExternalOutput, normalizeArtifactRoots, normalizeFiles, normalizeRoute, normalizeWorktreeIsolation, path, hasOriginRemote, pendingSubmission, agentWorktreePath, agentWorktreeCandidates, resolvedAgentWorktree, reclaimUnclaimedDispatchWorktree, preparedDispatchTtlMs, putTicket, readMeta, releaseTerminalClaim, resolveCategoryFallback, resolveCategoryRoute, resolveTicketRoute, resolveExec, stableExecutorName, staleWorktreeCwdWarning, storyExecutionContract, ticketCategory, ticketStorageRow, transaction, withTicketFileLock, withTicketLock, withTicketLocks, normalizeCategoryId, projectRoutingEnabled, routingDisabledMessage, getTicket, dispatchLaunchName, nextDispatchLaunchSeq, spawnDescription, claudeQuotaFailure, canonicalPath, checkoutInstanceIdentity, checkoutLayout, createWorktreeLease, worktreeResumeDecision, isCanonicalRegisteredWorktree } = dependencies;

  function syncLiveDispatchVerification(slug?: any, ticket?: any, amendment?: any) {
    const state = dispatchState(ticket);
    if (!state || state.terminalAt) return null;
    const previousRequirement = state.verificationRequirement || state.lifecycleAttempt?.verificationRequirement || ticket.lifecycleAttempt?.verificationRequirement;
    const nextRequirement = preparedVerificationRequirement(ticket, String(readMeta(slug)?.path || ''));
    if (requirementsMatch(previousRequirement, nextRequirement)) return null;
    state.verificationRequirement = nextRequirement;
    // An amendment that pins a real command stops the requirement being derived, so the
    // notice has to be cleared rather than left behind describing the superseded gate.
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
      at: new Date().toISOString(),
      by: String(amendment?.by || '').trim() || null,
      oldCommand: String(previousRequirement?.command || '').trim() || null,
      newCommand: String(nextRequirement.command || '').trim() || null,
    });
    ticket.verificationAmendments = [...(Array.isArray(ticket.verificationAmendments) ? ticket.verificationAmendments : []), record].slice(-20);
    // SQ-223: the executor may already hold a briefing rendered before this amendment,
    // with the old command pre-encoded in its wrapper invocation. The dispatch keeps its
    // own amendment trail, so the next briefing names the change and a capture of a
    // superseded command is refused with the current invocation rather than a bare
    // "must use its declared command". A fresh dispatch starts with no trail.
    state.verificationAmendments = [...(Array.isArray(state.verificationAmendments) ? state.verificationAmendments : []), record].slice(-10);
    return record;
  }

const DISPATCH_TOKEN_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const DISPATCH_TOKEN_CHARS = 32;
const DISPATCH_TOKEN_GROUP_SIZE = 4;

function normalizeDispatchToken(token?: any) {
  return String(token || '').replace(/[\s-]/g, '').toLowerCase();
}

function dispatchTokenMatches(expected?: any, received?: any) {
  const expectedToken = normalizeDispatchToken(expected);
  const receivedToken = normalizeDispatchToken(received);
  if (!expectedToken || expectedToken.length !== receivedToken.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expectedToken), Buffer.from(receivedToken));
}

function mintDispatchToken() {
  let token = '';
  while (token.length < DISPATCH_TOKEN_CHARS) {
    for (const byte of crypto.randomBytes(DISPATCH_TOKEN_CHARS)) {
      if (byte >= 248) continue;
      token += DISPATCH_TOKEN_ALPHABET[byte % DISPATCH_TOKEN_ALPHABET.length];
      if (token.length === DISPATCH_TOKEN_CHARS) break;
    }
  }
  return token.match(new RegExp(`.{1,${DISPATCH_TOKEN_GROUP_SIZE}}`, 'g'))?.join('-') || token;
}

function dispatchTokenPrefix(token?: any) {
  return token ? String(token).slice(0, 12) : null;
}

function dispatchTokenFile(ticket?: any) {
  return typeof ticket?.dispatch?.tokenFile === 'string' ? ticket.dispatch.tokenFile : null;
}

function newDispatchTokenFile() {
  return path.join(homeRoot(), 'dispatch-tokens', `${crypto.randomUUID()}.token`);
}

function ticketEvidenceDirectory(slug?: any, ref?: any, projectPath?: any) {
  const safeSlug = String(slug || 'project').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeRef = String(ref || 'ticket').replace(/[^a-zA-Z0-9._-]/g, '_');
  const directory = path.resolve(homeRoot(), 'projects', safeSlug, 'verification', safeRef);
  const repository = String(projectPath || '').trim();
  if (!repository) return directory;
  const relative = path.relative(path.resolve(repository), directory);
  const insideRepository = relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  return insideRepository
    ? path.join(path.dirname(path.resolve(repository)), '.sidequest-verification', safeSlug, safeRef)
    : directory;
}

function writeDispatchTokenFile(ticket?: any) {
  const file = dispatchTokenFile(ticket);
  if (!file) throw new Error('dispatch token file is unavailable');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${ticket.dispatchNonce}\n`, { encoding: 'utf8', mode: 0o600 });
  return file;
}

/**
 * SQ-268: writing the token file was, with the evidence directory, most of what the board's
 * machine-global write lock was still held across once the Git work moved out -- 45ms of a 103ms
 * hold, measured under load. Splitting the write from its publication moves the cost out while
 * keeping the property that matters: the token must not be readable at its real path before the
 * dispatch row that authorizes it is committed, or an executor could present a token the board has
 * no record of. So the content is written to a staging name outside the lock and `rename`d into
 * place inside it -- one atomic metadata operation in the same directory, which is what the lock
 * now pays for instead of a create-write-flush-close.
 *
 * `discard` is idempotent on purpose: once `publish` has renamed the staging file away, discarding
 * finds nothing, so every caller can discard unconditionally on the way out without first working
 * out whether it got as far as publishing.
 */
function stageDispatchToken(file: string, nonce: string) {
  if (!file) throw new Error('dispatch token file is unavailable');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Beside the destination, so the rename stays inside one directory and one filesystem.
  const staged = `${file}.${crypto.randomUUID()}.staging`;
  fs.writeFileSync(staged, `${nonce}\n`, { encoding: 'utf8', mode: 0o600 });
  return {
    publish: () => {
      fs.renameSync(staged, file);
      return file;
    },
    discard: () => {
      try {
        fs.unlinkSync(staged);
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
      }
    },
  };
}

function removeDispatchTokenFile(ticket?: any) {
  const file = dispatchTokenFile(ticket);
  if (!file) return;
  try { fs.unlinkSync(file); } catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
}

// SQ-455: the structured outcome of reading a dispatch token file. Claim and the other token
// checks only need the token or null (dispatchTokenFromFile), but the briefing refusal has to tell
// a missing or unreadable file apart from an empty or malformed one, because each needs a different
// next step and an executor that cannot tell them apart cannot tell whether to ask for a redispatch.
function readDispatchTokenFile(file?: any): any {
  const tokenFile = String(file || '').trim();
  if (!tokenFile) return { status: 'missing', file: null, code: null };
  let raw: string;
  try {
    raw = fs.readFileSync(tokenFile, 'utf8');
  } catch (error: any) {
    const code = error?.code || null;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { status: 'missing', file: tokenFile, code }
      : { status: 'unreadable', file: tokenFile, code };
  }
  const token = raw.trim();
  if (!token) return { status: 'empty', file: tokenFile, code: null };
  if (/[\r\n]/.test(token)) return { status: 'malformed', file: tokenFile, code: null };
  return { status: 'ok', file: tokenFile, token };
}

function dispatchTokenFromFile(file?: any) {
  const outcome = readDispatchTokenFile(file);
  return outcome.status === 'ok' ? outcome.token : null;
}

function dispatchTokenForRequest(token?: any, tokenFile?: any) {
  return token == null || token === '' ? dispatchTokenFromFile(tokenFile) : token;
}

// SQ-455: the agent-facing briefing refusal for every token failure, one reason per outcome. Each
// message says whether retrying the briefing can work and whether a fresh redispatch is needed.
// A token file path other than the current dispatch's own means a later dispatch superseded this
// launch: the orchestrator already holds the current dispatch, so this launch must stop rather
// than ask for another one.
function briefingTokenRefusal(ticket: any, state: any, outcome: any) {
  const ref = ticket.ref;
  const file = outcome.file;
  const currentFile = typeof state?.tokenFile === 'string' && state.tokenFile ? state.tokenFile : null;
  const superseded = !!(file && currentFile && path.resolve(file) !== path.resolve(currentFile));
  const supersededNext = `${ref}'s current dispatch uses a different token file, so a later dispatch superseded this launch. Retrying will not help and this launch must not ask for another dispatch: stop without claiming and report the superseded launch to the orchestrator, which holds ${ref}'s current dispatch.`;
  const redispatchNext = `Retrying this briefing will not help: a fresh redispatch of ${ref} is needed.`;
  const base = { ok: false, tokenFile: file, ...(outcome.code ? { code: outcome.code } : {}) };
  if (outcome.status === 'missing') {
    const what = file ? `dispatch token file ${file} does not exist.` : 'no dispatch token or token file was supplied.';
    return { ...base, reason: 'token_file_missing', message: `${what} ${superseded ? supersededNext : redispatchNext}` };
  }
  if (outcome.status === 'unreadable') {
    return {
      ...base,
      reason: 'token_file_unreadable',
      message: `dispatch token file ${file} exists but could not be read (${outcome.code || 'unknown error'}). No redispatch is needed yet: restore read access to that exact path, then re-run the exact briefing command from this executor prompt.`,
    };
  }
  if (outcome.status === 'empty' || outcome.status === 'malformed') {
    const what = outcome.status === 'empty' ? 'is empty' : 'is malformed: it holds more than one line';
    return {
      ...base,
      reason: 'token_file_invalid',
      detail: outcome.status,
      message: `dispatch token file ${file} ${what}, so it carries no redeemable token. ${superseded ? supersededNext : redispatchNext}`,
    };
  }
  const source = file ? `the token in ${file}` : 'the supplied dispatch token';
  return {
    ...base,
    reason: 'token_mismatch',
    message: `${source} does not match ${ref}'s current dispatch. ${superseded ? supersededNext : `The credential was altered or overwritten. ${redispatchNext}`}`,
  };
}

function dispatchState(ticket?: any) {
  return ticket && ticket.dispatch && typeof ticket.dispatch === 'object' ? ticket.dispatch : null;
}

// Revalidated at every dispatch, never trusted from the stored binding alone:
// the review only launches against the exact candidate that is still bound,
// still terminal, and still resolvable as one immutable commit.
// SQ-394: every reviewTarget check that reads only stored board state, split out of the dispatch
// refusal so `ready`, `claimNext`, and the higherPriorityReady notice apply the exact refusal
// `dispatch` raises instead of advertising a review that dispatch then refuses. It returns the
// resolved binding, or `{ refusal }` naming the code, the dispatch refusal text, and the next step.
// The candidate-commit check stays in reviewDispatchTarget: it spawns Git against the checkout,
// which is repository state, not ticket state, and a ready read must not pay for it per ticket.
function reviewTargetStoredState(slug?: any, ticket?: any): any {
  const target = ticket?.reviewTarget;
  if (!target) return null;
  const refuse = (code: string, message: string, next: string) => ({
    refusal: { code, reason: `prepare dispatch: ${ticket.ref} ${message}`, next },
  });
  const rebind = `Rebind or remove ${ticket.ref}'s reviewTarget through update, or close it if the review is no longer wanted.`;
  if (String(ticketCategory(ticket) || '').trim().toLowerCase() !== 'review-audit') {
    return refuse('review_target_category', 'carries a reviewTarget outside category review-audit.', rebind);
  }
  if (!target.ticketId || !target.ref || !target.candidate?.source || !target.candidate.value) {
    return refuse('review_target_incomplete', 'has an incomplete reviewTarget; rebind it through add or update.', rebind);
  }
  const sourceTicket = getTicket(slug, target.ticketId);
  if (!sourceTicket || sourceTicket.ref !== target.ref) {
    return refuse('review_target_unresolved', `reviewTarget ${target.ref} no longer resolves to its source ticket.`, rebind);
  }
  if (sourceTicket.claim?.by) {
    return refuse('review_source_claimed', `reviewTarget ${sourceTicket.ref} is live-claimed by ${sourceTicket.claim.by}.`,
      `Wait for ${sourceTicket.ref}'s claim to end with a terminal submission, then dispatch this review.`);
  }
  const submission = sourceTicket.submission;
  const sourceDispatch = dispatchState(sourceTicket);
  const terminal = Boolean(
    (sourceDispatch?.terminalAt && sourceDispatch.outcome === 'submitted')
    || sourceTicket.lifecycleAttempt?.state === 'submitted',
  );
  if (!terminal || !submission || submission.integratedAt) {
    return refuse('review_source_not_pending', `reviewTarget ${sourceTicket.ref} is not a pending terminal submission.`,
      `${sourceTicket.ref} has no pending candidate for this review to judge; close ${ticket.ref}, or bind a fresh review to ${sourceTicket.ref}'s next submission.`);
  }
  const candidate = reviewCandidateFromSubmission(submission);
  if (!sameReviewCandidate(candidate, target.candidate)) {
    return refuse('review_candidate_mismatch', `reviewTarget ${sourceTicket.ref} no longer matches its exact submitted candidate.`,
      `Close ${ticket.ref} and bind a fresh review to ${sourceTicket.ref}'s current candidate.`);
  }
  const relation = reviewRelationFor(sourceTicket, listTickets(slug), (idOrRef: string) => getTicket(slug, idOrRef));
  if (!relation || relation.conflict || relation.reviewTicket?.id !== ticket.id) {
    return refuse('review_not_authoritative', `is not the sole authoritative review bound to ${sourceTicket.ref}.`,
      `Dispatch the authoritative review bound to ${sourceTicket.ref} instead, and close ${ticket.ref}.`);
  }
  if (reviewRelationOutcome(relation) === 'rejected') {
    return refuse('candidate_rejected', 'candidate was permanently rejected; repair needs fresh ticket, attempt, candidate, and review identities.',
      `This review cannot run again. File a fresh repair ticket for ${sourceTicket.ref}'s defect, then bind a fresh review to that repair's candidate; close ${ticket.ref}.`);
  }
  return { sourceTicket, submission, candidate };
}

function reviewDispatchTarget(slug?: any, ticket?: any) {
  const stored = reviewTargetStoredState(slug, ticket);
  if (!stored) return null;
  if (stored.refusal) throw new Error(stored.refusal.reason);
  const { sourceTicket, submission, candidate } = stored;
  if (candidate.source === 'git') {
    let resolved = '';
    try {
      resolved = execFileSync('git', ['rev-parse', '--verify', `${candidate.value}^{commit}`], {
        cwd: String(readMeta(slug)?.path || '').trim(),
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().toLowerCase();
    } catch (_: any) {
      throw new Error(`prepare dispatch: ${ticket.ref} candidate commit ${candidate.value} is unavailable in this checkout.`);
    }
    if (resolved !== candidate.value) {
      throw new Error(`prepare dispatch: ${ticket.ref} candidate must be the full immutable commit ${resolved}.`);
    }
  }
  return { sourceTicket, submission, candidate };
}

function executorClaimDispatchRefusal(slug?: any, sessionId?: any) {
  const callerSessionId = String(sessionId || '').trim();
  if (!callerSessionId) return null;
  for (const ticket of listTickets(slug)) {
    const state = dispatchState(ticket);
    const dispatchingSessionId = String(state?.preparedBy?.sessionId || '').trim();
    if (!ticket?.claim?.by || !state || state.terminalAt || state.sessionId !== callerSessionId || dispatchingSessionId === callerSessionId || claimReclaimable(ticket)) continue;
    return `dispatch: refused while you hold ${ticket.ref}. Executors cannot dispatch child tickets. Record the follow-up on ${ticket.ref}; the orchestration session must dispatch it.`;
  }
  return null;
}

function gitCheckoutRoot(cwd: string): string | null {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return root ? canonicalPath(root) : null;
  } catch (_: any) {
    return null;
  }
}

// SQ-309: a shared-tree spawn carries neither `isolation` nor a cwd, so the executor inherits the
// dispatching session's cwd. When that session is rooted in a different repository (the orchestrator
// dispatching onto another project's board), the executor lands in the wrong checkout and is guaranteed
// to fail its worktree preflight. Returns the foreign root, or null when the runtime is inside the
// project checkout (or the facts needed to tell are unavailable).
function sharedTreeForeignRuntimeRoot(projectPath?: any, runtimeCwd?: any): string | null {
  const project = String(projectPath || '').trim();
  const runtime = String(runtimeCwd || '').trim();
  if (!project || !runtime || !fs.existsSync(project) || !fs.existsSync(runtime)) return null;
  const projectRoot = gitCheckoutRoot(project);
  if (projectRoot) {
    const runtimeRoot = gitCheckoutRoot(runtime);
    return runtimeRoot === projectRoot ? null : (runtimeRoot || canonicalPath(runtime));
  }
  const relative = path.relative(canonicalPath(project), canonicalPath(runtime));
  return !relative || (!relative.startsWith('..') && !path.isAbsolute(relative)) ? null : canonicalPath(runtime);
}

function sharedTreeRuntimeRefusal(ticket?: any, projectPath?: any, runtimeCwd?: any, worktreeIsolation = true) {
  if (!runtimeCwd) return null;
  if (staleWorktreeCwdWarning(runtimeCwd, projectPath, true)) {
    return `prepare dispatch: refused ${ticket.ref}; sharedTree:true requires the spawning runtime to be rooted in the declared project checkout. This runtime is an isolated linked worktree. Record the follow-up on the owning ticket; the orchestration session must dispatch it.`;
  }
  const foreignRoot = sharedTreeForeignRuntimeRoot(projectPath, runtimeCwd);
  if (!foreignRoot) return null;
  const remedy = worktreeIsolation
    ? `Dispatch it without sharedTree so the board provisions an isolated worktree of ${projectPath}, or dispatch it from a session rooted in ${projectPath}.`
    : `Worktree isolation is disabled on this board, so every dispatch runs in the shared tree; dispatch it from a session rooted in ${projectPath}.`;
  return `prepare dispatch: refused ${ticket.ref}; sharedTree:true requires the spawning runtime to be rooted in the declared project checkout ${projectPath}, but this runtime is rooted in ${foreignRoot}. A shared-tree spawn carries no isolation and no cwd, so the executor would inherit ${foreignRoot} and fail its worktree preflight. ${remedy}`;
}

// SQ-454: an ordinary (non-recovery) dispatch's `worktree` names the checkout this session spawns
// from. It used to be dropped, so shared-tree admission checked the board server's own cwd instead.
// It must resolve to the registered project's shared checkout: a shared-tree executor inherits that
// root and its briefing names it, and an isolated dispatch provisions its own worktree, so a linked
// worktree here is a request the board cannot honour and is refused rather than ignored. Returns the
// canonical checkout root that the dispatch binds.
function namedDispatchCheckout(ticket?: any, projectPath?: any, worktree?: any, sharedTree = false): string {
  const requested = String(worktree || '').trim();
  const project = String(projectPath || '').trim();
  const refused = `prepare dispatch: refused ${ticket.ref}; worktree "${requested}"`;
  if (!path.isAbsolute(requested)) throw new Error(`${refused} must be an absolute path to the checkout of ${project}.`);
  if (!fs.existsSync(requested)) throw new Error(`${refused} does not exist. Pass the absolute path of ${project}, or omit worktree.`);
  let paths: { repository: string; worktree: string; commonGitDirectory: string; repositoryGitDirectory: string } | null = null;
  try {
    const repository = canonicalPath(gitOutput(project, ['rev-parse', '--show-toplevel']));
    const named = canonicalPath(gitOutput(requested, ['rev-parse', '--show-toplevel']));
    paths = {
      repository,
      worktree: named,
      commonGitDirectory: gitDirectory(named, gitOutput(named, ['rev-parse', '--git-common-dir'])),
      repositoryGitDirectory: gitDirectory(repository, gitOutput(repository, ['rev-parse', '--git-common-dir'])),
    };
  } catch (_: unknown) {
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
    const remedy = sharedTree
      ? `sharedTree:true binds the shared checkout ${paths.repository}; pass worktree:"${paths.repository}", or omit sharedTree so the board provisions an isolated worktree.`
      : `An ordinary dispatch provisions its own isolated worktree; omit worktree, or resume a live claim in ${paths.worktree} with claimHolder, recoveryEvidence and worktree.`;
    throw new Error(`${refused} is a linked worktree of ${project} (${paths.worktree}), not its shared checkout ${paths.repository}. ${remedy}`);
  }
  return paths.repository;
}

function dispatchPreparationAttribution(opts?: any) {
  return {
    sessionId: opts?.sessionId ? String(opts.sessionId) : null,
    surface: String(opts?.source || opts?.transport || 'store'),
  };
}

function sharedTreeArtifactRequested(ticket?: any) {
  return String(ticket && ticket.description || '')
    .split(/\r?\n/)
    .some((line) => line.trim() === SHARED_TREE_ARTIFACT_MARKER);
}

function categoryArtifactRoot(category?: any, scope?: any) {
  const normalizedScope = commitScope.scopedPaths([scope]);
  if (normalizedScope.length !== 1 || !commitScope.validateRelativeScopes(normalizedScope).ok) return null;
  const roots = normalizeArtifactRoots(category && category.artifactRoots);
  return roots.find((root?: any) => commitScope.isInScope(normalizedScope[0], [root])) || null;
}

function sharedTreeArtifactMode(ticket?: any) {
  const state = dispatchState(ticket);
  return Boolean(state
    && state.sharedTree === true
    && state.artifactMode === true
    && typeof state.artifactRoot === 'string'
    && state.artifactRoot
    && typeof state.artifactScope === 'string'
    && state.artifactScope);
}

function dirtyPathKey(file?: any) {
  const normalized = String(file || '').replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function artifactPathIdentity(root?: any, file?: any) {
  const absolute = path.resolve(root, file);
  let stat;
  try {
    stat = fs.lstatSync(absolute, { bigint: true });
  } catch (error: any) {
    if (error && error.code === 'ENOENT') return 'missing';
    throw error;
  }
  let kind = 'other';
  if (stat.isFile()) kind = 'file';
  else if (stat.isSymbolicLink()) kind = 'symlink';
  else if (stat.isDirectory()) kind = 'directory';
  let content = null;
  if (kind === 'file' || kind === 'symlink') {
    content = execFileSync('git', ['hash-object', '--no-filters', '--', file], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  }
  return [kind, stat.mode, stat.size, stat.dev, stat.ino, content].map((value) => String(value == null ? '' : value)).join(':');
}

class DirtyBaselinePathCapError extends Error {
  pathCount: number;

  constructor(pathCount: number) {
    super(`artifact dirty baseline has ${pathCount} paths, over the ${ARTIFACT_BASELINE_MAX_PATHS}-path cap`);
    this.name = 'DirtyBaselinePathCapError';
    this.pathCount = pathCount;
  }
}

function artifactIndexStates(root: string, files: string[]) {
  const indexStates = new Map<string, string>();
  const uniqueFiles = Array.from(new Set(files));
  const batchSize = 250;
  for (let offset = 0; offset < uniqueFiles.length; offset += batchSize) {
    const output = execFileSync('git', ['ls-files', '--stage', '-z', '--', ...uniqueFiles.slice(offset, offset + batchSize)], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    for (const entry of output.split('\0')) {
      if (!entry) continue;
      const separator = entry.indexOf('\t');
      if (separator < 0) continue;
      const file = entry.slice(separator + 1).replace(/\\/g, '/');
      const key = dirtyPathKey(file);
      indexStates.set(key, `${indexStates.get(key) || ''}${entry}\0`);
    }
  }
  return indexStates;
}

function artifactWorkingState(slug?: any, options?: any) {
  const meta = readMeta(slug);
  if (!meta || !meta.path) throw new Error('the board project path is unavailable');
  const output = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: meta.path,
    encoding: 'utf8',
    windowsHide: true,
  });
  const raw = output.split('\0');
  const states: any[] = [];
  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3).replace(/\\/g, '/');
    if (file) states.push({ file, status });
    if (status.includes('R') || status.includes('C')) {
      const previous = raw[++index];
      if (previous) states.push({ file: previous.replace(/\\/g, '/'), status: `${status}:source` });
    }
  }
  if (options?.allowLarge !== true && states.length > ARTIFACT_BASELINE_MAX_PATHS) {
    throw new DirtyBaselinePathCapError(states.length);
  }
  const indexStates = artifactIndexStates(meta.path, states.map((entry) => entry.file));
  return states
    .map((entry) => {
      const identity = crypto.createHash('sha256')
        .update(JSON.stringify({
          status: entry.status,
          index: indexStates.get(dirtyPathKey(entry.file)) || '',
          worktree: artifactPathIdentity(meta.path, entry.file),
        }))
        .digest('hex');
      return { path: entry.file, identity };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
}

// A shared tree is the user's own checkout, so it can already hold work that has
// nothing to do with this run: a stray screenshot, a half-finished edit. Recording
// what was dirty before launch lets the submit gate separate the paths an executor
// touched from the ones it inherited, instead of blocking on someone else's file
// (contractify SQ-95, 2026-08-05). Unrecordable means no exemption, never a refused
// dispatch.
function captureDirtyBaseline(slug?: any) {
  try {
    return { baseline: artifactWorkingState(slug), warning: null };
  } catch (error: any) {
    if (error instanceof DirtyBaselinePathCapError) {
      return {
        baseline: null,
        warning: `dirty baseline has ${error.pathCount} paths, over the ${ARTIFACT_BASELINE_MAX_PATHS}-path cap; no inherited-path exemption for this dispatch`,
      };
    }
    const detail = String(error?.stderr || error?.message || error).trim();
    return {
      baseline: null,
      warning: `dirty baseline could not be recorded: ${detail}; no inherited-path exemption for this dispatch`,
    };
  }
}

function postDispatchWorkingState(slug?: any, state?: any) {
  const baselineEntries = Array.isArray(state?.dirtyBaseline)
    ? state.dirtyBaseline
    : Array.isArray(state?.workingTreeDirtyBaseline)
      ? state.workingTreeDirtyBaseline
      : null;
  if (!baselineEntries) {
    return {
      working: commitScope.workingPaths(readMeta(slug)?.path || ''),
      preExisting: [],
      baselineRecorded: false,
    };
  }
  const baselineByPath = new Map(baselineEntries.map((entry: any) => [dirtyPathKey(entry.path), entry]));
  const currentEntries = artifactWorkingState(slug, { allowLarge: true });
  const currentByPath = new Map(currentEntries.map((entry: any) => [dirtyPathKey(entry.path), entry]));
  const working = new Set<string>();
  const preExisting = new Set<string>();
  for (const entry of baselineEntries) {
    const currentEntry: any = currentByPath.get(dirtyPathKey(entry.path));
    if (currentEntry?.identity === entry.identity) preExisting.add(entry.path);
    else working.add(entry.path);
  }
  for (const entry of currentEntries) {
    const baselineEntry: any = baselineByPath.get(dirtyPathKey(entry.path));
    if (!baselineEntry || baselineEntry.identity !== entry.identity) working.add(entry.path);
  }
  return {
    working: Array.from(working).sort(),
    preExisting: Array.from(preExisting).sort(),
    baselineRecorded: true,
  };
}

function captureArtifactBaseline(slug?: any, scope?: any) {
  const meta = readMeta(slug);
  if (!meta || !meta.path) throw new Error('prepare dispatch: shared-tree artifact mode requires a board project path.');
  const resolution = commitScope.validateScopeResolution(meta.path, [scope], { inspectDescendants: true });
  if (!resolution.ok) {
    const rejected = (resolution.indirect && resolution.indirect.length ? resolution.indirect : resolution.outside).join(', ');
    throw new Error(`prepare dispatch: artifact scope must be a direct path inside the board project: ${rejected}`);
  }
  try {
    return artifactWorkingState(slug);
  } catch (error: any) {
    const detail = error && error.message ? ` ${error.message}` : '';
    throw new Error(`prepare dispatch: shared-tree artifact mode requires a readable Git working tree.${detail}`);
  }
}

function artifactScopeCheck(slug?: any, ticket?: any, state?: any) {
  if (!Array.isArray(state.artifactDirtyBaseline)
    || state.artifactDirtyBaseline.some((entry?: any) => !entry || typeof entry.path !== 'string' || typeof entry.identity !== 'string')) {
    return {
      ok: false,
      reason: 'artifact_baseline_missing',
      message: `${ticket.ref} has no content-aware dispatch-time dirty baseline. Release it and dispatch again before closing the artifact.`,
    };
  }
  const approvedRoot = categoryArtifactRoot({ artifactRoots: [state.artifactRoot] }, state.artifactScope);
  if (!approvedRoot) {
    return {
      ok: false,
      reason: 'artifact_scope_violation',
      message: `${ticket.ref} artifact scope is outside its dispatch-time approved root. Release it and dispatch again.`,
    };
  }
  const meta = readMeta(slug);
  const resolution = meta && meta.path
    ? commitScope.validateScopeResolution(meta.path, [state.artifactScope], { inspectDescendants: true })
    : { ok: false, reason: 'scope_unavailable', indirect: [] };
  if (!resolution.ok) {
    const indirection = resolution.reason === 'filesystem_indirection';
    return {
      ok: false,
      reason: indirection ? 'artifact_scope_indirection' : 'artifact_scope_unavailable',
      message: indirection
        ? `${ticket.ref} artifact scope contains filesystem indirection: ${resolution.indirect.join(', ')}. Replace it with direct in-project paths or release the ticket.`
        : `${ticket.ref} cannot resolve the shared-tree artifact scope directly inside the project. Release it and dispatch again.`,
      ...(indirection ? { indirectPaths: resolution.indirect } : {}),
    };
  }
  let current: any[];
  try {
    current = artifactWorkingState(slug);
  } catch (_: any) {
    return {
      ok: false,
      reason: 'artifact_scope_unavailable',
      message: `${ticket.ref} cannot verify the shared-tree artifact scope. Release it and dispatch again from a readable Git working tree.`,
    };
  }
  const baseline = new Map(state.artifactDirtyBaseline.map((entry?: any) => [dirtyPathKey(entry.path), entry]));
  const currentByPath = new Map(current.map((entry?: any) => [dirtyPathKey(entry.path), entry]));
  const changed = new Set<string>();
  for (const entry of state.artifactDirtyBaseline) {
    if (commitScope.isInScope(entry.path, [state.artifactScope])) continue;
    const now: any = currentByPath.get(dirtyPathKey(entry.path));
    if (!now || now.identity !== entry.identity) changed.add(entry.path);
  }
  for (const entry of current) {
    if (!baseline.has(dirtyPathKey(entry.path)) && !commitScope.isInScope(entry.path, [state.artifactScope])) changed.add(entry.path);
  }
  const outside = Array.from(changed).sort();
  if (!outside.length) return { ok: true };
  return {
    ok: false,
    reason: 'artifact_scope_violation',
    message: `${ticket.ref} changed paths outside artifact scope ${state.artifactScope}: ${outside.join(', ')}. Revert those changes or release the ticket instead of closing it.`,
    unscopedPaths: outside,
  };
}

function activeDispatchRoute(ticket?: any) {
  const state = dispatchState(ticket);
  if (!state || state.terminalAt || !ticket.dispatchNonce) return null;
  return normalizeRoute(state.route);
}

function rederiveUnlaunchedPreparedRoute(ticket?: any, project?: any) {
  const state = dispatchState(ticket);
  if (!state || state.recovery || state.terminalAt || state.outcome !== 'prepared' || state.launchedAt || state.boundAt || state.claimedAt || !ticket.dispatchNonce) return;
  let requestedCategory = ticketCategory(ticket);
  if (requestedCategory == null && ticket.complexity != null) requestedCategory = legacyCategoryForComplexity(ticket.complexity);
  let category = requestedCategory == null ? null : getCategory(requestedCategory, { project });
  if (!category || !category.enabled) category = getCategory('general', { project });
  if (!category) return;
  const resolved = resolveTicketRoute(ticket, category);
  ticket.model = resolved.model;
  ticket.effort = resolved.effort;
  ticket.exec = execProjection(resolved.exec);
}

function stampDispatchEvent(ticket?: any, source?: any, now?: any) {
  ticket.lastEventType = 'dispatch';
  ticket.lastEventSource = source || 'store';
  ticket.updatedAt = now || new Date().toISOString();
}

function pulseDispatchState(state?: any) {
  if (!state) return null;
  if (state.terminalAt) return state.outcome || 'terminal';
  if (state.claimedAt) return 'claimed';
  if (state.boundAt) return 'bound';
  if (state.launchedAt) return 'launched';
  return state.outcome || 'prepared';
}

// A spawn that never started leaves the same empty record as one that started and never claimed: a token,
// no runtime identity, no claim, no checkpoint. Both are retirable on evidence, so `prepared` belongs here
// next to `launched`. Before SQ-2136 only `launched` did, and a prepared-unbound attempt was refused with a
// message asserting it was bound, claimed, checkpointed, or terminal when it was none of those.
const PRE_RUNTIME_DISPATCH_OUTCOMES = new Set(['prepared', 'launched']);

function supersedableUnboundAttempt(ticket?: any, state?: any) {
  return Boolean(
    state
    && PRE_RUNTIME_DISPATCH_OUTCOMES.has(state.outcome)
    && !state.terminalAt
    && !state.boundAt
    && !state.agentId
    && !state.claimedAt
    && !(ticket?.claim && ticket.claim.by)
    && !ticket?.checkpoint
    && ticket?.dispatchNonce,
  );
}

// A bound runtime's FIRST action is its tokened claim, so a bound attempt that has not claimed within the
// claim-idle backstop is not winding down, it is gone. WorktreeCreate has an earlier terminal fact: once it
// reserved a checkout but could not record that checkout's identity, the hook was interrupted before a runtime
// could claim. Recovery evidence must retire that attempt immediately rather than wait for an unrelated sweep.
function strandedBoundAttempt(ticket?: any, state?: any) {
  if (!state || !ticket?.dispatchNonce || !PRE_RUNTIME_DISPATCH_OUTCOMES.has(state.outcome)) return false;
  if (state.terminalAt || state.claimedAt || ticket.claim?.by || ticket.checkpoint) return false;
  if (state.worktreeBindingSource === 'worktree-create' && state.worktree && !state.worktreeCreationCompletedAt) return true;
  const boundMs = Date.parse(state.boundAt);
  return Number.isFinite(boundMs) && Date.now() - boundMs >= claimIdleMs();
}

// SQ-302. A model request that fails at the API kills a dispatched runtime before its first turn, and
// neither automatic retirement path can see it: the Agent tool call already returned the spawned task, so
// PostToolUseFailure never carries the error, and no SubagentStop arrives for an agent that died before its
// first turn. The host's own task-failure notification is then the only terminal fact in existence, and
// waiting out the claim-idle backstop stranded the ticket for an hour with nothing left to wait for. A
// notification that names THIS attempt's own bound runtime is identity-matched evidence rather than a guess,
// so it retires the attempt immediately. If such a match were ever wrong, retirement clears the dispatch
// token, so the surviving runtime's first board call is refused instead of two runtimes working one ticket.
function hostTaskFailureRuntime(state?: any, taskId?: any) {
  const id = String(taskId || '').trim();
  if (!id) return null;
  if (String(state?.agentId || '').trim() === id) return 'agentId';
  if (String(state?.agentName || '').trim() === id) return 'agentName';
  return null;
}

function hostTaskFailureRetirableAttempt(ticket?: any, state?: any, taskId?: any) {
  if (!state || !ticket?.dispatchNonce || !PRE_RUNTIME_DISPATCH_OUTCOMES.has(state.outcome)) return false;
  if (state.terminalAt || state.claimedAt || ticket.claim?.by || ticket.checkpoint) return false;
  return Boolean(hostTaskFailureRuntime(state, taskId));
}

function evidenceRetirableAttempt(ticket?: any, state?: any, taskId?: any) {
  return supersedableUnboundAttempt(ticket, state)
    || strandedBoundAttempt(ticket, state)
    || hostTaskFailureRetirableAttempt(ticket, state, taskId);
}

function describeMinutes(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function boundRuntimeBlocker(state?: any, taskId?: any) {
  if (state?.worktreeBindingSource === 'worktree-create' && state.worktree && !state.worktreeCreationCompletedAt) {
    return 'bound by WorktreeCreate without a completed checkout identity and is immediately retirable on recovery evidence';
  }
  const mismatch = String(taskId || '').trim()
    ? ', and the recoveryTaskId passed names no runtime this attempt ever bound, so it is evidence about some other launch'
    : '';
  const boundMs = Date.parse(state?.boundAt);
  if (!Number.isFinite(boundMs)) return `bound to a runtime${mismatch}`;
  const waited = Date.now() - boundMs;
  return `bound to a runtime ${describeMinutes(waited)} ago and still unclaimed, which becomes retirable on evidence in ${describeMinutes(claimIdleMs() - waited)} unless its terminal hook fires first${mismatch}`;
}

function evidenceSupersessionBlocker(ticket?: any, state?: any, taskId?: any) {
  if (!state || !ticket?.dispatchNonce) return 'not an active attempt';
  if (state.terminalAt) return `already terminal (${state.outcome || 'terminal'})`;
  if (ticket.claim?.by) return `claimed by ${ticket.claim.by}`;
  if (state.claimedAt) return 'claimed';
  if (ticket.checkpoint) return 'checkpointed';
  if (state.boundAt || state.agentId) return boundRuntimeBlocker(state, taskId);
  return `in unrecognized state ${pulseDispatchState(state)}`;
}

function retirePreparedCompatibilityStaleAttempt(slug?: any, ticket?: any, source = 'tokened-claim-refusal') {
  const state = dispatchState(ticket);
  if (!state || state.terminalAt || !ticket?.dispatchNonce) return ticket;
  const previousStatus = ticket.status;
  setDispatchTerminal(ticket, 'failed', source, {
    slug,
    failureShape: 'prepared_compatibility_stale',
  });
  ticket.dispatchNonce = null;
  ticket.dispatchExecutor = null;
  if (!ticket.submission) ticket.status = 'todo';
  if (ticket.status !== previousStatus) ticket.statusTransition = { from: previousStatus, to: ticket.status, at: new Date().toISOString() };
  stampDispatchEvent(ticket, source);
  putTicket(slug, ticket);
  return ticket;
}

type PreparedPluginInstall = {
  pluginInstall: unknown;
  identity: unknown;
};

type PreparedCompatibilityState = {
  preparedCompatibility: PreparedPluginInstall;
};

type CurrentPluginInstall = {
  ok: boolean;
  installPath?: unknown;
  identity?: unknown;
};

function preparedCompatibilityHasProvenMismatch(state: PreparedCompatibilityState, currentInstall: CurrentPluginInstall) {
  return currentInstall.ok === true
    && (currentInstall.installPath !== state.preparedCompatibility.pluginInstall
      || currentInstall.identity !== state.preparedCompatibility.identity);
}

function supersedeUnboundAttempt(slug?: any, idOrRef?: any, opts?: any) {
  const evidence = String(opts?.evidence || '').trim();
  const taskId = String(opts?.taskId || '').trim();
  if (!evidence) return { ok: false, reason: 'recovery_evidence_required', message: 'Superseding an unbound dispatch attempt requires observed failure evidence.' };
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    const state = dispatchState(ticket);
    if (!evidenceRetirableAttempt(ticket, state, taskId)) {
      // SQ-309: an unclaimed ticket with no live attempt (never dispatched, or its last attempt already
      // terminal) needs no recovery at all. Say so, so the caller re-dispatches plainly instead of
      // retrying the evidence route.
      const nothingInFlight = !ticket?.claim?.by && (!ticket?.dispatchNonce || !state || Boolean(state.terminalAt));
      const tail = nothingInFlight
        ? ` No recovery is needed: nothing is in flight on ${ticket?.ref || idOrRef}, so dispatch it again without recoveryEvidence.`
        : ticket?.claim?.by && hostTaskFailureRuntime(state, taskId)
          ? ` ${forcedClaimReleaseGuidance(String(ticket?.ref || idOrRef), ticket.claim.by)}`
          : ' Anything past that waits for its own terminal record.';
      return {
        ok: false,
        reason: 'unclaimed_launch_not_supersedable',
        ticket,
        message: `${ticket?.ref || idOrRef} cannot be superseded on recovery evidence because its dispatch is ${evidenceSupersessionBlocker(ticket, state, taskId)}. Evidence retires an attempt whose runtime is gone: one that minted a token and never reached a runtime, one bound and unclaimed past the claim-idle backstop, or one whose own bound runtime is the failed task in a host task-failure notification, passed as recoveryTaskId.${tail}`,
      };
    }
    // Precedence is load-bearing and matches the pre-SQ-302 order. An incomplete WorktreeCreate checkout
    // satisfies BOTH predicates, because it reserved a checkout without recording an identity, so it has no
    // boundAt for supersedableUnboundAttempt to reject; stranded is the more specific label and keeps it.
    // The new shape is last because a bound runtime matched by task id can never be an unbound attempt.
    const failureShape = strandedBoundAttempt(ticket, state)
      ? 'stranded_bound_launch_superseded'
      : supersedableUnboundAttempt(ticket, state)
        ? 'unclaimed_launch_superseded'
        : 'host_task_failure_superseded';
    setDispatchTerminal(ticket, 'failed', opts?.source || 'control-plane-unclaimed-launch-supersession', {
      slug,
      failureShape,
    });
    const attempt = state.attempts?.at(-1);
    if (attempt) {
      attempt.recoveryEvidence = evidence;
      if (hostTaskFailureRuntime(state, taskId)) attempt.recoveryTaskId = taskId;
    }
    ticket.dispatchNonce = null;
    ticket.dispatchExecutor = null;
    const previousStatus = ticket.status;
    if (!ticket.submission) ticket.status = 'todo';
    if (ticket.status !== previousStatus) ticket.statusTransition = { from: previousStatus, to: ticket.status, at: new Date().toISOString() };
    stampDispatchEvent(ticket, opts?.source || 'control-plane-unclaimed-launch-supersession');
    putTicket(slug, ticket);
    return { ok: true, ticket };
  });
}

function isolatedDispatchWorktreeMissing(state?: any) {
  const worktree = String(state?.worktree || '').trim();
  return state?.sharedTree === false && Boolean(worktree) && !fs.existsSync(worktree);
}

function isolatedDispatchWithMissingWorktree(agentName?: any) {
  const target = String(agentName || '').trim();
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

function terminalDispatchTarget(agentName?: any) {
  const target = String(agentName || '').trim();
  if (!target) return null;
  let terminal = null;
  for (const project of listProjects({ all: true })) {
    for (const ticket of listTickets(project.slug)) {
      const state = dispatchState(ticket);
      if (!state || state.agentName !== target || !state.terminalAt || (state.outcome !== 'died' && ticket.claim?.by)) continue;
      terminal = { slug: project.slug, id: ticket.id, ref: ticket.ref, outcome: state.outcome, terminalAt: state.terminalAt };
    }
  }
  return terminal;
}

// A TeammateIdle payload only ever carries `teammate_name`, plus a session id and
// agent type belonging to the idle teammate rather than to the dispatching
// session, and a large share of dispatches never bind an agent id at all. So no
// field may veto a match: identity has to be proven positively by an exact agent
// id or an exact agent name, with session and executor breaking ties only.
// Anything other than one surviving candidate leaves the teammate alone.
function terminalDispatchForIdle(identity?: any) {
  const sessionId = String(identity?.sessionId || '').trim();
  const agentId = String(identity?.agentId || '').trim();
  const agentName = String(identity?.agentName || '').trim();
  const executor = String(identity?.executor || '').trim();
  if (!agentId && !agentName) return null;
  const candidates: any[] = [];
  for (const project of listProjects({ all: true })) {
    for (const ticket of listTickets(project.slug)) {
      const state = dispatchState(ticket);
      if (!state || !state.terminalAt || ticket.claim?.by) continue;
      const byId = Boolean(agentId && state.agentId && String(state.agentId) === agentId);
      const byName = Boolean(agentName && state.agentName && String(state.agentName) === agentName);
      if (!byId && !byName) continue;
      candidates.push({
        byId,
        corroboration: (sessionId && String(state.sessionId || '') === sessionId ? 1 : 0)
          + (executor && String(state.executor || '') === executor ? 1 : 0),
        match: { slug: project.slug, id: ticket.id, ref: ticket.ref, outcome: state.outcome, terminalAt: state.terminalAt },
      });
    }
  }
  const sole = soleIdleCandidate(candidates);
  return sole ? sole.match : null;
}

function soleIdleCandidate(candidates: any[]) {
  if (candidates.length < 2) return candidates[0] || null;
  for (const pool of [candidates.filter((candidate?: any) => candidate.byId), candidates]) {
    if (!pool.length) continue;
    if (pool.length === 1) return pool[0];
    const best = pool.reduce((top: number, candidate?: any) => Math.max(top, candidate.corroboration), 0);
    const narrowed = pool.filter((candidate?: any) => candidate.corroboration === best);
    if (narrowed.length === 1) return narrowed[0];
  }
  return null;
}

function appendDispatchAttempt(state?: any, outcome?: any, source?: any, failureShape?: any, at?: any, commit?: any, release?: any) {
  const route = state && state.route && typeof state.route === 'object' ? state.route : {};
  const attempts = Array.isArray(state.attempts) ? state.attempts.slice() : [];
  const terminalSource = source || 'store';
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
    ...(commit ? { commit } : {}),
    ...(release?.kind ? { release } : {}),
  });
  state.attempts = attempts.slice(-8);
}

// What a run left behind, so a later guard can tell "died with nothing" from
// "made real progress and ran out of turns" — opposite situations that want
// opposite responses. A checkpoint or submission commit is the durable evidence;
// the outcome label alone cannot carry it.
function attemptCommit(ticket?: any, opts?: any) {
  return opts?.commit || ticket?.checkpoint?.commit || ticket?.submission?.commit || null;
}

function captureTerminalWorktreeRevision(slug?: any, state?: any, at?: any) {
  if (!slug || state?.sharedTree !== false || !state.worktree || !state.worktreeGitDirectory || !state.worktreeCommonGitDirectory) return;
  const facts = immutableWorktreeFacts(slug, state.worktree);
  if (!facts || facts.worktree !== canonicalPath(state.worktree)
    || facts.gitDirectory !== canonicalPath(state.worktreeGitDirectory)
    || facts.commonGitDirectory !== canonicalPath(state.worktreeCommonGitDirectory)
    || facts.checkoutInstance !== String(state.worktreeCheckoutInstance || '')) return;
  state.terminalWorktreeRevision = facts.revision;
  state.terminalWorktreeObservedAt = at;
}

function sameRevision(left?: any, right?: any) {
  const first = String(left || '').trim().toLowerCase();
  const second = String(right || '').trim().toLowerCase();
  if (first.length < 7 || second.length < 7) return false;
  return first.startsWith(second) || second.startsWith(first);
}

// A review that never reached its candidate is a verdict on the wrong tree, which is how SQ-2124 rejected a
// commit whose own suite passed 18/18. Asking the reviewer to STATE the revision it verified would prove
// nothing, because the candidate sha is in its briefing and a copied value is not evidence; the ending tree is
// already observable, so observe it. Only a `done` closure is checked: a review that finds a defect releases
// with kind oracle, and a hand-delivered control-plane closure is not an executor claim (SQ-2207).
function reviewCandidateTreeRefusal(slug?: any, ticket?: any) {
  const state = dispatchState(ticket);
  if (state?.reviewTarget?.candidate?.source !== 'git') return null;
  const candidate = String(state.baseCommit || '').trim();
  if (!candidate) return null;
  const worktree = String(state.worktree || '').trim();
  const observed = worktree ? immutableWorktreeFacts(slug, worktree)?.revision : null;
  if (!observed) {
    return {
      ok: false,
      reason: 'review_tree_unobservable',
      message: `${ticket.ref} reviews candidate ${candidate} and its checkout cannot be read, so nothing can show the verdict was formed on that commit. Do not close it: comment what you verified and release ${ticket.ref} with kind \`technical_blocker\` so the orchestrator dispatches the review again into a readable isolated checkout.`,
    };
  }
  if (sameRevision(observed, candidate)) return null;
  return {
    ok: false,
    reason: 'review_tree_mismatch',
    message: `${ticket.ref} cannot close: its checkout is on ${observed} rather than the candidate ${candidate}, so this verdict is about a different tree. A review ENDS on its candidate. Run \`git -C ${worktree} checkout --detach ${candidate}\`, re-run the declared verify there, then close. Comparing against the integration branch never needs HEAD to move: use \`git diff ${candidate}...main\` or \`git show\`.`,
  };
}

// SQ-350: an executor that runs out of its own context releases with a reason, not a
// recorded blocker. The briefing tells it to begin that reason with "context exhaustion:";
// older runs wrote free text such as "executor context exhausted (96%)". Either is
// classified as failureShape context_exhaustion so the attempt history and the repeat
// dispatch guard can tell it apart from a real external blocker. This flags; it never
// refuses the release, because refusing would leave a run that cannot continue dying with
// its claim held. An oracle release is an ask, not an exhaustion, and is left alone.
const CONTEXT_EXHAUSTION_REASON = /\bcontext(?:\s+window)?\s+exhaust(?:ion|ed)\b/i;

function contextExhaustionRelease(release?: any) {
  if (!release || release.kind === 'oracle') return false;
  return CONTEXT_EXHAUSTION_REASON.test(String(release.reason || ''));
}

function setDispatchTerminal(ticket?: any, outcome?: any, source?: any, opts?: any) {
  const state = dispatchState(ticket);
  if (!state) return;
  const at = new Date().toISOString();
  captureTerminalWorktreeRevision(opts?.slug, state, at);
  const release = opts?.releaseKind ? {
    kind: opts.releaseKind,
    reason: opts.releaseReason || null,
    evidence: opts.releaseEvidence || null,
  } : null;
  // The attempt's silent window runs from its last runtime milestone to this terminal record;
  // host sleep inside it turns a watchdog-shaped death into host_sleep (SQ-164). Lazy, so
  // the host is only read when the error actually looks like a watchdog death.
  const attemptStart = state.claimedAt || state.boundAt || state.launchedAt || state.preparedAt || null;
  const hostSleep = opts?.hostSleep || defaultHostSleep();
  const failureShape = contextExhaustionRelease(release)
    ? 'context_exhaustion'
    : opts?.failureShape || release?.kind || classifyDispatchFailure(opts?.error, {
      hostSleptDuring: () => Boolean(attemptStart) && hostSleep.sleptDuring(attemptStart, at),
    });
  state.outcome = outcome;
  state.failureShape = failureShape;
  state.terminalAt = at;
  state.terminalSource = source || 'store';
  appendDispatchAttempt(state, outcome, source, failureShape, at, attemptCommit(ticket, opts), release);
  delete state.supersededTokens;
}

function appendReworkEvent(ticket?: any, kind?: any, details?: any) {
  const dispatch = dispatchState(ticket);
  const route = dispatch && dispatch.route && typeof dispatch.route === 'object' ? dispatch.route : {};
  const at = details.at || new Date().toISOString();
  if (!Array.isArray(ticket.reworkEvents)) ticket.reworkEvents = [];
  ticket.reworkEvents.push({
    kind,
    at,
    source: details.source || 'store',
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
      outcome: dispatch.outcome || null,
    } : null,
  });
}

function dispatchTokenDigest(token?: any) {
  return crypto.createHash('sha256').update(normalizeDispatchToken(token)).digest('hex');
}

function isSupersededDispatchToken(ticket?: any, token?: any) {
  const state = dispatchState(ticket);
  if (!state || !token || dispatchTokenMatches(ticket.dispatchNonce, token)) return false;
  return Array.isArray(state.supersededTokens) && state.supersededTokens.some((entry?: any) => entry.digest === dispatchTokenDigest(token));
}

function routingPolicyAffectsTicket(ticket?: any, categoryIds?: any) {
  if (ticket?.route != null) return false;
  if (!Array.isArray(categoryIds) || !categoryIds.length) return true;
  const affected = new Set(categoryIds.map(normalizeCategoryId));
  if (affected.has('general')) return true;
  let category = ticketCategory(ticket);
  if (category == null && ticket && ticket.complexity != null) category = legacyCategoryForComplexity(ticket.complexity);
  return category != null && affected.has(normalizeCategoryId(category));
}

function refreshPreparedDispatches(handle?: any, projects?: any, categoryIds?: any, options?: any) {
  const projectList = Array.from(new Set((projects || []).filter(Boolean)));
  const refreshed = { superseded: 0, stamped: 0 };
  if (!projectList.length) return refreshed;
  const now = new Date().toISOString();
  for (const project of projectList) {
    for (const row of handle.prepare('SELECT data FROM tickets WHERE project = ?').all(project)) {
      let ticket: any;
      try { ticket = JSON.parse(row.data); } catch (_: any) { continue; }
      if (!routingPolicyAffectsTicket(ticket, categoryIds)) continue;
      const state = dispatchState(ticket);
      if (!state || state.terminalAt || !ticket.dispatchNonce) continue;
      const active = Boolean(state.launchedAt || state.boundAt || state.claimedAt || (ticket.claim && ticket.claim.by) || options?.preservePrepared);
      if (active) {
        state.policyChangedAt = now;
        stampDispatchEvent(ticket, 'routing-policy', now);
        db.putRow(handle, 'tickets', ticketStorageRow(project, ticket));
        refreshed.stamped += 1;
        continue;
      }
      if (state.outcome !== 'prepared') continue;
      const supersededTokens = Array.isArray(state.supersededTokens) ? state.supersededTokens.slice() : [];
      supersededTokens.push({
        digest: dispatchTokenDigest(ticket.dispatchNonce),
        tokenPrefix: dispatchTokenPrefix(ticket.dispatchNonce),
        at: now,
      });
      state.supersededTokens = supersededTokens.slice(-8);
      const attempts = Array.isArray(state.attempts) ? state.attempts.slice() : [];
      attempts.push({
        route: normalizeRoute(state.route),
        executor: state.executor || canonicalPreparedDispatchExecutor(ticket),
        tokenPrefix: state.tokenPrefix || dispatchTokenPrefix(ticket.dispatchNonce),
        preparedAt: state.preparedAt || null,
        launchedAt: null,
        outcome: 'policy-changed',
        terminalAt: now,
        terminalSource: 'routing-policy',
      });
      state.attempts = attempts.slice(-8);
      state.outcome = 'policy-changed';
      state.terminalAt = now;
      state.terminalSource = 'routing-policy';
      state.policyChangedAt = now;
      delete state.executor;
      delete ticket.dispatchNonce;
      delete ticket.dispatchExecutor;
      stampDispatchEvent(ticket, 'routing-policy', now);
      db.putRow(handle, 'tickets', ticketStorageRow(project, ticket));
      refreshed.superseded += 1;
    }
  }
  return refreshed;
}

function expiredPreparedDispatch(state?: any, now?: any) {
  if (!state || state.outcome !== 'prepared' || state.terminalAt || state.launchedAt || state.boundAt || state.claimedAt) return false;
  const preparedAt = Date.parse(state.preparedAt);
  return Number.isFinite(preparedAt) && now - preparedAt > preparedDispatchTtlMs();
}

// SQ-348: `ready` and `claimNext` both hand out urgent, then high, then normal, then low, but
// `dispatch` takes an explicit ref, so an orchestrator picking a wave by file-overlap cluster could
// start a normal while unblocked highs sat waiting, and nothing said so. This names that waiting
// work. `readySet` is the board's own ready list, so it already excludes done, archived, parked
// (pending submission), actively claimed, and blocked-by-open tickets. What it still contains that
// is not actually waiting is filtered here: the ticket being dispatched, a ticket awaiting an oracle
// verdict, and a ticket whose own dispatch is already in flight (prepared and not expired, launched,
// or bound), which is how the rest of the same wave looks while it is being dispatched in order.
// SQ-394: the refusal `dispatch` would raise for this ticket from its own stored state, or null.
// `ready` excluded only what it could see (done, archived, parked, claimed, blocked), so it listed a
// write ticket with no declared scope, or a review whose candidate was permanently rejected, as
// "ready to work"; the orchestrator spent a dispatch on each, and the refused ticket then named
// itself in every lower-priority dispatch's higherPriorityReady notice. `ready`, `claimNext`, and
// that notice all read this one predicate so they cannot drift from `dispatch` again.
//
// Covered, in the order prepareDispatch raises them: no declared file scope for write work
// (overridable with allowUnscoped), two prior terminal no-commit attempts (overridable with
// allowRepeatFailure), and every stored-state reviewTarget refusal (rejected candidate, stale or
// non-authoritative binding). Deliberately NOT covered, because they depend on transient or
// repository state rather than the ticket: route availability and gateway readiness, a live
// dispatch attempt still winding down, the session caller's own claim, the verify command's
// resolution against the checkout, the review candidate commit resolving in Git, and worktree
// recovery facts. A board with routing disabled never dispatches, so nothing is refused there.
function storedDispatchRefusal(slug?: any, ticket?: any) {
  if (!ticket || !slug || !projectRoutingEnabled(slug)) return null;
  const ref = ticket.ref;
  if (unscopedWriteCannotAutoApprove(ticket, { dispatchReadOnly, normalizeFiles, autoApproveScope: boardConfig(slug)?.autoApproveScope })) {
    return {
      code: 'no_declared_scope',
      reason: unscopedWriteRefusal(ref),
      next: `Declare the files ${ref} writes (update ${ref} files), or dispatch with allowUnscoped:true to accept an unscoped run.`,
      override: 'allowUnscoped',
    };
  }
  const repeatFailure = repeatNoCommitDispatchError(ticket, dispatchState(ticket));
  if (repeatFailure) {
    return {
      code: 'repeat_no_commit_failure',
      reason: repeatFailure,
      next: `Read ${ref}'s recorded release reasons and correct or split the ticket, then dispatch with allowRepeatFailure:true when a repeat is intentional.`,
      override: 'allowRepeatFailure',
    };
  }
  const review = reviewTargetStoredState(slug, ticket);
  if (review?.refusal) return review.refusal;
  return null;
}

const DISPATCH_PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

function dispatchPriorityRank(priority?: any) {
  const key = String(priority || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(DISPATCH_PRIORITY_RANK, key) ? (DISPATCH_PRIORITY_RANK[key] ?? 9) : 9;
}

function dispatchInFlight(state?: any, now = Date.now()) {
  return Boolean(state && state.outcome && !state.terminalAt && !expiredPreparedDispatch(state, now));
}

function higherPriorityReadyWork(ticket?: any, readySet?: any, now = Date.now()) {
  if (!ticket) return [];
  const rank = dispatchPriorityRank(ticket.priority);
  return (Array.isArray(readySet) ? readySet : [])
    .filter((candidate: any) => candidate && candidate.id !== ticket.id && candidate.ref !== ticket.ref)
    .filter((candidate: any) => dispatchPriorityRank(candidate.priority) < rank)
    .filter((candidate: any) => candidate.status !== 'awaiting-oracle' && candidate.status !== 'awaiting-user')
    .filter((candidate: any) => !dispatchInFlight(dispatchState(candidate), now))
    .sort((left: any, right: any) => dispatchPriorityRank(left.priority) - dispatchPriorityRank(right.priority)
      || String(left.createdAt).localeCompare(String(right.createdAt)))
    .map((candidate: any) => ({ ref: candidate.ref, priority: candidate.priority }));
}

// The waiting work a dispatch result reports: empty when nothing outranks the ticket, and empty when
// this attempt recorded a priorityOverride reason, because the orchestrator already said why.
function dispatchPriorityBypass(ticket?: any, readySet?: any, now = Date.now()) {
  if (dispatchState(ticket)?.priorityOverride) return [];
  return higherPriorityReadyWork(ticket, readySet, now);
}

const PRIORITY_NOTICE_REF_LIMIT = 8;

function priorityBypassNotice(ticket?: any, readySet?: any, now = Date.now()) {
  const waiting = dispatchPriorityBypass(ticket, readySet, now);
  if (!waiting.length) return null;
  const listed = waiting.slice(0, PRIORITY_NOTICE_REF_LIMIT).map((item: any) => `${item.ref} (${item.priority})`).join(', ');
  const more = waiting.length > PRIORITY_NOTICE_REF_LIMIT ? `, and ${waiting.length - PRIORITY_NOTICE_REF_LIMIT} more` : '';
  return `dispatch priority: ${String(ticket?.ref || 'this ticket')} is ${String(ticket?.priority || 'unprioritized')} priority, `
    + `but unblocked ready work at a higher priority is waiting undispatched: ${listed}${more}. `
    + 'The board hands work out urgent, then high, then normal, then low; dispatch those first. '
    + 'When this ticket is the right call anyway (the user named it, or a listed ticket is blocked in practice), '
    + 'pass priorityOverride with that reason on the dispatch so the board records it.';
}

function recentNoCommitAttemptSelection(state?: any) {
  const attempts = Array.isArray(state?.attempts) ? state.attempts : [];
  const recent: any[] = [];
  const rounds = new Set<string>();
  let skippedUnbound = 0;
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const attempt = attempts[index];
    if (!attempt?.terminalAt || attempt.release?.kind === 'handback' || attempt.release?.kind === 'oracle') continue;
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
    attempts: recent.length === 2 && recent.every((attempt?: any) => attempt.outcome !== 'submitted' && !attempt.commit) ? recent : [],
    skippedUnbound,
  };
}

function recentNoCommitAttempts(state?: any) {
  return recentNoCommitAttemptSelection(state).attempts;
}

function skippedUnboundNoCommitAttempts(state?: any) {
  return recentNoCommitAttemptSelection(state).skippedUnbound >= 2;
}

function recordedAttemptSummary(attempt?: any) {
  const kind = attempt?.release?.kind || attempt?.outcome || 'unknown';
  const at = attempt?.terminalAt || 'unknown time';
  return `${kind} at ${at}`;
}

function repeatNoCommitDispatchError(ticket?: any, state?: any) {
  const attempts = recentNoCommitAttempts(state);
  if (attempts.length !== 2) return null;
  const recordedAttempts = attempts.map(recordedAttemptSummary).join('; ');
  const worktreeFailures = attempts.every((attempt?: any) => attempt.sharedTree === false && attempt.failureShape === 'worktree_environment');
  if (worktreeFailures) {
    return `prepare dispatch: ${ticket.ref} has two isolated no-commit dispatches (${recordedAttempts}) that failed to find the app or service. Check for repository bind mounts or unavailable paths, then choose a shared-tree fallback with \`dispatch ${ticket.ref} --shared-tree\` (or MCP \`sharedTree:true\`): its spawn omits \`isolation\`, so the harness validator does not run. Run one shared-tree executor at a time. Pass allowRepeatFailure:true to override this block; the override is recorded.`;
  }
  if (attempts.some((attempt?: any) => attempt.failureShape === 'context_exhaustion')) {
    return `prepare dispatch: ${ticket.ref} has two prior terminal no-commit dispatches (${recordedAttempts}), and at least one ran out of executor context. A redispatch on the same briefing and route will start just as full. Check the briefing's Launch budget line and the ticket's comment history first, split or narrow the ticket if it is genuinely too large for one executor, then dispatch with allowRepeatFailure:true when a repeat is intentional.`;
  }
  const repeatedContradictions = attempts.every((attempt?: any) => attempt.release?.kind === 'contradiction');
  if (repeatedContradictions) {
    return `prepare dispatch: ${ticket.ref} has two contradiction releases (${recordedAttempts}). The ticket premise is likely wrong, not the executor environment. Measure the claim, then rewrite the ticket before dispatching again; pass allowRepeatFailure:true only when a repeat is intentional.`;
  }
  return `prepare dispatch: ${ticket.ref} has two prior terminal no-commit dispatches (${recordedAttempts}). Review the recorded release reasons, correct the ticket when they show a contradiction, then dispatch with allowRepeatFailure:true when a repeat is intentional.`;
}

function sharedTreeExecutionGuidance(readonly: boolean): string {
  return readonly
    ? 'Read-only executor: keep project files unchanged and close with done; do not commit or submit.'
    : 'Executor must scoped-commit immediately.';
}

function worktreeIsolationWarning(slug?: string, readonly = false) {
  const guidance = sharedTreeExecutionGuidance(readonly);
  const meta = readMeta(slug);
  if (!meta || !meta.path) {
    return `Worktree isolation unavailable: board project path is unavailable; spawning in shared tree. ${guidance}`;
  }
  if (!fs.existsSync(meta.path)) {
    return `Worktree isolation unavailable: project path does not exist; spawning in shared tree. ${guidance}`;
  }
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: meta.path,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (inside !== 'true') {
      return `Worktree isolation unavailable: project is not a Git work tree; spawning in shared tree. ${guidance}`;
    }
  } catch (error: any) {
    const reason = error && error.code === 'ENOENT' ? 'Git is not available' : 'project is not a Git work tree';
    return `Worktree isolation unavailable: ${reason}; spawning in shared tree. ${guidance}`;
  }
  try {
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: meta.path,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return null;
  } catch (_: any) {
    return `Worktree isolation unavailable: repo has no commits or HEAD cannot be resolved; spawning in shared tree. ${guidance}`;
  }
}

function nativeGitPath(value?: any) {
  const input = String(value || '').trim();
  const gitBashPath = process.platform === 'win32' ? /^\/([a-zA-Z])(?=\/|$)/.exec(input) : null;
  return gitBashPath ? `${gitBashPath[1]}:${input.slice(2)}` : input;
}

function gitOutput(root?: any, args?: any[]) {
  return execFileSync('git', args || [], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

// SQ-286. The commit a ticket's named base ref points at in the project checkout. A bare branch name
// that only exists as a remote-tracking ref (the usual shape of someone else's open pull request) also
// resolves through origin. Nothing is fetched: a base the checkout does not hold is refused, never
// replaced by the integration target.
function resolveTicketBaseRef(projectPath: string, ticketRef: string, baseRef: string): string {
  const candidates = [baseRef];
  if (!baseRef.startsWith('refs/')) candidates.push(`refs/remotes/origin/${baseRef}`);
  for (const candidate of candidates) {
    try {
      const commit = gitOutput(projectPath, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]);
      if (/^[0-9a-f]{40,64}$/.test(commit)) return commit;
    } catch (_: unknown) { /* try the next spelling */ }
  }
  throw new Error(`prepare dispatch: ${ticketRef} names base ref "${baseRef}", which does not resolve to a commit in ${projectPath} (tried ${candidates.join(', ')}). `
    + 'The worktree will not silently start from the integration target instead. Fetch the branch into the project checkout first, '
    + 'name it exactly (for example origin/<branch> or a commit hash), or clear the ticket\'s baseRef to fork the integration target.');
}

function registeredWorktrees(repository?: any): string[] {
  return gitOutput(repository, ['worktree', 'list', '--porcelain'])
    .split(/\r?\n\r?\n/)
    .map((entry: string) => /^worktree\s+(.+)$/m.exec(entry)?.[1])
    .filter((worktree: string | undefined): worktree is string => Boolean(worktree))
    .map((worktree: string) => canonicalPath(worktree));
}

function gitFailureEvidence(error?: any) {
  return String(error?.stderr || error?.message || error || 'unknown Git error')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
}

function continuationFallback(reason?: any, worktree?: any, details?: any) {
  return {
    reason: String(reason || 'unavailable'),
    ...(worktree ? { sourceWorktree: String(worktree) } : {}),
    ...(details && typeof details === 'object' ? details : {}),
  };
}

function gitDirectory(repository?: any, directory?: any) {
  const value = nativeGitPath(directory);
  return canonicalPath(path.isAbsolute(value) ? value : path.resolve(String(repository || ''), value));
}

// SQ-303: these five paths and the revision used to cost six `git rev-parse` spawns, ~2.2s on a contended
// host, and `bindDispatchAgent` reaches here on more than one line. That is what pushed SubagentStart past
// its 10s deadline on every executor spawn. Read git's on-disk layout instead, and keep the spawns for a
// layout the reader will not commit to — including an unborn HEAD, which has no revision to report.
function layoutWorktreePaths(projectPath: string, supplied: string) {
  const worktree = checkoutLayout(supplied);
  const project = checkoutLayout(projectPath);
  if (!worktree?.revision || !project) return null;
  return {
    repository: canonicalPath(project.root),
    worktree: canonicalPath(worktree.root),
    gitDirectoryPath: canonicalPath(worktree.gitDirectory),
    commonGitDirectory: canonicalPath(worktree.commonGitDirectory),
    repositoryGitDirectory: canonicalPath(project.commonGitDirectory),
    revision: worktree.revision,
  };
}

function gitWorktreePaths(projectPath: string, supplied: string) {
  const repository = canonicalPath(gitOutput(projectPath, ['rev-parse', '--show-toplevel']));
  const worktree = canonicalPath(gitOutput(supplied, ['rev-parse', '--show-toplevel']));
  return {
    repository,
    worktree,
    gitDirectoryPath: gitDirectory(worktree, gitOutput(worktree, ['rev-parse', '--git-dir'])),
    commonGitDirectory: gitDirectory(worktree, gitOutput(worktree, ['rev-parse', '--git-common-dir'])),
    repositoryGitDirectory: gitDirectory(repository, gitOutput(repository, ['rev-parse', '--git-common-dir'])),
    revision: gitOutput(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']),
  };
}

function immutableWorktreeFacts(slug?: any, candidate?: any) {
  const projectPath = String(readMeta(slug)?.path || '').trim();
  const supplied = String(candidate || '').trim();
  if (!projectPath || !supplied) return null;
  try {
    const paths = layoutWorktreePaths(projectPath, supplied) || gitWorktreePaths(projectPath, supplied);
    const { repository, worktree, gitDirectoryPath, commonGitDirectory, repositoryGitDirectory, revision } = paths;
    const checkoutInstance = checkoutInstanceIdentity(gitDirectoryPath);
    if (commonGitDirectory !== repositoryGitDirectory || gitDirectoryPath === commonGitDirectory || !checkoutInstance) return null;
    return { repository, worktree, gitDirectory: gitDirectoryPath, commonGitDirectory, checkoutInstance, revision };
  } catch (_: any) {
    return null;
  }
}

function boundIsolatedWorktree(state?: any) {
  return Boolean(state?.worktree && ['worktree-create', 'live-claim-recovery'].includes(state.worktreeBindingSource));
}

function completedWorktreeCreationFacts(state?: any) {
  if (!state?.worktreeCreationCompletedAt || !state.worktree || !state.worktreeGitDirectory
    || !state.worktreeCommonGitDirectory || !state.worktreeCheckoutInstance || !state.worktreeObservedRevision) return null;
  return {
    worktree: canonicalPath(state.worktree),
    gitDirectory: canonicalPath(state.worktreeGitDirectory),
    commonGitDirectory: canonicalPath(state.worktreeCommonGitDirectory),
    checkoutInstance: String(state.worktreeCheckoutInstance),
    revision: String(state.worktreeObservedRevision),
  };
}

// The checkout a dispatch is bound to, with the immutable facts that make the binding checkable. Three
// things record them, and all three record the same five fields: a WorktreeCreate target when creation
// completes, a continuation from the released attempt's retained lease at prepare time, and a live-claim
// recovery from the checkout it rebinds. Each is a reserved path unique to one dispatch that a runtime had
// to already be standing in to report it, which is what makes an observed checkout evidence of identity.
//
// SQ-171: reading this as creation facts alone meant a continuation, and a recovered live claim, had no
// bindable checkout at all. The hook payload for a dispatched executor carries an `agent_id` and no agent
// name, and the agent-id route demanded exactly those creation facts to accept an observed checkout, so a
// continuation executor could claim and then never bind. An unbound identity holds no write lease
// anywhere, its own retained worktree included, and the only lever that refusal named — dispatch with
// recoveryEvidence — refuses a dispatch whose claim is still held. That left a live claimed executor able
// to neither write nor recover.
function boundIsolatedCheckoutFacts(state?: any) {
  if (!state || state.sharedTree !== false) return null;
  const source = String(state.worktreeBindingSource || '');
  if (source === 'worktree-create') return completedWorktreeCreationFacts(state);
  if (!['continuation', 'live-claim-recovery'].includes(source)) return null;
  if (!state.worktree || !state.worktreeGitDirectory || !state.worktreeCommonGitDirectory
    || !state.worktreeCheckoutInstance || !state.worktreeObservedRevision) return null;
  return {
    worktree: canonicalPath(state.worktree),
    gitDirectory: canonicalPath(state.worktreeGitDirectory),
    commonGitDirectory: canonicalPath(state.worktreeCommonGitDirectory),
    checkoutInstance: String(state.worktreeCheckoutInstance),
    revision: String(state.worktreeObservedRevision),
  };
}

function reportsRegisteredProjectCheckout(slug?: any, worktree?: any) {
  const projectPath = String(readMeta(slug)?.path || '').trim();
  const reportedWorktree = String(worktree || '').trim();
  return Boolean(projectPath && reportedWorktree && canonicalPath(projectPath) === canonicalPath(reportedWorktree));
}

// A continuation attempt that ended before any runtime bound it (expired before launch, or launched and then
// failed by session reconciliation without ever binding) never touched its retained worktree. Its terminal
// outcome is not a release, so without this the next dispatch found neither a WorktreeCreate binding to reclaim
// nor a released attempt to resume, and every later dispatch refused (SQ-165/SQ-167). The attempt inherits the
// continuation it was prepared from: the release it resumed is still the release of record, and the lease,
// registration, revision, and dirty/commit checks below re-validate that retained checkout from scratch.
function inheritedReleasedContinuation(state?: any) {
  if (!state?.terminalAt || state.sharedTree !== false || state.worktreeBindingSource !== 'continuation') return null;
  if (state.boundAt || state.agentId || state.claimedAt) return null;
  const continuation = state.continuation;
  if (!continuation || typeof continuation !== 'object' || !continuation.sourceWorktree || !continuation.lease) return null;
  if (!['dirty_worktree_resume', 'retained_worktree_resume'].includes(continuation.mode)) return null;
  return continuation;
}

function retainedWorktreeContinuationState(slug?: any, ticket?: any, state?: any) {
  const attempts = Array.isArray(state?.attempts) ? state.attempts : [];
  const inherited = inheritedReleasedContinuation(state);
  // The inherited release is the attempt the continuation resumed, not the unbound attempt that just ended.
  const inheritedAttempt = inherited
    ? attempts.slice().reverse().find((candidate?: any) => candidate?.terminalAt && candidate.terminalAt === inherited.releasedAt)
      || {
        release: inherited.releaseKind ? { kind: inherited.releaseKind } : null,
        ...(inherited.releaseKind === 'checkpoint' && inherited.commit ? { commit: inherited.commit } : {}),
      }
    : null;
  const attempt = inheritedAttempt || attempts[attempts.length - 1] || null;
  const checkpointCommit = String(attempt?.commit || '').trim();
  const checkpointedTerminalFailure = Boolean(state?.terminalAt && checkpointCommit && ['failed', 'died'].includes(state.outcome));
  if (!state || (!inherited && !checkpointedTerminalFailure && state.outcome !== 'released') || !state.terminalAt || state.sharedTree !== false) return null;
  // SQ-324. A cross-bound attempt releases with a lease pointing at a SIBLING's checkout, and the release
  // alone makes that lease look retained. Resuming it would put the retry in another ticket's tree, which is
  // worse than the refusal it replaces, and there is nothing of this ticket's to retain: no claim ever
  // succeeded under that lease. Reported as a fallback so the retry creates its own checkout and the record
  // says why the retained one was declined.
  const crossBound = crossBoundTerminalLease(ticket, state);
  if (crossBound) {
    return {
      fallback: continuationFallback('worktree_lease_cross_bound', crossBound.leased || state.worktree, {
        cause: `the claim refused this lease as ${crossBound.reason}${crossBound.observed ? `; its executor was running in ${crossBound.observed}` : ''}`,
      }),
    };
  }
  const releasedAt = inherited ? String(inherited.releasedAt || state.terminalAt) : state.terminalAt;
  const recordedWorktree = String(state.worktree || inherited?.sourceWorktree || '').trim();
  if (!recordedWorktree || !fs.existsSync(recordedWorktree)) {
    return { fallback: continuationFallback('released_worktree_missing', recordedWorktree) };
  }
  let worktree = recordedWorktree;
  try {
    const inheritedLease = inherited ? inherited.lease : null;
    const recordedGitDirectory = String(state.worktreeGitDirectory || inheritedLease?.boundGitDirectory || '').trim();
    const recordedCommonGitDirectory = String(state.worktreeCommonGitDirectory || inheritedLease?.boundCommonGitDirectory || '').trim();
    const recordedCheckoutInstance = String(state.worktreeCheckoutInstance || inheritedLease?.boundCheckoutInstance || '').trim();
    // An inherited continuation resumes at the revision its release recorded, not at whatever an unbound
    // attempt happened to observe when it ended.
    const recordedRevision = String(inheritedLease ? inheritedLease.boundRevision || '' : state.terminalWorktreeRevision || '').trim();
    const recordedBaseCommit = String(inherited ? inherited.baseCommit || inheritedLease?.dispatchBaseline || '' : state.baseCommit || '').trim();
    const recordedIdentity = inheritedLease?.identity?.status === 'bound' && inheritedLease.identity.agentId
      ? { status: 'bound' as const, agentId: String(inheritedLease.identity.agentId) }
      : state.agentId ? { status: 'bound' as const, agentId: String(state.agentId) } : { status: 'unknown' as const };
    const worktreeFacts = immutableWorktreeFacts(slug, recordedWorktree);
    if (!worktreeFacts || !recordedGitDirectory || !recordedCommonGitDirectory || !recordedCheckoutInstance || !recordedRevision) {
      return { fallback: continuationFallback('released_worktree_identity_unavailable', recordedWorktree) };
    }
    worktree = worktreeFacts.worktree;
    const observedRevision = worktreeFacts.revision;
    const leaseFacts = {
      repository: worktreeFacts.repository,
      gitDirectory: worktreeFacts.gitDirectory,
      commonGitDirectory: worktreeFacts.commonGitDirectory,
      dispatchRef: String(ticket?.ref || '') || null,
      dispatchBaseline: recordedBaseCommit || null,
      observedRevision,
      observedWorktree: worktree,
      boundRevision: recordedRevision,
      boundWorktree: recordedWorktree,
      boundGitDirectory: recordedGitDirectory,
      boundCommonGitDirectory: recordedCommonGitDirectory,
      boundCheckoutInstance: recordedCheckoutInstance,
      identity: recordedIdentity,
      phase: 'terminal' as const,
      locked: false,
      liveness: {
        status: 'terminal' as const,
        evidence: 'released at ' + releasedAt + (inherited ? `; unbound continuation attempt ${state.outcome} at ${state.terminalAt}` : ''),
      },
      provisioning: 'host' as const,
    };
    const lease = createWorktreeLease(leaseFacts);
    if (!isCanonicalRegisteredWorktree(lease, registeredWorktrees(worktreeFacts.repository))) {
      return { fallback: continuationFallback('released_worktree_is_not_registered', worktree) };
    }
    const resume = worktreeResumeDecision(lease);
    if (!resume.allowed) {
      return { fallback: continuationFallback('released_worktree_lease_refused', worktree, { cause: resume.reason }) };
    }
    const baseCommit = gitOutput(worktree, ['rev-parse', '--verify', recordedBaseCommit + '^{commit}']);
    const commits = gitOutput(worktree, ['rev-list', '--reverse', baseCommit + '..' + observedRevision, '--']).split(/\r?\n/).filter(Boolean);
    let sourceBranch = null;
    try { sourceBranch = gitOutput(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || null; } catch (_: any) {}
    if (gitOutput(worktree, ['status', '--porcelain'])) {
      if (!commits.length) {
        return {
          continuation: {
            mode: 'dirty_worktree_resume', ticketRef: ticket.ref, sourceWorktree: worktree, sourceBranch, baseCommit, commit: observedRevision,
            clean: false, releasedAt, releaseKind: inherited?.releaseKind || attempt?.release?.kind || 'release', lease: leaseFacts,
          },
        };
      }
      return { fallback: continuationFallback('released_worktree_is_dirty', worktree, { sourceBranch, commit: observedRevision, commits }) };
    }
    if (!checkpointCommit && !['handback', 'oracle'].includes(attempt?.release?.kind)) {
      return { fallback: continuationFallback('release_has_no_checkpoint_or_handback', worktree) };
    }
    if (checkpointCommit && checkpointCommit !== observedRevision) {
      return { fallback: continuationFallback('checkpoint_is_not_worktree_head', worktree) };
    }
    if (!commits.length) return { fallback: continuationFallback('released_worktree_has_no_committed_progress', worktree) };
    if (commits.length > 128) return { fallback: continuationFallback('released_worktree_commit_range_is_too_large', worktree) };
    return {
      continuation: {
        mode: 'retained_worktree_resume', ticketRef: ticket.ref, sourceWorktree: worktree, sourceBranch, baseCommit, commit: observedRevision, commits,
        clean: true, releasedAt, releaseKind: inherited?.releaseKind || attempt?.release?.kind || (checkpointCommit ? 'checkpoint' : 'handback'), lease: leaseFacts,
      },
    };
  } catch (error: any) {
    return { fallback: continuationFallback('released_worktree_git_state_is_unreadable', worktree, { cause: gitFailureEvidence(error) }) };
  }
}

function releaseFragmentOnlyCheckpoint(projectPath?: any, ticket?: any, checkpointCommit?: any, baseCommit?: any) {
  const repository = String(projectPath || '').trim();
  const commit = String(checkpointCommit || '').trim();
  const baseline = String(baseCommit || '').trim();
  const ticketRef = String(ticket?.ref || '').trim();
  if (!repository || !commit || !baseline || !ticketRef) return false;
  try {
    gitOutput(repository, ['merge-base', '--is-ancestor', baseline + '^{commit}', commit + '^{commit}']);
    const changedPaths = gitOutput(repository, ['diff', '--name-only', baseline + '^{commit}', commit + '^{commit}', '--'])
      .split(/\r?\n/)
      .map((changedPath: string) => changedPath.replace(/\\/g, '/').trim())
      .filter(Boolean);
    return changedPaths.length === 1 && changedPaths[0] === `.release/unreleased/${ticketRef}.md`;
  } catch (_: any) {
    return false;
  }
}

// SQ-324 (scope absorbed from SQ-357). Worktree recovery reads the retained checkout's HEAD and refuses the
// retry when it has moved off the dispatch base, because that commit is an unintegrated candidate. Under a
// crossed lease the checkout it reads belongs to a SIBLING, so the commit it protects is the sibling's and
// the ticket is left with no legal path at all: the recorded incident refused a plain retry over a foreign
// commit, refused recoveryEvidence and recoveryTaskId as "not an active attempt", and was only escaped with
// a replacement ticket. A recorded claim refusal is proof this attempt never claimed under that lease, so it
// never wrote in that checkout and has no candidate there to protect. The sibling's checkout is left exactly
// as it is: recovery already declined to remove it, and this only declines to refuse the retry over it.
function crossBoundTerminalLease(ticket?: any, state?: any) {
  if (!state?.claimWorktreeRefusal || state.sharedTree !== false || !state.terminalAt) return null;
  if (state.claimedAt || ticket?.claim?.by || state.worktreeOccupancyProvenAt) return null;
  const refusal = state.claimWorktreeRefusal;
  return { reason: String(refusal.reason || 'worktree_cross_bind'), leased: refusal.leased || null, observed: refusal.observed || null };
}

function unclaimedWorktreeRecoveryFacts(projectPath?: any, ticket?: any, state?: any) {
  const checkpointCommit = String(ticket?.checkpoint?.commit || ticket?.submission?.commit || '').trim();
  if (!checkpointCommit || !releaseFragmentOnlyCheckpoint(projectPath, ticket, checkpointCommit, state?.baseCommit)) {
    return { state, checkpointCommit: checkpointCommit || null };
  }
  const worktree = String(state?.worktree || '').trim();
  if (!worktree || !fs.existsSync(worktree)) return { state, checkpointCommit: null };
  try {
    const checkpointRevision = gitOutput(projectPath, ['rev-parse', '--verify', checkpointCommit + '^{commit}']);
    const worktreeRevision = gitOutput(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (checkpointRevision === worktreeRevision) {
      return { state: Object.assign({}, state, { baseCommit: checkpointRevision }), checkpointCommit: null };
    }
  } catch (_: any) {
  }
  return { state, checkpointCommit: null };
}

// SQ-268: `prepareDispatch` used to hold the board's machine-global SQLite write lock across its
// Git subprocesses and, for a filesystem-snapshot project, a recursive read of every file in the
// project, which made every dispatch on every project the hottest lock-holding path on the board
// (SQ-263). The plan now runs outside the lock and the lock is taken only to re-validate cheaply
// and store. Re-validation is a compare-and-set, never a repeat of the work: the plan is accepted
// only when both stamps below are identical to the ones sampled before it began. Anything else
// discards the plan and plans again, because a precompute that is simply trusted would trade a
// contention bug for a correctness bug.
const DISPATCH_PLAN_MAX_ATTEMPTS = 3;
// Distinguishable from every value a commit can return, and private, so no caller can forge it.
const STALE_DISPATCH_PLAN = Symbol('sidequest.staleDispatchPlan');

// The board rows a dispatch plan reads. Every one of them is addressable before the plan starts,
// so the stamp covers the whole window rather than only the part after the keys became known.
function dispatchPlanKeys(slug?: any, ticket?: any) {
  const ticketIds = [String(ticket?.id)];
  const reviewTargetId = ticket?.reviewTarget?.ticketId;
  if (reviewTargetId) ticketIds.push(String(reviewTargetId));
  return {
    slug: String(slug || ''),
    ticketIds,
    storyIds: ticket?.storyId ? [String(ticket.storyId)] : [],
  };
}

// Compare-and-set half one, and the half that restores what the write transaction used to give
// this function: board reads serialized with the write that depends on them. The stored payloads
// are compared as the bytes they are, so the comparison needs no canonical key ordering to be
// exact, and it stays cheap enough to belong in the lock -- three or four point reads on primary
// keys. The resident cache revalidates itself against PRAGMA data_version on every access, so
// these reads and the plan's cached reads cannot disagree about what is committed.
function dispatchPlanBoardStamp(keys: any) {
  const handle = database();
  const hash = crypto.createHash('sha256');
  for (const id of keys.ticketIds) {
    const row: any = db.selectRow(handle, 'SELECT data FROM tickets WHERE project = ? AND id = ?', [keys.slug, id]);
    hash.update(`ticket\u0000${id}\u0000${row ? String(row.data) : ''}\u0000`);
  }
  for (const id of keys.storyIds) {
    const row: any = db.selectRow(handle, 'SELECT data FROM stories WHERE project = ? AND id = ?', [keys.slug, id]);
    hash.update(`story\u0000${id}\u0000${row ? String(row.data) : ''}\u0000`);
  }
  const project: any = db.selectRow(handle, 'SELECT data FROM projects WHERE slug = ?', [keys.slug]);
  hash.update(`project\u0000${project ? String(project.data) : ''}\u0000`);
  return hash.digest('hex');
}

// Compare-and-set half two: the repository facts a dispatch RECORDS, stamped without spawning
// anything. HEAD and the ref it names cover commits, checkouts and branch moves; packed-refs and
// FETCH_HEAD cover ref packing and fetches; the root's identity covers a checkout that moved or
// was replaced. Between them they cover every Git value the stored row cites -- base commit,
// integration target, and whether the branch sits ahead of its upstream.
//
// Two things are deliberately absent, and both have to be, for opposite reasons.
//
// The `.git` directory mtime and the index are absent because the plan's own reads move them:
// `git status` takes `index.lock` to refresh the stat cache, and that bumps the directory mtime on
// every single dispatch (measured, not assumed). Stamping either makes every plan look stale,
// retry, and then refuse -- a self-inflicted outage rather than a safety check. A stamp that the
// work it guards invalidates is worse than no stamp at all.
//
// Working-tree file CONTENT is absent because reading it is the expensive thing being moved out of
// the lock, so a content recheck would restore the cost this change exists to remove. It is also
// not a guarantee being given up: the dirty baseline `git status` reports is a point-in-time sample
// that the write transaction never froze, because a database lock cannot freeze a filesystem. An
// edit landing a microsecond after `git status` returned was already outside the baseline, inside
// the transaction, before this change. So this stamp narrows a pre-existing window; it does not
// reopen a closed one.
function dispatchRepositoryStamp(projectPath?: any) {
  const root = String(projectPath || '').trim();
  if (!root) return 'no-project-path';
  const parts: string[] = [];
  const stampStat = (label: string, target: string) => {
    try {
      const stat: any = fs.lstatSync(target, { bigint: true });
      parts.push(`${label}=${stat.mtimeNs}:${stat.size}:${stat.ino}`);
    } catch (error: any) {
      parts.push(`${label}=${error?.code || 'unreadable'}`);
    }
  };
  const readSmall = (label: string, target: string) => {
    let value: string;
    try {
      value = fs.readFileSync(target, 'utf8').trim();
    } catch (error: any) {
      value = `<${error?.code || 'unreadable'}>`;
    }
    parts.push(`${label}=${value}`);
    return value;
  };
  // Identity, not mtime: a build writing into the checkout must not read as the repository moving.
  try {
    const stat: any = fs.lstatSync(root, { bigint: true });
    parts.push(`root=${stat.ino}:${stat.dev}:${stat.mode}`);
  } catch (error: any) {
    parts.push(`root=${error?.code || 'unreadable'}`);
  }
  // `.git` is a directory in the main checkout and a gitdir pointer file in a linked worktree.
  const dotGit = path.join(root, '.git');
  let gitDir = dotGit;
  try {
    if (fs.lstatSync(dotGit).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1]?.trim();
      if (pointer) gitDir = path.resolve(root, pointer);
    }
  } catch (error: any) {
    parts.push(`gitdir=${error?.code || 'absent'}`);
  }
  const head = readSmall('head', path.join(gitDir, 'HEAD'));
  const symbolic = /^ref:\s*(.+)$/.exec(head)?.[1]?.trim();
  // A ref name comes off disk, so refuse to follow one that climbs out of the Git directory.
  if (symbolic && !symbolic.split('/').includes('..')) {
    readSmall('ref', path.join(gitDir, symbolic));
  }
  // Stat rather than read: these two run to thousands of lines in a large repository, and only a
  // fetch or a repack writes them, so size and mtime carry the whole signal.
  stampStat('packedrefs', path.join(gitDir, 'packed-refs'));
  stampStat('fetchhead', path.join(gitDir, 'FETCH_HEAD'));
  return parts.join('\u0000');
}

// Names the stamped facts that moved, so a refusal reports what changed and not merely that
// something did. Labels only: the values are mtimes and object ids nobody reads in a message.
function stampDifference(before: string, after: string) {
  const stampLabel = (part: string) => part.slice(0, part.indexOf('='));
  const beforeParts = new Map(before.split('\u0000').map((part) => [stampLabel(part), part]));
  const changed: string[] = [];
  for (const part of after.split('\u0000')) {
    if (beforeParts.get(stampLabel(part)) !== part) changed.push(stampLabel(part));
  }
  return changed.length ? changed.join(', ') : 'nothing identifiable';
}

// Only a filesystem-snapshot project pays for a whole-tree digest, and only it needs the window:
// a Git project's dispatch baseline is a commit id that costs one `rev-parse`. Measuring costs
// exactly what the walk costs, so opening a window for anything else would be pure overhead.
function withPrecomputedProjectSnapshot<T>(slug: any, projectPath: any, operation: () => T): T {
  const root = String(projectPath || '').trim();
  if (!root || readMeta(slug)?.sourceRevisionAdapter !== FILESYSTEM_SNAPSHOT_SOURCE) return operation();
  return withPrecomputedFilesystemSnapshot(root, operation);
}

function prepareDispatch(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  if (!projectRoutingEnabled(slug)) throw new Error(routingDisabledMessage(idOrRef));
  // A fresh native Agent session resolves plugins from Claude Code's registry
  // independently of whatever MCP roster this conversation happens to have
  // loaded, so a claim-first spawn spec is worthless unless the target
  // project actually has a runnable, board-MCP-capable install (SQ-1017).
  const projectPath = readMeta(slug)?.path;
  const found = getTicket(slug, idOrRef);
  if (!found) throw new Error(`prepare dispatch: no ticket "${idOrRef}".`);
  const executorClaimRefusal = executorClaimDispatchRefusal(slug, opts.sessionId);
  if (executorClaimRefusal) throw new Error(executorClaimRefusal);
  const initialNoDeclaredFileScope = unscopedWriteCannotAutoApprove(found, {
    dispatchReadOnly,
    normalizeFiles,
    autoApproveScope: boardConfig(slug)?.autoApproveScope,
  });
  if (initialNoDeclaredFileScope && opts.allowUnscoped !== true) {
    throw new Error(unscopedWriteRefusal(found.ref));
  }
  const verifyError = dispatchVerifyCommandError(found, projectPath);
  if (verifyError) throw new Error(verifyError);
  // SQ-348: the stated reason this dispatch goes ahead of higher-priority ready work. It is recorded
  // on the dispatch row, and a recorded reason is what silences the priority notice for this attempt.
  const priorityOverride = String(opts.priorityOverride ?? '').trim();
  const installCheck = projectPath ? assertSidequestInstall(projectPath) : null;
  const preparedPluginInstall = installCheck?.installPath || null;
  const preparedPluginIdentity = installCheck?.identity || null;
  if (opts.recoveryEvidence) {
    const superseded = supersedeUnboundAttempt(slug, found.id, {
      evidence: opts.recoveryEvidence,
      taskId: opts.recoveryTaskId,
      source: opts.source || opts.transport || 'dispatch',
    });
    if (!superseded.ok) throw new Error(`prepare dispatch: ${superseded.message || `${found.ref} has no unbound dispatch attempt to supersede (${superseded.reason}).`}`);
  }
  // Registry install proves a future session; it does not prove THIS
  // invocation's session has the board MCP connected (SQ-1017 correction).
  // Only CLI transport needs to prove anything here — omitted/'mcp' callers
  // are trusted, matching every direct `prepareDispatch` caller that predates
  // this transport concept.
  assertDispatchTransport(opts.transport, { allowUnverifiedTransport: !!opts.allowUnverifiedTransport });
  const pythonIoEncoding = projectPath ? ensurePythonIoEncoding(projectPath) : { written: false };
  // Everything from here to the returned `commit` is the plan. It reads the board, spawns Git and,
  // for a filesystem-snapshot project, measures the project tree, all without holding the write
  // lock, and it mutates nothing outside its own clone of the ticket so a discarded plan leaves no
  // trace. Replanning is why the prior token file is removed in `commit` and not here: a plan that
  // is thrown away must not have deleted the token the live attempt is still using.
  // Set by the plan and cleaned up by the loop, because a plan the locked section rejects must not
  // leave its staged token on disk.
  let stagedToken: { publish: () => string; discard: () => void } | null = null;
  const planDispatch = () => {
    const t = getTicket(slug, found.id);
    if (!t) throw new Error(`prepare dispatch: no ticket "${idOrRef}".`);
    const current = dispatchState(t);
    // A pending submission is a terminal outcome parked for the publish transaction, so preparing over it
    // minted a second attempt that outranked the submitted one in pulse while the submission stayed valid
    // (SQ-2117). Anything reading current dispatch.agentId then reads an executor that never touched the
    // candidate. Rework is the path that dispatches again: it clears the submission first.
    if (pendingSubmission(t)) {
      const candidate = String(t.submission.commit || t.submission.sourceRevision?.value || '').trim();
      throw new Error(`prepare dispatch: ${t.ref} has a pending submission${candidate ? ` (${candidate})` : ''} waiting on integration, so it is parked for the publish transaction rather than for another executor. Integrate it (\`sidequest integrate ${t.ref} --by <who>\`), send it back for repair and dispatch the replacement (\`sidequest rework ${t.ref} --by ${t.submission.by || '<candidate-owner>'} --review <review-ticket-or-evidence> --reason "what needs repair"\`), or close it as abandoned (\`sidequest groom-close ${t.ref} --abandon-submission --reason "<evidence it never landed>"\`).`);
    }
    // awaiting_user (US-8): a parked ticket waits on a user answer. Dispatching it would race the
    // held executor, or start a released park before its decisions packet exists.
    // A ticket filed with needsInput (US-8 Q8) lands here too: its park carries origin "filing".
    if (t.status === 'awaiting-user') {
      const qids = (Array.isArray(t.park?.qids) ? t.park.qids : []).filter(Boolean);
      const filed = t.park?.origin === 'filing' ? ' was filed with needsInput and' : '';
      const named = qids.length ? ` (${qids.join(', ')})` : '';
      const answerFirst = qids.length ? `answer ${qids.join(', ')} first` : 'answer each open question first';
      throw new Error(`prepare dispatch: awaiting_user: ${t.ref}${filed} is parked (${t.park?.mode || 'released'}) on open questions to the user${named}, so it is not dispatchable. Ask the user, then ${answerFirst} (pulse({ref:"${t.ref}"}) shows it) with answer({ref:"${t.ref}", question:"<qid>", text:"..."}), or answer({ref:"${t.ref}", decline:true}) to let the executor ask at runtime; the last answer unparks it, and a released park then dispatches with the decisions packet.`);
    }
    if (current?.terminalAt && current.sharedTree === false && !current.claimedAt && !(t.claim && t.claim.by)) {
      const recoveryFacts = unclaimedWorktreeRecoveryFacts(projectPath, t, current);
      const recovery = reclaimUnclaimedDispatchWorktree(projectPath, recoveryFacts.state, {
        checkpointCommit: recoveryFacts.checkpointCommit,
      });
      if (recovery && recovery.reclaimed === false && recovery.discardable !== true) {
        const retainedContinuation = retainedWorktreeContinuationState(slug, t, current);
        const crossBound = crossBoundTerminalLease(t, current);
        if (!retainedContinuation?.continuation && !crossBound) {
          const checkpointCommit = String(t.checkpoint?.commit || '').trim();
          const checkpointRecovery = checkpointCommit
            ? ` Restore ${current.worktree} to checkpoint ${checkpointCommit}, then dispatch again; the board will resume that retained checkout without creating another.`
            : '';
          const resumeRefusal = retainedContinuation?.fallback?.reason
            ? ` The retained checkout cannot resume: ${retainedContinuation.fallback.reason}${retainedContinuation.fallback.cause ? ` (${typeof retainedContinuation.fallback.cause === 'string' ? retainedContinuation.fallback.cause : JSON.stringify(retainedContinuation.fallback.cause)})` : ''}.`
            : '';
          throw new Error(`prepare dispatch: ${t.ref} cannot retry because ${recovery.message || `immutable recovery fact ${recovery.reason || 'is unreadable'}`}${resumeRefusal}${checkpointRecovery}`);
        }
      }
    }
    // SQ-255. `dispatchNonce` is the one field both liveness gates read. The token file IS the claim
    // credential, so a launched row whose token is gone has no runtime that can ever claim it and is not
    // live. Omitting it here let this gate and the recovery gate (`evidenceRetirableAttempt`, which has
    // always required the nonce) disagree about the same row: dispatch refused it as a live attempt and
    // sent the orchestrator to `--recovery-evidence`, while this refusal's own tail and that route both
    // answered "not an active attempt". Two refusals, no third route, and the ticket was unreachable.
    const activeRuntimeAttempt = current && !current.terminalAt && !(t.claim && t.claim.by)
      && Boolean(t.dispatchNonce)
      && Boolean(current.launchedAt || current.boundAt);
    if (activeRuntimeAttempt) {
      const evidenceCall = `so the orchestrator can supersede it in one call: \`sidequest dispatch ${t.ref} --recovery-evidence "<observed failed-claim evidence>"\`.`;
      // SQ-302. A host task-failure notification is terminal proof the hook cannot supply, because an agent
      // killed before its first turn never reaches SubagentStop. Name that route here: this refusal is what
      // the orchestrator reads while the dispatch is stranded, and omitting it cost a full backstop of waiting.
      const taskIdCall = ` If the host already reported that task failed, retire it now with the failed task id: \`sidequest dispatch ${t.ref} --recovery-evidence "<host task-failure error>" --recovery-task-id ${current?.agentId || current?.agentName || '<failed task id>'}\` (MCP \`recoveryTaskId\`).`;
      let recovery = ` Wait for that executor's terminal hook, then dispatch once from the returned todo state; do not mint a replacement token while it is still winding down. It is ${evidenceSupersessionBlocker(t, current)}.`;
      if (supersedableUnboundAttempt(t, current)) recovery = ` It is unbound and unclaimed, ${evidenceCall}`;
      else if (strandedBoundAttempt(t, current)) recovery = ` It bound a runtime and never claimed, and a claim is a bound runtime's first action, so that runtime is gone: ${evidenceCall}`;
      else if (hostTaskFailureRetirableAttempt(t, current, current?.agentId) || hostTaskFailureRetirableAttempt(t, current, current?.agentName)) recovery += taskIdCall;
      throw new Error(`prepare dispatch: ${t.ref} already has a live dispatch attempt (${pulseDispatchState(current)}).${recovery}`);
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
    if (current && current.recovery && current.outcome === 'prepared' && t.dispatchNonce && canonicalPreparedDispatchExecutor(t)) {
      if (opts.sessionId) current.sessionId = String(opts.sessionId);
      // A record prepared before launch naming existed still has to hand back a
      // usable name, and reusing it must not renumber the sequence.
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
            recovery: current.recovery,
          };
        },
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
        effort: replacement.effort,
      });
    }
    const now = new Date().toISOString();
    const backend = availableRoute(t.model);
    if (backend && backend.backend === 'claude' && (t.effort == null || String(t.effort).trim() === '')) {
      t.effort = 'low';
      t.exec = execProjection(resolveExec(t.model, t.effort));
    }
    const refusal = dispatchRouteRefusal({ model: t.model, effort: t.effort });
    if (refusal) throw new Error(refusal);
    const preparedExec = resolveExec(t.model, t.effort);
    if (!preparedExec) throw new Error(`prepare dispatch: ${t.ref} has no executable route.`);
    const noDeclaredFileScope = unscopedWriteCannotAutoApprove(t, {
      dispatchReadOnly,
      normalizeFiles,
      autoApproveScope: boardConfig(slug)?.autoApproveScope,
    });
    if (noDeclaredFileScope && opts.allowUnscoped !== true) {
      throw new Error(unscopedWriteRefusal(t.ref));
    }
    // A substitution has to name ITSELF AND its cause. resolveCategoryRoute records why
    // each rejected candidate was unusable in `warnings`, but prepareDispatch was the end
    // of the line for those strings: only `fallbackReason` reaches the dispatch result, so
    // the orchestrator saw a different model with no statement of what was wrong with the
    // configured one, which reads as the route itself having changed (SQ-316).
    const substituted = !current?.recovery && resolvedPolicy?.fallbackReason || null;
    const substitutionCause = substituted && Array.isArray(resolvedPolicy?.warnings)
      ? resolvedPolicy.warnings.map((warning: any) => String(warning || '').trim()).filter(Boolean)
      : [];
    const fallbackReason = substituted ? [substituted, ...substitutionCause].join(' ') : null;
    const recovery = current && current.recovery && activeDispatchRoute(t) ? current.recovery : null;
    const attempts = current && Array.isArray(current.attempts) ? current.attempts.slice() : [];
    const supersededTokens = current && Array.isArray(current.supersededTokens) ? current.supersededTokens.slice() : [];
    if (current && !current.terminalAt && t.dispatchNonce) {
      if (current.outcome === 'prepared' && current.sharedTree === false) {
        reclaimUnclaimedDispatchWorktree(projectPath, current);
      }
      supersededTokens.push({
        digest: dispatchTokenDigest(t.dispatchNonce),
        tokenPrefix: dispatchTokenPrefix(t.dispatchNonce),
        at: now,
      });
    }
    const priorTokenFile = dispatchTokenFile(t);
    // A released dispatch hands its binding to the next attempt so a
    // continuation keeps the same worktree scope. An EMPTY released binding
    // must not be inherited: it pinned the first attempt's missing scope onto
    // every re-dispatch, so the ticket's files were never re-read and editing
    // them changed nothing. A STALE one has the same disease: files expanded
    // between a handback and the re-dispatch must reach the new binding, so the
    // carryover unions with the current effective scope instead of replacing it
    // (the-bot-resurrection SQ-825: a path granted after a handback never
    // entered the redispatch binding and had to ship as an out-of-band commit).
    // An unbound continuation attempt carried its release's binding forward, so it hands that binding on too.
    const releasedBinding = (current?.outcome === 'released' || inheritedReleasedContinuation(current))
      && Array.isArray(current.declaredFiles) && current.declaredFiles.length
      ? current.declaredFiles.slice()
      : null;
    const effectiveFiles = releasedBinding
      ? Array.from(new Set([...releasedBinding, ...effectiveScope(slug, t)]))
      : effectiveScope(slug, t);
    const readonly = dispatchReadOnly(t);
    const requestedSharedTree = opts.sharedTree === true
      || (!Object.hasOwn(opts, 'sharedTree') && Boolean(current?.sharedTree));
    const explicitIsolation = Object.hasOwn(opts, 'sharedTree') && opts.sharedTree === false;
    const worktreeIsolation = normalizeWorktreeIsolation(readMeta(slug)?.worktreeIsolation);
    const reviewTargetState = reviewDispatchTarget(slug, t);
    if (reviewTargetState && opts.sharedTree === true) {
      throw new Error(`prepare dispatch: ${t.ref} reviews candidate ${reviewTargetState.candidate.value} and requires an isolated immutable checkout.`);
    }
    let sharedTree = reviewTargetState ? false : (worktreeIsolation ? requestedSharedTree : true);
    const nonRepoOutput = nonRepoExternalOutput(t, effectiveFiles);
    const worktreeWarning = !worktreeIsolation && explicitIsolation
      ? `Board worktree isolation is disabled; explicit sharedTree:false was overridden. Spawning in shared tree. ${sharedTreeExecutionGuidance(readonly)}`
      : (!sharedTree && (readonly || effectiveFiles.length) ? worktreeIsolationWarning(slug, readonly) : null);
    if (reviewTargetState && worktreeWarning) {
      throw new Error(`prepare dispatch: ${t.ref} cannot pin the immutable candidate checkout. ${worktreeWarning}`);
    }
    if (worktreeWarning) sharedTree = true;
    if (t.workingTreeDelivery === true && !sharedTree) {
      throw new Error(`prepare dispatch: ${t.ref} declares a working-tree deliverable and must run in the shared checkout. Re-dispatch with sharedTree:true.`);
    }
    // SQ-286. A ticket that names its base (an open pull request branch, say) must get a worktree that
    // starts there. A review's base is its candidate, which already pins the checkout, so the candidate
    // wins. Anything that cannot start from the named commit is refused rather than quietly handed the
    // integration target.
    const namedBaseRef = reviewTargetState ? null : normalizeTicketBaseRef(t.baseRef);
    if (namedBaseRef && (sharedTree || nonRepoOutput)) {
      throw new Error(`prepare dispatch: ${t.ref} names base ref "${namedBaseRef}", and only an isolated worktree can start from a named base; `
        + `this dispatch would run ${nonRepoOutput ? 'without a repository checkout' : 'in the shared checkout, which holds whatever is checked out there'}. `
        + 'Re-dispatch with sharedTree:false on a board with worktree isolation enabled, or clear the ticket\'s baseRef.');
    }
    const namedBaseCommit = namedBaseRef ? resolveTicketBaseRef(String(projectPath || ''), t.ref, namedBaseRef) : null;
    // SQ-454: a named checkout replaces the server's cwd as the runtime shared-tree admission checks.
    const namedCheckout = opts.worktree != null && String(opts.worktree).trim()
      ? namedDispatchCheckout(t, projectPath, opts.worktree, sharedTree)
      : null;
    const runtimeRefusal = sharedTree ? sharedTreeRuntimeRefusal(t, projectPath, namedCheckout || opts.runtimeCwd, Boolean(worktreeIsolation)) : null;
    if (runtimeRefusal) throw new Error(runtimeRefusal);
    t.dispatchNonce = mintDispatchToken();
    const category = getCategory(ticketCategory(t), { project: slug });
    const artifactRoot = sharedTree && effectiveFiles.length === 1 && sharedTreeArtifactRequested(t)
      ? categoryArtifactRoot(category, effectiveFiles[0])
      : null;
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
    const configuredIntegrationMode = String(readMeta(slug)?.integrationMode || 'auto').trim().toLowerCase();
    const configuredWorktreeBase = boardConfig(slug)?.worktreeBase || 'auto';
    const explicitIntegrationTarget = opts.integrationBranch != null || opts.integrationMode != null;
    // An isolated checkout must begin at the configured integration authority
    // regardless of whether its executor can write. Read-only fact-checking
    // against the host checkout silently uses that checkout's current HEAD.
    const isolatedRepositoryDispatch = !sharedTree && !nonRepoOutput;
    const remoteIntegrationTarget = () => {
      try {
        return integrationTarget(slug, { mode: 'remote' });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message} The configured worktreeBase is "${configuredWorktreeBase}"; use --worktree-base local-main to dispatch from the local integration branch.`);
      }
    };
    const automaticWorktreeBase = isolatedRepositoryDispatch && !explicitIntegrationTarget && configuredIntegrationMode === 'auto'
      ? configuredWorktreeBase === 'local-main'
        ? integrationTarget(slug, { mode: 'local' })
        : configuredWorktreeBase === 'origin-main'
          ? hasOriginRemote(readMeta(slug)?.path || '')
            ? remoteIntegrationTarget()
            : null
          : (() => {
            const projectPath = readMeta(slug)?.path || '';
            if (!hasOriginRemote(projectPath)) return null;
            let localTarget;
            try {
              localTarget = integrationTarget(slug, { mode: 'local' });
            } catch (_: unknown) {
              return remoteIntegrationTarget();
            }
            return localAheadOfUpstreamWarning(projectPath, localTarget.branch)
              ? localTarget
              : remoteIntegrationTarget();
          })()
      : null;
    const useIntegrationTarget = explicitIntegrationTarget
      || (isolatedRepositoryDispatch && configuredIntegrationMode !== 'auto')
      || Boolean(automaticWorktreeBase);
    const integrationTargetState = explicitIntegrationTarget
      ? integrationTarget(slug, {
        ...(opts.integrationBranch != null ? { branch: opts.integrationBranch } : {}),
        ...(opts.integrationMode != null ? { mode: opts.integrationMode } : {}),
      })
      : automaticWorktreeBase || (useIntegrationTarget ? integrationTarget(slug) : null);
    const localAheadWarning = !sharedTree && integrationTargetState
      ? localAheadOfUpstreamWarning(
        readMeta(slug)?.path || '',
        integrationTargetState.branch,
        integrationTargetState.mode === 'local' ? `local ${integrationTargetState.branch}` : integrationTargetState.upstream,
      )
      : null;
    delete t.storyContractDrift;
    const verificationRequirement = preparedVerificationRequirement(t, String(readMeta(slug)?.path || ''));
    const derivedVerification = verificationDerivation(t, verificationRequirement);
    const evidenceDirectory = ticketEvidenceDirectory(slug, t.ref, projectPath);
    // Out of the lock because an empty directory is neither a token nor a dispatch row: one left
    // behind by a plan that was replanned or refused is inert, and the next attempt reuses it.
    fs.mkdirSync(evidenceDirectory, { recursive: true, mode: 0o700 });
    const baseCommit = reviewTargetState?.candidate.source === 'git'
      ? reviewTargetState.candidate.value
      : namedBaseCommit
        ? namedBaseCommit
      : integrationTargetState
        ? integrationTargetCommit(readMeta(slug)?.path || '', integrationTargetState)
        : commitScope.headCommit(readMeta(slug)?.path || '');
    // The lock covers exactly what follows. `dispatchBaselineForProject` is inside it because for a
    // filesystem-snapshot project it PERSISTS the snapshot it measures, and that row has to commit
    // with the dispatch row that cites it; the measurement itself already happened in the window
    // this plan runs under, so the call is a map lookup here rather than a walk of the tree.
    //
    // Staged last, so no refusal above this point can leave a staging file behind.
    const plannedTokenFile = newDispatchTokenFile();
    // The commit closes over its OWN plan's handle, so a replanned attempt can never publish the
    // token a discarded attempt staged. The shared variable is for cleanup alone.
    const planStagedToken = stageDispatchToken(plannedTokenFile, t.dispatchNonce);
    stagedToken = planStagedToken;
    return {
      commit: () => {
        const dispatchBaseline = dispatchBaselineForProject(slug, t, now, baseCommit, nonRepoOutput);
        t.dispatch = {
          lifecycleAttempt: prepareAttempt(
            dispatchBaseline,
            Object.freeze({ actor: dispatchPreparationAttribution(opts), operation: 'prepare', sessionId: opts.sessionId ? String(opts.sessionId) : null }),
            preparedPluginInstall && preparedPluginIdentity
              ? Object.freeze({ pluginInstall: preparedPluginInstall, identity: preparedPluginIdentity })
              : undefined,
            verificationRequirement,
          ),
          verificationRequirement,
          ...(derivedVerification ? { verificationDerivation: derivedVerification } : {}),
          evidenceDirectory,
          sessionId: opts.sessionId ? String(opts.sessionId) : null,
          preparedBy: dispatchPreparationAttribution(opts),
          ...(preparedPluginInstall && preparedPluginIdentity ? { preparedCompatibility: { pluginInstall: preparedPluginInstall, identity: preparedPluginIdentity } } : {}),
          sharedTree,
          ...(namedCheckout ? { spawnCheckout: namedCheckout } : {}),
          ...(worktreeWarning ? { worktreeWarning } : {}),
          ...(pythonIoEncoding.written ? { pythonIoEncoding } : {}),
          ...(opts.dispatchSkew ? { dispatchSkew: opts.dispatchSkew } : {}),
          ...(priorityOverride ? { priorityOverride: { reason: priorityOverride, at: now } } : {}),
          declaredFiles,
          ...(!sharedTree && releasedContinuation?.continuation ? {
            continuation: releasedContinuation.continuation,
            worktree: releasedContinuation.continuation.sourceWorktree,
            worktreeGitDirectory: releasedContinuation.continuation.lease.boundGitDirectory,
            worktreeCommonGitDirectory: releasedContinuation.continuation.lease.boundCommonGitDirectory,
            worktreeCheckoutInstance: releasedContinuation.continuation.lease.boundCheckoutInstance,
            worktreeObservedRevision: releasedContinuation.continuation.lease.boundRevision,
            worktreeBindingSource: 'continuation',
          } : {}),
          ...(releasedContinuation?.fallback ? { continuationFallback: releasedContinuation.fallback } : {}),
          ...(sharedTree && releasedContinuation?.continuation
            ? { continuationFallback: continuationFallback('continuation_checkpoint_requires_isolated_worktree', releasedContinuation.continuation.sourceWorktree) }
            : {}),
          // Record the integration target commit so an isolated executor can bring
          // its harness-created worktree forward before changing it.
          baseCommit,
          ...(namedBaseRef && namedBaseCommit ? { baseRef: { ref: namedBaseRef, commit: namedBaseCommit } } : {}),
          ...(reviewTargetState ? { reviewTarget: t.reviewTarget } : {}),
          ...(integrationTargetState ? { integrationTarget: integrationTargetState } : {}),
          ...(localAheadWarning ? { localAheadWarning } : {}),
          readonly,
          ...(noDeclaredFileScope ? {
            unscopedOverride: {
              at: now,
              source: opts.source || opts.transport || 'store',
            },
          } : {}),
          ...(nonRepoOutput ? { nonRepoOutput: true } : {}),
          artifactMode,
          artifactRoot,
          artifactScope,
          ...(artifactMode ? { artifactDirtyBaseline } : {}),
          ...(dirtyBaselineCapture?.warning ? { dirtyBaselineWarning: dirtyBaselineCapture.warning } : {}),
          ...(workingTreeDelivery ? { workingTreeDelivery: true, workingTreeDirtyBaseline } : {}),
          ...(sharedTree ? { dirtyBaseline: artifactDirtyBaseline || dirtyBaselineCapture?.baseline || null } : {}),
          tokenPrefix: dispatchTokenPrefix(t.dispatchNonce),
          tokenFile: plannedTokenFile,
          executor: t.dispatchExecutor,
          description: spawnDescription(t, preparedExec),
          launchSeq,
          launchName: dispatchLaunchName(t.ref, t.title, preparedExec, t.effort, launchSeq),
          route: dispatchRouteState(t.model, t.effort, preparedExec),
          ...(repeatFailure ? {
            repeatFailureOverride: {
              at: now,
              source: opts.source || opts.transport || 'store',
              priorAttempts: recentNoCommitAttempts(current).length,
            },
          } : {}),
          ...(unboundAttemptsSkipped ? { unboundAttemptsSkipped: true } : {}),
          ...(fallbackReason ? { fallbackReason } : {}),
          storyContract: contract,
          storyLogRevision,
          ...(contractDrift ? { storyContractDrift: Object.assign({}, contractDrift, { rebasedAt: now }) } : {}),
          preparedAt: now,
          launchedAt: null,
          boundAt: null,
          claimedAt: null,
          terminalAt: null,
          outcome: 'prepared',
          ...(attempts.length ? { attempts } : {}),
          ...(supersededTokens.length ? { supersededTokens: supersededTokens.slice(-8) } : {}),
          ...(recovery ? { recovery } : {}),
        };
        t.lifecycleAttempt = t.dispatch.lifecycleAttempt;
        // Token, evidence directory and ticket row still commit together, so there is no window where a
        // token outlives the dispatch row that authorizes it or a stored row names a token nobody wrote.
        if (priorTokenFile) {
          try { fs.unlinkSync(priorTokenFile); } catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
        }
        planStagedToken.publish();
        stampDispatchEvent(t, 'dispatch', now);
        putTicket(slug, t);
        const warnings = [
          localAheadWarning?.message,
          dirtyBaselineCapture?.warning,
          verificationDerivationWarning(t.ref, derivedVerification),
        ].filter(Boolean);
        return { ok: true, ticket: t, token: t.dispatchNonce, recovery, ...(warnings.length ? { warnings } : {}) };
      },
    };
  };
  // SQ-273: the ticket's FILE lock is held across the whole plan-then-commit sequence, and the
  // machine-global transaction is entered only for the short recheck-and-store inside it. That is
  // the lock order every ticket writer follows (file lock first, transaction second; see
  // store/locks.ts). It restores the same-ticket serialisation SQ-268 had to give up while the two
  // locks were welded together: a second prepare of this ticket now waits here instead of planning
  // in parallel and running the worktree reclaim a second time, then plans against whatever the
  // first one stored. The board and repository stamps stay exactly as strict as before. The file
  // lock only excludes this ticket's other prepares; it does nothing about other writers to the
  // rows the plan read, other tickets' rows, or the repository moving underneath, and the stamps
  // are what catch those.
  //
  // Nothing in the plan may take a ticket file lock: a second acquisition of this one would wait out
  // the full lock timeout against itself. The plan reads the board and Git and writes nothing.
  const prepared = withTicketFileLock(slug, found.id, () => {
    for (let attempt = 1; ; attempt += 1) {
      // Sampled before the plan reads anything, so a change anywhere between the plan's first read
      // and the store is caught, not only one that lands after the expensive work finished. Both the
      // keys and the stamps are taken again per attempt, so a replan addresses current rows.
      const planKeys = dispatchPlanKeys(slug, getTicket(slug, found.id) || found);
      const boardStamp = dispatchPlanBoardStamp(planKeys);
      const repositoryStamp = dispatchRepositoryStamp(projectPath);
      let staleReason: string | null = null;
      stagedToken = null;
      const committed = withPrecomputedProjectSnapshot(slug, projectPath, () => {
        dispatchPlanObserver?.({ phase: 'plan', slug, id: found.id, ref: found.ref, attempt });
        const planned = planDispatch();
        // Unconditional, and safe after a publish because the rename already moved the file away.
        // It also covers the commit refusing or throwing, where nothing was published.
        try {
          return transaction(() => {
            const boardNow = dispatchPlanBoardStamp(planKeys);
            if (boardNow !== boardStamp) {
              staleReason = 'the board rows it read were rewritten';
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
        dispatchPlanObserver?.({ phase: 'stored', slug, id: found.id, ref: found.ref, attempt });
        return committed;
      }
      if (attempt >= DISPATCH_PLAN_MAX_ATTEMPTS) {
        throw new Error(`prepare dispatch: ${found.ref} was planned ${DISPATCH_PLAN_MAX_ATTEMPTS} times and each plan went stale before it could be stored, the last because ${staleReason}. Nothing was written. Let the concurrent work settle, then dispatch again.`);
      }
    }
  });
  return prepared;
}

// Test seam, not configuration: called with phase 'plan' at the start of every dispatch plan and
// with phase 'stored' once the plan is stored, both inside the ticket file lock. A test uses it to
// count plans, and to hold one plan open while a second prepare of the same ticket races it from
// another process, which is how "two concurrent prepares produce exactly one plan" is proven.
let dispatchPlanObserver: ((event: any) => void) | null = null;
function setDispatchPlanObserver(observer?: any) {
  const previous = dispatchPlanObserver;
  dispatchPlanObserver = typeof observer === 'function' ? observer : null;
  return previous;
}

function readDispatchBriefing(slug?: any, idOrRef?: any, token?: any, tokenFile?: any) {
  const ticket = getTicket(slug, idOrRef);
  if (!ticket) return { ok: false, reason: 'not_found' };
  const state = dispatchState(ticket);
  if (!state || !ticket.dispatchNonce) {
    return {
      ok: false,
      reason: 'no_dispatch',
      message: `${ticket.ref} has no prepared dispatch, so there is no briefing to redeem. A fresh dispatch of ${ticket.ref} is needed.`,
    };
  }
  if (state.terminalAt) return { ok: false, reason: 'stale' };
  // SQ-455: keep the token-file read outcome instead of collapsing it to null, so the refusal can
  // say which of missing, unreadable, empty, malformed, or a valid-but-mismatched nonce it was.
  const outcome = token == null || token === ''
    ? readDispatchTokenFile(tokenFile)
    : { status: 'ok', file: null, token };
  if (outcome.status !== 'ok') return briefingTokenRefusal(ticket, state, outcome);
  const receivedToken = outcome.token;
  if (!dispatchTokenMatches(ticket.dispatchNonce, receivedToken)) {
    return briefingTokenRefusal(ticket, state, { status: 'mismatch', file: outcome.file });
  }
  // The renderer still validates the resolved credential. Returning only the
  // ticket made every token-file briefing fail after authentication (SQ-1866).
  return { ok: true, ticket, token: receivedToken };
}

function recoverLiveClaimDispatch(slug?: any, idOrRef?: any, opts?: any) {
  const by = String(opts?.by || '').trim();
  const executor = String(opts?.executor || '').trim();
  const worktree = String(opts?.worktree || '').trim();
  const evidence = String(opts?.recoveryEvidence || '').trim();
  const sessionId = String(opts?.sessionId || '').trim();
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  if (!by || !executor || !worktree || !evidence || !sessionId) {
    return { ok: false, reason: 'missing_recovery_facts', message: 'Live-claim recovery requires claimHolder, executor, worktree, recoveryEvidence, and a connected session.' };
  }
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    const state = dispatchState(ticket);
    if (!ticket?.claim?.by || ticket.claim.by !== by) {
      return { ok: false, reason: 'not_claim_holder', ticket, message: `${ticket?.ref || idOrRef} is not live-claimed by ${by}.` };
    }
    if (!state || state.terminalAt || state.sharedTree !== false || state.outcome !== 'claimed') {
      return { ok: false, reason: 'dispatch_unavailable', ticket, message: `${ticket.ref} does not have a live isolated claimed dispatch to recover.` };
    }
    if (state.executor !== executor || ticket.claim.runtime?.executor && ticket.claim.runtime.executor !== executor) {
      return { ok: false, reason: 'executor_mismatch', ticket, message: `${ticket.ref} requires executor ${state.executor || '(unavailable)'}, not ${executor}.` };
    }
    const facts = immutableWorktreeFacts(slug, worktree);
    if (!facts) {
      return { ok: false, reason: 'invalid_worktree', ticket, message: `${ticket.ref} recovery requires a linked worktree from this board project.` };
    }
    if (state.worktree && canonicalPath(state.worktree) !== facts.worktree) {
      return { ok: false, reason: 'worktree_mismatch', ticket, message: `${ticket.ref} is bound to a different worktree and cannot be rebound.` };
    }
    const now = new Date().toISOString();
    state.sessionId = sessionId;
    state.agentId = null;
    state.worktree = facts.worktree;
    state.worktreeGitDirectory = facts.gitDirectory;
    state.worktreeCommonGitDirectory = facts.commonGitDirectory;
    state.worktreeCheckoutInstance = facts.checkoutInstance;
    state.worktreeObservedRevision = facts.revision;
    state.worktreeBindingSource = 'live-claim-recovery';
    state.worktreeBoundAt = now;
    state.resumedAt = now;
    state.liveClaimRecovery = { at: now, by, executor, evidence };
    ticket.dispatchNonce = mintDispatchToken();
    state.tokenPrefix = dispatchTokenPrefix(ticket.dispatchNonce);
    writeDispatchTokenFile(ticket);
    syncClaimRuntimeIdentity(ticket, state);
    stampDispatchEvent(ticket, 'live-claim-recovery', now);
    putTicket(slug, ticket);
    return {
      ok: true,
      ticket,
      token: ticket.dispatchNonce,
      recovery: { kind: 'live_claim_resume', at: now, worktree: facts.worktree },
    };
  });
}

function recordDispatchLaunch(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t || !t.dispatchNonce || !dispatchTokenMatches(t.dispatchNonce, dispatchTokenForRequest(opts.token, opts.tokenFile)) || opts.executor !== canonicalPreparedDispatchExecutor(t)) {
      return { ok: false, reason: 'not_prepared' };
    }
    const state = dispatchState(t);
    if (!state) return { ok: false, reason: 'missing_state' };
    if (state.preparedCompatibility?.pluginInstall) {
      const currentInstall = checkSidequestInstall(readMeta(slug)?.path || '');
      if (preparedCompatibilityHasProvenMismatch(state, currentInstall)) {
        const retired = retirePreparedCompatibilityStaleAttempt(slug, t, 'tokened-launch-refusal');
        return {
          ok: false,
          reason: 'prepared_compatibility_stale',
          ticket: retired,
          message: `${t.ref}'s prepared dispatch was retired because its Sidequest install snapshot is stale. Stop this launch; the orchestrator can dispatch a fresh token.`,
        };
      }
    }
    const now = new Date().toISOString();
    state.sessionId = opts.sessionId ? String(opts.sessionId) : state.sessionId || null;
    state.agentName = opts.agentName ? String(opts.agentName) : state.agentName || null;
    state.launchedAt = state.launchedAt || now;
    state.outcome = 'launched';
    const lifecycle = t.lifecycleAttempt || state.lifecycleAttempt;
    const launchedAttempt = lifecycle?.state === 'prepared' ? transitionAttempt(lifecycle, 'launch') : lifecycle;
    if (launchedAttempt) {
      if (attemptDiagnostic(launchedAttempt)) return { ok: false, reason: 'invalid_lifecycle' };
      t.lifecycleAttempt = launchedAttempt;
      state.lifecycleAttempt = launchedAttempt;
    }
    stampDispatchEvent(t, opts.source || 'dispatch', now);
    putTicket(slug, t);
    return { ok: true, ticket: t };
  });
}

function terminalRuntimeMatches(state?: any, claim?: any, opts?: any) {
  const sessionId = String(opts?.sessionId || '').trim();
  const executor = String(opts?.executor || '').trim();
  const taskName = String(opts?.taskName || '').trim();
  if (!sessionId || !executor || !taskName) return false;
  if (state?.sessionId !== sessionId || state?.executor !== executor || state?.agentName !== taskName) return false;
  const runtime = claim?.runtime;
  if (runtime && (runtime.sessionId !== sessionId || runtime.executor !== executor || runtime.agentName !== taskName)) return false;
  const agentId = String(opts?.agentId || '').trim();
  const agentName = String(opts?.agentName || '').trim();
  if (agentId && state.agentId && state.agentId !== agentId) return false;
  if (agentName && state.agentName && state.agentName !== agentName) return false;
  return true;
}

function claimSnapshot(claim?: any) {
  if (!claim?.by || !claim?.at) return null;
  return { by: claim.by, at: claim.at };
}

function recordDispatchAgentFailure(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const failureShape = terminalAgentFailure(opts.error);
  if (!failureShape) return { ok: false, reason: 'unrecognized_failure' };
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  const recorded = withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t || !t.dispatchNonce || !dispatchTokenMatches(t.dispatchNonce, dispatchTokenForRequest(opts.token, opts.tokenFile)) || opts.executor !== canonicalPreparedDispatchExecutor(t)) {
      return { ok: false, reason: 'not_prepared' };
    }
    const state = dispatchState(t);
    if (!state || !['launched', 'claimed'].includes(state.outcome) || state.terminalAt) {
      return { ok: false, reason: 'not_launched' };
    }
    if (!terminalRuntimeMatches(state, t.claim, opts)) return { ok: false, reason: 'runtime_mismatch', ticket: t };
    const now = new Date().toISOString();
    const claim = claimSnapshot(t.claim);
    setDispatchTerminal(t, claim ? 'died' : 'failed', opts.source || 'agent-terminal-failure', {
      slug,
      error: opts.error,
      failureShape,
    });
    if (!claim) {
      t.dispatchNonce = null;
      t.dispatchExecutor = null;
    }
    stampDispatchEvent(t, opts.source || 'agent-terminal-failure', now);
    putTicket(slug, t);
    return { ok: true, ticket: t, claim, dispatchBindingCleared: !claim };
  });
  if (!recorded?.ok || !recorded.claim || typeof releaseTerminalClaim !== 'function') return recorded;
  const released = releaseTerminalClaim(slug, found.id, recorded.claim, opts.source || 'agent-terminal-failure');
  return Object.assign({}, recorded, { claimReleased: Boolean(released?.ok), ticket: released?.ticket || recorded.ticket });
}

function recoverDispatchQuotaFailure(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const failure = claudeQuotaFailure(opts.error);
  if (!failure) return { ok: false, reason: 'unrecognized_failure' };
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t || !t.dispatchNonce || !dispatchTokenMatches(t.dispatchNonce, dispatchTokenForRequest(opts.token, opts.tokenFile)) || opts.executor !== canonicalPreparedDispatchExecutor(t)) {
      return { ok: false, reason: 'not_prepared' };
    }
    if (t.claim && t.claim.by) return { ok: false, reason: 'claimed' };
    const state = dispatchState(t);
    if (!state || state.outcome !== 'launched' || state.terminalAt) return { ok: false, reason: 'not_launched' };
    const failedRoute = normalizeRoute(state.route) || normalizeRoute({ model: t.model, effort: t.effort });
    const failedExec = failedRoute && resolveExec(failedRoute.model, failedRoute.effort);
    if (!failedExec || failedExec.backend !== 'claude' || failedExec.runsModel !== failure.model) {
      return { ok: false, reason: 'signature_route_mismatch' };
    }
    const fallback = resolveCategoryFallback(t.category, failedExec.runsModel);
    if (!fallback) return { ok: false, reason: 'no_fallback' };

    const now = new Date().toISOString();
    const failedAttempt = {
      route: { model: failedExec.runsModel, effort: failedRoute.effort },
      executor: state.executor || canonicalPreparedDispatchExecutor(t),
      tokenPrefix: state.tokenPrefix || dispatchTokenPrefix(t.dispatchNonce),
      preparedAt: state.preparedAt || null,
      launchedAt: state.launchedAt || null,
      outcome: 'quota_exhausted',
      failureShape: classifyDispatchFailure(opts.error),
      terminalAt: now,
      terminalSource: opts.source || 'agent-launch-failure',
      failure: { kind: 'claude_quota_exhausted', signature: failure.signature },
    };
    const attempts = (Array.isArray(state.attempts) ? state.attempts : []).concat(failedAttempt).slice(-8);
    const supersededTokens = (Array.isArray(state.supersededTokens) ? state.supersededTokens : []).concat({
      digest: dispatchTokenDigest(t.dispatchNonce),
      tokenPrefix: dispatchTokenPrefix(t.dispatchNonce),
      at: now,
    }).slice(-8);
    const recovery = {
      kind: 'claude_quota_exhausted',
      failedModel: failedExec.runsModel,
      failedEffort: failedRoute.effort,
      fallbackSource: fallback.source,
      model: fallback.model,
      effort: fallback.effort,
      signature: failure.signature,
      at: now,
    };

    removeDispatchTokenFile(t);
    t.dispatchNonce = mintDispatchToken();
    t.dispatchExecutor = fallback.exec.agent;
    // The recovery route replaces the failed one before the card labels are
    // rendered, so the description advertises the model that will actually run.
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
      ...(Array.isArray(state.artifactDirtyBaseline) ? { artifactDirtyBaseline: state.artifactDirtyBaseline.slice() } : {}),
      tokenPrefix: dispatchTokenPrefix(t.dispatchNonce),
      tokenFile: newDispatchTokenFile(),
      executor: t.dispatchExecutor,
      description: spawnDescription(t, fallback.exec),
      launchSeq,
      launchName: dispatchLaunchName(t.ref, t.title, fallback.exec, fallback.effort, launchSeq),
      route: dispatchRouteState(fallback.model, fallback.effort, fallback.exec),
      storyContract: state.storyContract || storyExecutionContract(t.storyId ? getStory(slug, t.storyId) : null),
      ...(state.storyContractDrift ? { storyContractDrift: state.storyContractDrift } : {}),
      ...(state.priorityOverride ? { priorityOverride: state.priorityOverride } : {}),
      preparedAt: now,
      launchedAt: null,
      boundAt: null,
      claimedAt: null,
      terminalAt: null,
      outcome: 'prepared',
      attempts,
      supersededTokens,
      recovery,
    };
    writeDispatchTokenFile(t);
    stampDispatchEvent(t, opts.source || 'agent-launch-failure', now);
    putTicket(slug, t);
    return { ok: true, ticket: t, token: t.dispatchNonce, recovery };
  });
}

// The harness names each isolated checkout after the agent it creates it for (`agent-<agent_id>`), so the
// path itself records who owns it — the one fact creation attribution lacks, arriving in the only field
// WorktreeCreate carries. It is written down as evidence and never as authority: it says which RUNTIME owns
// the checkout, never which ticket that runtime holds a token for, and only the claim can say that. Having
// it on the record is what lets a crossed lease name the agent the checkout actually belongs to (SQ-324).
function worktreeNamedAgentId(worktree?: any) {
  const name = String(worktree || '').trim().split(/[\\/]+/).filter(Boolean).pop() || '';
  const match = /^agent-([0-9a-z]+)$/i.exec(name);
  return match ? match[1] : null;
}

function dispatchCreationCandidate(state?: any, sessionId?: any) {
  return Boolean(state
    && state.sessionId === sessionId
    && state.sharedTree === false
    && state.outcome === 'launched'
    && !state.terminalAt
    && !state.worktree
    && !state.continuation?.sourceWorktree);
}

function bindDispatchWorktreeCreation(slug?: any, sessionId?: any, worktree?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  const target = String(worktree || '').trim();
  const meta = readMeta(slug);
  if (!normalizedSessionId || !target || !meta?.path) return { ok: false, reason: 'missing_binding_facts' };
  const repository = canonicalPath(meta.path);
  const boundWorktree = canonicalPath(target);
  for (const candidate of listTickets(slug)) {
    const state = dispatchState(candidate);
    if (!state || state.sessionId !== normalizedSessionId || state.sharedTree !== false || state.outcome !== 'launched'
      || state.terminalAt || state.worktreeBindingSource !== 'worktree-create' || !state.worktree
      || canonicalPath(state.worktree) !== boundWorktree) continue;
    const baseline = String(state.baseCommit || '').trim();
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
      expectedRevision: state.worktreeObservedRevision || null,
    };
  }
  const busy: string[] = [];
  for (const candidate of listTickets(slug)) {
    if (!dispatchCreationCandidate(dispatchState(candidate), normalizedSessionId)) continue;
    const result = withTicketLock(slug, candidate.id, () => {
      const ticket = getTicket(slug, candidate.id);
      const state = dispatchState(ticket);
      if (!dispatchCreationCandidate(state, normalizedSessionId)) return { ok: false, reason: 'already_bound' };
      const baseline = String(state.baseCommit || '').trim();
      if (!baseline) return { ok: false, reason: 'baseline_unavailable' };
      state.worktree = boundWorktree;
      state.worktreeBindingSource = 'worktree-create';
      state.worktreeNamedAgentId = worktreeNamedAgentId(boundWorktree);
      state.worktreeBoundAt = new Date().toISOString();
      stampDispatchEvent(ticket, 'worktree-create-binding', state.worktreeBoundAt);
      putTicket(slug, ticket);
      return { ok: true, ref: ticket.ref, baseline, repository, worktree: boundWorktree };
    });
    if (result?.ok) return result;
    if (result?.reason === 'busy') busy.push(candidate.ref);
  }
  // SQ-498: a launched dispatch whose ticket lock could not be had is not "unavailable". Saying so sent the
  // orchestrator to re-dispatch work that a retry of the same spawn would have bound.
  if (busy.length) {
    return {
      ok: false,
      reason: 'dispatch_binding_busy',
      detail: `${busy.join(', ')} launched for this session, but another Sidequest process held its ticket lock past the wait, so the binding timed out. Retry the same spawn; the dispatch is still launched and unbound`,
    };
  }
  const detail = worktreeCreationMissDetail(slug, normalizedSessionId);
  return detail ? { ok: false, reason: 'dispatch_binding_unavailable', detail } : { ok: false, reason: 'dispatch_binding_unavailable' };
}

// SQ-498. Why WorktreeCreate found nothing to bind on this board, from the session's own non-terminal isolated
// dispatches. A bare `dispatch_binding_unavailable` gave the orchestrator no next step; the commonest miss is a
// dispatch still `prepared`, which means the Agent PreToolUse hook never recorded its launch.
function worktreeCreationMissDetail(slug?: any, sessionId?: any) {
  const notes: string[] = [];
  for (const candidate of listTickets(slug)) {
    const state = dispatchState(candidate);
    if (!state || state.terminalAt || state.sharedTree !== false) continue;
    const owner = String(state.sessionId || state.preparedBy?.sessionId || '');
    if (owner !== sessionId) continue;
    if (state.outcome === 'prepared') {
      notes.push(`${candidate.ref} is still prepared: the Agent PreToolUse hook never recorded its launch (it timed out, was killed, or refused), so re-run dispatch for ${candidate.ref} and spawn the returned spec`);
    } else if (state.outcome === 'launched' && state.worktree) {
      notes.push(`${candidate.ref} is already bound to another worktree (${state.worktree})`);
    }
    if (notes.length >= 3) break;
  }
  return notes.join('; ');
}

// WorktreeCreate carries only the session id, the session cwd, and a name. An
// orchestrator may dispatch onto a board other than the one its cwd resolves to
// (the spawn prompt's --project decides where PreToolUse records the launch), so
// the hook asks which boards hold a live worktree-create dispatch for this
// session instead of assuming the cwd board. `excludeSlug` is the board the hook
// already tried. Each match reports the registered repository the checkout must
// be created from.
//
// Only a board that can actually take THIS creation counts (SQ-308): one holding
// an unbound launched dispatch, or one whose dispatch is already bound to the very
// checkout this name resolves to there (a re-entered creation). A dispatch already
// bound to a different checkout belongs to an earlier spawn, so counting it made
// one session's live executors on board A refuse every new spawn on board B as
// ambiguous_binding. `worktreeFor` maps a board's repository to the checkout path
// this creation would take in it; without it no bound dispatch can be matched.
function dispatchWorktreeCreationBoards(sessionId?: any, excludeSlug?: any, worktreeFor?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  if (!normalizedSessionId) return [];
  const excluded = String(excludeSlug || '').trim();
  const resumed: any[] = [];
  const pending: any[] = [];
  for (const project of listProjects({ all: true })) {
    if (!project?.slug || project.slug === excluded) continue;
    const meta = readMeta(project.slug);
    if (!meta?.path) continue;
    const repository = canonicalPath(meta.path);
    const target = typeof worktreeFor === 'function' ? canonicalPath(worktreeFor(repository)) : null;
    let unbound = false;
    let reentered = false;
    for (const candidate of listTickets(project.slug)) {
      const state = dispatchState(candidate);
      if (dispatchCreationCandidate(state, normalizedSessionId)) unbound = true;
      else if (target && state && state.sessionId === normalizedSessionId && state.sharedTree === false
        && state.outcome === 'launched' && !state.terminalAt && state.worktreeBindingSource === 'worktree-create'
        && state.worktree && canonicalPath(state.worktree) === target) reentered = true;
    }
    if (reentered) resumed.push({ slug: project.slug, repository });
    else if (unbound) pending.push({ slug: project.slug, repository });
  }
  return resumed.length ? resumed : pending;
}

function completeDispatchWorktreeCreation(slug?: any, sessionId?: any, worktree?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  const target = String(worktree || '').trim();
  if (!normalizedSessionId || !target) return { ok: false, reason: 'missing_binding_facts' };
  const boundWorktree = canonicalPath(target);
  for (const candidate of listTickets(slug)) {
    const state = dispatchState(candidate);
    if (!state || state.sessionId !== normalizedSessionId || state.sharedTree !== false
      || state.outcome !== 'launched' || state.terminalAt || state.worktreeBindingSource !== 'worktree-create'
      || !state.worktree || canonicalPath(state.worktree) !== boundWorktree) continue;
    return withTicketLock(slug, candidate.id, () => {
      const ticket = getTicket(slug, candidate.id);
      const current = dispatchState(ticket);
      if (!current || current.sessionId !== normalizedSessionId || current.sharedTree !== false
        || current.outcome !== 'launched' || current.terminalAt || current.worktreeBindingSource !== 'worktree-create'
        || !current.worktree || canonicalPath(current.worktree) !== boundWorktree) {
        return { ok: false, reason: 'dispatch_binding_unavailable' };
      }
      const facts = immutableWorktreeFacts(slug, boundWorktree);
      if (!facts) return { ok: false, reason: 'invalid_worktree_binding' };
      const baseline = String(current.baseCommit || '').trim();
      if (!baseline || facts.revision !== baseline) return { ok: false, reason: 'worktree_revision_mismatch' };
      if (current.worktreeCreationCompletedAt) {
        const unchanged = canonicalPath(String(current.worktreeGitDirectory || '')) === facts.gitDirectory
          && canonicalPath(String(current.worktreeCommonGitDirectory || '')) === facts.commonGitDirectory
          && String(current.worktreeCheckoutInstance || '') === facts.checkoutInstance
          && String(current.worktreeObservedRevision || '') === facts.revision;
        return unchanged ? { ok: true, alreadyCompleted: true } : { ok: false, reason: 'worktree_identity_mismatch' };
      }
      current.worktreeGitDirectory = facts.gitDirectory;
      current.worktreeCommonGitDirectory = facts.commonGitDirectory;
      current.worktreeCheckoutInstance = facts.checkoutInstance;
      current.worktreeObservedRevision = facts.revision;
      current.worktreeCreationCompletedAt = new Date().toISOString();
      stampDispatchEvent(ticket, 'worktree-create-complete', current.worktreeCreationCompletedAt);
      putTicket(slug, ticket);
      return { ok: true, alreadyCompleted: false };
    });
  }
  return { ok: false, reason: 'dispatch_binding_unavailable' };
}

function recordDispatchWorktreeProvisioningFailure(slug?: any, sessionId?: any, worktree?: any, failure?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  const target = String(worktree || '').trim();
  const command = String(failure?.command || '').trim();
  const reason = String(failure?.reason || '').trim();
  if (!normalizedSessionId || !target || !command || !reason) return { ok: false, reason: 'missing_provisioning_failure_facts' };
  const boundWorktree = canonicalPath(target);
  for (const candidate of listTickets(slug)) {
    const state = dispatchState(candidate);
    if (!state || state.sessionId !== normalizedSessionId || state.sharedTree !== false
      || state.outcome !== 'launched' || state.terminalAt || state.worktreeBindingSource !== 'worktree-create'
      || !state.worktree || canonicalPath(state.worktree) !== boundWorktree) continue;
    return withTicketLock(slug, candidate.id, () => {
      const ticket = getTicket(slug, candidate.id);
      const current = dispatchState(ticket);
      if (!current || current.sessionId !== normalizedSessionId || current.sharedTree !== false
        || current.outcome !== 'launched' || current.terminalAt || current.worktreeBindingSource !== 'worktree-create'
        || !current.worktree || canonicalPath(current.worktree) !== boundWorktree || !current.worktreeCreationCompletedAt) {
        return { ok: false, reason: 'dispatch_binding_unavailable' };
      }
      current.worktreeProvisioningFailure = {
        command,
        reason,
        stderrTail: String(failure?.stderrTail || '').trim().slice(-1_000),
        at: new Date().toISOString(),
      };
      stampDispatchEvent(ticket, 'worktree-setup-incomplete', current.worktreeProvisioningFailure.at);
      putTicket(slug, ticket);
      return { ok: true };
    });
  }
  return { ok: false, reason: 'dispatch_binding_unavailable' };
}

function recoverDispatchWorktreeCreation(slug?: any, sessionId?: any, worktree?: any, error?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  const target = String(worktree || '').trim();
  const meta = readMeta(slug);
  if (!normalizedSessionId || !target || !meta?.path) return { ok: false, reason: 'missing_binding_facts' };
  const boundWorktree = canonicalPath(target);
  const matches = listTickets(slug).filter((candidate?: any) => {
    const state = dispatchState(candidate);
    return Boolean(state && state.sessionId === normalizedSessionId && state.sharedTree === false
      && state.outcome === 'launched' && !state.terminalAt && state.worktreeBindingSource === 'worktree-create'
      && state.worktree && canonicalPath(state.worktree) === boundWorktree);
  });
  if (matches.length !== 1) return { ok: false, reason: matches.length ? 'ambiguous_binding' : 'dispatch_binding_unavailable' };
  const terminal = withTicketLock(slug, matches[0].id, () => {
    const ticket = getTicket(slug, matches[0].id);
    const state = dispatchState(ticket);
    if (!state || state.sessionId !== normalizedSessionId || state.sharedTree !== false
      || state.outcome !== 'launched' || state.terminalAt || state.worktreeBindingSource !== 'worktree-create'
      || !state.worktree || canonicalPath(state.worktree) !== boundWorktree) {
      return { ok: false, reason: 'dispatch_binding_unavailable' };
    }
    const facts = immutableWorktreeFacts(slug, boundWorktree);
    const baseline = String(state.baseCommit || '').trim();
    if (!state.worktreeCreationCompletedAt && facts && baseline && facts.revision === baseline) {
      state.worktreeGitDirectory = facts.gitDirectory;
      state.worktreeCommonGitDirectory = facts.commonGitDirectory;
      state.worktreeCheckoutInstance = facts.checkoutInstance;
      state.worktreeObservedRevision = facts.revision;
      state.worktreeCreationCompletedAt = new Date().toISOString();
    }
    setDispatchTerminal(ticket, 'failed', 'worktree-create-recovery', {
      slug,
      error,
      failureShape: 'worktree_create_failed',
    });
    ticket.dispatchNonce = null;
    ticket.dispatchExecutor = null;
    stampDispatchEvent(ticket, 'worktree-create-recovery');
    putTicket(slug, ticket);
    return { ok: true, ticket };
  });
  if (!terminal?.ok) return terminal;
  const cleanup = reclaimUnclaimedDispatchWorktree(meta.path, dispatchState(terminal.ticket));
  return { ok: true, ticket: terminal.ticket, cleanup };
}

// SQ-255. A WorktreeCreate that throws BEFORE `git worktree add` created nothing: no checkout, no claim,
// no agent. Only the post-creation catch rolled the attempt back, so the hook's two earlier refusals (an
// incomplete binding, and a lease decision that denies creation) left a `launched` attempt bound to a
// worktree path that does not exist. `bindDispatchWorktreeCreation` can only rebind that exact path and
// the harness names every checkout freshly, so every later spawn missed both of its binding loops and was
// refused `dispatch_binding_unavailable` forever. A replacement token cannot clear that: the new attempt
// binds against the same absent path. Roll the attempt back from the hook instead. The bound worktree path
// is the match when the hook got far enough to record one; otherwise the session id is, because the stale
// path is precisely what no longer matches. `worktreeCreationCompletedAt` is the dividing line: a recorded
// checkout identity means a checkout exists and `recoverDispatchWorktreeCreation` owns it, cleanup and all.
function uncreatedWorktreeCreationAttempt(ticket?: any, state?: any, sessionId?: any, worktree?: any) {
  if (!state || !ticket?.dispatchNonce) return false;
  if (state.sessionId !== sessionId || state.sharedTree !== false) return false;
  if (state.outcome !== 'launched' || state.terminalAt) return false;
  if (state.worktreeBindingSource !== 'worktree-create' || !state.worktree) return false;
  if (state.worktreeCreationCompletedAt) return false;
  if (state.claimedAt || ticket.claim?.by || ticket.checkpoint) return false;
  return !worktree || canonicalPath(state.worktree) === worktree;
}

function rollbackDispatchWorktreeCreation(sessionId?: any, opts?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  if (!normalizedSessionId) return { ok: false, reason: 'missing_binding_facts' };
  const target = String(opts?.worktree || '').trim();
  const boundWorktree = target ? canonicalPath(target) : null;
  const matches: { slug: any; id: any }[] = [];
  for (const project of listProjects({ all: true })) {
    if (!project?.slug) continue;
    for (const candidate of listTickets(project.slug)) {
      if (!uncreatedWorktreeCreationAttempt(candidate, dispatchState(candidate), normalizedSessionId, boundWorktree)) continue;
      matches.push({ slug: project.slug, id: candidate.id });
    }
  }
  // Retiring the wrong attempt would strand a live sibling, so an ambiguous session is refused rather than
  // guessed; the hook says so in its stderr and the attempt stays visible to recovery evidence.
  if (matches.length !== 1) return { ok: false, reason: matches.length ? 'ambiguous_binding' : 'dispatch_binding_unavailable' };
  const match = matches[0]!;
  return withTicketLock(match.slug, match.id, () => {
    const ticket = getTicket(match.slug, match.id);
    const state = dispatchState(ticket);
    if (!uncreatedWorktreeCreationAttempt(ticket, state, normalizedSessionId, boundWorktree)) return { ok: false, reason: 'dispatch_binding_unavailable' };
    const staleWorktree = String(state.worktree || '');
    setDispatchTerminal(ticket, 'failed', 'worktree-create-rollback', {
      slug: match.slug,
      error: opts?.error,
      failureShape: 'worktree_create_failed',
    });
    ticket.dispatchNonce = null;
    ticket.dispatchExecutor = null;
    stampDispatchEvent(ticket, 'worktree-create-rollback');
    putTicket(match.slug, ticket);
    return { ok: true, ref: ticket.ref, slug: match.slug, worktree: staleWorktree };
  });
}

// Answers "was this running agent promised a linked worktree?" for the write
// guard. The harness deletes an isolated worktree when an agent stops with it
// unchanged, so a resumed executor is silently handed the shared checkout.
// Terminal dispatches stay here for their original agent id: that executor no
// longer has a legal write target, and the guard must keep refusing its writes.
// Session fallback deliberately excludes terminal no-claim dispatches so an
// old executor cannot taint a different agent in the same session.
// A commit the board authored for a held claim, so the write lease can tell the executor's own
// sanctioned work from drift. Recorded rather than derived because the observed HEAD alone cannot say who
// moved it, and the lease must keep refusing a revision this dispatch did not create (SQ-2182).
function recordSanctionedCommit(slug?: any, idOrRef?: any, opts?: any) {
  const by = String(opts?.by || '').trim();
  const commit = String(opts?.commit || '').trim().toLowerCase();
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  if (!by || !commit) return { ok: false, reason: 'missing_sanctioned_commit_facts' };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    const state = dispatchState(ticket);
    if (!state) return { ok: false, reason: 'no_dispatch', ticket };
    if (ticket.claim?.by !== by) return { ok: false, reason: 'not_owner', ticket };
    const recorded: string[] = Array.isArray(state.sanctionedCommits) ? state.sanctionedCommits.map(String) : [];
    if (!recorded.includes(commit)) recorded.push(commit);
    state.sanctionedCommits = recorded;
    putTicket(slug, ticket);
    return { ok: true, ticket, sanctionedCommits: recorded };
  });
}

// Only while the claim is still held. A released claim leaves the recorded commits in place as history,
// and reading them through this gate is what keeps the rebind following the claim instead of widening the
// write window for anyone who later lands in the same worktree.
function sanctionedRevisionsForLiveClaim(ticket?: any, state?: any): string[] {
  if (!ticket?.claim?.by || !Array.isArray(state?.sanctionedCommits)) return [];
  return state.sanctionedCommits.map((commit: any) => String(commit).toLowerCase());
}

function worktreeIdentityKey(worktree?: any) {
  const normalized = canonicalPath(String(worktree || '')).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

// Two dispatches in one session share a session id and an executor name, so session matching alone
// reports both and the caller cannot tell them apart. Their worktrees are distinct, and the guard
// already knows which checkout the write landed in, so the observed worktree names exactly one of
// them. This can only ever narrow an already-matched set, never widen it (SQ-2189).
function dispatchesForObservedWorktree(candidates: any[], observedWorktree: string) {
  if (candidates.length <= 1 || !observedWorktree) return candidates;
  const observed = worktreeIdentityKey(observedWorktree);
  return candidates.filter((candidate) => {
    if (!candidate.worktree) return false;
    const expected = worktreeIdentityKey(candidate.worktree);
    // Callers observe a checkout root, but some only know a working directory somewhere inside it, so a
    // path under the worktree still names that dispatch and nothing else.
    return observed === expected || observed.startsWith(`${expected}/`);
  });
}

function dispatchIsolationExpectation(identity?: any) {
  const sessionId = String(identity?.sessionId || '').trim();
  const executor = String(identity?.executor || '').trim();
  const agentId = String(identity?.agentId || '').trim();
  const observedWorktree = String(identity?.observedWorktree || '').trim();
  if (!agentId && !(sessionId && executor)) return null;
  const byAgent: any[] = [];
  const bySession: any[] = [];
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
        phase: state.terminalAt ? 'terminal' : state.outcome === 'claimed' ? 'claimed' : 'bound',
        externalWorktrees: Array.isArray(ticket.externalWorktrees) ? ticket.externalWorktrees.map(String) : [],
      };
      if (agentId && candidate.agentId === agentId) byAgent.push(candidate);
      else if (!terminalWithoutClaim && sessionId && executor && state.sessionId === sessionId && state.executor === executor
        && ['launched', 'claimed'].includes(state.outcome)) {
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
    matchedBy: matchedByAgentIdentity ? 'agent' : 'session',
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
    externalWorktrees: expectation.externalWorktrees,
  };
}

// Every cause of an unresolved identity produces the same refusal sentence, and the hook payload that
// would tell them apart is gone by the time anyone reads it. SQ-2189 cost a full investigation to
// establish which one it was, so the counts travel with the refusal: a zero session count means the id
// the caller reported is not the one the dispatch recorded, a count above one on session+executor means
// concurrent dispatches share an identity, and a zero agent-id count means runtime binding never landed.
function dispatchIdentityDiagnosis(identity?: any) {
  const sessionId = String(identity?.sessionId || '').trim();
  const executor = String(identity?.executor || '').trim();
  const agentId = String(identity?.agentId || '').trim();
  const observedWorktree = String(identity?.observedWorktree || '').trim();
  const observed = observedWorktree ? worktreeIdentityKey(observedWorktree) : '';
  const counts = { live: 0, session: 0, sessionExecutor: 0, agent: 0, worktree: 0 };
  for (const project of listProjects({ all: true })) {
    for (const ticket of listTickets(project.slug)) {
      const state = dispatchState(ticket);
      if (!state || (state.terminalAt && !ticket.claim?.by) || !['launched', 'claimed'].includes(state.outcome)) continue;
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

function dispatchUnboundClaim(identity?: any) {
  const sessionId = String(identity?.sessionId || '').trim();
  const executor = String(identity?.executor || '').trim();
  const observedWorktree = String(identity?.observedWorktree || '').trim();
  const agentName = String(identity?.agentName || '').trim();
  if (!sessionId || !executor) return null;
  const matches: any[] = [];
  for (const project of listProjects({ all: true })) {
    const projectPath = readMeta(project.slug)?.path || null;
    if (observedWorktree && (!projectPath || worktreeIdentityKey(projectPath) !== worktreeIdentityKey(observedWorktree))) continue;
    for (const ticket of listTickets(project.slug)) {
      const state = dispatchState(ticket);
      if (!state || state.sharedTree !== true || state.sessionId !== sessionId || state.executor !== executor
        || state.agentId || !ticket.claim?.by || state.terminalAt || state.outcome !== 'claimed') continue;
      if (agentName && state.agentName && state.agentName !== agentName) continue;
      matches.push({ ref: ticket.ref, project: project.slug });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

// Where this dispatch's executor is working and what its work is measured
// against, by the same convention the isolation guard enforces: the board
// checkout for a shared-tree dispatch, the agent's own linked worktree for an
// isolated one. Null whenever either is unknowable — no bound runtime identity,
// a worktree that is already gone, no recorded baseline — which is exactly when
// a caller must not conclude that a run wrote nothing (SQ-923).
function dispatchWorkspace(slug?: any, ticket?: any) {
  const state = dispatchState(ticket);
  const projectPath = readMeta(slug)?.path || null;
  if (!state || !projectPath) return null;
  const baseCommit = String(state.baseCommit || '').trim() || null;
  if (state.sharedTree !== false) return baseCommit ? { root: projectPath, base: baseCommit } : null;
  const agentId = String(state.agentId || '').trim();
  if (!agentId) return null;
  const root = String(state.worktree || '').trim();
  if (!root || !fs.existsSync(root)) return null;
  let base = baseCommit;
  if (!base) {
    try { base = integrationTarget(slug)?.upstream || null; } catch (_: any) { base = null; }
  }
  return base ? { root, base } : null;
}

function dispatchDelta(slug?: any, ticket?: any) {
  const state = dispatchState(ticket);
  const projectPath = readMeta(slug)?.path || null;
  const sharedTreeWithoutCommit = state && state.sharedTree !== false && projectPath
    ? { root: projectPath, base: null }
    : null;
  const workspace = dispatchWorkspace(slug, ticket) || sharedTreeWithoutCommit;
  if (!workspace) return { ok: false, reason: 'workspace_unavailable' };
  try {
    const workingState = state?.sharedTree !== false
      ? postDispatchWorkingState(slug, state)
      : { working: commitScope.workingPaths(workspace.root), preExisting: [], baselineRecorded: false };
    let head: string | null = null;
    try {
      head = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
        cwd: workspace.root,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch (error: any) {
      if (workspace.base) throw error;
    }
    let commits: string[] = [];
    if (head && workspace.base) {
      const base = execFileSync('git', ['rev-parse', '--verify', `${workspace.base}^{commit}`], {
        cwd: workspace.root,
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
      commits = base === head ? [] : execFileSync('git', ['rev-list', `${base}..${head}`], {
        cwd: workspace.root,
        encoding: 'utf8',
        windowsHide: true,
      }).trim().split(/\r?\n/).filter(Boolean);
    } else if (head) {
      commits = execFileSync('git', ['rev-list', '--reverse', head], {
        cwd: workspace.root,
        encoding: 'utf8',
        windowsHide: true,
      }).trim().split(/\r?\n/).filter(Boolean);
    }
    const committed = commits.length ? commitScope.rangePaths(workspace.root, commits) : [];
    return { ok: true, workspace, ...workingState, committed };
  } catch (error: any) {
    return { ok: false, reason: 'git_error', message: error?.message || String(error) };
  }
}

function activeSharedTreeClaim(identity?: any) {
  const agentId = String(identity?.agentId || '').trim();
  const executor = String(identity?.executor || '').trim();
  if (!agentId || !executor) return null;
  const matches: any[] = [];
  for (const project of listProjects({ all: true })) {
    const projectPath = readMeta(project.slug)?.path || null;
    for (const ticket of listTickets(project.slug)) {
      const state = dispatchState(ticket);
      if (!state || state.sharedTree !== true || state.terminalAt || !ticket.claim?.by) continue;
      if (String(state.agentId || '') !== agentId || String(state.executor || '') !== executor) continue;
      matches.push({ ref: ticket.ref, project: project.slug, projectPath });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function dispatchIdentityAmbiguous(matches: any[], agentName?: any) {
  return matches.length > 1 && (!agentName || matches.some((match?: any) => match.sharedTree === false) || new Set(matches.map((match?: any) => match.slug)).size > 1);
}

function dispatchCanBindRuntimeIdentity(state?: any, sessionId?: any, executor?: any, agentId?: any, agentName?: any) {
  if (!state || state.sessionId !== sessionId || state.executor !== executor || !['launched', 'claimed'].includes(state.outcome)) return false;
  if (agentName && state.agentName && state.agentName !== agentName) return false;
  if (agentId) return !state.agentId || state.agentId === agentId;
  return Boolean(agentName && state.agentName === agentName);
}

function syncClaimRuntimeIdentity(ticket?: any, state?: any) {
  const runtime = ticket?.claim?.runtime;
  if (!runtime || runtime.sessionId !== state?.sessionId || runtime.executor !== state?.executor) return;
  ticket.claim.runtime = {
    sessionId: state.sessionId || null,
    executor: state.executor || null,
    agentId: state.agentId || null,
    agentName: state.agentName || null,
  };
}

function recordDispatchRuntimeIdentity(slug?: any, state?: any, agentId?: any, agentName?: any, now?: any, worktreeFacts?: any) {
  if (state.sharedTree === false && !state.continuation?.sourceWorktree && worktreeFacts
    && (!boundIsolatedWorktree(state)
      || canonicalPath(state.worktree) !== worktreeFacts.worktree)) return false;
  if (state.sharedTree === false && !state.continuation?.sourceWorktree && worktreeFacts
    && state.worktreeCreationCompletedAt
    && (canonicalPath(String(state.worktreeGitDirectory || '')) !== worktreeFacts.gitDirectory
      || canonicalPath(String(state.worktreeCommonGitDirectory || '')) !== worktreeFacts.commonGitDirectory
      || String(state.worktreeCheckoutInstance || '') !== worktreeFacts.checkoutInstance
      || String(state.worktreeObservedRevision || '') !== worktreeFacts.revision)) return false;
  // A continuation's retained worktree is as reserved as a created one, so the runtime that binds has to be
  // standing in it. Without this a continuation bound its agent id to whatever checkout the harness happened
  // to spawn it in, which is the other half of the SQ-171 disagreement: the claim succeeded against the
  // retained tree while the write lease was asked about a different one. The revision is deliberately not
  // compared — a continuation's first act is to bring the retained checkpoint forward onto the new baseline,
  // so HEAD has legitimately moved on by the time anything binds.
  if (state.sharedTree === false && state.continuation?.sourceWorktree && worktreeFacts
    && (canonicalPath(String(state.worktree || '')) !== worktreeFacts.worktree
      || canonicalPath(String(state.worktreeGitDirectory || '')) !== worktreeFacts.gitDirectory
      || canonicalPath(String(state.worktreeCommonGitDirectory || '')) !== worktreeFacts.commonGitDirectory
      || String(state.worktreeCheckoutInstance || '') !== worktreeFacts.checkoutInstance)) return false;
  if (agentId) state.agentId = agentId;
  if (agentName) state.agentName = agentName;
  if (state.sharedTree === false && !state.continuation?.sourceWorktree && worktreeFacts) {
    state.worktree = worktreeFacts.worktree;
    state.worktreeGitDirectory = worktreeFacts.gitDirectory;
    state.worktreeCommonGitDirectory = worktreeFacts.commonGitDirectory;
    state.worktreeCheckoutInstance = worktreeFacts.checkoutInstance;
    state.worktreeObservedRevision = worktreeFacts.revision;
    state.worktreeBoundAt = state.worktreeBoundAt || now || new Date().toISOString();
  }
  state.boundAt = state.boundAt || now || new Date().toISOString();
  return true;
}

function bindDispatchClaimToken(state?: any, attempt?: any, sessionId?: any, executor?: any, now?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedExecutor = String(executor || '').trim();
  if (!state || !normalizedSessionId || !normalizedExecutor || !['prepared', 'launched'].includes(attempt?.state)) return null;
  const boundAttempt = transitionAttempt(attempt, attempt.state === 'prepared' ? 'bind_claim_token' : 'bind');
  if (attemptDiagnostic(boundAttempt)) return null;
  state.sessionId = normalizedSessionId;
  state.executor = normalizedExecutor;
  state.boundAt = state.boundAt || now || new Date().toISOString();
  state.bindSource = 'claim_token';
  return boundAttempt;
}

function unclaimedCreationReservation(ticket?: any, state?: any, sessionId?: any) {
  return Boolean(state && state.sessionId === sessionId && state.sharedTree === false && !state.terminalAt
    && !state.continuation?.sourceWorktree && state.worktreeBindingSource === 'worktree-create' && state.worktree
    && !state.agentId && !state.claimedAt && !ticket?.claim?.by);
}

function applyExchangedCreationBinding(state?: any, facts?: any, otherRef?: any, now?: any) {
  const from = canonicalPath(state.worktree);
  state.worktree = facts.worktree;
  state.worktreeNamedAgentId = worktreeNamedAgentId(facts.worktree);
  state.worktreeGitDirectory = facts.gitDirectory;
  state.worktreeCommonGitDirectory = facts.commonGitDirectory;
  state.worktreeCheckoutInstance = facts.checkoutInstance;
  state.worktreeObservedRevision = facts.revision;
  state.worktreeBoundAt = now;
  state.worktreeBindingExchange = { at: now, from, with: otherRef, reason: 'creation_order' };
}

// Worktree creation cannot know which reservation a new checkout belongs to: its hook carries the session and the
// path, and the harness agent id that names the path first reaches the board HERE. Under a fan-out every sibling
// reservation is eligible, so creation attributes them in creation order, and any other creation order leaves each
// reservation holding a sibling's checkout (SQ-2190). This bind is the first fact that can settle it, because the
// agent reports the checkout it is actually running in, and an observation outranks a guess.
//
// Confined to two reservations of the same session that are both still unclaimed and identity-unbound, so a
// checkout is never taken from an executor that has proven it owns one, and a path no reservation in this session
// created still matches nothing and is still refused. Both records are rewritten under one transaction, with the
// locks taken in id order so two siblings exchanging at once cannot deadlock and the loser finds nothing to do.
function exchangeCrossedCreationBinding(slug?: any, ticketId?: any, sessionId?: any, reportedWorktree?: any) {
  const reported = canonicalPath(String(reportedWorktree || '').trim());
  const target = getTicket(slug, ticketId);
  const targetState = dispatchState(target);
  if (!reported || !unclaimedCreationReservation(target, targetState, sessionId)) return null;
  const held = canonicalPath(targetState.worktree);
  if (held === reported) return null;
  const holder = listTickets(slug).find((candidate?: any) => candidate.id !== target.id
    && unclaimedCreationReservation(candidate, dispatchState(candidate), sessionId)
    && canonicalPath(dispatchState(candidate).worktree) === reported);
  if (!holder) return null;
  const baseline = String(targetState.baseCommit || '').trim();
  if (!baseline || baseline !== String(dispatchState(holder).baseCommit || '').trim()) return null;
  const reportedFacts = immutableWorktreeFacts(slug, reported);
  const heldFacts = immutableWorktreeFacts(slug, held);
  if (!reportedFacts || !heldFacts || reportedFacts.revision !== baseline || heldFacts.revision !== baseline) return null;
  const [firstId, secondId] = [target.id, holder.id].sort();
  const factsFor = new Map([[target.id, reportedFacts], [holder.id, heldFacts]]);
  const refFor = new Map([[target.id, holder.ref], [holder.id, target.ref]]);
  // Both file locks before the one transaction, in sorted order (SQ-273 lock ordering): nesting
  // withTicketLock took the second file lock inside the first lock's open transaction.
  return withTicketLocks(slug, [firstId, secondId], () => {
    const now = new Date().toISOString();
    for (const id of [firstId, secondId]) {
      const ticket = getTicket(slug, id);
      const state = dispatchState(ticket);
      if (!unclaimedCreationReservation(ticket, state, sessionId)) return null;
      const facts = factsFor.get(id);
      if (!facts || canonicalPath(state.worktree) === facts.worktree) return null;
      applyExchangedCreationBinding(state, facts, refFor.get(id), now);
      stampDispatchEvent(ticket, 'worktree-create-exchange', now);
      putTicket(slug, ticket);
    }
    return { ok: true, exchangedWith: holder.ref };
  });
}

// SQ-324. Creation attribution is a guess (see the comment above), and until something corrects it the
// guess is the write lease. The correction above needs a sibling that is still unclaimed and still
// identity-unbound on BOTH sides, which under a real fan-out it rarely is: on the recorded incident the
// sibling bound and claimed 10s before the crossed reservation bound at all, so the only repair path was
// already closed and both executors were left unable to write anywhere. These three functions are the
// claim-time repair, and the claim is the right place for it: it is the one call an executor makes holding a
// per-dispatch token, so the ticket-to-checkout pairing it reports is the only one in the system that is not
// a guess. An observation under a token outranks creation order; it does not outrank another runtime's
// proven occupancy.

// Occupancy a runtime proved by claiming with a token while standing in the checkout its own dispatch
// leases. Recorded by the claim bind alone, never by creation and never by an observed-write bind: those
// report a checkout without proving which ticket owns it. A lease carrying this is never exchanged away.
function provenLeaseOccupancy(state?: any, worktree?: any) {
  const candidate = String(worktree || '').trim();
  if (!state?.worktreeOccupancyProvenAt || !state.worktree || !candidate) return false;
  return canonicalPath(state.worktree) === canonicalPath(candidate);
}

function recordProvenLeaseOccupancy(state?: any, agentId?: any, now?: any) {
  if (!state || state.sharedTree !== false || !state.worktree) return;
  state.worktreeOccupancyProvenAt = now || new Date().toISOString();
  state.worktreeOccupancyProvenBy = String(agentId || '').trim() || null;
}

// Either side of a claim-time exchange: an isolated creation reservation of this session whose lease is
// still only creation's guess. Deliberately NOT `unclaimedCreationReservation` — requiring both sides to be
// unclaimed and identity-unbound is exactly what froze the incident. The safety question is not whether a
// reservation has progressed, it is whether anything ever PROVED the lease, and that is asked separately.
function claimLeaseExchangeable(state?: any, sessionId?: any) {
  return Boolean(state && state.sessionId === sessionId && state.sharedTree === false && !state.terminalAt
    && !state.continuation?.sourceWorktree && state.worktreeBindingSource === 'worktree-create' && state.worktree);
}

function exchangeClaimedCreationBinding(slug?: any, ticketId?: any, opts?: any) {
  const sessionId = String(opts?.sessionId || '').trim();
  const agentId = String(opts?.agentId || '').trim();
  const reported = canonicalPath(String(opts?.reported || '').trim());
  const target = getTicket(slug, ticketId);
  const targetState = dispatchState(target);
  if (!reported || !sessionId || !claimLeaseExchangeable(targetState, sessionId)) {
    return { ok: false, reason: 'lease_not_exchangeable' };
  }
  const boundAgent = String(targetState.agentId || '').trim();
  if (boundAgent && agentId && boundAgent !== agentId) return { ok: false, reason: 'runtime_identity_mismatch' };
  const held = canonicalPath(targetState.worktree);
  if (held === reported) return { ok: true, exchanged: false };
  if (provenLeaseOccupancy(targetState, held)) return { ok: false, reason: 'lease_occupancy_proven' };
  const holder = listTickets(slug).find((candidate?: any) => candidate.id !== target.id
    && claimLeaseExchangeable(dispatchState(candidate), sessionId)
    && canonicalPath(dispatchState(candidate).worktree) === reported);
  if (!holder) return { ok: false, reason: 'no_crossed_reservation' };
  const holderState = dispatchState(holder);
  // The holder standing in the checkout it leases is the one case where moving the lease would be theft.
  if (provenLeaseOccupancy(holderState, reported)) return { ok: false, reason: 'holder_occupancy_proven', holder: holder.ref };
  const baseline = String(targetState.baseCommit || '').trim();
  if (!baseline || baseline !== String(holderState.baseCommit || '').trim()) {
    return { ok: false, reason: 'baseline_mismatch', holder: holder.ref };
  }
  // Creation facts lag binding by tens of seconds under a fan-out, so they are derived here instead of
  // required from the record. Both checkouts exist by claim time; one that does not, or one whose head has
  // already moved off the shared baseline, is a refusal rather than "no crossing found", or the exchange
  // would hand a reservation a tree carrying someone else's commits.
  const reportedFacts = immutableWorktreeFacts(slug, reported);
  const heldFacts = immutableWorktreeFacts(slug, held);
  if (!reportedFacts || !heldFacts) return { ok: false, reason: 'checkout_facts_unreadable', holder: holder.ref };
  if (reportedFacts.revision !== baseline || heldFacts.revision !== baseline) {
    return { ok: false, reason: 'checkout_moved_off_baseline', holder: holder.ref };
  }
  const [firstId, secondId] = [target.id, holder.id].sort();
  const factsFor = new Map([[target.id, reportedFacts], [holder.id, heldFacts]]);
  const refFor = new Map([[target.id, holder.ref], [holder.id, target.ref]]);
  // Both file locks before the one transaction, in sorted order (SQ-273 lock ordering): nesting
  // withTicketLock took the second file lock inside the first lock's open transaction.
  const exchanged = withTicketLocks(slug, [firstId, secondId], () => {
    const now = new Date().toISOString();
    for (const id of [firstId, secondId]) {
      const ticket = getTicket(slug, id);
      const state = dispatchState(ticket);
      if (!claimLeaseExchangeable(state, sessionId)) return null;
      const facts = factsFor.get(id);
      if (!facts || canonicalPath(state.worktree) === facts.worktree) return null;
      if (provenLeaseOccupancy(state, canonicalPath(state.worktree))) return null;
      applyExchangedCreationBinding(state, facts, refFor.get(id), now);
      stampDispatchEvent(ticket, 'worktree-claim-exchange', now);
      putTicket(slug, ticket);
    }
    return { ok: true, exchanged: true, holder: holder.ref };
  });
  return exchanged || { ok: false, reason: 'exchange_lost_race', holder: holder.ref };
}

// What the claim knows that nothing before it did: which ticket this runtime holds a token for, and which
// checkout that runtime is standing in. Called before the claim's own ticket lock, because the exchange
// takes that lock itself.
function claimWorktreeReconciliation(slug?: any, ticketId?: any, opts?: any) {
  const ticket = getTicket(slug, ticketId);
  const state = dispatchState(ticket);
  if (!ticket || !state || state.sharedTree !== false || state.terminalAt) return { ok: true, facts: null };
  // A continuation binds against its retained lease, which recordDispatchRuntimeIdentity already verifies
  // against the reported checkout (SQ-171); nothing here reattributes a lease it never guessed.
  if (state.continuation?.sourceWorktree) return { ok: true, facts: null };
  const observedCheckout = String(opts?.observedCheckout || '').trim();
  const observed = String(opts?.observedWorktree || '').trim();
  // No checkout reported at all (a caller with no cwd): there is no evidence to reconcile against, so this
  // stays the pre-SQ-324 bind rather than inventing a refusal.
  if (!observed && !observedCheckout) return { ok: true, facts: null };
  const leased = boundIsolatedWorktree(state) ? canonicalPath(state.worktree) : null;
  if (!observed) {
    return { ok: false, reason: 'worktree_isolation_lost', leased, observed: canonicalPath(observedCheckout) };
  }
  const reported = canonicalPath(observed);
  // Already proven: re-deriving the immutable facts would compare a revision this executor has legitimately
  // moved on from, so a later claim by the runtime that proved the lease is left alone.
  if (provenLeaseOccupancy(state, reported)) return { ok: true, facts: null, proven: true };
  if (!leased) return { ok: false, reason: 'worktree_lease_unbound', leased: null, observed: reported };
  let exchangedWith = null;
  if (leased !== reported) {
    const exchange = exchangeClaimedCreationBinding(slug, ticket.id, {
      sessionId: opts?.sessionId,
      agentId: opts?.agentId,
      reported,
    });
    if (!exchange.ok) {
      return {
        ok: false,
        reason: 'worktree_cross_bind',
        leased,
        observed: reported,
        detail: exchange.reason,
        holder: exchange.holder || null,
        // The harness names a checkout after the agent it made it for, so the OBSERVED path says which
        // runtime owns the tree this executor is standing in. That is the fact that separates the two shapes
        // of this defect: the same agent id means a crossed lease, a different one means this runtime is
        // standing in a sibling's checkout, and the holder ref says which ticket that sibling holds.
        observedAgentId: worktreeNamedAgentId(reported),
      };
    }
    exchangedWith = exchange.holder || null;
  }
  const facts = immutableWorktreeFacts(slug, reported);
  if (!facts) return { ok: false, reason: 'invalid_worktree_binding', leased, observed: reported };
  return { ok: true, facts, observed: reported, exchangedWith };
}

// The claim bind cannot refuse the claim itself: it runs in a PreToolUse hook, which may not rewrite or deny
// a board call. So an unreconcilable lease is recorded on the dispatch and the claim handler refuses on it.
// Without this the cross-bind stayed silent until the executor's first Edit, which is refused by a guard that
// can only talk about paths and cannot name the ticket whose lease is wrong.
function recordClaimWorktreeRefusal(ticket?: any, state?: any, agentId?: any, refusal?: any, now?: any) {
  if (!state || !refusal || refusal.ok) return;
  state.claimWorktreeRefusal = {
    reason: String(refusal.reason || 'worktree_cross_bind'),
    leased: refusal.leased || null,
    observed: refusal.observed || null,
    detail: refusal.detail || null,
    holder: refusal.holder || null,
    observedAgentId: refusal.observedAgentId || null,
    leasedAgentId: refusal.leasedAgentId || null,
    agentId: String(agentId || '').trim() || null,
    at: now || new Date().toISOString(),
  };
  stampDispatchEvent(ticket, 'claim-worktree-refusal', state.claimWorktreeRefusal.at);
}

function clearClaimWorktreeRefusal(state?: any) {
  if (state?.claimWorktreeRefusal) delete state.claimWorktreeRefusal;
}

function claimWorktreeRefusalText(ref?: any, refusal?: any) {
  const observed = refusal?.observed || 'a checkout it did not report';
  const leased = refusal?.leased || null;
  const release = `Release this attempt now with kind technical_blocker quoting this refusal, then stop; this dispatch cannot be retried in place and the orchestrator must re-dispatch ${ref}, spawning worktree-isolated executors one Agent call per response.`;
  if (refusal?.reason === 'worktree_isolation_lost') {
    return `claim: refused ${ref}; it was dispatched into an isolated worktree${leased ? ` (${leased})` : ''} but its executor is running in the shared checkout ${observed}, where no dispatched write is allowed. ${release}`;
  }
  if (refusal?.reason === 'worktree_lease_unbound') {
    return `claim: refused ${ref}; it was dispatched into an isolated worktree but the board holds no write lease for one, so every write would be refused wherever this executor stands (${observed}). ${release}`;
  }
  if (refusal?.reason === 'invalid_worktree_binding') {
    return `claim: refused ${ref}; the checkout its executor reports (${observed}) is not a readable linked worktree of this repository, so no write lease can be bound to it. ${release}`;
  }
  const detail = refusal?.detail ? ` (${refusal.detail}${refusal.holder ? `, held by ${refusal.holder}` : ''})` : '';
  const owner = refusal?.observedAgentId ? `, the checkout of agent ${refusal.observedAgentId}` : '';
  return `claim: refused ${ref}; its write lease points at ${leased || 'another checkout'} while its executor is running in ${observed}${owner}, and the lease could not be moved${detail}. Writes to the leased checkout are refused by the worktree guard and writes to this one by the lease guard, so this attempt can do nothing. ${release}`;
}

// Re-asked under the claim's own lock: a refusal recorded by the bind is spent the moment the lease and the
// reported checkout agree, so a later repair (the sibling's own claim exchanging the pair back) clears it
// without needing a fresh dispatch.
function claimWorktreeLeaseRefusal(ticket?: any, state?: any) {
  const refusal = state?.claimWorktreeRefusal;
  if (!refusal || state.sharedTree !== false || state.terminalAt) return null;
  const observed = String(refusal.observed || '').trim();
  if (observed && boundIsolatedWorktree(state) && canonicalPath(state.worktree) === canonicalPath(observed)) return null;
  return { reason: String(refusal.reason || 'worktree_cross_bind'), message: claimWorktreeRefusalText(ticket?.ref, refusal) };
}

function bindDispatchAgent(sessionId?: any, executor?: any, agentId?: any, agentName?: any, worktree?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedExecutor = String(executor || '').trim();
  const normalizedAgentId = String(agentId || '').trim();
  const normalizedAgentName = String(agentName || '').trim();
  const normalizedWorktree = String(worktree || '').trim();
  if (!normalizedSessionId || !normalizedExecutor || (!normalizedAgentId && !normalizedAgentName)) {
    return { ok: false, reason: 'missing_identity' };
  }
  let matches: any[] = [];
  const unclaimedCreationReservations: any[] = [];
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
  // A dispatch's bound checkout is stronger evidence than a name: it is a reserved path, unique to one
  // dispatch, and the caller had to already be inside it to report it. Gating this on a missing name left
  // a named bind ambiguous whenever a sibling dispatch had no recorded name to filter on (SQ-2189).
  if (normalizedWorktree) {
    const boundWorktreeMatches = matches.filter((match) => {
      const bound = boundIsolatedCheckoutFacts(match.state);
      return Boolean(bound && bound.worktree === canonicalPath(normalizedWorktree));
    });
    if (boundWorktreeMatches.length) matches = boundWorktreeMatches;
  }
  if (normalizedAgentId && !normalizedAgentName) {
    matches = matches.filter((match) => {
      if (String(match.state.agentId || '') === normalizedAgentId) return true;
      const bound = boundIsolatedCheckoutFacts(match.state);
      return Boolean(normalizedWorktree && bound
        && bound.worktree === canonicalPath(normalizedWorktree));
    });
  }
  if (!matches.length || dispatchIdentityAmbiguous(matches, normalizedAgentName)) {
    return { ok: false, reason: matches.length ? 'ambiguous' : 'not_found' };
  }
  const tickets: any[] = [];
  for (const match of matches) {
    const reportsParentCheckout = match.sharedTree === false && normalizedWorktree
      && reportsRegisteredProjectCheckout(match.slug, normalizedWorktree);
    // A parent-checkout report is not the agent's own checkout, so it proves nothing about which reservation owns
    // which created target and must never move a binding.
    if (match.sharedTree === false && normalizedWorktree && !reportsParentCheckout && !match.state.continuation?.sourceWorktree) {
      exchangeCrossedCreationBinding(match.slug, match.id, normalizedSessionId, normalizedWorktree);
    }
    const result = withTicketLock(match.slug, match.id, () => {
      const t = getTicket(match.slug, match.id);
      const state = dispatchState(t);
      const completedReservation = completedWorktreeCreationFacts(state);
      const checkoutIdentityOverride = Boolean(match.checkoutIdentityOverride
        && unclaimedCreationReservation(t, state, normalizedSessionId)
        && completedReservation
        && canonicalPath(completedReservation.worktree) === canonicalPath(normalizedWorktree));
      if (!checkoutIdentityOverride
        && !dispatchCanBindRuntimeIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName)) {
        return { ok: false };
      }
      if (state.sharedTree === false && normalizedWorktree && !state.continuation?.sourceWorktree
        && !boundIsolatedWorktree(state)) {
        return { ok: false, reason: 'worktree_binding_unavailable' };
      }
      const completedTargetFacts = reportsParentCheckout ? completedWorktreeCreationFacts(state) : null;
      const worktreeFacts = reportsParentCheckout
        ? completedTargetFacts ? immutableWorktreeFacts(match.slug, completedTargetFacts.worktree) : null
        : state.sharedTree === false && normalizedWorktree
          ? immutableWorktreeFacts(match.slug, normalizedWorktree)
          : null;
      if (reportsParentCheckout && !completedTargetFacts) {
        return { ok: false, reason: 'worktree_binding_unavailable' };
      }
      if (state.sharedTree === false && normalizedWorktree && !state.continuation?.sourceWorktree && !worktreeFacts) {
        return { ok: false, reason: 'invalid_worktree_binding' };
      }
      const now = new Date().toISOString();
      if (!recordDispatchRuntimeIdentity(match.slug, state, normalizedAgentId, normalizedAgentName, now, worktreeFacts)) {
        return { ok: false, reason: 'worktree_binding_mismatch' };
      }
      const lifecycle = t.lifecycleAttempt || state.lifecycleAttempt;
      const launchedAttempt = lifecycle?.state === 'prepared' ? transitionAttempt(lifecycle, 'launch') : lifecycle;
      const boundAttempt = launchedAttempt?.state === 'launched' ? transitionAttempt(launchedAttempt, 'bind') : launchedAttempt;
      if (boundAttempt) {
        if (attemptDiagnostic(boundAttempt)) return { ok: false };
        t.lifecycleAttempt = boundAttempt;
        state.lifecycleAttempt = boundAttempt;
      }
      syncClaimRuntimeIdentity(t, state);
      stampDispatchEvent(t, 'subagent-start', now);
      putTicket(match.slug, t);
      return { ok: true, ticket: t };
    });
    if (!result || !result.ok) return { ok: false, reason: result?.reason || 'not_found' };
    tickets.push(result.ticket);
  }
  return { ok: true, ticket: tickets[0], tickets };
}

function dispatchMatchesStopIdentity(state?: any, sessionId?: any, executor?: any, agentId?: any, agentName?: any) {
  if (!state || state.sessionId !== sessionId || state.executor !== executor) return false;
  if (state.bindSource === 'claim_token' && !state.agentId) return true;
  if (agentName && state.agentName !== agentName) return false;
  if (!agentId) return agentName ? state.agentName === agentName : true;
  if (state.agentId) return state.agentId === agentId;
  return Boolean(agentName && state.agentName === agentName);
}
function terminalAttemptMatchesStopIdentity(state?: any, sessionId?: any, executor?: any, agentId?: any, agentName?: any) {
  const attempts = Array.isArray(state?.attempts) ? state.attempts : [];
  return attempts.find((attempt?: any) => {
    if (!attempt?.terminalAt || attempt.sessionId !== sessionId || attempt.executor !== executor) return false;
    if (agentName && attempt.agentName !== agentName) return false;
    if (!agentId) return Boolean(agentName && attempt.agentName === agentName);
    if (attempt.agentId) return attempt.agentId === agentId;
    return Boolean(agentName && attempt.agentName === agentName);
  }) || null;
}

function markDispatchStopped(sessionId?: any, executor?: any, agentId?: any, agentName?: any) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedExecutor = String(executor || '').trim();
  const normalizedAgentId = String(agentId || '').trim();
  const normalizedAgentName = String(agentName || '').trim();
  if (!normalizedSessionId || !normalizedExecutor) return { ok: false, reason: 'missing_identity' };
  const matches: any[] = [];
  const terminalAttempts: any[] = [];
  for (const project of listProjects({ all: true })) {
    for (const ticket of listTickets(project.slug)) {
      const state = dispatchState(ticket);
      const terminalAttempt = ticket.claim?.by
        ? null
        : terminalAttemptMatchesStopIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName);
      if (terminalAttempt) terminalAttempts.push({ ref: ticket.ref, outcome: terminalAttempt.outcome, agentName: terminalAttempt.agentName });
      if (!dispatchMatchesStopIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName)) continue;
      const active = state.outcome === 'prepared' || state.outcome === 'launched' || state.outcome === 'claimed';
      if (active || state.terminalAt) matches.push({ slug: project.slug, id: ticket.id, sharedTree: state.sharedTree });
    }
  }
  if (!matches.length && terminalAttempts.length === 1) {
    return { ok: true, stopped: false, tickets: [], terminalAttempts };
  }
  if (!matches.length || dispatchIdentityAmbiguous(matches, normalizedAgentName)) {
    return { ok: false, reason: matches.length ? 'ambiguous' : 'not_found' };
  }
  const tickets: any[] = [];
  let stopped = false;
  for (const match of matches) {
    let unsentPark: any = null;
    const result = withTicketLock(match.slug, match.id, () => {
      const t = getTicket(match.slug, match.id);
      const state = dispatchState(t);
      const active = Boolean(state && ['prepared', 'launched', 'claimed'].includes(state.outcome));
      if (!state || (!active && !state.terminalAt) ||
        !dispatchMatchesStopIdentity(state, normalizedSessionId, normalizedExecutor, normalizedAgentId, normalizedAgentName)) {
        return { ok: false, reason: 'not_found' };
      }
      const now = new Date().toISOString();
      if (normalizedAgentId || normalizedAgentName) {
        recordDispatchRuntimeIdentity(match.slug, state, normalizedAgentId, normalizedAgentName, now);
      }
      if (active && state.outcome === 'launched' && !(t.claim && t.claim.by)) {
        setDispatchTerminal(t, 'failed', 'subagent-stop', { slug: match.slug, failureShape: 'stopped_before_claim' });
        t.dispatchNonce = null;
        t.dispatchExecutor = null;
        stopped = true;
      } else if (active) {
        state.turnEndedAt = now;
        // U1 held park: a turn end after ask's recorded SendMessage parks the ticket and keeps the
        // claim. Read lazily so the dependency can be wired after createDispatch returns.
        const park = typeof dependencies.parkHeldOnTurnEnd === 'function' ? dependencies.parkHeldOnTurnEnd(match.slug, t, now) : false;
        if (park === 'detach') unsentPark = { ...t.claim };
      }
      stampDispatchEvent(t, 'subagent-stop', now);
      putTicket(match.slug, t);
      return { ok: true, ticket: t, stopped, turnEnded: active };
    });
    if (!result || !result.ok) return { ok: false, reason: 'not_found' };
    stopped = stopped || result.stopped;
    // U1 missing SendMessage: the release takes its own ticket lock, so it runs after this one.
    if (unsentPark && typeof dependencies.detachUnsentPark === 'function') {
      const detached = dependencies.detachUnsentPark(match.slug, match.id, unsentPark);
      if (detached && detached.ok && detached.ticket) result.ticket = detached.ticket;
    }
    tickets.push(result.ticket);
  }
  return { ok: true, ticket: tickets[0], tickets, stopped };
}

function reconcileLaunchedDispatches(sessionId?: any, opts?: any) {
  const reconciled: any[] = [];
  if (!sessionId) return { ok: true, reconciled };
  const source = opts && opts.source ? String(opts.source) : 'session-start';
  for (const project of listProjects({ all: true })) {
    for (const ticket of listTickets(project.slug)) {
      const state = dispatchState(ticket);
      // A bound agent has a durable runtime identity; only its terminal hook or claim lifecycle may retire it.
      if (!state || state.sessionId !== String(sessionId) || state.outcome !== 'launched' || state.boundAt || (ticket.claim && ticket.claim.by)) continue;
      const res = withTicketLock(project.slug, ticket.id, () => {
        const t = getTicket(project.slug, ticket.id);
        const current = dispatchState(t);
        if (!current || current.sessionId !== String(sessionId) || current.outcome !== 'launched' || current.boundAt || (t.claim && t.claim.by)) {
          return { ok: false };
        }
        setDispatchTerminal(t, 'failed', source, { slug: project.slug });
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
    ticketEvidenceDirectory,
  };
}

// preparedVerificationRequirement is exported for the read-only briefing
// preview (SQ-356): the preview has to report the SAME pinned verifier and evidence directory a real
// dispatch would record, and reimplementing either would make the preview a second code path that
// reassures without reflecting reality.
// pinnedVerifierNotice is exported for store.dispatchWarnings (SQ-362): the dispatch-time echo of
// the pinned command has to ride the one warnings array both the MCP dispatch handler and the CLI
// actually read.
module.exports = { createDispatch, unscopedWriteCannotAutoApprove, preparedVerificationRequirement, pinnedVerifierNotice };
